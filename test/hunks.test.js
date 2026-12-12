'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseFilePatches, applyHunk, isAlreadyApplied } = require('../src/git/hunks');
const { buildOwnershipSection } = require('../src/gitlab/mr-creator');

const patch = (body) => parseFilePatches(`diff --git a/f b/f\n--- a/f\n+++ b/f\n${body}`)[0].hunks[0];

test('a hunk applies on moved context, and one that is already there is detected', () => {
  const hunk = patch('@@ -2,3 +2,4 @@\n b\n c\n+NEW\n d\n');
  const moved = 'x\ny\nb\nc\nd\ne\n';
  const result = applyHunk(moved, hunk);
  assert.equal(result.applied, true);
  assert.equal(result.content, 'x\ny\nb\nc\nNEW\nd\ne\n');
  assert.equal(isAlreadyApplied(result.content, hunk), true);
  assert.equal(isAlreadyApplied(moved, hunk), false);
});

test('the hunk of a created file applies on an empty file, and a hunk with no anchor does not apply', () => {
  const created = parseFilePatches('diff --git a/n b/n\nnew file mode 100644\n--- /dev/null\n+++ b/n\n@@ -0,0 +1,2 @@\n+one\n+two\n')[0].hunks[0];
  assert.deepEqual(applyHunk('', created), { content: 'one\ntwo\n', applied: true });
  const missing = applyHunk('unrelated\n', patch('@@ -2,2 +2,3 @@\n b\n c\n+NEW\n'));
  assert.equal(missing.applied, false);
  assert.match(missing.reason, /not in the file/);
});

test('the MR section names the owned files, the shared hunks, what was left out and what the AI merged', () => {
  const text = buildOwnershipSection({
    owned: 12, shared: [{ file: 'routes/web.php', hunks: 1, commits: ['abc12345'] }], leftOut: 40,
    leftByReason: { 'not referenced by the task': 38, 'documentation, lock or scratch file': 2 },
    wiring: ['routes/web.php'], warnings: ['a.php: 1234abcd does not apply cleanly'], unresolved: []
  });
  assert.match(text, /12 owned file\(s\)/);
  assert.match(text, /`routes\/web\.php` — 1 hunk\(s\) from abc12345/);
  assert.match(text, /38 not referenced by the task/);
  assert.match(text, /Merged because both sides changed them.*routes\/web\.php/);
  assert.equal(buildOwnershipSection(null), '');
});
