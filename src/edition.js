'use strict';

const path = require('node:path');

const standardConfig = path.resolve(__dirname, '../assets/omp-native-local.yml');
// Value-taking flags seen in T3 / OMP launches. A literal token belonging to
// a prompt, path or session must not become a second launch option.
const takesValue = new Set([
  '--config', '--profile', '--mode', '--tools', '--approval-mode', '--thinking', '--service-tier',
  '--append-system-prompt', '--system-prompt', '--system-prompt-template', '--goal', '--agent-name',
  '--model', '--models', '--provider', '--provider-session-id', '--api-key', '--prompt-cache-key',
  '--session', '--session-dir', '--session-id', '--fork', '--restore', '--cwd', '--add-dir',
  '--extension', '-e', '--hook', '--trusted-extension', '--plugin-dir', '--skill', '--skills', '--only-mcp'
]);

function* launchOptions(argv) {
  for (let i = 0; i < argv.length; i++) {
    const index = i;
    const arg = argv[i];
    if (arg === '--') {
      yield { name: arg, index, parts: argv.slice(i) };
      break;
    }
    const eq = arg.indexOf('=');
    const name = eq < 0 ? arg : arg.slice(0, eq);
    let value;
    if (eq >= 0) value = arg.slice(eq + 1);
    else if (takesValue.has(name) && i + 1 < argv.length) value = argv[++i];
    yield { name, value, index, parts: argv.slice(index, i + 1) };
  }
}

// The preset controls only our bundled overlay. In particular, a profile or
// a different file with the same basename is always the user's to configure.
function resolveEdition(argv, env = process.env) {
  const edition = (env.OMPT3_EDITION || '').trim().toLowerCase() || 'standard';
  if (edition !== 'standard' && edition !== 'lite') {
    throw new Error('OMPT3_EDITION must be standard or lite');
  }
  // Explicit user settings take precedence over the preset.
  const args = edition === 'standard' ? ['--config', standardConfig] : [];
  for (const { name, value, parts } of launchOptions(argv)) {
    if (name === '--config' && value && path.relative(standardConfig, value) === '') continue;
    args.push(...parts);
  }
  return { edition, args };
}

module.exports = { launchOptions, resolveEdition };
