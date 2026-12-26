// git 훅 이어 부르기(hooks/git/commit-msg, pre-commit, git-dispatch.cjs)를 임시 저장소의 진짜 git 커밋으로 시험한다. 조각은 여기서 지어낸 것만 쓰고, 묶음이 더한 조각의 규칙은 그 묶음의 시험이 본다.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { GIT_BIN, GOOD, SKIP, SUB, gitEnv, put, rig, tmp } from './fixtures/gitRig.js';

const require = createRequire(import.meta.url);

// 조각을 직접 두는 도우미: 파일 이름 앞 숫자가 차례다.
const piece = (r, hook, file, body) => put(r.hooks, `${hook}.d/${file}`, body);
const logger = (name) => `'use strict';\nconst fs = require('node:fs');\nmodule.exports = { name: '${name}', run() { fs.appendFileSync(process.env.PIECE_LOG, '${name}\\n'); return null; } };\n`;

describe('git 훅 이어 부르기: 조각 부르기', { skip: SKIP }, () => {
  it('조각 10-a와 20-b가 파일 이름 차례로 불린다', () => {
    const r = rig({ pieces: false });
    piece(r, 'commit-msg', '20-b.cjs', logger('b'));
    piece(r, 'commit-msg', '10-a.cjs', logger('a'));
    const log = path.join(r.cfg, 'piece.log');
    const withLog = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', GOOD], { cwd: r.repo, encoding: 'utf8', env: { ...gitEnv(), PIECE_LOG: log } });
    assert.equal(withLog.status, 0, withLog.stderr);
    assert.equal(fs.readFileSync(log, 'utf8'), 'a\nb\n');
  });

  it('앞 숫자는 숫자로 견준다(100이 20보다 뒤)', () => {
    const r = rig({ pieces: false });
    piece(r, 'commit-msg', '100-c.cjs', logger('c'));
    piece(r, 'commit-msg', '20-b.cjs', logger('b'));
    piece(r, 'commit-msg', '9-a.cjs', logger('a'));
    const log = path.join(r.cfg, 'piece.log');
    const res = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', GOOD], { cwd: r.repo, encoding: 'utf8', env: { ...gitEnv(), PIECE_LOG: log } });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.readFileSync(log, 'utf8'), 'a\nb\nc\n');
  });

  it('조각 하나가 막는 말을 돌려주면 커밋이 실패하고 표준 에러에 그 말이 나온다', () => {
    const r = rig({ pieces: false });
    piece(r, 'commit-msg', '10-block.cjs', "module.exports = { name: 'block', run() { return '막는 말입니다 가나다'; } };\n");
    const res = r.commit();
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /막는 말입니다 가나다/);
  });

  it('없는 모듈을 require하거나 문법이 틀린 조각은 커밋을 막고 조각 이름과 --no-verify를 알린다', () => {
    for (const [file, body] of [['10-missing.cjs', "require('./no-such-module-demo.cjs');\nmodule.exports = { name: 'm', run() { return null; } };\n"], ['20-syntax.cjs', 'module.exports = { name: ;\n']]) {
      const r = rig({ pieces: false });
      piece(r, 'commit-msg', file, body);
      const res = r.commit();
      assert.notEqual(res.status, 0, file);
      assert.ok(res.stderr.includes(file), `${file}: ${res.stderr}`);
      assert.match(res.stderr, /--no-verify/);
      assert.equal(r.commit(GOOD, ['--no-verify']).status, 0, '--no-verify로 건너뜀');
    }
  });

  it('run이 던지는 조각은 커밋을 막고 같은 안내를 한다', () => {
    const r = rig({ pieces: false });
    piece(r, 'commit-msg', '10-throw.cjs', "module.exports = { name: 't', run() { throw new Error('폭발 데모'); } };\n");
    const res = r.commit();
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /10-throw\.cjs/);
    assert.match(res.stderr, /폭발 데모/);
    assert.match(res.stderr, /--no-verify/);
  });

  it('run 함수가 없는 조각도 막는다', () => {
    const r = rig({ pieces: false });
    piece(r, 'pre-commit', '10-norun.cjs', "module.exports = { name: 'x' };\n");
    const res = r.commit();
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /10-norun\.cjs/);
  });

  it('commitCheckOf는 off로 적혀 있을 때만 쉬고 키가 없거나 설정이 없으면 검사한다', () => {
    const { commitCheckOf } = require(path.join(SUB, 'hooks', 'git', 'gitHookShared.cjs'));
    assert.equal(commitCheckOf({ commitCheck: 'off' }), 'off');
    assert.equal(commitCheckOf({ commitCheck: 'block' }), 'block');
    assert.equal(commitCheckOf({ profile: 'company' }), 'block');
    assert.equal(commitCheckOf({}), 'block');
    assert.equal(commitCheckOf(null), 'block');
  });
});

describe('git 훅 이어 부르기: node와 저장소 자체 훅', { skip: SKIP }, () => {
  // git과 sh, dirname만 든 폴더를 PATH로 삼아 node가 없는 환경을 만든다.
  function narrowPath() {
    const bin = tmp('git-dispatch-bin-');
    for (const name of ['git', 'sh', 'dirname']) {
      const found = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
      fs.symlinkSync(found, path.join(bin, name));
    }
    const probe = spawnSync('sh', ['-c', 'command -v node'], { env: { PATH: bin }, encoding: 'utf8' });
    assert.notEqual(probe.status, 0, `좁힌 PATH에 node가 남아 있음: ${probe.stdout}`);
    return bin;
  }
  const repoHook = (r, name, body, mode = 0o755) => {
    put(r.repo, `.githooks/${name}`, body);
    fs.chmodSync(path.join(r.repo, '.githooks', name), mode);
  };

  it('node가 없으면 키트 검사만 건너뛰고(안내 한 줄) 저장소의 .githooks/pre-commit은 돈다', () => {
    const r = rig();
    const marker = path.join(r.cfg, 'repo-hook-ran');
    repoHook(r, 'pre-commit', `#!/bin/sh\necho ran > '${marker}'\nexit 0\n`);
    const res = spawnSync(GIT_BIN, ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', '왜와 전제가 없어도 node가 없으면 키트 검사는 건너뜀'], { cwd: r.repo, encoding: 'utf8', env: { PATH: narrowPath(), HOME: os.homedir(), GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull } });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /node가 없어 키트 검사를 건너뜁니다/);
    assert.ok(fs.existsSync(marker), '저장소 훅이 돎');
  });

  it('.githooks/pre-commit이 exit 1이면 실패, exit 0이면 성공, 실행 권한이 없으면 건너뛰고 성공한다', () => {
    const r = rig();
    repoHook(r, 'pre-commit', '#!/bin/sh\necho 저장소검사실패 >&2\nexit 1\n');
    const bad = r.commit();
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /저장소검사실패/);
    repoHook(r, 'pre-commit', '#!/bin/sh\nexit 0\n');
    assert.equal(r.commit().status, 0);
    repoHook(r, 'pre-commit', '#!/bin/sh\nexit 1\n', 0o644);
    assert.equal(r.commit().status, 0, '실행 권한이 없으면 건너뜀');
  });

  it('.githooks/commit-msg는 git이 준 인자(메시지 파일 경로)를 받는다', () => {
    const r = rig();
    const argsFile = path.join(r.cfg, 'args.txt');
    repoHook(r, 'commit-msg', `#!/bin/sh\necho "$@" > '${argsFile}'\nexit 0\n`);
    assert.equal(r.commit().status, 0);
    assert.match(fs.readFileSync(argsFile, 'utf8'), /COMMIT_EDITMSG/);
    // 저장소 commit-msg가 실패하면 커밋도 실패한다.
    repoHook(r, 'commit-msg', '#!/bin/sh\nexit 1\n');
    assert.notEqual(r.commit().status, 0);
  });

  it('.d 폴더가 없어도(바닥만) 커밋은 성공하고 저장소 훅은 돈다', () => {
    const r = rig({ pieces: false });
    const marker = path.join(r.cfg, 'repo-hook-ran');
    repoHook(r, 'pre-commit', `#!/bin/sh\necho ran > '${marker}'\n`);
    const res = r.commit('왜와 전제가 없는 제목');
    assert.equal(res.status, 0, res.stderr);
    assert.ok(fs.existsSync(marker));
  });
});
