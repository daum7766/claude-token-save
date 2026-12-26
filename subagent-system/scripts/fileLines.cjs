'use strict';

// 대화 기록처럼 큰 파일을 줄로 하나씩 내준다. CJS 훅과 ESM 스크립트가 모두 쓰려고 .cjs로 둔다.
// 왜: 파일을 한 문자열로 읽으면 V8 문자열 한도(약 512MB)를 넘은 기록에서 오류가 나고, 그 오류를 통과로 치는 훅은 막는 일을 조용히 멈춘다.
const fs = require('node:fs');

const CHUNK = 16 * 1024 * 1024;

function* fileLines(file) {
  const fd = fs.openSync(file, 'r');
  try {
    let rest = [];
    for (;;) {
      const chunk = Buffer.allocUnsafe(CHUNK);
      const n = fs.readSync(fd, chunk, 0, CHUNK, null);
      if (n === 0) break;
      const got = chunk.subarray(0, n);
      let start = 0;
      for (let i = got.indexOf(10); i !== -1; i = got.indexOf(10, start)) {
        yield Buffer.concat([...rest, got.subarray(start, i)]).toString('utf8').replace(/\r$/, '');
        rest = [];
        start = i + 1;
      }
      if (start < n) rest.push(got.subarray(start));
    }
    if (rest.length) yield Buffer.concat(rest).toString('utf8').replace(/\r$/, '');
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { fileLines };
