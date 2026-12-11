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
  git(work, 'config', 'user.name', 'Test');
  git(work, 'config', 'user.email', 'test@example.com');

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
    // A task commit that conflicts when cherry-picked onto staging: `files` maps a path to its
    // { base, ours, theirs } content (ours = what staging moved on to, theirs = what the commit
    // writes). Leaves staging checked out with the cherry-pick stopped on the conflict.
    conflict({ files, message = '[PB-1] change', branch = 'feature/PB-1-x' }) {
      fixture.git('checkout', '-q', 'staging');
      fixture.commit('base files', Object.fromEntries(Object.entries(files).map(([file, c]) => [file, c.base])));
      fixture.git('push', '-q', 'origin', 'staging');
      fixture.branch(branch);
      const hash = fixture.commit(message, Object.fromEntries(Object.entries(files).map(([file, c]) => [file, c.theirs])));
      fixture.push(branch);
      fixture.git('checkout', '-q', 'staging');
      fixture.commit('staging moves on', Object.fromEntries(Object.entries(files).map(([file, c]) => [file, c.ours])));
      fixture.git('push', '-q', 'origin', 'staging');
      try {
        fixture.git('cherry-pick', hash);
      } catch {
        // expected: the conflict is the point
      }
      return { hash, message };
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
// The commit-by-commit strategy is the default of these tests; `options.files: true` runs the file-ownership strategy.
// `options.ai` configures the fake provider: { responses: [text, ...], config: {...overrides} }; the
// requests the tool made come back as `aiRequests` (parsed JSON bodies).
function runRelease(fixture, args, answers = {}, options = {}) {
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
    ai: options.ai
      ? { enabled: true, provider: 'fakeai', model: 'fake-model', apiKey: 'test-key', acknowledgedProvider: 'fakeai', ...options.ai.config }
      : { enabled: false },
    release: { autoCreateMR: false, ...(options.release || {}) }
  }));

  const aiArgs = [];
  let aiFile = null;
  if (options.ai) {
    aiFile = path.join(fixture.root, 'fake-ai.json');
    fs.writeFileSync(aiFile, JSON.stringify(options.ai.responses || []));
    aiArgs.push('--fake-ai', aiFile);
  }

  const answerArgs = Object.entries(answers).flatMap(([name, value]) => ['--answer', `${name}=${JSON.stringify(value)}`]);
  const result = spawnSync(process.execPath, [path.join(TOOL_DIR, 'scripts/sandbox/run-release.js'), '--work', fixture.work, ...(options.files ? [] : ['--by-commits']), ...aiArgs, ...answerArgs, ...args], { env, encoding: 'utf8' });
  const requestsFile = aiFile && `${aiFile}.requests`;
  const aiRequests = requestsFile && fs.existsSync(requestsFile)
    ? fs.readFileSync(requestsFile, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
    : [];
  return { code: result.status, out: `${result.stdout}${result.stderr}`, aiRequests };
}

module.exports = { createFixture, runRelease, git, TOOL_DIR };
