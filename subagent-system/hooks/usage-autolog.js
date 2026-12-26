#!/usr/bin/env node
/**
 * SubagentStop 훅. 서브에이전트가 끝날 때마다 사용 기록(subagent-usage.tsv)에 한 줄을 자동으로 적는다.
 *
 * 무엇을: 정의, 일 이름(Agent description), 토큰, 도구 호출, 걸린 초, agentId를 `subagent-retro.js --log`와 같은 9열 꼴로 덧붙인다. 결과 칸은 늘 ok다.
 * 왜: 메인이 손으로 적느라 서브에이전트의 21%가 기록에서 빠졌다. 메인은 나쁜 결과와 모자람만 `--log`로 같은 agentId의 줄을 덧붙인다(읽는 쪽이 agentId의 마지막 줄을 쓴다).
 * 전제:
 *  - 열 순서: 날짜, 프로젝트, 정의, 일 종류, 토큰, 도구 호출, 걸린 초, 결과, 메모(메모 첫 낱말이 agentId).
 *  - 훅 입력에는 일 이름과 사용량이 없어(공식 SubagentStop 입력: agent_id, agent_type, agent_transcript_path, last_assistant_message 등) 서브에이전트 기록과 옆의 .meta.json에서 읽는다.
 *  - 토큰은 마지막 요청의 입력, 캐시, 출력 합(완료 알림의 토큰과 같은 값), 초는 첫 요청부터 마지막 요청까지다.
 *  - 일 종류 칸에는 description에서 라우팅 표(docs/ROUTING_TABLE.md, SUBAGENT_ROUTING_FILE로 바꿈)의 일 이름을 찾아 가장 긴 이름을 넣고 메모를 `<agentId> 표에서 찾음`으로 적는다. description에 `표에 없는 일: <이름>`이 있으면 그 이름에 메모 `<agentId> 표에 없는 일`을 적어 보통 줄처럼 세게 한다. 둘 다 못 찾으면 description 그대로에 메모가 agentId 하나뿐이고, 회고가 이 줄을 표 밖 일 종류(auto)로 센다.
 *  - 지시문 첫 말에 `높임: <까닭>` 줄이 있으면 메모 끝에 ` 높임: <까닭>`(120자까지)을 붙인다. 회고가 이 꼬리를 떼고 훅 줄로 읽는다(subagentRetroHelpers.js dedupeAutoLines).
 *  - 지시문에 `올림: <앞 정의와 실패 까닭>` 줄이 있으면 같은 꼴로 ` 올림: <까닭>`을 붙인다. 앞 정의의 줄은 ok로 남아 있어, 회고의 시험 판정(trialVerdict)이 이 꼬리로 앞 시험의 실패를 안다.
 *  - 같은 agentId가 이미 있으면 적지 않는다. 기록 폴더는 SUBAGENT_RECORDS_DIR가 있으면 그것, 없으면 <CLAUDE_CONFIG_DIR 또는 ~/.claude>/subagent-system/records다.
 *  - 어떤 실패도 서브에이전트를 막지 않는다(경고만 stderr에 찍고 종료 코드 0).
 *  - 실무자 마지막 답(last_assistant_message)에 「지시에서 모자랐던 점」이 있고 「없음」이 아니면 그 요지를 brief-shortfalls.tsv(시각, 프로젝트, 정의, 일 종류, agentId, 요지)에 덧붙인다.
 *    왜: 메인이 모자람을 `--log`로 따로 적는 길이 지켜지지 않아 회고가 지시 모자람을 못 봤다(실무자 31명 가운데 메인이 적은 모자람 0, 같은 날 실무자 둘이 같은 모자람 셋을 보고). 사용 기록 메모에 넣지 않는 것은 태그 없는 모자람이 고침 효과 판정(나빠짐 의심)에 모두 섞이기 때문이다. 회고가 `subagent-retro.js --shortfalls`로 함께 읽는다.
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROUTED_MEMO_SUFFIX = '표에서 찾음';
// 지시문 검사 훅이 표에 맞는 일이 없을 때 받는 표시. 그 뒤 이름을 일 종류로 적어 회고가 표에 없는 일로 모아 세게 한다.
const NAMED_MEMO_SUFFIX = '표에 없는 일';
const NAMED_KIND = /표에 없는 일\s*[:：]\s*([^,，]+)/;
const MAX_TRANSCRIPT_BYTES = 200 * 1024 * 1024;
const LOCK_WAIT_MS = 3000;
const LOCK_STALE_MS = 15000;

const flat = (v) => String(v ?? '').replace(/[\t\r\n]+/g, ' ').trim();
const projectRoot = (cwd) => cwd.replace(/[\\/]\.claude[\\/]worktrees[\\/][^\\/]+([\\/].*)?$/, '');

function recordsDir(env = process.env) {
  if (env.SUBAGENT_RECORDS_DIR) return env.SUBAGENT_RECORDS_DIR;
  return path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'subagent-system', 'records');
}

const routingFile = (env = process.env) => env.SUBAGENT_ROUTING_FILE || path.join(__dirname, '..', 'docs', 'ROUTING_TABLE.md');

// 표 칸 이름의 꼴은 subagentRetroHelpers.js의 cellKinds와 같다(시험, 최저, 고정 표시와 괄호 부연을 뺀 이름).
const MARKS = [/「\(시험:[^)]*\)」/g, /\(시험:[^)]*`[^`)]+`[^)]*\)/g, /「\(최저:[^)]*\)」/g, /\(최저:[^)]*\)/g, /「\(고정\)」/g, /\(고정\)/g];
const plainKindName = (text) => MARKS.reduce((t, re) => t.replace(re, ''), text).replace(/\([^()]*(\([^()]*\)[^()]*)*\)/g, '').replace(/\s+/g, ' ').trim();

function splitOutsideParens(text) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(' || ch === '（') depth++;
    else if ((ch === ')' || ch === '）') && depth > 0) depth--;
    else if (ch === ',' && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

function routingKinds(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const names = new Set();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim().startsWith('|')) continue;
    const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
    if (!/^\*\*(Haiku|Sonnet|Opus)\*\*$/i.test(cells[0])) continue;
    for (const cell of cells.slice(1)) for (const item of splitOutsideParens(cell)) {
      const name = plainKindName(item);
      if (name) names.add(name);
    }
  }
  return [...names];
}

// description에 든 표 일 이름 가운데 가장 긴 것. 없으면 null.
function routedKind(description, env = process.env) {
  let best = null;
  for (const name of routingKinds(routingFile(env))) if (description.includes(name) && (!best || name.length > best.length)) best = name;
  return best;
}

function readJsonl(file) {
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // 쓰는 중이라 마지막 줄이 잘렸을 수 있다.
    }
  }
  return out;
}

function localDate(value) {
  const d = new Date(value);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// 같은 요청이 여러 줄로 쓰이므로 요청마다 마지막 줄만 센다. 사용량이 모두 0인 내부 줄은 뺀다.
function requestsOf(lines) {
  const byId = new Map();
  for (const o of lines) {
    if (o.type !== 'assistant' || !o.message?.usage) continue;
    byId.set(o.requestId || o.message.id || o.uuid, o);
  }
  return [...byId.values()].filter((o) => {
    const u = o.message.usage;
    return (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0) > 0;
  });
}

// 지시문(첫 사용자 말)의 `높임: <까닭>` 줄. 표 칸보다 높은 정의로 처음 보낸 까닭이라 메모에 옮긴다. 없으면 null.
// 왜: GUIDE가 높임을 메모에도 붙이라 하지만 메인이 따로 적는 길이 지켜지지 않아, 회고 50 구간에 표 칸보다 높게 처음 보낸 8건 가운데 지시문을 열어 본 4건 모두 높임 줄이 있었는데 메모에 높임이 붙은 줄은 0건이었다. 회고가 표 칸과 다른 배정을 습관인지 표 탓인지 가를 근거가 빠졌다.
const RAISE_LINE = /^[ \t]*[-*]?[ \t]*높임[ \t]*[:：][ \t]*(.+)$/m;
// 실패해 다시 보내는 지시의 `올림:` 줄도 같은 까닭으로 옮긴다.
// 왜: haiku-high 시험 두 건을 메인이 되돌려 sonnet-medium으로 다시 보냈는데 앞 두 줄이 ok로 남아, 회고가 그 시험을 통과로 판정했다.
const RESEND_LINE = /^[ \t]*[-*]?[ \t]*올림[ \t]*[:：][ \t]*(.+)$/m;
function lineOf(lines, re) {
  const first = lines.find((o) => o.type === 'user' && o.message);
  if (!first) return null;
  const c = first.message.content;
  const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b?.type === 'text').map((b) => b.text ?? '').join('\n') : '';
  const m = re.exec(text);
  return m ? flat(m[1]).slice(0, 120) : null;
}

function statsOf(transcript) {
  if (!transcript || !fs.existsSync(transcript) || fs.statSync(transcript).size > MAX_TRANSCRIPT_BYTES) return null;
  const lines = readJsonl(transcript);
  const requests = requestsOf(lines);
  if (requests.length === 0) return null;
  const u = requests[requests.length - 1].message.usage;
  const times = requests.map((o) => new Date(o.timestamp).getTime()).filter((t) => !Number.isNaN(t));
  const tools = requests.reduce((s, o) => s + (Array.isArray(o.message.content) ? o.message.content.filter((b) => b?.type === 'tool_use').length : 0), 0);
  return {
    date: times.length ? localDate(requests[0].timestamp) : null,
    tokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0),
    tools,
    secs: times.length ? Math.round((Math.max(...times) - Math.min(...times)) / 1000) : null,
    raise: lineOf(lines, RAISE_LINE),
    resend: lineOf(lines, RESEND_LINE),
  };
}

function metaOf(transcript) {
  if (!transcript) return {};
  try {
    return JSON.parse(fs.readFileSync(transcript.replace(/\.jsonl$/, '.meta.json'), 'utf8'));
  } catch {
    return {};
  }
}

// 세션 중 cd로 입력의 cwd가 하위 폴더로 바뀔 수 있어 세션 기록 맨 앞의 cwd를 먼저 쓴다.
function startCwd(input) {
  const file = input.transcript_path;
  if (file && fs.existsSync(file)) {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(65536);
      const text = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, 0));
      for (const line of text.split(/\r?\n/).slice(0, 20)) {
        try {
          const cwd = JSON.parse(line).cwd;
          if (typeof cwd === 'string') return cwd;
        } catch {
          // 앞부분만 읽어 마지막 줄이 잘렸을 수 있다.
        }
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  return typeof input.cwd === 'string' ? input.cwd : null;
}

function agentIdOf(input) {
  if (input.agent_id) return String(input.agent_id);
  const t = input.agent_transcript_path;
  return t ? path.basename(t, '.jsonl').replace(/^agent-/, '') : null;
}

// 훅 입력으로 사용 기록 한 줄을 만든다. 적지 않을 입력(내부 에이전트, 포크, 식별 불가)이면 null.
function buildLine(input) {
  const agentId = agentIdOf(input);
  const meta = metaOf(input.agent_transcript_path);
  // 이름(name)을 붙여 띄운 실무자는 agent_type과 meta.agentType이 그 이름이고 정의는 customAgentType에만 있다(비용 기록 subagent-usage.js와 같은 차례). 이름을 정의 칸에 적으면 회고 표가 칸으로 모이지 않았다(사용 기록 121줄 가운데 40줄).
  const def = flat(meta.customAgentType || input.agent_type || meta.agentType);
  if (!agentId || !def || agentId.startsWith('afork-')) return null;
  const cwd = startCwd(input);
  if (!cwd) return null;
  let stats = null;
  try {
    stats = statsOf(input.agent_transcript_path);
  } catch (err) {
    process.stderr.write(`usage-autolog: 기록을 읽지 못해 사용량을 -로 적습니다: ${err.message}\n`);
  }
  const description = flat(meta.description);
  const routed = description ? routedKind(description) : null;
  const named = !routed && description ? NAMED_KIND.exec(description)?.[1].trim() || null : null;
  const num = (v) => (v === null || v === undefined ? '-' : String(v));
  // 지시문 검사 훅은 높임과 올림을 description에서도 받으므로 지시문에 없으면 description에서 읽는다.
  const fromDescription = (key) => new RegExp(`${key}\\s*[:：]\\s*(.+)$`).exec(description)?.[1].trim().slice(0, 120) ?? null;
  const raise = stats?.raise || fromDescription('높임');
  const resend = stats?.resend || fromDescription('올림');
  return {
    agentId,
    line: [
      stats?.date ?? localDate(new Date()),
      projectRoot(cwd),
      def,
      routed || named || description || '-',
      num(stats?.tokens),
      num(stats?.tools),
      num(stats?.secs),
      'ok',
      (routed ? `${agentId} ${ROUTED_MEMO_SUFFIX}` : named ? `${agentId} ${NAMED_MEMO_SUFFIX}` : agentId) + (raise ? ` 높임: ${raise}` : '') + (resend ? ` 올림: ${resend}` : ''),
    ].join('\t'),
  };
}

// 실무자 답의 「지시에서 모자랐던 점」 요지. 없거나 「없음」이면 null.
const SHORTFALL_HEAD = /지시에서\s*모자랐던\s*점/;
function briefShortfallOf(message) {
  const lines = String(message ?? '').split(/\r?\n/);
  const at = lines.findIndex((l) => SHORTFALL_HEAD.test(l));
  if (at < 0) return null;
  const parts = [lines[at].replace(/^.*?지시에서\s*모자랐던\s*점[」』"*\s]*[:：]?/, '')];
  for (const l of lines.slice(at + 1)) {
    if (/^\s*#{1,6}\s/.test(l) || /^\s*\*\*[^*]+\*\*\s*$/.test(l)) break;
    if (!l.trim() && parts.join('').trim()) break;
    parts.push(l);
  }
  const text = flat(parts.join(' ').replace(/[*`]/g, '').replace(/^[\s\-:：]+/, '')).replace(/\s+/g, ' ');
  if (!text || /^(없음|없다|없습니다|none)[.。]?$/i.test(text)) return null;
  return text.slice(0, 400);
}

function hasAgent(file, agentId) {
  if (!fs.existsSync(file)) return false;
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).some((raw) => {
    const memo = raw.split('\t').slice(8).join('\t');
    return memo.split(/\s+/)[0] === agentId;
  });
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// 같은 훅이 겹쳐 돌아도 확인과 덧붙이기 사이에 끼어들지 못하게 한다.
function withLock(lockDir, fn) {
  const start = Date.now();
  for (;;) {
    try {
      fs.mkdirSync(lockDir);
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        if (Date.now() - fs.statSync(lockDir).mtimeMs > LOCK_STALE_MS) fs.rmdirSync(lockDir);
      } catch {
        // 다른 훅이 방금 풀었다.
      }
      if (Date.now() - start > LOCK_WAIT_MS) throw new Error('기록 잠금을 얻지 못했습니다');
      sleepMs(25);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.rmdirSync(lockDir);
    } catch {
      // 이미 지워졌으면 할 일이 없다.
    }
  }
}

function logAgent(input, dir = recordsDir()) {
  const built = buildLine(input);
  if (!built) return 'skipped';
  const file = path.join(dir, 'subagent-usage.tsv');
  fs.mkdirSync(dir, { recursive: true });
  return withLock(path.join(dir, 'usage-autolog.lock'), () => {
    if (hasAgent(file, built.agentId)) return 'duplicate';
    fs.appendFileSync(file, built.line + '\n', 'utf8');
    const shortfall = briefShortfallOf(input.last_assistant_message);
    if (shortfall) {
      const c = built.line.split('\t');
      fs.appendFileSync(path.join(dir, 'brief-shortfalls.tsv'), [new Date().toISOString(), c[1], c[2], c[3], built.agentId, shortfall].join('\t') + '\n', 'utf8');
    }
    return 'logged';
  });
}

function main() {
  try {
    logAgent(JSON.parse(fs.readFileSync(0, 'utf8')));
  } catch (err) {
    process.stderr.write(`usage-autolog: ${err.message}\n`);
  }
}

module.exports = { buildLine, logAgent, hasAgent, recordsDir, briefShortfallOf };

if (require.main === module) main();
