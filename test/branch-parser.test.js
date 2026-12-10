'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseBranchEntries, parseCommitSpecs } = require('../src/git/branch-parser');

test('parseBranchEntries splits entries on commas outside brackets', () => {
  assert.deepEqual(parseBranchEntries('PB-1,feature/PB-2-x'), [
    { name: 'PB-1', extraCommits: [] },
    { name: 'feature/PB-2-x', extraCommits: [] }
  ]);
});

test('parseBranchEntries reads extra commit hashes in brackets, with or without a leading +', () => {
  assert.deepEqual(parseBranchEntries('PB-123[abc1234,+def5678], PB-124'), [
    { name: 'PB-123', extraCommits: ['abc1234', 'def5678'] },
    { name: 'PB-124', extraCommits: [] }
  ]);
});

test('parseBranchEntries rejects unbalanced brackets, empty lists and non-hex hashes', () => {
  assert.throws(() => parseBranchEntries('PB-1[abc1234'), /unclosed/);
  assert.throws(() => parseBranchEntries('PB-1]'), /without a matching/);
  assert.throws(() => parseBranchEntries('PB-1[]'), /empty commit list/);
  assert.throws(() => parseBranchEntries('PB-1[nothex!]'), /not commit hashes/);
});

test('parseCommitSpecs groups hashes per upper-cased task ID and de-duplicates them', () => {
  const byTask = parseCommitSpecs(['pb-1=abc1234,def5678', 'PB-1=abc1234', 'PB-2=1234567']);
  assert.deepEqual(byTask.get('PB-1'), ['abc1234', 'def5678']);
  assert.deepEqual(byTask.get('PB-2'), ['1234567']);
});

test('parseCommitSpecs reports every malformed value at once', () => {
  assert.throws(() => parseCommitSpecs(['PB-1', 'PB-2=zzz', 'nope=abc1234']), (error) => {
    assert.match(error.message, /"PB-1"/);
    assert.match(error.message, /"PB-2=zzz"/);
    assert.match(error.message, /"nope=abc1234"/);
    return true;
  });
});

test('parseCommitSpecs accepts no specs', () => {
  assert.equal(parseCommitSpecs().size, 0);
});
