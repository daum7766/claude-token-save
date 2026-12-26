import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HOOK = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'hooks', 'workflow-check.js');
const { agentCalls, problemsOf } = createRequire(import.meta.url)(HOOK);
const ROUTING = [{ name: '최종 코드 리뷰', model: 'opus', effort: 'medium' }, { name: '분석과 가공', model: 'sonnet', effort: 'low' }];

describe('Workflow 점검 훅 workflow-check', () => {
  it('지시 글 안의 agent( 글자와 괄호, 쉼표에 속지 않고 호출마다 설정을 뽑는다', () => {
    const src = "// agent('주석')\nawait agent(`목표: agent('x', {}) ${f({ a: ')' })}`, { label: 'a', agentType: 'opus-low' }); agent('b, c'); agent(p, opts); my.agent('z')";
    assert.deepEqual(agentCalls(src), ["{ label: 'a', agentType: 'opus-low' }", '', null]);
  });

  it('정규식 글자 안의 따옴표와 괄호, 나눗셈에 속지 않는다', () => {
    const opt = "{ label: 'a', agentType: 'opus-low' }";
    assert.deepEqual(agentCalls(`agent(p.replace(/'/g, ''), ${opt}); agent('본다 ' + p.replace(/[/(]\\(/g, ''), ${opt}); const k = a / b; agent('c')`), [opt, opt, '']);
  });

  it('인자를 펼쳐 주거나 이름을 모두 변수로 준 호출은 지나간다', () => {
    assert.deepEqual(problemsOf('const run = (...a) => agent(...a)', ROUTING), []);
    assert.deepEqual(problemsOf('agent(a.prompt, { label: a.label, agentType: a.type })', ROUTING), []);
  });

  it('모델만 적은 호출에는 effort만 받는다고 알린다', () => {
    assert.match(problemsOf("agent(p, { label: '최종 코드 리뷰: 가', model: 'haiku' })", ROUTING)[0], /1곳이다\. 메인의 effort를 그대로 받는다/);
  });

  it('정의 없이 띄우는 호출을 알리고, 변수나 펼침으로 준 설정은 지나간다', () => {
    assert.match(problemsOf("agent('분석과 가공', { label: '분석과 가공: 가' })", ROUTING)[0], /정의\(agentType\) 없이 띄우는 호출이 1곳/);
    assert.deepEqual(problemsOf("agent('분석과 가공', { label: t.label, ...(t.type ? { agentType: t.type } : {}) }); agent(p, opts)", ROUTING), []);
  });

  it('표 칸보다 높은 정의를 까닭 없이 쓰면 알리고, 높임 까닭이 있으면 지나간다', () => {
    const call = (line) => `agent('목표: 가\\n${line}', { label: '최종 코드 리뷰: ' + k, agentType: 'opus-high' })`;
    assert.match(problemsOf(call('높임: 없음'), ROUTING)[0], /표의 칸은 opus-medium인데 opus-high/);
    assert.deepEqual(problemsOf(call('높임: 돈 계산이 걸림'), ROUTING), []);
    assert.deepEqual(problemsOf("agent(`높임: ${t.why}`, { label: '최종 코드 리뷰: 가', agentType: 'opus-high' })", ROUTING), []);
    assert.deepEqual(problemsOf("agent('가', { label: '최종 코드 리뷰: 가', agentType: 'opus-low' })", ROUTING), []);
  });

  it('시험 표시가 있는 칸을 다른 정의로 보내면 알리고, 시험이 찼거나 건너뛴 까닭이 있으면 지나간다', () => {
    const routing = [{ name: '분석과 가공', model: 'sonnet', effort: 'low', trial: 'haiku-high' }];
    const call = (line, def = 'sonnet-low') => `agent('${line}', { label: '분석과 가공: 가', agentType: '${def}' })`;
    assert.match(problemsOf(call('목표: 가'), routing, () => 1)[0], /「분석과 가공」은 haiku-high/);
    assert.deepEqual(problemsOf(call('목표: 가'), routing, () => 2), []);
    assert.deepEqual(problemsOf(call('시험 건너뜀: 그림 판정이라 맞지 않음'), routing, () => 0), []);
    assert.deepEqual(problemsOf(call('목표: 가', 'haiku-high'), routing, () => 0), []);
    assert.deepEqual(problemsOf(`${call('가', 'haiku-high')}; ${call('나')}`, routing, () => 1), [], '남은 건만 시험으로 보내는 스크립트');
  });

  it('표의 일 이름도 표에 없는 일도 없으면 알린다', () => {
    assert.match(problemsOf("agent('가', { label: '채점 1', agentType: 'opus-low' })", ROUTING)[0], /라우팅 표의 일 이름이 없다/);
    assert.deepEqual(problemsOf("agent('가', { label: '표에 없는 일: 채점, 1', agentType: 'opus-low' })", ROUTING), []);
  });

  it('막지 않고 알리며, 같은 세션의 같은 알림은 한 번만 낸다', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-check-'));
    const file = path.join(tmp, 'wf.js');
    fs.writeFileSync(file, "agent('가', { label: '가' })");
    const run = (session, input = { scriptPath: file }, tool = 'Workflow') => spawnSync(process.execPath, [HOOK], { input: JSON.stringify({ tool_name: tool, session_id: session, tool_input: input }), encoding: 'utf8', env: { ...process.env, TMPDIR: tmp } }).stdout;
    const out = JSON.parse(run('s1')).hookSpecificOutput;
    assert.equal(out.permissionDecision, undefined);
    assert.match(out.additionalContext, /정의\(agentType\) 없이/);
    assert.equal(run('s1'), '');
    assert.notEqual(run('s2'), '');
    assert.equal(run('s3', { scriptPath: path.join(tmp, 'none.js') }), '');
    assert.equal(run('s4', { script: "agent('가')" }, 'Agent'), '');
  });
});
