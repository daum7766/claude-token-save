#!/usr/bin/env node
'use strict';

/**
 * 서브에이전트가 뒤에서 돌린 일의 끝을 셸 반복문 없이 기다리는 도우미.
 * 쓰는 법: node wait-for.cjs (--pid <번호> | --file <경로> | --grep <정규식> <파일> [--pid <번호>]) [--fail <정규식>] [--max 170] [--log <파일>] [--lines 15]
 *  - --pid: 그 프로세스가 끝나면 끝. --file: 파일이 생기고 비어 있지 않으면 끝. --grep: 파일에 그 정규식이 맞는 줄이 나오면 끝.
 *  - --grep과 --fail은 정규식이다(줄마다 맞춘다, 「passed|failed」, 「^done」). 식이 틀리면 글자 그대로 찾는다.
 *    왜: 글자 그대로 찾아 실무자가 쓴 「passed|failed」 같은 식이 15번 모두 안 맞고 상한까지 기다렸다.
 *  - --grep에 --pid를 함께 주면 글이 나오기 전에 그 프로세스가 죽을 때 「실패」를 찍고 3으로 끝난다.
 *    왜: 뒤에서 띄운 서버가 포트가 쓰여 바로 죽었는데 「Local」을 상한까지 두 번 기다렸다.
 *  - --max 초가 지나도 안 끝났으면 「아직」을 찍고 종료 코드 2로 끝난다(같은 명령을 다시 내면 된다). 끝났으면 0.
 *  - --fail: 보는 파일(--log, 없으면 --file과 --grep의 파일)에 그 글이 나오면 끝을 기다리지 않고 「실패」를 찍고 종료 코드 3으로 끝난다.
 *    왜: 뒤에서 돌린 일이 일찍 죽으면 끝 글이 영영 안 나와 상한까지 기다리기를 되풀이했다.
 *  - --log를 주면(없으면 --file, --grep의 파일) 끝날 때 그 파일 끝 --lines 줄을 찍는다.
 * 왜: 서브에이전트의 앞 명령은 timeout을 길게 줘도 180초에 뒤로 넘어가고, 셸 반복문(until, sleep)은 wait-loop-guard가 막는다.
 *  막힌 실무자가 node 폴링과 caffeinate를 회차마다 새로 짜고 상한을 500초로 잡아 다시 180초에 걸렸다.
 * 전제: 기본 상한 170초는 180초 넘김보다 짧게 둔 값이다. 폴링은 1초 간격이다.
 */

const fs = require('node:fs');

const HELP = '사용법: node wait-for.cjs (--pid <번호> | --file <경로> | --grep <정규식> <파일> [--pid <번호>]) [--fail <정규식>] [--max 170] [--log <파일>] [--lines 15]';

function parseArgs(argv) {
  const o = { max: 170, lines: 15 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--pid') o.pid = Number(argv[(i += 1)]);
    else if (a === '--file') o.file = argv[(i += 1)];
    else if (a === '--grep') { o.grep = argv[(i += 1)]; o.file = argv[(i += 1)]; }
    else if (a === '--fail') o.fail = argv[(i += 1)];
    else if (a === '--max') o.max = Number(argv[(i += 1)]);
    else if (a === '--log') o.log = argv[(i += 1)];
    else if (a === '--lines') o.lines = Number(argv[(i += 1)]);
    else return null;
  }
  if (o.grep !== undefined && o.pid !== undefined) { o.watch = o.pid; delete o.pid; }
  const kinds = [o.pid !== undefined, o.file !== undefined].filter(Boolean).length;
  if (o.fail !== undefined && (!o.fail || !(o.log ?? o.file))) return null;
  if (o.watch !== undefined && !Number.isInteger(o.watch)) return null;
  if (kinds !== 1 || !(o.max > 0) || (o.pid !== undefined && !Number.isInteger(o.pid))) return null;
  return o;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function matcher(pattern) {
  try {
    const re = new RegExp(pattern, 'm');
    return (text) => re.test(text);
  } catch {
    return (text) => text.includes(pattern);
  }
}

function done(o) {
  if (o.pid !== undefined) return !alive(o.pid);
  let text;
  try {
    text = fs.readFileSync(o.file, 'utf8');
  } catch {
    return false;
  }
  return o.grep === undefined ? text.length > 0 : matcher(o.grep)(text);
}

function failed(o) {
  if (o.fail === undefined) return false;
  try {
    return matcher(o.fail)(fs.readFileSync(o.log ?? o.file, 'utf8'));
  } catch {
    return false;
  }
}

function tail(file, n) {
  try {
    return fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(-n).join('\n');
  } catch {
    return '';
  }
}

function main() {
  const o = parseArgs(process.argv.slice(2));
  if (!o) {
    console.error(HELP);
    process.exit(64);
  }
  const started = Date.now();
  const finish = (ok) => {
    const sec = Math.round((Date.now() - started) / 1000);
    console.log(ok ? `끝 (${sec}초)` : `아직 (${sec}초). 같은 명령을 다시 냅니다.`);
    const log = o.log ?? o.file;
    if (ok && log) console.log(tail(log, o.lines));
    process.exit(ok ? 0 : 2);
  };
  const bail = (why) => {
    const sec = Math.round((Date.now() - started) / 1000);
    console.log(`실패 (${sec}초). ${why ?? `「${o.fail}」가 나왔습니다.`}`);
    console.log(tail(o.log ?? o.file, o.lines));
    process.exit(3);
  };
  const died = () => o.watch !== undefined && !alive(o.watch);
  const diedWhy = () => `프로세스 ${o.watch}가 「${o.grep}」 전에 끝났습니다.`;
  if (failed(o)) bail();
  if (done(o)) finish(true);
  if (died()) bail(diedWhy());
  const timer = setInterval(() => {
    if (failed(o)) bail();
    else if (done(o)) finish(true);
    else if (died()) bail(diedWhy());
    else if (Date.now() - started >= o.max * 1000) finish(false);
  }, 1000);
  timer.unref?.();
  setTimeout(() => {}, o.max * 1000 + 2000);
}

if (require.main === module) main();
module.exports = { parseArgs };
