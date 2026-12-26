import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, TurnUsage } from 'claude-code'

import type { Loop, Session, Ttl } from '../types'

const loops = atom({ plugin: 'agent-meter', key: 'loops' } as const, {})
const session = atom({ plugin: 'agent-meter', key: 'session' } as const, {
  usd: null,
  contextPercent: null,
  model: '',
  effort: '',
  branch: '',
  path: '',
})
const now = atom({ plugin: 'agent-meter', key: 'now' } as const, 0)
const isHidden = atom({ plugin: 'agent-meter', key: 'isHidden' } as const, false)
// 저장소 값이 바뀌었음을 그리기에 알리는 용도라 값 자체는 쓰지 않는다
const tokensRevision = atom({ plugin: 'agent-meter', key: 'tokensRevision' } as const, 0)
const transcript = atom({ plugin: 'agent-meter', key: 'transcript' } as const, '')
const permissionMode = atom({ plugin: 'agent-meter', key: 'permissionMode' } as const, '')
const warmTriedAt = atom({ plugin: 'agent-meter', key: 'warmTriedAt' } as const, 0)

const MAIN = 'main'
const SHOWN_AGENTS = 6
const TTL_MS: Record<Ttl, number> = { '5m': 5 * 60_000, '1h': 60 * 60_000 }
// 5분 캐시에 1시간 캐시와 같은 3분을 쓰면 연장이 2분마다 나가서 TTL의 1/5로 줄인다
const WARM_BEFORE_MS: Record<Ttl, number> = { '5m': 60_000, '1h': 3 * 60_000 }
const SESSION_REFRESH_TICKS = 5
// 1시간 캐시 터미널 세션의 유휴 압축은 마지막 응답 약 54분 뒤에 나온다. 그보다 앞서 막아야 한다
const IDLE_COMPACT_GUARD_MS = 50 * 60_000
// 임계 자동 압축은 막지 않는다. 대화가 그 기준의 이 비율에 못 미칠 때만 유휴 압축을 건너뛴다
const COMPACT_LIMIT_MARGIN = 0.9

// 2026-12 Anthropic 가격표(platform.claude.com/docs/en/about-claude/pricing) 기준, 100만 토큰당 달러.
// 캐시 쓰기는 5분 1.25배, 1시간 2배. 캐시 읽기 배율은 모델마다 달라 표의 값을 그대로 옮긴다.
// 설치된 subagent-system/rates.json을 못 읽을 때만 쓰는 값이고, 읽으면 그 파일이 이 표를 대신한다.
type Rate = { input: number; write5m: number; write1h: number; read: number; output: number }
type RateTable = Record<string, Rate & { longPrompt?: Rate & { over: number } }>
const BUILTIN_RATES: RateTable = {
  'claude-fable-5-2': { input: 8, write5m: 10, write1h: 16, read: 0.2, output: 40 },
  'claude-fable-5-1': { input: 10, write5m: 12.5, write1h: 20, read: 0.25, output: 50 },
  'claude-opus-5-6': { input: 4, write5m: 5, write1h: 8, read: 0.2, output: 20 },
  'claude-sonnet-5-6': { input: 2, write5m: 2.5, write1h: 4, read: 0.1, output: 10 },
  'claude-opus-5-5': { input: 4, write5m: 5, write1h: 8, read: 0.2, output: 20 },
  'claude-sonnet-5-5': { input: 2, write5m: 2.5, write1h: 4, read: 0.1, output: 10 },
  'claude-opus-4-8': { input: 5, write5m: 6.25, write1h: 10, read: 0.5, output: 25 },
  'claude-haiku-5-5': {
    input: 0.1,
    write5m: 0.125,
    write1h: 0.2,
    read: 0.01,
    output: 0.5,
    // 캐시까지 더한 프롬프트가 이 길이를 넘는 요청은 모든 항목이 비싼 요율로 매겨진다
    longPrompt: { over: 100_000, input: 0.5, write5m: 0.625, write1h: 1, read: 0.05, output: 2.5 },
  },
}
let RATES = BUILTIN_RATES
let ratesMtime: number | undefined

// 회고 스크립트(claudeProjectPaths.js)와 같은 설정 폴더 규칙을 따라야 둘이 같은 요율 파일을 본다
async function ratesPath($: EngineInterface): Promise<string | null> {
  const trim = (dir: string) => dir.replace(/[\\/]+$/, '')
  const configDir = (await $.env.get('CLAUDE_CONFIG_DIR').catch(() => undefined))?.trim()
  if (configDir) return `${trim(configDir)}/subagent-system/rates.json`
  const home = (await $.env.get('HOME').catch(() => undefined)) || (await $.env.get('USERPROFILE').catch(() => undefined))
  return home ? `${trim(home)}/.claude/subagent-system/rates.json` : null
}

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

// 회고 스크립트 쪽 이름은 cacheRead라서 이 파일의 read로 바꿔 받는다. 꼴이 맞지 않으면 그 모델은 건너뛴다.
function toRate(r: unknown): Rate | null {
  const x = r as Record<string, unknown> | null
  if (x === null || typeof x !== 'object') return null
  const { input, write5m, write1h, cacheRead, output } = x
  if (!isNum(input) || !isNum(write5m) || !isNum(write1h) || !isNum(cacheRead) || !isNum(output)) return null
  return { input, write5m, write1h, read: cacheRead, output }
}

// 모델 이름이 `_`로 시작하는 키는 출처와 확인 날짜 같은 설명이다
function parseRates(text: string): RateTable | null {
  const data: unknown = JSON.parse(text)
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return null
  const table: RateTable = {}
  for (const [model, raw] of Object.entries(data)) {
    const rate = model.startsWith('_') ? null : toRate(raw)
    if (!rate) continue
    const long = (raw as { longPrompt?: unknown }).longPrompt
    if (long === undefined) {
      table[model] = rate
      continue
    }
    const longRate = toRate(long)
    const over = (long as { over?: unknown }).over
    if (longRate && isNum(over)) table[model] = { ...rate, longPrompt: { ...longRate, over } }
  }
  return Object.keys(table).length > 0 ? table : null
}

// 파일이 없거나 깨졌으면 내장 표를 쓴다. 수정 시각이 그대로면 다시 읽지 않는다.
async function refreshRates($: EngineInterface): Promise<void> {
  const file = await ratesPath($)
  const stat = file ? await $.fs.stat(file).catch(() => undefined) : undefined
  if (!file || !stat) {
    RATES = BUILTIN_RATES
    ratesMtime = undefined
    return
  }
  if (stat.mtimeMs === ratesMtime) return
  ratesMtime = stat.mtimeMs
  const text = await $.fs.read(file).catch(() => undefined)
  let table: RateTable | null = null
  try {
    table = typeof text === 'string' ? parseRates(text) : null
  } catch {}
  RATES = table ?? BUILTIN_RATES
}

// 문맥 사용률의 분모 규칙(contextWindow)이 `[1m]` 없이 200K로 보는 모델이다.
// 모델 문자열에 키가 들어 있으면 맞는 것으로 보므로 `claude-opus-4`처럼 1M 모델과 앞부분이 겹치는 짧은 키는 쓰지 않는다.
const WINDOWS: Record<string, number> = {
  'claude-haiku-4-5': 200_000,
  'claude-sonnet-4-5': 200_000,
  'claude-sonnet-4-6': 200_000,
  'claude-opus-4-5': 200_000,
  'claude-opus-4-6': 200_000,
  'claude-opus-4-1': 200_000,
  'claude-opus-4-20250514': 200_000,
  'claude-sonnet-4-20250514': 200_000,
}
const DEFAULT_WINDOW = 1_000_000

const baseModel = (model: string) => model.replace(/\[.*\]$/, '').replace(/-\d{8}$/, '')

// 표에 없는 모델은 id의 claude-<계열>- 부분이 같은 모델 가운데 가장 높은 버전의 요율로 어림한다.
// 계열을 못 읽거나 같은 계열이 표에 없으면 비운다.
function familyOf(model: string): { family: string; version: number[] } | null {
  const m = /^claude-([a-z]+)-(\d+(?:-\d+)*)$/.exec(baseModel(model))
  return m ? { family: m[1] as string, version: (m[2] as string).split('-').map(Number) } : null
}

const isNewer = (a: number[], b: number[]) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0)
    if (d !== 0) return d > 0
  }
  return false
}

function estimatedRate(model: string): Rate & { longPrompt?: Rate & { over: number } } | null {
  const want = familyOf(model)
  if (!want) return null
  let best: { version: number[]; key: string } | null = null
  for (const key of Object.keys(RATES)) {
    const got = familyOf(key)
    if (got && got.family === want.family && (!best || isNewer(got.version, best.version))) best = { version: got.version, key }
  }
  return best ? (RATES[best.key] ?? null) : null
}

// 표에 없어 같은 계열 요율로 어림한 모델이면 true
const isEstimated = (model: string) => !RATES[baseModel(model)] && estimatedRate(model) !== null
const approx = (model: string, text: string) => (isEstimated(model) && text !== '?' ? `≈${text}` : text)

function rateFor(model: string, prompt: number): Rate | null {
  const base = RATES[baseModel(model)] ?? estimatedRate(model)
  if (!base) return null
  return base.longPrompt && prompt > base.longPrompt.over ? base.longPrompt : base
}

function stepCost(u: TurnUsage, ttl: Ttl): number | null {
  const prompt = u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens
  const r = rateFor(u.model, prompt)
  if (!r) return null
  const write = ttl === '1h' ? r.write1h : r.write5m
  return (
    (u.input_tokens * r.input +
      u.cache_creation_input_tokens * write +
      u.cache_read_input_tokens * r.read +
      u.output_tokens * r.output) /
    1e6
  )
}

// 만료된 뒤 다음 요청이 지금 문맥 전체를 캐시에 다시 쓰는 비용
function recacheCost(loop: Loop): number | null {
  const r = rateFor(loop.model, loop.context)
  if (!r) return null
  return (loop.context * (loop.ttl === '1h' ? r.write1h : r.write5m)) / 1e6
}

// 앞 요청 문맥의 절반도 캐시에서 읽지 못한 요청을 만료로 센다.
// 압축처럼 프롬프트 자체가 줄어든 요청은 만료가 아니라서 프롬프트 크기도 함께 본다.
function missedTokens(prevContext: number, u: TurnUsage): number {
  const prompt = u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens
  if (prevContext === 0 || prompt < prevContext / 2 || u.cache_read_input_tokens >= prevContext / 2) return 0
  return prevContext - u.cache_read_input_tokens
}

function missCost(u: TurnUsage, ttl: Ttl, missed: number): number | null {
  const r = rateFor(u.model, u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens)
  if (!r) return null
  return (missed * ((ttl === '1h' ? r.write1h : r.write5m) - r.read)) / 1e6
}

const addCost = (a: number | null | undefined, b: number | null) => (a === null || b === null ? null : (a ?? 0) + b)

function blank(id: string, at: number): Loop {
  return {
    id,
    label: id === MAIN ? 'main' : '…',
    description: '',
    model: '',
    effort: '',
    isRunning: id !== MAIN,
    // 실측으로 메인은 1시간, 서브에이전트는 5분으로 쓴다. 기록 파일에서 확인되면 덮어쓴다.
    ttl: id === MAIN ? '1h' : '5m',
    isTtlConfirmed: false,
    steps: 0,
    input: 0,
    write: 0,
    read: 0,
    output: 0,
    context: 0,
    cost: 0,
    expiries: 0,
    expiryCost: 0,
    startedAt: at,
    lastAt: at,
  }
}

function transcriptOf(mainPath: string, id: string): string {
  if (id === MAIN) return mainPath
  return `${mainPath.replace(/\.jsonl$/, '')}/subagents/agent-${id}.jsonl`
}

async function confirmTtl($: EngineInterface, id: string): Promise<void> {
  const mainPath = await read($, transcript)
  if (!mainPath) return
  const file = transcriptOf(mainPath, id)
  const has = async (ttl: Ttl) => {
    const key = ttl === '1h' ? 'ephemeral_1h_input_tokens' : 'ephemeral_5m_input_tokens'
    const r = await $.process.run(['grep', '-q', `"${key}":[1-9]`, file])
    return r.exitCode === 0
  }
  const ttl: Ttl | null = (await has('1h')) ? '1h' : (await has('5m')) ? '5m' : null
  if (ttl === null) return
  await update($, loops, all =>
    all[id] ? { ...all, [id]: { ...all[id], ttl, isTtlConfirmed: true } } : all,
  )
}

async function describe($: EngineInterface, id: string): Promise<void> {
  const agent = (await $.agent.list()).find(a => a.id === id)
  await update($, loops, all =>
    all[id]
      ? {
          ...all,
          [id]: {
            ...all[id],
            // 목록에 없는 id는 압축이나 메모리 같은 엔진 자체 작업이다
            label: agent?.type ?? '엔진 작업',
            description: agent?.description ?? '',
          },
        }
      : all,
  )
}

// 엔진은 요청을 보낼 때에야 effort를 알려 줘서, 그 전에는 설정에서 찾는다.
// 최상위 effortLevel은 모델과 설정 파일에 따라 적용 여부가 갈려 읽지 않고, 못 찾으면 비워 두었다가 첫 요청 뒤 엔진 값으로 채운다.
// 상한(maxEffortLevel)이 값보다 낮으면 엔진은 상한으로 요청을 보내므로 첫 요청 전에도 낮은 쪽을 보인다.
// 모델별 상한이 있으면 최상위 상한 대신 그것을 보고, 순서를 모르는 값(auto 등)이 끼면 견주지 않는다.
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max']
type EffortSettings = {
  maxEffortLevel?: string
  modelSettings?: Record<string, { effortLevel?: string; maxEffortLevel?: string }>
}

function capEffort(value: string, cap: string | undefined): string {
  const rank = EFFORT_ORDER.indexOf(value)
  const capRank = cap === undefined ? -1 : EFFORT_ORDER.indexOf(cap)
  return rank >= 0 && capRank >= 0 && capRank < rank ? (cap as string) : value
}

async function settingsEffort($: EngineInterface, model: string): Promise<string> {
  const fromEnv = (await $.env.get('CLAUDE_CODE_EFFORT_LEVEL').catch(() => undefined))?.trim()
  const settings = (await $.settings.read().catch(() => ({}))) as EffortSettings
  const entry = settings.modelSettings?.[baseModel(model)]
  const value = fromEnv || entry?.effortLevel
  if (!value) return ''
  return capEffort(value, entry?.maxEffortLevel ?? settings.maxEffortLevel)
}

// classic 훅은 Team 계정에서 건너뛰어져 경고가 뜨므로 쓰지 않는다.
// 대화 기록 파일은 세션 id로 찾고, 권한 모드는 그 파일의 마지막 permission-mode 줄에서 읽는다.
// 파일을 못 찾으면 아무것도 바꾸지 않아 이 값이 없을 때와 같이 동작한다.
async function configRoot($: EngineInterface): Promise<string | null> {
  const trim = (dir: string) => dir.replace(/[\\/]+$/, '')
  const configDir = (await $.env.get('CLAUDE_CONFIG_DIR').catch(() => undefined))?.trim()
  if (configDir) return trim(configDir)
  const home = (await $.env.get('HOME').catch(() => undefined)) || (await $.env.get('USERPROFILE').catch(() => undefined))
  return home ? `${trim(home)}/.claude` : null
}

async function findTranscript($: EngineInterface, sessionId: string): Promise<string | null> {
  const root = await configRoot($)
  if (!root || !sessionId) return null
  const base = `${root}/projects`
  const dirs = await $.fs.list(base).catch(() => [])
  for (const d of dirs) {
    if (d.kind !== 'dir') continue
    const file = `${base}/${d.name}/${sessionId}.jsonl`
    if (await $.fs.exists(file).catch(() => false)) return file
  }
  return null
}

let permissionFile = ''
let permissionMtime = -1
let permissionSize = 0
// 앞에서 읽은 끝이 줄 가운데였을 수 있어 조금 겹쳐 읽는다. permission-mode 줄은 이보다 훨씬 짧다
const PERMISSION_OVERLAP = 4096

async function syncTranscript($: EngineInterface): Promise<void> {
  const id = await $.session.id().catch(() => '')
  if (!id) return
  let path = await read($, transcript)
  if (!path || !path.endsWith(`/${id}.jsonl`)) {
    const found = await findTranscript($, id)
    if (!found) return
    path = found
    await update($, transcript, () => found)
    // 새로 연 세션은 기록 파일이 비어 있어 되살릴 것이 없다
    if (!(await read($, loops))[MAIN]) void restoreMain($, found).catch(() => undefined)
  }
  // 권한 모드는 shift+tab으로 바뀌어도 알림이 없어서, 기록 파일이 바뀐 때마다 마지막 줄을 다시 읽는다.
  // 긴 세션의 기록은 수백 MB라 처음 한 번만 전체를 훑고, 그 뒤에는 새로 붙은 부분만 읽는다
  const stat = await $.fs.stat(path).catch(() => undefined)
  if (!stat || (permissionFile === path && stat.mtimeMs === permissionMtime)) return
  const isAppended = permissionFile === path && stat.size >= permissionSize
  const from = isAppended ? Math.max(0, permissionSize - PERMISSION_OVERLAP) + 1 : 1
  // 전체를 훑을 때는 tail을 거치면 몇 배 느려 grep이 파일을 바로 읽는다
  const r = await $.process.run(
    from > 1
      ? ['sh', '-c', 'tail -c "+$2" "$1" | grep -a \'"type":"permission-mode"\' | tail -n 1', 'sh', path, String(from)]
      : ['sh', '-c', 'grep -a \'"type":"permission-mode"\' "$1" | tail -n 1', 'sh', path],
  )
  permissionFile = path
  permissionMtime = stat.mtimeMs
  permissionSize = stat.size
  if (r.exitCode !== 0) return
  let mode = ''
  try {
    mode = (JSON.parse(r.stdout.trim()) as { permissionMode?: string }).permissionMode ?? ''
  } catch {}
  if (mode && mode !== (await read($, permissionMode))) await update($, permissionMode, () => mode)
}

async function refreshSession($: EngineInterface): Promise<void> {
  // /clear와 /resume으로 세션이 끝나면 엔진이 플러그인 상태를 모두 비우고 session.start를 다시 부르지 않는다.
  // 비워진 권한 모드를 여기서 다시 채워야 표가 권한 모드 표시 폭만큼 밀리지 않는다.
  await seedPermissionMode($).catch(() => undefined)
  await syncTranscript($).catch(() => undefined)
  await refreshRates($).catch(() => undefined)
  const usage = await $.session.usage().catch(() => null)
  const model = await $.session.model().catch(() => '')
  const effort = await settingsEffort($, model)
  await update($, session, s => ({
    ...s,
    usd: usage?.cost?.usd ?? s.usd,
    contextPercent: usage?.context.percent ?? s.contextPercent,
    model: model || s.model,
    effort: effort || s.effort,
  }))
}

async function refreshBranch($: EngineInterface): Promise<void> {
  const cwd = await $.session.cwd()
  const r = await $.process.run(['git', '-C', cwd, '--no-optional-locks', 'symbolic-ref', '--short', 'HEAD'])
  const branch = r.exitCode === 0 ? r.stdout.trim() : '-'
  const home = (await $.env.get('HOME').catch(() => undefined)) || (await $.env.get('USERPROFILE').catch(() => undefined))
  await update($, session, s => ({ ...s, branch, path: tildePath(cwd, home) }))
}

// 홈 이름으로 시작만 하는 다른 폴더(/Users/user2)를 줄이지 않도록 경계를 '/'와 '\'로 확인한다
// Windows는 HOME이 없을 수 있고 구분자가 '\'다
function tildePath(cwd: string, home: string | undefined): string {
  const h = home?.replace(/[\\/]+$/, '')
  if (!h) return cwd
  if (cwd === h) return '~'
  const next = cwd.charAt(h.length)
  return cwd.startsWith(h) && (next === '/' || next === '\\') ? `~${cwd.slice(h.length)}` : cwd
}

// 조직 정책이 시계 호출을 거절하면 그 세션에서는 다시 부르지 않고 로컬 시각을 쓴다.
// 훅 안에서 오류가 나면 훅이 건너뛰어졌다는 경고가 뜨기 때문이다
let isClockDenied = false

async function nowMs($: EngineInterface): Promise<number> {
  if (!isClockDenied) {
    try {
      return await $.clock.now()
    } catch {
      isClockDenied = true
    }
  }
  return Date.now()
}

async function record(
  $: EngineInterface,
  id: string,
  model: string,
  effort: string | number | undefined,
  u: TurnUsage,
  tookMs: number,
): Promise<void> {
  // 메인이 요청을 보냈으면 서브에이전트를 기다리던 한 번이 끝난 것이다
  if (id === MAIN) isSkipNotified = false
  const at = await nowMs($)
  const before = (await read($, loops))[id]
  await update($, loops, all => {
    const prev = all[id] ?? blank(id, at - tookMs)
    const cost = stepCost(u, prev.ttl)
    const missed = prev.steps > 0 ? missedTokens(prev.context, u) : 0
    return {
      ...all,
      [id]: {
        ...prev,
        model: u.model || model,
        // 응답의 모델 이름에는 요청한 `[1m]`이 없을 수 있다
        isExtended: model.includes('[1m]'),
        effort: effort === undefined ? prev.effort : String(effort),
        isRunning: id !== MAIN,
        steps: prev.steps + 1,
        input: prev.input + u.input_tokens,
        write: prev.write + u.cache_creation_input_tokens,
        read: prev.read + u.cache_read_input_tokens,
        output: prev.output + u.output_tokens,
        context:
          u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens + u.output_tokens,
        cost: prev.cost === null || cost === null ? null : prev.cost + cost,
        // 이 칸이 생기기 전 기록에는 값이 없다
        expiries: (prev.expiries ?? 0) + (missed > 0 ? 1 : 0),
        expiryCost: missed > 0 ? addCost(prev.expiryCost, missCost(u, prev.ttl, missed)) : (prev.expiryCost ?? 0),
        lastAt: at,
      },
    }
  })
  // 아래는 표를 보태는 정보라 실패해도 이번 요청의 기록은 남긴다
  if (!before && id !== MAIN) await describe($, id).catch(() => undefined)
  if (!before?.isTtlConfirmed && u.cache_creation_input_tokens > 0) {
    await confirmTtl($, id).catch(() => undefined)
  }
  await refreshSession($)
}

// resume한 세션은 엔진이 지난 요청을 다시 알려 주지 않아서 기록 파일에서 메인 줄을 되살린다.
// 기록 파일이 수백 MB까지 커져서 jq로 필요한 칸만 뽑아 온다.
const RESTORE_JQ = `fromjson? | select(.isSidechain != true) |
  if .type == "user" then "U\\t\\(.timestamp)"
  elif .type == "assistant" and .message.usage != null then
    (.message.usage) as $u |
    [ "A", .timestamp, .message.id, .message.model, (.effort // ""),
      $u.input_tokens, $u.cache_creation_input_tokens, $u.cache_read_input_tokens, $u.output_tokens,
      ($u.cache_creation.ephemeral_1h_input_tokens // 0) ] | map(tostring) | join("\\t")
  else empty end`

type Restored = {
  startAt: number
  lastAt: number
  model: string
  effort: string
  is1h: boolean
  usage: TurnUsage
}

async function restoreMain($: EngineInterface, file: string): Promise<void> {
  const r = await $.process.run(['jq', '-R', '-r', RESTORE_JQ, file])
  if (r.exitCode !== 0 || r.isStdoutTruncated) return
  // 한 응답이 내용 블록마다 줄을 따로 남겨서 메시지 id로 묶는다
  const byId = new Map<string, Restored>()
  let askedAt = 0
  for (const line of r.stdout.split('\n')) {
    const f = line.split('\t')
    const at = Date.parse(f[1] ?? '')
    if (!Number.isFinite(at)) continue
    if (f[0] === 'U') {
      askedAt = at
      continue
    }
    const [, , msgId = '', model = '', effort = ''] = f
    const [input, write, readTokens, output, write1h] = f.slice(5).map(Number)
    // 엔진이 지어낸 응답(<synthetic>)은 요청이 아니다
    if (!msgId || model.startsWith('<')) continue
    const prev = byId.get(msgId)
    byId.set(msgId, {
      startAt: prev?.startAt ?? (askedAt || at),
      lastAt: at,
      model,
      effort: effort || prev?.effort || '',
      is1h: (prev?.is1h ?? false) || (write1h ?? 0) > 0,
      usage: {
        model,
        input_tokens: input || 0,
        cache_creation_input_tokens: write || 0,
        cache_read_input_tokens: readTokens || 0,
        output_tokens: output || 0,
      } as TurnUsage,
    })
  }
  const steps = [...byId.values()]
  const last = steps.at(-1)
  if (!last) return
  const ttl: Ttl = steps.some(x => x.is1h) ? '1h' : '5m'
  const u = last.usage
  const misses = steps.slice(1).map((x, i) => {
    const p = steps[i]!.usage
    const prevContext = p.input_tokens + p.cache_creation_input_tokens + p.cache_read_input_tokens + p.output_tokens
    return { usage: x.usage, missed: missedTokens(prevContext, x.usage) }
  }).filter(x => x.missed > 0)
  const loop: Loop = {
    ...blank(MAIN, steps[0]?.startAt ?? last.startAt),
    model: last.model,
    effort: [...steps].reverse().find(x => x.effort)?.effort ?? '',
    ttl,
    isTtlConfirmed: steps.some(x => x.is1h),
    steps: steps.length,
    input: steps.reduce((sum, x) => sum + x.usage.input_tokens, 0),
    write: steps.reduce((sum, x) => sum + x.usage.cache_creation_input_tokens, 0),
    read: steps.reduce((sum, x) => sum + x.usage.cache_read_input_tokens, 0),
    output: steps.reduce((sum, x) => sum + x.usage.output_tokens, 0),
    context: u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens + u.output_tokens,
    cost: steps.reduce<number | null>((sum, x) => {
      const c = stepCost(x.usage, ttl)
      return sum === null || c === null ? null : sum + c
    }, 0),
    expiries: misses.length,
    expiryCost: misses.reduce<number | null>((sum, x) => addCost(sum, missCost(x.usage, ttl, x.missed)), 0),
    lastAt: last.lastAt,
  }
  // 되살리는 사이 새 요청이 먼저 기록됐으면 그 기록을 둔다
  await update($, loops, all => (all[MAIN] ? all : { ...all, [MAIN]: loop }))
}

// 서브에이전트를 기다리는 동안 메인 캐시가 풀리면 돌아와서 문맥 전체를 다시 쓰게 된다.
// 메인 요청을 그대로 한 번 더 보내면 캐시를 읽는 값만 내고 만료 시각이 다시 늘어난다.
// 서브에이전트가 없을 때는 자리를 비웠을 수 있어 연장하지 않고 알리기만 한다.
// 캐시를 못 읽었어도 그 요청은 캐시 쓰기 값을 냈으므로 비용은 더하고 isWarmed만 false로 돌려준다.
// 응답이 없으면 null이다
async function warmMain($: EngineInterface, main: Loop): Promise<{ cost: number; isWarmed: boolean } | null> {
  const r = await $.model.fork({ prompt: 'Cache keep-alive ping. Reply with just: ok' })
  // 캐시가 식었거나 API 오류면 엔진이 null을 돌려준다
  if (!r || !('usage' in r)) return null
  const isWarmed = r.usage.cache_read_input_tokens > 0
  const cost = stepCost({ ...r.usage, model: main.model } as TurnUsage, main.ttl)
  const at = await nowMs($)
  await update($, loops, all =>
    all[MAIN]
      ? {
          ...all,
          [MAIN]: {
            ...all[MAIN],
            cost: all[MAIN].cost === null || cost === null ? null : all[MAIN].cost + cost,
            // 캐시를 못 읽었으면 만료 시각이 늘었다고 볼 수 없어 기준 시각을 그대로 둔다
            lastAt: isWarmed ? at : all[MAIN].lastAt,
          },
        }
      : all,
  )
  return { cost: cost ?? 0, isWarmed }
}

const TOKENS_KEY = 'isTokensShown'

// 저장값이 없으면 보임. 설정 파일에 두지 않고 /meter tokens의 저장값만 쓰는 것은 새 세션에서도 그 상태가 이어지게 하려는 것이다.
async function isTokensShown($: EngineInterface): Promise<boolean> {
  const stored = await $.store.get(TOKENS_KEY).catch(() => undefined)
  return typeof stored === 'boolean' ? stored : true
}

// 1M 문맥을 끄는 환경변수. 켜짐 값은 Claude Code가 켜고 끄는 변수에 쓰는 1, true, yes, on이다.
async function isOneMillionDisabled($: EngineInterface): Promise<boolean> {
  const v = await $.env.get('CLAUDE_CODE_DISABLE_1M_CONTEXT').catch(() => undefined)
  return ['1', 'true', 'yes', 'on'].includes((v ?? '').trim().toLowerCase())
}

// 기본은 켬. 연장 요청은 유료라 userConfig의 keep_alive로 끌 수 있다.
// 옵션은 register에만 오고 아래 함수들은 모듈 수준이라 여기에 담아 둔다. 옵션이 바뀌면 플러그인이 다시 로드되어 register가 다시 돈다
let isKeepAliveEnabled = true

function isOffOption(v: unknown): boolean {
  return v === false || ['0', 'false', 'off'].includes(String(v ?? '').trim().toLowerCase())
}

// 연장이 거절되거나 캐시를 읽지 못하면 그 세션에서는 연장도 유휴 압축 건너뛰기도 멈춘다.
// 연장이 되지 않는 환경에서 건너뛰기만 계속하면 캐시가 풀리는데도 압축만 미뤄지기 때문이다
let isKeepAliveStopped = false
// 응답 없이 끝난 연장 요청(오류, null)이 이어진 횟수. 일시 오류 한 번으로 연장을 멈추지 않으려고 센다
let failedWarms = 0
const MAX_FAILED_WARMS = 2
// 유휴 압축을 건너뛴 알림은 서브에이전트를 기다리는 한 번에 한 번만 띄워, 압축이 되풀이되어도 같은 알림이 쌓이지 않게 한다
let isSkipNotified = false
// 화면 부품 요청이 거절되면 그 그리기 면(터미널, 데스크톱, 휴대폰)에서는 잠시 원래 화면만 넘기고 정한 시간 뒤 다시 청한다.
// 한 번 거절로 세션 끝까지 표가 사라지지 않게 하되, 되풀이 거절이 그리기마다 일어나 화면을 느리게 하지 않게 간격을 둔다
const RESOLVE_RETRY_MS = 60_000
const resolveDeniedAt = new Map<string, number>()
// 표를 못 그린 까닭은 기록 폴더의 파일 하나에 한 줄씩 남긴다. 같은 까닭은 간격 안에 한 번만 적고, 파일이 한도를 넘으면 뒤쪽 절반만 남긴다
const RENDER_LOG = 'agent-meter-render.log'
const RENDER_LOG_SAME_MS = 10 * 60_000
const RENDER_LOG_MAX_CHARS = 256 * 1024
const renderLoggedAt = new Map<string, number>()
let renderLogQueue: Promise<void> = Promise.resolve()

const KEEP_ALIVE_STOPPED_NOTE = '캐시 연장이 되지 않아 이 세션에서는 keep-alive를 끕니다. 계속 끄려면 /config의 agent-meter 줄에서 keep-alive를 끄세요'

// 서브에이전트가 도는 동안 메인 캐시를 연장하는지. 연장 요청과 유휴 압축 건너뛰기가 같은 판정을 쓴다.
// 꺼져 있으면 에이전트 목록도 읽지 않는다
async function isWarmingMain($: EngineInterface): Promise<boolean> {
  if (!isKeepAliveEnabled || isKeepAliveStopped) return false
  const isAgentRunning = (await $.agent.list().catch(() => [])).some(a => a.status === 'running')
  return isAgentRunning
}

// 기다린 시간: 한 시간 안은 분, 넘으면 시간
function waitText(ms: number): string {
  const m = Math.floor(Math.max(0, ms) / 60_000)
  return m < 60 ? `대기${m}분` : `대기${Math.floor(m / 60)}시간`
}

// 차례를 끝낸 서브에이전트 가운데 자기가 띄운 뒤 작업을 기다리는 것의 id.
// 차례를 끝낸 서브에이전트가 없으면 목록을 읽지 않는다(표를 그릴 때마다 부르므로)
async function waitingAgents($: EngineInterface, all: Record<string, Loop>): Promise<ReadonlySet<string>> {
  if (!Object.values(all).some(l => l.id !== MAIN && !l.isRunning)) return new Set()
  const list = await $.agent.list().catch(() => [])
  return new Set(list.filter(a => a.status === 'waiting').map(a => a.id))
}

// context.window는 모델 원래 창이라 settings의 autoCompactWindow로 낮춘 기준이 반영되지 않는다.
// 낮춘 압축 창과 임계값은 breakdown에만 있어서 읽을 수 있는 기준 가운데 가장 작은 값에 견준다.
// 대화 크기나 breakdown을 읽지 못하면 기준을 알 수 없으므로 거짓으로 돌려 압축을 막지 않는다
async function isFarFromCompactLimit($: EngineInterface): Promise<boolean> {
  const context = (await $.session.usage({ breakdown: 'summary' }).catch(() => null))?.context
  const breakdown = context?.breakdown
  if (context?.tokens === undefined || !breakdown) return false
  const limits = [context.window, breakdown.rawMaxTokens, breakdown.autoCompactThreshold].filter((n): n is number => typeof n === 'number' && n > 0)
  // 기준이 하나도 없으면 Math.min()이 Infinity라 늘 참이 되므로 따로 거짓으로 돌린다
  if (limits.length === 0) return false
  return context.tokens < Math.min(...limits) * COMPACT_LIMIT_MARGIN
}

// 연장은 늦출 수 있는 데까지 미룬다. 그 사이 서브에이전트가 끝나 메인이 요청하면 연장할 필요가 없다.
// 연장과 만료 직전 알림은 띄우지 않는다. 연장 비용은 메인 줄 비용에 더해진다
async function keepMainWarm($: EngineInterface, at: number): Promise<void> {
  const main = (await read($, loops))[MAIN]
  if (!main || main.steps === 0) return
  const left = main.lastAt + TTL_MS[main.ttl] - at
  if (left <= 0 || left > WARM_BEFORE_MS[main.ttl]) return
  if ((await read($, warmTriedAt)) === main.lastAt) return
  // 요청 하나에 한 번만 판정해, 서브에이전트가 없을 때 남은 몇 분 동안 눈금마다 에이전트 목록을 읽지 않게 한다
  await update($, warmTriedAt, () => main.lastAt)
  if (!(await isWarmingMain($))) return
  const warmed = await warmMain($, main).catch(() => null)
  if (warmed?.isWarmed) {
    failedWarms = 0
    return
  }
  // 응답은 왔는데 캐시를 못 읽었으면 연장이 통하지 않는 환경이라 바로 멈추고, 응답이 없으면 연달아 되풀이될 때만 멈춘다
  failedWarms = warmed ? MAX_FAILED_WARMS : failedWarms + 1
  if (failedWarms < MAX_FAILED_WARMS) return
  isKeepAliveStopped = true
  $.ui.toast(KEEP_ALIVE_STOPPED_NOTE)
}

// 화면 칸 수: 한글과 전각 문자는 두 칸
function cells(text: string): number {
  let n = 0
  for (const ch of text) n += /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/.test(ch) ? 2 : 1
  return n
}

type Align = 'left' | 'right' | 'center'

function fit(text: string, width: number, align: Align | boolean = 'left'): string {
  let out = ''
  for (const ch of text) {
    if (cells(out + ch) > width) {
      out = out.replace(/.$/u, '…')
      break
    }
    out += ch
  }
  const room = Math.max(0, width - cells(out))
  const side = align === true ? 'right' : align === false ? 'left' : align
  if (side === 'right') return ' '.repeat(room) + out
  if (side === 'center') return ' '.repeat(Math.floor(room / 2)) + out + ' '.repeat(Math.ceil(room / 2))
  return out + ' '.repeat(room)
}

function tokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return String(n)
}

function money(v: number | null): string {
  if (v === null) return '?'
  if (v >= 10) return `$${v.toFixed(1)}`
  // Haiku처럼 싼 모델은 센트 아래에서 움직여 한 자리를 더 보인다
  return v > 0 && v < 0.01 ? `$${v.toFixed(3)}` : `$${v.toFixed(2)}`
}

function percent(v: number | null): string {
  return v === null ? '' : `${Math.round(v)}%`
}

// 모든 시간 칸을 캐시 남은 시간과 같은 시계 모양(m:ss, 한 시간 넘으면 h:mm:ss)으로 쓴다
function duration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const ss = String(total % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

// claude-opus-5-5 → opus 5.5, claude-haiku-4-5-20251001 → haiku 4.5, us.anthropic.claude-sonnet-4-5-20250929-v1:0 → sonnet 4.5
function shortModel(model: string): string {
  const m = /(?:^|[./])claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-|\[|@|:|$)/.exec(model)
  if (!m) return model
  return m[3] ? `${m[1]} ${m[2]}.${m[3]}` : `${m[1]} ${m[2]}`
}

// 먼저 맞는 규칙을 쓴다. 1M 끔 변수는 200K, `[1m]`은 1M, WINDOWS의 모델은 200K,
// `claude-`가 없어 Claude Code가 알아보지 못하는 ID(ARN, Foundry 배포 이름)는 `[1m]`이 없으면 200K, 그 밖은 1M이다.
function contextWindow(loop: Loop, isOneMillionOff: boolean): number {
  if (isOneMillionOff) return 200_000
  const model = loop.model.toLowerCase()
  if (loop.isExtended || model.includes('[1m]')) return DEFAULT_WINDOW
  const key = Object.keys(WINDOWS).find(k => model.includes(k))
  if (key) return WINDOWS[key] ?? DEFAULT_WINDOW
  return model && !model.includes('claude-') ? 200_000 : DEFAULT_WINDOW
}

function contextPercent(loop: Loop, mainPercent: number | null, isOneMillionOff: boolean): number | null {
  if (loop.id === MAIN && mainPercent !== null) return mainPercent
  if (loop.steps === 0) return null
  return (loop.context / contextWindow(loop, isOneMillionOff)) * 100
}

function cacheLeft(loop: Loop, at: number): { text: string; isWarm: boolean } {
  if (loop.steps === 0) return { text: '', isWarm: false }
  const left = loop.lastAt + TTL_MS[loop.ttl] - at
  if (left <= 0) return { text: '만료', isWarm: false }
  return { text: duration(left), isWarm: true }
}

// 첫 요청부터 잰다. 메인은 지금까지, 서브에이전트는 끝난 요청까지.
function elapsed(loop: Loop, at: number): string {
  if (loop.steps === 0) return ''
  return duration((loop.id === MAIN || loop.isRunning ? at : loop.lastAt) - loop.startedAt)
}

type Color = 'red' | 'yellow' | 'green'
type Cell = { text: string; color?: Color }
type Column = { head: string; width: number; isWideOnly?: boolean; isToken?: boolean; cell: (loop: Loop) => Cell }

function buildTable(s: Session, all: Record<string, Loop>, at: number, width: number, showTokens: boolean, isOneMillionOff: boolean, waiting: ReadonlySet<string> = new Set()) {
  // 메인 줄은 첫 요청 전에도 세션 모델로 늘 보인다
  const main: Loop = all[MAIN] ?? { ...blank(MAIN, at), model: s.model, effort: s.effort }
  const running = Object.values(all)
    // 끝난 서브에이전트는 표에서 뺀다. 이어서 일하면 다시 나온다.
    // 차례를 끝내고 자기가 띄운 뒤 작업을 기다리는 서브에이전트(waiting)는 남겨, 멈춘 것이 아니라 기다리는 중임을 보인다.
    .filter(l => l.id !== MAIN && (l.isRunning || waiting.has(l.id)))
    .sort((a, b) => a.startedAt - b.startedAt)
  const agents = running.slice(-SHOWN_AGENTS)
  const loopsShown = [main, ...agents]

  const blankUntilUsed = (loop: Loop, text: string) => (loop.steps === 0 ? '' : text)
  const allColumns: Column[] = [
    { head: 'model', width: 10, cell: l => ({ text: shortModel(l.model) }) },
    { head: 'effort', width: 6, cell: l => ({ text: l.effort }) },
    {
      head: 'context',
      width: 7,
      cell: l => {
        const v = contextPercent(l, s.contextPercent, isOneMillionOff)
        return { text: percent(v), color: pctColor(v) }
      },
    },
    {
      head: '경과',
      // 「대기59분」, 「대기9시간」이 들어가는 폭
      width: 9,
      cell: l => (!l.isRunning && waiting.has(l.id) ? { text: waitText(at - l.lastAt), color: 'yellow' } : { text: elapsed(l, at) }),
    },
    {
      head: '캐시',
      width: 5,
      cell: l => {
        const c = cacheLeft(l, at)
        return { text: c.text, color: c.isWarm ? 'green' : 'yellow' }
      },
    },
    { head: '재캐시', width: 6, cell: l => ({ text: blankUntilUsed(l, approx(l.model, money(recacheCost(l)))) }) },
    {
      head: '캐시만료',
      width: 10,
      cell: l => {
        const n = l.expiries ?? 0
        const text = n === 0 ? '0회' : `${n}회 ${approx(l.model, money(l.expiryCost ?? 0))}`
        return { text: blankUntilUsed(l, text), color: n > 0 ? 'yellow' : undefined }
      },
    },
    { head: '입력', width: 6, isWideOnly: true, isToken: true, cell: l => ({ text: blankUntilUsed(l, tokens(l.input)) }) },
    { head: '출력', width: 6, isWideOnly: true, isToken: true, cell: l => ({ text: blankUntilUsed(l, tokens(l.output)) }) },
    { head: '캐시읽기', width: 8, isWideOnly: true, isToken: true, cell: l => ({ text: blankUntilUsed(l, tokens(l.read)) }) },
    { head: '캐시쓰기', width: 8, isWideOnly: true, isToken: true, cell: l => ({ text: blankUntilUsed(l, tokens(l.write)) }) },
    { head: '비용', width: 6, cell: l => ({ text: blankUntilUsed(l, approx(l.model, money(l.cost))) }) },
  ]

  const columns = allColumns.filter(c => showTokens || !c.isToken)

  // 모델과 effort는 옆 칸에 있어서 이름 칸에는 할 일만 쓴다
  // 메인 줄은 이름을 고쳐 쓰기 전에 만든 기록에도 같은 이름이 보이게 여기서 정한다
  const names = loopsShown.map(l => (l.id === MAIN ? 'main' : l.description || l.label))
  const nameHead = 'agent'
  const nameWidth = Math.min(40, Math.max(cells(nameHead), ...names.map(n => cells(n))))
  const isWide = width >= nameWidth + 1 + columns.reduce((sum, c) => sum + c.width + 1, 0)
  const shown = columns.filter(c => isWide || !c.isWideOnly)

  const header = [fit(nameHead, nameWidth, 'center'), ...shown.map(c => fit(c.head, c.width, 'center'))].join(' ')
  const rows = loopsShown.map((loop, i) => {
    const cellsOf: Cell[] = [
      { text: fit(names[i] ?? '', nameWidth, 'center') },
      ...shown.map(c => {
        const cell = c.cell(loop)
        return { ...cell, text: fit(cell.text, c.width, 'center') }
      }),
    ]
    return { loop, cells: cellsOf, isWaiting: !loop.isRunning && waiting.has(loop.id) }
  })

  return { header, rows, hiddenCount: running.length - agents.length }
}

function pctColor(v: number | null): Color {
  if (v !== null && v >= 80) return 'red'
  if (v !== null && v >= 30) return 'yellow'
  return 'green'
}

// 모드의 그림이 힌트 줄을 대신하면 엔진은 권한 모드 표시와 ' · '를 그 왼쪽에 따로 그리고, 모드의 그림은 그 오른쪽에서 시작한다.
// 표를 화면 왼쪽 끝에 맞추려고 그 폭만큼 당긴다.
const MODE_PILLS: Record<string, string> = {
  bypassPermissions: '⏵⏵ bypass permissions on',
  acceptEdits: '⏵⏵ accept edits on',
  plan: '⏸ plan mode on',
  auto: '⏵⏵ auto mode on',
  default: '⏸ manual mode on',
  dontAsk: "⏵⏵ don't ask on",
}
const PILL_SEPARATOR = ' · '

// 첫 질문 전에 오는 훅 이벤트(SessionStart 등)에는 권한 모드가 실려 오지 않는다.
// 그래서 첫 대화 전에는 Claude Code를 띄운 명령줄 옵션, 그것이 없으면 설정의 기본 모드로 표를 당긴다.
async function seedPermissionMode($: EngineInterface): Promise<void> {
  if (await read($, permissionMode)) return
  const settings = (await $.settings.read().catch(() => ({}))) as { permissions?: { defaultMode?: string } }
  const mode = (await launchPermissionMode($).catch(() => undefined)) ?? settings.permissions?.defaultMode
  if (mode) await update($, permissionMode, v => v || mode)
}

// 플러그인이 띄운 프로세스의 부모가 Claude Code 프로세스라서, 셸의 $PPID로 그 명령줄을 읽는다.
// Claude Code처럼 --dangerously-skip-permissions를 --permission-mode보다 먼저 본다.
async function launchPermissionMode($: EngineInterface): Promise<string | undefined> {
  const r = await $.process.run(['sh', '-c', 'ps -ww -o args= -p "$PPID"'])
  if (r.exitCode !== 0) return undefined
  const args = r.stdout.trim().split(/\s+/)
  if (args.includes('--dangerously-skip-permissions')) return 'bypassPermissions'
  const i = args.indexOf('--permission-mode')
  if (i >= 0 && args[i + 1]) return args[i + 1]
  return args.find(a => a.startsWith('--permission-mode='))?.slice('--permission-mode='.length) || undefined
}

// 엔진이 /clear 뒤 상태를 비우므로 숨김 설정은 세션을 넘어 남는 $.store에 둔다
const HIDDEN_KEY = 'isHidden'

async function isMeterHidden($: EngineInterface): Promise<boolean> {
  const stored = await $.store.get(HIDDEN_KEY).catch(() => undefined)
  return typeof stored === 'boolean' ? stored : await read($, isHidden)
}

// 백그라운드 작업이나 응답 중에는 힌트에서 shift+tab 안내가 빠져도 권한 모드 표시는 그대로 그려지므로 힌트 내용은 보지 않는다
function pillOffset(mode: string): number {
  const pill = MODE_PILLS[mode]
  return pill ? cells(pill + PILL_SEPARATOR) : 0
}

async function skipIdleCompact($: EngineInterface, e: { agentId?: string; trigger?: string }): Promise<boolean> {
  if (e.agentId || (e.trigger !== 'auto' && e.trigger !== 'precompute')) return false
  const main = (await read($, loops))[MAIN]
  if (!main || main.ttl !== '1h' || (await nowMs($)) - main.lastAt < IDLE_COMPACT_GUARD_MS) return false
  if (!(await isWarmingMain($)) || !(await isFarFromCompactLimit($))) return false
  if (!isSkipNotified) {
    isSkipNotified = true
    $.ui.toast('서브에이전트 실행 중이라 유휴 압축을 건너뛰었습니다')
  }
  return true
}

// 거절과 정지 표시는 세션 단위다. /clear와 resume은 register를 다시 부르지 않으므로 session.end에서도 부른다
function resetSessionState(): void {
  permissionFile = ''
  permissionMtime = -1
  isKeepAliveStopped = false
  failedWarms = 0
  isSkipNotified = false
  resolveDeniedAt.clear()
  isClockDenied = false
}

// 키트를 깔지 않은 컴퓨터에는 기록 폴더를 새로 만들지 않고 디버그 기록에만 남긴다
async function renderLogPath($: EngineInterface): Promise<string | null> {
  const fromEnv = (await $.env.get('SUBAGENT_RECORDS_DIR').catch(() => undefined))?.trim()
  if (fromEnv) return `${fromEnv.replace(/[\\/]+$/, '')}/${RENDER_LOG}`
  const root = await configRoot($)
  if (!root || !(await $.fs.exists(`${root}/subagent-system`).catch(() => false))) return null
  return `${root}/subagent-system/records/${RENDER_LOG}`
}

type RenderSite = { surface: string; props: { hint?: string }; viewport?: { columns?: number } }

export function noteRenderMiss($: EngineInterface, kind: 'resolve' | 'draw', error: unknown, site: RenderSite, at: number): Promise<void> {
  const m = { kind, surface: site.surface, hint: site.props.hint ?? '', columns: site.viewport?.columns, at }
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  const key = `${m.kind}|${m.surface}|${text}`
  const last = renderLoggedAt.get(key)
  if (last !== undefined && m.at - last < RENDER_LOG_SAME_MS) return renderLogQueue
  renderLoggedAt.set(key, m.at)
  const write = async () => {
    // 시험의 $처럼 세션 id를 주지 않는 곳에서도 줄은 남긴다
    const sessionId = await Promise.resolve().then(() => $.session.id()).catch(() => '')
    const line = JSON.stringify({
      at: new Date(m.at).toISOString(),
      kind: m.kind,
      error: text.slice(0, 500),
      surface: m.surface,
      columns: m.columns ?? null,
      hintLength: m.hint.length,
      hintHead: m.hint.slice(0, 80),
      sessionId,
    })
    try {
      $.ui.log(`agent-meter: 표를 못 그림 ${line}`, { to: 'debug' })
    } catch {}
    const path = await renderLogPath($)
    if (!path) return
    const before = await $.fs.read(path).then(t => (typeof t === 'string' ? t : ''), () => '')
    const kept = before.length > RENDER_LOG_MAX_CHARS ? before.slice(before.indexOf('\n', before.length / 2) + 1) : before
    await $.fs.write(path, `${kept}${line}\n`)
  }
  // 그리기를 기다리게 하지 않고, 덧붙이기끼리 겹쳐 줄이 사라지지 않게 차례로 쓴다
  renderLogQueue = renderLogQueue.then(write).catch(() => undefined)
  return renderLogQueue
}

// 거절 뒤 간격 안이면 다시 청하지 않고 null을 돌려준다. 받은 resolve는 그리기 면의 부품 표를 돌려주거나 던진다
export function resolveParts<T>($: EngineInterface, site: RenderSite, at: number, resolve: () => T): T | null {
  const deniedAt = resolveDeniedAt.get(site.surface)
  if (deniedAt !== undefined && at - deniedAt < RESOLVE_RETRY_MS) return null
  try {
    const parts = resolve()
    resolveDeniedAt.delete(site.surface)
    return parts
  } catch (error) {
    resolveDeniedAt.set(site.surface, at)
    void noteRenderMiss($, 'resolve', error, site, at)
    return null
  }
}

export const register: Register = (on, options) => {
  isKeepAliveEnabled = !isOffOption(options?.keep_alive)
  resetSessionState()
  on('session.start', async ($, e, next) => {
    // 아래 엔진 호출은 정책으로 거절될 수 있다. 거절돼도 훅은 실패하지 않고 그 기능만 빠진다
    await $.command.register({
      name: 'meter',
      description: '입력창 아래 세션과 에이전트 사용량 표를 켜고 끈다. tokens를 붙이면 토큰 네 열만 켜고 끈다',
      argumentHint: '[tokens]',
    }).catch(() => undefined)
    let ticks = 0
    try {
      $.clock.every(1000, () => {
        ticks += 1
        void nowMs($)
          .then(async t => {
            await update($, now, () => t)
            // 오류가 나면 이 회차의 연장만 건너뛰고 아래 세션 갱신은 이어 간다
            await keepMainWarm($, t).catch(() => undefined)
            if (ticks % SESSION_REFRESH_TICKS !== 0) return
            await refreshSession($)
            // 시작 때 한 번 읽기를 놓치거나 터미널에서 브랜치를 바꿔도 따라가게 늘 다시 읽는다
            await refreshBranch($).catch(() => undefined)
          })
          .catch(() => undefined)
      })
    } catch {
      // 타이머 없이도 표는 그려지고 요청마다 갱신된다
    }
    try {
      await $.ui.status(undefined)
    } catch {
      // 상태줄을 비우지 못해도 표 그리기에는 영향이 없다
    }
    await seedPermissionMode($)
    await refreshSession($)
    await refreshBranch($).catch(() => undefined)

    return next(e)
  })

  on('command.run', { command: 'meter' }, async ($, e) => {
    const arg = e.args.trim()
    if (arg === 'tokens') {
      const shown = !(await isTokensShown($))
      await $.store.set(TOKENS_KEY, shown).catch(() => undefined)
      await update($, tokensRevision, n => n + 1)

      return { text: shown ? '토큰 열을 켰습니다.' : '토큰 열을 숨겼습니다.' }
    }
    if (arg !== '') return { text: '쓸 수 있는 인자는 tokens입니다. 인자 없이 쓰면 표 전체를 켜고 끕니다.' }

    const hidden = !(await isMeterHidden($))
    await $.store.set(HIDDEN_KEY, hidden).catch(() => undefined)
    await update($, isHidden, () => hidden)

    return { text: hidden ? '사용량 표를 숨겼습니다.' : '사용량 표를 켰습니다.' }
  })

  on('session.end', async ($, e, next) => {
    resetSessionState()
    if (e.reason === 'clear') {
      await update($, loops, () => ({}))
      await update($, session, s => ({ ...s, usd: null, contextPercent: null }))
    }

    return next(e)
  })

  // 서브에이전트를 기다리는 동안은 mod가 캐시를 연장하므로, 그보다 먼저 오는 유휴 압축을 건너뛴다.
  // 유휴 압축이 auto와 precompute 중 어느 값으로 오는지 문서로 알 수 없어 둘 다 본다
  on('session.compact', async ($, e, next) => {
    // 판정 중 엔진 호출이 오류를 던지면 훅이 건너뛰어졌다는 알림이 뜨므로, 오류면 건너뛰지 않고 기본 압축으로 보낸다
    if (await skipIdleCompact($, e).catch(() => false)) return { skip: '서브에이전트 실행 중이라 압축을 건너뜀' }
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const startedAt = await nowMs($)
    const result = yield* next(e)
    if (result.usage) {
      const tookMs = (await nowMs($)) - startedAt
      // 기록이 실패해도 이번 요청의 결과는 그대로 돌려준다
      await record($, e.agentId ?? MAIN, e.model, e.effort, result.usage, tookMs).catch(() => undefined)
    }

    return result
  })

  on('turn.complete', async ($, e, next) => {
    const id = e.agentId
    if (id) {
      await update($, loops, all =>
        all[id] ? { ...all, [id]: { ...all[id], isRunning: false } } : all,
      )
    } else {
      await refreshBranch($).catch(() => undefined)
    }

    return next(e)
  })

  // 입력창 아래 힌트 줄(권한 모드 표시) 자리에 그 줄과 표를 함께 그린다
  on('ui.render', { component: 'PromptHint' }, async ($, e, next) => {
    // 상태를 먼저 읽어 숨김이 바뀔 때 다시 그려지게 구독한다
    await read($, isHidden)
    await read($, tokensRevision)
    if (await isMeterHidden($)) return next(e)
    // 1초 눈금을 구독해 두어 거절 뒤에도 다시 청할 때가 오면 다시 그려진다. 첫 눈금 전에는 시계를 직접 읽는다
    const at = (await read($, now)) || (await nowMs($))
    const parts = resolveParts($, e, at, () => $.ui.resolve(e))
    if (!parts) return next(e)
    const { Box, Text } = parts
    try {
      const s = await read($, session)
      const width = (e.viewport?.columns ?? 160) - 2
      const all = await read($, loops)
      const t = buildTable(s, all, at, width, await isTokensShown($), await isOneMillionDisabled($), await waitingAgents($, all))
      const offset = pillOffset(await read($, permissionMode))

      return (
        <Box flexDirection="column">
          <Text dimColor wrap="truncate-end">
            {e.props.hint}
          </Text>
          <Box flexDirection="column" marginLeft={-offset}>
            <Text wrap="truncate-end">
              total <Text color="green">{money(s.usd)}</Text> | branch <Text color="yellow">{s.branch}</Text> | path <Text color="white">{s.path || '-'}</Text>
            </Text>
            <Text dimColor wrap="truncate-end">
              {t.header}
            </Text>
            {t.rows.map(r => {
              // 기다리는 줄도 흐리게 두되 「대기 N분」 칸의 색은 살린다
              const isDim = !r.loop.isRunning && r.loop.id !== MAIN
              return (
                <Text key={r.loop.id} dimColor={isDim} wrap="truncate-end">
                  {r.cells.map((c, i) => (
                    <Text key={String(i)} color={isDim && !(r.isWaiting && c.color) ? undefined : c.color}>
                      {i === 0 ? c.text : ` ${c.text}`}
                    </Text>
                  ))}
                </Text>
              )
            })}
            {t.hiddenCount > 0 && (
              <Text dimColor wrap="truncate-end">
                + {t.hiddenCount} more
              </Text>
            )}
          </Box>
        </Box>
      )
    } catch (error) {
      // 오류를 던지면 엔진이 이 회차를 건너뛰고 까닭도 디버그 기록에만 남으므로, 까닭을 남기고 원래 화면으로 넘긴다
      void noteRenderMiss($, 'draw', error, e, at)
      return next(e)
    }
  })
}
