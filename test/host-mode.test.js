'use strict';

// HOST MODE: the AI of the tool is the invoking agent. Requests go to a run directory, a scripted "agent" writes the responses.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, runReleaseAsync, startAgent } = require('./helpers/git-fixture');
const answers = require('./helpers/model-answers');
const { createHostChannel, resolveRunDir, HostTimeoutError, hostBlock } = require('../src/ai/host');
const { REQUEST_SCHEMA_ID: REQUEST_ID } = require('../src/ai/host-schemas');
const { validateHostAnswer, REQUEST_SCHEMA_ID, RESPONSE_SCHEMA } = require('../src/ai/host-schemas');
const { buildAiReportSection, buildAiDecidedSection } = require('../src/report/ai-report');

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
const hostDirOf = (fx) => path.join(fx.root, 'host');
const localReleases = (fx) => fx.localBranches().filter(name => name.startsWith('release/'));
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

// A release in host mode with a scripted agent. `handler` answers each request (see startAgent).
async function hostRun(fx, handler, extraArgs = [], options = {}) {
  const dir = hostDirOf(fx);
  const run = runReleaseAsync(fx, ['-b', 'PB-1', '--ai-mode', 'host', '--host-dir', dir, '--host-wait', '20', ...extraArgs], { acceptOwnership: true }, { files: true, ...options });
  const agent = handler ? startAgent(dir, handler) : { seen: [], stop() {} };
  const result = await run.done;
  agent.stop();
  return { ...result, dir, seen: agent.seen };
}

test('round trip: the request carries the exact prompt and the structured input, and the answer is applied and checked', async () => {
  const fx = fixture();
  try {
    const { code, out, dir, seen } = await hostRun(fx, () => answers.resolved('a.conf', MERGED));
    assert.equal(code, 0, out);
    assert.equal(seen.length, 1);
    const request = readJson(path.join(dir, 'request-1.json'));
    assert.equal(request.schema, REQUEST_SCHEMA_ID);
    assert.deepEqual([request.id, request.kind, request.mode, request.task, request.file], [1, 'resolve', 'normal', 'PB-1', 'a.conf']);
    assert.match(request.conflictType, /^ownership: /);
    // the HOST block first, then the validated prompt verbatim
    assert.ok(request.prompt.startsWith(hostBlock(request.responseFile)));
    assert.ok(request.prompt.endsWith(request.promptBody));
    assert.match(request.promptBody, /^You are a senior release engineer resolving ONE git cherry-pick conflict/);
    assert.match(request.prompt, /Reply with the JSON object only, written to .*response-1\.json/);
    assert.equal(request.responseFile, path.join(dir, 'response-1.json'));
    // the same input as structured data
    assert.equal(request.input.oursContent, 'alpha=staging\n');
    assert.match(request.input.theirsContent, /alpha=task/);
    assert.match(request.input.ownedFiles, /\(none\)/);
    assert.ok(request.promptBody.includes(request.input.oursContent));
    assert.deepEqual(request.repo, { worktree: fx.work, releaseBranch: 'release/PB-1-x', baseRef: 'origin/staging', sourceRef: 'feature/PB-1-x', sourceTip: fx.git('rev-parse', 'feature/PB-1-x') });
    assert.equal(request.outputSchema.$id, RESPONSE_SCHEMA.$id);
    assert.match(request.rules, /Do not edit files in the worktree/);
    assert.equal(request.limits.waitSeconds, 20);
    // applied through the normal pipeline
    assert.equal(fx.git('show', 'release/PB-1-x:a.conf') + '\n', MERGED);
    assert.match(out, /decisions are made by the invoking agent/);
    assert.match(out, /RESOLVED-BY-AI/);
  } finally {
    fx.cleanup();
  }
});

test('no provider, no disclosure, no consent: host mode never asks to send code to a third party', async () => {
  const fx = fixture();
  try {
    const { code, out } = await hostRun(fx, () => answers.resolved('a.conf', MERGED));
    assert.equal(code, 0, out);
    assert.doesNotMatch(out, /Authorize the AI to fix the conflicts/);
    assert.doesNotMatch(out, /would receive the SOURCE CODE/);
    assert.doesNotMatch(out, /Allow sending this data/);
    assert.doesNotMatch(out, /AI: fakeai|models\.dev|API key/i);
  } finally {
    fx.cleanup();
  }
});

test('the run directory is never inside the repository: the default is under the OS temp dir, an explicit one inside the repo is refused', async () => {
  const fx = fixture();
  try {
    const run = runReleaseAsync(fx, ['-b', 'PB-1', '--ai-mode', 'host', '--host-wait', '20'], { acceptOwnership: true }, { files: true });
    // the default directory is announced, outside the repository
    let dir = null;
    const started = Date.now();
    while (!dir && Date.now() - started < 15000) {
      const match = run.output().match(/host: run directory (\S+)/);
      if (match) dir = match[1];
      else await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.ok(dir, run.output());
    const agent = startAgent(dir, () => answers.resolved('a.conf', MERGED));
    const result = await run.done;
    agent.stop();
    assert.equal(result.code, 0, result.out);
    assert.ok(dir.startsWith(path.join(os.tmpdir(), 'release-cherry-pick-host')), dir);
    assert.ok(!dir.startsWith(fx.work));
    fs.rmSync(dir, { recursive: true, force: true });

    const inside = await runReleaseAsync(fx, ['-b', 'PB-1', '--ai-mode', 'host', '--host-dir', path.join(fx.work, 'host-run')], { acceptOwnership: true }, { files: true }).done;
    assert.equal(inside.code, 1);
    assert.match(inside.out, /is inside the repository/);
    assert.ok(!fs.existsSync(path.join(fx.work, 'host-run')), 'nothing was created in the repository');
    // the helper agrees
    assert.throws(() => resolveRunDir({ hostDir: path.join(fx.work, 'x'), repoRoot: fx.work }), /is inside the repository/);
    assert.throws(() => resolveRunDir({ hostDir: fx.work, repoRoot: fx.work }), /is inside the repository/);
  } finally {
    fx.cleanup();
  }
});

test('a malformed answer gets request-<n>.retry-<k>.json with the error; after two retries the file is pending for a person', async () => {
  const fx = fixture();
  try {
    const good = answers.resolved('a.conf', MERGED);
    const first = await hostRun(fx, (request, name) => (name === 'request-1.json' ? 'I think the answer is alpha=staging' : good));
    assert.equal(first.code, 0, first.out);
    const retry = readJson(path.join(first.dir, 'request-1.retry-1.json'));
    assert.deepEqual([retry.kind, retry.id, retry.retry.k, retry.retry.of], ['retry', 1, 1, 1]);
    assert.match(retry.retry.error, /the answer is not valid JSON|looks cut off/);
    assert.match(retry.prompt, /## PREVIOUS ANSWER REJECTED\n.*\nAnswer again with the JSON object only\./s);
    assert.equal(retry.responseFile, path.join(first.dir, 'response-1.retry-1.json'));
    assert.equal(fx.git('show', 'release/PB-1-x:a.conf') + '\n', MERGED);
  } finally {
    fx.cleanup();
  }

  const fx2 = fixture();
  try {
    const { code, out, dir } = await hostRun(fx2, (request, name) => (name === 'request-1.json' ? '{"status":"resolved"}' : 'still not json'), ['--no-ai-decide']);
    assert.equal(code, 0, out);
    assert.ok(fs.existsSync(path.join(dir, 'request-1.retry-1.json')));
    assert.ok(fs.existsSync(path.join(dir, 'request-1.retry-2.json')));
    assert.ok(!fs.existsSync(path.join(dir, 'request-1.retry-3.json')), 'at most 2 retries');
    assert.match(readJson(path.join(dir, 'request-1.retry-1.json')).retry.error, /"confidence"|unknown confidence/);
    assert.match(out, /needs a person: a\.conf/);
    assert.deepEqual(localReleases(fx2), [], 'nothing was applied');
    assert.equal(fx2.git('show', 'staging:a.conf'), 'alpha=staging');
  } finally {
    fx2.cleanup();
  }
});

test('the deterministic checks reject a bad host answer exactly like a provider answer', async () => {
  const cases = [
    [answers.resolved('a.conf', MERGED, { confidence: 'medium' }), /resolved with medium confidence \(only "high" is accepted\)/],
    [answers.resolved('a.conf', '<<<<<<< ours\nalpha=staging\n=======\nalpha=task\n>>>>>>> theirs\n'), /the resolved content still has conflict markers/],
    [answers.resolved('a.conf', MERGED.replace(/\n/g, '\r\n')), /does not keep the line endings of the release branch/],
    [answers.resolved('other.conf', MERGED), /not for a\.conf/],
    [answers.needsHuman('a.conf', ['Which alpha wins?']), /the model asked for a human decision/]
  ];
  for (const [answer, message] of cases) {
    const fx = fixture();
    try {
      const { code, out } = await hostRun(fx, () => answer, ['--no-ai-decide']);
      assert.equal(code, 0, out);
      assert.match(out, message);
      assert.deepEqual(localReleases(fx), [], 'a rejected answer is never applied');
    } finally {
      fx.cleanup();
    }
  }
});

test('a missing final newline is normalised, like for a provider answer', async () => {
  const fx = fixture();
  try {
    const { code, out } = await hostRun(fx, () => answers.resolved('a.conf', MERGED.trimEnd()));
    assert.equal(code, 0, out);
    assert.equal(fx.git('show', 'release/PB-1-x:a.conf') + '\n', MERGED);
  } finally {
    fx.cleanup();
  }
});

test('needs_human can be delegated to the agent: the second request is a decisive one', async () => {
  const fx = fixture();
  try {
    const { code, out, dir } = await hostRun(fx, (request) => (request.mode === 'decisive'
      ? answers.resolved('a.conf', MERGED, { confidence: 'medium', assumptions: [{ what: 'merged alpha', why: 'both sides changed it', risk: 'low' }], verify: ['open a.conf'], evidence: [{ tool: 'git log -S', args: 'alpha', finding: 'the task changes it last' }] })
      : answers.needsHuman('a.conf', ['Which alpha wins?'])), ['--ai-decide', '--accept-ai-decisions']);
    assert.equal(code, 0, out);
    const second = readJson(path.join(dir, 'request-2.json'));
    assert.deepEqual([second.kind, second.mode], ['decide', 'decisive']);
    assert.match(second.prompt, /## DELEGATED_DECISION/);
    assert.equal(fx.git('show', 'release/PB-1-x:a.conf') + '\n', MERGED);
    assert.match(out, /RESOLVED-BY-AI \(decided\)/);
    assert.match(out, /assumption: merged alpha/);
  } finally {
    fx.cleanup();
  }
});

test('nothing is pushed without --push; with a dry run nothing is either', async () => {
  const fx = fixture();
  try {
    const { code, out } = await hostRun(fx, () => answers.resolved('a.conf', MERGED), [], { release: { autoCreateMR: true } });
    assert.equal(code, 0, out);
    assert.match(out, /Host mode: nothing is pushed and no merge request is opened unless you pass --push/);
    assert.match(out, /host mode \(no --push\): would push release\/PB-1-x and open MR to staging/);
    assert.deepEqual(fx.remoteBranches().filter(name => name.startsWith('release/')), []);
  } finally {
    fx.cleanup();
  }
});

test('timeout: no answer within --host-wait stops with exit code 75, the repository is clean and the state is written', async () => {
  const fx = fixture();
  try {
    const { code, out, dir } = await hostRun(fx, null, ['--host-wait', '1']);
    assert.equal(code, 75, out);
    assert.match(out, /no answer to request 1 within 1 s/);
    assert.ok(fs.existsSync(path.join(dir, 'request-1.json')));
    const state = readJson(path.join(dir, 'state.json'));
    assert.deepEqual([state.waitingFor, state.request], ['response-1.json', 1]);
    assert.equal(fx.git('rev-parse', '--abbrev-ref', 'HEAD'), 'staging');
    assert.equal(fx.git('status', '--porcelain'), '');
    assert.deepEqual(localReleases(fx), []);
    assert.deepEqual(fx.remoteBranches().filter(name => name.startsWith('release/')), []);
  } finally {
    fx.cleanup();
  }
});

test('an answered request is reused when the same run directory is used again (the base of --resume)', async () => {
  const fx = fixture();
  try {
    const first = await hostRun(fx, () => answers.resolved('a.conf', MERGED));
    assert.equal(first.code, 0, first.out);
    fx.git('branch', '-D', 'release/PB-1-x');
    // nobody answers this time: the old response is enough
    const second = await hostRun(fx, null, ['--host-wait', '5']);
    assert.equal(second.code, 0, second.out);
    assert.match(second.out, /request 1 \(a\.conf\) was answered before: reusing response-1\.json/);
    assert.equal(fx.git('show', 'release/PB-1-x:a.conf') + '\n', MERGED);
  } finally {
    fx.cleanup();
  }
});

// ---- the channel itself, in process ----
test('channel: a request is written atomically, the answer is read once complete, and a changed prompt is asked again', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcp-host-unit-'));
  try {
    const channel = createHostChannel({ runDir: dir, runId: 'r1', waitSeconds: 10, pollMs: 20 });
    channel.setContext({ releaseBranch: 'release/x', baseRef: 'origin/staging', sourceRef: 'origin/f', sourceTip: 'abc' });
    const agent = startAgent(dir, (request) => answers.resolved(request.file, 'x\n'));
    const text = await channel.request('PROMPT ONE', { kind: 'resolve', file: 'f.txt', taskId: 'T-1', conflictType: 'content', input: { values: { oursContent: 'o', theirsContent: 't' }, checks: { orphan: { total: 0, orphans: [] } } } });
    assert.equal(JSON.parse(text).file, 'f.txt');
    const request = readJson(path.join(dir, 'request-1.json'));
    assert.deepEqual([request.input.oursContent, request.input.theirsContent, request.repo.releaseBranch, request.task], ['o', 't', 'release/x', 'T-1']);
    assert.ok(!fs.readdirSync(dir).some(name => name.includes('.tmp-')), 'no temporary file is left');
    assert.equal(channel.requests, 1);

    // a fresh channel over the same directory: the same prompt reuses the answer, a different one asks again
    const again = createHostChannel({ runDir: dir, runId: 'r1', waitSeconds: 10, pollMs: 20 });
    assert.equal(await again.request('PROMPT ONE', { file: 'f.txt' }), text);
    const different = createHostChannel({ runDir: dir, runId: 'r1', waitSeconds: 0, pollMs: 20 });
    agent.stop();
    await assert.rejects(different.request('ANOTHER PROMPT', { file: 'f.txt' }), (error) => error instanceof HostTimeoutError && error.code === 'HOST_TIMEOUT' && error.exitCode === 75);
    assert.equal(readJson(path.join(dir, 'request-1.json')).promptBody, 'ANOTHER PROMPT', 'the stale request was replaced');
    assert.ok(!fs.existsSync(path.join(dir, 'response-1.json')), 'and its old response removed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('answer shape: what the tool asks again for, and what it leaves to the acceptance rules', () => {
  assert.match(validateHostAnswer('nope'), /not valid JSON|not a JSON object/);
  assert.match(validateHostAnswer('{"status":"maybe","confidence":"high"}'), /unknown status/);
  assert.equal(validateHostAnswer(answers.needsHuman('a')), null);
  assert.match(validateHostAnswer(answers.raw({ file: undefined, action: 'write', content: 'x' })), /"file" must be the path/);
  assert.match(validateHostAnswer(answers.raw({ file: 'a', action: 'nope' })), /"action" must be one of write, drop, patch/);
  assert.match(validateHostAnswer(answers.raw({ file: 'a', action: 'write', content: '' })), /"content" must be the complete file/);
  assert.match(validateHostAnswer(answers.raw({ file: 'a', action: 'patch', content: undefined })), /"patches" must list one entry per conflict region/);
  assert.equal(validateHostAnswer(answers.resolved('a', 'x\n')), null);
  assert.equal(validateHostAnswer('```json\n' + answers.resolved('a', 'x\n') + '\n```'), null);
});

test('the report lists what was decided, with its assumptions and evidence, without naming the agent', () => {
  const report = { confidence: 'medium', assumptions: [{ what: 'w', why: 'y', risk: 'low' }], verify: ['v'], evidence: [{ tool: 'git log -S', args: 'x', finding: 'f' }] };
  const entry = { commit: 'ownership', message: 'files of PB-1', by: 'the invoking agent (claude-code)', files: [{ path: 'a.conf', action: 'write', decisive: true, report }] };
  // the description never says who or what decided
  assert.match(buildAiReportSection([entry]), /Some conflicts in this release were resolved automatically and must be reviewed by a person\./);
  assert.doesNotMatch(buildAiReportSection([entry]), /agent|claude/i);
  const decided = buildAiDecidedSection([entry]);
  assert.match(decided, /These files could not be settled mechanically/);
  assert.doesNotMatch(decided, /agent|claude/i);
  assert.match(decided, /assumption: w — y \(risk: low\)/);
  assert.match(decided, /evidence: git log -S x — f/);
  assert.equal(buildAiReportSection([{ ...entry, by: undefined }]), buildAiReportSection([entry]), 'the same text whoever decided');
});

test('channel: a retry response left by an earlier run is never taken for the answer to a new retry request', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcp-host-stale-'));
  try {
    const stale = answers.resolved('f.txt', 'STALE\n');
    fs.writeFileSync(path.join(dir, 'response-1.retry-1.json'), stale);
    const channel = createHostChannel({ runDir: dir, waitSeconds: 10, pollMs: 20 });
    const agent = startAgent(dir, (request, name) => {
      if (name === 'request-1.json') return 'not json at all';
      return fs.existsSync(request.responseFile) ? null : answers.resolved('f.txt', 'FRESH\n');
    });
    const text = await channel.request('PROMPT', { file: 'f.txt' });
    agent.stop();
    assert.equal(JSON.parse(text).content, 'FRESH\n', 'the old response was removed when the retry was asked');
    assert.deepEqual(agent.seen.map(item => item.name), ['request-1.json', 'request-1.retry-1.json'], 'the agent really was asked');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('channel: an answer pre-seeded in a directory the tool did not make is not trusted, and one it made is', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcp-host-seed-'));
  try {
    const prompt = 'THE PROMPT';
    const seed = () => {
      fs.writeFileSync(path.join(dir, 'request-1.json'), JSON.stringify({ schema: REQUEST_ID, id: 1, promptBody: prompt }));
      fs.writeFileSync(path.join(dir, 'response-1.json'), answers.resolved('f.txt', 'SEEDED\n'));
    };
    seed();
    const distrusting = createHostChannel({ runDir: dir, waitSeconds: 0, pollMs: 10, allowReuse: false });
    await assert.rejects(distrusting.request(prompt, { file: 'f.txt' }), HostTimeoutError);
    assert.ok(!fs.existsSync(path.join(dir, 'response-1.json')), 'the seeded answer was discarded');
    seed();
    const trusting = createHostChannel({ runDir: dir, waitSeconds: 0, pollMs: 10, allowReuse: true });
    assert.equal(JSON.parse(await trusting.request(prompt, { file: 'f.txt' })).content, 'SEEDED\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a run directory that already exists must be a private directory of the user', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rcp-host-perm-'));
  try {
    const open = path.join(base, 'open');
    fs.mkdirSync(open);
    fs.chmodSync(open, 0o777);
    assert.throws(() => resolveRunDir({ hostDir: open }), /is writable by group or others \(mode 777\)/);
    const group = path.join(base, 'group');
    fs.mkdirSync(group);
    fs.chmodSync(group, 0o770);
    assert.throws(() => resolveRunDir({ hostDir: group }), /writable by group or others/);
    const private_ = path.join(base, 'private');
    fs.mkdirSync(private_);
    fs.chmodSync(private_, 0o700);
    assert.equal(resolveRunDir({ hostDir: private_ }).runDir, private_);
    const asFile = path.join(base, 'file');
    fs.writeFileSync(asFile, 'x');
    assert.throws(() => resolveRunDir({ hostDir: asFile }), /is not a directory/);
    const fresh = resolveRunDir({ hostDir: path.join(base, 'fresh') }).runDir;
    assert.equal(fs.statSync(fresh).mode & 0o777, 0o700, 'a new one is created private');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('answers left in a run directory are reused only when the tool wrote its run.json there', async () => {
  const fx = fixture();
  try {
    const first = await hostRun(fx, () => answers.resolved('a.conf', MERGED));
    assert.equal(first.code, 0, first.out);
    fx.git('branch', '-D', 'release/PB-1-x');
    fs.rmSync(path.join(first.dir, 'run.json'));
    const second = await hostRun(fx, null, ['--host-wait', '1']);
    assert.equal(second.code, 75, 'nobody answered and the old response was not trusted');
    assert.doesNotMatch(second.out, /was answered before/);
  } finally {
    fx.cleanup();
  }
});

test('a big file is no obstacle in host mode: the agent reads it from the request and answers with a hunk patch', async () => {
  const filler = Array.from({ length: 4000 }, (_, index) => `filler line number ${index} with some padding text to make it long`);
  const file = (value) => [...filler.slice(0, 100), `section=${value}`, ...filler.slice(100)].join('\n') + '\n';
  const fx = createFixture();
  try {
    fx.git('checkout', '-q', 'staging');
    fx.commit('base', { 'big.conf': file('base') });
    fx.git('push', '-q', 'origin', 'staging');
    fx.branch('feature/PB-1-x');
    fx.commit('[PB-1] section for the task', { 'big.conf': file('task') });
    fx.push('feature/PB-1-x');
    fx.git('checkout', '-q', 'staging');
    fx.commit('staging moves the section', { 'big.conf': file('staging') });
    fx.git('push', '-q', 'origin', 'staging');
    assert.ok(file('base').length > 150 * 1024, 'the file is bigger than a provider-sized limit');

    const { code, out, seen } = await hostRun(fx, () => answers.raw({ status: 'resolved', file: 'big.conf', action: 'patch', content: undefined, confidence: 'high', patches: [{ hunkIndex: 1, decision: 'merged', replacement: 'section=staging+task', reason: 'both sides changed the section' }] }));
    assert.equal(code, 0, out);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].request.limits.answerMode, 'patch');
    assert.ok(seen[0].request.limits.maxFileBytes > file('base').length);
    assert.match(fx.git('show', localReleases(fx)[0] + ':big.conf'), /section=staging\+task/);
  } finally {
    fx.cleanup();
  }
});
