'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createSubagentPolicy, bridgeExtensionArgs } = require('../src/subagent_policy.js');
const { adaptT3ExtensionArgs, GET_COMMANDS_MARKER, MCP_CLIENT_MARKER } = require('../src/extension_compat.js');

const strict = {
  OMPT3_SUBAGENT_ALLOWED_MODELS: 'glm-5.3-flash,gemini-3.8-flash,deepseek-v4.1-flash',
  OMPT3_SUBAGENT_DISALLOWED_MODELS: 'gpt-*sol*,*opus*,glm-5.3,glm-5.3:*'
};

test('models are unrestricted unless a list is set', () => {
  for (const env of [{}, { OMPT3_SUBAGENT_ALLOWED_MODELS: '', OMPT3_SUBAGENT_DISALLOWED_MODELS: ' ' }]) {
    const policy = createSubagentPolicy(env);
    assert.equal(policy.active, false);
    assert.equal(policy.prompt, '');
    for (const model of ['gpt-6.1-sol', 'stencil/anthropic/claude-opus-5-6', 'stencil/google/gemini-4-neon', undefined]) {
      assert.equal(policy.checkTool('delegate_task', { target: { model } }), null, model);
    }
    assert.equal(policy.checkTool('task', {}), null);
  }
});

test('configured lists match provider-qualified catalog IDs', () => {
  const policy = createSubagentPolicy(strict);
  for (const model of ['glm-5.3-flash', 'openrouter/z-ai/glm-5.3-flash',
    'openrouter/google/gemini-3.8-flash', 'openrouter/deepseek/deepseek-v4.1-flash',
    'OPENROUTER/GOOGLE/GEMINI-3.8-FLASH']) {
    assert.equal(policy.checkModel(model), null, model);
  }
  for (const model of ['gpt-6.1-sol', 'Codex/gpt-6.1-sol', 'Codex/gpt-6.3-astra',
    'openai-codex/gpt-6.3-astra', 'GPT6.3Astra', 'openrouter/anthropic/claude-opus-4.8',
    'openrouter/z-ai/glm-5.3', 'glm-5.3-flashx', 'gemini-3.8-pro',
    'glm-5.3-flash:batch', 'deepseek-v4.1-flash-1017', '~z-ai/glm-flash-latest']) {
    assert.match(policy.checkModel(model), /rejected/, model);
  }
  for (const model of [undefined, null, '', '  ', ' glm-5.3-flash', 'GLM 5.3 Flash', 42]) {
    assert.match(policy.checkModel(model), /target.model explicitly/);
  }
});

test('each list works alone, globs are anchored, and denial wins', () => {
  const policy = createSubagentPolicy({
    OMPT3_SUBAGENT_ALLOWED_MODELS: ' openrouter/google/gemini-*, glm-5.3-flash , glm-5.3-flash ',
    OMPT3_SUBAGENT_DISALLOWED_MODELS: '*pro*,glm-5.3-flash'
  });
  assert.equal(policy.allowed.length, 2);
  assert.equal(policy.checkModel('openrouter/google/gemini-3.8-flash'), null);
  for (const model of ['other/google/gemini-3.8-flash', 'openrouter/google/gemini-3.8-pro', 'glm-5.3-flash']) {
    assert.match(policy.checkModel(model), /rejected/);
  }
  const denyOnly = createSubagentPolicy({ OMPT3_SUBAGENT_DISALLOWED_MODELS: strict.OMPT3_SUBAGENT_DISALLOWED_MODELS });
  assert.equal(denyOnly.checkModel('new-model'), null);
  assert.match(denyOnly.checkModel('gpt-6.1-sol'), /rejected/);
  assert.match(denyOnly.checkModel('glm-5.3:batch'), /rejected/);
  assert.match(denyOnly.checkModel(null), /inheritance is blocked/);
  const allowOnly = createSubagentPolicy({ OMPT3_SUBAGENT_ALLOWED_MODELS: strict.OMPT3_SUBAGENT_ALLOWED_MODELS });
  assert.match(allowOnly.checkModel('new-model'), /rejected/);
});

test('patterns escape regex punctuation and malformed lists fail instead of disabling restrictions', () => {
  const policy = createSubagentPolicy({ OMPT3_SUBAGENT_ALLOWED_MODELS: 'model.1+test[0]', OMPT3_SUBAGENT_DISALLOWED_MODELS: '' });
  assert.equal(policy.checkModel('model.1+test[0]'), null);
  assert.match(policy.checkModel('modelx1test0'), /rejected/);
  for (const value of [',', 'model,', 'model,,other', 'GLM 5.3 Flash', 'model\nother']) {
    assert.throws(() => createSubagentPolicy({ OMPT3_SUBAGENT_ALLOWED_MODELS: value }), /OMPT3_SUBAGENT_ALLOWED_MODELS/);
    assert.throws(() => createSubagentPolicy({ OMPT3_SUBAGENT_DISALLOWED_MODELS: value }), /OMPT3_SUBAGENT_DISALLOWED_MODELS/);
  }
});

test('tool guard checks T3 aliases, blocks native inheritance, and leaves ordinary tools alone', () => {
  const policy = createSubagentPolicy(strict);
  for (const name of ['delegate_task', 'mcp__t3-code__delegate_task', 'mcp__t3_code__delegate_task',
    'mcp__t3_code_delegate_task', 'mcp__t3-code_delegate_task']) {
    assert.match(policy.checkTool(name, {}), /target.model explicitly/);
    assert.match(policy.checkTool(name, { target: { model: 'gpt-6.1-sol' } }), /rejected/);
    assert.equal(policy.checkTool(name, { target: { model: 'glm-5.3-flash' } }), null);
  }
  assert.match(policy.checkTool('task', { model: 'glm-5.3-flash' }), /native task is blocked/);
  assert.equal(policy.checkTool('read', {}), null);
  assert.equal(policy.checkTool('mcp__other_code_delegate_task', {}), null);
  assert.equal(policy.checkTool('mcp__t3_code__orchestrator_capabilities', {}), null);
});

test('generated extension registers a blocking OMP hook and reads each session environment', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ompt3-policy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const previous = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = dir;
  try {
    const args = bridgeExtensionArgs(createSubagentPolicy(strict));
    const source = fs.readFileSync(args[1], 'utf8');
    const mtime = fs.statSync(args[1]).mtimeMs;
    bridgeExtensionArgs(createSubagentPolicy(strict));
    assert.equal(fs.statSync(args[1]).mtimeMs, mtime);
    for (const [env, model] of [[strict, 'glm-5.3-flash'], [{ OMPT3_SUBAGENT_ALLOWED_MODELS: 'custom-model' }, 'custom-model']]) {
      let hook;
      const context = { process: { env }, pi: { on: (name, fn) => { assert.equal(name, 'tool_call'); hook = fn; } } };
      vm.runInNewContext(source.replace('export default function', 'function') + '\nompT3Bridge(pi);', context);
      assert.equal(hook({ toolName: 'task', input: {} }).block, true);
      assert.equal(hook({ toolName: 'mcp__t3_code__delegate_task', input: { target: { model } } }), undefined);
      assert.match(hook({ toolName: 'mcp__t3-code__delegate_task', input: {} }).reason, /target.model/);
    }
    // Without lists the same extension still feeds /omp tools, but guards nothing.
    const open = fs.readFileSync(bridgeExtensionArgs(createSubagentPolicy({}))[1], 'utf8');
    const handlers = {};
    const widgets = [];
    vm.runInNewContext(open.replace('export default function', 'function') + '\nompT3Bridge(pi);',
      { pi: { on: (name, fn) => { handlers[name] = fn; }, getActiveTools: () => ['read', 'mcp__t3-code__delegate_task'] } });
    assert.equal(handlers.tool_call, undefined);
    handlers.session_start({}, { ui: { setWidget: (_key, lines) => widgets.push(JSON.parse(lines[0])) } });
    assert.deepEqual(widgets, [{ tools: ['read'], t3: 1, total: 2 }]);
  } finally {
    if (previous === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = previous;
  }
});

// An executable bridge fixture exercises the actual transformed call boundary,
// including calls from scripts that invoke registered execute handlers directly.
function bridgeFixture() {
  return [
    'function createMcpClient() { return { callTool: async (...args) => { calls.push(args); return { content: [], structuredContent: { ok: true } }; } }; }',
    'async function start() {',
    '  const endpoint = "mock", token = "mock";',
    '  const pi = { getCommands: () => [] };',
    `  ${GET_COMMANDS_MARKER}`,
    `  ${MCP_CLIENT_MARKER}`,
    '  return client;',
    '}',
    'start();'
  ].join('\n');
}

test('adapted bridge rejects before the MCP call and preserves allowed targets and options', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ompt3-bridge-policy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const original = path.join(dir, 'pi-t3-mcp-extension.ts');
  const cachePath = path.join(dir, 'compat.ts');
  fs.writeFileSync(original, bridgeFixture());
  for (const flags of [['--extension', original], ['-e', original], ['--extension=' + original], ['--hook', original], ['--hook=' + original]]) {
    const adapted = await adaptT3ExtensionArgs(flags, { cachePath, policy: createSubagentPolicy(strict) });
    assert.equal(adapted.extensionPath, cachePath);
    assert.ok(adapted.args.some(arg => arg.endsWith(cachePath)));
  }
  const calls = [];
  const client = await vm.runInNewContext(fs.readFileSync(cachePath, 'utf8'), { process: { env: strict }, calls });
  for (const params of [{}, { target: {} }, { target: { model: null } }, { target: { model: 'glm-5.3' } }, { target: { model: 'claude-opus' } }]) {
    const result = await client.callTool('delegate_task', params);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Subagent model policy/);
  }
  assert.equal(calls.length, 0, 'blocked requests must not reach MCP');
  const params = { task: 'work', target: { providerInstanceId: 'pi', model: 'openrouter/z-ai/glm-5.3-flash', options: { thinking: 'max' } }, isolation: 'worktree' };
  const signal = new AbortController().signal;
  const result = await client.callTool('delegate_task', params, signal);
  assert.equal(result.structuredContent.ok, true);
  assert.equal(calls[0][1], params, 'model and options must not be silently rewritten');
  assert.equal(calls[0][2], signal);
  await client.callTool('task_status', {});
  assert.equal(calls.length, 2);
  assert.equal(fs.readFileSync(original, 'utf8'), bridgeFixture());
});

test('enforcement refuses drift, unreadable source and an unwritable cache; skill drift keeps the model guard', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ompt3-policy-drift-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const original = path.join(dir, 'pi-t3-mcp-extension.ts');
  const options = { cachePath: path.join(dir, 'compat.ts'), policy: createSubagentPolicy(strict), log: () => {} };
  await assert.rejects(adaptT3ExtensionArgs(['--extension', original], options), /cannot read T3 extension/);
  for (const source of [GET_COMMANDS_MARKER, MCP_CLIENT_MARKER + MCP_CLIENT_MARKER]) {
    fs.writeFileSync(original, source);
    await assert.rejects(adaptT3ExtensionArgs(['--extension', original], options), /refusing an unguarded launch/);
  }
  fs.writeFileSync(original, bridgeFixture().replace(GET_COMMANDS_MARKER, 'const commands = [];'));
  const adapted = await adaptT3ExtensionArgs(['--extension', original], options);
  assert.equal(adapted.extensionPath, options.cachePath);
  assert.match(fs.readFileSync(options.cachePath, 'utf8'), /ompt3SubagentPolicy.checkTool/);
  fs.writeFileSync(original, bridgeFixture());
  await assert.rejects(adaptT3ExtensionArgs(['--extension', original], { ...options, cachePath: path.join(original, 'compat.ts') }), /cannot write T3 extension/);
});
