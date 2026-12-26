'use strict';

const { PassThrough } = require('node:stream');
const fs = require('node:fs');
const path = require('node:path');

// spawn/execFile do not interpret shebangs on Windows. Exercise the same
// executable boundary there, including quoting of the forwarded arguments.
function fakeOmp(dir, source, executable = true) {
  const script = path.join(dir, 'fake-omp.cjs');
  fs.writeFileSync(script, '#!' + process.execPath + '\n' + source, { mode: executable ? 0o755 : 0o644 });
  if (process.platform !== 'win32' || !executable) return script;
  const exe = path.join(dir, 'fake-omp.exe');
  require('../scripts/windows-launcher').buildLauncher(script, exe);
  return exe;
}

/**
 * Creates paired readable and writable PassThrough streams for mocking stdio.
 */
function createMockStreams() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();

  return { stdin, stdout, stderr };
}

/**
 * Collects lines emitted by a stream into an array.
 * @param {import('node:stream').Readable} stream
 * @returns {{ lines: string[], getJson: () => any[] }}
 */
function collectLines(stream) {
  const lines = [];
  let buffer = '';

  stream.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    const parts = buffer.split('\n');
    buffer = parts.pop() || '';
    for (const part of parts) {
      if (part.trim().length > 0) {
        lines.push(part);
      }
    }
  });

  return {
    lines,
    getJson: () => lines.map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    }).filter(Boolean)
  };
}

module.exports = {
  fakeOmp,
  createMockStreams,
  collectLines
};
