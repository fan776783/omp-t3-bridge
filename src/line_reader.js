'use strict';

// Split on LF only. readline also treats embedded U+2028, U+2029 and CR
// as separators. Neither a JS string nor a stream chunk is a wire record.
const { TextDecoder } = require('node:util');

function readLines(stream, { maxBytes, onLine, onError }) {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let parts = [];
  let bytes = 0;
  let skipping = false;

  function reset() {
    parts = [];
    bytes = 0;
    skipping = false;
  }

  function finish() {
    if (!bytes || skipping) return reset();
    let line = parts.length === 1 ? parts[0] : Buffer.concat(parts, bytes);
    reset();
    if (line.at(-1) === 13) line = line.subarray(0, -1);
    if (!line.length) return;
    let text;
    try {
      text = decoder.decode(line);
    } catch {
      onError('invalid-utf8');
      return;
    }
    onLine(text);
  }

  function data(input) {
    const chunk = Buffer.isBuffer(input) ? input : Buffer.from(input);
    let start = 0;
    while (start < chunk.length) {
      const lf = chunk.indexOf(10, start);
      const end = lf < 0 ? chunk.length : lf;
      if (!skipping && end > start) {
        bytes += end - start;
        // The physical record budget includes its terminating LF.
        if (bytes + 1 > maxBytes) {
          reset();
          skipping = true;
          onError('line-too-long');
        } else {
          parts.push(chunk.subarray(start, end));
        }
      }
      if (lf < 0) break;
      finish();
      start = lf + 1;
    }
  }

  stream.on('data', data);
  stream.once('end', finish);
  return () => {
    stream.off('data', data);
    stream.off('end', finish);
    reset();
  };
}

module.exports = { readLines };
