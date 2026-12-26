/**
 * 문서 상태 점검(work-metrics.js health)의 계산부. 아무것도 지우거나 쓰지 않고 후보와 증거를 모은다.
 * 까닭: 다 쓴 작업 기록, 멈춘 진행 기록, 부푼 문서, 끊긴 경로, 손볼 메모리를 사용자가 짚기 전에 기계가 찾게 하려는 것이다.
 * 전제: 후보일 뿐 판정은 사람이 한다. 나이는 작업 기록에만 증거로 찍는다(결정 문서와 기획서는 오래돼도 정본이다).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { staleProposals, staleProposalsText } from './subagentRetroHelpers.js';
import { fixFileOf, fixFileCandidates } from './kitShared.js';

export const THRESHOLD = { bytes: 24000, evidenceRatio: 0.3, quotes: 50, longRow: 1000, longRowCount: 1 };

const SKIP_DIR = /(?:^|\/)(?:node_modules|\.git|vendor|plugins|\.kit-base|worktrees|[^/]*-backup-[^/]*)\//;
const RECORD_DIR = /(?:^|\/)(?:archive|records|_temp|fixtures)\//;
const WORK_DIR = /(?:^|\/)plan\/work\//;
const CHANGELOG = /(?:^|\/)(?:CHANGES|CHANGELOG)[^/]*\.md$/i;
const PROPOSALS = /(?:^|\/)PROPOSALS[^/]*\.md$/;
// 도구가 돌며 만드는 캐시와 임시 출력 폴더. 문서가 이 폴더를 설명하는 줄은 git 밖을 가리키는 것이 맞다.
// logs는 실행이 쓰는 상태 파일 자리, plugins는 설치된 플러그인 자리다.
const GENERATED_DIR = new Set(['.cache', '.temp', '.tmp', '_temp', 'node_modules', '.next', '.turbo', '.parcel-cache', 'logs', 'plugins']);
// 내려받은 사람마다 따로 두는 것이 정해진 파일 이름. git 밖이 맞다.
const LOCAL_ONLY = /(?:^|\/)(?:[^/]+\.local\.[a-z]+|\.env(?:\.[\w-]+)?)$/;
// 결정 문서 표지는 그 줄에 표지만 있을 때만 받는다. 본문이 표지를 말한 줄(변경 기록, 시험 시나리오)까지 결정 문서로 읽었다.
const DECISION_MARK = /^\s*<!--\s*decision-doc\s*-->\s*$/m;
const TEXT_EXT = /\.(?:md|js|cjs|mjs|json|tsv|sh|ts|tsx|yml|yaml|toml|css|html)$/;

const git = (repo, args) => spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
const gitOut = (repo, args) => git(repo, args).stdout ?? '';
const read = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
const lines = (text) => text.split(/\r?\n/);
const head = (text, n = 20) => lines(text).slice(0, n).join('\n');

export function repoTop(dir) {
  const r = git(dir, ['rev-parse', '--show-toplevel']);
  return r.status === 0 ? r.stdout.trim() : null;
}

// 제목 줄(#)로 나눈 절 목록. 절 하나는 제목 아래부터 같거나 높은 단계의 다음 제목 앞까지다.
export function sections(text) {
  const out = [];
  let cur = null;
  for (const line of lines(text)) {
    const m = /^(#{1,6})\s+(.*)$/.exec(line);
    if (m) {
      if (cur) out.push(cur);
      cur = { level: m[1].length, title: m[2].trim(), body: [] };
    } else if (cur) cur.body.push(line);
  }
  if (cur) out.push(cur);
  // 하위 절의 글자도 윗절에 든다.
  return out.map((s, i) => {
    let body = [...s.body];
    for (let j = i + 1; j < out.length && out[j].level > s.level; j++) body = body.concat(['#'.repeat(out[j].level) + ' ' + out[j].title], out[j].body);
    return { ...s, text: body.join('\n') };
  });
}

// 「아직 안 정한 것」 절의 상태. 목록이나 표 줄이 하나라도 있으면 남은 것으로 본다.
export function undecidedState(text) {
  const sec = sections(text).find((s) => /아직\s*안\s*정한\s*것/.test(s.title));
  if (!sec) return { found: false, empty: null, lines: 0 };
  const real = lines(sec.text).map((l) => l.trim()).filter((l) => l && !/^[-*]?\s*(?:없음|없다)\.?$/.test(l) && !/^<!--.*-->$/.test(l) && !/^\|[\s:|-]+\|$/.test(l));
  return { found: true, empty: real.length === 0, lines: real.length, items: real };
}

// 미정 줄의 이름: 줄 머리 기호를 떼고 첫 괄호나 쌍점 앞까지.
const undecidedTitle = (line) => line.replace(/^[-*|\s]+/, '').split(/[(:：|]/)[0].trim();
// 작업 기록이 그 이름을 적은 미정 줄만 그 기록의 미정이다(결정 문서 전체의 미정을 가리킨 기록마다 씌우지 않는다).
export function relatedUndecided(state, workText) {
  return (state.items ?? []).filter((l) => { const t = undecidedTitle(l); return t.length >= 2 && workText.includes(t); });
}

// 문서 속 경로 낱말. 백틱 안은 통째로, 그 밖은 `/`로 이은 낱말만 본다.
const TOKEN = /(?:~\/|\.{1,2}\/|\/)?[A-Za-z0-9_.@가-힣-]+(?:\/[A-Za-z0-9_.@가-힣-]+)+\/?/g;
export function pathTokens(line) {
  const out = new Set();
  for (const m of line.matchAll(/`([^`\n]+)`/g)) {
    // 「파일::시험이름」은 시험 참조라 파일 부분만 경로로 본다(이름은 testRefs가 따로 본다).
    const t = cleanToken(m[1].includes('::') ? m[1].split('::')[0] : m[1]);
    if (t) out.add(t);
  }
  const bare = line.replace(/`[^`\n]*`/g, ' ').replace(/https?:\/\/\S+/g, ' ');
  for (const m of bare.matchAll(TOKEN)) {
    const t = cleanToken(m[0]);
    if (t) out.add(t);
  }
  return [...out];
}
export function cleanToken(raw) {
  let t = raw.trim().replace(/[#:]\d*[\w-]*$/, (s) => (/^[#:]/.test(s) ? '' : s)).replace(/[.,;)\]]+$/, '');
  t = t.replace(/#.*$/, '');
  if (!t || /[\s*<>{}$|"'=()[\]\\]/.test(t) || /^https?:|^[a-z]+:\/\//i.test(t) || t.includes('...') || t.includes('…')) return null;
  // 「github.com/이름」, 「x.com/이름/status/번호」처럼 앞의 https://를 뗀 웹 주소는 파일 경로가 아니다. git이 무시하는 경로로 읽혀 「정본이 git 밖을 가리킴」의 다섯에 하나가 이 꼴이었다.
  if (/^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|dev|ai|co|kr|jp|me|app|so|gg|tv)\//i.test(t)) return null;
  if (!/\//.test(t) && !(/^[\w.-]+$/.test(t) && TEXT_EXT.test(t) && /\.(?:md|json|tsv)$/.test(t))) return null;
  if (/^\d+\/\d+/.test(t) || /^[.]+$/.test(t)) return null;
  // NNNN, XXXX, YYYY 같은 자리표시자를 쓴 것은 이름 꼴의 예시라 실제 경로가 아니다(한 프로젝트의 끊긴 경로 셋 가운데 둘이 이 꼴).
  if (/(?:^|[/_.-])(?:N{3,}|X{3,}|Y{4})(?=[/_.-]|$)/.test(t)) return null;
  // 단위나 선택지처럼 보이는 낱말(a/b, 있음/없음)은 확장자가 없는 한 두 마디짜리 짧은 낱말을 뺀다.
  if (!TEXT_EXT.test(t) && !t.endsWith('/') && t.split('/').length === 2 && !/^(?:~|\.|docs|src|scripts|rules|hooks|skills|agents|tests?)/.test(t)) return null;
  return t;
}

function listFiles(repo) {
  const all = gitOut(repo, ['ls-files', '-co', '--exclude-standard', '-z']).split('\0').filter(Boolean);
  // 지우고 아직 커밋하지 않은 파일은 git 목록에 남아, 지운 진행 기록이 다 쓴 기록 후보로 다시 올랐다.
  return all.filter((f) => !SKIP_DIR.test(f) && fs.existsSync(path.join(repo, f)));
}

// 프로젝트 설정(.claude/work-docs.json)의 작업 문서 폴더. 이 폴더 바로 아래에서 work-doc 표시가 있는 문서도 작업 기록이다.
function configuredWorkDir(repo) {
  try {
    const d = JSON.parse(read(path.join(repo, '.claude', 'work-docs.json'))).workDir;
    return typeof d === 'string' && d ? d.replace(/^\.\//, '').replace(/\/$/, '') : null;
  } catch { return null; }
}
// 「기다림:」 줄은 그 줄에 아직 안 온 날짜가 있으면 멈춤으로 세지 않고, 날짜가 없거나 지났으면 WAIT_DAYS가 지나도록 안 바뀐 기록을 멈춤으로 센다.
// 기다림만 적고 갱신하지 않은 기록이 영영 0으로 셈되었다.
const WAIT_DAYS = 7;
export function waitingState(text, now = Date.now()) {
  const ls = lines(text).filter((l) => /기다림(?:\*\*)?\s*[:：]/.test(l));
  if (!ls.length) return false;
  const today = new Date(now).toISOString().slice(0, 10);
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  // 연도 없는 날짜가 지금 달보다 여섯 달 넘게 앞이면 내년으로 읽는다(12월에 적은 1-5).
  const yearOf = (m) => m[1] ?? String(Number(m[2]) < month - 6 ? year + 1 : year);
  const future = ls.some((l) => [...l.matchAll(/(?<!\d)(?:(20\d{2})-)?(\d{1,2})-(\d{1,2})(?!\d)/g)].some((m) => { const d = `${yearOf(m)}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`; return d >= today; }));
  return future ? 'dated' : 'open';
}
const WORK_MARK = /^\s*<!--\s*work-doc\s*-->\s*$/m;
const isWorkName = (rel, text, workDir) => WORK_DIR.test(rel) || (!!workDir && rel.startsWith(workDir + '/') && WORK_MARK.test(text)) || /progress/i.test(path.basename(rel)) || /끝나면\s*(?:지운다|지움)/.test(head(text, 6));

function ageOf(repo, rel, now) {
  const t = Number(gitOut(repo, ['log', '-1', '--format=%ct', '--', rel]).trim());
  if (t) return { at: t * 1000, source: '마지막 커밋' };
  try { return { at: fs.statSync(path.join(repo, rel)).mtimeMs, source: '수정 시각' }; } catch { return { at: now, source: '없음' }; }
}
const ageDays = (at, now) => Math.floor((now - at) / 86400000);

function newestMtime(dir) {
  let best = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else { try { best = Math.max(best, fs.statSync(p).mtimeMs); } catch { /* 사라진 파일 */ } }
    }
  };
  try { walk(dir); } catch { /* 폴더 없음 */ }
  return best;
}

function sessionMarker(text, projectsRoot, days, now) {
  const m = /세션:\s*`?([0-9a-f]{8}-[0-9a-f-]{27})/i.exec(head(text, 30));
  if (!m) return { state: '표지 없음' };
  let file = null;
  try {
    for (const p of fs.readdirSync(projectsRoot)) {
      const f = path.join(projectsRoot, p, `${m[1]}.jsonl`);
      if (fs.existsSync(f)) { file = f; break; }
    }
  } catch { /* 프로젝트 폴더 없음 */ }
  if (!file) return { state: '세션 기록 없음', id: m[1] };
  const ago = (now - fs.statSync(file).mtimeMs) / 86400000;
  return { state: ago <= days ? '쓰는 중' : '쓰지 않음', id: m[1], daysAgo: Math.floor(ago) };
}

function branchState(repo, name) {
  const br = `wt/${name}`;
  if (!gitOut(repo, ['branch', '--list', br]).trim()) return { branch: br, state: '브랜치 없음' };
  const merged = git(repo, ['merge-base', '--is-ancestor', br, 'HEAD']).status === 0;
  return { branch: br, state: merged ? '머지됨' : '머지 안 됨' };
}

function resolveDocRef(repo, fromRel, token, bases) {
  const home = os.homedir();
  const t = token.startsWith('~/') ? path.join(home, token.slice(2)) : token;
  if (path.isAbsolute(t)) return fs.existsSync(t) ? t : null;
  for (const b of bases ?? [path.join(repo, path.dirname(fromRel)), repo, path.join(repo, 'docs')]) {
    const p = path.join(b, t);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

// 문서 경로 바로 뒤 「절」이 그 문서에 없으면 끊긴 절 참조다. 키트가 절을 옮기거나 이름을 바꾸면 사용자 문서가 없는 절을 가리킨 채 남았다.
// 폴더가 든 경로만 본다(「사용자 CLAUDE.md」처럼 이름만 적은 것은 어느 문서인지 모른다). 절 이름이 머리줄 말고 목록이나 표 칸에 있는 문서도 있어, 그 글이 문서 어디에도 없을 때만 센다.
const docTextCache = new Map();
// 아직 없는 계획 파일 표시: 「`경로`(만들 파일)」, 「`경로`(만들 파일, 설명)」, 「`경로`는 만들 파일」.
const PLANNED_FILE = /\(만들 파일|[은는이가] 만들 파일|[을를] 만든다|새 (?:파일|폴더)[은는]/;
function missingSections(repo, fromRel, token, line) {
  const esc = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const refs = [...line.matchAll(new RegExp(`${esc}\`?(?:의)?[ \t]*「([^」\n]+)」`, 'g'))].map((m) => m[1].trim());
  if (!refs.length) return [];
  const target = resolveDocRef(repo, fromRel, token);
  if (!target) return [];
  if (!docTextCache.has(target)) {
    let text = '';
    try { text = fs.readFileSync(target, 'utf8'); } catch { /* 못 읽으면 대 보지 않음 */ }
    docTextCache.set(target, text);
  }
  const text = docTextCache.get(target);
  if (!text) return [];
  // 「…」로 줄인 절 이름은 줄임표 앞뒤 조각이 모두 있으면 있는 것으로 본다.
  return refs.filter((r) => !r.replace(/^#+\s*/, '').split(/…|\.{3}/).map((s) => s.trim()).filter(Boolean).every((s) => text.includes(s)));
}

// 시험 참조 「파일::시험이름」의 이름이 그 파일에 없으면 끊긴 참조다. 파일이 없으면 경로 셈이 맡는다.
export function testRefs(repo, fromRel, line) {
  const out = [];
  for (const m of line.matchAll(/`([^`\s]+\.[A-Za-z]{1,5})::([^`\n]+)`/g)) {
    const target = resolveDocRef(repo, fromRel, m[1]);
    if (!target) continue;
    const name = m[2].split('::').pop().replace(/\[.*$/, '').trim();
    if (!name) continue;
    if (!docTextCache.has(target)) docTextCache.set(target, read(target));
    if (!docTextCache.get(target).includes(name)) out.push(`${m[1]}::${name}`);
  }
  return out;
}

// 저장소에 없는 경로라도 코드가 그 이름을 문자열로 만들어 쓰면 실행이나 설치 때 생기는 자리다.
// 경로의 마디를 저장소 위에서 차례로 따라가 처음 없는 마디가 코드에 따옴표로 통째로 나오는지 본다(import의 './이름'은 따옴표 바로 뒤가 아니라 세지 않는다).
const codeBlobCache = new Map();
export function producedByCode(repo, token, base = repo) {
  if (!codeBlobCache.has(repo)) {
    const code = listFiles(repo).filter((f) => /\.(?:[cm]?js|tsx?|jsx|py|sh)$/.test(f) && !/(?:^|\/)tests?\/|\.test\./.test(f));
    codeBlobCache.set(repo, code.map((f) => { try { return fs.statSync(path.join(repo, f)).size < 2e6 ? read(path.join(repo, f)) : ''; } catch { return ''; } }).join('\n'));
  }
  const blob = codeBlobCache.get(repo);
  // ~/ 경로는 홈에서, 절대 경로는 뿌리에서 따라간다. 그러지 않으면 첫 마디 「~」를 코드의 '~' 글자로 잘못 맞춘다.
  const home = token.startsWith('~/');
  const abs = token.startsWith('/');
  const segs = token.replace(/^~\//, '').replace(/^\.\//, '').replace(/^\//, '').replace(/\/$/, '').split('/');
  let dir = home ? os.homedir() : abs ? '/' : base;
  for (const s of segs) {
    const next = path.join(dir, s);
    if (fs.existsSync(next)) { dir = next; continue; }
    const esc = s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`['"\`]${esc}['"\`]`).test(blob) || (/\./.test(s) && new RegExp(`/${esc}['"\`]`).test(blob));
  }
  return false;
}
// 「있으면」, 「없으면」으로 있는지를 묻는 줄의 경로는 없을 수 있는 자리다.
const conditional = (line, token) => { const i = line.indexOf(token); return i >= 0 && /^(?:(?![.。](?:\s|$)).)*?(?:있으면|없으면|있는지|있을 때)/.test(line.slice(i + token.length)); };
// 실행이 남기는 기록 자리(records 폴더, .log)는 원본에 없는 것이 정상이다.
const runtimeRecord = (t) => /(?:^|\/)records\//.test(t) || /\.log$/.test(t);

// 후보의 경로를 정본이 가리키는 줄 수. 저장소 기준 경로, docs/를 뗀 경로, ~ 경로, 절대 경로를 모두 같은 경로로 본다.
function countRefs(repo, rel, canon) {
  const forms = new Set([rel, rel.replace(/^docs\//, ''), path.join(repo, rel), path.join(repo, rel).replace(os.homedir(), '~')]);
  const trim = (s) => s.replace(/\/$/, '');
  const needles = [...forms].map(trim).filter((s) => s.split('/').length >= 2 || s === rel);
  let n = 0;
  const where = [];
  const noExt = '/' + rel.replace(/\.md$/, '');
  const wiki = (l) => [...l.matchAll(/\[\[([^\]|#]+)/g)].some((m) => noExt.endsWith('/' + m[1].trim().replace(/^\.?\/+/, '').replace(/\.md$/, '')));
  for (const c of canon) {
    if (c.rel === rel) continue;
    for (const l of c.lines) {
      if (needles.some((f) => l.includes(f)) || (l.includes('[[') && wiki(l))) { n++; if (where.length < 3) where.push(c.rel); }
    }
  }
  return { count: n, where: [...new Set(where)] };
}

function gitIgnored(repo, rels0) {
  // 저장소 밖이나 위로 나가는 경로가 하나라도 있으면 git이 전체를 거절하므로 거른다.
  const rels = rels0.map((r) => path.posix.normalize(r)).filter((r) => r && !r.startsWith('../') && !r.startsWith('/') && r !== '.');
  if (!rels.length) return new Set();
  const r = spawnSync('git', ['-C', repo, 'check-ignore', '--no-index', '--stdin'], { input: rels.join('\n') + '\n', encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return new Set((r.stdout ?? '').split('\n').filter(Boolean));
}

function historyRows(file) {
  return lines(read(file)).map((l) => l.split('\t')).filter((c) => c.length >= 4 && c[0] !== '시각');
}

export function healthHistoryFile(recordsDir) {
  return path.join(recordsDir, 'health-history.tsv');
}
export const HISTORY_HEADER = ['시각', '종류', '키', '값', '메모'].join('\t');

// 같은 꼴 이름으로 쌓인 백업(이름의 숫자만 다른 .bak-, backup- 파일과 폴더). 가장 새것 하나만 남길 후보로 낸다.
// 왜: 백업을 만드는 곳(회고, 설치 갱신)이 지우는 때를 두지 않아 회고 백업 폴더와 .bak 파일이 회고와 갱신마다 쌓였다.
// 전제: git이 보지 않는 백업도 있어 git 목록이 아니라 폴더를 4단계까지 훑는다. 의존 폴더, .git, 워크트리, 대화 기록 폴더는 뺀다.
const BACKUP_NAME = /(?:\.bak[-.]|(?:^|[-_.])backups?[-_.]|\.backup\.)/i;
const BACKUP_SKIP = new Set(['node_modules', '.git', 'worktrees', 'projects', 'backups']);
export function stackedBackups(root, depth = 4) {
  const found = [];
  const walk = (dir, d) => {
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const full = path.join(dir, e.name);
      if (BACKUP_NAME.test(e.name)) { found.push(full); continue; }
      if (e.isDirectory() && d < depth && !BACKUP_SKIP.has(e.name)) walk(full, d + 1);
    }
  };
  walk(root, 1);
  const groups = new Map();
  for (const f of found) {
    const key = path.join(path.dirname(f), path.basename(f).replace(/\d+/g, '#'));
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(f);
  }
  const out = [];
  for (const [pattern, files] of groups) {
    if (files.length < 2) continue;
    const sorted = files.map((f) => ({ f, t: fs.statSync(f).mtimeMs })).sort((a, b) => b.t - a.t);
    out.push({ pattern: path.relative(root, pattern), keep: path.relative(root, sorted[0].f), older: sorted.slice(1).map((x) => path.relative(root, x.f)) });
  }
  return out;
}

export function analyzeRepo(repo, { days = 3, now = Date.now(), projectsRoot = '', extraMetrics = {} } = {}) {
  const files = listFiles(repo).filter((f) => f.endsWith('.md'));
  const texts = new Map(files.map((f) => [f, read(path.join(repo, f))]));
  const work = [];
  const canonical = [];
  const workDir = configuredWorkDir(repo);
  for (const f of files) {
    const text = texts.get(f);
    if (RECORD_DIR.test(f) && !WORK_DIR.test(f)) continue;
    if (isWorkName(f, text, workDir)) work.push(f);
    else if (!CHANGELOG.test(f)) canonical.push({ rel: f, lines: lines(text), text });
  }

  // 다 쓴 기록 후보와 멈춘 진행 기록
  const finished = [];
  const stalled = [];
  const workItems = [];
  const decisionDocs = (text, f) => {
    let seen = null;
    for (const t of pathTokens(text)) {
      if (!/\.md$/.test(t)) continue;
      const p = resolveDocRef(repo, f, t);
      if (!p || !p.startsWith(repo)) continue;
      const rel = path.relative(repo, p);
      if (rel === f) continue;
      const st = undecidedState(texts.get(rel) ?? read(p));
      if (!st.found) continue;
      const mine = relatedUndecided(st, text);
      if (mine.length) return { rel, ...st, empty: false, lines: mine.length };
      seen ??= { rel, ...st, empty: true, unrelated: st.lines };
    }
    return seen;
  };
  // 열린 칸이 있는 작업 기록이 경로로 가리키는 다른 작업 기록. 다 쓴 것으로 정리하면 그 진행 기록의 가리킴이 끊긴다(판정 원문이 바퀴마다 견주는 자료인데 정본이 가리키는 줄만 세서 다 쓴 것으로 띄웠다).
  const openPointers = new Map();
  for (const w of work) {
    if (!/^\s*[-*]\s*\[ \]/m.test(texts.get(w))) continue;
    for (const t of pathTokens(texts.get(w))) {
      const p = resolveDocRef(repo, w, t);
      if (!p || !p.startsWith(repo)) continue;
      const rel = path.relative(repo, p);
      if (rel !== w) openPointers.set(rel, [...(openPointers.get(rel) ?? []), w]);
    }
  }
  // 코드 파일 주석이 기록 이름을 가리키는 줄 수. 기록을 지우면 그 주석이 끊긴다. 후보에만 한 번 읽는다.
  let codeTexts = null;
  const codeRefCount = (name) => {
    codeTexts ??= listFiles(repo).filter((f) => TEXT_EXT.test(f) && !f.endsWith('.md')).map((f) => lines(read(path.join(repo, f))));
    const re = new RegExp(`(?<![\\w-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`);
    return codeTexts.reduce((n, ls) => n + ls.filter((l) => re.test(l)).length, 0);
  };
  for (const f of work) {
    const text = texts.get(f);
    const open = (text.match(/^\s*[-*]\s*\[ \]/gm) ?? []).length;
    const refs = countRefs(repo, f, canonical);
    const marker = sessionMarker(text, projectsRoot, days, now);
    const dec = open === 0 ? decisionDocs(text, f) : null;
    const name = path.basename(f, '.md').replace(/-progress$/, '');
    const br = branchState(repo, name);
    const age = ageOf(repo, f, now);
    const waiting = waitingState(text, now);
    const item = { kind: '작업 기록', path: f, refs: refs.count, refFiles: refs.where, pointedByOpen: [...new Set(openPointers.get(f) ?? [])], session: marker, openBoxes: open, undecided: dec ? (dec.empty ? `${dec.rel} ${dec.unrelated ? '이 기록과 걸린 줄 없음' : '비었음'}` : `${dec.rel} ${dec.lines}줄 남음`) : open === 0 ? '결정 문서 절 못 찾음' : '-', blockedByUndecided: !!dec && !dec.empty, branch: br, ageDays: ageDays(age.at, now), ageSource: age.source, waiting };
    workItems.push(item);
    const ok = !waiting && item.refs === 0 && marker.state !== '쓰는 중' && open === 0 && !item.blockedByUndecided && br.state !== '머지 안 됨' && item.pointedByOpen.length === 0;
    if (ok) { item.codeRefs = codeRefCount(name); finished.push(item); }
    // 열린 칸이 없어도 정본이 가리키거나 결정 문서에 미정 줄이 남아 다 쓴 기록 후보가 못 된 기록은 어느 목록에도 안 올라 끝난 채 쌓였다.
    if (waiting !== 'dated' && item.ageDays > (waiting ? Math.max(days, WAIT_DAYS) : days) && marker.state !== '쓰는 중' && (open > 0 || !ok)) stalled.push({ ...item, why: open > 0 ? `열린 칸 ${open}` : [item.refs ? `정본이 가리킴 ${item.refs}` : '', item.blockedByUndecided ? `미정 ${item.undecided}` : '', item.pointedByOpen.length ? '열린 기록이 가리킴' : '', br.state === '머지 안 됨' ? '브랜치 머지 안 됨' : ''].filter(Boolean).join(', ') || '열린 칸 0' });
  }
  // git 밖 작업 폴더의 하위 폴더
  const tempRoot = path.join(repo, 'docs', '_temp');
  try {
    for (const e of fs.readdirSync(tempRoot, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const rel = `docs/_temp/${e.name}`;
      const refs = countRefs(repo, rel, canonical);
      const br = branchState(repo, e.name);
      const at = newestMtime(path.join(tempRoot, e.name));
      const item = { kind: '임시 작업 폴더', path: `${rel}/`, refs: refs.count, refFiles: refs.where, session: { state: '표지 없음' }, openBoxes: null, undecided: '-', blockedByUndecided: false, branch: br, ageDays: ageDays(at, now), ageSource: '폴더 안 최근 수정', waiting: false };
      workItems.push(item);
      if (item.refs === 0 && br.state !== '머지 안 됨') finished.push(item);
    }
  } catch { /* 임시 작업 폴더 없음 */ }

  // 부푼 문서
  const bloated = [];
  const bloatTargets = files.filter((f) => !work.includes(f) && !/(?:^|\/)worktrees\//.test(f) && !CHANGELOG.test(f) && (DECISION_MARK.test(texts.get(f)) || /decision|결정/i.test(path.basename(f)) || path.basename(f) === 'CLAUDE.md' || /(?:^|\/)rules\/[^/]+\.md$/.test(f)));
  for (const f of bloatTargets) {
    const text = texts.get(f);
    const bytes = Buffer.byteLength(text);
    const ev = sections(text).filter((s) => /근거/.test(s.title) && !sections(text).some((p) => p !== s && p.level < s.level && /근거/.test(p.title) && p.text.includes(s.text)));
    const evChars = ev.reduce((a, s) => a + s.text.length, 0);
    const quotes = (text.match(/「[^」\n]*」/g) ?? []).length;
    const longRows = lines(text).filter((l) => /^\s*\|/.test(l) && l.length > THRESHOLD.longRow).length;
    const ratio = text.length ? evChars / text.length : 0;
    const why = [];
    if (bytes > THRESHOLD.bytes) why.push(`${bytes}바이트`);
    if (bytes > 2000 && ratio > THRESHOLD.evidenceRatio) why.push(`근거 절 ${(ratio * 100).toFixed(0)}%`);
    if (quotes > THRESHOLD.quotes) why.push(`「」 ${quotes}개`);
    if (longRows >= THRESHOLD.longRowCount) why.push(`${THRESHOLD.longRow}자 넘는 표 행 ${longRows}개`);
    if (why.length) bloated.push({ path: f, bytes, evidenceRatio: Number(ratio.toFixed(2)), quotes, longRows, why });
  }

  // 끊긴 경로와 정본이 git 밖을 가리키는 줄
  const broken = [];
  const outside = [];
  const byName = new Set(files.map((f) => path.basename(f)));
  // 경로 끝 마디를 이어 붙인 모든 꼴(docs/a/b.md면 b.md, a/b.md, docs/a/b.md). 문서가 docs/ 같은 윗 폴더를 떼고 적은 경로도 같은 경로로 본다.
  const suffixes = new Set();
  const dirSuffixes = new Set();
  for (const f of listFiles(repo)) {
    const segs = f.split('/');
    for (let i = 0; i < segs.length; i++) suffixes.add(segs.slice(i).join('/'));
    for (let n = 1; n < segs.length; n++) for (let i = 0; i + n <= segs.length - 1; i++) dirSuffixes.add(segs.slice(i, i + n).join('/'));
  }
  const topDirs = new Set(listFiles(repo).filter((f) => f.includes('/')).map((f) => f.split('/')[0]));
  const rooted = (t) => t.startsWith('~/') || (t.startsWith('/') && t.startsWith(repo + '/')) || (!t.startsWith('/') && t.includes('/') && topDirs.has(t.replace(/^\.\//, '').split('/')[0]));
  const pending = [];
  const staleProps = [];
  for (const c of canonical) {
    // 제안 목록은 DOC_WRITING 「문서 종류」가 기록물로 정한 문서라, 지난 회고 메모에 남은 옛 경로를 끊김으로 세지 않는다.
    // 대신 결과 줄이 없고 묻기 줄도 없는 열린 항목은 나이로 세어 밀린 제안으로 띄운다(개인용에서 처리할 주인이 없어 쌓이던 것).
    if (PROPOSALS.test(c.rel)) {
      const r = staleProposals(c.text, { now: new Date(now) });
      for (const i of r.items) staleProps.push({ doc: c.rel, title: i.title, days: i.days });
      continue;
    }
    let inFence = false;
    c.lines.forEach((l, i) => {
      if (/^\s*```/.test(l)) { inFence = !inFence; return; }
      if (inFence) return;
      for (const t of pathTokens(l)) {
        const bare = !t.includes('/');
        const hit = bare ? byName.has(t) || suffixes.has(t) || fs.existsSync(path.join(repo, path.dirname(c.rel), t)) : suffixes.has(t.replace(/^\.\//, '').replace(/\/$/, '')) || dirSuffixes.has(t.replace(/\/$/, '')) || !!resolveDocRef(repo, c.rel, t, [path.join(repo, path.dirname(c.rel)), repo, path.join(repo, 'docs'), path.join(repo, 'docs', path.dirname(path.relative('docs', c.rel)))]);
        const backticked = l.includes(`\`${t}`);
        // 확장자가 있는 백틱 경로 가운데 기준이 분명한 것(~/, 저장소 안 절대 경로, 저장소 맨 위 폴더로 시작하는 경로)만 끊김으로 본다.
        // 파일 이름만 적은 것과 기준 폴더를 모르는 상대 경로(스킬 폴더 기준의 scripts/ 등)는 맞는지 가를 수 없어 세지 않는다. 첫 실측에서 끊김의 2/3가 이 꼴의 오탐이었다.
        // 같은 줄에 「(만들 파일)」처럼 아직 없는 계획 파일임을 밝힌 표시가 있으면 끊긴 것이 아니다(계획서가 만들 파일 경로를 적은 열한 곳을 회고가 매번 올렸다).
        // 홈 아래 점 폴더(설정 폴더 밖)는 프로그램이 돌며 만드는 설정과 캐시 자리라 이 컴퓨터에 없어도 끊긴 것이 아니다.
        const runtimeHome = t.startsWith('~/.') && !t.startsWith('~/.claude/');
        if (!hit && backticked && /\.[A-Za-z]{1,5}$/.test(t) && rooted(t) && !runtimeHome && !PLANNED_FILE.test(l) && !runtimeRecord(t) && !conditional(l, t) && !producedByCode(repo, t, t.startsWith('~/') ? os.homedir() : repo)) broken.push({ doc: c.rel, line: i + 1, ref: t });
        if (hit && !bare && t.endsWith('.md')) for (const sec of missingSections(repo, c.rel, t, l)) broken.push({ doc: c.rel, line: i + 1, ref: `${t} 「${sec}」` });
        if (!t.endsWith('/') && t.includes('/')) {
          const abs = t.startsWith('~/') ? path.join(os.homedir(), t.slice(2)) : t;
          const bases = path.isAbsolute(abs) ? [] : ['', 'docs', path.dirname(c.rel)];
          if (path.isAbsolute(abs)) { if (abs.startsWith(repo + '/')) pending.push({ doc: c.rel, line: i + 1, ref: t, rel: path.relative(repo, abs), base: '', head: path.relative(repo, abs).split('/')[0] }); }
          else for (const b of bases) pending.push({ doc: c.rel, line: i + 1, ref: t, rel: path.join(b, t), base: b, head: t.replace(/^\.\//, '').split('/')[0], local: b !== '' && b !== 'docs' });
        }
      }
      for (const ref of testRefs(repo, c.rel, l)) broken.push({ doc: c.rel, line: i + 1, ref });
    });
  }
  const ign = gitIgnored(repo, [...new Set(pending.map((p) => p.rel))]);
  // git이 보지 않는 경로는 이 저장소에 있을 수 없는 파일이라 끊김이 아니다(위 「git 밖을 가리킴」으로만 센다).
  const ignoredRefs = new Set(pending.filter((p) => !p.local && ign.has(p.rel)).map((p) => `${p.doc}\0${p.line}\0${p.ref}`));
  for (let i = broken.length - 1; i >= 0; i--) if (ignoredRefs.has(`${broken[i].doc}\0${broken[i].line}\0${broken[i].ref}`)) broken.splice(i, 1);
  // 「git 밖을 가리킴」은 가리킨 자리가 이 저장소 안에서 git이 안 보는 곳일 때만 센다. 문서 폴더 기준으로 git이 보는 파일이 있으면 아니고,
  // 경로 첫 마디가 어느 기준 폴더에도 없으면 다른 기준(프로젝트, 스킬을 쓰는 폴더)의 경로이거나 경로가 아닌 글(A/B/C)이라 세지 않는다.
  // 저장소 전체를 무시하고 몇 곳만 허용하는 설치본에서는 없는 경로가 모두 무시됨으로 나와, 이 둘을 안 거르면 헛것만 쌓인다.
  const groups = new Map();
  for (const p of pending) {
    const k = `${p.doc}\0${p.line}\0${p.ref}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(p);
  }
  const on = (rel) => fs.existsSync(path.join(repo, rel));
  for (const ps of groups.values()) {
    if (ps.some((p) => on(p.rel) && !ign.has(p.rel)) || ps[0].ref.startsWith('.git/') || LOCAL_ONLY.test(ps[0].ref) || ps[0].ref.split('/').some((seg) => GENERATED_DIR.has(seg))) continue;
    if (ps.some((p) => ign.has(p.rel) && on(path.join(p.base, p.head)))) outside.push({ doc: ps[0].doc, line: ps[0].line, ref: ps[0].ref });
  }

  // 재기만 하는 지표
  const lineTotal = [...texts.values()].reduce((a, t) => a + (t ? t.replace(/\n$/, '').split('\n').length : 0), 0);
  const metrics = { [`문서 줄 수 ${repo}`]: lineTotal, ...Object.fromEntries(Object.entries(extraMetrics).map(([k, v]) => [`${k} ${repo}`, v])) };

  const backups = stackedBackups(repo);
  return { repo, workItems, finished, stalled, bloated, broken, outside, backups, staleProps, metrics };
}

// 워크트리는 잠깐 쓰고 지우는 사본이라 그 경로의 지표는 견줄 기준이 못 된다.
const WORKTREE_KEY = /\/worktrees\//;
// 늘어난 지표는 fresh에도 넣어(again 표시) 부르는 쪽이 이번 값을 기록하게 한다. 처음 남긴 값과만 견주면 --record 없이는 점검마다 같은 건이 다시 잡혔다.
export function compareMetrics(metrics, historyFile) {
  const rows = historyRows(historyFile).filter((c) => c[1] === '지표');
  const rose = [];
  const fresh = [];
  for (const [key, value] of Object.entries(metrics)) {
    if (WORKTREE_KEY.test(key)) continue;
    const prev = rows.filter((c) => c[2] === key).at(-1);
    if (!prev) { fresh.push({ key, value }); continue; }
    const before = Number(prev[3]);
    if (Number.isFinite(before) && value > before) { rose.push({ key, before, value, since: prev[0] }); fresh.push({ key, value, again: true }); }
  }
  return { rose, fresh };
}

export function appendHistory(historyFile, rows) {
  rows = rows.filter((r) => !(r[1] === '지표' && WORKTREE_KEY.test(r[2])));
  if (!rows.length) return;
  fs.mkdirSync(path.dirname(historyFile), { recursive: true });
  const exists = fs.existsSync(historyFile) && read(historyFile).trim() !== '';
  fs.appendFileSync(historyFile, (exists ? '' : HISTORY_HEADER + '\n') + rows.map((r) => r.join('\t')).join('\n') + '\n');
}

// 회고 합계 기록(종류 「합계」)의 값 목록, 오래된 것부터.
export function totalsHistory(historyFile) {
  return historyRows(historyFile).filter((c) => c[1] === '합계').map((c) => ({ at: c[0], value: Number(c[3]), memo: c[4] ?? '' })).filter((r) => Number.isFinite(r.value));
}

// 합계가 앞 두 회고 값보다 줄지 않았으면 공통 뿌리 문장 없이는 넘기지 않는다. 앞 기록이 둘 안 되면 통과한다.
export function totalGate(total, prior, root) {
  if (prior.length < 2) return { ok: true, reason: '앞 기록이 둘 안 되어 문턱을 적용하지 않음' };
  const [p2, p1] = prior.slice(-2);
  if (total < p1.value || total < p2.value) return { ok: true, reason: `앞 두 회고(${p2.value}, ${p1.value}) 가운데 하나보다 줆` };
  if (root && root.trim()) return { ok: true, reason: '줄지 않았으나 공통 뿌리 문장이 있음' };
  return { ok: false, reason: `탐지 합계 ${total}가 앞 두 회고(${p2.value}, ${p1.value})보다 줄지 않았습니다. 낱건을 고치지 말고 공통 뿌리를 찾아 --root "<공통 뿌리 문장>"을 함께 주세요.` };
}

// 「규칙은」 줄이 규칙 자리 표시인지. 「규칙은」 뒤에 경로(슬래시가 든 낱말)나 백틱 안 파일 이름이 있을 때만 표시로 센다.
// 왜: 본문의 「규칙은 고칠 수 있음」 같은 문장이 표시로 통과해 규칙 자리 없는 메모리가 안 잡혔다.
// 전제: 문서 이름만 적은 자리(GUIDE.md)는 백틱이나 확장자가 있어야 센다. 맨 낱말은 문장과 못 가른다.
export function hasRulePlace(line) {
  for (const m of line.matchAll(/규칙은/g)) {
    const rest = line.slice(m.index);
    if (pathTokens(rest).some((t) => t.includes('/') || /\.[A-Za-z]{1,5}$/.test(t))) return true;
  }
  return false;
}

// 규칙 줄에서 문서 경로 뒤에 붙은 「절」 이름들.
function sectionRefs(line, token) {
  const esc = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`${esc}\`?(?:의|와|과)?[ \t]*(?:§(\\d+)[ \t]*)?(?:「([^」\n]+)」)?`, 'g');
  return [...line.matchAll(re)].map((m) => (m[2] ? m[2].trim().replace(/^#+\s*/, '') : m[1] ? { num: m[1] } : null)).filter(Boolean);
}

// 가리킨 절들의 마지막 고침 시각(ms). 절을 못 찾거나 줄별 기록을 못 읽으면 파일 전체의 마지막 커밋으로 본다.
function ruleChangedAt(file, secNames) {
  const dir = path.dirname(file);
  const whole = Number(gitOut(dir, ['log', '-1', '--format=%ct', '--', file]).trim()) * 1000;
  if (!secNames.length || !whole) return whole;
  const text = read(file);
  const all = lines(text);
  let best = 0;
  for (const name of secNames) {
    const at = all.findIndex((l) => /^#{1,6}\s/.test(l) && (typeof name === 'string' ? l.includes(name) : new RegExp(`^#{1,6}\\s+(?:§\\s*)?${name.num}(?:[.\\s)]|$)`).test(l)));
    if (at < 0) return whole;
    const level = /^#+/.exec(all[at])[0].length;
    let end = all.length;
    for (let i = at + 1; i < all.length; i++) { const m = /^(#{1,6})\s/.exec(all[i]); if (m && m[1].length <= level) { end = i; break; } }
    const out = gitOut(dir, ['blame', '--porcelain', '-L', `${at + 1},${end}`, '--', file]);
    const times = [...out.matchAll(/^committer-time (\d+)$/gm)].map((m) => Number(m[1]) * 1000);
    if (!times.length) return whole;
    best = Math.max(best, ...times);
  }
  return best;
}

// 메모리 폴더 점검.
// since: 앞 회고 경계 시각(ms). 그 뒤에 커밋된 규칙만 어긋남 의심으로 낸다. 앞 회고가 이미 읽고 판정한 것을 회고마다 다시 읽지 않게 하려는 것이다.
export function analyzeMemory(dir, { repos = [], now = Date.now(), since = 0 } = {}) {
  const home = os.homedir();
  const out = { dir, broken: [], noRuleMark: [], index: null, orphanIndex: [], unlisted: [], expired: [], mismatch: [] };
  let names = [];
  try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.md')); } catch { return out; }
  const indexText = read(path.join(dir, 'MEMORY.md'));
  if (indexText) out.index = { lines: lines(indexText).filter((l) => l.trim()).length, bytes: Buffer.byteLength(indexText) };
  const listed = new Set([...indexText.matchAll(/\]\(([^)\s]+\.md)\)/g)].map((m) => m[1]));
  for (const f of listed) if (!fs.existsSync(path.join(dir, f))) out.orphanIndex.push(f);
  const bases = [path.join(home, '.claude', 'docs'), path.join(home, '.claude'), ...repos, ...repos.map((r) => path.join(r, 'docs'))];
  const today = new Date(now).toISOString().slice(0, 10);
  const entryOf = (f) => lines(indexText).find((l) => l.includes(`(${f})`)) ?? '';
  for (const f of names) {
    if (f === 'MEMORY.md') continue;
    if (!listed.has(f)) out.unlisted.push(f);
    const full = path.join(dir, f);
    const text = read(full);
    const mtime = fs.statSync(full).mtimeMs;
    for (const [i, l] of lines(text).entries()) {
      for (const m of l.matchAll(/`([^`\n]+)`/g)) {
        const t = cleanToken(m[1]);
        if (!t || !/\.[A-Za-z]{1,5}$/.test(t) || !t.includes('/')) continue;
        const hit = t.startsWith('~/') || path.isAbsolute(t) ? fs.existsSync(t.startsWith('~/') ? path.join(home, t.slice(2)) : t) : bases.some((b) => fs.existsSync(path.join(b, t)));
        if (!hit) out.broken.push({ file: f, line: i + 1, ref: t });
      }
    }
    const ruleLine = lines(text + '\n' + entryOf(f)).filter(hasRulePlace);
    if (!ruleLine.length && !/문서 자리 없음/.test(text + entryOf(f))) out.noRuleMark.push(f);
    const exp = /유효:\s*(\d{4}-\d{2}-\d{2})/.exec(head(text, 12));
    if (exp && exp[1] < today) out.expired.push({ file: f, until: exp[1] });
    const seenRule = new Set();
    for (const l of ruleLine) {
      for (const t of pathTokens(l.slice(l.indexOf('규칙은')))) {
        if (!/\.md$/.test(t)) continue;
        const p = t.startsWith('~/') ? path.join(home, t.slice(2)) : path.isAbsolute(t) ? t : bases.map((b) => path.join(b, t)).find((x) => fs.existsSync(x));
        if (!p || !fs.existsSync(p)) continue;
        if (seenRule.has(p)) continue;
        seenRule.add(p);
        const ct = ruleChangedAt(p, sectionRefs(l, t)) ;
        if (ct && ct > mtime && ct > since) out.mismatch.push({ file: f, rule: p, ruleCommit: new Date(ct).toISOString().slice(0, 10), memoryModified: new Date(mtime).toISOString().slice(0, 10) });
      }
    }
  }
  return out;
}

// 고침 기록(fixes.tsv)의 뿌리와 고친 곳이 지금 없는 파일을 가리키는 줄을 파일별로 묶는다. 기록은 고치지 않고 읽기만 한다.
// 까닭: 파일을 옮기거나 지운 뒤 고침 기록이 옛 경로를 가리키면 뿌리 묶음과 효과 표가 이어지지 않는데 지금까지 아무도 세지 않았다.
// 전제: 상대 경로는 그 프로젝트 루트와 설치 폴더(~/.claude) 어디에도 없을 때만 없다고 본다(범위를 잘못 적은 프로젝트 줄이 설치 폴더 파일을 가리키는 일이 있어서). 뿌리가 「장치 없음: …」이거나 고친 곳이 확장자 있는 파일 경로가 아니면(예: 「선택지 1#자리」) 파일이 아니라고 보고 건너뛴다.
export function staleFixTargets(fixes, { claudeDir, home = os.homedir(), exists = fs.existsSync, projectOf = (p) => p, kitDir = '', moved = () => null, tempDirs = [] } = {}) {
  const found = new Map();
  // 끝낸 진행 기록과 임시 자리는 지우는 것이 정리라, 그 자리를 가리킨 줄을 없는 파일로 세면 정리할수록 숫자가 는다.
  const temp = tempDirs.map((d) => d.replace(/^\/+|\/+$/g, '')).filter(Boolean);
  const transient = (file) => /(?:^|\/)plan\/work\//.test(file) || /-progress\.md$/.test(file) || /(?:^|\/)scratchpad\//.test(file) || /^(?:\/private)?\/tmp\//.test(file) || temp.some((d) => file.startsWith(`${d}/`) || file.includes(`/${d}/`));
  const note = (f, raw, kind) => {
    const file = fixFileOf(raw);
    if (!file || transient(file)) return;
    if (fixFileCandidates(file, f.project, { claudeDir, home, projectOf, kitDir }).some((c) => exists(c))) return;
    // 옮겨진 파일(커밋 기록에서 옛 경로가 새 경로로 이어짐)은 효과 표가 새 경로로 읽으니 없는 파일이 아니라 옮겨진 것으로 센다. 지운 파일은 「지운 자리」로 따로 센다.
    const where = moved(file);
    const status = where ? where.kind : 'missing';
    const e = found.get(file) ?? { file, roots: 0, wheres: 0, status, to: where?.to ?? null, hash: where?.hash ?? null };
    e[kind]++;
    found.set(file, e);
  };
  for (const f of fixes) {
    if (f.root && !f.root.startsWith('장치 없음')) note(f, f.root, 'roots');
    note(f, f.where, 'wheres');
  }
  const sorted = [...found.values()].sort((a, b) => b.roots + b.wheres - (a.roots + a.wheres) || a.file.localeCompare(b.file));
  const by = (status) => sorted.filter((x) => x.status === status);
  const missing = by('missing');
  const sum = (list) => list.reduce((n, x) => n + x.roots + x.wheres, 0);
  return { files: missing, lines: sum(missing), moved: by('moved'), movedLines: sum(by('moved')), gone: by('deleted'), goneLines: sum(by('deleted')) };
}

export function countsOf(result) {
  const sum = (f) => result.repos.reduce((a, r) => a + f(r), 0);
  const mem = (f) => result.memories.reduce((a, m) => a + f(m), 0);
  const counts = {
    '다 쓴 기록 후보': sum((r) => r.finished.length),
    '멈춘 진행 기록': sum((r) => r.stalled.length),
    '부푼 문서': sum((r) => r.bloated.length),
    '끊긴 경로': sum((r) => r.broken.length),
    '정본이 git 밖을 가리킴': sum((r) => r.outside.length),
    '밀린 제안': sum((r) => (r.staleProps ?? []).length),
    '쌓인 백업': sum((r) => (r.backups ?? []).reduce((n, g) => n + g.older.length, 0)),
    '고침 기록의 없는 파일': (result.staleFixes?.files ?? []).length,
    '고침 기록 없는 장치 고침': (result.deviceCommits?.fix ?? []).length,
    '재기만 하는 지표': result.rose.length,
    '메모리 끊긴 경로': mem((m) => m.broken.length),
    '메모리 규칙 자리 표시 없음': mem((m) => m.noRuleMark.length),
    '메모리 목록 어긋남': mem((m) => m.orphanIndex.length + m.unlisted.length),
    '메모리 유효 기한 지남': mem((m) => m.expired.length),
    '메모리 규칙 어긋남 의심': mem((m) => m.mismatch.length),
  };
  // 고침 기록의 없는 파일은 덧붙이기만 하는 기록의 옛 줄이라 고쳐서 줄일 수 없어, 수는 보이되 합계에서 뺀다.
  // 왜: 합계 28건 가운데 15건이 이것이라 회고 세 번이 같은 뿌리만 다시 적었고, 정리로 줄어든 몫이 합계에 드러나지 않았다.
  const total = Object.entries(counts).reduce((a, [k, v]) => a + (k === '고침 기록의 없는 파일' ? 0 : v), 0);
  return { counts, total };
}

export function formatHealth(result, { days }) {
  const out = [];
  const { counts, total } = countsOf(result);
  for (const r of result.repos) {
    out.push(`\n== ${r.repo}`);
    out.push(`다 쓴 기록 후보 ${r.finished.length}개 (작업 기록 ${r.workItems.length}개 가운데. 조건: 정본이 가리키는 줄 0, 열린 칸이 있는 다른 작업 기록이 가리키지 않음, 쓰는 중 아님, 열린 칸 0과 미정 절 비음, 이어진 브랜치가 머지 안 된 것 아님)`);
    for (const w of r.finished) out.push(`  - ${w.path}: 정본이 가리키는 줄 ${w.refs}, 세션 ${w.session.state}, 열린 칸 ${w.openBoxes ?? '-'}, 미정 절 ${w.undecided},${w.codeRefs ? ` 코드가 가리키는 줄 ${w.codeRefs},` : ''} ${w.branch.branch} ${w.branch.state}, 나이 ${w.ageDays}일(${w.ageSource})`);
    const held = r.workItems.filter((w) => w.pointedByOpen?.length && w.refs === 0 && w.openBoxes === 0);
    if (held.length) out.push(`  열린 진행 기록이 가리켜 뺀 것 ${held.length}개: ${held.slice(0, 6).map((w) => path.basename(w.path)).join(', ')}${held.length > 6 ? ' …' : ''}`);
    out.push(`멈춘 진행 기록 ${r.stalled.length}개 (열린 칸이 있거나 다 쓴 기록 후보가 못 된 채 ${days}일 넘게 안 바뀜, 「기다림:」 줄은 아직 안 온 날짜가 있으면 빼고 그 밖에는 7일 넘게 안 바뀌면 셈. 끝났으면 남길 사실을 정본으로 옮기고 가리킴을 고친 뒤 지운다)`);
    for (const w of r.stalled) out.push(`  - ${w.path}: ${w.why}, ${w.ageDays}일 전(${w.ageSource}), 세션 ${w.session.state}`);
    out.push(`부푼 문서 ${r.bloated.length}개`);
    for (const b of r.bloated) out.push(`  - ${b.path}: ${b.why.join(', ')} (바이트 ${b.bytes}, 근거 절 ${(b.evidenceRatio * 100).toFixed(0)}%, 「」 ${b.quotes}, 긴 표 행 ${b.longRows})`);
    const sp = r.staleProps ?? [];
    out.push(`${staleProposalsText({ items: sp, oldest: Math.max(0, ...sp.map((x) => x.days)) })} (제안 목록에서 결과 줄과 묻기 줄이 없는 열린 항목, 회고가 그 자리에서 처리할 것)`);
    for (const x of sp.slice(0, 15)) out.push(`  - ${x.doc}: ${x.title} (${x.days}일)`);
    const bk = r.backups ?? [];
    out.push(`쌓인 백업 ${bk.reduce((n, g) => n + g.older.length, 0)}개 (같은 꼴 이름에서 가장 새것 하나만 남길 후보)`);
    for (const g of bk) out.push(`  - ${g.pattern}: ${g.older.length + 1}개, 남길 것 ${g.keep}`);
    out.push(`끊긴 경로 ${r.broken.length}개`);
    for (const b of r.broken.slice(0, 15)) out.push(`  - ${b.doc}:${b.line} \`${b.ref}\``);
    if (r.broken.length > 15) out.push(`  ... 외 ${r.broken.length - 15}개 (--json으로 전부)`);
    out.push(`정본이 git 밖을 가리키는 줄 ${r.outside.length}개`);
    for (const b of r.outside.slice(0, 15)) out.push(`  - ${b.doc}:${b.line} \`${b.ref}\``);
    if (r.outside.length > 15) out.push(`  ... 외 ${r.outside.length - 15}개 (--json으로 전부)`);
  }
  const sf = result.staleFixes ?? { files: [], lines: 0, moved: [], movedLines: 0, gone: [], goneLines: 0 };
  out.push('\n== 고침 기록');
  out.push(`지금 없는 파일을 뿌리나 고친 곳으로 가리키고 git 기록에서도 옮긴 곳을 못 찾은 고침 기록 ${sf.lines}줄, 파일 ${sf.files.length}개 (읽기만 하고 고치지 않음)`);
  for (const x of sf.files.slice(0, 15)) out.push(`  - ${x.file}: 뿌리 ${x.roots}줄, 고친 곳 ${x.wheres}줄`);
  if (sf.files.length > 15) out.push(`  ... 외 ${sf.files.length - 15}개 (--json으로 전부)`);
  out.push(`  옮겨진 파일 ${(sf.moved ?? []).length}개, ${sf.movedLines ?? 0}줄 (효과 표와 처리할 것이 새 경로로 접어 읽음, 줄은 그대로)`);
  for (const x of (sf.moved ?? []).slice(0, 8)) out.push(`    - ${x.file} -> ${x.to} (${String(x.hash).slice(0, 7)})`);
  out.push(`  지운 파일 ${(sf.gone ?? []).length}개, ${sf.goneLines ?? 0}줄 (처리할 것에 「지운 자리」로 붙음. 회고가 대신 막는 장치를 보고 유지나 무관으로 닫음)`);
  for (const x of (sf.gone ?? []).slice(0, 8)) out.push(`    - ${x.file} (${String(x.hash).slice(0, 7)}에서 지움)`);
  const dc = result.deviceCommits;
  if (dc) {
    out.push(`고침 기록이 가리키지 않는 장치 고침 커밋 ${dc.fix.length}개 (최근 ${result.deviceDays ?? 3}일 가운데 해시 안내가 깔린 뒤 커밋만, 고친 장치 파일마다 메모에 커밋 해시가 있고 고친 곳이나 뿌리가 그 파일인 줄이 있어야 가리킨 것으로 봄. 처리는 fix-log.js judge의 처리할 것)`);
    for (const c of dc.fix.slice(0, 10)) out.push(`  - ${c.short} ${c.subject.slice(0, 60)} (${c.files.slice(0, 3).map((f) => f.split('/').pop()).join(', ')}${c.files.length > 3 ? ' 외' : ''})`);
    if (dc.fix.length > 10) out.push(`  ... 외 ${dc.fix.length - 10}개 (--json으로 전부)`);
    if (dc.rootless?.length) out.push(`  뿌리 없는 고침 줄로만 닫힌 커밋 ${dc.rootless.length}개 (재발을 잴 수 없음, 처리할 것 건수에는 넣지 않음): ${dc.rootless.slice(0, 8).map((c) => c.short).join(', ')}`);
    out.push(`  확인 후보 ${dc.featHook.length}개 (feat 접두어지만 막는 훅을 고친 커밋이라 놓친 경우를 고쳤으면 기록. 처리할 것 건수에는 넣지 않음)${dc.featHook.length ? `: ${dc.featHook.slice(0, 8).map((c) => c.short).join(', ')}` : ''}`);
  }
  out.push('\n== 재기만 하는 지표');
  out.push(`앞 기록보다 늘어난 지표 ${result.rose.length}개`);
  for (const x of result.rose) out.push(`  - ${x.key}: ${x.before} -> ${x.value} (${x.since} 기록 대비)`);
  const firstSeen = result.seeded.filter((x) => !x.again);
  if (firstSeen.length) out.push(`  처음 보는 지표 ${firstSeen.length}개는 이번 값을 기록해 다음부터 견줍니다.`);
  for (const m of result.memories) {
    out.push(`\n== 메모리 ${m.dir}`);
    if (m.index) out.push(`목록 파일: ${m.index.lines}줄, ${m.index.bytes}바이트`);
    out.push(`끊긴 경로 ${m.broken.length}개`);
    for (const b of m.broken.slice(0, 15)) out.push(`  - ${b.file}:${b.line} \`${b.ref}\``);
    out.push(`「규칙은 <경로>」도 「문서 자리 없음」도 없는 파일 ${m.noRuleMark.length}개${m.noRuleMark.length ? ': ' + m.noRuleMark.slice(0, 10).join(', ') : ''}`);
    out.push(`목록 어긋남: 목록에만 있음 ${m.orphanIndex.length}${m.orphanIndex.length ? '(' + m.orphanIndex.join(', ') + ')' : ''}, 파일만 있음 ${m.unlisted.length}${m.unlisted.length ? '(' + m.unlisted.join(', ') + ')' : ''}`);
    out.push(`유효 기한 지남 ${m.expired.length}개${m.expired.map((e) => ` ${e.file}(${e.until})`).join('')}`);
    out.push(`가리키는 규칙이 더 새것(어긋남 의심, 판정은 사람) ${m.mismatch.length}개`);
    for (const x of m.mismatch.slice(0, 15)) out.push(`  - ${x.file}: 규칙 ${x.rule} 커밋 ${x.ruleCommit}, 메모리 수정 ${x.memoryModified}`);
  }
  out.push(`\n합계 ${total}건: ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  return out.join('\n');
}
