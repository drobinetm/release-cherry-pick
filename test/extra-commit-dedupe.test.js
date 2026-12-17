'use strict';

// The same extra commit (given by hash) in two releases: once one of them is on staging, the other does not carry it again.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, runRelease } = require('./helpers/git-fixture');

test('an extra commit whose change already reached staging by another commit is not applied twice', () => {
  const fx = createFixture();
  try {
    fx.git('checkout', '-q', 'staging');
    fx.branch('feature/PB-2-y');
    const extra = fx.commit('shared helper used by several tasks', { 'app/Helper.php': '<?php\nfunction shared() {}\n' });
    fx.commit('[PB-2] the task', { 'app/Two.php': '<?php\n' });
    fx.push('feature/PB-2-y');
    // the first release carried the helper to staging: same change, another commit
    fx.git('checkout', '-q', 'staging');
    fx.git('cherry-pick', extra);
    fx.git('push', '-q', 'origin', 'staging');

    const { code, out } = runRelease(fx, ['-b', `PB-2[${extra.slice(0, 7)}]`], {}, { files: false });
    assert.equal(code, 0, out);
    assert.match(out, /\[PB-2\] release\/PB-2-y — PROCEDE/);
    // only the task's own commit is on the release branch: the helper is not applied (and not duplicated) on top of staging
    assert.equal(fx.git('rev-list', '--count', 'staging..release/PB-2-y'), '1');
    assert.equal(fx.git('show', 'release/PB-2-y:app/Helper.php') + '\n', '<?php\nfunction shared() {}\n');
  } finally {
    fx.cleanup();
  }
});
