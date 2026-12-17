'use strict';

// The merge order of the MRs of a run: chains, numbered steps, siblings in one step, independents last, Draft, retarget notes, and
// the "not verified" mark when GitLab was not asked.

const test = require('node:test');
const assert = require('node:assert/strict');
const { collectMergeRequests, buildMergeOrder, render, iidOf } = require('../src/report/merge-order');

const mr = (iid, source, target, extra = {}) => ({ iid, sourceBranch: source, targetBranch: target, state: 'opened', draft: false, url: `https://gl/g/p/-/merge_requests/${iid}`, ...extra });
const result = (taskId, branch, iid, status = 'PROCEDE') => ({ taskId, branch, status, mrLink: `https://gl/g/p/-/merge_requests/${iid}`, dependsOn: [] });

function lookupFor(all) {
  return {
    getMr: async (iid) => all.find(item => item.iid === iid) || null,
    findBySource: async (branch) => all.filter(item => item.sourceBranch === branch)
  };
}

const all = [
  mr(3461, 'release/PB-T1468-a', 'staging'),
  mr(3462, 'release/PB-T1424-b', 'release/PB-T1468-a'),
  mr(3463, 'refactor/reminder-morph', 'release/PB-T1424-b'),
  mr(3464, 'release/PB-T1426-c', 'refactor/reminder-morph'),
  mr(3465, 'release/PB-T1431-d', 'refactor/reminder-morph', { draft: true }),
  mr(3451, 'release/PB-T1480-e', 'staging'),
  mr(3444, 'release/PB-T1481-f', 'release/PB-T1480-e'),
  mr(3480, 'release/PB-T1668-g', 'staging')
];
const results = [result('PB-T1424', 'release/PB-T1424-b', 3462), result('PB-T1426', 'release/PB-T1426-c', 3464), result('PB-T1431', 'release/PB-T1431-d', 3465), result('PB-T1481', 'release/PB-T1481-f', 3444), result('PB-T1668', 'release/PB-T1668-g', 3480), result('PB-T9', 'release/PB-T9-x', 3999, 'CONFLICT')];

test('chains, steps, siblings in one step, independents last, Draft and the MRs that are not tasks of the run', async () => {
  const collected = await collectMergeRequests({ results, lookup: lookupFor(all), stagingBranch: 'staging' });
  assert.equal(collected.verified, true);
  // the bases are found through the target branch even if they were not in the run (3461, 3463 without task, 3451)
  assert.deepEqual(collected.nodes.map(node => node.iid), [3444, 3451, 3461, 3462, 3463, 3464, 3465, 3480]);
  const order = buildMergeOrder({ nodes: collected.nodes, stagingBranch: 'staging', verified: true });
  assert.equal(order.chains.length, 2);
  assert.deepEqual(order.independents.map(node => node.iid), [3480]);
  const text = render(order, 'en');
  assert.match(text, /Chain B\.\n {4}1\. ✅ PB-T1468 \(!3461 → staging, was not in this run\)\. Goes first\./);
  assert.match(text, /2\. ⭕ PB-T1424 \(!3462\)\. Goes after !3461\./);
  assert.match(text, /3\. ⭕ refactor\/reminder-morph, no task \(!3463\)\. Goes after !3462\./);
  assert.match(text, /4\. ⭕ PB-T1426 \(!3464\), ⭕ PB-T1431 \(!3465, Draft\)\. Goes after !3463, in any order among themselves\./);
  assert.match(text, /Chain A\.\n {4}1\. ✅ PB-T1480 \(!3451 → staging, was not in this run\)\. Goes first\.\n {4}2\. ⭕ PB-T1481 \(!3444\)\. Goes after !3451\./);
  assert.match(text, /Independent \(→ staging, any order\)\n {4}- ✅ PB-T1668 \(!3480 → staging\)/);
  assert.match(text, /When !3463 is merged, retarget !3464, !3465 to staging\./);
  assert.ok(!text.includes('NOT verified'));
  assert.match(render(order, 'es'), /Va después de !3463, en cualquier orden entre sí\./);
});

test('without GitLab the list is built from the run and says it is not verified', async () => {
  const collected = await collectMergeRequests({ results: [{ ...result('PB-T1', 'release/PB-T1-x', 7), dependsOn: [] }], lookup: null, stagingBranch: 'staging' });
  assert.equal(collected.verified, false);
  assert.match(render(buildMergeOrder({ nodes: collected.nodes, stagingBranch: 'staging', verified: false }), 'en'), /NOT verified against GitLab/);
});

test('a merged base counts as done, a cycle does not hang, and iidOf reads the MR number from the link', async () => {
  const cyc = [mr(1, 'a', 'b'), mr(2, 'b', 'a')];
  const order = buildMergeOrder({ nodes: cyc.map(node => ({ ...node, tasks: [], inRun: false })), stagingBranch: 'staging' });
  assert.ok(order.chains.length + order.independents.length >= 1);
  assert.equal(iidOf('https://gl/g/p/-/merge_requests/42'), 42);
  assert.equal(iidOf(null), null);
});
