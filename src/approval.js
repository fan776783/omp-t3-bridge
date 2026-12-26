'use strict';

// T3's "accept for session" key is title + message. Keep every byte of
// the command or path and never collapse a grant choice to a boolean.
function binaryApproval(request) {
  const { method, title, options, approval } = request;
  if (method !== 'select' || typeof title !== 'string' || !title.startsWith('Allow tool: ') ||
      (approval !== undefined && approval !== true) ||
      !Array.isArray(options) || options.length !== 2 ||
      !['Approve', 'Approve Once'].includes(options[0]) || options[1] !== 'Deny') return null;

  const split = title.indexOf('\n');
  const first = (split < 0 ? title : title.slice(0, split)).replace(/\r$/, '');
  if (!first.slice('Allow tool: '.length).trim()) return null;
  const body = split < 0 ? '' : title.slice(split + 1);
  const extra = typeof request.message === 'string' ? request.message : '';
  const message = body && extra ? body + '\n' + extra : body || extra;
  return { method: 'confirm', title: first, message: message || first };
}

function approvalAnswer(request, reply) {
  if ((reply.cancelled !== undefined && reply.cancelled !== false) ||
      typeof reply.confirmed !== 'boolean' ||
      Object.keys(reply).some(key => !['type', 'id', 'confirmed', 'cancelled'].includes(key))) {
    return { cancelled: true };
  }
  return { value: request.options[reply.confirmed ? 0 : 1] };
}

module.exports = { binaryApproval, approvalAnswer };
