import { expect, mock, test } from 'claude-code/testing'
import { noteRenderMiss, resolveParts } from '../hooks/register'

// classic 훅 없이 세션 id로 기록 파일을 찾는 길을 시험에 깐다. 권한 모드는 그 파일의 마지막 permission-mode 줄에서 온다
const CFG = '/cfg'
const SESSION_ID = 's1'
const TRANSCRIPT = `${CFG}/projects/p1/${SESSION_ID}.jsonl`
type Handlers = Parameters<Parameters<typeof test>[2]>[1]
function wireSession(on: Handlers, id: string = SESSION_ID, files: string[] = [TRANSCRIPT], mtime: () => number = () => 1, size: () => number = () => 1) {
  on('session.id', () => ({ value: id }) as never)
  on('fs.list', (_$, e) => ((e as { path?: string }).path === `${CFG}/projects` ? { value: [{ name: 'p1', kind: 'dir', size: 0, isLink: false }] } : { deny: 'ENOENT' }) as never)
  on('fs.exists', (_$, e) => ({ value: files.includes((e as { path: string }).path) }) as never)
  on('fs.stat', (_$, e) => (files.includes((e as { path: string }).path) ? { value: { kind: 'file', size: size(), mtimeMs: mtime(), isLink: false } } : { deny: 'ENOENT' }) as never)
}
const configDirEnv = (_$: unknown, e: unknown) => ({ value: (e as { name?: string }).name === 'CLAUDE_CONFIG_DIR' ? CFG : undefined }) as never
// 기록 파일의 permission-mode 줄을 읽는 sh -c grep 호출에 답한다. 다른 호출이면 undefined
let permReads: (string | undefined)[] = []
function permRun(e: { argv: string[] }, mode = 'bypassPermissions') {
  if (e.argv[0] !== 'sh' || !e.argv[2]?.includes('permission-mode')) return undefined
  permReads.push(e.argv[5])
  const line = JSON.stringify({ type: 'permission-mode', permissionMode: mode, sessionId: SESSION_ID })
  return { value: { exitCode: 0, stdout: `${line}\n`, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } } as never
}

const usage = (model: string) => ({
  model,
  input_tokens: 1000,
  output_tokens: 2000,
  cache_read_input_tokens: 100_000,
  cache_creation_input_tokens: 10_000,
})


// 흉내 시계를 수십 분 돌려 혼자서도 20초 안팎이 걸려, 컴퓨터에 부하가 크면 30초 제한에 걸려 실패처럼 보인다
test('입력창 아래 힌트 줄과 함께 메인 줄을 늘 그리고, 요청 뒤에는 에이전트별 사용량과 캐시 만료 정보를 그린다', { timeoutMs: 90_000 }, async ($, on) => {
  const clock = mock.clock(on)
  const toasts: string[] = []
  on('agent.list', () => ({ value: [{ id: 'a1', type: 'sonnet-medium', description: '문서 검수', status: 'running' as const }] }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 1_000_000, percent: 38 }, rateLimits: [], cost: { usd: 1.5 } } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('settings.read', () => ({ value: { effortLevel: 'xhigh', modelSettings: { 'claude-opus-5-5': { effortLevel: 'high' } } } }) as never)
  on('session.cwd', () => ({ value: '/repo' }))
  on('process.run', (_$, e) => permRun(e) ?? ({
    value: { exitCode: e.argv[0] === 'git' ? 0 : 1, stdout: 'main\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
  }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', (_$, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.notify', () => ({ value: { isSent: true, channel: 'terminal_bell' } }) as never)
  on('ui.render', () => null as never)
  on('model.fork', () => ({
    value: { isAnswered: true, text: 'ok', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 113_000, cache_creation_input_tokens: 0 } },
  }) as never)
  on('command.register', () => ({ value: {} }) as never)
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('turn.complete', () => ({ text: '' }))
  wireSession(on)
  on('env.get', configDirEnv)
  let isCold = false
  on('turn.step', async function* (_$, e) {
    await clock.advance(2000)
    if (isCold) {
      return {
        turnId: e.turnId,
        index: e.index,
        answer: '',
        toolUses: [] as never,
        stopReason: 'end_turn',
        usage: { model: 'claude-sonnet-5-5', input_tokens: 1000, output_tokens: 2000, cache_read_input_tokens: 0, cache_creation_input_tokens: 111_000 },
      }
    }
    return {
      turnId: e.turnId,
      index: e.index,
      answer: '',
      toolUses: [{ id: 'u1', name: 'Read', input: {} }] as never,
      stopReason: 'end_turn',
      usage: usage(e.agentId ? 'claude-sonnet-5-5' : 'claude-opus-5-5'),
    }
  })
  const lines = async () => {
    const hint = await $.ui.mount({
      plugin: 'agent-meter',
      surface: 'terminal',
      component: 'PromptHint',
      props: { isDraft: false, isWorking: false, hint: '⏵⏵ bypass permissions on (shift+tab to cycle)' },
      viewport: { columns: 162, rows: 40 },
    } as never)
    return (await hint.findAll({ type: 'Text' })).map(t => t.text)
  }
  const has = async (re: RegExp) => expect((await lines()).filter(l => re.test(l))).toHaveLength(1)

  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await clock.advance(1000)
  await has(/^⏵⏵ bypass permissions on \(shift\+tab to cycle\)$/)
  // 첫 요청 전: effort는 설정 파일의 모델별 값, 경과는 비어 있다
  await has(/^\s*main\s+opus 5\.5\s+high\s+38%\s*$/)

  for await (const _ of $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', effort: 'medium', messageCount: 1 })) {
  }
  for await (const _ of $.turn.step({ turnId: 't2', index: 0, model: 'claude-sonnet-5-5', effort: 'low', messageCount: 1, agentId: 'a1' })) {
  }

  await clock.advance(1000)
  await has(/^total \$1\.50 \| branch main \| path \/repo$/)
  // 메인 opus: 비용 (1000*4 + 10000*8 + 100000*0.2 + 2000*20)/1e6 = 0.144
  // 만료 시 다시 쓰는 비용 113000*8/1e6 = 0.90
  await has(/^\s*main\s+opus 5\.5\s+medium\s+38%\s+0:0\d\s+59:\d\d\s+\$0\.90\s+0회\s+1\.0k\s+2\.0k\s+100\.0k\s+10\.0k\s+\$0\.14\s*$/)
  // 서브 sonnet 5분: 비용 (1000*2 + 10000*2.5 + 100000*0.1 + 2000*10)/1e6 = 0.057, 문맥 113000/1M = 11%
  await has(/^\s*문서 검수\s+sonnet 5\.5\s+low\s+11%\s+0:0\d\s+4:\d\d\s+\$0\.28\s+0회\s+1\.0k\s+2\.0k\s+100\.0k\s+10\.0k\s+\$0\.06\s*$/)

  // 실행 중 서브에이전트가 6개를 넘으면 오래된 것부터 접고 남은 수만 알린다
  for (const id of ['a2', 'a3', 'a4', 'a5', 'a6', 'a7']) {
    for await (const _ of $.turn.step({ turnId: `t-${id}`, index: 0, model: 'claude-sonnet-5-5', effort: 'low', messageCount: 1, agentId: id })) {
    }
  }
  await has(/^\+ 1 more$/)
  await has(/^\s*agent\s+model\s+effort\s+context\s.*\s비용\s*$/)
  const head = (await lines()).find(l => /^\s*agent\s+model\s/.test(l)) ?? ''
  for (const gone of ['캐시적중', '요청', 'tool calls']) expect(head).not.toContain(gone)
  for (const id of ['a2', 'a3', 'a4', 'a5', 'a6', 'a7']) {
    await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: `t-${id}`, agentId: id, reason: 'answer' })
  }

  await clock.advance(57 * 60_000)
  // 서브에이전트가 도는 중이라 알림 없이 메인 캐시를 연장한다. 만료 3분 전 눈금에 연장해서 지금 59분대가 남는다
  expect(toasts).toEqual([])
  await has(/^\s*main\s+opus 5\.5\s+medium\s+38%\s+57:\d\d\s+59:\d\d\s/)
  await has(/^\s*문서 검수.*\s만료\s+\$0\.28\s/)

  // 만료 뒤 요청은 앞 문맥 113000을 다시 써서 읽기보다 113000*(2.5-0.1)/1e6 = $0.27 더 낸다
  isCold = true
  for await (const _ of $.turn.step({ turnId: 't3', index: 0, model: 'claude-sonnet-5-5', effort: 'low', messageCount: 3, agentId: 'a1' })) {
  }
  await clock.advance(1000)
  await has(/^\s*문서 검수.*\s\$0\.\d\d\s+1회 \$0\.27\s/)
  // 압축처럼 프롬프트가 절반 아래로 줄어든 요청은 만료로 세지 않는다
  isCold = false
  for await (const _ of $.turn.step({ turnId: 't4', index: 0, model: 'claude-sonnet-5-5', effort: 'low', messageCount: 4, agentId: 'a1' })) {
  }
  await clock.advance(1000)
  await has(/^\s*문서 검수.*\s1회 \$0\.27\s/)

  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't2', agentId: 'a1', reason: 'answer' })
  expect((await lines()).filter(l => l.includes('문서 검수') || l.includes('more'))).toHaveLength(0)
})

for (const [name, envEffort, settings, label] of [
  ['환경변수가 있으면 모델별 설정보다 먼저 쓴다', 'low', { modelSettings: { 'claude-opus-5-5': { effortLevel: 'high' } } }, 'low'],
  ['환경변수가 없으면 모델별 설정을 쓴다', undefined, { modelSettings: { 'claude-opus-5-5': { effortLevel: 'high' } } }, 'high'],
  ['모델별 설정이 없으면 최상위 effortLevel로 물러나지 않고 비운다', undefined, { effortLevel: 'xhigh' }, ''],
  ['설정 값이 최상위 maxEffortLevel보다 높으면 상한을 쓴다', undefined, { modelSettings: { 'claude-opus-5-5': { effortLevel: 'xhigh' } }, maxEffortLevel: 'high' }, 'high'],
] as [string, string | undefined, Record<string, unknown>, string][]) {
  test(`첫 요청 전 메인 줄의 effort는 ${name}`, { timeoutMs: 30_000 }, async ($, on) => {
    const clock = mock.clock(on)
    on('agent.list', () => ({ value: [] }))
    on('env.get', (_$, e) => ({ value: (e as { name?: string }).name === 'CLAUDE_CODE_EFFORT_LEVEL' ? envEffort : (e as { name?: string }).name === 'CLAUDE_CONFIG_DIR' ? CFG : undefined }) as never)
    on('session.usage', () => ({ value: { startedAt: 0, context: { window: 1_000_000, percent: 38 }, rateLimits: [], cost: { usd: 1.5 } } }))
    on('session.model', () => ({ value: 'claude-opus-5-5' }))
    on('settings.read', () => ({ value: settings }) as never)
    on('session.cwd', () => ({ value: '/repo' }))
    on('process.run', (_$, e) => permRun(e) ?? ({ value: { exitCode: 0, stdout: 'main\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
    on('ui.status', () => ({ value: undefined }))
    on('ui.render', () => null as never)
    on('command.register', () => ({ value: {} }) as never)
    on('session.start', (_$, e) => ({ cwd: e.cwd }))
    wireSession(on)
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await clock.advance(1000)
    const texts = (await (await mountHint($)).findAll({ type: 'Text' })).map(t => t.text)
    const re = new RegExp(`^\\s*main\\s+opus 5\\.5\\s+${label ? `${label}\\s+` : ''}38%\\s*$`)
    expect(texts.filter(l => re.test(l))).toHaveLength(1)
  })
}

test('resume한 세션은 기록 파일에서 메인 줄을 되살린다', { timeoutMs: 30_000 }, async ($, on) => {
  const clock = mock.clock(on)
  await clock.set(Date.parse('2026-10-11T00:11:02Z'))
  const row = (at: string, id: string, effort: string) =>
    ['A', at, id, 'claude-opus-5-5', effort, 1000, 10000, 100000, 2000, 10000].join('\t')
  const jqOut = [
    'U\t2026-10-11T00:00:00.000Z',
    row('2026-10-11T00:00:03.000Z', 'msg1', 'high'),
    row('2026-10-11T00:00:04.000Z', 'msg1', 'high'),
    'U\t2026-10-11T00:01:00.000Z',
    row('2026-10-11T00:01:02.000Z', 'msg2', 'xhigh', 0),
  ].join('\n')
  on('agent.list', () => ({ value: [] }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 1_000_000, percent: 38 }, rateLimits: [], cost: { usd: 1.5 } } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('settings.read', () => ({ value: {} }) as never)
  on('session.cwd', () => ({ value: '/repo' }))
  on('process.run', (_$, e) => permRun(e) ?? ({
    value: { exitCode: 0, stdout: e.argv[0] === 'jq' ? jqOut : 'main\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
  }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.render', () => null as never)
  on('command.register', () => ({ value: {} }) as never)
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  wireSession(on)
  on('env.get', configDirEnv)

  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await clock.advance(1000)
  const hint = await $.ui.mount({
    plugin: 'agent-meter',
    surface: 'terminal',
    component: 'PromptHint',
    props: { isDraft: false, isWorking: false, hint: '' },
    viewport: { columns: 162, rows: 40 },
  } as never)
  const lines = (await hint.findAll({ type: 'Text' })).map(t => t.text)
  // msg1은 블록 두 줄을 한 번으로 세고, 경과는 첫 질문부터 잰다
  expect(
    lines.filter(l => /^\s*main\s+opus 5\.5\s+xhigh\s+38%\s+11:03\s+49:59\s+\$0\.90\s+0회\s+2\.0k\s+4\.0k\s+200\.0k\s+20\.0k\s+\$0\.29\s*$/.test(l)),
  ).toHaveLength(1)
})

test('첫 대화 전에는 설정의 기본 권한 모드만큼 표를 왼쪽으로 당긴다', { timeoutMs: 30_000 }, async ($, on) => {
  mock.clock(on)
  on('agent.list', () => ({ value: [] }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 1_000_000, percent: 0 }, rateLimits: [], cost: { usd: 0 } } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('settings.read', () => ({ value: { permissions: { defaultMode: 'bypassPermissions' } } }) as never)
  on('session.cwd', () => ({ value: '/repo' }))
  on('process.run', () => ({
    value: { exitCode: 0, stdout: 'main\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
  }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.render', () => null as never)
  on('command.register', () => ({ value: {} }) as never)
  on('session.start', (_$, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const hint = await $.ui.mount({
    plugin: 'agent-meter',
    surface: 'terminal',
    component: 'PromptHint',
    props: { isDraft: false, isWorking: false, hint: '(shift+tab to cycle) · ← for agents' },
    viewport: { columns: 162, rows: 40 },
  } as never)
  const margins = (await hint.findAll({ type: 'Box' })).map(b => (b.props as { marginLeft?: number }).marginLeft)
  // ⏵⏵ bypass permissions on 24칸 + 엔진이 뒤에 붙이는 ' · ' 3칸
  expect(margins).toContain(-27)
})

test('설정에 기본 모드가 없어도 첫 대화 전에는 --dangerously-skip-permissions로 띄운 권한 모드만큼 표를 왼쪽으로 당긴다', { timeoutMs: 30_000 }, async ($, on) => {
  mock.clock(on)
  on('agent.list', () => ({ value: [] }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 1_000_000, percent: 0 }, rateLimits: [], cost: { usd: 0 } } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('settings.read', () => ({ value: {} }) as never)
  on('session.cwd', () => ({ value: '/repo' }))
  on('process.run', (_$, e) => ({
    value: {
      exitCode: 0,
      stdout: e.argv[0] === 'sh' ? '/Users/me/.local/bin/claude --settings {"a": 1} --dangerously-skip-permissions -c\n' : 'main\n',
      stderr: '',
      isStdoutTruncated: false,
      isStderrTruncated: false,
    },
  }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.render', () => null as never)
  on('command.register', () => ({ value: {} }) as never)
  on('session.start', (_$, e) => ({ cwd: e.cwd }))

  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const hint = await $.ui.mount({
    plugin: 'agent-meter',
    surface: 'terminal',
    component: 'PromptHint',
    props: { isDraft: false, isWorking: false, hint: '(shift+tab to cycle) · ← for agents' },
    viewport: { columns: 162, rows: 40 },
  } as never)
  const margins = (await hint.findAll({ type: 'Box' })).map(b => (b.props as { marginLeft?: number }).marginLeft)
  expect(margins).toContain(-27)
})

// 엔진은 표가 힌트 줄을 대신하는 동안 힌트 내용과 상관없이 권한 모드 표시를 왼쪽에 그린다
for (const [name, hint] of [
  ['백그라운드 셸이 있어 힌트 줄이 작업 관리 안내로 바뀌어도', '1 shell · ↓ to manage'],
  ['응답 중이라 힌트 줄이 중단 안내로 바뀌어도', 'esc to interrupt'],
] as const) {
  test(`${name} 권한 모드 표시 폭만큼 표를 왼쪽으로 당긴다`, { timeoutMs: 30_000 }, async ($, on) => {
    baseHandlers(on, { defaultMode: () => 'bypassPermissions' })
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    const margins = (await (await mountHint($, hint)).findAll({ type: 'Box' })).map(b => (b.props as { marginLeft?: number }).marginLeft)
    expect(margins).toContain(-27)
  })
}

for (const [mode, margin] of [
  ['default', -19],
  ['dontAsk', -18],
] as const) {
  test(`권한 모드가 ${mode}이면 권한 모드 표시 폭(${-margin}칸)만큼 표를 왼쪽으로 당긴다`, { timeoutMs: 30_000 }, async ($, on) => {
    baseHandlers(on, { defaultMode: () => mode })
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    const margins = (await (await mountHint($)).findAll({ type: 'Box' })).map(b => (b.props as { marginLeft?: number }).marginLeft)
    expect(margins).toContain(margin)
  })
}

const pathCases: [string, string, string, string?][] = [
  ['홈 아래 폴더는 홈 부분을 ~로 줄인다', '/Users/user/Downloads/claude-setup-kit', '~/Downloads/claude-setup-kit'],
  ['홈 자체는 ~로 그린다', '/Users/user', '~'],
  ['홈 밖 폴더는 그대로 둔다', '/repo', '/repo'],
  ['홈 이름으로 시작만 하는 다른 폴더는 줄이지 않는다', '/Users/user2/work', '/Users/user2/work'],
  ['Windows 홈 아래 폴더는 \\ 경계로 ~로 줄인다', 'C:\\Users\\user\\work', '~\\work', 'C:\\Users\\user'],
  ['Windows 홈 자체는 ~로 그린다', 'C:\\Users\\user', '~', 'C:\\Users\\user\\'],
  ['Windows 홈 이름으로 시작만 하는 다른 폴더는 줄이지 않는다', 'C:\\Users\\user2\\work', 'C:\\Users\\user2\\work', 'C:\\Users\\user'],
]
for (const [name, cwd, shown, home = '/Users/user'] of pathCases) {
  test(`첫 줄 path: ${name}`, { timeoutMs: 30_000 }, async ($, on) => {
    mock.clock(on)
    on('agent.list', () => ({ value: [] }))
    on('session.usage', () => ({ value: { startedAt: 0, context: { window: 1_000_000, percent: 0 }, rateLimits: [], cost: { usd: 4.14 } } }))
    on('session.model', () => ({ value: 'claude-opus-5-5' }))
    on('settings.read', () => ({ value: {} }) as never)
    on('env.get', () => ({ value: home }))
    on('session.cwd', () => ({ value: cwd }))
    on('process.run', () => ({
      value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
    }))
    on('ui.status', () => ({ value: undefined }))
    on('ui.render', () => null as never)
    on('command.register', () => ({ value: {} }) as never)
    on('session.start', (_$, e) => ({ cwd: e.cwd }))

    await $.session.start({ cwd, surface: 'terminal', isInteractive: true })
    const hint = await $.ui.mount({
      plugin: 'agent-meter',
      surface: 'terminal',
      component: 'PromptHint',
      props: { isDraft: false, isWorking: false, hint: 'hint' },
      viewport: { columns: 162, rows: 40 },
    } as never)
    const texts = (await hint.findAll({ type: 'Text' })).map(t => t.text)
    expect(texts.filter(t => t === `total $4.14 | branch - | path ${shown}`)).toHaveLength(1)
  })
}

for (const [name, options, isWarmed] of [
  ['꺼 두면', { keep_alive: false }, false],
  ['켜 두면', { keep_alive: true }, true],
  ['정하지 않아 기본값이면', {}, true],
] as const) {
  test(`서브에이전트가 도는 중 keep_alive를 ${name} ${isWarmed ? '메인 캐시를 연장한다' : '연장하지 않는다'} (어느 쪽도 알림은 없다)`, { timeoutMs: 30_000, options }, async ($, on) => {
    const clock = mock.clock(on)
    const toasts: string[] = []
    let forks = 0
    on('agent.list', () => ({ value: [{ id: 'a1', type: 'sonnet-medium', description: '문서 검수', status: 'running' as const }] }))
    on('env.get', configDirEnv)
    on('session.usage', () => ({ value: { startedAt: 0, context: { window: 1_000_000, percent: 38 }, rateLimits: [], cost: { usd: 1.5 } } }))
    on('session.model', () => ({ value: 'claude-opus-5-5' }))
    on('settings.read', () => ({ value: {} }) as never)
    on('session.cwd', () => ({ value: '/repo' }))
    on('process.run', (_$, e) => permRun(e) ?? ({ value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
    on('ui.status', () => ({ value: undefined }))
    on('ui.toast', (_$, e) => {
      toasts.push(e.text)
      return { value: undefined }
    })
    on('ui.notify', () => ({ value: { isSent: true, channel: 'terminal_bell' } }) as never)
    on('ui.render', () => null as never)
    on('model.fork', () => {
      forks += 1
      return { value: { isAnswered: true, text: 'ok', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 113_000, cache_creation_input_tokens: 0 } } } as never
    })
    on('command.register', () => ({ value: {} }) as never)
    on('session.start', (_$, e) => ({ cwd: e.cwd }))
    on('turn.complete', () => ({ text: '' }))
    wireSession(on)
    on('turn.step', async function* (_$, e) {
      await clock.advance(2000)
      return { turnId: e.turnId, index: e.index, answer: '', toolUses: [] as never, stopReason: 'end_turn', usage: usage('claude-opus-5-5') }
    })

    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    await clock.advance(1000)
    for await (const _ of $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', effort: 'medium', messageCount: 1 })) {
    }
    await clock.advance(57 * 60_000)

    expect(forks).toBe(isWarmed ? 1 : 0)
    expect(toasts).toEqual([])
  })
}

// 메인이 5분 캐시인 세션에서 요청 하나를 보낸 직후까지 만든다. 서브에이전트가 도는지와 연장 요청의 응답을 고른다.
async function startFiveMinuteMain($: Parameters<Parameters<typeof test>[2]>[0], on: Parameters<Parameters<typeof test>[2]>[1], opts: { isAgentRunning: boolean; forkUsage?: { cache_read_input_tokens: number; cache_creation_input_tokens: number } }) {
  const clock = mock.clock(on)
  const toasts: string[] = []
  const state = { forks: 0 }
  on('agent.list', () => ({ value: opts.isAgentRunning ? [{ id: 'a1', type: 'sonnet-medium', description: '문서 검수', status: 'running' as const }] : [] }))
  on('env.get', configDirEnv)
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 1_000_000, percent: 38 }, rateLimits: [], cost: { usd: 1.5 } } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('settings.read', () => ({ value: {} }) as never)
  on('session.cwd', () => ({ value: '/repo' }))
  on('process.run', (_$, e) => permRun(e) ?? ({
    value: { exitCode: e.argv.some(a => a.includes('ephemeral_5m')) ? 0 : 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
  }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', (_$, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.notify', () => ({ value: { isSent: true, channel: 'terminal_bell' } }) as never)
  on('ui.render', () => null as never)
  on('model.fork', () => {
    state.forks += 1
    const u = opts.forkUsage ?? { cache_read_input_tokens: 113_000, cache_creation_input_tokens: 0 }
    return { value: { isAnswered: true, text: 'ok', usage: { input_tokens: 10, output_tokens: 5, ...u } } } as never
  })
  on('command.register', () => ({ value: {} }) as never)
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('turn.complete', () => ({ text: '' }))
  wireSession(on)
  on('turn.step', async function* (_$, e) {
    await clock.advance(2000)
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [] as never, stopReason: 'end_turn', usage: usage('claude-opus-5-5') }
  })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await clock.advance(1000)
  for await (const _ of $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', effort: 'medium', messageCount: 1 })) {
  }
  const mainRow = async () => {
    const m = await mountHint($)
    return (await m.findAll({ type: 'Text' })).map(t => t.text).find(l => /^\s*main\s/.test(l)) ?? ''
  }
  return { clock, toasts, state, mainRow }
}

test('5분 캐시 메인은 응답 직후 2분이 지나도 알림도 연장도 없다', { timeoutMs: 30_000 }, async ($, on) => {
  const { clock, toasts, state, mainRow } = await startFiveMinuteMain($, on, { isAgentRunning: true })
  await clock.advance(2 * 60_000)
  expect(await mainRow()).toMatch(/\s[34]:\d\d\s/)
  expect(toasts).toEqual([])
  expect(state.forks).toBe(0)
})

test('5분 캐시 메인은 만료 1분 전에 연장하고 연장 비용을 메인 비용에 더한다', { timeoutMs: 30_000 }, async ($, on) => {
  const { clock, toasts, state, mainRow } = await startFiveMinuteMain($, on, { isAgentRunning: true })
  await clock.advance(3 * 60_000)
  expect(state.forks).toBe(0)
  const before = Number(/\$(\d+\.\d\d)\s*$/.exec(await mainRow())?.[1])
  await clock.advance(60_000)
  expect(state.forks).toBe(1)
  expect(toasts).toEqual([])
  // 113000*0.2 + 10*4 + 5*20 = $0.02
  const after = Number(/\$(\d+\.\d\d)\s*$/.exec(await mainRow())?.[1])
  expect(after - before).toBeGreaterThan(0.005)
  expect(after - before).toBeLessThan(0.035)
})

test('5분 캐시 메인은 서브에이전트가 없으면 만료 직전에도 연장하지 않는다', { timeoutMs: 30_000 }, async ($, on) => {
  const { clock, state } = await startFiveMinuteMain($, on, { isAgentRunning: false })
  await clock.advance(4 * 60_000)
  expect(state.forks).toBe(0)
})

test('연장 요청이 캐시를 읽지 못하면 그 요청의 비용을 메인 비용에 더한다', { timeoutMs: 30_000 }, async ($, on) => {
  const { clock, toasts, state, mainRow } = await startFiveMinuteMain($, on, {
    isAgentRunning: true,
    forkUsage: { cache_read_input_tokens: 0, cache_creation_input_tokens: 113_000 },
  })
  const before = Number(/\$(\d+\.\d\d)\s*$/.exec(await mainRow())?.[1])
  await clock.advance(4 * 60_000)
  expect(state.forks).toBe(1)
  // 113000토큰 캐시 쓰기는 $0.5 이상이다
  const after = Number(/\$(\d+\.\d\d)\s*$/.exec(await mainRow())?.[1])
  expect(after - before).toBeGreaterThan(0.5)
})

// 엔진이 /clear 뒤 상태를 비우는 것과 같은 상황을 만들려고, 상태를 직접 비우는 대신 권한 모드가 아직 없는 채로 시작한다
function baseHandlers(on: Parameters<Parameters<typeof test>[2]>[1], extra: { defaultMode?: () => string | undefined; env?: Record<string, string>; mode?: () => string } = {}) {
  const clock = mock.clock(on)
  on('agent.list', () => ({ value: [] }))
  on('env.get', (_$, e) => {
    const name = (e as { name?: string }).name ?? ''
    return { value: extra.env?.[name] } as never
  })
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 1_000_000, percent: 0 }, rateLimits: [], cost: { usd: 0 } } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('settings.read', () => ({ value: extra.defaultMode?.() ? { permissions: { defaultMode: extra.defaultMode() } } : {} }) as never)
  on('session.cwd', () => ({ value: '/repo' }))
  on('process.run', (_$, e) => permRun(e, extra.mode?.()) ?? ({ value: { exitCode: 0, stdout: 'main\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('ui.status', () => ({ value: undefined }))
  // 표를 그리지 않고 next(e)로 넘기면 여기까지 와서 이 표시가 그려진다
  on('ui.render', () => ({ type: 'Text', props: {}, children: ['표시 숨김'] }) as never)
  on('command.register', () => ({ value: {} }) as never)
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  return clock
}

async function mountHint($: Parameters<Parameters<typeof test>[2]>[0], hint = '(shift+tab to cycle) · ← for agents') {
  const m = await $.ui.mount({
    plugin: 'agent-meter',
    surface: 'terminal',
    component: 'PromptHint',
    props: { isDraft: false, isWorking: false, hint },
    viewport: { columns: 162, rows: 40 },
  } as never)
  return m
}

test('권한 모드 상태가 빈 값이면 다음 갱신 뒤 표를 권한 모드 표시 폭(-27)만큼 당긴다', { timeoutMs: 30_000 }, async ($, on) => {
  // 첫 갱신 때는 설정에 기본 모드가 없어 0, 그 뒤 기본 모드가 생기는 것으로 /clear 뒤 값이 비었다가 채워지는 흐름을 흉내 낸다
  let mode: string | undefined
  const clock = baseHandlers(on, { defaultMode: () => mode })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const margin = async () => (await (await mountHint($)).findAll({ type: 'Box' })).map(b => (b.props as { marginLeft?: number }).marginLeft)
  expect(await margin()).not.toContain(-27)

  mode = 'bypassPermissions'
  await clock.advance(6000)
  expect(await margin()).toContain(-27)
})

test('저장소에 숨김이 남아 있으면 상태가 비어 있어도 표를 그리지 않고, /meter로 다시 켠다', { timeoutMs: 30_000 }, async ($, on) => {
  baseHandlers(on)
  // /clear 뒤처럼 상태의 isHidden은 기본값 false인데 저장소에는 숨김이 남아 있는 경우
  mock.store(on, { isHidden: true })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  expect((await (await mountHint($)).findAll({ type: 'Text' })).map(t => t.text)).toEqual(['표시 숨김'])

  const result = await $.command.run({ command: 'meter', args: '' } as never)
  expect(JSON.stringify(result)).toContain('켰습니다')
  const texts = (await (await mountHint($)).findAll({ type: 'Text' })).map(t => t.text)
  expect(texts.some(t => /^\s*agent\s+model\s/.test(t))).toBe(true)
})

test('/meter로 숨기면 표가 사라진다', { timeoutMs: 30_000 }, async ($, on) => {
  baseHandlers(on)
  mock.store(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const result = await $.command.run({ command: 'meter', args: '' } as never)
  expect(JSON.stringify(result)).toContain('숨겼습니다')
  expect((await (await mountHint($)).findAll({ type: 'Text' })).map(t => t.text)).toEqual(['표시 숨김'])
})

async function headText($: Parameters<Parameters<typeof test>[2]>[0]) {
  const texts = (await (await mountHint($)).findAll({ type: 'Text' })).map(t => t.text)
  return texts.find(t => /^\s*agent\s+model\s/.test(t)) ?? ''
}

const TOKEN_HEADS = ['입력', '출력', '캐시읽기', '캐시쓰기']

for (const [name, stored, isShown] of [
  ['저장값이 없으면', undefined, true],
  ['저장값 true이면', true, true],
  ['저장값 false이면', false, false],
] as const) {
  test(`${name} 토큰 열을 ${isShown ? '그린다' : '뺀다'}`, { timeoutMs: 30_000 }, async ($, on) => {
    baseHandlers(on)
    mock.store(on, stored === undefined ? {} : { isTokensShown: stored })
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    const head = await headText($)
    for (const h of ['model', 'effort', 'context', '경과', '캐시', '재캐시', '캐시만료', '비용']) expect(head).toContain(h)
    for (const h of TOKEN_HEADS) expect(head.includes(h)).toBe(isShown)
  })
}

test('/meter tokens는 지금 보이는 상태를 뒤집고 표를 바로 다시 그리며 /meter로 표 전체를 숨겨도 저장값은 그대로다', { timeoutMs: 30_000 }, async ($, on) => {
  baseHandlers(on)
  mock.store(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  for (const h of TOKEN_HEADS) expect(await headText($)).toContain(h)

  const off = await $.command.run({ command: 'meter', args: ' tokens ' } as never)
  expect(JSON.stringify(off)).toContain('토큰 열을 숨겼습니다.')
  expect(await headText($)).not.toContain('입력')

  const on1 = await $.command.run({ command: 'meter', args: 'tokens' } as never)
  expect(JSON.stringify(on1)).toContain('토큰 열을 켰습니다.')
  for (const h of TOKEN_HEADS) expect(await headText($)).toContain(h)

  await $.command.run({ command: 'meter', args: 'tokens' } as never)
  await $.command.run({ command: 'meter', args: '' } as never)
  expect((await (await mountHint($)).findAll({ type: 'Text' })).map(t => t.text)).toEqual(['표시 숨김'])
  await $.command.run({ command: 'meter', args: '' } as never)
  expect(await headText($)).not.toContain('입력')
})

test('/meter에 모르는 인자가 오면 표와 토큰 열을 건드리지 않고 쓸 수 있는 인자를 알려 준다', { timeoutMs: 30_000 }, async ($, on) => {
  baseHandlers(on)
  mock.store(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const result = await $.command.run({ command: 'meter', args: 'foo' } as never)
  expect(JSON.stringify(result)).toContain('tokens')
  const head = await headText($)
  expect(head).toContain('agent')
  for (const h of TOKEN_HEADS) expect(head).toContain(h)
})

// 파일이 두 배 요율일 때 opus의 비용: (1000*8 + 10000*16 + 100000*0.4 + 2000*40)/1e6 = 0.288
// 내장 요율일 때: (1000*4 + 10000*8 + 100000*0.2 + 2000*20)/1e6 = 0.144
const RATES_DIR = '/cfg'
const RATES_FILE = `${RATES_DIR}/subagent-system/rates.json`
const doubledOpus = { 'claude-opus-5-5': { input: 8, write5m: 10, write1h: 16, cacheRead: 0.4, output: 40 } }

type RatesFile = { text: string; mtimeMs: number } | null

async function mainCost($: Parameters<Parameters<typeof test>[2]>[0], on: Parameters<Parameters<typeof test>[2]>[1], file: () => RatesFile, env: Record<string, string> = { CLAUDE_CONFIG_DIR: RATES_DIR }, path = RATES_FILE, model = 'claude-opus-5-5') {
  const clock = baseHandlers(on, { env })
  const reads: string[] = []
  on('fs.stat', (_$, e) => {
    const f = (e as { path: string }).path === path ? file() : null
    return (f ? { value: { kind: 'file', size: f.text.length, mtimeMs: f.mtimeMs, isLink: false } } : { deny: 'ENOENT' }) as never
  })
  on('fs.read', (_$, e) => {
    const f = file()
    reads.push((e as { path: string }).path)
    return (f ? { value: f.text } : { deny: 'ENOENT' }) as never
  })
  on('turn.step', async function* (_$, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [] as never, stopReason: 'end_turn', usage: usage(model) }
  })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const step = async (turnId: string) => {
    for await (const _ of $.turn.step({ turnId, index: 0, model, effort: 'medium', messageCount: 1 })) {
    }
    await clock.advance(1000)
    const texts = (await (await mountHint($)).findAll({ type: 'Text' })).map(t => t.text)
    return /\s(≈?\$[\d.]+|\?)\s*$/.exec(texts.find(t => /^\s*main\s/.test(t)) ?? '')?.[1]
  }
  return { clock, reads, step }
}

test('요율 파일이 있으면 내장값 대신 그 값으로 비용을 계산한다', { timeoutMs: 30_000 }, async ($, on) => {
  const { step } = await mainCost($, on, () => ({ text: JSON.stringify({ _unit: '설명', ...doubledOpus }), mtimeMs: 1 }))
  expect(await step('t1')).toBe('$0.29')
})

test('요율 파일이 없으면 내장값으로 계산한다', { timeoutMs: 30_000 }, async ($, on) => {
  const { step } = await mainCost($, on, () => null)
  expect(await step('t1')).toBe('$0.14')
})

test('요율 파일이 깨졌으면 내장값으로 계산한다', { timeoutMs: 30_000 }, async ($, on) => {
  const { step } = await mainCost($, on, () => ({ text: '{ 깨진 json', mtimeMs: 1 }))
  expect(await step('t1')).toBe('$0.14')
})

test('요율 파일에 쓸 수 있는 모델이 하나도 없으면 내장값으로 계산한다', { timeoutMs: 30_000 }, async ($, on) => {
  const { step } = await mainCost($, on, () => ({ text: JSON.stringify({ 'claude-opus-5-5': { input: 8 } }), mtimeMs: 1 }))
  expect(await step('t1')).toBe('$0.14')
})

test('요율 파일에 그 모델이 없으면 비용을 모르는 것으로 두고 내장값으로 채우지 않는다', { timeoutMs: 30_000 }, async ($, on) => {
  const other = { 'claude-sonnet-5-5': { input: 2, write5m: 2.5, write1h: 4, cacheRead: 0.1, output: 10 } }
  const { step } = await mainCost($, on, () => ({ text: JSON.stringify(other), mtimeMs: 1 }))
  expect(await step('t1')).toBe('?')
})

test('CLAUDE_CONFIG_DIR이 없으면 HOME 아래 .claude의 요율 파일을 읽는다', { timeoutMs: 30_000 }, async ($, on) => {
  const { step, reads } = await mainCost($, on, () => ({ text: JSON.stringify(doubledOpus), mtimeMs: 1 }), { HOME: '/home/u/' }, '/home/u/.claude/subagent-system/rates.json')
  expect(await step('t1')).toBe('$0.29')
  expect(reads).toEqual(['/home/u/.claude/subagent-system/rates.json'])
})

test('요율 파일의 수정 시각이 그대로면 다시 읽지 않고, 바뀌면 새 값을 쓴다', { timeoutMs: 30_000 }, async ($, on) => {
  let file: RatesFile = { text: JSON.stringify(doubledOpus), mtimeMs: 1 }
  const { clock, reads, step } = await mainCost($, on, () => file)
  expect(await step('t1')).toBe('$0.29')
  await clock.advance(30_000)
  expect(reads).toHaveLength(1)

  file = { text: JSON.stringify({ 'claude-opus-5-5': { input: 4, write5m: 5, write1h: 8, cacheRead: 0.2, output: 20 } }), mtimeMs: 2 }
  await clock.advance(6000)
  expect(reads).toHaveLength(2)
  // 새 요율은 다음 요청부터 적용되어 합계가 0.288 + 0.144가 된다
  expect(await step('t2')).toBe('$0.43')
})

for (const [model, label, percentText, answeredModel = model] of [
  ['claude-sonnet-5-5', 'sonnet 5\\.5', '11%'],
  ['claude-sonnet-4-6', 'sonnet 4\\.6', '56%'],
  ['claude-sonnet-4-6[1m]', 'sonnet 4\\.6', '11%'],
  ['claude-haiku-4-5-20251001', 'haiku 4\\.5', '56%'],
  ['claude-opus-4-5', 'opus 4\\.5', '56%'],
  ['us.anthropic.claude-sonnet-4-5-20250929-v1:0', 'sonnet 4\\.5', '56%'],
  // 응답의 모델 이름에는 요청한 [1m]이 없을 수 있다
  ['claude-sonnet-4-6[1m]', 'sonnet 4\\.6', '11%', 'claude-sonnet-4-6'],
] as [string, string, string, string?][]) {
  test(`서브에이전트 문맥 사용률의 분모는 요청 ${model}에 응답 ${answeredModel}이면 ${percentText === '11%' ? '1M' : '200K'}로 센다`, { timeoutMs: 30_000 }, async ($, on) => {
    const clock = mock.clock(on)
    on('agent.list', () => ({ value: [{ id: 'a1', type: 'sonnet-medium', description: '문서 검수', status: 'running' as const }] }))
    on('session.usage', () => ({ value: { startedAt: 0, context: { window: 1_000_000, percent: 38 }, rateLimits: [], cost: { usd: 1.5 } } }))
    on('session.model', () => ({ value: 'claude-opus-5-5' }))
    on('settings.read', () => ({ value: {} }) as never)
    on('session.cwd', () => ({ value: '/repo' }))
    on('process.run', (_$, e) => permRun(e) ?? ({
      value: { exitCode: e.argv[0] === 'git' ? 0 : 1, stdout: 'main\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
    }))
    on('ui.status', () => ({ value: undefined }))
    on('ui.toast', () => ({ value: undefined }))
    on('ui.notify', () => ({ value: { isSent: true, channel: 'terminal_bell' } }) as never)
    on('ui.render', () => null as never)
    on('command.register', () => ({ value: {} }) as never)
    on('session.start', (_$, e) => ({ cwd: e.cwd }))
    on('turn.complete', () => ({ text: '' }))
    wireSession(on)
    on('turn.step', async function* (_$, e) {
      return {
        turnId: e.turnId,
        index: e.index,
        answer: '',
        toolUses: [{ id: 'u1', name: 'Read', input: {} }] as never,
        stopReason: 'end_turn',
        usage: usage(answeredModel),
      }
    })
    await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
    for await (const _ of $.turn.step({ turnId: 't1', index: 0, model, effort: 'low', messageCount: 1, agentId: 'a1' })) {
    }
    await clock.advance(1000)
    const texts = (await (await mountHint($)).findAll({ type: 'Text' })).map(t => t.text)
    // usage는 입력 1000 + 캐시 읽기 100000 + 캐시 쓰기 10000 + 출력 2000 = 113000
    expect(texts.filter(l => new RegExp(`^\\s*문서 검수\\s+${label}\\s+low\\s+${percentText}\\s`).test(l))).toHaveLength(1)
  })
}

// 1시간 캐시 메인이 요청을 하나 보낸 뒤 분 단위로 시간을 보내고 session.compact를 불러 본다.
// 압축이 막히면 { skip }, 통과하면 테스트가 맨 아래에 둔 응답(messages)이 돌아온다.
type CompactCase = {
  trigger?: string
  agentId?: string
  isAgentRunning?: boolean
  keepAlive?: boolean
  idleMinutes?: number
  tokens?: number
  breakdown?: { rawMaxTokens: number; autoCompactThreshold?: number } | null
  // 연장 요청의 결과: 기본은 캐시를 읽음, cold는 캐시를 못 읽음, throw는 요청이 거절됨, null은 엔진이 응답 없이 끝냄
  fork?: 'ok' | 'cold' | 'throw' | 'null'
}

async function compactAfterIdle($: Parameters<Parameters<typeof test>[2]>[0], on: Parameters<Parameters<typeof test>[2]>[1], c: CompactCase) {
  const clock = mock.clock(on)
  const toasts: string[] = []
  const state = { isAgentRunning: c.isAgentRunning !== false, agentListCalls: 0, forks: 0, forkResult: c.fork ?? 'ok' }
  const hasTokens = 'tokens' in c ? c.tokens : 300_000
  const breakdown = 'breakdown' in c ? c.breakdown : { rawMaxTokens: 400_000, autoCompactThreshold: 380_000 }
  on('agent.list', () => {
    state.agentListCalls += 1
    return { value: state.isAgentRunning ? [{ id: 'a1', type: 'sonnet-medium', description: '문서 검수', status: 'running' as const }] : [] }
  })
  on('env.get', configDirEnv)
  on('session.usage', () => ({
    value: { startedAt: 0, context: { window: 1_000_000, tokens: hasTokens, percent: 30, ...(breakdown ? { breakdown } : {}) }, rateLimits: [], cost: { usd: 1.5 } },
  }) as never)
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('settings.read', () => ({ value: {} }) as never)
  on('session.cwd', () => ({ value: '/repo' }))
  on('process.run', (_$, e) => permRun(e) ?? ({ value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', (_$, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.notify', () => ({ value: { isSent: true, channel: 'terminal_bell' } }) as never)
  on('ui.render', () => null as never)
  on('model.fork', () => {
    state.forks += 1
    if (state.forkResult === 'throw') throw new Error('blocked')
    if (state.forkResult === 'null') return { value: null } as never
    const read = state.forkResult === 'cold' ? 0 : 113_000
    return { value: { isAnswered: true, text: 'ok', usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: read, cache_creation_input_tokens: read === 0 ? 113_000 : 0 } } } as never
  })
  on('command.register', () => ({ value: {} }) as never)
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('turn.complete', () => ({ text: '' }))
  wireSession(on)
  on('turn.step', async function* (_$, e) {
    await clock.advance(2000)
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [] as never, stopReason: 'end_turn', usage: usage('claude-opus-5-5') }
  })
  on('session.compact', () => ({ messages: [{ role: 'user', text: 'kept', toolUses: [] }] }) as never)

  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await clock.advance(1000)
  for await (const _ of $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', effort: 'medium', messageCount: 1 })) {
  }
  await clock.advance((c.idleMinutes ?? 51) * 60_000)
  const compact = () => ($.session.compact as (input: unknown) => Promise<{ skip?: string }>)({ trigger: c.trigger ?? 'auto', messages: [{ role: 'user', text: 'hi', toolUses: [] }], ...(c.agentId ? { agentId: c.agentId } : {}) })
  const result = await compact()
  return { result, toasts: toasts.filter(t => t.includes('유휴 압축')), compact, state, allToasts: toasts, clock }
}

for (const [name, c, isSkipped] of [
  ['메인이 51분 유휴이고 서브에이전트가 도는 중 대화가 임계 기준보다 작은 auto 압축', {}, true],
  ['같은 조건의 precompute 압축', { trigger: 'precompute' }, true],
  ['서브에이전트가 없으면', { isAgentRunning: false }, false],
  ['keep_alive가 꺼져 있으면', { keepAlive: false }, false],
  ['서브에이전트 자신의 압축(agentId 있음)이면', { agentId: 'a1' }, false],
  ['유휴가 50분 미만이면', { idleMinutes: 49 }, false],
  ['사람이 직접 누른 manual 압축이면', { trigger: 'manual' }, false],
  ['대화가 임계 기준의 90%에 가까우면', { tokens: 350_000 }, false],
  ['대화 크기(tokens)가 없으면', { tokens: undefined }, false],
  ['압축 기준(breakdown)을 읽을 수 없으면', { breakdown: null }, false],
] as [string, CompactCase, boolean][]) {
  test(`${name} 유휴 압축을 ${isSkipped ? '건너뛰고 알린다' : '막지 않는다'}`, { timeoutMs: 30_000, options: { keep_alive: c.keepAlive ?? true } }, async ($, on) => {
    const { result, toasts } = await compactAfterIdle($, on, c)
    if (isSkipped) {
      expect(result.skip).toBeDefined()
      expect(toasts).toEqual(['서브에이전트 실행 중이라 유휴 압축을 건너뛰었습니다'])
    } else {
      expect(result.skip).toBeUndefined()
      expect(toasts).toEqual([])
    }
  })
}

const SKIP_TOAST = '서브에이전트 실행 중이라 유휴 압축을 건너뛰었습니다'

test('keep_alive가 꺼져 있으면 실행 중인 에이전트 목록을 읽지 않고 연장 요청도 건너뛰기도 없다', { timeoutMs: 30_000, options: { keep_alive: false } }, async ($, on) => {
  const { result, compact, state, allToasts } = await compactAfterIdle($, on, { idleMinutes: 57 })
  expect((await compact()).skip).toBeUndefined()
  expect(result.skip).toBeUndefined()
  expect(state.agentListCalls).toBe(0)
  expect(state.forks).toBe(0)
  expect(allToasts.filter(t => t.includes(SKIP_TOAST))).toEqual([])
})

test('연장 요청이 응답은 왔는데 캐시를 읽지 못하면 그 세션에서는 연장과 유휴 압축 건너뛰기를 멈추고 한 번만 알린다', { timeoutMs: 30_000, options: { keep_alive: true } }, async ($, on) => {
  const { result, compact, state, allToasts } = await compactAfterIdle($, on, { idleMinutes: 57, fork: 'cold' })
  expect(state.forks).toBe(1)
  expect(result.skip).toBeUndefined()
  expect((await compact()).skip).toBeUndefined()
  const stopped = allToasts.filter(t => t.includes('keep-alive를 끕니다'))
  expect(stopped).toHaveLength(1)
  expect(stopped[0]).toContain('/config')
  expect(allToasts.filter(t => t.includes(SKIP_TOAST))).toEqual([])
})

async function mainRequest($: Parameters<Parameters<typeof test>[2]>[0]) {
  for await (const _ of $.turn.step({ turnId: `t-${Math.random()}`, index: 0, model: 'claude-opus-5-5', effort: 'medium', messageCount: 1 })) {
  }
}

for (const fork of ['throw', 'null'] as const) {
  test(`연장 요청이 ${fork === 'throw' ? '오류를 던져도' : '응답 없이 끝나도'} 한 번으로는 멈추지 않고 알림도 없으며, 연달아 되풀이되면 멈추고 한 번만 알린다`, { timeoutMs: 30_000, options: { keep_alive: true } }, async ($, on) => {
    const { state, allToasts, clock } = await compactAfterIdle($, on, { idleMinutes: 57, fork })
    expect(state.forks).toBe(1)
    expect(allToasts.filter(t => t !== SKIP_TOAST)).toEqual([])
    await mainRequest($)
    await clock.advance(57 * 60_000)
    expect(state.forks).toBe(2)
    const stopped = allToasts.filter(t => t.includes('keep-alive를 끕니다'))
    expect(stopped).toHaveLength(1)
    await mainRequest($)
    await clock.advance(57 * 60_000)
    expect(state.forks).toBe(2)
  })
}

test('연장이 한 번 실패한 뒤 성공하면 실패 횟수를 세던 것을 지워 다음 실패 한 번으로 멈추지 않는다', { timeoutMs: 30_000, options: { keep_alive: true } }, async ($, on) => {
  const { state, allToasts, clock } = await compactAfterIdle($, on, { idleMinutes: 57, fork: 'null' })
  expect(state.forks).toBe(1)
  state.forkResult = 'ok'
  await mainRequest($)
  await clock.advance(57 * 60_000)
  expect(state.forks).toBe(2)
  state.forkResult = 'null'
  await mainRequest($)
  await clock.advance(57 * 60_000)
  expect(state.forks).toBe(3)
  expect(allToasts.filter(t => t.includes('keep-alive를 끕니다'))).toEqual([])
})

test('유휴 압축 건너뛰기 알림은 서브에이전트를 한 번 기다리는 동안 한 번만 띄우고 다음 기다림에는 다시 띄운다', { timeoutMs: 30_000, options: { keep_alive: true } }, async ($, on) => {
  const { result, compact, state, allToasts, clock } = await compactAfterIdle($, on, {})
  const skipToasts = () => allToasts.filter(t => t === SKIP_TOAST).length
  expect(result.skip).toBeDefined()
  expect((await compact()).skip).toBeDefined()
  expect(skipToasts()).toBe(1)
  state.isAgentRunning = false
  expect((await compact()).skip).toBeUndefined()
  await mainRequest($)
  state.isAgentRunning = true
  await clock.advance(51 * 60_000)
  expect((await compact()).skip).toBeDefined()
  expect(skipToasts()).toBe(2)
})

test('시계, 타이머, 명령 등록, 상태줄 호출이 거절돼도 훅이 오류로 끝나지 않고 표는 로컬 시각으로 그린다', { timeoutMs: 30_000 }, async ($, on) => {
  const denied = { clockNow: 0 }
  on('clock.now', () => {
    denied.clockNow += 1
    throw new Error('blocked')
  })
  on('clock.every', () => {
    throw new Error('blocked')
  })
  on('command.register', () => {
    throw new Error('blocked')
  })
  on('ui.status', () => {
    throw new Error('blocked')
  })
  on('agent.list', () => ({ value: [] }))
  on('env.get', configDirEnv)
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 1_000_000, percent: 38 }, rateLimits: [], cost: { usd: 1.5 } } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('settings.read', () => ({ value: {} }) as never)
  on('session.cwd', () => ({ value: '/repo' }))
  on('process.run', (_$, e) => permRun(e) ?? ({ value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.notify', () => ({ value: { isSent: true, channel: 'terminal_bell' } }) as never)
  on('ui.render', () => null as never)
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('turn.complete', () => ({ text: '' }))
  wireSession(on)
  on('turn.step', async function* (_$, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [] as never, stopReason: 'end_turn', usage: usage('claude-opus-5-5') }
  })
  on('session.compact', () => ({ messages: [{ role: 'user', text: 'kept', toolUses: [] }] }) as never)

  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  for await (const _ of $.turn.step({ turnId: 't1', index: 0, model: 'claude-opus-5-5', effort: 'medium', messageCount: 1 })) {
  }
  const compact = await ($.session.compact as (input: unknown) => Promise<{ skip?: string }>)({ trigger: 'auto', messages: [{ role: 'user', text: 'hi', toolUses: [] }] })
  expect(compact.skip).toBeUndefined()
  const hint = await $.ui.mount({
    plugin: 'agent-meter',
    surface: 'terminal',
    component: 'PromptHint',
    props: { isDraft: false, isWorking: false, hint: '⏵⏵ bypass permissions on (shift+tab to cycle)' },
    viewport: { columns: 162, rows: 40 },
  } as never)
  const lines = (await hint.findAll({ type: 'Text' })).map(t => t.text)
  expect(lines.some(l => /^\s*main\s+opus 5\.5\s/.test(l))).toBe(true)
  // 한 번 거절된 시계는 그 세션에서 다시 부르지 않는다
  expect(denied.clockNow).toBe(1)
})

test('/clear로 세션이 끝나면 연장 정지 표시가 새 세션에 남지 않고 유휴 압축 건너뛰기가 다시 동작한다', { timeoutMs: 30_000, options: { keep_alive: true } }, async ($, on) => {
  on('session.end', () => ({ sessionId: 's1' }) as never)
  const { compact, state, clock, allToasts } = await compactAfterIdle($, on, { idleMinutes: 57, fork: 'cold' })
  expect(state.forks).toBe(1)
  expect(allToasts.some(t => t.includes('keep-alive를 끕니다'))).toBe(true)
  expect((await compact()).skip).toBeUndefined()
  await ($.session.end as (i: unknown) => Promise<unknown>)({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  await mainRequest($)
  await clock.advance(51 * 60_000)
  expect((await compact()).skip).toBeDefined()
})

test('거절돼 켜진 시계 표시도 /clear로 세션이 끝나면 지워진다', { timeoutMs: 30_000 }, async ($, on) => {
  let clockCalls = 0
  let isDenied = true
  on('clock.now', () => {
    clockCalls += 1
    if (isDenied) throw new Error('blocked')
    return { value: 1_000 }
  })
  on('clock.every', () => ({ value: undefined }) as never)
  on('command.register', () => ({ value: {} }) as never)
  on('ui.status', () => ({ value: undefined }))
  on('agent.list', () => ({ value: [] }))
  on('env.get', configDirEnv)
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 1_000_000, percent: 38 }, rateLimits: [], cost: { usd: 1.5 } } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('settings.read', () => ({ value: {} }) as never)
  on('session.cwd', () => ({ value: '/repo' }))
  on('process.run', (_$, e) => permRun(e) ?? ({ value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('ui.render', () => null as never)
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('session.end', () => ({ sessionId: 's1' }) as never)
  wireSession(on)
  on('turn.step', async function* (_$, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [] as never, stopReason: 'end_turn', usage: usage('claude-opus-5-5') }
  })
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  await mainRequest($)
  expect(clockCalls).toBe(1)
  isDenied = false
  await mainRequest($)
  expect(clockCalls).toBe(1)
  await ($.session.end as (i: unknown) => Promise<unknown>)({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  await mainRequest($)
  expect(clockCalls).toBeGreaterThan(1)
})

test('건너뛰기 알림은 압축이 불리지 않는 사이에 메인이 요청을 보내도 다음 기다림에서 다시 뜬다', { timeoutMs: 30_000, options: { keep_alive: true } }, async ($, on) => {
  const { result, compact, state, allToasts, clock } = await compactAfterIdle($, on, {})
  expect(result.skip).toBeDefined()
  state.isAgentRunning = false
  await mainRequest($)
  state.isAgentRunning = true
  await clock.advance(51 * 60_000)
  expect((await compact()).skip).toBeDefined()
  expect(allToasts.filter(t => t === SKIP_TOAST)).toHaveLength(2)
})

// 흉내 시계를 수십 분 돌려 혼자서도 20초 안팎이 걸려, 컴퓨터에 부하가 크면 30초 제한에 걸려 실패처럼 보인다
test('차례를 끝내고 뒤 작업을 기다리는 서브에이전트는 표에 남기고 경과 칸에 대기 분을 쓴다', { timeoutMs: 90_000 }, async ($, on) => {
  const clock = mock.clock(on)
  let status: 'running' | 'waiting' | 'completed' = 'running'
  on('agent.list', () => {
    return { value: [{ id: 'a1', type: 'sonnet-medium', description: '문서 검수', status }] }
  })
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 1_000_000, percent: 38 }, rateLimits: [], cost: { usd: 1.5 } } }))
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('settings.read', () => ({ value: {} }) as never)
  on('session.cwd', () => ({ value: '/repo' }))
  on('process.run', (_$, e) => permRun(e) ?? ({ value: { exitCode: 0, stdout: 'main\n', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.notify', () => ({ value: { isSent: true, channel: 'terminal_bell' } }) as never)
  on('ui.render', () => null as never)
  on('model.fork', () => ({ value: { isAnswered: false } }) as never)
  on('command.register', () => ({ value: {} }) as never)
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  on('turn.complete', () => ({ text: '' }))
  wireSession(on)
  on('env.get', configDirEnv)
  on('turn.step', async function* (_$, e) {
    await clock.advance(1000)
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [] as never, stopReason: 'end_turn', usage: usage('claude-sonnet-5-5') }
  })
  const lines = async () => {
    const hint = await $.ui.mount({
      plugin: 'agent-meter',
      surface: 'terminal',
      component: 'PromptHint',
      props: { isDraft: false, isWorking: false, hint: 'h' },
      viewport: { columns: 162, rows: 40 },
    } as never)
    return (await hint.findAll({ type: 'Text' })).map(t => t.text)
  }
  const agentRows = async () => (await lines()).filter(l => /^\s*문서 검수\s/.test(l))

  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  for await (const _ of $.turn.step({ turnId: 't1', index: 0, model: 'claude-sonnet-5-5', effort: 'low', messageCount: 1, agentId: 'a1' })) {
  }
  await clock.advance(1000)
  expect(await agentRows()).toHaveLength(1)
  expect((await agentRows())[0]).not.toMatch(/대기/)

  status = 'waiting'
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', agentId: 'a1', reason: 'answer' })
  await clock.advance(3 * 60_000)
  const rows = await agentRows()
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatch(/\s대기3분\s/)
  await clock.advance(2 * 60 * 60_000)
  expect((await agentRows())[0]).toMatch(/\s대기2시간\s/)

  // 기다림이 끝나면 표에서 빠진다
  status = 'completed'
  await clock.advance(1000)
  expect(await agentRows()).toHaveLength(0)
})

test('classic 훅 없이 세션 id로 찾은 기록 파일의 마지막 permission-mode 줄로 표를 권한 모드 표시 폭(-27)만큼 당긴다', { timeoutMs: 30_000 }, async ($, on) => {
  baseHandlers(on, { env: { CLAUDE_CONFIG_DIR: CFG }, mode: () => 'bypassPermissions' })
  wireSession(on)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const margins = (await (await mountHint($)).findAll({ type: 'Box' })).map(b => (b.props as { marginLeft?: number }).marginLeft)
  expect(margins).toContain(-27)
})

test('세션 id의 기록 파일이 어느 프로젝트 폴더에도 없으면 권한 모드를 비워 두고 표는 그대로 그린다', { timeoutMs: 30_000 }, async ($, on) => {
  baseHandlers(on, { env: { CLAUDE_CONFIG_DIR: CFG }, mode: () => 'bypassPermissions' })
  wireSession(on, SESSION_ID, [])
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const m = await mountHint($)
  expect((await m.findAll({ type: 'Box' })).map(b => (b.props as { marginLeft?: number }).marginLeft)).not.toContain(-27)
  expect((await m.findAll({ type: 'Text' })).length).toBeGreaterThan(0)
})

test('기록 파일의 권한 모드가 shift+tab으로 바뀌면 다음 갱신에 따라간다', { timeoutMs: 30_000 }, async ($, on) => {
  let mode = 'bypassPermissions'
  let mtimeMs = 1
  const clock = baseHandlers(on, { env: { CLAUDE_CONFIG_DIR: CFG }, mode: () => mode })
  wireSession(on, SESSION_ID, [TRANSCRIPT], () => mtimeMs)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  const margin = async () => (await (await mountHint($)).findAll({ type: 'Box' })).map(b => (b.props as { marginLeft?: number }).marginLeft)
  expect(await margin()).toContain(-27)
  mode = 'plan'
  mtimeMs = 2
  await clock.advance(6000)
  const planMargin = -(('⏸ plan mode on · ').length)
  expect(await margin()).toContain(planMargin)
})

test('기록 파일은 처음 한 번만 전체를 읽고, 그 뒤에는 앞에서 읽은 끝에서 조금 겹친 자리부터 읽으며, 파일이 줄면 다시 전체를 읽는다', { timeoutMs: 30_000 }, async ($, on) => {
  let mtimeMs = 1
  let size = 500_000_000
  permReads = []
  const clock = baseHandlers(on, { env: { CLAUDE_CONFIG_DIR: CFG }, mode: () => 'plan' })
  wireSession(on, SESSION_ID, [TRANSCRIPT], () => mtimeMs, () => size)
  await $.session.start({ cwd: '/repo', surface: 'terminal', isInteractive: true })
  expect(permReads).toEqual([undefined])
  mtimeMs = 2
  size = 500_100_000
  await clock.advance(6000)
  expect(permReads).toEqual([undefined, String(500_000_000 - 4096 + 1)])
  mtimeMs = 3
  size = 1000
  await clock.advance(6000)
  expect(permReads).toEqual([undefined, String(500_000_000 - 4096 + 1), undefined])
})

test('claude-fable-5-2는 내장 요율로 계산하고 어림 표시가 없다', { timeoutMs: 30_000 }, async ($, on) => {
  const { step } = await mainCost($, on, () => null, undefined, undefined, 'claude-fable-5-2')
  expect(await step('t1')).toBe('$0.27')
})

test('표에 없는 모델은 같은 계열에서 가장 높은 버전의 요율로 어림하고 ≈를 붙인다', { timeoutMs: 30_000 }, async ($, on) => {
  const file = { text: JSON.stringify({ 'claude-opus-5-5': doubledOpus['claude-opus-5-5'], 'claude-opus-6-0': { input: 1, write5m: 1, write1h: 1, cacheRead: 1, output: 1 } }), mtimeMs: 1 }
  const { step } = await mainCost($, on, () => file, undefined, undefined, 'claude-opus-6-1')
  // 가장 높은 6.0 요율(모두 1): 1000+10000+100000+2000 = 113000 → $0.11
  expect(await step('t1')).toBe('≈$0.11')
})

test('계열을 아는 모델이 표에 없고 새 모델 id여도 내장 표의 같은 계열 요율로 어림한다', { timeoutMs: 30_000 }, async ($, on) => {
  const { step } = await mainCost($, on, () => null, undefined, undefined, 'claude-sonnet-5-9')
  // sonnet 5.6: 2000+40000+10000+20000 = 72000
  expect(await step('t1')).toBe('≈$0.07')
})

test('계열도 모르는 모델은 어림하지 않고 ?로 비운다', { timeoutMs: 30_000 }, async ($, on) => {
  const { step } = await mainCost($, on, () => null, undefined, undefined, 'claude-zeta-1-0')
  expect(await step('t1')).toBe('?')
})

// 시험 도구는 화면 부품 얻기를 거절시킬 수 없어, 거절과 다시 청하기와 까닭 남기기는 훅이 쓰는 함수에 가짜 엔진을 넘겨 시험한다
const RENDER_LOG = `${CFG}/subagent-system/records/agent-meter-render.log`
const SITE = { surface: 'terminal', props: { hint: '⏵⏵ bypass permissions on' }, viewport: { columns: 162 } }
const denied = () => {
  throw new Error('surface table unavailable')
}
function fakeEngine(opts: { isKitInstalled?: boolean; isBlocked?: boolean } = {}) {
  const files: Record<string, string> = {}
  const debug: string[] = []
  const blocked = () => Promise.reject(new Error('EACCES'))
  const engine = {
    env: { get: async (name: string) => (name === 'CLAUDE_CONFIG_DIR' ? CFG : undefined) },
    session: { id: async () => SESSION_ID },
    fs: {
      exists: async (path: string) => (opts.isKitInstalled ?? true) && path === `${CFG}/subagent-system`,
      read: async (path: string) => (opts.isBlocked ? blocked() : path in files ? files[path] : Promise.reject(new Error('ENOENT'))),
      write: async (path: string, text: string) => {
        if (opts.isBlocked) return blocked()
        files[path] = text
      },
    },
    ui: {
      log: (text: string) => {
        if (opts.isBlocked) throw new Error('blocked')
        debug.push(text)
      },
    },
  }
  const logged = () => (files[RENDER_LOG] ?? '').split('\n').filter(Boolean).map(l => JSON.parse(l) as Record<string, unknown>)
  return { engine: engine as never, logged, debug }
}

test('화면 부품 얻기가 한 번 거절돼도 세션 내내 표가 사라지지 않고 1분 뒤 다시 청해 그린다', { timeoutMs: 30_000 }, async () => {
  const { engine } = fakeEngine()
  const t0 = 1_000_000
  let calls = 0
  const table = () => {
    calls += 1
    return 'parts'
  }
  expect(resolveParts(engine, SITE, t0, denied)).toBeNull()
  expect(resolveParts(engine, SITE, t0 + 59_999, table)).toBeNull()
  expect(calls).toBe(0)
  expect(resolveParts(engine, SITE, t0 + 60_000, table)).toBe('parts')
  // 다시 얻은 뒤에는 간격 없이 바로 그린다
  expect(resolveParts(engine, SITE, t0 + 60_001, table)).toBe('parts')
})

test('표를 못 그린 까닭은 시각, 오류, 힌트 줄, 화면 폭과 함께 기록 폴더 파일과 디버그 기록에 한 줄씩 남고, 같은 까닭은 10분 안에 다시 적지 않는다', { timeoutMs: 30_000 }, async () => {
  const { engine, logged, debug } = fakeEngine()
  const t0 = 2_000_000
  const desktop = { ...SITE, surface: 'desktop' }
  resolveParts(engine, desktop, t0, denied)
  await noteRenderMiss(engine, 'draw', new TypeError('bad loop'), SITE, t0)
  expect(logged()).toHaveLength(2)
  expect(logged()[0]).toMatchObject({ kind: 'resolve', surface: 'desktop', columns: 162, hintLength: 24, hintHead: '⏵⏵ bypass permissions on', at: new Date(t0).toISOString(), sessionId: SESSION_ID })
  expect(String(logged()[0]?.error)).toContain('surface table unavailable')
  expect(logged()[1]).toMatchObject({ kind: 'draw', error: 'TypeError: bad loop' })
  expect(debug.filter(l => l.includes('surface table unavailable'))).toHaveLength(1)

  // 1분마다 다시 청해 또 거절돼도 10분이 차기 전에는 한 줄로 남는다
  for (let m = 1; m < 10; m++) resolveParts(engine, desktop, t0 + m * 60_000, denied)
  await noteRenderMiss(engine, 'draw', new TypeError('bad loop'), SITE, t0 + 10 * 60_000 - 1)
  expect(logged()).toHaveLength(2)
  await noteRenderMiss(engine, 'draw', new TypeError('bad loop'), SITE, t0 + 10 * 60_000)
  expect(logged()).toHaveLength(3)
})

test('키트가 깔리지 않은 설정 폴더에는 기록 폴더를 만들지 않고 디버그 기록에만 남긴다', { timeoutMs: 30_000 }, async () => {
  const { engine, logged, debug } = fakeEngine({ isKitInstalled: false })
  await noteRenderMiss(engine, 'draw', new Error('no kit'), SITE, 3_000_000)
  expect(debug.some(l => l.includes('no kit'))).toBe(true)
  expect(logged()).toHaveLength(0)
})

test('기록 파일과 디버그 기록을 쓰지 못해도 표 그리기를 막지 않는다', { timeoutMs: 30_000 }, async () => {
  const { engine } = fakeEngine({ isBlocked: true })
  await noteRenderMiss(engine, 'draw', new Error('x'), SITE, 4_000_000)
  expect(resolveParts(engine, { ...SITE, surface: 'mobile' }, 4_000_000, () => 'parts')).toBe('parts')
})
