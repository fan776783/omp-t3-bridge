'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { buildLauncher, installProviderLayout } = require('./windows-launcher.js');

function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function buildPosixLauncher(entry, output) {
  const node = fs.realpathSync(process.execPath);
  const resolvedEntry = path.resolve(entry);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const script = `#!/bin/sh\nexec ${shellQuote(node)} ${shellQuote(resolvedEntry)} "$@"\n`;
  fs.writeFileSync(output, script, { mode: 0o755 });
  fs.chmodSync(output, 0o755);
}

function buildForPlatform({
  platform = process.platform,
  entry = path.resolve(__dirname, '../bin/omp-t3'),
  buildDir = path.resolve(__dirname, '../build'),
  metadataOnly = false
} = {}) {
  const isWindows = platform === 'win32';
  const output = path.join(buildDir, isWindows ? 'omp-t3.exe' : 'omp-t3');
  if (!metadataOnly) {
    if (isWindows) buildLauncher(entry, output);
    else buildPosixLauncher(entry, output);
  }
  installProviderLayout(output);
  return output;
}

if (require.main === module) {
  const metadataOnly = process.argv.slice(2).includes('--metadata-only');
  console.log(buildForPlatform({ metadataOnly }));
}

module.exports = { shellQuote, buildPosixLauncher, buildForPlatform };
