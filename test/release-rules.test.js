'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { RELEASE_RULES } = require('../src/ai/release-rules');
const { BASE_PROMPT, CONFLICT_PROMPT, INSERTIONS } = require('../src/ai/conflict-prompt');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('the release rules are identical in AGENTS.md, CLAUDE.md and the conflict prompt', () => {
  assert.equal(RELEASE_RULES.length, 10);
  for (const rule of RELEASE_RULES) {
    assert.ok(read('AGENTS.md').includes(`- ${rule}`), `AGENTS.md: ${rule}`);
    assert.ok(read('CLAUDE.md').includes(`- ${rule}`), `CLAUDE.md: ${rule}`);
    assert.ok(CONFLICT_PROMPT.includes(`- ${rule}`), `prompt: ${rule}`);
  }
});

test('the RELEASE RULES block is an exact insertion before OUTPUT; the rest of the prompt is the validated one', () => {
  const block = INSERTIONS.find(insertion => insertion.add.startsWith('## RELEASE RULES'));
  assert.ok(block, 'the block is registered as an insertion');
  assert.equal(block.before, '## OUTPUT (JSON only, no markdown fences, no prose outside the JSON)');
  assert.ok(CONFLICT_PROMPT.indexOf('## RELEASE RULES') < CONFLICT_PROMPT.indexOf('## OUTPUT'));
  assert.ok(!BASE_PROMPT.includes('RELEASE RULES'));

  let stripped = CONFLICT_PROMPT;
  for (const insertion of INSERTIONS) stripped = stripped.replace(insertion.add, () => '');
  assert.equal(stripped, BASE_PROMPT, 'removing every insertion gives back the validated prompt');
});
