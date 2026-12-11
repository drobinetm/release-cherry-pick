'use strict';

// End-to-end: the file-ownership strategy through the real release flow, with the AI conflict resolution
// against a fake provider (no network). Fixtures D and E of the ownership work.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, runRelease } = require('./helpers/git-fixture');
const answers = require('./helpers/model-answers');

const FILLER = Array.from({ length: 8 }, (_, index) => `# filler ${index}`).join('\n');
const settings = (values) => values.map((value, index) => `section${index + 1}=${value}`).join(`\n${FILLER}\n`) + '\n';
const releaseBranches = (fx) => [...fx.localBranches(), ...fx.remoteBranches()].filter(name => name.startsWith('release/'));
// the harness answers every confirm with "no" unless told otherwise: accept the file list
const accept = { acceptOwnership: true };
const run = (fx, responses, args = []) => runRelease(fx, ['-b', 'PB-1', '--ai-resolve', ...args], accept, { files: true, ai: { responses } });

// (D) a shared file where only 2 of the 5 changed sections belong to the task
function sharedFixture() {
  const fx = createFixture();
  fx.git('checkout', '-q', 'staging');
  fx.commit('settings', { 'settings.conf': settings(['a', 'a', 'a', 'a', 'a']) });
  fx.git('push', '-q', 'origin', 'staging');
  fx.branch('feature/PB-1-x');
  fx.commit('other feature touches sections 1, 3 and 5', { 'settings.conf': settings(['other', 'a', 'other', 'a', 'other']) });
  fx.commit('[PB-1] sections 2 and 4', { 'settings.conf': settings(['other', 'task', 'other', 'task', 'other']) });
  fx.push('feature/PB-1-x');
  fx.git('checkout', '-q', 'staging');
  fx.commit('staging moves section 2', { 'settings.conf': settings(['a', 'staging', 'a', 'a', 'a']) });
  fx.git('push', '-q', 'origin', 'staging');
  return fx;
}

test('D: a conflict in a shared file reaches the AI with only the task\'s hunks and the ownership lists; the rest stays OURS', () => {
  const fx = sharedFixture();
  try {
    const merged = settings(['a', 'staging+task', 'a', 'task', 'a']);
    const { code, out, aiRequests } = run(fx, [answers.resolved('settings.conf', merged)]);
    assert.equal(code, 0, out);
    assert.match(out, /File ownership for PB-1: 0 owned file\(s\), 1 shared file\(s\) with only the task's 2 hunk/);
    assert.match(out, /RESOLVED-BY-AI/);
    assert.equal(fx.git('show', 'release/PB-1-x:settings.conf') + '\n', merged);
    assert.equal(fx.git('rev-list', '--count', 'staging..release/PB-1-x'), '1');

    assert.equal(aiRequests.length, 1);
    const prompt = aiRequests[0].messages[0].content;
    assert.match(prompt, /OWNERSHIP: a file in OWNED_FILES belongs entirely to the task/);
    assert.match(prompt, /SHARED_FILES[^\n]*\n\s*settings\.conf\n\s+- @@/);
    assert.match(prompt, /LEFT_OUT[^\n]*\n/);
    // THEIRS carries the task's section changes and none of the other feature's
    assert.ok(prompt.includes('section2=task') && prompt.includes('section4=task'));
    assert.ok(!prompt.includes('section1=other') && !prompt.includes('section3=other') && !prompt.includes('section5=other'));
  } finally {
    fx.cleanup();
  }
});

test('D: without authorization the conflict is not resolved by the tool: the task is CONFLICT and nothing is created', () => {
  const fx = sharedFixture();
  try {
    const { code, out, aiRequests } = runRelease(fx, ['-b', 'PB-1', '--no-ai-resolve'], accept, { files: true, ai: { responses: [] } });
    assert.equal(code, 0, out);
    assert.match(out, /CONFLICT/);
    assert.equal(aiRequests.length, 0);
    assert.deepEqual(releaseBranches(fx), []);
    assert.equal(fx.git('status', '--porcelain'), '');
  } finally {
    fx.cleanup();
  }
});

// (E) the task adds a file that staging also added, differently: nothing to merge line by line
function bothAddedFixture() {
  const fx = createFixture();
  fx.git('checkout', '-q', 'staging');
  fx.branch('feature/PB-1-x');
  fx.commit('[PB-1] new report', { 'report.conf': 'mode=task\nowner=task\n' });
  fx.push('feature/PB-1-x');
  fx.git('checkout', '-q', 'staging');
  fx.commit('staging adds its own report', { 'report.conf': 'mode=staging\nretention=30\n' });
  fx.git('push', '-q', 'origin', 'staging');
  return fx;
}

test('E: a file the task adds that the release branch also has with other content goes to the AI, and needs_human leaves it to a person', () => {
  const fx = bothAddedFixture();
  try {
    const question = 'report.conf exists on staging with retention=30; keep it or replace it with the task\'s version?';
    const { code, out, aiRequests } = run(fx, [answers.needsHuman('report.conf', [question])], ['--no-ai-decide']);
    assert.equal(code, 0, out);
    assert.match(out, /CONFLICT \(needs human\)/);
    assert.ok(out.includes(question));
    assert.deepEqual(releaseBranches(fx), []);
    assert.equal(aiRequests.length, 1);
    const prompt = aiRequests[0].messages[0].content;
    assert.match(prompt, /retention=30/);
    assert.match(prompt, /mode=task/);
    assert.equal(fx.git('status', '--porcelain'), '');
  } finally {
    fx.cleanup();
  }
});

// (F) add/add through the real flow: the prompt carries the add/add rule and the 2-way input
test('F: an add/add file reaches the AI with the add/add rule, the branch tip as THEIRS and the task delta', () => {
  const fx = createFixture();
  try {
    fx.git('checkout', '-q', 'staging');
    fx.branch('feature/PB-1-x');
    fx.commit('sla (untagged)', { 'sla.conf': 'rule=pivots\n' });
    fx.commit('[PB-1] incomplete pivots are within', { 'sla.conf': 'rule=pivots\nincomplete=Within\n' });
    fx.push('feature/PB-1-x');
    fx.git('checkout', '-q', 'staging');
    fx.commit('staging sla', { 'sla.conf': 'timezone=America/Havana\nrule=staging\n' });
    fx.git('push', '-q', 'origin', 'staging');
    const merged = 'timezone=America/Havana\nrule=staging\nincomplete=Within\n';
    const { code, out, aiRequests } = run(fx, [answers.resolved('sla.conf', merged)]);
    assert.equal(code, 0, out);
    assert.match(out, /add\/add\s+sla\.conf/);
    assert.equal(fx.git('show', 'release/PB-1-x:sla.conf') + '\n', merged);
    const prompt = aiRequests[0].messages[0].content;
    assert.match(prompt, /ADD\/ADD: when the conflict type says add\/add/);
    assert.match(prompt, /conflict type: add\/add \(independent versions\)/);
    assert.match(prompt, /incomplete=Within/);
    assert.doesNotMatch(prompt, /the task deletes the file/);
  } finally {
    fx.cleanup();
  }
});

// (G) two conflicting files: one resolved, one for a person. The branch keeps the resolved one, and the report separates them
function twoConflictsFixture() {
  const fx = createFixture();
  fx.git('checkout', '-q', 'staging');
  fx.commit('base', { 'a.conf': 'alpha=base\n', 'b.conf': 'bravo=base\n' });
  fx.git('push', '-q', 'origin', 'staging');
  fx.branch('feature/PB-1-x');
  fx.commit('[PB-1] both files', { 'a.conf': 'alpha=task\n', 'b.conf': 'bravo=task\n' });
  fx.push('feature/PB-1-x');
  fx.git('checkout', '-q', 'staging');
  fx.commit('staging moves both', { 'a.conf': 'alpha=staging\n', 'b.conf': 'bravo=staging\n' });
  fx.git('push', '-q', 'origin', 'staging');
  return fx;
}
const localReleases = (fx) => fx.localBranches().filter(name => name.startsWith('release/'));

test('G: every file gets its turn: the resolved one is kept on the local branch, the pending one is listed apart, nothing is pushed', () => {
  const fx = twoConflictsFixture();
  try {
    const { code, out, aiRequests } = run(fx, [answers.resolved('a.conf', 'alpha=staging+task\n'), answers.needsHuman('b.conf', ['Which bravo wins?'])], ['--keep-on-conflict', '--no-ai-decide']);
    assert.equal(code, 0, out);
    assert.equal(aiRequests.length, 2, 'the needs_human of one file does not stop the other');
    assert.match(out, /resolved by the AI: a\.conf/);
    assert.match(out, /needs a person: b\.conf/);
    assert.match(out, /\? Which bravo wins\?/);
    assert.match(out, /PARTIAL \(1 applied, 1 by the AI, 1 pending\)/);
    assert.match(out, /CONFLICT: 1 \(1 partial\)/);
    assert.deepEqual(localReleases(fx), ['release/PB-1-x'], 'the branch is kept');
    assert.deepEqual(fx.remoteBranches().filter(name => name.startsWith('release/')), [], 'never pushed');
    assert.equal(fx.git('show', 'release/PB-1-x:a.conf'), 'alpha=staging+task');
    assert.equal(fx.git('show', 'release/PB-1-x:b.conf'), 'bravo=staging', 'the pending file is as on the base');
  } finally {
    fx.cleanup();
  }
});

test('G: --no-keep-on-conflict deletes the local branch as before', () => {
  const fx = twoConflictsFixture();
  try {
    const { code, out } = run(fx, [answers.resolved('a.conf', 'alpha=staging+task\n'), answers.needsHuman('b.conf', ['Which bravo wins?'])], ['--no-keep-on-conflict', '--no-ai-decide']);
    assert.equal(code, 0, out);
    assert.deepEqual(localReleases(fx), []);
  } finally {
    fx.cleanup();
  }
});

// (H) hunk patch: a model with a small output limit answers per conflict region and the tool builds the file
test('H: with a small output limit the model is asked for a hunk patch and the tool applies it', () => {
  const fx = sharedFixture();
  try {
    const patch = answers.raw({ status: 'resolved', file: 'settings.conf', action: 'patch', content: undefined, confidence: 'high', patches: [{ hunkIndex: 1, decision: 'merged', replacement: 'section2=staging+task', reason: 'both sides changed section 2' }] });
    const { code, out, aiRequests } = runRelease(fx, ['-b', 'PB-1', '--ai-resolve'], accept, { files: true, ai: { responses: [patch], config: { capabilities: { maxOutput: 2000, contextWindow: 32000 } } } });
    assert.equal(code, 0, out);
    assert.match(out, /Asking the AI to resolve settings\.conf \(ownership\) \[hunk patch\]/);
    const prompt = aiRequests[0].messages[0].content;
    assert.match(prompt, /## OUTPUT MODE: PATCH/);
    assert.match(prompt, /<<<<<<< /, 'the conflict regions are in the prompt');
    const result = fx.git('show', 'release/PB-1-x:settings.conf');
    assert.match(result, /section2=staging\+task/);
    assert.match(result, /section4=task/, 'the clean parts of the merge are kept');
    assert.doesNotMatch(result, /<<<<<<<|>>>>>>>/);
  } finally {
    fx.cleanup();
  }
});

test('H: a model that can write the file whole is not asked for a patch', () => {
  const fx = sharedFixture();
  try {
    const merged = settings(['a', 'staging+task', 'a', 'task', 'a']);
    const { code, out, aiRequests } = runRelease(fx, ['-b', 'PB-1', '--ai-resolve'], accept, { files: true, ai: { responses: [answers.resolved('settings.conf', merged)], config: { capabilities: { maxOutput: 64000, contextWindow: 200000 } } } });
    assert.equal(code, 0, out);
    assert.doesNotMatch(aiRequests[0].messages[0].content, /OUTPUT MODE: PATCH/);
    assert.equal(fx.git('show', 'release/PB-1-x:settings.conf') + '\n', merged);
  } finally {
    fx.cleanup();
  }
});
