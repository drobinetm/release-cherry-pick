'use strict';

// Version check and self-update. The check never delays or breaks a command: it reads a cache (one lookup a day
// against the npm registry, in the background) and prints one line to stderr when a newer version is published.

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { spawnSync } = require('child_process');

const PACKAGE = 'release-cherry-pick';
const DAY_MS = 24 * 60 * 60 * 1000;
const INSTALL_COMMAND = 'pnpm';
// pnpm 12 holds back versions published less than a day ago (minimum-release-age), so `@latest` would resolve to an older one right after a
// publish, even though this command has just confirmed the newer one; 0 lets this install take it (it applies to the whole install).
const INSTALL_ARGS = ['add', '--global', `${PACKAGE}@latest`, '--config.minimum-release-age=0'];

// "1.2.0" -> [1, 2, 0]; a pre-release suffix is ignored. null when it is not a version.
function parseVersion(text) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(text || '').trim());
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

// true when `latest` is a higher version than `current`
function isNewer(latest, current) {
  const a = parseVersion(latest);
  const b = parseVersion(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return false;
}

function registryUrl() {
  const base = (process.env.RELEASE_CHERRY_PICK_REGISTRY || 'https://registry.npmjs.org').replace(/\/+$/, '');
  return `${base}/${PACKAGE}/latest`;
}

// The latest published version, or null when the registry cannot be reached in time. `background` lets the process exit meanwhile.
function fetchLatestVersion({ timeoutMs = 3000, background = false } = {}) {
  return new Promise(resolve => {
    let settled = false;
    const done = (value) => { if (!settled) { settled = true; resolve(value); } };
    try {
      const url = registryUrl();
      const client = url.startsWith('http:') ? http : https;
      const req = client.get(url, { headers: { accept: 'application/json' }, timeout: timeoutMs }, res => {
        if (res.statusCode !== 200) { res.resume(); done(null); return; }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => {
          try { done(parseVersion(JSON.parse(body).version) ? JSON.parse(body).version : null); } catch { done(null); }
        });
        res.on('error', () => done(null));
      });
      req.on('timeout', () => { req.destroy(); done(null); });
      req.on('error', () => done(null));
      if (background) req.on('socket', socket => socket.unref());
    } catch {
      done(null);
    }
  });
}

function cachePath(dir) {
  return path.join(dir, 'update-check.json');
}

function readCache(dir) {
  try {
    const data = JSON.parse(fs.readFileSync(cachePath(dir), 'utf8'));
    return data && typeof data.latest === 'string' ? data : null;
  } catch {
    return null;
  }
}

function writeCache(dir, latest, now = Date.now()) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(cachePath(dir), JSON.stringify({ checkedAt: now, latest }));
  } catch {
    // a cache that cannot be written only means the next run asks again
  }
}

// The check is off in CI, with --json (machine output), when asked (RELEASE_CHERRY_PICK_NO_UPDATE_CHECK / NO_UPDATE_NOTIFIER),
// and while running `update` itself.
function isCheckDisabled(env = process.env, argv = process.argv) {
  if (env.RELEASE_CHERRY_PICK_NO_UPDATE_CHECK || env.NO_UPDATE_NOTIFIER || env.CI) return true;
  const args = argv.slice(2);
  return args.includes('--json') || args.includes('update') || args.includes('--version') || args.includes('-V');
}

function noticeText(current, latest) {
  return `Update available: ${PACKAGE} ${current} → ${latest}. Run "${PACKAGE} update" (pnpm add --global ${PACKAGE}@latest --config.minimum-release-age=0).`;
}

// Prints the notice from the cache and refreshes the cache in the background when it is older than a day.
// Never throws and never waits for the network.
function checkForUpdate({ currentVersion, dir, env = process.env, argv = process.argv, stream = process.stderr, now = Date.now(), fetchLatest = fetchLatestVersion } = {}) {
  try {
    if (isCheckDisabled(env, argv) || !stream.isTTY) return null;
    const cache = readCache(dir);
    let notice = null;
    if (cache && isNewer(cache.latest, currentVersion)) {
      notice = noticeText(currentVersion, cache.latest);
      stream.write(`\n${notice}\n\n`);
    }
    if (!cache || now - Number(cache.checkedAt || 0) > DAY_MS) {
      fetchLatest({ background: true }).then(latest => { if (latest) writeCache(dir, latest, now); }).catch(() => {});
    }
    return notice;
  } catch {
    return null;
  }
}

// pnpm does not run the dependencies' install scripts unless they are allowed, which makes it the safer way to install a global CLI.
// Exit code 127 (the shell's "command not found") when pnpm is not installed.
function runPnpmInstall(log = console.log) {
  const result = spawnSync(process.platform === 'win32' ? `${INSTALL_COMMAND}.cmd` : INSTALL_COMMAND, INSTALL_ARGS, { stdio: 'inherit', shell: process.platform === 'win32' });
  if (result.error && result.error.code === 'ENOENT') {
    log('pnpm is not installed. Install it first (https://pnpm.io/installation, or "corepack enable pnpm") and run the update again.');
    return 127;
  }
  return result.error ? 1 : (result.status === null ? 1 : result.status);
}

// `release-cherry-pick update`: asks the registry and runs `pnpm add --global release-cherry-pick@latest --config.minimum-release-age=0` (with --check, only reports).
// Resolves to the exit code.
async function runUpdate({ currentVersion, dir, check = false, log = console.log, fetchLatest = fetchLatestVersion, install = runPnpmInstall } = {}) {
  const latest = await fetchLatest({ timeoutMs: 10000 });
  if (!latest) {
    log(`Could not reach the npm registry to look up the latest ${PACKAGE} version.`);
    if (check) return 1;
  } else {
    writeCache(dir, latest);
    if (!isNewer(latest, currentVersion)) {
      log(`${PACKAGE} ${currentVersion} is up to date (latest published: ${latest}).`);
      return 0;
    }
    log(`${PACKAGE}: ${currentVersion} → ${latest}`);
    if (check) {
      log(noticeText(currentVersion, latest));
      return 0;
    }
  }
  log(`Running: ${INSTALL_COMMAND} ${INSTALL_ARGS.join(' ')}`);
  const code = install(log);
  log(code === 0 ? `Updated. Run "${PACKAGE} --version" to confirm.` : code === 127 ? 'Not updated.' : `pnpm exited with code ${code}. If it is a permissions error, check the pnpm global directory ("pnpm setup") or use a Node version manager.`);
  return code;
}

module.exports = { PACKAGE, parseVersion, isNewer, registryUrl, fetchLatestVersion, readCache, writeCache, isCheckDisabled, noticeText, checkForUpdate, runUpdate };
