'use strict';

// Only public OMP tool identifiers cross this boundary. Extension names,
// server configuration, arguments and schema examples can contain user data.
const memoryTools = ['memory_edit', 'retain', 'recall', 'reflect', 'learn', 'manage_skill'];
const contextTools = ['checkpoint', 'rewind', 'context_notes', 'new_context'];
const known = [
  'ask', 'ast_edit', 'ast_grep', 'bash', 'debug', 'edit', 'eval', 'find', 'glob', 'grep',
  'github', 'gitlab', 'lsp', 'read', 'security_scan', 'task', 'todo', 'wait', 'web_search', 'write',
  'resolve', 'reject', 'propose', 'report_issue', 'goal', 'init_experiment', 'run_experiment',
  'log_experiment', 'update_notes', ...memoryTools, ...contextTools
];
const widget = 'ompt3-active-tools';

// Embedded in the extension. get_state.dumpTools contains direct tools only.
// getActiveTools also covers commands mounted into the built-in shell.
function installInventory(pi, known, key) {
  if (typeof pi.getActiveTools !== 'function') return;
  let previous;
  const update = (_event, ctx) => {
    try {
      const active = pi.getActiveTools();
      if (!Array.isArray(active)) return;
      const line = JSON.stringify({
        tools: known.filter(name => active.includes(name)),
        t3: active.filter(name => /^mcp__t3[-_]code_{1,2}[a-z]/.test(name)).length,
        total: active.length
      });
      if (line === previous) return;
      ctx.ui.setWidget(key, [line]);
      previous = line;
    } catch { /* Diagnostics must never block prompt admission. */ }
  };
  pi.on('session_start', update);
  pi.on('before_agent_start', update);
  pi.on('model_select', update);
}

function inventorySource() {
  return '(' + installInventory.toString() + ')(pi, ' + JSON.stringify(known) + ', ' + JSON.stringify(widget) + ');';
}

function inventoryFrame(f) {
  return f.type === 'extension_ui_request' && f.method === 'setWidget' && f.widgetKey === widget;
}

function parseInventory(f) {
  const line = f.widgetLines?.[0];
  if (typeof line !== 'string' || line.length > 4096) return null;
  let data;
  try { data = JSON.parse(line); } catch { return null; }
  if (!Array.isArray(data?.tools) || !Number.isSafeInteger(data.total) || !Number.isSafeInteger(data.t3) ||
      data.t3 < 0 || data.total < data.t3 + data.tools.length) return null;
  return { tools: known.filter(name => data.tools.includes(name)), total: data.total, t3: data.t3 };
}

function toolsInfo(s, inventory, memoryOnly) {
  const direct = new Set(Array.isArray(s.dumpTools) ? s.dumpTools.map(t => t?.name) : []);
  const active = new Set([...direct, ...(inventory?.tools || [])]);
  const state = name => direct.has(name) ? '直接' : active.has(name) ? '命令' : inventory ? '未启用' : '未知';
  const group = (title, names) => title + '  ' + names.map(n => n + ' [' + state(n) + ']').join('  ');
  const out = [];
  if (!memoryOnly) {
    const list = test => known.filter(test).sort().join('  ') || '无';
    out.push('OMP 工具' + (inventory ? '  ·  活跃 ' + inventory.total + '  ·  T3 MCP ' + inventory.t3 : ''),
      '直接  ' + list(n => direct.has(n)));
    if (inventory) out.push('命令  ' + list(n => !direct.has(n) && active.has(n)));
  }
  out.push(group('记忆和学习', memoryTools), group('检查点和上下文', contextTools));
  if (!inventory) out.push('未收到 OMP 挂载信息，仅能核实直接工具。');
  out.push('仅列出已知内置工具。命令由 OMP 挂载到 shell。可用性取决于当前配置，执行仍须遵守审批和模型限制。');
  return out.join('\n');
}

const number = n => Number.isFinite(n) ? n : '—';
const flag = b => b === true ? '开' : b === false ? '关' : '未知';
const token = t => typeof t === 'string' && /^[a-zA-Z0-9_.:+/-]{1,80}$/.test(t) ? t : '—';
function modeInfo(s, edition) {
  const c = s.contextUsage || {};
  const levels = Array.isArray(s.thinkingLevels) ? s.thinkingLevels.slice(0, 20).map(token).join('/') : '';
  const advisors = Array.isArray(s.advisors) ? s.advisors : [];
  const mode = (supported, enabled) => supported === false ? '当前模型不支持' : flag(enabled);
  return [
    'OMP 当前配置  ·  ' + (edition === 'lite' ? '精简版' : '标准版') +
      '  ·  推理 ' + token(s.thinkingLevel) + '  ·  配置值 ' + token(s.configuredThinkingLevel) +
      '  ·  可选档位 ' + (levels || '—'),
    '快速 ' + mode(s.fastModeSupported, s.fastModeEnabled) + '  ·  生效 ' + flag(s.fastModeActive) +
      '  ·  慢速 ' + mode(s.slowModeSupported, s.slowModeEnabled) +
      (s.slowModeScope === 'session' ? '（会话）' : s.slowModeScope === 'global' ? '（全局）' : ''),
    '上下文 ' + number(c.tokens) + ' / ' + number(c.contextWindow) + ' token' +
      '  ·  扩展 ' + flag(s.extendedContextEnabled) + '  ·  自动压缩 ' + flag(s.autoCompactionEnabled),
    '计划 ' + flag(s.planModeEnabled) + '  ·  顾问 ' + flag(s.advisorEnabled) + '  ·  顾问数量 ' + advisors.length,
    ...advisors.slice(0, 20).map((a, i) => '  #' + (i + 1) + '  ' + token(a?.status) + '  ' + token(a?.model?.id || a?.model)),
    'OMP 电脑控制 ' + flag(s.computerActive) + '  ·  OMP 听写可用 ' + flag(s.dictationAvailable),
    '这里只读取 OMP 状态，T3 界面支持的操作可能不同。'
  ].join('\n');
}

function todoInfo(phases) {
  if (!Array.isArray(phases)) return;
  const counts = { pending: 0, in_progress: 0, completed: 0, abandoned: 0 };
  for (const phase of phases) {
    if (!Array.isArray(phase?.tasks)) return;
    for (const item of phase.tasks) {
      if (typeof item?.status !== 'string' || !Object.hasOwn(counts, item.status)) return;
      counts[item.status]++;
    }
  }
  const total = counts.pending + counts.in_progress + counts.completed;
  return 'OMP 待办  已完成 ' + counts.completed + '/' + total + '  ·  进行中 ' + counts.in_progress +
    '  ·  待处理 ' + counts.pending + (counts.abandoned ? '  ·  已放弃 ' + counts.abandoned : '');
}

module.exports = { inventorySource, inventoryFrame, parseInventory, toolsInfo, modeInfo, todoInfo };
