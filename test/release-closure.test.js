'use strict';

// End-to-end: the real release flow growing a task into its closure (see helpers/closure-scenario.js)

const test = require('node:test');
const assert = require('node:assert/strict');
const { scenario } = require('./helpers/closure-scenario');
const { createFixture, runRelease } = require('./helpers/git-fixture');

test('--with-dependencies releases the closure: commits without the task ID travel with it, in history order', () => {
  const { fx, c } = scenario({ missingPartial: false });
  try {
    const { code, out } = runRelease(fx, ['-b', 'PB-9', '--with-dependencies']);
    assert.equal(code, 0, out);
    assert.match(out, /✓ \[PB-9\] release\/PB-9-x — PROCEDE/);
    assert.match(out, /Commit closure: 5 commit\(s\)/);
    assert.match(out, /already on the base under another SHA|1 already on the base/);

    assert.deepEqual(fx.git('log', '--format=%s', '--reverse', 'staging..release/PB-9-x').split('\n'), [
      'kpi engine', '[PB-9] dashboard', 'styles partial', '[PB-8] helper', 'tweak dashboard'
    ]);
    // the unrelated [PB-8] commit, the docs, the lock file and the style commit stayed out
    assert.equal(fx.git('ls-tree', '-r', '--name-only', 'release/PB-9-x').split('\n').filter(f => /Other\.php|docs\/|composer\.lock/.test(f)).length, 0);
    assert.ok(c.tagged);
  } finally {
    fx.cleanup();
  }
});

test('--no-closure releases only the tagged commits, and the safety check still refuses code whose references are missing', () => {
  const { fx } = scenario({ missingPartial: false });
  try {
    const { code, out } = runRelease(fx, ['-b', 'PB-9', '--no-closure']);
    assert.equal(code, 0, out);
    assert.doesNotMatch(out, /Commit closure/);
    assert.match(out, /Found 1 commits to cherry-pick/);
    assert.match(out, /included files reference things that don't exist on the release branch/);
    assert.match(out, /⛔ \[PB-9\] release\/PB-9-x — BLOCKED/);
    assert.deepEqual([...fx.localBranches(), ...fx.remoteBranches()].filter(b => b.startsWith('release/')), []);
  } finally {
    fx.cleanup();
  }
});

test('the closure list is a question: the harness takes the checked defaults, a "no" to dependencies skips it', () => {
  const { fx } = scenario({ missingPartial: false });
  try {
    const ask = runRelease(fx, ['-b', 'PB-9']);
    assert.equal(ask.code, 0, ask.out);
    assert.match(ask.out, /Commits to release for PB-9 \(space to toggle\):/);
    assert.equal(fx.git('log', '--format=%s', '--reverse', 'staging..release/PB-9-x').split('\n').length, 5);
  } finally {
    fx.cleanup();
  }

  const second = scenario({ missingPartial: false });
  try {
    const off = runRelease(second.fx, ['-b', 'PB-9', '--no-dependencies']);
    assert.doesNotMatch(off.out, /Commits to release for/);
    assert.match(off.out, /— BLOCKED/);
  } finally {
    second.fx.cleanup();
  }
});

test('a task commit already on the base under another SHA is reported and not applied', () => {
  const fx = createFixture();
  try {
    fx.branch('feature/PB-4-x');
    const same = fx.commit('[PB-4] already shipped', { 'a.txt': '1\n' });
    fx.push('feature/PB-4-x');
    fx.git('checkout', '-q', 'staging');
    fx.commit('staging moves on', { 'b.txt': '1\n' }); // another parent: the pick gets a new SHA
    fx.git('cherry-pick', same);
    fx.git('push', '-q', 'origin', 'staging');

    const { code, out } = runRelease(fx, ['-b', 'PB-4']);
    assert.equal(code, 0, out);
    assert.match(out, /is already on the base under another SHA — not applied/);
    assert.match(out, /— SKIPPED/);
    assert.deepEqual([...fx.localBranches(), ...fx.remoteBranches()].filter(b => b.startsWith('release/')), []);
  } finally {
    fx.cleanup();
  }
});

test('a referenced file that nothing provides is a hard failure: BLOCKED, nothing pushed, nothing left behind', () => {
  const { fx } = scenario(); // show.blade.php includes kpi.inc._missing, which no commit adds
  try {
    const { code, out } = runRelease(fx, ['-b', 'PB-9', '--with-dependencies']);
    assert.equal(code, 0, out);
    assert.match(out, /included files reference things that don't exist on the release branch: resources\/views\/kpi\/show\.blade\.php -> view kpi\.inc\._missing/);
    assert.match(out, /⛔ \[PB-9\] release\/PB-9-x — BLOCKED/);
    assert.match(out, /Reason: Included files reference missing files/);
    assert.deepEqual([...fx.localBranches(), ...fx.remoteBranches()].filter(b => b.startsWith('release/')), []);
  } finally {
    fx.cleanup();
  }
});
