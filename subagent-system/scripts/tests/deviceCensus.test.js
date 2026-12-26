import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { nameKey, verdictNames, fragmentsOf, settingsHooks, catches, inventory, projectInventory, projectTranscriptDirs, resolveName, attribute, blockEvents, scanTranscript, tally, hintOf, COMMIT_NOTE, sessionModels, modelIndex, modelCompare } from '../deviceCensus.js';

const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(SCRIPTS, 'work-metrics.js');
const SESSION = '11111111-2222-3333-4444-555555555555';
const tempRoots = [];
after(() => {
  for (const r of tempRoots) fs.rmSync(r, { recursive: true, force: true });
});

// 판정 이름 꼴 셋(머리, 접두, 박힌 이름)을 다 가진 가짜 훅 원본.
const STOP_HOOK = [
  "const { named } = require('./kit-hook.cjs');",
  'function check(text) {',
  '  const parts = [];',
  "  if (text.includes('a')) parts.push(`실무자 기다림: 뒤에서 도는 실무자를 기다리며 멈추려 한다. 예약을 건다.`);",
  "  if (text.includes('b')) parts.push('이어 하기: 답 끝 다음 칸에 AI 할 일이 남았다. 이어 한다.');",
  "  return named({ decision: 'block', reason: parts.join(' ') }, parts.map((x) => `멈춤 검사 ${x.split(':')[0]}`));",
  '}',
].join('\n');
const BRIEF_HOOK = [
  "const { named } = require('./kit-hook.cjs');",
  'function check(input) {',
  '  const problems = [];',
  "  problems.push('결정 문서 경로가 없다. 결정 문서 경로를 적어라.');",
  '  problems.push(`「${cell}」 칸에 시험 표시가 있고 이 회고 구간에 시험 정의로 보낸 건이 적다.`);',
  "  return named({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: '서브에이전트 지시문을 보내기 전에 고쳐라.\\n- ' + problems.join('\\n- ') } }, problems.map((p) => `지시문 점검 ${p.split(/[.:(]/)[0].trim().slice(0, 40)}`));",
  '}',
].join('\n');
const CHURN_HOOK = [
  "const { named } = require('./kit-hook.cjs');",
  "const out = named({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: `견본 신호: ${rel} 파일을 본다.` } }, [`견본 신호\\t${rel} ${n}회`]);",
].join('\n');

describe('판정 이름 뽑기', () => {
  it('접두와 머리 이름을 사유 머리 꼴에서 뽑는다', () => {
    const n = verdictNames(STOP_HOOK);
    assert.equal(n.prefix, '멈춤 검사 ');
    assert.deepEqual(n.heads.sort(), ['실무자 기다림', '이어 하기'].sort());
  });
  it('problems.push 글의 머리를 접두 꼴 훅의 판정으로 본다', () => {
    const n = verdictNames(BRIEF_HOOK);
    assert.equal(n.prefix, '지시문 점검 ');
    assert.ok(n.problems.includes('결정 문서 경로가 없다'));
  });
  it('named에 박힌 이름을 뽑는다', () => {
    assert.deepEqual(verdictNames(CHURN_HOOK).literals, ['견본 신호']);
  });
  it('다른 훅이 부르는 훅은 named가 없어도 머리 글자를 판정으로 본다', () => {
    const src = "return `견본 대조: 견본 글이 없다.`;";
    assert.deepEqual(verdictNames(src).heads, []);
    assert.deepEqual(verdictNames(src, { called: true }).heads, ['견본 대조']);
  });
  it('열쇠는 칸 이름과 잘린 정의 이름을 줄여 같은 판정을 한데 묶는다', () => {
    assert.equal(nameKey('「정책 점검」은 라우팅 표에서 opus-low 칸인데 opu'), nameKey('「리뷰 지적 수정」은 라우팅 표에서 sonnet-medium 칸인데 op'));
    assert.notEqual(nameKey('지시문이 전체 시험 명령만 준다'), nameKey('지시문이 실무자에게 워크트리 만들기'));
  });
  it('주석 줄은 조각에 넣지 않는다', () => {
    const f = fragmentsOf("// 주석 안의 긴 한국어 문장은 조각이 아니다\nconst a = '사유 글에 실리는 긴 한국어 문장이다';");
    assert.deepEqual(f, ['사유 글에 실리는 긴 한국어 문장이다']);
  });
});

describe('등록 읽기', () => {
  it('이름표로 장치를 묶고 설정 폴더 밖 훅은 바깥으로 센다', () => {
    const settings = {
      hooks: {
        Stop: [{ hooks: [{ command: 'node "$HOME/.claude/subagent-system/hooks/kit-hook.cjs" stall-check node "$HOME/.claude/subagent-system/hooks/stall-check.js" # kit:routing/stall-check' }, { command: '/usr/local/bin/other-tool hook' }] }],
        PreToolUse: [{ matcher: 'Agent', hooks: [{ command: 'node "$HOME/.claude/subagent-system/hooks/brief-check.js" # kit:routing/brief-check' }] }],
      },
    };
    const { hooks, outside } = settingsHooks(settings, '/home/u/.claude');
    assert.equal(outside, 1);
    assert.deepEqual(hooks.map((h) => h.name).sort(), ['brief-check', 'stall-check']);
    assert.equal(hooks.find((h) => h.name === 'stall-check').file, '/home/u/.claude/subagent-system/hooks/stall-check.js');
    const brief = hooks.find((h) => h.name === 'brief-check');
    assert.ok(catches(brief, 'Agent'));
    assert.ok(!catches(brief, 'Bash'));
  });
});

// 가짜 설정 폴더: 훅 셋, 등록 없는 개인 훅 하나, 커밋 훅 하나, 스킬 하나, 정의 하나.
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'device-census-test-'));
  tempRoots.push(root);
  const claude = path.join(root, 'claude');
  const hooks = path.join(claude, 'subagent-system', 'hooks');
  const records = path.join(root, 'records');
  fs.mkdirSync(path.join(hooks, 'git', 'commit-msg.d'), { recursive: true });
  fs.mkdirSync(path.join(claude, 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(claude, 'skills', 'tidy'), { recursive: true });
  fs.mkdirSync(path.join(claude, 'agents'), { recursive: true });
  fs.mkdirSync(path.join(claude, 'projects', '-work'), { recursive: true });
  fs.mkdirSync(records, { recursive: true });
  fs.writeFileSync(path.join(hooks, 'stall-check.js'), STOP_HOOK);
  fs.writeFileSync(path.join(hooks, 'brief-check.js'), BRIEF_HOOK);
  fs.writeFileSync(path.join(hooks, 'quiet-check.js'), "process.stdout.write('{}');");
  fs.writeFileSync(path.join(hooks, 'guardShared.cjs'), 'module.exports = {};');
  fs.writeFileSync(path.join(hooks, 'git', 'commit-msg.d', '20-demo-rule.cjs'), "module.exports = { run: () => '견본 규칙에 걸려 커밋을 막았습니다' };");
  fs.writeFileSync(path.join(claude, 'skills', 'tidy', 'SKILL.md'), '---\nname: tidy\n---\n');
  fs.writeFileSync(path.join(claude, 'agents', 'opus-xhigh.md'), '---\nname: opus-xhigh\n---\n');
  const cmd = (name, event) => `node "$HOME/.claude/subagent-system/hooks/kit-hook.cjs" ${name} node "$HOME/.claude/subagent-system/hooks/${name}.js" # kit:routing/${name}`;
  fs.writeFileSync(
    path.join(claude, 'settings.json'),
    JSON.stringify({
      hooks: {
        Stop: [{ hooks: [{ command: cmd('stall-check') }] }],
        PreToolUse: [
          { matcher: 'Agent', hooks: [{ command: cmd('brief-check') }] },
          { matcher: 'Bash', hooks: [{ command: cmd('quiet-check') }] },
        ],
      },
    }).replaceAll('$HOME/.claude', claude)
  );
  const lock = { installed: { 'work-git': { parts: { core: { origin: 'kit', hooks: [], gitHooks: [{ hook: 'commit-msg', name: 'why-premise', order: 20, file: 'subagent-system/hooks/git/commit-msg.d/20-demo-rule.cjs' }] } } } } };
  return { root, claude, records, lock };
}

const blockRow = (at, name, tool, input = '') => [at, SESSION, name, tool, input].join('\t');

describe('장치 목록과 셈', () => {
  it('등록, 커밋 훅, 부품, 스킬, 정의를 모두 목록에 넣는다', () => {
    const { claude, lock } = setup();
    const settings = JSON.parse(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8'));
    const { devices } = inventory({ configDir: claude, kitDir: '', settings, lock });
    const names = devices.map((d) => `${d.kind}:${d.name}`).sort();
    assert.deepEqual(names, ['부품:guardShared.cjs', '스킬:tidy', '정의:opus-xhigh', '커밋 훅:commit-msg/why-premise', '훅:brief-check', '훅:quiet-check', '훅:stall-check'].sort());
  });

  it('다른 묶음이 훅에 얹은 검사의 판정 이름을 그 훅의 것으로 센다', () => {
    const { claude, lock } = setup();
    const dir = path.join(claude, 'subagent-system', 'hooks', 'brief-check.d');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'extra.cjs'), "const VERDICT_NAMES = ['얹은 판정'];\nmodule.exports = () => ({});");
    const { devices } = inventory({ configDir: claude, kitDir: '', settings: JSON.parse(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8')), lock });
    assert.ok(devices.find((d) => d.name === 'brief-check').names.literals.includes('얹은 판정'));
  });
  it('기록 이름을 장치와 판정에 짝짓고 못 지은 이름을 따로 둔다', () => {
    const { claude, lock } = setup();
    const settings = JSON.parse(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8'));
    const { devices } = inventory({ configDir: claude, kitDir: '', settings, lock });
    assert.equal(resolveName(devices, '멈춤 검사 실무자 기다림', 'Stop').device.name, 'stall-check');
    assert.equal(resolveName(devices, '지시문 점검 「정책 점검」 칸에 시험 표시', 'Agent').key, nameKey('「…」 칸에 시험 표시'));
    assert.equal(resolveName(devices, 'quiet-check', 'Bash').key, null);
    assert.equal(resolveName(devices, '없는 판정', 'Stop'), null);
  });

  it('한 Stop 글의 여러 판정을 가르고, 막힌 도구를 같은 입력으로 다시 내 통과하면 헛막음 후보로 센다', async () => {
    const { claude, lock, root } = setup();
    const settings = JSON.parse(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8'));
    const { devices } = inventory({ configDir: claude, kitDir: '', settings, lock });
    assert.deepEqual(attribute(devices.filter((d) => d.kind === '훅'), '실무자 기다림: 뒤에서. 이어 하기: 답 끝.', 'Stop')[0].verdicts.map((v) => v.label).sort(), ['실무자 기다림', '이어 하기'].sort());
    const t0 = Date.UTC(2026, 10, 1);
    const at = (s) => new Date(t0 + s * 1000).toISOString();
    const input = { subagent_type: 'opus-high', prompt: 'x' };
    const lines = [
      { type: 'assistant', timestamp: at(1), message: { content: [{ type: 'tool_use', id: 't1', name: 'Agent', input }] } },
      { type: 'user', timestamp: at(2), message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'PreToolUse:Agent hook error: 서브에이전트 지시문을 보내기 전에 고쳐라.\n- 결정 문서 경로가 없다. 결정 문서 경로를 적어라.' }] } },
      { type: 'assistant', timestamp: at(3), message: { content: [{ type: 'tool_use', id: 't2', name: 'Agent', input }] } },
      { type: 'user', timestamp: at(4), message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: 'ok' }] } },
      { type: 'user', timestamp: at(5), uuid: 'u1', isMeta: true, message: { content: 'Stop hook feedback:\n실무자 기다림: 뒤에서 도는 실무자를 기다리며 멈추려 한다.' } },
      { type: 'assistant', timestamp: at(6), message: { content: [{ type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'git commit -m x' } }] } },
      { type: 'user', timestamp: at(7), message: { content: [{ type: 'tool_result', tool_use_id: 't3', is_error: true, content: '견본 규칙에 걸려 커밋을 막았습니다' }] } },
      { type: 'assistant', timestamp: at(8), message: { content: [{ type: 'tool_use', id: 't4', name: 'Bash', input: { command: 'git commit -m y' } }] } },
      { type: 'user', timestamp: at(9), message: { content: [{ type: 'tool_result', tool_use_id: 't4', content: `${COMMIT_NOTE}, 커밋은 그대로 진행): 다른 알림` }] } },
    ];
    const file = path.join(root, 'claude', 'projects', '-work', `${SESSION}.jsonl`);
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const scan = await scanTranscript(file, t0);
    const events = blockEvents(devices, [scan]);
    const brief = events.find((e) => e.owner?.name === 'brief-check');
    assert.equal(brief.outcome, '다시 내 통과');
    assert.equal(brief.verdicts[0].label, '결정 문서 경로가 없다');
    assert.ok(events.some((e) => e.owner?.name === 'stall-check' && e.verdicts[0].label === '실무자 기다림'));
    const commit = events.find((e) => e.owner?.kind === '커밋 훅' && !e.note);
    assert.equal(commit.outcome, '다른 입력');
  });

  it('기록을 모아 실마리를 단다: 쓰임 0, 원본에 없는 판정, 문지기', () => {
    const { claude, lock, records } = setup();
    const settings = JSON.parse(fs.readFileSync(path.join(claude, 'settings.json'), 'utf8'));
    const { devices } = inventory({ configDir: claude, kitDir: '', settings, lock });
    const since = Date.UTC(2026, 9, 1);
    fs.writeFileSync(
      path.join(records, 'hook-blocks.tsv'),
      ['시각\t세션\t판정 이름\t도구\t입력', blockRow('2026-11-01T00:00:00.000Z', '멈춤 검사 실무자 기다림', 'Stop'), blockRow('2026-11-01T00:01:00.000Z', '멈춤 검사 옛 판정', 'Stop'), blockRow('2026-11-01T00:02:00.000Z', '아무도 아닌 이름', 'Stop')].join('\n') + '\n'
    );
    fs.writeFileSync(path.join(records, 'hook-false-positive.tsv'), [`2026-11-01T00:00:30.000Z\t${SESSION}\t멈춤 검사 실무자 기다림\t오탐 후보\t통과\tStop`].join('\n') + '\n');
    const t = tally({ devices, recordsDir: records, configDir: claude, since, events: [], fixRows: [{ at: '2026-11-01', where: '~/.claude/subagent-system/hooks/stall-check.js#실무자 기다림' }] });
    const get = (name, label = null) => t.rows.find((r) => r.device.name === name && r.label === label);
    const wait = get('stall-check', '실무자 기다림');
    assert.equal(wait.blocksRec, 1);
    assert.equal(wait.fpStop, 1);
    assert.equal(wait.fixes, 1);
    assert.equal(get('stall-check').blocksRec, 2);
    assert.equal(get('stall-check', '옛 판정').hint, '원본에 없음(옛 이름이나 걷은 판정)');
    assert.equal(get('quiet-check').hint, '쓰임 0');
    assert.equal(get('guardShared.cjs').hint, '');
    assert.deepEqual(t.unmatched.map((u) => u.name), ['아무도 아닌 이름']);
    assert.equal(hintOf({ ...get('quiet-check'), device: { ...get('quiet-check').device, bundle: 'safety' } }), '문지기(걷기와 느슨하게는 사용자 몫)');
  });

  it('devices 하위 명령이 같은 표를 json으로 낸다', () => {
    const { claude, records } = setup();
    fs.writeFileSync(path.join(records, 'hook-blocks.tsv'), blockRow(new Date().toISOString(), '멈춤 검사 이어 하기', 'Stop') + '\n');
    const r = spawnSync('node', [CLI, 'devices', '--days', '30', '--json'], { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: claude, SUBAGENT_RECORDS_DIR: records, SUBAGENT_AGENTS_DIR: path.join(claude, 'agents'), WORK_METRICS_NO_RG: '1' } });
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    const row = j.rows.find((x) => x.name === 'stall-check' && x.verdict === '이어 하기');
    assert.equal(row.blocksRec, 1);
    assert.ok(j.rows.some((x) => x.kind === '정의' && x.name === 'opus-xhigh' && x.hint === '쓰임 0'));
  });
});

describe('모델별 막음', () => {
  // 기준 시각은 한 번만 잡는다. 부를 때마다 지금을 읽으면 같은 분의 막음이 사람 말보다 몇 ms 늦어져, 부하가 걸린 날 그 사람 말이 첫 막음 앞으로 밀려 분모가 하나 준다.
  const T0 = Date.now() - 7200000;
  const at = (min) => new Date(T0 + min * 60000).toISOString();
  const asst = (min, model, side = false) => JSON.stringify({ type: 'assistant', isSidechain: side, timestamp: at(min), message: { model, content: [{ type: 'text', text: '답' }] } });
  const human = (min, text = '해 줘') => JSON.stringify({ type: 'user', isSidechain: false, timestamp: at(min), origin: { kind: 'human' }, message: { content: text } });
  // 한 모델이 사람 말 n번에 답한 줄들(start분부터 반 분 간격).
  const talk = (start, n, model) => Array.from({ length: n }, (_, i) => [human(start + i * 0.5), asst(start + i * 0.5 + 0.1, model)]).flat();
  const write = (lines) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'device-census-model-'));
    tempRoots.push(root);
    const file = path.join(root, 's.jsonl');
    fs.writeFileSync(file, lines.join('\n') + '\n');
    return file;
  };
  const m = (model, turns) => ({ model, human: turns.length, turns });
  const span = (n, from = 0) => Array.from({ length: n }, (_, i) => from + i);
  const row = (byModel, more = {}) => ({ byModel, first: 0, alertsRec: 0, logRec: 0, sessionMax: 0, ...more });

  it('세는 동안 지워진 대화 기록은 빈 기록으로 넘긴다', async () => {
    const gone = path.join(os.tmpdir(), 'device-census-gone', 's.jsonl');
    assert.deepEqual((await sessionModels(gone, 0)).changes, []);
    assert.deepEqual((await scanTranscript(gone, 0)).uses, []);
  });

  it('메인 모델이 바뀐 때와 그 모델이 답한 사람 말을 세고 실무자 줄, 도구 결과, 가짜 모델 줄은 뺀다', async () => {
    const toolResult = JSON.stringify({ type: 'user', timestamp: at(1), toolUseResult: {}, message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'human' }] } });
    const file = write([human(0), asst(1, 'model-a-20260101'), toolResult, asst(2, 'model-sub', true), asst(2.5, '<synthetic>'), human(3), human(4), asst(5, 'model-b'), human(6), asst(7, 'model-a-20260101'), human(8)]);
    const s = await sessionModels(file, 0);
    assert.deepEqual(s.changes.map((c) => c.model), ['model-a', 'model-b', 'model-a'], '오간 모델을 차례대로 적는다');
    assert.deepEqual([s.human['model-a'].length, s.human['model-b'].length], [3, 2], '말은 답한 모델 몫이고 답 없는 끝말은 마지막 모델 몫이다');
    const { models, modelAt } = modelIndex(new Map([['s', s]]), { minHuman: 1 });
    assert.deepEqual(models.map((x) => [x.model, x.human]), [['model-a', 3], ['model-b', 2]], '사람 말이 많은 모델이 기준으로 앞에 온다');
    assert.equal(modelAt('s', Date.parse(at(2))), 'model-a');
    assert.equal(modelAt('s', Date.parse(at(5.5))), 'model-b');
    assert.equal(modelAt('s', Date.parse(at(9))), 'model-a');
    assert.equal(modelAt('없는 세션', Date.now()), null);
    const few = modelIndex(new Map([['s', s]]), { minHuman: 3 });
    assert.deepEqual(few.models.map((x) => x.model), ['model-a']);
    assert.equal(few.modelAt('s', Date.parse(at(5.5))), null, '사람 말이 적어 뺀 모델의 막음은 어느 쪽에도 넣지 않는다');
    assert.equal((await sessionModels(file, Date.parse(at(3.5)))).human['model-a'].length, 2, '기간 앞의 사람 말은 세지 않는다');
  });

  it('기준 모델의 비율로 다른 모델에 기대한 수와 견줘 적게 걸림과 많이 걸림을 단다', () => {
    const models = [m('old', span(1000)), m('new', span(500))];
    assert.equal(modelCompare(row({ old: 40, new: 2 }), models).hint, 'new에서 적게 걸림');
    assert.equal(modelCompare(row({ old: 16, new: 2 }), models).hint, 'new에서 적게 걸림', '기대 8, 실제가 3할 이하');
    assert.equal(modelCompare(row({ old: 14, new: 0 }), models).hint, '', '기대한 수가 8 아래면 달지 않는다');
    assert.equal(modelCompare(row({ old: 16, new: 3 }), models).hint, '', '3할을 넘으면 달지 않는다');
    assert.equal(modelCompare(row({ old: 40, new: 0 }, { logRec: 3 }), models).hint, 'new에서 적게 걸림, 알림이나 셈 기록도 있음');
    assert.equal(modelCompare(row({ old: 40, new: 0 }, { gone: true }), models).hint, 'new에서 적게 걸림, 원본에 없음');
    assert.equal(modelCompare(row({ old: 0, new: 5 }), models).hint, 'new에서 많이 걸림');
    assert.equal(modelCompare(row({ old: 0, new: 4 }), models).hint, '', '실제가 5 아래면 달지 않는다');
    assert.equal(modelCompare(row({ old: 5, new: 5 }), models).hint, '', '기대 2.5에 5건은 우연일 수 있어 달지 않는다');
    assert.equal(modelCompare(row({ old: 5, new: 8 }), models).hint, 'new에서 많이 걸림');
    assert.equal(modelCompare(row({ old: 0, new: 10 }, { sessionMax: 6 }), models).hint, 'new에서 많이 걸림(한 세션 최대 6건)');
    assert.equal(modelCompare(row({ old: 40, new: 18 }), models).hint, '');
    assert.deepEqual(modelCompare(row({ old: 40, new: 18 }), models).rates, [4, 3.6]);
    assert.equal(modelCompare(row({ old: 40, new: 0 }, { device: { events: [{ event: 'SubagentStop' }] } }), models).hint, '실무자 끝 막음(메인 모델로 견주지 않음)');
  });

  it('기간 중에 생긴 판정은 첫 막음 뒤의 사람 말만 분모로 쓴다', () => {
    // 기준 모델은 0~999분에 고르게, 다른 모델은 900분 뒤에만 썼다. 판정이 900분에 생겨 양쪽에서 9건씩 막았다.
    const models = [m('old', span(1000)), m('new', span(300, 900))];
    assert.equal(modelCompare(row({ old: 9, new: 9 }), models).hint, 'new에서 많이 걸림', '분모를 기간 전체로 잡으면 는 것처럼 보인다');
    const c = modelCompare(row({ old: 9, new: 9 }, { first: 900 }), models);
    assert.deepEqual(c.denom, [100, 300]);
    assert.equal(c.hint, '', '같은 때부터 세면 실마리가 붙지 않는다');
    assert.equal(modelCompare(row({ old: 9, new: 0 }, { first: 990 }), models).hint, '', '첫 막음 뒤 기준 모델의 사람 말이 30 아래면 달지 않는다');
  });

  it('devices --by-model이 막음 기록을 그 시각의 메인 모델로 가른다', () => {
    const { claude, records } = setup();
    fs.writeFileSync(path.join(claude, 'projects', '-work', `${SESSION}.jsonl`), [...talk(0, 40, 'model-old-20260101'), ...talk(30, 30, 'model-new')].join('\n') + '\n');
    const rows = [blockRow(at(5), '멈춤 검사 이어 하기', 'Stop'), blockRow(at(6), '멈춤 검사 이어 하기', 'Stop'), blockRow(at(40), '멈춤 검사 이어 하기', 'Stop'), [at(40), '다른 세션', '멈춤 검사 이어 하기', 'Stop', ''].join('\t')];
    fs.writeFileSync(path.join(records, 'hook-blocks.tsv'), rows.join('\n') + '\n');
    const env = { ...process.env, CLAUDE_CONFIG_DIR: claude, SUBAGENT_RECORDS_DIR: records, SUBAGENT_AGENTS_DIR: path.join(claude, 'agents'), WORK_METRICS_NO_RG: '1' };
    const run = (...more) => spawnSync('node', [CLI, 'devices', '--days', '30', '--no-transcripts', ...more], { encoding: 'utf8', env });
    const r = run('--by-model', '--json');
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.deepEqual(j.models, [{ model: 'model-old', sessions: 1, human: 40 }, { model: 'model-new', sessions: 1, human: 30 }]);
    assert.deepEqual(j.rows.find((x) => x.name === 'stall-check' && x.verdict === '이어 하기').byModel, { 'model-old': 2, 'model-new': 1 });
    assert.equal(j.noModel, 1);
    const table = run('--by-model');
    assert.match(table.stdout, /model-old\s+1\s+40\s+2\s+5\n/);
    assert.match(table.stdout, /└ 이어 하기\s+2 \/ 6\.7\s+1 \/ 3\.3/, '분모는 첫 막음(5분) 뒤 사람 말 30과 30이다');
    const plain = JSON.parse(run('--json').stdout);
    assert.ok(!('models' in plain) && plain.rows.every((x) => !('byModel' in x)), '옵션이 없으면 json 꼴이 전과 같다');
  });

  it('견줄 모델이 하나뿐이면 합계만 찍는다', () => {
    const { claude, records } = setup();
    fs.writeFileSync(path.join(claude, 'projects', '-work', `${SESSION}.jsonl`), talk(0, 30, 'model-only').join('\n') + '\n');
    fs.writeFileSync(path.join(records, 'hook-blocks.tsv'), blockRow(at(5), '멈춤 검사 이어 하기', 'Stop') + '\n');
    const r = spawnSync('node', [CLI, 'devices', '--days', '30', '--no-transcripts', '--by-model'], { encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: claude, SUBAGENT_RECORDS_DIR: records, SUBAGENT_AGENTS_DIR: path.join(claude, 'agents'), WORK_METRICS_NO_RG: '1' } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /model-only\s+1\s+30\s+1\s+3\.3/);
    assert.match(r.stdout, /견줄 모델이 하나뿐/);
    assert.doesNotMatch(r.stdout, /장치와 판정별/);
  });
});

describe('막음 주인 가르기와 프로젝트 장치', () => {
  // 고정 이름 하나뿐인 훅(머리 이름도 가짐)과 글자 조각으로 갈리는 훅.
  const single = { kind: '훅', name: 'single', file: '/a/single.js', events: [{ event: 'PreToolUse', matcher: 'Bash' }], names: { prefix: '', heads: ['다른 머리'], literals: ['고정 판정'], problems: [] }, fragments: ['고정 판정이 내는 글은 여기에 없다'] };
  const owned = { kind: '훅', name: 'owned', file: '/b/owned.sh', events: [{ event: 'PreToolUse', matcher: 'Bash' }], names: { prefix: '', heads: [], literals: [], problems: [] }, fragments: ['시험 서버가 도는 동안에는 이 명령을 막습니다'] };

  it('글자 조각이 맞는 훅이 있으면 고정 이름 하나뿐인 훅이 가로채지 않는다', () => {
    const [f] = attribute([single, owned], '[command hook 15]: 시험 서버가 도는 동안에는 이 명령을 막습니다.', 'Bash');
    assert.equal(f.owner, owned);
  });

  it('글자 조각으로도 주인이 없으면 고정 이름 하나뿐인 훅이 받는다', () => {
    const [f] = attribute([single, owned], '규칙 대조 빠짐: R1. 표를 붙여라.', 'Bash');
    assert.equal(f.owner, single);
    assert.deepEqual(f.verdicts.map((v) => v.label), ['고정 판정']);
  });

  it('프로젝트 .claude의 훅 등록, 스킬, 정의를 장치로 읽고 따옴표 친 프로젝트 경로를 푼다', () => {
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-proj-'));
    tempRoots.push(proj);
    fs.mkdirSync(path.join(proj, '.claude', 'hooks'), { recursive: true });
    fs.mkdirSync(path.join(proj, '.claude', 'skills', 'deploy'), { recursive: true });
    fs.mkdirSync(path.join(proj, '.claude', 'agents'), { recursive: true });
    fs.writeFileSync(path.join(proj, '.claude', 'hooks', 'guard.sh'), 'echo "운영 데이터를 지우는 명령은 막습니다. 먼저 백업합니다." >&2\nexit 2\n');
    fs.writeFileSync(path.join(proj, '.claude', 'skills', 'deploy', 'SKILL.md'), '# d\n');
    fs.writeFileSync(path.join(proj, '.claude', 'agents', 'checker.md'), '# c\n');
    const hook = (command) => ({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }] } });
    fs.writeFileSync(path.join(proj, '.claude', 'settings.json'), JSON.stringify(hook('"$CLAUDE_PROJECT_DIR"/.claude/hooks/guard.sh')));
    fs.writeFileSync(path.join(proj, '.claude', 'settings.local.json'), JSON.stringify(hook('.claude/hooks/gone.sh')));
    const inv = projectInventory(proj);
    const by = Object.fromEntries(inv.devices.map((d) => [`${d.kind}/${d.name}`, d]));
    assert.equal(by['훅/guard'].file, path.join(proj, '.claude', 'hooks', 'guard.sh'));
    assert.equal(by['훅/guard'].bundle, '프로젝트');
    assert.ok(by['훅/guard'].fragments.some((x) => x.startsWith('운영 데이터를 지우는')));
    assert.equal(by['훅/gone'].bundle, '프로젝트 로컬');
    assert.ok(by['스킬/deploy'] && by['정의/checker']);
    assert.equal(inv.anomalies.length, 1);
    assert.match(inv.anomalies[0], /^gone: /);
  });

  it('확인 창을 띄우는 프로젝트 훅은 승인 창을 셀 곳이 없어 쓰임 0 대신 재는 곳 없음으로 찍는다', () => {
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-ask-'));
    tempRoots.push(proj);
    fs.mkdirSync(path.join(proj, '.claude', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(proj, '.claude', 'hooks', 'push-guard.cjs'), "out({ decision: 'ask', reason: '운영 배포에 닿을 수 있는 push입니다' });\n");
    fs.writeFileSync(path.join(proj, '.claude', 'hooks', 'quiet.sh'), 'exit 0\n');
    fs.writeFileSync(path.join(proj, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '.claude/hooks/push-guard.cjs' }, { type: 'command', command: '.claude/hooks/quiet.sh' }] }] } }));
    const by = Object.fromEntries(projectInventory(proj).devices.map((d) => [d.name, d]));
    const row = (d) => ({ device: d, key: null, blocksRec: 0, blocksTx: 0, fpStop: 0, resendPass: 0, alertsRec: 0, logRec: 0, runs: 0, asks: 0, notes: 0, records: null });
    assert.equal(by['push-guard'].askUnmeasured, true);
    assert.equal(hintOf(row(by['push-guard'])), '승인 창은 재는 곳 없음');
    assert.equal(hintOf(row(by.quiet)), '쓰임 0');
  });

  it('프로젝트 대화 기록 폴더는 본 폴더와 그 워크트리 세션 폴더만 고른다', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dc-tx-'));
    tempRoots.push(root);
    for (const n of ['-w-app', '-w-app--claude-worktrees-fix', '-w-app2', '-w-other']) fs.mkdirSync(path.join(root, n));
    assert.deepEqual(projectTranscriptDirs(root, '/w/app').map((p) => path.basename(p)).sort(), ['-w-app', '-w-app--claude-worktrees-fix']);
  });
});
