import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Claude Code가 설정 폴더를 CLAUDE_CONFIG_DIR로 옮겨 쓰면 대화 기록도 그 아래에 쌓이므로 같은 변수를 따른다.
export const CLAUDE_DIR = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
// 대화 기록(*.jsonl)은 프로젝트마다 이 아래 폴더에 따로 쌓인다.
export const PROJECTS_ROOT = path.join(CLAUDE_DIR, 'projects');
// 기록은 프로젝트와 상관없이 한 곳에 모은다. 환경 변수는 실제 기록을 건드리지 않고 시험하려는 용도다.
export const RECORDS_DIR = process.env.SUBAGENT_RECORDS_DIR ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'records');
// 모델 배정 표가 있는 문서. 회고는 읽기만 한다. 환경 변수는 다른 표로 시험하려는 용도다.
export const GUIDE_FILE = process.env.SUBAGENT_GUIDE_FILE ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'SUBAGENT_GUIDE.md');
// 서브에이전트 정의(<정의>.md)가 있는 폴더. 환경 변수는 설치본을 건드리지 않고 시험하려는 용도다.
export const AGENTS_DIR = process.env.SUBAGENT_AGENTS_DIR ?? path.join(CLAUDE_DIR, 'agents');
// 회고 방식 설정. 기록 폴더처럼 스크립트 폴더 옆에 있어 설치 위치(CLAUDE_CONFIG_DIR 포함)를 그대로 따른다. 환경 변수는 설치본을 건드리지 않고 시험하려는 용도다.
export const CONFIG_FILE = process.env.SUBAGENT_CONFIG_FILE ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'config.json');
const HEAD_BYTES = 16384;

// Claude Code는 이 기간(일)이 지난 세션 기록을 지운다. 회고가 이 기간 안에 돌지 못하면 그 사이 정정이 사라진다.
export const DEFAULT_RETENTION_DAYS = 30;
// 기록은 프로젝트와 상관없이 모이므로 프로젝트 설정은 읽지 않는다. 공식 사용자 범위는 settings.json뿐이고 이 폴더의 settings.local.json은
// 설정 폴더가 세션의 프로젝트 .claude와 같은 폴더일 때(예: CLAUDE_CONFIG_DIR 없이 홈 폴더에서 연 세션)만 프로젝트 로컬로 읽히는데,
// 어느 쪽이 실제로 적용됐는지 알 수 없다. 둘 다 유효하면 작은 값을 써서 회고를 일찍 묻는다. 큰 값을 쓰면 실제로는 더 짧게 지워지는 기록의 정정을 놓친다.
// 정수가 아니거나 1보다 작거나 파일이 깨졌으면 그 파일의 값은 없는 것으로 보고, 둘 다 없으면 기본값을 쓴다.
export function retentionDays(dir = CLAUDE_DIR) {
  const values = [];
  for (const name of ['settings.local.json', 'settings.json']) {
    try {
      const v = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))?.cleanupPeriodDays;
      if (Number.isInteger(v) && v >= 1) values.push(v);
    } catch {
      // 없거나 깨진 설정 파일은 건너뛴다.
    }
  }
  return values.length ? Math.min(...values) : DEFAULT_RETENTION_DAYS;
}

// 워크트리 세션은 프로젝트 루트 아래 `.claude/worktrees/<이름>`에서 시작하므로 그 꼬리를 떼야 본 프로젝트와 같은 값이 된다.
// Windows 경로는 구분자가 역슬래시라 둘 다 본다.
export const projectRoot = (cwd) => cwd.replace(/[\\/]\.claude[\\/]worktrees[\\/][^\\/]+([\\/].*)?$/, '');

// 프로젝트 폴더 이름이 바뀌면 설치 값(config.json)의 projectRenames에 [{ "from": 옛 경로, "to": 새 경로 }]로 적는다.
// 대화 기록 폴더, 메모리 폴더, 기록 줄의 프로젝트 칸은 옛 경로로 남아 있어, 새 경로로 고르는 곳이 옛 경로 몫까지 함께 읽게 하려는 것이다.
// 이름을 여러 번 바꿨으면 짝을 이어 적는다(a→b, b→c). 짝이 고리를 이루면 거기서 멈춘다.
const normDir = (p) => {
  const s = String(p ?? '').trim();
  if (!s) return '';
  const home = s === '~' || s.startsWith('~/') ? path.join(os.homedir(), s.slice(1)) : s;
  return home.length > 1 ? home.replace(/[\\/]+$/, '') : home;
};
let renameCache = null;
export function projectRenames(file = CONFIG_FILE) {
  if (file === CONFIG_FILE && renameCache) return renameCache;
  let list = [];
  try {
    const v = JSON.parse(fs.readFileSync(file, 'utf8'))?.projectRenames;
    if (Array.isArray(v)) list = v.map((r) => ({ from: normDir(r?.from), to: normDir(r?.to) })).filter((r) => r.from && r.to && r.from !== r.to);
  } catch {
    // 설정이 없거나 깨졌으면 이름 바뀜이 없는 것으로 본다.
  }
  if (file === CONFIG_FILE) renameCache = list;
  return list;
}
// 프로젝트 경로(워크트리 꼬리를 뗀 값)를 지금 이름으로 바꾼다. 짝에 없는 경로는 그대로다.
export function canonicalProject(p, renames = projectRenames()) {
  let cur = projectRoot(normDir(p));
  const seen = new Set();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const next = renames.find((r) => r.from === cur);
    if (!next) break;
    cur = next.to;
  }
  // 옛 이름으로 되돌린 고리(a→b, b→a)는 어느 쪽에서 들어와도 같은 이름이 되게, 고리 안의 가장 뒤 짝을 지금 이름으로 본다.
  if (cur && seen.has(cur) && renames.some((r) => r.from === cur)) {
    const last = renames.filter((r) => seen.has(r.from) && seen.has(r.to)).at(-1);
    if (last) return last.to;
  }
  return cur;
}
// 같은 프로젝트의 모든 이름(지금 이름이 맨 앞).
export function projectAliases(p, renames = projectRenames()) {
  const now = canonicalProject(p, renames);
  if (!now) return [];
  const names = new Set([now]);
  for (const r of renames) for (const x of [r.from, r.to]) if (canonicalProject(x, renames) === now) names.add(x);
  return [...names];
}
export const sameProject = (a, b, renames = projectRenames()) => {
  const x = canonicalProject(a, renames);
  return x ? x === canonicalProject(b, renames) : String(a ?? '') === String(b ?? '');
};

// 기록 파일이 CRLF로 저장돼 있어도 줄 끝에 \r이 남아 마지막 열 값이 달라지지 않게 한다.
export const LINE_BREAK = /\r?\n/;
export function splitLines(text) {
  const lines = text.split(LINE_BREAK);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

// 세션 기록 앞부분만 읽어 cwd를 찾는다. 폴더가 많아도 파일 전체를 읽지 않기 위해서다.
// 세션 중 cd로 cwd가 바뀌므로 맨 처음 값을 쓴다. 그래야 세션이 시작한 프로젝트로 모인다.
export function sessionCwd(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(HEAD_BYTES);
    const text = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, HEAD_BYTES, 0));
    for (const line of text.split(LINE_BREAK).slice(0, 20)) {
      try {
        const cwd = JSON.parse(line).cwd;
        if (typeof cwd === 'string') return cwd;
      } catch {
        // 앞부분만 읽어 마지막 줄이 잘렸을 수 있다.
      }
    }
  } catch {
    // 읽을 수 없는 파일은 건너뛴다.
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return null;
}

// 파일을 통째로 한 문자열로 읽지 않고 조각으로 읽는다. 까닭: 그림과 긴 도구 결과가 쌓인 대화 기록이 700MB를 넘어
// V8 문자열 한도(약 512MB)에 걸려 회고 추출이 통째로 멈췄다.
const JSONL_CHUNK = 16 * 1024 * 1024;
export function readJsonl(file) {
  const out = [];
  const push = (buf) => {
    const line = buf.toString('utf8').replace(/\r$/, '');
    if (!line) return;
    try {
      out.push(JSON.parse(line));
    } catch {
      // 잘린 줄과 깨진 줄은 건너뛴다.
    }
  };
  const fd = fs.openSync(file, 'r');
  try {
    const chunk = Buffer.allocUnsafe(JSONL_CHUNK);
    let rest = [];
    let n;
    while ((n = fs.readSync(fd, chunk, 0, JSONL_CHUNK, null)) > 0) {
      let start = 0;
      for (let i = chunk.indexOf(10, 0); i !== -1 && i < n; i = chunk.indexOf(10, start)) {
        push(Buffer.concat([...rest, chunk.subarray(start, i)]));
        rest = [];
        start = i + 1;
      }
      if (start < n) rest.push(Buffer.from(chunk.subarray(start, n)));
    }
    if (rest.length) push(Buffer.concat(rest));
  } finally {
    fs.closeSync(fd);
  }
  return out;
}

// 서브에이전트 대화 기록은 <세션>/subagents/ 바로 아래에, Workflow가 띄운 에이전트의 것은 <세션>/subagents/workflows/<실행>/ 아래에 쌓인다.
// 바로 아래만 보면 Workflow로 띄운 리뷰와 판정이 시간, 비용, 결과 집계에서 통째로 빠진다.
const namesIn = (dir) => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};
export const agentDirs = (subDir) => [subDir, ...namesIn(path.join(subDir, 'workflows')).map((run) => path.join(subDir, 'workflows', run))];
export const agentTranscripts = (subDir) =>
  agentDirs(subDir).flatMap((dir) => namesIn(dir).filter((f) => /^agent-.+\.jsonl$/.test(f)).map((f) => path.join(dir, f)));
export const findAgentTranscript = (subDir, agentId) =>
  agentDirs(subDir).map((dir) => path.join(dir, `agent-${agentId}.jsonl`)).find((f) => fs.existsSync(f)) ?? null;
// 에이전트 기록 파일이 딸린 세션 폴더(<프로젝트 폴더>/<세션>). subagents 폴더가 없는 자리의 파일은 두 단계 위로 본다.
export const agentSessionDir = (file) => {
  const at = file.lastIndexOf(`${path.sep}subagents${path.sep}`);
  return at < 0 ? path.dirname(path.dirname(file)) : file.slice(0, at);
};

// 대화 기록 폴더가 아직 없는 컴퓨터(설정 폴더만 있고 대화를 연 적이 없음)도 정상이라 빈 목록으로 돌려준다.
export function listSessions() {
  if (!fs.existsSync(PROJECTS_ROOT)) return [];
  return fs
    .readdirSync(PROJECTS_ROOT)
    .map((d) => path.join(PROJECTS_ROOT, d))
    .filter((dir) => fs.statSync(dir).isDirectory())
    .flatMap((dir) =>
      fs
        .readdirSync(dir)
        .filter((f) => /^[0-9a-f-]{36}\.jsonl$/.test(f))
        .map((f) => {
          const file = path.join(dir, f);
          return { id: f.replace(/\.jsonl$/, ''), dir, file, mtime: fs.statSync(file).mtimeMs };
        })
    );
}

// 여러 세션의 훅이 동시에 돌아도 머리줄이 한 번만 쓰이도록 wx로 만들고, 줄은 덧붙이기만 한다.
export function appendWithHeader(file, header, lines) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(file, header + '\n', { flag: 'wx' });
  } catch (err) {
    if (err.code !== 'EEXIST') throw err;
  }
  for (const line of lines) fs.appendFileSync(file, line + '\n');
}

export function localDate(value) {
  const d = new Date(value);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const width = (text) => [...String(text)].reduce((s, ch) => s + (/[ᄀ-ᇿ㄰-㆏가-힯]/.test(ch) ? 2 : 1), 0);

// 한글을 두 칸으로 세어 열을 맞춘다. 앞 leftCols개 열은 왼쪽, 나머지는 오른쪽 정렬.
export function printTable(rows, leftCols) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => width(r[i]))));
  for (const r of rows) {
    const cells = r.map((cell, i) => (i < leftCols ? String(cell) + ' '.repeat(widths[i] - width(cell)) : ' '.repeat(widths[i] - width(cell)) + cell));
    console.log(cells.join('  ').trimEnd());
  }
}

// 대화 기록의 모델 ID에는 `claude-opus-5-5[1m]`(문맥 창 표시)이나 `-20260101`(날짜) 꼬리가 붙을 수 있다.
// 요율표 키는 꼬리 없는 이름으로 둔다(agent-meter는 이 이름으로만 찾는다). 모델 비교도 꼬리 없는 이름으로 한다.
// 이 두 꼴만 떼고 공급자 접두사와 그 밖의 꼬리는 그대로 둔다. 요율표에 없는 모델로 찍히는 이름도 이 결과다.
export const baseModel = (model) => model.replace(/\[.*\]$/, '').replace(/-\d{8}$/, '');
