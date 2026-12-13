'use strict';

// The version check (a cached lookup that prints one line) and the `update` command.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { isNewer, parseVersion, readCache, writeCache, isCheckDisabled, checkForUpdate, runUpdate, fetchLatestVersion } = require('../src/update/update');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rcp-update-'));
const tty = () => { const lines = []; return { isTTY: true, write: text => lines.push(text), lines }; };

test('versions compare numerically, not as text', () => {
  assert.deepEqual(parseVersion('v1.10.2'), [1, 10, 2]);
  assert.equal(parseVersion('nope'), null);
  assert.equal(isNewer('1.10.0', '1.9.9'), true);
  assert.equal(isNewer('1.2.0', '1.2.0'), false);
  assert.equal(isNewer('1.1.9', '1.2.0'), false);
  assert.equal(isNewer('garbage', '1.2.0'), false);
});

test('the notice comes from the cache and a stale cache is refreshed in the background', async () => {
  const dir = tmp();
  try {
    writeCache(dir, '2.0.0', Date.now() - 2 * 24 * 60 * 60 * 1000);
    const stream = tty();
    let asked = 0;
    const notice = checkForUpdate({ currentVersion: '1.2.0', dir, env: {}, argv: ['node', 'x', 'release'], stream, fetchLatest: async () => { asked++; return '2.1.0'; } });
    assert.match(notice, /1\.2\.0 → 2\.0\.0/);
    assert.match(stream.lines.join(''), /release-cherry-pick update/);
    assert.equal(asked, 1);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(readCache(dir).latest, '2.1.0');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a fresh cache is not refreshed and an up-to-date version prints nothing', () => {
  const dir = tmp();
  try {
    writeCache(dir, '1.2.0');
    const stream = tty();
    let asked = 0;
    assert.equal(checkForUpdate({ currentVersion: '1.2.0', dir, env: {}, argv: ['node', 'x', 'release'], stream, fetchLatest: async () => { asked++; return null; } }), null);
    assert.deepEqual(stream.lines, []);
    assert.equal(asked, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the check stays quiet in CI, with --json, on update, with the opt-out variable and without a terminal', () => {
  const dir = tmp();
  try {
    writeCache(dir, '9.9.9');
    const base = { currentVersion: '1.2.0', dir, env: {}, argv: ['node', 'x', 'release'], fetchLatest: async () => null };
    assert.ok(checkForUpdate({ ...base, stream: tty() }));
    assert.equal(checkForUpdate({ ...base, stream: tty(), env: { CI: 'true' } }), null);
    assert.equal(checkForUpdate({ ...base, stream: tty(), env: { RELEASE_CHERRY_PICK_NO_UPDATE_CHECK: '1' } }), null);
    assert.equal(checkForUpdate({ ...base, stream: tty(), argv: ['node', 'x', 'release', '--json'] }), null);
    assert.equal(checkForUpdate({ ...base, stream: tty(), argv: ['node', 'x', 'update'] }), null);
    assert.equal(checkForUpdate({ ...base, stream: { isTTY: false, write() {} } }), null);
    assert.equal(isCheckDisabled({ NO_UPDATE_NOTIFIER: '1' }, ['node', 'x']), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('update installs globally only when a newer version exists; --check installs nothing', async () => {
  const dir = tmp();
  try {
    const out = [];
    const log = text => out.push(text);
    let installs = 0;
    const install = () => { installs++; return 0; };
    assert.equal(await runUpdate({ currentVersion: '1.2.0', dir, log, install, fetchLatest: async () => '1.2.0' }), 0);
    assert.match(out.join('\n'), /up to date/);
    assert.equal(installs, 0);

    assert.equal(await runUpdate({ currentVersion: '1.2.0', dir, check: true, log, install, fetchLatest: async () => '1.3.0' }), 0);
    assert.equal(installs, 0);
    assert.match(out.join('\n'), /1\.2\.0 → 1\.3\.0/);

    assert.equal(await runUpdate({ currentVersion: '1.2.0', dir, log, install, fetchLatest: async () => '1.3.0' }), 0);
    assert.equal(installs, 1);
    assert.match(out.join('\n'), /Running: pnpm add --global release-cherry-pick@latest --config\.minimum-release-age=0/);
    assert.doesNotMatch(out.join('\n'), /npm install/);
    assert.equal(readCache(dir).latest, '1.3.0');

    assert.equal(await runUpdate({ currentVersion: '1.2.0', dir, log, install: () => 243, fetchLatest: async () => '1.3.0' }), 243);
    assert.equal(await runUpdate({ currentVersion: '1.2.0', dir, check: true, log, install, fetchLatest: async () => null }), 1);
    // pnpm missing: the install step reports it and the update ends with 127 instead of falling back to npm
    out.length = 0;
    assert.equal(await runUpdate({ currentVersion: '1.2.0', dir, log, install: () => 127, fetchLatest: async () => '1.3.0' }), 127);
    assert.match(out.join('\n'), /Not updated/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the latest version is read from the registry and an unreachable registry gives null', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/release-cherry-pick/latest') res.end(JSON.stringify({ version: '3.4.5' }));
    else { res.statusCode = 404; res.end('{}'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const real = process.env.RELEASE_CHERRY_PICK_REGISTRY;
  try {
    process.env.RELEASE_CHERRY_PICK_REGISTRY = `http://127.0.0.1:${server.address().port}`;
    assert.equal(await fetchLatestVersion({ timeoutMs: 2000 }), '3.4.5');
    process.env.RELEASE_CHERRY_PICK_REGISTRY = `http://127.0.0.1:${server.address().port}/missing`;
    assert.equal(await fetchLatestVersion({ timeoutMs: 2000 }), null);
  } finally {
    if (real === undefined) delete process.env.RELEASE_CHERRY_PICK_REGISTRY; else process.env.RELEASE_CHERRY_PICK_REGISTRY = real;
    server.close();
  }
  process.env.RELEASE_CHERRY_PICK_REGISTRY = 'http://127.0.0.1:1';
  try {
    assert.equal(await fetchLatestVersion({ timeoutMs: 500 }), null);
  } finally {
    if (real === undefined) delete process.env.RELEASE_CHERRY_PICK_REGISTRY; else process.env.RELEASE_CHERRY_PICK_REGISTRY = real;
  }
});

test('the CLI has an update command and --version still works', () => {
  const cli = path.join(__dirname, '..', 'src', 'index.js');
  const help = spawnSync(process.execPath, [cli, 'update', '--help'], { encoding: 'utf8' });
  assert.match(help.stdout, /--check/);
  const version = spawnSync(process.execPath, [cli, '--version'], { encoding: 'utf8' });
  assert.match(version.stdout, /^\d+\.\d+\.\d+/);
});
