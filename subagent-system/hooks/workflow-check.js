#!/usr/bin/env node
// 무엇: PreToolUse(matcher Workflow) 훅. Workflow 스크립트가 띄우는 에이전트에서 아래를 찾아 한 줄로 알린다(막지 않는다).
//   1) 정의(agentType) 없이 띄우는 agent() 호출  2) 라우팅 표 칸보다 높은 정의인데 스크립트에 까닭을 적은 `높임:`이나 `올림:`이 없는 호출
//      시험 표시가 있는 칸인데 시험 정의로 보낸 건이 이 회고 구간에 2건 아래이고 시험 정의가 아닌 호출도 함께 본다.
//   3) 표의 일 이름도 `표에 없는 일:`도 스크립트 어디에도 없는 것(이름이 표와 이어지지 않아 회고가 칸을 판정하지 못한다)
// 왜: Workflow가 띄운 에이전트는 지시문 검사 훅(brief-check, matcher Agent)을 거치지 않는다. 가이드에 줄을 더한 뒤에도 그 전에 가이드를 읽은 세션은 그대로여서,
//   두 시간 구간에 최종 코드 리뷰 여섯이 까닭 없이 opus-high로 갔고(표는 opus-medium), 정의 없이 띄운 에이전트 15명이 메인의 모델과 effort(opus, max)를 그대로 받아 가장 비싸게 돌았다.
// 전제: 스크립트는 입력의 script나 scriptPath 파일에서 읽는다. 정의와 이름이 글자 그대로 적힌 호출만 견주고, 변수로 준 것은 모르는 것으로 두고 지나간다(헛알림을 내지 않으려고).
//   같은 세션에 같은 알림은 한 번만 낸다(임시 폴더의 표시 파일). 표를 못 읽으면 2)와 3)을 건너뛰고, 훅 안의 오류는 모두 통과로 끝난다.
//   뺄 조건: 30일 동안 알린 뒤에도 같은 세션의 다음 스크립트가 그대로인 것이 고친 것보다 많으면 막음으로 올리거나 뺀다.
'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseRoutingTable, trialSentCount, TRIAL_SKIP } = require('./brief-check.js');
const noteAlert = (() => { try { return require('./kit-hook.cjs').noteAlert; } catch { return () => {}; } })();

const MAX_SCRIPT_BYTES = 2 * 1024 * 1024;
const DEF_RANK = (def) => {
  const m = /^(haiku|sonnet|opus)-(low|medium|high|xhigh)$/.exec(def || '');
  return m ? ['haiku', 'sonnet', 'opus'].indexOf(m[1]) * 10 + ['low', 'medium', 'high', 'xhigh'].indexOf(m[2]) : null;
};
const TRIAL_TARGET = 2;

function loadRouting() {
  const env = process.env.BRIEF_CHECK_ROUTING_FILES;
  const files = env ? env.split(path.delimiter).filter(Boolean) : [path.join(__dirname, '..', 'docs', 'ROUTING_TABLE.md')];
  return files.flatMap((f) => { try { return parseRoutingTable(fs.readFileSync(f, 'utf8')); } catch { return []; } });
}

// 이 글자들 뒤에 오는 `/`는 나눗셈이 아니라 정규식 글자의 시작이다.
const BEFORE_REGEX = /(?:^|[(,=:[!&|?{};>]|\breturn)\s*$/;
const REGEX_LITERAL = /^\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*/;

// 따옴표, 템플릿, 주석, 정규식 글자를 건너뛴 다음 자리. 건너뛸 것이 아니면 i를 그대로 돌려준다.
function skipQuoted(src, i) {
  const ch = src[i];
  if (ch === '/' && src[i + 1] === '/') { const e = src.indexOf('\n', i); return e < 0 ? src.length : e; }
  if (ch === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); return e < 0 ? src.length : e + 2; }
  if (ch === '/' && BEFORE_REGEX.test(src.slice(Math.max(0, i - 20), i))) {
    const m = REGEX_LITERAL.exec(src.slice(i, i + 2000));
    if (m) return i + m[0].length;
  }
  if (ch !== "'" && ch !== '"' && ch !== '`') return i;
  for (let j = i + 1; j < src.length; j++) {
    if (src[j] === '\\') { j++; continue; }
    if (src[j] === ch) return j + 1;
    if (ch === '`' && src[j] === '$' && src[j + 1] === '{') j = closing(src, j + 1) - 1;
  }
  return src.length;
}

// 여는 괄호 자리 at에서 짝이 닫힌 다음 자리.
function closing(src, at) {
  let depth = 0;
  for (let i = at; i < src.length; i++) {
    const next = skipQuoted(src, i);
    if (next !== i) { i = next - 1; continue; }
    if ('([{'.includes(src[i])) depth++;
    else if (')]}'.includes(src[i]) && --depth === 0) return i + 1;
  }
  return src.length;
}

// 스크립트의 agent(지시, 설정) 호출마다 설정 글자를 돌려준다. 설정이 없으면 '', 객체 글자가 아니거나(변수) 인자를 펼쳐 주면(...a) null.
function agentCalls(src) {
  const out = [];
  for (let i = 0; i < src.length; i++) {
    const next = skipQuoted(src, i);
    if (next !== i) { i = next - 1; continue; }
    if (!src.startsWith('agent(', i) || /[\w$.]/.test(src[i - 1] || '') || /function\s+$/.test(src.slice(Math.max(0, i - 12), i))) continue;
    const open = i + 5;
    const end = closing(src, open);
    let comma = -1;
    for (let j = open + 1; j < end - 1; j++) {
      const n = skipQuoted(src, j);
      if (n !== j) { j = n - 1; continue; }
      if ('([{'.includes(src[j])) { j = closing(src, j) - 1; continue; }
      if (src[j] === ',') { comma = j; break; }
    }
    const options = comma < 0 ? '' : src.slice(comma + 1, end - 1).trim();
    const spread = src.slice(open + 1, end - 1).trimStart().startsWith('...');
    out.push(!spread && (options === '' || options.startsWith('{')) ? options : null);
  }
  return out;
}

const literalOf = (options, key) => (new RegExp(`(?:^|[\\s{,])${key}\\s*:\\s*(['"\`])((?:(?!\\1)[^\\\\])*)\\1`).exec(options) || [])[2] || '';

function problemsOf(src, routing, sentCount = trialSentCount) {
  const calls = agentCalls(src);
  if (!calls.length) return [];
  const out = [];
  const bare = calls.filter((o) => o !== null && !/agentType|\.\.\./.test(o));
  if (bare.length) {
    const gets = bare.every((o) => /(?:^|[\s{,])model\s*:/.test(o)) ? '메인의 effort를 그대로 받는다' : '메인의 모델과 effort를 그대로 받아 가장 비싸게 돈다';
    out.push(`정의(agentType) 없이 띄우는 호출이 ${bare.length}곳이다. ${gets}. 라우팅 표에서 그 일의 칸을 찾아 agentType으로 적는다`);
  }
  if (!routing.length) return out;
  if (!TRIAL_SKIP.test(src)) {
    const high = new Set();
    const trials = new Set();
    // 남은 건만큼만 시험 정의로 보내는 스크립트는 원래 정의로 보내는 호출이 섞여도 맞다.
    const inScript = (def, name) => calls.some((o) => o && literalOf(o, 'agentType') === def && literalOf(o, 'label').includes(name));
    for (const o of calls) {
      const def = o ? literalOf(o, 'agentType') : '';
      const label = o ? literalOf(o, 'label') : '';
      const name = routing.map((r) => r.name).filter((n) => label.includes(n)).sort((a, b) => b.length - a.length)[0];
      if (!name || DEF_RANK(def) === null) continue;
      const cells = routing.filter((r) => r.name === name).map((r) => `${r.model}-${r.effort}`);
      const trial = routing.find((r) => r.name === name && r.trial)?.trial;
      if (trial && def !== trial && !inScript(trial, name) && (sentCount(trial, name) ?? TRIAL_TARGET) < TRIAL_TARGET) trials.add(`「${name}」은 ${trial}`);
      if (cells.every((c) => DEF_RANK(def) > DEF_RANK(c))) high.add(`「${name}」: 표의 칸은 ${cells.join(', ')}인데 ${def}로 보낸다`);
    }
    if (trials.size) out.push(`시험 표시가 있는 칸을 다른 정의로 보낸다. ${TRIAL_TARGET}건이 찰 때까지 시험 정의로 보내거나 지시에 \`시험 건너뜀: <까닭>\`을 적는다(${[...trials].join(', ')})`);
    if (high.size) out.push(`${[...high].join(', ')}. 표의 정의로 바꾸거나 지시에 \`높임: <까닭>\`을 적는다(\`높임: 없음\`이면 표의 정의다)`);
  }
  const named = calls.some((o) => o !== null && (literalOf(o, 'label') || !/(?:^|[\s{,])label\b/.test(o)));
  if (named && !/표에 없는 일\s*[:：]/.test(src) && !routing.some((r) => src.includes(r.name))) out.push('에이전트 이름(label)에 라우팅 표의 일 이름이 없다. `<표의 일 이름>: <요지>`나 `표에 없는 일: <이름>, <요지>`로 적는다');
  return out;
}

function scriptOf(toolInput) {
  if (typeof toolInput.script === 'string' && toolInput.script) return toolInput.script;
  const file = toolInput.scriptPath;
  if (typeof file !== 'string' || !path.isAbsolute(file) || fs.statSync(file).size > MAX_SCRIPT_BYTES) return '';
  return fs.readFileSync(file, 'utf8');
}

// 이 세션에 같은 알림을 이미 냈으면 false. 표시를 못 남기면 알린다.
function firstTime(session, text, dir = path.join(os.tmpdir(), 'kit-workflow-check')) {
  const key = crypto.createHash('sha256').update(`${session}\n${text}`).digest('hex').slice(0, 24);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, key), '', { flag: 'wx' });
    return true;
  } catch (err) {
    return err.code !== 'EEXIST';
  }
}

function main(raw) {
  const input = JSON.parse(raw);
  if (input.tool_name !== 'Workflow') return null;
  const problems = problemsOf(scriptOf(input.tool_input || {}), loadRouting()).filter((p) => firstTime(input.session_id || '', p));
  if (!problems.length) return null;
  for (const p of problems) noteAlert('Workflow 정의와 이름', 'alert', p.slice(0, 120));
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: `Workflow 점검 알림(막지 않는다. 다음 스크립트부터 고친다): ${problems.join('. ')}. (SUBAGENT_GUIDE 「부르는 법」)` } };
}

if (require.main === module) {
  let raw = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => (raw += c));
  process.stdin.on('end', () => {
    let out = null;
    try { out = main(raw); } catch { out = null; }
    if (out) process.stdout.write(JSON.stringify(out));
    process.exit(0);
  });
}

module.exports = { agentCalls, problemsOf, main };
