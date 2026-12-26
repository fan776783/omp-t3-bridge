'use strict';

const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { navigationStore } = require('../src/navigation_store');
const { OmpCommands } = require('../src/omp_commands');
const { projectTree } = require('../src/session_controls');
const { nestedRows } = require('../src/agent_tree');
const { createProxyPipeline } = require('../src/proxy');
const { createMockStreams, collectLines } = require('./helpers');

function fixture(t) {
  const up = [], down = [];
  const bridge = new OmpCommands({ send: frame => up.push(frame), show: frame => down.push(frame),
    catalog: { has: () => false } });
  t.after(() => bridge.dispose());
  const prompt = message => bridge.upstream({ type: 'prompt', id: 'pi', message });
  const ack = (data, request = up.at(-1)) => bridge.downstream({
    type: 'response', id: request.id, command: request.type, success: true, data
  });
  const result = () => down.at(-3).assistantMessageEvent.content;
  return { bridge, up, down, prompt, ack, result };
}
const leaf = (id, label, children = []) => ({
  entry: { type: 'message', id, message: { role: 'assistant', content: [{ type: 'text', text: 'private' }] } },
  label, children
});
const tree = (leafId = 'B') => ({ tree: [leaf('A', 'start', [leaf('B'), leaf('C')])], leafId });
const queue = (steering = [], followUp = [], liveSteered = 0) => ({
  queuedMessages: { steering, followUp, liveSteered }, queuedMessageCount: steering.length + followUp.length,
  systemPrompt: ['private']
});

test('agent history reads only active-branch task metadata, ignoring contents, non-task data and inactive siblings', t => {
  const { prompt, ack, up, result } = fixture(t);
  const data = tree();
  const message = (id, toolName = 'task') => ({
    role: 'toolResult', toolName, content: 'private', details: { results: [{ id, exitCode: 0,
      durationMs: 97, tokens: 145, output: 'private', messages: ['private'], sessionFile: 'private' }] }
  });
  data.tree[0].entry.message = message('Unrelated', 'read');
  data.tree[0].children[0].entry.message = message('Active');
  data.tree[0].children[0].entry.message.details.progress = [{ id: 'Stale', status: 'completed' }];
  data.tree[0].children[1].entry.message = message('Inactive');
  prompt('/omp agents history');
  assert.equal(up.at(-1).type, 'get_tree');
  ack(data);
  assert.match(result(), /Active.*completed.*145 token.*97 ms/);
  assert.doesNotMatch(result(), /private|Unrelated|Inactive|Stale/);
  assert.equal(up.length, 1);
});

test('live subagent details ignore unprojected children from provider extensions', t => {
  const { prompt, ack, result } = fixture(t);
  prompt('/omp agents tree');
  ack({ subagents: [{ id: 'Parent', children: [{ id: 'private', depth: 1, progress: {} }],
    progress: { inflightTaskDetails: { progress: [{ id: 'Child', status: 'running' }] } } }] });
  assert.match(result(), /Parent[\s\S]*Child.*running/);
  assert.doesNotMatch(result(), /private/);
});

test('navigation persists only verified node IDs, isolates journals and ignores damaged history', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-t3-jumps-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.equal(navigationStore({ OMPT3_TREE_HISTORY: '0' }), undefined);
  const store = navigationStore({ XDG_STATE_HOME: base });
  const state = { sessionId: 'private', sessionFile: '/test/private', isSettled: true };
  const first = fixture(t);
  first.bridge.navigation = store;
  first.prompt('/tree go A');
  first.ack(tree('B'));
  first.ack(state);
  first.ack({ cancelled: false });
  assert.ok(!fs.existsSync(first.bridge.navFile));
  first.ack(tree('A'));
  const file = first.bridge.navFile;
  assert.doesNotMatch(path.basename(file), /private/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { back: ['B'], forward: [] });
  const second = fixture(t);
  second.bridge.navigation = store;
  second.prompt('/tree back');
  second.ack(state);
  second.ack(tree('A'));
  second.ack(state);
  assert.equal(second.up.at(-1).entryId, 'B');
  second.ack({ cancelled: false });
  second.ack(tree('B'));
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { back: [], forward: ['A'] });
  second.prompt('/tree forward');
  second.ack(tree('B'));
  second.ack(state);
  second.ack({ cancelled: false });
  second.ack(tree('B'));
  assert.match(second.result(), /核对/);
  assert.deepEqual(second.bridge.forward, ['A']);
  const different = {};
  store.attach(different, { ...state, sessionFile: 'different' });
  assert.deepEqual(different.forward, []);
  fs.writeFileSync(file, '{"back":["../invalid"],"forward":[]}');
  const invalid = {};
  store.attach(invalid, state);
  assert.deepEqual(invalid.locations, []);
});

test('nested metrics survive duplicate progress and never authorize control of an unlisted child', t => {
  const { prompt, ack, up, result } = fixture(t);
  const item = { id: 'Top', status: 'running', progress: { inflightTaskDetails: {
    progress: [{ id: 'Inner', toolCount: 4, status: 'running', recentOutput: 'private' }],
    results: [{ id: 'Inner', exitCode: 0, tokens: 7, output: 'private' }]
  } } };
  const rows = nestedRows(item.progress.inflightTaskDetails);
  assert.equal(rows.length, 1);
  assert.equal(nestedRows({ progress: [{ id: 'Inner', status: 'running' }] }, rows)[0].status, 'completed');
  assert.doesNotMatch(JSON.stringify(rows), /private/);
  prompt('/omp agents tree');
  ack({ subagents: [item] });
  assert.match(result(), /Top.*running[\s\S]*Inner.*completed.*4 次工具调用.*7 token/);
  prompt('/omp agents stop Inner');
  ack({ subagents: [item] });
  assert.match(result(), /不在当前/);
  assert.deepEqual(up.map(f => f.type), ['get_subagents', 'get_subagents']);
  const cycle = { id: 'one' };
  cycle.inflightTaskDetails = { progress: [cycle] };
  assert.equal(nestedRows(cycle.inflightTaskDetails).length, 6);
});

test('tree picker verifies the current leaf and navigates without creating or importing a session', t => {
  const { prompt, bridge, up, down, ack, result } = fixture(t);
  prompt('/tree pick');
  ack(tree());
  const card = down.at(-1);
  const choice = card.options.find(x => x.includes('@start'));
  assert.ok(choice);
  const response = { type: 'extension_ui_response', id: card.id, value: choice };
  assert.ok(bridge.uiResponse(response));
  assert.ok(bridge.uiResponse(response));
  assert.equal(up.length, 2, 'no double click');
  ack(tree());
  ack({ isSettled: true });
  assert.equal(up.at(-1).entryId, 'A');
  assert.equal(up.at(-1).summarize, false);
  assert.equal(bridge.downstream({ type: 'session_settled' }), true);
  ack({ cancelled: false, editorText: 'private' });
  ack(tree('A'));
  assert.match(result(), /切换.*A/);
  assert.deepEqual(up.map(f => f.type), ['get_tree', 'get_tree', 'get_state', 'navigate_tree', 'get_tree']);
  prompt('/tree back');
  ack(tree('A'));
  ack({ isSettled: true });
  assert.equal(up.at(-1).entryId, 'B');
  ack({ cancelled: false });
  ack(tree());
  assert.deepEqual(bridge.locations, []);
  assert.doesNotMatch(JSON.stringify(down), /private/);
});

test('tree refuses stale picks, missing and ambiguous labels, user drafts and busy navigation', t => {
  const { prompt, bridge, up, down, ack } = fixture(t);
  for (const kind of ['stale', 'cancel']) {
    prompt('/tree pick');
    ack(tree());
    const card = down.at(-1);
    bridge.uiResponse({ id: card.id, value: card.options[0], cancelled: kind === 'cancel' });
    if (kind === 'stale') ack(tree('A'));
    assert.equal(bridge.pending, null);
  }
  const ambiguous = tree();
  ambiguous.tree[0].children[0].label = 'start';
  ambiguous.tree[0].children[1].entry.message.role = 'user';
  for (const query of ['go @start', 'go missing', 'go C', 'unlabel C']) {
    prompt('/tree ' + query);
    ack(ambiguous);
    assert.equal(bridge.pending, null);
  }
  for (const blocked of [{ hasPendingAsyncWork: true }, { isSettled: false }, { isStreaming: true },
    { isCompacting: true }, { queuedMessageCount: 1 }]) {
    prompt('/tree go A');
    ack(tree());
    ack(blocked);
    assert.equal(bridge.pending, null);
  }
  assert.ok(up.every(f => ['get_state', 'get_tree'].includes(f.type)));
});

test('tree projects bounded pages and keeps the context path without recursive traversal', t => {
  const { prompt, ack, result } = fixture(t);
  let branch = leaf('end');
  for (let i = 0; i < 8000; i++) branch = leaf('p' + i, null, [branch]);
  const data = { leafId: 'end', tree: [branch] };
  assert.equal(projectTree(data).anchor.depth, 8001);
  prompt('/tree 2');
  ack(data);
  assert.match(result(), /2\/801 页/);
  assert.ok(result().length < 1000);
  assert.doesNotMatch(result(), /private/);
  assert.equal(projectTree({ tree: [leaf('a'), leaf('a')] }), null);
});

test('provider startup records after a reply do not hide a resumable branch tip or its fork on reconnect', t => {
  const { prompt, ack, result, up } = fixture(t);
  const metadata = (id, children = []) => ({ entry: { id, type: 'model_change' }, children });
  const data = { tree: [leaf('root', null, [metadata('split', [
    leaf('left', null, [metadata('meta1', [metadata('meta2')])]), leaf('right')
  ])])], leafId: 'meta2' };
  prompt('/tree leaves');
  ack(data);
  assert.match(result(), /当前 left/);
  assert.match(result(), /● left .*← root.*末端/);
  assert.match(result(), /├ right .*← root.*末端/);
  assert.doesNotMatch(result(), /meta1|meta2|split|private/);
  prompt('/tree path');
  ack(data);
  assert.match(result(), /│ root .*分叉×2/);
  assert.doesNotMatch(result(), /right/);
  prompt('/tree label . restart');
  ack(data);
  ack({ isSettled: true });
  assert.equal(up.at(-1).entryId, 'left');
});

test('label changes target one validated ID, reset and cancellation never reuse old selections', t => {
  const { prompt, up, ack, bridge, down } = fixture(t);
  prompt('/tree label . checkpoint');
  ack(tree());
  ack({});
  assert.deepEqual({ ...up.at(-1), id: 1 }, { type: 'set_label', entryId: 'B', label: 'checkpoint', id: 1 });
  ack();
  prompt('/tree unlabel @start');
  ack(tree());
  ack({});
  assert.deepEqual({ ...up.at(-1), id: 1 }, { type: 'set_label', entryId: 'A', id: 1 });
  ack();
  prompt('/tree pick');
  ack(tree());
  const card = down.at(-1);
  bridge.locations.push('A');
  bridge.downstream({ type: 'response', command: 'switch_session', success: true });
  bridge.uiResponse({ id: card.id, value: card.options[0] });
  assert.equal(bridge.pending, null);
  assert.deepEqual(bridge.locations, []);
  assert.equal(up.at(-1).type, 'get_tree');
});

test('queue actions require a current unique message and never expose queue bodies', t => {
  const { prompt, up, down, ack } = fixture(t);
  const q = queue(['private-steer'], ['private-follow']);
  prompt('/queue');
  ack(q);
  prompt('/queue promote F1');
  ack(q);
  assert.equal(up.at(-1).type, 'promote_queued_message');
  assert.equal(up.at(-1).message, 'private-follow');
  ack({ promoted: true });
  prompt('/queue');
  ack(q);
  prompt('/queue remove S1');
  ack(q);
  assert.equal(up.at(-1).type, 'remove_queued_message');
  assert.equal(up.at(-1).queue, 'steering');
  ack({ removed: true, images: ['private'] });
  for (const [a, b] of [[q, queue(['other'])], [queue(['a'], [], 1), queue(['a'], [], 1)],
    [queue(['a', 'a']), queue(['a', 'a'])]]) {
    prompt('/queue');
    ack(a);
    prompt('/queue remove S1');
    ack(b);
    assert.equal(up.at(-1).type, 'get_state');
  }
  assert.doesNotMatch(JSON.stringify(down), /private/);
});

test('queue picker is single-use and a failed promotion never becomes a duplicate steer', t => {
  const { prompt, bridge, up, down, ack } = fixture(t);
  const q = queue([], ['private']);
  prompt('/queue pick');
  ack(q);
  const card = down.at(-1);
  const answer = { id: card.id, value: card.options[0] };
  bridge.uiResponse(answer);
  ack(q);
  ack({ promoted: false });
  bridge.uiResponse(answer);
  assert.deepEqual(up.map(f => f.type), ['get_state', 'get_state', 'promote_queued_message']);
  assert.doesNotMatch(JSON.stringify(down), /private/);
});

test('an overlay manages live children by exact ID and asks before stopping', t => {
  const { prompt, bridge, up, down, ack } = fixture(t);
  const list = { subagents: [{ id: 'Job-1', agent: 'test', task: 'private', status: 'running', sessionFile: 'private' }] };
  bridge.downstream({ type: 'agent_start' });
  prompt('/omp agents');
  ack(list);
  prompt('/omp agents steer Job-1 hello');
  ack(list);
  assert.equal(up.at(-1).type, 'steer_subagent');
  assert.equal(up.at(-1).message, 'hello');
  ack();
  prompt('/omp agents stop foreign');
  ack(list);
  assert.equal(up.at(-1).type, 'get_subagents');
  for (const cancelled of [true, false]) {
    prompt('/omp agents stop Job-1');
    ack(list);
    const card = down.at(-1);
    bridge.uiResponse({ id: card.id, value: card.options[0], cancelled });
    if (cancelled) assert.equal(up.at(-1).type, 'get_subagents');
    else {
      assert.equal(up.at(-1).type, 'get_subagents');
      ack(list);
      assert.equal(up.at(-1).type, 'cancel_subagent');
      ack({ cancelled: true });
    }
  }
  assert.ok(down.every(f => f.type === 'response' || f.type === 'extension_ui_request'));
  assert.doesNotMatch(JSON.stringify(down), /private/);
});

test('a stopped or replaced child is never cancelled by a stale choice', t => {
  const { prompt, bridge, up, down, ack } = fixture(t);
  prompt('omp:agents stop worker');
  ack({ subagents: [{ id: 'worker', parentToolCallId: 'first' }] });
  const card = down.at(-1);
  bridge.uiResponse({ id: card.id, value: card.options[0] });
  ack({ subagents: [{ id: 'worker', parentToolCallId: 'replacement' }] });
  assert.deepEqual(up.map(f => f.type), ['get_subagents', 'get_subagents']);
});

test('nested OMP handles are exact, a completed child cannot be cancelled and unsafe IDs stay hidden', t => {
  const { prompt, bridge, up, down, ack, result } = fixture(t);
  const agent = { id: 'Anna.Bob-2', parentToolCallId: 'first', index: 2, status: 'running',
    progress: { resolvedThinkingLevel: 'high', resolvedModelIsFallback: true, requests: 3, contextTokens: 272 } };
  const list = { subagents: [agent, { id: 'private/1' }, { id: 'private\n2' }, { id: 'private..3' }] };
  prompt('/omp agents show Anna.Bob-2');
  ack(list);
  assert.match(result(), /Anna\.Bob-2.*[\s\S]*high/);
  assert.match(result(), /272/);
  prompt('omp:agents steer Anna.Bob-2 hello');
  ack(list);
  assert.equal(up.at(-1).subagentId, agent.id);
  ack();
  prompt('omp:agents stop Anna.Bob-2');
  ack(list);
  const card = down.at(-1);
  bridge.uiResponse({ id: card.id, value: card.options[0] });
  ack({ subagents: [{ ...agent, status: 'completed' }] });
  assert.equal(up.at(-1).type, 'get_subagents');
  prompt('/omp agents');
  ack(list);
  assert.doesNotMatch(JSON.stringify(down), /private/);
});

test('pickers can reach later pages while old buttons and changed queue indices stay invalid', t => {
  const { prompt, ack, bridge, up, down, result } = fixture(t);
  function select(pattern) {
    const card = down.at(-1);
    const value = card.options.find(x => pattern.test(x));
    assert.ok(value, 'missing choice ' + pattern);
    const answer = { id: card.id, value };
    bridge.uiResponse(answer);
    bridge.uiResponse(answer);
  }
  const many = Array.from({ length: 14 }, (_, i) => ({ id: 'task' + (i + 1), status: 'running' }));
  prompt('/omp agents pick');
  ack({ subagents: many });
  select(/下一页/);
  select(/上一页/);
  select(/下一页/);
  select(/task14/);
  assert.match(result(), /task14/);
  const q = queue([], many.map(a => a.id));
  prompt('omp:queue pick');
  ack(q);
  select(/下一页/);
  select(/撤回 F6 /);
  ack(queue([], q.queuedMessages.followUp.slice(1)));
  assert.equal(up.at(-1).type, 'get_state');
  assert.match(result(), /最新编号/);
  const data = { tree: [leaf('root', null, many.map(a => leaf(a.id)))], leafId: 'task3' };
  prompt('/tree path');
  ack(data);
  assert.match(result(), /task3/);
  assert.doesNotMatch(result(), /task4/);
  prompt('/tree pick');
  ack(data);
  select(/下一页/);
  select(/^│ root /);
  ack(data);
  ack({ isSettled: true });
  assert.equal(up.at(-1).entryId, 'root');
});

test('settlement invalidates a pending queue selection without ending the next turn', t => {
  const { bridge, prompt, up, down, ack } = fixture(t);
  bridge.downstream({ type: 'agent_start' });
  prompt('omp:queue pick');
  ack(queue([], ['private']));
  const card = down.at(-1);
  assert.equal(bridge.downstream({ type: 'session_settled' }), false);
  bridge.uiResponse({ id: card.id, value: card.options[0] });
  assert.equal(bridge.pending, null);
  assert.equal(up.length, 1);
  assert.equal(down.at(-1).data.disposition, 'handled');
  assert.equal(bridge.queueFingerprint, null);
});

test('Pi live follow-up and steer preserve correlation, attachments and main turn settlement', t => {
  const { stdin: clientIn, stdout: clientOut } = createMockStreams();
  const { stdin: childIn, stdout: childOut } = createMockStreams();
  const p = createProxyPipeline({ clientIn, clientOut, childIn, childOut });
  t.after(() => p.stop());
  const toChild = collectLines(childIn), toClient = collectLines(clientOut);
  p.start();
  const put = (s, frame) => s.write(JSON.stringify(frame) + '\n');
  put(clientIn, { type: 'prompt', message: 'start' });
  put(childOut, { type: 'agent_start' });
  for (const [id, name, mode] of [[1, 'follow', 'followUp'], [2, 'steer', 'steer']]) {
    put(clientIn, { type: 'prompt', message: 'omp:queue ' + name + ' payload', images: [{}], id });
    assert.deepEqual(toChild.getJson().at(-1), { type: 'prompt', message: 'payload', images: [{}], id, streamingBehavior: mode });
  }
  put(clientIn, { type: 'prompt', message: 'omp:queue', id: 3 });
  put(childOut, { type: 'response', id: toChild.getJson().at(-1).id, command: 'get_state', success: true, data: queue() });
  assert.equal(toClient.getJson().at(-1).data.disposition, 'handled');
  assert.ok(!toClient.getJson().some(f => f.type === 'agent_settled' || f.type === 'message_update'));
  put(childOut, { type: 'agent_end' });
  put(childOut, { type: 'session_settled' });
  assert.equal(toClient.getJson().filter(f => f.type === 'agent_settled').length, 1);
});

test('live controls only match complete addresses and preserve native slash command priority', t => {
  const { bridge, prompt, up, ack } = fixture(t);
  for (const text of ['explain omp:queue', 'omp:queueing', 'omp:agents-test', 'omp:tree', 'omp:statusbar']) {
    assert.equal(prompt(text), false);
  }
  bridge.catalog.has = name => name === 'queue';
  assert.equal(prompt('/queue'), false);
  assert.equal(bridge.delivery({ type: 'prompt', message: '/queue steer text' }), undefined);
  assert.equal(bridge.delivery({ type: 'prompt', message: 'omp:queue steer /compact' }), undefined);
  assert.equal(bridge.delivery({ type: 'prompt', message: 'omp:queue follow text' }).message, 'text');
  for (const [message, type] of [['omp:agents', 'get_subagents'], ['omp:queue', 'get_state'], ['omp:status', 'get_state']]) {
    assert.ok(prompt(message));
    assert.equal(up.at(-1).type, type);
    ack({ subagents: [] });
  }
});
