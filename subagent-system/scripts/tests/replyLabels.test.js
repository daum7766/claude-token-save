import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { repliesOf, tallyLabels, sampleReplies } from '../reply-labels.js';

const human = (text, uuid, extra = {}) => ({ type: 'user', uuid, timestamp: '2026-11-01T00:00:00Z', origin: { kind: 'human' }, message: { content: text }, ...extra });
const ai = (text, tools = 0) => ({ type: 'assistant', message: { content: [...Array.from({ length: tools }, () => ({ type: 'tool_use', name: 'Bash', input: {} })), { type: 'text', text }] } });

describe('사용자 말 이름표', () => {
  it('사용자가 친 말만 앞 답과 함께 뽑고, 도구를 많이 쓴 답 뒤의 말에 일한 뒤 표시를 단다', () => {
    const got = repliesOf([
      human('시작해', 'a'),
      ai('다 했습니다', 15),
      human('간격이 틀렸는데', 'b'),
      human('This session is being continued', 'c', { isCompactSummary: true }),
      ai('고쳤습니다', 2),
      human('좋아', 'd'),
      human('좋아', 'd'),
    ]);
    assert.deepEqual(got.map((x) => [x.text, x.before, x.worked]), [['시작해', '', false], ['간격이 틀렸는데', '다 했습니다', true], ['좋아', '고쳤습니다', false]]);
  });

  it('일하는 중에 친 말은 세고, 알림 뒤에 붙은 총괄 말은 세지 않는다', () => {
    const queued = { type: 'attachment', uuid: 'q', timestamp: '2026-11-01T00:00:00Z', attachment: { type: 'queued_command', prompt: '이거 틀렸는데', origin: { kind: 'human' } } };
    const bell = human('\nYou have 1 orchestration message. Run `orca orchestration check --terminal t`.\n총괄: main 위로 옮겨 주세요.', 'e');
    assert.deepEqual(repliesOf([queued, bell]).map((x) => x.text), ['이거 틀렸는데']);
  });

  it('앞서 뽑은 것이 있는 폴더에는 다시 뽑지 않는다', () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), 'replies-'));
    fs.writeFileSync(path.join(out, 'labels.txt'), '1|지적|n|n');
    assert.throws(() => sampleReplies({ since: 0, until: 1, n: 1, out }), /빈 폴더/);
    fs.rmSync(out, { recursive: true });
  });

  it('이름표를 비율로 세고 꼴이 틀린 줄과 이름표 없는 말의 수를 알린다', () => {
    const index = [{ id: 1, worked: true }, { id: 2, worked: true }, { id: 3, worked: false }, { id: 4, worked: true }];
    const r = tallyLabels(index, ['1|지적|y|n', '2|승인|n|n', '3|되물음|n|y', '4|불만|n|n']);
    assert.deepEqual({ n: r.n, missing: r.missing, bad: r.bad, worked: r.worked, passed: r.passed, critique: Number(r.critique.toFixed(2)) }, { n: 3, missing: 1, bad: 1, worked: 2, passed: 0.5, critique: 0.33 });
  });
});
