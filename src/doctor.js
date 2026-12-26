'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { notifyFrame } = require('./notices.js');
const { atomicWriteFileSync } = require('./frames.js');

const NOTICE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const SETTLE_WATCHDOG_MS = 15_000; // omp writes session_settled promptly after a settled prompt_result

// Module-level so every doctor instance shares one notify id sequence; ids
// are diagnostic only (the consumer's notify path ignores them), but keeping
// them unique per process avoids confusing log correlation.
let noticeSeq = 0;

function parseVersion(output) {
  return /\bv?(\d+\.\d+\.\d+)\b/.exec(output || '')?.[1] || null;
}

function statePath() {
  const stateHome = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(stateHome, 'omp-t3-bridge', 'contract-state.json');
}

function loadState() {
  try {
    const { lastGood, notices } = JSON.parse(fs.readFileSync(statePath(), 'utf8'));
    return { lastGood: lastGood || null, notices: notices || {} };
  } catch {
    return { lastGood: null, notices: {} };
  }
}

function saveState(state) {
  try {
    fs.mkdirSync(path.dirname(statePath()), { recursive: true });
    // Atomic: several shims share this file, and a torn write would cost the
    // last-good record or a notification timestamp.
    atomicWriteFileSync(statePath(), JSON.stringify(state, null, 2));
  } catch {
    // State is best-effort; never block frame flow on it
  }
}
/**
 * Watches the OMP<->T3 contract at runtime. On every cleanly settled turn it
 * records the running OMP/shim versions as "last known good". If OMP breaks a
 * contract promise (e.g. stops emitting session_settled after announcing it),
 * or model discovery dies, it tells the user which side changed and how to
 * roll back. Diagnostics stay local.
 */
class ContractDoctor {

  constructor(options = {}) {
    this.ompPath = options.ompPath || null;
    this.ompVersion = options.ompVersion || null;
    this.shimVersion = options.shimVersion || null;
    this.watchdogMs = options.watchdogMs || SETTLE_WATCHDOG_MS;
    this.probeMs = options.probeMs ?? 250;
    this.probePrefix = 'ompt3-settle-' + randomUUID() + '-';
    this.probeSeq = 0;
    this.probeTimer = null;
    this.state = loadState();
    this.settleTimer = null;
    this.pendingSettle = null;
    this._execFile = options.execFile || execFile;
    this._probedOmp = false;
    // In-thread notice hook. When set, a drift report
    // additionally writes an extension_ui_request notify frame to the
    // consumer. Only set by the proxy, and only honored for reports that
    // happen while a turn is active (the watchdog) — discovery failures run
    // before any turn exists, where the consumer renders nothing.
    this.onNotice = null;
  }

  /** Wires runtime context after the omp child is resolved. */
  init(ompPath, ompVersion, shimVersion) {
    this.ompPath = ompPath;
    this.ompVersion = parseVersion(ompVersion) || this.ompVersion;
    this.shimVersion = shimVersion || this.shimVersion;
    this._probeOmpVersion();
  }

  /**
   * Resolves omp's version with one asynchronous subprocess per process, so
   * the frame thread never waits on it. A failed probe is final: the doctor
   * then runs version-less (drift signatures fall back to "unknown"), because
   * a binary whose `--version` hangs or dies yields no usable answer to
   * retry against.
   */
  _probeOmpVersion() {
    if (this.ompVersion || !this.ompPath || this._probedOmp) return;
    this._probedOmp = true;
    this._execFile(this.ompPath, ['--version'], { timeout: 4000, windowsHide: true }, (err, stdout) => {
      if (err) {
        this.ompVersion = null;
        return;
      }
      this.ompVersion = parseVersion(stdout);
    });
  }

  /**
   * The cached omp version, or null while unknown. Never runs a subprocess:
   * version lookups must not stall the frame path they diagnose.
   * @returns {string | null}
   */
  currentOmpVersion() {
    return this.ompVersion;
  }

  /**
   * Records the running versions as the last known good configuration.
   * Called whenever a turn settles cleanly. The state file is rewritten only
   * when the recorded versions change — every settled turn would otherwise
   * rewrite the same fact for the lifetime of the session.
   */
  noteSettled() {
    const ompVersion = this.currentOmpVersion();
    if (!ompVersion) return;
    if (
      this.state.lastGood &&
      this.state.lastGood.ompVersion === ompVersion &&
      this.state.lastGood.shimVersion === (this.shimVersion || null)
    ) return;
    this.state.lastGood = {
      ompVersion,
      shimVersion: this.shimVersion || null,
      at: Date.now()
    };
    saveState(this.state);
  }

  /**
   * Observes a downstream frame. Arms the settle watchdog when OMP announces
   * the session is already done (prompt_result.sessionSettled === true) and
   * confirms it when session_settled arrives; when the watchdog fires it
   * synthesizes the missing settle itself through onSynth.
   * @param {string|object} frame Raw JSON line or parsed downstream frame
   */
  observeDownstream(frame) {
    if (typeof frame === 'string') {
      try { frame = JSON.parse(frame); } catch { return; }
    }
    if (frame?.type === 'session_settled' || frame?.type === 'agent_start' ||
        (frame?.type === 'queue_update' && (frame.steering?.length || frame.followUp?.length))) {
      return this.cancelSettle();
    }
    if (frame?.type !== 'prompt_result' || frame.agentInvoked !== true) return;
    this.cancelSettle();
    if (frame.sessionSettled !== true) return;
    this.pendingSettle = { status: frame.status || 'completed' };
    this.settleTimer = setTimeout(() => this.onSettleWatchdog(), this.watchdogMs);
    // Some OMP builds omit the final event. Ask only if the usual pair
    // didn't arrive, and use an id the next turn can never inherit.
    if (this.onProbe) {
      this.probeTimer = setTimeout(() => {
        const id = this.probePrefix + ++this.probeSeq;
        this.pendingSettle.probeId = id;
        this.onProbe({ type: 'get_state', id });
      }, this.probeMs);
    }
  }

  consumeSettleProbe(frame) {
    if (typeof frame.id !== 'string' || !frame.id.startsWith(this.probePrefix)) return false;
    // Consume obsolete replies too, but never use one to end a later turn.
    if (frame.id !== this.pendingSettle?.probeId || frame.command !== 'get_state' ||
        frame.success !== true || !frame.data) return true;
    const state = frame.data;
    if (state.isSettled === false || state.isStreaming || state.isCompacting || state.isRetrying ||
        state.hasPendingAsyncWork || state.queuedMessageCount > 0 || state.pendingMessageCount > 0 ||
        state.queuedMessages?.steering?.length || state.queuedMessages?.followUp?.length) {
      this.cancelSettle();
    } else if (state.isSettled === true) {
      const aborted = this.pendingSettle.status === 'aborted';
      this.cancelSettle();
      this.onSynth?.(JSON.stringify({ type: 'agent_settled', aborted }) + '\n');
    }
    return true;
  }

  cancelSettle() {
    clearTimeout(this.settleTimer);
    clearTimeout(this.probeTimer);
    this.settleTimer = null;
    this.probeTimer = null;
    this.pendingSettle = null;
  }

  onSettleWatchdog() {
    if (!this.pendingSettle) return;
    const { status } = this.pendingSettle;
    this.cancelSettle();
    this.report({
      signature: `settle-missing:${this.currentOmpVersion() || 'unknown'}`,
      title: 'OMP ' + (this.currentOmpVersion() || '?') + ' stopped emitting session_settled after a settled prompt_result'
    });
    const settleLine = JSON.stringify({ type: 'agent_settled', aborted: status === 'aborted' }) + '\n';
    if (typeof this.onSynth === 'function') this.onSynth(settleLine);
  }

  reportDiscoveryFailure() {
    // Provide context without logging raw provider errors, paths or credentials.
    this.report({ title: 'Model discovery failed with OMP ' + (this.currentOmpVersion() || '?') });
  }

  // Always log locally. Only notify an active turn once per signature per day.
  report({ title, signature }) {
    const lastGood = this.state.lastGood;
    const lines = [
      'omp-t3: underlying contract changed! ' + title,
      lastGood
        ? '  Last known good: omp/' + lastGood.ompVersion + ' with bridge ' + (lastGood.shimVersion || '?')
        : '  Last known good: none recorded yet',
      '  Check the installed versions and roll back to a known working pair if needed.',
      '  Diagnostics remain local.'
    ];
    process.stderr.write(lines.join('\n') + '\n');

    if (!signature || !this.onNotice) return;
    const now = Date.now();
    if (now - (this.state.notices[signature] || 0) < NOTICE_INTERVAL_MS) return;
    this.state.notices[signature] = now;
    saveState(this.state);
    this.onNotice(notifyFrame(++noticeSeq, 'omp-t3 contract drift: ' + title));
  }

  stop() {
    this.cancelSettle();
  }
}

module.exports = { ContractDoctor, statePath };
