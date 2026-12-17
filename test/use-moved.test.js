'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { netAddedLines, extractClassReferences } = require('../src/git/conflict-context');

const diff = [
  '--- a/app/Foo.php',
  '+++ b/app/Foo.php',
  '@@ -1,4 +1,4 @@',
  '-use App\\Models\\Old;',
  ' use App\\Models\\Same;',
  '+use App\\Models\\Old;',
  '+use App\\Models\\Brand;',
  ''
].join('\n');

test('a use import the commit only moves is not a new reference', () => {
  assert.deepEqual(extractClassReferences(netAddedLines(diff)), ['App\\Models\\Brand']);
});

test('a use import that is really added is still a reference', () => {
  const added = ['+++ b/x.php', '+use App\\Models\\Brand;'].join('\n');
  assert.deepEqual(extractClassReferences(netAddedLines(added)), ['App\\Models\\Brand']);
});

test('non-use lines are never filtered out', () => {
  const both = ['-$a = \\App\\Models\\Brand::find(1);', '+$a = \\App\\Models\\Brand::find(1);'].join('\n');
  assert.deepEqual(extractClassReferences(netAddedLines(both)), ['App\\Models\\Brand']);
});
