'use strict';

// The extra checks inside the real release flow: warnings end as notes, a confirmed "block" check stops the task,
// and --no-extra-checks skips them. (The checks themselves are tested in extra-checks.test.js.)

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, runRelease } = require('./helpers/git-fixture');

function fixtureWithMissingKey() {
  const fx = createFixture();
  fx.git('checkout', '-q', 'staging');
  fx.commit('lang', { 'lang/en/messages.php': "<?php\nreturn ['welcome' => 'Hello'];\n" });
  fx.git('push', '-q', 'origin', 'staging');
  fx.branch('feature/PB-1-screen');
  fx.commit('[PB-1] screen', { 'resources/views/home.blade.php': "<p>{{ __('messages.ghost') }}</p>\n" });
  fx.push('feature/PB-1-screen');
  fx.git('checkout', '-q', 'staging');
  return fx;
}

test('a built-in warning is reported as a note and the release still goes ahead', () => {
  const fx = fixtureWithMissingKey();
  try {
    const { code, out } = runRelease(fx, ['-b', 'PB-1'], {}, { files: false });
    assert.equal(code, 0, out);
    assert.match(out, /\[missing-translations\] resources\/views\/home\.blade\.php:1: .*messages\.ghost/);
    assert.match(out, /\[PB-1\] release\/PB-1-screen — PROCEDE/);
  } finally {
    fx.cleanup();
  }
});

test('--no-extra-checks and an empty release.builtinChecks skip them', () => {
  const fx = fixtureWithMissingKey();
  try {
    const skipped = runRelease(fx, ['-b', 'PB-1', '--no-extra-checks'], {}, { files: false });
    assert.equal(skipped.code, 0, skipped.out);
    assert.doesNotMatch(skipped.out, /\[missing-translations\]/);
  } finally {
    fx.cleanup();
  }
  const fx2 = fixtureWithMissingKey();
  try {
    const none = runRelease(fx2, ['-b', 'PB-1'], {}, { files: false, release: { builtinChecks: [] } });
    assert.equal(none.code, 0, none.out);
    assert.doesNotMatch(none.out, /\[missing-translations\]/);
  } finally {
    fx2.cleanup();
  }
});

test('a release.checks entry with severity block stops the task as BLOCKED and the branch is not kept', () => {
  const fx = fixtureWithMissingKey();
  try {
    const { code, out } = runRelease(fx, ['-b', 'PB-1'], {}, { files: false, release: { checks: [{ name: 'no-ghost', pattern: 'ghost', files: ['resources/**'], severity: 'block', message: 'ghost keys are not allowed' }] } });
    assert.equal(code, 0, out);
    assert.match(out, /BLOCKED: 1/);
    assert.match(out, /Blocked by release\.checks: \[no-ghost\] resources\/views\/home\.blade\.php: ghost keys are not allowed/);
    assert.ok(!fx.localBranches().includes('release/PB-1-screen'), 'a blocked release is not kept');
  } finally {
    fx.cleanup();
  }
});
