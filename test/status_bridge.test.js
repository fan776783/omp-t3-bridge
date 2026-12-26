'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { StatusBridge } = require('../src/status_bridge');

test('queue and side status updates are count-only, deduplicated and cleared independently', () => {
  const frames = [];
  const bridge = new StatusBridge(f => frames.push(f), '');
  for (const message of ['private', 'new']) {
    bridge.accept({ type: 'queue_update', steering: [message], followUp: ['hidden'] });
  }
  bridge.side(true);
  bridge.accept({ type: 'queue_update', steering: [], followUp: [] });
  bridge.side(false);
  bridge.clear();
  assert.deepEqual(frames.map(f => [f.statusKey, f.statusText]), [
    ['ompt3-queue', 'OMP 引导 1 · 追加 1'], ['ompt3-side', 'OMP 旁问中'], ['ompt3-queue', ''], ['ompt3-side', '']
  ]);
  assert.ok(frames.every(f => f.method === 'setStatus' && f.type === 'extension_ui_request'));
  assert.equal(new Set(frames.map(f => f.id)).size, frames.length);
  assert.doesNotMatch(JSON.stringify(frames), /private|hidden|new/);
});

test('text widgets require explicit keys, exclude internal channels, strip control bytes and clear on navigation', () => {
  const frames = [];
  const bridge = new StatusBridge(f => frames.push(f), ' alpha,ompt3-active-tools,t3-compaction-point,subagent-async,alpha,b,c,d,e,*');
  const widget = (widgetKey, widgetLines) => bridge.accept({ type: 'extension_ui_request', method: 'setWidget',
    widgetKey, widgetLines });
  for (const key of ['private', 'ompt3-active-tools', 't3-compaction-point', 'subagent-async', 'e']) {
    assert.equal(widget(key, ['private']), false);
  }
  assert.equal(frames.length, 0);
  assert.equal(widget('alpha', ['\x1b[32mReady\x1b[0m', '', '\u202e2/3']), true);
  assert.equal(frames[0].statusText, 'Ready · 2/3');
  widget('b', ['x'.repeat(4096)]);
  assert.equal(frames.at(-1).statusText.length, 180);
  widget('b');
  assert.equal(frames.at(-1).statusText, '');
  bridge.accept({ type: 'response', success: false, command: 'navigate_tree' });
  assert.equal(frames.length, 3);
  bridge.accept({ type: 'response', success: true, command: 'navigate_tree' });
  assert.equal(frames.at(-1).statusKey, 'ompt3-widget-0');
  assert.equal(frames.at(-1).statusText, '');
  assert.equal(frames.length, 4);
});
