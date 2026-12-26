'use strict';

const { randomUUID } = require('node:crypto');
const { CommandBridge } = require('./commands');
const { stripProviderPrefix } = require('./frames');
const { inventoryFrame, parseInventory, toolsInfo, modeInfo, todoInfo } = require('./omp_features');
const { editTodos } = require('./todo_editor');
const { treeCommand, queueInfo, queueCommand, agentsCommand, topicCommand, queueHelp } = require('./session_controls');

const extraCommands = [
  { name: 'omp', description: '查看 OMP 配置、工具、记忆、待办、话题或子任务', input: { hint: '[status | stats | tools | memory | config | todo | topics | models [查询] | agents | help]' } },
  { name: 'btw', description: '向 OMP 旁问，不写入主模型上下文', input: { hint: '问题，+ 追问，或 +? 选择话题后追问' } },
  { name: 'queue', description: '管理 OMP 的引导、追加消息与队列模式', input: { hint: '[pick | mode | steer | follow | help]' } },
  { name: 'tree', description: '浏览、标记和切换当前 OMP 会话分支', input: { hint: '[pick | go | back | forward | label | help]' } }
].map(c => ({ ...c, source: 'extension' }));

const help = [
  '/omp             当前模型、推理、计划、循环、目标和队列',
  '/omp stats       当前会话的消息、工具和 token 用量',
  '/omp tools       当前直接工具和挂载命令，隐藏扩展名称和参数',
  '/omp memory      记忆、学习、检查点和上下文工具状态，不读取记忆内容',
  '/omp config      当前版本、推理档位、快速、慢速、顾问与上下文等生效状态',
  '/omp todo        查看进度，运行中使用 omp:todo。用 /omp todo edit 编辑当前分支待办，原生 /todo 查看条目',
  '/omp models [词]  查看模型原名、完整 ID、角色与推理档位。用 @ 看快速角色，提供方名/ 限定来源，--page 2 看下一页',
  '/btw <问题>       独立旁问，不执行工具，内容仍保存在 T3 和 OMP 旁问历史',
  '/btw + <问题>     追问当前分支最近的话题，重连后也能使用',
  '/omp topics      查看当前分支的话题编号，使用 /btw +? <问题> 选择话题',
  'omp:btw <问题>    运行中用 T3 即时引导并行旁问。omp:btw cancel 只取消旁问',
  '/queue           模式、待发消息、引导与撤回，详见 /queue help',
  'omp:queue        运行中用 T3 即时引导管理队列。omp:agents 管理子任务',
  '/tree            浏览分支、加标签、切换和返回，详见 /tree help',
  '/omp agents      活跃子任务。使用 pick 查询详情，tree 查看层级，recent 查看最近结果，history 查看当前分支存档'
].join('\n');

const flag = b => b === true ? '开' : b === false ? '关' : '未知';
const num = n => Number.isFinite(n) ? n : '—';
const tag = value => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 180) : '—';
const modelSlug = m => typeof m?.id === 'string' && typeof m.provider === 'string'
  ? tag(m.provider) + '/' + tag(stripProviderPrefix(m.id, m.provider)) : '—';

function status(s) {
  return [
    'OMP  ' + modelSlug(s.model) + '  ·  推理 ' + tag(s.thinkingLevel) + '  ·  ' + num(s.tokensPerSecond) + ' token/s',
    '计划 ' + flag(s.planModeEnabled) + '  ·  目标 ' + (s.goal ? tag(s.goal.status || s.goal.state || '已设置') : '无') +
      '  ·  循环 ' + (s.loop ? tag(s.loop.state) : '关'),
    '快速 ' + flag(s.fastModeActive) + '  ·  慢速 ' + flag(s.slowModeEnabled) + '  ·  顾问 ' + flag(s.advisorEnabled),
    '自动压缩 ' + flag(s.autoCompactionEnabled) + '  ·  扩展上下文 ' + flag(s.extendedContextEnabled),
    queueInfo(s), '用 /omp help 查看更多命令'
  ].join('\n');
}

function stats(s) {
  const t = s.tokens || {};
  return [
    'OMP  用户消息 ' + num(s.userMessages) + '  ·  助手消息 ' + num(s.assistantMessages) + '  ·  工具 ' + num(s.toolCalls),
    'token  输入 ' + num(t.input) + '  ·  输出 ' + num(t.output) + '  ·  推理 ' + num(t.reasoning) + '  ·  总计 ' + num(t.total),
    '缓存读取 ' + num(t.cacheRead) + '  ·  缓存写入 ' + num(t.cacheWrite)
  ].join('\n');
}

const pageSize = 30;
function models(s, page) {
  if (!Array.isArray(s.rows) || !s.rows.length) return '没有匹配的 OMP 模型。';
  const start = (page - 1) * pageSize;
  const total = Number.isSafeInteger(s.total) && s.total >= s.rows.length ? s.total : s.rows.length;
  const pages = Math.ceil(total / pageSize);
  if (start >= s.rows.length) return '当前查询共 ' + pages + ' 页。用 /omp models --page 1 返回第一页。';
  const lines = ['OMP 模型  ' + total + '  ·  第 ' + page + '/' + pages + ' 页  ·  * 为当前选择'];
  for (const [i, m] of s.rows.slice(start, start + pageSize).entries()) {
    if (!m || typeof m.id !== 'string' || typeof m.provider !== 'string') continue;
    const roles = Array.isArray(m.roles) ? m.roles.map(r => tag(r?.role) + (r?.auto ? '（自动）' : '')) : [];
    const levels = Array.isArray(m.thinking) ? m.thinking.map(tag) : [];
    // Use OMP's name here, independently of the space available in T3's picker.
    const slug = modelSlug(m);
    const name = typeof m.name === 'string' ? tag(m.name).replace(/[\u2028\u2029]/g, ' ').trim() : '';
    const label = name && name !== m.id && name !== slug && name !== stripProviderPrefix(m.id, m.provider)
      ? '`' + name.replace(/`/g, 'ʼ') + '`' : '';
    lines.push((m.current ? '* ' : '  ') + [m.role && '@' + tag(m.role), label, slug,
      roles.length && '[' + roles.join(', ') + ']', levels.join('/'),
      m.thinkingLevel && '推理 ' + tag(m.thinkingLevel), m.overContext === true && '已超出此模型上下文',
      Number.isSafeInteger(s.recent) && i + start < s.recent && '最近'].filter(Boolean).join('  '));
  }
  if (page < pages) lines.push(page < 200 ? '下一页用 /omp models --page ' + (page + 1) + ' 并保留原查询词。'
    : '请用 /omp models 提供方名/ 缩小查询范围。');
  return lines.join('\n');
}

const prefix = 'ompt3-local-';

class OmpCommands {
  constructor({ send, show, catalog, release, navigation, onSide, edition, recentAgents = new Map(), timeoutMs = 15000, btwTimeoutMs = 180000 }) {
    Object.assign(this, { send, show, catalog, release, navigation, onSide, edition, recentAgents, timeoutMs, btwTimeoutMs });
    this.pending = null;
    this.side = null;
    this.running = false;
    this.resetSession();
  }

  resetSession(recover = true) {
    this.recentAgents.clear();
    this.locations = [];
    this.forward = [];
    this.navFile = null;
    this.queueFingerprint = null;
    this.lastTopic = null;
    this.recover = recover;
  }

  // Preserve the original Pi prompt ID, attachment and turn admission.
  // The delivery mode applies only once OMP has actually received the input.
  delivery(frame) {
    if (frame.type !== 'prompt' || typeof frame.message !== 'string') return;
    const message = frame.message.trim();
    if (message.startsWith('/') && this.catalog.has('queue')) return;
    const match = /^(?:\/|omp:)queue\s+(follow|steer)\s+(\S[\s\S]*)$/.exec(message);
    if (!match || match[2].startsWith('/')) return;
    return { ...frame, message: match[2], streamingBehavior: match[1] === 'follow' ? 'followUp' : 'steer' };
  }

  uiResponse(reply) {
    if (typeof reply.id !== 'string' || !reply.id.startsWith(prefix)) return false;
    const p = this.pending;
    if ((p?.type === 'select' || p?.type === 'editor') && reply.id === p.id) {
      if (reply.cancelled || typeof reply.value !== 'string' ||
          (p.type === 'select' && !p.choices.includes(reply.value))) this.finish('操作已取消。');
      else this.advance(reply.value);
    }
    return true;
  }

  upstream(frame) {
    if (frame.type === 'abort_and_prompt' || frame.type === 'abort') {
      this.running = false;
      this.queueFingerprint = null;
      this.held = null;
      if (this.side) this.stopSide();
      if (!this.pending) return false;
      this.cancel();
      if (this.pending.overlay) this.finish(null, true);
      else if (frame.type === 'abort') {
        this.show({ type: 'response', id: frame.id, command: 'abort', success: true });
        return this.finish(null, true);
      } else this.dispose();
      return false;
    }
    if (frame.type !== 'prompt' || typeof frame.message !== 'string') return false;
    // T3 explicitly queues all slash commands behind the active turn,
    // including when the user selects Steer. Provide a plain-text address
    // for controls that need to arrive while the current model is running.
    const text = frame.message.trim();
    const live = /^omp:(queue|btw|agents|status|tools|memory|config|topics|todo)(?:\s+([\s\S]*))?$/.exec(text);
    const match = live ? (['queue', 'btw'].includes(live[1]) ? live : [text, 'omp', live[1] + ' ' + (live[2] || '')])
      : /^\/(omp|btw|queue|tree|resume)(?:\s+([\s\S]*))?$/.exec(text);
    if (!match || (!live && this.catalog.has(match[1]))) return false;
    if (this.pending) {
      this.show({ type: 'response', command: 'prompt', id: frame.id, success: false, error: 'OMP 命令尚未完成。' });
      return true;
    }
    const [, name, tail = ''] = match;
    const args = tail.trim();
    this.pending = { promptId: frame.id, overlay: this.running };
    if (frame.images?.length) return this.finish('此命令仅支持文字。请将图片单独发到主对话。');
    if (name === 'btw') {
      if (live && args === 'cancel') {
        if (!this.side) return this.finish('没有正在运行的旁问。');
        this.finish('已请求取消本轮旁问。');
        this.stopSide();
        return true;
      }
      if (this.side) return this.finish('已有旁问正在运行，请等待回答或使用 omp:btw cancel。');
      const follow = /^\+(\?|[a-zA-Z0-9_-]{1,128})?(?:\s+|$)/.exec(args);
      const question = follow ? args.slice(follow[0].length).trim() : args;
      if (!question) return this.finish(help);
      if (follow && (follow[1] || !this.lastTopic)) {
        if (!this.recover) return this.finish('当前会话还没有可追问的旁问。请使用 /btw <问题>。');
        return this.control(topicCommand(question, follow[1]));
      }
      return this.query({ type: 'btw', question, inject: false, ...(follow ? { recordId: this.lastTopic } : {}) });
    }
    if (name === 'resume') return this.finish('请从 T3 的历史列表打开原线程以继续对话，桥接不会替换当前会话。');
    if (name === 'queue') {
      if (/^(follow|steer)(?:\s|$)/.test(args)) return this.finish(queueHelp);
      return this.control(queueCommand(args, this));
    }
    if (name === 'tree') return this.control(treeCommand(args, this));
    if (/^agents(?:\s|$)/.test(args)) return this.control(agentsCommand(args.slice(6).trim(), this.recentAgents));
    if (args === 'status' || !args) return this.query({ type: 'get_state' }, status);
    if (args === 'stats') return this.query({ type: 'get_session_stats' }, stats);
    if (args === 'tools' || args === 'memory') {
      return this.query({ type: 'get_state' }, s => toolsInfo(s, this.inventory, args === 'memory'));
    }
    if (args === 'config') return this.query({ type: 'get_state' }, s => modeInfo(s, this.edition));
    if (args === 'todo edit') return this.running ? this.finish('请在本轮结束后使用 /omp todo edit。') : this.control(editTodos());
    if (args === 'todo') return this.query({ type: 'get_state' }, s => todoInfo(s.todoPhases) || 'OMP 未提供待办进度。');
    if (args === 'topics') return this.control(topicCommand());
    if (/^models(?:\s|$)/.test(args)) {
      const raw = args.slice(6).trim();
      const option = /^--page(?:=|\s+)([1-9]\d{0,2})(?:\s+|$)/.exec(raw);
      const page = option ? Number(option[1]) : 1;
      if ((/^--page(?:=|\s|$)/.test(raw) && !option) || page > 200) {
        return this.finish('页码应为 1 到 200。也可用 /omp models 提供方名/ 缩小范围。');
      }
      // The OMP picker has a ranked prefix limit and no offset.
      return this.query({ type: 'get_model_picker', query: raw.slice(option?.[0].length || 0), limit: pageSize * page },
        data => models(data, page));
    }
    return this.finish(help);
  }

  control(steps) {
    this.pending.steps = steps;
    return this.advance();
  }

  advance(value) {
    const p = this.pending;
    clearTimeout(p.timer);
    let step;
    try { step = p.steps.next(value); } catch { return this.finish('OMP 返回了无效数据，操作已停止。'); }
    if (step.done) return this.finish(step.value);
    if (!['select', 'editor'].includes(step.value.type)) return this.query(step.value);
    p.type = step.value.type;
    p.id = prefix + randomUUID();
    const id = p.id;
    p.choices = step.value.options;
    p.timer = setTimeout(() => {
      if (this.pending === p && p.id === id) this.finish('等待回答超时，操作已取消。');
    }, 120000);
    p.timer.unref();
    this.show({ type: 'extension_ui_request', id, method: p.type, title: step.value.title,
      ...(p.type === 'select' ? { options: p.choices } : { prefill: step.value.prefill }), timeout: 120000 });
    return true;
  }

  query(command, format) {
    const p = this.pending;
    p.id = prefix + randomUUID();
    p.type = command.type;
    p.format = format;
    if (p.overlay && p.type === 'btw') {
      // A live side question must not lock queue management, steer a model
      // or append streamed text to its answer. Acknowledge the T3 input now.
      this.side = p;
      this.pending = null;
      this.handled(p);
      this.onSide?.(true);
    }
    p.timer = setTimeout(() => {
      if (this.side === p) return this.stopSide('旁问等待超时，已停止等待。');
      if (this.pending !== p) return;
      this.cancel();
      this.finish('OMP 命令等待超时，已停止等待。');
    }, command.type === 'btw' ? this.btwTimeoutMs : this.timeoutMs);
    p.timer.unref();
    this.send({ id: p.id, ...command });
    return true;
  }

  cancel(p = this.pending) {
    if (p?.type === 'btw') {
      this.send({ type: 'btw_cancel', id: prefix + randomUUID(), ...(p.topic ? { recordId: p.topic } : {}) });
    }
  }

  handled(p) {
    this.show({ type: 'response', command: 'prompt', id: p.promptId, success: true,
      data: { agentInvoked: false, disposition: 'handled' } });
  }

  notice(message) {
    this.show({ type: 'extension_ui_request', id: prefix + randomUUID(),
      method: 'notify', notifyType: 'info', message });
  }

  stopSide(message) {
    this.cancel(this.side);
    this.endSide(message);
  }

  endSide(message) {
    clearTimeout(this.side?.timer);
    if (this.side) this.onSide?.(false);
    this.side = null;
    if (message) this.notice('OMP 旁问\n' + message);
    const held = this.held;
    this.held = null;
    if (held) this.release?.(held);
    return true;
  }

  downstream(f) {
    if (inventoryFrame(f)) {
      this.inventory = parseInventory(f);
      return true;
    }
    const p = this.pending;
    if (f.type === 'agent_start') {
      this.running = true;
      this.held = null;
    }
    if (f.type === 'tool_execution_end' && f.toolName === 'rewind' && !f.isError) this.lastTopic = null;
    if (f.type === 'queue_update') this.queueFingerprint = null;
    if (f.type === 'session_settled') {
      // Pi drops notices after agent_settled. If the main agent finished
      // first, deliver its real settlement exactly once after the side reply.
      if (this.side && this.release) {
        this.held = f;
        return true;
      }
      this.running = false;
      this.queueFingerprint = null;
      // A steer may still be waiting for the user's selection when the
      // model stops. A late reply must never act on the next turn.
      if (p?.overlay) this.finish('上一轮已结束，请重新查看 OMP 状态。');
      // Navigation itself can emit a settlement event. Its follow-up
      // verification must reach Pi before closing this local turn.
      if (p && !p.overlay) return true;
    }
    if (f.type === 'response' && typeof f.id === 'string' && f.id.startsWith(prefix)) {
      if (this.side?.id === f.id) {
        if (!f.success || f.command !== 'btw' || !f.data?.record?.id) return this.endSide('OMP 未能开始旁问。');
        this.side.topic = f.data.record.id;
        this.record(f.data.record, true);
        return true;
      }
      if (!p || p.id !== f.id || p.type === 'select' || p.type === 'editor') return true;
      if (f.success !== true || f.command !== p.type) {
        if (f.code === 'session_busy') return this.finish('OMP 正忙，请等当前任务结束后再试。');
        if (f.code === 'ask_reanswer_unsupported') return this.finish('OMP RPC 不能重新回答此问题，请选择另一个节点。');
        return this.finish('OMP 无法执行此命令，请检查版本或当前会话状态。');
      }
      if (p.steps && p.type !== 'btw') return this.advance(f.data);
      if (!f.data) return this.finish('OMP 未返回可用数据。');
      if (p.format) return this.finish(p.format(f.data));
      const record = f.data.record;
      if (!record?.id) return this.finish('OMP 未返回旁问编号。');
      p.topic = record.id;
      this.show({ type: 'response', command: 'prompt', id: p.promptId, success: true });
      this.show({ type: 'agent_start' });
      this.record(record);
      return true;
    }
    if (f.type === 'btw_delta' || f.type === 'btw_record') {
      if (this.side?.topic && f.type === 'btw_record' && f.record?.id === this.side.topic) {
        this.record(f.record, true);
        return true;
      }
      if (p?.topic && f.type === 'btw_delta' && f.recordId === p.topic && typeof f.delta === 'string') {
        this.text('text_delta', f.delta);
      }
      if (p?.topic && f.type === 'btw_record' && f.record?.id === p.topic) this.record(f.record);
      return true;
    }
    if (f.type === 'response' && ['new_session', 'open_session', 'switch_session', 'fork', 'branch', 'clear_context'].includes(f.command) &&
        f.success && !f.data?.cancelled) {
      this.held = null;
      this.endSide();
      this.resetSession(!['new_session', 'clear_context'].includes(f.command));
      this.running = false;
      if (p) this.finish('会话已变化，已停止之前的操作。');
    }
    return false;
  }

  record(record, side = false) {
    const turn = record.followUps?.at?.(-1) || record;
    if (turn.status === 'running') return;
    if (turn.status === 'complete') {
      this.lastTopic = record.id;
      this.recover = true;
      const answer = typeof turn.answer === 'string' && turn.answer || '旁问未返回内容。';
      return side ? this.endSide(answer) : this.finish(answer);
    }
    const aborted = ['cancelled', 'interrupted'].includes(turn.status);
    if (side) return this.endSide(aborted ? '旁问已取消。' : 'OMP 旁问未完成，请检查模型或网络状态。');
    this.finish(aborted ? null : 'OMP 旁问未完成，请检查模型或网络状态。', aborted);
  }

  text(type, value) {
    const key = type === 'text_delta' ? 'delta' : 'content';
    this.show({ type: 'message_update', assistantMessageEvent: { type, contentIndex: 0, [key]: value } });
  }

  finish(message, aborted = false) {
    const p = this.pending;
    clearTimeout(p.timer);
    this.pending = null;
    if (p.overlay) {
      // Pi can send a steer while the model is streaming. Do not inject our
      // output into that answer or settle its turn.
      if (message) this.notice(message);
      this.handled(p);
      return true;
    }
    if (message) this.text('text_end', p.topic ? message : CommandBridge.toMarkdownBlock(message));
    if (p.topic) this.show({ type: 'agent_end', messages: [] });
    else this.show({ type: 'response', command: 'prompt', id: p.promptId, success: true, data: { agentInvoked: false } });
    this.show({ type: 'agent_settled', aborted });
    return true;
  }

  dispose() {
    clearTimeout(this.pending?.timer);
    clearTimeout(this.side?.timer);
    this.held = null;
    this.side = null;
    this.pending = null;
  }
}

module.exports = { OmpCommands, extraCommands };
