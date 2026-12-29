'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execSync } = require('node:child_process');
const pkg = require('../package.json');
const { atomicWriteFileSync } = require('./frames.js');
const { launchOptions, resolveEdition } = require('./edition.js');
const { createSubagentPolicy, bridgeExtensionArgs } = require('./subagent_policy.js');

/**
 * Legacy tool list for versions without the verified task depth setting
 * and unknown versions. The host-valid subset of omp's built-in
 * registry except the in-process `task` spawner. The UI bridge translates
 * `ask` forms into Pi questions. Derived per launch by the pre-flight prune loop
 * (omp's validator names exactly which entries are unknown/unavailable on the
 * running host), so host and version differences self-correct. Setup-gated
 * plugins (python, notebook, browser, computer) are never in the registry.
 */
const DEFAULT_TOOLS = [
  'read', 'bash', 'edit', 'write', 'grep', 'glob', 'lsp', 'ast_edit',
  'debug', 'eval', 'find', 'wait', 'todo', 'web_search', 'ask'
];

/**
 * System-prompt appendix injected with delegation enforcement: routes
 * subagent-shaped work to T3's delegate_task MCP tool (isolated, openable
 * child threads).
 */
const DELEGATION_POLICY = [
  '## Delegation policy (this session runs inside T3 Code)',
  '',
  'In-process subagents are disabled in this session. When the user asks for subagents, delegates, reviewers, or parallel workers — or when a task is large enough to delegate — use the T3 `delegate_task` MCP tool.',
  'Each delegation becomes an isolated, openable T3 thread with its own provider scope; results return to this thread automatically.',
  'Do your own quick, direct work (reads, searches, edits, short commands) with your regular tools instead of delegating.',
  'Do not attempt to use an in-process `task`-style subagent tool: it is intentionally unavailable here.'
].join('\n');

// Preserve the precedence T3 expects when it sends two helper flags.
const helperActions = new Map([
  ['--version', 'version'], ['-v', 'version'], ['--help', 'help'], ['-h', 'help'],
  ['--check', 'check'], ['--setup-symlink', 'setup-symlink']
]);

function appendSystemPrompt(args, text) {
  if (!text) return;
  let found = false;
  for (const { name, index, parts } of launchOptions(args)) {
    if (name !== '--append-system-prompt') continue;
    const target = parts[0] === name ? index + 1 : index;
    args[target] = (args[target] || '') + '\n\n' + text;
    found = true;
  }
  if (!found) args.push('--append-system-prompt', text);
}

/**
 * Parses incoming CLI arguments and translates them for OMP execution.
 * @param {string[]} argv Raw argv slice (e.g. process.argv.slice(2))
 * @returns {{ action: string, ompArgs?: string[], edition?: string }}
 */
function parseArgs(argv, getVersion) {
  // Accept T3 provider maintenance without invoking a package manager.
  if (argv[0] === 'update') return { action: 'update' };

  // Only standalone options can trigger maintenance, never a prompt value
  // or text following the end-of-options marker.
  const helpers = Array.from(launchOptions(argv), option => option.parts[0])
    .filter(arg => helperActions.has(arg));
  if (helpers.length && helpers.length !== argv.length) {
    throw new Error(helpers[0] + ' cannot be combined with other arguments. Please run omp-t3 ' + helpers[0] + ' on its own');
  }
  for (const [flag, action] of helperActions) {
    if (helpers.includes(flag)) return { action };
  }

  // Expand the preset before constructing either launch path.
  const resolved = resolveEdition(argv);
  argv = resolved.args;
  const rewritten = [];
  let modeFound = false;
  let toolsFound = false;
  // A --no-tools session (the bare flag or --no-tools=true): omp 19.2.0+
  // forbids --extension/-e/--hook there, so the model policy cannot load.
  let noTools = false;
  // Whether any explicit --tools list names `task`, for the --no-tools guard.
  let toolsListHasTask = false;

  let tail = [];
  for (const { name, value, parts } of launchOptions(argv)) {
    if (name === '--') {
      tail = parts;
      break;
    }
    if (name === '--mode') {
      modeFound = true;
      if (parts[0] === name) rewritten.push('--mode', 'rpc-ui');
      else rewritten.push('--mode=rpc-ui');
      continue;
    }
    // Pi uses --offline for discovery. OMP uses it to restrict providers.
    if (parts[0] === '--offline') continue;
    if (name === '--tools') {
      toolsFound = true;
      toolsListHasTask ||= (value || '').split(',').some(tool => tool.trim() === 'task');
    }
    if (parts[0] === '--no-tools' || parts[0] === '--no-tools=true') noTools = true;
    rewritten.push(...parts);
  }

  // If no --mode was specified at all, default to rpc-ui
  if (!modeFound) {
    rewritten.unshift('--mode', 'rpc-ui');
  }

  // Delegate-enforcement (default on; OMPT3_DELEGATE_TASKS=0 opts out).
  // T3-mediated sessions must not spawn in-process subagents: the native
  // `task` tool is removed from the enabled set and the routing policy is
  // appended to the system prompt, so delegated/subagent work goes through
  // T3's delegate_task MCP tool (isolated, openable child threads).
  // Model restrictions are opt-in (OMPT3_SUBAGENT_ALLOWED_MODELS and
  // OMPT3_SUBAGENT_DISALLOWED_MODELS), independent of routing, explicit tool
  // lists, and readiness fallback. Keep them on every launch path — except
  // `--no-tools` (T3 Code's short-lived text-generation runs): omp 19.2.0+
  // rejects --extension there, so the guard hook cannot load, and with no
  // tools at all nothing can delegate — appending the policy text would only
  // tax every title/branch-name call. The one guardable hole is closed
  // below: an explicit list containing `task` fails the launch instead of
  // starting native subagents the policy cannot police.
  const modelPolicy = createSubagentPolicy();
  if (noTools && modelPolicy.active && toolsListHasTask) {
    throw new Error('--no-tools cannot enforce the subagent model policy: omp forbids --extension in a --no-tools session, so the native task tool cannot be guarded. Remove `task` from --tools or drop --no-tools.');
  }
  if (!noTools) {
    appendSystemPrompt(rewritten, modelPolicy.prompt);
    // Lite with routing off and no model lists is a stock OMP launch.
    const stock = resolved.edition === 'lite' && process.env.OMPT3_DELEGATE_TASKS === '0' && !modelPolicy.active;
    if (!stock) rewritten.push(...bridgeExtensionArgs(modelPolicy));
  }
  const fallbackArgs = rewritten.slice();
  const routeDelegation = !noTools && process.env.OMPT3_DELEGATE_TASKS !== '0' && !toolsFound;
  const taskOverlay = routeDelegation && nativeRegistrySupported(getVersion?.()) ? delegationOverlay() : undefined;
  const injectedTools = routeDelegation && !taskOverlay;
  if (routeDelegation) {
    if (injectedTools) rewritten.push('--tools', DEFAULT_TOOLS.join(','));
    appendSystemPrompt(rewritten, DELEGATION_POLICY);
  }

  // Opt-in subagent concurrency cap (OMPT3_MAX_SUBAGENTS). Without the env
  // var this adds nothing to either launch path.
  const capArgs = subagentCapArgs(process.env.OMPT3_MAX_SUBAGENTS);
  rewritten.push(...capArgs, ...tail);
  fallbackArgs.push(...capArgs, ...tail);

  return {
    action: 'proxy',
    edition: resolved.edition,
    ompArgs: rewritten,
    delegation: { injectedTools, fallbackArgs, taskOverlay }
  };
}

// Since the verified 19.8.14 release, a depth of zero excludes native
// task while OMP resolves tools from its own profile, project and overlays.
// Keep the independent tool_call / delegate_task model guards in both modes.
function nativeRegistrySupported(version) {
  const match = /^(?:omp\/)?(\d+)\.(\d+)\.(\d+)(?:\s|$)/i.exec(version?.trim() || '');
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major > 19 || major === 19 && (minor > 8 || minor === 8 && patch >= 14);
}

function delegationOverlay() {
  const cacheDir = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  const file = path.resolve(cacheDir, 'omp-t3', 't3-delegation-v1.yml');
  const content = 'task:\n  maxRecursionDepth: 0\n';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== content) atomicWriteFileSync(file, content);
  return file;
}

/**
 * Cache path for the shim-managed subagent-concurrency overlay, keyed by
 * the cap value: concurrent shims with the same cap share one immutable
 * file (no last-writer-wins), different caps get different files.
 */
function subagentOverlayPath(max) {
  const cacheDir = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(cacheDir, 'omp-t3', `subagent-limits-${max}.yml`);
}

/**
 * Builds the extra omp argv for the opt-in subagent concurrency cap.
 *
 * omp natively enforces `task.maxConcurrency` — its task-tool semaphore
 * queues excess spawns until a slot frees — and derives the
 * "Max N concurrent subagents; excess queue." line of its own system
 * prompt from the same setting. One repeatable `--config` overlay
 * therefore both enforces the cap and tells the lead agent about it.
 *
 * Returns [] unless `rawValue` is a plain decimal positive integer
 * (`/^\d+$/` that also fits in a safe integer — no `0x10`, no `1e3`, no
 * padded whitespace); an invalid value is warned about on stderr with the
 * value control-character-sanitized. One immutable file per cap (concurrent
 * shims with the same cap share it, no last-writer-wins), written
 * atomically so a concurrent reader never sees a torn file. If the cache
 * dir is unwritable the shim warns and launches WITHOUT the cap rather
 * than dying — availability over enforcement. `--config` is repeatable in
 * omp, so this never collides with user-passed overlays.
 * @param {string|undefined} rawValue process.env.OMPT3_MAX_SUBAGENTS
 * @returns {string[]} argv items to append ('--config', <path>)
 */
function subagentCapArgs(rawValue) {
  if (rawValue === undefined || rawValue === null || rawValue === '') return [];
  if (!/^\d+$/.test(rawValue) || Number(rawValue) < 1 || !Number.isSafeInteger(Number(rawValue))) {
    const shown = String(rawValue).replace(/[\u0000-\u001f\u007f]/g, '?');
    console.error(`[omp-t3] Ignoring OMPT3_MAX_SUBAGENTS='${shown}': expected a plain positive integer (e.g. 5).`);
    return [];
  }
  const max = Number(rawValue);
  try {
    const overlayPath = subagentOverlayPath(max);
    fs.mkdirSync(path.dirname(overlayPath), { recursive: true });
    atomicWriteFileSync(overlayPath, `task:\n  maxConcurrency: ${max}\n`);
    return ['--config', overlayPath];
  } catch (err) {
    console.error(`[omp-t3] OMPT3_MAX_SUBAGENTS=${max} ignored: cannot write the config overlay (${err.message}); launching without the cap.`);
    return [];
  }
}

/**
 * Resolves the path to the real omp executable.
 * @returns {string} Absolute path to omp binary
 */
function resolveOmpPath() {
  if (process.env.OMP_PATH && fs.existsSync(process.env.OMP_PATH)) {
    return process.env.OMP_PATH;
  }

  // Try which/where
  try {
    const whichCmd = process.platform === 'win32' ? 'where.exe omp.exe' : 'which omp';
    const resolved = execSync(whichCmd, { encoding: 'utf8', windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }).trim().split(/\r?\n/)[0];
    if (resolved && fs.existsSync(resolved)) {
      return resolved;
    }
  } catch {
    // Ignore and fallback to well-known locations
  }

  const commonLocations = [
    ...(process.platform === 'win32'
      ? [path.join(os.homedir(), 'AppData', 'Local', 'omp', 'omp.exe'),
        path.join(process.env.LOCALAPPDATA || os.homedir(), 'omp', 'omp.exe')]
      : []),
    '/home/linuxbrew/.linuxbrew/bin/omp',
    '/opt/homebrew/bin/omp',
    '/usr/local/bin/omp',
    '/usr/bin/omp'
  ];

  for (const loc of commonLocations) {
    if (fs.existsSync(loc)) {
      return loc;
    }
  }

  throw new Error('Could not locate "omp" binary in PATH or standard directories. Please set OMP_PATH environment variable.');
}

/**
 * Derives the shim's version identity from package.json.
 *
 * Version scheme: the first three segments are the upstream Pi release this
 * shim targets. A fresh base drop is plain `X.Y.Z`; later iterations of the
 * same base append `X.Y.Z-<N>` (npm-legal; npm rejects literal `1.3.0.1`).
 *
 * T3 Code compares line 1 of `--version` with the newest Pi release it knows
 * about, so we report the Pi base alone on line 1.
 * @param {string} [version] package.json version
 * @returns {{ piBase: string, iteration: string, full: string } | null}
 */
function shimVersionInfo(version = pkg.version) {
  const m = /^(\d+\.\d+\.\d+)(?:-(\d+))?$/.exec(version);
  if (!m) return null;
  return { piBase: m[1], iteration: m[2] || '0', full: version };
}

module.exports = {
  parseArgs,
  resolveOmpPath,
  shimVersionInfo,
  subagentOverlayPath,
  subagentCapArgs
};
