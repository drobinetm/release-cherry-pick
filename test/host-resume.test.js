'use strict';

// --resume: the same release again from run.json, reusing the answers already given.

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, runRelease, runReleaseAsync, startAgent } = require('./helpers/git-fixture');
const answers = require('./helpers/model-answers');
const { prepareResume, loadRun, writeRunFile, RUN_SCHEMA_ID } = require('../src/workflow/host-run');

const MERGED = 'alpha=staging+task\n';

function fixture() {
  const fx = createFixture();
  fx.git('checkout', '-q', 'staging');
  fx.commit('base', { 'a.conf': 'alpha=base\n' });
  fx.git('push', '-q', 'origin', 'staging');
  fx.branch('feature/PB-1-x');
  fx.commit('[PB-1] alpha for the task', { 'a.conf': 'alpha=task\n' });
  fx.push('feature/PB-1-x');
  fx.git('checkout', '-q', 'staging');
  fx.commit('staging moves alpha', { 'a.conf': 'alpha=staging\n' });
  fx.git('push', '-q', 'origin', 'staging');
  return fx;
}
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const localReleases = (fx) => fx.localBranches().filter(name => name.startsWith('release/'));
const dirOf = (fx) => path.join(fx.root, 'host');
const answersFor = (fx, extra = {}) => {
  const file = path.join(fx.root, 'answers.json');
  fs.writeFileSync(file, JSON.stringify({ 'acceptOwnership@PB-1': true, ...extra }));
  return file;
};

async function firstRun(fx, args, handler, wait = '1', extra = {}) {
  const dir = dirOf(fx);
  const run = runReleaseAsync(fx, ['-b', 'PB-1', '--ai-mode', 'host', '--host-dir', dir, '--host-wait', wait, '--answers', answersFor(fx, extra), ...args], {}, { files: true });
  const agent = handler ? startAgent(dir, handler) : { seen: [], stop() {} };
  const result = await run.done;
  agent.stop();
  return { ...result, dir, seen: agent.seen };
}

async function resume(fx, runRef, handler, args = []) {
  const run = runReleaseAsync(fx, ['--resume', runRef, '--host-wait', '20', ...args], {}, { files: true });
  const agent = handler ? startAgent(dirOf(fx), handler) : { seen: [], stop() {} };
  const result = await run.done;
  agent.stop();
  return { ...result, seen: agent.seen };
}

test('a timeout writes run.json and state.json; --resume starts the same release and the agent answers the open request', async () => {
  const fx = fixture();
  try {
    const first = await firstRun(fx, []);
    assert.equal(first.code, 75, first.out);
    const run = readJson(path.join(first.dir, 'run.json'));
    assert.equal(run.schema, RUN_SCHEMA_ID);
    assert.equal(run.cwd, fx.work);
    assert.equal(run.runDir, first.dir);
    assert.deepEqual([run.options.branches, run.options.aiMode, run.options.hostWait, run.options.files], ['PB-1', 'host', '1', undefined]);
    assert.equal(run.options.answers, path.join(first.dir, 'answers.json'), 'the answers file was copied into the run');
    assert.deepEqual(readJson(run.options.answers), { 'acceptOwnership@PB-1': true });
    assert.deepEqual(run.resumes, []);
    const state = readJson(path.join(first.dir, 'state.json'));
    assert.deepEqual([state.runId, state.waitingFor, state.request], [run.runId, 'response-1.json', 1]);
    assert.deepEqual(localReleases(fx), [], 'the repository was left clean');

    // nothing else is repeated on the command line: -b, --ai-mode, the answers come from the saved run; --host-wait is overridden
    const second = await resume(fx, first.dir, () => answers.resolved('a.conf', MERGED));
    assert.equal(second.code, 0, second.out);
    assert.match(second.out, /Resuming host run .*; the other options are the ones it was started with/);
    assert.equal(fx.git('show', 'release/PB-1-x:a.conf') + '\n', MERGED);
    const after = readJson(path.join(first.dir, 'run.json'));
    assert.equal(after.resumes.length, 1);
    assert.equal(after.options.hostWait, '1', 'the saved options are not rewritten');
    assert.equal(after.runId, run.runId);
  } finally {
    fx.cleanup();
  }
});

test('--resume continues where it stopped: what was answered is reused and only the open request goes to the agent', async () => {
  const fx = fixture();
  try {
    // the agent answers request 1 (needs_human) and then goes silent: the decisive request 2 times out
    const first = await firstRun(fx, ['--ai-decide', '--accept-ai-decisions'], (request) => (request.id === 1 ? answers.needsHuman('a.conf', ['Which alpha wins?']) : null), '2');
    assert.equal(first.code, 75, first.out);
    assert.deepEqual(first.seen.map(item => item.name), ['request-1.json', 'request-2.json']);
    assert.equal(readJson(path.join(first.dir, 'state.json')).waitingFor, 'response-2.json');

    const decisive = answers.resolved('a.conf', MERGED, { confidence: 'medium', assumptions: [{ what: 'merged', why: 'both changed it', risk: 'low' }] });
    const second = await resume(fx, first.dir, () => decisive);
    assert.equal(second.code, 0, second.out);
    assert.deepEqual(second.seen.map(item => item.name), ['request-2.json'], 'request 1 was not asked again');
    assert.match(second.out, /request 1 \(a\.conf\) was answered before: reusing response-1\.json/);
    assert.equal(readJson(path.join(first.dir, 'request-2.json')).mode, 'decisive');
    assert.equal(fx.git('show', 'release/PB-1-x:a.conf') + '\n', MERGED);
    assert.match(second.out, /RESOLVED-BY-AI \(decided\)/);
  } finally {
    fx.cleanup();
  }
});

test('a resumed run takes its options from the saved run: only --host-wait, --host-agent, --json and --push can change', async () => {
  const fx = fixture();
  try {
    const first = await firstRun(fx, []);
    assert.equal(first.code, 75);
    // -b PB-9 and --by-commits are ignored: the saved run released PB-1 by file ownership
    const run = runReleaseAsync(fx, ['--resume', first.dir, '-b', 'PB-9', '--by-commits', '--host-agent', 'claude-code', '--host-wait', '20'], {}, { files: true });
    const agent = startAgent(dirOf(fx), () => answers.resolved('a.conf', MERGED));
    const result = await run.done;
    agent.stop();
    assert.equal(result.code, 0, result.out);
    assert.deepEqual(localReleases(fx), ['release/PB-1-x']);
    assert.match(result.out, /decided by the invoking agent \(claude-code\)|invoking agent/);
  } finally {
    fx.cleanup();
  }
});

test('resume refuses what it cannot continue: unknown runs, other repositories, files that are not a run', () => {
  const fx = fixture();
  const other = fixture();
  try {
    assert.throws(() => loadRun('nope-123'), /--resume nope-123: no run found/);
    const dir = dirOf(fx);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'run.json'), '{broken');
    assert.throws(() => loadRun(dir), /run\.json is not valid JSON/);
    fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({ schema: 'something else', options: {} }));
    assert.throws(() => loadRun(dir), /is not a release-cherry-pick host run/);
    fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({ schema: RUN_SCHEMA_ID, runId: 'r1', runDir: dir, cwd: fx.work, createdAt: 'x', options: { branches: 'PB-1', hostWait: '5', push: false }, resumes: [] }));
    assert.throws(() => prepareResume({ resume: dir }, { repoRoot: other.work }), /was started in .*, not in /);
    const merged = prepareResume({ resume: dir, hostWait: '99', branches: 'PB-9', json: true }, { repoRoot: fx.work });
    assert.deepEqual([merged.branches, merged.hostWait, merged.json, merged.hostDir, merged.resume, merged.push], ['PB-1', '99', true, dir, 'r1', false]);

    const viaCli = runRelease(fx, ['--resume', 'does-not-exist'], {}, { files: true });
    assert.equal(viaCli.code, 1);
    assert.match(viaCli.out, /--resume does-not-exist: no run found/);
  } finally {
    fx.cleanup();
    other.cleanup();
  }
});

test('a new run in an old directory starts its own run.json and answers copy; only a resume appends to the saved run', async () => {
  const fx = fixture();
  try {
    const first = await firstRun(fx, [], null, '1', { old: 1 });
    assert.equal(first.code, 75, first.out);
    const before = readJson(path.join(first.dir, 'run.json'));
    assert.deepEqual(readJson(path.join(first.dir, 'answers.json')), { 'acceptOwnership@PB-1': true, old: 1 });
    const second = await firstRun(fx, ['--host-agent', 'second-agent'], null, '1', { fresh: 2 });
    assert.equal(second.code, 75, second.out);
    const after = readJson(path.join(first.dir, 'run.json'));
    assert.equal(after.options.hostAgent, 'second-agent', 'the options are the ones of the new run');
    assert.deepEqual(after.resumes, [], 'it is not a resume');
    assert.deepEqual(readJson(path.join(first.dir, 'answers.json')), { 'acceptOwnership@PB-1': true, fresh: 2 }, 'the copy is the new run\'s, matching the run.json that points to it');
    assert.equal(before.options.hostAgent, undefined);
  } finally {
    fx.cleanup();
  }
});

test('a corrupt run.json, or a repository that no longer exists, is a clear error', () => {
  const fx = fixture();
  try {
    const dir = dirOf(fx);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'run.json'), '{broken');
    assert.throws(() => writeRunFile({ runId: 'r', runDir: dir, repoRoot: fx.work, options: { resume: 'r' }, answers: {} }), /run\.json is not valid JSON .*: it cannot be resumed/);
    // without --resume the old file is simply replaced
    const run = writeRunFile({ runId: 'r2', runDir: dir, repoRoot: fx.work, options: { branches: 'PB-1' }, answers: {} });
    assert.deepEqual([run.runId, run.resumes], ['r2', []]);
    fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({ schema: RUN_SCHEMA_ID, runId: 'r3', runDir: dir, cwd: path.join(fx.root, 'moved-away'), createdAt: 'x', options: {}, resumes: [] }));
    assert.throws(() => prepareResume({ resume: dir }, { repoRoot: fx.work }), /was started in .*moved-away, not in /);
  } finally {
    fx.cleanup();
  }
});
