'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { SubagentBridge } = require('../src/subagent');
const { createMockStreams, collectLines } = require('./helpers');
const { createProxyPipeline } = require('../src/proxy');

function setup(t, args = {}) {
  const { stdin: clientIn, stdout: clientOut } = createMockStreams();
  const { stdin: childIn, stdout: childOut } = createMockStreams();
  const pipe = createProxyPipeline({ clientIn, clientOut, childIn, childOut,
    subagentBridge: new SubagentBridge({ nativeCards: true }) });
  t.after(() => pipe.stop());
  const out = collectLines(clientOut), input = collectLines(childIn);
  const emit = frame => childOut.write(JSON.stringify(frame) + '\n');
  const request = frame => clientIn.write(JSON.stringify(frame) + '\n');
  const tool = (stage, data = {}) => emit({ type: 'tool_execution_' + stage, toolCallId: 'job', toolName: 'task', ...data });
  const child = (id, status, progress = {}) => emit({ type: 'subagent_progress', payload: {
    parentToolCallId: 'job', progress: { index: 0, agent: 'task', id, status, ...progress }
  } });
  pipe.start();
  request({ type: 'prompt', message: 'local' });
  emit({ type: 'agent_start' });
  tool('start', { args });
  return { emit, request, child, tool, frames: out.getJson, outgoing: input.getJson,
    ends: () => out.getJson().filter(f => f.type === 'tool_execution_end') };
}

test('native Pi results map a batch with colliding indices, stable models, task outcome and no transcript', t => {
  const { tool, child, frames, ends } = setup(t);
  child('one', 'running', { lastIntent: 'reading', resolvedModelIdentity: 'provider/model', completionPercent: 40,
    toolCount: 5, currentTool: { args: 'private' }, recentOutput: ['private'] });
  child('two', 'running');
  const update = frames().at(-1);
  assert.equal(update.toolName, 'subagent');
  assert.equal(update.toolCallId, 'job');
  const running = update.partialResult.details.results;
  assert.deepEqual(running.map(r => [r.step, r.agent]), [[0, 'one'], [1, 'two']]);
  assert.match(running[0].messages[0].content[0].text, /40%.*reading.*5/);
  tool('end', { result: { content: [{ type: 'text', text: 'original result' }], details: { results: [
    { id: 'two', agent: 'task', index: 0, exitCode: 3, stderr: 'private' },
    { id: 'one', agent: 'task', index: 0, exitCode: 0, output: 'expected', task: 'private' }
  ] } } });
  assert.equal(ends().length, 1);
  const [one, two] = ends()[0].result.details.results;
  assert.equal(ends()[0].result.content[0].text, 'original result');
  assert.ok(one.finished && two.finished);
  assert.equal(one.model, 'provider/model');
  assert.equal(one.messages[0].content[0].text, 'expected');
  assert.equal(two.stopReason, 'error');
  assert.doesNotMatch(JSON.stringify(frames()), /private/);
});

test('detached work retains the parent and finishes once, after the last child', t => {
  const { tool, emit, child, ends, frames } = setup(t);
  child('one', 'running');
  child('two', 'running');
  tool('end', { result: { content: [{ type: 'text', text: 'background' }], details: { async: { state: 'running' } } } });
  emit({ type: 'agent_end' });
  emit({ type: 'subagent_event', payload: { id: 'two', event: { type: 'agent_end', isTerminal: false } } });
  child('one', 'completed');
  assert.equal(ends().length, 0);
  child('two', 'failed');
  child('two', 'running');
  emit({ type: 'session_settled' });
  assert.equal(ends().length, 1);
  assert.equal(ends()[0].result.details.results[1].stopReason, 'error');
  assert.equal(frames().at(-1).type, 'agent_settled');
});

test('a detached batch cannot close before a later sibling first reports in', t => {
  for (const shape of ['batch', 'jobs', 'unknown']) {
    const { tool, child, emit, ends } = setup(t, shape === 'batch' ? { tasks: [{}, {}] } : {});
    child('one', 'running');
    const async = { state: 'running', jobId: 'a', type: 'task' };
    if (shape === 'jobs') async.jobIds = ['a', 'b'];
    tool('end', { result: { details: { async } } });
    child('one', 'completed');
    assert.equal(ends().length, 0, shape);
    child('two', 'running');
    child('two', 'failed');
    if (shape !== 'unknown') assert.equal(ends().length, 1, shape);
    emit({ type: 'session_settled' });
    assert.equal(ends().length, 1);
    assert.deepEqual(ends()[0].result.details.results.map(r => [r.agent, r.stopReason]),
      [['one', undefined], ['two', 'error']]);
  }
});

test('one task snapshot gives one bounded native update without child history or nested private fields', t => {
  const { tool, frames, ends } = setup(t);
  const progress = Array.from({ length: 10 }, (_, index) => ({
    id: 'kid' + index, agent: 'task', index, status: 'running', currentTool: 'wait',
    recentOutput: ['private'], streaming: { text: 'private' },
    inflightTaskDetails: { progress: [{ id: 'nested1', status: 'running', assignment: 'private' },
      { id: 'nested2', status: 'completed' }], results: [{ id: 'nested2', exitCode: 0, output: 'private' }] }
  }));
  progress[0].retryState = { attempt: 1, maxAttempts: 3, errorMessage: 'private' };
  const count = frames().length;
  tool('update', { partialResult: { details: { progress } } });
  assert.equal(frames().length - count, 1);
  const results = frames().at(-1).partialResult.details.results;
  assert.equal(results.length, progress.length);
  assert.match(results[0].messages[0].content[0].text, /重试 1\/3/);
  assert.match(results[1].messages[0].content[0].text, /wait.*子任务 1\/2/);
  tool('update', { partialResult: { details: { progress } } });
  assert.equal(frames().length - count, 1);
  tool('end', { result: { details: { progress, results: progress.map(({ id }) => ({ id, exitCode: 0 })) } } });
  assert.equal(frames().length - count, 2);
  assert.equal(ends()[0].result.details.results.length, 10);
  assert.doesNotMatch(JSON.stringify(frames()), /private/);
});

test('a late tool end after abort cannot overwrite the interrupted native card', t => {
  const { tool, request, child, ends, outgoing } = setup(t);
  child('one', 'running');
  request({ type: 'abort' });
  tool('end', { result: { details: { results: [{ id: 'one', exitCode: 0, output: 'late' }] } } });
  assert.equal(ends().length, 1);
  assert.ok(ends()[0].aborted && ends()[0].isError);
  assert.equal(ends()[0].result.details.results[0].stopReason, 'aborted');
  assert.equal(outgoing().filter(f => f.type === 'cancel_subagent').length, 1);
});

test('settlement closes missing terminal frames without inventing new agents or threads', t => {
  const { emit, child, frames, ends } = setup(t);
  child('one', 'running');
  emit({ type: 'session_settled' });
  assert.equal(ends().length, 1);
  assert.equal(ends()[0].result.details.results[0].stopReason, 'error');
  assert.equal(frames().at(-1).type, 'agent_settled');
  assert.doesNotMatch(JSON.stringify(frames()), /childThreadId/);
});

test('repeated stream snapshots do not expose child text or flood the parent and recent metadata is scoped', t => {
  const { emit, tool, child, frames, request } = setup(t);
  child('one', 'running', { toolCount: 6 });
  const count = frames().length;
  for (let i = 1; i < 20; i++) {
    emit({ type: 'subagent_event', payload: { id: 'one', event: {
      type: 'message_update', message: { role: 'assistant', content: [{ type: 'text', text: 'private' + i }] }
    } } });
  }
  assert.equal(frames().length, count);
  tool('end', { result: { details: { results: [{ id: 'one', exitCode: 0, output: 'result', tokens: 91 }] } } });
  emit({ type: 'session_settled' });
  request({ type: 'prompt', message: '/omp agents recent' });
  const recent = frames().at(-3).assistantMessageEvent.content;
  assert.match(recent, /one.*completed/);
  assert.doesNotMatch(recent, /result/);
  emit({ type: 'response', command: 'open_session', success: true, data: { cancelled: false } });
  request({ type: 'prompt', message: '/omp agents recent' });
  assert.doesNotMatch(frames().at(-3).assistantMessageEvent.content, /one/);
  assert.doesNotMatch(JSON.stringify(frames()), /private/);
});
