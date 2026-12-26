'use strict';

// Runs the installed T3 desktop distribution in CLI mode. Never point the
// test CLI at the user's running server or write to its settings directory.
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const os = require('node:os');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const assert = require('node:assert/strict');
const { resolveOmpPath } = require('../src/cli');
const { resolveEdition } = require('../src/edition');
const { ompAgentDir } = require('../src/frames');
const { discoveryOptions } = require('../src/model_catalog');
const { PickerModels } = require('../src/picker_models');
const { startFixture } = require('./windows-fixture');

async function run() {
  if (process.platform !== 'win32' || typeof WebSocket !== 'function') {
    throw new Error('Windows with Node 22.13 or newer is required for this smoke test');
  }
  const [flag, slug] = process.argv.slice(2);
  const live = flag === '--live-model';
  const controls = flag === '--controls';
  const native = flag === '--native';
  const settlement = flag === '--settlement';
  const worktree = settlement && slug === '--worktree';
  if (flag && !controls && !native && !settlement && (!live || !slug?.includes('/'))) {
    throw new Error('Expected --controls, --native, --settlement or --live-model provider/model');
  }
  const app = path.join(process.env.LOCALAPPDATA, 'Programs', 't3code');
  const binary = path.join(app, 'T3 Code (Beta).exe');
  const cli = path.join(app, 'resources', 'server.asar', 'apps', 'server', 'dist', 'bin.mjs');
  const launcher = path.resolve(__dirname, '../build/omp-t3.exe');
  if (!fs.existsSync(binary)) throw new Error('T3 desktop CLI missing');
  if (!fs.existsSync(launcher)) throw new Error('Run npm run build:windows first');
  const omp = resolveOmpPath();
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-t3 smoke-'));
  const cwd = path.join(base, 'sample');
  const home = path.join(base, 't3');
  const data = path.join(home, 'userdata');
  const sessions = path.join(base, 'sessions');
  const profileHome = path.join(base, 'profile-home');
  const agent = live ? ompAgentDir() : path.join(profileHome, '.omp', 'profiles', 'fixture', 'agent');
  const env = { ...process.env, T3CODE_HOME: home, ELECTRON_RUN_AS_NODE: '1', T3CODE_DESKTOP_CLI_LAUNCHER: '1',
    OMPT3_ISSUES: '0', OMP_PATH: omp, PI_CODING_AGENT_DIR: agent, PI_CODING_AGENT_SESSION_DIR: sessions,
    PI_SESSION_DIR: sessions, XDG_CACHE_HOME: path.join(base, 'cache'), XDG_STATE_HOME: path.join(base, 'state') };
  for (const k of Object.keys(env)) {
    if (/^T3(CODE)?_(MCP|THREAD|BOOTSTRAP|SERVER|URL|PORT|WS|CONNECTION|AUTH|TOKEN|PI_|LAN|TAILSCALE)/i.test(k)) delete env[k];
  }
  if (!live) {
    // Put the only usable model in a named profile. Falling back to either
    // the default OMP agent or a user's normal login must not pass this test.
    delete env.OMP_PROFILE;
    for (const key of Object.keys(env)) {
      if (/^(?:MNEMOPI|HINDSIGHT)|(?:_API_KEY|_API_TOKEN|_ACCESS_TOKEN|_AUTH_TOKEN)$/.test(key)) delete env[key];
    }
    Object.assign(env, { USERPROFILE: profileHome, HOME: profileHome, OMP_HOME: path.join(profileHome, '.omp'),
      OMPT3_WIDGET_KEYS: 'fixture-meter',
      OMPT3_PICKER_EXCLUDE: native ? 'loop/fixture-hidden-*' : '',
      PI_CODING_AGENT_DIR: path.join(profileHome, '.omp', 'agent') });
  }
  function start(args) {
    const child = spawn(binary, [cli, ...args, '--base-dir', home], {
      env, cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']
    });
    child.output = '';
    child.stdout.setEncoding('utf8').on('data', text => { child.output += text; });
    return child;
  }
  async function call(...args) {
    const child = start(args);
    const stop = setTimeout(() => child.kill(), 120000);
    try {
      const [code] = await once(child, 'close');
      if ((code === 1 || code === 2) && args.includes('--wait') && args.includes('--json') && child.output.trim()) {
        const result = JSON.parse(child.output);
        if (code === 1 && result.status === 'failed' || code === 2 && result.status === 'waiting') return result;
      }
      if (code !== 0) throw new Error('T3 ' + args.slice(0, 2).join(' ') + ' exited with code ' + code);
      if (args.includes('--json')) return JSON.parse(child.output);
    } finally {
      clearTimeout(stop);
    }
  }

  let service, fixture;
  try {
    for (const dir of [cwd, data, sessions]) fs.mkdirSync(dir, { recursive: true });
    // Seed only the disposable sample. This also works in a source archive
    // without tags, a remote, Git history or a configured user identity.
    const git = (args, input = '') => {
      const result = spawnSync('git', args, { cwd, env, input, windowsHide: true, encoding: 'utf8' });
      assert.equal(result.status, 0, 'Fixture git ' + args[0] + ' failed');
      return result.stdout.trimEnd();
    };
    if (worktree) {
      for (const key of Object.keys(env)) if (/^GIT_/i.test(key)) delete env[key];
      git(['init', '--quiet', '--template=', '--initial-branch=fixture-base']);
      const tree = git(['hash-object', '-t', 'tree', '-w', '--stdin']);
      const who = 'Fixture <fixture@example.invalid> 946684800 +0000';
      const baseId = git(['hash-object', '-t', 'commit', '-w', '--stdin'],
        'tree ' + tree + '\nauthor ' + who + '\ncommitter ' + who + '\n\nEmpty test fixture\n');
      git(['update-ref', 'refs/heads/fixture-base', baseId]);
    }
    const quote = p => JSON.stringify(p.replaceAll('\\', '/'));
    const args = ['--no-title', '--no-context-files', '--no-skills', '--no-rules', '--session-dir', quote(sessions)];
    if (!live) {
      fixture = await startFixture(base, cwd, agent, controls || native || settlement, native);
      if (settlement) {
        env.OMPT3_TEST_REAL_OMP = omp;
        env.OMPT3_TEST_EVENTS = path.join(base, 'fixture-events.txt');
        env.OMP_PATH = path.join(base, 'fixture-omp.exe');
        require('./windows-launcher').buildLauncher(require.resolve('./windows-settlement'), env.OMP_PATH);
      }
      args.push('--approval-mode', 'always-ask', '--profile', 'fixture');
      if (!settlement) args.push('--extension', quote(fixture.extension), '--skill', quote(fixture.skill));
      if (fixture.overlay) args.push('--config', quote(fixture.overlay));
    }
    const config = { binaryPath: launcher, launchArgs: args.join(' ') };
    const edition = live ? env.OMPT3_EDITION?.trim() : undefined;
    delete env.OMPT3_EDITION; // Exercise the actual default without an inherited setting.
    const environment = edition ? [{ name: 'OMPT3_EDITION', value: edition, sensitive: false }] : undefined;
    fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({
      promptSuggestionsEnabled: false, telemetryTier: 'off',
      ...(worktree ? { branchNamingMode: 'custom', worktreesDirectory: path.join(base, 'worktrees') } : {}),
      ...(settlement ? { textGenerationModelSelection: {
        instanceId: 'omp-test', model: 'loop/' + fixture.modelId, options: []
      } } : {}),
      providerInstances: { 'omp-test': { driver: 'pi', displayName: 'OMP Test', enabled: true, config, environment } }
    }), { flag: 'wx' });

    const probe = net.createServer().listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const { port } = probe.address();
    await new Promise(resolve => probe.close(resolve));
    service = start(['serve', '--host', '127.0.0.1', '--port', String(port), '--no-browser', cwd]);
    // T3 strips the surrounding quotes in launchArgs before spawning Pi.
    const argv = args.map(arg => arg.startsWith('"') ? JSON.parse(arg) : arg);
    const resolved = resolveEdition(argv, { OMPT3_EDITION: edition });
    const catalog = path.join(env.XDG_CACHE_HOME, 'omp-t3', discoveryOptions(resolved.args, env).file);
    const deadline = Date.now() + 45000;
    const isReady = () => /\/pair#token=/.test(service.output) && fs.existsSync(catalog);
    while (!isReady() && Date.now() < deadline && service.exitCode === null) await delay(250);
    assert.ok(isReady(), 'Isolated T3 service did not finish starting');
    assert.ok(fs.existsSync(catalog), 'No model catalog from the test provider');
    const { models } = JSON.parse(fs.readFileSync(catalog, 'utf8'));
    const picker = new PickerModels(() => models, env);
    const model = picker.selectionKey(live ? slug : 'loop/' + fixture.modelId);
    assert.ok(model, 'Test model missing from the visible OMP catalog');
    console.log('[PASS] T3 launched OMP and the bridge cached ' + models.length + ' model(s) before display filtering');
    await call('project', 'add', cwd);
    // T3 completes its command inventory after the model list is cached.
    await delay(3000);
    const first = await call('thread', 'start', '--title', 'Bridge check', ...(settlement ? ['--generate-title'] : []), '--provider', 'omp-test',
      ...(worktree ? ['--worktree', 'fixture-base'] : []),
      '--model', model, '--json', ...(live || settlement ? ['--wait'] : []), cwd,
      live ? 'No tools. Reply with exactly BRIDGE_734_OK.' : 'Fixture tool test');
    assert.ok(first.threadId, 'T3 did not create the test thread');
    if (settlement) {
      assert.ok(first.status === 'completed' && first.reply === 'FIXTURE_OK', 'Missing settle stalled the first turn');
      const events = fs.readFileSync(env.OMPT3_TEST_EVENTS, 'utf8').trim().split('\n');
      assert.deepEqual(events, ['announced', 'omitted', 'idle'], 'Missing expected OMP settlement probe or native frame');
      console.log('[PASS] T3 completed after one native session_settled was withheld and OMP confirmed idle');
      const second = await call('thread', 'send', '--wait', '--json', first.threadId, 'OMPT3_SECOND_Q');
      assert.ok(second.status === 'completed' && second.reply === 'SECOND_OK', 'Normal turn after recovery failed');
      assert.ok(fs.readFileSync(env.OMPT3_TEST_EVENTS, 'utf8').endsWith('native\n'), 'Expected native settlement');
      console.log('[PASS] Next T3 turn completed with its own reply and native settlement');
      const until = Date.now() + 25000;
      let titled = false;
      while (Date.now() < until && !titled) {
        const state = await call('thread', 'show', '--json', first.threadId);
        titled = (state.thread?.title ?? state.title) === 'Fixture launch verified';
        if (!titled) await delay(650);
      }
      assert.ok(fs.existsSync(env.OMPT3_TEST_EVENTS + '.no-tools'), 'No short-lived text generator detected');
      assert.ok(titled, 'T3 did not apply the fixture title');
      console.log('[PASS] T3 generated and saved a thread title through the --no-tools provider');
      if (worktree) {
        const list = git(['worktree', 'list', '--porcelain']);
        assert.ok(list.split(/\r?\n/).includes('branch refs/heads/bridge-fixture-name'), 'Missing generated branch name');
        console.log('[PASS] T3 generated the expected branch name in the isolated Git worktree');
      }
    } else if (live) {
      assert.ok(first.status === 'completed' && first.reply?.trim() === 'BRIDGE_734_OK', 'First live turn failed');
      const second = await call('thread', 'send', '--wait', '--json', first.threadId,
        'No tools. Reply only with the three digits from your previous reply plus one.');
      assert.ok(second.status === 'completed' && second.reply?.trim() === '735', 'Live follow-up failed');
      console.log('[PASS] Both live turns completed with the expected replies');
    } else {
      await fixture.verify(first.threadId, service, port, call);
    }
  } finally {
    if (service?.pid && service.exitCode === null && service.signalCode === null) {
      const stopped = once(service, 'close');
      spawnSync('taskkill.exe', ['/PID', String(service.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      await stopped;
    }
    fixture?.close();
    await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  }
}

run().catch(err => {
  // Never echo raw CLI output, URLs, server pairing data or model replies.
  console.error('[FAIL] ' + (err.name === 'AssertionError' || err.constructor === Error
    ? err.message.split('\n')[0] : err.code || err.name));
  process.exitCode = 1;
});
