'use strict';

const { randomUUID } = require('node:crypto');
const { TextDecoder } = require('node:util');

const FRAME_BYTES = 1024 * 1024;
const MAX_BYTES = 64 * FRAME_BYTES;
const CHUNK_BYTES = 256 * 1024;
const MAX_CHUNKS = Math.ceil(MAX_BYTES / CHUNK_BYTES);

function supportsV2(ready) {
  return ready.type === 'ready' &&
    Array.isArray(ready.supportedProtocolVersions) &&
    ready.supportedProtocolVersions.includes(2) &&
    ready.maxFrameBytes === FRAME_BYTES &&
    ready.maxReassembledFrameBytes === MAX_BYTES;
}

// OMP emits a contiguous sequence, never multiplexed streams of chunks.
// Keep only received bytes, not the declared (potentially 64 MiB) size.
class RpcTransport {
  constructor({ send, deliver, warn, timeoutMs = 30000, onProtocol = () => {} }) {
    this.send = send;
    this.deliver = deliver;
    this.warn = warn;
    this.timeoutMs = timeoutMs;
    this.onProtocol = onProtocol;
    this.version = 1;
    this.negotiation = null;
    this.dialogRequest = null;
    this.ready = false;
    this.group = null;
    this.timer = null;
  }

  reset(error) {
    clearTimeout(this.timer);
    this.timer = null;
    this.group = null;
    if (error) this.warn(error);
  }

  accept(line) {
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      return this.reset('invalid-json');
    }
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) return this.reset('invalid-record');
    if (frame.type === 'rpc_chunk') {
      if (this.version !== 2) return this.reset('unexpected-chunk');
      return this.chunk(frame);
    }
    if (this.group) this.reset('interleaved-chunk');
    if (frame.type === 'response' && this.dialogRequest && frame.id === this.dialogRequest) {
      // Older builds use select/editor when the opt-in is unavailable.
      this.dialogRequest = null;
      return;
    }
    if (frame.type === 'response' && this.negotiation && frame.id === this.negotiation) {
      this.negotiation = null;
      if (frame.command === 'negotiate_protocol' && frame.success === true && frame.data?.protocolVersion === 2) {
        this.version = 2;
      } else {
        this.warn('negotiation-failed, remaining on v1');
      }
      this.onProtocol(this.version);
      return;
    }
    if (!this.ready && frame.type === 'ready') {
      this.ready = true;
      this.deliver(line, frame);
      if (supportsV2(frame)) {
        this.negotiation = 'ompt3-protocol-' + randomUUID();
        this.send({ id: this.negotiation, type: 'negotiate_protocol', protocolVersion: 2 });
        // Connection-scoped UI capability, independent of tools and approvals.
        // OMP handles this even while extension startup is awaiting a dialog.
        this.dialogRequest = 'ompt3-dialog-' + randomUUID();
        this.send({ id: this.dialogRequest, type: 'set_ask_dialog', enabled: true });
      } else {
        this.onProtocol(1);
      }
      this.send({ type: 'set_subagent_subscription', level: 'events' });
      return;
    }
    this.deliver(line, frame);
  }

  chunk({ chunkId, index, count, byteLength, data }) {
    if (typeof chunkId !== 'string' || !chunkId || chunkId.length > 128 ||
        !Number.isSafeInteger(count) || count < 2 || count > MAX_CHUNKS ||
        !Number.isSafeInteger(index) || index < 0 || index >= count ||
        !Number.isSafeInteger(byteLength) || byteLength < FRAME_BYTES || byteLength > MAX_BYTES) {
      return this.reset('invalid-chunk');
    }
    const group = this.group ?? { chunkId, count, byteLength, parts: [], received: 0 };
    if (group.chunkId !== chunkId || group.count !== count || group.byteLength !== byteLength ||
        index !== group.parts.length) return this.reset('out-of-order-chunk');
    if (typeof data !== 'string' || !data.length || data.length > Math.ceil(CHUNK_BYTES / 3) * 4) {
      return this.reset('invalid-base64');
    }
    const part = Buffer.from(data, 'base64');
    if (part.length > CHUNK_BYTES || part.toString('base64') !== data) return this.reset('invalid-base64');
    group.parts.push(part);
    group.received += part.length;
    if (group.received > byteLength) return this.reset('chunk-length-mismatch');
    if (group.parts.length < count) {
      this.group = group;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.reset('chunk-timeout'), this.timeoutMs);
      this.timer.unref();
      return;
    }
    this.reset();
    if (group.received !== byteLength) return this.reset('chunk-length-mismatch');
    let text, frame;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(group.parts, byteLength));
      frame = JSON.parse(text);
    } catch {
      return this.reset('invalid-chunk-payload');
    }
    if (!frame || typeof frame !== 'object' || Array.isArray(frame) || frame.type === 'rpc_chunk') {
      return this.reset('invalid-chunk-payload');
    }
    // JSON permits insignificant line breaks. T3 requires a single JSONL record.
    this.deliver(/[\n\r]/.test(text) ? JSON.stringify(frame) : text, frame);
  }
}

module.exports = { RpcTransport, FRAME_BYTES, MAX_BYTES, CHUNK_BYTES };
