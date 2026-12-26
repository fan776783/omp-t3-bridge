'use strict';

const { nestedRows } = require('./agent_tree');

// T3's Pi adapter derives the native child ID from (toolCallId, step). Keep
// the original call ID and never invent a T3 thread, transcript or session.
const text = (value, limit) => typeof value === 'string'
  ? value.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim().slice(0, limit) : '';

// Only summarize the immediate nested batch. Progress and result arrays
// can both refer to the same child and may include its entire transcript.
function nestedProgress(batch) {
  if (!batch) return;
  const children = new Set(), finished = new Set();
  for (const rows of [batch.progress, batch.results]) {
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (typeof row?.id !== 'string' || !row.id) continue;
      children.add(row.id);
      if (Number.isInteger(row.exitCode) || row.aborted ||
          ['completed', 'failed', 'aborted', 'cancelled'].includes(row.status)) finished.add(row.id);
    }
  }
  if (children.size) return '子任务 ' + finished.size + '/' + children.size;
}

function mergeCard(entry, item) {
  if (!item || typeof item !== 'object') return false;
  const card = entry.card ||= {};
  let changed = false;
  function set(name, value) {
    if (value !== undefined && value !== '' && value !== card[name]) {
      card[name] = value;
      changed = true;
    }
  }
  set('title', text(item.description || item.assignment, 250));
  set('model', text(item.resolvedModelIdentity || item.resolvedModel || item.model, 180));
  set('stage', text(item.stage, 80));
  set('intent', text(item.lastIntent, 160));
  set('tool', text(typeof item.currentTool === 'string' ? item.currentTool : item.currentTool?.name || item.currentTool?.tool, 48));
  if (item.status || item.retryState || item.inflightTaskDetails) {
    const retry = item.retryState;
    set('retry', Number.isSafeInteger(retry?.attempt) && Number.isSafeInteger(retry?.maxAttempts)
      ? '重试 ' + retry.attempt + '/' + retry.maxAttempts : null);
    set('nested', nestedProgress(item.inflightTaskDetails) || null);
    if (item.inflightTaskDetails) {
      const children = nestedRows(item.inflightTaskDetails, card.children);
      if (JSON.stringify(children) !== JSON.stringify(card.children)) set('children', children);
    }
  }
  if (Number.isFinite(item.completionPercent)) set('percent', Math.min(100, Math.max(0, Math.round(item.completionPercent))));
  if (Number.isSafeInteger(item.toolCount) && item.toolCount >= 0) set('tools', item.toolCount);
  if (Number.isSafeInteger(item.durationMs) && item.durationMs >= 0) set('durationMs', item.durationMs);
  if (Number.isSafeInteger(item.tokens) && item.tokens >= 0) set('tokens', item.tokens);
  if (Number.isSafeInteger(item.requests) && item.requests >= 0) set('requests', item.requests);
  if (Number.isSafeInteger(item.contextTokens) && item.contextTokens >= 0) set('contextTokens', item.contextTokens);
  set('resolvedThinkingLevel', text(item.resolvedThinkingLevel, 24));
  for (const key of ['resolvedModelIsFallback', 'advisor']) if (typeof item[key] === 'boolean') set(key, item[key]);
  // SingleResult.output is the returned task result. Do not fall back to
  // raw event messages, hidden reasoning, recent tool args or stderr.
  if (item.exitCode === 0 && !item.aborted) set('output', text(item.output, 4000));
  return changed;
}

function project(calls, ending) {
  const results = [];
  for (const [id, e] of calls) {
    const card = e.card || {};
    const stopped = e.finished ? e.stopReason : ending?.aborted ? 'aborted' : ending?.isError ? 'error' : undefined;
    const finished = e.finished === true || !!ending;
    const item = {
      step: e.step, agent: text(e.agent || id, 100),
      task: card.title || 'OMP · ' + text(id, 128), finished
    };
    if (card.model || e.model) item.model = card.model || text(e.model, 180);
    let summary;
    if (stopped === 'error' || stopped === 'aborted') {
      item.stopReason = stopped;
      item.exitCode = 1;
      item.errorMessage = stopped === 'aborted' ? 'OMP 子任务已中断' : 'OMP 子任务失败，请查看父任务结果';
    } else if (finished) {
      summary = card.output || (e.finished ? 'OMP 子任务已完成' : '父任务已结束，OMP 未提供单独的结果');
    } else {
      summary = [card.retry, card.percent === undefined ? '' : card.percent + '%', card.stage, card.intent || card.tool, card.nested,
        card.tools === undefined ? '' : card.tools + ' 次工具调用'].filter(Boolean).join(' · ') || '运行中';
    }
    if (summary) item.messages = [{ role: 'assistant', content: [{ type: 'text', text: summary }] }];
    results.push(item);
  }
  return results.sort((a, b) => a.step - b.step);
}

function withCards(frame, calls) {
  if (!calls?.size) return frame;
  const end = frame.type === 'tool_execution_end';
  const field = end ? 'result' : 'partialResult';
  const record = frame[field];
  const details = { ...record?.details, results: project(calls, end ? frame : undefined) };
  delete details.progress;
  return { ...frame, toolName: 'subagent',
    [field]: { ...record, details } };
}

// Pi has no childThreadId for a provider-native child. Retain just enough
// metadata to inspect a finished task in the parent, never its transcript.
function rememberCards(recent, frame, calls) {
  if (!calls) return;
  for (const [id, e] of calls) {
    const { tools, tokens, durationMs, model, requests, contextTokens,
      resolvedThinkingLevel, resolvedModelIsFallback, advisor, children } = e.card || {};
    const outcome = e.finished ? e.stopReason : frame.aborted ? 'aborted' : frame.isError ? 'error' : 'unknown';
    const status = outcome === 'error' ? 'failed' : outcome || 'completed';
    recent.delete(id);
    recent.set(id, { id, agent: text(e.agent || id, 100), status, children,
      progress: { resolvedModelIdentity: model || text(e.model, 180), toolCount: tools, tokens, durationMs,
        requests, contextTokens, resolvedThinkingLevel, resolvedModelIsFallback, advisor } });
    if (recent.size > 40) recent.delete(recent.keys().next().value);
  }
}

module.exports = { mergeCard, withCards, rememberCards };
