'use strict';

// Dependency verdict of a task stacked on unreleased work: on staging or not, merge request, merged in develop only, the order to
// release things, the plan status, and the cleanup of what a failed task leaves staged.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createGit } = require('../src/git/instance');
const { createFixture } = require('./helpers/git-fixture');
const { describeDependencyBranch, buildProposal } = require('../src/git/dependency-state');
const { buildTaskPlan, formatPlan } = require('../src/workflow/plan');

function scenario() {
  const fx = createFixture();
  fx.commit('init', { 'README.md': 'x\n' });
  fx.git('branch', '-M', 'staging');
  fx.push('staging');
  fx.git('checkout', '-q', '-b', 'develop');
  fx.git('push', '-q', '-u', 'origin', 'develop');
  // A: the dependency (unreleased) adds the Port, B: the task built on it
  fx.git('checkout', '-q', '-b', 'refactor/PB-1-base', 'staging');
  fx.commit('[PB-1] add the port', { 'src/Port.php': '<?php class Port {}\n' });
  fx.push('refactor/PB-1-base');
  fx.git('checkout', '-q', '-b', 'feature/PB-2-task');
  fx.commit('[PB-2] use the port', { 'src/User.php': '<?php class User { function p(Port $p) {} }\n' });
  fx.push('feature/PB-2-task');
  fx.git('fetch', '-q', 'origin');
  return fx;
}

const needs = [{ kind: 'class', name: 'Port', file: 'src/User.php', expected: 'src/Port.php' }];
const task = (fx) => ({ git: createGit(fx.work), cwd: fx.work, branchInfo: { taskId: 'PB-2', branchName: 'feature/PB-2-task', sourceRef: 'origin/feature/PB-2-task' }, commits: [{ hash: fx.git('rev-parse', 'HEAD'), message: '[PB-2] use the port' }], strategy: 'commits', stagingBranch: 'staging', existing: null, expectedBranch: 'release/PB-2-task', config: { git: { branchPrefix: { release: 'release/' } }, release: {} }, closure: { entries: [], alreadyOnBase: [], hubs: [], unresolved: needs } });

test('a task stacked on unreleased work is blocked-dependency, with the branch, its MR state and the order to release', async () => {
  const fx = scenario();
  const lookupMrs = async () => [{ iid: 7, state: 'opened', url: 'https://gl/mr/7', targetBranch: 'develop' }];
  const plan = await buildTaskPlan({ ...task(fx), lookupMrs });
  assert.equal(plan.status, 'blocked-dependency');
  const dep = plan.prerequisites.dependencies.find(item => item.branch === 'refactor/PB-1-base');
  assert.equal(dep.inStaging, false);
  assert.deepEqual(dep.mr, { iid: 7, state: 'opened', url: 'https://gl/mr/7', targetBranch: 'develop' });
  assert.equal(dep.mergedInDevelopOnly, false);
  assert.match(plan.prerequisites.proposal.steps[0].action, /merge its open MR !7/);
  assert.match(plan.prerequisites.proposal.steps.at(-1).action, /PB-2 stacked on it: --base/);
  assert.match(formatPlan({ tasks: [plan], strategy: 'commits', ai: { mode: 'none' }, questions: [] }), /NOT on staging, MR !7 opened/);
});

test('with no merge request the proposal is its own release, and without a token the MR is unknown, not invented', async () => {
  const fx = scenario();
  const withNone = await buildTaskPlan({ ...task(fx), lookupMrs: async () => [] });
  assert.equal(withNone.prerequisites.dependencies[0].mr, null);
  assert.equal(withNone.prerequisites.dependencies[0].mrChecked, true);
  assert.match(withNone.prerequisites.proposal.steps[0].action, /release-cherry-pick release -b refactor\/PB-1-base/);
  const unknown = await buildTaskPlan({ ...task(fx), lookupMrs: async () => { throw new Error('no token'); } });
  assert.equal(unknown.prerequisites.dependencies[0].mrChecked, false);
  assert.equal(unknown.status, 'blocked-dependency');
});

test('a dependency merged into develop only is said to be unreleased; one merged on staging is no dependency', async () => {
  const fx = scenario();
  fx.git('checkout', '-q', 'develop');
  fx.git('merge', '-q', '--no-ff', '-m', 'merge dep', 'origin/refactor/PB-1-base');
  fx.git('push', '-q', 'origin', 'develop');
  const git = createGit(fx.work);
  const state = await describeDependencyBranch({ git, branch: 'refactor/PB-1-base', stagingBranch: 'staging' });
  assert.equal(state.inStaging, false);
  assert.equal(state.mergedInDevelopOnly, true);
  assert.match(buildProposal({ taskId: 'PB-2', dependencies: [{ ...state, task: 'PB-1' }], releases: [], stagingBranch: 'staging' }).summary, /Merged in develop is not released/);

  fx.git('checkout', '-q', 'staging');
  fx.git('merge', '-q', '--no-ff', '-m', 'release dep', 'origin/refactor/PB-1-base');
  fx.git('push', '-q', 'origin', 'staging');
  const onStaging = await describeDependencyBranch({ git, branch: 'refactor/PB-1-base', stagingBranch: 'staging' });
  assert.equal(onStaging.inStaging, true);
  assert.equal(buildProposal({ taskId: 'PB-2', dependencies: [{ ...onStaging, task: 'PB-1' }], releases: [], stagingBranch: 'staging' }).steps.length, 0);
});

test('a reference nothing unreleased adds (a third-party class) does not block the plan', async () => {
  const fx = scenario();
  const plan = await buildTaskPlan({ ...task(fx), closure: { entries: [], alreadyOnBase: [], hubs: [], unresolved: [{ kind: 'class', name: 'Vendor\\Thing', file: 'src/User.php', expected: 'vendor/thing.php' }] } });
  assert.equal(plan.status, 'ready');
  assert.equal(plan.prerequisites, null);
});

test('discardTrackedChanges drops what a failed task left staged and reports it', async () => {
  const fx = scenario();
  fx.git('checkout', '-q', 'staging');
  fs.writeFileSync(path.join(fx.work, 'README.md'), 'changed\n');
  fs.writeFileSync(path.join(fx.work, 'new.txt'), 'staged\n');
  fx.git('add', 'new.txt');
  const cwd = process.cwd();
  process.chdir(fx.work);
  try {
    delete require.cache[require.resolve('../src/git/repo-state')];
    const { discardTrackedChanges } = require('../src/git/repo-state');
    const dropped = await discardTrackedChanges();
    assert.deepEqual(dropped.sort(), ['README.md', 'new.txt']);
    assert.equal(fx.git('status', '--porcelain', '--untracked-files=no'), '');
    assert.deepEqual(await discardTrackedChanges(), []);
  } finally {
    process.chdir(cwd);
  }
});
