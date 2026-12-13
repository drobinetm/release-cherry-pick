'use strict';

// A release whose files reference code that a release branch on origin already carries is stacked on it (never just BLOCKED);
// --base picks that release branch by hand

const test = require('node:test');
const assert = require('node:assert/strict');
const { scenario } = require('./helpers/closure-scenario');
const { runRelease } = require('./helpers/git-fixture');

// The scenario's PB-9 includes kpi.inc._missing, which no commit of its branch adds: a release branch of another task has it
function withCarrier() {
  const { fx } = scenario();
  fx.git('checkout', '-q', 'staging');
  fx.branch('release/PB-5-partials', 'staging');
  fx.commit('[PB-5] partials', { 'resources/views/kpi/inc/_missing.blade.php': '<p>partial</p>\n' });
  fx.push('release/PB-5-partials');
  fx.git('checkout', '-q', 'staging');
  return fx;
}

const isAncestor = (fx, ancestor, descendant) => {
  try {
    fx.git('merge-base', '--is-ancestor', ancestor, descendant);
    return true;
  } catch {
    return false;
  }
};

test('a missing reference that a release on origin carries: the release restarts stacked on it and goes through', () => {
  const fx = withCarrier();
  try {
    const { code, out } = runRelease(fx, ['-b', 'PB-9', '--with-dependencies']);
    assert.equal(code, 0, out);
    assert.match(out, /included files reference things that don't exist on the release branch/);
    assert.match(out, /PB-9 needs what PB-5 adds: stacking its release on release\/PB-5-partials/);
    assert.match(out, /Restarting PB-9 on release\/PB-5-partials/);
    assert.match(out, /✓ \[PB-9\] release\/PB-9-x — PROCEDE/);
    assert.match(out, /Stacked on PB-5 \(release\/PB-5-partials\)/);
    assert.ok(isAncestor(fx, 'origin/release/PB-5-partials', 'release/PB-9-x'), 'the release is built on the carrier');
  } finally {
    fx.cleanup();
  }
});

test('--no-dependencies does not stack: the release stays BLOCKED, as before', () => {
  const fx = withCarrier();
  try {
    const { out } = runRelease(fx, ['-b', 'PB-9', '--no-dependencies']);
    assert.match(out, /⛔ \[PB-9\] release\/PB-9-x — BLOCKED/);
    assert.deepEqual(fx.localBranches().filter(name => name === 'release/PB-9-x'), []);
  } finally {
    fx.cleanup();
  }
});

test('nothing carries it: BLOCKED, and the reason says where it could come from instead of stopping short', () => {
  const { fx } = scenario();
  try {
    const { out } = runRelease(fx, ['-b', 'PB-9', '--with-dependencies']);
    assert.match(out, /⛔ \[PB-9\] release\/PB-9-x — BLOCKED/);
    assert.match(out, /Reason: Included files reference missing files/);
  } finally {
    fx.cleanup();
  }
});

test('--base stacks the release on that release branch by hand, and fails clearly when it is not on origin', () => {
  const fx = withCarrier();
  try {
    const { code, out } = runRelease(fx, ['-b', 'PB-9', '--with-dependencies', '--base', 'release/PB-5-partials']);
    assert.equal(code, 0, out);
    assert.match(out, /✓ \[PB-9\] release\/PB-9-x — PROCEDE/);
    assert.match(out, /Stacked on release\/PB-5-partials \(--base\)/);
    assert.ok(isAncestor(fx, 'origin/release/PB-5-partials', 'release/PB-9-x'));
    const missing = runRelease(fx, ['-b', 'PB-9', '--with-dependencies', '--base', 'release/PB-404-nope']);
    assert.match(missing.out, /--base release\/PB-404-nope: that branch was not found on origin/);
  } finally {
    fx.cleanup();
  }
});
