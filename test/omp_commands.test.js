'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { CommandBridge } = require('../src/commands');
const { OmpCommands, extraCommands } = require('../src/omp_commands');
const { inventorySource } = require('../src/omp_features');

function fixture(t, options = {}) {
  const catalog = new CommandBridge({ extra: extraCommands });
  catalog.commands = [{ name: 'loop', source: 'builtin' }];
  const upstream = [], downstream = [];
  const bridge = new OmpCommands({ catalog, send: f => upstream.push(f), show: f => downstream.push(f), ...options });
  t.after(() => bridge.dispose());
  const prompt = (message, id = 5) => bridge.upstream({ type: 'prompt', id, message, streamingBehavior: 'steer' });
  const ack = (data, req = upstream.at(-1)) =>
    bridge.downstream({ type: 'response', command: req.type, id: req.id, success: true, data });
  return { bridge, catalog, upstream, downstream, prompt, ack };
}

test('config reports the launch preset independently of OMP tool availability', t => {
  for (const [edition, label] of [[undefined, '标准版'], ['standard', '标准版'], ['lite', '精简版']]) {
    const { prompt, ack, downstream } = fixture(t, { edition });
    prompt('/omp config');
    ack({ thinkingLevel: 'high' });
    assert.ok(downstream.at(-3).assistantMessageEvent.content.includes(label + '  ·  推理 high'));
  }
});

test('native commands and extension aliases take precedence and only exact slash commands match', t => {
  const { prompt, catalog, upstream } = fixture(t);
  catalog.commands.push({ name: 'custom', aliases: ['btw'] }, { name: 'tree' });
  let menu;
  catalog.answerGetCommands('id', assert.fail, answer => { menu = JSON.parse(answer).data.commands; });
  assert.deepEqual(menu.map(c => c.name), ['loop', 'custom', 'tree', 'omp', 'queue']);
  for (const message of ['/loop 2 ok', '/btw test', '/tree', '/omp-t3', 'explain /omp']) assert.equal(prompt(message), false);
  assert.equal(upstream.length, 0);
});

test('paged catalog uses the OMP prefix limit, retains provider filters and displays native roles and context warnings', t => {
  const { prompt, upstream, downstream, ack } = fixture(t);
  for (const invalid of ['0', '-1', '201', '99999999']) prompt('/omp models --page ' + invalid);
  assert.equal(upstream.length, 0);
  prompt('/omp models --page 2 demo/');
  const query = upstream.at(-1);
  assert.equal(query.limit, 60);
  assert.equal(query.query, 'demo/');
  const rows = Array.from({ length: 30 }, (_, i) => ({ id: 'first-' + i, provider: 'demo' }));
  rows.push({ id: 'active', current: true, provider: 'demo', role: 'quick',
    roles: [{ role: 'default', auto: true }], overContext: true, thinkingLevel: 'high', hidden: 'private' });
  ack({ rows, total: 31, recent: 2 });
  const text = downstream.at(-3).assistantMessageEvent.content;
  assert.match(text, /第 2\/2 页[\s\S]*\* @quick.*demo\/active.*default（自动）.*推理 high.*已超出此模型上下文/);
  assert.doesNotMatch(text, /private|first-|最近/);
});

test('the model list shows native display names and exact slugs even with compact picker labels', t => {
  const { prompt, downstream, ack } = fixture(t);
  assert.ok(prompt('/omp models openai-codex/'));
  ack({ rows: [
    { provider: 'openai-codex', name: 'GPT-6.3 Astra', id: 'gpt-6.3-astra', current: true, config: 'private' },
    { provider: 'openai-codex', name: 'GPT-6.1 Terra', id: 'openai-codex/gpt-6.1-terra' },
    { provider: 'test', name: 'same-id', id: 'same-id' },
    { provider: 'test', name: 'Alias\n* [link](url)', id: 'custom' },
  ] });
  const text = downstream.at(-3).assistantMessageEvent.content;
  assert.match(text, /\* .*GPT-6\.3 Astra.*openai-codex\/gpt-6\.3-astra/);
  assert.match(text, /GPT-6\.1 Terra.*openai-codex\/gpt-6\.1-terra/);
  assert.equal(text.match(/same-id/g).length, 1);
  assert.doesNotMatch(text, /private|openai-codex\/openai-codex|Alias\n/);
});

test('OMP status, picker, queue and tree summarize only selected metadata', t => {
  const { prompt, upstream, downstream, ack } = fixture(t);
  const cases = [
    ['/omp', 'get_state', { model: { provider: 'a', id: 'a/model' }, planModeEnabled: true,
      loop: { state: 'paused' }, systemPrompt: ['private'] }, /a\/model[\s\S]*计划 开[\s\S]*paused/],
    ['/queue', 'get_state', { queuedMessageCount: 1, queuedMessages: { steering: ['private'] } }, /排队消息 1/],
    ['/omp stats', 'get_session_stats', { tokens: { total: 444 }, sessionFile: 'private' }, /444/],
    ['/omp models @', 'get_model_picker', { rows: [{ id: 'x', provider: 'p', roles: [{ role: 'default' }],
      current: true, extra: 'private' }] }, /\* p\/x.*default/],
    ['/tree', 'get_tree', { tree: [{ entry: { id: 'i', message: 'private' },
      children: [{ entry: { id: 'j' } }, { entry: { id: 'k' } }] }], leafId: 'j' }, /分叉点 1.*末端 2.*当前深度 2/]
  ];
  for (const [text, method, data, match] of cases) {
    assert.equal(prompt(text), true);
    assert.equal(upstream.at(-1).type, method);
    if (method === 'get_model_picker') assert.equal(upstream.at(-1).query, '@');
    assert.equal(ack(data), true);
    assert.match(downstream.at(-3).assistantMessageEvent.content, match);
    assert.equal(downstream.at(-2).id, 5);
    assert.deepEqual(downstream.at(-1), { type: 'agent_settled', aborted: false });
  }
  assert.doesNotMatch(JSON.stringify(downstream), /private|ompt3-local/);
});

test('side question streams only its own topic and uses the last follow-up, without injection', t => {
  const { bridge, upstream, downstream, prompt, ack } = fixture(t);
  const ask = { id: 'a', status: 'running' };
  prompt('/btw one');
  const req = upstream.at(-1);
  assert.equal(req.type, 'btw');
  assert.equal(req.question, 'one');
  assert.equal(req.inject, false);
  assert.equal(bridge.downstream({ type: 'btw_record', record: ask }), true);
  ack({ record: ask });
  assert.equal(downstream[0].id, 5);
  bridge.downstream({ type: 'btw_delta', recordId: 'b', delta: 'private' });
  bridge.downstream({ type: 'btw_delta', recordId: 'a', delta: 'yes' });
  assert.equal(downstream.at(-1).assistantMessageEvent.delta, 'yes');
  const complete = { ...ask, answer: 'yes', status: 'complete' };
  bridge.downstream({ type: 'btw_record', record: complete, inject: 'private' });
  assert.equal(downstream.at(-3).assistantMessageEvent.content, 'yes');
  assert.equal(downstream.at(-1).type, 'agent_settled');
  prompt('/btw + two');
  assert.equal(upstream.at(-1).recordId, 'a');
  ack({ record: { ...complete, followUps: [ask] } });
  bridge.downstream({ type: 'btw_record', record: { ...complete, followUps: [{ ...complete, answer: 'again' }] } });
  assert.equal(downstream.at(-3).assistantMessageEvent.content, 'again');
  assert.doesNotMatch(JSON.stringify(downstream), /private/);
  bridge.downstream({ type: 'response', command: 'new_session', success: true });
  prompt('/btw + three');
  assert.equal(upstream.length, 2);
});

test('tool and mode diagnostics only expose public capabilities, never prompts, facts or extension names', t => {
  const { bridge, prompt, ack, downstream } = fixture(t);
  const listeners = {};
  let tools = ['read', 'retain', 'checkpoint', 'mcp__t3-code__delegate_task',
    'mcp__t3_code_orchestrator_capabilities', 'private'];
  const pi = { getActiveTools: () => tools, on: (event, handler) => { listeners[event] = handler; } };
  Function('pi', inventorySource())(pi);
  const ctx = { ui: { setWidget(widgetKey, widgetLines) {
    assert.doesNotMatch(widgetLines[0], /private|delegate_task/);
    assert.equal(bridge.downstream({ type: 'extension_ui_request', method: 'setWidget', widgetKey, widgetLines }), true);
  } } };
  const state = { dumpTools: [{ name: 'read', description: 'private' }, { name: 'private' }],
    advisors: [{ name: 'private', status: 'ready', model: 'sample' }], thinkingLevels: ['low', 'high'],
    fastModeSupported: false, slowModeSupported: true, slowModeEnabled: true, slowModeScope: 'session',
    contextUsage: { tokens: 123, contextWindow: 456 }, systemPrompt: 'private', sessionFile: 'private' };
  const command = text => {
    prompt(text);
    ack(state);
    return downstream.at(-3).assistantMessageEvent.content;
  };
  assert.match(command('/omp memory'), /retain \[未知\]/);
  listeners.session_start({}, ctx);
  assert.match(command('/omp tools'), /活跃 6.*T3 MCP 2[\s\S]+直接  read[\s\S]+命令  checkpoint  retain/);
  tools = ['read'];
  listeners.before_agent_start({}, ctx);
  assert.match(command('/omp memory'), /checkpoint \[未启用\]/);
  assert.match(command('/omp config'), /low\/high[\s\S]*快速 当前模型不支持.*慢速 开（会话）[\s\S]+123 \/ 456[\s\S]+ready  sample/);
  bridge.downstream({ type: 'agent_start' });
  prompt('omp:tools');
  ack(state);
  assert.match(downstream.at(-2).message, /活跃 1/);
  assert.doesNotMatch(JSON.stringify(downstream), /private|delegate_task/);
});

test('abort targets only the live side question and suppresses late responses', t => {
  const { prompt, upstream, downstream, bridge, ack } = fixture(t);
  prompt('/btw check');
  ack({ record: { id: 'x', status: 'running' } });
  assert.equal(bridge.upstream({ type: 'abort', id: 'stop' }), true);
  assert.equal(upstream.at(-1).type, 'btw_cancel');
  assert.equal(upstream.at(-1).recordId, 'x');
  assert.deepEqual(downstream.at(-1), { type: 'agent_settled', aborted: true });
  const count = downstream.length;
  ack({ cancelled: true });
  bridge.downstream({ type: 'btw_record', record: { id: 'x', status: 'complete', answer: 'late' } });
  assert.equal(downstream.length, count);
  assert.equal(prompt('ordinary prompt'), false);
});

test('live side questions can overlap controls, hold settlement and finish with exactly one distinct notice', t => {
  const released = [];
  const { bridge, prompt, downstream, upstream, ack } = fixture(t, { release: frame => {
    assert.equal(bridge.downstream(frame), false);
    released.push(frame);
  } });
  bridge.downstream({ type: 'agent_start' });
  prompt('omp:btw side');
  const ask = upstream.at(-1);
  assert.equal(ask.type, 'btw');
  assert.equal(ask.inject, false);
  assert.equal(downstream.at(-1).data.disposition, 'handled');
  prompt('omp:status', 6);
  ack({ record: { id: 'first', status: 'running' } }, ask);
  ack({});
  assert.equal(downstream.at(-1).id, 6);
  assert.equal(bridge.downstream({ type: 'session_settled' }), true);
  assert.deepEqual(released, []);
  bridge.downstream({ type: 'btw_delta', recordId: 'first', delta: 'partial' });
  bridge.downstream({ type: 'btw_record', record: { id: 'other', status: 'complete', answer: 'foreign' } });
  bridge.downstream({ type: 'btw_record', record: { id: 'first', status: 'complete', answer: 'final' } });
  assert.equal(downstream.at(-1).message, 'OMP 旁问\nfinal');
  assert.deepEqual(released, [{ type: 'session_settled' }]);
  assert.equal(bridge.running, false);
  assert.doesNotMatch(JSON.stringify(downstream), /message_update|partial|foreign|agent_settled|agent_start/);
});

test('abort, explicit side cancellation, session changes and timeout cannot leak a late side answer', async t => {
  const { bridge, prompt, downstream, upstream, ack } = fixture(t, { btwTimeoutMs: 15 });
  for (const action of ['abort', 'cancel', 'new_session', 'timeout']) {
    bridge.downstream({ type: 'agent_start' });
    prompt('omp:btw question');
    ack({ record: { id: action, status: 'running' } });
    if (action === 'abort') assert.equal(bridge.upstream({ type: 'abort' }), false);
    if (action === 'cancel') {
      prompt('omp:btw other');
      assert.match(downstream.at(-2).message, /已有旁问/);
      prompt('omp:btw cancel');
      assert.equal(bridge.running, true);
    }
    if (action === 'new_session') bridge.downstream({ type: 'response', command: 'new_session', success: true });
    if (action === 'timeout') await delay(50);
    if (action !== 'new_session') {
      assert.equal(upstream.at(-1).type, 'btw_cancel');
      assert.equal(upstream.at(-1).recordId, action);
    }
    assert.equal(bridge.side, null);
    bridge.downstream({ type: 'btw_record', record: { id: action, status: 'complete', answer: 'private' } });
  }
  assert.doesNotMatch(JSON.stringify(downstream), /private|agent_settled/);
});

test('reconnect resolves the most recently answered side topic on this branch, without disclosing history', t => {
  const { prompt, upstream, downstream, ack, bridge } = fixture(t);
  const tree = { leafId: 'b', tree: [{ entry: { id: 'a' }, children: [{ entry: { id: 'b' } }, { entry: { id: 'c' } }] }] };
  const old = { id: 'old', leafId: 'a', status: 'complete', updatedAt: 1, answer: 'private' };
  const records = [old, { ...old, id: 'recent', leafId: 'b', followUps: [{ status: 'complete', updatedAt: 7 }] },
    { ...old, id: 'foreign', leafId: 'c', updatedAt: 8 }, { ...old, id: 'aborted', status: 'cancelled', updatedAt: 9 }];
  const history = text => {
    prompt(text);
    assert.equal(upstream.at(-1).type, 'get_tree');
    ack(tree);
    assert.equal(upstream.at(-1).type, 'get_btw_history');
    ack({ records });
  };
  history('/omp topics');
  assert.match(downstream.at(-3).assistantMessageEvent.content, /2 个话题[\s\S]*recent.*2 轮[\s\S]*old/);
  history('/btw +foreign x');
  assert.match(downstream.at(-3).assistantMessageEvent.content, /没有对应/);
  history('/btw + continue');
  assert.equal(upstream.at(-1).recordId, 'recent');
  ack({ record: { id: 'recent', status: 'complete', answer: 'ok' } });
  history('/btw +? follow');
  const pick = downstream.at(-1);
  bridge.uiResponse({ id: pick.id, value: pick.options.find(o => o.startsWith('old')) });
  ack(tree);
  assert.equal(upstream.at(-1).recordId, 'old');
  assert.equal(upstream.at(-1).question, 'follow');
  assert.doesNotMatch(JSON.stringify(downstream), /private|foreign|"aborted":true/);
});

test('failure or timeout never sends slash text to the main model or leaves a pending turn', async t => {
  const { prompt, upstream, downstream, bridge, ack } = fixture(t, { timeoutMs: 10 });
  prompt('/omp');
  const old = upstream.at(-1);
  await delay(40);
  assert.equal(bridge.pending, null);
  assert.equal(downstream.at(-1).type, 'agent_settled');
  prompt('/tree');
  assert.equal(ack({}, old), true);
  assert.equal(bridge.pending.type, 'get_tree');
  bridge.downstream({ type: 'response', id: upstream.at(-1).id, command: 'get_tree', success: false, error: 'private' });
  assert.equal(bridge.pending, null);
  assert.doesNotMatch(JSON.stringify(downstream), /private/);
  prompt('/resume');
  assert.ok(!upstream.some(f => f.type === 'prompt'));
});
