'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { computeBudgets, chooseAnswerMode } = require('../src/ai/budget');
const { applyPatches, conflictRegions, evaluateModelResult } = require('../src/ai/conflict-result');
const { renderDecisivePrompt, PATCH_OUTPUT } = require('../src/ai/conflict-prompt');
const answers = require('./helpers/model-answers');

const caps = (extra = {}) => ({ toolCalling: false, contextWindow: 32000, maxOutput: 4096, mode: 'prefetch', ...extra });

test('budgets follow the model: room for the prompt, for the answer and for the investigation', () => {
  const small = computeBudgets(caps());
  assert.equal(small.patchOnly, true, 'under 8k tokens of output: always a patch');
  assert.equal(small.toolRounds, 0, 'prefetch has no loop');
  assert.equal(small.toolResultBytes, 0);
  assert.ok(small.maxFileBytes > 8000 && small.maxFileBytes < 25000, String(small.maxFileBytes));

  const big = computeBudgets(caps({ toolCalling: true, contextWindow: 200000, maxOutput: 64000, mode: 'native' }));
  assert.equal(big.patchOnly, false);
  assert.equal(big.toolRounds, 12);
  assert.ok(big.toolResultBytes <= 24000 && big.toolResultBytes > 0);
  assert.equal(big.maxTokens, 32768, 'never asks for more than 32768 output tokens');
  assert.ok(big.maxFileBytes > 90000, String(big.maxFileBytes));
  assert.ok(big.maxWholeFileBytes > big.maxFileBytes / 2);

  assert.equal(computeBudgets(caps({ contextWindow: 128000, maxOutput: 16000, mode: 'protocol' })).toolRounds, 8);
  assert.equal(computeBudgets(caps({ toolCalling: true, contextWindow: 32000, maxOutput: 16000, mode: 'native' })).toolRounds, 4, 'a small context gets a short loop');
  // unknown capabilities fall back to the conservative defaults
  assert.deepEqual(computeBudgets(), computeBudgets(caps()));
  // a prompt never has less than room for the rules
  assert.ok(computeBudgets(caps({ contextWindow: 1000, maxOutput: 900 })).promptBytes > 0);
});

test('a hunk patch is asked for when the file cannot be echoed, and only when there are regions to number', () => {
  const small = computeBudgets(caps());
  assert.equal(chooseAnswerMode(small, 100, true), 'patch', 'a small output limit');
  assert.equal(chooseAnswerMode(small, 100, false), 'file', 'no conflict markers: nothing to number');
  const big = computeBudgets(caps({ contextWindow: 200000, maxOutput: 64000 }));
  assert.equal(chooseAnswerMode(big, 20000, true), 'file');
  assert.equal(chooseAnswerMode(big, big.maxWholeFileBytes, true), 'patch', 'a file that fills the answer does not fit with its JSON');
});

const MARKED = 'a\n<<<<<<< release\nours1\n=======\ntask1\n>>>>>>> task\nb\n<<<<<<< release\nours2\n=======\ntask2\n>>>>>>> task\nc\n';

test('conflict regions are numbered in order and a patch replaces exactly those, keeping the rest', () => {
  assert.equal(conflictRegions(MARKED).regions.length, 2);
  const patched = applyPatches(MARKED, [{ hunkIndex: 2, replacement: 'both2\n' }, { hunkIndex: 1, replacement: 'ours1\ntask1' }]);
  assert.equal(patched.content, 'a\nours1\ntask1\nb\nboth2\nc\n');
  assert.equal(applyPatches(MARKED, [{ hunkIndex: 1, replacement: '' }, { hunkIndex: 2, replacement: 'x' }]).content, 'a\nb\nx\nc\n', 'an empty replacement removes the region');
});

test('a patch on a CRLF file keeps CRLF line endings, whatever the model wrote', () => {
  const crlf = MARKED.replace(/\n/g, '\r\n');
  const patched = applyPatches(crlf, [{ hunkIndex: 1, replacement: 'ours1\ntask1\n' }, { hunkIndex: 2, replacement: 'both2\r\nmore' }]);
  assert.equal(patched.content, 'a\r\nours1\r\ntask1\r\nb\r\nboth2\r\nmore\r\nc\r\n');
  assert.equal(applyPatches(MARKED, [{ hunkIndex: 1, replacement: 'x\r\ny' }, { hunkIndex: 2, replacement: 'z' }]).content, 'a\nx\ny\nb\nz\nc\n', 'LF files stay LF');
});

test('a patch answer must cover every region exactly once', () => {
  for (const [patches, message] of [
    [[{ hunkIndex: 1, replacement: 'x' }], /no patch for hunk\(s\) 2/],
    [[{ hunkIndex: 1, replacement: 'x' }, { hunkIndex: 1, replacement: 'y' }, { hunkIndex: 2, replacement: 'z' }], /patched twice/],
    [[{ hunkIndex: 3, replacement: 'x' }], /hunkIndex 3 does not exist \(there are 2\)/],
    [[{ hunkIndex: '1', replacement: 'x' }], /integer hunkIndex/],
    [[], /lists no patches/]
  ]) assert.match(applyPatches(MARKED, patches).error, message);
  assert.match(applyPatches('no markers\n', [{ hunkIndex: 1, replacement: 'x' }]).error, /no conflict regions/);
  assert.match(applyPatches(null, []).error, /no conflicted version/);
});

const patchAnswer = (patches, extra = {}) => JSON.parse(answers.raw({ file: 'f.txt', action: 'patch', patches, content: undefined, ...extra }));

test('a patch answer goes through the same acceptance rules as a whole file', () => {
  const ctx = { filePath: 'f.txt', ours: 'a\nours1\nb\nours2\nc\n', marked: MARKED };
  const ok = evaluateModelResult(patchAnswer([{ hunkIndex: 1, decision: 'merged', replacement: 'm1', reason: 'r1' }, { hunkIndex: 2, decision: 'ours', replacement: 'ours2' }]), ctx);
  assert.equal(ok.outcome, 'accepted');
  assert.equal(ok.content, 'a\nm1\nb\nours2\nc\n');
  assert.equal(ok.report.action, 'patch');
  assert.deepEqual(ok.report.hunks.map(hunk => [hunk.index, hunk.decision]), [[1, 'merged'], [2, 'ours']]);
  // a marker smuggled in a replacement is still refused
  const marker = evaluateModelResult(patchAnswer([{ hunkIndex: 1, replacement: '<<<<<<< x' }, { hunkIndex: 2, replacement: 'y' }]), ctx);
  assert.equal(marker.outcome, 'needs_human');
  assert.match(marker.reason, /conflict markers/);
  // low confidence, or a patch for a file with no regions, is not accepted either
  assert.equal(evaluateModelResult(patchAnswer([{ hunkIndex: 1, replacement: 'x' }, { hunkIndex: 2, replacement: 'y' }], { confidence: 'medium' }), ctx).outcome, 'needs_human');
  assert.match(evaluateModelResult(patchAnswer([{ hunkIndex: 1, replacement: 'x' }]), { ...ctx, marked: null }).reason, /there is no conflicted version to patch/);
  // the line endings of the release branch are kept
  const crlf = evaluateModelResult(patchAnswer([{ hunkIndex: 1, replacement: 'x' }, { hunkIndex: 2, replacement: 'y' }]), { ...ctx, ours: ctx.ours.replace(/\n/g, '\r\n') });
  assert.equal(crlf.outcome, 'needs_human');
});

test('the patch instructions are appended to the prompt only in patch mode, after the validated prompt', () => {
  const values = { taskId: 'PB-1', filePath: 'f.txt', oursContent: 'o', theirsContent: 't', conflictedContent: 'c', commitDelta: 'd' };
  const whole = renderDecisivePrompt(values, { decisive: false });
  const patch = renderDecisivePrompt(values, { decisive: false, patchMode: true });
  assert.ok(patch.startsWith(whole));
  assert.equal(patch.slice(whole.length).trim(), PATCH_OUTPUT.trim());
  assert.match(patch, /exactly one entry for EACH conflict region/);
  assert.doesNotMatch(whole, /OUTPUT MODE: PATCH/);
});
