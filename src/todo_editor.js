'use strict';

const { todoInfo } = require('./omp_features');

// OMP's /todo edit normally launches a terminal editor. RPC can commit a
// whole branch-local list, but drops fields beyond name, content and status.
const marks = { pending: ' ', in_progress: '/', completed: 'x', abandoned: '-' };
const statuses = new Map(Object.entries(marks).map(([status, mark]) => [mark, status]));
const limit = 32768;
const clean = text => typeof text === 'string' && !/[\0-\x08\x0b-\x1f\x7f]/.test(text);
const plain = (row, fields) => row && Object.keys(row).every(k => fields.includes(k));

function markdown(phases) {
  if (!Array.isArray(phases)) return;
  const lines = [];
  for (const group of phases) {
    if (!plain(group, ['name', 'tasks']) || !clean(group.name) || group.name.includes('\n') ||
        !Array.isArray(group.tasks)) return;
    lines.push('# ' + group.name);
    for (const task of group.tasks) {
      if (!plain(task, ['content', 'status']) || !clean(task.content) ||
          typeof task.status !== 'string' || !Object.hasOwn(marks, task.status)) return;
      const [first, ...rest] = task.content.split('\n');
      lines.push('- [' + marks[task.status] + '] ' + first);
      for (const line of rest) lines.push('  ' + line.replace(/^(\s*)(?=[#*+\-\\]|$)/, '$1\\'));
    }
  }
  const text = lines.join('\n');
  if (text.length <= limit) return text;
}

function parseList(text) {
  if (typeof text !== 'string' || text.length > limit) return;
  const normalized = text.replace(/\r\n/g, '\n');
  if (!clean(normalized)) return;
  const phases = [];
  let current, task, active = 0;
  for (const line of normalized.split('\n')) {
    if (!line.trim()) continue;
    if (line.startsWith('# ')) {
      current = { name: line.slice(2), tasks: [] };
      phases.push(current);
      task = null;
    } else if (task && line.startsWith('  ')) {
      task.content += '\n' + line.slice(2).replace(/^(\s*)\\(?=[#*+\-\\]|$)/, '$1');
    } else {
      const item = /^- \[([xX /-])\] (.*)$/.exec(line);
      if (!current || !item) return;
      const status = statuses.get(item[1].toLowerCase());
      if (status === 'in_progress' && ++active > 1) return;
      task = { content: item[2], status };
      current.tasks.push(task);
    }
  }
  if (phases.some(p => p.tasks.some(t => !t.content.trim()))) return;
  return phases;
}

function snapshot(state) {
  if (!state?.sessionId || state.isStreaming || state.isCompacting || state.hasPendingAsyncWork ||
      state.isSettled === false || state.queuedMessageCount || state.loop?.state === 'running') return;
  const text = markdown(state.todoPhases);
  if (text === undefined || markdown(parseList(text)) !== text) return;
  return { session: state.sessionId, text, counts: todoInfo(state.todoPhases) };
}

function* editTodos() {
  const before = snapshot(yield { type: 'get_state' });
  if (!before) return '当前待办无法安全编辑。请等 OMP 空闲，含附加字段或超长的列表请用原生 /todo 管理。';
  const leaf = (yield { type: 'get_tree' })?.leafId;
  if (leaf === undefined) return '无法确认当前分支，未修改待办。';
  const title = '编辑 OMP 待办（当前分支）\n# 阶段名，任务用 - [ ] 待处理、[/] 进行中、[x] 完成、[-] 放弃。最多一项进行中。';
  let prefill = before.text || '# Todos\n', phases, problem;
  for (let attempt = 0; attempt < 3; attempt++) {
    const value = yield { type: 'editor', title: problem ? problem + '\n' + title : title, prefill };
    phases = parseList(value);
    if (phases) break;
    problem = '格式错误或超过 32768 字符，请检查标题和任务行。';
    if (typeof value === 'string' && value.length <= limit && clean(value.replace(/\r\n/g, '\n'))) prefill = value;
  }
  const next = markdown(phases);
  if (next === undefined) return '没有取得有效清单，未修改待办。';
  if (next === before.text) return '待办没有变化。';
  const action = phases.some(g => g.tasks.length) ? '保存当前分支的待办' : '清空当前分支的待办';
  const approved = yield { type: 'select', title: ['确认替换当前分支的 OMP 待办？',
    '原有　' + before.counts, '修改后　' + todoInfo(phases)].join('\n'), options: ['取消', action] };
  if (approved !== action) return '操作已取消。';
  const current = snapshot(yield { type: 'get_state' });
  if (!current || current.session !== before.session || current.text !== before.text ||
      (yield { type: 'get_tree' })?.leafId !== leaf) return '分支、待办或运行状态已变化，未写入。请重新编辑。';
  const result = yield { type: 'set_todos', phases };
  if (markdown(result?.todoPhases) !== next) return 'OMP 返回的待办和提交内容不同，请用 /todo 核对。';
  return '已更新当前分支。' + todoInfo(result.todoPhases);
}

module.exports = { editTodos, markdown, parseList };
