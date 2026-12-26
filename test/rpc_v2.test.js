'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const { RpcTransport, FRAME_BYTES, MAX_BYTES, CHUNK_BYTES } = require('../src/rpc_v2');
const { readLines } = require('../src/line_reader');
const { createProxyPipeline } = require('../src/proxy');
const { collectLines } = require('./helpers');

const ready = { type: 'ready', protocolVersion: 1, supportedProtocolVersions: [1, 2],
  maxFrameBytes: FRAME_BYTES, maxReassembledFrameBytes: MAX_BYTES };
const ack = id => ({ type: 'response', id, command: 'negotiate_protocol', success: true, data: { protocolVersion: 2 } });

function fixture(options = {}) {
  const deliveries = [], sends = [], errors = [];
  const rpc = new RpcTransport({ send: f => sends.push(f), warn: e => errors.push(e),
    deliver: (line, f) => deliveries.push(f), ...options });
  const accept = f => rpc.accept(JSON.stringify(f));
  return { rpc, sends, deliveries, errors, accept, handshake() { accept(ready); accept(ack(sends[0].id)); } };
}

function chunks(payload) {
  const b = Buffer.isBuffer(payload) ? payload : Buffer.from(JSON.stringify(payload));
  const count = Math.ceil(b.length / CHUNK_BYTES);
  return Array.from({ length: count }, (_, index) => ({
    type: 'rpc_chunk', chunkId: 'rpc-7', count, index, byteLength: b.length,
    data: b.subarray(index * CHUNK_BYTES, (index + 1) * CHUNK_BYTES).toString('base64')
  }));
}

test('only LF frames records, even across byte-split UTF-8, CRLF, U+2028/29 and EOF', async () => {
  const lines = [], errors = [], stream = new PassThrough();
  readLines(stream, { maxBytes: 28, onLine: l => lines.push(l), onError: e => errors.push(e) });
  for (const byte of Buffer.from('中文😊\r\n"x\u2028y\u2029z"\na\rb\n' + 'x'.repeat(28) + '\n')) {
    stream.write(Buffer.from([byte]));
  }
  stream.write(Buffer.from([0xff, 10]));
  stream.end('ok\nlast');
  await new Promise(resolve => stream.once('end', resolve));
  assert.deepEqual(lines, ['中文😊', '"x\u2028y\u2029z"', 'a\rb', 'ok', 'last']);
  assert.deepEqual(errors, ['line-too-long', 'invalid-utf8']);
});

test('ready is unchanged, negotiation precedes the subscription, private reply is consumed', () => {
  const f = fixture();
  f.handshake();
  assert.deepEqual(f.deliveries, [ready]);
  assert.deepEqual(f.sends.map(x => x.type), ['negotiate_protocol', 'set_ask_dialog', 'set_subagent_subscription']);
  assert.equal(f.sends[0].protocolVersion, 2);
  assert.equal(f.sends[1].enabled, true);
  f.accept({ type: 'response', id: f.sends[1].id, command: 'set_ask_dialog', success: true });
  assert.deepEqual(f.deliveries, [ready]);
  assert.equal(f.rpc.version, 2);
  f.accept(ack('external'));
  assert.deepEqual(f.deliveries.at(-1), ack('external'));
});

test('unsupported limits, v1 peers and refused v2 negotiations keep regular traffic working', () => {
  for (const r of [{ ...ready, supportedProtocolVersions: [1] }, { ...ready, maxFrameBytes: 5 }, { ...ready, maxReassembledFrameBytes: 1 }]) {
    const f = fixture();
    f.accept(r);
    assert.deepEqual(f.sends.map(x => x.type), ['set_subagent_subscription']);
  }
  const f = fixture();
  f.accept(ready);
  f.accept({ ...ack(f.sends[0].id), success: false });
  f.accept({ type: 'response', id: f.sends[1].id, command: 'set_ask_dialog', success: false });
  f.accept({ type: 'ordinary' });
  assert.equal(f.rpc.version, 1);
  assert.deepEqual(f.deliveries, [ready, { type: 'ordinary' }]);
  assert.match(f.errors[0], /negotiation-failed/);
});

const big = { type: 'message_update', text: '测试🌏'.repeat(110000) + '\u2028end' };
const parts = chunks(big);
test('multibyte output survives real base64 boundaries without forwarding physical frames', () => {
  const f = fixture();
  f.handshake();
  parts.forEach(f.accept);
  assert.deepEqual(f.errors, []);
  assert.equal(f.deliveries.length, 2);
  assert.equal(f.deliveries[1].text, big.text);
});

test('rejects invalid sizes, noncanonical base64, missing, mismatched or duplicate parts', () => {
  const [first, second] = parts;
  for (const [prefix, patch, reason] of [
    [[], { chunkId: '' }, 'invalid-chunk'], [[], { index: -1 }, 'invalid-chunk'],
    [[], { count: 257 }, 'invalid-chunk'], [[], { byteLength: MAX_BYTES + 1 }, 'invalid-chunk'],
    [[], { byteLength: FRAME_BYTES - 1 }, 'invalid-chunk'], [[], { index: 1 }, 'out-of-order-chunk'],
    [[], { data: 'Zh==' }, 'invalid-base64'], [[], { data: '@*' }, 'invalid-base64'],
    [[], { data: Buffer.alloc(CHUNK_BYTES + 1).toString('base64') }, 'invalid-base64'],
    [[first], { index: 0 }, 'out-of-order-chunk'], [[first], { index: 2 }, 'out-of-order-chunk'],
    [[first], { chunkId: 'other' }, 'out-of-order-chunk'], [[first], { count: 7 }, 'out-of-order-chunk']
  ]) {
    const f = fixture();
    f.handshake();
    prefix.forEach(f.accept);
    f.accept({ ...(prefix.length ? second : first), ...patch });
    assert.deepEqual(f.errors, [reason]);
    assert.equal(f.rpc.group, null);
    assert.equal(f.deliveries.length, 1);
  }
});

test('invalid UTF-8, arrays, malformed JSON, nested chunks and wrong lengths never leak', () => {
  const padded = Buffer.from(JSON.stringify(big));
  padded[1500] = 255;
  for (const payload of [padded, [big], Buffer.alloc(FRAME_BYTES, 120), { ...big, type: 'rpc_chunk' }]) {
    const f = fixture();
    f.handshake();
    chunks(payload).forEach(f.accept);
    assert.deepEqual(f.errors, ['invalid-chunk-payload']);
  }
  for (const diff of [-1, 1]) {
    const f = fixture();
    f.handshake();
    parts.forEach(p => f.accept({ ...p, byteLength: p.byteLength + diff }));
    assert.deepEqual(f.errors, ['chunk-length-mismatch']);
  }
});

test('interleaving and idle timeouts release the group, then the next sequence works', async () => {
  const f = fixture({ timeoutMs: 8 });
  f.handshake();
  f.accept(parts[0]);
  f.accept({ type: 'message_end' });
  assert.equal(f.deliveries.at(-1).type, 'message_end');
  f.accept(parts[0]);
  await delay(30);
  assert.equal(f.rpc.group, null);
  assert.deepEqual(f.errors, ['interleaved-chunk', 'chunk-timeout']);
  parts.forEach(f.accept);
  assert.equal(f.deliveries.at(-1).text, big.text);
});

test('user separators survive both directions and only OMP internal job messages are hidden from Pi', t => {
  const clientIn = new PassThrough(), clientOut = new PassThrough();
  const childIn = new PassThrough(), childOut = new PassThrough();
  const upstream = collectLines(childIn), downstream = collectLines(clientOut);
  const pipeline = createProxyPipeline({ clientIn, clientOut, childIn, childOut });
  pipeline.start();
  t.after(() => pipeline.stop());
  const write = f => childOut.write(JSON.stringify(f) + '\n');
  const text = '<system-notice>demo\u2028a\u2029b</system-notice>';
  const prompt = { type: 'prompt', message: text, id: 'p1' };
  for (const byte of Buffer.from(JSON.stringify(prompt) + '\r\n')) clientIn.write(Buffer.from([byte]));
  assert.deepEqual(upstream.getJson(), [prompt]);
  const job = { role: 'custom', customType: 'async-result', content: 'INTERNAL_JOB_42', display: true };
  const keep = [{ role: 'custom', customType: 'notification', display: true, content: text },
    { role: 'user', content: text }, { role: 'assistant', content: text, customType: 'async-result' }];
  const events = ['message_start', 'message_update', 'message_end'];
  for (const type of events) write({ type, message: job });
  for (const message of keep) write({ type: 'message_end', message });
  write({ type: 'agent_end', isTerminal: true, messages: [job, ...keep, job] });
  write({ type: 'response', command: 'get_messages', id: 'hist', success: true, data: { messages: [job] } });
  write({ type: 'session_settled' });
  assert.deepEqual(downstream.getJson(), [
    ...keep.map(message => ({ type: 'message_end', message })),
    { type: 'agent_end', isTerminal: true, messages: keep },
    { type: 'response', command: 'get_messages', id: 'hist', success: true, data: { messages: [] } },
    { type: 'agent_settled', aborted: false }
  ]);
  assert.doesNotMatch(downstream.lines.join('\n'), /INTERNAL_JOB_42/);

  write(ready);
  write(ack(upstream.getJson().find(f => f.type === 'negotiate_protocol').id));
  const data = { nextCursor: 'opaque', total: 4, messages: [...keep, { ...job, content: big.text }] };
  const page = { type: 'response', command: 'get_messages_page', id: 'page', success: true, data };
  chunks(page).forEach(write);
  assert.deepEqual(downstream.getJson().at(-1), { ...page, data: { ...data, messages: keep } });
});

test('reassembled get_state responses pass through the normal settlement translation', t => {
  const clientIn = new PassThrough(), clientOut = new PassThrough();
  const childIn = new PassThrough(), childOut = new PassThrough();
  const upstream = collectLines(childIn), downstream = collectLines(clientOut);
  const pipeline = createProxyPipeline({ clientIn, clientOut, childIn, childOut });
  pipeline.start();
  t.after(() => pipeline.stop());
  const write = f => childOut.write(JSON.stringify(f) + '\n');
  write(ready);
  write(ack(upstream.getJson()[0].id));
  chunks({ type: 'response', command: 'get_state', success: true, id: 5,
    data: { queuedMessageCount: 2, hasPendingAsyncWork: true, systemPrompt: big.text } }).forEach(write);
  const out = downstream.getJson().filter(f => f.method !== 'notify');
  assert.equal(out.length, 2);
  assert.equal(out[1].data.pendingMessageCount, 3);
  assert.equal(out[1].data.systemPrompt, big.text);
});
