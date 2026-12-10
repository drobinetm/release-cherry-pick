'use strict';

// Runs every test/*.test.js with the built-in node:test runner. The files are listed explicitly
// because `node --test <directory>` and shell globs behave differently across Node 18-24 and
// Windows, and a bare `node --test` would also pick up the manual smoke script test-e2e.js.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const dir = path.join(__dirname, '..', 'test');
const files = fs.readdirSync(dir).filter(name => name.endsWith('.test.js')).sort().map(name => path.join(dir, name));

const result = spawnSync(process.execPath, ['--test', ...files], { stdio: 'inherit' });
process.exit(result.status === null ? 1 : result.status);
