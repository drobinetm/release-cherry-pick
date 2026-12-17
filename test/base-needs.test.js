'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { simpleGit } = require('simple-git');
const { filterNeedsNotOnBase, resolveBaseRef } = require('../src/git/base-needs');
const { createFixture } = require('./helpers/git-fixture');

test('what a stacked base already carries is not a missing prerequisite', async () => {
  const fx = createFixture();
  try {
    fx.commit('base work', { 'resources/views/components/reminders/table.blade.php': '<div></div>\n' });
    fx.git('push', '-q', 'origin', 'staging');
    fx.git('checkout', '-q', '-b', 'release/base-x');
    fx.commit('the base release adds a component', { 'resources/views/components/reminders/nav-link.blade.php': '<li></li>\n' });
    fx.git('push', '-q', '-u', 'origin', 'release/base-x');
    const git = simpleGit(fx.work);
    const needs = [
      { name: 'reminders.nav-link', expected: 'resources/views/components/reminders/nav-link.blade.php' },
      { name: 'reminders.other', expected: 'resources/views/components/reminders/other.blade.php' }
    ];
    assert.deepEqual((await filterNeedsNotOnBase({ git, base: 'release/base-x', needs })).map(need => need.name), ['reminders.other'], 'only what the base lacks stays');
    assert.equal((await filterNeedsNotOnBase({ git, base: null, needs })).length, 2, 'no base: nothing changes');
    assert.equal((await filterNeedsNotOnBase({ git, base: 'release/not-there', needs })).length, 2, 'an unreadable base keeps every need');
    assert.deepEqual(await filterNeedsNotOnBase({ git, base: 'release/base-x', needs: [] }), []);
    assert.equal(await resolveBaseRef(git, 'release/base-x'), 'origin/release/base-x');
    assert.equal(await resolveBaseRef(git, 'nope'), null);
  } finally {
    fx.cleanup();
  }
});
