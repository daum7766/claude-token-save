// git 훅 이어 부르기 시험들이 함께 쓰는 판: 임시 저장소마다 core.hooksPath를 임시 설정 폴더에 복사한 hooks/git에 걸고, 같은 설정 폴더에 config.json과 깐 상태 기록 견본을 둔다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const SUB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const HAS_GIT = spawnSync('git', ['--version']).status === 0;
export const SKIP = !HAS_GIT ? 'git이 없음' : process.platform === 'win32' ? 'sh 훅은 Windows에서 Git Bash가 돌려 여기서는 건너뜀' : false;
export const GOOD = '제목\n\n왜: 까닭\n전제: 믿은 사실\n';

export const tmp = (p = 'git-dispatch-') => fs.mkdtempSync(path.join(os.tmpdir(), p));
export const put = (dir, rel, text) => {
  const f = path.join(dir, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
};
export const gitEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_') && k !== 'CLAUDE_CONFIG_DIR' && k !== 'KIT_DRIFT_SKIP'));
export const GIT_BIN = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();

const lockOf = (names) => ({ lockVersion: 1, installed: Object.fromEntries(names.map((n) => [n, { options: [], parts: {} }])) });

// 설정 폴더(훅과 모듈 복사, config, 깐 상태 기록)와 그 훅을 거는 저장소를 만든다.
//   config   config.json 객체(null이면 파일 없음)
//   lock     깐 묶음 이름 목록(null이면 기록 파일 없음)
//   pieces   true면 진짜 조각을 그대로 두고, false면 .d 폴더를 비운다(시험이 직접 조각을 둠)
export function rig({ config = { profile: 'personal', commitCheck: 'block' }, lock = ['base', 'work-git', 'feedback', 'company'], pieces = true } = {}) {
  const cfg = tmp('git-dispatch-cfg-');
  const hooks = path.join(cfg, 'subagent-system', 'hooks', 'git');
  fs.cpSync(path.join(SUB, 'hooks', 'git'), hooks, { recursive: true });
  for (const f of ['userSettings.cjs', 'kitInstalled.cjs']) put(cfg, `subagent-system/scripts/${f}`, fs.readFileSync(path.join(SUB, 'scripts', f), 'utf8'));
  return finish(cfg, hooks, { config, lock, pieces });
}
function finish(cfg, hooks, { config, lock, pieces }) {
  if (!pieces) for (const d of ['commit-msg.d', 'pre-commit.d']) fs.rmSync(path.join(hooks, d), { recursive: true, force: true });
  if (config !== null) put(cfg, 'subagent-system/config.json', JSON.stringify(config));
  if (lock !== null) put(cfg, 'subagent-system/bundles.lock.json', JSON.stringify(lockOf(lock)));
  const repo = tmp('git-dispatch-repo-');
  const run = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8', env: { ...gitEnv(), GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull } });
  assert.equal(run('init', '-q', '-b', 'main').status, 0);
  assert.equal(run('config', '--local', 'core.hooksPath', hooks).status, 0);
  return {
    cfg,
    hooks,
    repo,
    run,
    stage: (rel, text) => {
      put(repo, rel, text);
      assert.equal(run('add', '-A').status, 0);
    },
    commit: (message = GOOD, extra = []) => run('commit', '-q', '--allow-empty', '-m', message, ...extra),
    setConfig: (c) => put(cfg, 'subagent-system/config.json', JSON.stringify(c)),
  };
}
