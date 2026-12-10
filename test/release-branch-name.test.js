'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildReleaseBranchName } = require('../src/git/release-branch');

const prefixes = { feature: 'feature/', hotfix: 'hotfix/', release: 'release/' };

test('buildReleaseBranchName swaps the source prefix for the release prefix', () => {
  assert.equal(buildReleaseBranchName('feature/PB-123-list-user', prefixes), 'release/PB-123-list-user');
  assert.equal(buildReleaseBranchName('hotfix/PB-I200-favicon', prefixes), 'release/PB-I200-favicon');
});

test('buildReleaseBranchName only strips one leading known prefix', () => {
  assert.equal(buildReleaseBranchName('feature/hotfix/PB-1-x', prefixes), 'release/hotfix/PB-1-x');
});

test('buildReleaseBranchName keeps names without a known prefix and honors a custom release prefix', () => {
  assert.equal(buildReleaseBranchName('PB-9-orphan', prefixes), 'release/PB-9-orphan');
  assert.equal(buildReleaseBranchName('feature/PB-1-a', { feature: 'feature/', release: 'rel/' }), 'rel/PB-1-a');
});

test('buildReleaseBranchName falls back to "release/" with no prefixes configured', () => {
  assert.equal(buildReleaseBranchName('feature/PB-1-a'), 'release/feature/PB-1-a');
});
