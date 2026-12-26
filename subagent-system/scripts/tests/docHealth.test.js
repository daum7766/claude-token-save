import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { totalGate, sections, undecidedState, pathTokens, analyzeRepo, compareMetrics, appendHistory, waitingState, producedByCode } from '../docHealth.js';

const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const METRICS = path.join(SCRIPTS, 'work-metrics.js');
const RETRO = path.join(SCRIPTS, 'subagent-retro.js');
const SESSION = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

const roots = [];
after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd, args, env = {}) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: { ...GIT_ENV, ...env } });

// 임시 저장소에 파일을 쓰고 커밋한다. old가 true면 커밋 시각을 오래전으로 둔다.
function makeEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-health-'));
  roots.push(root);
  const repo = path.join(root, 'repo');
  const claude = path.join(root, 'claude');
  const records = path.join(root, 'records');
  fs.mkdirSync(repo, { recursive: true });
  fs.mkdirSync(path.join(claude, 'projects', '-p'), { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true });
    fs.writeFileSync(path.join(repo, rel), text);
  };
  const commit = (old = false) => {
    git(repo, ['add', '-A']);
    const date = old ? '2020-01-01T00:00:00' : undefined;
    git(repo, ['commit', '-q', '-m', 'x'], date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {});
  };
  const health = (extra = []) => {
    const r = spawnSync('node', [METRICS, 'health', '--repo', repo, '--json', ...extra], { encoding: 'utf8', env: { ...process.env, HOME: root, CLAUDE_CONFIG_DIR: claude, SUBAGENT_RECORDS_DIR: records } });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  return { root, repo, claude, records, write, commit, health };
}
const finishedPaths = (j) => j.repos[0].finished.map((w) => w.path);
const stalledPaths = (j) => j.repos[0].stalled.map((w) => w.path);

describe('다 쓴 기록 후보', () => {
  it('열린 칸이 없고 정본이 가리키지 않는 진행 기록은 후보에 오르고 증거 네 가지가 함께 나온다', () => {
    const e = makeEnv();
    e.write('docs/plan/work/a-progress.md', '# 진행\n- [x] 끝\n');
    e.commit();
    const j = e.health();
    assert.deepEqual(finishedPaths(j), ['docs/plan/work/a-progress.md']);
    const w = j.repos[0].finished[0];
    assert.equal(w.refs, 0);
    assert.equal(w.openBoxes, 0);
    assert.equal(w.session.state, '표지 없음');
    assert.equal(w.branch.state, '브랜치 없음');
  });

  it('정본 문서가 그 경로를 가리키는 줄이 있으면 후보에서 빠지고 가리키는 줄 수가 나온다', () => {
    const e = makeEnv();
    e.write('docs/plan/work/a-progress.md', '# 진행\n- [x] 끝\n');
    e.write('docs/guide.md', '자세한 것은 `docs/plan/work/a-progress.md`에 있다.\n');
    e.commit();
    const j = e.health();
    assert.deepEqual(finishedPaths(j), []);
    assert.equal(j.repos[0].workItems[0].refs, 1);
  });

  it('열린 칸이 남은 진행 기록은 후보가 아니다', () => {
    const e = makeEnv();
    e.write('docs/plan/work/a-progress.md', '# 진행\n- [ ] 할 일\n');
    e.commit();
    assert.deepEqual(finishedPaths(e.health()), []);
  });

  it('머리에 끝나면 지운다고 적힌 파일은 작업 기록 폴더 밖에 있어도 작업 기록으로 센다', () => {
    const e = makeEnv();
    e.write('notes/tmp.md', '# 메모\n이 파일은 끝나면 지운다.\n');
    e.commit();
    assert.deepEqual(finishedPaths(e.health()), ['notes/tmp.md']);
  });

  it('본문 깊은 곳에 끝나면 지운다는 말이 있어도 머리에 없으면 작업 기록으로 세지 않는다', () => {
    const e = makeEnv();
    e.write('docs/rule.md', '# 규칙\n1\n2\n3\n4\n5\n6\n7\nplan은 끝나면 지운다.\n');
    e.commit();
    assert.deepEqual(e.health().repos[0].workItems, []);
  });

  it('세션 표지의 대화 기록이 며칠 안에 바뀌었으면 쓰는 중이라 후보가 아니고 오래 안 바뀌었으면 후보다', () => {
    const e = makeEnv();
    e.write('docs/plan/work/a-progress.md', `# 진행\n세션: ${SESSION}\n- [x] 끝\n`);
    e.commit();
    const jsonl = path.join(e.claude, 'projects', '-p', `${SESSION}.jsonl`);
    fs.writeFileSync(jsonl, '{}\n');
    const busy = e.health();
    assert.equal(busy.repos[0].workItems[0].session.state, '쓰는 중');
    assert.deepEqual(finishedPaths(busy), []);
    const old = new Date('2020-01-01');
    fs.utimesSync(jsonl, old, old);
    assert.deepEqual(finishedPaths(e.health()), ['docs/plan/work/a-progress.md']);
  });

  it('열린 칸이 있는 다른 진행 기록이 경로로 가리키는 작업 기록은 후보가 아니고, 열린 칸이 없는 기록이 가리키면 후보다', () => {
    const e = makeEnv();
    e.write('docs/plan/work/round2-judge.md', '# 판정\n- [x] 끝\n');
    e.write('docs/plan/work/round3-judge.md', '# 판정\n- [x] 끝\n');
    e.write('docs/plan/work/main-progress.md', '# 진행\n- [x] 바퀴 2 판정: docs/plan/work/round2-judge.md\n- [ ] 바퀴 3 판정\n');
    e.commit();
    const open = e.health();
    assert.deepEqual(finishedPaths(open), ['docs/plan/work/round3-judge.md']);
    const held = open.repos[0].workItems.find((w) => w.path === 'docs/plan/work/round2-judge.md');
    assert.deepEqual(held.pointedByOpen, ['docs/plan/work/main-progress.md']);
    // 가리키는 진행 기록의 칸이 모두 닫히면 같은 판정 원문도 후보로 돌아온다.
    e.write('docs/plan/work/main-progress.md', '# 진행\n- [x] 바퀴 2 판정: docs/plan/work/round2-judge.md\n- [x] 바퀴 3 판정\n');
    e.commit();
    assert.deepEqual(finishedPaths(e.health()).toSorted(), ['docs/plan/work/main-progress.md', 'docs/plan/work/round2-judge.md', 'docs/plan/work/round3-judge.md']);
  });

  it('이름에 이어진 브랜치가 머지되지 않았으면 후보가 아니고 머지됐으면 후보다', () => {
    const e = makeEnv();
    e.write('docs/plan/work/feat-progress.md', '# 진행\n- [x] 끝\n');
    e.commit();
    git(e.repo, ['checkout', '-q', '-b', 'wt/feat']);
    e.write('x.txt', 'x');
    e.commit();
    git(e.repo, ['checkout', '-q', 'main']);
    const open = e.health();
    assert.equal(open.repos[0].workItems[0].branch.state, '머지 안 됨');
    assert.deepEqual(finishedPaths(open), []);
    git(e.repo, ['merge', '-q', 'wt/feat']);
    assert.deepEqual(finishedPaths(e.health()), ['docs/plan/work/feat-progress.md']);
  });

  it('결정 문서의 아직 안 정한 것 절에 줄이 남아 있으면 열린 칸이 없어도 후보가 아니다', () => {
    const e = makeEnv();
    e.write('docs/plan/work/a-progress.md', '# 진행\n결정 문서 `docs/plan/decision.md` 「이름」 행\n- [x] 끝\n');
    e.write('docs/plan/decision.md', '# 결정\n## 아직 안 정한 것\n- 이름: 정할 것\n');
    e.commit();
    const j = e.health();
    assert.deepEqual(finishedPaths(j), []);
    assert.match(j.repos[0].workItems[0].undecided, /1줄 남음/);
  });

  it('git 밖 임시 작업 폴더의 하위 폴더는 정본이 가리키지 않으면 후보에 오른다', () => {
    const e = makeEnv();
    e.write('.gitignore', '_temp/\n');
    e.write('docs/readme.md', '문서\n');
    e.commit();
    fs.mkdirSync(path.join(e.repo, 'docs', '_temp', 'old-job'), { recursive: true });
    fs.writeFileSync(path.join(e.repo, 'docs', '_temp', 'old-job', 'a.md'), 'x');
    const j = e.health();
    assert.deepEqual(finishedPaths(j), ['docs/_temp/old-job/']);
  });

  it('결정 문서와 기획서는 아무리 오래돼도 다 쓴 기록 후보나 멈춘 기록에 오르지 않는다', () => {
    const e = makeEnv();
    e.write('docs/plan/decision.md', '<!-- decision-doc -->\n# 결정\n- [ ] 남은 것\n');
    e.commit(true);
    const j = e.health();
    assert.deepEqual(finishedPaths(j), []);
    assert.deepEqual(stalledPaths(j), []);
  });
});

describe('멈춘 진행 기록', () => {
  it('열린 칸이 있고 기준일 넘게 안 바뀐 진행 기록은 잡힌다', () => {
    const e = makeEnv();
    e.write('docs/plan/work/a-progress.md', '# 진행\n- [ ] 할 일\n');
    e.commit(true);
    assert.deepEqual(stalledPaths(e.health()), ['docs/plan/work/a-progress.md']);
  });

  it('기다림 줄에 아직 안 온 날짜가 있으면 오래돼도 멈춘 기록으로 잡지 않는다', () => {
    const e = makeEnv();
    e.write('docs/plan/work/a-progress.md', '# 진행\n- [ ] 할 일\n기다림: 2099-01-01 출시 뒤 채점\n');
    e.commit(true);
    assert.deepEqual(stalledPaths(e.health()), []);
  });

  it('기다림 줄에 날짜가 없거나 지났으면 오래 안 바뀐 기록은 멈춘 기록으로 잡힌다', () => {
    const e = makeEnv();
    e.write('docs/plan/work/a-progress.md', '# 진행\n- [ ] 할 일\n기다림: 사용자 답\n');
    e.write('docs/plan/work/b-progress.md', '# 진행\n- [ ] 끝 보고. 기다림: 2020-01-02 출시 2주 뒤.\n');
    e.commit(true);
    assert.deepEqual(stalledPaths(e.health()).sort(), ['docs/plan/work/a-progress.md', 'docs/plan/work/b-progress.md']);
  });

  it('열린 칸이 없어도 정본이 가리켜 다 쓴 기록 후보가 못 된 오래된 진행 기록은 까닭과 함께 잡힌다', () => {
    const e = makeEnv();
    e.write('docs/plan/work/a-progress.md', '# 진행\n- [x] 끝\n');
    e.write('docs/plan/a.md', '진행은 `docs/plan/work/a-progress.md`\n');
    e.commit(true);
    const s = e.health().repos[0].stalled;
    assert.deepEqual(s.map((w) => w.path), ['docs/plan/work/a-progress.md']);
    assert.match(s[0].why, /정본이 가리킴/);
  });

  it('방금 바뀐 진행 기록은 열린 칸이 있어도 멈춘 기록이 아니다', () => {
    const e = makeEnv();
    e.write('docs/plan/work/a-progress.md', '# 진행\n- [ ] 할 일\n');
    e.commit();
    assert.deepEqual(stalledPaths(e.health()), []);
  });
});

describe('부푼 문서', () => {
  it('결정 문서 표시가 있고 인용 부호가 기준을 넘으면 잡히고 작은 결정 문서는 잡히지 않는다', () => {
    const e = makeEnv();
    e.write('docs/plan/big.md', `<!-- decision-doc -->\n# 결정\n${'「말」\n'.repeat(60)}`);
    e.write('docs/plan/small.md', '<!-- decision-doc -->\n# 결정\n「말」\n');
    e.commit();
    assert.deepEqual(e.health().repos[0].bloated.map((b) => b.path), ['docs/plan/big.md']);
  });

  it('근거 절이 문서의 큰 몫이고 천 자 넘는 표 행이 있으면 둘 다 이유로 찍힌다', () => {
    const e = makeEnv();
    const row = `| ${'가'.repeat(1100)} |\n`;
    e.write('CLAUDE.md', `# 규칙\n${'본문\n'.repeat(200)}## 근거\n${'근거 문장입니다.\n'.repeat(300)}${row}`);
    e.commit();
    const b = e.health().repos[0].bloated[0];
    assert.equal(b.path, 'CLAUDE.md');
    assert.ok(b.why.some((w) => w.startsWith('근거 절')), b.why.join());
    assert.ok(b.why.some((w) => w.includes('표 행')), b.why.join());
  });
});

describe('쌓인 백업', () => {
  it('이름의 숫자만 다른 백업이 둘 넘으면 가장 새것을 남기고 나머지를 후보로 내고, 하나뿐이면 내지 않는다', () => {
    // 백업을 만드는 곳이 지우는 때를 두지 않아 회고와 갱신마다 쌓였다.
    const e = makeEnv();
    e.write('docs/a.md', 'a\n');
    e.commit();
    const old = path.join(e.repo, 'sys-backup-retro-20260101-000000');
    const neu = path.join(e.repo, 'sys-backup-retro-20260102-000000');
    fs.mkdirSync(old); fs.mkdirSync(neu);
    fs.utimesSync(old, new Date('2026-01-01'), new Date('2026-01-01'));
    fs.writeFileSync(path.join(e.repo, 'one.json.bak-sync-20260101'), '{}');
    const [g, ...rest] = e.health().repos[0].backups;
    assert.equal(rest.length, 0);
    assert.equal(g.keep, 'sys-backup-retro-20260102-000000');
    assert.deepEqual(g.older, ['sys-backup-retro-20260101-000000']);
  });
});

describe('밀린 제안', () => {
  it('제안 목록에서 결과 줄과 묻기 줄이 없고 7일 넘은 열린 항목을 밀린 제안으로 세고 끊긴 경로로는 세지 않는다', () => {
    const e = makeEnv();
    e.write('docs/PROPOSALS.md', '## 제안\n\n### 오래된 것\n- 출처: 탐색 2020-01-01 `docs/nope.md`\n### 처리됨\n- 출처: 탐색 2020-01-01\n- 결과: 채택\n### 묻기\n- 묻기: 정책\n- 출처: 2020-01-01\n### 새것\n- 출처: 탐색 2999-01-01\n');
    e.commit();
    const r = e.health().repos[0];
    assert.deepEqual(r.staleProps.map((x) => x.title), ['오래된 것']);
    assert.deepEqual(r.broken, []);
  });
});

describe('고침 기록의 없는 파일', () => {
  const fixRow = (over) => {
    const v = { at: '2026-10-20T00:00:00.000Z', project: '', scope: '프로젝트', signal: '정정', label: '태그', where: 'docs/a.md#절', how: '문장', memo: 'm', root: '', ...over };
    return [v.at, v.project, v.scope, v.signal, v.label, v.where, v.how, '0', v.memo, v.root].join('\t');
  };

  it('뿌리와 고친 곳이 지금 없는 파일을 가리키는 줄을 파일별로 세고, 있는 파일, 파일이 아닌 값, 장치 없음 뿌리는 세지 않는다', () => {
    const e = makeEnv();
    e.write('docs/here.md', 'x\n');
    fs.mkdirSync(e.records, { recursive: true });
    fs.mkdirSync(path.join(e.claude, 'rules'), { recursive: true });
    fs.writeFileSync(path.join(e.claude, 'rules/kit.md'), 'x');
    const head = ['시각', '프로젝트', '범위', '신호', '이름표', '고친 곳', '방식', '기준점', '메모', '뿌리'].join('\t');
    const p = e.repo;
    fs.writeFileSync(path.join(e.records, 'fixes.tsv'), [
      head,
      fixRow({ project: p, where: 'docs/here.md#절' }),
      fixRow({ project: p, where: 'docs/gone.md#절' }),
      fixRow({ project: p, where: 'docs/gone.md 검증 5', root: 'docs/gone.md' }),
      fixRow({ project: p, where: '선택지 1#자리', root: '장치 없음: 갈래' }),
      fixRow({ project: p, where: 'rules/kit.md#절' }),
      fixRow({ project: p, where: '~/.claude/rules/kit.md#절', root: '~/.claude/rules/old.md' }),
    ].join('\n') + '\n');
    const before = fs.readFileSync(path.join(e.records, 'fixes.tsv'), 'utf8');
    const j = e.health();
    assert.deepEqual(j.staleFixes.files.map((x) => [x.file, x.roots, x.wheres]), [['docs/gone.md', 1, 2], ['~/.claude/rules/old.md', 1, 0]]);
    assert.equal(j.staleFixes.lines, 4);
    assert.equal(j.counts['고침 기록의 없는 파일'], 2);
    assert.equal(j.total, Object.values(j.counts).reduce((a, b) => a + b, 0) - 2, '줄일 수 없는 옛 기록은 합계에서 뺀다');
    assert.equal(fs.readFileSync(path.join(e.records, 'fixes.tsv'), 'utf8'), before, '기록은 고치지 않는다');
  });

  it('git 기록에서 옛 경로가 옮겨졌거나 지워진 것으로 나오면 없는 파일에서 빼고 옮겨진 것과 지운 것으로 따로 센다', async () => {
    const { staleFixTargets } = await import(new URL('../docHealth.js', import.meta.url).href);
    const f = (where, root = '') => ({ project: '/p', where, root });
    const table = { 'docs/old.md': { kind: 'moved', to: 'docs/new.md', hash: 'abc1234def' }, 'docs/dead.md': { kind: 'deleted', to: null, hash: 'fed4321abc' } };
    const r = staleFixTargets([f('docs/old.md#a'), f('docs/old.md#b', 'docs/old.md'), f('docs/dead.md#a'), f('docs/lost.md#a')], { claudeDir: '/nonexistent-claude', exists: () => false, moved: (file) => table[file] ?? null });
    assert.deepEqual(r.files.map((x) => x.file), ['docs/lost.md']);
    assert.equal(r.lines, 1);
    assert.deepEqual(r.moved.map((x) => [x.file, x.to, x.roots, x.wheres]), [['docs/old.md', 'docs/new.md', 1, 2]]);
    assert.equal(r.movedLines, 3);
    assert.deepEqual(r.gone.map((x) => [x.file, x.hash]), [['docs/dead.md', 'fed4321abc']]);
  });

  it('kitDir가 있으면 상대 경로와 설치 폴더 경로를 키트 원본에서도 찾는다', async () => {
    const { staleFixTargets } = await import(new URL('../docHealth.js', import.meta.url).href);
    const here = (p) => p === '/kit/subagent-system/rules/kit-x.md';
    const rows = [{ project: '/p', where: 'subagent-system/rules/kit-x.md#절', root: '' }, { project: '/p', where: '~/.claude/subagent-system/rules/kit-x.md#절', root: '' }];
    assert.equal(staleFixTargets(rows, { claudeDir: '/c', exists: here }).lines, 2);
    assert.equal(staleFixTargets(rows, { claudeDir: '/c', exists: here, kitDir: '/kit' }).lines, 0);
  });

  it('진행 기록과 임시 자리를 가리킨 줄은 지워도 숫자가 늘지 않게 없는 파일 셈에서 뺀다', async () => {
    const { staleFixTargets } = await import(new URL('../docHealth.js', import.meta.url).href);
    const rows = ['docs/plan/work/a.md#절', 'docs/x-progress.md#절', '_temp/m/a.html', 'docs/_temp/y.md', '/private/tmp/claude-501/p/s/scratchpad/b.md', 'docs/real.md#절'].map((where) => ({ project: '/p', where, root: '' }));
    const r = staleFixTargets(rows, { claudeDir: '/c', exists: () => false, tempDirs: ['_temp', 'docs/_temp'] });
    assert.deepEqual(r.files.map((x) => x.file), ['docs/real.md']);
  });

  it('고침 기록이 없으면 0이다', () => {
    const j = makeEnv().health();
    assert.deepEqual(j.staleFixes, { files: [], lines: 0, moved: [], movedLines: 0, gone: [], goneLines: 0 });
  });
});

describe('끊긴 경로', () => {
  it('정본 문서가 가리키는 파일이 없으면 잡히고 있는 파일이나 docs/를 뗀 경로는 잡히지 않는다', () => {
    const e = makeEnv();
    e.write('docs/a.md', '있음 `docs/b.md`, 줄임 `sub/c.md`, 없음 `docs/nope.md`\n');
    e.write('docs/b.md', 'b\n');
    e.write('docs/sub/c.md', 'c\n');
    e.commit();
    assert.deepEqual(e.health().repos[0].broken.map((b) => b.ref), ['docs/nope.md']);
  });

  it('자리표시자를 쓴 이름 꼴 예시와 홈 아래 점 폴더의 설정 경로는 끊긴 경로로 세지 않는다', () => {
    const e = makeEnv();
    e.write('docs/a.md', '꼴 `docs/decisions/NNNN-짧은-이름.md`, 설정 `~/.someapp/rules.json`, 없음 `docs/nope.md`\n');
    e.write('docs/decisions/0001-x.md', 'x\n');
    e.commit();
    assert.deepEqual(e.health().repos[0].broken.map((b) => b.ref), ['docs/nope.md']);
  });

  it('기준 폴더를 알 수 없는 경로(파일 이름만, 저장소 맨 위에 없는 폴더로 시작)는 끊긴 경로로 세지 않는다', () => {
    // 스킬 폴더 기준의 scripts/x.js나 이름만 적은 x.md는 어디서 찾을지 몰라 맞는지 가를 수 없다. 세면 오탐이 끊김의 대부분을 차지했다.
    const e = makeEnv();
    e.write('docs/a.md', '이름만 `nope.md`, 모르는 기준 `scripts/nope.js`, 맨 위 폴더 `docs/gone.md`\n');
    e.commit();
    assert.deepEqual(e.health().repos[0].broken.map((b) => b.ref), ['docs/gone.md']);
  });

  it('경로 뒤 「절」이 그 문서에 없으면 끊긴 절 참조로 잡고, 있거나 이름만 적은 문서면 잡지 않는다', () => {
    const e = makeEnv();
    e.write('docs/a.md', '`docs/b.md` 「있는 절」, `docs/b.md`의 「목록 머리」, `docs/b.md` 「옮긴 절」, `CLAUDE.md` 「없는 절」\n');
    e.write('docs/b.md', '# b\n## 있는 절\n- 목록 머리: 값\n');
    e.write('CLAUDE.md', '# c\n');
    e.commit();
    assert.deepEqual(e.health().repos[0].broken.map((b) => b.ref), ['docs/b.md 「옮긴 절」']);
  });

  it('같은 줄에 (만들 파일) 표시가 있는 계획 경로는 세지 않고, 표시 없는 옮겨진 파일 링크는 계속 잡는다', () => {
    const e = makeEnv();
    e.write('docs/a.md', [
      '계획 `docs/plan/new1.md`(만들 파일, 설명)',
      '계획 `docs/plan/new2.md`는 만들 파일이다',
      '옮겨진 `docs/plan/moved.md`',
      '표시가 다른 줄에 있음 `docs/plan/other.md`',
      '(만들 파일) 아닌 다른 줄',
    ].join('\n') + '\n');
    e.commit();
    assert.deepEqual(e.health().repos[0].broken.map((b) => b.ref), ['docs/plan/moved.md', 'docs/plan/other.md']);
  });

  it('git이 무시하는 경로는 끊긴 경로가 아니라 「git 밖을 가리킴」으로만 센다', () => {
    const e = makeEnv();
    e.write('.gitignore', 'scratch/\n');
    e.write('docs/a.md', '본 폴더 `docs/scratch/x.md`, 지워진 `docs/gone.md`\n');
    e.commit();
    const r = e.health().repos[0];
    assert.deepEqual(r.broken.map((b) => b.ref), ['docs/gone.md']);
    assert.ok(r.outside.some((o) => o.ref === 'docs/scratch/x.md'));
  });

  it('작업 기록이 가리키는 없는 경로는 끊긴 경로로 세지 않는다', () => {
    const e = makeEnv();
    e.write('docs/plan/work/a-progress.md', '`docs/nope.md`\n');
    e.commit();
    assert.deepEqual(e.health().repos[0].broken, []);
  });

  it('정본이 git이 무시하는 폴더 안 경로를 가리키면 그 줄이 잡힌다', () => {
    const e = makeEnv();
    e.write('.gitignore', 'scratch/\n');
    e.write('docs/a.md', '표는 `docs/scratch/audit/result.md`에 있다.\n');
    e.commit();
    const out = e.health().repos[0].outside;
    assert.equal(out.length, 1);
    assert.equal(out[0].ref, 'docs/scratch/audit/result.md');
  });

  it('저장소 맨 위 기준으로는 무시되는 자리여도 문서 폴더 기준으로 git이 보는 파일이 있으면 git 밖으로 세지 않는다', () => {
    const e = makeEnv();
    e.write('.gitignore', '/styles/\n');
    e.write('styles/other.txt', 'x\n');
    e.write('docs/part/C.md', '꼴은 `styles/README.md`\n');
    e.write('docs/part/styles/README.md', 'r\n');
    e.commit();
    assert.deepEqual(e.health().repos[0].outside, []);
  });

  it('첫 마디가 어느 기준 폴더에도 없는 상대 경로와 경로가 아닌 글은 모두 무시하는 저장소에서도 git 밖으로 세지 않는다', () => {
    const e = makeEnv();
    e.write('.gitignore', '/*\n!/docs/\n!/.gitignore\n');
    e.write('docs/a.md', '프로젝트의 `.claude/settings.json`, 고를 때 `A/B/C`, 스킬 폴더의 `scripts/run.js`\n');
    e.commit();
    assert.deepEqual(e.health().repos[0].outside, []);
  });

  it('git이 보는 파일만 가리키는 정본은 git 밖을 가리키는 줄에 잡히지 않는다', () => {
    const e = makeEnv();
    e.write('.gitignore', '_temp/\n');
    e.write('docs/a.md', '`docs/b.md`\n');
    e.write('docs/b.md', 'b\n');
    e.commit();
    assert.deepEqual(e.health().repos[0].outside, []);
  });
});

describe('재기만 하는 지표', () => {
  it('앞 회고 값보다 늘었으면 늘어난 지표로 잡히고 처음 보는 지표는 기록만 한다', () => {
    const e = makeEnv();
    e.write('docs/a.md', '1\n2\n3\n');
    e.commit();
    const first = e.health();
    assert.equal(first.rose.length, 0);
    assert.ok(first.seeded.length >= 1);
    const file = path.join(e.records, 'health-history.tsv');
    const key = first.seeded.find((s) => s.key.startsWith('문서 줄 수')).key;
    fs.writeFileSync(file, `시각\t종류\t키\t값\t메모\n2026-01-01T00:00:00Z\t지표\t${key}\t1\t\n`);
    const second = e.health();
    assert.deepEqual(second.rose.map((r) => [r.before, r.value]), [[1, 3]]);
  });

  it('줄어든 지표는 늘어난 지표에 잡히지 않는다', () => {
    const e = makeEnv();
    e.write('docs/a.md', '1\n');
    e.commit();
    const key = e.health().seeded.find((s) => s.key.startsWith('문서 줄 수')).key;
    fs.writeFileSync(path.join(e.records, 'health-history.tsv'), `시각\t종류\t키\t값\t메모\n2026-01-01T00:00:00Z\t지표\t${key}\t99\t\n`);
    assert.deepEqual(e.health().rose, []);
  });
});

describe('메모리 점검', () => {
  const setupMemory = () => {
    const e = makeEnv();
    e.write('docs/rule.md', '규칙\n');
    e.commit();
    const mem = path.join(e.root, 'memory');
    fs.mkdirSync(mem);
    const put = (f, t) => fs.writeFileSync(path.join(mem, f), t);
    return { e, mem, put };
  };
  const run = (e, mem) => e.health(['--memory', mem]).memories[0];

  it('메모리 파일의 끊긴 경로와 규칙 자리 표시 없는 파일과 목록 어긋남과 유효 기한 지남이 각각 잡힌다', () => {
    const { e, mem, put } = setupMemory();
    put('MEMORY.md', '- [좋음](good.md) 설명 (규칙은 docs/rule.md)\n- [없는 파일](gone.md) 설명\n');
    put('good.md', '본문 `docs/rule.md`\n');
    put('bad.md', '본문 `docs/missing.md`\n유효: 2020-01-01\n');
    const m = run(e, mem);
    assert.deepEqual(m.broken.map((b) => b.ref), ['docs/missing.md']);
    assert.deepEqual(m.noRuleMark, ['bad.md']);
    assert.deepEqual(m.orphanIndex, ['gone.md']);
    assert.deepEqual(m.unlisted, ['bad.md']);
    assert.deepEqual(m.expired.map((x) => x.file), ['bad.md']);
    assert.ok(m.index.lines >= 2 && m.index.bytes > 0);
  });

  it('본문의 「규칙은 고칠 수 있음」 같은 문장은 규칙 자리 표시로 세지 않고 경로나 백틱 파일 이름이 뒤따를 때만 센다', () => {
    const { e, mem, put } = setupMemory();
    put('MEMORY.md', '- [문장](prose.md) 설명\n- [경로](path.md) 설명\n- [백틱](tick.md) 설명\n');
    put('prose.md', '규칙은 고칠 수 있음\n');
    put('path.md', '(규칙은 docs/rule.md)\n');
    put('tick.md', '(규칙은 `RULE.md`)\n');
    assert.deepEqual(run(e, mem).noRuleMark, ['prose.md']);
  });

  it('문서 자리 없음 표시가 있는 파일은 규칙 자리 표시 없음에 잡히지 않는다', () => {
    const { e, mem, put } = setupMemory();
    put('MEMORY.md', '- [사실](fact.md) 설명\n');
    put('fact.md', '문서 자리 없음: 사실만 둠\n');
    assert.deepEqual(run(e, mem).noRuleMark, []);
  });

  it('가리키는 규칙 파일의 마지막 커밋이 메모리 수정 시각보다 새것이면 어긋남 의심으로 잡힌다', () => {
    const { e, mem, put } = setupMemory();
    put('MEMORY.md', '- [좋음](good.md) 설명\n');
    put('good.md', '경위\n(규칙은 `docs/rule.md`)\n');
    const old = new Date('2020-01-01');
    fs.utimesSync(path.join(mem, 'good.md'), old, old);
    const m = run(e, mem);
    assert.equal(m.mismatch.length, 1);
    assert.equal(m.mismatch[0].file, 'good.md');
    fs.utimesSync(path.join(mem, 'good.md'), new Date(), new Date());
    assert.deepEqual(run(e, mem).mismatch, []);
  });

  it('앞 회고 경계 뒤에 커밋된 규칙만 어긋남 의심으로 잡는다', () => {
    // 앞 회고가 이미 읽고 판정한 어긋남을 회고마다 다시 내지 않으려는 것이다.
    const { e, mem, put } = setupMemory();
    put('MEMORY.md', '- [좋음](good.md) 설명\n');
    put('good.md', '경위\n(규칙은 `docs/rule.md`)\n');
    const old = new Date('2020-01-01');
    fs.utimesSync(path.join(mem, 'good.md'), old, old);
    fs.mkdirSync(e.records, { recursive: true });
    fs.writeFileSync(path.join(e.records, 'health-history.tsv'), `시각\t종류\t키\t값\t메모\n${new Date(Date.now() + 60000).toISOString()}\t합계\t-\t5\t\n`);
    assert.deepEqual(run(e, mem).mismatch, []);
  });
});

describe('합계 한 줄', () => {
  it('텍스트 출력 끝에 항목별 수와 합계가 한 줄로 나온다', () => {
    const e = makeEnv();
    e.write('docs/plan/work/a-progress.md', '# 진행\n- [x] 끝\n');
    e.commit();
    const r = spawnSync('node', [METRICS, 'health', '--repo', e.repo], { encoding: 'utf8', env: { ...process.env, HOME: e.root, CLAUDE_CONFIG_DIR: e.claude, SUBAGENT_RECORDS_DIR: e.records } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout.trim().split('\n').at(-1), /^합계 1건: 다 쓴 기록 후보 1,/);
  });
});

describe('문서 속 낱말 읽기', () => {
  it('백틱 안 경로와 줄 번호 꼬리를 읽고 주소와 선택지 낱말은 경로로 읽지 않는다', () => {
    assert.deepEqual(pathTokens('`docs/a.md#절` 과 https://x.com/a/b 와 있음/없음'), ['docs/a.md']);
    // https://를 뗀 웹 주소는 백틱 안이든 밖이든 경로로 보지 않는다
    assert.deepEqual(pathTokens('저장소(github.com/me/conf), x.com/a/status/1, `www.example.org/a/b.md`, `docs/x.com.md`'), ['docs/x.com.md']);
    assert.deepEqual(pathTokens('`docs/web/site.md` 와 scripts/tools/a.js'), ['docs/web/site.md', 'scripts/tools/a.js']);
  });

  it('아직 안 정한 것 절은 없음 한 줄이면 빈 것으로 읽는다', () => {
    assert.equal(undecidedState('# 결정\n## 아직 안 정한 것\n없음\n').empty, true);
    assert.equal(undecidedState('# 결정\n## 아직 안 정한 것\n- a\n').empty, false);
    assert.equal(undecidedState('# 결정\n').found, false);
    assert.equal(sections('# a\n## b\nx\n').length, 2);
  });
});

describe('회고 합계 문턱', () => {
  const prior = (...v) => v.map((value, i) => ({ at: String(i), value }));

  it('앞 기록이 둘 안 되면 합계가 늘어도 통과한다', () => {
    assert.equal(totalGate(50, prior(10), '').ok, true);
    assert.equal(totalGate(50, [], '').ok, true);
  });

  it('앞 두 값보다 줄지 않았는데 공통 뿌리 문장이 없으면 거절한다', () => {
    const g = totalGate(10, prior(8, 10), '');
    assert.equal(g.ok, false);
    assert.match(g.reason, /--root/);
  });

  it('줄지 않았어도 공통 뿌리 문장이 있으면 통과하고 앞 값 하나라도 넘게 줄었으면 문장 없이 통과한다', () => {
    assert.equal(totalGate(10, prior(8, 10), '같은 뿌리').ok, true);
    assert.equal(totalGate(7, prior(8, 10), '').ok, true);
  });

  describe('subagent-retro.js --mark --health 실행', () => {
    const setup = () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-health-mark-'));
      roots.push(dir);
      fs.writeFileSync(path.join(dir, 'subagent-usage.tsv'), '2026-10-12\t/p\tsonnet-low\t번역\t1\t2\t3\tok\ta0 줄\n');
      fs.writeFileSync(path.join(dir, 'msgs.tsv'), '# 사용 줄\t1\n# 추출 시각\t2026-10-13T00:00:00.000Z\n');
      const env = { ...process.env, SUBAGENT_RECORDS_DIR: dir, SUBAGENT_GUIDE_FILE: path.join(dir, 'no-guide.md'), SUBAGENT_CONFIG_FILE: path.join(dir, 'no-config.json'), CLAUDE_CONFIG_DIR: path.join(dir, 'claude') };
      // 회고마다 사용 기록에 줄이 늘고 메시지 파일의 사용 줄 수가 그 뒤를 따라야 앞 회고의 경계 줄과 겹치지 않는다.
      let n = 1;
      const mark = (extra) => {
        const usage = path.join(dir, 'subagent-usage.tsv');
        const have = fs.readFileSync(usage, 'utf8').split('\n').filter(Boolean).length;
        fs.appendFileSync(usage, `2026-10-12\t/p\tsonnet-low\t번역\t1\t2\t3\tok\tb${n++} 줄\n`);
        fs.writeFileSync(path.join(dir, 'msgs.tsv'), `# 사용 줄\t${have + 1}\n# 추출 시각\t2026-10-13T00:00:00.000Z\n`);
        return spawnSync(process.execPath, [RETRO, '--mark', '메모', '--messages', path.join(dir, 'msgs.tsv'), '--changed', '1', ...extra], { env, encoding: 'utf8' });
      };
      const hist = () => fs.readFileSync(path.join(dir, 'health-history.tsv'), 'utf8').trim().split('\n').slice(1).map((l) => l.split('\t'));
      return { dir, mark, hist };
    };

    it('앞 두 회고보다 합계가 줄지 않으면 종료 코드 1로 거절하고 사용 기록에 쓰지 않으며 공통 뿌리 문장을 주면 통과한다', () => {
      const s = setup();
      assert.equal(s.mark(['--health', '10']).status, 0);
      assert.equal(s.mark(['--health', '10']).status, 0);
      const refused = s.mark(['--health', '10']);
      assert.equal(refused.status, 1);
      assert.match(refused.stderr, /--root/);
      // 거절된 회고는 경계 줄을 쓰지 않는다(시험이 덧붙인 일반 줄만 늘어난다).
      assert.equal(fs.readFileSync(path.join(s.dir, 'subagent-usage.tsv'), 'utf8').split('\n').filter((l) => l.startsWith('회고')).length, 2);
      const ok = s.mark(['--health', '10', '--root', '같은 뿌리']);
      assert.equal(ok.status, 0, ok.stderr);
      assert.deepEqual(s.hist().map((c) => [c[1], c[3], c[4]]).at(-1), ['합계', '10', '같은 뿌리']);
    });

    it('합계가 앞 값보다 줄면 공통 뿌리 문장 없이 통과하고 --health를 안 주면 기록을 만들지 않는다', () => {
      const s = setup();
      s.mark(['--health', '10']);
      s.mark(['--health', '12']);
      assert.equal(s.mark(['--health', '9']).status, 0);
      const t = setup();
      assert.equal(t.mark([]).status, 0);
      assert.equal(fs.existsSync(path.join(t.dir, 'health-history.tsv')), false);
    });

    it('--health가 숫자가 아니면 거절한다', () => {
      assert.equal(setup().mark(['--health', 'x']).status, 1);
    });
  });
});

describe('점검의 헛후보 줄이기', () => {
  it('진행 기록이 결정 문서의 한 행만 가리키면 그 행과 상관없는 미정 줄은 기록을 막지 않는다', () => {
    const e = makeEnv();
    e.write('docs/plan/work/a-progress.md', '# 진행\n결정 문서 `docs/plan/decision.md` 「가격」 행\n- [x] 끝\n');
    e.write('docs/plan/decision.md', '# 결정\n## 아직 안 정한 것\n- 알림 소리(대표 구상): 나중에\n');
    e.commit();
    const j = e.health();
    assert.deepEqual(finishedPaths(j), ['docs/plan/work/a-progress.md']);
    assert.equal(j.repos[0].workItems[0].blockedByUndecided, false);
  });

  it('다 쓴 기록 후보 줄에 그 기록 이름을 가리키는 코드 파일의 줄 수를 함께 찍는다', () => {
    const e = makeEnv();
    e.write('docs/plan/work/sample-task.md', '# 진행\n- [x] 끝\n');
    e.write('src/a.ts', '// 작업 문서 sample-task 참고\nconst x = 1;\n// sample-task 두 번째\n');
    e.write('src/b.ts', 'const y = 2;\n');
    e.commit();
    const j = e.health();
    assert.deepEqual(finishedPaths(j), ['docs/plan/work/sample-task.md']);
    assert.equal(j.repos[0].finished[0].codeRefs, 2);
  });

  it('기다림 줄이 있는 작업 기록은 열린 칸이 없어도 다 쓴 기록 후보에 오르지 않는다', () => {
    const e = makeEnv();
    e.write('docs/plan/work/w-progress.md', '# 진행\n기다림: 대표 답\n- [x] 끝\n');
    e.commit();
    assert.deepEqual(finishedPaths(e.health()), []);
  });

  it('프로젝트 설정의 작업 문서 자리에서 work-doc 표시가 있는 문서를 작업 기록으로 본다', () => {
    const e = makeEnv();
    e.write('.claude/work-docs.json', '{"workDir":"docs/plan"}');
    e.write('docs/plan/job.md', '# job\n<!-- work-doc -->\n- [x] 끝\n');
    e.write('docs/plan/PLAN.md', '# 기획\n- [ ] 열린 칸\n');
    e.commit();
    const j = e.health();
    assert.deepEqual(j.repos[0].workItems.map((w) => w.path), ['docs/plan/job.md']);
    assert.deepEqual(finishedPaths(j), ['docs/plan/job.md']);
  });

  it('설정이 없으면 plan/work 밖의 work-doc 표시 문서를 작업 기록으로 보지 않는다', () => {
    const e = makeEnv();
    e.write('docs/plan/job.md', '# job\n<!-- work-doc -->\n- [x] 끝\n');
    e.commit();
    assert.deepEqual(e.health().repos[0].workItems, []);
  });

  it('위키 링크 꼴로 작업 기록을 가리키는 정본 줄도 가리킴으로 센다', () => {
    const e = makeEnv();
    e.write('docs/plan/work/audit-progress.md', '# 진행\n- [x] 끝\n');
    e.write('docs/a.md', '결과는 [[plan/work/audit-progress]] 에 있다\n');
    e.commit();
    const j = e.health();
    assert.equal(j.repos[0].workItems[0].refs, 1);
    assert.deepEqual(finishedPaths(j), []);
  });

  it('캐시와 임시 출력 폴더를 설명하는 줄은 git 밖 가리킴으로 세지 않고 다른 git 밖 경로는 센다', () => {
    const e = makeEnv();
    e.write('.gitignore', '_temp/\n.cache/\ndocs/scratch/\n');
    e.write('docs/a.md', '캐시 `.cache/x/a.json`, 임시 `docs/_temp/y/z.md`, 산출 `docs/scratch/report.md`\n');
    e.commit();
    for (const d of ['.cache/x', 'docs/_temp/y', 'docs/scratch']) fs.mkdirSync(path.join(e.repo, d), { recursive: true });
    const refs = e.health().repos[0].outside.map((o) => o.ref);
    assert.deepEqual(refs, ['docs/scratch/report.md']);
  });

  it('메모리 어긋남 의심은 가리킨 절이 메모리보다 새로 고쳐졌을 때만 잡고 다른 절의 고침은 잡지 않는다', () => {
    const e = makeEnv();
    e.write('docs/rule.md', '# 규칙\n## 가\n가 본문\n## 나\n나 본문\n');
    e.commit(true);
    e.write('docs/rule.md', '# 규칙\n## 가\n가 본문 고침\n## 나\n나 본문\n');
    e.commit();
    const mem = path.join(e.root, 'memory');
    fs.mkdirSync(mem);
    fs.writeFileSync(path.join(mem, 'MEMORY.md'), '- [나](b.md) 설명\n- [가](a.md) 설명\n');
    fs.writeFileSync(path.join(mem, 'a.md'), '규칙은 `docs/rule.md` 「가」에 있다\n');
    fs.writeFileSync(path.join(mem, 'b.md'), '규칙은 `docs/rule.md` 「나」에 있다\n');
    const old = new Date('2021-01-01');
    for (const f of ['a.md', 'b.md']) fs.utimesSync(path.join(mem, f), old, old);
    const m = e.health(['--memory', mem]).memories[0];
    assert.deepEqual(m.mismatch.map((x) => x.file), ['a.md']);
  });

  it('절 번호(§N)로 가리킨 규칙도 그 번호 절이 고쳐졌을 때만 어긋남 의심으로 잡는다', () => {
    const e = makeEnv();
    e.write('docs/rule.md', '# 규칙\n## 1. 가\n가 본문\n## 2. 나\n나 본문\n');
    e.commit(true);
    e.write('docs/rule.md', '# 규칙\n## 1. 가\n가 본문 고침\n## 2. 나\n나 본문\n');
    e.commit();
    const mem = path.join(e.root, 'memory');
    fs.mkdirSync(mem);
    fs.writeFileSync(path.join(mem, 'MEMORY.md'), '- [일](a.md) 설명\n- [이](b.md) 설명\n');
    fs.writeFileSync(path.join(mem, 'a.md'), '규칙은 `docs/rule.md` §1에 있다\n');
    fs.writeFileSync(path.join(mem, 'b.md'), '규칙은 `docs/rule.md` §2에 있다\n');
    const old = new Date('2021-01-01');
    for (const f of ['a.md', 'b.md']) fs.utimesSync(path.join(mem, f), old, old);
    assert.deepEqual(e.health(['--memory', mem]).memories[0].mismatch.map((x) => x.file), ['a.md']);
  });
});

// 점검마다 되풀이되던 헛잡음 꼴과, 같은 셈이 계속 잡아야 하는 진짜 꼴을 함께 둔다.
function plainRepo(files) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'doc-health-noise-')));
  roots.push(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  for (const [f, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), t); }
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'x']);
  return repo;
}
const brokenOf = (repo) => analyzeRepo(repo).broken.map((b) => `${b.doc}:${b.line} ${b.ref}`).sort();

describe('문서 상태 점검의 헛잡음과 진짜', () => {
  it('결정 문서 표지는 줄에 표지만 있을 때만 받고 본문이 표지를 말한 문서와 변경 기록은 부푼 문서 대상이 아니다', () => {
    const big = '가'.repeat(30000);
    const repo = plainRepo({
      'docs/plan/real.md': `<!-- decision-doc -->\n# 결정\n${big}\n`,
      'docs/TEST_SCENARIOS.md': `# 시나리오\n- 훅은 \`<!-- decision-doc -->\` 표시가 든 결정 문서를 본다\n${big}\n`,
      'CHANGES.md': `# 변경\n- 큰 결정 문서(머리 \`<!-- decision-doc -->\`)의 행\n${big}\n`,
    });
    assert.deepEqual(analyzeRepo(repo).bloated.map((b) => b.path), ['docs/plan/real.md']);
  });

  it('시험 참조 파일::이름은 파일과 이름이 있으면 지나가고 이름이 그 파일에 없을 때만 끊긴 경로로 잡는다', () => {
    const repo = plainRepo({
      'tests/test_sample.py': 'def test_the_row_shows_the_total():\n    pass\ndef test_한글_이름도_찾는다():\n    pass\n',
      'tests/NUMBERS.md': [
        '| \`tests/test_sample.py::test_the_row_shows_the_total\` |',
        '| \`tests/test_sample.py::test_한글_이름도_찾는다\` |',
        '| \`tests/test_sample.py::test_the_header_has_the_title\` |',
      ].join('\n') + '\n',
    });
    assert.deepEqual(brokenOf(repo), ['tests/NUMBERS.md:3 tests/test_sample.py::test_the_header_has_the_title']);
  });

  it('코드가 만드는 자리, 실행 기록, 있으면을 묻는 줄, 만들 경로는 끊긴 경로가 아니고 그 밖의 없는 파일은 끊긴 경로다', () => {
    const repo = plainRepo({
      'tools/export.cjs': "fs.writeFileSync(path.join(out, 'bundles', 'omitted.json'), '');\n",
      'bundles/a.md': 'x\n',
      'docs/guide.md': [
        '뺀 묶음은 \`bundles/omitted.json\`에 남긴다.',
        '못 그린 까닭은 \`docs/records/render.log\`에 남는다.',
        '이름이 \`docs/commands/retro.md\`, 켜진 플러그인에 이미 있으면 다른 이름을 고른다.',
        '\`docs/items/sample.md\`를 만든다.',
        '없는 문서 \`docs/missing-doc.md\`',
        '없는 묶음 \`bundles/gone.md\`',
      ].join('\n') + '\n',
    });
    assert.deepEqual(brokenOf(repo), ['docs/guide.md:5 docs/missing-doc.md', 'docs/guide.md:6 bundles/gone.md']);
  });

  it('줄임표로 줄인 절 이름은 조각이 모두 있으면 있는 절이고 없는 절 이름은 계속 잡힌다', () => {
    const repo = plainRepo({
      'docs/PROPOSALS.md': '# 제안\n### 문서 구조: /home/u/proj/docs/sample\n',
      'docs/plan/a.md': '안은 \`docs/PROPOSALS.md\` 「문서 구조: …/docs/sample」 항목.\n그리고 \`docs/PROPOSALS.md\` 「자체 발전 확인」.\n',
    });
    assert.deepEqual(brokenOf(repo), ['docs/plan/a.md:2 docs/PROPOSALS.md 「자체 발전 확인」']);
  });

  it('로컬 설정 파일과 실행 상태 폴더를 설명하는 줄은 git 밖 가리킴이 아니고 git이 무시하는 다른 파일은 계속 잡힌다', () => {
    const repo = plainRepo({
      '.gitignore': '.claude/settings.local.json\nlogs/\nsecret/\n',
      '.claude/settings.json': '{}\n',
      'logs/.keep': '',
      'secret/.keep': '',
      'docs/a.md': '읽는 순서는 \`.claude/settings.local.json\`, 상태는 \`logs/bot.status.json\`, 정본은 \`secret/rules.md\`\n',
    });
    fs.writeFileSync(path.join(repo, 'logs', 'bot.status.json'), '{}');
    fs.writeFileSync(path.join(repo, 'secret', 'rules.md'), 'x');
    fs.writeFileSync(path.join(repo, '.claude', 'settings.local.json'), '{}');
    assert.deepEqual(analyzeRepo(repo).outside.map((o) => o.ref), ['secret/rules.md']);
  });

  it('늘어난 지표는 이번 값을 다시 기록할 몫으로 돌려 다음 점검은 이번 값과 견주고 워크트리 경로 지표는 견주지도 기록하지도 않는다', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-health-hist-'));
    roots.push(dir);
    const hist = path.join(dir, 'h.tsv');
    appendHistory(hist, [['t0', '지표', '문서 줄 수 /p', 100, ''], ['t0', '지표', '문서 줄 수 /p/.claude/worktrees/x', 5, '']]);
    assert.ok(!fs.readFileSync(hist, 'utf8').includes('worktrees'));
    const first = compareMetrics({ '문서 줄 수 /p': 150, '문서 줄 수 /p/.claude/worktrees/y': 9 }, hist);
    assert.deepEqual(first.rose.map((r) => r.key), ['문서 줄 수 /p']);
    assert.deepEqual(first.fresh, [{ key: '문서 줄 수 /p', value: 150, again: true }]);
    appendHistory(hist, first.fresh.map((f) => ['t1', '지표', f.key, f.value, '']));
    assert.deepEqual(compareMetrics({ '문서 줄 수 /p': 150 }, hist).rose, []);
  });
});

describe('기다림 줄과 코드가 만드는 경로', () => {
  const now = Date.parse('2026-12-13T00:00:00Z');
  it('기다림은 줄 머리가 아니어도 굵은 글씨, 표, 인용, 앞 낱말 뒤에서 읽는다', () => {
    for (const l of ['**기다림**: 대표 답', '확정 기다림: 묶음', '| 기다림: x |', '> 기다림: x', '- [ ] 남은 칸 기다림: x']) assert.equal(waitingState(l, now), 'open', l);
    assert.equal(waitingState('기다는 중', now), false);
  });
  it('연도 없는 날짜가 지금 달보다 여섯 달 넘게 앞이면 내년으로 읽는다', () => {
    assert.equal(waitingState('기다림: 1-5 운영 반영', now), 'dated');
    assert.equal(waitingState('기다림: 12-1 운영 반영', now), 'open');
  });
  it('~/ 경로는 홈에서 따라가 코드의 ~ 글자로 맞추지 않는다', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-tilde-'));
    fs.writeFileSync(path.join(repo, 'a.js'), "const h = p.replace('~', home);\n");
    assert.equal(producedByCode(repo, '~/.claude/docs/NOPE_xyz.md'), false);
  });
});
