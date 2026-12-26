'use strict';

const { createHash } = require('node:crypto');
const { agentKey, nestedRows, journalAgents } = require('./agent_tree');

// A control yields one OMP command or one Pi choice at a time. Only the
// projected metadata survives a round trip to the UI. Never include a
// transcript, system prompt, queue text or editorText in a rendered reply.
const clean = (value, length = 80) => typeof value === 'string'
  ? value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069`]/g, ' ').trim().slice(0, length) : '';
const key = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);
const pageSize = 10;
const choose = (title, options) => ({ type: 'select', title, options: [...options, '取消'] });
function* pick(title, options, page = 1) {
  const pages = Math.ceil(options.length / pageSize);
  while (page >= 1 && page <= pages) {
    const rows = options.slice((page - 1) * pageSize, page * pageSize);
    const buttons = [...rows];
    if (page > 1) buttons.push('← 上一页');
    if (page < pages) buttons.push('下一页 →');
    const answer = yield choose(title + (pages > 1 ? '  ' + page + '/' + pages : ''), buttons);
    if (answer === '← 上一页') page--;
    else if (answer === '下一页 →') page++;
    else return rows.includes(answer) ? answer : undefined;
  }
}
const cancelled = '操作已取消。';
const treeHelp = [
  '/tree [页码]   /tree path [页码]   /tree leaves [页码]   /tree marks [页码]',
  '/tree pick [页码]  选择本会话的续聊节点',
  '/tree go <节点 ID 或 @标签>   /tree back  返回    /tree forward  前进',
  '/tree label <节点 ID 或 .> <标签>   /tree unlabel <节点 ID 或 @标签>',
  '点号表示当前位置。切换只影响 OMP 后续上下文，T3 已显示的记录会保留。'
].join('\n');
const queueHelp = [
  '/queue   /queue pick   /queue remove S1   /queue promote F1',
  '/queue mode steer all|one   /queue mode follow all|one',
  '/queue mode interrupt immediate|wait',
  '运行中请使用 T3 即时引导，将 /queue 换成 omp:queue，例如',
  'omp:queue steer <文字>   omp:queue follow <文字>   omp:queue pick',
  'T3 自身排队的消息尚未到达 OMP。引导和追加只接受普通消息。'
].join('\n');
const agentsHelp = [
  '/omp agents [recent | tree | pick | show <ID> | history [页码]]',
  '运行中用 omp:agents steer <ID> <文字> 或 omp:agents stop <ID>'
].join('\n');

function projectTree(data) {
  if (!Array.isArray(data?.tree)) return null;
  const nodes = new Map();
  const stack = data.tree.map(node => ({ node, depth: 1, parent: null })).reverse();
  let forks = 0, leaves = 0;
  while (stack.length) {
    const { node, depth, parent } = stack.pop();
    const entry = node?.entry;
    if (!key(entry?.id) || nodes.has(entry.id)) return null;
    const children = Array.isArray(node.children) ? node.children : [];
    if (children.length > 1) forks++;
    if (!children.length) leaves++;
    const role = entry.message?.role;
    // A user node opens an editor in OMP. Pi has no way to restore the
    // returned draft. Never cut a tool call away from its results either.
    const canGo = (entry.type === 'message' && role === 'assistant' &&
      !['toolUse', 'tool_call', 'toolCalls'].includes(entry.message?.stopReason) &&
      !entry.message?.content?.some?.(part => part?.type === 'toolCall')) ||
      ['compaction', 'branch_summary', 'label'].includes(entry.type);
    // Provider restarts append model/settings records after the last
    // answer. Collapse such records on the navigation graph only. Keep
    // the real parent/leaf for stale checks and the raw OMP statistics.
    const navigationParent = parent?.canGo ? parent : parent?.navigationParent;
    if (canGo && navigationParent) navigationParent.branches++;
    const summary = {
      id: entry.id, depth, parent, canGo, navigationParent, branches: 0, label: clean(node.label),
      kind: ({ user: '提问', assistant: '回答', toolResult: '工具结果' })[role] ||
        ({ label: '标记', compaction: '压缩', branch_summary: '分支摘要' })[entry.type] || '记录',
      time: typeof entry.timestamp === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(entry.timestamp)
        ? entry.timestamp.slice(5, 16).replace('T', ' ') : ''
    };
    nodes.set(summary.id, summary);
    for (let i = children.length - 1; i >= 0; i--) stack.push({ node: children[i], depth: depth + 1, parent: summary });
  }
  const current = nodes.get(data.leafId);
  let anchor;
  for (let p = current; p; p = p.parent) {
    p.active = true;
    if (!anchor && p.canGo) anchor = p;
  }
  const title = 'OMP 会话树  条目 ' + nodes.size + '  ·  分叉点 ' + forks + '  ·  末端 ' + leaves +
    '  ·  当前深度 ' + (current?.depth || 0);
  return { nodes, current, anchor, title };
}

// OMP stores side questions beside the session journal. After reconnect or
// navigation, resolve only completed topics on the active branch. Do not
// retain answers, prompts, images or any tree message in the chooser.
function* topicCommand(question, ref) {
  const tree = projectTree(yield { type: 'get_tree' });
  if (!tree) return '未取得有效的 OMP 会话树。';
  const history = yield { type: 'get_btw_history' };
  const topics = [];
  for (const record of Array.isArray(history?.records) ? history.records : []) {
    if (!key(record?.id) || record.leafId !== null && !tree.nodes.get(record.leafId)?.active) continue;
    const turns = Array.isArray(record.followUps) ? record.followUps : [];
    const latest = turns.at(-1) || record;
    if (latest.status !== 'complete' || !Number.isSafeInteger(latest.updatedAt) ||
        latest.updatedAt < 0 || latest.updatedAt > 8640000000000000) continue;
    topics.push({ id: record.id, time: latest.updatedAt, count: turns.length + 1 });
  }
  topics.sort((a, b) => b.time - a.time);
  if (!topics.length) return '当前分支没有已完成的旁问。请使用 /btw <问题>。';
  const label = t => t.id + '  ·  ' + new Date(t.time).toISOString().slice(0, 16).replace('T', ' ') + ' UTC  ·  ' + t.count + ' 轮';
  if (!question) {
    return ['OMP 旁问  当前分支 ' + topics.length + ' 个话题，按最后回答时间排序',
      ...topics.slice(0, 20).map(label), '/btw + <问题>  追问最近话题    /btw +<ID> <问题>  追问指定话题',
      '/btw +? <问题>  从全部话题中选择'].join('\n');
  }
  let target = !ref ? topics[0] : topics.find(t => t.id === ref);
  if (ref === '?') {
    const selected = yield* pick('选择要追问的 OMP 话题', topics.map(label));
    if (!selected) return cancelled;
    target = topics.find(t => label(t) === selected);
    const fresh = projectTree(yield { type: 'get_tree' });
    if (!fresh || fresh.current?.id !== tree.current?.id) return '会话已变化，请重新选择。';
  }
  if (!target) return '当前分支没有对应的已完成旁问。请用 /omp topics 查看。';
  yield { type: 'btw', question, recordId: target.id, inject: false };
}

function resolveNode(tree, ref) {
  if (ref === '.') return tree.anchor;
  if (tree.nodes.has(ref)) return tree.nodes.get(ref);
  if (!ref.startsWith('@') || ref.length < 2) return;
  const matches = [...tree.nodes.values()].filter(n => n.label === ref.slice(1));
  if (matches.length === 1) return matches[0];
}

function describe(node, tree) {
  const mark = node === tree.anchor ? '●' : node.active ? '│' : '├';
  const parent = node.navigationParent;
  return [mark, node.id, node.kind, node.label && '@' + node.label, node.time,
    parent && '← ' + parent.id, node.branches > 1 && '分叉×' + node.branches,
    !node.branches && '末端'].filter(Boolean).join(' ');
}

function* treeCommand(args, state) {
  const view = /^(?:(marks|leaves|path|pick)(?:\s+|$))?([1-9]\d{0,5})?$/.exec(args);
  const label = /^label\s+(\S+)\s+([^\s@]{1,48})$/u.exec(args);
  const action = /^(go|unlabel)\s+(\S+)$/.exec(args);
  const back = args === 'back', forward = args === 'forward';
  if (!view && !action && !label && !back && !forward) return treeHelp;
  let ref = label?.[1] || action?.[2];
  if (back || forward) {
    if (state.navigation && !state.navFile) state.navigation.attach(state, yield { type: 'get_state' });
    ref = (back ? state.locations : state.forward).at(-1);
    if (!ref) return '当前会话没有可' + (back ? '返回' : '前进') + '的跳转位置。';
  }
  let tree = projectTree(yield { type: 'get_tree' });
  if (!tree) return '未取得有效的 OMP 会话树。';
  if (view) {
    const [, section, page = '1'] = view;
    const rows = [];
    for (const node of tree.nodes.values()) {
      if (!node.canGo) continue;
      if (section === 'marks' && !node.label || section === 'leaves' && node.branches ||
          section === 'path' && !node.active) continue;
      rows.push(node);
    }
    const pages = Math.max(1, Math.ceil(rows.length / pageSize));
    if (+page > pages) return '当前共 ' + pages + ' 页。';
    rows.reverse();
    if (section !== 'pick') {
      const lines = rows.slice((+page - 1) * pageSize, +page * pageSize).map(node => describe(node, tree));
      const head = tree.title + '\n当前 ' + (tree.anchor?.id || '无续聊节点') +
        (tree.anchor && tree.anchor !== tree.current ? '（最近可续聊处）' : '') + '  ·  ' + page + '/' + pages + ' 页';
      return [head, ...lines, '● 当前  │ 当前路径  ├ 其他分支  ← 上一个续聊节点（时间为 UTC）',
        '/tree pick 选择节点，/tree help 查看标签和返回命令'].join('\n');
    }
    if (!rows.length) return '尚无可切换的续聊节点。';
    const lines = rows.map(node => describe(node, tree));
    const selection = yield* pick('选择继续对话的 OMP 节点（只切换上下文，保留 T3 记录）', lines, +page);
    ref = rows[lines.indexOf(selection)]?.id;
    if (!ref) return cancelled;
    const fresh = projectTree(yield { type: 'get_tree' });
    if (!fresh || fresh.current?.id !== tree.current?.id) return '会话已变化，请重新选择。';
    tree = fresh;
  }
  const target = resolveNode(tree, ref);
  if (!target?.canGo) return '未找到唯一可用节点。请用 /tree 查看续聊节点的完整 ID。';
  const s = yield { type: 'get_state' };
  if (!s || s.isStreaming || s.isCompacting || s.hasPendingAsyncWork || s.queuedMessageCount > 0 ||
      s.isSettled === false || s.loop?.state === 'running') return 'OMP 正忙，请等当前任务结束后再操作会话树。';
  if (label || action?.[1] === 'unlabel') {
    const name = label?.[2];
    if (name && clean(name) !== name) return treeHelp;
    if (name && [...tree.nodes.values()].some(n => n.label === name && n !== target)) return '标签已存在，请换一个名称。';
    if (!name && !target.label) return '此节点没有标签。';
    yield { type: 'set_label', entryId: target.id, ...(name ? { label: name } : {}) };
    return name ? '已标记 ' + target.id + '  @' + name : '已移除 ' + target.id + ' 的标签。';
  }
  const previousFile = state.navFile;
  state.navigation?.attach(state, s);
  if (previousFile && previousFile !== state.navFile) return '会话已变化，未执行跳转。';
  if (tree.current === target || tree.anchor === target) {
    if (back || forward) {
      (back ? state.locations : state.forward).pop();
      state.navigation?.save(state);
    }
    return '已经位于 ' + target.id + '。';
  }
  const result = yield { type: 'navigate_tree', entryId: target.id, summarize: false };
  if (result?.cancelled !== false || result.aborted) return 'OMP 未切换会话节点。';
  state.lastTopic = null;
  state.recentAgents.clear();
  const after = yield { type: 'get_tree' };
  if (after?.leafId !== target.id) return 'OMP 已处理跳转，当前位置请用 /tree 核对。';
  if (back) state.locations.pop();
  else if (forward) state.forward.pop();
  else state.forward = [];
  if (tree.anchor) {
    const stack = back ? state.forward : state.locations;
    stack.push(tree.anchor.id);
    if (stack.length > 32) stack.shift();
  }
  const saved = state.navigation?.save(state);
  return '已切换 OMP 上下文到 ' + target.id + '。T3 记录未改动。' +
    (back ? '可用 /tree forward 前进。' : '可用 /tree back 返回。') +
    (saved === false ? '本次跳转记录仅在当前连接内可用。' : '');
}

function queueInfo(s) {
  const q = s.queuedMessages;
  return '排队消息 ' + (Number.isSafeInteger(s.queuedMessageCount) ? s.queuedMessageCount : '—') +
    '  ·  后台任务 ' + (s.hasPendingAsyncWork ? '开' : '关') +
    '\n引导 ' + (q?.steering?.length || 0) + ' (' + clean(s.steeringMode) + ')  ·  追加 ' +
    (q?.followUp?.length || 0) + ' (' + clean(s.followUpMode) + ')  ·  中断 ' + clean(s.interruptMode);
}

// The RPC identifies queued messages by their exact text, not an ID.
// Retain a digest of the last view and refuse stale or ambiguous selections.
function queueView(s) {
  const q = s.queuedMessages || {};
  const items = [];
  for (const [queue, prefix] of [['steering', 'S'], ['followUp', 'F']]) {
    const rows = q[queue];
    if (!Array.isArray(rows)) continue;
    const counts = new Map();
    for (const text of rows) counts.set(text, (counts.get(text) || 0) + 1);
    rows.forEach((text, i) => {
      if (typeof text !== 'string') return;
      const reason = queue === 'steering' && i < q.liveSteered ? '已接收' : counts.get(text) > 1 ? '重名' : '';
      const id = prefix + (i + 1);
      items.push({ queue, id, text, reason, description: id + ' · ' + text.length + ' 字符' + (reason && ' · ' + reason) });
    });
  }
  const fingerprint = createHash('sha256').update(JSON.stringify([q.steering, q.followUp, q.liveSteered])).digest('hex');
  return { items, fingerprint };
}

function* queueCommand(args, state) {
  const mode = /^mode\s+(steer|follow|interrupt)\s+(one|one-at-a-time|all|immediate|wait)$/.exec(args);
  if (mode) {
    const [, group, raw] = mode;
    if ((group === 'interrupt') !== ['immediate', 'wait'].includes(raw)) return queueHelp;
    const value = raw === 'one' ? 'one-at-a-time' : raw;
    const [type, field] = { steer: ['set_steering_mode', 'steeringMode'], follow: ['set_follow_up_mode', 'followUpMode'],
      interrupt: ['set_interrupt_mode', 'interruptMode'] }[group];
    yield { type, mode: value };
    const s = yield { type: 'get_state' };
    return s?.[field] === value ? '当前连接已生效。\n' + queueInfo(s) : 'OMP 未确认更改，请用 /queue 核对。';
  }
  const action = /^(promote|remove)\s+([SF][1-9]\d*)$/i.exec(args);
  if (args && !action && args !== 'pick') return queueHelp;
  let op = action?.[1].toLowerCase(), ref = action?.[2].toUpperCase();
  if (!action) {
    const s = yield { type: 'get_state' };
    const { items, fingerprint } = queueView(s);
    state.queueFingerprint = fingerprint;
    if (!args) return [queueInfo(s), ...items.slice(0, 40).map(i => i.description),
      '运行中用 omp:queue pick 管理待发消息，/queue help 查看用法'].join('\n');
    const options = new Map();
    for (const item of items.filter(i => !i.reason)) {
      if (item.queue === 'followUp') options.set('提升为引导 ' + item.description, ['promote', item.id]);
      options.set('撤回 ' + item.description, ['remove', item.id]);
    }
    if (!options.size) return 'OMP 没有可操作的排队消息。';
    const answer = yield* pick('管理 OMP 待发消息，按队列顺序编号', [...options.keys()]);
    if (!options.has(answer)) return cancelled;
    [op, ref] = options.get(answer);
  }
  const { items, fingerprint } = queueView(yield { type: 'get_state' });
  if (state.queueFingerprint !== fingerprint) return '请先用 /queue 获取最新编号，队列变化后需重新选择。';
  const target = items.find(i => i.id === ref);
  if (!target || target.reason || (op === 'promote' && target.queue !== 'followUp')) {
    return '这条消息不存在、已被接收、无法唯一识别或不支持此操作。';
  }
  state.queueFingerprint = null;
  const promote = op === 'promote';
  const result = yield promote ? { type: 'promote_queued_message', message: target.text } :
    { type: 'remove_queued_message', queue: target.queue, message: target.text };
  if (result?.[promote ? 'promoted' : 'removed'] !== true) return '消息已不在 OMP 队列，未重复发送。';
  return promote ? '已将 ' + ref + ' 提升为引导。' : '已从 OMP 队列撤回 ' + ref + '，原消息仍保留在 T3。';
}

function agentHeading(agent) {
  return [agent.id, clean(agent.agent) !== agent.id && clean(agent.agent), clean(agent.status),
    clean(agent.progress?.resolvedModelIdentity || agent.progress?.resolvedModel, 180)].filter(Boolean).join('  ·  ');
}

function childList(agent) {
  const rows = agent.children || nestedRows(agent.progress?.inflightTaskDetails);
  const lines = rows.map(row => {
    const metrics = row.progress;
    const details = [Number.isSafeInteger(metrics.toolCount) && metrics.toolCount + ' 次工具调用',
      Number.isSafeInteger(metrics.tokens) && metrics.tokens + ' token',
      Number.isFinite(metrics.completionPercent) && metrics.completionPercent + '%'].filter(Boolean);
    return '  '.repeat(row.depth - 1) + '└ ' + [agentHeading(row), ...details].join('  ·  ');
  });
  return lines;
}

function agentTree(agents, title, page = 1) {
  const rows = agents.flatMap(agent => {
    const progress = agent.progress || {};
    const heading = [agentHeading(agent), Number.isSafeInteger(progress.tokens) && progress.tokens + ' token',
      Number.isSafeInteger(progress.durationMs) && progress.durationMs + ' ms'].filter(Boolean).join('  ·  ');
    return [heading, ...childList(agent).map(line => '  ' + line)];
  });
  const pages = Math.max(1, Math.ceil(rows.length / 24));
  return [title + '  ' + agents.length + '  ·  第 ' + page + '/' + pages + ' 页',
    ...(page <= pages ? rows.slice((page - 1) * 24, page * 24) : ['没有这一页。']),
    '层级取自 OMP 上报的最后快照。只有当前活跃列表内的完整 ID 可引导或停止。'].join('\n');
}

function agentInfo(agent) {
  if (!agent) return '没有这个 OMP 子任务的可用记录。';
  const p = agent.progress || {};
  const metrics = [['工具调用', p.toolCount], ['token', p.tokens], ['耗时 (ms)', p.durationMs],
    ['模型请求', p.requests], ['当前上下文 token', p.contextTokens], ['进度 (%)', p.completionPercent]]
    .filter(([, value]) => Number.isFinite(value) && value >= 0);
  return ['OMP 子任务  ' + agentHeading(agent), clean(p.stage),
    clean(p.resolvedThinkingLevel) && '推理  ' + clean(p.resolvedThinkingLevel),
    p.resolvedModelIsFallback === true && '使用备用模型', p.advisor === true && '顾问已启用',
    ...metrics.map(([k, v]) => k + '  ' + v), ...childList(agent)]
    .filter(Boolean).join('\n');
}

function liveChild(agents, id) {
  if (!Array.isArray(agents)) return;
  const matches = agents.filter(a => a?.id === id);
  if (matches.length !== 1) return;
  const [a] = matches;
  const ended = ['aborted', 'cancelled', 'interrupted', 'failed', 'error', 'completed', 'success', 'done'];
  if (!ended.includes(a.status) && !ended.includes(a.progress?.status)) return a;
}

function* agentsCommand(args, recent) {
  const history = [...recent.values()].reverse().filter(a => agentKey(a.id));
  const view = /^(tree|history)(?:\s+([1-9]\d{0,4}))?$/.exec(args);
  if (view?.[1] === 'history') {
    const data = yield { type: 'get_tree' };
    const tree = projectTree(data);
    if (!tree) return '未取得有效的 OMP 会话树。';
    return agentTree(journalAgents(data, tree), 'OMP 当前分支已存档子任务', Number(view[2] || 1));
  }
  if (args === 'recent') return ['本次连接最近结束的 OMP 子任务 ' + history.length,
    ...history.map(agentHeading), agentsHelp].join('\n');
  const action = /^(?:stop\s+(\S+)|steer\s+(\S+)\s+([\s\S]+))$/.exec(args);
  const show = /^show\s+(\S+)$/.exec(args);
  if (args && !view && !action && !show && args !== 'pick') return agentsHelp;
  const data = yield { type: 'get_subagents' };
  if (!Array.isArray(data?.subagents)) return '未取得 OMP 子智能体列表。';
  // A provider may add its own children field. Only the normalized shape
  // from inflightTaskDetails is safe to render alongside cached snapshots.
  const agents = data.subagents.filter(a => a && agentKey(a.id))
    .map(a => ({ id: a.id, agent: a.agent, status: a.status, progress: a.progress,
      parentToolCallId: a.parentToolCallId, index: a.index }));
  if (!args) return ['OMP 活跃子智能体 ' + agents.length, ...agents.slice(0, 30).map(agentHeading), agentsHelp].join('\n');
  if (show) return agentInfo(agents.find(a => a.id === show[1]) || history.find(a => a.id === show[1]));
  if (args === 'pick' || view) {
    const all = [...agents, ...history.filter(a => !agents.some(live => live.id === a.id))];
    if (view) return agentTree(all, 'OMP 活跃和最近子任务', Number(view[2] || 1));
    if (!all.length) return '本次连接没有可查看的 OMP 子任务。';
    const options = all.map(agentHeading);
    const answer = yield* pick('查看 OMP 子任务详情（活跃和最近结束的任务）', options);
    return options.includes(answer) ? agentInfo(all[options.indexOf(answer)]) : cancelled;
  }
  const id = action[1] || action[2];
  const original = liveChild(agents, id);
  if (!original) return '该 ID 不在当前 OMP 活跃列表。';
  if (action[1]) {
    const answer = yield choose('确定停止当前会话的 OMP 子任务 ' + id + '？', ['停止 ' + id]);
    if (answer !== '停止 ' + id) return cancelled;
    const fresh = yield { type: 'get_subagents' };
    const current = liveChild(fresh?.subagents, id);
    if (!current || current.parentToolCallId !== original.parentToolCallId || current.index !== original.index) {
      return '子任务已变化，未执行停止操作。';
    }
    const result = yield { type: 'cancel_subagent', subagentId: id };
    return result?.cancelled === true ? '已停止 ' + id + '。' : '子任务已不可停止。';
  }
  yield { type: 'steer_subagent', subagentId: id, message: action[3] };
  return 'OMP 已接收给 ' + id + ' 的引导。';
}

module.exports = { treeCommand, queueCommand, queueInfo, agentsCommand, topicCommand, projectTree, queueHelp };
