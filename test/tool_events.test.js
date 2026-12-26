'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { relayT3Result, ToolEvents, editEvent, editPatch } = require('../src/tool_events');

const htmlRender = { title: 'Bridge', height: 120, heights: [[320, 160], [640, 120]], attachmentId: 'demo-1' };
const result = {
  toolName: 'mcp__t3-code__html_render', toolCallId: 'c1', details: { server: 't3-code', tool: 'html_render' },
  content: [{ type: 'text', text: JSON.stringify({ htmlRender: { ...htmlRender, html: 'not forwarded' } }) }]
};

function fixture() {
  const frames = [];
  const tools = new ToolEvents(frame => frames.push(frame));
  const ctx = { ui: { setWidget(widgetKey, widgetLines) {
    tools.accept({ type: 'extension_ui_request', method: 'setWidget', widgetKey, widgetLines });
  } } };
  return { tools, ctx, frames };
}

test('T3 mounted and proxy render results preserve the attachment once without forwarding HTML', () => {
  const { tools, ctx, frames } = fixture();
  relayT3Result(result, ctx);
  relayT3Result(result, ctx);
  assert.deepEqual(frames.map(f => f.type), ['tool_execution_start', 'tool_execution_end']);
  assert.equal(frames[0].toolCallId, frames[1].toolCallId);
  assert.deepEqual(frames[1].result.structuredContent, { htmlRender });
  assert.doesNotMatch(JSON.stringify(frames), /not forwarded/);
  tools.accept({ type: 'session_settled' });
  const proxy = { ...result, toolName: 'mcp__t3_code__tool_call',
    details: { server: 't3-code', tool: 'tool_call' }, input: { name: 'html_render' } };
  relayT3Result(proxy, ctx);
  assert.deepEqual(frames[3].result.structuredContent, { htmlRender });
});

test('no duplicate for a direct tool, no cards from command text, a foreign server, errors or malformed output', () => {
  const { tools, ctx, frames } = fixture();
  assert.equal(tools.accept({ ...result, type: 'tool_execution_start' }), false);
  relayT3Result(result, ctx);
  tools.accept({ type: 'session_settled' });
  for (const overrides of [
    { toolName: 'bash' }, { details: { server: 'other', tool: 'html_render' } }, { isError: true },
    { content: [{ type: 'text', text: 'broken' }] },
    { content: [{ type: 'text', text: JSON.stringify({ htmlRender: { ...htmlRender, attachmentId: '../x' } }) }] }
  ]) relayT3Result({ ...result, ...overrides }, ctx);
  assert.equal(tools.accept({ type: 'message_end', message: result }), false);
  assert.equal(tools.accept({ type: 'extension_ui_request', method: 'setWidget', widgetKey: 'else' }), false);
  assert.equal(frames.length, 0);
});

test('mounted T3 tools produce one result card without copying inputs or response bodies', () => {
  const { tools, ctx, frames } = fixture();
  const event = {
    toolName: 'mcp__t3_code__orchestrator_capabilities', toolCallId: 'cap',
    details: { server: 't3-code', tool: 'orchestrator_capabilities' }, isError: false,
    input: { value: 'private-input' }, content: [{ type: 'text', text: 'private-output' }]
  };
  relayT3Result(event, ctx);
  relayT3Result(event, ctx);
  assert.deepEqual(frames.map(f => f.type), ['tool_execution_start', 'tool_execution_end']);
  assert.equal(frames[0].toolName, 'mcp__t3-code__orchestrator_capabilities');
  assert.equal(frames[1].toolCallId, frames[0].toolCallId);
  assert.equal(frames[1].isError, false);
  assert.deepEqual(frames[1].result, { content: [], details: event.details });
  relayT3Result({ ...event, toolCallId: 'err', isError: true }, ctx);
  assert.equal(frames[3].isError, true);
  const direct = { ...event, toolCallId: 'direct' };
  assert.equal(tools.accept({ ...direct, type: 'tool_execution_start' }), false);
  relayT3Result(direct, ctx);
  assert.equal(frames.length, 4);
  assert.doesNotMatch(JSON.stringify(frames), /private-/);
  tools.accept({ type: 'session_settled' });
  relayT3Result(event, ctx);
  assert.equal(frames.length, 6);
});

test('mounted cards require matching T3 tool metadata and ignore private or malformed results', () => {
  const { tools, ctx, frames } = fixture();
  const event = { toolName: 'mcp__t3-code__read', toolCallId: 'read',
    details: { server: 't3-code', tool: 'read' }, isError: false };
  for (const overrides of [
    { toolName: 'bash' }, { details: { server: 'other', tool: 'read' } },
    { details: { server: 't3-code', tool: 'other' } }, { toolCallId: '' }, { isError: 'false' },
    { toolName: 'mcp__t3-code__request_secret', details: { server: 't3-code', tool: 'request_secret' } }
  ]) relayT3Result({ ...event, ...overrides }, ctx);
  for (const tool of ['request_secret', 'html_render', 'tool_call', 'bad/name', null]) {
    assert.equal(tools.accept({ type: 'extension_ui_request', method: 'setWidget', widgetKey: 'ompt3-mcp-result',
      widgetLines: [JSON.stringify({ toolCallId: 'read', tool, isError: false })] }), true);
  }
  assert.equal(frames.length, 0);
});

test('only successful single-file OMP edit snapshots become Pi patches, preserving metadata', () => {
  const details = { path: 'f.txt', oldText: 'old\n', newText: 'new\n', editedPaths: ['f.txt'] };
  const f = { type: 'tool_execution_end', toolName: 'edit', toolCallId: 'e', result: { details } };
  const rendered = editEvent(f);
  assert.equal(rendered.args.path, 'f.txt');
  assert.equal(rendered.result.details.patch, '--- f.txt\n+++ f.txt\n@@ -1,1 +1,1 @@\n-old\n+new\n');
  assert.equal(rendered.result.details.newText, 'new\n');
  assert.equal(f.result.details.patch, undefined);
  for (const overrides of [{ isError: true }, { aborted: true }, { toolName: 'bash' },
    { result: { details: { ...details, editedPaths: ['f.txt', 'g.txt'] } } },
    { result: { details: { ...details, patch: 'native' } } }]) assert.equal(editEvent({ ...f, ...overrides }), null);
  assert.match(editPatch('f', '', 'new'), /@@ -0,0 \+1,1 @@\n\+new\n\\ No newline/);
  assert.match(editPatch('f', 'old\r\n', ''), /@@ -1,1 \+0,0 @@\n-old\n$/);
  assert.equal(editPatch('f', 'same', 'same'), null);
  assert.equal(editPatch('f', '', '\n'.repeat(100001)), null);
});

test('partially rejected single-file edits keep the error and show only the landed diff once', () => {
  const { tools, frames } = fixture();
  const details = { path: 'a.txt', op: 'update', oldText: 'A\nB\n', newText: 'C\nB\n', rejected: 'private' };
  const f = { toolCallId: 'mixed', type: 'tool_execution_end', toolName: 'edit', isError: true, result: { details } };
  for (const d of [{ ...details, rejected: undefined }, { ...details, snapshotsPruned: true },
    { ...details, editedPaths: ['a.txt', 'b.txt'] }, { ...details, newText: details.oldText }]) {
    assert.equal(tools.accept({ ...f, toolCallId: 'ignored', result: { details: d } }), false);
    assert.equal(frames.length, 0);
  }
  assert.equal(tools.accept(f), false);
  assert.equal(tools.accept(f), false);
  assert.equal(f.isError, true);
  assert.equal(frames.length, 2);
  assert.equal(frames[1].parentToolCallId, 'mixed');
  assert.match(frames[1].result.details.patch, /-A\n\+C\n B/);
  assert.doesNotMatch(JSON.stringify(frames), /private/);
});

test('completed rename, create and delete snapshots preserve source and destination', () => {
  const render = details => editEvent({ type: 'tool_execution_end', toolName: 'edit', result: { details } });
  const change = { path: 'new', sourcePath: 'old', move: 'new', oldText: 'same', newText: 'same',
    editedPaths: ['old', 'new'] };
  assert.equal(render(change).result.details.patch, 'rename from old\nrename to new\n--- old\n+++ new\n');
  assert.match(render({ ...change, newText: 'After\n' }).result.details.patch, /--- old\n\+\+\+ new\n[\s\S]*\+After/);
  assert.match(render({ path: 'a', op: 'create', newText: 'a\n' }).result.details.patch, /^--- \/dev\/null\n\+\+\+ a/);
  assert.match(render({ path: 'b', op: 'delete', oldText: 'b\n' }).result.details.patch, /^--- b\n\+\+\+ \/dev\/null/);
  for (const invalid of [{ sourcePath: undefined }, { sourcePath: '\n' }, { path: 'not-target' },
    { snapshotsPruned: true }, { oldText: undefined }, { newText: '\0binary' }]) {
    assert.equal(render({ ...change, ...invalid }), null);
  }
});

test('todo notices count only committed transitions, preserving the native tool and hiding task text', () => {
  const { tools, frames } = fixture();
  const phases = [{ name: 'private', tasks: ['pending', 'in_progress', 'completed', 'abandoned']
    .map(status => ({ status, content: 'private', notes: ['private'] })) }];
  const submit = (details, extra = {}) => tools.accept({
    type: 'tool_execution_end', toolName: 'todo', result: { details: { phases, ...details } }, ...extra
  });
  submit({ uncommitted: 'stale' });
  submit({ op: 'view' });
  submit({}, { isError: true });
  assert.equal(frames.length, 0);
  assert.equal(submit({ op: 'start' }), false);
  submit({ op: 'start' });
  assert.equal(frames.length, 1);
  assert.match(frames[0].message, /已完成 1\/3.*进行中 1.*待处理 1.*已放弃 1/);
  assert.doesNotMatch(JSON.stringify(frames), /private/);
});

test('batch edit displays only landed snapshots, preserves parent and ignores duplicate, failed and aborted batches', () => {
  const { tools, frames } = fixture();
  const entry = { path: 'file', oldText: 'old', newText: 'new' };
  const details = { perFileResults: [entry, { ...entry, path: 'b' }, { ...entry, isError: true },
    { ...entry, snapshotsPruned: true }, { ...entry, path: 'bad\npath' }, null] };
  const f = { toolCallId: 'a', type: 'tool_execution_end', toolName: 'edit', result: { details } };
  assert.equal(tools.accept({ ...f, isError: true }), false);
  assert.equal(tools.accept({ ...f, aborted: true }), false);
  assert.equal(frames.length, 0);
  assert.equal(tools.accept(f), false);
  assert.equal(tools.accept(f), false);
  assert.equal(frames.length, 4);
  assert.deepEqual(frames.map(item => item.args.path), ['file', 'file', 'b', 'b']);
  assert.ok(frames.every(item => item.parentToolCallId === 'a'));
  assert.equal(frames[0].toolCallId, frames[1].toolCallId);
  assert.notEqual(frames[1].toolCallId, frames[3].toolCallId);
  assert.match(frames[3].result.details.patch, /--- b\n\+\+\+ b/);
  tools.accept({ type: 'session_settled' });
  assert.equal(tools.accept({ ...f, isError: true, result: { details: { ...details, rejected: 'partial' } } }), false);
  assert.equal(frames.length, 8);
});
