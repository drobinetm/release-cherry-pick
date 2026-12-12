'use strict';

// Non-interactive operation: --answers, --yes, --plan and --json. A scripted agent drives the whole release without a TTY.

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, runRelease, runReleaseAsync, startAgent } = require('./helpers/git-fixture');
const answersHelper = require('./helpers/model-answers');
const { install, setTask, AnswerRequiredError } = require('../src/utils/answers');
const events = require('../src/utils/events');
const { PLAN_SCHEMA, EVENT_NAMES } = require('../src/ai/host-schemas');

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
const writeAnswers = (fx, answers) => {
  const file = path.join(fx.root, 'answers.json');
  fs.writeFileSync(file, JSON.stringify(answers));
  return file;
};
const ndjson = (text) => text.split('\n').filter(Boolean).map(line => JSON.parse(line));
// Everything a --plan must leave alone: refs, HEAD, the index, the working tree and the remote
const snapshot = (fx) => JSON.stringify({
  refs: fx.git('for-each-ref', '--format=%(refname) %(objectname)'),
  head: fx.git('rev-parse', 'HEAD'),
  branch: fx.git('rev-parse', '--abbrev-ref', 'HEAD'),
  status: fx.git('status', '--porcelain', '--untracked-files=all'),
  stash: fx.git('stash', 'list'),
  worktrees: fx.git('worktree', 'list'),
  files: fs.readdirSync(fx.work).sort(),
  remote: fx.git('ls-remote', 'origin')
});

// ---- the prompt wrapper, without a repository ----
function fakeInquirer() {
  return { prompt: async () => { throw new Error('the real prompt must not run'); } };
}
const confirm = (name, extra = {}) => ({ type: 'confirm', name, message: `${name}?`, default: false, ...extra });
const list = (name, choices, extra = {}) => ({ type: 'list', name, message: `${name}?`, choices, ...extra });

test('answers: each type is checked against its prompt, "name@TASK" wins over "name", and wrong answers are errors', async () => {
  const inquirer = fakeInquirer();
  const handle = install({ inquirer, answers: { ok: true, mode: 'b', pick: ['x', 'z'], 'ok@PB-2': false, label: 'hello', loud: 'yes' } });
  const ask = (questions) => inquirer.prompt(questions);
  setTask('PB-1');
  assert.deepEqual(await ask([confirm('ok'), list('mode', [{ name: 'A', value: 'a' }, { name: 'B', value: 'b' }]), { type: 'checkbox', name: 'pick', message: 'p', choices: ['x', 'y', 'z'] }, { type: 'input', name: 'label', message: 'l' }, confirm('loud')]), { ok: true, mode: 'b', pick: ['x', 'z'], label: 'hello', loud: true });
  setTask('PB-2');
  assert.deepEqual(await ask([confirm('ok')]), { ok: false }, 'the per-task answer wins');
  setTask(null);
  const bad = fakeInquirer();
  install({ inquirer: bad, answers: { mode: 'zzz', flag: 'maybe', pick: 'x', label: 5 } });
  await assert.rejects(bad.prompt([list('mode', ['a', 'b'])]), /The answer for "mode" is not valid: expected one of "a", "b"/);
  await assert.rejects(bad.prompt([confirm('flag')]), /expected true or false/);
  await assert.rejects(bad.prompt([{ type: 'checkbox', name: 'pick', message: 'p', choices: ['x'] }]), /expected an array/);
  await assert.rejects(bad.prompt([{ type: 'input', name: 'label', message: 'l' }]), /expected a string/);
  handle.restore();
});

test('answers: a prompt without an answer stops the run with what to add; --yes takes defaults; --plan records them; harmless ones have fallbacks', async () => {
  const inquirer = fakeInquirer();
  install({ inquirer, answers: {} });
  setTask('PB-7');
  const error = await inquirer.prompt([confirm('acceptOwnership', { default: true, message: 'Release these files?' })]).catch(e => e);
  assert.ok(error instanceof AnswerRequiredError);
  assert.equal(error.exitCode, 3);
  assert.deepEqual(error.template, { 'acceptOwnership@PB-7': true });
  assert.match(error.message, /"acceptOwnership" \(task PB-7\) — Release these files\?.*\{"acceptOwnership@PB-7":true\}/);
  assert.deepEqual([error.prompt.name, error.prompt.type, error.prompt.default], ['acceptOwnership', 'confirm', true]);

  const yes = fakeInquirer();
  install({ inquirer: yes, yes: true });
  assert.deepEqual(await yes.prompt([confirm('a', { default: true }), list('b', [{ name: 'One', value: 1 }, { name: 'Two', value: 2 }], { default: 2 }), list('c', ['p', 'q']), { type: 'checkbox', name: 'd', message: 'd', choices: [{ name: 'x', value: 'x', checked: true }, { name: 'y', value: 'y' }] }, { type: 'input', name: 'e', message: 'e', default: 'dflt' }, confirm('f')]), { a: true, b: 2, c: 'p', d: ['x'], e: 'dflt', f: false });

  const plan = fakeInquirer();
  const handle = install({ inquirer: plan, record: true });
  setTask('PB-9');
  await plan.prompt([confirm('acceptOwnership', { default: true }), list('existingRelease', [{ name: 'Stop', value: 'abort' }, { name: 'Go', value: 'continue' }])]);
  assert.deepEqual(handle.recorded.map(item => [item.key, item.default, item.choices.length]), [['acceptOwnership@PB-9', true, 0], ['existingRelease@PB-9', 'abort', 2]]);

  const fb = fakeInquirer();
  install({ inquirer: fb, answers: {}, fallbacks: { saveReport: false } });
  assert.deepEqual(await fb.prompt([confirm('saveReport', { default: true })]), { saveReport: false });
  setTask(null);
});

test('answers: "when" is respected and the filter of a prompt runs on the answer', async () => {
  const inquirer = fakeInquirer();
  install({ inquirer, answers: { first: 'x', second: 'never read', third: ' trimmed ' } });
  const result = await inquirer.prompt([{ type: 'input', name: 'first', message: 'f' }, { type: 'input', name: 'second', message: 's', when: (answers) => answers.first === 'no' }, { type: 'input', name: 'third', message: 't', filter: (value) => value.trim() }]);
  assert.deepEqual(result, { first: 'x', third: 'trimmed' });
});

test('events: NDJSON on stdout only when enabled, human output redirected to stderr, and restored afterwards', () => {
  const lines = [];
  const realWrite = process.stdout.write;
  const errWrites = [];
  const realErrWrite = process.stderr.write;
  process.stdout.write = (chunk) => { lines.push(String(chunk)); return true; };
  process.stderr.write = (chunk) => { errWrites.push(String(chunk)); return true; };
  try {
    events.emit({ event: 'plan' });
    assert.equal(lines.length, 0, 'disabled: nothing is written');
    events.enable();
    events.emit({ event: 'error', message: 'boom' });
    console.log('for people');
    events.disable();
    console.log('plain again');
  } finally {
    process.stdout.write = realWrite;
    process.stderr.write = realErrWrite;
  }
  const written = lines.join('');
  assert.match(written, /^\{"ts":"[^"]+","event":"error","message":"boom"\}\n/);
  assert.match(written, /plain again/);
  assert.doesNotMatch(written, /for people/);
  assert.ok(errWrites.join('').includes('for people'));
  assert.ok(EVENT_NAMES.includes('needs_decision'));
});

// ---- the whole release, without a TTY ----
test('--answers drives a release without any prompt; the answers of a plan template work as they are', () => {
  const fx = fixture();
  try {
    const answersFile = writeAnswers(fx, { 'acceptOwnership@PB-1': true });
    const { code, out } = runRelease(fx, ['-b', 'PB-1', '--ai-resolve', '--answers', answersFile], {}, { files: true, ai: { responses: [answersHelper.resolved('a.conf', MERGED)] } });
    assert.equal(code, 0, out);
    assert.equal(fx.git('show', 'release/PB-1-x:a.conf') + '\n', MERGED);
    assert.doesNotMatch(out, /\[auto-answer\] Release these/, 'the harness did not answer: the answers file did');
  } finally {
    fx.cleanup();
  }
});

test('a prompt without an answer exits with code 3 and says what to add, as a needs_decision event with --json', () => {
  const fx = fixture();
  try {
    const empty = writeAnswers(fx, {});
    const plain = runRelease(fx, ['-b', 'PB-1', '--ai-resolve', '--answers', empty], {}, { files: true, ai: { responses: [] } });
    assert.equal(plain.code, 3, plain.out);
    assert.match(plain.out, /a decision is needed and no answer was given: "acceptOwnership" \(task PB-1\)/);
    assert.match(plain.out, /\{"acceptOwnership@PB-1":true\}/);
    assert.deepEqual(fx.localBranches().filter(name => name.startsWith('release/')), [], 'nothing was created');

    const json = runRelease(fx, ['-b', 'PB-1', '--ai-resolve', '--json', '--answers', empty], {}, { files: true, ai: { responses: [] } });
    assert.equal(json.code, 3);
    const found = ndjson(json.stdout);
    assert.deepEqual(found.map(event => event.event), ['needs_decision', 'error']);
    assert.deepEqual(found[0].template, { 'acceptOwnership@PB-1': true });
    assert.equal(found[0].prompt.name, 'acceptOwnership');
    assert.equal(found[1].exitCode, 3);
    assert.match(json.stderr, /Processing PB-1/, 'the human output went to stderr');
  } finally {
    fx.cleanup();
  }
});

test('--yes is refused without --dry-run or --accept-defaults, and a wrong answer is an error', () => {
  const fx = fixture();
  try {
    const refused = runRelease(fx, ['-b', 'PB-1', '--yes'], {}, { files: true });
    assert.equal(refused.code, 1);
    assert.match(refused.out, /--yes needs --dry-run or --accept-defaults/);
    const accepted = runRelease(fx, ['-b', 'PB-1', '--yes', '--accept-defaults', '--ai-resolve'], {}, { files: true, ai: { responses: [answersHelper.resolved('a.conf', MERGED)] } });
    assert.equal(accepted.code, 0, accepted.out);
    assert.equal(fx.git('show', 'release/PB-1-x:a.conf') + '\n', MERGED);
    const wrong = runRelease(fx, ['-b', 'PB-1', '--answers', writeAnswers(fx, { 'acceptOwnership@PB-1': 'maybe' })], {}, { files: true });
    assert.equal(wrong.code, 1);
    assert.match(wrong.out, /The answer for "acceptOwnership@PB-1" is not valid: expected true or false/);
    const broken = runRelease(fx, ['-b', 'PB-1', '--answers', path.join(fx.root, 'nope.json')], {}, { files: true });
    assert.match(broken.out, /--answers .*nope\.json cannot be read as JSON/);
  } finally {
    fx.cleanup();
  }
});

test('--plan creates nothing: the git state, the working tree and the remote are unchanged, and the plan says what would happen', () => {
  const fx = fixture();
  try {
    const before = snapshot(fx);
    const { code, out, stdout } = runRelease(fx, ['-b', 'PB-1,PB-404', '--plan'], {}, { files: true });
    assert.equal(code, 0, out);
    assert.equal(snapshot(fx), before, 'nothing was created');
    assert.match(out, /Release plan \(nothing was created\): 2 task\(s\), strategy files, AI none/);
    assert.match(out, /expected to conflict \(1\):\n\s+a\.conf — changed on both sides/);
    assert.doesNotMatch(out, /Release Summary|Save release summary|Release process completed/);

    const plan = JSON.parse(stdout.slice(stdout.indexOf('--- plan (JSON) ---') + '--- plan (JSON) ---'.length));
    assert.equal(plan.schema, PLAN_SCHEMA.$id);
    assert.deepEqual([plan.strategy, plan.ai.mode], ['files', 'none']);
    const [ready, missing] = plan.tasks;
    assert.deepEqual([ready.task, ready.status, ready.releaseBranch, ready.sourceRef, ready.baseBranch], ['PB-1', 'ready', 'release/PB-1-x', 'feature/PB-1-x', 'origin/staging']);
    assert.equal(ready.commits.length, 1);
    assert.deepEqual(ready.ownership.shared.items.map(item => [item.file, item.hunks]), [['a.conf', 1]]);
    assert.equal(ready.ownership.owned.total, 0);
    assert.deepEqual(ready.expectedConflicts.map(item => item.file), ['a.conf']);
    assert.deepEqual(ready.checks.parity, 'after-apply');
    assert.deepEqual([missing.task, missing.status], ['PB-404', 'no-branch']);
    // the questions a real run asks, with the keys to use and their defaults
    const keys = plan.questions.map(question => question.key);
    assert.ok(keys.includes('acceptOwnership@PB-1'));
    assert.deepEqual(plan.answersTemplate['acceptOwnership@PB-1'], true);
    assert.ok(plan.questions.every(question => question.key && question.type && 'default' in question));

    // the template is a valid answers file for the real run
    const real = runRelease(fx, ['-b', 'PB-1', '--ai-resolve', '--answers', writeAnswers(fx, plan.answersTemplate)], {}, { files: true, ai: { responses: [answersHelper.resolved('a.conf', MERGED)] } });
    assert.equal(real.code, 0, real.out);
    assert.equal(fx.git('show', 'release/PB-1-x:a.conf') + '\n', MERGED);
  } finally {
    fx.cleanup();
  }
});

test('--plan --json prints one plan event on stdout and the human summary on stderr; host mode creates no run directory', () => {
  const fx = fixture();
  try {
    const hostDir = path.join(fx.root, 'host');
    const before = snapshot(fx);
    const { code, stdout, stderr } = runRelease(fx, ['-b', 'PB-1', '--plan', '--json', '--ai-mode', 'host', '--host-dir', hostDir], {}, { files: true });
    assert.equal(code, 0, stderr);
    assert.equal(snapshot(fx), before);
    assert.ok(!fs.existsSync(hostDir), 'no run directory in a plan');
    const found = ndjson(stdout);
    assert.deepEqual(found.map(event => event.event), ['plan']);
    assert.equal(found[0].plan.ai.mode, 'host');
    assert.match(stderr, /Release plan \(nothing was created\)/);
    assert.doesNotMatch(stdout, /Release plan/);
  } finally {
    fx.cleanup();
  }
});

test('--plan with the commit-by-commit strategy reports the closure instead of the ownership', () => {
  const fx = fixture();
  try {
    const { code, out, stdout } = runRelease(fx, ['-b', 'PB-1', '--plan', '--by-commits'], {}, {});
    assert.equal(code, 0, out);
    const plan = JSON.parse(stdout.slice(stdout.indexOf('--- plan (JSON) ---') + '--- plan (JSON) ---'.length));
    assert.equal(plan.strategy, 'commits');
    assert.equal(plan.tasks[0].ownership, null);
    assert.ok(plan.tasks[0].closure === null || typeof plan.tasks[0].closure.selected === 'number');
  } finally {
    fx.cleanup();
  }
});

test('NDJSON events of a host run, in order: request, check_failed and the retry request for a malformed answer, resolved, summary', async () => {
  const fx = fixture();
  try {
    const dir = path.join(fx.root, 'host');
    const answersFile = writeAnswers(fx, { 'acceptOwnership@PB-1': true });
    const run = runReleaseAsync(fx, ['-b', 'PB-1', '--ai-mode', 'host', '--host-dir', dir, '--host-wait', '20', '--json', '--answers', answersFile], {}, { files: true });
    const agent = startAgent(dir, (request, name) => (name === 'request-1.json' ? 'not json at all' : answersHelper.resolved('a.conf', MERGED)));
    const { code, stdout, stderr } = await run.done;
    agent.stop();
    assert.equal(code, 0, stderr);
    const found = ndjson(stdout);
    const names = found.map(event => event.event);
    assert.deepEqual(names, ['request', 'check_failed', 'request', 'resolved', 'resolved', 'summary']);
    assert.deepEqual([found[0].request, found[0].kind], [1, 'resolve']);
    assert.equal(found[0].requestFile, path.join(dir, 'request-1.json'));
    assert.deepEqual([found[1].check, found[1].retry], ['answer shape', 1]);
    assert.deepEqual([found[2].kind, found[2].retry], ['retry', 1]);
    assert.equal(found[3].usable, true);
    assert.deepEqual([found[4].file, found[4].source], ['a.conf', 'ai']);
    assert.equal(found[5].counts.aiResolved, 1);
    assert.equal(found[5].results[0].task, 'PB-1');
    assert.ok(found.every(event => typeof event.ts === 'string' && EVENT_NAMES.includes(event.event)));
    assert.doesNotMatch(stdout, /Processing PB-1/, 'stdout is machine readable only');
  } finally {
    fx.cleanup();
  }
});

test('a deterministic check that rejects the agent answer is a check_failed event', async () => {
  const fx = fixture();
  try {
    const dir = path.join(fx.root, 'host');
    const run = runReleaseAsync(fx, ['-b', 'PB-1', '--ai-mode', 'host', '--host-dir', dir, '--host-wait', '20', '--json', '--no-ai-decide', '--answers', writeAnswers(fx, { 'acceptOwnership@PB-1': true })], {}, { files: true });
    const agent = startAgent(dir, () => answersHelper.resolved('a.conf', '<<<<<<< x\nalpha=1\n=======\nalpha=2\n>>>>>>> y\n'));
    const { stdout } = await run.done;
    agent.stop();
    const failed = ndjson(stdout).filter(event => event.event === 'check_failed');
    assert.equal(failed.length, 1);
    assert.deepEqual([failed[0].check, failed[0].file], ['acceptance rules', 'a.conf']);
    assert.match(failed[0].message, /conflict markers/);
  } finally {
    fx.cleanup();
  }
});

test('the plan schema matches what --plan prints (required keys, question shape)', () => {
  assert.deepEqual(PLAN_SCHEMA.required, ['schema', 'generatedAt', 'strategy', 'ai', 'tasks', 'questions', 'answersTemplate']);
  assert.deepEqual(Object.keys(PLAN_SCHEMA.properties.questions.items.properties).sort(), ['choices', 'default', 'key', 'message', 'name', 'task', 'type']);
});

// two independent tasks that need no AI: the first one finishes, the second has no answer
function twoTaskFixture() {
  const fx = createFixture();
  fx.git('checkout', '-q', 'staging');
  for (const id of ['PB-1', 'PB-2']) {
    fx.branch(`feature/${id}-x`);
    fx.commit(`[${id}] add ${id}`, { [`${id}.txt`]: `${id}\n` });
    fx.push(`feature/${id}-x`);
    fx.git('checkout', '-q', 'staging');
  }
  return fx;
}

test('a run that has to stop for a missing answer still reports the tasks it had finished', () => {
  const fx = twoTaskFixture();
  try {
    const answersFile = writeAnswers(fx, { 'acceptOwnership@PB-1': true });
    const plain = runRelease(fx, ['-b', 'PB-1,PB-2', '--answers', answersFile], {}, { files: true });
    assert.equal(plain.code, 3, plain.out);
    assert.match(plain.out, /"acceptOwnership" \(task PB-2\)/);
    assert.match(plain.out, /Release Summary/);
    assert.match(plain.out, /\[PB-1\] release\/PB-1-x — PROCEDE/);
    assert.deepEqual(fx.localBranches().filter(name => name.startsWith('release/')), ['release/PB-1-x'], 'what finished stays');

    fx.git('branch', '-D', 'release/PB-1-x');
    const json = runRelease(fx, ['-b', 'PB-1,PB-2', '--json', '--answers', answersFile], {}, { files: true });
    assert.equal(json.code, 3);
    const found = ndjson(json.stdout);
    assert.deepEqual(found.map(event => event.event), ['needs_decision', 'summary', 'error']);
    assert.equal(found[1].results[0].task, 'PB-1');
    assert.equal(found[1].counts.procede, 1);
  } finally {
    fx.cleanup();
  }
});

test('--json says it needs answers: in the help and in the error of the first unanswered prompt', () => {
  const fx = fixture();
  try {
    const help = require('node:child_process').spawnSync(process.execPath, [path.join(__dirname, '..', 'src', 'index.js'), 'release', '--help'], { encoding: 'utf8' }).stdout;
    assert.match(help.replace(/\s+/g, ' '), /Non-interactive: every prompt needs an answer \(--answers\), or --yes with --dry-run\/--accept-defaults/);
    const run = runRelease(fx, ['-b', 'PB-1', '--json'], {}, { files: true });
    assert.equal(run.code, 3);
    assert.match(run.stderr, /Add it to the answers file/);
  } finally {
    fx.cleanup();
  }
});
