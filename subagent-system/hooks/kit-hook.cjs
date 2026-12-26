#!/usr/bin/env node
'use strict';

/**
 * 훅 감싸개. `node kit-hook.cjs <이름> <명령> [인자…]`로 훅 명령을 돌리고, 0.5초 넘게 걸린 실행과 끝나지 못한 실행(시간 제한으로 끊김)을
 * records/hook-time.tsv에 남긴다. 표준 입력, 표준 출력, 표준 에러, 종료 코드는 그대로 넘긴다.
 * 왜: 훅 안에서 재면 시간 제한으로 끊긴 실행이 남지 않는다. 훅마다 재는 코드를 넣지 않고 감싸개 하나로 모든 훅을 잰다. zsh가 없는 컴퓨터에서도 돌게 node로 짰다.
 * 전제:
 *  - 감싸개 자신은 표준 출력에 아무것도 쓰지 않는다. 막는 훅은 종료 2가 아니라 종료 0과 표준 출력 JSON으로 막기 때문이다. 감싸개 오류는 표준 에러로만 낸다.
 *  - 자식이 신호로 죽으면 128 + 신호 번호로 끝난다(그대로 넘기면 0, 성공이 되어 막는 훅이 꺼진다). 자식을 못 띄우면(명령 없음) 표준 에러에 까닭을 쓰고 1로 끝난다.
 *  - 시작할 때 표시 파일을 두고 끝나면 지운다. 다음 실행 때 15초 넘게 남은 표시는 끊긴 실행으로 적고 지운다(표시 이름의 pid가 살아 있으면 끊김이 아님).
 *  - 기록을 못 써도 훅 실행은 막지 않는다. 기록 자리는 SUBAGENT_RECORDS_DIR가 있으면 그것, 없으면 설정 폴더의 subagent-system/records다(키트의 다른 기록 훅과 같은 이름).
 * 훅이 대화에 넣은 글자 수는 records/hook-output.tsv(시각, 이름, 글자 수)에 한 줄로 남긴다. 글자가 0이면 적지 않는다. 왜: 장치 층 비용(훅이 대화에 넣는 글자)과 한 번도 걸리지 않은 훅을 훅 안 고치고 감싸개 하나로 재려는 것이다(work-metrics.js waste).
 *  - 글자 수는 표준 출력 JSON의 additionalContext, systemMessage, reason, permissionDecisionReason 길이 합이고, 그 꼴이 아니면 표준 출력 전체 길이(`{}`는 0)다. 종료 2면 표준 에러 길이를 더한다.
 *  - 표준 출력과 표준 에러는 끝난 뒤 그대로 넘긴다(관을 거침). 훅이 뒷일꾼을 떼어 내 관을 잡고 있으면 끝나지 않으므로 키트 훅은 그렇게 하지 않는다.
 * 표시 파일 이름(<이름>.<pid>.<시작 초>)과 기록 줄 꼴(시각, 이름, 걸린 ms, 상태의 4열)은 zsh 감싸개와 같아 둘이 서로의 끊긴 표시를 읽는다.
 * 막음 기록: 훅이 막는 출력(표준 출력 JSON의 decision block이나 permissionDecision deny, 종료 코드 2)을 내면 records/hook-blocks.tsv(시각, 세션, 판정 이름, 도구, 입력)에 한 줄씩 적는다.
 *  왜: 훅마다 기록 코드를 덧대면 빠진 훅이 회고의 낭비 보기(work-metrics.js waste)에 안 잡힌다. 지시문 점검이 그렇게 빠져 헛막음 3번이 보이지 않았다. 막는 훅은 모두 감싸개를 거치므로 여기서 한 번에 적는다.
 *  - 세션, 도구, 입력은 표준 입력 JSON에서 읽는다. 감싸개가 표준 입력을 읽어 자식에게 그대로 넘긴다(터미널이면 읽지 않고 이어 준다).
 *  - 판정 이름은 훅이 알려 준 것을 먼저 쓴다. 훅은 막는 출력 객체에 `named(출력, 이름들)`로 이름을 붙이고(JSON에는 실리지 않는다) 끝에서 `reportBlocks(출력)`을 부르면, 환경 변수 KIT_HOOK_BLOCKS_FILE이 가리키는 파일에 한 줄에 하나씩 적힌다.
 *    이름 뒤에 탭과 입력 글을 붙이면 그 줄의 입력 칸이 된다. 훅이 이름을 안 알리면 사유의 쌍점 앞 짧은 말, 그것도 없으면 훅 이름을 쓴다.
 *  - 훅 코드는 기록 파일을 직접 쓰지 않는다(겹쳐 쓰지 않으려는 것). 감싸개 없이 훅을 직접 돌리면(시험, 수동 실행) 막음 기록이 남지 않는다.
 * 판정 모드와 알림: 판정마다 막음(block), 알림(alert), 셈만(log)을 config.json `checkModes`(`{"<판정 이름>": "block"|"alert"|"log"}`)로 고른다. `checkMode(이름)`이 읽고, 키나 이름이 없거나 값이 모르는 말이면 block이다.
 *    막는 힘이 꼭 필요한 판정(NEVER_SOFTEN과 훅이 `checkMode(이름, 풀지 않을 이름들)`로 넘긴 것)은 설정에 있어도 늘 block이다.
 *    왜: 막음이 다시 쓰기와 토큰을 키웠는데 사용자 지적을 줄인 근거가 없는 판정만 알림이나 셈으로 내려, 사용자 정정에 닿는 막음은 그대로 둔다.
 *  - alert면 Stop 판정은 `pushAlert(세션, 이름, 글)`로 세션별 임시 파일(kit-alerts-<세션>.json)에 쌓고(이름마다 최신 하나, 다섯 줄, 합 1,000자, 6시간 넘은 것은 버림), 다음 UserPromptSubmit 때 check-relay.cjs(알림을 쌓는 묶음이 함께 깖)가 `takeAlerts`로 한 번 넣고 지운다.
 *    Stop의 additionalContext는 요청을 하나 더 만들어 막음과 같고 systemMessage는 모델에 닿지 않아서 다음 차례에 싣는다. PreToolUse 판정은 거절하지 않고 additionalContext만 낸다.
 *  - 알림과 셈은 `noteAlert(이름, 갈래, 요지)`로 감싸개에 알리면(환경 변수 KIT_HOOK_ALERTS_FILE) 감싸개가 records/hook-alerts.tsv(시각, 세션, 판정, 갈래, 도구, 입력 요지)에 적는다. 막음 기록과 같은 이유로 훅은 기록 파일을 직접 쓰지 않는다.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const BROKEN_AFTER_SEC = 15;
const SLOW_MS = 500;

const recordsDir = () => process.env.SUBAGENT_RECORDS_DIR || path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'subagent-system', 'records');

function stamp(sec) {
  const d = new Date(sec * 1000);
  const z = (n, w = 2) => String(n).padStart(w, '0');
  const off = -d.getTimezoneOffset();
  const sign = off < 0 ? '-' : '+';
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}T${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}${sign}${z(Math.floor(Math.abs(off) / 60))}${z(Math.abs(off) % 60)}`;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function logLine(rec, line) {
  try {
    fs.appendFileSync(path.join(rec, 'hook-time.tsv'), `${line}\n`);
  } catch {
    // 기록 실패가 훅 실행을 막지 않게 한다.
  }
}

// 앞서 끊긴 실행: 표시의 시작 초가 15초 넘게 지났고 그 pid가 이미 없으면 적고 지운다.
function recordBroken(run, rec, mark, nowSec) {
  let files;
  try {
    files = fs.readdirSync(run);
  } catch {
    return;
  }
  for (const f of files) {
    const file = path.join(run, f);
    if (file === mark) continue;
    const parts = f.split('.');
    if (parts.length < 3) continue;
    const start = Number(parts[parts.length - 1]);
    const pid = Number(parts[parts.length - 2]);
    if (!Number.isFinite(start) || !Number.isInteger(pid) || pid <= 0 || alive(pid)) continue;
    if (nowSec - start <= BROKEN_AFTER_SEC) continue;
    try {
      fs.unlinkSync(file);
    } catch {
      continue; // 동시에 도는 훅 가운데 지우기에 성공한 하나만 적는다.
    }
    logLine(rec, `${stamp(start)}\t${parts[0]}\t\t끊김(끝나지 못함)`);
  }
}

const BLOCKS_ENV = 'KIT_HOOK_BLOCKS_FILE';
const ALERTS_ENV = 'KIT_HOOK_ALERTS_FILE';

const configDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');

// 막는 힘을 풀지 않는 판정. 설정에 이름이 있어도 block이다. 다른 묶음의 훅은 제 판정 이름을 checkMode의 둘째 인자로 넘긴다.
const NEVER_SOFTEN = new Set(['결과 늦음', '이어 하기', '예약 정리', '결정 알림', '실무자 기다림', '남은 일 수', '문지기']);
const MODES = new Set(['block', 'alert', 'log']);

// 판정 이름의 모드. 설정을 못 읽거나 키, 이름이 없거나 값이 모르는 말이면 block(지금처럼 막는다). 멈춤 검사 판정은 「멈춤 검사 」 접두를 떼고도 NEVER_SOFTEN을 견준다.
function checkMode(name, never = new Set()) {
  const n = String(name ?? '').trim();
  if (!n || never.has(n) || NEVER_SOFTEN.has(n) || NEVER_SOFTEN.has(n.replace(/^멈춤 검사 /, ''))) return 'block';
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(configDir(), 'subagent-system', 'config.json'), 'utf8'));
    const v = cfg && typeof cfg.checkModes === 'object' && cfg.checkModes && !Array.isArray(cfg.checkModes) ? cfg.checkModes[n] : undefined;
    return MODES.has(v) ? v : 'block';
  } catch {
    return 'block';
  }
}

// 알림 쌓기. 세션별 임시 파일에 [{name, text, at}]을 둔다.
const ALERT_LINES = 5;
const ALERT_CHARS = 1000;
const ALERT_TTL_MS = 6 * 3600 * 1000;
const alertFile = (sid) => path.join(os.tmpdir(), `kit-alerts-${String(sid || 'none').replace(/[^\w-]/g, '')}.json`);
function readAlerts(sid, nowMs) {
  try {
    const a = JSON.parse(fs.readFileSync(alertFile(sid), 'utf8'));
    return Array.isArray(a) ? a.filter((x) => x && typeof x.name === 'string' && typeof x.text === 'string' && nowMs - Number(x.at) <= ALERT_TTL_MS) : [];
  } catch {
    return [];
  }
}
// 같은 판정은 최신 하나만 남긴다. 다섯 줄을 넘으면 오래된 것부터 버린다.
function pushAlert(sid, name, text, nowMs = Date.now()) {
  if (!sid) return false;
  try {
    const list = readAlerts(sid, nowMs).filter((x) => x.name !== name);
    list.push({ name, text: String(text), at: nowMs });
    const file = alertFile(sid);
    fs.writeFileSync(`${file}.${process.pid}`, JSON.stringify(list.slice(-ALERT_LINES)));
    fs.renameSync(`${file}.${process.pid}`, file);
    return true;
  } catch {
    return false;
  }
}
// 쌓인 알림을 줄로 만들어 돌려주고 파일을 지운다. 합이 1,000자를 넘으면 줄여 자른다. 없으면 빈 글.
function takeAlerts(sid, nowMs = Date.now()) {
  const list = readAlerts(sid, nowMs).slice(-ALERT_LINES);
  try {
    fs.rmSync(alertFile(sid), { force: true });
  } catch {
    // 지우지 못해도 다음 차례에 한 번 더 실릴 뿐이다.
  }
  if (!list.length) return '';
  const body = list.map((x) => `- ${x.text.replace(/\s+/g, ' ')}`).join('\n');
  return body.length > ALERT_CHARS ? `${body.slice(0, ALERT_CHARS - 1)}…` : body;
}

// 훅 쪽에서 부른다. 알림이나 셈을 감싸개에 알린다. 감싸개 밖이면 아무것도 하지 않는다.
function noteAlert(name, kind, detail = '') {
  const file = process.env[ALERTS_ENV];
  if (!file || !name) return;
  try {
    fs.appendFileSync(file, `${[name, kind, detail].map((c) => String(c).replace(/[\t\n]/g, ' ')).join('\t')}\n`);
  } catch {
    // 기록 실패가 훅 실행을 막지 않게 한다.
  }
}

// 훅이 막는 출력 객체에 판정 이름을 붙인다. 열거되지 않는 속성이라 JSON으로 나가지 않는다.
function named(out, names) {
  if (out && typeof out === 'object') Object.defineProperty(out, 'blockNames', { value: names, enumerable: false, configurable: true });
  return out;
}

// 훅 쪽에서 부른다. 감싸개가 준 파일에 판정 이름을 한 줄에 하나씩 적는다. 감싸개 밖이면 아무것도 하지 않는다.
function reportBlocks(out) {
  const file = process.env[BLOCKS_ENV];
  if (!file || !out || !Array.isArray(out.blockNames) || !out.blockNames.length) return;
  try {
    fs.appendFileSync(file, `${out.blockNames.map((n) => String(n).replace(/\n/g, ' ')).join('\n')}\n`);
  } catch {
    // 기록 실패가 훅 실행을 막지 않게 한다.
  }
}

// 표준 입력을 끝까지 읽는다. 터미널이거나 읽지 못하면 null(그때는 자식에게 입력을 그대로 이어 준다).
// 맥의 관은 비동기라 EAGAIN이 날 수 있어 기다렸다 다시 읽는다. process.stdin을 건드리면 입력이 비동기로 바뀌어 쓰지 않는다.
function readStdin() {
  try {
    if (require('node:tty').isatty(0)) return null;
  } catch {
    return null;
  }
  const chunks = [];
  const buf = Buffer.alloc(65536);
  for (;;) {
    let n;
    try {
      n = fs.readSync(0, buf, 0, buf.length, null);
    } catch (e) {
      if (e.code === 'EAGAIN') {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
        continue;
      }
      if (e.code === 'EOF') break;
      return null;
    }
    if (n === 0) break;
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }
  return Buffer.concat(chunks);
}

// 막는 출력이면 사유를, 아니면 null. 막는 출력: 종료 코드 2, decision이 block, permissionDecision이 deny.
function blockReason(r) {
  const out = r.stdout ? r.stdout.toString('utf8').trim() : '';
  if (out && out !== '{}') {
    try {
      const j = JSON.parse(out);
      const h = j && typeof j === 'object' ? j.hookSpecificOutput || {} : {};
      if (j && j.decision === 'block') return String(j.reason || '');
      if (h.permissionDecision === 'deny') return String(h.permissionDecisionReason || '');
    } catch {
      // JSON이 아니면 종료 코드만 본다.
    }
  }
  if (r.status === 2) return r.stderr ? r.stderr.toString('utf8') : '';
  return null;
}

// 판정 이름: 사유가 「짧은 말: …」로 시작하면 그 짧은 말, 아니면 훅 이름.
function guessName(reason, hook) {
  const head = String(reason).split(':')[0].trim();
  return String(reason).includes(':') && /^[^\n.。]{1,16}$/.test(head) ? head : hook;
}

function recordBlocks(rec, hook, nowSec, input, r, reported) {
  const reason = blockReason(r);
  if (reason === null) return;
  const lines = reported.length ? reported : [guessName(reason, hook)];
  const sid = String(input.session_id || 'none');
  const tool = input.tool_name || input.hook_event_name || '';
  const key = input.tool_name ? `${input.tool_name}:${JSON.stringify(input.tool_input || {})}`.slice(0, 160) : '';
  const rows = lines.map((l) => {
    const [name, given] = String(l).split('\t');
    return [new Date(nowSec * 1000).toISOString(), sid, name, tool, given ?? key].map((c) => String(c).replace(/[\t\n]/g, ' ')).join('\t');
  });
  try {
    fs.appendFileSync(path.join(rec, 'hook-blocks.tsv'), `${rows.join('\n')}\n`);
  } catch {
    // 기록 실패가 훅 실행을 막지 않게 한다.
  }
}

// 훅이 대화에 넣은 글자 수. JSON이면 대화에 실리는 문구 필드만, 아니면 표준 출력 전체를 센다.
function outputChars(r) {
  const out = r.stdout ? r.stdout.toString('utf8') : '';
  let n = 0;
  const text = out.trim();
  if (text && text !== '{}') {
    try {
      const j = JSON.parse(text);
      const h = j && typeof j === 'object' ? j.hookSpecificOutput || {} : {};
      const len = (v) => (typeof v === 'string' ? v.length : 0);
      n = len(h.additionalContext) + len(h.permissionDecisionReason) + len(j.reason) + len(j.systemMessage) + len(j.additionalContext);
    } catch {
      n = text.length;
    }
  }
  if (r.status === 2 && r.stderr) n += r.stderr.toString('utf8').length;
  return n;
}

function recordAlerts(rec, nowSec, input, file) {
  let lines;
  try {
    lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
    fs.unlinkSync(file);
  } catch {
    return; // 훅이 알림을 알리지 않았으면 파일이 없다.
  }
  const sid = String(input.session_id || 'none');
  const tool = input.tool_name || input.hook_event_name || '';
  const key = input.tool_name ? `${input.tool_name}:${JSON.stringify(input.tool_input || {})}`.slice(0, 160) : '';
  const rows = lines.map((l) => {
    const [name, kind, given] = l.split('\t');
    return [new Date(nowSec * 1000).toISOString(), sid, name, kind, tool, given || key].map((c) => String(c).replace(/[\t\n]/g, ' ')).join('\t');
  });
  try {
    fs.appendFileSync(path.join(rec, 'hook-alerts.tsv'), `${rows.join('\n')}\n`);
  } catch {
    // 기록 실패가 훅 실행을 막지 않게 한다.
  }
}

function main(argv) {
  const [name, cmd, ...args] = argv;
  if (!name || !cmd) {
    process.stderr.write('kit-hook: 사용법: kit-hook.cjs <이름> <명령> [인자…]\n');
    return 1;
  }
  const rec = recordsDir();
  const run = path.join(rec, 'hook-running');
  const t0 = Date.now();
  const nowSec = Math.floor(t0 / 1000);
  const mark = path.join(run, `${name}.${process.pid}.${nowSec}`);
  try {
    fs.mkdirSync(run, { recursive: true });
    fs.writeFileSync(mark, '');
    recordBroken(run, rec, mark, nowSec);
  } catch {
    // 표시를 못 둬도 훅은 돌린다.
  }

  const stdin = readStdin();
  const blocksFile = `${mark}.blocks`;
  const alertsFile = `${mark}.alerts`;
  const r = spawnSync(cmd, args, {
    stdio: [stdin === null ? 'inherit' : 'pipe', 'pipe', 'pipe'],
    input: stdin === null ? undefined : stdin,
    env: { ...process.env, [BLOCKS_ENV]: blocksFile, [ALERTS_ENV]: alertsFile },
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.stdout && r.stdout.length) process.stdout.write(r.stdout);
  if (r.stderr && r.stderr.length) process.stderr.write(r.stderr);

  const ms = Date.now() - t0;
  try {
    fs.unlinkSync(mark);
  } catch {
    // 이미 없으면 그만이다.
  }
  if (ms > SLOW_MS) logLine(rec, `${stamp(nowSec)}\t${name}\t${ms}\t끝남`);

  let input = {};
  try {
    input = stdin ? JSON.parse(stdin.toString('utf8')) || {} : {};
  } catch {
    input = {};
  }
  let reported = [];
  try {
    reported = fs.readFileSync(blocksFile, 'utf8').split('\n').filter(Boolean);
    fs.unlinkSync(blocksFile);
  } catch {
    // 훅이 이름을 알리지 않았으면 파일이 없다.
  }
  recordBlocks(rec, name, nowSec, input, r, reported);
  recordAlerts(rec, nowSec, input, alertsFile);

  const chars = outputChars(r);
  if (chars > 0) {
    try {
      fs.appendFileSync(path.join(rec, 'hook-output.tsv'), `${stamp(nowSec)}\t${name}\t${chars}\n`);
    } catch {
      // 기록 실패가 훅 실행을 막지 않게 한다.
    }
  }

  if (r.error) {
    process.stderr.write(`kit-hook: ${name}: 명령을 띄우지 못했습니다(${cmd}): ${r.error.message}\n`);
    return 1;
  }
  if (typeof r.status === 'number') return r.status;
  const num = os.constants.signals[r.signal];
  return 128 + (typeof num === 'number' ? num : 0);
}

// 다른 묶음이 훅에 얹는 검사: 훅 파일 옆 `<훅 이름>.d/*.cjs`를 이름 순서로 읽는다. 파일마다 `module.exports = (lib) => ({ … })`이고, lib는 훅이 넘기는 부품이다.
// 왜: 훅 안에 두면 그 묶음 없이 깐 설치에서 없는 문서와 스크립트를 까닭으로 막고, 훅을 하나 더 등록하면 호출마다 도는 훅이 는다.
// 전제: 묶음을 깔아야 파일이 생긴다. 없는 폴더와 깨진 파일은 건너뛴다(훅 오류로 일을 막지 않게).
function addOns(hookFile, lib) {
  const dir = hookFile.replace(/\.c?js$/, '.d');
  let files;
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.cjs')).sort();
  } catch {
    return [];
  }
  return files.flatMap((f) => {
    try {
      return [require(path.join(dir, f))(lib)];
    } catch {
      return [];
    }
  });
}

// exit 대신 exitCode: 맥의 관(pipe) 쓰기는 비동기라 process.exit가 큰 출력을 자를 수 있다.
if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { named, reportBlocks, blockReason, guessName, checkMode, pushAlert, takeAlerts, noteAlert, addOns, NEVER_SOFTEN };
