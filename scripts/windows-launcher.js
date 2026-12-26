'use strict';

// Pi prepends --mode rpc. Use a native executable so neither Node options
// nor a command shell can consume the provider's arguments.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

// T3's Pi maintenance resolver checks for export-html next to the native
// executable, then reads piConfig.name to identify third-party distributions.
// This is an install marker, not a Pi version or a request to run an updater.
// Keep it out of buildLauncher: tests also use that compiler for other CLIs.
function installProviderLayout(output) {
  const dir = path.dirname(output);
  const manifest = path.join(dir, 'package.json');
  const name = require('../package.json').name;
  const identity = { name, private: true, type: 'commonjs', piConfig: { name } };
  if (!fs.statSync(output).isFile()) throw new Error('Expected a Windows launcher');
  if (fs.existsSync(manifest)) {
    const existing = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    if (existing.name !== name || existing.piConfig?.name !== name) {
      throw new Error('Refusing to replace an unrelated package.json next to the launcher');
    }
  } else {
    fs.writeFileSync(manifest, JSON.stringify(identity, null, 2) + '\n', { flag: 'wx' });
  }
  fs.mkdirSync(path.join(dir, 'export-html'), { recursive: true });
}

function buildLauncher(entry, output) {
  const compiler = path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe');
  const node = fs.realpathSync(process.execPath);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-t3-csc-'));
  const source = path.join(temp, 'Launcher.cs');
  try {
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(source, '\uFEFF' + String.raw`
using System;
using System.Diagnostics;
using System.Text;
class Launcher {
    // Windows argv quoting doubles backslashes only before quotes and at the end.
    static void Append(StringBuilder s, string arg) {
        s.Append('"');
        int count = 0;
        foreach (char c in arg) {
            if (c == '\\') { count++; continue; }
            s.Append('\\', c == '"' ? 2 * count + 1 : count);
            count = 0;
            s.Append(c);
        }
        s.Append('\\', count * 2).Append('"');
    }
    static int Main(string[] args) {
        var command = new StringBuilder();
        Append(command, @"${path.resolve(entry)}");
        foreach (string arg in args) Append(command.Append(' '), arg);
        var start = new ProcessStartInfo(@"${node}", command.ToString());
        start.UseShellExecute = false;
        using (var child = Process.Start(start)) {
            child.WaitForExit();
            return child.ExitCode;
        }
    }
}
`);
    execFileSync(compiler, ['/nologo', '/optimize+', '/target:exe', '/out:' + output, source], { windowsHide: true });
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const output = path.resolve(__dirname, '../build/omp-t3.exe');
  if (!process.argv.slice(2).includes('--metadata-only')) {
    buildLauncher(path.resolve(__dirname, '../bin/omp-t3'), output);
  }
  installProviderLayout(output);
  console.log(output);
}
module.exports = { buildLauncher, installProviderLayout };
