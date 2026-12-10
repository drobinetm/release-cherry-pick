'use strict';

// End-to-end: the real release flow with the AI conflict resolution, against a fake provider
// (no network). See helpers/git-fixture.js and scripts/sandbox/harness.js (--fake-ai).

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, runRelease } = require('./helpers/git-fixture');
const answers = require('./helpers/model-answers');

const BASE = 'return [\n    "a",\n];\n';
const OURS = 'return [\n    "a",\n    "b",\n];\n';
const THEIRS = 'return [\n    "a",\n    "c",\n];\n';
const MERGED = 'return [\n    "a",\n    "b",\n    "c",\n];\n';

// PB-1 conflicts with staging in routes.php; the cherry-pick is left to the release flow
function conflictFixture() {
  const fx = createFixture();
  // conflict() leaves the cherry-pick stopped: this scenario needs a clean tree for the release
  fx.conflict({ files: { 'routes.php': { base: BASE, ours: OURS, theirs: THEIRS } } });
  fx.git('cherry-pick', '--abort');
  return fx;
}

const releaseBranches = (fx) => [...fx.localBranches(), ...fx.remoteBranches()].filter(name => name.startsWith('release/'));
const ai = (responses, config = {}) => ({ ai: { responses, config } });

test('--ai-resolve: a resolved conflict continues the cherry-pick and the task is RESOLVED-BY-AI', () => {
  const fx = conflictFixture();
  try {
    const { code, out, aiRequests } = runRelease(fx, ['-b', 'PB-1', '--ai-resolve'], {}, ai([answers.resolved('routes.php', MERGED)]));
    assert.equal(code, 0, out);
    assert.match(out, /✎ \[PB-1\] release\/PB-1-x — RESOLVED-BY-AI/);
    assert.match(out, /Files written by the AI \(review them\): routes\.php/);
    assert.match(out, /RESOLVED-BY-AI: 1/);

    // the series was continued: a real commit with the resolved content, on top of staging
    assert.equal(fx.git('show', 'release/PB-1-x:routes.php') + '\n', MERGED);
    assert.equal(fx.git('log', '--format=%s', 'staging..release/PB-1-x'), '[PB-1] change');
    assert.equal(fx.git('rev-parse', '--abbrev-ref', 'HEAD'), 'staging');
    assert.equal(fx.git('status', '--porcelain'), '');

    // one call, with the validated prompt filled with the file's sources
    assert.equal(aiRequests.length, 1);
    const prompt = aiRequests[0].messages[0].content;
    assert.match(prompt, /^You are a senior release engineer resolving ONE git cherry-pick conflict/);
    assert.match(prompt, /FILE: routes\.php {3}\(conflict type: content \(both modified\)\)/);
    assert.ok(prompt.includes('    "b",') && prompt.includes('    "c",'));
  } finally {
    fx.cleanup();
  }
});

test('needs_human: the cherry-pick is aborted, the questions are shown and the task is CONFLICT (needs human)', () => {
  const fx = conflictFixture();
  try {
    const { code, out } = runRelease(fx, ['-b', 'PB-1', '--ai-resolve'], {}, ai([answers.needsHuman('routes.php', ['Keep "b" or "c" first?'])]));
    assert.equal(code, 0, out);
    assert.match(out, /⚠ \[PB-1\] release\/PB-1-x — CONFLICT \(needs human\)/);
    assert.match(out, /\? Keep "b" or "c" first\?/);
    assert.deepEqual(releaseBranches(fx), []);
    assert.equal(fx.git('rev-parse', '--abbrev-ref', 'HEAD'), 'staging');
    assert.equal(fx.git('status', '--porcelain'), '');
  } finally {
    fx.cleanup();
  }
});

test('needs_dependency: the task is BLOCKED and nothing is created', () => {
  const fx = conflictFixture();
  try {
    const { code, out } = runRelease(fx, ['-b', 'PB-1', '--ai-resolve'], {}, ai([answers.needsDependency('routes.php', ['App\\Kpi\\KpiHistory'])]));
    assert.equal(code, 0, out);
    assert.match(out, /⛔ \[PB-1\] release\/PB-1-x — BLOCKED/);
    assert.match(out, /App\\Kpi\\KpiHistory/);
    assert.deepEqual(releaseBranches(fx), []);
    assert.equal(fx.git('status', '--porcelain'), '');
  } finally {
    fx.cleanup();
  }
});

test('an invalid or low-confidence answer is treated as needs_human', () => {
  for (const response of ['{"status": "resolved"', answers.resolved('routes.php', MERGED, { confidence: 'medium' })]) {
    const fx = conflictFixture();
    try {
      const { code, out } = runRelease(fx, ['-b', 'PB-1', '--ai-resolve'], {}, ai([response]));
      assert.equal(code, 0, out);
      assert.match(out, /CONFLICT \(needs human\)/);
      assert.deepEqual(releaseBranches(fx), []);
    } finally {
      fx.cleanup();
    }
  }
});

test('answering No keeps today\'s behaviour: abort, delete the branch, CONFLICT, and no call is made', () => {
  for (const [args, answersByName] of [[['-b', 'PB-1'], { aiResolve: false }], [['-b', 'PB-1', '--no-ai-resolve'], {}]]) {
    const fx = conflictFixture();
    try {
      const { code, out, aiRequests } = runRelease(fx, args, answersByName, ai([answers.resolved('routes.php', MERGED)]));
      assert.equal(code, 0, out);
      assert.match(out, /⚠ \[PB-1\] release\/PB-1-x — CONFLICT\n/);
      assert.doesNotMatch(out, /needs human|Asking the AI|RESOLVED-BY-AI: [1-9]/);
      assert.equal(aiRequests.length, 0);
      assert.deepEqual(releaseBranches(fx), []);
      assert.equal(fx.git('rev-parse', '--abbrev-ref', 'HEAD'), 'staging');
      assert.equal(fx.git('status', '--porcelain'), '');
    } finally {
      fx.cleanup();
    }
  }
});

test('without a flag the user is asked once, with the source-code disclosure, default No', () => {
  const fx = conflictFixture();
  try {
    const { out, aiRequests } = runRelease(fx, ['-b', 'PB-1'], {}, ai([answers.resolved('routes.php', MERGED)]));
    assert.match(out, /would receive the SOURCE CODE of the conflicted files/);
    assert.match(out, /Authorize the AI to fix the conflicts found on the branches\? -> false/);
    assert.equal(aiRequests.length, 0, 'the default answer is No');
    assert.match(out, /— CONFLICT\n/);

    const yes = runRelease(fx, ['-b', 'PB-1'], { aiResolve: true }, ai([answers.resolved('routes.php', MERGED)]));
    assert.match(yes.out, /RESOLVED-BY-AI/);
    assert.equal(yes.aiRequests.length, 1);
  } finally {
    fx.cleanup();
  }
});

test('with AI disabled the question is never asked and conflicts behave as before', () => {
  const fx = conflictFixture();
  try {
    const { code, out } = runRelease(fx, ['-b', 'PB-1']);
    assert.equal(code, 0, out);
    assert.doesNotMatch(out, /Authorize the AI/);
    assert.match(out, /— CONFLICT\n/);

    const forced = runRelease(fx, ['-b', 'PB-1', '--ai-resolve']);
    assert.notEqual(forced.code, 0);
    assert.match(forced.out, /--ai-resolve needs AI to be configured/);
  } finally {
    fx.cleanup();
  }
});

test('a verify command that fails aborts the series: CONFLICT (needs human), nothing pushed', () => {
  const fx = conflictFixture();
  try {
    const { out } = runRelease(fx, ['-b', 'PB-1', '--ai-resolve'], {}, { ...ai([answers.resolved('routes.php', MERGED)]), release: { verifyCommands: ['node -e "process.exit(1)" {file}'] } });
    assert.match(out, /CONFLICT \(needs human\)/);
    assert.match(out, /verify command/);
    assert.deepEqual(releaseBranches(fx), []);
    assert.equal(fx.git('status', '--porcelain'), '');
  } finally {
    fx.cleanup();
  }
});

test('the dependency flow gets the first say: no AI call while another task explains the conflict', () => {
  const fx = createFixture();
  try {
    fx.branch('feature/PB-1-base');
    fx.commit('[PB-1] add module', { 'module.txt': 'one\n' });
    fx.push('feature/PB-1-base');
    fx.branch('feature/PB-2-child');
    fx.commit('[PB-1] add module', { 'module.txt': 'one\n' });
    fx.commit('[PB-2] use module', { 'module.txt': 'one\ntwo\n' });
    fx.push('feature/PB-2-child');
    fx.git('checkout', '-q', 'staging');

    const { out, aiRequests } = runRelease(fx, ['-b', 'PB-2', '--ai-resolve', '--with-dependencies'], {}, ai([]));
    assert.match(out, /✓ \[PB-1\] release\/PB-1-base — PROCEDE/);
    assert.match(out, /✓ \[PB-2\] release\/PB-2-child — PROCEDE/);
    assert.equal(aiRequests.length, 0);
  } finally {
    fx.cleanup();
  }
});
