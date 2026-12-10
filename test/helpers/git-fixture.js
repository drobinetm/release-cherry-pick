'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const TOOL_DIR = path.resolve(__dirname, '..', '..');

function git(cwd, ...args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' }
  }).trim();
}

// A disposable origin (bare) + clone under the system temp dir, never inside the worktree, with
// "staging" pushed. `commit` writes files and commits; `branch` cuts a pushed branch from a ref.
function createFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rcp-fixture-'));
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  git(root, 'clone', '-q', origin, work);
  git(work, 'config', 'core.autocrlf', 'false');

  const fixture = {
    root,
    origin,
    work,
    git: (...args) => git(work, ...args),
    commit(message, files) {
      for (const [file, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
        fs.writeFileSync(path.join(work, file), content);
      }
      git(work, 'add', '.');
      git(work, 'commit', '-q', '-m', message);
      return git(work, 'rev-parse', 'HEAD');
    },
    // Creates and pushes a branch from `from`, leaving it checked out
    branch(name, from = 'staging') {
      git(work, 'checkout', '-q', '-b', name, from);
    },
    push(name) {
      git(work, 'push', '-q', '-u', 'origin', name);
    },
    remoteBranches() {
      return git(work, 'ls-remote', '--heads', 'origin').split('\n').filter(Boolean).map(line => line.split('refs/heads/')[1]);
    },
    localBranches() {
      return git(work, 'branch', '--format=%(refname:short)').split('\n').filter(Boolean);
    },
    cleanup() {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };

  fixture.commit('init', { 'app.txt': 'base\n' });
  git(work, 'branch', '-M', 'staging');
  git(work, 'push', '-q', '-u', 'origin', 'staging');
  return fixture;
}

// Runs the real release flow (src/workflow/release.js) in the fixture's clone, in a child process
// (the git modules bind to the working directory when they load), with every prompt auto-answered
// by the sandbox harness. `answers` forces a prompt's answer by name. autoCreateMR is off, so
// nothing is pushed and GitLab is never involved.
function runRelease(fixture, args, answers = {}) {
  const configDir = path.join(fixture.root, 'config');
  const env = { ...process.env, RELEASE_CHERRY_PICK_CONFIG_DIR: configDir, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };

  // The config file name is derived from the clone, so ask the tool where it expects it
  const configPath = execFileSync(process.execPath, ['-e', `
    process.chdir(${JSON.stringify(fixture.work)});
    console.log(require(${JSON.stringify(path.join(TOOL_DIR, 'src/config/loader'))}).getConfigPath());
  `], { env, encoding: 'utf8' }).trim();
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify({
    git: { stagingBranch: 'staging', branchPrefix: { feature: 'feature/', hotfix: 'hotfix/', release: 'release/' } },
    ai: { enabled: false },
    release: { autoCreateMR: false }
  }));

  const answerArgs = Object.entries(answers).flatMap(([name, value]) => ['--answer', `${name}=${JSON.stringify(value)}`]);
  const result = spawnSync(process.execPath, [path.join(TOOL_DIR, 'scripts/sandbox/run-release.js'), '--work', fixture.work, ...answerArgs, ...args], { env, encoding: 'utf8' });
  return { code: result.status, out: `${result.stdout}${result.stderr}` };
}

module.exports = { createFixture, runRelease, git, TOOL_DIR };
