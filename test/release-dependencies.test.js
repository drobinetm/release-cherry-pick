'use strict';

// End-to-end: the real release flow in a throwaway clone (see helpers/git-fixture.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, runRelease } = require('./helpers/git-fixture');

// PB-2 builds on module.txt, which only PB-1's commit and an untagged helper commit create
function dependencyFixture() {
  const fx = createFixture();
  fx.branch('feature/PB-1-base');
  fx.commit('[PB-1] add module', { 'module.txt': 'one\n' });
  fx.push('feature/PB-1-base');
  fx.branch('feature/PB-2-child');
  fx.commit('[PB-1] add module', { 'module.txt': 'one\n' });
  fx.commit('tweak module helper', { 'module.txt': 'one\nhelper\n' });
  fx.commit('[PB-2] use module', { 'module.txt': 'one\nhelper\ntwo\n' });
  fx.push('feature/PB-2-child');
  fx.git('checkout', '-q', 'staging');
  return fx;
}

const releaseBranches = (fx) => [...fx.localBranches(), ...fx.remoteBranches()].filter(name => name.startsWith('release/'));

test('answering "no" skips the task as BLOCKED and creates nothing', () => {
  const fx = dependencyFixture();
  try {
    const { code, out } = runRelease(fx, ['--no-closure', '-b', 'PB-2'], { releaseDependencies: false });
    assert.equal(code, 0, out);
    assert.match(out, /PB-2 depends on: PB-1 \(1 commit\), plus 1 untagged commit/);
    assert.match(out, /⛔ \[PB-2\] release\/PB-2-child — BLOCKED/);
    assert.match(out, /Blocked by: PB-1/);
    assert.match(out, /BLOCKED: 1/);
    assert.deepEqual(releaseBranches(fx), []);
    assert.equal(fx.git('rev-parse', '--abbrev-ref', 'HEAD'), 'staging');
    assert.equal(fx.git('status', '--porcelain'), '');
  } finally {
    fx.cleanup();
  }
});

test('--no-dependencies blocks without asking; --with-dependencies releases them first, stacked', () => {
  const fx = dependencyFixture();
  try {
    const off = runRelease(fx, ['--no-closure', '-b', 'PB-2', '--no-dependencies']);
    assert.equal(off.code, 0, off.out);
    assert.doesNotMatch(off.out, /Analyze\/release the dependencies first/);
    assert.match(off.out, /BLOCKED \(--no-dependencies\)|disabled \(--no-dependencies\)/);
    assert.deepEqual(releaseBranches(fx), []);

    // untagged commits are never taken along automatically: the retry conflicts on the helper
    const on = runRelease(fx, ['--no-closure', '-b', 'PB-2', '--with-dependencies']);
    assert.equal(on.code, 0, on.out);
    assert.match(on.out, /✓ \[PB-1\] release\/PB-1-base — PROCEDE/);
    assert.match(on.out, /⚠ \[PB-2\] release\/PB-2-child — CONFLICT/);
    assert.match(on.out, /untagged commit\(s\) touching the conflicting files were not included/);
    // dependencies stay local when autoCreateMR is off, and nothing was pushed
    assert.deepEqual(fx.remoteBranches().filter(name => name.startsWith('release/')), []);
    assert.deepEqual(fx.localBranches().filter(name => name.startsWith('release/')), ['release/PB-1-base']);
  } finally {
    fx.cleanup();
  }
});

test('picking the untagged commit releases both tasks, the second branch stacked on the first', () => {
  const fx = dependencyFixture();
  try {
    const helper = fx.git('log', '--format=%H', '--grep=tweak module helper', 'origin/feature/PB-2-child');
    const { code, out } = runRelease(fx, ['--no-closure', '-b', 'PB-2'], { releaseDependencies: true, untaggedCommits: [helper] });
    assert.equal(code, 0, out);
    assert.match(out, /✓ \[PB-1\] release\/PB-1-base — PROCEDE/);
    assert.match(out, /✓ \[PB-2\] release\/PB-2-child — PROCEDE/);
    assert.match(out, /Stacked on: PB-1 \(release\/PB-1-base, PROCEDE\)/);
    assert.match(out, /untagged commit\(s\) were included at your request/);

    // PB-2's branch contains PB-1's release branch, and its own commit on top
    assert.doesNotThrow(() => fx.git('merge-base', '--is-ancestor', 'release/PB-1-base', 'release/PB-2-child'));
    assert.deepEqual(fx.git('log', '--format=%s', 'staging..release/PB-2-child').split('\n'), [
      '[PB-2] use module', 'tweak module helper', '[PB-1] add module'
    ]);
    // the picked untagged commit travels with the dependency it follows in history
    assert.deepEqual(fx.git('log', '--format=%s', 'staging..release/PB-1-base').split('\n'), ['tweak module helper', '[PB-1] add module']);
  } finally {
    fx.cleanup();
  }
});

test('a dependency cycle ends with both tasks BLOCKED and a clear message', () => {
  const fx = createFixture();
  try {
    // PB-1 needs PB-2's commit (cyc-g.txt) and PB-2 needs PB-1's (cyc-f.txt)
    const a1 = { 'cyc-f.txt': 'f\n' };
    const b1 = { 'cyc-g.txt': 'g\n', 'cyc-f.txt': 'f\nf2\n' };
    fx.branch('feature/PB-1-a');
    fx.commit('[PB-1] add f', a1);
    fx.commit('[PB-2] add g, extend f', b1);
    fx.commit('[PB-1] extend g', { 'cyc-g.txt': 'g\ng2\n' });
    fx.push('feature/PB-1-a');
    fx.branch('feature/PB-2-b');
    fx.commit('[PB-1] add f', a1);
    fx.commit('[PB-2] add g, extend f', b1);
    fx.push('feature/PB-2-b');
    fx.git('checkout', '-q', 'staging');

    const { code, out } = runRelease(fx, ['-b', 'PB-1', '--with-dependencies']);
    assert.equal(code, 0, out);
    assert.match(out, /Dependency cycle: PB-1 -> PB-2 -> PB-1/);
    assert.match(out, /⛔ \[PB-2\] .* — BLOCKED/);
    assert.match(out, /⛔ \[PB-1\] .* — BLOCKED/);
    assert.match(out, /PROCEDE: 0 .* BLOCKED: 2/);
    assert.deepEqual(releaseBranches(fx), []);
  } finally {
    fx.cleanup();
  }
});

test('a plain textual conflict with no missing prerequisite is still just a CONFLICT', () => {
  const fx = createFixture();
  try {
    fx.commit('shared', { 'shared.txt': 'a\n' });
    fx.git('push', '-q', 'origin', 'staging');
    fx.branch('feature/PB-3-x');
    fx.commit('[PB-3] change', { 'shared.txt': 'from-feature\n' });
    fx.push('feature/PB-3-x');
    fx.git('checkout', '-q', 'staging');
    fx.commit('staging moves on', { 'shared.txt': 'from-staging\n' });
    fx.git('push', '-q', 'origin', 'staging');

    const { code, out } = runRelease(fx, ['-b', 'PB-3']);
    assert.equal(code, 0, out);
    assert.match(out, /⚠ \[PB-3\] release\/PB-3-x — CONFLICT/);
    assert.match(out, /Conflicting files: shared\.txt/);
    assert.doesNotMatch(out, /depends on|Analyze\/release|BLOCKED: [1-9]/);
    assert.deepEqual(releaseBranches(fx), []);
  } finally {
    fx.cleanup();
  }
});

test('tagged merge commits that are skipped are listed in the summary', () => {
  const fx = createFixture();
  try {
    fx.branch('feature/PB-6-x');
    fx.commit('[PB-6] real work', { 'a.txt': '1\n' });
    fx.git('checkout', '-q', '-b', 'side', 'staging');
    fx.commit('side work', { 'side.txt': 's\n' });
    fx.git('checkout', '-q', 'feature/PB-6-x');
    fx.git('merge', '--no-ff', '-q', '-m', '[PB-6] merge side', 'side');
    fx.push('feature/PB-6-x');
    fx.git('checkout', '-q', 'staging');

    const { code, out } = runRelease(fx, ['-b', 'PB-6']);
    assert.equal(code, 0, out);
    assert.match(out, /✓ \[PB-6\] release\/PB-6-x — PROCEDE/);
    assert.match(out, /1 tagged merge commit\(s\) were skipped — a merge can't be cherry-picked/);
  } finally {
    fx.cleanup();
  }
});

test('several branches for a task: the one with all the tagged commits is the default', () => {
  const fx = createFixture();
  try {
    fx.branch('feature/PB-5-small');
    fx.commit('[PB-5] first', { 'a.txt': '1\n' });
    fx.push('feature/PB-5-small');
    fx.branch('feature/PB-5-big', 'feature/PB-5-small');
    fx.commit('[PB-5] second', { 'a.txt': '2\n' });
    fx.push('feature/PB-5-big');
    fx.git('checkout', '-q', 'staging');

    const { code, out } = runRelease(fx, ['-b', 'PB-5']);
    assert.equal(code, 0, out);
    assert.match(out, /feature\/PB-5-big contains all the tagged commits of the other branch\(es\); it's the default/);
    assert.match(out, /Select the branch for PB-5: -> "feature\/PB-5-big"|\[PB-5\] release\/PB-5-big — PROCEDE/);
  } finally {
    fx.cleanup();
  }
});
