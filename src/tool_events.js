'use strict';

const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { todoInfo } = require('./omp_features');

// This function is also embedded in the adapted T3 extension. It must be
// self-contained. Only accept the extension's own structured MCP result,
// never a shell command, assistant message, or arbitrary terminal output.
function relayT3Result(event, ctx) {
  if (event.details?.server !== 't3-code' || typeof event.toolCallId !== 'string' ||
      !event.toolCallId || event.toolCallId.length > 512) return;
  const name = event.details.tool;
  if (typeof name !== 'string' || !/^[a-z][a-z0-9_]{0,95}$/.test(name) ||
      /^mcp__t3[-_]code_{1,2}([a-z][a-z0-9_]*)$/.exec(event.toolName)?.[1] !== name) return;
  if (name !== 'html_render' && name !== 'tool_call') {
    // The parent bash row already carries the command and tool output.
    // An extra T3 card only needs the identity and outcome. Never copy
    // arguments, credentials or server responses through the widget.
    if (typeof event.isError !== 'boolean' || name === 'request_secret') return;
    ctx.ui.setWidget('ompt3-mcp-result', [JSON.stringify({
      toolCallId: event.toolCallId, tool: name, isError: event.isError
    })]);
    return;
  }
  if (event.isError) return;
  if (name === 'tool_call' && ![event.input?.name, event.input?.tool, event.input?.toolName].includes('html_render')) return;
  for (const part of event.content || []) {
    if (part?.type !== 'text' || typeof part.text !== 'string' || part.text.length > 32768) continue;
    let value;
    try { value = JSON.parse(part.text); } catch { continue; }
    const render = value?.htmlRender || value?.structuredContent?.htmlRender;
    if (!render || typeof render.attachmentId !== 'string') continue;
    const { attachmentId, title, height, heights } = render;
    ctx.ui.setWidget('ompt3-html-render', [JSON.stringify({
      toolCallId: event.toolCallId, attachmentId, title, height, heights
    })]);
    return;
  }
}

// OMP's edit input carries an @@:open script, not Pi's path + patch.
// Use the actual before/after images from the completed tool. A single
// bounded hunk avoids reading the file again or guessing at failed edits.
function editPatch(file, before, after, source = file, op) {
  if (typeof before !== 'string' || typeof after !== 'string' ||
      before.length + after.length > 2 * 1024 * 1024 || before.includes('\0') || after.includes('\0')) return null;
  const moved = source !== file;
  const headers = moved ? ['rename from ' + source, 'rename to ' + file] : [];
  if (before === after && !moved && op !== 'create' && op !== 'delete') return null;
  headers.push('--- ' + (op === 'create' ? '/dev/null' : source), '+++ ' + (op === 'delete' ? '/dev/null' : file));
  if (before === after) return headers.join('\n') + '\n';
  // The byte cap alone still allows millions of tiny strings and array
  // entries for a newline-only snapshot. Keep the original event instead.
  let available = 100000;
  for (const text of [before, after]) {
    for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) {
      if (--available < 0) return null;
    }
  }
  const split = text => text ? text.match(/[^\n]*\n|[^\n]+$/g) : [];
  const a = split(before), b = split(after);
  let prefix = 0, suffix = 0;
  while (prefix < a.length && a[prefix] === b[prefix]) prefix++;
  while (suffix < Math.min(a.length, b.length) - prefix && a.at(-1 - suffix) === b.at(-1 - suffix)) suffix++;
  const start = Math.max(0, prefix - 3);
  const trim = Math.max(0, suffix - 3);
  const range = n => (n ? start + 1 : start) + ',' + n;
  const lines = [...headers, '@@ -' + range(a.length - start - trim) + ' +' + range(b.length - start - trim) + ' @@'];
  const append = (sign, rows, from, to) => {
    for (let i = from; i < to; i++) {
      lines.push(sign + rows[i].replace(/\r?\n$/, ''));
      if (!rows[i].endsWith('\n')) lines.push('\\ No newline at end of file');
    }
  };
  append(' ', a, start, prefix);
  append('-', a, prefix, a.length - suffix);
  append('+', b, prefix, b.length - suffix);
  append(' ', a, a.length - suffix, a.length - trim);
  return lines.join('\n') + '\n';
}

function fileName(file) {
  if (typeof file !== 'string' || !file.trim() || file.length > 32768 || /[\0-\x1f\x7f]/.test(file)) return null;
  const relative = path.isAbsolute(file) ? path.relative(process.cwd(), file) : file;
  const target = relative.startsWith('..' + path.sep) ? file : relative;
  return target.startsWith('@') ? '.' + path.sep + target : target;
}

function filePatch(entry) {
  if (!entry || entry.snapshotsPruned || entry.isError || entry.aborted || entry.move && !entry.sourcePath) return;
  const target = fileName(entry.path);
  const source = entry.sourcePath === undefined ? target : fileName(entry.sourcePath);
  if (!target || !source || entry.move && fileName(entry.move) !== target) return;
  const { op, oldText, newText } = entry;
  const before = op === 'create' && oldText === undefined ? '' : oldText;
  const after = op === 'delete' && newText === undefined ? '' : newText;
  const patch = editPatch(target, before, after, source, op);
  if (patch) return { path: target, patch };
}

function editEvent(frame) {
  const details = frame.result?.details;
  if (frame.type !== 'tool_execution_end' || frame.toolName !== 'edit' || frame.isError || frame.aborted ||
      !details || details.patch || details.perFileResults?.length ||
      (details.editedPaths?.length > 1 && !details.sourcePath)) return null;
  const file = filePatch(details);
  if (!file) return null;
  return { ...frame, args: { ...frame.args, path: file.path },
    result: { ...frame.result, details: { ...details, patch: file.patch } } };
}

class ToolEvents {
  constructor(show) {
    this.show = show;
    this.direct = new Set();
    this.mounted = new Set();
    this.rendered = new Set();
    this.batches = new Set();
  }

  mountedTool(data) {
    if (typeof data?.toolCallId !== 'string' || !data.toolCallId || data.toolCallId.length > 512 ||
        typeof data.isError !== 'boolean' || typeof data.tool !== 'string' ||
        !/^[a-z][a-z0-9_]{0,95}$/.test(data.tool) || ['html_render', 'tool_call', 'request_secret'].includes(data.tool) ||
        this.direct.has(data.toolCallId) || this.mounted.has(data.toolCallId)) return;
    this.mounted.add(data.toolCallId);
    const tool = { toolCallId: 'ompt3-mcp-' + randomUUID(), toolName: 'mcp__t3-code__' + data.tool, args: {} };
    this.show({ ...tool, type: 'tool_execution_start' });
    this.show({ ...tool, type: 'tool_execution_end', isError: data.isError,
      result: { content: [], details: { server: 't3-code', tool: data.tool } } });
  }

  // Pi accepts one file per tool item. Keep the original aggregate result
  // (including errors), and emit display-only items for landed edits. Never
  // consult the worktree, resend a tool request or invent pruned snapshots.
  batch(frame, details, files) {
    const id = frame.toolCallId;
    if (typeof id !== 'string' || !id || this.batches.has(id) || frame.aborted ||
        (frame.isError && !details.rejected) || details.patch) return;
    this.batches.add(id);
    let budget = 4 * 1024 * 1024;
    for (const [i, entry] of files.entries()) {
      if (i >= 256 || budget <= 0) break;
      const file = filePatch(entry);
      if (!file) continue;
      budget -= Buffer.byteLength(file.patch);
      if (budget < 0) break;
      const tool = { toolName: 'edit', toolCallId: 'ompt3-edit-' + id + '-' + i,
        parentToolCallId: id, args: { path: file.path } };
      this.show({ ...tool, type: 'tool_execution_start' });
      this.show({ ...tool, type: 'tool_execution_end', isError: false, result: { content: [], details: file } });
    }
  }

  accept(frame) {
    if (frame.type === 'session_settled') {
      this.lastTodo = null;
      this.direct.clear();
      this.mounted.clear();
      this.rendered.clear();
      this.batches.clear();
    }
    if (frame.type === 'tool_execution_start' && /^mcp__t3[-_]code_{1,2}(?!tool_call$)[a-z]/.test(frame.toolName)) {
      this.direct.add(frame.toolCallId);
    }
    if (frame.type === 'tool_execution_end' && frame.toolName === 'todo' && !frame.isError && !frame.aborted) {
      const details = frame.result?.details;
      const message = todoInfo(details?.phases);
      if (message && message !== this.lastTodo && !details.uncommitted && details.op !== 'view') {
        this.lastTodo = message;
        this.show({ type: 'extension_ui_request', id: 'ompt3-todo-' + randomUUID(),
          method: 'notify', notifyType: 'info', message });
      }
    }
    const edit = editEvent(frame);
    if (edit) {
      this.show(edit);
      return true;
    }
    if (frame.type === 'tool_execution_end' && frame.toolName === 'edit') {
      const details = frame.result?.details;
      if (Array.isArray(details?.perFileResults)) this.batch(frame, details, details.perFileResults);
      // OMP also reports mixed outcomes inside one file. Its parent must
      // remain an error even when a subset of the edits reached disk.
      else if (frame.isError && details?.rejected && !(details.editedPaths?.length > 1 && !details.sourcePath)) {
        this.batch(frame, details, [details]);
      }
      return false;
    }
    if (frame.type !== 'extension_ui_request' || frame.method !== 'setWidget' ||
        !['ompt3-html-render', 'ompt3-mcp-result'].includes(frame.widgetKey)) return false;
    const line = frame.widgetLines?.[0];
    if (typeof line !== 'string' || line.length > 8192) return true;
    let data;
    try { data = JSON.parse(line); } catch { return true; }
    if (frame.widgetKey === 'ompt3-mcp-result') {
      this.mountedTool(data);
      return true;
    }
    if (!data || this.direct.has(data.toolCallId) || this.rendered.has(data.attachmentId)) return true;
    const { attachmentId, title, height, heights } = data;
    if (typeof attachmentId !== 'string' || !/^[a-zA-Z0-9_-]{1,256}$/.test(attachmentId) ||
        typeof title !== 'string' || title.length > 512 || !Number.isFinite(height)) return true;
    const htmlRender = { attachmentId, title, height };
    if (Array.isArray(heights) && heights.length <= 24 && heights.every(v =>
      Array.isArray(v) && v.length === 2 && Number.isInteger(v[0]) && v[0] > 0 && v[0] <= 10000 &&
      Number.isFinite(v[1]))) htmlRender.heights = heights;
    this.rendered.add(attachmentId);
    // Mounted tools run through bash, including after the shell call has
    // backgrounded. Preserve that original command row and its approval.
    const tool = { toolCallId: 'ompt3-html-' + randomUUID(), toolName: 'mcp__t3-code__html_render',
      args: { title, height } };
    this.show({ type: 'tool_execution_start', ...tool });
    this.show({ type: 'tool_execution_end', ...tool, isError: false, result: {
      content: [{ type: 'text', text: JSON.stringify({ htmlRender }) }],
      structuredContent: { htmlRender }, details: { server: 't3-code', tool: 'html_render' }
    } });
    return true;
  }
}

module.exports = { ToolEvents, relayT3Result, editEvent, editPatch };
