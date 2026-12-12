'use strict';

// A task file: one "TASK-ID: description [+hash]" per line; a markdown list works too and lines that are not tasks are reported.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseBranchListFile } = require('../src/git/branch-parser');

function withFile(content, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcp-tasks-'));
  const file = path.join(dir, 'tasks.txt');
  fs.writeFileSync(file, content);
  try { return fn(file); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('the classic format and a markdown list give the same tasks', () => {
  withFile('*PB-T1468*: Move reminders to core\nPB-T1424: Reminders module [+3f2a9c1]\n', file => {
    const tasks = parseBranchListFile(file);
    assert.deepEqual(tasks.map(t => [t.taskId, t.description, t.extraCommits]), [['PB-T1468', 'Move reminders to core', []], ['PB-T1424', 'Reminders module', ['3f2a9c1']]]);
  });
  withFile('- PB-T1468: Move reminders to core\n1. PB-T1424: Reminders module\n2) PB-I3297: Entities\n', file => {
    assert.deepEqual(parseBranchListFile(file).map(t => t.taskId), ['PB-T1468', 'PB-T1424', 'PB-I3297']);
  });
});

test('lines that are not tasks are warned about, comments are not', () => {
  const real = console.log;
  const lines = [];
  console.log = (...args) => lines.push(args.join(' '));
  try {
    withFile('# my tasks\nPB-1: one\nsome free text\n', file => {
      assert.equal(parseBranchListFile(file).length, 1);
    });
  } finally {
    console.log = real;
  }
  assert.match(lines.join('\n'), /1 line\(s\) of tasks\.txt are not "TASK-ID: description".*some free text/);
  assert.doesNotMatch(lines.join('\n'), /my tasks/);
});
