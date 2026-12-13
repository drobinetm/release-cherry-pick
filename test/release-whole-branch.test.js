'use strict';

// A branch whose name has no task ID is released as a whole: the user picks the release branch, every
// commit of the branch that staging lacks goes to it (tagged or not), and the ID is optional

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, runRelease } = require('./helpers/git-fixture');

function setup() {
  const fx = createFixture();
  fx.branch('feature/reminder-morph');
  fx.commit('add the reminder table', { 'reminders.txt': 'one\n' });
  fx.commit('[PB-9] tagged for another task', { 'other.txt': 'two\n' });
  fx.commit('fix the reminder table', { 'reminders.txt': 'one\nthree\n' });
  fx.push('feature/reminder-morph');
  fx.git('checkout', '-q', 'staging');
  return fx;
}

const KEY = 'releaseBranchName';
const run = (fx, name, extra = []) => runRelease(fx, ['--fake-gitlab', '--dry-run', '-b', 'feature/reminder-morph', ...extra], { [KEY]: name }, { release: { autoCreateMR: true } });

test('every commit of the branch goes to the release branch the user named, with the ID taken from its name', () => {
  const fx = setup();
  try {
    const { code, out } = run(fx, 'release/PB-T1468-reminder-morph');
    assert.equal(code, 0, out);
    assert.match(out, /3 commit\(s\) that staging lacks go to the release branch/);
    assert.deepEqual(fx.localBranches().filter(name => name.startsWith('release/')), ['release/PB-T1468-reminder-morph']);
    assert.equal(fx.git('show', 'release/PB-T1468-reminder-morph:reminders.txt'), 'one\nthree');
    assert.equal(fx.git('show', 'release/PB-T1468-reminder-morph:other.txt'), 'two');
  } finally {
    fx.cleanup();
  }
});

test('a release branch name without an ID works too', () => {
  const fx = setup();
  try {
    const { code, out } = run(fx, 'release/reminder-morph');
    assert.equal(code, 0, out);
    assert.deepEqual(fx.localBranches().filter(name => name.startsWith('release/')), ['release/reminder-morph']);
    assert.equal(fx.git('show', 'release/reminder-morph:other.txt'), 'two');
  } finally {
    fx.cleanup();
  }
});

test('an empty answer skips the branch and creates nothing', () => {
  const fx = setup();
  try {
    const { out } = run(fx, '');
    assert.match(out, /Skipping feature\/reminder-morph/);
    assert.deepEqual(fx.localBranches().filter(name => name.startsWith('release/')), []);
  } finally {
    fx.cleanup();
  }
});
