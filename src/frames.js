'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The transport passes decoded records. Direct line-based callers may also
// supply malformed input, which must never be mistaken for a real RPC event.
function parseFrame(line) {
  try {
    const frame = JSON.parse(line);
    if (frame && typeof frame === 'object' && !Array.isArray(frame)) return frame;
  } catch { /* ignore malformed input */ }
  return {};
}

/** Drops a leading `provider/` from a model id, however often it repeats. */
function stripProviderPrefix(id, provider) {
  const prefix = `${provider}/`;
  while (id.startsWith(prefix) && id.length > prefix.length) id = id.slice(prefix.length);
  return id;
}

/**
 * Writes `data` to `file` through a temp file and a rename, so a concurrent
 * reader never sees a torn file. The caller creates the directory and decides
 * what a failure means.
 */
function atomicWriteFileSync(file, data) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

/**
 * omp's agent directory: an inherited PI_CODING_AGENT_DIR, else ~/.omp/agent,
 * always absolute. Every place that names that directory goes through here,
 * so a directory set by the launcher's environment is used consistently.
 * Resolving a relative value keeps the session symlink, which is read from
 * another directory, pointing at the place omp uses.
 */
function ompAgentDir() {
  return path.resolve(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.omp', 'agent'));
}

module.exports = { parseFrame, stripProviderPrefix, atomicWriteFileSync, ompAgentDir };
