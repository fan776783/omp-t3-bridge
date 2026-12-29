'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { parseArgs, subagentOverlayPath } = require('../src/cli.js');
const preset = ['--config', require('node:path').resolve(__dirname, '../assets/omp-native-local.yml')];

// Routing must compose with a configured model policy. The unrestricted
// default is covered in subagent_policy.test.js and launcher.test.js.
process.env.OMPT3_SUBAGENT_ALLOWED_MODELS = 'glm-5.3-flash';

// --- Delegation enforcement (default on; OMPT3_DELEGATE_TASKS=0 opts out) ---

test('enforcement: an unknown runtime receives the legacy task-free tools list and the policy', () => {
  const { ompArgs } = parseArgs(['--mode', 'rpc']);
  const toolsIdx = ompArgs.indexOf('--tools');
  assert.notEqual(toolsIdx, -1, '--tools injected');
  const list = ompArgs[toolsIdx + 1].split(',');
  assert.equal(list.includes('task'), false, 'native task tool removed');
  assert.equal(list.includes('ask'), true, 'the bridge translates ask forms');
  assert.equal(list.includes('computer'), false, 'computer stays at its omp default (off)');
  for (const t of ['read', 'bash', 'edit', 'write', 'grep', 'glob', 'todo', 'web_search']) {
    assert.equal(list.includes(t), true, `${t} stays enabled`);
  }
  const policyIdx = ompArgs.indexOf('--append-system-prompt');
  assert.notEqual(policyIdx, -1, 'policy appended');
  assert.ok(ompArgs[policyIdx + 1].includes('delegate_task'), 'policy routes to delegate_task');
  assert.doesNotMatch(ompArgs[policyIdx + 1], /the `ask` tool is not available/);
});

test('modern OMP uses the native tool registry without overriding the profile or permissions', () => {
  const fs = require('node:fs');
  for (const version of ['omp/19.8.14', 'omp/19.10.0', '20.0.0']) {
    const argv = ['--mode', 'rpc', '--profile', 'work', '--config', 'team.yml',
      '--approval-mode', 'always-ask', '--append-system-prompt', 'USER RULE'];
    const { ompArgs, delegation } = parseArgs(argv, () => version);
    assert.equal(ompArgs.includes('--tools'), false);
    assert.deepEqual(ompArgs.slice(0, 10), [...preset, '--mode', 'rpc-ui', ...argv.slice(2, 8)]);
    assert.equal(delegation.injectedTools, false);
    assert.ok(ompArgs.includes('--extension'));
    assert.ok(ompArgs.some(value => value.includes('USER RULE') && value.includes('Subagent model policy') &&
      value.includes('Delegation policy')));
    assert.equal(fs.readFileSync(delegation.taskOverlay, 'utf8'), 'task:\n  maxRecursionDepth: 0\n');
  }
  for (const version of ['omp/18.12.6', 'omp/19.8.13', 'unexpected', '']) {
    assert.equal(parseArgs([], () => version).delegation.injectedTools, true);
  }
});

test('native tool selection never probes or widens restricted and explicit launches', () => {
  for (const flags of [['--tools', 'read'], ['--tools=read'], ['--no-tools'], ['--no-tools=true']]) {
    const { ompArgs, delegation } = parseArgs(flags, () => assert.fail('unnecessary version lookup'));
    assert.equal(delegation.taskOverlay, undefined);
    assert.equal(delegation.injectedTools, false);
    assert.ok(flags.every(flag => ompArgs.includes(flag)));
  }
});

// omp 19.2.0+ rejects --extension in a --no-tools session, so even the
// active model policy must add nothing there (cli.test.js pins the same
// shape with the policy disabled; this one proves the suppression is
// unconditional). See the fail-closed task guard in parseArgs.
test('enforcement: --no-tools launches carry no policy extension, appendix, or tool list', () => {
  const { ompArgs, delegation } = parseArgs(['--mode', 'rpc', '--no-session', '--offline', '--no-extensions', '--no-tools']);
  assert.deepEqual(ompArgs, [...preset, '--mode', 'rpc-ui', '--no-session', '--no-extensions', '--no-tools']);
  assert.equal(delegation.injectedTools, false);
});

test('enforcement: routing opt-out keeps model restrictions active', () => {
  process.env.OMPT3_DELEGATE_TASKS = '0';
  try {
    const { ompArgs } = parseArgs(['--mode', 'rpc', '--session', 'abc']);
    assert.deepEqual(ompArgs.slice(0, 6), [...preset, '--mode', 'rpc-ui', '--session', 'abc']);
    assert.ok(ompArgs.some(arg => arg.includes('Subagent model policy')));
    assert.ok(!ompArgs.some(arg => arg.includes('Delegation policy')));
    assert.ok(ompArgs.includes('--extension'));
    assert.ok(!ompArgs.includes('--tools'));
  } finally {
    delete process.env.OMPT3_DELEGATE_TASKS;
  }
});

test('enforcement: an explicit --tools list wins over the injected one', () => {
  const { ompArgs } = parseArgs(['--tools', 'read,bash', '--mode', 'rpc']);
  const lists = ompArgs.filter((a) => a === 'read,bash');
  assert.equal(lists.length, 1, 'user list kept, no injected list');
  assert.equal(ompArgs.includes('read,bash,edit,write,grep,glob,lsp,python,notebook,browser,todo,web_search,ask'), false);
});

test('enforcement: --tools=<value> form also suppresses injection', () => {
  const { ompArgs } = parseArgs(['--tools=read', '--mode', 'rpc']);
  const toolFlags = ompArgs.filter((a) => a.startsWith('--tools'));
  assert.equal(toolFlags.length, 1, 'exactly one tools flag');
  assert.equal(toolFlags[0], '--tools=read', 'user list kept verbatim');
});

test('enforcement: a user appendix is preserved and the policy is merged into one flag', () => {
  const { ompArgs } = parseArgs(['--append-system-prompt', 'be terse', '--mode', 'rpc']);
  const idx = ompArgs.indexOf('--append-system-prompt');
  assert.notEqual(idx, -1);
  const value = ompArgs[idx + 1];
  assert.ok(value.startsWith('be terse'), 'user appendix first');
  assert.ok(value.includes('Delegation policy'), 'policy merged after it');
  assert.equal(ompArgs.filter((a) => a === '--append-system-prompt').length, 1, 'single flag');
});

test('enforcement: --append-system-prompt=<value> form is merged too', () => {
  const { ompArgs } = parseArgs(['--append-system-prompt=be terse', '--mode', 'rpc']);
  const prompts = ompArgs.filter((a) => a.startsWith('--append-system-prompt'));
  assert.equal(prompts.length, 1, 'exactly one appendix flag');
  const value = prompts[0].slice('--append-system-prompt='.length);
  assert.ok(value.startsWith('be terse'), 'user appendix preserved');
  assert.ok(value.includes('Delegation policy'), 'policy merged');
});

test('enforcement: composes with the concurrency cap and mode rewrite', () => {
  process.env.OMPT3_MAX_SUBAGENTS = '5';
  try {
    const { ompArgs } = parseArgs(['--mode', 'rpc']);
    assert.deepEqual(ompArgs.slice(-2), ['--config', subagentOverlayPath(5)]);
    assert.ok(ompArgs.includes('--tools'), 'tools list still injected');
    assert.ok(ompArgs.includes('--append-system-prompt'), 'policy still injected');
  } finally {
    delete process.env.OMPT3_MAX_SUBAGENTS;
  }
});


test('enforcement: routing opt-out preserves user appendices and adds model policy in both forms', () => {
  process.env.OMPT3_DELEGATE_TASKS = '0';
  try {
    for (const flags of [['--append-system-prompt','USER RULE'],['--append-system-prompt=USER RULE']]) {
      const {ompArgs, delegation}=parseArgs(['--mode','rpc',...flags]);
      assert.ok(ompArgs.some(arg => arg.includes('USER RULE') && arg.includes('Subagent model policy')));
      assert.ok(!ompArgs.some(arg => arg.includes('Delegation policy')));
      assert.equal(delegation.injectedTools,false);
    }
  } finally { delete process.env.OMPT3_DELEGATE_TASKS; }
});

test('enforcement: fallback keeps user prompt, session flags and cap overlay', () => {
  process.env.OMPT3_MAX_SUBAGENTS='2';
  try {
    const {ompArgs,delegation}=parseArgs(['--mode','rpc','--session','session.jsonl','--append-system-prompt','USER RULE']);
    assert.equal(delegation.injectedTools,true);
    assert.ok(ompArgs.some(a=>a.includes('Delegation policy')));
    const expected = [...preset, '--mode', 'rpc-ui', '--session', 'session.jsonl', '--append-system-prompt'];
    assert.deepEqual(delegation.fallbackArgs.slice(0, expected.length), expected);
    const prompt = delegation.fallbackArgs[expected.length];
    assert.ok(prompt.startsWith('USER RULE\n\n'));
    assert.ok(prompt.includes('Subagent model policy'));
    assert.ok(!prompt.includes('Delegation policy'));
    assert.deepEqual(delegation.fallbackArgs.slice(-2),ompArgs.slice(-2));
    assert.equal(delegation.fallbackArgs.at(-2),'--config');
  } finally { delete process.env.OMPT3_MAX_SUBAGENTS; }
});

test('enforcement: --no-tools=true is a --no-tools session', () => {
  const { ompArgs, delegation } = parseArgs(['--mode', 'rpc', '--no-tools=true']);
  assert.deepEqual(ompArgs, [...preset, '--mode', 'rpc-ui', '--no-tools=true']);
  assert.equal(delegation.injectedTools, false);
});

test('enforcement: --no-tools=false is a normal launch and keeps the policy and tool list', () => {
  const { ompArgs, delegation } = parseArgs(['--mode', 'rpc', '--no-tools=false']);
  assert.ok(ompArgs.includes('--tools'), 'tool list injected');
  assert.ok(ompArgs.includes('--extension'), 'policy extension attached');
  assert.equal(delegation.injectedTools, true);
});
