'use strict';

const { stripProviderPrefix } = require('./frames.js');

const source = 'openai-codex';
const alias = 'Codex';

// A presentation preference for large T3 catalogs. Apply it only after
// resolving the complete catalog so profiles, caches and model policy stay
// independent of this instance's display choices. Only '*' is a wildcard.
function pickerExclusions(raw = '') {
  const patterns = raw.split(',').map(p => p.trim().toLowerCase()).filter(Boolean).map(p => p.split('*'));
  if (!patterns.length) return null;
  return model => {
    const id = (model.provider + '/' + model.id).toLowerCase();
    return patterns.some(parts => {
      if (parts.length === 1) return parts[0] === id;
      if (!id.startsWith(parts[0]) || !id.endsWith(parts.at(-1))) return false;
      let offset = parts[0].length;
      for (let i = 1; i < parts.length - 1; i++) {
        const found = id.indexOf(parts[i], offset);
        if (found < 0) return false;
        offset = found + parts[i].length;
      }
      return offset + parts.at(-1).length <= id.length;
    });
  };
}

// In the Windows Pi picker, the tick, favorite and shortcut leave about
// 85px for the name alongside "Codex". Keep punctuation on the shorter rows.
function pickerName(model, mode, names) {
  const { name, id } = model;
  if (mode !== 'fit' && mode !== 'compact') return name;
  if (!/^GPT-\d+(?:\.\d+)* [A-Za-z]+$/.test(name) || name.toLowerCase().replace(' ', '-') !== id) return name;
  if (mode === 'fit' && !/^GPT-\d+\.\d+ (?:Luna|Terra|Astra)$/.test(name)) return name;
  const shorter = mode === 'fit' ? name.replace(/[- ]/g, '') : name.slice(4);
  return names.has(shorter.toLowerCase()) ? name : shorter;
}

// Pi derives both subProvider and the T3 selection key from provider/id.
// Only translate the Pi catalog, model selection and current-model replies.
// OMP's persisted catalog, local commands, messages and tool inputs stay native.
class PickerModels {
  constructor(getModels, env = process.env) {
    this.getModels = getModels;
    this.hide = pickerExclusions(env.OMPT3_PICKER_EXCLUDE);
    this.mode = env.OMPT3_PICKER_NAMES || (process.platform === 'win32' ? 'fit' : 'full');
    // Provider-qualified subagent rules must keep seeing the native prefix.
    this.useAlias = ['fit', 'codex'].includes(this.mode) &&
      ![env.OMPT3_SUBAGENT_ALLOWED_MODELS, env.OMPT3_SUBAGENT_DISALLOWED_MODELS].some(rule => rule?.includes('/'));
    this.pending = new Map();
    this.nativeSelection = null;
  }

  list(ompPath) {
    const all = this.getModels(ompPath);
    const visible = this.hide ? all.filter(m => !this.hide(m)) : all;
    if (!this.useAlias && this.mode !== 'compact' && this.mode !== 'fit') return visible;
    // Check even entries hidden by a picker filter. A real Codex provider
    // always owns its namespace. Never turn a nested ID into a double prefix.
    const active = this.useAlias && !all.some(m => m.provider.toLowerCase() === alias.toLowerCase() ||
      (m.provider === source && m.id.startsWith(alias + '/')));
    const mode = !active && this.mode === 'fit' ? 'compact' : this.mode;
    const names = new Set(visible.filter(m => m.provider === source).map(m => m.name?.trim().toLowerCase()));
    this.aliases = new Map();
    return visible.map(model => {
      if (model.provider !== source) return model;
      const name = pickerName(model, mode, names);
      if (!active) return name === model.name ? model : { ...model, name };
      if (!this.aliases.has(model.id)) this.aliases.set(model.id, name);
      return { ...model, name, provider: alias };
    });
  }

  // T3 validates new threads against the advertised keys before sending
  // set_model. A caller with a native OMP key needs the same projected list.
  selectionKey(requested, ompPath) {
    for (const { provider, id } of this.list(ompPath)) {
      const key = provider + '/' + id;
      if (key === requested || (provider === alias && this.aliases?.has(id) && source + '/' + id === requested)) {
        return key;
      }
    }
  }

  known(id, ompPath) {
    // T3 probes get_state before get_available_models and can restore a
    // selection without listing models first. Use this launch's own catalog.
    if (!this.aliases) this.list(ompPath);
    return this.aliases.has(id);
  }

  selection(frame, ompPath) {
    if (!this.useAlias || (frame.provider !== source && frame.provider !== alias)) return frame;
    const modelId = stripProviderPrefix(frame.modelId, frame.provider);
    if (!this.known(modelId, ompPath)) return frame;
    // Keep a legacy thread's exact key for Pi's next-turn equality check.
    // Failed selections must not change the previously confirmed spelling.
    if (this.pending.size >= 32) this.pending.delete(this.pending.keys().next().value);
    this.pending.set(frame.id, frame.provider === source ? modelId : null);
    return frame.provider === alias ? { ...frame, provider: source, modelId } : frame;
  }

  response(frame, ompPath) {
    if (!this.useAlias || frame.type !== 'response') return frame;
    const { command, data, success } = frame;
    if (command === 'set_model') {
      if (success) this.nativeSelection = this.pending.get(frame.id) ?? null;
      this.pending.delete(frame.id);
    } else if (command === 'cycle_model') {
      if (success) this.nativeSelection = null;
    } else if (command !== 'get_state') return frame;
    if (!success) return frame;
    const model = command === 'set_model' ? data : data?.model;
    if (model?.provider !== source || typeof model.id !== 'string') return frame;
    const id = stripProviderPrefix(model.id, source);
    if (this.nativeSelection === id || !this.known(id, ompPath)) return frame;
    const view = { ...model, id, provider: alias, name: this.aliases.get(id) };
    return { ...frame, data: command === 'set_model' ? view : { ...data, model: view } };
  }
}

module.exports = { PickerModels };
