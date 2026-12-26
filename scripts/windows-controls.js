'use strict';

const { randomUUID } = require('node:crypto');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');

// Copied into the isolated test extension only. Replay the OMP RPC shapes
// at the producer boundary without invoking task or creating any children.
async function cardReplay(write) {
  const id = 'ompt3-fixture-group';
  const emit = frame => write(1, JSON.stringify(frame) + '\n');
  // Reproduce the idle-compaction and job-delivery wire records without
  // launching jobs, modifying real model context, or touching other threads.
  emit({ type: 'auto_compaction_start', action: 'shake', reason: 'idle' });
  emit({ type: 'auto_compaction_end', action: 'shake', skipped: false, aborted: false, willRetry: false });
  for (const [customType, content] of [['async-result', '<system-notice>PRIVATE_FIXTURE_JOB</system-notice>'],
    ['fixture-update', 'VISIBLE_FIXTURE_UPDATE']]) {
    const message = { role: 'custom', customType, content, display: true, timestamp: Date.now() };
    emit({ type: 'message_start', message });
    emit({ type: 'message_end', message });
  }
  const tool = { toolCallId: id, toolName: 'task' };
  const agents = ['FixtureScout', 'FixtureVerify'];
  emit({ ...tool, type: 'tool_execution_start', args: { tasks: agents.map(agent => ({ agent, task: 'Sample' })) } });
  for (const [index, agent] of agents.entries()) {
    emit({ type: 'subagent_progress', payload: { parentToolCallId: id, progress: {
      id: agent, index, agent, status: 'running', resolvedModelIdentity: 'loop/test-loop',
      lastIntent: 'Fixture progress', toolCount: 2, completionPercent: 50
    } } });
  }
  await new Promise(resolve => setTimeout(resolve, 620));
  emit({ ...tool, type: 'tool_execution_end', isError: false,
    result: { content: [{ type: 'text', text: 'Fixture complete' }],
      details: { results: agents.map((agent, index) => ({
        id: agent, index, agent, exitCode: index, output: index ? '' : 'SCOUT_OK', tokens: 71, durationMs: 620
      })) } } });
  // A background batch can report its first terminal status before the
  // second child has even started. Exercise that order through Pi itself.
  const batch = { toolName: 'task', toolCallId: id + '-delayed' };
  const early = 'FixtureEarly', late = 'FixtureLate';
  emit({ ...batch, type: 'tool_execution_start', args: { tasks: [{ agent: early }, { agent: late }] } });
  emit({ ...batch, type: 'tool_execution_update', partialResult: { details: { progress: [{
    id: early, index: 0, agent: early, status: 'running', currentTool: 'wait',
    inflightTaskDetails: { progress: [{ id: 'nested-a', status: 'completed', toolCount: 3 },
      { id: 'nested-b', status: 'running', inflightTaskDetails: { results: [
        { id: 'nested-inner', exitCode: 0, tokens: 223, output: 'HIDDEN_FIXTURE' }
      ] } }] }
  }] } } });
  emit({ ...batch, type: 'tool_execution_end', result: { content: [{ type: 'text', text: 'Delayed batch' }],
    details: { async: { state: 'running', jobId: 'fixture-job', type: 'task' } } } });
  const child = (id, index, status) => emit({ type: 'subagent_lifecycle',
    payload: { parentToolCallId: batch.toolCallId, id, index, agent: id, status } });
  await new Promise(resolve => setTimeout(resolve, 400));
  child(early, 0, 'completed');
  child(late, 1, 'running');
  await new Promise(resolve => setTimeout(resolve, 400));
  child(late, 1, 'aborted');
  const roster = { toolName: 'task', toolCallId: id + '-roster' };
  const results = Array.from({ length: 7 }, (_, index) => ({
    id: 'FixtureNest.Child-' + index, index, agent: 'task', exitCode: 0, output: 'FINISHED',
    resolvedThinkingLevel: 'high', contextTokens: 130, requests: 2
  }));
  emit({ ...roster, type: 'tool_execution_start', args: { tasks: results.map(r => ({ name: r.id })) } });
  emit({ ...roster, type: 'tool_execution_end', result: { content: [], details: { results } } });
}

function createControls() {
  const hold = Promise.withResolvers();
  const answer = Promise.withResolvers();
  const lastMain = Promise.withResolvers();
  let ending = false, lateSide = false, pickedTopic = false;
  let picking = false, inspected = false, paged = false, held = false, removed = 0, promoted = 0, steered = 0;
  let live = false, leaked = false, cancelling = false;
  const cards = new Set();
  const notices = new Set();
  const statuses = new Set();
  return {
    async side(prompt, messages) {
      if (prompt.includes('omp:btw ')) return;
      if (prompt.includes('OMPT3_LAST_SIDE')) {
        lateSide = true;
        lastMain.resolve();
        await delay(1900);
        return 'LATE_SIDE_328';
      }
      if (prompt.includes('OMPT3_PICK_SIDE')) {
        const text = JSON.stringify(messages);
        pickedTopic = text.includes('RESTORED_OK') && !text.includes('LATE_SIDE_328');
        return pickedTopic ? 'PICK_OK' : 'PICK_FAILED';
      }
      if (prompt.includes('OMPT3_CANCEL_SIDE')) {
        cancelling = true;
        await delay(2400);
        return 'CANCELLED_FIXTURE_MUST_NOT_APPEAR';
      }
      if (prompt.includes('OMPT3_REOPEN_SIDE')) {
        return JSON.stringify(messages).includes('LIVE_SIDE_427') ? 'RESTORED_OK' : 'NO_TOPIC';
      }
      if (prompt.includes('OMPT3_LIVE_SIDE')) {
        live = true;
        await Promise.race([answer.promise, delay(8000, null, { ref: false })]);
        return 'LIVE_SIDE_427';
      }
    },
    async model(prompt, messages) {
      if (JSON.stringify(messages).includes('LIVE_SIDE_427') || prompt.includes('OMPT3_LIVE_SIDE')) leaked = true;
      if (prompt.includes('OMPT3_TREE_GAMMA')) {
        const text = JSON.stringify(messages);
        return text.includes('OMPT3_TREE_ALPHA') && !text.includes('OMPT3_TREE_BETA') ? 'GAMMA_OK' : 'PATH_ERROR';
      }
      if (prompt.includes('OMPT3_TREE_RETURN')) {
        const text = JSON.stringify(messages);
        return text.includes('OMPT3_TREE_BETA') && !text.includes('OMPT3_TREE_GAMMA') ? 'RETURN_OK' : 'PATH_ERROR';
      }
      if (prompt.includes('OMPT3_HOLD_Q')) {
        held = true;
        await Promise.race([hold.promise, delay(48000, null, { ref: false })]);
        held = false;
        return 'HOLD_OK';
      }
      if (prompt.includes('OMPT3_END_Q')) {
        ending = true;
        await Promise.race([lastMain.promise, delay(8000, null, { ref: false })]);
        return 'MAIN_END_OK';
      }
      if (prompt.includes('OMPT3_DROP_Q') || prompt.includes('OMPT3_DROP_STEER_Q')) removed++;
      if (prompt.includes('OMPT3_RAISE_Q')) promoted++;
      if (prompt.includes('OMPT3_KEEP_STEER_Q')) steered++;
    },
    observe(item) {
      if (item.type === 'compaction') {
        if (item.status === 'completed') notices.add('pruned');
        if (item.status === 'failed') notices.add('prune-failed');
      }
      if (item.type === 'system_notice') {
        const text = (item.message || '') + (item.title || '');
        if (text.includes('VISIBLE_FIXTURE_UPDATE')) notices.add('user-update');
        if (text.includes('PRIVATE_FIXTURE_JOB')) notices.add('internal-job');
      }
      if (Array.isArray(item.extensionStatuses)) {
        const active = new Map(item.extensionStatuses.map(s => [s.key, s.text]));
        assert.doesNotMatch(JSON.stringify(item.extensionStatuses), /OMPT3_/);
        for (const [name, key, expected] of [['widget', 'ompt3-widget-0', 'Probe · 3/5'],
          ['side', 'ompt3-side', 'OMP 旁问中'], ['queue', 'ompt3-queue', 'OMP 引导 0 · 追加 2']]) {
          if (active.get(key) === expected) statuses.add(name);
          else if (!active.has(key) && statuses.has(name)) statuses.add('cleared-' + name);
        }
      }
      if (item.type === 'system_notice' && (item.message || item.title || '').includes('LATE_SIDE_328')) {
        notices.add('late-answer');
      }
      if (item.type === 'subagent' && item.origin === 'provider_native' &&
          ['FixtureScout', 'FixtureVerify', 'FixtureEarly', 'FixtureLate'].includes(item.title)) {
        cards.add(item.title + ':' + item.status);
        if (item.progress?.includes('Fixture progress')) cards.add('progress');
        if (item.progress?.includes('子任务 1/2')) cards.add('nested');
        if (item.result === 'SCOUT_OK') cards.add('result');
        assert.ok(!item.childThreadId, 'Unexpected child thread');
      }
      if (held && item.type === 'system_notice') {
        const text = item.message || item.title || '';
        if (text.includes('LIVE_SIDE_427')) notices.add('side');
        if (text.includes('已请求取消本轮旁问')) notices.add('cancel');
        if (text.includes('CANCELLED_FIXTURE_MUST_NOT_APPEAR')) leaked = true;
        if (text.includes('F1 · ') && text.includes('F2 · ')) notices.add('two');
        if (text.includes('S1 · ')) notices.add('steering');
        if (text.includes('已从 OMP 队列撤回 S1')) notices.add('dropSteering');
        if (text.includes('已从 OMP 队列撤回 F1')) notices.add('withdraw');
        if (text.includes('已将 F1 提升为引导')) notices.add('promote');
        if (text.includes('F1 · ') && !text.includes('F2 · ')) notices.add('one');
        if (text.includes('活跃子智能体 0')) notices.add('agents');
        if (text.includes('loop/test-loop')) notices.add('status');
      }
    },
    choose(item) {
      if (item.type !== 'user_input_request') return;
      const q = item.questions[0];
      if (item.title.startsWith('选择要追问的 OMP 话题')) {
        const option = q.options.find(o => o.label.includes('2 轮'));
        assert.ok(option && !JSON.stringify(q).includes('OMPT3_'), 'Unexpected topic picker contents');
        return { answers: { [q.id]: option.label } };
      }
      if (item.title.startsWith('管理 OMP 待发消息')) {
        const option = q.options.find(o => o.label.startsWith('撤回 F1'));
        assert.ok(option && held, 'No pending OMP follow-up to withdraw');
        return { answers: { [q.id]: option.label } };
      }
      if (item.title.startsWith('查看 OMP 子任务详情')) {
        if (!paged) {
          const next = q.options.find(o => o.label.includes('下一页'));
          assert.ok(next, 'Missing next page in the T3 task inspector');
          paged = true;
          return { answers: { [q.id]: next.label } };
        }
        const option = q.options.find(o => o.label.includes('FixtureScout'));
        assert.ok(option, 'Completed task missing from the OMP inspector');
        inspected = true;
        return { answers: { [q.id]: option.label } };
      }
      if (!item.title.startsWith('选择继续对话的 OMP 节点')) return;
      const option = q.options.find(o => o.label.includes('@proof-one'));
      assert.ok(option, 'T3 did not render the labeled OMP node');
      picking = true;
      return { answers: { [q.id]: option.label } };
    },
    async verify({ threadId, call, pump, rpc, waitIdle }) {
      const chat = async (message, pattern) => {
        const r = await call('thread', 'send', '--wait', '--json', threadId, message);
        assert.ok(r.status === 'completed' && pattern.test(r.reply), 'Unexpected control reply for ' + message + ' (' + r.status + ')');
        return r.reply;
      };
      await chat('/omp agents', /活跃子智能体 0/);
      await chat('/queue mode steer one', /引导 0 \(one-at-a-time\)/);
      await chat('/queue mode follow all', /追加 0 \(all\)/);
      await chat('/queue mode interrupt wait', /中断 wait/);
      await chat('/queue pick', /没有可操作/);
      console.log('[PASS] T3 read back all three OMP queue modes and the active child registry');
      try {
        await call('thread', 'send', '--json', threadId, 'OMPT3_HOLD_Q');
        await pump(() => held, 9000);
        const snapshot = await call('thread', 'show', '--messages', '1', '--json', threadId);
        const targetRunId = snapshot.thread.activeRunId;
        assert.ok(held && targetRunId, 'No active T3 turn for steer checks');
        async function steer(text, expect) {
          rpc('orchestration.dispatchCommand', { type: 'message.dispatch', commandId: randomUUID(), threadId,
            messageId: randomUUID(), text, attachments: [], createdBy: 'user', creationSource: 'web',
            deliveryIntent: 'steer', dispatchMode: { type: 'steer_active', targetRunId } });
          await pump(() => expect && notices.has(expect), expect ? 4000 : 520);
          if (expect) assert.ok(notices.has(expect), 'Missing steer feedback ' + expect + ' (observed ' + [...notices].join(',') + ')');
        }
        await steer('omp:btw OMPT3_LIVE_SIDE');
        await pump(() => live, 3500);
        assert.ok(live, 'No concurrent side question. Notices ' + [...notices].join(',') + ', leaked=' + leaked);
        await steer('omp:status', 'status');
        answer.resolve();
        await pump(() => notices.has('side'), 4500);
        assert.ok(notices.has('side') && held, 'No live side answer before main model finished');
        await steer('omp:btw OMPT3_CANCEL_SIDE');
        await pump(() => cancelling, 3500);
        assert.ok(cancelling, 'No active side question to cancel');
        await steer('omp:btw cancel', 'cancel');
        await steer('omp:agents', 'agents');
        await steer('omp:queue steer OMPT3_DROP_STEER_Q');
        await steer('omp:queue', 'steering');
        await steer('omp:queue remove S1', 'dropSteering');
        await steer('omp:queue follow OMPT3_DROP_Q');
        await steer('omp:queue follow OMPT3_RAISE_Q');
        await steer('omp:queue', 'two');
        await steer('omp:queue pick', 'withdraw');
        await steer('omp:queue', 'one');
        await steer('omp:queue promote F1', 'promote');
        await steer('omp:queue steer OMPT3_KEEP_STEER_Q');
        assert.ok(held, 'A queue control interrupted the active model');
      } finally {
        answer.resolve();
        hold.resolve();
      }
      await waitIdle();
      assert.equal(leaked, false, 'Side reply leaked into the main prompt or arrived after cancel');
      await chat('/omp topics', /当前分支 1 个话题/);
      console.log('[PASS] Live side answer, concurrent status, side-only cancellation and no main-model injection');
      assert.equal(removed, 0, 'A withdrawn message reached the model');
      assert.equal(promoted, 1, 'The promoted message must reach the model once');
      assert.equal(steered, 1, 'The retained steering message must reach the model once');
      await chat('/queue', /排队消息 0/);
      console.log('[PASS] T3 live steer, OMP follow-up withdrawal and promotion during a single run');
      await chat('OMPT3_TREE_ALPHA', /FIXTURE_OK/);
      await pump(() => statuses.size === 6, 2600);
      assert.equal(statuses.size, 6, 'Incomplete T3 extension statuses: ' + [...statuses].join(','));
      console.log('[PASS] T3 displayed and cleared side, queue and explicitly selected widget statuses');
      const first = await chat('/tree label . proof-one', /已标记.*@proof-one/);
      const id = first.match(/已标记 ([a-z0-9_-]+)/i)?.[1];
      assert.ok(id, 'Missing bookmark ID');
      await chat('OMPT3_TREE_BETA', /FIXTURE_OK/);
      await chat('/tree label . proof-two', /已标记.*@proof-two/);
      const tree = await chat('/tree marks', /@proof-two/);
      assert.ok(tree.includes('@proof-one') && !tree.includes('OMPT3_TREE_'), 'Unsafe tree view');
      const pending = await call('thread', 'send', '--wait', '--json', threadId, '/tree pick');
      assert.ok(pending.status === 'waiting', 'Tree picker did not reach T3');
      await pump(() => picking, 9000);
      assert.ok(picking, 'Tree picker choice did not arrive');
      await pump(() => false, 320);
      await waitIdle();
      await chat('/tree', new RegExp('当前 ' + id));
      await chat('OMPT3_TREE_GAMMA', /GAMMA_OK/);
      await chat('/tree leaves', /分叉点 [1-9]/);
      const currentPath = await chat('/tree path', /@proof-one/);
      assert.ok(!currentPath.includes('@proof-two'), 'Sibling leaked into the current path');
      await chat('/tree back', /已切换 OMP/);
      await chat('OMPT3_TREE_RETURN', /RETURN_OK/);
      await chat('/tree go @proof-two', /已切换 OMP/);
      await chat('/tree unlabel @proof-two', /已移除/);
      const marks = await chat('/tree marks', /@proof-one/);
      assert.ok(!marks.includes('@proof-two'), 'Removed label reappeared');
      console.log('[PASS] T3 picker, bookmarks, branches and return verified against actual model context');
      await chat('OMPT3_CARDS_Q A\u2028B\u2029C', /^SEPARATORS_OK X\u2028Y\u2029Z$/);
      console.log('[PASS] T3 and OMP preserved U+2028 and U+2029 in both directions');
      await pump(() => cards.has('result') && cards.has('FixtureVerify:failed'), 4500);
      assert.ok(notices.has('pruned') && !notices.has('prune-failed'), 'T3 did not complete the in-place compaction');
      assert.ok(notices.has('user-update') && !notices.has('internal-job'), 'Unexpected job notification visibility');
      console.log('[PASS] T3 replay completed in-place compaction and showed only the user-facing custom notice');
      for (const key of ['FixtureScout:running', 'FixtureVerify:running', 'FixtureScout:completed',
        'FixtureVerify:failed', 'progress', 'result']) {
        assert.ok(cards.has(key), 'Missing native Pi card ' + key + ' (observed ' + [...cards].join(',') + ')');
      }
      console.log('[PASS] Isolated OMP event replay produced two native T3 subagent cards with distinct outcomes');
      for (const key of ['FixtureEarly:running', 'FixtureEarly:completed', 'FixtureLate:running',
        'FixtureLate:interrupted', 'nested']) {
        assert.ok(cards.has(key), 'Missing delayed Pi card ' + key + ' (observed ' + [...cards].join(',') + ')');
      }
      console.log('[PASS] T3 retained the delayed sibling, nested progress and child interruption');
      await chat('/omp agents recent', /FixtureVerify.*failed/);
      const hierarchy = await chat('/omp agents tree', /nested-inner.*223 token/);
      assert.ok(hierarchy.includes('nested-a') && !hierarchy.includes('HIDDEN_FIXTURE'), 'Bad child metadata projection');
      await chat('/omp agents show FixtureEarly', /nested-a.*3 次工具调用/);
      await chat('/omp agents history', /当前分支已存档子任务\s+0/);
      console.log('[PASS] T3 nested child tree and statistics, no false journal entries from event replay');
      const nested = await chat('/omp agents show FixtureNest.Child-3', /FixtureNest\.Child-3/);
      assert.ok(nested.includes('high') && nested.includes('130'), 'Missing nested task metrics');
      const details = await chat('/omp agents show FixtureScout', /工具调用\s+2/);
      assert.ok(details.includes('loop/test-loop') && details.includes('71') && !details.includes('SCOUT_OK'),
        'Child inspector must only render selected metadata');
      const pick = await call('thread', 'send', '--wait', '--json', threadId, '/omp agents pick');
      assert.equal(pick.status, 'waiting', 'Expected the child picker to wait for input');
      await pump(() => inspected, 9000);
      assert.ok(inspected, 'No child selected through T3');
      await pump(() => false, 320);
      await waitIdle();
      const shown = await call('thread', 'show', '--messages', '1', '--json', threadId);
      assert.ok(shown.messages.at(-1)?.text?.includes('FixtureScout'), 'T3 did not retain the selected task details');
      console.log('[PASS] T3 recent OMP tasks, nested handles, per-child metrics and interactive paging');
      const tips = async () => {
        const view = await chat('/tree leaves', /分叉点 [1-9]/);
        return Array.from(view.matchAll(/^[●│├] ([a-zA-Z0-9_-]+) .*末端/gm), row => row[1]).sort();
      };
      const before = await tips();
      assert.ok(before.length >= 2, 'Expected distinct branch tips before reconnect');
      await call('thread', 'settle', '--json', threadId);
      await chat('/tree marks', /@proof-one/);
      assert.deepEqual(await tips(), before, 'Provider startup records hid a branch after reconnect');
      const position = async () => (await chat('/tree path', /当前 .*页/)).match(/当前 ([a-zA-Z0-9_-]+)/)?.[1];
      const here = await position();
      await chat('/tree back', /已切换 OMP 上下文.*forward/);
      assert.ok(here && (await position()) !== here, 'Back did not change active context after reconnect');
      await chat('/tree forward', /已切换 OMP 上下文/);
      assert.equal(await position(), here, 'Forward did not return to the pre-back location');
      console.log('[PASS] T3 reconnect restored branch back and forward using only OMP node IDs');
      await chat('/omp agents recent', /子任务 0/);
      await chat('/btw + OMPT3_REOPEN_SIDE', /^RESTORED_OK$/);
      await chat('/omp topics', /2 轮/);
      console.log('[PASS] OMP restored the active branch side topic after T3 reconnected');
      await call('thread', 'send', '--json', threadId, 'OMPT3_END_Q');
      await pump(() => ending, 9000);
      const snapshot = await call('thread', 'show', '--messages', '1', '--json', threadId);
      const targetRunId = snapshot.thread.activeRunId;
      assert.ok(ending && targetRunId, 'No running main model for late side answer');
      rpc('orchestration.dispatchCommand', { type: 'message.dispatch', commandId: randomUUID(), threadId,
        messageId: randomUUID(), text: 'omp:btw OMPT3_LAST_SIDE', attachments: [], createdBy: 'user',
        creationSource: 'web', deliveryIntent: 'steer', dispatchMode: { type: 'steer_active', targetRunId } });
      await pump(() => notices.has('late-answer'), 8500);
      await waitIdle();
      assert.ok(lateSide && notices.has('late-answer'), 'Late side answer was lost');
      const finished = await call('thread', 'show', '--messages', '3', '--json', threadId);
      assert.ok(finished.messages.some(m => m.text === 'MAIN_END_OK'), 'Side question altered main output');
      await chat('/omp topics', /当前分支 2 个话题/);
      console.log('[PASS] Main output and delayed side notice were retained before T3 settled');
      const topicPicker = await call('thread', 'send', '--wait', '--json', threadId, '/btw +? OMPT3_PICK_SIDE');
      assert.equal(topicPicker.status, 'waiting', 'Expected topic picker to wait for selection');
      await pump(() => pickedTopic, 7000);
      await waitIdle();
      const picked = await call('thread', 'show', '--messages', '1', '--json', threadId);
      assert.ok(pickedTopic && picked.messages.at(-1)?.text === 'PICK_OK', 'Picker used wrong OMP topic');
      await chat('/omp topics', /3 轮/);
      console.log('[PASS] T3 selected an earlier side topic and received its third turn');
      console.log('[PASS] T3 preserved OMP bookmarks and branch tips and reset the task inspector on reconnect');
    }
  };
}

module.exports = { createControls, cardReplay };
