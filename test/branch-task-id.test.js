'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const answers = require('../src/utils/answers');
const { branchInfoFromName, proposeTaskIds, proposeReleaseBranch } = require('../src/workflow/branch-task-id');
const { releaseBranchFor } = require('../src/git/release-branch');
const { buildFallbackTitle } = require('../src/gitlab/mr-creator');

const config = { git: { branchPrefix: { feature: 'feature/', refactor: 'refactor/', release: 'release/' } } };
const KEY = 'releaseBranchName@refactor/reminder-morph';

test('a branch with a task ID in its name is not asked about', async () => {
  const handle = answers.install({ answers: {} });
  try {
    const info = await branchInfoFromName('feature/PB-123-list-user', config);
    assert.deepEqual(info, { taskId: 'PB-123', hasTaskId: true, description: 'List user', branchName: 'feature/PB-123-list-user' });
  } finally { handle.restore(); }
});

test('a branch without task ID takes the release branch from the answers file and the ID from its name', async () => {
  const handle = answers.install({ answers: { [KEY]: 'release/PB-T1468-refactor-reminder-morph' } });
  try {
    const info = await branchInfoFromName('refactor/reminder-morph', config);
    assert.equal(info.taskId, 'PB-T1468');
    assert.equal(info.hasTaskId, true);
    assert.equal(info.wholeBranch, true);
    assert.equal(info.branchName, 'refactor/reminder-morph');
    assert.equal(releaseBranchFor(info, config.git.branchPrefix), 'release/PB-T1468-refactor-reminder-morph');
  } finally { handle.restore(); }
});

test('a release branch name without an ID is allowed: no task ID, the branch name is only a label', async () => {
  const handle = answers.install({ answers: { [KEY]: 'release/reminder-morph' } });
  try {
    const info = await branchInfoFromName('refactor/reminder-morph', config);
    assert.equal(info.hasTaskId, false);
    assert.equal(info.taskId, 'refactor/reminder-morph');
    assert.equal(info.wholeBranch, true);
    assert.equal(releaseBranchFor(info, config.git.branchPrefix), 'release/reminder-morph');
  } finally { handle.restore(); }
});

test('without an answer the run stops asking for it, naming the key to add', async () => {
  const handle = answers.install({ answers: {} });
  try {
    await assert.rejects(branchInfoFromName('refactor/reminder-morph', config), error => {
      assert.equal(error.code, 'ANSWER_REQUIRED');
      assert.equal(error.template[KEY], 'release/refactor-reminder-morph');
      return true;
    });
  } finally { handle.restore(); }
});

test('the proposal borrows the first ID of the rest of the run, and --yes takes it', async () => {
  assert.equal(proposeReleaseBranch('refactor/reminder-morph', config.git.branchPrefix, ['PB-T1468', 'PB-T1424']), 'release/PB-T1468-refactor-reminder-morph');
  const handle = answers.install({ yes: true });
  try {
    const info = await branchInfoFromName('refactor/reminder-morph', config, { proposals: ['PB-T1468'] });
    assert.equal(info.releaseBranch, 'release/PB-T1468-refactor-reminder-morph');
    assert.equal(info.taskId, 'PB-T1468');
  } finally { handle.restore(); }
});

test('an empty answer or an invalid branch name skips the branch', async () => {
  for (const value of ['', 'not a branch', 'release/..x']) {
    const handle = answers.install({ answers: { [KEY]: value } });
    try {
      assert.equal(await branchInfoFromName('refactor/reminder-morph', config), null, JSON.stringify(value));
    } finally { handle.restore(); }
  }
});

test('proposeTaskIds lists each ID of the run once, from IDs and from branch names', () => {
  const ids = proposeTaskIds(['PB-T1468', 'feature/pb-t1424-x', 'refactor/reminder-morph', 'PB-T1468'], config.git.branchPrefix);
  assert.deepEqual(ids, ['PB-T1468', 'PB-T1424']);
});

test('releaseBranchFor keeps the usual name for a branch with an ID', () => {
  assert.equal(releaseBranchFor({ taskId: 'PB-123', branchName: 'feature/PB-123-list-user' }, config.git.branchPrefix), 'release/PB-123-list-user');
});

test('the plan of a branch released as a whole has no ownership question and does not fail', () => {
  const { plannedQuestions } = require('../src/workflow/plan');
  const task = { task: 'feature/reminder-morph', status: 'ready', prerequisites: null, ownership: null, expectedConflicts: [] };
  const names = plannedQuestions([task], { strategy: 'files', hostOrAi: true }).map(question => question.name);
  assert.deepEqual(names, ['saveReport', 'generateDocs']);
});

test('the MR title has no ID when the branch has none, and the usual one when it has', () => {
  assert.equal(buildFallbackTitle({ release: {} }, null, 'Reminder morph'), 'Reminder morph');
  assert.equal(buildFallbackTitle({ release: {} }, 'PB-1', 'Thing'), '[PB-1] Thing');
});
