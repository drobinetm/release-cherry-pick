'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { simpleGit } = require('simple-git');
const { createFixture, runRelease } = require('./helpers/git-fixture');
const answers = require('./helpers/model-answers');
const { collectNeeds, findMissingCommits } = require('../src/git/missing-commits');
const { resolveMissingCommits } = require('../src/workflow/missing-commits-flow');
const ReleaseStatus = require('../src/git/release-status');

const CONTROLLER_BASE = '<?php\nclass Controller\n{\n    public function index()\n    {\n        return 1;\n    }\n}\n';
const CONTROLLER_THEIRS = '<?php\nuse ProBroker\\Kpi\\KpiHistory;\nclass Controller\n{\n    public function index()\n    {\n        return KpiHistory::latest();\n    }\n}\n';
const CONTROLLER_OURS = '<?php\nclass Controller\n{\n    public function index()\n    {\n        return 2;\n    }\n}\n';
const CONTROLLER_MERGED = '<?php\nuse ProBroker\\Kpi\\KpiHistory;\nclass Controller\n{\n    public function index()\n    {\n        return KpiHistory::latest() + 2;\n    }\n}\n';

// PB-1 uses KpiHistory, which only an untagged commit adds (and that one needs a trait added by
// another untagged commit); staging moved on in Controller, so PB-1's commit conflicts
function scenario() {
  const fx = createFixture();
  fx.commit('composer + controller', {
    'composer.json': JSON.stringify({ autoload: { 'psr-4': { 'ProBroker\\': 'app/' } } }),
    'app/Controller.php': CONTROLLER_BASE
  });
  fx.git('push', '-q', 'origin', 'staging');
  fx.branch('feature/PB-1-x');
  const trait = fx.commit('add the trait', { 'app/Kpi/Recorder.php': '<?php\nnamespace ProBroker\\Kpi;\ntrait Recorder {}\n' });
  const history = fx.commit('add history class', { 'app/Kpi/KpiHistory.php': '<?php\nnamespace ProBroker\\Kpi;\nuse ProBroker\\Kpi\\Recorder;\nclass KpiHistory { use Recorder; const LIMIT = 5; }\n' });
  const tagged = fx.commit('[PB-1] use history', { 'app/Controller.php': CONTROLLER_THEIRS });
  fx.push('feature/PB-1-x');
  fx.git('checkout', '-q', 'staging');
  fx.commit('staging moves on', { 'app/Controller.php': CONTROLLER_OURS });
  fx.git('push', '-q', 'origin', 'staging');
  return { fx, trait, history, tagged, git: simpleGit(fx.work) };
}

test('collectNeeds turns symbols, paths and orphan anchors into searches', () => {
  const needs = collectNeeds({
    missingSymbols: ['ProBroker\\Kpi\\KpiHistory'],
    missingFiles: ['app/Kpi/KpiHistory.php'],
    needsCommits: ['ProBroker\\Kpi\\KpiHistory', 'resources/views/kpi/_x.blade.php', 'KPI_LIMIT'],
    orphan: { orphans: [{ header: '@@ -3 +3 @@', missing: ['public function legacy()'] }] },
    file: 'app/Controller.php'
  });
  assert.deepEqual(needs.map(n => [n.label, Object.keys(n).filter(k => k !== 'label').join('+')]), [
    ['app/Kpi/KpiHistory.php', 'path'],
    ['ProBroker\\Kpi\\KpiHistory', 'symbol'],
    ['resources/views/kpi/_x.blade.php', 'path'],
    ['KPI_LIMIT', 'symbol'],
    ['app/Controller.php: public function legacy()', 'search+within']
  ]);
});

test('collectNeeds tells class names from paths: backslashes alone do not make a path', () => {
  const needs = collectNeeds({ needsCommits: ['ProBroker\\Kpi\\KpiHistory', 'app\\Kpi\\Engine.php', 'app/Kpi/Engine.php', 'LIMIT', 'config.php'] });
  assert.deepEqual(needs.map(n => [n.label, n.path ? 'path' : 'symbol']), [
    ['ProBroker\\Kpi\\KpiHistory', 'symbol'],
    ['app\\Kpi\\Engine.php', 'path'],
    ['app/Kpi/Engine.php', 'path'],
    ['LIMIT', 'symbol'],
    ['config.php', 'path']
  ]);
});

test('the commit that adds a missing class is found, with its own prerequisites, in history order', async () => {
  const { fx, trait, history, tagged, git } = scenario();
  try {
    const current = [{ hash: tagged, message: '[PB-1] use history' }];
    const found = await findMissingCommits({
      git, sourceRef: 'origin/feature/PB-1-x', stagingBranch: 'staging', taskId: 'PB-1', current,
      needs: collectNeeds({ missingSymbols: ['ProBroker\\Kpi\\KpiHistory'], missingFiles: ['app/Kpi/KpiHistory.php'] })
    });
    assert.deepEqual(found.additions.map(a => a.hash), [trait, history]);
    assert.equal(found.additions[1].detail, 'needed by app/Kpi/KpiHistory.php');
    assert.match(found.additions[0].detail, /adds app\/Kpi\/Recorder\.php, referenced by app\/Kpi\/KpiHistory\.php/);
    assert.deepEqual(found.notFound, []);
  } finally {
    fx.cleanup();
  }
});

test('a constant is found with -S, a line of code with -S inside its file; what nothing introduces is reported', async () => {
  const { fx, history, tagged, git } = scenario();
  try {
    const base = { git, sourceRef: 'origin/feature/PB-1-x', stagingBranch: 'staging', taskId: 'PB-1', current: [{ hash: tagged, message: '[PB-1] use history' }] };
    const constant = await findMissingCommits({ ...base, needs: collectNeeds({ needsCommits: ['LIMIT'] }) });
    assert.ok(constant.additions.some(a => a.hash === history));

    const none = await findMissingCommits({ ...base, needs: collectNeeds({ needsCommits: ['ProBroker\\Nothing\\Anywhere'] }) });
    assert.deepEqual(none.additions, []);
    assert.deepEqual(none.notFound.map(n => n.label), ['ProBroker\\Nothing\\Anywhere']);
  } finally {
    fx.cleanup();
  }
});

test('resolveMissingCommits asks once; no commit introducing it means none (BLOCKED upstream)', async () => {
  const { fx, history, tagged, git } = scenario();
  try {
    const branchInfo = { taskId: 'PB-1', branchName: 'feature/PB-1-x', sourceRef: 'origin/feature/PB-1-x' };
    const base = { branchInfo, commits: [{ hash: tagged, message: '[PB-1] use history' }], stagingBranch: 'staging', maxDepth: 2, git };
    const outcome = { missingSymbols: ['ProBroker\\Kpi\\KpiHistory'], missingFiles: ['app/Kpi/KpiHistory.php'], needsCommits: ['ProBroker\\Kpi\\KpiHistory'] };
    const questions = [];
    const ask = (answer) => ({ confirm: async (message) => { questions.push(message); return answer; } });

    const state = {};
    const yes = await resolveMissingCommits({ ...base, outcome, mode: 'ask', releaseStatus: new ReleaseStatus(), ask: ask(true), state });
    assert.equal(yes.kind, 'accepted');
    assert.ok(yes.commits.some(c => c.hash === history));
    assert.match(questions[0], /^PB-1 needs 2 more commit\(s\) to exist on the release branch/);

    // later rounds of the same task reuse the answer
    await resolveMissingCommits({ ...base, outcome, mode: 'ask', releaseStatus: new ReleaseStatus(), ask: ask(false), state });
    assert.equal(questions.length, 1);

    const no = await resolveMissingCommits({ ...base, outcome, mode: 'ask', releaseStatus: new ReleaseStatus(), ask: ask(false), state: {} });
    assert.equal(no.kind, 'declined');
    assert.match(no.reason, /including them was declined/);

    const auto = await resolveMissingCommits({ ...base, outcome, mode: 'yes', releaseStatus: new ReleaseStatus(), ask: { confirm: async () => assert.fail('asked') }, state: {} });
    assert.equal(auto.kind, 'accepted');

    const nothing = await resolveMissingCommits({ ...base, outcome: { needsCommits: ['Foo\\Bar'] }, mode: 'ask', releaseStatus: new ReleaseStatus(), ask: ask(true), state: {} });
    assert.equal(nothing.kind, 'none');
    assert.equal(nothing.notFound.length, 1);
  } finally {
    fx.cleanup();
  }
});

test('release: needs_dependency + needs_commits finds the commits, asks once and restarts the series', () => {
  const { fx, trait, history } = scenario();
  try {
    fx.git('checkout', '-q', 'staging');
    const responses = [
      answers.needsDependency('app/Controller.php', ['ProBroker\\Kpi\\KpiHistory'], { needs_commits: ['ProBroker\\Kpi\\KpiHistory'] }),
      answers.resolved('app/Controller.php', CONTROLLER_MERGED)
    ];
    const { code, out, aiRequests } = runRelease(fx, ['-b', 'PB-1', '--ai-resolve', '--no-closure'], { includeNeededCommits: true }, { ai: { responses } });
    assert.equal(code, 0, out);
    assert.match(out, /PB-1 needs 2 more commit\(s\) that don't carry its ID/);
    assert.match(out, /Restarting PB-1 with 3 commit\(s\)/);
    assert.match(out, /✎ \[PB-1\] release\/PB-1-x — RESOLVED-BY-AI/);
    assert.match(out, /2 commit\(s\) were added because the task needs them/);
    assert.equal(aiRequests.length, 2);

    assert.deepEqual(fx.git('log', '--format=%H', '--reverse', 'staging..release/PB-1-x').split('\n').slice(0, 2), [trait, history].map(hash => fx.git('log', '--format=%H', '-1', '--grep', fx.git('log', '-1', '--format=%s', hash), 'release/PB-1-x')));
    assert.equal(fx.git('show', 'release/PB-1-x:app/Controller.php') + '\n', CONTROLLER_MERGED);
    assert.ok(fx.git('ls-tree', '-r', '--name-only', 'release/PB-1-x').includes('app/Kpi/KpiHistory.php'));
    // the second prompt lists the enlarged closure
    assert.ok(aiRequests[1].messages[0].content.includes('add history class'));
  } finally {
    fx.cleanup();
  }
});

test('release: when no commit introduces the symbol the task is BLOCKED and nothing is created', () => {
  const { fx } = scenario();
  try {
    fx.git('checkout', '-q', 'staging');
    const responses = [answers.needsDependency('app/Controller.php', ['Vendor\\Nowhere\\Thing'], { needs_commits: ['Vendor\\Nowhere\\Thing'] })];
    // the pre-check also finds KpiHistory missing, but with --no-closure and a "no" nothing is added
    const { code, out } = runRelease(fx, ['-b', 'PB-1', '--ai-resolve', '--no-closure'], { includeNeededCommits: false }, { ai: { responses } });
    assert.equal(code, 0, out);
    assert.match(out, /⛔ \[PB-1\] release\/PB-1-x — BLOCKED/);
    assert.deepEqual([...fx.localBranches(), ...fx.remoteBranches()].filter(b => b.startsWith('release/')), []);
    assert.equal(fx.git('status', '--porcelain'), '');
  } finally {
    fx.cleanup();
  }
});
