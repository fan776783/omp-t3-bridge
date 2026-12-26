'use strict';

const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { atomicWriteFileSync } = require('./frames');

// Restoring a jump never reopens a file or selects a session. The hash
// names one OMP journal. Only bounded node IDs live in the state file,
// and the caller resolves each ID against a fresh tree before navigating.
function navigationStore(env = process.env) {
  if (env.OMPT3_TREE_HISTORY === '0') return;
  const root = path.resolve(env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'omp-t3', 'navigation');
  const valid = list => Array.isArray(list) && list.length <= 32 &&
    list.every(id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id));
  return {
    attach(state, session) {
      if (typeof session?.sessionFile !== 'string' || !session.sessionFile ||
          typeof session.sessionId !== 'string' || !session.sessionId) return;
      const key = createHash('sha256').update(JSON.stringify([session.sessionId, session.sessionFile])).digest('hex');
      const file = path.join(root, key + '.json');
      if (state.navFile === file) return;
      state.navFile = file;
      state.locations = [];
      state.forward = [];
      try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size > 10000) return;
        const { back, forward } = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (valid(back) && valid(forward)) {
          state.locations = back;
          state.forward = forward;
        }
      } catch { /* New, missing or invalid history starts empty. */ }
    },
    save(state) {
      if (!state.navFile || !valid(state.locations) || !valid(state.forward)) return;
      try {
        fs.mkdirSync(root, { recursive: true, mode: 0o700 });
        atomicWriteFileSync(state.navFile, JSON.stringify({ back: state.locations, forward: state.forward }));
        return true;
      } catch { return false; }
    }
  };
}

module.exports = { navigationStore };
