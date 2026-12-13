'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ReleaseStatus = require('../src/git/release-status');
const { buildReviewList, formatReviewLines } = require('../src/report/review-list');
const { generateMarkdownSummary } = require('../src/report/summary');
const { deltaAlreadyApplied } = require('../src/git/conflict-context');
const { summariseArbiter } = require('../src/git/arbiter-input');

const aiFile = (extra = {}) => ({ path: 'app/A.php', action: 'write', report: { confidence: 'high' }, ...extra });
const entry = (...files) => ({ commit: 'c'.repeat(40), message: '[PB-1] x', files });

test('deltaAlreadyApplied: everything the delta adds is in OURS and nothing it removes is', () => {
  const delta = ['@@ -1,3 +1,4 @@', ' class A', '-    public $old = 1;', '+    public $new = 2;', '+    use SomeTrait;', ' }'].join('\n');
  const ours = ['class A', '{', '    use SomeTrait;', '    public $new = 2;', '}'].join('\n');
  assert.equal(deltaAlreadyApplied(delta, ours).applied, true);
  assert.deepEqual(deltaAlreadyApplied(delta, `${ours}\n    public $old = 1;`).keptRemoved, ['public $old = 1;']);
  assert.equal(deltaAlreadyApplied(delta, `${ours}\n    public $old = 1;`).applied, false, 'a removed line that is still there means it was not applied');
  assert.deepEqual(deltaAlreadyApplied(delta, 'class A\n{\n    public $new = 2;\n}').missingAdded, ['use SomeTrait;']);
  assert.equal(deltaAlreadyApplied(delta, 'class A\n{\n    public $new = 2;\n}').applied, false, 'a line it adds that OURS lacks means it was not applied');
  assert.equal(deltaAlreadyApplied('+}\n+);\n', ours).applied, false, 'a delta with only trivial lines proves nothing');
  assert.equal(deltaAlreadyApplied(delta, null).applied, false);
});

// A conflicted file described as the tool does it (see buildConflictInput), without a repository: git is a recorder
function orphanInput({ ours, delta }) {
  return { ours, theirs: '', conflicted: '', delta, checks: { orphan: { total: 1, orphans: [{ header: '@@ -4,3 +4,5 @@', missing: ['public function old()'] }] }, missing: [] }, values: {} };
}
const recorder = () => { const calls = []; return { calls, raw: async (args) => { calls.push(args.join(' ')); return ''; } }; };
const LIMITS = { maxFileBytes: 1e6, maxCalls: 10, budgets: null };
const DELTA = ['@@ -4,3 +4,5 @@', '     public function old()', '     {', '-        return 0;', '+        return $this->normalize();', '     }', '+', '+    public function normalize()', '+    {', '+        return 1;', '+    }'].join('\n');

test('every hunk orphan but the release already has what the commit adds: kept as it is, no AI call, no BLOCKED', async () => {
  const ours = ['<?php', 'class Request', '{', '    public function fresh()', '    {', '        return $this->normalize();', '    }', '', '    public function normalize()', '    {', '        return 1;', '    }', '}', ''].join('\n');
  const git = recorder();
  const { resolveFileWithAi } = require('../src/workflow/conflict-resolution');
  const result = await resolveFileWithAi({
    git, cwd: '/nowhere', filePath: 'app/Request.php', input: orphanInput({ ours, delta: DELTA }), limits: LIMITS, budget: { calls: 0 },
    complete: async () => { throw new Error('the provider must not be called'); }
  });
  assert.equal(result.stop, undefined, JSON.stringify(result.stop));
  assert.equal(result.entry.action, 'already_applied');
  assert.equal(result.entry.report.confidence, 'high');
  assert.match(result.entry.report.evidence[0].finding, /are in OURS/);
  assert.deepEqual(git.calls, ['checkout --ours -- app/Request.php', 'add -- app/Request.php'], 'the release version stays and is staged');
});

test('every hunk orphan and the commit adds something the release lacks: still needs_dependency, nothing is touched', async () => {
  const ours = ['<?php', 'class Request', '{', '    public function fresh()', '    {', '        return 5;', '    }', '}', ''].join('\n');
  const git = recorder();
  const { resolveFileWithAi } = require('../src/workflow/conflict-resolution');
  const result = await resolveFileWithAi({
    git, cwd: '/nowhere', filePath: 'app/Request.php', input: orphanInput({ ours, delta: DELTA }), limits: LIMITS, budget: { calls: 0 },
    complete: async () => { throw new Error('the provider must not be called'); }
  });
  assert.equal(result.stop.kind, 'needs_dependency');
  assert.match(result.stop.reason, /edit code that is not on the release branch/);
  assert.deepEqual(git.calls, []);
});

test('release.orphanToResolver: every hunk orphan but nothing missing goes to the resolver instead of stopping; with something missing it still stops', async () => {
  const ours = ['<?php', 'class Request', '{', '    public function fresh()', '    {', '        return 5;', '    }', '}', ''].join('\n');
  const { resolveFileWithAi, limitsFromConfig } = require('../src/workflow/conflict-resolution');
  const asked = [];
  const complete = async (prompt) => { asked.push(prompt); return JSON.stringify({ status: 'needs_dependency', file: 'app/Request.php', missing_symbols: ['normalize'], needs_commits: ['normalize'], confidence: 'high' }); };
  const run = (config, extra = {}) => resolveFileWithAi({
    git: recorder(), cwd: '/nowhere', filePath: 'app/Request.php', input: { ...orphanInput({ ours, delta: DELTA }), ...extra }, limits: { ...LIMITS, ...limitsFromConfig(config) }, budget: { calls: 0 }, complete
  });

  assert.equal(limitsFromConfig({ release: {} }).orphanToResolver, false, 'off by default');
  assert.equal(limitsFromConfig({ release: { orphanToResolver: true } }).orphanToResolver, true);

  const off = await run({ release: {} });
  assert.equal(off.stop.kind, 'needs_dependency');
  assert.equal(asked.length, 0, 'off: no call, as before');

  const on = await run({ release: { orphanToResolver: true } });
  assert.equal(asked.length, 1, 'on: the file goes to the resolver');
  assert.equal(on.stop.kind, 'needs_dependency', 'and the resolver can still say it is a real dependency');

  const withMissing = await run({ release: { orphanToResolver: true } }, { checks: { orphan: { total: 1, orphans: [{ header: '@@', missing: ['x'] }] }, missing: [{ name: 'App\\\\Gone', expected: 'app/Gone.php' }] } });
  assert.equal(withMissing.stop.kind, 'needs_dependency');
  assert.equal(asked.length, 1, 'something missing: it still stops without a call');
});

test('summariseArbiter counts the statuses of the regions, and is null when the arbiter was off', () => {
  const text = 'ARBITER origin/develop (read-only): 3 conflict region(s).\nStatuses: ...\nregion 1: develop-lacks-theirs (OURS: 1/1 added)\nregion 2: develop-lacks-theirs (x)\nregion 3: develop-has-both (x)\n';
  assert.deepEqual(summariseArbiter(text), { regions: 3, statuses: { 'develop-lacks-theirs': 2, 'develop-has-both': 1 } });
  assert.equal(summariseArbiter('(the arbiter is not enabled: release.useArbiter is false)'), null);
  assert.equal(summariseArbiter(undefined), null);
});

test('review list: why each file written by the AI deserves a look', () => {
  const review = buildReviewList({
    branch: 'release/x', status: 'RESOLVED-BY-AI',
    aiResolved: [entry(
      aiFile({ report: { confidence: 'medium', assumptions: [{ what: 'binding kept' }, { what: 'other' }], verify: ['check the route'], ignoredFromTheirs: 'the old call' }, decisive: true, arbiter: { regions: 2, statuses: { 'develop-lacks-theirs': 2 } } }),
      aiFile({ path: 'app/B.php', arbiter: { regions: 1, statuses: { 'develop-has-both': 1 } } }),
      aiFile({ path: 'app/C.php', arbiter: { regions: 2, statuses: { 'develop-partial': 2 } } }),
      { path: 'composer.lock', action: 'kept_ours' },
      { path: 'app/D.php', action: 'already_applied' }
    )]
  });
  const reasons = Object.fromEntries(review.files.map(file => [file.path, file.reasons.join('; ')]));
  assert.match(reasons['app/A.php'], /resolved by the AI/);
  assert.match(reasons['app/A.php'], /decided on delegation/);
  assert.match(reasons['app/A.php'], /confidence medium/);
  assert.match(reasons['app/A.php'], /assumption: binding kept \(\+1 more\)/);
  assert.match(reasons['app/A.php'], /verify: check the route/);
  assert.match(reasons['app/A.php'], /left out from the branch: the old call/);
  assert.match(reasons['app/A.php'], /the arbiter disagrees with one side \(lacks-theirs x2\)/);
  assert.doesNotMatch(reasons['app/B.php'], /arbiter/, 'what develop confirms needs no warning');
  assert.match(reasons['app/C.php'], /the arbiter gave no evidence \(partial x2\)/);
  assert.match(reasons['composer.lock'], /regenerate/);
  assert.match(reasons['app/D.php'], /already present, check nothing was lost/);
});

test('review list: branches (the release, its stacked bases, the source, the arbiter), conflicts and skipped commits', () => {
  const review = buildReviewList({
    branch: 'release/x', status: 'CONFLICT', conflicts: ['app/P.php'], dependsOn: [{ taskId: 'PB-0', branch: 'release/base' }],
    extra: { branches: [{ branch: 'origin/src', why: 'the source' }, { branch: 'release/base', why: 'duplicate' }], files: [{ path: 'app/P.php', reason: 'extra' }], commits: [{ hash: 'a'.repeat(40), message: 'm', why: 'skipped' }] }
  });
  assert.deepEqual(review.branches.map(item => item.branch), ['release/x', 'release/base', 'origin/src'], 'no branch twice');
  assert.deepEqual(review.files, [{ path: 'app/P.php', reasons: ['pending conflict: it needs manual resolution', 'extra'] }]);
  assert.equal(review.commits.length, 1);
  assert.equal(buildReviewList({ branch: 'release/x', status: 'NO PROCEDE' }).branches.length, 0, 'a branch that was never created is not listed');
});

test('every result of the summary carries a review, and the console and the markdown print it', () => {
  const status = new ReleaseStatus();
  status.addReview('PB-1', { files: [{ path: 'app/P.php', reason: 'differs from the source on purpose: x' }], branches: [{ branch: 'origin/src', why: 'the source' }] });
  status.markProcede('PB-1', 'release/one', null, []);
  status.markProcede('PB-2', 'release/two', null, []);
  status.markBlocked('PB-3', 'release/three', [], 'because');
  status.addReview('PB-4', { files: [{ path: 'app/Q.php', reason: 'blocked here: x' }] });
  status.markBlocked('PB-4', 'release/four', [], 'because');
  assert.ok(status.getResults().every(result => result.review && Array.isArray(result.review.files) && Array.isArray(result.review.branches)));
  assert.equal(status.getResults()[0].review.files[0].path, 'app/P.php');
  assert.equal(status.getResults()[1].review.files.length, 0, 'what was added for a task does not leak into the next one');

  const printed = [];
  const original = console.log;
  console.log = (...args) => printed.push(args.join(' '));
  try { status.displaySummary(); } finally { console.log = original; }
  const text = printed.join('\n');
  assert.match(text, /To review:\n\s+branch release\/one/);
  assert.match(text, /file app\/P\.php — differs from the source on purpose: x/);
  assert.match(text, /To review: no file was flagged by the tool; compare the branch with its source anyway/);
  assert.match(text, /file app\/Q\.php — blocked here: x/);

  const markdown = generateMarkdownSummary(status);
  assert.match(markdown, /\*\*To review:\*\*\n {2}- branch `release\/one`/);
  assert.match(markdown, /- file `app\/P\.php` — differs from the source on purpose: x/);
  assert.match(markdown, /no file was flagged by the tool/);
  assert.equal(formatReviewLines(status.getResults()[0].review)[0], '  To review:');
});
