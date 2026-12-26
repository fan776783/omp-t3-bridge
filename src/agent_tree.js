'use strict';

// Task handles are identifiers, never session files. The inspector projects
// only names, status and a small allow-list of numeric / model metadata.
// OMP task IDs use dot-separated handles for nested agents, e.g. Anna.Bob-2.
const agentKey = id => typeof id === 'string' && id.length <= 256 &&
  /^[\p{L}\p{N}_-][\p{L}\p{N}\p{M}_-]*(?:\.[\p{L}\p{N}_-][\p{L}\p{N}\p{M}_-]*)*$/u.test(id);
const clean = (s, length) => typeof s === 'string' ? s.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, length) : '';
const terminal = new Set(['completed', 'failed', 'aborted']);

function statusOf(row) {
  if (row.aborted || ['cancelled', 'aborted', 'interrupted'].includes(row.status)) return 'aborted';
  if (Number.isInteger(row.exitCode)) return row.exitCode === 0 ? 'completed' : 'failed';
  if (['completed', 'success', 'done'].includes(row.status)) return 'completed';
  if (['error', 'failed'].includes(row.status)) return 'failed';
  return ['running', 'queued', 'pending', 'paused', 'retrying'].includes(row.status) ? row.status : 'unknown';
}

function metrics(row, old) {
  const progress = { ...old };
  const model = clean(row.resolvedModelIdentity || row.resolvedModel || row.model, 180);
  if (model) progress.resolvedModelIdentity = model;
  if (row.resolvedThinkingLevel) progress.resolvedThinkingLevel = clean(row.resolvedThinkingLevel, 24);
  for (const name of ['tokens', 'durationMs', 'requests', 'toolCount', 'contextTokens', 'completionPercent']) {
    if (Number.isSafeInteger(row[name]) && row[name] >= 0) progress[name] = row[name];
  }
  for (const name of ['advisor', 'resolvedModelIsFallback']) {
    if (typeof row[name] === 'boolean') progress[name] = row[name];
  }
  return progress;
}

// A task can appear in both progress and results. Keep terminal states
// through stale progress and limit even malformed recursive snapshots.
function nestedRows(batch, previous = []) {
  const rows = new Map(previous.map(row => [row.key, row]));
  let remaining = 512;
  function visit(group, parent, depth) {
    if (!group || depth > 6 || remaining <= 0) return;
    for (const part of [group.progress, group.results]) {
      if (!Array.isArray(part)) continue;
      for (const item of part) {
        if (--remaining < 0) return;
        if (!agentKey(item?.id)) continue;
        const key = parent + '/' + item.id;
        const old = rows.get(key);
        if (!old && rows.size >= 80) continue;
        const status = statusOf(item);
        if (!old || !terminal.has(old.status) || terminal.has(status)) {
          rows.set(key, { key, id: item.id, depth, status, agent: clean(item.agent, 100) || old?.agent,
            progress: metrics(item, old?.progress) });
        }
        visit(item.inflightTaskDetails, key, depth + 1);
      }
    }
  }
  visit(batch, '', 1);
  return [...rows.values()].sort((a, b) => a.key.localeCompare(b.key));
}

// Restore metrics only from successful or failed tool results on the
// active ancestry. No child messages or files need to be opened.
function journalAgents(data, tree) {
  const active = new Set();
  for (let node = tree.current; node; node = node.parent) active.add(node.id);
  const result = [];
  const stack = [...data.tree];
  while (stack.length) {
    const node = stack.pop();
    if (!active.has(node.entry.id)) continue;
    if (Array.isArray(node.children)) for (const child of node.children) stack.push(child);
    const m = node.entry.message;
    if (m?.role !== 'toolResult' || m.toolName !== 'task' || !Array.isArray(m.details?.results)) continue;
    const finishedIds = new Set(m.details.results.filter(item => agentKey(item?.id) && terminal.has(statusOf(item)))
      .map(item => item.id));
    if (!finishedIds.size) continue;
    const tasks = nestedRows(m.details);
    for (const row of tasks) {
      if (row.depth !== 1 || !finishedIds.has(row.id) || !terminal.has(row.status)) continue;
      result.push({ ...row, children: tasks.filter(t => t.key.startsWith(row.key + '/'))
        .map(t => ({ ...t, depth: t.depth - 1 })) });
      if (result.length > 80) result.shift();
    }
  }
  return result.reverse();
}

module.exports = { agentKey, nestedRows, journalAgents };
