// 무엇: 기다림 도우미(wait-for.cjs)가 파일, 글, 프로세스 끝을 알아채고 상한에서 「아직」으로 끝나는지 본다.
// 왜: 서브에이전트가 셸 반복문 대신 이것으로 기다리므로, 끝을 놓치거나 상한을 넘기면 다시 180초 넘김과 막힘이 되풀이된다.
// 전제: 실제 프로세스와 임시 파일로 돌린다. 상한은 1~2초로 짧게 준다.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'wait-for.cjs');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wait-for-'));
const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

describe('wait-for', () => {
  it('인자가 틀리면 쓰는 법을 찍고 64로 끝난다', () => {
    assert.equal(run().status, 64);
    assert.equal(run('--pid', 'x').status, 64);
  });

  it('이미 있는 파일은 곧바로 끝나고 끝 줄을 찍는다', () => {
    const f = path.join(ROOT, 'a.log');
    fs.writeFileSync(f, '하나\n둘\n셋\n');
    const r = run('--file', f, '--lines', '2');
    assert.equal(r.status, 0);
    assert.match(r.stdout, /끝/);
    assert.match(r.stdout, /둘\n셋/);
  });

  it('글이 나오지 않으면 상한에서 「아직」과 2로 끝난다', () => {
    const f = path.join(ROOT, 'b.log');
    fs.writeFileSync(f, '도는 중\n');
    const r = run('--grep', '통과', f, '--max', '1');
    assert.equal(r.status, 2);
    assert.match(r.stdout, /아직/);
  });

  it('프로세스가 끝나면 끝난다', () => {
    // 셸이 띄우고 곧바로 빠져, 실제처럼 부모가 거두는 프로세스로 본다(시험 프로세스의 자식이면 좀비로 남는다)
    const pid = spawnSync('sh', ['-c', 'sleep 1 >/dev/null 2>&1 & echo $!'], { encoding: 'utf8' }).stdout.trim();
    const r = run('--pid', pid, '--max', '5');
    assert.equal(r.status, 0);
  });

  it('실패 글이 보는 파일에 나오면 끝을 기다리지 않고 3으로 끝난다', () => {
    const f = path.join(ROOT, 'fail.log');
    fs.writeFileSync(f, '시작\nError: 죽음\n');
    const r = run('--grep', 'DONE', f, '--fail', 'Error:', '--max', '5');
    assert.equal(r.status, 3);
    assert.match(r.stdout, /실패/);
    assert.match(r.stdout, /Error: 죽음/);
  });

  it('실패 글을 볼 파일이 없으면(--pid만) 인자 오류다', () => {
    assert.equal(run('--pid', String(process.pid), '--fail', 'x').status, 64);
  });

  it('--grep은 정규식으로 맞춘다(「a|b」, 「^done」)', () => {
    const f = path.join(ROOT, 're.log');
    fs.writeFileSync(f, '시작\n3 failed, 10 passed\ndone 끝\n');
    assert.equal(run('--grep', 'passed|failed', f, '--max', '2').status, 0);
    assert.equal(run('--grep', '^done', f, '--max', '2').status, 0);
    assert.equal(run('--grep', '^끝', f, '--max', '1').status, 2);
  });

  it('틀린 정규식은 글자 그대로 찾는다', () => {
    const f = path.join(ROOT, 'lit.log');
    fs.writeFileSync(f, '결과 [통과\n');
    assert.equal(run('--grep', '[통과', f, '--max', '2').status, 0);
  });

  it('--grep에 --pid를 주면 글 전에 프로세스가 죽을 때 3으로 끝난다', () => {
    const f = path.join(ROOT, 'srv.log');
    fs.writeFileSync(f, 'Error: port in use\n');
    const pid = spawnSync('sh', ['-c', 'sleep 0.2 >/dev/null 2>&1 & echo $!'], { encoding: 'utf8' }).stdout.trim();
    const r = run('--grep', 'Local', f, '--pid', pid, '--max', '5');
    assert.equal(r.status, 3);
    assert.match(r.stdout, /전에 끝났습니다/);
  });
});
