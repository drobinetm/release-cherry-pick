'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { verifyFindings, buildVerifyPrompt, excerptAround } = require('../src/workflow/verify-findings');
const { parseVerifyAnswer, validateHostAnswer, VERIFY_RESPONSE_SCHEMA } = require('../src/ai/host-schemas');

const FINDINGS = [
  { kind: 'missing-reference', file: 'a.blade.php', detail: 'references component "transactions."', name: 'transactions.', content: "x\n{{-- the front uses <x-transactions.*> --}}\ny" },
  { kind: 'missing-reference', file: 'b.blade.php', detail: 'references component "gone.widget"', name: 'gone.widget', content: '<x-gone.widget />' }
];
const gate = (answer, extra = {}) => ({ available: true, authorized: async () => true, calls: [], complete: async function complete(prompt, meta) { gate.last = { prompt, meta }; return typeof answer === 'function' ? answer(prompt, meta) : answer; }, ...extra });

test('a false positive is dismissed with its reason, a real finding stays', async () => {
  const g = gate(JSON.stringify({ verdicts: [{ id: 1, verdict: 'false_positive', reason: 'it is inside a Blade comment' }, { id: 2, verdict: 'real', reason: 'rendered component' }] }));
  const result = await verifyFindings({ gate: g, taskId: 'PB-1', step: 'reference check', findings: FINDINGS });
  assert.equal(result.asked, true);
  assert.deepEqual(result.real.map(f => f.file), ['b.blade.php']);
  assert.deepEqual(result.dismissed.map(item => [item.finding.file, item.reason]), [['a.blade.php', 'it is inside a Blade comment']]);
  assert.equal(gate.last.meta.kind, 'verify');
  assert.deepEqual(gate.last.meta.input.findings.map(f => f.id), [1, 2]);
  assert.equal(typeof gate.last.meta.input.step, 'string', 'the request says which check flagged the findings');
  assert.equal(gate.last.meta.input.findings[0].content, undefined, 'the whole file is not sent, only the excerpt');
  assert.match(gate.last.meta.input.findings[0].excerpt, /2: \{\{-- the front uses <x-transactions\.\*> --\}\}/);
});

test('without an AI, on a bad answer, or when a finding is not covered: everything stays real', async () => {
  assert.deepEqual((await verifyFindings({ gate: null, taskId: 'PB-1', step: 's', findings: FINDINGS })).real.length, 2);
  assert.equal((await verifyFindings({ gate: { available: false }, taskId: 'PB-1', step: 's', findings: FINDINGS })).asked, false);
  assert.equal((await verifyFindings({ gate: { available: true, authorized: async () => false, complete: async () => '' }, taskId: 'PB-1', step: 's', findings: FINDINGS })).real.length, 2);
  const garbage = await verifyFindings({ gate: gate('not json'), taskId: 'PB-1', step: 's', findings: FINDINGS });
  assert.equal(garbage.real.length, 2);
  assert.equal(garbage.dismissed.length, 0);
  const partial = await verifyFindings({ gate: gate(JSON.stringify({ verdicts: [{ id: 1, verdict: 'false_positive', reason: 'comment' }] })), taskId: 'PB-1', step: 's', findings: FINDINGS });
  assert.deepEqual(partial.real.map(f => f.file), ['b.blade.php'], 'the finding with no verdict stays');
  const failing = await verifyFindings({ gate: gate(() => { throw new Error('provider down'); }), taskId: 'PB-1', step: 's', findings: FINDINGS });
  assert.equal(failing.real.length, 2);
  assert.deepEqual(await verifyFindings({ gate: gate(''), taskId: 'PB-1', step: 's', findings: [] }), { real: [], dismissed: [], asked: false });
});

test('the call limit is respected, counted, and a host timeout is never turned into a verdict', async () => {
  const budget = { calls: 5 };
  const limited = await verifyFindings({ gate: gate('x'), taskId: 'PB-1', step: 's', findings: FINDINGS, budget, maxCalls: 5 });
  assert.equal(limited.asked, false);
  assert.equal(budget.calls, 5);
  const counted = { calls: 0 };
  await verifyFindings({ gate: gate(JSON.stringify({ verdicts: [] })), taskId: 'PB-1', step: 's', findings: FINDINGS, budget: counted, maxCalls: 5 });
  assert.equal(counted.calls, 1);
  const timeout = Object.assign(new Error('no answer'), { code: 'HOST_TIMEOUT' });
  await assert.rejects(verifyFindings({ gate: gate(() => { throw timeout; }), taskId: 'PB-1', step: 's', findings: FINDINGS }), error => error.code === 'HOST_TIMEOUT');
});

test('the verify answer is validated: ids, verdict words and a reason', () => {
  assert.equal(validateHostAnswer(JSON.stringify({ verdicts: [{ id: 1, verdict: 'real', reason: 'x' }] }), 'verify'), null);
  assert.match(validateHostAnswer('nope', 'verify'), /one JSON object/);
  assert.match(validateHostAnswer(JSON.stringify({ verdicts: [{ id: 1, verdict: 'maybe', reason: 'x' }] }), 'verify'), /one of real, false_positive/);
  assert.match(validateHostAnswer(JSON.stringify({ verdicts: [{ id: 1, verdict: 'real' }] }), 'verify'), /reason/);
  assert.match(validateHostAnswer(JSON.stringify({ verdicts: [{ verdict: 'real', reason: 'x' }] }), 'verify'), /id/);
  assert.match(validateHostAnswer(JSON.stringify({ status: 'resolved' }), 'verify'), /verdicts/);
  assert.notEqual(validateHostAnswer(JSON.stringify({ verdicts: [] })), null, 'a resolve answer still needs a status');
  assert.deepEqual(parseVerifyAnswer('```json\n{"verdicts":[]}\n```').verdicts, [], 'a fenced answer is read');
  assert.equal(VERIFY_RESPONSE_SCHEMA.required[0], 'verdicts');
});

test('the prompt lists every finding with its excerpt and says when in doubt answer real', () => {
  const text = buildVerifyPrompt({ taskId: 'PB-1', step: 'reference check', findings: [{ id: 1, kind: 'missing-reference', file: 'a.php', detail: 'd', excerpt: '1: x' }] });
  assert.match(text, /#1 \[missing-reference\] a\.php/);
  assert.match(text, /1: x/);
  assert.match(text, /When unsure, answer "real"/);
  assert.equal(excerptAround('a\nb\nc', 'zz'), '');
});
