import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bashKey, analyzeTranscript, jsonlRows, fileHasLine, WAIT_CAP_SEC } from '../transcriptTiming.js';

const tempRoots = [];
after(() => {
  for (const r of tempRoots) fs.rmSync(r, { recursive: true, force: true });
});

const at = (sec) => new Date(Date.UTC(2026, 9, 10, 0, 0, sec)).toISOString();
const write = (rows) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-timing-'));
  tempRoots.push(root);
  const file = path.join(root, 'agent-x.jsonl');
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return file;
};
const useRow = (sec, id, name, input) => ({ type: 'assistant', timestamp: at(sec), uuid: `a-${id}`, message: { id: `m-${id}`, content: [{ type: 'tool_use', id, name, input }] } });
const resultRow = (sec, id) => ({ type: 'user', timestamp: at(sec), message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'x' }] } });
const askRow = (sec, id) => ({
  type: 'attachment',
  timestamp: at(sec),
  attachment: { type: 'hook_success', hookEvent: 'PreToolUse', hookName: 'PreToolUse:Bash', toolUseID: id, stdout: '{"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "ask"}}\n' },
});
const start = { type: 'user', timestamp: at(0), message: { content: 'go' } };

describe('bashKey', () => {
  const cases = [
    ['cd /x && node scripts/a.js --foo', 'node a.js'],
    ['S=/private/tmp/x; node "$S/m.mjs"', 'node m.mjs'],
    ['npm run e2e -- --grep x', 'npm run e2e'],
  ];
  for (const [cmd, key] of cases) {
    it(`${cmd} 는 묶음 이름 ${key} 로 묶인다`, () => {
      assert.equal(bashKey(cmd), key);
    });
  }
});

describe('analyzeTranscript', () => {
  it('Bash 호출 하나가 상한을 넘으면 상한까지만 도구 시간이고 넘는 몫은 사용자 기다림이다', () => {
    const file = write([start, useRow(10, 't1', 'Bash', { command: 'sleep 1000' }), resultRow(1010, 't1'), { type: 'assistant', timestamp: at(1020), uuid: 'z', message: { id: 'mz', content: [{ type: 'text', text: 'done' }] } }]);
    const a = analyzeTranscript(file);
    assert.equal(a.tool, WAIT_CAP_SEC);
    assert.equal(a.userWait, 1000 - WAIT_CAP_SEC);
    assert.equal(a.calls[0].sec, WAIT_CAP_SEC);
    assert.equal(a.calls[0].wait, 1000 - WAIT_CAP_SEC);
    assert.equal(a.bash.get('sleep'), WAIT_CAP_SEC);
  });

  it('사용자 확인 창이 뜬 시각이 기록돼 있으면 그 시각부터 결과까지를 사용자 기다림으로 센다', () => {
    const file = write([start, useRow(10, 't1', 'Bash', { command: 'rm -r /x' }), askRow(11, 't1'), resultRow(400, 't1'), { type: 'assistant', timestamp: at(410), uuid: 'z', message: { id: 'mz', content: [{ type: 'text', text: 'done' }] } }]);
    const a = analyzeTranscript(file);
    assert.equal(a.tool, 1);
    assert.equal(a.userWait, 389);
    assert.equal(a.calls[0].sec, 1);
    assert.equal(a.calls[0].wait, 389);
  });

  it('Claude Code 승인 창에 사용자가 답한 호출은 시작부터 결과까지를 사용자 기다림으로 센다', () => {
    const answered = { ...resultRow(290, 't1'), permissionDecision: { decision: 'accept', source: 'user_temporary' } };
    const file = write([start, useRow(10, 't1', 'Bash', { command: 'git push' }), answered, { type: 'assistant', timestamp: at(300), uuid: 'z', message: { id: 'mz', content: [{ type: 'text', text: 'done' }] } }]);
    const a = analyzeTranscript(file);
    assert.equal(a.tool, 0);
    assert.equal(a.userWait, 280);
  });

  it('상한 안에서 끝난 Bash는 기다림 없이 전부 도구 시간이다', () => {
    const file = write([start, useRow(10, 't1', 'Bash', { command: 'sleep 30' }), resultRow(40, 't1'), { type: 'assistant', timestamp: at(50), uuid: 'z', message: { id: 'mz', content: [{ type: 'text', text: 'done' }] } }]);
    const a = analyzeTranscript(file);
    assert.equal(a.tool, 30);
    assert.equal(a.userWait, 0);
    assert.equal(a.other, 0);
    assert.equal(a.model, 20);
  });

  it('Agent 호출은 상한을 넘어도 전부 도구 시간이다', () => {
    const file = write([start, useRow(10, 't1', 'Agent', { description: '긴 일', prompt: 'p' }), resultRow(2010, 't1'), { type: 'assistant', timestamp: at(2020), uuid: 'z', message: { id: 'mz', content: [{ type: 'text', text: 'done' }] } }]);
    const a = analyzeTranscript(file);
    assert.equal(a.tool, 2000);
    assert.equal(a.userWait, 0);
    assert.equal(a.calls[0].label, '긴 일');
  });

  it('Workflow 에이전트의 첫 줄이 앞 단계를 기다리기 전에 찍혔으면 첫 응답 바로 앞의 지시부터 잰다', () => {
    const file = write([start, { ...start, timestamp: at(300) }, useRow(310, 't1', 'Bash', { command: 'ls' }), resultRow(320, 't1')]);
    const a = analyzeTranscript(file);
    assert.equal(a.total, 20);
    assert.equal(a.model, 10);
  });

  it('REPL 호출은 설명과 코드 앞부분을, Poll은 바로 앞에 보낸 스크립트의 코드를 명령으로 남긴다', () => {
    const code = `await $\`npm test\`; ${'x'.repeat(500)}`;
    const file = write([start, useRow(10, 't1', 'REPL', { code, description: 'Run tests' }), resultRow(11, 't1'), useRow(12, 't2', 'Poll', {}), resultRow(80, 't2')]);
    const [repl, poll] = analyzeTranscript(file).calls;
    assert.equal(repl.cmd, `REPL Run tests\n${code.slice(0, 200)}`);
    assert.equal(poll.cmd, `Poll(기다린 스크립트) ${code.slice(0, 200)}`);
  });

  it('스크립트 둘이 함께 돌면 Poll에는 마지막에 보낸 것이 아니라 결과가 알린 번호의 코드를 붙인다', () => {
    const say = (sec, id, content) => ({ type: 'user', timestamp: at(sec), message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } });
    const file = write([start, useRow(10, 't1', 'REPL', { code: 'slow()' }), useRow(10, 't2', 'REPL', { code: 'fast()' }), say(11, 't1', '(dispatched #7)'), say(11, 't2', [{ type: 'text', text: '(dispatched #8)' }]), useRow(12, 't3', 'Poll', {}), say(90, 't3', '<event nonce="x" kind="repl-eval" at="t" eval="7" ms="1" status="settled">')]);
    assert.equal(analyzeTranscript(file).calls.find((c) => c.name === 'Poll').cmd, 'Poll(기다린 스크립트) slow()');
  });

  it('구간만 떼어 재서 앞줄이 도구 결과면 그 도구가 돈 시간을 빼지 않는다', () => {
    const a = analyzeTranscript(write([resultRow(3, 't1'), resultRow(303, 't2'), useRow(310, 't3', 'Bash', { command: 'ls' }), resultRow(330, 't3')]));
    assert.equal(a.total, 327);
  });

  it('실제로 돈 모델과 대화 압축 횟수를 센다', () => {
    const say = (sec, model) => ({ type: 'assistant', timestamp: at(sec), uuid: `s${sec}`, message: { id: `s${sec}`, model, content: [{ type: 'text', text: 'x' }] } });
    const a = analyzeTranscript(write([start, say(1, '<synthetic>'), say(2, 'claude-opus-4-8'), { ...start, timestamp: at(3), isCompactSummary: true }, say(4, 'claude-opus-4-8')]));
    assert.deepEqual(a.models, ['claude-opus-4-8']);
    assert.equal(a.compacts, 1);
  });
});

describe('jsonlRows', () => {
  const rows = [
    { n: 1, text: '가나다라마바사' },
    { n: 2, text: 'x'.repeat(200) },
    { n: 3, text: 'short' },
    { n: 4, text: '한글과 😀 이모지' },
  ];
  const raw = (lines) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonl-rows-'));
    tempRoots.push(root);
    const file = path.join(root, 'a.jsonl');
    fs.writeFileSync(file, lines);
    return file;
  };
  const text = rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

  for (const chunk of [1, 1000]) {
    it(`덩어리 크기가 ${chunk}바이트여도 줄 경계와 여러 바이트 글자가 깨지지 않고 같은 결과다`, () => {
      assert.deepEqual([...jsonlRows(raw(text), chunk)], rows);
    });
  }
});

describe('fileHasLine', () => {
  it('덩어리 경계에 걸친 줄에서도 패턴을 찾고 없으면 false다', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'file-has-line-'));
    tempRoots.push(root);
    const file = path.join(root, 'a.jsonl');
    fs.writeFileSync(file, '{"a":"aaaaaaaaaa"}\n{"b":"[절차 3] 한글"}\n');
    assert.equal(fileHasLine(file, /\[절차 \d+\]/, 5), true);
    assert.equal(fileHasLine(file, /없는말/, 5), false);
  });
});
