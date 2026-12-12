'use strict';

// The sibling rule: a new file of the branch next to owned files is the task's too only when the owned files make up a cluster of
// the directory; a directory with one file per feature (routes/inc) must not turn the neighbour of ONE owned file into the task's.

const test = require('node:test');
const assert = require('node:assert/strict');
const { simpleGit } = require('simple-git');
const { createFixture } = require('./helpers/git-fixture');
const { computeOwnership } = require('../src/git/ownership');

async function ownershipOf(fx, seeds) {
  const git = simpleGit(fx.work);
  return computeOwnership({ git, sourceRef: 'origin/feature/PB-1-x', stagingBranch: 'staging', taskId: 'PB-1', seeds });
}

test('the neighbour of a single owned file in a directory of independent features is not taken along', async () => {
  const fx = createFixture();
  try {
    fx.git('checkout', '-q', 'staging');
    fx.branch('feature/PB-1-x');
    fx.commit('add the documents routes (untagged, another feature)', { 'routes/inc/documents.php': '<?php // documents\n' });
    const tagged = fx.commit('[PB-1] add the reminders routes', { 'routes/inc/reminders.php': '<?php // reminders\n' });
    fx.push('feature/PB-1-x');
    const ownership = await ownershipOf(fx, [{ hash: tagged, message: '[PB-1] add the reminders routes' }]);
    assert.deepEqual([...ownership.owned.keys()], ['routes/inc/reminders.php']);
    assert.ok(ownership.leftOut.some(item => item.file === 'routes/inc/documents.php'));
  } finally {
    fx.cleanup();
  }
});

test('a cluster of owned files still takes its untagged neighbour in the same directory', async () => {
  const fx = createFixture();
  try {
    fx.git('checkout', '-q', 'staging');
    fx.branch('feature/PB-1-x');
    fx.commit('the neighbour (untagged)', { 'src/reminder/Helper.php': '<?php // helper\n' });
    const tagged = fx.commit('[PB-1] the reminder classes', { 'src/reminder/A.php': '<?php // a\n', 'src/reminder/B.php': '<?php // b\n', 'src/reminder/C.php': '<?php // c\n' });
    fx.push('feature/PB-1-x');
    const ownership = await ownershipOf(fx, [{ hash: tagged, message: '[PB-1] the reminder classes' }]);
    assert.deepEqual([...ownership.owned.keys()].sort(), ['src/reminder/A.php', 'src/reminder/B.php', 'src/reminder/C.php', 'src/reminder/Helper.php']);
    assert.match(ownership.owned.get('src/reminder/Helper.php').reason, /sibling of 3 owned file\(s\)/);
  } finally {
    fx.cleanup();
  }
});
