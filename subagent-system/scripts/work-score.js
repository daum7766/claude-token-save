/**
 * 일하는 방식의 한 구간을 같은 숫자로 재는 셈(work-metrics.js의 `score`와 `exp`가 쓴다).
 * 대화 기록(설정 폴더의 projects 아래 *.jsonl)에서 사람 말, 훅 되돌림, 재지시, 사용자 지적, 메인 토큰을 센다.
 * 왜: 일하는 방식을 바꿀 때마다 전후를 같은 숫자로 재야 남길지 되돌릴지 가를 수 있다. 숫자 정의가 바뀌면 전후를 견줄 수 없으니 이 파일 한 곳에 둔다.
 * 전제:
 *  - 사람 말은 회고와 같은 판정(isHumanTurn)으로 센다. 다른 세션 메시지, 작업 알림, 압축 요약, 총괄이 탭에 친 말은 뺀다.
 *  - Stop 막음은 user 문자열 「Stop hook feedback:」로, PreToolUse 막음은 tool_result 「PreToolUse:<도구> hook error:」로 남는다.
 *    한 Stop 막음에 갈래가 여럿 붙으면 갈래마다 한 번씩 세고, 「되돌림 수」는 막음 사건 수다(갈래 합은 따로 낸다).
 *  - 같은 uuid가 여러 파일에 있으면 한 번만 센다.
 *  - 사용자 지적은 낱말 거르기 어림이라 실제 지적과 다를 수 있다.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { CLAUDE_DIR, PROJECTS_ROOT, CONFIG_FILE, RECORDS_DIR, canonicalProject, sameProject, sessionCwd, splitLines } from './claudeProjectPaths.js';
import { StringDecoder } from 'node:string_decoder';

// 대화 파일을 조각으로 읽어 줄마다 낸다. 한 번에 읽으면 큰 대화 파일(수백 MB)에서 문자열 길이 한도(ERR_STRING_TOO_LONG)에 걸려 score가 죽었다.
export function* readLinesSync(file, chunk = 8 * 1024 * 1024) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch (e) {
    // 목록을 뜬 뒤 도는 세션이 실무자 대화 파일을 치우면 여기서 없어져 있다. 던지면 구간 전체 셈이 죽는다.
    if (e.code === 'ENOENT') return;
    throw e;
  }
  const buf = Buffer.alloc(chunk);
  const dec = new StringDecoder('utf8');
  let rest = '';
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, chunk, null);
      if (!n) break;
      const parts = (rest + dec.write(buf.subarray(0, n))).split('\n');
      rest = parts.pop();
      for (const p of parts) yield p.endsWith('\r') ? p.slice(0, -1) : p;
    }
    rest += dec.end();
    if (rest) yield rest.endsWith('\r') ? rest.slice(0, -1) : rest;
  } finally {
    fs.closeSync(fd);
  }
}
import { lastLinePerRequest } from './subagent-usage.js';
import { humanPart, isHumanTurn, unqueue } from './subagentRetroHelpers.js';

// 막음 갈래. 다른 묶음의 훅이 내는 이름은 그 묶음이 옆 폴더 work-score.d/*.cjs로 더한다(`module.exports = () => ({ stop, pre })`).
// 못 읽으면 이름만 「갈래 모름」으로 나오고 셈은 돈다.
const MORE = (() => { try { return createRequire(import.meta.url)('../hooks/kit-hook.cjs').addOns(fileURLToPath(import.meta.url)); } catch { return []; } })();
// Stop: [이름, 본문 안 머리말]
const STOP_LABELS = [
  ['결정 알림', '결정 알림'],
  ['결과 늦음', '결과 늦음'],
  ['오래된 결과', '오래된 결과'],
  ['멈춘 듯', '멈춘 듯'],
  ['실무자 기다림', '실무자 기다림'],
  ['예약 정리', '예약 정리'],
  ['이어 하기', '이어 하기'],
  ['결정 대기 표시', '결정 대기 표시'],
  ['열린 칸 대조', '열린 칸 대조'],
  ['남은 일 수', '남은 일 수'],
  ['사용자 몫 대조', '사용자 몫 대조'],
  ['막다른 끝', '막다른 끝'],
  ...MORE.flatMap((x) => x.stop ?? []),
];
// PreToolUse: [이름, 본문 머리 정규식]
const PRE_LABELS = [
  ['지시문 고쳐라', /^서브에이전트 지시문을 보내기 전에 고쳐라/],
  ['세션 넘김 고쳐라', /^세션 넘김 메시지를 보내기 전에 고쳐라/],
  ['휴지통 지우기', /^(휴지통으로 옮기는 설정|삭제 대상을 미리 알 수 없습니다)/],
  ...MORE.flatMap((x) => x.pre ?? []),
];

// 사용자 지적 꼴(어림): 아니, 왜, 안 했, 빠졌 같은 낱말.
export const CRITIQUE = /아니|왜|안 ?했|빠졌|빠뜨|틀렸|잘못|안 ?됐|안 ?돼|놓쳤/;
// 메인이 실무자에게 다시 보낸 말 가운데 고치라는 꼴.
export const RESEND = /(고쳐|다시 (만들|그려|찍|돌려|해)|빠졌|빠뜨|어긋|규칙(을|에| 위반)|틀렸|잘못|맞춰|따르지|안 따|놓쳤|지적)/;
// 리뷰, 판정, 검토 결과를 고치게 한 말은 검토가 결함을 찾은 것이라 재지시로 세지 않고 따로 센다(OPERATING_MODEL.md 「둘째 층」 효율).
// 검토 낱말이 고치라는 말보다 앞에 있을 때만 그렇게 본다. 뒤에 나오는 「고친 뒤 판정에 보냅니다」는 다음 순서를 적은 말이다.
const REVIEW_WORD = /리뷰|판정|검수|검토|회차/;
// 고친 것을 다시 봐 달라는 말도 고치라는 말이 아니다.
const RECHECK = /(?:고쳤|고친 (?:커밋|곳|것|판)|반영했)[\s\S]{0,200}?(?:봐 ?주|다시 (?:본|봐|보))/;
export const isReviewFix = (m) => { const at = m.search(RESEND); return at >= 0 && (RECHECK.test(m) || REVIEW_WORD.test(m.slice(0, Math.min(at, 120)))); };

function textOf(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c) && !c.some((x) => x.type === 'tool_result')) return c.filter((x) => x.type === 'text').map((x) => x.text).join('');
  return null;
}

// 결과 늦음, 오래된 결과 막음은 실무자 끝 글을 붙여 오므로 그 몫을 걷어 따온 글 속 머리말을 세지 않는다.
function stripQuoted(body) {
  return body.replace(/\n\[[^\]\n]+\]\n[\s\S]*?(?=\n\n\[[^\]\n]+\]\n| (멈춘 듯|실무자 기다림|예약 정리|이어 하기|결정 대기 표시|열린 칸 대조|남은 일 수|사용자 몫 대조|막다른 끝): |$)/g, '\n')
    .replace(/(패널 답: [^\n]*\n)(- [^\n]*\n?)+/g, '$1');
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// 일 종류 풀이: 설정 config.json의 scoreKinds({ "<일 종류>": "<정규식>" })가 있으면 그것으로, 없으면 사용 기록의 일 종류 이름을 낱말로 쪼개 설명과 겹치는 정도로 고른다.
export function kindMatcher({ config = readJsonSafe(CONFIG_FILE), usageFile = path.join(RECORDS_DIR, 'subagent-usage.tsv') } = {}) {
  const custom = config && typeof config.scoreKinds === 'object' && config.scoreKinds ? Object.entries(config.scoreKinds).flatMap(([k, re]) => {
    try {
      return [[k, new RegExp(re, 'i')]];
    } catch {
      return [];
    }
  }) : [];
  let names = [];
  if (!custom.length && fs.existsSync(usageFile)) {
    const counts = new Map();
    for (const l of splitLines(fs.readFileSync(usageFile, 'utf8'))) {
      const k = l.split('\t')[3];
      if (k && !/^\[/.test(k)) counts.set(k, (counts.get(k) || 0) + 1);
    }
    // 한두 번 쓴 일 이름은 잡음이라 5번 넘게 쓴 이름만 쓴다.
    names = [...counts].filter(([, n]) => n >= 5).map(([k]) => k).map((k) => [k, k.split(/[\s·]+|와|과/).filter((w) => w.length >= 2)]);
  }
  return (desc) => {
    if (!desc) return null;
    for (const [k, re] of custom) if (re.test(desc)) return k;
    let best = null;
    let bestScore = 0;
    for (const [k, words] of names) {
      const s = words.reduce((a, w) => a + (desc.includes(w) ? w.length : 0), 0);
      if (s > bestScore) { best = k; bestScore = s; }
    }
    return best;
  };
}

// 일하는 방식 자체를 고치는 폴더(설정 폴더와 키트 원본)에서 한 일은 따로 묶는다.
export function methodDirs(config = readJsonSafe(CONFIG_FILE)) {
  const dirs = [CLAUDE_DIR];
  if (typeof config?.kitSourcePath === 'string' && config.kitSourcePath.trim()) dirs.push(config.kitSourcePath.trim());
  return dirs;
}

function walk(dir, sinceMs, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, sinceMs, out);
    else if (e.name.endsWith('.jsonl')) {
      try {
        if (fs.statSync(p).mtimeMs >= sinceMs) out.push(p);
      } catch { /* 사라짐 */ }
    }
  }
  return out;
}

const bump = (o, k, n = 1) => { o[k] = (o[k] || 0) + n; };

/**
 * since, until은 밀리초. project를 주면 그 프로젝트(워크트리 포함)의 기록만 센다.
 * 돌려주는 값은 숫자만 든 객체다(찍는 꼴은 formatScore).
 */
export function score({ since, until = Number.POSITIVE_INFINITY, project = null, root = PROJECTS_ROOT, config = readJsonSafe(CONFIG_FILE), kindOf = kindMatcher({ config }) } = {}) {
  const wantProject = project ? canonicalProject(project) : null;
  const mdirs = methodDirs(config);
  const projectKind = (cwd) => (cwd && mdirs.some((d) => cwd === d || cwd.startsWith(`${d}/`)) ? '일하는 방식' : null);
  const seen = new Set();
  const res = {
    since, until, human: 0, humanByKind: {}, critique: 0, mainEvents: 0, subEvents: 0, byLabel: {}, byKind: {},
    resendSent: 0, resend: 0, reviewFix: 0, mainTokens: 0, mainRequests: 0,
  };
  const tokenSeen = new Set();
  for (const f of walk(root, since)) {
    const sub = f.includes(`${path.sep}subagents${path.sep}`);
    if (wantProject) {
      const cwd = sessionCwd(f);
      if (!cwd || !sameProject(cwd, wantProject)) continue;
    }
    let subKind = null;
    if (sub) {
      const meta = readJsonSafe(f.replace(/\.jsonl$/, '.meta.json'));
      subKind = kindOf(meta?.description) || kindOf(meta?.agentType);
    }
    let lastAgentKind = null;
    let cwd = null;
    const toolInfo = {};
    const assistants = [];
    const label = (who, name, kind) => {
      (res.byLabel[name] ??= { main: 0, sub: 0 })[who]++;
      bump((res.byKind[kind] ??= {}), name);
    };
    for (const line of readLinesSync(f)) {
      if (!line) continue;
      let j;
      try { j = unqueue(JSON.parse(line)); } catch { continue; }
      if (j.cwd) cwd = j.cwd;
      const t = Date.parse(j.timestamp || 0);
      const inWindow = t >= since && t < until;
      if (j.type === 'assistant' && Array.isArray(j.message?.content)) {
        for (const x of j.message.content) {
          if (x.type !== 'tool_use') continue;
          const d = x.name === 'Agent' ? (x.input?.description || '') : '';
          toolInfo[x.id] = { kind: kindOf(d) };
          if (x.name === 'Agent' && kindOf(d)) lastAgentKind = kindOf(d);
          if (!sub && inWindow && x.name === 'SendMessage' && !seen.has(`t:${x.id}`)) {
            seen.add(`t:${x.id}`);
            const to = String(x.input?.to || '');
            const m = String(x.input?.message || x.input?.content || x.input?.text || '');
            // 실무자는 agentId나 띄어쓰기 없는 이름이고, 다른 세션은 소켓 주소(uds:)나 띄어쓰기가 든 세션 이름이다.
            if (/^[a-z][\w-]*$/.test(to) && !/session/i.test(to) && !/^(Another|<)/.test(m)) {
              res.resendSent++;
              if (isReviewFix(m)) res.reviewFix++;
              else if (RESEND.test(m)) res.resend++;
            }
          }
        }
        if (!sub && inWindow) assistants.push(j);
      }
      if (j.type !== 'user' || !inWindow) continue;
      const key = `${sub ? 's' : 'm'}:${j.uuid}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const ctxKind = (sub ? subKind : null) || projectKind(cwd) || lastAgentKind || '대화와 기타';
      const c = j.message?.content;
      const txt = j.isMeta ? null : textOf(c);
      if (!sub && txt && isHumanTurn(j, txt)) {
        res.human++;
        bump(res.humanByKind, ctxKind);
        if (CRITIQUE.test(humanPart(txt))) res.critique++;
      }
      const who = sub ? 'sub' : 'main';
      if (typeof c === 'string' && c.startsWith('Stop hook feedback:')) {
        res[`${who}Events`]++;
        const body = stripQuoted(c.slice('Stop hook feedback:'.length));
        let hit = false;
        for (const [name, head] of STOP_LABELS) {
          if (new RegExp(`(^|[\\s.])${head}(:| |\\.)`).test(body)) { label(who, name, ctxKind); hit = true; }
        }
        if (!hit) label(who, '(Stop 갈래 모름)', ctxKind);
      }
      if (Array.isArray(c)) {
        for (const x of c) {
          if (x.type !== 'tool_result') continue;
          const s = typeof x.content === 'string' ? x.content : Array.isArray(x.content) ? x.content.map((y) => y.text || '').join('') : '';
          const m = s.match(/^PreToolUse:(\w+) hook error: ?(?:\[command hook \d+\]: )?/);
          if (!m) continue;
          res[`${who}Events`]++;
          const body = s.slice(m[0].length);
          const kind = (sub ? subKind : null) || projectKind(cwd) || toolInfo[x.tool_use_id]?.kind || lastAgentKind || '대화와 기타';
          const L = PRE_LABELS.find(([, re]) => re.test(body));
          label(who, L ? L[0] : `(Pre 갈래 모름: ${m[1]})`, kind);
        }
      }
    }
    // 메인 토큰: 요청마다 마지막 줄의 입력, 캐시 쓰기, 캐시 읽기, 출력 합. 같은 요청이 다른 파일에 또 있어도 한 번만 센다.
    for (const o of lastLinePerRequest(assistants)) {
      const k = o.requestId || o.message.id || o.uuid;
      if (tokenSeen.has(k)) continue;
      tokenSeen.add(k);
      const u = o.message.usage;
      res.mainTokens += (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0);
      res.mainRequests++;
    }
  }
  const per = (n) => (res.human ? n / res.human : null);
  res.labelSumMain = Object.values(res.byLabel).reduce((a, v) => a + v.main, 0);
  res.labelSumSub = Object.values(res.byLabel).reduce((a, v) => a + v.sub, 0);
  res.mainPerHuman = per(res.mainEvents);
  res.critiquePerHuman = per(res.critique);
  res.resendPerHuman = per(res.resend);
  res.tokensPerHuman = per(res.mainTokens);
  return res;
}

const fix2 = (v) => (v === null ? '-' : v.toFixed(2));
const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : '지금');

export function formatScore(r) {
  const out = [];
  const p = (s = '') => out.push(s);
  p(`기간: ${iso(r.since)} ~ ${Number.isFinite(r.until) ? iso(r.until) : '지금'}`);
  p(`사람 말(메인 대화): ${r.human}${r.human < 20 ? '  (20 아래라 표본이 작음)' : ''}`);
  p(`메인 되돌림: ${r.mainEvents}건, 사람 말당 ${fix2(r.mainPerHuman)}  (갈래 합 ${r.labelSumMain})`);
  p(`실무자 되돌림: ${r.subEvents}건  (갈래 합 ${r.labelSumSub})`);
  p(`재지시: ${r.resend}건 (메인이 실무자에게 보낸 말 ${r.resendSent}건 가운데 고치라는 꼴, 리뷰와 판정 뒤 고침 ${r.reviewFix}건은 뺌), 사람 말당 ${fix2(r.resendPerHuman)}  (낱말로 세어 참고만)`);
  p(`사용자 지적: ${r.critique}건, 사람 말당 ${fix2(r.critiquePerHuman)}  (낱말로 세어 참고만, 판정은 replies로 뽑아 뜻으로 셈)`);
  p(`메인 토큰: ${r.mainTokens} (요청 ${r.mainRequests}건), 사람 말당 ${r.tokensPerHuman === null ? '-' : Math.round(r.tokensPerHuman)}`);
  p();
  p('## 갈래별(메인 | 실무자 | 메인 말당)');
  for (const [k, v] of Object.entries(r.byLabel).sort((a, b) => b[1].main + b[1].sub - (a[1].main + a[1].sub))) {
    p(`${String(v.main).padStart(4)} | ${String(v.sub).padStart(3)} | ${fix2(r.human ? v.main / r.human : null)}  ${k}`);
  }
  p();
  p('## 일 종류별(사람 말, 되돌림 갈래 합)');
  const kinds = new Set([...Object.keys(r.humanByKind), ...Object.keys(r.byKind)]);
  const sumOf = (k) => Object.values(r.byKind[k] || {}).reduce((a, b) => a + b, 0);
  for (const k of [...kinds].sort((a, b) => sumOf(b) - sumOf(a))) {
    const top = Object.entries(r.byKind[k] || {}).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([l, n]) => `${l} ${n}`).join(', ');
    p(`- ${k}: 사람 말 ${r.humanByKind[k] || 0}, 되돌림 ${sumOf(k)}${top ? ` (${top})` : ''}`);
  }
  return out.join('\n');
}
