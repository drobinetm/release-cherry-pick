'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { arbitrateFile, classifyRegion, parseRegions } = require('../src/git/arbiter');
const { createFixture, TOOL_DIR } = require('./helpers/git-fixture');

const base = ['a', 'b', 'c', 'd'].join('\n') + '\n';

test('parseRegions reads ours, base and theirs of every diff3 conflict', () => {
  const text = 'x\n<<<<<<< ours\nO1\n||||||| base\nB1\n=======\nT1\nT2\n>>>>>>> theirs\ny\n';
  assert.deepEqual(parseRegions(text), [{ ours: ['O1'], base: ['B1'], theirs: ['T1', 'T2'] }]);
});

test('develop that holds what both sides added settles the region, and gives its text', () => {
  const region = { ours: ['use Roles;', 'use User;'], base: [], theirs: ['use Claim;'] };
  const verdict = classifyRegion(region, ['<?php', 'use Roles;', 'use User;', 'use Claim;', 'class X {}']);
  assert.equal(verdict.status, 'develop-has-both');
  assert.equal(verdict.text, 'use Roles;\nuse User;\nuse Claim;');
  assert.deepEqual(verdict.developLines, [2, 4]);
});

test('other lines in the middle of develop mean it can be evidence but not copied as is', () => {
  const region = { ours: ['alpha line'], base: [], theirs: ['omega line'] };
  const verdict = classifyRegion(region, ['alpha line', 'somebody elses work', 'omega line']);
  assert.equal(verdict.status, 'develop-has-both-with-extras');
  assert.equal(verdict.extras, 1);
});

test('develop that lacks one side leaves the decision to a person', () => {
  const region = { ours: ['staging only line'], base: [], theirs: ['branch only line'] };
  assert.equal(classifyRegion(region, ['staging only line', 'other']).status, 'develop-lacks-theirs');
  assert.equal(classifyRegion(region, ['branch only line']).status, 'develop-lacks-ours');
  assert.equal(classifyRegion(region, ['nothing here']).status, 'not-in-develop');
});

test('sides are compared by content: whitespace and indentation do not matter', () => {
  const region = { ours: ['\t\tfoo( 1 );'], base: [], theirs: ['  bar( 2 );'] };
  assert.equal(classifyRegion(region, ['foo( 1 );', 'bar( 2 );']).status, 'develop-has-both');
});

test('a side that only removed lines is checked too: develop must have removed them as well', () => {
  const region = { ours: ['keep this line', 'old behaviour line'], base: ['old behaviour line'], theirs: [] };
  // theirs removed "old behaviour line": develop still has it, so develop does not agree with the removal
  assert.notEqual(classifyRegion(region, ['keep this line', 'old behaviour line']).status, 'develop-has-both');
  // develop removed it too: both sides have evidence and develop agrees with both
  assert.equal(classifyRegion(region, ['keep this line']).status, 'develop-has-both');
});

test('when only one side changed something meaningful and develop agrees, it is consistent', () => {
  const region = { ours: ['a brand new line'], base: [], theirs: [] };
  assert.equal(classifyRegion(region, ['x', 'a brand new line']).status, 'develop-consistent');
});

test('a region where neither side changed a meaningful line is no evidence', () => {
  assert.equal(classifyRegion({ ours: ['}'], base: [], theirs: ['});'] }, ['anything']).status, 'no-evidence');
});

test('arbitrateFile: no conflict when one side did not change the file', () => {
  assert.deepEqual(arbitrateFile({ ours: base, base, theirs: base.replace('b', 'B'), develop: base }), { conflict: false, regions: [] });
});

test('arbitrateFile classifies the real conflict regions of a 3-way merge', () => {
  const ours = ['a', 'staging change here', 'c', 'd'].join('\n') + '\n';
  const theirs = ['a', 'branch change here', 'c', 'd'].join('\n') + '\n';
  const developBoth = ['a', 'staging change here', 'branch change here', 'c', 'd'].join('\n') + '\n';
  const settled = arbitrateFile({ ours, base, theirs, develop: developBoth });
  assert.equal(settled.conflict, true);
  assert.equal(settled.regions.length, 1);
  assert.equal(settled.regions[0].status, 'develop-has-both');
  const lacking = arbitrateFile({ ours, base, theirs, develop: ours });
  assert.equal(lacking.regions[0].status, 'develop-lacks-theirs');
});

test('arbitrateFile does not claim anything for a file that is not on develop', () => {
  const verdict = arbitrateFile({ ours: 'x\n', base: 'y\n', theirs: 'z\n', develop: null });
  assert.equal(verdict.conflict, true);
  assert.deepEqual(verdict.regions, []);
});

function setup() {
  const fx = createFixture();
  fx.commit('base files', { 'f.txt': base, 'g.txt': 'g\n' });
  fx.git('push', '-q', 'origin', 'staging');
  fx.git('checkout', '-q', '-b', 'develop');
  fx.git('push', '-q', '-u', 'origin', 'develop');
  fx.branch('feature/PB-1-x', 'staging');
  fx.commit('[PB-1] branch change', { 'f.txt': ['a', 'branch change here', 'c', 'd'].join('\n') + '\n', 'g.txt': 'g branch\n' });
  fx.push('feature/PB-1-x');
  fx.git('checkout', '-q', 'staging');
  fx.commit('staging moves on', { 'f.txt': ['a', 'staging change here', 'c', 'd'].join('\n') + '\n' });
  fx.git('push', '-q', 'origin', 'staging');
  fx.git('checkout', '-q', 'develop');
  fx.commit('develop has both', { 'f.txt': ['a', 'staging change here', 'branch change here', 'c', 'd'].join('\n') + '\n', 'g.txt': 'g branch\n' });
  fx.git('push', '-q', 'origin', 'develop');
  fx.git('checkout', '-q', 'staging');
  return fx;
}

const cli = (fx, args) => spawnSync(process.execPath, [path.join(TOOL_DIR, 'src/index.js'), 'arbiter', ...args], {
  cwd: fx.work,
  encoding: 'utf8',
  env: { ...process.env, RELEASE_CHERRY_PICK_CONFIG_DIR: path.join(fx.root, 'config'), RELEASE_CHERRY_PICK_NO_UPDATE_CHECK: '1' }
});

test('the arbiter command reports what develop settles and writes nothing', () => {
  const fx = setup();
  try {
    const before = fx.git('status', '--porcelain') + fx.git('rev-parse', 'HEAD') + fx.localBranches().join(',');
    const run = cli(fx, ['-b', 'feature/PB-1-x', '--json']);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    const report = JSON.parse(run.stdout);
    assert.equal(report.filesTouched, 2);
    assert.equal(report.conflictingFiles, 1);
    assert.equal(report.regions, 1);
    assert.equal(report.settledByDevelop, 1);
    assert.equal(report.files[0].file, 'f.txt');
    assert.equal(fx.git('status', '--porcelain') + fx.git('rev-parse', 'HEAD') + fx.localBranches().join(','), before);
  } finally {
    fx.cleanup();
  }
});

test('readBlobs reads many blobs with one process, tells absent ones apart and handles names with spaces', () => {
  const fx = createFixture();
  try {
    fx.commit('files', { 'a b.txt': 'one\n', 'c.txt': 'two\n\n' });
    const { readBlobs } = require('../src/workflow/arbiter');
    const blobs = readBlobs(['HEAD:a b.txt', 'HEAD:nope.txt', 'HEAD:c.txt'], fx.work);
    assert.equal(blobs.get('HEAD:a b.txt'), 'one\n');
    assert.equal(blobs.get('HEAD:nope.txt'), null);
    assert.equal(blobs.get('HEAD:c.txt'), 'two\n\n');
  } finally {
    fx.cleanup();
  }
});

test('with a task ID only the files of that task are in scope; --all-files brings every file of the branch', () => {
  const fx = createFixture();
  try {
    fx.commit('base files', { 'f.txt': 'f base line\n', 'h.txt': 'h base line\n' });
    fx.git('push', '-q', 'origin', 'staging');
    fx.git('checkout', '-q', '-b', 'develop');
    fx.git('push', '-q', '-u', 'origin', 'develop');
    fx.branch('feature/PB-1-x', 'staging');
    fx.commit('[PB-1] task change', { 'f.txt': 'f branch line\n' });
    fx.commit('[PB-2] another task on the same branch', { 'h.txt': 'h branch line\n' });
    fx.push('feature/PB-1-x');
    fx.git('checkout', '-q', 'staging');
    fx.commit('staging moves on', { 'f.txt': 'f staging line\n', 'h.txt': 'h staging line\n' });
    fx.git('push', '-q', 'origin', 'staging');
    const task = JSON.parse(cli(fx, ['-b', 'feature/PB-1-x', '--json']).stdout);
    assert.equal(task.scope.kind, 'task');
    assert.equal(task.scope.taskId, 'PB-1');
    assert.deepEqual(task.files.map(file => file.file), ['f.txt']);
    const all = JSON.parse(cli(fx, ['-b', 'feature/PB-1-x', '--all-files', '--json']).stdout);
    assert.equal(all.scope.kind, 'branch');
    assert.deepEqual(all.files.map(file => file.file).sort(), ['f.txt', 'h.txt']);
    const forced = JSON.parse(cli(fx, ['-b', 'feature/PB-1-x', '--task', 'pb-2', '--json']).stdout);
    assert.equal(forced.scope.taskId, 'PB-2');
    assert.deepEqual(forced.files.map(file => file.file), ['h.txt']);
  } finally {
    fx.cleanup();
  }
});

test('the arbiter command prints a readable summary and fails clearly for a missing branch', () => {
  const fx = setup();
  try {
    const run = cli(fx, ['-b', 'feature/PB-1-x']);
    assert.match(run.stdout, /1 conflict region\(s\), 1 settled by develop/);
    assert.match(run.stdout, /region 1: develop-has-both/);
    const missing = cli(fx, ['-b', 'feature/PB-404-nope']);
    assert.equal(missing.status, 1);
    assert.match(missing.stdout + missing.stderr, /not found locally or on origin/);
  } finally {
    fx.cleanup();
  }
});
