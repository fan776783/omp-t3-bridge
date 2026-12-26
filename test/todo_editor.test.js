'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { markdown, parseList } = require('../src/todo_editor');
const { OmpCommands } = require('../src/omp_commands');

const initial = [{ name: 'Stage A', tasks: [
  { content: 'First\n# continued\n\n- [ ] literal\n  \\indented', status: 'completed' },
  { content: 'Second', status: 'pending' }
] }];
const snapshot = { sessionId: 's', isSettled: true, todoPhases: initial, systemPrompt: 'private' };
const commit = '保存当前分支的待办';
const leaf = { leafId: 'one' };

function start(t, state = snapshot) {
  const out = [], sent = [];
  const commands = new OmpCommands({ send: r => sent.push(r), show: r => out.push(r), catalog: { has: () => false } });
  t.after(() => commands.dispose());
  const ack = data => commands.downstream({ id: sent.at(-1).id, command: sent.at(-1).type,
    type: 'response', success: true, data });
  const reply = (value, id = out.at(-1).id) => commands.uiResponse({ id, value });
  commands.upstream({ type: 'prompt', id: 'begin', message: '/omp todo edit' });
  ack(state);
  if (sent.at(-1).type === 'get_tree') ack(leaf);
  return { commands, out, sent, ack, reply };
}

test('branch todo editor round-trips OMP markdown and rejects malformed or ambiguous status changes', () => {
  const phases = [...initial, { name: '验证', tasks: [
    { content: 'one', status: 'in_progress' }, { content: 'two', status: 'abandoned' }
  ] }];
  const text = markdown(phases);
  assert.match(text, /- \[\/\] one\n- \[-\] two/);
  assert.deepEqual(parseList(text.replaceAll('\n', '\r\n')), phases);
  assert.deepEqual(parseList(''), []);
  for (const s of ['orphan', '# A\n- [!] nope', '# A\n- [/] 1\n- [/] 2', '# A\n- [ ] ', '# A\n\0',
    '# A\n- [ ] ' + 'a'.repeat(33000)]) assert.equal(parseList(s), undefined);
});

test('the editor requires explicit confirmation and a fresh matching state and leaf before saving', t => {
  const { out, sent, reply, ack } = start(t);
  const edit = out.at(-1);
  assert.equal(edit.method, 'editor');
  assert.deepEqual(parseList(edit.prefill), initial);
  reply('bad');
  assert.match(out.at(-1).title, /格式错误/);
  assert.equal(out.at(-1).prefill, 'bad');
  reply(edit.prefill + '\n- [/] Third');
  assert.deepEqual(out.at(-1).options, ['取消', commit]);
  reply(commit, edit.id);
  assert.equal(sent.length, 2);
  reply(commit);
  ack(snapshot);
  ack(leaf);
  assert.deepEqual(sent.map(f => f.type), ['get_state', 'get_tree', 'get_state', 'get_tree', 'set_todos']);
  const saved = sent.at(-1).phases;
  assert.deepEqual(saved[0].tasks.at(-1), { content: 'Third', status: 'in_progress' });
  assert.equal(initial[0].tasks.length, 2);
  ack({ todoPhases: saved });
  assert.match(JSON.stringify(out), /已更新当前分支/);
  assert.doesNotMatch(JSON.stringify(out), /private/);
});

test('no writing through stale state, different session, changed branch, cancellation or malformed RPC input', t => {
  for (const state of [{ ...snapshot, sessionId: 's2' }, { ...snapshot, isStreaming: true },
    { ...snapshot, todoPhases: [] }, snapshot]) {
    const { ack, reply, sent } = start(t);
    reply('# Stage\n- [x] Task');
    reply(commit);
    ack(state);
    if (state === snapshot) ack({ leafId: 'other' });
    assert.ok(sent.every(r => r.type.startsWith('get_')));
  }
  for (const response of [undefined, commit, '取消', 'arbitrary']) {
    const { out, sent, reply } = start(t);
    reply('');
    assert.deepEqual(out.at(-1).options, ['取消', '清空当前分支的待办']);
    reply(response);
    assert.ok(sent.every(r => r.type.startsWith('get_')));
  }
});

test('editor refuses lossy RPC shapes, active work and oversized lists before showing their contents', t => {
  const extra = [{ name: 'Stage', tasks: [{ content: 'private', status: 'pending', notes: ['context'] }] }];
  for (const patch of [{ todoPhases: extra }, { isSettled: false }, { hasPendingAsyncWork: true },
    { queuedMessageCount: 1 }, { todoPhases: [{ name: 'private'.repeat(5000), tasks: [] }] }]) {
    const { out, sent } = start(t, { ...snapshot, ...patch });
    assert.equal(sent.length, 1);
    assert.doesNotMatch(JSON.stringify(out), /private|"editor"/);
  }
});
