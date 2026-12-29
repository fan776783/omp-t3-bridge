'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { fakeOmp } = require('./helpers');
const windows = process.platform === 'win32';
const bundled = path.resolve(__dirname, '../assets/omp-native-local.yml');

test('the Windows provider identifies its own package for T3 without changing the launcher', t => {
  const { installProviderLayout } = require('../scripts/windows-launcher.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-t3-layout-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const output = path.join(dir, 'omp-t3.exe');
  const manifest = path.join(dir, 'package.json');
  const marker = path.join(dir, 'export-html');
  assert.throws(() => installProviderLayout(output), { code: 'ENOENT' });
  assert.equal(fs.existsSync(manifest), false);
  fs.writeFileSync(output, 'launcher');
  fs.writeFileSync(manifest, '{"name":"another-package"}');
  assert.throws(() => installProviderLayout(output), /unrelated/);
  assert.equal(fs.readFileSync(manifest, 'utf8'), '{"name":"another-package"}');
  assert.equal(fs.existsSync(marker), false);
  fs.unlinkSync(manifest);
  installProviderLayout(output);
  assert.ok(fs.statSync(marker).isDirectory());
  const meta = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  assert.equal(meta.piConfig.name, require('../package.json').name);
  assert.equal(meta.private, true);
  fs.writeFileSync(manifest, JSON.stringify({ ...meta, extra: 'preserve' }));
  fs.rmdirSync(marker);
  installProviderLayout(output);
  assert.ok(fs.statSync(marker).isDirectory());
  assert.equal(JSON.parse(fs.readFileSync(manifest, 'utf8')).extra, 'preserve');
  assert.equal(fs.readFileSync(output, 'utf8'), 'launcher');
});

test('the POSIX build generates a launcher with T3 third-party Pi provider layout', t => {
  const { buildForPlatform, shellQuote } = require('../scripts/build.js');
  assert.equal(shellQuote("/tmp/a'b $c"), "'/tmp/a'\\''b $c'");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-t3-posix-build-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const entryDir = path.join(dir, "entry with 'space'");
  const buildDir = path.join(dir, 'build');
  fs.mkdirSync(entryDir, { recursive: true });
  const entry = path.join(entryDir, 'entry.js');
  fs.writeFileSync(entry, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');

  const output = buildForPlatform({ platform: 'darwin', entry, buildDir });
  assert.equal(output, path.join(buildDir, 'omp-t3'));
  assert.ok(fs.statSync(path.join(buildDir, 'export-html')).isDirectory());
  const meta = JSON.parse(fs.readFileSync(path.join(buildDir, 'package.json'), 'utf8'));
  assert.equal(meta.piConfig.name, require('../package.json').name);

  if (!windows) {
    const args = ['--mode', 'rpc', 'a b', "single'quote", '$HOME'];
    const result = spawnSync(output, args, { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), args);
  }
});

// Exercise the installed CLI boundary, including validation, fallback and launch.
async function runLauncher(t, scenario, args = [], env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ompt3-launch-'));
  const log = path.join(dir, 'launches.jsonl');
  const fake = fakeOmp(dir, `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) {
 fs.appendFileSync(process.env.LAUNCH_LOG+'.versions','1');
 console.log(process.env.SCENARIO==='modern'?'omp/19.8.14':'omp/18.12.6');
 process.exit(0);
}
if (args.includes('models') && args.includes('--json')) { console.log('[]'); process.exit(0); }
fs.appendFileSync(process.env.LAUNCH_LOG, JSON.stringify(args)+'\\n');
fs.appendFileSync(process.env.LAUNCH_LOG+'.agentdir', (process.env.PI_CODING_AGENT_DIR||'')+'\\n');
fs.appendFileSync(process.env.LAUNCH_LOG+'.pids',process.pid+'\\n');
const idx=args.lastIndexOf('--tools');
const list=idx<0 ? args.find(a=>a.startsWith('--tools='))?.slice(8) : args[idx+1];
const names=list===undefined ? [] : list.split(',');
const scenario=process.env.SCENARIO;
const bad=scenario==='all' ? names : names.filter(n=>n==='missing'||(['single','slow','late-rejection','plural'].includes(scenario)&&n==='lsp')||(scenario==='plural'&&n==='find'));
if (bad.length) {
 const reject=()=>{console.error('Error: Unknown tool'+(bad.length===1?'':'s')+' in --tools: '+bad.join(', ')+'.'); process.exit(2);};
 if(scenario==='late-rejection') {setTimeout(reject,1100); return;}
 reject();
}
if (process.env.SCENARIO==='failure') { console.error('Unrelated startup failure'); process.exit(2); }
if (process.env.SCENARIO==='early-exit') process.exit(0);
process.stdin.on('end', () => process.exit(0)).resume();
if (scenario==='interrupt') {
 fs.writeFileSync(process.env.LAUNCH_LOG+'.waiting','1');
 setInterval(()=>{},1000);
 return;
}
setTimeout(()=>console.log(JSON.stringify({type:'ready',protocolVersion:1})), process.env.SCENARIO==='slow' ? 1100 : 10);
setInterval(()=>{},1000);
`, scenario !== 'non-executable');
  const child = spawn(process.execPath, [path.resolve('bin/omp-t3'), '--mode', 'rpc', ...args], {
    detached: !windows, windowsHide: true,
    env: {...process.env, OMP_PATH: fake, OMPT3_DELEGATE_TASKS: '1', OMPT3_MAX_SUBAGENTS:'',
      LAUNCH_LOG:log, SCENARIO:scenario, ...env},
    stdio: ['pipe','pipe','pipe']
  });
  let stdout='', stderr='';
  child.stdout.on('data', d=>{stdout+=d;});
  child.stderr.on('data', d=>{stderr+=d;});
  // A dead launcher's pid can be recycled as a pgid; signalling it then hits
  // strangers (EPERM). Only signal a group whose child is still running.
  let exitedAlready = false;
  child.once('exit', () => { exitedAlready = true; });
  const exited = new Promise(resolve=>child.once('close', code=>resolve(code)));
  const killOwnGroup = () => {
    if (exitedAlready) return;
    if (windows) return child.kill();
    try { process.kill(-child.pid, 'SIGKILL'); } catch (err) { if (err.code !== 'ESRCH') throw err; }
  };
  t.after(async () => {
    killOwnGroup();
    await exited;
    // Windows releases the executable's file lock just after its stdio closes.
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });
  await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Launcher timed out: '+stderr)),7000);
    if (scenario==='interrupt') {
      // Cold Windows launches can take more than 500 ms. Interrupt the
      // actual running probe once its stdin listener is attached.
      const waiting = setInterval(() => {
        if (exitedAlready || !fs.existsSync(log + '.waiting')) return;
        clearInterval(waiting);
        child.kill('SIGTERM');
      }, 20);
      child.once('close', () => clearInterval(waiting));
    }
    const check=()=>{if(stdout.includes('"type":"ready"')){clearTimeout(timer);resolve();}};
    child.stdout.on('data',check);
    child.once('close',()=>{clearTimeout(timer);resolve();});
  });
  if (windows && !exitedAlready) child.stdin.end();
  else killOwnGroup();
  await exited;
  const launches=fs.existsSync(log) ? fs.readFileSync(log,'utf8').trim().split('\n').map(JSON.parse) : [];
  const pids=fs.existsSync(log+'.pids') ? fs.readFileSync(log+'.pids','utf8').trim().split('\n').map(Number) : [];
  if (windows && scenario === 'interrupt') {
    // TerminateProcess has no SIGTERM handler. Await the probe's pipe EOF.
    for (let i = 0; i < 50 && pids.length; i++) {
      try { process.kill(pids[0], 0); } catch { break; }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  const agentDirs=fs.existsSync(log+'.agentdir') ? fs.readFileSync(log+'.agentdir','utf8').trim().split('\n') : [];
  const probes = fs.existsSync(log+'.versions') ? fs.statSync(log+'.versions').size : 0;
  return {stdout,stderr,launches,pids,agentDirs,probes};
}

function tools(args) {const idx=args.indexOf('--tools'); return idx<0 ? undefined : args[idx+1];}
const restricted = { OMPT3_SUBAGENT_ALLOWED_MODELS: 'glm-5.3-flash' };

test('launcher loads the original configuration once with the task guard on modern OMP', async t => {
  const { launches, probes } = await runLauncher(t, 'modern', ['--config', 'work.yml', '--profile', 'work']);
  assert.equal(probes, 1, 'reuse the version probe for contract diagnostics');
  assert.equal(launches.length, 1, 'a probe must not open another copy of a real session');
  const [args] = launches;
  assert.equal(tools(args), undefined);
  const overlays = args.filter((arg, i) => args[i - 1] === '--config');
  assert.equal(overlays.length, 3);
  assert.deepEqual(overlays.slice(0, 2), [bundled, 'work.yml']);
  assert.equal(args[args.indexOf('--profile') + 1], 'work');
  assert.equal(fs.readFileSync(args[args.lastIndexOf('--config') + 1], 'utf8'), 'task:\n  maxRecursionDepth: 0\n');
  assert.ok(args.some(x => x.includes('tool-inventory-')));
  assert.ok(!args.some(x => /Subagent model policy|subagent-policy-/.test(x)), 'models are unrestricted by default');
});

test('literal arguments cannot become options or displace policy after the terminator', async t => {
  const suffix = ['--', '--offline', '--tools=task', '--config=literal'];
  const { launches } = await runLauncher(t, 'modern', ['--system-prompt', '--offline', ...suffix], restricted);
  const [args] = launches;
  assert.deepEqual(args.slice(-suffix.length), suffix);
  assert.equal(args[args.indexOf('--system-prompt') + 1], '--offline');
  const flags = args.slice(0, args.indexOf('--'));
  assert.ok(flags.includes('--extension'));
  assert.ok(flags.some(x => x.includes('Subagent model policy')));
  assert.ok(flags.includes('--config') && flags.at(-1).endsWith('t3-delegation-v1.yml'));
});

test('launcher prunes one rejected built-in and preserves user prompt on launch', async t=>{
  const result=await runLauncher(t,'single',['--append-system-prompt','USER RULE']);
  assert.match(result.stdout,/"type":"ready"/);
  const final=result.launches.at(-1);
  assert.ok(tools(final), 'enforced list must survive singular rejection');
  assert.ok(!tools(final).split(',').includes('lsp'));
  assert.ok(!tools(final).split(',').includes('task'));
  assert.ok(final.some(a=>a.includes('USER RULE')));
  assert.doesNotMatch(result.stderr,/degraded/);
});

test('legacy pruning edits the injected tools list, never a literal option value', async t => {
  const result = await runLauncher(t, 'single', ['--system-prompt', '--tools']);
  const args = result.launches.at(-1);
  assert.equal(args[args.indexOf('--system-prompt') + 1], '--tools');
  const injected = args[args.lastIndexOf('--tools') + 1].split(',');
  assert.ok(injected.includes('read') && !injected.includes('lsp'));
  assert.doesNotMatch(result.stderr, /degraded/);
});

test('launcher falls back to original user arguments when every built-in is rejected', async t=>{
  const result=await runLauncher(t,'all',['--append-system-prompt=USER RULE'],restricted);
  assert.match(result.stdout,/"type":"ready"/);
  const final=result.launches.at(-1);
  assert.equal(tools(final),undefined,'empty enforced list must never launch');
  assert.ok(final.some(arg => arg.startsWith('--append-system-prompt=USER RULE\n\n') && arg.includes('Subagent model policy')));
  assert.ok(final.includes('--extension'));
  assert.ok(!final.some(a=>a.includes('Delegation policy')));
  assert.match(result.stderr,/degraded/);
});

for (const flags of [['--tools','read,missing'],['--tools=read,missing']]) {
 test('launcher preserves explicit tool flags without probing '+flags[0], async t=>{
  const result=await runLauncher(t,'single',[...flags,'--append-system-prompt','USER RULE'],restricted);
  assert.equal(result.launches.length,1,'user-selected tools must not be probed or pruned');
  assert.ok(flags.every(flag=>result.launches[0].includes(flag)));
  assert.ok(result.launches[0].some(arg => arg.startsWith('USER RULE\n\n') && arg.includes('Subagent model policy')));
  assert.doesNotMatch(result.stderr,/degraded/);
 });
}

test('launcher waits for ready before launching when validation takes more than 900ms',async t=>{
 const result=await runLauncher(t,'slow');
 assert.match(result.stdout,/"type":"ready"/);
 assert.equal(result.launches.length,3,'one rejected probe, one ready probe, one launch');
 assert.ok(tools(result.launches.at(-1)));
});

test('launcher treats exit zero without ready as failed validation',async t=>{
 const result=await runLauncher(t,'early-exit');
 assert.match(result.stderr,/degraded/);
 assert.equal(tools(result.launches.at(-1)),undefined);
});


test('launcher catches a validation failure arriving after the old 900ms cutoff', async t=>{
 const result=await runLauncher(t,'late-rejection');
 assert.match(result.stdout,/"type":"ready"/);
 assert.equal(result.launches.length,3);
 assert.ok(!tools(result.launches.at(-1)).split(',').includes('lsp'));
});

test('launcher prunes multiple rejected built-ins', async t=>{
 const result=await runLauncher(t,'plural');
 assert.match(result.stdout,/"type":"ready"/);
 const final=tools(result.launches.at(-1)).split(',');
 assert.ok(!final.includes('lsp')&&!final.includes('find'));
 assert.doesNotMatch(result.stderr,/degraded/);
});

test('launcher reports an unspawnable probe without an unhandled error event',async t=>{
 const result=await runLauncher(t,'non-executable');
 assert.match(result.stderr,/degraded/);
 assert.match(result.stderr,/Failed to spawn omp child process/);
 assert.doesNotMatch(result.stderr,/Unhandled 'error' event/);
});


test('interrupting the launcher during validation terminates only its probe',async t=>{
 const result=await runLauncher(t,'interrupt');
 assert.equal(result.launches.length,1,'interrupted validation must not start a real session');
 assert.equal(result.pids.length,1);
 assert.throws(()=>process.kill(result.pids[0],0),{code:'ESRCH'},'the owned probe must be gone');
});

test('launcher refuses an incompatible T3 bridge instead of starting without the guard', async t => {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ompt3-drift-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const extension=path.join(dir,'pi-t3-mcp-extension.ts');
 fs.writeFileSync(extension,'export default function changedUpstream() {}');
 const result=await runLauncher(t,'single',['--extension',extension],restricted);
 assert.match(result.stderr,/Launch refused: Cannot enforce subagent model policy/);
 assert.doesNotMatch(result.stdout,/"type":"ready"/,'no unguarded final launch');
 assert.equal(result.launches.length,2,'only the rejected and ready validation probes may start');
});

test('launcher refuses malformed model lists before starting OMP', async t => {
 const result=await runLauncher(t,'single',[],{OMPT3_SUBAGENT_ALLOWED_MODELS:'glm-5.3-flash,'});
 assert.equal(result.launches.length,0);
 assert.match(result.stderr,/Launch refused: OMPT3_SUBAGENT_ALLOWED_MODELS/);
});

test('an unwritable cache refuses OMP only when a model policy is set', async t => {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ompt3-cache-failure-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const blocker=path.join(dir,'file');
 fs.writeFileSync(blocker,'block directory creation');
 const result=await runLauncher(t,'single',[],{XDG_CACHE_HOME:blocker,...restricted});
 assert.equal(result.launches.length,0);
 assert.match(result.stderr,/Launch refused:/);
 const open=await runLauncher(t,'none',[],{XDG_CACHE_HOME:blocker});
 assert.match(open.stdout,/"type":"ready"/);
 assert.match(open.stderr,/Tool inventory unavailable/);
});

test('Lite without model lists and with routing opt-out restores stock launch behavior', async t => {
 const result=await runLauncher(t,'single',['--append-system-prompt','USER RULE'],{
   OMPT3_EDITION:'lite',OMPT3_DELEGATE_TASKS:'0'
 });
 assert.equal(result.launches.length,1);
 assert.deepEqual(result.launches[0],['--mode','rpc-ui','--append-system-prompt','USER RULE']);
});

// The omp child must use the same agent directory the shim resolved: an
// inherited PI_CODING_AGENT_DIR passes through, without one the child gets
// the default, so sessions and ledger state land in one place.
test('launcher passes PI_CODING_AGENT_DIR through to omp and defaults to ~/.omp/agent',async t=>{
 const custom=fs.mkdtempSync(path.join(os.tmpdir(),'ompt3-agent-dir-'));
 t.after(()=>fs.rmSync(custom,{recursive:true,force:true}));
 const preset=await runLauncher(t,'none',[],{PI_CODING_AGENT_DIR:custom});
 assert.equal(preset.agentDirs.at(-1),custom,'preset value reaches the omp child unchanged');

 const fallback=await runLauncher(t,'none',[],{PI_CODING_AGENT_DIR:''});
 assert.equal(fallback.agentDirs.at(-1),path.join(os.homedir(),'.omp','agent'),'no preset: the default agent dir');
});

// T3 Code 0.1.15 runs thread titles and branch names as
// --mode rpc --no-session --offline --no-extensions --no-tools. omp 19.2.0+
// rejects --extension in such a session. Keep only the default preset.
test('launcher starts T3 text-generation runs (--no-tools) with only the default overlay',async t=>{
 const result=await runLauncher(t,'none',['--no-session','--offline','--no-extensions','--no-tools']);
 assert.match(result.stdout,/"type":"ready"/);
 assert.equal(result.launches.length,1,'the policy extension cannot load here, so no probe');
 assert.deepEqual(result.launches[0],['--config',bundled,'--mode','rpc-ui','--no-session','--no-extensions','--no-tools']);
});

test('--check starts each shape once and waits for both stdin closures', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ompt3-check-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8 }));
  const log = path.join(dir, 'shapes.log');
  const fake = fakeOmp(dir, String.raw`
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('omp/19.8.14'); process.exit(0); }
if (args.includes('models')) { console.log('[{"id":"fixture"}]'); process.exit(0); }
const shape = args.includes('--no-tools') ? 'short' : 'chat';
const mark = step => require('node:fs').appendFileSync(process.env.SHAPES_LOG, shape + ' ' + step + '\n');
mark('start');
process.stdin.on('end', () => mark('end'));
const send = frame => console.log(JSON.stringify(frame));
send({ type: 'ready', protocolVersion: 1 });
send({ type: 'available_commands_update', commands: [{ name: 'compact', source: 'builtin' }] });
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, type } = JSON.parse(line);
  const data = type === 'get_state'
    ? { isStreaming: false, isCompacting: false, queuedMessageCount: 0, pendingMessageCount: 0 } : {};
  send({ id, type: 'response', command: type, success: true, data });
});
`);
  const result = spawnSync(process.execPath, [path.resolve('bin/omp-t3'), '--check'], {
    env: { ...process.env, OMP_PATH: fake, SHAPES_LOG: log, PI_CODING_AGENT_DIR: dir,
      XDG_CACHE_HOME: path.join(dir, 'cache'), OMPT3_DELEGATE_TASKS: '1' },
    encoding: 'utf8', timeout: 50000, windowsHide: true
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal((result.stdout.match(/\[PASS\] Launch shape/g) || []).length, 2);
  assert.equal((result.stdout.match(/\[PASS\] Contract/g) || []).length, 6);
  assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n'),
    ['short start', 'short end', 'chat start', 'chat end']);
});

// A fake omp that never reaches ready must turn the --check launch-shape step
// into a failure (exit 1), not a pass. This fake exits like omp 19.2.0+ does
// on a rejected flag combination, so the step fails fast on its stderr line.
test('--check exits 1 with a [FAIL] Launch shape line when omp never reaches ready', async t => {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ompt3-check-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const fake=fakeOmp(dir,`
const args=process.argv.slice(2);
if (args.includes('--version')) { console.log('omp/18.12.6'); process.exit(0); }
if (args[0]==='models') { console.log('[]'); process.exit(0); }
console.error('Error: simulated startup failure.');
process.exit(2);
`);
 const child=spawn(process.execPath,[path.resolve('bin/omp-t3'),'--check'],{
  env:{...process.env,OMP_PATH:fake,OMPT3_DELEGATE_TASKS:'1',OMPT3_MAX_SUBAGENTS:''},
  stdio:['pipe','pipe','pipe']
 });
 let stdout='',stderr='';
 child.stdout.on('data',d=>{stdout+=d;});
 child.stderr.on('data',d=>{stderr+=d;});
 const code=await new Promise(resolve=>child.once('close',resolve));
 assert.equal(code,1,'a never-ready omp must fail --check. stdout: '+stdout);
 assert.match(stderr,/\[FAIL\] Launch shape "--mode rpc --no-session --offline --no-extensions --no-tools": /);
 assert.match(stderr,/\[FAIL\] Launch shape "--mode rpc --no-session": /);
 assert.doesNotMatch(stderr,/\[PASS\] Launch shape/);
 assert.doesNotMatch(stdout,/\[PASS\] Launch shape/);
 assert.match(stderr,/\[FAIL\] Contract: ready frame/,'the RPC contract probe runs after the launch shapes');
 assert.doesNotMatch(stdout,/\[PASS\] Contract/);
});
