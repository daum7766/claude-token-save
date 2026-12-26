// 막는 훅의 판정을 막음, 알림, 셈만으로 나누는 설정(checkModes)과 그 둘레를 본다: 달러 둘 꼴 거절, 알림 쌓기, 지시문 검사의 한꺼번에 알림, 멈춘 듯의 명령 첫 줄, 고정 판정 이름.
// 왜: 막음을 알림이나 셈으로 내리는 설정이 키가 없을 때 지금처럼 막고, 알림이 한 번만 정확히 들어가야 한다.
// 전제: 설정 폴더(CLAUDE_CONFIG_DIR)와 임시 폴더는 시험마다 임시 값으로 주고, 안 깐 묶음의 훅은 건너뛴다. 달러 기호 둘과 괄호가 이어진 글은 파일에 담지 않고 이어 붙여 만든다(하네스 확인 창에 걸리는 꼴).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { missingFiles } from './fixtures/installedLayout.js';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SUB = path.resolve(HERE, '..', '..');
const HOOKS = path.join(SUB, 'hooks');
const KH = path.join(HOOKS, 'kit-hook.cjs');
const D2 = '$'.repeat(2);

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
// 설정 폴더 하나: checkModes(와 그 밖의 값)를 config.json에 둔다.
function cfgDir(config) {
  const d = tmp('dlt-cfg-');
  fs.mkdirSync(path.join(d, 'subagent-system'), { recursive: true });
  if (config) fs.writeFileSync(path.join(d, 'subagent-system', 'config.json'), JSON.stringify(config));
  return d;
}
// 환경 변수를 잠깐 바꿔 함수를 돌린다(같은 프로세스 안에서 checkMode가 설정을 읽는 시험용).
function withConfig(config, fn) {
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = cfgDir(config);
  try {
    return fn();
  } finally {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = before;
  }
}

describe('rm-guard', { skip: missingFiles('subagent-system/hooks/rm-guard.js') }, () => {
  const LOG = path.join(tmp('dlt-asks-'), 'asks.jsonl');
  function rm(command) {
    const r = spawnSync(process.execPath, [path.join(HOOKS, 'rm-guard.js')], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: os.tmpdir() }), encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: cfgDir(), ASK_LOG_FILE: LOG } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null;
  }
  const lastRow = () => JSON.parse(fs.readFileSync(LOG, 'utf8').trim().split('\n').pop());

  it('Bash 글에 달러 둘 바로 뒤 여는 괄호나 중괄호가 있으면 거절하고 Write 안내를 낸다(rm이 없어도)', () => {
    for (const command of [`node -e "${D2}('[data-mk]')"`, `echo ${D2}{x}`, `cat <<'EOF'\nconst a = ${D2}('.k');\nEOF`]) {
      const out = rm(command);
      assert.equal(out.permissionDecision, 'deny', command);
      assert.match(out.permissionDecisionReason, /Write로 파일에 쓰고 짧은 명령으로 돌린다/);
      assert.equal(lastRow().hook, 'rm-guard:dollar', '꼬리표가 따로다');
    }
  });

  it('달러 둘 홀로(SQL DO, PID 임시 이름, sed 줄 끝)와 달러 둘이 없는 heredoc은 거절하지 않는다', () => {
    const ok = [
      `psql <<'SQL'\nDO ${D2}\nBEGIN\n  PERFORM 1;\nEND\n${D2};\nSQL`,
      `echo hi > /tmp/x_${D2}`,
      `sed 's/\\${D2}//' f.txt`,
      `cat <<'EOF'\nconst a = \`\${x}\`;\nEOF`,
      `echo ${D2} ( x )`,
    ];
    for (const command of ok) assert.equal(rm(command), null, command);
  });
});

describe('판정 모드와 알림 쌓기', () => {
  const kit = require(KH);
  let n = 0;
  const sidOf = (tag) => `dlt-${process.pid}-${tag}-${n++}`;


  it('같은 판정은 최신 하나, 다섯 줄, 1,000자, 6시간 넘은 것은 버린다', () => {
    const sid = sidOf('s3b');
    kit.pushAlert(sid, '견본 판정 가', '견본 판정 가: 옛 글');
    kit.pushAlert(sid, '견본 판정 가', '견본 판정 가: 새 글');
    let body = kit.takeAlerts(sid);
    assert.match(body, /새 글/);
    assert.doesNotMatch(body, /옛 글/);
    const many = sidOf('s3c');
    for (let i = 0; i < 7; i++) kit.pushAlert(many, `판정${i}`, `판정${i}: ${'가'.repeat(400)}`);
    body = kit.takeAlerts(many);
    assert.ok(body.length <= 1000, `1,000자 상한 ${body.length}`);
    assert.ok(body.split('\n').length <= 5, '다섯 줄 상한');
    assert.doesNotMatch(body, /판정[01]:/, '오래된 줄부터 버린다');
    const old = sidOf('s3d');
    const now = Date.now();
    kit.pushAlert(old, '견본 판정 가', '견본 판정 가: 일곱 시간 전', now - 7 * 3600 * 1000);
    assert.equal(kit.takeAlerts(old, now), '', '6시간 넘은 것은 버린다');
    const fresh = sidOf('s3e');
    kit.pushAlert(fresh, '견본 판정 가', '견본 판정 가: 다섯 시간 전', now - 5 * 3600 * 1000);
    assert.match(kit.takeAlerts(fresh, now), /다섯 시간 전/);
  });




  it('checkModes 키가 없거나 이름이 없거나 값이 틀리면 막는다', () => {
    assert.equal(withConfig(null, () => kit.checkMode('견본 판정 가')), 'block', '설정 파일이 없음');
    assert.equal(withConfig({}, () => kit.checkMode('견본 판정 가')), 'block', 'checkModes 키가 없음');
    assert.equal(withConfig({ checkModes: { '견본 판정 나': 'alert' } }, () => kit.checkMode('견본 판정 가')), 'block', '이름이 없음');
    assert.equal(withConfig({ checkModes: { '견본 판정 가': '끔' } }, () => kit.checkMode('견본 판정 가')), 'block', '모르는 값');
    assert.equal(withConfig({ checkModes: ['견본 판정 가'] }, () => kit.checkMode('견본 판정 가')), 'block', '꼴이 틀림');
    assert.equal(withConfig({ checkModes: { '견본 판정 가': 'alert', '견본 판정 나': 'log' } }, () => [kit.checkMode('견본 판정 가'), kit.checkMode('견본 판정 나')].join()), 'alert,log');
    assert.equal(withConfig({ checkModes: { '견본 판정 가': 'log' } }, () => kit.checkMode('견본 판정 가', new Set(['견본 판정 가']))), 'block', '훅이 풀지 않는다고 넘긴 이름');
    for (const name of kit.NEVER_SOFTEN) assert.equal(withConfig({ checkModes: { [name]: 'log' } }, () => kit.checkMode(name)), 'block', name);
    assert.equal(withConfig({ checkModes: { '남은 일 수': 'log' } }, () => kit.checkMode('멈춤 검사 남은 일 수')), 'block', '멈춤 검사 접두를 떼고도 견준다');
  });


});

describe('지시문 검사', { skip: missingFiles('subagent-system/hooks/brief-check.js', 'subagent-system/hooks/kit-hook.cjs') }, () => {
  const brief = require(path.join(HOOKS, 'brief-check.js'));
  const dir = tmp('dlt-brief-');
  const table = path.join(dir, 'ROUTING_TABLE.md');
  fs.writeFileSync(table, ['# 라우팅 표', '', '| | low | medium | high | xhigh |', '|:---|:---|:---|:---|:---|', '| **Sonnet** | 분석과 가공 | 문서 작성, 구현과 문서 | 리뷰 지적 수정 | |'].join('\n'));
  function run(toolInput, config) {
    const rec = tmp('dlt-brec-');
    const alertsFile = path.join(rec, 'a.txt');
    const r = spawnSync(process.execPath, [path.join(HOOKS, 'brief-check.js')], { input: JSON.stringify({ tool_name: 'Agent', tool_input: toolInput }), encoding: 'utf8', env: { ...process.env, SUBAGENT_RECORDS_DIR: rec, CLAUDE_CONFIG_DIR: cfgDir(config), BRIEF_CHECK_ROUTING_FILES: table, KIT_HOOK_ALERTS_FILE: alertsFile } });
    assert.equal(r.status, 0, r.stderr);
    return { out: r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null, alerts: fs.existsSync(alertsFile) ? fs.readFileSync(alertsFile, 'utf8') : '' };
  }
  const FILLER = '세부 지시: 아래 파일들을 읽고 요구대로 고친다. '.repeat(40);
  // 목표만 있고 결정 문서가 없으며(1), description에 표의 일 이름이 없고(2), 실무자에게 커밋을 시키는(3) 지시.
  const toolInput = { subagent_type: 'sonnet-medium', description: '이름 없는 일: 임의', prompt: `목표: 훅이 막는 것.\n${FILLER}\n작업을 마치면 \`git commit\`으로 커밋한다.` };

  it('고정 이름 셋은 문구가 달라도 같은 이름이고 모드대로 막음, 알림, 셈만으로 갈린다', () => {
    const t = '시험 표시(`haiku-high`)';
    const probs = [`「분석과 가공」 칸에 ${t}가 있고 건이다.`, 'description에 라우팅 표의 일 이름이 없다. 적어라', '「문서 작성」은 라우팅 표에서 sonnet-low 칸인데 opus-high로 보냈다.'];
    assert.deepEqual(probs.map(brief.problemName), ['지시문 시험 표시', '지시문 일 이름', '지시문 칸']);
    assert.deepEqual(brief.VERDICT_NAMES, ['지시문 시험 표시', '지시문 일 이름', '지시문 칸']);
    assert.match(brief.problemName('`목표:` 줄이 없다. 적어라'), /^지시문 점검 `목표/, '그 밖의 문제는 지시문 점검 머리를 단다');
    const part = withConfig({ checkModes: { '지시문 시험 표시': 'alert', '지시문 일 이름': 'log' } }, () => brief.partitionProblems(probs));
    assert.deepEqual([part.alert.length, part.log.length, part.block.length], [1, 1, 1]);
    // 설치본 설정에 checkModes가 있어도 「설정 없음」을 보도록 빈 설정 폴더로 돌린다.
    assert.equal(withConfig(null, () => brief.partitionProblems(probs)).block.length, 3, '설정이 없으면 모두 막는다');
  });

  it('걸린 것이 셋이고 모두 alert면 거절 없이 한 번에 셋을 알린다', () => {
    const blocked = run(toolInput, null);
    const text = blocked.out.permissionDecisionReason;
    assert.equal(blocked.out.permissionDecision, 'deny');
    assert.match(text, /결정 문서 경로가 없다/);
    assert.match(text, /description에 라우팅 표의 일 이름이 없다/);
    assert.match(text, /지시문이 실무자에게 워크트리 만들기나 커밋/);
    // 회사 규칙 묶음이 안 깔린 설치에서도 같은 셋이 나오게 company를 켠 채로 부른다(하위 프로세스는 임시 설정 폴더라 깔림으로 읽는다).
    const probs = brief.check(toolInput, brief.parseRoutingTable(fs.readFileSync(table, 'utf8')), { company: true });
    assert.equal(probs.length, 3, probs.join('\n'));
    const modes = Object.fromEntries(probs.map((p) => [brief.problemName(p), 'alert']));
    const soft = run(toolInput, { checkModes: modes });
    assert.equal(soft.out.permissionDecision, undefined, '거절하지 않는다');
    const ctx = soft.out.additionalContext;
    for (const p of probs) assert.ok(ctx.includes(p), `알림에 든다: ${p.slice(0, 30)}`);
    assert.equal(soft.alerts.trim().split('\n').length, 3, '알림 셋이 감싸개에 알려진다');
    // 일부만 alert면 막는 것은 막고 알림은 참고로 함께 보인다.
    const mixed = run(toolInput, { checkModes: { '지시문 일 이름': 'alert' } });
    assert.equal(mixed.out.permissionDecision, 'deny');
    assert.match(mixed.out.permissionDecisionReason, /참고\(막지 않는 알림/);
  });
});

describe('멈춘 듯', { skip: missingFiles('subagent-system/hooks/stall-check.js') }, () => {
  const stall = require(path.join(HOOKS, 'stall-check.js'));
  const NOW = Date.parse('2026-11-13T12:00:00Z');
  const entry = (minAgo, input, base = NOW) => JSON.stringify({ type: 'assistant', timestamp: new Date(base - minAgo * 60000).toISOString(), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', name: 'Bash', input }] } }) + '\n';
  const write = (text) => { const f = path.join(tmp('dlt-stall-'), 'agent-a1.jsonl'); fs.writeFileSync(f, text); return f; };

  it('결과 없는 Bash가 제한 시간을 넘겼을 때만 명령 첫 줄이 나온다(기본 2분, 지정값, 최대 10분)', () => {
    const cmd = { command: '\n  node -e "go()"  \nsecond line' };
    assert.deepEqual(stall.pendingBash(write(entry(3, cmd)), NOW), { first: 'node -e "go()"', over: true }, '기본 2분을 넘김');
    assert.equal(stall.pendingBash(write(entry(1, cmd)), NOW).over, false, '제한 시간 안');
    assert.equal(stall.pendingBash(write(entry(3, { ...cmd, timeout: 300000 })), NOW).over, false, '지정값 5분 안');
    assert.equal(stall.pendingBash(write(entry(6, { ...cmd, timeout: 300000 })), NOW).over, true, '지정값 5분 넘김');
    assert.equal(stall.pendingBash(write(entry(9, { ...cmd, timeout: 9999999 })), NOW).over, false, '최대 10분으로 자름');
    assert.equal(stall.pendingBash(write(entry(11, { ...cmd, timeout: 9999999 })), NOW).over, true);
    assert.equal(stall.pendingBash(write(entry(5, { command: 'x'.repeat(200) })), NOW).first.length, 80, '80자까지');
    const notBash = JSON.stringify({ type: 'assistant', timestamp: new Date(NOW - 600000).toISOString(), message: { content: [{ type: 'tool_use', name: 'Read', input: {} }] } }) + '\n';
    assert.equal(stall.pendingBash(write(notBash), NOW), null, 'Bash가 아니면 싣지 않는다');
    const withResult = entry(30, cmd) + JSON.stringify({ type: 'user', timestamp: new Date(NOW - 20 * 60000).toISOString(), message: { content: [{ type: 'tool_result', content: 'ok' }] } }) + '\n';
    assert.equal(stall.pendingBash(write(withResult), NOW), null, '결과가 있으면 싣지 않는다');
  });

  it('멈춘 듯 알림에 명령 첫 줄과 다시 보내지 말라는 안내가 들고, 제한 시간 안이면 싣지 않는다', () => {
    function stuck(minAgo, input) {
      const root = tmp('dlt-stuck-');
      const sub = path.join(root, 'sess', 'subagents');
      fs.mkdirSync(sub, { recursive: true });
      const file = path.join(sub, 'agent-a1.jsonl');
      fs.writeFileSync(path.join(sub, 'agent-a1.meta.json'), JSON.stringify({ description: '구현: 목록' }));
      fs.writeFileSync(file, entry(minAgo, input, Date.now()));
      const t = new Date(Date.now() - 45 * 60000);
      fs.utimesSync(file, t, t);
      const sid = `dlt-stall-${process.pid}-${minAgo}`;
      const out = stall.check({ hook_event_name: 'Stop', session_id: sid, transcript_path: path.join(root, 'sess.jsonl'), last_assistant_message: '끝냈습니다.\n\n**⑧ 다음**\n- AI: 할 일이 없습니다.\n- 대표님: 없습니다.', background_tasks: [{ id: 'a1', type: 'subagent', status: 'running', description: '구현: 목록' }], session_crons: [{ id: 'c1', schedule: '7,22,37,52 * * * *', recurring: true, prompt: '<check-in> 뒤 작업 확인: …' }] });
      fs.rmSync(path.join(os.tmpdir(), `stall-check-${sid}.json`), { force: true });
      return out;
    }
    const over = stuck(45, { command: 'node big.js --all\nrest', timeout: 120000 });
    assert.match(over.reason, /^멈춘 듯: 구현: 목록\(id a1, 45분째/);
    assert.match(over.reason, /마지막 명령\(첫 줄\): node big\.js --all/);
    assert.match(over.reason, /승인 창이니 같은 명령을 다시 보내지 말고 파일로 써서 짧은 명령으로 돌린다\. 다시 띄우는 지시에 이 문구를 넣는다\./);
    // 호출 시각이 최근(제한 시간 안)인 기록은 명령을 싣지 않는다. 멈춘 듯 알림 자체는 그대로다.
    const within = stuck(0, { command: 'node big.js --all', timeout: 600000 });
    assert.match(within.reason, /^멈춘 듯/);
    assert.doesNotMatch(within.reason, /마지막 명령|승인 창/);
  });
});

describe('장치 셈', { skip: missingFiles('subagent-system/scripts/deviceCensus.js', 'subagent-system/hooks/brief-check.js') }, () => {
  it('거절 기록은 승인 창으로 세지 않고 고정 판정 이름과 접두를 원본에서 읽는다', async () => {
    const census = await import('../deviceCensus.js');
    for (const hook of ['rm-guard:deny', 'rm-guard:trash', 'rm-guard:dollar', 'wait-loop-guard']) assert.equal(census.isDenyRecord(hook), true, hook);
    for (const hook of ['rm-guard', 'supabase-sql-guard', 'claude-code', undefined]) assert.equal(census.isDenyRecord(hook), false, String(hook));
    const names = census.verdictNames(fs.readFileSync(path.join(HOOKS, 'brief-check.js'), 'utf8'));
    for (const n of ['지시문 시험 표시', '지시문 일 이름', '지시문 칸']) assert.ok(names.literals.includes(n), n);
    assert.equal(names.prefix, '지시문 점검 ');
  });
});
