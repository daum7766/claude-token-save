import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'state-check.js');
const roots = [];
after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

const GIT_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
const git = (cwd, args) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env: GIT_ENV });

function makeRepo(files) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'state-check-')));
  roots.push(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };
  for (const [f, t] of Object.entries(files)) write(f, t);
  const commit = () => { git(repo, ['add', '-A']); git(repo, ['commit', '-q', '-m', 'x']); return git(repo, ['rev-parse', 'HEAD']).stdout.trim(); };
  return { repo, write, commit };
}

const run = (args) => spawnSync('node', [SCRIPT, ...args], { encoding: 'utf8', env: GIT_ENV });
const json = (repo, extra = []) => {
  const r = run(['--repo', repo, '--json', ...extra]);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};

const CODE = {
  'src/a.ts': [
    '// 결정 메모 2026-11-28',
    'const s = "// 2026-11-28";',
    "const u = 'https://example.com/2026-11-28';",
    'const t = `줄 // 2026-11-29',
    '2026-11-30 템플릿 안`;',
    '/* 블록',
    '   2026-01-02 안 */',
    'const keep = 1; // 끝 주석 (2026-02-03)',
    'const re = /https?:\\/\\/x/; // 날짜 없음',
    '// 정의: db/2026-05-30-sample.sql',
    '// 예: "last": "2026-04-22", 시각 2026-04-22T14:02:00Z',
  ].join('\n'),
  'src/b.py': ['# 2026-11-28 메모', 'x = "# 2026-11-28"', 'y = 1  # 2026-02-03'].join('\n'),
  'src/style.css': '/* 2026-03-04 */\n.a { background: url(//cdn/2026-03-05.png); }\n',
  'db/migrations/001_init.sql': '-- 2026-11-28 적용\nselect 1;\n',
  'src/fixtures/data.ts': '// 2026-01-01 시험 자료\n',
  'node_modules/dep/index.js': '// 2026-01-01\n',
  'src/a.test.ts': [
    "describe('묶음 2026-11-28 판', () => {",
    "  it('보낸다 (A72)', () => {})",
    '  test("둘 다 (B3, C7)", () => {})',
    "  it('평범한 이름', () => {})",
    "  it('함수(foo) 호출', () => {})",
    "  it('소문자 (a1)', () => {})",
    "  it('섞인 번호 (A33, 상태 표)', () => {})",
    "  it('범위 (C1~C3)', () => {})",
    "  it('B1 앞에 붙은 번호', () => {})",
    "  it('HTTP2 연결과 (v2 응답)', () => {})",
    "  it('login-fix.S13 점으로 이은 번호', () => {})",
    "  it('next.js 설정을 읽는다', () => {})",
    "  const x = '(A72) 2026-11-28'",
    '})',
  ].join('\n'),
  'src/util.ts': "it('(A72) 시험 파일이 아니라 세지 않는다', () => {})\n",
  'package.json': JSON.stringify({ scripts: { build: 'x', test: 'y' } }),
  'README.md': '# 문서\n',
};

describe('상태 점검 스크립트', () => {
  it('주석 줄에 든 날짜만 세고 문자열과 템플릿 글과 시험 자료와 node_modules, 파일 이름과 시각과 따옴표 안 값의 날짜는 세지 않는다', () => {
    const { repo, commit } = makeRepo(CODE);
    commit();
    const r = json(repo);
    assert.deepEqual(r.dateComments.top.sort(), ['src/a.ts:1', 'src/a.ts:7', 'src/a.ts:8', 'src/b.py:1', 'src/b.py:3', 'src/style.css:1']);
    assert.equal(r.counts.dateComments, 6);
  });

  it('migrations 폴더의 날짜 주석은 합계에 넣지 않고 참고 건수로만 낸다', () => {
    const { repo, commit } = makeRepo(CODE);
    commit();
    const r = json(repo);
    assert.equal(r.dateComments.migrations.count, 1);
    assert.deepEqual(r.dateComments.migrations.top, ['db/migrations/001_init.sql:1']);
    assert.ok(!r.dateComments.top.some((p) => p.includes('migrations')));
  });

  it('시험 이름의 작업 번호와 날짜만 세고 시험 파일이 아닌 곳과 이름 밖 문자열은 세지 않는다', () => {
    const { repo, commit } = makeRepo(CODE);
    commit();
    const r = json(repo);
    assert.deepEqual(r.testNames.top, ['src/a.test.ts:1', 'src/a.test.ts:2', 'src/a.test.ts:3', 'src/a.test.ts:7', 'src/a.test.ts:8', 'src/a.test.ts:9', 'src/a.test.ts:11']);
    assert.equal(r.counts.testNames, 7);
  });

  it('문서가 적은 없는 폴더와 없는 파일과 package.json에 없는 npm 명령만 세고 자리표시와 주소와 글롭은 세지 않는다', () => {
    const { repo, commit } = makeRepo({
      ...CODE,
      'src/real/x.ts': 'export {};\n',
      'docs/guide.md': [
        '# 안내',
        '있는 경로 `src/real/` 와 `src/real/x.ts`',
        '없는 폴더 `src/gone/`',
        '없는 파일 `docs/missing-doc.md`',
        '없는 명령 `npm run nope` 있는 명령 `npm run build`',
        '자리표시 `src/<이름>/x.ts` 글롭 `src/*/x.ts` 홈 `~/a/b/` 주소 `https://example.com/a/b`',
        '명령 자리표시 `npm run <이름>`',
        '계획 `src/later/`(만들 폴더)',
        '```',
        'npm run fenced-nope',
        '```',
      ].join('\n'),
    });
    commit();
    const r = json(repo);
    const refs = r.brokenRefs.all.map((b) => `${b.at} ${b.ref}`).sort();
    assert.deepEqual(refs, [
      'docs/guide.md:10 npm run fenced-nope',
      'docs/guide.md:3 src/gone/',
      'docs/guide.md:4 docs/missing-doc.md',
      'docs/guide.md:5 npm run nope',
    ].sort());
    assert.deepEqual(r.brokenRefs.byKind, { 경로: 2, 명령: 2, 코드: 0 });
  });

  it('--since에 커밋을 주면 그 뒤 바뀐 마크다운 문서와 바뀐 줄 수를 낸다', () => {
    const { repo, write, commit } = makeRepo({ ...CODE, 'docs/a.md': '하나\n', 'docs/b.md': '둘\n' });
    const first = commit();
    write('docs/a.md', '하나\n셋\n넷\n');
    write('src/other.ts', 'export {};\n');
    commit();
    const r = json(repo, ['--since', first]);
    assert.deepEqual(r.changedDocs.files.map((f) => [f.file, f.added, f.removed]), [['docs/a.md', 2, 0]]);
  });

  it('--since에 날짜를 주면 그 날 앞 마지막 커밋 이후 바뀐 문서를 내고 미래 날짜면 비어 있다', () => {
    const { repo, write, commit } = makeRepo({ ...CODE, 'docs/a.md': '하나\n' });
    commit();
    write('docs/a.md', '하나\n둘\n');
    commit();
    assert.equal(json(repo, ['--since', '2000-01-01']).changedDocs.files.length, 2);
    const tomorrow = new Date(Date.now() + 2 * 86400000);
    const future = json(repo, ['--since', `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, '0')}-${String(tomorrow.getDate()).padStart(2, '0')}`]);
    assert.equal(future.changedDocs.files.length, 0);
  });

  it('--since가 없으면 첫 점검이라 대상 없음으로 낸다', () => {
    const { repo, commit } = makeRepo(CODE);
    commit();
    const r = json(repo);
    assert.equal(r.changedDocs.note, '첫 점검이라 대상 없음');
    assert.deepEqual(r.changedDocs.files, []);
    assert.match(run(['--repo', repo]).stdout, /첫 점검이라 대상 없음/);
  });

  it('--out이 있으면 json 파일을 쓰고 표 출력에도 네 항목이 나오며 종료 값은 0이다', () => {
    const { repo, commit } = makeRepo(CODE);
    commit();
    const out = path.join(repo, '..', `state-out-${process.pid}`, 'nested', 'state.json');
    roots.push(path.dirname(path.dirname(out)));
    const r = run(['--repo', repo, '--out', out]);
    assert.equal(r.status, 0, r.stderr);
    for (const head of ['1. 날짜가 든 주석', '2. 작업 번호나 날짜가 든 시험 이름', '3. 문서가 가리키는 곳이 없음', '4. 바뀐 문서']) assert.ok(r.stdout.includes(head), head);
    const saved = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.equal(saved.counts.dateComments, 6);
    assert.equal(saved.dateComments.all.length, 6);
    assert.equal(saved.testNames.all.length, saved.counts.testNames);
  });

  it('센 것이 많아도 종료 값은 0이고 --help도 0이며 --repo가 없거나 저장소가 아니면 2다', () => {
    const { repo, commit } = makeRepo(CODE);
    commit();
    assert.equal(run(['--repo', repo]).status, 0);
    assert.equal(run(['--help']).status, 0);
    assert.equal(run([]).status, 2);
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'state-plain-'));
    roots.push(plain);
    assert.equal(run(['--repo', plain]).status, 2);
  });
});

import { hasHistoryDate, countTestNames, countCodeDocRefs, listFiles as scListFiles } from '../state-check.js';

describe('상태 점검의 헛잡음과 진짜', () => {
  it('경로, 확장자 앞, 요일과 시각, 바꾸기 보기, 고정 시계, 견본 값의 날짜는 이력이 아니고 출처와 리뷰 날짜는 이력이다', () => {
    for (const s of [' 주소(/list.json, /2026-12-04/sample.json)에서', ' 2026-12-04 -> 12월 4일', ' 보기 값은 견본 자료(2026-12-04)에서 가져온다', ' 캡처 시계가 2024-05-15로 고정돼 있어', ' 파일 이름의 날짜(2026-12-06.json)', ' 목록 시각(2026-05-28 00:00:00.0 꼴)']) assert.equal(hasHistoryDate(s), false, s);
    for (const s of [' 목록 카드 이름(대표 2026-12-09 「요약」)', ' 견주기만 된다(최종 코드 리뷰 2026-12-07).', ' 세 작업이 한 장에 섞여 보기 힘들었다(2026-12-05 대표).', ' 지금은 약 1%이고, 목록 줄이 잘리던 2026-10-01에는 약 10%였습니다.']) assert.equal(hasHistoryDate(s), true, s);
  });

  it('시험 파일의 날짜 주석은 이력 낱말이나 지난 일 문장, 기간과 함께일 때만 이력이다', () => {
    for (const s of [' 이름 바꿈(2026-07-01): 옛 이름은 새 이름과 다른 이름', ' 2026-11-26(목)은 쉬는 날', ' 첫째 갈래는 2026-03-01 둘째 갈래로 바뀌어']) assert.equal(hasHistoryDate(s, { testFile: true }), false, s);
    for (const s of [' 시험 서버 실측(2026-12-02): 목록 조회가', ' 기본값은 2026-12-11 결정으로 남는다', ' 끝 알림을 35분 넘게 놓쳤다(2026-12-05).', ' 2026-12-03~05: haiku 정의를 통째로 건너뛰었다', ' 2026-11-08 오탐 두 건: 금지 문장 속 명령 이름']) assert.equal(hasHistoryDate(s, { testFile: true }), true, s);
  });

  it('저장소 R2와 분기 Q1 같은 이름은 작업 번호가 아니고 작업 이름에 이은 R2와 이름 앞 번호는 작업 번호다', () => {
    const { repo, commit } = makeRepo({
      'src/a.test.js': [
        "it('R2 저장소에서 파일을 읽는다', () => {});",
        "it('번호 표기는 유지된다 (Q1, Q2)', () => {});",
        "it('delete가 throw하면 미포함(2-phase)', () => {});",
        "it('sample-task.R2 문서의 표와 파일이 같다', () => {});",
        "it('U3-9 결정어를 찾는다', () => {});",
      ].join('\n') + '\n',
    });
    commit();
    assert.deepEqual(countTestNames(repo, scListFiles(repo)), ['src/a.test.js:4', 'src/a.test.js:5']);
  });

  it('npm 명령은 조사와 이름표 쌍점과 코드 칸의 # 설명 글을 이름으로 읽지 않고 없는 명령은 계속 잡는다', () => {
    const { repo, commit } = makeRepo({
      'package.json': JSON.stringify({ scripts: { dev: 'x', build: 'y' } }),
      'docs/a.md': ['```bash', 'npm run build  # 개발용 npm run dev는 따로 연다', 'npm run build:', 'npm run gone', '```', '설명 `npm run dev는`'].join('\n') + '\n',
    });
    commit();
    assert.deepEqual(json(repo).brokenRefs.all.map((b) => `${b.at} ${b.ref}`), ['docs/a.md:4 npm run gone']);
  });

  it('코드 주석이 가리키는 문서가 없거나 그 문서의 칸 이름에 절이 없으면 잡고 있는 절과 자리표시 이름은 지나간다', () => {
    const { repo, commit } = makeRepo({
      'docs/plan/work/sample-task.md': '# 견본 작업 (진행 기록)\n## 단계\n- [x] 4. 서비스 워커와 화면(알림 받기 줄)과 흐름 시험\n',
      'docs/design/spec.md': '# 설계\n## 5.8 알림\n| 보내기 | 머리 |\n',
      'src/functions/send/index.ts': '// 로그에 찍지 않는다(docs/plan/work/sample-task.md 「보내기」, 「실패」).\nexport {};\n',
      'src/sample.css': '/* 견본 화면(docs/plan/work/sample-task.md 「화면」) */\n',
      'src/ok.ts': '// 보내는 머리는 docs/design/spec.md 「보내기」 칸이다.\n// 단계는 docs/plan/work/sample-task.md 「단계」\n// 옮긴 문서 docs/plan/work/gone.md\n// 보기 docs/a.md 와 docs/plan/work/x.md\nexport {};\n',
    });
    commit();
    assert.deepEqual(countCodeDocRefs(repo, scListFiles(repo)).map((c) => `${c.at} ${c.ref}`).sort(), [
      'src/functions/send/index.ts:1 docs/plan/work/sample-task.md 「보내기」',
      'src/functions/send/index.ts:1 docs/plan/work/sample-task.md 「실패」',
      'src/ok.ts:3 docs/plan/work/gone.md',
      'src/sample.css:1 docs/plan/work/sample-task.md 「화면」',
    ]);
  });
});
