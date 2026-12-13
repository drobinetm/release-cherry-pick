'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const answers = require('../src/utils/answers');
const { branchInfoFromName, proposeTaskIds } = require('../src/workflow/branch-task-id');
const { releaseBranchFor } = require('../src/git/release-branch');

const config = { git: { branchPrefix: { feature: 'feature/', refactor: 'refactor/', release: 'release/' } } };

test('a branch with a task ID in its name is not asked about', async () => {
  const handle = answers.install({ answers: {} });
  try {
    const info = await branchInfoFromName('feature/PB-123-list-user', config);
    assert.deepEqual(info, { taskId: 'PB-123', description: 'List user', branchName: 'feature/PB-123-list-user' });
  } finally { handle.restore(); }
});

test('a branch without task ID takes the one from the answers file', async () => {
  const handle = answers.install({ answers: { 'taskIdForBranch@refactor/reminder-morph': 'pb-t1468' } });
  try {
    const info = await branchInfoFromName('refactor/reminder-morph', config);
    assert.equal(info.taskId, 'PB-T1468');
    assert.equal(info.assignedTaskId, true);
    assert.equal(info.branchName, 'refactor/reminder-morph');
  } finally { handle.restore(); }
});

test('without an answer the run stops asking for it, naming the key to add', async () => {
  const handle = answers.install({ answers: {} });
  try {
    await assert.rejects(branchInfoFromName('refactor/reminder-morph', config), error => {
      assert.equal(error.code, 'ANSWER_REQUIRED');
      assert.ok('taskIdForBranch@refactor/reminder-morph' in error.template);
      return true;
    });
  } finally { handle.restore(); }
});

test('the plan proposes the IDs of the rest of the run and --yes takes the first one', async () => {
  const handle = answers.install({ yes: true });
  try {
    const info = await branchInfoFromName('refactor/reminder-morph', config, { proposals: ['PB-T1468', 'PB-T1424'] });
    assert.equal(info.taskId, 'PB-T1468');
  } finally { handle.restore(); }
});

test('an empty answer or an invalid ID skips the branch', async () => {
  for (const value of ['', 'not an id']) {
    const handle = answers.install({ answers: { 'taskIdForBranch@refactor/reminder-morph': value } });
    try {
      assert.equal(await branchInfoFromName('refactor/reminder-morph', config), null);
    } finally { handle.restore(); }
  }
});

test('proposeTaskIds lists each ID of the run once, from IDs and from branch names', () => {
  const ids = proposeTaskIds(['PB-T1468', 'feature/pb-t1424-x', 'refactor/reminder-morph', 'PB-T1468'], config.git.branchPrefix);
  assert.deepEqual(ids, ['PB-T1468', 'PB-T1424']);
});

test('releaseBranchFor names an assigned ID branch after both, and keeps the usual name otherwise', () => {
  const prefixes = config.git.branchPrefix;
  assert.equal(releaseBranchFor({ taskId: 'PB-T1468', branchName: 'refactor/reminder-morph', assignedTaskId: true }, prefixes), 'release/PB-T1468-refactor-reminder-morph');
  assert.equal(releaseBranchFor({ taskId: 'PB-123', branchName: 'feature/PB-123-list-user' }, prefixes), 'release/PB-123-list-user');
});
