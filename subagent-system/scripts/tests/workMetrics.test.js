import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadRates, toCounts, cost } from '../subagent-usage.js';
import { ROOT, missingFiles } from './fixtures/installedLayout.js';
import { agentSessionDir, canonicalProject, projectAliases, sameProject } from '../claudeProjectPaths.js';
import { projectTranscriptDirs } from '../deviceCensus.js';
import { parsePairs } from '../subagentRetroHelpers.js';
import { SYSCHECK_KEYS, syscheckNumbers, syscheckCompare, syscheckKinds, syscheckKindCompare, syscheckPrevFile, syscheckDetails, formatSyscheckDetails, syscheckTargets, hookCensus, alwaysReadChars, outputByHook, conversationWaste, countDecisionLines, countRepeatedQuestions, summarizeLint, summarizePairs, judge, fileItems, tooLowEstimate, highestOpus, routingSavings, measureWindow } from '../work-metrics.js';

const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(SCRIPTS, 'work-metrics.js');
const SESSION = '11111111-2222-3333-4444-555555555555';
const OTHER_SESSION = '99999999-2222-3333-4444-555555555555';

const tempRoots = [];
after(() => {
  for (const r of tempRoots) fs.rmSync(r, { recursive: true, force: true });
});

const BASE = Date.UTC(2026, 9, 10, 0, 0, 0);
const at = (sec) => new Date(BASE + sec * 1000).toISOString();
const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

// 실제 ~/.claude를 읽지 않도록 설정 폴더와 기록 폴더를 임시 폴더로 바꾼다.
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'work-metrics-test-'));
  tempRoots.push(root);
  const claude = path.join(root, 'claude');
  const records = path.join(root, 'records');
  const proj = path.join(claude, 'projects', '-work-proj');
  fs.mkdirSync(path.join(proj, SESSION, 'subagents'), { recursive: true });
  fs.mkdirSync(records, { recursive: true });
  const run = (args, extraEnv = {}) => {
    const r = spawnSync('node', [CLI, ...args], {
      encoding: 'utf8',
      env: { ...process.env, CLAUDE_CODE_SESSION_ID: '', CLAUDE_CONFIG_DIR: claude, SUBAGENT_RECORDS_DIR: records, ...extraEnv },
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  return { root, claude, records, proj, run };
}

const usageRow = (sec, id, usage, model = 'claude-opus-5-5') => ({ type: 'assistant', timestamp: at(sec), requestId: `r-${id}`, uuid: `u-${id}`, message: { id: `m-${id}`, model, usage, content: [{ type: 'text', text: 'x' }] } });
const toolUse = (sec, id, usage, command = 'sleep 100') => ({
  type: 'assistant',
  timestamp: at(sec),
  requestId: `r-${id}`,
  uuid: `u-${id}`,
  message: { id: `m-${id}`, model: 'claude-opus-5-5', usage, content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] },
});
const toolResult = (sec, id) => ({ type: 'user', timestamp: at(sec), message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
const prompt = (sec, text = '진행') => ({ type: 'user', timestamp: at(sec), cwd: '/work/proj', message: { content: text } });

const rates = loadRates().rates;
const dollars = (usage, model = 'claude-opus-5-5') => cost(toCounts({ message: { model, usage } }), rates);

function writeSession(env, rows) {
  fs.writeFileSync(path.join(env.proj, `${SESSION}.jsonl`), jsonl(rows));
}
const budgetRows = (env) => fs.readFileSync(path.join(env.records, 'work-budget.tsv'), 'utf8').trim().split('\n').slice(1).map((l) => l.split('\t'));
const COL = { 종류: 1, 작업: 2, 세션: 4, 어림토큰: 5, 실제토큰: 7, 실제초: 8, 기다린초: 9, 메인토큰: 10, 서브토큰: 11, 메인비용: 12, 서브비용: 13, 비용모름: 14, 판정: 15, 원인: 16 };

describe('예산 원장', () => {
  const MAIN_A = { input_tokens: 1000, output_tokens: 500 };
  const MAIN_B = { input_tokens: 2000, cache_read_input_tokens: 4000, output_tokens: 100 };
  const SUB = { input_tokens: 3000, output_tokens: 700 };

  function scenario(env, { tool = { start: 120, end: 220 }, last = 230 } = {}) {
    writeSession(env, [
      prompt(0),
      usageRow(50, 'before', { input_tokens: 999999, output_tokens: 0 }),
      prompt(110),
      toolUse(tool.start, 'a', MAIN_A),
      toolResult(tool.end, 'a'),
      usageRow(last, 'b', MAIN_B),
      usageRow(900, 'after', { input_tokens: 999999, output_tokens: 0 }),
    ]);
    fs.writeFileSync(
      path.join(env.proj, SESSION, 'subagents', 'agent-aaa.jsonl'),
      jsonl([usageRow(30, 's0', { input_tokens: 888888, output_tokens: 0 }), usageRow(150, 's1', SUB), usageRow(1000, 's2', { input_tokens: 888888, output_tokens: 0 })])
    );
  }

  it('작업이 끝나면 시작과 끝 사이의 메인과 서브에이전트 토큰, 비용, 기다림을 뺀 초가 적힌다', () => {
    const env = setup();
    scenario(env);
    assert.equal(env.run(['budget', 'start', '--id', 'T1', '--tokens', '1000', '--secs', '120', '--project', '/work/proj', '--at', at(100)]).code, 0);
    const r = env.run(['budget', 'end', '--id', 'T1', '--at', at(400)]);
    assert.equal(r.code, 0, r.err);
    const row = budgetRows(env).find((c) => c[COL.종류] === '끝');
    const mainTokens = 1000 + 500 + 2000 + 4000 + 100;
    assert.equal(row[COL.세션], SESSION);
    assert.equal(Number(row[COL.메인토큰]), mainTokens);
    assert.equal(Number(row[COL.서브토큰]), 3700);
    assert.equal(Number(row[COL.실제토큰]), mainTokens + 3700);
    assert.equal(Number(row[COL.실제초]), 120);
    assert.equal(Number(row[COL.기다린초]), 0);
    assert.ok(Math.abs(Number(row[COL.메인비용]) - (dollars(MAIN_A) + dollars(MAIN_B))) < 0.001);
    assert.ok(Math.abs(Number(row[COL.서브비용]) - dollars(SUB)) < 0.001);
    assert.equal(row[COL.판정], '토큰 넘음, 시간 범위 안');
  });

  it('도구가 상한보다 오래 걸린 시간은 사용자 기다림이라 실제 초에서 빠진다', () => {
    const env = setup();
    scenario(env, { tool: { start: 120, end: 820 }, last: 830 });
    env.run(['budget', 'start', '--id', 'T2', '--tokens', '1000', '--secs', '600', '--project', '/work/proj', '--at', at(100)]);
    env.run(['budget', 'end', '--id', 'T2', '--at', at(840)]);
    const row = budgetRows(env).find((c) => c[COL.종류] === '끝');
    assert.equal(Number(row[COL.기다린초]), 40);
    assert.equal(Number(row[COL.실제초]), 720 - 40);
  });

  it('실제가 어림의 절반 이하이면 덜 듦으로 판정하고 원인이 비었으면 남기라고 알린다', () => {
    const env = setup();
    scenario(env);
    env.run(['budget', 'start', '--id', 'T3', '--tokens', '100000', '--secs', '1000', '--project', '/work/proj', '--at', at(100)]);
    const r = env.run(['budget', 'end', '--id', 'T3', '--at', at(400)]);
    assert.match(r.out, /판정: 토큰 덜 듦, 시간 덜 듦/);
    assert.match(r.out, /원인 칸이 비었습니다.*budget cause --id T3/);
  });

  it('어림 안에 든 작업은 원인을 남기라고 하지 않는다', () => {
    const env = setup();
    scenario(env);
    env.run(['budget', 'start', '--id', 'T4', '--tokens', '9000', '--secs', '120', '--project', '/work/proj', '--at', at(100)]);
    const r = env.run(['budget', 'end', '--id', 'T4', '--at', at(400), '--over', '10']);
    assert.match(r.out, /판정: 토큰 범위 안, 시간 범위 안/);
    assert.doesNotMatch(r.out, /원인 칸이 비었습니다/);
    assert.doesNotMatch(r.out, /기계로 바꾸거나 싸게 할 길/);
  });

  it('넘음이면 끝낼 때 기계로 바꾸거나 싸게 할 길을 찾으라고 알리고, 덜 듦만이면 알리지 않는다', () => {
    const env = setup();
    scenario(env);
    env.run(['budget', 'start', '--id', 'T5', '--tokens', '100', '--secs', '1000', '--project', '/work/proj', '--force', '--at', at(100)]);
    assert.match(env.run(['budget', 'end', '--id', 'T5', '--at', at(400)]).out, /토큰 넘음.*\n.*기계로 바꾸거나 싸게 할 길/s);
    env.run(['budget', 'start', '--id', 'T6', '--tokens', '100000', '--secs', '1000', '--project', '/work/proj', '--at', at(100)]);
    assert.doesNotMatch(env.run(['budget', 'end', '--id', 'T6', '--at', at(400)]).out, /기계로 바꾸거나 싸게 할 길/);
  });

  it('끝낼 때 원인을 주면 기록에 남고 원인을 따로 덧붙이면 목록에 마지막 원인이 보인다', () => {
    const env = setup();
    scenario(env);
    env.run(['budget', 'start', '--id', 'T5', '--tokens', '100000', '--secs', '1000', '--project', '/work/proj', '--at', at(100)]);
    const end = env.run(['budget', 'end', '--id', 'T5', '--at', at(400), '--cause', '지시가 짧아 한 번에 끝남']);
    assert.doesNotMatch(end.out, /원인 칸이 비었습니다/);
    assert.equal(budgetRows(env).find((c) => c[COL.종류] === '끝')[COL.원인], '지시가 짧아 한 번에 끝남');
    assert.equal(env.run(['budget', 'cause', '--id', 'T5', '--text', '캐시가 따뜻했음']).code, 0);
    const list = env.run(['budget', 'list']);
    assert.match(list.out, /T5/);
    assert.match(list.out, /캐시가 따뜻했음/);
    assert.match(list.out, /원인이 빈 것 0건/);
  });

  it('요율표에 없는 모델의 응답은 비용에서 빠지고 건수로 알려 준다', () => {
    const env = setup();
    writeSession(env, [prompt(110), usageRow(150, 'x', { input_tokens: 500, output_tokens: 10 }, 'claude-unknown-9')]);
    env.run(['budget', 'start', '--id', 'T7', '--tokens', '510', '--secs', '60', '--project', '/work/proj', '--at', at(100)]);
    const r = env.run(['budget', 'end', '--id', 'T7', '--at', at(400)]);
    assert.equal(Number(budgetRows(env).find((c) => c[COL.종류] === '끝')[COL.비용모름]), 1);
    assert.match(r.out, /요율표에 없는 모델의 응답 1건/);
  });

  it('시작하지 않은 작업을 끝내려 하면 실패한다', () => {
    const env = setup();
    writeSession(env, [prompt(0)]);
    const r = env.run(['budget', 'end', '--id', 'NOPE']);
    assert.equal(r.code, 1);
    assert.match(r.err, /끝나지 않은 작업 NOPE가 없습니다/);
  });

  it('끝나지 않은 작업과 같은 이름으로 다시 시작하면 실패하고 끝낸 뒤에는 다시 시작할 수 있다', () => {
    const env = setup();
    scenario(env);
    const start = (at0) => env.run(['budget', 'start', '--id', 'T8', '--tokens', '1', '--secs', '1', '--project', '/work/proj', '--at', at(at0)]);
    assert.equal(start(100).code, 0);
    assert.equal(start(101).code, 1);
    env.run(['budget', 'end', '--id', 'T8', '--at', at(400)]);
    assert.equal(start(500).code, 0);
  });

  it('끝나지 않은 작업은 budget list에 열린 작업으로 보인다', () => {
    const env = setup();
    scenario(env);
    assert.equal(env.run(['budget', 'start', '--id', 'T10', '--tokens', '1', '--secs', '1', '--project', '/work/proj', '--at', at(100)]).code, 0);
    assert.match(env.run(['budget', 'list']).out, /끝나지 않은 작업 1건: T10/);
  });

  it('프로젝트의 대화 기록이 없으면 끝낼 때 세션을 알려 달라고 실패한다', () => {
    const env = setup();
    const start = env.run(['budget', 'start', '--id', 'T9', '--tokens', '1', '--secs', '1', '--project', '/elsewhere', '--at', at(100)]);
    assert.equal(start.code, 0);
    assert.match(start.out, /찾지 못함/);
    const end = env.run(['budget', 'end', '--id', 'T9', '--at', at(400)]);
    assert.equal(end.code, 1);
    assert.match(end.err, /--session <id>/);
  });

  it('세션을 주지 않으면 같은 프로젝트에서 가장 최근에 바뀐 세션을 고른다', () => {
    const env = setup();
    scenario(env);
    const other = path.join(env.claude, 'projects', '-other');
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, `${OTHER_SESSION}.jsonl`), jsonl([{ ...prompt(0), cwd: '/other/place' }]));
    env.run(['budget', 'start', '--id', 'T10', '--tokens', '1', '--secs', '1', '--project', '/work/proj/.claude/worktrees/wt', '--at', at(100)]);
    assert.equal(budgetRows(env)[0][COL.세션], SESSION);
  });

  it('같은 프로젝트에 더 최근에 바뀐 세션이 있어도 명령을 부른 세션을 적는다', () => {
    const env = setup();
    scenario(env);
    fs.writeFileSync(path.join(env.proj, `${OTHER_SESSION}.jsonl`), jsonl([prompt(0)]));
    fs.utimesSync(path.join(env.proj, `${OTHER_SESSION}.jsonl`), new Date(Date.now() + 60000), new Date(Date.now() + 60000));
    const start = (id, own) => env.run(['budget', 'start', '--id', id, '--tokens', '1', '--secs', '1', '--project', '/work/proj', '--at', at(100)], { CLAUDE_CODE_SESSION_ID: own });
    assert.doesNotMatch(start('T11', SESSION).out, /짐작/);
    assert.equal(budgetRows(env)[0][COL.세션], SESSION);
    // 부른 세션의 대화 기록이 없으면 최근 세션으로 짐작하고 그렇다고 알린다.
    assert.match(start('T12', '00000000-2222-3333-4444-555555555555').out, /짐작함/);
    assert.equal(budgetRows(env)[1][COL.세션], OTHER_SESSION);
  });

  it('같은 프로젝트 최근 끝난 작업 실제 토큰 중앙값의 10분의 1보다 작은 어림은 --force 없이 받지 않는다', () => {
    const env = setup();
    const head = '시각\t종류\t작업\t프로젝트\t세션\t어림 토큰\t어림 초\t실제 토큰\t실제 초\t기다린 초\t메인 토큰\t서브 토큰\t메인 비용\t서브 비용\t비용 모름\t판정\t원인';
    const done = (n, tokens, proj = '/work/proj') => `${at(n)}\t끝\tP${n}\t${proj}\t${SESSION}\t1\t1\t${tokens}\t1\t0\t0\t0\t0\t0\t0\t-\t`;
    fs.writeFileSync(path.join(env.records, 'work-budget.tsv'), [head, done(1, 10000000), done(2, 20000000), done(3, 30000000), done(4, 1, '/elsewhere')].join('\n') + '\n');
    const start = (id, tokens, ...more) => env.run(['budget', 'start', '--id', id, '--tokens', String(tokens), '--secs', '60', '--project', '/work/proj', '--at', at(100), ...more]);
    const low = start('L1', 300000);
    assert.equal(low.code, 1);
    assert.match(low.err, /중앙값 20,000,000의 10분의 1보다 작습니다/);
    assert.equal(start('L2', 300000, '--force').code, 0);
    assert.equal(start('L3', 2000000).code, 0);
  });

  it('끝난 작업이 3건보다 적으면 어림을 막지 않는다', () => {
    assert.equal(tooLowEstimate([{ 종류: '끝', 프로젝트: '/p', '실제 토큰': '9000000' }, { 종류: '끝', 프로젝트: '/p', '실제 토큰': '9000000' }], '/p', 1), null);
    const three = [1, 2, 3].map(() => ({ 종류: '끝', 프로젝트: '/p', '실제 토큰': '9000000' }));
    assert.deepEqual(tooLowEstimate(three, '/p', 1), { median: 9000000, count: 3 });
    assert.equal(tooLowEstimate(three, '/q', 1), null);
  });
});

describe('judge', () => {
  const th = { over: 2, under: 0.5 };
  for (const [est, actual, want] of [
    [100, 200, '넘음'],
    [100, 199, '범위 안'],
    [100, 50, '덜 듦'],
    [100, 51, '범위 안'],
    [0, 10, '어림 없음'],
  ]) {
    it(`어림 ${est}에 실제 ${actual}이면 ${want}이다`, () => {
      assert.equal(judge(est, actual, th), want);
    });
  }
});

describe('짝 시험', () => {
  const add = (env, cell, a, b, extra = []) =>
    env.run(['pair', 'add', '--cell', cell, '--task', '입력 요약', '--a', a.name, '--cost-a', String(a.cost), '--quality-a', a.q, '--b', b.name, '--cost-b', String(b.cost), '--quality-b', b.q, ...extra]);

  it('같은 칸의 시험은 정의 순서가 바뀌어 적혀도 한 쌍으로 모이고 싼 쪽 기준으로 통과가 갈린다', () => {
    const env = setup();
    const hi = (cost, q) => ({ name: 'opus-medium', cost, q });
    const lo = (cost, q) => ({ name: 'sonnet-high', cost, q });
    assert.equal(add(env, '문서 검수', hi(3, '통과'), lo(1, '통과')).code, 0);
    assert.equal(add(env, '문서 검수', lo(1.5, '통과'), hi(4, '통과')).code, 0);
    assert.equal(add(env, '문서 검수', hi(3, '통과'), lo(1, '실패')).code, 0);
    assert.equal(add(env, '문서 검수', lo(1, '모자람'), hi(3, '모자람')).code, 0);
    assert.equal(add(env, '문서 검수', lo(1, '통과'), hi(3, '실패')).code, 0);
    const text = fs.readFileSync(path.join(env.records, 'pair-trials.tsv'), 'utf8').trim().split('\n');
    const rows = text.slice(1).map((l) => {
      const c = l.split('\t');
      return { 칸: c[1], '정의 A': c[3], '비용 A': c[4], '품질 A': c[5], '정의 B': c[6], '비용 B': c[7], '품질 B': c[8] };
    });
    const [g, ...rest] = summarizePairs(rows);
    assert.equal(rest.length, 0);
    assert.deepEqual({ n: g.n, bothPass: g.bothPass, onlyCheap: g.onlyCheap, onlyDear: g.onlyDear, neither: g.neither }, { n: 5, bothPass: 2, onlyCheap: 1, onlyDear: 1, neither: 1 });
    const list = env.run(['pair', 'list']);
    assert.match(list.out, /문서 검수\s+opus-medium 대 sonnet-high\s+5\s+2\s+1\s+1\s+1/);
  });

  it('두 에이전트를 주면 회고가 읽는 자리에 정의와 짝지어 남고, 빠지면 회고가 세지 않는다고 알린다', () => {
    const env = setup();
    const a = { name: 'opus-high', cost: 3, q: '통과' };
    const b = { name: 'opus-medium', cost: 1, q: '모자람' };
    assert.doesNotMatch(add(env, '코드 리뷰', a, b, ['--agent-a', 'aaa1', '--agent-b', 'bbb2']).out, /세지 않습니다/);
    const [pair] = parsePairs(fs.readFileSync(path.join(env.records, 'pair-trials.tsv'), 'utf8'));
    assert.deepEqual(pair, { kind: '코드 리뷰', sides: [{ def: 'opus-high', cost: 3, quality: '통과', agentId: 'aaa1' }, { def: 'opus-medium', cost: 1, quality: '모자람', agentId: 'bbb2' }] });
    assert.match(add(env, '코드 리뷰', a, b).out, /세지 않습니다/);
  });

  it('품질 값이 통과, 모자람, 실패가 아니거나 두 정의가 같거나 비용이 숫자가 아니면 적지 않는다', () => {
    const env = setup();
    assert.equal(add(env, '칸', { name: 'a1', cost: 1, q: 'ok' }, { name: 'b1', cost: 2, q: '통과' }).code, 1);
    assert.equal(add(env, '칸', { name: 'a1', cost: 1, q: '통과' }, { name: 'a1', cost: 2, q: '통과' }).code, 1);
    assert.equal(add(env, '칸', { name: 'a1', cost: 'abc', q: '통과' }, { name: 'b1', cost: 2, q: '통과' }).code, 1);
    assert.equal(fs.existsSync(path.join(env.records, 'pair-trials.tsv')), false);
  });
});

describe('안 쓰는 매뉴얼', () => {
  const DAY = 86400000;
  const NOW = Date.UTC(2026, 9, 31, 12, 0, 0);
  const stamp = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString();

  function build() {
    const env = setup();
    const skills = path.join(env.root, 'skills');
    for (const name of ['fresh-skill', 'plugin-skill', 'slash-skill', 'old-skill', 'never-skill', 'sub-skill']) {
      fs.mkdirSync(path.join(skills, name), { recursive: true });
      fs.writeFileSync(path.join(skills, name, 'SKILL.md'), `---\nname: ${name}\n---\n`);
    }
    const agents = path.join(env.root, 'agents');
    fs.mkdirSync(agents);
    for (const n of ['used-def', 'never-def']) fs.writeFileSync(path.join(agents, `${n}.md`), '정의');
    const scripts = path.join(env.root, 'kit-scripts');
    fs.mkdirSync(scripts);
    fs.writeFileSync(path.join(scripts, 'tool.js'), "const a = process.argv;\nif (a[0] === '--used-flag') {}\nif (a[0] === '--idle-flag') {}\n");
    fs.writeFileSync(path.join(scripts, 'helper.js'), 'export const x = 1;\n');
    const docs = path.join(env.root, 'kit-docs');
    fs.mkdirSync(docs);
    fs.writeFileSync(path.join(docs, 'GUIDE.md'), '# 제목\n## 말로 꺼낸 절\n내용\n## 읽기만 한 절\n내용\n### 아무도 안 쓴 절\n```\n## 코드 안 제목\n```\n');

    const asst = (daysAgo, content, id) => ({ type: 'assistant', timestamp: stamp(daysAgo), message: { id, content } });
    const user = (daysAgo, content) => ({ type: 'user', timestamp: stamp(daysAgo), message: { content } });
    const rows = [
      asst(2, [{ type: 'tool_use', id: 't1', name: 'Skill', input: { skill: 'fresh-skill' } }], 'm1'),
      asst(1, [{ type: 'tool_use', id: 't2', name: 'Skill', input: { skill: 'someplugin:plugin-skill' } }], 'm2'),
      user(3, '<command-name>/slash-skill</command-name>\n<command-message>slash-skill</command-message>'),
      asst(60, [{ type: 'tool_use', id: 't3', name: 'Skill', input: { skill: 'old-skill' } }], 'm3'),
      asst(5, [{ type: 'tool_use', id: 't4', name: 'Agent', input: { subagent_type: 'used-def', prompt: 'x' } }], 'm4'),
      asst(4, [{ type: 'tool_use', id: 't5', name: 'Bash', input: { command: 'node "$HOME/x/tool.js" --used-flag --other' } }], 'm5'),
      asst(6, [{ type: 'text', text: 'GUIDE의 「말로 꺼낸 절」을 따른다' }], 'm6'),
      user(6, [{ type: 'tool_result', tool_use_id: 'z', content: '## 읽기만 한 절 「읽기만 한 절」 파일 본문, 스킬 "skill":"never-skill" 도 이 안에' }]),
      asst(7, [{ type: 'tool_use', id: 't6', name: 'Bash', input: { command: 'cat tool.js' } }], 'm7'),
    ];
    const sub = [asst(8, [{ type: 'tool_use', id: 't7', name: 'Skill', input: { skill: 'sub-skill' } }], 'm8')];
    fs.writeFileSync(path.join(env.proj, `${SESSION}.jsonl`), jsonl([{ ...prompt(0), timestamp: stamp(9) }, ...rows.slice(0, 7)]));
    fs.writeFileSync(path.join(env.proj, SESSION, 'subagents', 'agent-s.jsonl'), jsonl([...rows.slice(7), ...sub]));
    return { env, skills, agents, scripts, docs, sub };
  }

  const stale = (out) => out.split('\n').filter((l) => /^(스킬|정의|스크립트|하위 명령|문서 절)\s/.test(l));

  for (const noRg of ['0', '1']) {
    describe(noRg === '1' ? 'rg 없이' : 'rg로', () => {
      const unusedRun = (b, extra = []) => b.env.run(['unused', '--skills', b.skills, '--agents', b.agents, '--scripts', b.scripts, '--docs', b.docs, '--now', stamp(0), ...extra], { WORK_METRICS_NO_RG: noRg });

      it('기간 안에 쓴 스킬과 정의는 목록에 없고 쓴 적이 없거나 기간 밖인 것만 마지막 사용일과 함께 나온다', () => {
        const b = build();
        const r = unusedRun(b, ['--work-days', '0']);
        assert.equal(r.code, 0, r.err);
        const lines = stale(r.out);
        assert.ok(lines.some((l) => /^스킬\s+old-skill\s+2026-09-01\s+1$/.test(l)), r.out);
        assert.ok(lines.some((l) => /^스킬\s+never-skill\s+기록 없음\s+0$/.test(l)), `도구 결과 안의 스킬 이름은 쓴 것이 아니다\n${r.out}`);
        assert.ok(lines.some((l) => /^정의\s+never-def\s+기록 없음\s+0$/.test(l)), r.out);
        for (const used of ['fresh-skill', 'plugin-skill', 'slash-skill', 'sub-skill', 'used-def']) assert.ok(!lines.some((l) => l.includes(used)), `${used}는 쓴 것으로 센다\n${r.out}`);
      });

      it('기간 안의 작업일이 --work-days보다 적으면(쉬다 돌아온 때) 기간을 거슬러 늘려 오래전 쓴 것을 안 쓴 것으로 잡지 않는다', () => {
        const b = build();
        const r = unusedRun(b, ['--work-days', '2']);
        assert.equal(r.code, 0, r.err);
        const lines = stale(r.out);
        assert.ok(!lines.some((l) => l.includes('old-skill')), r.out);
        assert.ok(lines.some((l) => /^스킬\s+never-skill\s+기록 없음\s+0$/.test(l)), `한 번도 안 쓴 것은 그대로 나온다\n${r.out}`);
      });
    });
  }
});

describe('사용자에게 온 질문 수', () => {
  it('문장이 조금 바뀌어 다시 올라온 질문은 다시 올린 것으로 세고, 다른 것을 묻는 질문은 세지 않는다', () => {
    const lines = [
      '1. 검색 화면 견본의 쓰임새가 다음 단계로 넘어갈 만한지 정해 주세요. https://sandbox.example.com/a 에서 해 보실 수 있습니다. (올릴 것: 기획)',
      '2. 위 안대로 제목 칸과 설명 칸을 부드럽게 내려가게 고칠지 정해 주세요. (올릴 것: 기획)',
      '1. 검색 화면 견본이 다음 단계로 넘어갈 만큼 쓸 만한지 정해 주세요. 위 주소에서 해 보실 수 있습니다.',
    ];
    assert.equal(countRepeatedQuestions([lines.slice(0, 2), lines.slice(2)]), 1);
    assert.equal(countRepeatedQuestions([[lines[0]], [lines[1]]]), 0);
    assert.equal(countRepeatedQuestions([[lines[0], lines[2]]]), 0);
    assert.equal(countRepeatedQuestions([]), 0);
  });

  describe('countDecisionLines', () => {
    const cases = [
      ['정할 것 아래 질문 줄을 센다', '한 일을 했습니다.\n\n정할 것\n1. 알림을 붙일지\n2. 색을 바꿀지\n\n알아 둘 것\n- 위험 하나\n', 2],
      ['선택지처럼 들여쓴 줄은 질문 하나에 딸린 것이라 세지 않는다', '정할 것\n1. 알림 위치\n   - a. 위\n   - b. 아래\n2. 문구\n', 2],
      ['결정할 것 이름도 같게 센다', '### 결정할 것\n1. 하나\n', 1],
      ['없음이라고 적으면 0이다', '정할 것: 없음\n', 0],
      ['다음 제목을 만나면 멈춘다', '정할 것\n1. 하나\n알아 둘 것\n- 위험\n- 위험 둘\n', 1],
      ['문장 속에 나온 정할 것은 제목이 아니므로 세지 않는다', '정할 것은 두 가지입니다.\n- 하나\n- 둘\n', 0],
    ];
    for (const [name, text, want] of cases) {
      it(name, () => {
        assert.equal(countDecisionLines(text), want);
      });
    }
  });

  function build() {
    const env = setup();
    const msg = (sec, id, text) => ({ type: 'assistant', timestamp: at(sec), message: { id, content: [{ type: 'text', text }] } });
    const toolOnly = (sec, id) => ({ type: 'assistant', timestamp: at(sec), message: { id, content: [{ type: 'tool_use', id: `t-${id}`, name: 'Read', input: {} }] } });
    writeSession(env, [
      prompt(0, '첫 요청'),
      msg(10, 'mid', '정할 것\n1. 중간 글의 질문은 최종 보고가 아니다\n'),
      toolOnly(20, 'tool1'),
      toolResult(30, 't-tool1'),
      msg(40, 'final1', '끝냈습니다.\n\n정할 것\n1. 알림을 붙일지\n2. 색을 바꿀지\n   - a. 파랑\n\n알아 둘 것\n- 위험\n'),
      prompt(100, '두 번째 요청'),
      msg(110, 'final2', '끝냈습니다.\n'),
    ]);
    const other = path.join(env.claude, 'projects', '-other');
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, `${OTHER_SESSION}.jsonl`), jsonl([{ ...prompt(0, '다른 프로젝트'), cwd: '/other/place' }, msg(10, 'o1', '정할 것\n1. 다른 곳 질문\n2. 하나 더\n3. 또 하나\n')]));
    const asks = path.join(env.root, 'permission-asks.jsonl');
    const ask = (sec, hook, cwd = '/work/proj') => JSON.stringify({ ts: at(sec), hook, cwd, reason: 'r' });
    fs.writeFileSync(path.join(env.claude, 'USER_SETTINGS.md'), '## 값\n- 선택지 받는 꼴: 본문\n');
    fs.writeFileSync(asks, [ask(5, 'guard-a'), ask(50, 'guard-a'), ask(60, 'guard-b'), ask(70, 'guard-a', '/other/place'), ask(-86400 * 40, 'guard-a'), '깨진 줄'].join('\n') + '\n');
    return { env, asks };
  }
  const args = (b, extra = []) => ['asks', '--since', '2026-10-01', '--now', '2026-10-31', '--asks-file', b.asks, ...extra];

  it('중간 글이 아니라 최종 보고의 정할 것 줄과 확인 창을 합쳐 센다', () => {
    const b = build();
    const r = b.env.run(args(b, ['--project', '/work/proj']));
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /최종 보고\s+정할 것 있는 보고\s+정할 것 줄\s+확인 창/);
    assert.match(r.out, /\d{4}-\d{2}-\d{2}\s+2\s+1\s+2\s+3/);
    assert.match(r.out, /정할 것이 있는 보고 1건당 평균 2.00줄/);
    assert.match(r.out, /정할 것 2줄 \+ 확인 창 3건 = 5건/);
    assert.match(r.out, /guard-a 2, guard-b 1/);
  });

  describe('질문 창', () => {
    const askCall = (sec, id, n) => ({ type: 'assistant', timestamp: at(sec), message: { id: `a-${id}`, content: [{ type: 'tool_use', id, name: 'AskUserQuestion', input: { questions: Array.from({ length: n }, (_, i) => ({ question: `q${i}` })) } }] } });
    const withWindow = (form) => {
      const b = build();
      fs.writeFileSync(path.join(b.env.claude, 'USER_SETTINGS.md'), `## 값\n- 선택지 받는 꼴: ${form}\n`);
      const rows = fs.readFileSync(path.join(b.env.proj, `${SESSION}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      writeSession(b.env, [...rows, askCall(15, 'ask1', 2), askCall(16, 'ask1', 2), askCall(17, 'ask2', 1)]);
      return b;
    };
    it('질문 창이면 AskUserQuestion 질문을 같은 id는 한 번만 세어 더한다', () => {
      const b = withWindow('질문 창');
      const r = b.env.run(args(b, ['--project', '/work/proj']));
      assert.match(r.out, /확인 창\s+질문 창/);
      assert.match(r.out, /정할 것 2줄 \+ 확인 창 3건 \+ 질문 창 3건 = 8건/);
    });
    it('본문이면 질문 창 호출을 세지 않는다', () => {
      const b = withWindow('본문');
      const r = b.env.run(args(b, ['--project', '/work/proj']));
      assert.doesNotMatch(r.out, /질문 창/);
      assert.match(r.out, /정할 것 2줄 \+ 확인 창 3건 = 5건/);
    });
  });

  describe('회사 규칙 없음', () => {
    it('company가 없으면 정할 것 칸을 회사 규칙 없음으로 찍고 확인 창 셈은 그대로다', () => {
      const b = build();
      fs.mkdirSync(path.join(b.env.claude, 'subagent-system'), { recursive: true });
      fs.writeFileSync(path.join(b.env.claude, 'subagent-system', 'bundles.lock.json'), JSON.stringify({ installed: { base: {}, routing: {} } }));
      const r = b.env.run(args(b, ['--project', '/work/proj']));
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /\d{4}-\d{2}-\d{2}\s+2\s+회사 규칙 없음\s+회사 규칙 없음\s+3/);
      assert.match(r.out, /정할 것 회사 규칙 없음 \+ 확인 창 3건 = 3건/);
    });
  });

  it('훅 거절 줄은 창에서 빼 따로 찍고, 바깥 도구 창은 대화 기록에서 대상을 찾아 가른다', () => {
    const b = build();
    const rows = fs.readFileSync(path.join(b.env.proj, `${SESSION}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const mig = (sec, id, ref, q) => ({ type: 'assistant', timestamp: at(sec), message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name: 'mcp__supabase__apply_migration', input: { project_id: ref, name: id, query: q } }] } });
    writeSession(b.env, [...rows, mig(80, 'g1', 'prodref', '-- 운영에 넣는 것'), mig(81, 'g2', 'devref', '-- 개발에서 먼저')]);
    const extra = (sec, hook, tool, input) => JSON.stringify({ ts: at(sec), session: SESSION, hook, tool, input, cwd: '/work/proj', reason: 'r' });
    fs.appendFileSync(b.asks, [extra(82, 'rm-guard:deny', 'Bash', 'rm -rf x'), extra(83, 'rm-guard:trash', 'Bash', 'rm y'), extra(83, 'wait-loop-guard', 'Bash', 'sleep 100'), extra(84, 'claude-code', 'mcp__supabase__apply_migration', '-- 운영에 넣는 것'), extra(85, 'claude-code', 'mcp__supabase__apply_migration', '-- 개발에서 먼저'), extra(86, 'claude-code', 'mcp__supabase__apply_migration', '-- 기록에 없음')].join('\n') + '\n');
    const r = b.env.run(args(b, ['--project', '/work/proj']));
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /확인 창 6건/);
    assert.match(r.out, /창이 아닌 거절\(Claude만 받음, 위 수에서 뺌\): rm-guard:deny 1, rm-guard:trash 1, wait-loop-guard 1/);
    assert.match(r.out, /apply_migration prodref 1/);
    assert.match(r.out, /apply_migration devref 1/);
    assert.match(r.out, /apply_migration 모름 1/);
    // 입력에 대상이 없으면 세션 폴더 위쪽의 .mcp.json에서 서버에 묶인 project_ref를 읽는다.
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-'));
    fs.writeFileSync(path.join(proj, '.mcp.json'), JSON.stringify({ mcpServers: { supabase: { url: 'https://x.invalid/mcp?project_ref=boundref' } } }));
    fs.mkdirSync(path.join(proj, 'sub'));
    fs.appendFileSync(b.asks, JSON.stringify({ ts: at(87), session: 'none', hook: 'claude-code', tool: 'mcp__supabase__apply_migration', input: '-- x', cwd: path.join(proj, 'sub'), reason: 'r' }) + '\n');
    const r2 = b.env.run(args(b));
    assert.match(r2.out, /apply_migration boundref\(서버 고정\) 1/);
  });

  it('기간 밖의 확인 창과 깨진 줄은 세지 않는다', () => {
    const b = build();
    const r = b.env.run(args(b, ['--project', '/work/proj', '--since', '2026-10-11']));
    assert.match(r.out, /정할 것 0줄 \+ 확인 창 0건 = 0건/);
  });
});

describe('사용법', () => {
  it('하위 명령이 없거나 모르는 것이면 사용법을 찍고 실패한다', () => {
    const env = setup();
    for (const args of [[], ['nope'], ['budget'], ['budget', 'start']]) {
      const r = env.run(args);
      assert.equal(r.code, 1);
      assert.match(r.err, /사용: /);
    }
  });
});

describe('프로젝트 문서 파일째 보기 fileItems', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wm-files-'));
  for (const rel of ['setup/guide.md', 'api/guide.md', '_temp/draft.md', 'HOME.md']) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), '# x\n');
  }
  const items = fileItems([root]);
  const by = (n) => items.find((i) => i.name === n);
  const ev = (talk = [], bash = []) => ({ talk, bash });

  it('폴더 안 상대 경로로 이름 짓고 _temp는 빼서, 이름이 같은 파일을 가른다', () => {
    assert.deepEqual(items.map((i) => i.name).sort(), ['HOME.md', 'api/guide.md', 'setup/guide.md']);
  });

  it('파일 읽기 입력이나 셸 명령에 상대 경로가 나오면 쓴 것으로 보고, 같은 이름의 다른 폴더 파일은 세지 않는다', () => {
    assert.equal(by('setup/guide.md').hit(ev(['{"file_path":"/p/docs/setup/guide.md"}'])), true);
    assert.equal(by('setup/guide.md').hit(ev([], ['sed -n 1,20p docs/setup/guide.md'])), true);
    assert.equal(by('api/guide.md').hit(ev(['{"file_path":"/p/docs/setup/guide.md"}'])), false);
  });
});

it('docs: 날짜별로 더한 줄, 뺀 줄, 새 파일, 지운 파일을 모은다', async () => {
  const { docsByDay } = await import('../work-metrics.js');
  const t = Math.floor(new Date(2026, 10, 3, 12).getTime() / 1000);
  const numstat = `@${t}\n\n10\t2\tdocs/a.md\n-\t-\tdocs/b.md\n@${t}\n\n0\t5\tdocs/c.md\n`;
  const status = `@${t}\n\nA\tdocs/a.md\nD\tdocs/c.md\nM\tdocs/d.md\n`;
  const d = docsByDay(numstat, status).get('2026-11-03');
  assert.deepStrictEqual(d, { add: 10, del: 7, newFiles: 1, goneFiles: 1 });
});

describe('린트 효과', () => {
  const row = (memo) => ['t', 'p', 's', '정정', '이름', '곳', '스크립트', '1', memo];
  it('검수 지적의 기계화 비율과 린트 규칙별 넣음, 오탐, 우회를 센다', () => {
    const r = summarizeLint([row('[검수:기계가능] 이름 검사'), row('[검수:기계불가]'), row('[린트:no-x] [검수:기계가능]'), row('[린트오탐:no-x]'), row('[린트우회:no-x]'), row('메모')]);
    assert.equal(r.can, 2);
    assert.equal(r.cannot, 1);
    assert.deepEqual(r.rules.get('no-x'), { added: 1, falsePositive: 1, bypass: 1 });
  });
  it('lint 명령이 기록 파일을 읽어 비율을 찍는다', () => {
    const env = setup();
    fs.writeFileSync(path.join(env.records, 'fixes.tsv'), ['시각\t프로젝트\t범위\t신호\t이름표\t곳\t방식\t줄 수\t메모', `${at(0)}\tp\ts\t정정\ta\tb\t스크립트\t1\t[검수:기계가능] [린트:r1]`, `${at(1)}\tp\ts\t정정\ta\tb\t문장\t1\t[검수:기계불가]`].join('\n') + '\n');
    const r = env.run(['lint']);
    assert.match(r.out, /2건 가운데 기계로 잡을 수 있던 것 1건\(50%\)/);
    assert.match(r.out, /r1/);
  });
});

describe('낭비 넷', () => {
  const lines = (rows) => rows.map((r) => r.join('\t')).join('\n') + '\n';
  const readCall = (sec, id, file) => ({ type: 'assistant', timestamp: at(sec), uuid: `u-${id}`, message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: file } }] } });
  const result = (sec, id, text) => ({ type: 'user', timestamp: at(sec), message: { content: [{ type: 'tool_result', tool_use_id: id, content: text }] } });

  function fixture() {
    const env = setup();
    fs.writeFileSync(path.join(env.records, 'hook-time.tsv'), lines([['2026-10-10T00:00:00+0900', 'hook-a', '700', ''], ['2026-10-10T00:01:00+0900', 'hook-b', '', '끊김(끝나지 못함)']]));
    fs.writeFileSync(path.join(env.records, 'hook-blocks.tsv'), lines([['2026-10-10T00:00:00+0900', 's', 'hook-c'], ['2026-10-10T00:00:01+0900', 's', 'hook-c']]));
    fs.writeFileSync(path.join(env.records, 'hook-false-positive.tsv'), lines([['2026-10-10T00:00:00+0900', 's', 'hook-c', '오탐 후보'], ['2026-10-10T00:00:00+0900', 's', 'hook-c', '지시된 재시도']]));
    writeSession(env, [
      prompt(0, '문서를 읽고 정리해 주세요 부탁합니다'),
      readCall(1, 'a', '/x/GUIDE.md'),
      result(2, 'a', '가나다라마'),
      readCall(3, 'b', '/x/code.js'),
      result(4, 'b', '무시'),
      prompt(10, '문서를 읽고 정리해 주세요 부탁합니다'),
      prompt(20, '다시 해 주세요'),
    ]);
    return env;
  }

  it('「다시」 꼴은 문장부호와 상관없이 세고 다른 낱말은 세지 않는다', () => {
    const t = (text) => ({ text });
    assert.equal(conversationWaste([t('다시 해줘.'), t('다시 해줘!')]).again, 2);
    assert.equal(conversationWaste([t('또는 이렇게 해 주세요'), t('또한 이것도 봐 주세요'), t('왜 안 되는지 알려 주세요')]).again, 0);
    assert.equal(conversationWaste([t('왜 또 틀렸어')]).again, 1);
    // 문장부호만 다른 같은 말은 같은 말 되풀이로 센다(영문 p, P가 지워지지 않는다).
    assert.equal(conversationWaste([t('Please push, now!'), t('Please push now?')]).repeats, 1);
  });

  it('넷을 찍는다', () => {
    const env = fixture();
    const r = env.run(['waste', '--since', '2026-10-01', '--repo', env.root]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /훅 시간: 2건, 끊김 1건, 합계 700ms/);
    // 피드백 묶음 없이 깐 설치본에는 fixLogHelpers.js가 없어 막음 칸이 「피드백 없음」이다.
    if (fs.existsSync(path.join(SCRIPTS, 'fixLogHelpers.js'))) {
      assert.match(r.out, /막음: 2건 hook-c 2/);
      assert.match(r.out, /오탐 후보: 1건/);
      assert.match(r.out, /지시된 재시도 등 다른 이유: 1건/);
      assert.match(r.out, /hook-c: 2 \/ 0 \/ 2/);
    } else assert.match(r.out, /막음과 오탐 후보: 피드백 없음/);
    assert.match(r.out, /\.md Read 호출 1건, 읽은 글자 5/);
    assert.match(r.out, /③ 문서 순증/);
    assert.match(r.out, /사용자 차례 3개 가운데 같은 말 되풀이 1개, 「다시」 꼴 1개/);
  });

  it('장치마다 다시 내 통과한 막음을 헛막음 후보로 세고, 잡은 수보다 많으면 좁힐 후보로 찍는다', () => {
    const env = fixture();
    if (!fs.existsSync(path.join(SCRIPTS, 'fixLogHelpers.js'))) return;
    fs.writeFileSync(path.join(env.records, 'hook-blocks.tsv'), lines([['2026-10-10T00:00:00+0900', 's1', '견본 대조', 'Stop'], ['2026-10-10T00:00:01+0900', 's1', '견본 대조', 'Agent'], ['2026-10-10T00:00:02+0900', 's2', '견본 대조', 'Agent'], ['2026-10-10T00:00:03+0900', 's2', '견본 막음', 'Bash']]));
    fs.writeFileSync(path.join(env.records, 'hook-false-positive.tsv'), lines([['2026-10-10T00:00:05+0900', 's1', '견본 대조', '고친 것 없음', '통과', 'Stop'], ['2026-10-10T00:00:06+0900', 's1', '견본 대조', '지시된 재시도', '통과', 'x'], ['2026-10-10T00:00:07+0900', 's2', '견본 막음', '오탐 후보', '다시 막음', 'y']]));
    const r = env.run(['waste', '--since', '2026-10-01', '--repo', env.root]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /견본 대조: 3 \/ 2 \/ 2 좁힐 후보/);
    assert.match(r.out, /견본 막음: 1 \/ 0 \/ 1$/m);
  });

  it('비율이 절반 아래여도 한 세션 최대가 10번을 넘으면 좁힐 후보로 찍는다', () => {
    const env = fixture();
    if (!fs.existsSync(path.join(SCRIPTS, 'fixLogHelpers.js'))) return;
    const blocks = Array.from({ length: 11 }, (_, i) => [`2026-10-10T00:00:${String(i).padStart(2, '0')}+0900`, 's1', '견본 대조', 'Stop']);
    fs.writeFileSync(path.join(env.records, 'hook-blocks.tsv'), lines(blocks));
    fs.writeFileSync(path.join(env.records, 'hook-false-positive.tsv'), lines([['2026-10-10T00:01:00+0900', 's1', '견본 대조', '고친 것 없음', '통과', 'Stop']]));
    const r = env.run(['waste', '--since', '2026-10-01', '--repo', env.root]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /견본 대조: 11 \/ 1 \/ 11 좁힐 후보\(한 세션 10번 넘음\)/);
    assert.match(r.out, /좁힐 후보\(.*\): 견본 대조/);
  });

  it('--since에 회고의 추출 시작 시각(ISO)을 그대로 받고, 날짜도 시각도 아니면 거절한다', () => {
    const env = fixture();
    const ok = env.run(['waste', '--since', '2026-10-01T09:30:00.000Z', '--repo', env.root]);
    assert.equal(ok.code, 0, ok.err);
    assert.match(ok.out, /① 막는 장치 비용|훅 시간/);
    const bad = env.run(['waste', '--since', '10월 1일', '--repo', env.root]);
    assert.notEqual(bad.code, 0);
    assert.match(bad.err + bad.out, /YYYY-MM-DD 날짜나 ISO 시각/);
  });

  it('--since가 ISO 시각(Z)이면 +0900 기록도 시각을 풀어서 견준다(글자로 견주면 9시간 어긋남)', () => {
    const env = fixture();
    // 판정 원문의 꼴: 06:58:30Z 이후는 15:58:30+0900 이후다. 14:00+0900(05:00Z)은 앞이고 16:30+0900(07:30Z)은 뒤다.
    fs.writeFileSync(path.join(env.records, 'hook-time.tsv'), lines([
      ['2026-11-08T14:00:00+0900', 'hook-a', '700', ''],
      ['2026-11-08T16:30:00+0900', 'hook-a', '300', ''],
      ['2026-11-08T07:30:00Z', 'hook-b', '200', ''],
      ['2026-11-08T05:00:00Z', 'hook-b', '900', ''],
    ]));
    fs.writeFileSync(path.join(env.records, 'hook-blocks.tsv'), lines([['2026-11-08T14:00:00+0900', 's', 'hook-c'], ['2026-11-08T16:30:00+0900', 's', 'hook-c'], ['2026-11-08T05:00:00.000Z', 's', 'hook-c']]));
    fs.writeFileSync(path.join(env.records, 'hook-output.tsv'), lines([['2026-11-08T14:00:00+0900', 'hook-a', '40'], ['2026-11-08T16:30:00+0900', 'hook-a', '60']]));
    const r = env.run(['waste', '--since', '2026-11-08T06:58:30Z', '--repo', env.root]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /훅 시간: 2건, 끊김 0건, 합계 500ms/);
    // 피드백 묶음을 안 깐 설치는 막음 칸이 「피드백 없음」이라 이 줄을 건너뛴다.
    if (!r.out.includes('피드백 없음')) assert.match(r.out, /막음: 1건 hook-c 1/);
    assert.match(r.out, /합계 60,/);
    assert.doesNotMatch(r.out, /NaN/);
  });

  it('피드백이 깔리지 않았으면 막음 칸이 「피드백 없음」이고 실패하지 않는다', () => {
    const env = fixture();
    fs.mkdirSync(path.join(env.claude, 'subagent-system'), { recursive: true });
    fs.writeFileSync(path.join(env.claude, 'subagent-system', 'bundles.lock.json'), JSON.stringify({ lockVersion: 1, installed: { base: { options: [], parts: {} } } }));
    const r = env.run(['waste', '--since', '2026-10-01', '--repo', env.root]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /막음과 오탐 후보: 피드백 없음/);
    assert.match(r.out, /훅 시간: 2건/);
  });

  it('RETRO 「속도와 비용 보기」가 회고 때 이 명령을 돌려 넷을 견주라고 적는다', () => {
    const retro = fs.readFileSync(path.join(SCRIPTS, '..', 'docs', 'RETRO.md'), 'utf8');
    const section = retro.split('## 속도와 비용 보기')[1].split('\n## ')[0];
    assert.match(section, /work-metrics\.js" waste/);
    assert.match(section, /앞 회고/);
  });
});

describe('장치 층 ⑤', () => {
  const lines = (rows) => rows.map((r) => r.join('\t')).join('\n') + '\n';
  const wrapped = (name) => ({ hooks: [{ type: 'command', command: `node "$HOME/.claude/subagent-system/hooks/kit-hook.cjs" ${name} node x.js` }] });

  it('훅 수를 이벤트별로 세고 감싸개 이름표를 모은다', () => {
    const c = hookCensus({ hooks: { Stop: [wrapped('a'), { hooks: [{ command: 'echo' }] }], PreToolUse: [wrapped('b')] } });
    assert.deepEqual(c.byEvent, { Stop: 2, PreToolUse: 1 });
    assert.equal(c.total, 3);
    assert.deepEqual(c.names, ['a', 'b']);
    assert.equal(hookCensus(null).total, 0);
  });

  it('설정 폴더를 주면 바깥 도구 훅은 빼고 outside로만 센다(devices와 같은 기준)', () => {
    const outer = { hooks: [{ command: 'ORCA_AGENT_HOOK_PORT=1 /bin/sh "/opt/orca/hook.sh"' }] };
    const own = { hooks: [{ command: 'node "/cfg/.claude/hooks/a.js"' }] };
    const c = hookCensus({ hooks: { Stop: [outer, own], PreToolUse: [outer] } }, '/cfg/.claude');
    assert.deepEqual(c.byEvent, { Stop: 1 });
    assert.equal(c.total, 1);
    assert.equal(c.outside, 2);
    assert.equal(hookCensus({ hooks: { Stop: [outer] } }).total, 1);
  });

  it('늘 읽는 글자는 CLAUDE.md, rules, @로 부른 문서를 한 번씩만 센다', () => {
    const env = setup();
    fs.mkdirSync(path.join(env.claude, 'rules'), { recursive: true });
    fs.writeFileSync(path.join(env.claude, 'CLAUDE.md'), '1234\n@EXTRA.md\n');
    fs.writeFileSync(path.join(env.claude, 'EXTRA.md'), '12345');
    fs.writeFileSync(path.join(env.claude, 'rules', 'r.md'), '123@EXTRA.md');
    const r = alwaysReadChars(env.claude);
    assert.equal(r.files, 3);
    assert.equal(r.total, 15 + 5 + 12);
  });

  it('늘 읽는 글자는 머리에 paths:가 있는 규칙을 빼고, paths:가 본문에만 있는 규칙은 센다', () => {
    const env = setup();
    fs.mkdirSync(path.join(env.claude, 'rules'), { recursive: true });
    fs.writeFileSync(path.join(env.claude, 'CLAUDE.md'), '1234');
    fs.writeFileSync(path.join(env.claude, 'rules', 'scoped.md'), '---\npaths:\n  - "src/**"\n---\n본문본문');
    fs.writeFileSync(path.join(env.claude, 'rules', 'plain.md'), '---\ndescription: x\n---\npaths: 본문');
    fs.writeFileSync(path.join(env.claude, 'rules', 'bare.md'), '12345');
    const r = alwaysReadChars(env.claude);
    assert.equal(r.files, 3);
    assert.equal(r.total, 4 + '---\ndescription: x\n---\npaths: 본문'.length + 5);
  });

  it('훅별 글자를 묶는다', () => {
    const m = outputByHook([['t', 'a', '5'], ['t', 'a', '7'], ['t', 'b', 'x']]);
    assert.deepEqual(m.get('a'), { runs: 2, chars: 12 });
    assert.equal(m.has('b'), false);
  });

  function layer(env, { output = true, historyHooks } = {}) {
    fs.writeFileSync(path.join(env.claude, 'settings.json'), JSON.stringify({ hooks: { Stop: [wrapped('talker'), wrapped('quiet'), wrapped('blocker')] } }));
    fs.writeFileSync(path.join(env.claude, 'CLAUDE.md'), 'abcde');
    if (output) fs.writeFileSync(path.join(env.records, 'hook-output.tsv'), lines([['2026-10-10T00:00:00+0900', 'talker', '30'], ['2026-10-10T00:00:01+0900', 'talker', '20']]));
    fs.writeFileSync(path.join(env.records, 'hook-blocks.tsv'), lines([['2026-10-10T00:00:00+0900', 's', 'blocker 판정', 'Stop']]));
    if (historyHooks !== undefined) fs.writeFileSync(path.join(env.records, 'device-layer-history.tsv'), `시각\t훅 수\t늘 읽는 글자\t하루 넣은 글자\t잡은 수\n2026-10-01T00:00:00Z\t${historyHooks}\t5\t\t5\n`);
  }
  const waste5 = (env, extra = []) => env.run(['waste', '--since', '2026-10-01', '--repo', env.root, ...extra]);

  it('훅 수, 늘 읽는 글자, 넣은 글자를 찍고 막음도 글자도 없는 훅을 뺄 후보로 찍는다', () => {
    const env = setup();
    layer(env);
    const r = waste5(env);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /깐 훅 3개 Stop 3 \(감싸개를 거치는 훅 3개, 바깥 도구 훅 0개는 뺐다\)/);
    assert.match(r.out, /늘 읽는 글자: 5/);
    assert.match(r.out, /합계 50/);
    assert.match(r.out, /talker: 2번, 50자/);
    assert.match(r.out, /뺄 후보\(.*\): quiet$/m);
  });

  it('기록 기간이 7일보다 짧으면 뺄 후보를 띄우지 않고 판정을 보류한다', () => {
    const env = setup();
    layer(env);
    const day = new Date().toISOString().slice(0, 10);
    fs.writeFileSync(path.join(env.records, 'hook-output.tsv'), lines([[`${day}T00:00:00+0900`, 'talker', '30']]));
    const r = env.run(['waste', '--since', '2026-10-01', '--repo', env.root]);
    assert.match(r.out, /뺄 후보: 판정 보류\(기록 \d일/);
    assert.doesNotMatch(r.out, /뺄 후보\(/);
  });

  it('글자 기록이 없으면 뺄 후보 판정을 보류한다', () => {
    const env = setup();
    layer(env, { output: false });
    assert.match(waste5(env).out, /판정 보류/);
  });

  it('--record로 남기고, 다음에는 앞 값과 견주어 잡은 수가 안 늘었으면 좁힐 후보로 올린다', () => {
    const env = setup();
    layer(env, { historyHooks: 2 });
    const r = waste5(env, ['--record']);
    assert.match(r.out, /훅 2 → 3 \(\+1\)/);
    assert.match(r.out, /늘어난 쪽: 훅 수\./);
    assert.match(r.out, /기계 검사/);
    assert.equal(fs.readFileSync(path.join(env.records, 'device-layer-history.tsv'), 'utf8').trim().split('\n').length, 3);
    const none = setup();
    layer(none);
    waste5(none);
    assert.equal(fs.existsSync(path.join(none.records, 'device-layer-history.tsv')), false);
  });

  it('넣은 글자를 구간 안 사람 말 수로 나눠 찍고 기록의 일곱째 열에 남긴다', () => {
    const env = setup();
    layer(env);
    const sid = '11111111-2222-3333-4444-555555555555';
    fs.writeFileSync(path.join(env.proj, `${sid}.jsonl`), jsonl([
      { type: 'user', timestamp: '2026-10-10T01:00:00.000Z', message: { content: '첫 말' } },
      { type: 'user', timestamp: '2026-10-10T02:00:00.000Z', message: { content: '둘째 말' } },
      { type: 'user', timestamp: '2026-10-10T03:00:00.000Z', message: { content: '<task-notification>끝남</task-notification>' } },
    ]));
    const r = waste5(env, ['--record']);
    assert.match(r.out, /사람 말당 25 \(사람 말 2번\)/);
    const last = fs.readFileSync(path.join(env.records, 'device-layer-history.tsv'), 'utf8').trim().split('\n').at(-1).split('\t');
    assert.equal(last[6], '25');
    // 다음 회고는 일곱째 열을 앞 값으로 읽어 사람 말당 넣은 글자도 견주고, 10% 넘게 늘면 늘어난 쪽에 올린다.
    fs.appendFileSync(path.join(env.records, 'device-layer-history.tsv'), `2026-10-11T00:00:00.000Z\t3\t5\t50\t1\t1.000\t10\n`);
    const again = waste5(env);
    assert.match(again.out, /사람 말당 넣은 글자 10 → 25 \(\+15\)/);
    assert.match(again.out, /늘어난 쪽: [^\n]*사람 말당 넣은 글자/);
  });

  it('넣은 글자와 잡은 수를 실제 기간으로 하루치로 나누고, 기간이 없는 옛 줄과는 하루치를 견주지 않는다', () => {
    const env = setup();
    layer(env, { historyHooks: 3 });
    const r = waste5(env, ['--record']);
    assert.match(r.out, /앞 값에 기간이 없어 하루치는 견주지 않음/);
    assert.match(r.out, /늘어난 쪽: 없음/);
    const last = fs.readFileSync(path.join(env.records, 'device-layer-history.tsv'), 'utf8').trim().split('\n').at(-1).split('\t');
    assert.equal(last.length, 6);
    assert.ok(Number(last[5]) > 1, last[5]);
    // 하루보다 짧은 구간도 합계를 그대로 하루 평균으로 쓰지 않는다(바닥 1시간).
    const short = setup();
    layer(short);
    const hour = new Date(Date.now() - 2 * 3600000).toISOString();
    fs.writeFileSync(path.join(short.records, 'hook-output.tsv'), lines([[new Date().toISOString(), 'talker', '100']]));
    const s = short.run(['waste', '--since', hour, '--repo', short.root]);
    assert.match(s.out, /합계 100, 하루 평균 (\d+) \(/);
    assert.ok(Number(s.out.match(/하루 평균 (\d+)/)[1]) > 1000, s.out.match(/하루 평균 \d+[^\n]*/)[0]);
  });

  it('기록 시각의 날짜(UTC)와 로컬 날짜가 달라도 구간 시작을 로컬 날짜로 잡고 --since보다 앞당기지 않는다(시간대마다 자식 프로세스로)', () => {
    // 기록 2026-11-10T16:30Z = 한국 11-11 01:30. 한국은 11-11, UTC는 11-10부터다.
    const label = (tz, since) => {
      const env = setup();
      layer(env, { output: false });
      fs.writeFileSync(path.join(env.records, 'hook-output.tsv'), lines([['2026-11-10T16:30:00.000Z', 'talker', '100']]));
      return env.run(['waste', '--since', since, '--repo', env.root], { TZ: tz }).out.match(/\((\d{4}-\d{2}-\d{2}[^)]*)부터 [\d.]+일\)/)?.[1];
    };
    assert.equal(label('Asia/Seoul', '2026-11-09T12:00:00Z'), '2026-11-11');
    assert.equal(label('UTC', '2026-11-09T12:00:00Z'), '2026-11-10');
    // 구간 시작이 --since보다 늦지 않으면(기록이 그 안에서 시작) 앞당기지 않는다.
    assert.equal(label('Asia/Seoul', '2026-11-10T16:00:00Z'), '2026-11-10T16:00:00Z');
  });
});

describe('savings', () => {
  const rates = {
    'claude-opus-5-5': { input: 4, write5m: 5, write1h: 8, cacheRead: 0.2, output: 20 },
    'claude-opus-4-7': { input: 5, write5m: 6, write1h: 10, cacheRead: 0.5, output: 25 },
    'claude-haiku-5-5': { input: 0.1, write5m: 0.125, write1h: 0.2, cacheRead: 0.01, output: 0.5 },
  };
  const row = (day, model, [i, w, r, o], id = `${day}-${model}`) => [day, '/p', 's', id, 'd', model, 'low', '설명', i, w, r, o, '1', '1', '0'].map(String);

  it('기준 모델은 요율표에서 판이 가장 높은 Opus다', () => {
    assert.equal(highestOpus(Object.keys(rates)), 'claude-opus-5-5');
    assert.equal(highestOpus(['claude-haiku-5-5']), null);
  });

  it('같은 토큰을 기준 모델로 셈한 비용과 견줘 절약 비율을 내고, 요율표에 없는 모델과 기간 밖 줄은 뺀다', () => {
    const rows = [
      row('2026-10-01', 'claude-haiku-5-5', [0, 0, 0, 1_000_000]),
      row('2026-11-01', 'claude-haiku-5-5', [0, 0, 0, 1_000_000]),
      row('2026-11-02', 'claude-opus-5-5', [0, 0, 0, 1_000_000]),
      row('2026-11-03', 'claude-unknown-1', [0, 0, 0, 1_000_000]),
    ];
    const r = routingSavings(rows, rates, 'claude-opus-5-5', '2026-11-01');
    assert.equal(r.count, 2);
    assert.equal(r.unknown, 1);
    // 실제 0.5 + 20, 기준 20 + 20
    assert.ok(Math.abs(r.ratio - (1 - 20.5 / 40)) < 1e-9);
    assert.deepEqual([r.from, r.to], ['2026-11-01', '2026-11-02']);
  });
});

describe('syscheck', () => {
  it('일 종류는 비용 기록에서 대상 저장소와 구간 안의 줄만 묶고 5건 안 되는 종류는 빼며, 일당 값은 어림 비용이고 재지시는 사용 기록으로 센다', () => {
    // 비용 기록 열: 날짜, 프로젝트, 세션, agentId, 정의, 모델, effort, 설명, 입력, 캐시 쓰기, 캐시 읽기, 출력, 요청 수, 걸린 초, 어림 비용
    const cost = (date, repo, id, desc, secs, usd) => [date, repo, 's', id, 'sonnet-medium', 'm', 'medium', desc, '0', '0', '0', '0', '1', String(secs), String(usd)];
    const id = (i) => `a${String(i).repeat(16)}`;
    const rows = [
      ...[1, 2, 3, 4].map((i) => cost('2026-11-20', '/r', id(i), `구현과 문서: 일 ${i}`, 60 * i, i)),
      cost('2026-11-21', '/r', id(5), '구현과 문서', 300, 5),
      cost('2026-11-01', '/r', id(6), '구현과 문서', 1, 1),
      cost('2026-11-20', '/other', id(7), '구현과 문서', 1, 1),
      ...[1, 2, 3, 4].map((i) => cost('2026-11-20', '/r', `b${i}`, '디자인 리뷰', 1, 1)),
    ];
    const usageRows = [['2026-11-21', '/r', 'sonnet-medium', '구현과 문서', '100', '50', '300', '재지시', `${id(5)} 표에서 찾음`]];
    const k = syscheckKinds(rows, { repo: '/r', from: '2026-11-16', usageRows });
    assert.deepEqual(Object.keys(k), ['구현과 문서']);
    assert.deepEqual(k['구현과 문서'], { n: 5, cost: 3, secs: 180, resendRate: 0.2 });
  });

  it('일 종류 견주기는 두 점검에 모두 있는 종류만 내고 늘어난 숫자를 나빠짐으로 적는다', () => {
    const rows = syscheckKindCompare(
      { A: { n: 6, cost: 10, secs: 5, resendRate: 0 }, B: { n: 5, cost: 1, secs: 1, resendRate: 0 } },
      { A: { n: 7, cost: 8, secs: 9, resendRate: 0 } },
    );
    assert.deepEqual(rows.map((r) => [r.kind, r.worse]), [['A', ['cost']]]);
  });

  it('대상 숫자에는 대상 저장소와 메모리만 넣고 고침 기록의 없는 파일 같은 전체 숫자는 합계에서 빼 전체 쪽에 따로 둔다', () => {
    const repo = { finished: [1], stalled: [], bloated: [], broken: [1, 2], outside: [], staleProps: [], backups: [] };
    const health = {
      repos: [repo],
      memories: [{ broken: [], noRuleMark: ['a.md'], orphanIndex: [], unlisted: [], expired: [], mismatch: [] }],
      rose: [],
      staleFixes: { files: [1, 2, 3] },
      deviceCommits: { fix: [1] },
    };
    const n = syscheckNumbers({ health });
    assert.equal(n.target['문서 상태 합계(대상)'], 4);
    assert.equal(n.target['끊긴 경로'], 2);
    assert.equal(n.global['고침 기록의 없는 파일'], 3);
    assert.equal(n.global['고침 기록 없는 장치 고침'], 1);
    assert.ok(!('고침 기록의 없는 파일' in n.target));
  });

  it('대화 기록 숫자는 넘겨 줄 때만 담고 조건 점수판의 마지막 주를 숫자로 풀어 담는다', () => {
    const cond = { stuck: 2, repeat: [0, 3], found: { corrected: [0, 1] }, done: { cost: [null, 1.5], secs: [null, 90] }, share: { total: [0, 10], system: [0, 4] }, roles: { cost: [0, 8], reviewCost: [0, 2], reinstruct: [0, 1], escalate: [0, 1] }, rounds: { median: [null, 2] }, ways: { cheap: [0, 3], costly: [0, 1] }, device: { hooks: 40, always: 100, injected: 50, injectedPerHuman: 25 } };
    const without = syscheckNumbers({ cond });
    assert.equal(without.global['사람 말당 넣은 글자'], 25);
    assert.equal(without.target['사용자에게 온 질문 수'], undefined);
    assert.equal(without.global['재발과 정정 건수(마지막 주)'], 4);
    assert.equal(without.global['체계 일의 비용 몫(마지막 주)'], 0.4);
    assert.equal(without.global['싼 쪽 고침 비율(마지막 주)'], 0.75);
    assert.equal(without.global['재지시와 올림 건수(마지막 주)'], 2);
    const withTx = syscheckNumbers({ cond, asks: { questions: 5, repeatedQuestions: 2 }, score: { critiquePerHuman: 0.1, tokensPerHuman: 1000, resendPerHuman: 0 } });
    assert.equal(withTx.target['사용자에게 온 질문 수'], 5);
    assert.equal(withTx.target['다시 올린 같은 질문 수'], 2);
    assert.equal(withTx.target['사람 말당 사용자 지적'], 0.1);
  });

  it('사람 말을 가르는 법이 다른 지난 점검과는 사람 말당 숫자의 나빠짐을 가르지 않는다', () => {
    const now = { target: { '사람 말당 메인 토큰': 200 }, global: { '훅 수': 3 } };
    const prev = { target: { '사람 말당 메인 토큰': 100 }, global: { '훅 수': 2 } };
    const worse = (opts) => Object.fromEntries(syscheckCompare(now, prev, opts).map((r) => [r.key, r.worse]));
    assert.deepEqual(worse({ sameHuman: false }), { '사람 말당 메인 토큰': null, '훅 수': true });
    assert.deepEqual(worse({ sameHuman: true }), { '사람 말당 메인 토큰': true, '훅 수': true });
  });

  it('대상 프로젝트로 거른 점수판을 주면 품질과 효율 숫자는 대상 몫이 따로 담기고 장치 총량과 체계 일 몫은 전체에만 남는다', () => {
    const cond = { stuck: 9, repeat: [0, 30], found: { corrected: [0, 10] }, share: { total: [0, 10], system: [0, 4] }, device: { hooks: 40 } };
    const condTarget = { stuck: 2, repeat: [0, 3], found: { corrected: [0, 1] }, share: { total: [0, 1], system: [0, 1] }, device: { hooks: 40 } };
    const n = syscheckNumbers({ cond, condTarget });
    assert.equal(n.global['되풀이 중인 지적 갈래 수'], 9);
    assert.equal(n.target['되풀이 중인 지적 갈래 수'], 2);
    assert.equal(n.target['재발과 정정 건수(마지막 주)'], 4);
    assert.equal(n.global['재발과 정정 건수(마지막 주)'], 40);
    assert.ok(!('훅 수' in n.target));
    assert.ok(!('체계 일의 비용 몫(마지막 주)' in n.target));
  });

  it('지난 점검과 견주면 작을수록 좋은 숫자가 늘면 나빠짐, 클수록 좋은 숫자가 줄면 나빠짐, 한쪽이 없으면 판정 없음이다', () => {
    const prev = { target: { '끊긴 경로': 1 }, global: { '싼 쪽 고침 비율(마지막 주)': 0.8, '훅 수': 30 } };
    const now = { target: { '끊긴 경로': 3 }, global: { '싼 쪽 고침 비율(마지막 주)': 0.5, '훅 수': null } };
    const by = Object.fromEntries(syscheckCompare(now, prev).map((c) => [c.key, c]));
    assert.equal(by['끊긴 경로'].worse, true);
    assert.equal(by['싼 쪽 고침 비율(마지막 주)'].worse, true);
    assert.equal(by['훅 수'].worse, null);
    assert.equal(by['끊긴 경로'].before, 1);
    assert.equal(by['끊긴 경로'].after, 3);
  });

  it('명령은 대상 저장소와 메모리 폴더로 json을 쓰고, --prev가 있으면 비교 줄을 함께 쓴다', () => {
    const env = setup();
    const repo = path.join(env.root, 'repo');
    const mem = path.join(env.root, 'mem');
    fs.mkdirSync(repo);
    fs.mkdirSync(mem);
    spawnSync('git', ['init', '-q'], { cwd: repo });
    fs.writeFileSync(path.join(mem, 'a.md'), '본문 `docs/missing.md`\n');
    const out1 = path.join(env.root, 's1.json');
    const r1 = env.run(['syscheck', '--repo', repo, '--memory', mem, '--out', out1]);
    assert.equal(r1.code, 0, r1.err);
    const j1 = JSON.parse(fs.readFileSync(out1, 'utf8'));
    assert.equal(j1.withTranscripts, false);
    assert.equal(j1.numbers.target['메모리 끊긴 경로'], 1);
    assert.equal(j1.numbers.target['사용자에게 온 질문 수'], undefined);
    assert.equal(j1.compare, undefined);
    const r2 = env.run(['syscheck', '--repo', repo, '--memory', mem, '--prev', out1]);
    assert.equal(r2.code, 0, r2.err);
    assert.ok(JSON.parse(r2.out).compare.every((c) => c.worse === false || c.worse === null));
  });

  it('점검 열쇠마다 운영 지도의 결과나 체계 이름을 하나 갖고 그 이름이 지도에 있으며, 열쇠가 없는 체계는 지도에 syscheck 밖이라고 적혀 있다', { skip: missingFiles('subagent-system/docs/OPERATING_MODEL.md') }, () => {
    const map = fs.readFileSync(path.join(ROOT, 'subagent-system', 'docs', 'OPERATING_MODEL.md'), 'utf8');
    const rowsOf = (head) => map.split(head)[1].split('\n\n').find((x) => x.startsWith('|')).split('\n').slice(2);
    const results = rowsOf('## 둘째 층 결과 숫자').map((r) => r.split('|')[1].trim());
    const systemRows = rowsOf('## 셋째 층 체계');
    const systems = systemRows.map((r) => r.split('|')[1].trim());
    for (const k of SYSCHECK_KEYS) {
      assert.equal(Number(!!k.result) + Number(!!k.system), 1, k.key);
      assert.ok(k.result ? results.includes(k.result) : systems.includes(k.system), `${k.key}: ${k.result || k.system}가 지도에 없음`);
    }
    for (const row of systemRows) {
      const name = row.split('|')[1].trim();
      assert.ok(SYSCHECK_KEYS.some((k) => k.system === name) || row.includes('syscheck 밖'), `${name}: 열쇠도 syscheck 밖 표시도 없음`);
    }
  });

  it('exp add는 기대 칸에 운영 지도 둘째 층 결과 이름이 없으면 경고를 한 줄 내고 적기는 그대로 한다', () => {
    const env = setup();
    const bad = env.run(['exp', 'add', '--what', 'x', '--why', 'y', '--expect', '문서가 깔끔해진다']);
    assert.equal(bad.code, 0);
    assert.match(bad.err, /경고: --expect에 운영 지도 둘째 층 결과/);
    const good = env.run(['exp', 'add', '--what', 'x', '--why', 'y', '--expect', '사용자 시간: 질문 수가 준다']);
    assert.doesNotMatch(good.err, /경고/);
    assert.match(env.run(['exp', 'list']).out, /x/);
  });

  it('같은 실무자 id가 비용 기록에 여러 줄로 남으면 일 종류에는 마지막 줄 하나만 한 건으로 센다', () => {
    const row = (id, usd) => ['2026-11-20', '/r', 's', id, 'opus-high', 'm', 'high', '원인 찾기', '0', '0', '0', '0', '1', '60', String(usd)];
    const rows = [row('a1111111111111111', 1), row('a1111111111111111', 9), ...[2, 3, 4, 5].map((i) => row(`a${String(i).repeat(16)}`, 9))];
    const k = syscheckKinds(rows, { repo: '/r', from: '2026-11-16' })['원인 찾기'];
    assert.deepEqual([k.n, k.cost], [5, 9]);
  });

  it('질문 수는 점검 구간 길이가 다르면 하루당으로 견주고 길이를 모르면 그대로 견준다', () => {
    const now = { target: { '사용자에게 온 질문 수': 94 }, global: {} };
    const prev = { target: { '사용자에게 온 질문 수': 327 }, global: {} };
    const find = (rows) => rows.find((c) => c.key === '사용자에게 온 질문 수');
    assert.equal(find(syscheckCompare(now, prev)).worse, false);
    const perDay = find(syscheckCompare(now, prev, { days: 12, prevDays: 1.5 }));
    assert.equal(perDay.worse, false);
    assert.equal(find(syscheckCompare(prev, now, { days: 1.5, prevDays: 12 })).worse, true);
    assert.equal(find(syscheckCompare({ target: { '사용자에게 온 질문 수': 94 }, global: {} }, { target: { '사용자에게 온 질문 수': 60 }, global: {} }, { days: 12, prevDays: 1.5 })).worse, false);
    assert.equal(find(syscheckCompare({ target: { '사용자에게 온 질문 수': 94 }, global: {} }, { target: { '사용자에게 온 질문 수': 60 }, global: {} })).worse, true);
  });

  it('exp add에 프로젝트를 주면 장부에 적히고 볼 때가 된 실험은 그 프로젝트 몫의 점수라고 밝힌다', () => {
    const env = setup();
    env.run(['exp', 'add', '--what', '전체 실험', '--why', 'y', '--expect', '사용자 시간: 질문 수가 준다', '--at', '2020-01-01T00:00:00Z']);
    env.run(['exp', 'add', '--what', '프로젝트 실험', '--why', 'y', '--expect', '사용자 시간: 질문 수가 준다', '--project', '/work/proj', '--at', '2020-01-01T00:00:00Z']);
    const due = env.run(['exp', 'due']).out;
    const [all, mine] = due.split('## 실험 ').slice(1);
    assert.doesNotMatch(all, /프로젝트 몫/);
    assert.match(mine, /\/work\/proj 몫/);
  });
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'renames-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const OLD = path.join(tmp, 'old-name');
const NEW = path.join(tmp, 'new-name');
const R = [{ from: OLD, to: NEW }];

describe('프로젝트 이름 바뀜', () => {
  it('옛 경로와 그 워크트리를 지금 이름으로 모은다', () => {
    assert.equal(canonicalProject(path.join(OLD, '.claude', 'worktrees', 'x'), R), NEW);
    assert.deepEqual(projectAliases(NEW, R), [NEW, OLD]);
    assert.ok(sameProject(OLD, NEW, R));
    assert.ok(!sameProject(OLD, path.join(tmp, 'other'), R));
    assert.ok(sameProject('', '', R));
  });
  it('이어진 짝을 따라가고 고리에서 멈춘다', () => {
    const r = [{ from: '/a', to: '/b' }, { from: '/b', to: '/c' }, { from: '/x', to: '/y' }, { from: '/y', to: '/x' }];
    assert.equal(canonicalProject('/a', r), '/c');
    assert.deepEqual(projectAliases('/c', r).sort(), ['/a', '/b', '/c']);
    assert.equal(canonicalProject('/x', r), '/x');
    assert.equal(canonicalProject('/y', r), '/x');
    assert.ok(sameProject('/x', '/y', r));
  });
  it('대화 기록 폴더는 옛 이름 폴더와 그 워크트리까지 돌려준다', () => {
    const root = path.join(tmp, 'projects');
    const enc = (p) => p.replace(/[^A-Za-z0-9]/g, '-');
    for (const d of [enc(NEW), enc(OLD), enc(OLD) + '--claude-worktrees-a', enc(path.join(tmp, 'other'))]) fs.mkdirSync(path.join(root, d), { recursive: true });
    assert.equal(projectTranscriptDirs(root, NEW, R).length, 3);
  });
  it('비용 기록의 옛 경로 줄도 일 종류에 센다', () => {
    const rows = Array.from({ length: 5 }, (_, i) => ['2026-12-10', i % 2 ? OLD : NEW, 's', `a${i}`, 'sonnet-medium', 'm', 'medium', '구현', '0', '0', '0', '0', '1', '10', '1']);
    assert.equal(syscheckKinds(rows, { repo: NEW, from: '2026-12-01', renames: R })['구현'].n, 5);
  });
  it('지난 점검 json은 옛 이름 파일까지 찾고 이번에 쓸 파일과 상태 파일은 뺀다', () => {
    const dir = path.join(tmp, 'system-check');
    fs.mkdirSync(dir, { recursive: true });
    for (const f of ['2026-12-01-old-name.json', '2026-12-05b-old-name.json', '2026-12-05b-old-name-state.json', '2026-12-06-other.json', '2026-12-13-new-name.json']) fs.writeFileSync(path.join(dir, f), JSON.stringify({ at: '2026-12-01T00:00:00Z' }));
    assert.equal(path.basename(syscheckPrevFile(dir, NEW, path.join(dir, '2026-12-13-new-name.json'), R)), '2026-12-05b-old-name.json');
    assert.equal(path.basename(syscheckPrevFile(dir, NEW, null, R)), '2026-12-13-new-name.json');
    assert.equal(syscheckPrevFile(path.join(tmp, 'none'), NEW, null, R), null);
  });
  it('점검 대상은 목록 가운데 지난 점검 뒤 커밋이 있는 것만 고른다', () => {
    const dir = path.join(tmp, 'system-check');
    const r = syscheckTargets({ config: { systemCheckTargets: [OLD, path.join(tmp, 'other'), path.join(tmp, 'fresh')] }, checkDir: dir, commitsSince: (repo) => (repo === NEW ? 3 : 0), renames: R });
    assert.deepEqual(r.targets.map((t) => [path.basename(t.repo), t.pick]), [['new-name', true], ['other', false], ['fresh', true]]);
    const u = syscheckTargets({ config: {}, usageRows: [['2999-01-01', OLD], ['2999-01-01', NEW]], checkDir: dir, commitsSince: () => 0, now: Date.parse('2999-01-02'), renames: R });
    assert.equal(u.source, '최근 7일 사용 기록');
    assert.deepEqual(u.targets.map((t) => t.repo), [NEW]);
  });
});

describe('문서 상태 건별 목록', () => {
  it('docHealth 결과를 파일:줄 목록으로 옮긴다', () => {
    const health = { repos: [{ finished: [{ path: 'docs/a.md', refs: 0, session: { state: '표지 없음' }, openBoxes: 0, undecided: '-', branch: { branch: 'wt/a', state: '브랜치 없음' }, ageDays: 4 }], stalled: [{ path: 'docs/b.md', why: '열린 칸 2', ageDays: 9, session: { state: '쓰지 않음' } }], bloated: [{ path: 'CLAUDE.md', why: ['9000바이트'] }], broken: [{ doc: 'docs/c.md', line: 3, ref: 'x/y.md' }], outside: [{ doc: 'docs/d.md', line: 7, ref: 'tmp/z.md' }], staleProps: [] }], rose: [{ key: '문서 줄 수', before: 1, value: 2, since: '2026-12-01' }] };
    const d = syscheckDetails(health);
    assert.equal(d['끊긴 경로'][0].where, 'docs/c.md:3');
    assert.equal(d['정본이 git 밖을 가리킴'][0].where, 'docs/d.md:7');
    assert.equal(d['재기만 하는 지표'][0].after, 2);
    const txt = formatSyscheckDetails(d).join('\n');
    assert.match(txt, /멈춘 진행 기록 1개\n {2}- docs\/b\.md: why 열린 칸 2/);
    assert.match(txt, /- docs\/c\.md:3: ref x\/y\.md/);
  });
});

describe('작업 토큰 재기', () => {
  it('실무자 기록의 세션 폴더는 Workflow 폴더 아래의 기록에서도 같다', () => {
    const session = path.join('/p', 's1');
    for (const rest of [['agent-a.jsonl'], ['workflows', 'wf_1', 'agent-a.jsonl']]) assert.equal(agentSessionDir(path.join(session, 'subagents', ...rest)), session);
  });

  it('Workflow로 띄운 실무자의 토큰도 실무자 몫에 든다', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'measure-window-'));
    try {
      const at = '2026-12-01T00:00:10Z';
      const row = (id, output) => JSON.stringify({ type: 'assistant', timestamp: at, uuid: id, requestId: id, message: { id, model: 'claude-opus-5-6', usage: { input_tokens: 0, output_tokens: output } } }) + '\n';
      const sub = path.join(dir, 's1', 'subagents');
      fs.mkdirSync(path.join(sub, 'workflows', 'wf_1'), { recursive: true });
      fs.writeFileSync(path.join(dir, 's1.jsonl'), row('m', 5));
      fs.writeFileSync(path.join(sub, 'agent-a1.jsonl'), row('a1', 10));
      fs.writeFileSync(path.join(sub, 'workflows', 'wf_1', 'agent-a2.jsonl'), row('a2', 100));
      const r = measureWindow({ dir, id: 's1', file: path.join(dir, 's1.jsonl') }, Date.parse(at) - 1000, Date.parse(at) + 1000, loadRates().rates);
      assert.equal(r.main.tokens, 5);
      assert.equal(r.sub.tokens, 110);
      assert.equal(r.subAgents, 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
