import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { conditionScore, formatConditionScore, weekSlot, median, WEEK_MS } from '../conditionScore.js';

const CLI = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'work-metrics.js');
const NOW = Date.UTC(2026, 10, 18, 12, 0, 0);
const ago = (days) => new Date(NOW - days * 86400000).toISOString();
const fix = (days, signal, label, how) => ({ at: ago(days), signal, label, how, where: 'a.md', root: '' });
const roots = [];
after(() => roots.forEach((r) => fs.rmSync(r, { recursive: true, force: true })));

describe('조건 점수판 셈', () => {
  it('주 칸은 오래된 주가 0번이고 구간 밖과 못 읽는 시각은 -1이다', () => {
    assert.equal(weekSlot(ago(1), NOW, 4), 3);
    assert.equal(weekSlot(ago(8), NOW, 4), 2);
    assert.equal(weekSlot(ago(27), NOW, 4), 0);
    assert.equal(weekSlot(ago(29), NOW, 4), -1);
    assert.equal(weekSlot(NOW + WEEK_MS, NOW, 4), -1);
    assert.equal(weekSlot('없음', NOW, 4), -1);
    assert.equal(median([]), null);
    assert.equal(median([3, 1, 2]), 2);
    assert.equal(median([1, 2, 3, 10]), 2.5);
  });

  it('비용 기록을 실무자마다 한 번씩 세어 검토 일의 비용 몫을 내고 고치는 일은 검토로 세지 않으며, 재지시와 올림은 사용 기록에서 센다', () => {
    const now = Date.parse('2026-11-22T00:00:00Z');
    const r = conditionScore({ now, weeks: 1,
      workerCosts: [
        { date: '2026-11-21', agentId: 'a1', kind: '최종 코드 리뷰', cost: '3' },
        { date: '2026-11-21', agentId: 'a1', kind: '최종 코드 리뷰', cost: '3' },
        { date: '2026-11-21', agentId: 'a2', kind: '리뷰 지적 수정', cost: '1' },
        { date: '2026-11-20', agentId: 'a3', kind: '문서 어긋남 찾기', cost: '1' },
        { date: '2026-10-01', agentId: 'a4', kind: '디자인 리뷰', cost: '9' },
      ],
      usage: [{ date: '2026-11-21', result: '재지시' }, { date: '2026-11-20', result: '올림' }, { date: '2026-11-20', result: 'ok' }],
    });
    assert.deepEqual(r.roles, { workers: [3], reviewCost: [4], cost: [5], reinstruct: [1], escalate: [1] });
    assert.ok(formatConditionScore(r).some((l) => l === '역할과 검증: 실무자 3건, 검토 일의 비용 몫 80%, 재지시 1, 올림 1'));
  });

  it('같은 실무자의 비용 줄이 여럿이면 누적값인 마지막 줄만 센다', () => {
    const now = Date.parse('2026-11-22T00:00:00Z');
    const r = conditionScore({ now, weeks: 1, usage: [],
      workerCosts: [
        { date: '2026-11-21', agentId: 'a1', kind: '최종 코드 리뷰', cost: '2' },
        { date: '2026-11-21', agentId: 'a1', kind: '최종 코드 리뷰', cost: '5' },
        { date: '2026-11-21', agentId: 'a2', kind: '리뷰 지적 수정', cost: '1' },
      ],
    });
    assert.deepEqual([r.roles.workers, r.roles.cost, r.roles.reviewCost], [[2], [6], [5]]);
  });

  it('고침 기록을 되풀이, 이름표 묶음, 지적 없이 고침, 방식의 싼 쪽과 비싼 쪽으로 주별로 센다', () => {
    const r = conditionScore({
      now: NOW, weeks: 2,
      fixes: [
        fix(1, '정정', '틀린 안', '문장'), fix(2, '재발', '틀린  안', '훅'), fix(3, '개선', '셈 도구', '스크립트'),
        fix(8, '정정', '말뜻을 잘못 앎', '되돌림'), fix(9, '모자람', '틀린 안', '유지'), fix(40, '정정', '틀린 안', '문장'),
      ],
      groups: [{ name: '의견', labels: ['틀린 안'] }, { name: '뜻', labels: ['말뜻을 잘못 앎', '없는 이름표'] }],
    });
    assert.deepEqual(r.repeat, [1, 2]);
    assert.deepEqual(r.groups, [{ name: '의견', counts: [0, 2] }, { name: '뜻', counts: [1, 0] }]);
    assert.deepEqual(r.found, { improve: [0, 1], corrected: [1, 1] });
    assert.deepEqual(r.ways, { cheap: [1, 1], costly: [0, 2] });
    assert.equal(r.stuck, null);
  });

  it('끝낸 일의 비용과 초 중앙값, 체계 폴더 몫, 회차 일의 회차 수를 센다', () => {
    const end = (days, project, main, sub, secs) => ({ 시각: ago(days), 종류: '끝', 프로젝트: project, '메인 비용': String(main), '서브 비용': String(sub), '실제 초': String(secs) });
    const r = conditionScore({
      now: NOW, weeks: 2,
      budget: [end(1, '/kit', 2, 1, 100), end(2, '/svc', 6, 1, 300), end(3, '/kit/sub', 1, 0, 50), { ...end(1, '/svc', 99, 0, 9), 종류: '시작' }, end(9, '/kitten', 4, 0, 10)],
      rounds: [{ date: ago(1).slice(0, 10), project: '/svc', task: '리뷰', round: '1' }, { date: ago(1).slice(0, 10), project: '/svc', task: '리뷰', round: '3' }, { date: ago(2).slice(0, 10), project: '/svc', task: '검수', round: '6' }],
      systemDirs: ['/kit'],
    });
    assert.deepEqual(r.done, { count: [1, 3], cost: [4, 3], secs: [10, 100] });
    assert.deepEqual(r.share, { total: [4, 11], system: [0, 4] });
    assert.deepEqual(r.rounds, { tasks: [0, 2], median: [null, 4.5], max: [null, 6] });
  });

  it('장치 총량은 마지막으로 잰 값을 상한과 견줘 넘은 것만 알리고 상한이 없으면 넘음이 없다', () => {
    const deviceHistory = [{ at: ago(5), hooks: 40, always: 100, injected: 5 }, { at: ago(1), hooks: 36, always: 18000, injected: NaN }];
    const r = conditionScore({ now: NOW, deviceHistory, healthTotals: [{ at: ago(3), total: 7 }, { at: ago(10), total: 99 }], caps: { hooks: 35, alwaysChars: 19000, injectedChars: 10 }, stuck: 3 });
    assert.deepEqual(r.device.over, ['훅 수']);
    assert.equal(r.docs.total, 7);
    const lines = formatConditionScore(r).join('\n');
    assert.match(lines, /되풀이 중 3갈래/);
    assert.match(lines, /훅 36\(상한 35\).*넘음: 훅 수/);
    assert.match(lines, /문서 점검 합계 7/);
    const bare = conditionScore({ now: NOW, deviceHistory });
    assert.deepEqual(bare.device.over, []);
    assert.match(formatConditionScore(bare).join('\n'), /상한 없음/);
    assert.match(formatConditionScore(conditionScore({ now: NOW })).join('\n'), /장치 총량: 기록 없음/);
  });
});

describe('work-metrics.js conditions', () => {
  function setup(config) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cond-score-test-'));
    roots.push(root);
    const claude = path.join(root, 'claude');
    const records = path.join(root, 'records');
    fs.mkdirSync(path.join(claude, 'subagent-system'), { recursive: true });
    fs.mkdirSync(records, { recursive: true });
    if (config) fs.writeFileSync(path.join(claude, 'subagent-system', 'config.json'), JSON.stringify(config));
    const env = { ...process.env, CLAUDE_CONFIG_DIR: claude, SUBAGENT_RECORDS_DIR: records };
    return { records, run: (args) => spawnSync('node', [CLI, 'conditions', ...args], { encoding: 'utf8', env }) };
  }

  it('기록이 하나도 없어도 줄을 찍고 아무 파일도 만들지 않는다', () => {
    const { records, run } = setup();
    const r = run([]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /조건 점수판\(최근 4주/);
    assert.match(r.stdout, /이름표 묶음 없음/);
    assert.deepEqual(fs.readdirSync(records), []);
  });

  it('넣은 글자는 사람 말당 값만 상한과 견주고, 하루 합계가 상한 값을 넘어도 넘음으로 치지 않는다', () => {
    const deviceHistory = [{ at: ago(1), hooks: 1, always: 1, injected: 900000, injectedPerHuman: 3000 }];
    assert.deepEqual(conditionScore({ now: NOW, deviceHistory, caps: { injectedCharsPerHuman: 2500 } }).device.over, ['사람 말당 넣은 글자']);
    assert.deepEqual(conditionScore({ now: NOW, deviceHistory, caps: { injectedCharsPerHuman: 4000 } }).device.over, []);
    const legacy = conditionScore({ now: NOW, deviceHistory, caps: { injectedChars: 10 } });
    assert.deepEqual(legacy.device.over, []);
    assert.match(formatConditionScore(legacy).join('\n'), /사람 말당 넣은 글자 3000\(상한 없음\), 하루 넣은 글자 900000.*injectedCharsPerHuman으로 옮긴다/);
  });

  it('사람 말당 넣은 글자는 마지막 줄에서 7일 안의 줄을 사람 말 수로 합쳐, 짧은 구간 한 줄이 튀어도 상한을 넘기지 않는다', () => {
    const row = (d, injected, days, injectedPerHuman) => ({ at: ago(d), hooks: 1, always: 1, injected, days, injectedPerHuman });
    const history = [row(9, 9000, 1, 9000), row(6.5, 9000, 30, 9000), row(6, 3000, 2, 3000), row(1, 24000, 0.25, 6000)];
    const caps = { injectedCharsPerHuman: 5000 };
    const r = conditionScore({ now: NOW, deviceHistory: history, caps }).device;
    assert.equal(r.injectedPerHuman, 4000);
    assert.deepEqual(r.over, []);
    assert.equal(conditionScore({ now: NOW, deviceHistory: [{ ...history.at(-1), days: null }], caps }).device.injectedPerHuman, 6000);
  });

  it('설정의 이름표 묶음과 상한을 읽어 기록 파일의 값을 찍는다', () => {
    const { records, run } = setup({ conditions: { groups: [{ name: 'C6 의견', labels: ['틀린 안'] }, { name: '깨진 묶음' }], caps: { hooks: 1 } } });
    const now = new Date().toISOString();
    fs.writeFileSync(path.join(records, 'fixes.tsv'), `${now}\t/p\t프로젝트\t정정\t틀린 안\ta.md\t문장\t5\t메모\t뿌리\n`);
    fs.writeFileSync(path.join(records, 'device-layer-history.tsv'), `시각\t훅 수\t늘 읽는 글자\t하루 넣은 글자\t잡은 수\t기간 일수\t사람 말당 넣은 글자\n${now}\t2\t10\t20\t1\t1\t7\n`);
    const r = run(['--weeks', '2', '--json']);
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.deepEqual(j.groups, [{ name: 'C6 의견', counts: [0, 1] }]);
    assert.deepEqual(j.device.over, ['훅 수']);
    assert.equal(j.device.injectedPerHuman, 7);
    assert.equal(run(['--weeks', '0']).status, 1);
  });
});
