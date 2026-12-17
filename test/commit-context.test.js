'use strict';

// Trailers and hook environment of a task's commits, git's directory-rename detection off, the base checks and the interleaving of
// the tagged commits of a branch.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createFixture } = require('./helpers/git-fixture');
const { createGit } = require('../src/git/instance');
const ctx = require('../src/git/commit-context');
const { runBaseChecks } = require('../src/git/base-checks');
const { analyzeInterleaving, describeInterleaving } = require('../src/git/interleaving');

function inRepo(fx, fn) {
  const cwd = process.cwd();
  process.chdir(fx.work);
  return Promise.resolve().then(fn).finally(() => process.chdir(cwd));
}

// require('../src/git/cherry-pick') makes its git at load time (cwd): load it after moving into the fixture
function freshCherryPick() {
  delete require.cache[require.resolve('../src/git/cherry-pick')];
  return require('../src/git/cherry-pick');
}

function hook(fx, name, body) {
  const file = path.join(fx.work, '.git', 'hooks', name);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

function repoWithTask(files = { 'app/Thing.php': '<?php // thing\n' }) {
  const fx = createFixture();
  fx.commit('init', { 'README.md': 'x\n' });
  fx.git('branch', '-M', 'staging');
  fx.push('staging');
  fx.git('checkout', '-q', '-b', 'feature/PB-1-thing');
  const hash = fx.commit('[PB-1] add thing', files);
  fx.push('feature/PB-1-thing');
  fx.git('checkout', '-q', '-b', 'release/PB-1-thing', 'staging');
  return { fx, hash };
}

test('specs: [TASK:]NAME=value, per task, validated', () => {
  const trailers = ctx.parseTaskSpecs(['No-tests=because it is a config change', 'pb-2:Reviewed-by=Ana'], '--commit-trailer');
  assert.deepEqual(ctx.contextForTask('PB-1', { trailers, env: [] }).trailers, [{ name: 'No-tests', value: 'because it is a config change' }]);
  assert.equal(ctx.contextForTask('PB-2', { trailers, env: [] }).trailers.length, 2);
  assert.throws(() => ctx.parseTaskSpecs(['nonsense'], '--commit-trailer'), /not \[TASK:\]NAME=value/);
  assert.throws(() => ctx.contextForTask('PB-1', { trailers: [{ task: null, name: 'bad name', value: 'x' }], env: [] }), /trailer token/);
  assert.throws(() => ctx.contextForTask('PB-1', { trailers: [], env: [{ task: null, name: '1BAD', value: 'x' }] }), /environment variable name/);
  assert.equal(ctx.withTrailers('msg', { trailers: [{ name: 'A', value: 'b' }], env: {} }), 'msg\n\nA: b\n');
  assert.equal(ctx.withTrailers('msg\n\nA: b\n', { trailers: [{ name: 'A', value: 'b' }], env: {} }), 'msg\n\nA: b\n');
});

test('with a trailer the commit-msg hook sees it: a cherry-pick of a commit that would be rejected goes through', async () => {
  const { fx } = repoWithTask();
  hook(fx, 'commit-msg', 'grep -q "^No-tests: .\\{10,\\}" "$1" || { echo "needs No-tests" >&2; exit 1; }');
  await inRepo(fx, async () => {
    const { cherryPickCommits } = freshCherryPick();
    const commits = [{ hash: fx.git('rev-parse', 'feature/PB-1-thing'), message: '[PB-1] add thing' }];
    ctx.setCommitContext({ trailers: [{ name: 'No-tests', value: 'configuration only change' }], env: {} });
    try {
      const result = await cherryPickCommits('feature/PB-1-thing', 'PB-1', 'staging', commits);
      assert.equal(result.success, true);
    } finally {
      ctx.setCommitContext(null);
    }
    assert.match(fx.git('log', '-1', '--format=%B'), /\[PB-1\] add thing\n\nNo-tests: configuration only change/);
  });
});

test('the commits the tool makes itself (files and snapshot strategies) carry the trailers and the hook environment', async () => {
  const { fx } = repoWithTask();
  hook(fx, 'commit-msg', 'grep -q "^No-tests: .\\{10,\\}" "$1" || { echo "needs No-tests" >&2; exit 1; }');
  hook(fx, 'pre-commit', '[ "$SKIP_CHECK" = "1" ] || { echo "check failed" >&2; exit 1; }');
  await inRepo(fx, async () => {
    const git = createGit(fx.work);
    fs.writeFileSync(path.join(fx.work, 'a.txt'), 'a\n');
    fx.git('add', 'a.txt');
    ctx.setCommitContext({ trailers: [], env: {} });
    await assert.rejects(() => ctx.commitWithContext(git, '[PB-1] files'), /pre-commit|check failed|hook/i);
    ctx.setCommitContext({ trailers: [{ name: 'No-tests', value: 'configuration only change' }], env: {} });
    await assert.rejects(() => ctx.commitWithContext(git, '[PB-1] files'), /check failed/);
    ctx.setCommitContext({ trailers: [{ name: 'No-tests', value: 'configuration only change' }], env: { SKIP_CHECK: '1' } });
    try {
      await ctx.commitWithContext(git, '[PB-1] files');
    } finally {
      ctx.setCommitContext(null);
    }
    assert.match(fx.git('log', '-1', '--format=%B'), /\[PB-1\] files\n\nNo-tests: configuration only change/);
  });
});

test('git directory-rename detection is off by default; turned on it reports the redirected file as a conflict', async () => {
  for (const [directoryRenames, success] of [[false, true], [true, false]]) {
    const fx = createFixture();
    fx.commit('init', { 'old/x.php': '<?php // x\n' });
    fx.git('branch', '-M', 'staging');
    fx.push('staging');
    fx.git('checkout', '-q', '-b', 'feature/PB-1-y');
    const hash = fx.commit('[PB-1] add y in the old directory', { 'old/y.php': '<?php // y\n' });
    fx.git('checkout', '-q', 'staging');
    fs.mkdirSync(path.join(fx.work, 'new'));
    fx.git('mv', 'old/x.php', 'new/x.php');
    fx.git('commit', '-q', '-m', 'move the directory');
    fx.push('staging');
    fx.git('checkout', '-q', '-b', 'release/PB-1-y', 'staging');
    await inRepo(fx, async () => {
      const { cherryPickCommits } = freshCherryPick();
      ctx.setCommitContext(null);
      const result = await cherryPickCommits('feature/PB-1-y', 'PB-1', 'staging', [{ hash, message: '[PB-1] add y' }], { directoryRenames });
      assert.equal(result.success, success, `directoryRenames ${directoryRenames}`);
    });
    if (success) assert.equal(fs.existsSync(path.join(fx.work, 'old/y.php')), true);
  }
});

test('a commit-msg hook that mentions No-tests is detected from .husky and the scripts it runs', () => {
  const { fx } = repoWithTask();
  fs.mkdirSync(path.join(fx.work, '.husky'));
  fs.writeFileSync(path.join(fx.work, '.husky', 'commit-msg'), 'node .husky/require-tests.cjs "$1"\n');
  fs.writeFileSync(path.join(fx.work, '.husky', 'require-tests.cjs'), '// reject unless a line "No-tests: <reason>" is present\n');
  const found = ctx.detectCommitHooks(fx.work);
  assert.equal(found.requireTests, true);
  assert.ok(found.files.some(file => file.endsWith('require-tests.cjs')));
  assert.equal(ctx.detectCommitHooks(path.join(fx.work, 'app')).requireTests, false);
});

test('base checks: a failing one is reported on a clean base, and not run elsewhere', async () => {
  const { fx } = repoWithTask();
  fx.git('checkout', '-q', 'staging');
  fx.git('fetch', '-q', 'origin');
  const git = createGit(fx.work);
  const config = { release: { baseChecks: [{ name: 'static analysis', command: ['phpstan', 'analyse'] }] } };
  const failing = await runBaseChecks({ git, cwd: fx.work, config, stagingBranch: 'staging', exec: async () => ({ ok: false, output: 'Ignored error pattern was not matched: ReminderRepository.php' }) });
  assert.equal(failing[0].status, 'failed');
  assert.match(failing[0].detail, /ReminderRepository/);
  const passing = await runBaseChecks({ git, cwd: fx.work, config, stagingBranch: 'staging', exec: async () => ({ ok: true, output: '' }) });
  assert.equal(passing[0].status, 'passed');
  const missing = await runBaseChecks({ git, cwd: fx.work, config, stagingBranch: 'staging', exec: async () => ({ ok: false, notFound: true, output: 'ENOENT' }) });
  assert.equal(missing[0].status, 'not-run');
  fx.git('checkout', '-q', 'feature/PB-1-thing');
  const elsewhere = await runBaseChecks({ git, cwd: fx.work, config, stagingBranch: 'staging', exec: async () => { throw new Error('must not run'); } });
  assert.equal(elsewhere[0].status, 'not-run');
  assert.match(elsewhere[0].detail, /not origin\/staging/);
  assert.deepEqual(await runBaseChecks({ git, cwd: fx.work, config: { release: {} }, stagingBranch: 'staging' }), []);
});

test('a branch built on another task and woven with it says so', async () => {
  const fx = createFixture();
  fx.commit('init', { 'README.md': 'x\n' });
  fx.git('branch', '-M', 'staging');
  fx.push('staging');
  fx.git('checkout', '-q', '-b', 'refactor/PB-64-api');
  for (let i = 1; i <= 3; i++) fx.commit(`[PB-40] foundation ${i}`, { [`a${i}.php`]: 'a\n' });
  fx.commit('[PB-64] the api', { 'api.php': 'a\n' });
  fx.commit('[PB-40] late fix', { 'late.php': 'a\n' });
  fx.push('refactor/PB-64-api');
  fx.git('fetch', '-q', 'origin');
  const analysis = await analyzeInterleaving({ git: createGit(fx.work), sourceRef: 'origin/refactor/PB-64-api', stagingBranch: 'staging', taskId: 'PB-64' });
  assert.deepEqual(analysis.order.map(item => [item.task, item.commits]), [['PB-40', 4], ['PB-64', 1]]);
  assert.deepEqual(analysis.entangled, [{ task: 'PB-40', before: 3, between: 0, after: 1, mustReleaseFirst: true }]);
  assert.match(describeInterleaving(analysis, 'PB-64')[0], /3 commit\(s\) BEFORE PB-64's own, 1 AFTER them — PB-64 was built on it and cannot go out without PB-40/);
  const alone = await analyzeInterleaving({ git: createGit(fx.work), sourceRef: 'origin/refactor/PB-64-api', stagingBranch: 'staging', taskId: 'PB-40' });
  assert.deepEqual(alone.entangled, [{ task: 'PB-64', before: 0, between: 1, after: 0, mustReleaseFirst: true }]);
});
