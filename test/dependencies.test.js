'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { simpleGit } = require('simple-git');
const { createFixture } = require('./helpers/git-fixture');
const {
  analyzeConflictDependencies,
  assignUntaggedCommits,
  classifyCommit,
  describeDependencies
} = require('../src/git/dependencies');
const { findSupersetBranch } = require('../src/git/task-branches');
const { resolveDependencies } = require('../src/workflow/dependencies-flow');
const ReleaseStatus = require('../src/git/release-status');
const { buildDependenciesSection } = require('../src/gitlab/mr-creator');

// feature/PB-2-child builds on module.txt, which only PB-1's commit (and an untagged helper
// commit) create, and none of them is on staging
function scenario({ withHelper = false } = {}) {
  const fx = createFixture();
  fx.branch('feature/PB-2-child');
  const dep = fx.commit('[PB-1] add module', { 'module.txt': 'one\n' });
  const helper = withHelper ? fx.commit('tweak module helper', { 'module.txt': 'one\nhelper\n' }) : null;
  const child = fx.commit('[PB-2] use module', { 'module.txt': withHelper ? 'one\nhelper\ntwo\n' : 'one\ntwo\n' });
  fx.push('feature/PB-2-child');
  return { fx, dep, helper, child, git: simpleGit(fx.work) };
}

const known = async () => true;

test('a conflict caused by a file missing on staging is traced to the task that adds it', async () => {
  const { fx, dep, child, git } = scenario();
  try {
    const analysis = await analyzeConflictDependencies({
      sourceRef: 'origin/feature/PB-2-child', stagingBranch: 'staging', taskId: 'PB-2',
      files: ['module.txt'], selectedHashes: [child], isKnownTask: known
    }, git);

    assert.deepEqual(analysis.missingFiles, ['module.txt']);
    assert.deepEqual(analysis.untagged, []);
    assert.equal(analysis.tasks.length, 1);
    assert.equal(analysis.tasks[0].taskId, 'PB-1');
    assert.deepEqual(analysis.tasks[0].commits.map(c => c.hash), [dep]);
    assert.equal(describeDependencies(analysis), 'PB-1 (1 commit)');
  } finally {
    fx.cleanup();
  }
});

test('commits of the conflicting files are grouped by task, and untagged ones go to their own bucket', async () => {
  const { fx, dep, helper, child, git } = scenario({ withHelper: true });
  try {
    const mentioned = fx.commit('rework module\n\nneeded by PB-9 as well; also UTF-8', { 'module.txt': 'one\nhelper\ntwo\nmore\n' });
    const analysis = await analyzeConflictDependencies({
      sourceRef: fx.git('rev-parse', 'HEAD'), stagingBranch: 'staging', taskId: 'PB-2',
      files: ['module.txt'], selectedHashes: [child],
      // PB-9 has a branch; UTF-8 is not a task
      isKnownTask: async (id) => id === 'PB-9'
    }, git);

    assert.deepEqual(analysis.tasks.map(t => [t.taskId, t.commits.map(c => c.hash)]), [
      ['PB-1', [dep]],
      ['PB-9', [mentioned]]
    ]);
    assert.deepEqual(analysis.untagged.map(c => c.hash), [helper]);
    assert.equal(analysis.untagged[0].author, 'Test');
    assert.equal(analysis.untagged[0].subject, 'tweak module helper');
    assert.equal(describeDependencies(analysis), 'PB-1 (1 commit), PB-9 (1 commit), plus 1 untagged commit');
  } finally {
    fx.cleanup();
  }
});

test('commits already in the release, or on staging, are not reported as dependencies', async () => {
  const { fx, dep, child, git } = scenario();
  try {
    const analysis = await analyzeConflictDependencies({
      sourceRef: 'origin/feature/PB-2-child', stagingBranch: 'staging', taskId: 'PB-2',
      files: ['module.txt'], selectedHashes: [dep, child], isKnownTask: known
    }, git);
    assert.deepEqual(analysis.tasks, []);
    assert.deepEqual(analysis.untagged, []);
  } finally {
    fx.cleanup();
  }
});

test('classifyCommit: the title tag wins, a mention counts only for known tasks', async () => {
  const commit = (subject, body = '') => ({ subject, body });
  assert.equal(await classifyCommit(commit('[pb-7] x'), 'PB-1'), 'PB-7');
  assert.equal(await classifyCommit(commit('fix', 'part of PB-8'), 'PB-1', async () => true), 'PB-8');
  assert.equal(await classifyCommit(commit('fix', 'part of PB-8'), 'PB-1', async () => false), null);
  assert.equal(await classifyCommit(commit('PB-1: own mention'), 'PB-1', async () => true), null);
});

test('assignUntaggedCommits puts each pick with the first dependency that is not older than it', () => {
  const c = (hash, rank) => ({ hash, rank });
  const tasks = [
    { taskId: 'PB-1', commits: [c('a', 0), c('b', 2)] },
    { taskId: 'PB-2', commits: [c('d', 4)] }
  ];
  const { byTask, own } = assignUntaggedCommits([c('x', 1), c('y', 3), c('z', 9)], tasks);
  assert.deepEqual(byTask.get('PB-1').map(x => x.hash), ['x']);
  assert.deepEqual(byTask.get('PB-2').map(x => x.hash), ['y', 'z']);
  assert.deepEqual(own, []);

  // no dependency task: the picks are released with the task itself
  assert.deepEqual(assignUntaggedCommits([c('q', 5), c('p', 2)], []).own.map(x => x.hash), ['p', 'q']);
});

test('resolveDependencies: a plain conflict (nothing else touches the files) stays a conflict', async () => {
  const fx = createFixture();
  try {
    fx.commit('shared', { 'shared.txt': 'a\n' });
    fx.git('push', '-q', 'origin', 'staging');
    fx.branch('feature/PB-3-x');
    const own = fx.commit('[PB-3] change', { 'shared.txt': 'b\n' });
    fx.push('feature/PB-3-x');

    let asked = 0;
    const resolution = await resolveDependencies({
      branchInfo: { taskId: 'PB-3', branchName: 'feature/PB-3-x', sourceRef: 'origin/feature/PB-3-x' },
      commits: [{ hash: own, message: '[PB-3] change' }], conflictFiles: ['shared.txt'], depth: 0, maxDepth: 3,
      chain: [], handled: new Set(['PB-3']), seenUntagged: new Set(), mode: 'ask', stagingBranch: 'staging',
      releaseStatus: new ReleaseStatus(), isKnownTask: known, git: simpleGit(fx.work),
      ask: { confirm: async () => { asked++; return true; }, pick: async () => [] }
    });
    assert.equal(resolution.kind, 'none');
    assert.equal(asked, 0);
  } finally {
    fx.cleanup();
  }
});

test('resolveDependencies: asks once, never accepts without a yes, and only includes the untagged commits picked', async () => {
  const { fx, dep, helper, child, git } = scenario({ withHelper: true });
  try {
    const base = {
      branchInfo: { taskId: 'PB-2', branchName: 'feature/PB-2-child', sourceRef: 'origin/feature/PB-2-child' },
      commits: [{ hash: child, message: '[PB-2] use module' }], conflictFiles: ['module.txt'], depth: 0, maxDepth: 3,
      chain: [], stagingBranch: 'staging', isKnownTask: known, git
    };
    const questions = [];
    const ask = (answer, picks = []) => ({
      confirm: async (message) => { questions.push(message); return answer; },
      pick: async () => picks
    });
    const fresh = () => ({ handled: new Set(['PB-2']), seenUntagged: new Set(), releaseStatus: new ReleaseStatus() });

    const declined = await resolveDependencies({ ...base, ...fresh(), mode: 'ask', ask: ask(false) });
    assert.equal(declined.kind, 'declined');
    assert.deepEqual(declined.dependsOn, [{ taskId: 'PB-1' }]);
    assert.equal(questions.length, 1);
    assert.match(questions[0], /^PB-2 depends on: PB-1 \(1 commit\), plus 1 untagged commit/);
    assert.match(questions[0], /Analyze\/release the dependencies first\?$/);

    const none = await resolveDependencies({ ...base, ...fresh(), mode: 'ask', ask: ask(true, []) });
    assert.equal(none.kind, 'accepted');
    assert.deepEqual(none.tasks.map(t => t.taskId), ['PB-1']);
    assert.equal(none.extraByTask.size, 0, 'untagged commits are not included unless picked');

    const picked = await resolveDependencies({ ...base, ...fresh(), mode: 'ask', ask: ask(true, [helper]) });
    assert.deepEqual(picked.extraByTask.get('PB-1').map(c => c.hash), [helper]);
    assert.deepEqual(picked.tasks[0].commits.map(c => c.hash), [dep]);

    // --with-dependencies never prompts and never includes untagged commits
    const state = fresh();
    const auto = await resolveDependencies({ ...base, ...state, mode: 'yes', ask: { confirm: async () => assert.fail('asked'), pick: async () => assert.fail('asked') } });
    assert.equal(auto.kind, 'accepted');
    assert.equal(auto.extraByTask.size, 0);
    assert.match(JSON.stringify(state.releaseStatus.pendingNotes.get('PB-2')), /not included/);

    // --no-dependencies reports the task as blocked without asking
    const off = await resolveDependencies({ ...base, ...fresh(), mode: 'no', ask: { confirm: async () => assert.fail('asked'), pick: async () => [] } });
    assert.equal(off.kind, 'declined');
  } finally {
    fx.cleanup();
  }
});

test('resolveDependencies: depth limit and cycles are reported without asking', async () => {
  const { fx, child, git } = scenario();
  try {
    const base = {
      branchInfo: { taskId: 'PB-2', branchName: 'feature/PB-2-child', sourceRef: 'origin/feature/PB-2-child' },
      commits: [{ hash: child, message: '[PB-2] use module' }], conflictFiles: ['module.txt'],
      stagingBranch: 'staging', isKnownTask: known, git, handled: new Set(['PB-2']), seenUntagged: new Set(),
      releaseStatus: new ReleaseStatus(), mode: 'ask',
      ask: { confirm: async () => assert.fail('asked'), pick: async () => [] }
    };

    const tooDeep = await resolveDependencies({ ...base, depth: 3, maxDepth: 3, chain: [] });
    assert.equal(tooDeep.kind, 'none');

    const cycle = await resolveDependencies({ ...base, depth: 1, maxDepth: 3, chain: ['PB-1'] });
    assert.equal(cycle.kind, 'cycle');
    assert.match(cycle.reason, /Dependency cycle: PB-1 -> PB-2 -> PB-1/);
  } finally {
    fx.cleanup();
  }
});

test('findSupersetBranch picks the branch that has every tagged commit of the other', async () => {
  const fx = createFixture();
  try {
    fx.branch('feature/PB-5-small');
    fx.commit('[PB-5] first', { 'a.txt': '1\n' });
    fx.push('feature/PB-5-small');
    fx.branch('feature/PB-5-big', 'feature/PB-5-small');
    fx.commit('[PB-5] second', { 'a.txt': '2\n' });
    fx.push('feature/PB-5-big');

    const git = simpleGit(fx.work);
    const candidates = [{ name: 'feature/PB-5-small', ref: 'origin/feature/PB-5-small' }, { name: 'feature/PB-5-big', ref: 'origin/feature/PB-5-big' }];
    const { superset, notes } = await findSupersetBranch('PB-5', candidates, 'staging', git);
    assert.equal(superset, 'feature/PB-5-big');
    assert.match(notes['feature/PB-5-big'], /contains all the tagged commits/);

    // unrelated commits: no superset
    fx.branch('feature/PB-5-other', 'staging');
    fx.commit('[PB-5] other work', { 'b.txt': '1\n' });
    fx.push('feature/PB-5-other');
    const none = await findSupersetBranch('PB-5', [candidates[1], { name: 'feature/PB-5-other', ref: 'origin/feature/PB-5-other' }], 'staging', git);
    assert.equal(none.superset, null);
  } finally {
    fx.cleanup();
  }
});

test('a stacked MR lists the MRs it depends on, and the summary shows the chain', () => {
  const section = buildDependenciesSection([
    { taskId: 'PB-1', branch: 'release/PB-1-x', mrLink: 'https://gitlab.example.com/g/p/-/merge_requests/1' },
    { taskId: 'PB-2', branch: 'release/PB-2-y', mrLink: null }
  ]);
  assert.match(section, /### Depends on/);
  assert.match(section, /PB-1: https:\/\/gitlab\.example\.com\/g\/p\/-\/merge_requests\/1/);
  assert.match(section, /PB-2: branch `release\/PB-2-y` \(no MR link\)/);
  assert.equal(buildDependenciesSection([]), '');

  const { generateMarkdownSummary } = require('../src/report/summary');
  const status = new ReleaseStatus();
  status.markProcede('PB-1', 'release/PB-1-x', 'https://mr/1');
  status.markProcede('PB-2', 'release/PB-2-y', 'https://mr/2', [{ taskId: 'PB-1', branch: 'release/PB-1-x', mrLink: 'https://mr/1', status: 'PROCEDE' }]);
  status.markBlocked('PB-3', 'release/PB-3-z', [{ taskId: 'PB-4', status: 'CONFLICT' }], 'Depends on PB-4, which ended CONFLICT');
  const markdown = generateMarkdownSummary(status);
  assert.match(markdown, /\| BLOCKED \| 1 \|/);
  assert.match(markdown, /Stacked on:\*\* PB-1 — \[MR\]\(https:\/\/mr\/1\) \(PROCEDE\)/);
  assert.match(markdown, /Blocked by:\*\* PB-4 \(CONFLICT\)/);
  assert.match(markdown, /Reason:\*\* Depends on PB-4/);
  assert.equal(status.getSummary().blocked, 1);
  assert.deepEqual(status.getCreatedBranches(), ['release/PB-1-x', 'release/PB-2-y']);
});
