import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { classifyReport, lastReport, agentTranscript, reviewYield, formatReviewYield, isReviewKind } from '../reviewYield.js';

const CLI = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'work-metrics.js');
const roots = [];
after(() => roots.forEach((r) => fs.rmSync(r, { recursive: true, force: true })));
const verdict = (t) => classifyReport(t).verdict;

describe('검토 보고 가르기', () => {
  it('문서 점검의 셈 줄은 파일마다 더하고 까닭을 모은다', () => {
    const r = classifyReport('이룸. a.md: 막음 2건 (까닭: 가 1, 나 1), 권장 2건\nb.md: 막음 1건 (까닭: 나 1), 권장 0건\n막음 3건과 권장 2건이 나왔습니다.');
    assert.deepEqual(r, { blocks: 3, verdict: '막음 있음', causes: { 가: 1, 나: 2 } });
  });
  it('셈 줄의 막음이 0이면 막음 없음이다', () => {
    assert.equal(verdict('이룸: a.md: 막음 0건 (까닭: ; 관점: ), 권장 3건'), '막음 없음');
  });
  it('높음과 중간을 막음으로 세고 낮음은 세지 않는다', () => {
    assert.deepEqual(classifyReport('판정: 고칠 것 있음. 높음 0, 중간 2, 낮음 2.').blocks, 2);
    assert.equal(verdict('3회차 판정 결과는 「통과」입니다. 높음 0건, 중간 0건, 낮음 1건입니다.'), '막음 없음');
    assert.equal(classifyReport('머지 전 고침 필요. 높음은 없고, 머지 전에 고칠 결함(중간)이 2건 있습니다.').blocks, 2);
  });
  it('검토자가 내린 판정 문장을 앞 회차 지적의 등급 숫자보다 먼저 읽는다', () => {
    assert.equal(verdict('머지 가능합니다. 지적 4건(중간 1, 낮음 3)이 모두 맞게 고쳐졌고 새 결함은 낮음 2건뿐입니다.'), '막음 없음');
    assert.equal(verdict('이룸. 중요와 보통은 없습니다. 지난 중요 1과 사소 1은 풀렸습니다.'), '막음 없음');
    assert.equal(verdict('이룸입니다. 막아야 할 결함은 없습니다.'), '막음 없음');
    assert.equal(verdict('이룸: 24장 모두 통과로 기록했다. 불통과로 갈 결함은 없었다.'), '막음 없음');
  });
  it('막음 셈에 조사나 지적, 막는 것, 차단이 끼어도 읽고, 막음 칸 아래 없음과 첫머리 통과 판정을 막음 없음으로 읽는다', () => {
    assert.equal(classifyReport('합쳐도 됩니다. 막음은 0건이고 문서 쪽 권장이 1건입니다.').blocks, 0);
    assert.equal(classifyReport('**결과: 「합쳐도 됨」입니다.** 막음 지적은 0건이고 권장 지적은 4건입니다.').blocks, 0);
    assert.equal(classifyReport('**판정: 고친 뒤 통과.** 막는 것은 0건이고 고칠 것이 3건입니다.').blocks, 0);
    assert.equal(classifyReport('이룸: 차단 6건, 낮음 7건.').blocks, 6);
    assert.equal(classifyReport('결과는 일부입니다. 막음은 3건이고, 모두 이번 고침에서 새로 생겼습니다. 2회차 막음 10건은 모두 풀렸습니다.').blocks, 3);
    assert.equal(verdict('이룸. 네 묶음이 합쳐진 지금 main을 봤습니다.\n\n## 막음\n없음.\n\n## 권장'), '막음 없음');
    assert.equal(verdict('통과입니다. 앞 리뷰의 막는 것 1이 풀렸습니다.'), '막음 없음');
    assert.equal(verdict('첫 줄: 이룸. 머지를 막는 지적은 없습니다.\n\n## 막는 지적\n없음.'), '막음 없음');
    assert.equal(verdict('켜도 됩니다. 앞 리뷰의 결함 1~5가 모두 고쳐졌습니다.'), '막음 없음');
    assert.equal(verdict('고친 뒤 통과입니다. 막는 것은 두 가지이고 둘 다 몇 줄이면 고칩니다.'), '막음 있음');
  });
  it('막음 칸 이름표 안의 없음은 막음 없음으로 읽지 않는다', () => {
    assert.equal(classifyReport('**판정: 고치면 잡음. 막음 6건, 권장 12건.**\n1. **[막음: 틀린 계약, 시험 없음]** 첫 항목').blocks, 6);
  });
  it('목업과 화면 점검은 그림을 만드는 일이라 검토 일로 세지 않는다', () => {
    assert.equal(isReviewKind('목업과 화면 점검'), false);
    assert.equal(isReviewKind('디자인 리뷰'), true);
  });
  it('불통과와 못 이룸은 막음 있음이고 수는 읽지 못한 것으로 둔다', () => {
    assert.deepEqual(classifyReport('일부입니다. 8장 가운데 6장은 통과, 2장은 불통과입니다.'), { blocks: null, verdict: '막음 있음', causes: {} });
  });
  it('판정 낱말이 없거나 첫머리 밖에만 있으면 못 가름이다', () => {
    assert.equal(verdict('단순화 후보 15건을 찾았습니다. 파일은 고치지 않았습니다.'), '못 가름');
    assert.equal(verdict(`${'가'.repeat(600)} 머지 가능`), '못 가름');
    assert.equal(verdict(''), '못 가름');
  });
  it('고치는 일은 검토 일로 세지 않는다', () => {
    assert.equal(isReviewKind('최종 코드 리뷰'), true);
    assert.equal(isReviewKind('리뷰 지적 수정'), false);
    assert.equal(isReviewKind('구현과 문서'), false);
  });
});

describe('검토 수율 셈', () => {
  const rows = [
    { kind: '최종 코드 리뷰', cost: 4, report: '머지 가능 (막는 문제 0건)' },
    { kind: '최종 코드 리뷰', cost: 2, report: '결과: 높음 1, 중간 1' },
    { kind: '최종 코드 리뷰', cost: 1, report: '지적 9건입니다.' },
    { kind: '최종 코드 리뷰', cost: 3, report: null },
    { kind: '문서 내용 검토', cost: 5, report: 'a.md: 막음 2건 (까닭: 가 2)' },
    { kind: '구현과 문서', cost: 100, report: '머지 가능' },
  ];
  it('일 종류별로 비용, 막음 없음, 막음 있음, 못 가름, 못 읽음을 나눠 세고 비용 큰 순으로 낸다', () => {
    const r = reviewYield(rows);
    assert.deepEqual(r.kinds.map((k) => k.kind), ['최종 코드 리뷰', '문서 내용 검토']);
    assert.deepEqual(r.kinds[0], { kind: '최종 코드 리뷰', count: 4, cost: 10, read: 3, none: 1, noneCost: 4, some: 1, unknown: 1, blocks: 2, causes: {} });
    assert.deepEqual(r.total.causes, { 가: 2 });
    assert.equal(r.total.count, 5);
  });
  it('찍는 글에 가른 것 가운데 막음 없는 몫과 못 가름 수가 함께 나온다', () => {
    const text = formatReviewYield(reviewYield(rows), { allCost: 115 });
    assert.match(text, /검토 일 5건 \$15\(실무자 비용 \$115의 13%\)/);
    assert.match(text, /최종 코드 리뷰: 4건 \$10, 막음 없음 50%\(1\/2, \$4\), 막음 2, 못 가름 1/);
    assert.match(text, /막음의 까닭\(셈 줄이 있는 보고\): 가 2\(100%\)/);
  });
});

describe('실무자 대화 기록 찾기', () => {
  it('Workflow로 띄운 실무자의 기록도 찾는다', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-yield-'));
    roots.push(root);
    const run = path.join(root, 's1', 'subagents', 'workflows', 'wf_1');
    fs.mkdirSync(run, { recursive: true });
    fs.writeFileSync(path.join(run, 'agent-a9.jsonl'), '');
    assert.equal(agentTranscript([root], 's1', 'a9'), path.join(run, 'agent-a9.jsonl'));
    assert.equal(agentTranscript([root], 's1', 'a8'), null);
  });
});

describe('검토 수율 명령', () => {
  it('비용 기록과 실무자 대화 기록의 마지막 글을 읽어 찍고 기록 폴더에 아무것도 쓰지 않는다', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-yield-'));
    roots.push(root);
    const records = path.join(root, 'records');
    const config = path.join(root, 'claude');
    const project = path.join(root, 'proj');
    const enc = path.resolve(project).replace(/[^A-Za-z0-9]/g, '-');
    const sub = path.join(config, 'projects', `${enc}--claude-worktrees-x`, 's1', 'subagents');
    fs.mkdirSync(records, { recursive: true });
    fs.mkdirSync(sub, { recursive: true });
    const say = (text) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
    fs.writeFileSync(path.join(sub, 'agent-a1.jsonl'), [say('읽는 중입니다'), '깨진 줄', say('머지 가능 (막는 문제 0건)')].join('\n'));
    const head = ['날짜', '프로젝트', '세션', 'agentId', '정의', '모델', 'effort', '설명', '입력', '캐시 쓰기', '캐시 읽기', '출력', '요청 수', '걸린 초', '어림 비용($)'];
    const row = (id, desc, cost) => ['2026-12-01', project, 's1', id, 'opus-high', 'm', 'high', desc, 1, 1, 1, 1, 1, 1, cost];
    fs.writeFileSync(path.join(records, 'subagent-cost.tsv'), [head, row('a1', '최종 코드 리뷰: 순위 함수', 4), row('a2', '최종 코드 리뷰: 대화 기록 없음', 2), row('a3', '구현과 문서: 순위', 10)].map((r) => r.join('\t')).join('\n') + '\n');
    assert.equal(lastReport(path.join(sub, 'agent-a1.jsonl')), '머지 가능 (막는 문제 0건)');
    assert.equal(agentTranscript([path.join(config, 'projects', enc)], 's1', 'a1'), null);
    const before = fs.readdirSync(records).join();
    const env = { ...process.env, SUBAGENT_RECORDS_DIR: records, CLAUDE_CONFIG_DIR: config };
    const out = spawnSync('node', [CLI, 'review-yield', '--since', '2026-11-30', '--json'], { encoding: 'utf8', env });
    assert.equal(out.status, 0, out.stderr);
    const r = JSON.parse(out.stdout);
    assert.equal(r.allCost, 16);
    assert.deepEqual(r.kinds[0], { kind: '최종 코드 리뷰', count: 2, cost: 6, read: 1, none: 1, noneCost: 4, some: 0, unknown: 0, blocks: 0, causes: {} });
    assert.equal(fs.readdirSync(records).join(), before);
  });
});
