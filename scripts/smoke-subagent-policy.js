'use strict';

// Optional real-OMP probe. Uses local fake model/MCP servers, never a paid API
// or real child. Load T3's bundled extension with a loopback-only MCP endpoint.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { parseArgs, resolveOmpPath } = require('../src/cli');
const { adaptT3ExtensionArgs, GET_COMMANDS_MARKER, GET_COMMANDS_REPLACEMENT } = require('../src/extension_compat');

// The policy is off by default, so this probe configures it explicitly.
process.env.OMPT3_SUBAGENT_ALLOWED_MODELS = 'glm-5.3-flash,gemini-3.8-flash,deepseek-v4.1-flash';
process.env.OMPT3_SUBAGENT_DISALLOWED_MODELS = 'gpt-*sol*,*opus*,glm-5.3,glm-5.3:*';

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ompt3-policy-smoke-'));
  const calls = [];
  const frames = [];
  const denied = [
    { task: 'missing model' },
    ...['gpt-6.1-sol', 'openrouter/anthropic/claude-opus-4.8', 'openrouter/z-ai/glm-5.3']
      .map(model => ({ task: 'denied model', target: { model } }))
  ];
  const allowed = ['openrouter/z-ai/glm-5.3-flash', 'openrouter/google/gemini-3.8-flash',
    'openrouter/deepseek/deepseek-v4.1-flash'].map(model => ({
    task: 'mock work', target: { providerInstanceId: 'pi', model, options: { thinking: 'max' } }
  }));
  let modelTurns = 0;
  let promptChecked = false;
  let nativeExcluded = false;
  let delegationAvailable = false;
  let child;
  let stopped;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', data => { body += data; });
    req.on('end', () => {
      let input;
      try {
        input = JSON.parse(body);
      } catch {
        // An empty or malformed body must get a 400, not an unhandled
        // exception that leaves omp waiting on a socket that never answers.
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid JSON body' }));
        return;
      }
      if (req.url === '/mcp') {
        let result = {};
        if (input.method === 'initialize') result = { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1' } };
        if (input.method === 'tools/list') result = { tools: [{ name: 'delegate_task', inputSchema: { type: 'object', additionalProperties: true } }] };
        if (input.method === 'tools/call') { calls.push(input.params); result = { content: [{ type: 'text', text: 'mock delegation accepted' }] }; }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: input.id, result }));
        return;
      }
      const chunk = (delta, finish_reason = null) => 'data: ' + JSON.stringify({ id: 'mock', object: 'chat.completion.chunk', created: 0, model: 'mock', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n';
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      // OMP can make a separate tools-free request before the main prompt.
      if (Array.isArray(input.tools) && input.tools.length && modelTurns++ === 0) {
        promptChecked = JSON.stringify(input.messages || []).includes('Subagent model policy (enforced by omp-t3)');
        const tools = input.tools.map(tool => tool.function?.name);
        nativeExcluded = tools.length > 0 && !tools.includes('task');
        delegationAvailable = tools.includes('mcp__t3-code__delegate_task');
        const requests = [...denied, ...allowed].map((args, index) => ({
          index, id: 'call-' + index, type: 'function',
          function: { name: 'mcp__t3-code__delegate_task', arguments: JSON.stringify(args) }
        }));
        res.write(chunk({ role: 'assistant', tool_calls: requests }));
        res.write(chunk({}, 'tool_calls'));
      } else {
        res.write(chunk({ role: 'assistant', content: 'done' }));
        res.write(chunk({}, 'stop'));
      }
      res.end('data: [DONE]\n\n');
    });
  });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const sourcePath = process.env.T3_PI_MCP_EXTENSION_PATH || [
      path.join(process.env.T3CODE_HOME || path.join(os.homedir(), '.t3'), 'caches', 'pi-t3-mcp-extension.ts'),
      path.join(os.homedir(), '.cache', 'omp-t3', 'pi-t3-mcp-extension.compat.ts')
    ].find(p => fs.existsSync(p));
    assert.ok(sourcePath, 'No T3 extension. Point T3_PI_MCP_EXTENSION_PATH at pi-t3-mcp-extension.ts');
    const source = fs.readFileSync(sourcePath, 'utf8').replace(GET_COMMANDS_REPLACEMENT, () => GET_COMMANDS_MARKER);
    const original = path.join(dir, 'pi-t3-mcp-extension.ts');
    fs.writeFileSync(original, source);
    fs.mkdirSync(path.join(dir, 'agent'));
    // OMP's documented custom-provider format, docs/models.md in its repo.
    fs.writeFileSync(path.join(dir, 'agent', 'models.yml'), `providers:\n  ompt3-smoke:\n    baseUrl: http://127.0.0.1:${port}/v1\n    api: openai-completions\n    apiKey: mock\n    models:\n      - id: mock\n        name: Mock\n        contextWindow: 128000\n        maxTokens: 4000\n`);
    fs.writeFileSync(path.join(dir, 'agent', 'config.yml'), 'tools:\n  commands: false\n');
    const omp = resolveOmpPath();
    process.env.XDG_CACHE_HOME = path.join(dir, 'cache');
    process.env.XDG_STATE_HOME = path.join(dir, 'state');
    const getVersion = () => execFileSync(omp, ['--version'], {
      encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000
    });
    const parsed = parseArgs(['--mode', 'rpc', '--no-session', '--no-extensions', '--extension', original,
      '--no-title', '--no-skills', '--no-rules', '--no-context-files', '--provider', 'ompt3-smoke', '--model', 'mock'], getVersion);
    if (parsed.delegation?.taskOverlay) parsed.ompArgs.push('--config', parsed.delegation.taskOverlay);
    const adapted = await adaptT3ExtensionArgs(parsed.ompArgs, { cachePath: path.join(dir, 'compat.ts') });
    const env = { ...process.env, USERPROFILE: dir, HOME: dir, OMP_HOME: path.join(dir, '.omp'),
      PI_CODING_AGENT_DIR: path.join(dir, 'agent'), PI_CODING_AGENT_SESSION_DIR: path.join(dir, 'sessions'),
      T3_PI_MCP_EXTENSION_PATH: adapted.extensionPath, T3_MCP_BEARER_TOKEN: 'mock',
      T3_MCP_URL: 'http://127.0.0.1:' + port + '/mcp' };
    delete env.OMP_PROFILE;
    for (const key of Object.keys(env)) {
      if (/^(?:MNEMOPI|HINDSIGHT)|(?:_API_KEY|_API_TOKEN|_ACCESS_TOKEN|_AUTH_TOKEN)$/i.test(key)) delete env[key];
    }
    let stderrBytes = 0;
    let timer;
    await new Promise((resolve, reject) => {
      child = spawn(omp, adapted.args, {
        cwd: dir, detached: process.platform !== 'win32', windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env
      });
      stopped = once(child, 'close').catch(() => {});
      timer = setTimeout(() => reject(new Error('OMP smoke timed out')), 20000);
      let buffered = '', sent = false;
      child.stderr.on('data', data => { stderrBytes += data.length; });
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', data => {
        buffered += data;
        let newline;
        while ((newline = buffered.indexOf('\n')) >= 0) {
          const line = buffered.slice(0, newline);
          buffered = buffered.slice(newline + 1);
          let frame;
          try { frame = JSON.parse(line); } catch { continue; }
          frames.push(frame);
          if (!sent && frame.type === 'ready') {
            sent = true;
            child.stdin.write(JSON.stringify({ type: 'prompt', id: 'smoke', message: 'Exercise model restrictions.' }) + '\n');
          }
          if (frame.type === 'extension_ui_request' && ['confirm', 'select'].includes(frame.method)) {
            // Only the mock delegation tool is eligible for a one-time reply.
            const name = 'mcp__t3-code__delegate_task';
            const answer = frame.method === 'confirm' && frame.title === 'Allow ' + name + '?' ? { confirmed: true }
              : frame.method === 'select' && frame.title?.split('\n')[0] === 'Allow tool: ' + name &&
                frame.options?.includes('Approve') ? { value: 'Approve' } : { cancelled: true };
            child.stdin.write(JSON.stringify({ type: 'extension_ui_response', id: frame.id, ...answer }) + '\n');
          }
          if (frame.type === 'session_settled') { clearTimeout(timer); resolve(); }
        }
      });
      child.once('error', err => { clearTimeout(timer); reject(err); });
      child.once('close', code => reject(new Error('OMP exited ' + code)));
    }).finally(() => clearTimeout(timer));
    assert.equal(stderrBytes, 0, 'Unexpected OMP diagnostic output');
    assert.equal(promptChecked, true, 'the model must receive the policy in its prompt');
    assert.ok(nativeExcluded, 'Native task must be absent from the model catalog');
    assert.ok(delegationAvailable, 'T3 delegation must be exposed to the model');
    const results = frames.filter(frame => frame.type === 'tool_execution_end');
    for (let i = 0; i < denied.length + allowed.length; i++) {
      const result = results.find(frame => frame.toolCallId === 'call-' + i);
      assert.equal(result?.isError, i < denied.length, 'Unexpected policy outcome for mock call ' + i);
      if (i < denied.length) assert.ok(/Subagent model policy/.test(JSON.stringify(result.result)), 'Missing policy reason');
    }
    // OMP may schedule independent MCP calls in a different order.
    const byModel = (a, b) => a.arguments.target.model.localeCompare(b.arguments.target.model);
    assert.equal(calls.length, allowed.length, 'Unexpected number of forwarded delegations');
    assert.deepEqual(calls.sort(byModel), allowed.map(args => ({ name: 'delegate_task', arguments: args })).sort(byModel),
      'Only allowed requests may reach MCP, with their target and options intact');
    console.log('[PASS] OMP excluded native task, blocked four requests and forwarded only the three allowed Flash targets to mock MCP.');
  } finally {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.stdin.end();
      const force = setTimeout(() => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        if (process.platform === 'win32') {
          spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
        } else {
          try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
        }
      }, 2500);
      await stopped;
      clearTimeout(force);
    }
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
}

main().catch(err => {
  // Do not log tool arguments, tokens, stderr or model inputs on failure.
  const message = err.name === 'AssertionError' || (err.constructor === Error && !err.code)
    ? err.message.split('\n')[0] : err.code || err.name;
  console.error('[FAIL] ' + message);
  process.exitCode = 1;
});
