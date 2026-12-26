'use strict';

// Local OpenAI-compatible fixture for smoke-windows.js. Only the model is
// simulated. T3, the Pi adapter, the launcher, OMP and all tools are real.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const assert = require('node:assert/strict');
const { createControls, cardReplay } = require('./windows-controls');
const { createNative } = require('./windows-native');

const large = 'LARGE_START_' + '汉😊XYZ'.repeat(116000) + '_LARGE_END';
const renderArgs = { title: 'BridgeCard', height: 100 };
let renderCommand;
const steps = [
  ['ask', { html: '<form><label>Fruit<select name="fruit" multiple><option value="a">Apple</option></select></label>' +
    '<label>Code<input name="code" type="number" min="2" required></label>' +
    '<fieldset><legend>Storage</legend><p>Local only.</p>' +
    '<label><input type="radio" name="store" value="a">File</label>' +
    '<label><input type="radio" name="store" value="b" checked>SQLite</label></fieldset>' +
    '<fieldset><legend>Days</legend><label><input type="checkbox" name="days" value="mo">Mon</label>' +
    '<label><input type="checkbox" name="days" value="tu">Tue</label></fieldset></form>' }],
  ['bash', { command: 'pwd && echo OMPT3_LOCAL_OK' }],
  ['write', { path: 'trial.txt', content: 'Before\n' }],
  ['edit', { input: '@@:open trial.txt\n@@:find\nBefore\n@@:rep\nAfter\n' }],
  ['bash', { command: 'echo OMPT3_DENY' }],
  ['write', { path: 'deny-write.txt', content: 'Blocked\n' }],
  ['edit', { input: '@@:open deny-edit.txt\n@@:find\nOriginal\n@@:rep\nBlocked\n' }],
  ['bash', { command: '' }]
];

// Current OMP emits three-way grants. Exercise legacy binary approvals through
// the same OMP UI API. These four selections execute no commands.
const binaryExtension = [
  'import { existsSync, writeFileSync, writeSync } from "node:fs";',
  'export default function testApprovals(pi) {',
  '  pi.on("tool_result", e => {',
  '    if (e.toolName === "ask" && e.input?.html?.includes("CancelThis")) {',
  '      writeFileSync("cancel-result.json", JSON.stringify({ cancelled: e.details?.cancelled === true,',
  '        error: !!e.isError, noAnswers: !e.details?.answers }));',
  '    }',
  '  });',
  '  pi.on("before_agent_start", async (_event, ctx) => {',
  '    if (_event.prompt?.includes("OMPT3_HOLD_Q")) {',
  '      ctx.ui.setWidget("fixture-meter", ["Probe", "3/5"]);',
  '      ctx.ui.setWidget("not-selected", ["OMPT3_MUST_STAY_HIDDEN"]);',
  '    }',
  '    if (_event.prompt?.includes("OMPT3_TREE_ALPHA")) ctx.ui.setWidget("fixture-meter", undefined);',
  '    if (_event.prompt?.includes("OMPT3_CARDS_Q")) {',
  '      await (' + cardReplay.toString() + ')(writeSync);',
  '    }',
  '    if (_event.prompt?.includes("OMPT3_EXIT_TEST") && !existsSync("exit-test.txt")) {',
  '      writeFileSync("exit-test.txt", "fixture only");',
  '      process.exit(17);',
  '    }',
  '    if (existsSync("decisions.json")) return;',
  '    const all = pi.getAllTools?.().map(t => t.name) || [];',
  '    const active = pi.getActiveTools?.() || [];',
  '    const t3 = list => list.filter(n => /^mcp__t3[-_]code/.test(n));',
  '    writeFileSync("tool-check.json", JSON.stringify({',
  '      t3All: t3(all).length, t3Active: t3(active).length, hasMcp: !!process.env.T3_MCP_URL,',
  '      hasExtension: Boolean(process.env.T3_PI_MCP_EXTENSION_PATH), hasRuntime: Boolean(process.env.T3_PI_RUNTIME_MODE),',
  '      hasDelegate: t3(all).some(n => n.endsWith("delegate_task")), hasHtml: t3(all).some(n => n.endsWith("html_render"))',
  '    }));',
  '    const results = [];',
  '    for (const id of ["SAME", "SAME", "DIFFERENT", "ONCE"]) {',
  '      results.push(await ctx.ui.select("Allow tool: bash\\nCommand: echo " + id,',
  '        [id === "ONCE" ? "Approve Once" : "Approve", "Deny"]));',
  '    }',
  '    writeFileSync("decisions.json", JSON.stringify(results));',
  '  });',
  '}'
].join('\n');

async function startFixture(base, cwd, agent, onlyControls = false, native = false) {
  const controls = native ? createNative(base, cwd) : createControls();
  // OMP infers the supported tier/effort vocabulary from model identity.
  // The loop provider always points at this process on 127.0.0.1.
  const modelId = native ? 'gpt-5.4-fixture' : 'test-loop';
  const results = [];
  let sideCalls = 0;
  let loopCalls = 0;
  let retries = 0;
  let index = onlyControls ? steps.length + 1 : 0;
  let cardReady = false;
  let namedChoice = false;
  const started = Promise.withResolvers();
  let busy = false;
  let overlapped = false;
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end();
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body);
    const { messages, tools } = payload;
    const last = messages.at(-1);
    const prompt = last.role === 'user' ? JSON.stringify(last.content) : '';
    const chat = tools?.some(t => t.function?.name === 'ask');
    if (chat && prompt.includes('OMPT3_FIRST_Q')) {
      busy = true;
      started.resolve();
      await delay(2800);
      busy = false;
    }
    if (chat && prompt.includes('OMPT3_SECOND_Q') && busy) overlapped = true;
    if (chat && prompt.includes('OMPT3_RETRY_Q') && ++retries === 1) {
      return res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' })
        .end(JSON.stringify({ error: { type: 'server_error', message: 'Temporary service failure in fixture' } }));
    }
    if (chat && index === 0) {
      const names = [...new Set(JSON.stringify(messages).match(/mcp__t3[-_]code_{1,2}(?:html_render|delegate_task)/g))];
      renderArgs.path = path.join(cwd, 'card.html').replaceAll('\\', '/');
      renderCommand = (names.find(n => n.endsWith('html_render')) || 'mcp__t3-code__html_render') +
        ' --title BridgeCard --height 100 --path ' + JSON.stringify(renderArgs.path);
      steps.at(-1)[1].command = renderCommand;
    }
    if (chat && last.role === 'tool') results.push(last.content);
    if (chat && results.length >= steps.length && JSON.stringify(last.content).includes('attachmentId')) cardReady = true;
    const choice = chat && prompt.includes('OMPT3_CHOICE_Q');
    const cancel = chat && prompt.includes('OMPT3_CANCEL_Q');
    if (chat && last.role === 'tool' && last.tool_call_id === 'call_choice' && typeof last.content === 'string') {
      namedChoice = /"build"\s*:\s*"local"/.test(last.content);
    }
    const command = native ? controls.command(prompt, messages, tools, payload) : undefined;
    const step = command?.step || (cancel ? ['ask', { html: '<label>CancelThis<input name="discard"></label>' }]
      : choice ? ['ask', { html: '<fieldset><legend>Build</legend>' +
      '<label><input type="radio" name="build" value="local">Local build</label>' +
      '<label><input type="radio" name="build" value="remote">Remote build</label></fieldset>' }]
      : chat && index <= steps.length ? steps[index++] : undefined);
    // OMP may preserve the model's tool catalog on an ephemeral turn even
    // though /btw will not execute those tools.
    const override = await controls.side?.(prompt, messages) || (chat && await controls.model(prompt, messages));
    const canned = override || (prompt.includes('OMPT3_SIDE_Q') ? 'SIDE_' + ++sideCalls
      : chat && prompt.includes('OMPT3_LOOP_Q') ? 'LOOP_' + ++loopCalls
      : chat && prompt.includes('OMPT3_RETRY_Q') ? 'RETRY_OK'
      : chat && prompt.includes('OMPT3_FIRST_Q') ? 'FIRST_OK'
      : chat && prompt.includes('OMPT3_SECOND_Q') ? 'SECOND_OK'
      : chat && prompt.includes('OMPT3_CARDS_Q A\u2028B\u2029C') ? 'SEPARATORS_OK X\u2028Y\u2029Z'
      : chat && prompt.includes('OMPT3_SKILL_Q') ? 'SKILL_' + prompt.split('OMPT3_SKILL_BODY').slice(1).length
      : prompt.includes('Large response test') ? large : chat ? 'FIXTURE_OK'
      : prompt.includes('generate concise git branch names') ? '{"branch":"bridge-fixture-name"}'
      : prompt.includes('Fixture tool test') ? '{"title":"Fixture launch verified","needsRefinement":false}' : 'Test');
    const delta = step
      ? { tool_calls: [{ index: 0, id: command?.id || (cancel ? 'call_cancel' : choice ? 'call_choice' : 'call_' + index), type: 'function',
        function: { name: step[0], arguments: JSON.stringify(step[1]) } }] }
      : { content: canned };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => res.write('data: ' + JSON.stringify({
      id: 'chatcmpl-' + index, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000),
      model: modelId, choices: [{ index: 0, delta, finish_reason }]
    }) + '\n\n');
    send({ role: 'assistant' });
    send(delta);
    send({}, step ? 'tool_calls' : 'stop');
    res.end('data: [DONE]\n\n');
  });
  const extension = path.join(base, 'approval-test.ts');
  const skill = path.join(cwd, '.omp', 'skills', 'ompt3-check', 'SKILL.md');
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  fs.writeFileSync(skill, '---\nname: ompt3-check\ndescription: Local fixture skill\n---\nOMPT3_SKILL_BODY\n');
  fs.writeFileSync(extension, controls.extension || binaryExtension);
  if (onlyControls) fs.writeFileSync(path.join(cwd, 'decisions.json'), '[]');
  fs.writeFileSync(path.join(cwd, 'deny-edit.txt'), 'Original\n');
  fs.writeFileSync(path.join(cwd, 'card.html'), '<!doctype html><html><body>OMP bridge</body></html>');
  fs.mkdirSync(agent, { recursive: true });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    fs.writeFileSync(path.join(agent, 'models.yml'), [
      'providers:', '  loop:', '    baseUrl: http://127.0.0.1:' + server.address().port + '/v1',
      '    api: openai-completions', '    apiKey: unused-local-fixture',
      '    models:', '      - id: ' + modelId, '        name: Local test', '        contextWindow: 100000',
      '        reasoning: ' + native, native ? '        input: [text, image]' : '        input: [text]',
      '        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }',
      ...(native ? Array.from({ length: 35 }, (_, i) => [
        '      - id: fixture-hidden-' + i,
        '        name: Extra ' + i,
        '        contextWindow: 100000',
        '        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }'
      ]).flat() : []), ''
    ].join('\n'));
    fs.writeFileSync(path.join(agent, 'config.yml'), 'modelRoles:\n  default: loop/' + modelId + '\n' + (controls.profile || ''));
  } catch (err) {
    server.close();
    throw err;
  }
  return {
    modelId,
    extension,
    overlay: controls.overlay,
    skill,
    close: () => server.close(),
    async verify(threadId, service, port, call) {
      await answerFixture(threadId, service, port, () => cardReady, call, controls, onlyControls);
      if (onlyControls) return;
      const cancelled = JSON.parse(fs.readFileSync(path.join(cwd, 'cancel-result.json'), 'utf8'));
      assert.ok(cancelled.noAnswers && (cancelled.cancelled || cancelled.error), 'OMP received an answer after cancellation');
      const inventory = JSON.parse(fs.readFileSync(path.join(cwd, 'tool-check.json'), 'utf8'));
      assert.ok(inventory.t3Active && inventory.hasMcp && inventory.hasExtension && inventory.hasRuntime &&
        inventory.hasDelegate && inventory.hasHtml, 'Missing T3 runtime or MCP tools');
      console.log('[PASS] T3 runtime and MCP registration (' + inventory.t3Active + ' active tools)');
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cwd, 'decisions.json'), 'utf8')),
        ['Approve', 'Approve', 'Deny', 'Approve Once']);
      const answers = JSON.parse(results[0].slice(results[0].indexOf('{')));
      assert.equal(answers.fruit, 'a');
      assert.equal(answers.store, 'b');
      assert.deepEqual(answers.days, ['mo', 'tu']);
      // OMP's HTML form tool normalizes numeric answers before model delivery.
      assert.equal(Number(answers.code), 42);
      assert.match(results[1], /OMPT3_LOCAL_OK/);
      assert.ok(results[1].includes(path.basename(base)), 'Shell cwd does not match T3 test project');
      assert.equal(fs.readFileSync(path.join(cwd, 'trial.txt'), 'utf8').trim(), 'After');
      for (const result of results.slice(4, 7)) assert.match(result, /denied by user/i);
      assert.equal(fs.existsSync(path.join(cwd, 'deny-write.txt')), false);
      assert.equal(fs.readFileSync(path.join(cwd, 'deny-edit.txt'), 'utf8'), 'Original\n');
      console.log('[PASS] Form, retry, binary approvals, session key, grants and denied operations');
      const end = await call('thread', 'send', '--wait', '--json', threadId, 'Large response test');
      assert.ok(end.status === 'completed' && end.reply === large, 'T3 did not return the entire UTF-8 reply');
      console.log('[PASS] Complete large T3 reply (' + Buffer.byteLength(large) + ' bytes)');
      const check = async (message, pattern) => {
        const result = await call('thread', 'send', '--wait', '--json', threadId, message);
        assert.ok(result.status === 'completed' && pattern.test(result.reply),
          'Unexpected result for ' + message + ' (' + result.status + ')');
      };
      await check('/omp', /loop\/test-loop/);
      await check('/omp models', /loop\/test-loop/);
      await check('/omp stats', /token/);
      await check('/queue', /排队消息/);
      await check('/tree', /分叉点/);
      console.log('[PASS] OMP status, model roles, usage, queue and tree over T3');
      await check('/btw OMPT3_SIDE_Q', /^SIDE_1$/);
      await check('/btw + OMPT3_SIDE_Q', /^SIDE_2$/);
      assert.equal(sideCalls, 2);
      console.log('[PASS] OMP side question and follow-up over T3');
      await check('/plan', /Plan mode on/i);
      await check('/omp status', /计划 开/);
      await check('/plan', /Plan mode off/i);
      await check('/goal show', /No goal set/i);
      await check('/todo', /No todos/i);
      await check('/context', /Context window/i);
      await check('/loop 2 OMPT3_LOOP_Q', /LOOP_/);
      // OMP 19.8 counts *repeats* in the limit, after the initial prompt.
      assert.equal(loopCalls, 3, 'Expected initial prompt plus two repeats before settlement');
      await check('/omp status', /循环 关/);
      console.log('[PASS] Native plan on/off, goal, todos, context and bounded loop');
      await check('$ompt3-check OMPT3_SKILL_Q', /^SKILL_1$/);
      console.log('[PASS] T3 injected the project skill exactly once');
      await check('OMPT3_RETRY_Q', /^RETRY_OK$/);
      assert.equal(retries, 2);
      console.log('[PASS] One temporary model failure retried and completed');
      const waiting = await call('thread', 'send', '--wait', '--json', threadId, 'OMPT3_CHOICE_Q');
      assert.equal(waiting.status, 'waiting', 'No pending T3 named-choice prompt');
      await check('Local build', /^FIXTURE_OK$/);
      assert.ok(namedChoice, 'A named choice was treated as Other');
      console.log('[PASS] T3 CLI matched a named option to its original value');
      const first = check('OMPT3_FIRST_Q', /^FIRST_OK$/);
      await Promise.race([started.promise, first]);
      assert.ok(busy, 'First fixture turn was not running');
      await Promise.all([first, check('OMPT3_SECOND_Q', /^SECOND_OK$/)]);
      assert.equal(overlapped, false, 'T3 started a second model turn while the first was running');
      console.log('[PASS] Busy follow-up queued and both turns completed in order');
      const compact = await call('thread', 'send', '--wait', '--json', threadId, '/compact');
      assert.equal(compact.status, 'completed', 'Manual compaction did not settle');
      await check('/omp status', /loop\/test-loop/);
      console.log('[PASS] Manual compaction settled and the thread remained usable');
      const failed = await call('thread', 'send', '--wait', '--json', threadId, 'OMPT3_EXIT_TEST');
      assert.ok(fs.existsSync(path.join(cwd, 'exit-test.txt')), 'The exit fixture did not run');
      assert.equal(failed.status, 'failed', 'OMP exit did not produce a failed turn');
      await check('Recovery check', /^FIXTURE_OK$/);
      console.log('[PASS] Isolated OMP exit settled as failed and the same T3 thread recovered');
    }
  };
}

// Use the test server's own one-time pairing URL and the normal T3 v2 API.
// No desktop state, cookies or tokens are read from the user's profile.
async function answerFixture(threadId, service, port, done, call, controls, onlyControls) {
  const origin = 'http://127.0.0.1:' + port;
  const pair = service.output.match(/\/pair#token=([A-Za-z0-9._~%+-]+)/);
  if (!pair) throw new Error('No fixture pairing link');
  const session = await fetch(origin + '/api/auth/browser-session', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ credential: decodeURIComponent(pair[1]) }), redirect: 'error'
  });
  assert.ok(session.ok, 'Test pairing failed');
  const cookie = session.headers.getSetCookie().map(v => v.split(';')[0]).join('; ');
  const ticket = await fetch(origin + '/api/auth/websocket-ticket', {
    method: 'POST', headers: { Cookie: cookie, Origin: origin }, redirect: 'error'
  });
  assert.ok(ticket.ok, 'Test WebSocket ticket failed');
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws?orchestrationProtocol=2&wsTicket=' +
    encodeURIComponent((await ticket.json()).ticket));
  const replies = new Set();
  const loaded = new Set();
  let patch = false, html = false;
  let cancelled = false;
  const queue = [];
  const results = new Map();
  let next = 0;
  const send = frame => ws.send(JSON.stringify(frame));
  const rpc = (tag, payload) => {
    const id = String(++next);
    send({ _tag: 'Request', id, tag, payload, headers: [] });
    return id;
  };
  function handle(item) {
    if (!item || typeof item !== 'object') return;
    controls.observe(item, itemId => rpc('orchestration.getTurnItem', { threadId, itemId }));
    if (item.status === 'completed' && item.type === 'dynamic_tool' && item.toolName === 'mcp__t3-code__html_render') {
      const value = JSON.stringify(item.output || {});
      html ||= value.includes('htmlRender') && value.includes('attachmentId') && value.includes('BridgeCard');
    }
    if (item.status === 'completed' && item.type === 'file_change' && item.fileName?.endsWith('trial.txt')) {
      patch ||= item.diffStr?.includes('-Before') && item.diffStr?.includes('+After');
      if (!patch && !loaded.has(item.id)) {
        loaded.add(item.id);
        rpc('orchestration.getTurnItem', { threadId, itemId: item.id });
      }
    }
    if (item.type !== 'approval_request' && item.type !== 'user_input_request') {
      for (const child of Object.values(item)) handle(child);
      return;
    }
    if (item.status !== 'waiting' || item.threadId !== threadId || replies.has(item.requestId)) return;
    replies.add(item.requestId);
    const cancel = item.type === 'user_input_request' && item.title === 'CancelThis';
    if (cancel) cancelled = true;
    const response = cancel ? { decision: 'cancel' } : controls.choose(item) || answerFor(item);
    rpc('orchestration.dispatchCommand', { type: 'runtime-request.respond', commandId: randomUUID(),
      threadId, requestId: item.requestId, ...response });
  }
  try {
    ws.onmessage = e => queue.push(e.data);
    await once(ws, 'open', { signal: AbortSignal.timeout(10000) });
    rpc('orchestration.subscribeThread', { threadId });
    const pump = async (until, ms) => {
      const deadline = Date.now() + ms;
      while (!until() && Date.now() < deadline) {
        while (queue.length) {
          const frame = JSON.parse(queue.shift());
          if (frame._tag === 'Ping') send({ _tag: 'Pong' });
          if (frame._tag === 'Chunk') {
            send({ _tag: 'Ack', requestId: frame.requestId });
            handle(frame.values);
          }
          if (frame.exit?._tag === 'Success') {
            if (results.has(frame.requestId)) results.set(frame.requestId, frame.exit.value);
            handle(frame.exit.value);
          }
          assert.notEqual(frame.exit?._tag, 'Failure', 'T3 rejected a fixture request');
        }
        await delay(75);
      }
    };
    if (!onlyControls) {
      await pump(() => done() && patch && html, 60000);
      assert.ok(done(), 'Timed out waiting for the test tools');
      assert.ok(patch, 'T3 did not store the OMP file patch');
      assert.ok(html, 'T3 did not store the HTML attachment');
      assert.equal(replies.size, 15, 'Expected three binary prompts, five form steps and seven grants');
      console.log('[PASS] T3 stored the edit patch and inline HTML attachment');
    }
    const waitIdle = async () => {
      for (let i = 0; i < 18; i++) {
        const { thread } = await call('thread', 'show', '--messages', '1', '--json', threadId);
        if (!thread.activeRunId && !thread.pendingRequestCount) return;
        await delay(150);
      }
      throw new Error('Test thread did not become idle');
    };
    await waitIdle();
    const request = async (tag, payload) => {
      const id = rpc(tag, payload);
      results.set(id, undefined);
      try {
        await pump(() => results.get(id) !== undefined, 10000);
        assert.notEqual(results.get(id), undefined, 'No test response for ' + tag);
        return results.get(id);
      } finally { results.delete(id); }
    };
    await controls.verify({ threadId, call, pump, rpc, request, waitIdle });
    if (onlyControls) return;
    const pending = await call('thread', 'send', '--wait', '--json', threadId, 'OMPT3_CANCEL_Q');
    assert.equal(pending.status, 'waiting', 'Expected cancellation test to wait for input');
    await pump(() => cancelled, 12000);
    assert.ok(cancelled, 'No test form to cancel');
    await waitIdle();
    console.log('[PASS] T3 cancelled a pending OMP form and returned to idle');
  } finally {
    ws.close();
  }
}

function answerFor(item) {
  if (item.type === 'approval_request') {
    const decisions = new Map([['Command: echo SAME', 'acceptForSession'],
      ['Command: echo DIFFERENT', 'decline'], ['Command: echo ONCE', 'accept']]);
    assert.ok(item.title === 'Allow tool: bash' && decisions.has(item.prompt), 'Unexpected binary approval');
    return { decision: decisions.get(item.prompt) };
  }
  const q = item.questions[0];
  const answer = value => ({ answers: { [q.id]: value } });
  if (item.title.startsWith('Storage')) {
    assert.ok(item.title.includes('Local only.') && item.title.includes('默认选项　SQLite'), 'Missing recommendation');
    return answer('SQLite');
  }
  if (item.title.startsWith('Days')) return answer('1,2');
  if (item.title.includes('html_render')) {
    const mounted = item.title.startsWith('Allow tool: ' + renderCommand.split(' ')[0] + '\n');
    if (mounted) {
      const args = JSON.parse(item.title.split('\nArguments:\n').at(-1));
      assert.deepEqual(args, renderArgs, 'Unexpected render arguments');
      return answer('Approve');
    }
  }
  if (item.title === 'Fruit') return answer('Apple');
  if (item.title === 'Code *') return answer('1');
  if (item.title.startsWith('最小值为 2\nCode')) return answer('42');
  assert.ok(q.options.length >= 3 && q.options.some(o => o.label === 'Deny'), 'Missing grant options');
  const permitted = ['Allow tool: bash\nCommand: pwd && echo OMPT3_LOCAL_OK',
    'Allow tool: bash\nCommand: ' + renderCommand,
    'Allow tool: write\nPath: trial.txt\nContent:\nBefore', 'Allow tool: edit\nFile: trial.txt'];
  return answer(permitted.includes(item.title.trimEnd()) ? 'Approve' : 'Deny');
}

module.exports = { startFixture };
