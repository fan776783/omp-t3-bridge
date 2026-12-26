'use strict';

const { readLines } = require('./line_reader.js');
const { RpcTransport, FRAME_BYTES } = require('./rpc_v2.js');
const { UiBridge } = require('./ui_bridge.js');
const { spawn } = require('node:child_process');
const { stripProviderPrefix, ompAgentDir } = require('./frames.js');
const { SettlementTracker } = require('./settlement.js');
const { HoldOpenTracker } = require('./notices.js');
const { ModelCatalogManager } = require('./model_catalog.js');
const { SubagentBridge } = require('./subagent.js');
const { CommandBridge } = require('./commands.js');
const { OmpCommands, extraCommands } = require('./omp_commands.js');
const { ToolEvents } = require('./tool_events.js');
const { StatusBridge } = require('./status_bridge.js');
const { navigationStore } = require('./navigation_store');
const { launchOptions } = require('./edition.js');
const { resolveOmpPath } = require('./cli.js');
const { ContractDoctor } = require('./doctor.js');
const pkg = require('../package.json');

// OMP delivers job results back to the model as custom messages, including
// instructions for resuming the job. Only omit those records on the Pi side.
function isJobDelivery(message) {
  return message?.role === 'custom' && message.customType === 'async-result';
}

function visibleFrame(frame) {
  switch (frame.type) {
    case 'message_start':
    case 'message_update':
    case 'message_end':
      return isJobDelivery(frame.message) ? null : frame;
    case 'agent_end':
      break;
    case 'response':
      if (!frame.success || (frame.command !== 'get_messages' && frame.command !== 'get_messages_page')) {
        return frame;
      }
      break;
    default:
      return frame;
  }
  const payload = frame.type === 'response' ? frame.data : frame;
  if (!Array.isArray(payload?.messages) || !payload.messages.some(isJobDelivery)) return frame;
  const filtered = { ...payload, messages: payload.messages.filter(message => !isJobDelivery(message)) };
  return payload === frame ? filtered : { ...frame, data: filtered };
}

/**
 * Creates the bidirectional stdio proxy pipeline.
 */
function createProxyPipeline(options) {

  const {
    clientIn,
    clientOut,
    childIn,
    childOut,
    settlementTracker = new SettlementTracker(),
    doctor = new ContractDoctor({ shimVersion: pkg.version }),
    modelManager = new ModelCatalogManager(() => doctor.reportDiscoveryFailure()),
    subagentBridge = new SubagentBridge({ nativeCards: process.env.OMPT3_SUBAGENT_CARDS !== '0' }),
    commandBridge = new CommandBridge({ extra: extraCommands, agentDir: modelManager.agentDir }),
    ompPath = 'omp'
  } = options;

  let stopClient, stopChild;
  const send = frame => childIn.write(JSON.stringify(frame) + '\n');
  const show = frame => clientOut.write(JSON.stringify(frame) + '\n');
  const ui = new UiBridge(show, send);
  const statuses = new StatusBridge(show);
  const local = new OmpCommands({ send, show, catalog: commandBridge, recentAgents: subagentBridge.recentAgents,
    edition: options.edition,
    onSide: active => statuses.side(active),
    navigation: navigationStore(), release: frame => downstream(JSON.stringify(frame), frame) });
  const tools = new ToolEvents(show);
  const warn = reason => console.error('[omp-t3] RPC: ' + reason);
  const transport = new RpcTransport({
    send, deliver: downstream, warn,
    onProtocol(version) {
      if (process.env.OMPT3_DIAGNOSTICS === '1') console.error('[omp-t3] negotiated v' + version);
    }
  });
  doctor.onProbe = send;
  // Recovered completions must take the normal path too: respect an active
  // side question, close pending cards and clear the run's hold-open state.
  const recovered = { type: 'session_settled' };
  doctor.onSynth = () => downstream(JSON.stringify(recovered), recovered);
  doctor.onNotice = (line) => clientOut.write(line);
  // Hold-open notices: the tracker writes notify frames to the consumer
  // while the run is kept open for pending async work; the subagent bridge
  // supplies the only count the bridge can state honestly.
  const holdOpen = new HoldOpenTracker((line) => clientOut.write(line));
  settlementTracker.pendingSubagents = () => subagentBridge.pendingCount();
  settlementTracker.onHoldOpen = (info) => {
    holdOpen.tick(info);
    // Settlement is withheld for pending work: also reconcile the live
    // child list so the hold-open count and card details stay truthful.
    requestSubagentRefresh();
  };
  // Interrupt translation: terminalize tracked subagents for T3 and
  // hard-cancel omp-side children BEFORE the settle synthesis runs - after
  // agent_settled T3's Pi adapter drops every frame, so this is the only
  // window in which the cards can reach their terminal state.
  settlementTracker.onAbort = () => {
    ui.clear();
    const sweep = subagentBridge.abortSweep();
    for (const line of sweep.toClient) clientOut.write(line);
    for (const line of sweep.toOmp) childIn.write(line);
  };
  // Post-abort cancellation window: children that surface AFTER the sweep
  // are cancelled the moment the bridge observes them (direct omp write).
  // A write after omp's stdin ended emits a stream error: observe it once
  // so a late window-cancel can never kill the shim.
  if (typeof childIn.on === 'function') {
    childIn.on('error', (err) => {
      console.error(`[omp-t3] omp stdin write failed (window cancel or late frame): ${err.message}`);
    });
  }
  subagentBridge.onOmpLine = (line) => childIn.write(line);
  // Reconciliation against omp's authoritative live child list
  // (get_subagents): heals missed events and refreshes card details.
  const requestSubagentRefresh = () => {
    const line = subagentBridge.refreshRequest();
    if (line) childIn.write(line);
  };
  let clientEofHandled = false;
  function endInput() {
    if (clientEofHandled) return;
    clientEofHandled = true;
    doctor.cancelSettle();
    if (typeof childIn.end === 'function') childIn.end();
  }

  function start() {
    stopClient = readLines(clientIn, {
      maxBytes: 232084864, onLine: upstream, onError: warn
    });
    clientIn.once('end', endInput);
    clientIn.once('close', endInput);
    stopChild = readLines(childOut, {
      maxBytes: FRAME_BYTES,
      onLine: line => transport.accept(line),
      onError: reason => transport.reset(reason)
    });
  }

  function upstream(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let frame;
    try { frame = JSON.parse(trimmed); } catch {
      if (trimmed.includes('extension_ui_response')) return warn('invalid-ui-response');
      return childIn.write(line + '\n');
    }
    if (!frame || typeof frame.type !== 'string') return childIn.write(line + '\n');
    if (frame.type === 'extension_ui_response') {
      if (!local.uiResponse(frame) && !ui.response(frame)) childIn.write(line + '\n');
      return;
    }
    const delivery = local.delivery(frame);
    if (delivery) {
      frame = delivery;
      line = JSON.stringify(frame);
    } else if (local.upstream(frame)) return;

    if (['prompt', 'abort', 'abort_and_prompt', 'steer', 'follow_up', 'open_session',
      'new_session', 'switch_session', 'fork', 'branch', 'clear_context'].includes(frame.type)) {
      doctor.cancelSettle();
    }
    // 1. Notify settlement tracker of incoming turn commands; a manual
    //    compact request also synthesizes a downstream compaction_start
    //    (omp's manual compact emits no compaction events of its own).
    const upstreamResult = settlementTracker.handleUpstreamFrame(trimmed, frame);
    if (upstreamResult && upstreamResult.emit) {
      clientOut.write(upstreamResult.emit);
    }
    // A plain prompt starts a fresh turn: disarm the post-abort
    // cancellation window (children spawned for THIS prompt are
    // legitimate work). abort_and_prompt needs no disarm here — its
    // window is provenance-scoped (only pre-abort calls' children are
    // cancelled), so it can stay armed across the new turn without
    // touching the new turn's spawns. Runs after handleUpstreamFrame so
    // the sweep arms before any disarm.
    if (frame.type === 'prompt') {
      subagentBridge.disarmAbort();
    }

    // 2. Intercept get_available_models
    if (frame.type === 'get_available_models') {
      const modelResult = modelManager.handleUpstreamFrame(trimmed, ompPath, frame);
      if (modelResult.intercepted && modelResult.response) {
        clientOut.write(modelResult.response);
        return;
      }
    }

    // 3. Serve get_commands from OMP's live catalog (translated to the Pi
    //    dialect) instead of an empty list — this populates T3's `/` and `$`
    //    menus with OMP's builtins and skills.
    if (frame.type === 'get_commands') {
      // Echo the id with its original JSON type — T3 correlates by value.
      const reqId = frame.id ?? '1';
      commandBridge.answerGetCommands(
        reqId,
        (refreshLine) => childIn.write(refreshLine),
        (answer) => clientOut.write(answer)
      );
      return;
    }

    // 4. Restore the OMP provider and normalize legacy double prefixes.
    if (frame.type === 'set_model' && frame.provider && typeof frame.modelId === 'string') {
      const selected = modelManager.picker?.selection(frame, ompPath);
      if (selected && selected !== frame) return send(selected);
      const modelId = stripProviderPrefix(frame.modelId, frame.provider);
      if (modelId !== frame.modelId) return send({ ...frame, modelId });
    }

    // 5. Byte-preserving transparent passthrough
    childIn.write(line + '\n');
  }

  function downstream(line, frame) {
    if (frame.type === 'response' && doctor.consumeSettleProbe(frame)) return;
    if (frame.type === 'session_settled' || frame.type === 'agent_start' || frame.type === 'queue_update') {
      // Cancel even if a side question buffers the actual completion.
      doctor.observeDownstream(frame);
    }
    if (frame.type === 'session_settled' && settlementTracker.settledThisCycle) return;
    const visible = visibleFrame(frame);
    if (!visible) return;
    if (visible !== frame) {
      frame = visible;
      line = JSON.stringify(frame);
    }
    if (statuses.accept(frame)) return;
    if (tools.accept(frame)) return;
    if (local.downstream(frame)) return;
    if (frame.type === 'session_settled') {
      const closed = subagentBridge.flushCards();
      if (closed) clientOut.write(closed);
    }
    if ((local.pending || local.side) && frame.type === 'response' && frame.command === 'get_state' && frame.success && frame.data) {
      // The main OMP agent reports idle during a side question. Do not let
      // Pi's idle probe close its stream before the final btw_record.
      frame.data.pendingMessageCount = (frame.data.queuedMessageCount || 0) + 1;
      line = JSON.stringify(frame);
    }
    if (frame.type === 'notice' && frame.source === 'loop' && typeof frame.message === 'string') {
      show({ type: 'extension_ui_request', method: 'notify', message: frame.message,
        notifyType: ['warning', 'error'].includes(frame.level) ? frame.level : 'info' });
      return;
    }
    if (frame.type === 'extension_ui_request') {
      if (!ui.request(frame)) clientOut.write(line + '\n');
      return;
    }
    const reply = modelManager.picker?.response(frame, ompPath);
    if (reply && reply !== frame) {
      // Settlement adds pendingMessageCount to the parsed get_state frame.
      frame = reply;
      line = JSON.stringify(frame);
    }
    const trimmed = line.trim();

    // 0.2 The subscription confirmation means omp's subagent event bus is
    //     now live: reconcile once against the authoritative snapshot so
    //     children spawned before the subscription are not invisible.
    if (frame.type === 'response' && frame.command === 'set_subagent_subscription') {
      requestSubagentRefresh();
    }

    // 1. Check settlement tracker (session_settled -> agent_settled, prompt_result)
    const settleResult = settlementTracker.handleDownstreamFrame(trimmed, frame);
    // A mid-turn attach or interrupt may have already emitted the terminal.
    if (frame.type === 'prompt_result' && !clientEofHandled && !settlementTracker.settledThisCycle && !local.held) {
      doctor.observeDownstream(frame);
    }
    if (settleResult.handled) {
      if (!settleResult.suppress && settleResult.emit) {
        clientOut.write(settleResult.emit);
        if (settleResult.emit.includes('"agent_settled"')) {
          // Recovery is not evidence that this version emitted the promised event.
          if (frame !== recovered) doctor.noteSettled();
          // The run finalized: the next hold interval starts fresh.
          holdOpen.clear();
        }
      }
      return;
    }

    // 2. Check command bridge (catalog pushes, injected refresh responses,
    //    local command_output -> rendered turn output)
    const cmdResult = commandBridge.handleDownstreamFrame(trimmed, frame);
    if (cmdResult.handled) {
      if (cmdResult.emit) {
        clientOut.write(cmdResult.emit);
      }
      return;
    }

    // 3. Check subagent bridge (subagent_* events, task tool-card
    //    status lines, and responses to bridge-injected ompt3-sub-* RPC)
    if (frame.type === 'response') {
      const bridgeResp = subagentBridge.handleBridgeResponse(frame);
      if (bridgeResp.handled) {
        if (bridgeResp.emit) clientOut.write(bridgeResp.emit);
        return;
      }
    }
    const subResult = subagentBridge.handleDownstreamFrame(trimmed, frame);
    if (subResult.handled) {
      if (subResult.line) clientOut.write(subResult.line);
      // A new task tool call opened, or an ambiguous child update was
      // withheld: reconcile against omp's authoritative snapshot —
      // it carries explicit parents and can attribute the withheld child.
      if (subResult.taskStarted || subResult.refreshRequested) requestSubagentRefresh();
      return;
    }

    // 4. Byte-preserving transparent passthrough (diffs, streaming tokens, dialogs, usage)
    clientOut.write(line + '\n');
  }

  function stop() {
    // Cancel a pending command-catalog refresh first: its timer must not
    // fire into closed interfaces.
    commandBridge.dispose();
    local.dispose();
    stopClient?.();
    clientIn.pause();
    stopChild?.();
    clientIn.off('end', endInput);
    clientIn.off('close', endInput);
    endInput();
    ui.clear();
    transport.reset();
    doctor.stop();
  }


  return {
    start,
    stop,
    settlementTracker,
    modelManager,
    subagentBridge,
    commandBridge
  };
}

/**
 * Spawns OMP child process and starts proxying standard I/O.
 * @param {string[]} ompArgs Arguments to pass to omp
 * @param {{ t3ExtensionPath?: string, taskOverlay?: string, edition?: string }} [options] When the launched T3
 *   extension is the shim-managed adapted copy, its path replaces the
 *   incoming T3_PI_MCP_EXTENSION_PATH so the extension's own tool-ownership
 *   identity check keeps matching the file omp actually loaded.
 */
function spawnAndProxy(ompArgs, options = {}) {
  const ompPath = resolveOmpPath();

  const doctor = new ContractDoctor({ shimVersion: pkg.version });
  const modelManager = new ModelCatalogManager(() => doctor.reportDiscoveryFailure(), ompArgs);
  const childEnv = {
    ...process.env,
    PI_CODING_AGENT_DIR: ompAgentDir()
  };
  if (options.t3ExtensionPath) {
    childEnv.T3_PI_MCP_EXTENSION_PATH = options.t3ExtensionPath;
  }
  let child;
  try {
    // Keep the task-only overlay out of model discovery and its cache key.
    const launchArgs = ompArgs.slice();
    if (options.taskOverlay) {
      const tail = [...launchOptions(ompArgs)].find(option => option.name === '--');
      launchArgs.splice(tail?.index ?? launchArgs.length, 0, '--config', options.taskOverlay);
    }
    child = spawn(ompPath, launchArgs, {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'inherit'],
      env: childEnv
    });
  } catch (err) {
    throw new Error(`Failed to spawn omp child process (${ompPath}): ${err.message}`, { cause: err });
  }
  // Start discovery asynchronously only after the executable can launch.
  modelManager.prewarm(ompPath);

  const pipeline = createProxyPipeline({
    clientIn: process.stdin,
    clientOut: process.stdout,
    childIn: child.stdin,
    childOut: child.stdout,
    edition: options.edition,
    modelManager,
    doctor,
    ompPath
  });
  doctor.init(ompPath, options.ompVersion);

  pipeline.start();

  // Propagate termination signals to child process
  const forwardSignal = (sig) => {
    if (child && !child.killed) {
      try {
        child.kill(sig);
      } catch {
        // Child might have already exited
      }
    }
  };

  process.on('SIGINT', () => forwardSignal('SIGINT'));
  process.on('SIGTERM', () => forwardSignal('SIGTERM'));
  process.on('SIGHUP', () => forwardSignal('SIGHUP'));

  // Clean shutdown when child process exits
  child.on('close', (code, signal) => {
    pipeline.stop();
    if (signal) {
      process.kill(process.pid, signal);
    } else {
      process.exitCode = code ?? 0;
    }
  });

  child.on('error', (err) => {
    console.error(`[omp-t3] Failed to spawn omp child process (${ompPath}):`, err);
    process.exit(1);
  });
}

module.exports = {
  createProxyPipeline,
  spawnAndProxy
};
