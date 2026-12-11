'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { simpleGit } = require('simple-git');
const { createFixture, runRelease } = require('./helpers/git-fixture');
const { findReleaseBranchesForTask } = require('../src/git/existing-release');
const { checkExistingRelease } = require('../src/workflow/existing-release-flow');
const { matchesTask } = require('../src/gitlab/client');

const config = { git: { branchPrefix: { feature: 'feature/', release: 'release/' } } };
const branchInfo = { taskId: 'PB-T1480', branchName: 'fix/PB-T1480-dashboard' };

function withExisting() {
  const fx = createFixture();
  for (const name of ['release/PB-T1480-production-dashboard-kpis', 'release/pb-t1480-lowercase', 'release/PB-T14801-other', 'release/other-PB-T1480', 'feature/PB-T1480-source']) {
    fx.branch(name);
    fx.commit(`work on ${name}`, { [`${name.replace(/\//g, '_')}.txt`]: 'x\n' });
    fx.push(name);
    fx.git('checkout', '-q', 'staging');
  }
  return fx;
}

test('release branches on origin that carry the task ID are found, whatever their suffix or case', async () => {
  const fx = withExisting();
  try {
    const found = await findReleaseBranchesForTask('PB-T1480', 'release/', simpleGit(fx.work));
    assert.deepEqual(found.sort(), ['release/PB-T1480-production-dashboard-kpis', 'release/other-PB-T1480', 'release/pb-t1480-lowercase']);
    assert.deepEqual(await findReleaseBranchesForTask('PB-T9', 'release/', simpleGit(fx.work)), []);
  } finally {
    fx.cleanup();
  }
});

test('checkExistingRelease: nothing found proceeds; found asks; every answer has its effect', async () => {
  const lookups = (branches, mrs = []) => ({ findBranches: async () => branches, findMergeRequests: async () => mrs });
  const ask = (answer, seen = []) => ({ choose: async (taskId, choices) => { seen.push(choices.map(c => c.value)); return answer; } });
  const mr = { iid: 7, title: '[PB-T1480] KPIs', state: 'merged', url: 'https://gitlab.example.com/g/p/-/merge_requests/7', sourceBranch: 'release/PB-T1480-production-dashboard-kpis', targetBranch: 'staging' };

  assert.deepEqual(await checkExistingRelease({ branchInfo, config, lookups: lookups([]), ask: ask('abort') }), { action: 'proceed' });

  const seen = [];
  const abort = await checkExistingRelease({ branchInfo, config, lookups: lookups(['release/PB-T1480-production-dashboard-kpis'], [mr]), ask: ask('abort', seen) });
  assert.equal(abort.action, 'abort');
  assert.match(abort.reason, /Already being released: branch release\/PB-T1480-production-dashboard-kpis, MR !7 \(merged\)/);
  assert.deepEqual(seen[0], ['abort', 'use:release/PB-T1480-production-dashboard-kpis', 'continue']);

  const base = await checkExistingRelease({ branchInfo, config, lookups: lookups(['release/PB-T1480-production-dashboard-kpis'], [mr]), ask: ask('use:release/PB-T1480-production-dashboard-kpis') });
  assert.deepEqual([base.action, base.base, base.mrLink], ['use-base', 'release/PB-T1480-production-dashboard-kpis', mr.url]);

  const go = await checkExistingRelease({ branchInfo, config, lookups: lookups(['release/PB-T1480-x']), ask: ask('continue') });
  assert.equal(go.action, 'proceed');

  const ignore = await checkExistingRelease({ branchInfo, config, mode: 'ignore', lookups: lookups(['release/PB-T1480-x']), ask: { choose: async () => assert.fail('asked') } });
  assert.equal(ignore.action, 'proceed');

  // a branch with the very name this run would create can't be a base
  const same = [];
  await checkExistingRelease({ branchInfo: { taskId: 'PB-T1480', branchName: 'feature/PB-T1480-dashboard' }, config, lookups: lookups(['release/PB-T1480-dashboard']), ask: ask('abort', same) });
  assert.deepEqual(same[0], ['abort', 'continue']);

  // failing to list MRs doesn't hide the branches
  const noMrs = await checkExistingRelease({
    branchInfo, config, lookups: { findBranches: async () => ['release/PB-T1480-x'], findMergeRequests: async () => { throw new Error('401'); } }, ask: ask('abort')
  });
  assert.equal(noMrs.action, 'abort');
});

test('an MR is for the task when its source branch or title names the ID, not a longer one', () => {
  assert.equal(matchesTask({ source_branch: 'release/PB-T1480-x', title: 'x' }, 'PB-T1480'), true);
  assert.equal(matchesTask({ source_branch: 'feature/y', title: '[pb-t1480] KPI' }, 'PB-T1480'), true);
  assert.equal(matchesTask({ source_branch: 'release/PB-T14801-x', title: 'PB-T14802' }, 'PB-T1480'), false);
});

test('release: an existing release branch stops the task by default, --ignore-existing goes on, "use as base" stacks', () => {
  const fx = createFixture();
  try {
    fx.branch('feature/PB-3-x');
    fx.commit('[PB-3] feature', { 'f.txt': '1\n' });
    fx.push('feature/PB-3-x');
    fx.branch('release/PB-3-by-the-lead', 'staging');
    fx.commit('lead work', { 'lead.txt': '1\n' });
    fx.push('release/PB-3-by-the-lead');
    fx.git('checkout', '-q', 'staging');
    fx.git('branch', '-D', 'release/PB-3-by-the-lead'); // only the lead has it

    const stop = runRelease(fx, ['-b', 'PB-3']);
    assert.equal(stop.code, 0, stop.out);
    assert.match(stop.out, /PB-3 seems to be already released or in progress/);
    assert.match(stop.out, /release branch on origin: release\/PB-3-by-the-lead/);
    assert.match(stop.out, /· \[PB-3\] release\/PB-3-x — SKIPPED\n {2}Already being released: branch release\/PB-3-by-the-lead/);
    assert.deepEqual(fx.localBranches().filter(b => b === 'release/PB-3-x'), []);

    const stacked = runRelease(fx, ['-b', 'PB-3'], { existingRelease: 'use:release/PB-3-by-the-lead' });
    assert.equal(stacked.code, 0, stacked.out);
    assert.match(stacked.out, /stacking on the existing release branch release\/PB-3-by-the-lead/);
    assert.match(stacked.out, /Stacked on: PB-3 \(release\/PB-3-by-the-lead/);
    assert.deepEqual(fx.git('log', '--format=%s', '--reverse', 'staging..release/PB-3-x').split('\n'), ['lead work', '[PB-3] feature']);
    assert.deepEqual(fx.localBranches().filter(b => b === 'release/PB-3-by-the-lead'), [], 'no local copy of the lead\'s branch was created');
  } finally {
    fx.cleanup();
  }

  const second = createFixture();
  try {
    second.branch('feature/PB-3-x');
    second.commit('[PB-3] feature', { 'f.txt': '1\n' });
    second.push('feature/PB-3-x');
    second.branch('release/PB-3-by-the-lead', 'staging');
    second.commit('lead work', { 'lead.txt': '1\n' });
    second.push('release/PB-3-by-the-lead');
    second.git('checkout', '-q', 'staging');
    second.git('branch', '-D', 'release/PB-3-by-the-lead');
    const go = runRelease(second, ['-b', 'PB-3', '--ignore-existing']);
    assert.match(go.out, /Continuing anyway \(--ignore-existing\)/);
    assert.match(go.out, /✓ \[PB-3\] release\/PB-3-x — PROCEDE/);
    assert.deepEqual(second.git('log', '--format=%s', 'staging..release/PB-3-x').split('\n'), ['[PB-3] feature']);
  } finally {
    second.cleanup();
  }
});
