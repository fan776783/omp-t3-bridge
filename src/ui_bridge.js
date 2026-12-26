'use strict';

const { randomUUID } = require('node:crypto');
const { binaryApproval, approvalAnswer } = require('./approval.js');
const { FormSession } = require('./form_session.js');

class UiBridge {
  constructor(show, send) {
    this.show = show;
    this.send = send;
    this.native = new Set();
    this.approvals = new Map();
    this.forms = new Map();
    this.active = null;
  }

  clear() {
    this.native.clear();
    this.approvals.clear();
    this.forms.clear();
    this.active = null;
  }

  ask(request, id, question) {
    this.show({ type: 'extension_ui_request', id, timeout: request.timeout, ...question });
  }

  finish(request, result) {
    this.send({ type: 'extension_ui_response', id: request.id, ...result });
  }

  warn(message) {
    this.show({ type: 'extension_ui_request', id: 'ompt3-notice-' + randomUUID(),
      method: 'notify', notifyType: 'warning', message });
  }

  request(frame) {
    const { method, id, targetId } = frame;
    if (method === 'cancel') {
      this.native.delete(targetId);
      for (const [key, request] of this.approvals) {
        if (request.id === targetId) this.approvals.delete(key);
      }
      this.forms.delete(targetId);
      if (this.active && this.active.request.id === targetId) {
        this.active = null;
        this.advance();
      }
      return true;
    }
    if (typeof id !== 'string' || !id) return false;
    if (method === 'password' || method === 'secret' ||
        (['input', 'editor', 'ask', 'form'].includes(method) &&
          (frame.password === true || frame.secret === true || frame.masked === true))) {
      this.warn('此请求需要保密输入，已取消。请使用对应工具的安全凭据设置。');
      this.finish(frame, { cancelled: true });
      return true;
    }
    const approval = binaryApproval(frame);
    if (approval) {
      const key = 'ompt3-appr-' + randomUUID();
      this.approvals.set(key, frame);
      this.ask(frame, key, approval);
      return true;
    }
    if (method === 'form' || method === 'ask') {
      if (!this.forms.has(id)) this.forms.set(id, frame);
      if (!this.active) this.advance();
      return true;
    }
    if (['confirm', 'select', 'input', 'editor'].includes(method)) this.native.add(id);
    return false;
  }

  // Only the current question can accept a reply. Rotate its id even on
  // validation retries so a late click cannot answer the next question.
  advance(reply) {
    while (this.forms.size) {
      const request = this.forms.values().next().value;
      let step;
      try {
        if (!this.active) {
          this.active = { request, form: new FormSession(request) };
          step = this.active.form.next();
        } else {
          step = this.active.form.answer(reply);
        }
      } catch {
        step = { result: { cancelled: true } };
      }
      if (step.question) {
        this.active.key = 'ompt3-form-' + randomUUID();
        this.ask(request, this.active.key, step.question);
        return;
      }
      this.forms.delete(request.id);
      this.active = null;
      if (step.notice) this.warn(step.notice);
      this.finish(request, step.result);
    }
  }

  response(reply) {
    const { id } = reply;
    const approval = this.approvals.get(id);
    if (approval) {
      this.approvals.delete(id);
      this.finish(approval, approvalAnswer(approval, reply));
    } else if (this.active && id === this.active.key) {
      this.advance(reply);
    } else {
      // Unknown, cancelled and duplicate answers have no live OMP recipient.
      return !this.native.delete(id);
    }
    return true;
  }
}

module.exports = { UiBridge };
