'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { simpleGit } = require('simple-git');
const { describeArbiter, formatArbiterResult, resolveArbiterBranch } = require('../src/git/arbiter-input');
const { buildConflictInput } = require('../src/git/conflict-context');
const { CONFLICT_PROMPT, PLACEHOLDERS, renderConflictPrompt } = require('../src/ai/conflict-prompt');
const { getDefaultConfig } = require('../src/config/defaults');
const { validateConfig } = require('../src/config/validator');
const { createFixture } = require('./helpers/git-fixture');

const FILE = 'src/Service.php';
const files = {
  [FILE]: {
    base: ['<?php', 'class Service', '{', '    // body', '}', ''].join('\n'),
    ours: ['<?php', 'class Service', '{', '    public $staging = 1;', '}', ''].join('\n'),
    theirs: ['<?php', 'class Service', '{', '    public $branch = 2;', '}', ''].join('\n')
  }
};
const both = ['<?php', 'class Service', '{', '    public $staging = 1;', '    public $branch = 2;', '}', ''].join('\n');

// A conflicted cherry-pick of FILE on staging, and an origin/develop that already holds what both sides did
function scenario({ developContent = both } = {}) {
  const fx = createFixture();
  const { hash, message } = fx.conflict({ files });
  if (developContent !== null) {
    // develop is written from a separate worktree: the main one is stopped on the cherry-pick conflict
    const dir = path.join(fx.root, 'develop-worktree');
    fx.git('worktree', 'add', '-q', '-b', 'develop', dir, 'origin/staging');
    fs.writeFileSync(path.join(dir, FILE), developContent);
    const env = { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
    execFileSync('git', ['commit', '-q', '-am', 'develop reconciles both'], { cwd: dir, env });
    execFileSync('git', ['push', '-q', 'origin', 'develop'], { cwd: dir, env });
  }
  return { fx, hash, message };
}

const input = (fx, hash, message, arbiterBranch) => buildConflictInput({
  git: simpleGit(fx.work), cwd: fx.work, taskId: 'PB-1', baseBranch: 'staging', commits: [{ hash, message }], index: 0, file: { path: FILE, code: 'UU' }, arbiterBranch
});

test('resolveArbiterBranch: --no-arbiter wins, then the flags, then the config', () => {
  const on = { release: { useArbiter: true, arbiterBranch: 'develop' } };
  const off = { release: { useArbiter: false, arbiterBranch: 'develop' } };
  assert.equal(resolveArbiterBranch({}, off), null, 'off by default');
  assert.equal(resolveArbiterBranch({}, on), 'develop', 'on from the config');
  assert.equal(resolveArbiterBranch({ arbiter: false }, on), null, '--no-arbiter beats the config');
  assert.equal(resolveArbiterBranch({ arbiter: true }, off), 'develop', '--arbiter turns it on');
  assert.equal(resolveArbiterBranch({ arbiterBranch: 'main-dev' }, off), 'main-dev', '--arbiter-branch implies --arbiter');
  assert.equal(resolveArbiterBranch({ arbiter: false, arbiterBranch: 'x' }, on), null, '--no-arbiter beats --arbiter-branch');
  assert.equal(resolveArbiterBranch({}, { release: { useArbiter: true } }), 'develop', 'develop when no branch is configured');
});

test('the config validator knows release.useArbiter and release.arbiterBranch', () => {
  const config = getDefaultConfig();
  assert.equal(config.release.useArbiter, false);
  assert.equal(config.release.arbiterBranch, 'develop');
  config.release.useArbiter = 'yes';
  assert.throws(() => validateConfig(config), /release\.useArbiter/);
  config.release.useArbiter = true;
  config.release.arbiterBranch = '';
  assert.throws(() => validateConfig(config), /release\.arbiterBranch/);
});

test('the conflict prompt has the ARBITER rule and block once, and the placeholder is filled', () => {
  assert.ok(PLACEHOLDERS.includes('arbiter'));
  assert.equal(CONFLICT_PROMPT.split('- ARBITER: when ARBITER holds a report').length, 2);
  assert.equal(CONFLICT_PROMPT.split('{{arbiter}}').length, 2);
  assert.match(renderConflictPrompt({ arbiter: 'ARBITER origin/develop: region 1: develop-has-both' }), /ARBITER origin\/develop: region 1: develop-has-both/);
  assert.doesNotMatch(renderConflictPrompt({}), /\{\{arbiter\}\}/);
});

test('without an arbiter branch the input says it is not enabled', async () => {
  const { fx, hash, message } = scenario();
  try {
    const result = await input(fx, hash, message, null);
    assert.match(result.values.arbiter, /not enabled/);
  } finally {
    fx.cleanup();
  }
});

test('develop that holds what both sides did settles the region and gives its text', async () => {
  const { fx, hash, message } = scenario();
  try {
    const result = await input(fx, hash, message, 'develop');
    assert.match(result.values.arbiter, /^ARBITER origin\/develop/);
    assert.match(result.values.arbiter, /region 1: develop-has-both/);
    assert.match(result.values.arbiter, /public \$staging = 1;\n\s+public \$branch = 2;/);
  } finally {
    fx.cleanup();
  }
});

test('develop that lacks the branch side is not offered as a resolution', async () => {
  const onlyStaging = `${files[FILE].ours}// develop only line\n`;
  const { fx, hash, message } = scenario({ developContent: onlyStaging });
  try {
    const result = await input(fx, hash, message, 'develop');
    assert.match(result.values.arbiter, /region 1: develop-partial \(OURS: 1\/1 added.*THEIRS: 0\/1 added/);
    assert.doesNotMatch(result.values.arbiter, /region 1: develop-(has-both|consistent)/);
    assert.doesNotMatch(result.values.arbiter, /arbiter text for region/);
  } finally {
    fx.cleanup();
  }
});

test('an arbiter branch that does not exist, or a file it does not have, is no evidence and never throws', async () => {
  const noDevelop = scenario({ developContent: null });
  try {
    assert.match((await input(noDevelop.fx, noDevelop.hash, noDevelop.message, 'develop')).values.arbiter, /not found locally or on origin/);
  } finally {
    noDevelop.fx.cleanup();
  }
  const git = { raw: async (args) => { if (args[0] === 'rev-parse') return 'a'.repeat(40); throw new Error('missing'); } };
  assert.match(await describeArbiter({ git, branch: 'develop', filePath: 'x.php', ours: 'a', base: 'b', theirs: 'c' }), /not on origin\/develop/);
});

test('files added or deleted on one side have no base to compare: the note says so', () => {
  assert.match(formatArbiterResult('origin/develop', { conflict: true, regions: [], note: 'added or deleted on one side' }), /added or deleted on one side/);
  assert.match(formatArbiterResult('origin/develop', { conflict: false, regions: [] }), /nothing to arbitrate/);
});
