// 무엇: 큰 파일을 조각으로 읽어도 줄이 빠지거나 글자가 깨지지 않는지 본다.
import { it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileLines } from '../fileLines.cjs';

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'file-lines-')));
const put = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };

it('조각 경계에 걸친 한글과 줄이 그대로 나온다', () => {
  const lines = ['가', '나'.repeat(6 * 1024 * 1024), '다라', '마'.repeat(6 * 1024 * 1024), '끝'];
  assert.deepEqual([...fileLines(put('big', lines.join('\n')))].map((l) => [l.length, l.slice(0, 2)]), lines.map((l) => [l.length, l.slice(0, 2)]));
  assert.ok([...fileLines(path.join(dir, 'big'))].every((l) => !l.includes('\uFFFD')));
});

it('빈 줄, 줄 끝 CR, 마지막 줄바꿈이 있는 파일과 빈 파일을 읽는다', () => {
  assert.deepEqual([...fileLines(put('crlf', 'a\r\n\nb\n'))], ['a', '', 'b']);
  assert.deepEqual([...fileLines(put('empty', ''))], []);
});

it('중간에 그만 읽어도 파일이 닫힌다', () => {
  const real = fs.closeSync;
  let closed = 0;
  const f = put('stop', 'a\nb\n');
  fs.closeSync = (fd) => { closed += 1; return real(fd); };
  try { for (const line of fileLines(f)) if (line === 'a') break; } finally { fs.closeSync = real; }
  assert.equal(closed, 1);
});
