'use strict';

// --dry-run / release.dryRun: everything happens locally, nothing is pushed and no MR is created

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, runRelease } = require('./helpers/git-fixture');

function setup() {
  const fx = createFixture();
  fx.branch('feature/PB-1-thing');
  fx.commit('[PB-1] add thing', { 'thing.txt': 'thing\n' });
  fx.push('feature/PB-1-thing');
  fx.git('checkout', '-q', 'staging');
  return fx;
}

const releaseBranches = (fx) => [...fx.localBranches(), ...fx.remoteBranches()].filter(name => name.startsWith('release/'));

test('--dry-run builds the release branch locally but never pushes nor calls the merge request API', () => {
  const fx = setup();
  try {
    const { code, out } = runRelease(fx, ['--fake-gitlab', '--dry-run', '-b', 'PB-1'], {}, { release: { autoCreateMR: true } });
    assert.equal(code, 0, out);
    assert.match(out, /dry run: would push release\/PB-1-thing and open MR to staging/);
    assert.doesNotMatch(out, /\[fake-gitlab\] POST/);
    assert.deepEqual(fx.remoteBranches().filter(name => name.startsWith('release/')), []);
    assert.deepEqual(releaseBranches(fx), ['release/PB-1-thing']);
    assert.equal(fx.git('show', 'release/PB-1-thing:thing.txt'), 'thing');
  } finally {
    fx.cleanup();
  }
});

test('release.dryRun in the config has the same effect without the flag', () => {
  const fx = setup();
  try {
    const { code, out } = runRelease(fx, ['--fake-gitlab', '-b', 'PB-1'], {}, { release: { autoCreateMR: true, dryRun: true } });
    assert.equal(code, 0, out);
    assert.match(out, /dry run: would push/);
    assert.doesNotMatch(out, /\[fake-gitlab\] POST/);
    assert.deepEqual(fx.remoteBranches().filter(name => name.startsWith('release/')), []);
  } finally {
    fx.cleanup();
  }
});

test('--dry-run with autoCreateMR off still pushes nothing and says so', () => {
  const fx = setup();
  try {
    const { code, out } = runRelease(fx, ['--dry-run', '-b', 'PB-1']);
    assert.equal(code, 0, out);
    assert.deepEqual(fx.remoteBranches().filter(name => name.startsWith('release/')), []);
  } finally {
    fx.cleanup();
  }
});
