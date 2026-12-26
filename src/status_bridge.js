'use strict';

const { randomUUID } = require('node:crypto');
const { stripVTControlCharacters } = require('node:util');

// Pi's session statuses are replaceable. Never copy queue text, prompt
// contents or arbitrary widgets into them. Only text widgets explicitly
// named by the user can opt in. Reserve OMP/T3 protocol channels.
class StatusBridge {
  constructor(show, keys = process.env.OMPT3_WIDGET_KEYS || '') {
    this.show = show;
    this.current = new Map();
    this.keys = [...new Set(keys.split(',').map(k => k.trim())
      .filter(k => /^[\w.:-]{1,96}$/.test(k) && !/^(?:t3[-_:]|ompt3[-_:]|subagent-async$)/i.test(k)))].slice(0, 4);
  }

  set(key, text) {
    if (this.current.get(key) === text) return;
    if (text) this.current.set(key, text);
    else if (!this.current.delete(key)) return;
    this.show({ type: 'extension_ui_request', id: 'ompt3-status-' + randomUUID(), method: 'setStatus',
      statusKey: 'ompt3-' + key, statusText: text || '' });
  }

  side(active) {
    this.set('side', active ? 'OMP 旁问中' : '');
  }

  clear() {
    for (const key of this.current.keys()) this.set(key, '');
  }

  accept(frame) {
    if (frame.type === 'queue_update' && Array.isArray(frame.steering) && Array.isArray(frame.followUp)) {
      const steer = frame.steering.length, follow = frame.followUp.length;
      this.set('queue', steer || follow ? 'OMP 引导 ' + steer + ' · 追加 ' + follow : '');
    }
    if (frame.type === 'response' && frame.success && !frame.data?.cancelled &&
        ['new_session', 'open_session', 'switch_session', 'fork', 'branch', 'clear_context', 'navigate_tree'].includes(frame.command)) {
      this.clear();
    }
    if (frame.type !== 'extension_ui_request' || frame.method !== 'setWidget') return false;
    const index = this.keys.indexOf(frame.widgetKey);
    if (index === -1) return false;
    const lines = Array.isArray(frame.widgetLines) ? frame.widgetLines.slice(0, 8) : [];
    const text = lines.filter(line => typeof line === 'string').map(line =>
      stripVTControlCharacters(line.slice(0, 1024)).replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ').trim())
      .filter(Boolean).join(' · ').slice(0, 180);
    this.set('widget-' + index, text || '');
    return true;
  }
}

module.exports = { StatusBridge };
