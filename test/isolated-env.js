'use strict';

// Preload before any bridge imports. Test workers and their fake launchers
// must never replace the installed model catalog, policy or doctor state.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omp-t3-unit-'));
process.env.XDG_CACHE_HOME = path.join(root, 'cache');
process.env.XDG_STATE_HOME = path.join(root, 'state');
process.env.OMPT3_ISSUES = '0';
delete process.env.OMPT3_EDITION;
delete process.env.OMPT3_PICKER_EXCLUDE;
delete process.env.OMPT3_PICKER_NAMES;
delete process.env.OMPT3_WIDGET_KEYS;
delete process.env.OMPT3_SUBAGENT_ALLOWED_MODELS;
delete process.env.OMPT3_SUBAGENT_DISALLOWED_MODELS;
process.once('exit', () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
