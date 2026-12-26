'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { launchOptions } = require('./edition.js');
const { PickerModels } = require('./picker_models.js');
const { atomicWriteFileSync, parseFrame, ompAgentDir, stripProviderPrefix } = require('./frames.js');

// "omp --profile work models --json" works. Appending --profile to the
// models subcommand does not. Only forward catalog-related launch options.
function discoveryOptions(argv = [], env = process.env) {
  let profile = env.OMP_PROFILE || '';
  const config = [];
  for (const { name, value } of launchOptions(argv)) {
    if (name === '--profile') profile = value || '';
    if (name === '--config' && value) config.push(path.resolve(value));
  }
  const args = [...(profile ? ['--profile', profile] : []), 'models', '--json',
    ...config.flatMap(file => ['--config', file])];
  const agent = env.PI_CODING_AGENT_DIR ? path.resolve(env.PI_CODING_AGENT_DIR) : ompAgentDir();
  const agentDir = profile && /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(profile)
    ? path.join(os.homedir(), '.omp', 'profiles', profile, 'agent') : agent;
  const scoped = profile || config.length || agent !== path.join(os.homedir(), '.omp', 'agent');
  const suffix = scoped ? '-' + createHash('sha256').update(JSON.stringify([agent, profile, config])).digest('hex').slice(0, 20) : '';
  return { args, file: 'models' + suffix + '.json', agentDir };
}

function modelsPersistPath(file) {
  const cacheDir = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(cacheDir, 'omp-t3', file);
}

class ModelCatalogManager {
  /**
   * @param {((err: Error) => void) | null} [onError] Invoked when live
   *   discovery fails and nothing (not even a persisted catalog) can serve.
   */
  constructor(onError = null, argv = [], env = process.env) {
    this.onError = onError;
    this.picker = new PickerModels(ompPath => this.getModels(ompPath), env);
    const discovery = discoveryOptions(argv, env);
    this.args = discovery.args;
    this.agentDir = discovery.agentDir;
    this.persistPath = modelsPersistPath(discovery.file);
    this.cachedModels = null;
    this.lastFetchTime = 0;
    this.cacheTtlMs = 60 * 1000; // 1 minute in-memory cache
    this.servingStale = false; // true when the served list is NOT from a live discovery
  }

  /**
   * Updates the in-memory cache and persists the list to disk so a later
   * shim process can fall back to the last successfully discovered catalog.
   * @param {any[]} models
   */
  setCachedModels(models) {
    this.cachedModels = models;
    this.lastFetchTime = Date.now();
    this.servingStale = false;
    try {
      fs.mkdirSync(path.dirname(this.persistPath), { recursive: true });
      atomicWriteFileSync(this.persistPath, JSON.stringify({ savedAt: Date.now(), models }));
    } catch {
      // Persistence is best-effort; in-memory cache still works
    }
  }

  /**
   * Loads the last successfully discovered catalog from disk, if any.
   * @returns {{ models: any[], savedAt: number } | null}
   */
  readPersistedModels() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.persistPath, 'utf8'));
      const models = this.pruneModels(parsed.models);
      if (!models.length) return null;
      // A damaged cache must not break T3's model picker or pin a future
      // timestamp. Ignore unknown fields from older catalogs as on discovery.
      const savedAt = Number.isSafeInteger(parsed.savedAt) && parsed.savedAt > 0 &&
        parsed.savedAt <= Date.now() ? parsed.savedAt : 0;
      return { models, savedAt };
    } catch {
      // No persisted catalog yet
    }
    return null;
  }

  /**
   * Prunes raw OMP model list into safe, compliant ModelInfo objects.
   * Retain only known input modalities. Never pass through provider config.
   * Strips redundant provider prefix from model id so T3 Code's slug builder
   * (`${provider}/${id}`) does not produce duplicate prefixes (e.g. openrouter/openrouter/...).
   * @param {any[] | { models: any[] }} rawInput
   * @returns {any[]}
   */
  pruneModels(rawInput) {
    let list = [];
    if (Array.isArray(rawInput)) {
      list = rawInput;
    } else if (rawInput && Array.isArray(rawInput.models)) {
      list = rawInput.models;
    } else {
      return [];
    }

    const thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
    return list.flatMap((item) => {
      if (!item || typeof (item.id || item.selector) !== 'string' || !(item.id || item.selector).trim()) return [];
      const provider = typeof item.provider === 'string' && item.provider || 'omp';

      // If id starts with provider prefix (e.g. "openrouter/deepseek/deepseek-v4.1-flash" with provider "openrouter"),
      // strip it so T3 Code doesn't double-prefix it when building `${provider}/${id}`.
      const id = stripProviderPrefix(item.id || item.selector || '', provider);

      const name = typeof item.name === 'string' && item.name || id;

      const entry = {
        id,
        name,
        provider
      };

      if (typeof item.contextWindow === 'number') {
        entry.contextWindow = item.contextWindow;
      }
      if (typeof item.maxTokens === 'number') {
        entry.maxTokens = item.maxTokens;
      }
      if (Array.isArray(item.input)) {
        const input = item.input.filter(value => value === 'text' || value === 'image');
        if (input.length) entry.input = [...new Set(input)];
      }
      if (item.reasoning !== undefined) {
        entry.reasoning = Boolean(item.reasoning);
      }
      // T3 gates the per-model Thinking ladder on `reasoning: true` plus a
      // `thinkingLevelMap` ({off..max: level|null}); xhigh/max only appear if
      // mapped non-null. omp reports the supported levels as an array —
      // convert it; a boolean `thinking` field is ignored by T3.
      const levels = Array.isArray(item.thinking) ? item.thinking : null;
      if (levels) {
        const map = {};
        for (const level of thinkingLevels) {
          map[level] = levels.includes(level) ? level : null;
        }
        entry.thinkingLevelMap = map;
      } else if (item.thinking === true) {
        entry.thinkingLevelMap = { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high' };
      } else if (item.thinkingLevelMap && typeof item.thinkingLevelMap === 'object') {
        const map = {};
        for (const level of thinkingLevels) {
          const value = item.thinkingLevelMap[level];
          if (value === null || thinkingLevels.includes(value)) map[level] = value;
        }
        if (Object.keys(map).length) entry.thinkingLevelMap = map;
      }

      return entry;
    });
  }

  /**
   * Fetches models directly via CLI command `omp models --json`.
   * @param {string} [ompPath]
   * @returns {any[]}
   */
  getModels(ompPath = 'omp') {
    const now = Date.now();
    if (this.cachedModels && !this.servingStale && (now - this.lastFetchTime < this.cacheTtlMs)) {
      return this.cachedModels;
    }

    try {
      const output = execFileSync(ompPath, this.args, {
        windowsHide: true,
        encoding: 'utf8',
        maxBuffer: 10 * 1024 * 1024,
        timeout: 8000,
        stdio: ['pipe', 'pipe', 'ignore']
      });

      const parsed = JSON.parse(output);
      const pruned = this.pruneModels(parsed);
      if (pruned.length === 0) {
        throw new Error('omp models --json returned no models');
      }
      this.setCachedModels(pruned);
      return this.cachedModels;
    } catch (err) {
      if (this.cachedModels) {
        this.warnStale(`in-memory cached catalog (last live discovery ${new Date(this.lastFetchTime).toISOString()})`);
        return this.cachedModels;
      }

      const persisted = this.readPersistedModels();
      if (persisted) {
        this.cachedModels = persisted.models;
        this.lastFetchTime = persisted.savedAt || 0;
        const date = persisted.savedAt ? ' from ' + new Date(persisted.savedAt).toISOString() : '';
        this.warnStale(`persisted catalog${date} (${this.persistPath})`);
        return this.cachedModels;
      }

      if (typeof this.onError === 'function') {
        try {
          this.onError(err);
        } catch {
          // Never let diagnostics break discovery
        }
      }
      this.servingStale = true;
      process.stderr.write(
        `omp-t3: live model discovery failed (${err && err.message ? err.message : err}) and no previously ` +
        'discovered catalog exists; serving a minimal builtin fallback list that may be outdated.\n'
      );
      // Absolute last resort: builtin minimal models
      const defaultLadder = { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high' };
      return [
        { id: 'glm-5.3-flash', name: 'GLM 5.3 Flash', provider: 'zai', reasoning: true, thinkingLevelMap: defaultLadder },
        { id: 'claude-3-5-sonnet-20241022', name: 'Claude 3.5 Sonnet', provider: 'anthropic', reasoning: true, thinkingLevelMap: defaultLadder }
      ];
    }
  }

  /**
   * One-line stderr notice that the served catalog was not freshly discovered.
   * The doctor's contract-drift report covers the underlying failure; this
   * tells the user the list they are looking at is stale.
   * @param {string} source Description of the stale source
   */
  warnStale(source) {
    if (this.servingStale) return; // warn once per fallback episode
    this.servingStale = true;
    process.stderr.write(
      `omp-t3: live model discovery failed; serving ${source}. ` +
      'Model list may be outdated — refresh will retry on the next request.\n'
    );
  }

  /**
   * Pre-warms the catalog cache WITHOUT blocking the caller (spawnAndProxy
   * must not stall the pipeline behind a synchronous CLI invocation).
   * @param {string} ompPath
   */
  prewarm(ompPath = 'omp') {
    const { execFile } = require('node:child_process');
    execFile(ompPath, this.args, { windowsHide: true, maxBuffer: 10 * 1024 * 1024, timeout: 10000 }, (err, stdout) => {
      if (err || this.cachedModels) return;
      try {
        const parsed = JSON.parse(stdout);
        const pruned = this.pruneModels(parsed);
        if (pruned.length > 0) {
          this.setCachedModels(pruned); // also persists to disk
        }
      } catch {
        // Keep whatever cache exists; discovery will retry on demand
      }
    });
  }

  /**
   * Synthesizes a valid T3 Code ModelInfo RPC response.
   * Includes both data: { models } and models for maximum compatibility.
   * @param {string | number} reqId
   * @param {string} [ompPath]
   * @returns {string} Stringified JSON response with newline
   */
  createModelResponse(reqId, ompPath = 'omp') {
    const models = this.picker.list(ompPath);
    const payload = {
      // Echo the caller's request id with its original JSON type — T3
      // correlates answers to requests by strict value.
      id: reqId,
      type: 'response',
      command: 'get_available_models',
      success: true,
      stale: this.servingStale || undefined, // present only when list is not freshly discovered
      data: {
        models
      },
      models
    };
    return JSON.stringify(payload) + '\n';
  }

  /**
   * Intercepts upstream get_available_models request from T3 Code.
   * @param {string} line
   * @param {string} [ompPath]
   * @returns {{ intercepted: boolean, response?: string }}
   */
  handleUpstreamFrame(line, ompPath = 'omp', frame = parseFrame(line)) {
    if (frame.type !== 'get_available_models') return { intercepted: false };
    return { intercepted: true, response: this.createModelResponse(frame.id ?? '1', ompPath) };
  }
}

module.exports = {
  discoveryOptions,
  ModelCatalogManager
};
