#!/usr/bin/env node
// 프로젝트 저장소 하나의 문서와 코드 상태 가운데 기계로 셀 수 있는 것을 센다. 시스템 점검(skills/system-check)이 프로젝트 점검마다 결과와 상관없이 돌린다.
//   node state-check.js --repo <저장소 절대 경로> [--since <커밋이나 날짜>] [--out <json 경로>] [--json]
//   node state-check.js --help
// 세는 것(항목마다 건수와 자리 앞 열 개, 자리는 파일:줄):
//   1. 날짜가 든 주석(적용된 기록 폴더 migrations는 참고 줄로 따로)
//   2. 작업 번호나 날짜가 든 시험 이름
//   3. 문서가 가리키는 곳이 없는 것(없는 경로, 없는 npm 명령, 코드 주석이 가리키는 없는 문서와 절)
//   4. --since 뒤 바뀐 마크다운 문서(어긋남이 아니라 읽는 검수의 대상 목록)
// 왜: 점검이 결과 숫자가 나빠진 곳만 읽으면 숫자에 안 잡히는 상태가 통과로 지나가 사용자가 따로 시켜야 했다. 센 것은 스크립트가 맡고 읽어야 아는 것은 바뀐 문서만 읽게 하려는 것이다.
// 전제:
//  - 세는 장치라 막지 않는다. 종료 값은 세기를 마치면 늘 0이고, 인자를 잘못 준 때만 2다.
//  - 대상 파일은 git ls-files(추적 + 무시되지 않은 새 파일)로 얻는다. node_modules, dist, build, .git, 워크트리, 휴지통, 잠금 파일은 보지 않는다.
//  - 주석인지는 줄 주석(// # --)과 블록 주석(/* */)만 가르고, 문자열 안은 세지 않으며, 가르기 어려운 꼴은 세지 않는 쪽으로 둔다.
//  - 끊긴 파일 경로는 docHealth.js의 셈을 불러 쓰고, 여기서는 그 셈에 없는 폴더 경로와 npm 명령만 더한다.
//  - 프로젝트마다 다른 규칙(폴더 사이 부르기, 디자인 값)은 세지 않는다. 그 프로젝트의 린트와 시험 몫이다.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { analyzeRepo, pathTokens, producedByCode, cleanToken } from './docHealth.js';

const TOP = 10;
const MAX_BYTES = 1024 * 1024;

const SKIP_PATH = /(?:^|\/)(?:node_modules|dist|build|\.git|\.trash|\.Trash|trash|coverage|\.next|\.turbo|\.cache)\/|^\.claude\/worktrees\/|(?:^|\/)(?:package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|[^/]*\.lock|[^/]*\.min\.[a-z]+)$/;
const FIXTURE_PATH = /(?:^|\/)(?:fixtures?|__fixtures__|__snapshots__|snapshots?|testdata)\//;
const MIGRATION_PATH = /(?:^|\/)[^/]*migrations[^/]*\//i;
const TEST_FILE = /(?:\.(?:test|spec)\.[A-Za-z0-9]+$)|(?:(?:^|\/)__tests__\/)/;
const DOC_SKIP = /(?:^|\/)(?:CHANGES|CHANGELOG)[^/]*\.md$|(?:^|\/)(?:archive|records|_temp|fixtures)\/|(?:^|\/)plan\/work\//i;
const DATE = /(?<!\d)(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?!\d)/;
const PLANNED = /만들 (?:파일|폴더)|\(만들|예정|새로 만듦|추가할|[을를] 만든다|새 (?:파일|폴더)[은는]/;

// 파일 확장자별 주석 꼴. line은 줄 주석 시작 표지, block은 /* */ 허용, quotes는 문자열 여는 글자.
const STYLES = {
  c: { line: '//', block: true, quotes: '\'"`' },
  css: { line: null, block: true, quotes: '\'"' },
  sql: { line: '--', block: true, quotes: '\'"' },
  hash: { line: '#', block: false, quotes: '\'"' },
};
const EXT_STYLE = {
  js: 'c', mjs: 'c', cjs: 'c', ts: 'c', tsx: 'c', jsx: 'c', mts: 'c', cts: 'c', java: 'c', go: 'c', rs: 'c', swift: 'c', kt: 'c', scss: 'c', less: 'c', c: 'c', cc: 'c', cpp: 'c', h: 'c',
  css: 'css', sql: 'sql', py: 'hash', sh: 'hash', bash: 'hash', zsh: 'hash', rb: 'hash', yml: 'hash', yaml: 'hash', toml: 'hash',
};

const git = (repo, args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });

export function listFiles(repo) {
  const r = git(repo, ['ls-files', '-co', '--exclude-standard', '-z']);
  return (r.stdout ?? '').split('\0').filter(Boolean).filter((f) => !SKIP_PATH.test(f) && fs.existsSync(path.join(repo, f)));
}

function readText(repo, rel) {
  try {
    const abs = path.join(repo, rel);
    if (fs.statSync(abs).size > MAX_BYTES) return '';
    return fs.readFileSync(abs, 'utf8');
  } catch { return ''; }
}

// 주석 조각을 줄 번호와 함께 돌려준다. 문자열(따옴표, 백틱) 안과 정규식으로 보이는 꼴은 주석으로 보지 않는다.
export function commentSegments(text, style) {
  const st = STYLES[style];
  const out = [];
  const src = text.split(/\r?\n/);
  let inBlock = false;
  let inTemplate = false;
  for (let n = 0; n < src.length; n++) {
    const s = src[n];
    let i = 0;
    let quote = null;
    let seg = inBlock ? 0 : -1;
    while (i < s.length) {
      const ch = s[i];
      if (inBlock) {
        if (ch === '*' && s[i + 1] === '/') { out.push({ line: n + 1, text: s.slice(seg, i) }); inBlock = false; seg = -1; i += 2; continue; }
        i++; continue;
      }
      if (quote) {
        if (ch === '\\') { i += 2; continue; }
        if (ch === quote) quote = null;
        i++; continue;
      }
      if (inTemplate) {
        if (ch === '\\') { i += 2; continue; }
        if (ch === '`') inTemplate = false;
        i++; continue;
      }
      const prev = i > 0 ? s[i - 1] : '';
      if (st.block && ch === '/' && s[i + 1] === '*' && prev !== '\\') { inBlock = true; seg = i + 2; i += 2; continue; }
      if (st.line === '//' && ch === '/' && s[i + 1] === '/' && prev !== '\\' && prev !== ':') { out.push({ line: n + 1, text: s.slice(i + 2) }); break; }
      if (st.line === '--' && ch === '-' && s[i + 1] === '-') { out.push({ line: n + 1, text: s.slice(i + 2) }); break; }
      if (st.line === '#' && ch === '#' && (i === 0 || /\s/.test(prev))) { out.push({ line: n + 1, text: s.slice(i + 1) }); break; }
      if (ch === '`' && st.quotes.includes('`')) { inTemplate = true; i++; continue; }
      if (st.quotes.includes(ch)) { quote = ch; i++; continue; }
      i++;
    }
    if (inBlock && seg >= 0) out.push({ line: n + 1, text: s.slice(seg) });
  }
  return out;
}

// 날짜가 값인 주석은 이력이 아니다: 파일 이름의 날짜(2026-01-02-sample.sql), 시각 값(2026-01-02T14:02), 따옴표나 백틱 안의 예시 값.
const DATE_ALL = new RegExp(DATE.source, 'g');
// kit-lint-ignore comment-date: 값인 날짜의 보기
// 경로 안(/2026-12-04/), 확장자 앞(2026-12-06.json), 요일이나 시각이 붙은 날짜(2026-10-19(월), 2026-03-11 00:00), 바꾸기 보기(2026-12-04 -> 12월 4일), 고정한 시계 값, 견본과 예시 값도 값이다.
const DATE_AS_VALUE = /^(?:[-_][A-Za-z]|T\d|["'`/]|\.[A-Za-z]|\s*\([월화수목금토일]\)|\s+\d{1,2}:\d{2}|\s*(?:->|→)|(?:로|으로)\s*(?:고정|맞춘|맞춰))/;
const VALUE_BEFORE = /(?:["'`/]|(?:->|→)\s*|(?:견본|예시|보기)(?:\s*(?:값|자료|파일))?[\s(:]*)$/;
// 시험 파일의 날짜 주석은 시험 입력과 자료의 날짜가 대부분이라, 이력을 뜻하는 말이 함께 있을 때만 센다.
const HISTORY_WORD = /결정|실측|측정|리뷰|검수|대표|지적|사용자|회고|바퀴|사고|고침|고친|고쳤|바꿨|바꾼|들였|확인한|발견|시험\(|까닭|왜:|전제:|오탐|실제 세션|세션 기록/;
export function hasHistoryDate(text, { testFile = false } = {}) {
  for (const m of text.matchAll(DATE_ALL)) {
    const before = text.slice(0, m.index);
    const after = text.slice(m.index + m[0].length);
    if (DATE_AS_VALUE.test(after) || VALUE_BEFORE.test(before)) continue;
    // 시험 파일에서는 이력 낱말, 지난 일을 적은 문장 끝의 괄호(「놓쳤다(날짜)」), 기간(「날짜~」)이나 머리 날짜(「날짜:」)일 때만 이력으로 본다.
    if (testFile && !HISTORY_WORD.test(text) && !/다[.)]?\s*\($/.test(before) && !/^(?:~\d|:)/.test(after)) continue;
    return true;
  }
  return false;
}

export function countDateComments(repo, files) {
  const hits = [];
  const migrations = [];
  for (const f of files) {
    const style = EXT_STYLE[path.extname(f).slice(1).toLowerCase()];
    if (!style || FIXTURE_PATH.test(f)) continue;
    const text = readText(repo, f);
    if (!text || !DATE.test(text)) continue;
    const seen = new Set();
    const testFile = TEST_FILE.test(f) || /(?:^|\/)(?:tests?|fakes|e2e)\/|(?:^|\/)test_[^/]+\.py$/.test(f);
    for (const seg of commentSegments(text, style)) {
      if (seen.has(seg.line) || !hasHistoryDate(seg.text, { testFile })) continue;
      seen.add(seg.line);
      (MIGRATION_PATH.test(f) ? migrations : hits).push(`${f}:${seg.line}`);
    }
  }
  return { hits, migrations };
}

const TEST_CALL = /\b(?:it|test|describe)(?:\.(?:only|skip|todo|concurrent|fails))*\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\\n])*)\1/g;
// 괄호 속에 번호가 다른 말과 섞였거나(`(A33, 상태 표)`) 범위이거나(`(C1~C3)`) 이름 앞에 붙은(`B1 …`) 꼴까지 센다. 끝에 붙은 `(A72)` 꼴만 세면 나머지를 놓친다.
// 작업 이름에 점으로 이은 번호가 이름 앞에 붙은 꼴(`login-fix.S13 …`)도 센다. 괄호가 없어 위 두 꼴로는 안 잡힌다.
const WORK_ID = /\([^()]*(?<![A-Za-z0-9])[A-Z]\d{1,3}(?![A-Za-z0-9])[^()]*\)|^[A-Z]\d{1,3}(?![A-Za-z0-9])[\s:.)-]|^[a-z][a-z0-9-]*\.[A-Z]\d{1,3}(?![A-Za-z0-9])/;

// 작업 번호 꼴이지만 흔히 쓰는 이름: 저장소 R2, 분기 Q1~Q4, 반기 H1, H2.
const COMMON_ID = /(?<![A-Za-z0-9.])(?:R2|Q[1-4]|H[12])(?![A-Za-z0-9])/g;
export function countTestNames(repo, files) {
  const hits = [];
  for (const f of files) {
    if (!TEST_FILE.test(f) || FIXTURE_PATH.test(f) || !/\.(?:js|mjs|cjs|ts|tsx|jsx|mts|cts)$/.test(f)) continue;
    const text = readText(repo, f);
    if (!text) continue;
    for (const m of text.matchAll(TEST_CALL)) {
      if (WORK_ID.test(m[2].replace(COMMON_ID, 'x')) || DATE.test(m[2])) hits.push(`${f}:${text.slice(0, m.index).split('\n').length}`);
    }
  }
  return hits;
}

function gitIgnoredSet(repo, rels) {
  if (!rels.length) return new Set();
  const r = spawnSync('git', ['-C', repo, 'check-ignore', '--no-index', '--stdin'], { input: rels.join('\n') + '\n', encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return new Set((r.stdout ?? '').split('\n').filter(Boolean));
}

function nearestScripts(repo, docRel, cache) {
  let dir = path.dirname(docRel);
  for (;;) {
    const key = dir;
    if (cache.has(key)) { const v = cache.get(key); if (v) return v; }
    else {
      const p = path.join(repo, dir, 'package.json');
      let v = null;
      if (fs.existsSync(p)) { try { v = new Set(Object.keys(JSON.parse(fs.readFileSync(p, 'utf8')).scripts ?? {})); } catch { v = new Set(); } }
      cache.set(key, v);
      if (v) return v;
    }
    if (dir === '.' || dir === '') return null;
    dir = path.dirname(dir);
  }
}

// 스크립트 이름은 영문 낱말까지만 읽는다. 「npm run dev는」의 조사와 「npm run build:」의 이름표 쌍점은 이름이 아니다.
const NPM_RUN = /\bnpm\s+run(?:-script)?\s+([A-Za-z0-9_@][A-Za-z0-9_:.@/-]*?)(?=:?(?:$|[^A-Za-z0-9_:.@/-]))/g;

export function countBrokenRefs(repo, files) {
  const docs = files.filter((f) => f.endsWith('.md') && !DOC_SKIP.test(f));
  const out = [];
  // 끊긴 파일 경로는 docHealth의 셈을 그대로 쓴다.
  let health = { broken: [] };
  try { health = analyzeRepo(repo); } catch { /* 문서 상태 점검이 못 돌면 파일 경로 셈은 비운다 */ }
  for (const b of health.broken) out.push({ at: `${b.doc}:${b.line}`, ref: b.ref, kind: '경로' });
  const seen = new Set(out.map((o) => `${o.at}\0${o.ref}`));
  const add = (at, ref, kind) => { const k = `${at}\0${ref}`; if (!seen.has(k)) { seen.add(k); out.push({ at, ref, kind }); } };

  const tops = new Set(files.filter((f) => f.includes('/')).map((f) => f.split('/')[0]));
  const dirs = new Set();
  for (const f of files) { const segs = f.split('/'); for (let n = 1; n < segs.length; n++) dirs.add(segs.slice(0, n).join('/')); }
  const scriptCache = new Map();
  const folderCandidates = [];
  for (const doc of docs) {
    const lines = readText(repo, doc).split(/\r?\n/);
    let fence = false;
    lines.forEach((l, i) => {
      const at = `${doc}:${i + 1}`;
      if (/^\s*```/.test(l)) { fence = !fence; return; }
      const scope = fence ? [l.replace(/\s#\s.*$/, '')] : [...l.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]);
      for (const span of scope) {
        if (/\s(?:-w|--workspace|--prefix)\b/.test(span)) continue;
        for (const m of span.matchAll(NPM_RUN)) {
          const name = m[1];
          if (name.startsWith('-') || name.includes('…') || name.includes('...') || name.includes('{')) continue;
          const scripts = nearestScripts(repo, doc, scriptCache);
          if (scripts && !scripts.has(name)) add(at, `npm run ${name}`, '명령');
        }
      }
      if (fence || PLANNED.test(l)) return;
      for (const t of pathTokens(l)) {
        if (!l.includes(`\`${t}`) || t.startsWith('~/') || path.isAbsolute(t)) continue;
        const clean = t.replace(/^\.\//, '').replace(/\/$/, '');
        if (!clean.includes('/') && !t.endsWith('/')) continue;
        if (/\.[A-Za-z0-9]{1,5}$/.test(clean.split('/').pop())) continue; // 파일 경로는 위 셈이 맡음
        if (!tops.has(clean.split('/')[0]) || producedByCode(repo, clean)) continue;
        folderCandidates.push({ at, doc, clean });
      }
    });
  }
  const missing = folderCandidates.filter(({ doc, clean }) => !dirs.has(clean) && !files.includes(clean)
    && !fs.existsSync(path.join(repo, clean)) && !fs.existsSync(path.join(repo, path.dirname(doc), clean)) && !fs.existsSync(path.join(repo, 'docs', clean)));
  const ignored = gitIgnoredSet(repo, [...new Set(missing.map((m) => m.clean))]);
  for (const m of missing) if (!ignored.has(m.clean)) add(m.at, m.clean + '/', '경로');
  for (const c of countCodeDocRefs(repo, files)) add(c.at, c.ref, '코드');
  return out.sort((a, b) => a.at.localeCompare(b.at, 'en', { numeric: true }));
}

// 코드 주석이 가리키는 문서와 그 뒤 「절」이 있는지. 문서를 옮기거나 칸을 다른 문서로 옮긴 뒤 주석이 옛 자리를 가리킨 채 남았다.
// 절은 그 문서의 제목 줄, 굵은 글씨, 표 첫 칸, 목록 줄 머리에 있을 때만 있다고 본다(본문 낱말로는 「화면」 같은 흔한 이름이 늘 맞는다).
export function countCodeDocRefs(repo, files) {
  const out = [];
  const docCache = new Map();
  const listLabels = new Map();
  const labels = (abs) => {
    if (!docCache.has(abs)) {
      let t = '';
      try { t = fs.readFileSync(abs, 'utf8'); } catch { /* 못 읽음 */ }
      docCache.set(abs, t.split(/\r?\n/).flatMap((l) => [/^#{1,6}\s+(.*)$/.exec(l)?.[1], ...[...l.matchAll(/\*\*([^*]+)\*\*/g)].map((m) => m[1]), /^\s*\|([^|]+)\|/.exec(l)?.[1]]).filter(Boolean).join('\n') + '\0' + t);
      // 목록 줄 머리의 이름표(「- 수집 구조:」, 「- 움직임 측정(끊김)은」)는 쌍점이나 괄호 앞 글이 절 이름과 같을 때만 맞는다.
      listLabels.set(abs, new Set(t.split(/\r?\n/).map((l) => /^\s*[-*]\s+(?:\[[ x]\]\s*)?(?:\d+[.)]\s*)?([^:：(（\n]{1,30})[:：(（]/.exec(l)?.[1]?.trim()).filter(Boolean)));
    }
    return docCache.get(abs);
  };
  const tops = new Set(files.filter((f) => f.includes('/')).map((f) => f.split('/')[0]));
  for (const f of files) {
    const style = EXT_STYLE[path.extname(f).slice(1).toLowerCase()];
    if (!style || FIXTURE_PATH.test(f) || MIGRATION_PATH.test(f)) continue;
    const text = readText(repo, f);
    if (!text || !text.includes('.md')) continue;
    for (const seg of commentSegments(text, style)) {
      for (const m of seg.text.matchAll(/(?:~\/|\.{1,2}\/)?[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@가-힣-]+)*\.md\b/g)) {
        const t = cleanToken(m[0]);
        // a.md, x.md, base.md 같은 자리표시 이름은 시험 입력의 보기라 세지 않는다.
        if (!t || !t.includes('/') || t.startsWith('~/') || /^(?:[a-z]|base|foo|bar|example|sample)$/i.test(path.basename(t, '.md'))) continue;
        // 상대 경로는 코드 파일 폴더와 그 윗 폴더들(묶음 폴더 기준 docs/ 같은 것)에서 찾는다.
        const ups = [];
        for (let d = path.dirname(f); ; d = path.dirname(d)) { ups.push(path.join(repo, d, t)); if (d === '.' || d === '' || d === '/') break; }
        const abs = ups.find((p) => fs.existsSync(p));
        const at = `${f}:${seg.line}`;
        if (!abs) { if (tops.has(t.replace(/^\.\//, '').split('/')[0]) && !PLANNED.test(seg.text)) out.push({ at, ref: t }); continue; }
        const rest = seg.text.slice(m.index + m[0].length);
        const secs = [];
        for (const s of rest.matchAll(/^[`]?(?:의)?\s*((?:「[^」\n]+」\s*,?\s*)+)/g)) for (const q of s[1].matchAll(/「([^」\n]+)」/g)) secs.push(q[1].trim());
        const [have, whole] = labels(abs).split('\0');
        // 여덟 글자 넘는 긴 이름은 본문 어디에 있어도 있다고 본다(짧은 이름만 칸 이름으로 좁힌다).
        for (const s of secs) if (!have.includes(s) && !listLabels.get(abs).has(s) && !(s.length >= 8 && whole.includes(s))) out.push({ at, ref: `${t} 「${s}」` });
      }
    }
  }
  return out;
}

// --since가 커밋이면 그 커밋부터, 날짜면 그 날 0시 직전 마지막 커밋부터 지금(작업 폴더 포함)까지 바뀐 마크다운.
export function changedDocs(repo, since, files) {
  if (!since) return { since: null, note: '첫 점검이라 대상 없음', files: [] };
  let base = null;
  const asCommit = git(repo, ['rev-parse', '--verify', '--quiet', `${since}^{commit}`]);
  if (asCommit.status === 0 && !/^\d{4}-\d{2}-\d{2}$/.test(since)) base = asCommit.stdout.trim();
  else if (/^\d{4}-\d{2}-\d{2}/.test(since)) {
    const r = git(repo, ['rev-list', '-1', `--before=${since} 00:00`, 'HEAD']);
    base = r.stdout.trim() || 'EMPTY';
  } else if (asCommit.status === 0) base = asCommit.stdout.trim();
  if (!base) return { since, note: '커밋이나 날짜로 읽을 수 없는 값', files: [] };
  const fileSet = new Set(files);
  // 그 날 앞에 커밋이 없으면(기록이 그 뒤에 시작) 모든 문서가 새 문서다.
  const num = base === 'EMPTY' ? files.filter((f) => f.endsWith('.md')).map((f) => `${readText(repo, f).split('\n').length}\t0\t${f}`).join('\n') : git(repo, ['diff', '--numstat', '--no-renames', base, '--', '*.md']).stdout ?? '';
  const rows = [];
  for (const l of num.split('\n').filter(Boolean)) {
    const [a, d, ...rest] = l.split('\t');
    const f = rest.join('\t');
    if (!fileSet.has(f) || DOC_SKIP.test(f)) continue;
    rows.push({ file: f, added: Number(a) || 0, removed: Number(d) || 0 });
  }
  // 새로 만들었고 아직 추가하지 않은 문서는 diff에 안 나오므로 기준 뒤에 없던 추적 안 된 문서를 더한다.
  const untracked = (git(repo, ['ls-files', '--others', '--exclude-standard', '*.md']).stdout ?? '').split('\n').filter(Boolean);
  for (const f of untracked) if (fileSet.has(f) && !DOC_SKIP.test(f) && !rows.some((r) => r.file === f)) rows.push({ file: f, added: readText(repo, f).split('\n').length, removed: 0 });
  // 다른 문서가 가리키는 횟수(많이 가리키는 문서부터 읽게 하는 정렬용)
  const mdTexts = files.filter((f) => f.endsWith('.md')).map((f) => [f, readText(repo, f)]);
  for (const r of rows) {
    const forms = [r.file, r.file.replace(/^docs\//, '')].filter((s) => s.includes('/'));
    r.refs = forms.length ? mdTexts.filter(([f, t]) => f !== r.file && forms.some((s) => t.includes(s))).length : 0;
  }
  rows.sort((a, b) => b.refs - a.refs || (b.added + b.removed) - (a.added + a.removed) || a.file.localeCompare(b.file));
  return { since, base: base === 'EMPTY' ? null : base.slice(0, 12), note: rows.length ? '' : '바뀐 문서 없음', files: rows };
}

export function checkState(repo, { since = null } = {}) {
  const files = listFiles(repo);
  const dates = countDateComments(repo, files);
  const tests = countTestNames(repo, files);
  const broken = countBrokenRefs(repo, files);
  const docs = changedDocs(repo, since, files);
  const top = (a) => a.slice(0, TOP);
  return {
    repo,
    since,
    counts: { dateComments: dates.hits.length, dateCommentsInMigrations: dates.migrations.length, testNames: tests.length, brokenRefs: broken.length, changedDocs: docs.files.length },
    dateComments: { count: dates.hits.length, top: top(dates.hits), all: dates.hits, migrations: { count: dates.migrations.length, top: top(dates.migrations) } },
    testNames: { count: tests.length, top: top(tests), all: tests },
    brokenRefs: { count: broken.length, byKind: { 경로: broken.filter((b) => b.kind === '경로').length, 명령: broken.filter((b) => b.kind === '명령').length, 코드: broken.filter((b) => b.kind === '코드').length }, top: top(broken.map((b) => `${b.at} \`${b.ref}\``)), all: broken },
    changedDocs: docs,
  };
}

export function formatTable(r) {
  const out = [];
  out.push(`상태 점검: ${r.repo}${r.since ? ` (기준 ${r.since})` : ''}`);
  out.push('');
  const block = (title, count, list, note = '') => {
    out.push(`${title}: ${count}건${note}`);
    for (const p of list) out.push(`  - ${p}`);
    if (count > list.length) out.push(`  ... 외 ${count - list.length}건 (전부는 --json이나 --out이 쓴 json의 all)`);
  };
  block('1. 날짜가 든 주석', r.dateComments.count, r.dateComments.top);
  out.push(`   참고: 적용된 기록 폴더(migrations)의 날짜 주석 ${r.dateComments.migrations.count}건은 고칠 수 없어 합계에서 뺌`);
  out.push('');
  block('2. 작업 번호나 날짜가 든 시험 이름', r.testNames.count, r.testNames.top);
  out.push('');
  block('3. 문서가 가리키는 곳이 없음', r.brokenRefs.count, r.brokenRefs.top, ` (경로 ${r.brokenRefs.byKind.경로}, 명령 ${r.brokenRefs.byKind.명령}, 코드 주석 ${r.brokenRefs.byKind.코드 ?? 0})`);
  out.push('');
  const c = r.changedDocs;
  out.push(`4. 바뀐 문서(읽는 검수 대상, 어긋남 아님): ${c.note && !c.files.length ? c.note : `${c.files.length}개`}`);
  for (const f of c.files.slice(0, TOP)) out.push(`  - ${f.file} (+${f.added} -${f.removed}, 다른 문서가 가리킴 ${f.refs}곳)`);
  if (c.files.length > TOP) out.push(`  ... 외 ${c.files.length - TOP}개`);
  return out.join('\n');
}

function usage() {
  return [
    '사용: node state-check.js --repo <저장소 절대 경로> [--since <커밋이나 날짜>] [--out <json 경로>] [--json]',
    '  --since  지난 점검 날짜(YYYY-MM-DD)나 커밋. 있으면 그 뒤 바뀐 마크다운 문서 목록을 냄. 없으면 첫 점검이라 대상 없음',
    '  --out    json을 이 경로에 씀(폴더는 만듦). 날짜 주석, 시험 이름, 없는 가리킴은 all에 전체 자리가 든다',
    '  --json   표 대신 json을 찍음',
    '세는 것: 날짜가 든 주석(파일 이름, 시각, 따옴표 안 값의 날짜는 뺌), 작업 번호나 날짜가 든 시험 이름, 문서와 코드 주석이 가리키는 곳이 없는 것, 바뀐 문서 목록. 세기를 마치면 종료 값은 0.',
  ].join('\n');
}

export function main(argv) {
  const opt = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined; };
  if (argv.includes('--help') || argv.includes('-h')) { console.log(usage()); return 0; }
  const repoArg = opt('repo');
  if (!repoArg) { console.error(usage()); return 2; }
  const top = git(path.resolve(repoArg), ['rev-parse', '--show-toplevel']);
  if (top.status !== 0) { console.error(`git 저장소가 아님: ${repoArg}`); return 2; }
  const result = checkState(fs.realpathSync(top.stdout.trim()), { since: opt('since') ?? null });
  const outPath = opt('out');
  if (outPath) { fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true }); fs.writeFileSync(outPath, JSON.stringify(result, null, 2) + '\n'); }
  console.log(argv.includes('--json') ? JSON.stringify(result, null, 2) : formatTable(result));
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) process.exit(main(process.argv.slice(2)));
