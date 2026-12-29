'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { resolveEdition } = require('../src/edition');
const { parseArgs } = require('../src/cli');
const { discoveryOptions } = require('../src/model_catalog');

const bundled = path.resolve(__dirname, '../assets/omp-native-local.yml');
const custom = path.resolve(__dirname, 'custom settings/omp-native-local.yml');
const legacy = ['--config', bundled.replaceAll('\\', '/')];
const standard = { OMPT3_EDITION: ' Standard ' };
const lite = { OMPT3_EDITION: 'lite' };

test('launch and discovery agree on option-like values and the option terminator', () => {
  for (const option of ['--session', '--session-dir', '--model', '--provider', '--mode',
    '--system-prompt', '--append-system-prompt', '--extension', '-e', '--tools', '--skill']) {
    const input = [option, '--config=literal.yml', option, '--profile=literal',
      '--profile', 'work', '--config', custom, '--', '--config=ignored.yml'];
    for (const env of [lite, standard]) {
      const { args } = resolveEdition(input, env);
      const prefix = env === standard ? ['--config', bundled] : [];
      assert.deepEqual(args, [...prefix, ...input]);
      assert.deepEqual(discoveryOptions(args, {}).args,
        ['--profile', 'work', 'models', '--json', ...prefix, '--config', custom], option);
    }
  }
});

test('unset, empty and blank all load Standard once before user overrides', () => {
  const args = ['--profile', 'work', '--config=' + custom];
  const expected = { edition: 'standard', args: ['--config', bundled, ...args] };
  for (const env of [{}, { OMPT3_EDITION: '' }, { OMPT3_EDITION: '  ' }, standard]) {
    assert.deepEqual(resolveEdition(args, env), expected);
    assert.deepEqual(resolveEdition([...args, ...legacy], env), expected);
  }
  assert.deepEqual(resolveEdition(args, { OMPT3_EDITION: ' LITE ' }), { edition: 'lite', args });
});

test('default launches and model discovery match explicit Standard, including short-lived T3 calls', () => {
  try {
    for (const shape of [[], ['--mode', 'rpc', '--no-session', '--offline', '--no-extensions', '--no-tools']]) {
      delete process.env.OMPT3_EDITION;
      const implicit = parseArgs(shape, () => '19.8.14');
      process.env.OMPT3_EDITION = 'standard';
      const explicit = parseArgs(shape, () => '19.8.14');
      assert.equal(implicit.edition, 'standard');
      assert.deepEqual(implicit, explicit);
      assert.deepEqual(discoveryOptions(implicit.ompArgs).args.slice(-2), ['--config', bundled]);
    }
  } finally { delete process.env.OMPT3_EDITION; }
});

test('standard puts a single bundled overlay before user options, lite removes only that overlay', () => {
  const user = ['--profile', 'work', '--config', custom, '--config=extra.yml'];
  const input = Object.freeze([...user, ...legacy, '--config=' + path.relative(process.cwd(), bundled)]);
  const expected = ['--config', bundled, ...user];
  assert.deepEqual(resolveEdition(input, standard), { edition: 'standard', args: expected });
  assert.deepEqual(resolveEdition(user, standard).args, expected);
  assert.deepEqual(resolveEdition(input, lite), { edition: 'lite', args: user });
  assert.deepEqual(resolveEdition(expected, lite).args, user);
  assert.notEqual(discoveryOptions(user).file, discoveryOptions(expected).file);
  assert.deepEqual(discoveryOptions(expected).args, ['--profile', 'work', 'models', '--json',
    '--config', bundled, '--config', custom, '--config', path.resolve('extra.yml')]);
});

test('no rewrite inside prompt values or after the option terminator', () => {
  const literal = ['--system-prompt', '--config=' + bundled, '--append-system-prompt', '--config',
    bundled, '--', ...legacy];
  assert.deepEqual(resolveEdition(literal, lite).args, literal);
  assert.deepEqual(resolveEdition(literal, standard).args, ['--config', bundled, ...literal]);
  assert.deepEqual(resolveEdition(literal, {}).args, ['--config', bundled, ...literal]);
});

test('typos fail launches without echoing input or breaking version and help probes', () => {
  process.env.OMPT3_EDITION = 'invalid-private-value';
  try {
    assert.throws(() => parseArgs([]), { message: 'OMPT3_EDITION must be standard or lite' });
    assert.equal(parseArgs(['--version']).action, 'version');
    assert.equal(parseArgs(['--help']).action, 'help');
  } finally { delete process.env.OMPT3_EDITION; }
});

test('switching changes only the preset on both launch paths, retaining delegation and model guards', () => {
  const input = ['--mode', 'rpc', '--profile', 'work', '--approval-mode', 'always-ask'];
  process.env.OMPT3_SUBAGENT_ALLOWED_MODELS = 'glm-5.3-flash';
  try {
    for (const version of ['19.8.14', '19.1.0']) {
      process.env.OMPT3_EDITION = 'lite';
      const minimal = parseArgs([...input, ...legacy], () => version);
      process.env.OMPT3_EDITION = 'standard';
      const normal = parseArgs(input, () => version);
      assert.equal(minimal.edition, 'lite');
      assert.equal(normal.edition, 'standard');
      assert.deepEqual(normal.ompArgs, ['--config', bundled, ...minimal.ompArgs]);
      assert.deepEqual(normal.delegation.fallbackArgs, ['--config', bundled, ...minimal.delegation.fallbackArgs]);
      assert.equal(normal.delegation.taskOverlay, minimal.delegation.taskOverlay);
      assert.equal(normal.delegation.injectedTools, minimal.delegation.injectedTools);
      assert.ok(minimal.ompArgs.includes('always-ask'));
      assert.ok(minimal.ompArgs.some(a => a.includes('subagent-policy-')));
    }
    for (const edition of ['standard', 'lite']) {
      process.env.OMPT3_EDITION = edition;
      assert.throws(() => parseArgs(['--no-tools', '--tools', 'task']), /cannot enforce/);
      const { ompArgs } = parseArgs(['--no-session', '--no-tools', '--offline']);
      assert.equal(ompArgs.includes(bundled), edition === 'standard');
      assert.ok(ompArgs.includes('--no-tools') && !ompArgs.includes('--extension'));
    }
  } finally {
    delete process.env.OMPT3_EDITION;
    delete process.env.OMPT3_SUBAGENT_ALLOWED_MODELS;
  }
});
