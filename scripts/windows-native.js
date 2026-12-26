'use strict';

// Exercise OMP's own registry, SQLite memory and context lifecycle through
// the installed T3 runtime. Only the OpenAI-compatible model is a fixture.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const assert = require('node:assert/strict');

function createNative(base, cwd) {
  const memory = path.join(base, 'fixture-memory');
  fs.mkdirSync(memory);
  const db = path.join(memory, 'fixture-memory.db');
  const overlay = path.join(base, 'tools.yml');
  const events = path.join(cwd, 'native.jsonl');
  const dialog = path.join(cwd, 'dialog.json');
  const loaded = new Set(), changes = new Map();
  const todoProgress = new Set();
  const capabilityCards = new Set();
  const optionsSeen = new Map();
  for (const [name, text] of [['rename-this.txt', 'Before rename'], ['discard.txt', 'Discard me'],
    ['modify.txt', 'Before update'], ['mixed.txt', 'First paragraph\nKeep the second paragraph'],
    ['probe.txt', 'OMPT3_DISCARD_EXPLORATION']]) {
    fs.writeFileSync(path.join(cwd, name), text + '\n');
  }
  fs.writeFileSync(path.join(cwd, 'sample.js'), 'const sample = double(1773);\n');
  fs.writeFileSync(overlay, 'debug:\n  enabled: false\n');
  const profile = [
    'tools:', '  commands: false', 'edit:', '  mode: apply_patch',
    'checkpoint:', '  enabled: false',
    'compaction:', '  keepRecentTokens: 128', 'mnemopi:',
    '  dbPath: ' + JSON.stringify(db.replaceAll('\\', '/')), ''
  ].join('\n');
  const extension = [
    'import { appendFileSync, writeFileSync } from "node:fs";',
    'import { createHash } from "node:crypto";',
    'export default function check(pi) {',
    '  pi.on("before_agent_start", async (e, ctx) => {',
    '    if (e.prompt.includes("OMPT3_DIALOG")) {',
    '      writeFileSync("dialog-start.json", JSON.stringify({available:typeof ctx.ui.askDialog === "function"}));',
    '      const result = await ctx.ui.askDialog?.([',
    '        {id:"db",header:"Fixture DB",question:"Storage?",recommended:1,options:[{label:"Cloud"},{label:"SQLite",description:"Local file"}]},',
    '        {id:"colors",question:"Fixture colors?",multi:true,options:[{label:"Amber"},{label:"Indigo"}]}',
    '      ]);',
    '      writeFileSync("dialog.json", JSON.stringify(result?.results?.map(({id, selectedOptions, customInput}) =>',
    '        ({id,selectedOptions,customInput})) ?? null));',
    '    }',
    '    if (e.prompt.includes("OMPT3_PIXEL") && e.images?.length === 1) {',
    '      const image = e.images[0];',
    '      writeFileSync("image.json", JSON.stringify({mime: image.mimeType, hash: createHash("sha256").update(image.data).digest("hex")}));',
    '    }',
    '  });',
    '  pi.on("tool_result", e => {',
    '    appendFileSync("native.jsonl", JSON.stringify({name:e.toolName, error:!!e.isError,',
    '      card:e.details?.server==="t3-code" && e.details?.tool==="orchestrator_capabilities",',
    '      model:e.details?.tool==="orchestrator_capabilities" && JSON.stringify(e.content||"").includes("gpt-5.4-fixture"),',
    '      mixed:!!e.details?.rejected, rewound:e.details?.rewound, requested:e.details?.requested}) + "\\n");',
    '  });',
    '}'
  ].join('\n');
  const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  let pending, counter = 0, names, context, sawImage = false, imageInfo, edited = false, capabilities;
  function records() {
    return fs.existsSync(events) ? fs.readFileSync(events, 'utf8').trim().split('\n').map(s => JSON.parse(s)) : [];
  }
  return {
    profile, overlay, extension,
    model() { return 'NATIVE_OK'; },
    command(prompt, messages, tools, payload) {
      if (!tools?.some(t => t.function?.name === 'ask')) return;
      names = tools.map(t => t.function?.name);
      capabilities = JSON.stringify(messages).match(/mcp__t3[-_]code_{1,2}orchestrator_capabilities\b/)?.[0] ||
        names.find(name => /^mcp__t3[-_]code_{1,2}orchestrator_capabilities$/.test(name)) || capabilities;
      for (const key of ['FAST', 'SLOW', 'NORMAL']) {
        if (prompt.includes('OMPT3_TIER_' + key)) optionsSeen.set(key, {
          tier: payload.service_tier, effort: payload.reasoning_effort || payload.reasoning?.effort
        });
      }
      if (prompt.includes('OMPT3_PIXEL')) {
        const blocks = messages.at(-1).content;
        const image = Array.isArray(blocks) && blocks.find(part => part.type === 'image_url');
        const match = /^data:(image\/(?:png|jpeg|webp));base64,([a-zA-Z0-9+/=]+)$/.exec(image?.image_url?.url);
        const file = path.join(cwd, 'image.json');
        imageInfo = { mime: match?.[1], normalized: fs.existsSync(file) };
        if (match && imageInfo.normalized) {
          const check = JSON.parse(fs.readFileSync(file, 'utf8'));
          sawImage = check.mime === match[1] && check.hash === createHash('sha256').update(match[2]).digest('hex');
        }
      }
      if (!pending) return;
      if (!pending.sent && prompt.includes(pending.marker)) {
        pending.sent = true;
        return pending;
      }
      if (pending.sent) {
        const last = messages.at(-1);
        if (last.role === 'tool') pending.output = last.content;
        context = JSON.stringify(messages);
        if (pending.step[0] === 'todo' && !pending.done) {
          pending.done = true;
          return { id: 'call_finish_todos', step: ['todo', { op: 'done', task: pending.step[1].items }] };
        }
        if (pending.step[0] === 'checkpoint' && !pending.exploring) {
          pending.exploring = true;
          return { id: 'call_read_fixture', step: ['read', { path: 'probe.txt' }] };
        }
        if (pending.exploring && !pending.rewinding) {
          pending.rewinding = true;
          pending.sawProbe = context.includes('OMPT3_DISCARD_EXPLORATION');
          return { id: 'call_rewind_fixture', step: ['rewind', { report: 'OMPT3_KEEP_REPORT' }] };
        }
        pending.followed = true;
      }
    },
    observe(item, load) {
      if (item.type === 'dynamic_tool' && item.status === 'completed' &&
          item.toolName === 'mcp__t3-code__orchestrator_capabilities') {
        assert.ok(!JSON.stringify(item.output ?? null).includes('gpt-5.4-fixture'), 'Tool card repeated the MCP response');
        capabilityCards.add(item.id);
      }
      if (item.type === 'system_notice') {
        const message = item.message || item.title || '';
        const progress = message.match(/OMP 待办\s+已完成 (\d+\/\d+)/);
        if (progress) {
          assert.ok(!message.includes('Fixture step'), 'Unexpected task content in progress');
          todoProgress.add(progress[1]);
        }
      }
      if (item.status !== 'completed' || item.type !== 'file_change' || !item.fileName) return;
      const name = path.basename(item.fileName);
      if (item.diffStr) changes.set(name, item.diffStr);
      else if (!loaded.has(item.id)) {
        loaded.add(item.id);
        load(item.id);
      }
    },
    choose(item) {
      const q = item.questions?.[0];
      if (q && item.title.startsWith('编辑 OMP 待办')) {
        assert.ok(q.initialAnswer?.includes('Fixture step A') && q.initialAnswer.includes('Fixture step B'),
          'Expected both previous tasks in the editor');
        return { answers: { [q.id]: q.initialAnswer.trimEnd() + '\n- [x] Fixture step C' } };
      }
      if (q && item.title.startsWith('确认替换当前分支的 OMP 待办')) {
        assert.match(item.title, /2\/2[\s\S]*3\/3/);
        assert.equal(q.options[0].label, '取消');
        edited = true;
        return { answers: { [q.id]: '保存当前分支的待办' } };
      }
      if (q && item.title.startsWith('Fixture DB')) {
        assert.match(item.title, /Storage\?[\s\S]*Local file[\s\S]*推荐选项　SQLite/);
        assert.equal(q.options[0].label, 'SQLite');
        return { answers: { [q.id]: 'SQLite' } };
      }
      if (q && item.title.startsWith('Fixture colors?')) {
        return { answers: { [q.id]: item.title.includes('确认') || /\d\. Indigo/.test(item.title) ? '2,3' : 'Teal' } };
      }
      let name = pending?.rewinding ? 'rewind' : pending?.exploring ? 'read' : pending?.step[0];
      if (name === 'bash' && capabilities && pending.step[1].command === capabilities) {
        const requested = item.title.split('\n')[0];
        if (/^Allow tool: mcp__t3[-_]code_{1,2}orchestrator_capabilities$/.test(requested)) name = requested.slice(12);
        else assert.equal(item.title.trimEnd(), 'Allow tool: bash\nCommand: ' + capabilities);
      }
      if (name === 'bash' && pending.step[1].command === 'recall --query "cobalt lantern"') {
        if (item.title.startsWith('Allow tool: recall\n')) name = 'recall';
        else assert.equal(item.title.trimEnd(), 'Allow tool: bash\nCommand: ' + pending.step[1].command);
      }
      if (name === 'ask' && q && !item.title.startsWith('Allow tool:')) {
        const answer = value => ({ answers: { [q.id]: value } });
        const click = label => {
          assert.ok(q.options.some(o => o.label === label), 'Missing choice on test card');
          return answer(label);
        };
        if (item.title.startsWith('Batch')) {
          const index = pending.clicked || 0;
          pending.clicked = index + 1;
          return click(['☐ 1. Label1', '下一页 →', '☐ 9. Label9', '确认选择'][index]);
        }
        if (item.title === 'When *') return answer('2025-02-29');
        if (item.title.startsWith('请输入有效日期')) return answer('2024-02-29');
        if (item.title === 'Notes') {
          assert.equal(q.initialAnswer, 'Draft', 'T3 did not prefill editor');
          return answer('One\nTwo');
        }
        if (item.title.startsWith('Go ahead')) return click('Keep');
        if (item.title.startsWith('Reject this')) return click('Drop');
        if (item.title.startsWith('Skip this')) return click('跳过');
        assert.fail('Unknown form card');
      }
      assert.ok(name && item.title?.split('\n')[0] === 'Allow tool: ' + name, 'Unexpected approval in native test');
      if (item.type === 'approval_request') return { decision: 'accept' };
      assert.ok(q?.options.some(o => o.label === 'Approve'), 'Missing single-use approval for ' + name);
      return { answers: { [q.id]: 'Approve' } };
    },
    async verify({ threadId, call, pump, rpc, request, waitIdle }) {
      const chat = async (text, match) => {
        const r = await call('thread', 'send', '--wait', '--json', threadId, text);
        assert.ok(r.status === 'completed' && match.test(r.reply), 'Unexpected reply for ' + text + ' (' + r.status + ')');
        return r.reply;
      };
      const run = async (name, params, expected, mixed = false) => {
        assert.ok(names.includes(name), 'Missing active tool ' + name);
        const count = records().length;
        pending = { step: [name, params], marker: 'OMPT3_NATIVE_' + ++counter + '_Q', id: 'call_fixture_' + counter };
        await call('thread', 'send', '--json', threadId, pending.marker);
        // OMP can background bash before the mounted MCP tool prompts for
        // approval. Keep receiving T3 requests through the actual result.
        const mounted = name === 'bash' && capabilities && params.command === capabilities;
        await pump(() => pending.followed && (!mounted || capabilityCards.size > 0), 20000);
        await waitIdle();
        const observed = records().slice(count);
        assert.ok(pending.sent && observed.some(r => r.name === name && r.error === mixed && r.mixed === mixed),
          'Unexpected native ' + name + ' event (' + observed.map(r => r.name + '/' + r.error + '/' + r.mixed).join(',') + ')');
        assert.ok(pending.followed && (!expected || expected.test(pending.output)), 'Bad result from ' + name);
        if (name === 'checkpoint') assert.ok(pending.sawProbe, 'Exploration did not reach model before rewind');
        const result = pending.output;
        pending = null;
        return result;
      };
      const tools = await chat('/omp tools', /OMP 工具.*活跃/);
      await chat('/omp memory', /retain \[直接\].*recall \[直接\]/);
      await chat('/omp config', /标准版[\s\S]*上下文 .*100000 token/);
      for (const tool of ['checkpoint', 'rewind', 'context_notes', 'new_context', 'learn', 'manage_skill', 'ast_grep',
        'memory_edit', 'retain', 'recall', 'reflect']) {
        assert.ok(tools.includes(tool) && names.includes(tool), 'Missing configured tool ' + tool);
      }
      assert.ok(!names.includes('debug') && !names.includes('task') && !/\btask\b/.test(tools), 'Unexpected task/debug tool');
      console.log('[PASS] Named profile, standard edition, second overlay, inventory and task suppression');
      const config = await request('server.getConfig', {});
      const instance = config.providers?.find?.(p => p.instanceId === 'omp-test' || p.id === 'omp-test');
      assert.ok(instance, 'Isolated Pi instance not found in T3 catalog');
      const advisory = instance.versionAdvisory;
      assert.ok(instance.version === require('../src/cli').shimVersionInfo().piBase &&
        advisory?.latestVersion === null && advisory.canUpdate === false && advisory.updateCommand === null,
        'T3 treated the local Windows bridge as an updatable Pi distribution');
      console.log('[PASS] T3 kept the bridge version without a Pi update source or update command');
      const providerModels = JSON.stringify(instance.models || []);
      assert.ok(providerModels.includes('gpt-5.4-fixture') && !providerModels.includes('fixture-hidden-'),
        'Unexpected provider model visibility in T3');
      const first = await chat('/omp models loop/', /第 1\/2 页/);
      const second = await chat('/omp models --page 2 loop/', /第 2\/2 页/);
      assert.ok([first, second].some(text => /Local test.*loop\/gpt-5\.4-fixture/.test(text)),
        'Missing native display name or model ID from the T3 command result');
      const matches = value => value.match(/loop\/fixture-hidden-\d+/g) || [];
      assert.equal(new Set([...matches(first), ...matches(second)]).size, 35, 'OMP catalog was lost or reordered across pages');
      await chat('/omp status', /loop\/gpt-5\.4-fixture/);
      console.log('[PASS] T3 picker excluded 35 local models while paged OMP search retained the whole catalog');
      await call('thread', 'send', '--json', threadId, 'OMPT3_DIALOG');
      await pump(() => fs.existsSync(dialog), 15000);
      const started = path.join(cwd, 'dialog-start.json');
      assert.ok(fs.existsSync(started), 'Dialog test marker did not reach the extension');
      assert.ok(JSON.parse(fs.readFileSync(started, 'utf8')).available, 'OMP extension did not receive askDialog capability');
      assert.ok(fs.existsSync(dialog), 'OMP extension did not receive a complete dialog response');
      await waitIdle();
      const answers = JSON.parse(fs.readFileSync(dialog, 'utf8'));
      const summary = answers?.map(a => [a.id === 'db', a.id === 'colors', a.selectedOptions?.length,
        a.selectedOptions?.includes('SQLite'), a.selectedOptions?.includes('Indigo'),
        typeof a.customInput, a.customInput === 'Teal']) || 'missing';
      assert.deepEqual(answers, [
        { id: 'db', selectedOptions: ['SQLite'] }, { id: 'colors', selectedOptions: ['Indigo'], customInput: 'Teal' }
      ], 'Extension answers differ ' + JSON.stringify(summary));
      console.log('[PASS] Native OMP extension askDialog received recommended, multi-select and custom answers through T3');
      await chat('/advisor status', /advisor/i);
      await chat('/effort high', /high/i);
      await chat('/fast on', /Fast mode enabled/i);
      await chat('/omp config', /快速 开.*生效 开/);
      await chat('OMPT3_TIER_FAST', /NATIVE_OK/);
      await chat('/fast off', /Fast mode disabled/i);
      await chat('/slow on', /Slow mode on/i);
      await chat('/omp config', /慢速 开/);
      await chat('OMPT3_TIER_SLOW', /NATIVE_OK/);
      await chat('/slow off', /Slow mode off/i);
      await chat('/effort low', /low/i);
      await chat('OMPT3_TIER_NORMAL', /NATIVE_OK/);
      const fast = optionsSeen.get('FAST'), slow = optionsSeen.get('SLOW'), normal = optionsSeen.get('NORMAL');
      assert.ok(fast?.tier === 'priority' && slow?.tier === 'flex' && (!normal?.tier || normal.tier === 'default') &&
        fast.effort === 'high' && normal?.effort === 'low', 'Unexpected fixture request modes ' + JSON.stringify([...optionsSeen]));
      console.log('[PASS] Advisor status and actual priority/flex/default tiers, high/low effort on loopback');
      await chat('/skillful status', /Skill listing: (?:on|off)/i);
      await chat('/jobs', /No background jobs running/);
      await chat('/extended-context on', /Extended context (?:enabled|is on)/i);
      await chat('/omp config', /扩展 开/);
      await chat('/extended-context off', /Extended context (?:disabled|is off)/i);
      await chat('/omp config', /扩展 关/);
      await chat('/extended-context status', /Extended context is off/i);
      console.log('[PASS] Skill listing, background job status and extended-context switches in test profile');
      await run('todo', { op: 'init', items: ['Fixture step A', 'Fixture step B'] });
      await pump(() => todoProgress.has('2/2'), 3000);
      assert.ok(todoProgress.has('0/2') && todoProgress.has('2/2'), 'No T3 todo notices (' + [...todoProgress].join(',') + ')');
      await chat('/omp todo', /已完成 2\/2/);
      console.log('[PASS] T3 showed live OMP todo counts and read back both completions');
      await call('thread', 'send', '--json', threadId, '/omp todo edit');
      await pump(() => edited, 8500);
      assert.ok(edited, 'No todo confirmation card in T3');
      await waitIdle();
      await chat('/omp todo', /已完成 3\/3/);
      await chat('/todo copy', /Fixture step C/);
      console.log('[PASS] T3 edited and confirmed a checklist, then OMP read back the third task');
      const messageId = randomUUID();
      const { attachments } = await request('assets.persistChatAttachments', {
        threadId, messageId, attachments: [{ type: 'image', name: 'fixture.png', mimeType: 'image/png',
          sizeBytes: Buffer.from(pixel, 'base64').length, dataUrl: 'data:image/png;base64,' + pixel }]
      });
      assert.equal(attachments?.length, 1, 'T3 did not persist the image in its isolated workspace');
      rpc('orchestration.dispatchCommand', { type: 'message.dispatch', commandId: randomUUID(), threadId,
        messageId, text: 'OMPT3_PIXEL', attachments, createdBy: 'user', creationSource: 'web',
        dispatchMode: { type: 'start_immediately' } });
      await pump(() => imageInfo, 12000);
      await waitIdle();
      assert.ok(sawImage, 'Image shape ' + JSON.stringify(imageInfo));
      console.log('[PASS] T3 attachment reached model with the exact normalized OMP bytes (' + imageInfo.mime + ')');
      const options = Array.from({length: 9}, (_, i) => '<option value="v' + (i+1) + '">Label' + (i+1) + '</option>').join('');
      const form = await run('ask', { html: '<form><label>Batch<select name="batch" multiple>' + options +
        '</select></label><label>When<input name="when" type="date" required></label>' +
        '<label>Notes<textarea name="notes">Draft</textarea></label></form>' });
      const values = JSON.parse(form.slice(form.indexOf('{')));
      assert.deepEqual(values, { batch: ['v1', 'v9'], when: '2024-02-29', notes: 'One\nTwo' });
      console.log('[PASS] T3 clickable multi-select with paging, date retry and prefilled multiline editor');
      const cards = await run('ask', { html: '<form><booldeck yes="Keep" no="Drop">' +
        '<card name="accept"><p>Go ahead</p></card><card name="decline"><p>Reject this</p></card>' +
        '<card name="skip"><p>Skip this</p></card></booldeck></form>' });
      assert.deepEqual(JSON.parse(cards.slice(cards.indexOf('{'))), { accept: true, decline: false });
      console.log('[PASS] Native OMP booldeck preserves both booleans and omits skipped cards');
      await run('ast_grep', { pat: 'double($X)', path: 'sample.js' }, /1773/);
      console.log('[PASS] OMP AST search through T3');
      const query = 'cobalt lantern';
      await run('retain', { items: [{ content: 'The cobalt lantern fixture uses amber glass.' }] }, /1 memory stored/);
      assert.ok(fs.readdirSync(memory, { recursive: true }).some(n => n.endsWith('.db')), 'Missing project memory under scratch root');
      const recalled = await run('recall', { query }, /amber glass/);
      await run('reflect', { query }, /amber glass/);
      console.log('[PASS] Isolated Mnemopi store, recall and reflection');
      const id = recalled.match(/(?:memory:\/\/|id[=: ]+)([a-zA-Z0-9_-]+)/i)?.[1];
      assert.ok(id, 'No memory ID returned for editing');
      await run('memory_edit', { op: 'update', id, content: 'The cobalt lantern fixture uses indigo glass.' }, /updated/i);
      await run('recall', { query }, /indigo glass/);
      await run('learn', { memory: 'The ochre sandbox lesson is to count nine marbles.' }, /Lesson stored/);
      await run('recall', { query: 'ochre sandbox' }, /nine marbles/);
      console.log('[PASS] Mnemopi edit, Auto-Learn and retrieval of changed facts');
      const skill = { name: 'fixture-native-check', description: 'Isolated fixture only', body: 'Use six blue marbles.' };
      await run('manage_skill', { ...skill, action: 'create' }, /Created managed skill/);
      await run('manage_skill', { ...skill, action: 'update', body: 'Use seven blue marbles.' }, /Updated managed skill/);
      await run('manage_skill', { action: 'delete', name: skill.name }, /Deleted managed skill/);
      console.log('[PASS] OMP managed skill create, update and remove in fixture profile');
      await run('checkpoint', { goal: 'Test a scoped observation.' });
      assert.ok(records().some(r => r.rewound) && context.includes('OMPT3_KEEP_REPORT') &&
        !context.includes('OMPT3_DISCARD_EXPLORATION'), 'Rewind did not retain just the report');
      console.log('[PASS] Checkpoint, exploration and rewind with replacement report');
      await run('context_notes', { text: 'OMPT3_KEEP_NOTES' }, /Context notes saved/);
      await run('context_notes', {}, /OMPT3_KEEP_NOTES/);
      await run('new_context', {});
      assert.ok(records().some(r => r.requested) && context.includes('OMPT3_KEEP_NOTES') &&
        context.includes('history://current/full') && !context.includes('OMPT3_NATIVE_1_Q'),
      'Fresh context must retain the notebook and raw history link and drop distant model input');
      await run('context_notes', {}, /OMPT3_KEEP_NOTES/);
      await chat('/omp status', /loop\/gpt-5\.4-fixture/);
      await chat('/omp todo', /已完成 3\/3/);
      console.log('[PASS] Context notes survive new_context and T3 remains usable');
      await run('edit', { input: [
        '*** Begin Patch', '*** Add File: new-file.txt', '+New file',
        '*** Update File: rename-this.txt', '*** Move to: renamed.txt', '@@', '-Before rename', '+After rename',
        '*** Update File: modify.txt', '@@', '-Before update', '+After update',
        '*** Delete File: discard.txt', '*** End Patch', ''
      ].join('\n') });
      await pump(() => changes.size >= 4, 4000);
      for (const [name, pattern] of [['new-file.txt', /\/dev\/null[\s\S]*\+New file/],
        ['renamed.txt', /rename from rename-this\.txt[\s\S]*rename to renamed\.txt[\s\S]*\+After rename/],
        ['modify.txt', /-Before update[\s\S]*\+After update/], ['discard.txt', /\/dev\/null[\s\S]*-Discard me/]]) {
        assert.ok(pattern.test(changes.get(name)), 'Missing T3 patch for ' + name);
      }
      assert.equal(fs.existsSync(path.join(cwd, 'rename-this.txt')), false);
      assert.equal(fs.existsSync(path.join(cwd, 'discard.txt')), false);
      assert.equal(fs.readFileSync(path.join(cwd, 'renamed.txt'), 'utf8').trim(), 'After rename');
      console.log('[PASS] T3 stored four separate diffs for one OMP add, move, update and delete');
      // T3 watches the disposable settings file. Change only the preset.
      // Leave this idle thread open so the test exercises automatic reload.
      const switchEdition = async (edition, label) => {
        const file = path.join(base, 't3', 'userdata', 'settings.json');
        assert.equal(fs.realpathSync(file), file);
        const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
        const provider = settings.providerInstances['omp-test'];
        const getEdition = s => s.providerInstances['omp-test'].environment?.find(e => e.name === 'OMPT3_EDITION')?.value;
        if (edition === 'lite') {
          assert.equal(getEdition(settings), undefined);
          provider.environment = [{ name: 'OMPT3_EDITION', value: edition, sensitive: false }];
        } else {
          assert.equal(getEdition(settings), 'lite');
          delete provider.environment;
        }
        fs.writeFileSync(file, JSON.stringify(settings));
        const deadline = Date.now() + 30000;
        for (;;) {
          const current = await request('server.getConfig', {});
          if (getEdition(current.settings) === edition &&
              current.providers.some(p => p.instanceId === 'omp-test' && p.status === 'ready')) break;
          assert.ok(Date.now() < deadline, 'T3 failed to refresh ' + (edition || 'default'));
          await delay(200);
        }
        await chat('/omp config', label);
        await chat('/omp status', /loop\/gpt-5\.4-fixture/);
      };
      await switchEdition('lite', /精简版/);
      const liteTools = await chat('/omp tools', /checkpoint \[未启用\]/);
      assert.doesNotMatch(liteTools, /\btask\b/);
      await switchEdition(undefined, /标准版/);
      await chat('/omp memory', /checkpoint \[直接\]/);
      await run('context_notes', {}, /OMPT3_KEEP_NOTES/);
      console.log('[PASS] Adding and removing OMPT3_EDITION=lite restored default Standard with the same model and notes');

      // Reach the same project bank via the shell mount after a reload.
      await call('thread', 'settle', '--json', threadId);
      fs.appendFileSync(overlay, 'tools:\n  commands: true\nedit:\n  mode: sloppy\n');
      await chat('/omp memory', /recall \[命令\]/);
      await chat('/omp todo', /已完成 3\/3/);
      await chat('/todo copy', /Fixture step C/);
      console.log('[PASS] OMP kept the edited checklist across context rollover and a T3 provider reload');
      await run('bash', { command: 'recall --query "cobalt lantern"' }, /indigo glass/);
      assert.ok(!names.includes('recall') && !names.includes('task'), 'Unexpected direct tools after reconfiguration');
      await run('context_notes', {}, /OMPT3_KEEP_NOTES/);
      console.log('[PASS] Shell-mounted recall found the edited project memory, and notes survived provider reload');
      await run('edit', { input: [
        '@@:open mixed.txt', '@@:find', 'First paragraph', '@@:rep', 'Revised paragraph',
        '@@:find', 'This fragment does not exist anywhere', '@@:rep', 'Do not apply', ''
      ].join('\n') }, undefined, true);
      await pump(() => changes.has('mixed.txt'), 5000);
      assert.equal(fs.readFileSync(path.join(cwd, 'mixed.txt'), 'utf8').trim(), 'Revised paragraph\nKeep the second paragraph');
      assert.match(changes.get('mixed.txt'), /-First paragraph[\s\S]*\+Revised paragraph/);
      assert.doesNotMatch(changes.get('mixed.txt'), /Do not apply/);
      console.log('[PASS] T3 captured only the landed part of an OMP edit that also reported a rejection');
      assert.ok(capabilities, 'No T3 read-only capability tool available');
      await run('bash', { command: capabilities });
      assert.ok(records().some(r => r.card && !r.error && r.model), 'Capability query did not return the fixture model');
      assert.equal(capabilityCards.size, 1, 'Expected one T3 tool card in addition to the mounted command');
      const stored = await request('orchestration.getTurnItem', { threadId, itemId: [...capabilityCards][0] });
      assert.ok(JSON.stringify(stored).includes('mcp__t3-code__orchestrator_capabilities'), 'Missing stored T3 card');
      assert.ok(!JSON.stringify(stored).includes('gpt-5.4-fixture'), 'Stored T3 card copied the MCP response');
      console.log('[PASS] T3 recorded one tool card for the mounted read-only MCP command without duplicating its data');
    }
  };
}

module.exports = { createNative };
