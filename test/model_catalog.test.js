'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ModelCatalogManager, discoveryOptions } = require('../src/model_catalog.js');

function fittedCatalog(models, extra = {}) {
  const manager = new ModelCatalogManager(null, [], { OMPT3_PICKER_NAMES: 'fit', ...extra });
  manager.getModels = () => models;
  return manager;
}

test('fit uses the short Pi source and keeps every GPT version and variant in the selected row', () => {
  const names = ['5.6 Luna', '6 Astra', '6 Luna', '6 Sol', '6.1 Sol', '6.1 Terra', '6.2 Astra', '6.2 Sol', '6.3 Astra'];
  const catalog = names.map(s => ({
    name: 'GPT-' + s, provider: 'openai-codex', id: 'gpt-' + s.toLowerCase().replace(' ', '-'),
    reasoning: true, thinkingLevelMap: { high: 'high', max: 'max' }, contextWindow: 200000, input: ['text', 'image']
  }));
  const before = structuredClone(catalog);
  const manager = fittedCatalog(catalog);
  const reply = JSON.parse(manager.createModelResponse(0));
  assert.deepEqual(reply.models.map(m => m.name), [
    'GPT5.6Luna', 'GPT-6 Astra', 'GPT-6 Luna', 'GPT-6 Sol', 'GPT-6.1 Sol',
    'GPT6.1Terra', 'GPT6.2Astra', 'GPT-6.2 Sol', 'GPT6.3Astra'
  ]);
  assert.ok(reply.models.every(m => m.provider === 'Codex'));
  assert.deepEqual(reply.models, reply.data.models);
  assert.deepEqual(reply.models.map((m, i) => ({ ...m, name: before[i].name, provider: before[i].provider })), before);
  assert.deepEqual(manager.getModels(), before);
});

test('fit respects native exclusions, custom labels, duplicate labels and other providers', () => {
  const models = [
    { provider: 'openai-codex', id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra' },
    { provider: 'openai-codex', id: 'custom', name: 'GPT6.2Astra' },
    { provider: 'openai-codex', id: 'gpt-6.3-astra', name: 'GPT-6.3 Custom' },
    { provider: 'openai-codex', id: 'hidden', name: 'Hidden' },
    { provider: 'other', id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' }
  ];
  const manager = fittedCatalog(models, { OMPT3_PICKER_EXCLUDE: 'openai-codex/hidd*' });
  const result = JSON.parse(manager.createModelResponse(1)).models;
  assert.deepEqual(result, [...models.slice(0, 3).map(m => ({ ...m, provider: 'Codex' })), models[4]]);
});

test('codex keeps the original display names when the picker has room for them', () => {
  const native = { provider: 'openai-codex', id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' };
  const manager = fittedCatalog([native], { OMPT3_PICKER_NAMES: 'codex' });
  assert.deepEqual(JSON.parse(manager.createModelResponse(1)).models, [{ ...native, provider: 'Codex' }]);
  const request = { type: 'set_model', provider: 'Codex', modelId: native.id };
  assert.deepEqual(manager.picker.selection(request), { ...request, provider: native.provider });
});

test('a T3 caller can resolve either slug only for advertised models from its own profile', () => {
  const native = { provider: 'openai-codex', id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' };
  const key = 'openai-codex/' + native.id;
  const display = 'Codex/' + native.id;
  const { picker } = fittedCatalog([native]);
  assert.equal(picker.selectionKey(key), display);
  assert.equal(picker.selectionKey(display), display);
  assert.equal(picker.selectionKey('Codex/other'), undefined);
  assert.equal(picker.selectionKey('elsewhere/' + native.id), undefined);
  const hidden = fittedCatalog([native], { OMPT3_PICKER_EXCLUDE: 'openai-codex/*' });
  assert.equal(hidden.picker.selectionKey(display), undefined);
  assert.equal(hidden.picker.selectionKey(key), undefined);
  const conflict = fittedCatalog([native, { ...native, provider: 'Codex' }]);
  assert.equal(conflict.picker.selectionKey(key), key);
  assert.equal(conflict.picker.selectionKey(display), display);
});

test('fit never shadows another provider, even a hidden one, or changes a qualified policy', () => {
  const native = { provider: 'openai-codex', id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra' };
  for (const provider of ['Codex', 'codex', 'CODEX']) {
    const manager = fittedCatalog([native, { ...native, provider }], { OMPT3_PICKER_EXCLUDE: 'codex/*' });
    assert.deepEqual(JSON.parse(manager.createModelResponse(0)).models, [{ ...native, name: '6.3 Astra' }]);
  }
  const qualified = fittedCatalog([native], { OMPT3_SUBAGENT_DISALLOWED_MODELS: 'openai-codex/*' });
  assert.equal(JSON.parse(qualified.createModelResponse(0)).models[0].provider, native.provider);
  const nested = fittedCatalog([native, { ...native, id: 'Codex/' + native.id }]);
  assert.ok(JSON.parse(nested.createModelResponse(0)).models.every(m => m.provider === native.provider));
});

test('the platform picker default and explicit native modes keep their intended routing keys', () => {
  const model = { provider: 'openai-codex', id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra' };
  const manager = new ModelCatalogManager(null, [], {});
  manager.getModels = () => [model];
  const current = JSON.parse(manager.createModelResponse('platform')).models[0];
  assert.deepEqual(current, process.platform === 'win32'
    ? { ...model, name: 'GPT6.2Astra', provider: 'Codex' } : model);
  for (const mode of ['compact', 'full', 'other']) {
    const native = fittedCatalog([model], { OMPT3_PICKER_NAMES: mode });
    assert.equal(JSON.parse(native.createModelResponse(0)).models[0].provider, model.provider);
    const frame = { provider: 'Codex', type: 'set_model', modelId: model.id };
    assert.equal(native.picker.selection(frame), frame);
  }
});

test('compact Pi labels keep the version and variant without changing the OMP catalog or model identity', t => {
  const key = 'OMPT3_PICKER_NAMES', saved = process.env[key];
  t.after(() => {
    if (saved === undefined) delete process.env[key];
    else process.env[key] = saved;
  });
  process.env[key] = 'compact';
  const compact = new ModelCatalogManager();
  process.env[key] = 'full';
  const full = new ModelCatalogManager();
  const names = ['5.6 Luna', '6 Astra', '6 Luna', '6 Sol', '6.1 Sol', '6.1 Terra', '6.2 Astra', '6.2 Sol', '6.3 Astra'];
  const catalog = compact.pruneModels(names.map(s => ({
    name: 'GPT-' + s, provider: 'openai-codex', id: 'gpt-' + s.toLowerCase().replace(' ', '-'),
    contextWindow: 200000, input: ['text', 'image'], reasoning: true, thinking: ['low', 'medium', 'high', 'xhigh', 'max']
  })));
  const before = structuredClone(catalog);
  full.getModels = compact.getModels = () => catalog;
  const reply = JSON.parse(compact.createModelResponse('labels'));
  assert.deepEqual(reply.models.map(m => m.name), names);
  assert.deepEqual(reply.models, reply.data.models);
  assert.deepEqual(reply.models.map((m, i) => ({ ...m, name: before[i].name })), before);
  assert.deepEqual(catalog, before);
  assert.deepEqual(JSON.parse(full.createModelResponse(7)).models, before);
});

test('picker labels leave custom names, other providers and ambiguous aliases intact', t => {
  const key = 'OMPT3_PICKER_NAMES', saved = process.env[key];
  t.after(() => {
    if (saved === undefined) delete process.env[key];
    else process.env[key] = saved;
  });
  process.env[key] = 'compact';
  const manager = new ModelCatalogManager();
  const all = [
    { provider: 'openai-codex', id: 'gpt-6-astra', name: 'GPT-6 Astra' },
    { provider: 'openai-codex', id: 'other', name: '6 ASTRA' },
    { provider: 'openai-codex', id: 'gpt-6-luna', name: 'GPT-6 Personal' },
    { provider: 'openai-codex', id: 'gpt-6', name: 'GPT-6' },
    { provider: 'openai-codex', id: 'gpt-6-terra', name: 'GPT-6 Terra (custom)' },
    { provider: 'openai', id: 'gpt-6-luna', name: 'GPT-6 Luna' },
  ];
  manager.getModels = () => all;
  assert.deepEqual(JSON.parse(manager.createModelResponse(1)).models, all);
});

test('picker display exclusions are local to each instance and never mutate the full or cached catalog', t => {
  const key = 'OMPT3_PICKER_EXCLUDE', original = process.env[key];
  t.after(() => {
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  });
  const all = ['alpha/primary', 'alpha/archive-free', 'alpha/archive-2', 'beta/a.b', 'beta/axb', 'c/x/qz', 'p/abc']
    .map(slug => ({ provider: slug.split('/')[0], id: slug.slice(slug.indexOf('/') + 1) }));
  process.env[key] = 'ALPHA/archive-*, beta/a.b, */x/*z,p/ab*bc';
  const one = new ModelCatalogManager();
  one.getModels = () => all;
  one.servingStale = true;
  delete process.env[key];
  const two = new ModelCatalogManager();
  two.getModels = () => all;
  const visible = JSON.parse(one.createModelResponse(1));
  assert.deepEqual(visible.models.map(item => item.id), ['primary', 'axb', 'abc']);
  assert.deepEqual(visible.models, visible.data.models);
  assert.equal(visible.stale, true);
  assert.equal(one.getModels().length, 7);
  assert.deepEqual(JSON.parse(two.createModelResponse(2)).models, all);
});

test('profile and config follow the launch, with isolated fallback catalogs', () => {
  const a = discoveryOptions(['--profile', 'work', '--config=./work.yml', '--config', 'local.yml',
    '--append-system-prompt', '--profile=test', '--', '--profile=not-a-flag']);
  assert.deepEqual(a.args, ['--profile', 'work', 'models', '--json', '--config', path.resolve('work.yml'),
    '--config', path.resolve('local.yml')]);
  assert.notEqual(a.file, discoveryOptions(['--profile=work']).file);
  assert.equal(discoveryOptions(['--profile=work']).file,
    discoveryOptions([], { ...process.env, OMP_PROFILE: 'work' }).file);
  assert.notEqual(a.file, discoveryOptions(['--profile=test']).file);
  assert.notEqual(discoveryOptions([], { PI_CODING_AGENT_DIR: 'agent-one' }).file,
    discoveryOptions([], { PI_CODING_AGENT_DIR: 'agent-two' }).file);
  assert.match(a.file, /^models-[a-f0-9]{20}\.json$/);
});

test('catalog preserves supported image inputs without provider config or malformed rows', () => {
  const manager = new ModelCatalogManager();
  const models = manager.pruneModels([null, {}, { id: 1 },
    { id: 'provider/visual', input: ['text', 'image', 'image', {}, 'unexpected'], provider: 'provider',
      headers: { private: 'ignored' }, name: { bad: true } }]);
  assert.deepEqual(models, [{ id: 'visual', provider: 'provider', name: 'visual', input: ['text', 'image'] }]);
  assert.equal(manager.handleUpstreamFrame('{"type":"prompt","metadata":{"type":"get_available_models"}}').intercepted, false);
});

test('ModelCatalogManager prunes models safely and keeps required fields', () => {
  const manager = new ModelCatalogManager();

  const rawModels = [
    {
      provider: 'zai',
      id: 'glm-5.3-flash',
      selector: 'zai/glm-5.3-flash',
      name: 'GLM 5.3 Flash',
      contextWindow: 1048576,
      maxTokens: 131072,
      reasoning: true,
      thinking: ['low', 'high', 'max'],
      cost: { input: 0.1, output: 0.2 },
      pricingStatus: 'fixed'
    },
    {
      provider: 'anthropic',
      id: 'claude-3-5-sonnet',
      selector: 'anthropic/claude-3-5-sonnet',
      name: 'Claude 3.5 Sonnet',
      contextWindow: 200000,
      maxTokens: 8192,
      reasoning: true,
      thinking: ['high'],
      cost: { input: 3, output: 15 },
      pricingStatus: 'fixed'
    }
  ];

  const pruned = manager.pruneModels(rawModels);
  assert.equal(pruned.length, 2);

  const m1 = pruned[0];
  assert.equal(m1.id, 'glm-5.3-flash');
  assert.equal(m1.name, 'GLM 5.3 Flash');
  assert.equal(m1.provider, 'zai');
  assert.equal(m1.contextWindow, 1048576);
  assert.equal(m1.maxTokens, 131072);
  assert.equal(m1.reasoning, true);
  assert.deepEqual(m1.thinkingLevelMap, {
    off: null, minimal: null, low: 'low', medium: null, high: 'high', xhigh: null, max: 'max'
  });
  assert.equal(m1.thinking, undefined); // boolean form is ignored by T3; map emitted instead
  assert.equal(m1.cost, undefined); // pruned
  assert.equal(m1.pricingStatus, undefined); // pruned
});

test('ModelCatalogManager strips redundant provider prefix from model id', () => {
  const manager = new ModelCatalogManager();
  const rawModels = [
    {
      provider: 'openrouter',
      id: 'openrouter/deepseek/deepseek-v4.1-flash',
      selector: 'openrouter/deepseek/deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash'
    },
    {
      provider: 'openrouter',
      id: 'deepseek/deepseek-v4.1-flash',
      selector: 'openrouter/deepseek/deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash'
    }
  ];

  const pruned = manager.pruneModels(rawModels);
  assert.equal(pruned[0].id, 'deepseek/deepseek-v4.1-flash');
  assert.equal(pruned[0].provider, 'openrouter');
  assert.equal(pruned[1].id, 'deepseek/deepseek-v4.1-flash');
  assert.equal(pruned[1].provider, 'openrouter');
});

test('ModelCatalogManager creates valid response payload under frame limit', () => {
  const manager = new ModelCatalogManager();
  const rawModels = Array.from({ length: 100 }, (_, i) => ({
    provider: 'provider' + i,
    id: 'model-' + i,
    name: 'Model ' + i,
    contextWindow: 128000,
    maxTokens: 8192,
    reasoning: true,
    thinking: ['low', 'high'],
    cost: { input: 1, output: 2 }
  }));

  manager.setCachedModels(manager.pruneModels(rawModels));

  const responseJson = manager.createModelResponse('req-123');
  const parsed = JSON.parse(responseJson);

  assert.equal(parsed.id, 'req-123');
  assert.equal(parsed.type, 'response');
  assert.equal(parsed.command, 'get_available_models');
  assert.equal(parsed.success, true);
  assert.equal(parsed.models.length, 100);

  const payloadSize = Buffer.byteLength(responseJson, 'utf8');
  assert.ok(payloadSize < 500 * 1024, `Payload size ${payloadSize} should be under 500KB`);
});

test('ModelCatalogManager intercepts get_available_models frame', () => {
  const manager = new ModelCatalogManager();
  manager.setCachedModels([
    { id: 'glm-5.3-flash', name: 'GLM 5.3 Flash', provider: 'zai' }
  ]);

  const reqLine = '{"type": "get_available_models", "id": "test-req"}';
  const handled = manager.handleUpstreamFrame(reqLine);

  assert.equal(handled.intercepted, true);
  assert.ok(handled.response);
  const parsed = JSON.parse(handled.response);
  assert.equal(parsed.id, 'test-req');
  assert.equal(parsed.models[0].name, 'GLM 5.3 Flash');
});

test('createModelResponse echoes a numeric request id as a number', () => {
  const manager = new ModelCatalogManager();
  manager.setCachedModels([{ id: 'glm-5.3-flash', name: 'GLM 5.3 Flash', provider: 'zai' }]);
  const parsed = JSON.parse(manager.createModelResponse(42));
  assert.equal(parsed.id, 42, 'the answer id must keep the caller JSON type');
  assert.equal(typeof parsed.id, 'number');
});

test('a get_available_models request without an id still answers with "1"', () => {
  const manager = new ModelCatalogManager();
  manager.setCachedModels([{ id: 'glm-5.3-flash', name: 'GLM 5.3 Flash', provider: 'zai' }]);
  const handled = manager.handleUpstreamFrame('{"type": "get_available_models"}');
  assert.equal(handled.intercepted, true);
  assert.equal(JSON.parse(handled.response).id, '1');
});

test('ModelCatalogManager persists discovered models and falls back to them on failure', () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-t3-models-'));
  const original = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = cacheDir;
  try {
    // 1. Successful discovery persists the pruned catalog
    const manager = new ModelCatalogManager();
    const fakeOmp = require('./helpers').fakeOmp(cacheDir, `
      console.log(JSON.stringify({ models: [
        { provider: 'zai', id: 'glm-x', name: 'GLM X', contextWindow: 100, thinking: ['low', 'high'] }
      ] }));
    `);
    const models = manager.getModels(fakeOmp);
    assert.equal(models.length, 1);
    assert.equal(models[0].id, 'glm-x');
    assert.equal(manager.servingStale, false);
    const persisted = JSON.parse(fs.readFileSync(manager.persistPath, 'utf8'));
    assert.equal(persisted.models.length, 1);
    assert.equal(new ModelCatalogManager(null, ['--profile=isolated']).readPersistedModels(), null);

    // 2. Fresh manager (no memory), broken omp -> serves persisted list, flagged stale, stderr notice
    const writes = [];
    const origErr = process.stderr.write;
    process.stderr.write = (c) => { writes.push(String(c)); return true; };
    const manager2 = new ModelCatalogManager();
    try {
      const stale = manager2.getModels('/nonexistent/omp');
      assert.equal(stale.length, 1);
      assert.equal(stale[0].id, 'glm-x');
      assert.equal(manager2.servingStale, true);
      const resp = JSON.parse(manager2.createModelResponse('r1', '/nonexistent/omp'));
      assert.equal(resp.stale, true);
    } finally {
      process.stderr.write = origErr;
    }
    assert.ok(writes.join('').includes('persisted catalog'), 'must tell the user the list is stale');
    assert.deepEqual(manager2.cachedModels, models, 'the stale picker must preserve the thinking ladder');
    assert.deepEqual(manager2.getModels(fakeOmp), models);
    assert.equal(manager2.servingStale, false, 'a refresh must retry discovery even for a recent stale cache');

    // 3. Nothing persisted anywhere -> static fallback + stderr notice (no crash)
    process.env.XDG_CACHE_HOME = path.join(cacheDir, 'empty');
    const manager3 = new ModelCatalogManager();
    const fallback = manager3.getModels('/nonexistent/omp');
    assert.ok(fallback.length >= 1);
    assert.equal(manager3.servingStale, true);
  } finally {
    if (original === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = original;
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('damaged or outdated model caches cannot crash discovery or expose extra provider fields', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-t3-catalog-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const manager = new ModelCatalogManager();
  manager.persistPath = path.join(dir, 'models.json');
  fs.writeFileSync(manager.persistPath, JSON.stringify({
    savedAt: 'invalid date',
    models: [null, {}, { id: 'local', provider: 'fixture', headers: { extra: 'ignored' },
      input: ['text', 'image'], thinkingLevelMap: { low: 'low', medium: null, other: 'ignored' } }]
  }));
  assert.deepEqual(manager.readPersistedModels(), { savedAt: 0, models: [
    { id: 'local', name: 'local', provider: 'fixture', input: ['text', 'image'],
      thinkingLevelMap: { low: 'low', medium: null } }
  ] });
  fs.writeFileSync(manager.persistPath, '{"models":[null,{}]}');
  assert.equal(manager.readPersistedModels(), null);
});
