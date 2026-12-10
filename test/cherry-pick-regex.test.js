'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { escapeRegex, taggedSubjectRegex } = require('../src/git/cherry-pick');

test('escapeRegex escapes every regex metacharacter', () => {
  const special = '.*+?^${}()|[]\\';
  const re = new RegExp(`^${escapeRegex(special)}$`);
  assert.ok(re.test(special));
  assert.equal(escapeRegex('PB-123'), 'PB-123');
});

test('taggedSubjectRegex matches only titles tagged "[TASK-ID]" at the start, ignoring case', () => {
  const re = taggedSubjectRegex('PB-123');
  assert.ok(re.test('[PB-123] fix the thing'));
  assert.ok(re.test('[pb-123] lower case tag'));
  assert.ok(!re.test('PB-123: not tagged'));
  assert.ok(!re.test('fix [PB-123] tag in the middle'));
  assert.ok(!re.test('[PB-1234] longer id'));
  assert.ok(!re.test('[PB-12] shorter id'));
});

test('taggedSubjectRegex treats the task ID literally, not as a pattern', () => {
  const re = taggedSubjectRegex('PB.1');
  assert.ok(re.test('[PB.1] literal dot'));
  assert.ok(!re.test('[PBx1] dot as wildcard'));
});
