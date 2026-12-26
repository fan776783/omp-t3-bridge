'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseArgs } = require('../src/cli.js');

// Pin the stock (Lite) argument translation without any injected overlay.
// The default preset is covered by edition.test.js and delegate-enforcement.test.js.
process.env.OMPT3_EDITION = 'lite';
process.env.OMPT3_DELEGATE_TASKS = '0';
process.env.OMPT3_SUBAGENT_ALLOWED_MODELS = '';
process.env.OMPT3_SUBAGENT_DISALLOWED_MODELS = '';

test('parseArgs rewrites --mode rpc to --mode rpc-ui', () => {
  const result = parseArgs(['--mode', 'rpc', '--session', 'abc-123']);
  assert.equal(result.action, 'proxy');
  assert.deepEqual(result.ompArgs, ['--mode', 'rpc-ui', '--session', 'abc-123']);
});

test('parseArgs rewrites --mode=rpc to --mode=rpc-ui', () => {
  const result = parseArgs(['--mode=rpc', '--hide-thinking']);
  assert.equal(result.action, 'proxy');
  assert.deepEqual(result.ompArgs, ['--mode=rpc-ui', '--hide-thinking']);
});

test('parseArgs defaults to --mode rpc-ui when no mode is supplied (zero-flag UX)', () => {
  const result = parseArgs([]);
  assert.equal(result.action, 'proxy');
  assert.deepEqual(result.ompArgs, ['--mode', 'rpc-ui']);
});

test('parseArgs preserves custom flags and ordering', () => {
  const result = parseArgs(['--session', 'xyz', '--mode', 'rpc', '--fork', 'prev-1']);
  assert.equal(result.action, 'proxy');
  assert.deepEqual(result.ompArgs, ['--session', 'xyz', '--mode', 'rpc-ui', '--fork', 'prev-1']);
});

// T3 Code's Pi driver launches its short-lived discovery probes as
// `--mode rpc --no-session --offline`. omp has no --offline flag and exits
// on sight, which starves T3's provider manifest of commands and skills
// ("No skills found" in the $ menu). The shim must drop the flag while
// keeping everything else T3 passes.
test('parseArgs drops the T3 discovery --offline flag omp rejects', () => {
  const result = parseArgs(['--mode', 'rpc', '--no-session', '--offline']);
  assert.equal(result.action, 'proxy');
  assert.deepEqual(result.ompArgs, ['--mode', 'rpc-ui', '--no-session']);
  assert.deepEqual(result.delegation.fallbackArgs, ['--mode', 'rpc-ui', '--no-session']);
});

test('parseArgs keeps --no-session when dropping --offline (discovery launch parity)', () => {
  const result = parseArgs(['--mode', 'rpc', '--no-session']);
  assert.equal(result.action, 'proxy');
  assert.deepEqual(result.ompArgs, ['--mode', 'rpc-ui', '--no-session']);
});

// T3 Code 0.1.15 runs thread titles and branch names as a --no-tools RPC
// session. omp 19.2.0+ rejects --no-tools combined with --extension, so the
// shim adds nothing there: no policy extension, no prompt appendix, no tool
// list, and no readiness probe.
test('parseArgs adds nothing to a --no-tools launch (T3 text-generation shape)', () => {
  const { ompArgs, delegation } = parseArgs(['--mode', 'rpc', '--no-session', '--offline', '--no-extensions', '--no-tools']);
  assert.deepEqual(ompArgs, ['--mode', 'rpc-ui', '--no-session', '--no-extensions', '--no-tools']);
  assert.equal(delegation.injectedTools, false);
});

test('parseArgs refuses --no-tools with an explicit task tool while the model policy is active', () => {
  delete process.env.OMPT3_SUBAGENT_ALLOWED_MODELS;
  delete process.env.OMPT3_SUBAGENT_DISALLOWED_MODELS;
  try {
    for (const argv of [
      ['--no-tools', '--tools', 'read,task'],
      ['--no-tools=true', '--tools', 'read,task'],
      ['--no-tools', '--tools=read,task'],
      // Every --tools flag counts, and padded names still name the tool.
      ['--no-tools', '--tools', 'read', '--tools', 'bash,task'],
      ['--no-tools', '--tools', 'read, task']
    ]) {
      assert.throws(() => parseArgs(argv), (err) =>
        err.message.startsWith('--no-tools cannot enforce the subagent model policy:') &&
        err.message.includes('Remove `task` from --tools or drop --no-tools'));
    }
  } finally {
    process.env.OMPT3_SUBAGENT_ALLOWED_MODELS = '';
    process.env.OMPT3_SUBAGENT_DISALLOWED_MODELS = '';
  }
});

test('parseArgs passes --no-tools --tools through unchanged when the model policy is off', () => {
  const { ompArgs, delegation } = parseArgs(['--no-tools', '--tools', 'read,task']);
  assert.deepEqual(ompArgs, ['--mode', 'rpc-ui', '--no-tools', '--tools', 'read,task']);
  assert.equal(delegation.injectedTools, false);
});

test('parseArgs preserves the --tools=<value> form on a --no-tools launch', () => {
  const { ompArgs } = parseArgs(['--no-tools', '--tools=read,bash']);
  assert.deepEqual(ompArgs, ['--mode', 'rpc-ui', '--no-tools', '--tools=read,bash']);
});

test('parseArgs detects helper flags', () => {
  assert.equal(parseArgs(['--version']).action, 'version');
  assert.equal(parseArgs(['-v']).action, 'version');
  assert.equal(parseArgs(['--help']).action, 'help');
  assert.equal(parseArgs(['--check']).action, 'check');
  assert.equal(parseArgs(['--setup-symlink']).action, 'setup-symlink');
});

test('helper-looking values and literal text cannot trigger maintenance', () => {
  for (const flag of ['--check', '--setup-symlink', '--version', '-v', '--help', '-h']) {
    for (const first of ['--', '--session', '--system-prompt', '--append-system-prompt']) {
      const parsed = parseArgs([first, flag]);
      assert.equal(parsed.action, 'proxy');
      assert.deepEqual(parsed.ompArgs, ['--mode', 'rpc-ui', first, flag]);
    }
  }
});

// A helper flag answers and exits; combined with other arguments it would
// swallow the launch the rest of the argv asked for, so the parse refuses.
test('parseArgs refuses a helper flag combined with other arguments', () => {
  for (const argv of [
    ['--version', 'extra'],
    ['extra', '--check'],
    ['--mode', 'rpc', '--check'],
    ['-v', '--session', 'abc'],
    ['--setup-symlink', '--setup-symlink', 'x']
  ]) {
    assert.throws(() => parseArgs(argv), (err) =>
      err.message.includes('cannot be combined with other arguments')
      && err.message.includes('run omp-t3'), `refused: ${argv.join(' ')}`);
  }
});

test('parseArgs keeps lone and doubled helper flags, update, and plain launches working', () => {
  assert.equal(parseArgs(['--check']).action, 'check');
  assert.equal(parseArgs(['-v', '--help']).action, 'version');
  assert.equal(parseArgs(['--help', '-v']).action, 'version');
  assert.equal(parseArgs(['update', '--yes']).action, 'update');
  assert.equal(parseArgs(['--mode', 'rpc']).action, 'proxy');
});

test('maintenance stays local for all T3 update forms, even with --yes', () => {
  const { spawnSync } = require('node:child_process');
  for (const flags of [[], ['--self'], ['--yes'], ['--self', '--yes']]) {
    const args = ['update', ...flags];
    assert.deepEqual(parseArgs(args), { action: 'update' });
    const result = spawnSync(process.execPath, [require.resolve('../bin/omp-t3'), ...args], {
      env: { ...process.env, PATH: '', OMP_PATH: 'missing' },
      encoding: 'utf8', windowsHide: true, timeout: 10000
    });
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    assert.match(result.stdout, /No changes made/);
    assert.match(result.stdout, /npm run build:windows/);
    assert.doesNotMatch(result.stdout, /brew upgrade|npm update|git pull|github/i);
  }
});

// --- Session continuation flags pass through ---

test('--session and --fork launch arguments forward byte-identically', () => {
  // omp accepts --session <path> natively; the bridge only rewrites
  // --mode. Both forms must survive untouched.
  const spaced = parseArgs(['--session', '/tmp/s.jsonl', '--fork', 'other.jsonl']);
  assert.equal(spaced.action, 'proxy');
  assert.deepEqual(spaced.ompArgs, ['--mode', 'rpc-ui', '--session', '/tmp/s.jsonl', '--fork', 'other.jsonl']);

  const separate = parseArgs(['--session=/tmp/x.jsonl']);
  assert.ok(separate.ompArgs.includes('--session=/tmp/x.jsonl'), 'no rewrite of the value path');
});

// --- Opt-in subagent concurrency cap (OMPT3_MAX_SUBAGENTS) ---

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { subagentOverlayPath, subagentCapArgs } = require('../src/cli.js');

/** Runs fn with a temp XDG_CACHE_HOME and OMPT3_MAX_SUBAGENTS set/restored. */
function withCapEnv(rawValue, fn) {
  const prevCache = process.env.XDG_CACHE_HOME;
  const prevCap = process.env.OMPT3_MAX_SUBAGENTS;
  const tempCache = fs.mkdtempSync(path.join(os.tmpdir(), 'ompt3-cap-'));
  process.env.XDG_CACHE_HOME = tempCache;
  if (rawValue === undefined) delete process.env.OMPT3_MAX_SUBAGENTS;
  else process.env.OMPT3_MAX_SUBAGENTS = rawValue;
  try {
    return fn();
  } finally {
    if (prevCache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = prevCache;
    if (prevCap === undefined) delete process.env.OMPT3_MAX_SUBAGENTS;
    else process.env.OMPT3_MAX_SUBAGENTS = prevCap;
    fs.rmSync(tempCache, { recursive: true, force: true, maxRetries: 5 });
  }
}

test('subagentCapArgs: no env var injects nothing (default launch stays byte-identical)', () => {
  assert.deepEqual(withCapEnv(undefined, () => subagentCapArgs(undefined)), []);
  assert.deepEqual(withCapEnv(undefined, () => subagentCapArgs('')), []);
  const argv = withCapEnv(undefined, () => parseArgs(['--mode', 'rpc', '--session', 'abc']).ompArgs);
  assert.deepEqual(argv, ['--mode', 'rpc-ui', '--session', 'abc']);
});

test('subagentCapArgs: valid value writes the task.maxConcurrency overlay and injects --config', () => {
  withCapEnv('2', () => {
    const args = subagentCapArgs('2');
    const overlayPath = subagentOverlayPath(2);
    assert.deepEqual(args, ['--config', overlayPath]);
    assert.equal(fs.readFileSync(overlayPath, 'utf8'), 'task:\n  maxConcurrency: 2\n');
    // End-to-end through the launch translator: T3's `--mode rpc` spawn
    // carries the injected overlay after the mode rewrite.
    const argv = parseArgs(['--mode', 'rpc']).ompArgs;
    assert.deepEqual(argv, ['--mode', 'rpc-ui', '--config', overlayPath]);
  });
});

test('subagentCapArgs: non-decimal and padded values are rejected (plain positive integer only)', () => {
  for (const bad of ['0', '-3', '2.5', 'abc', '0x10', '1e3', ' 5 ', '5\n']) {
    const args = withCapEnv(bad, () => subagentCapArgs(bad));
    assert.deepEqual(args, [], `'${JSON.stringify(bad)}' must inject nothing`);
  }
});

test('subagentCapArgs: invalid value warns on stderr with the value sanitized', () => {
  const original = console.error;
  const seen = [];
  console.error = (...a) => seen.push(a.join(' '));
  try {
    withCapEnv('bad\u0007', () => subagentCapArgs('bad\u0007'));
  } finally {
    console.error = original;
  }
  assert.equal(seen.length, 1, 'exactly one warning');
  assert.ok(seen[0].includes('bad?'), 'control characters are masked, not echoed raw');
  assert.ok(seen[0].includes('OMPT3_MAX_SUBAGENTS'));
});

test('subagentCapArgs: unwritable cache dir warns and launches without the cap', () => {
  // Point XDG_CACHE_HOME at a FILE: creating <file>/omp-t3/ must fail
  // (ENOTDIR), exercising the availability-over-enforcement path.
  const blocker = path.join(os.tmpdir(), `ompt3-blocker-${process.pid}`);
  fs.writeFileSync(blocker, 'x');
  const prevCache = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = blocker;
  const prevCap = process.env.OMPT3_MAX_SUBAGENTS;
  process.env.OMPT3_MAX_SUBAGENTS = '2';
  const original = console.error;
  const seen = [];
  console.error = (...a) => seen.push(a.join(' '));
  try {
    assert.deepEqual(subagentCapArgs('2'), [], 'no injection when the overlay cannot be written');
  } finally {
    console.error = original;
    if (prevCache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = prevCache;
    if (prevCap === undefined) delete process.env.OMPT3_MAX_SUBAGENTS;
    else process.env.OMPT3_MAX_SUBAGENTS = prevCap;
    fs.rmSync(blocker, { force: true });
  }
  assert.equal(seen.length, 1, 'failure surfaced on stderr, never a crash');
  assert.ok(seen[0].includes('launching without the cap'));
});

test('subagentCapArgs: distinct caps get distinct overlay files (concurrent shims do not fight)', () => {
  withCapEnv('2', () => {
    assert.notEqual(subagentOverlayPath(2), subagentOverlayPath(5));
  });
});
