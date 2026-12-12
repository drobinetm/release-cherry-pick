'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const { simpleGit } = require('simple-git');
const { createFixture } = require('./helpers/git-fixture');
const { loadFixtures, scoreAnswer, runBench, formatReport, MODES } = require('../src/ai/bench');
const answers = require('./helpers/model-answers');

const OURS = "<?php\nclass Roles\n{\n    const ADMIN = 'admin';\n}\n";
const GOOD = "<?php\nclass Roles\n{\n    const ADMIN = 'admin';\n    const EXECUTIVE_ACCOUNT = 'x';\n}\n";
const fixtureOf = (extra = {}) => ({ name: 'f', prompt: 'PROMPT FILE: a.php', file: 'a.php', ours: OURS, repo: null, sourceRef: null, stagingBranch: 'staging', expect: { status: 'resolved', must_contain: ['EXECUTIVE_ACCOUNT'], must_not_contain: ['TIMEZONE'], files: ['a.php'] }, ...extra });

test('scoring: status, must_contain, must_not_contain, files and the acceptance rules', () => {
  const score = (text, fixture = fixtureOf()) => scoreAnswer(text, fixture);
  assert.deepEqual(score(answers.resolved('a.php', GOOD)), { pass: true, reasons: [], status: 'resolved' });
  assert.match(score(answers.resolved('a.php', OURS)).reasons[0], /must contain "EXECUTIVE_ACCOUNT"/);
  assert.match(score(answers.resolved('a.php', GOOD + '// TIMEZONE\n')).reasons[0], /must not contain "TIMEZONE"/);
  assert.match(score(answers.needsHuman('a.php')).reasons[0], /status needs_human, expected resolved/);
  assert.match(score(answers.resolved('b.php', GOOD)).reasons.join(), /not for a\.php|status needs_human/);
  assert.match(score(answers.resolved('a.php', GOOD, { confidence: 'medium' })).reasons[0], /rejected by the acceptance rules/);
  assert.match(score('not json').reasons[0], /^invalid answer:/);
  assert.equal(score(answers.needsHuman('a.php'), fixtureOf({ expect: { status: 'needs_human' } })).pass, true);
  assert.equal(score(answers.resolved('a.php', GOOD), fixtureOf({ expect: { status: 'resolved', files: ['other.php'] } })).pass, false);
});

test('a patch answer is scored against the conflicted version of the fixture', () => {
  const marked = 'a\n<<<<<<< release\nours1\n=======\ntask1\n>>>>>>> task\nb\n';
  const patch = answers.raw({ file: 'a.php', action: 'patch', patches: [{ hunkIndex: 1, decision: 'merged', replacement: 'both1', reason: 'r' }], content: undefined });
  const fixture = fixtureOf({ ours: 'a\nours1\nb\n', marked, expect: { status: 'resolved', must_contain: ['both1'] } });
  assert.deepEqual(scoreAnswer(patch, fixture), { pass: true, reasons: [], status: 'resolved' });
  assert.equal(scoreAnswer(patch, { ...fixture, marked: null }).pass, false, 'without the conflicted version it cannot be applied');
});

test('fixtures load from an external directory: a saved prompt or rendered values; JSON without expect is ignored', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcp-bench-'));
  try {
    fs.writeFileSync(path.join(dir, 'prompt-1.txt'), 'SAVED PROMPT\nFILE: app/X.php\n');
    fs.writeFileSync(path.join(dir, 'prompt-1.json'), JSON.stringify({ prompt: 'prompt-1.txt', expect: { status: 'resolved' } }));
    fs.writeFileSync(path.join(dir, 'other.json'), JSON.stringify({ unrelated: true }));
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'ignored');
    const [only, ...rest] = loadFixtures(dir);
    assert.equal(rest.length, 0);
    assert.deepEqual([only.name, only.file, only.prompt.startsWith('SAVED PROMPT')], ['prompt-1', 'app/X.php', true]);
    fs.writeFileSync(path.join(dir, 'broken.json'), '{nope');
    assert.throws(() => loadFixtures(dir), /broken\.json: not valid JSON/);
    fs.rmSync(path.join(dir, 'broken.json'));
    fs.writeFileSync(path.join(dir, 'nofile.json'), JSON.stringify({ prompt: 'prompt-1.txt', expect: {} }));
    fs.writeFileSync(path.join(dir, 'prompt-1.txt'), 'no file line here');
    assert.throws(() => loadFixtures(dir), /no "file" and no FILE: line/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the committed synthetic fixtures render the validated prompt and score a good answer', () => {
  const fixtures = loadFixtures(path.join(__dirname, '..', 'scripts', 'bench-fixtures'));
  assert.deepEqual(fixtures.map(item => item.name), ['roles-constant', 'superseded-label']);
  for (const fixture of fixtures) {
    assert.match(fixture.prompt, /^You are a senior release engineer resolving ONE git cherry-pick conflict/);
    assert.match(fixture.prompt, new RegExp('FILE: ' + fixture.file.replace(/[.*+?^$()|[\]\\/]/g, '\\$&')));
    assert.ok(Buffer.byteLength(JSON.stringify(fixture), 'utf8') < 20000, 'small and synthetic');
  }
  const roles = fixtures[0];
  assert.equal(scoreAnswer(answers.resolved(roles.file, roles.ours.replace("const SUPERVISOR = 'supervisor';", "const SUPERVISOR = 'supervisor';\n    const EXECUTIVE_ACCOUNT = 'executive_account';")), roles).pass, true);
  assert.equal(scoreAnswer(answers.resolved(roles.file, roles.ours), roles).pass, false);
});

test('the run: per mode and repetition, with pass rate, time, estimated tokens and tool calls; modes without a repo are skipped', async () => {
  const fx = createFixture();
  try {
    fx.git('checkout', '-q', 'staging');
    fx.commit('base', { 'a.php': OURS });
    fx.git('push', '-q', 'origin', 'staging');
    fx.branch('feature/x');
    fx.commit('[PB-1] role', { 'a.php': GOOD });
    fx.push('feature/x');
    fx.git('checkout', '-q', 'staging');

    const withRepo = fixtureOf({ name: 'with-repo', repo: fx.work, sourceRef: 'origin/feature/x' });
    const without = fixtureOf({ name: 'prompt-only' });
    const good = answers.resolved('a.php', GOOD);
    const bad = answers.resolved('a.php', OURS);
    // prefetch: 2 runs per fixture, the first good and the second bad; protocol: a tool call, then good
    const prefetchReplies = [good, bad, good, bad];
    const protocolReplies = ['{"tool":"git_log","args":{"symbol":"EXECUTIVE_ACCOUNT"}}', good];
    const prompts = [];
    const complete = async (prompt) => {
      prompts.push(prompt);
      return prompt.includes('## TOOLS (read-only investigation)') ? protocolReplies[prompts.filter(item => item.includes('## TOOLS')).length - 1] : prefetchReplies.shift();
    };
    const nativeSteps = [{ kind: 'tools', calls: [{ id: 'c', name: 'file_exists', args: { ref: 'source', path: 'a.php' } }] }, { kind: 'final', text: good }];
    const rows = [];
    const result = await runBench({
      fixtures: [withRepo, without], modes: MODES, repetitions: 2, capabilities: { toolCalling: true, contextWindow: 128000, maxOutput: 16000 }, complete,
      createSession: () => { let i = 0; return { async start() { return nativeSteps[i++]; }, async submit() { return nativeSteps[i++]; } }; },
      createGitFor: (repo) => simpleGit(repo), onRow: row => rows.push(row)
    });

    const byMode = Object.fromEntries(result.summary.map(item => [item.mode, item]));
    assert.equal(byMode.prefetch.runs, 4);
    assert.equal(byMode.prefetch.passRate, 50);
    assert.equal(byMode.protocol.runs, 2, 'only the fixture with a repo');
    assert.equal(byMode.native.runs, 2);
    assert.equal(byMode.native.passRate, 100);
    assert.equal(byMode.native.avgToolCalls, 1);
    assert.ok(byMode.prefetch.avgPromptTokens > 0 && byMode.prefetch.avgAnswerTokens > 0);
    assert.equal(rows.length, 8);
    assert.deepEqual(result.skipped.map(item => [item.fixture, item.mode]), [['prompt-only', 'protocol'], ['prompt-only', 'native']]);

    const report = formatReport(result, 'acme/model');
    assert.match(report, /Conflict benchmark: acme\/model/);
    assert.match(report, /prefetch\s+4\s+50%/);
    assert.match(report, /Failures:\n {2}with-repo \[prefetch #2\]: must contain "EXECUTIVE_ACCOUNT"/);
    assert.match(report, /skipped prompt-only \[protocol\]/);
    assert.match(report, /Tokens are estimates/);
  } finally {
    fx.cleanup();
  }
});

test('a provider failure is a failed run with its message, not a crash; native needs a session', async () => {
  const result = await runBench({ fixtures: [fixtureOf()], modes: ['prefetch', 'native'], repetitions: 1, capabilities: {}, complete: async () => { throw new Error('provider down'); }, createGitFor: () => null });
  assert.equal(result.rows[0].pass, false);
  assert.equal(result.rows[0].error, 'provider down');
  assert.match(result.rows[0].reasons[0], /error: provider down/);
  assert.equal(result.skipped.length, 1);
});

test('the script refuses to run without --fixtures and rejects unknown options and modes', () => {
  const script = path.join(__dirname, '..', 'scripts', 'conflict-bench.js');
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
  assert.match(run().stderr, /--fixtures <dir> is required/);
  assert.match(run('--fixtures', os.tmpdir(), '--wat').stderr, /Unknown argument --wat/);
  assert.match(run('--fixtures', os.tmpdir(), '--repetitions', '0').stderr, /--repetitions must be a positive integer/);
  assert.equal(run().status, 2);
});
