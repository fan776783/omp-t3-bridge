'use strict';

// Only used as OMP_PATH for the isolated --settlement smoke test. Relay
// the installed binary, withholding a single terminal event on its way
// to the bridge. Record event kinds only, never the contents of RPC data.
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { readLines } = require('../src/line_reader');
const { FRAME_BYTES } = require('../src/rpc_v2');
const { OMPT3_TEST_REAL_OMP: omp, OMPT3_TEST_EVENTS: events } = process.env;
if (!omp || !events || process.env.OMPT3_ISSUES !== '0') throw new Error('Missing isolated settlement fixture');
const args = process.argv.slice(2);
const rpc = args.includes('rpc-ui');
const child = spawn(omp, args, {
  env: { ...process.env, OMP_PATH: omp }, windowsHide: true,
  stdio: ['inherit', rpc ? 'pipe' : 'inherit', 'inherit']
});
child.on('close', code => { process.exitCode = code ?? 1; });
if (rpc && args.includes('--no-tools')) {
  fs.writeFileSync(events + '.no-tools', 'started');
  child.stdout.pipe(process.stdout);
} else if (rpc) {
  const mark = kind => fs.appendFileSync(events, kind + '\n');
  let omit = false;
  readLines(child.stdout, {
    maxBytes: FRAME_BYTES,
    onError: () => mark('invalid'),
    onLine(line) {
      const frame = JSON.parse(line);
      if (frame.type === 'prompt_result' && frame.agentInvoked && frame.sessionSettled && !fs.existsSync(events)) {
        mark('announced');
        omit = true;
      }
      if (frame.type === 'session_settled') {
        if (omit) {
          omit = false;
          return mark('omitted');
        }
        if (fs.existsSync(events)) mark('native');
      }
      if (frame.type === 'response' && frame.command === 'get_state' &&
          typeof frame.id === 'string' && frame.id.startsWith('ompt3-settle-')) {
        mark(frame.data?.isSettled ? 'idle' : 'busy');
      }
      process.stdout.write(line + '\n');
    }
  });
}
