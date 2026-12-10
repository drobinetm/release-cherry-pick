'use strict';

// The three validated conflict bundles (full filled prompts from real releases): when they're
// available, the template must reproduce them and the canned answers of the mock provider must be
// classified as expected. They hold a private project's source, so they are not committed: point
// RCP_CONFLICT_BUNDLES_DIR at the folder with bundleA2.txt, bundleB.txt and bundleC.txt.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { BASE_PROMPT, renderConflictPrompt } = require('../src/ai/conflict-prompt');
const { parseModelResponse, evaluateModelResult } = require('../src/ai/conflict-result');
const answers = require('./helpers/model-answers');

const dir = process.env.RCP_CONFLICT_BUNDLES_DIR;
const available = dir && ['bundleA2.txt', 'bundleB.txt', 'bundleC.txt'].every(name => fs.existsSync(path.join(dir, name)));
const skip = available ? false : 'set RCP_CONFLICT_BUNDLES_DIR to the folder with the validated bundles';

// They are rendered with BASE_PROMPT, the validated text: the prompt used today only adds the
// TASK_CLOSURE / COMMITS_ALREADY_ON_BASE blocks, one rule and the needs_commits field to it
// (see INSERTIONS), and test/conflict-resolution.test.js proves nothing else changed.
//
// B and C were produced before the rule "a deletion in the delta removes only what BASE had" was
// added to the prompt, so their instructions differ from the current template: for them only the
// INPUT block (what the tool fills in) is compared; A2 matches the whole template.
const inputOf = (text) => text.slice(text.indexOf('## INPUT'));
const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, (char) => `\\${char}`);

// Recovers the placeholder values from a filled prompt by matching its INPUT block against the template's
function extractValues(bundle) {
  const names = [];
  const pattern = inputOf(BASE_PROMPT)
    .split(/(\{\{\w+\}\})/)
    .map(part => {
      const placeholder = part.match(/^\{\{(\w+)\}\}$/);
      if (placeholder) {
        names.push(placeholder[1]);
        return '([\\s\\S]*?)';
      }
      return escapeRegex(part);
    })
    .join('');
  const match = new RegExp(`^${pattern}$`).exec(inputOf(bundle));
  assert.ok(match, 'the bundle does not follow the prompt template');
  return Object.fromEntries(names.map((name, index) => [name, match[index + 1]]));
}

const bundle = (name) => fs.readFileSync(path.join(dir, name), 'utf8');

test("every bundle's INPUT block is what the template renders from its values", { skip }, () => {
  for (const name of ['bundleA2.txt', 'bundleB.txt', 'bundleC.txt']) {
    const text = bundle(name);
    assert.equal(inputOf(renderConflictPrompt(extractValues(text), BASE_PROMPT)), inputOf(text), name);
  }
});

test('bundle A2, validated with the current prompt, is reproduced byte for byte', { skip }, () => {
  const text = bundle('bundleA2.txt');
  const values = { ...extractValues(text), taskId: 'PB-T1481', baseBranch: 'release/PB-T1480 (staging + PB-T1480)' };
  assert.equal(renderConflictPrompt(values, BASE_PROMPT), text);
});

test('bundle A (OURS has behaviour the delta would erase) -> needs_human', { skip }, () => {
  const values = extractValues(bundle('bundleA2.txt'));
  const parsed = parseModelResponse(answers.needsHuman(values.filePath, ['The delta removes a staging-only redirect: keep it?']));
  const verdict = evaluateModelResult(parsed.result, { filePath: values.filePath, ours: values.oursContent });
  assert.equal(verdict.outcome, 'needs_human');
  assert.equal(verdict.questions.length, 1);
});

test('bundle B (additive wiring) -> resolved, and its content is acceptable', { skip }, () => {
  const values = extractValues(bundle('bundleB.txt'));
  // the unchanged release-branch file stands in for the resolved content: same ending, no markers
  const parsed = parseModelResponse(answers.resolved(values.filePath, values.oursContent));
  const verdict = evaluateModelResult(parsed.result, { filePath: values.filePath, ours: values.oursContent });
  assert.equal(verdict.outcome, 'accepted');
  assert.equal(verdict.action, 'write');
});

test("bundle C (the base lacks the commit's prerequisites) -> needs_dependency", { skip }, () => {
  const values = extractValues(bundle('bundleC.txt'));
  const parsed = parseModelResponse(answers.needsDependency(values.filePath, ['ProBroker\\Kpi\\KpiHistory']));
  const verdict = evaluateModelResult(parsed.result, { filePath: values.filePath, ours: values.oursContent });
  assert.equal(verdict.outcome, 'needs_dependency');
  assert.deepEqual(verdict.missingSymbols, ['ProBroker\\Kpi\\KpiHistory']);
});
