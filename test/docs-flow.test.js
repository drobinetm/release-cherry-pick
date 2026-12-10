'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ReleaseStatus = require('../src/git/release-status');
const { planDocs, describeDocsPrompt, offerDocs } = require('../src/doc/docs-flow');
const { START, END, upsertManagedBlock } = require('../src/doc/managed-block');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'rcp-docs-'));
}

function status(taskId = 'PB-1') {
  const releaseStatus = new ReleaseStatus();
  releaseStatus.markProcede(taskId, `release/${taskId}-x`, null);
  return releaseStatus;
}

// Records the question and answers it
function asker(answer = true) {
  const calls = [];
  const ask = async (message, defaultAnswer) => {
    calls.push({ message, defaultAnswer });
    return answer;
  };
  return { ask, calls };
}

const read = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8');
const count = (text, needle) => text.split(needle).length - 1;

test('neither file exists: asks "Generate AGENTS.md and RPD.md?" and creates both', async () => {
  const dir = tempDir();
  try {
    const { ask, calls } = asker();
    const written = await offerDocs({ cwd: dir, releaseStatus: status(), ask });

    assert.deepEqual(calls.map(c => c.message), ['Generate AGENTS.md and RPD.md?']);
    assert.deepEqual(written, [
      { file: 'AGENTS.md', result: 'generated' },
      { file: 'RPD.md', result: 'generated' }
    ]);
    assert.match(read(dir, 'AGENTS.md'), /^# AGENTS\.md - Project Guidelines/);
    assert.match(read(dir, 'RPD.md'), /PB-1/);
    assert.equal(count(read(dir, 'RPD.md'), START), 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('both files exist: asks "Modify AGENTS.md and RPD.md?" and only touches the managed block', async () => {
  const dir = tempDir();
  try {
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# My agents\n\nHand-written rules.\n');
    fs.writeFileSync(path.join(dir, 'RPD.md'), '# My RPD\n\nHand-written notes.\n');
    const { ask, calls } = asker();
    const written = await offerDocs({ cwd: dir, releaseStatus: status('PB-7'), ask });

    assert.deepEqual(calls.map(c => c.message), ['Modify AGENTS.md and RPD.md?']);
    assert.equal(calls[0].defaultAnswer, false, 'changing existing files is opt-in');
    assert.deepEqual(written.map(w => w.result), ['updated', 'updated']);

    const agents = read(dir, 'AGENTS.md');
    const rpd = read(dir, 'RPD.md');
    assert.ok(agents.startsWith('# My agents\n\nHand-written rules.\n'));
    assert.ok(rpd.startsWith('# My RPD\n\nHand-written notes.\n'));
    assert.match(rpd, /PB-7/);
    assert.equal(count(agents, START), 1);
    assert.equal(count(rpd, END), 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('only RPD.md exists: one question, each file with its own wording', async () => {
  const dir = tempDir();
  try {
    fs.writeFileSync(path.join(dir, 'RPD.md'), '# Mine\n');
    const { ask, calls } = asker();
    const written = await offerDocs({ cwd: dir, releaseStatus: status(), ask });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].message, 'Generate AGENTS.md and modify RPD.md?');
    assert.deepEqual(written, [
      { file: 'AGENTS.md', result: 'generated' },
      { file: 'RPD.md', result: 'updated' }
    ]);
    assert.ok(read(dir, 'RPD.md').startsWith('# Mine\n'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('only AGENTS.md exists: "Modify AGENTS.md and generate RPD.md?"', async () => {
  const dir = tempDir();
  try {
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Mine\n');
    const { ask, calls } = asker();
    await offerDocs({ cwd: dir, releaseStatus: status(), ask });

    assert.equal(calls[0].message, 'Modify AGENTS.md and generate RPD.md?');
    assert.ok(fs.existsSync(path.join(dir, 'RPD.md')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('answering no writes nothing', async () => {
  const dir = tempDir();
  try {
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'untouched\n');
    const { ask } = asker(false);
    assert.deepEqual(await offerDocs({ cwd: dir, releaseStatus: status(), ask }), []);
    assert.equal(read(dir, 'AGENTS.md'), 'untouched\n');
    assert.ok(!fs.existsSync(path.join(dir, 'RPD.md')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('re-running is idempotent: the managed block is replaced, never duplicated', async () => {
  const dir = tempDir();
  try {
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Mine\n');
    fs.writeFileSync(path.join(dir, 'RPD.md'), '# Mine\n');
    const { ask } = asker();
    await offerDocs({ cwd: dir, releaseStatus: status('PB-1'), ask });
    const agentsOnce = read(dir, 'AGENTS.md');
    await offerDocs({ cwd: dir, releaseStatus: status('PB-2'), ask });

    assert.equal(read(dir, 'AGENTS.md'), agentsOnce);
    const rpd = read(dir, 'RPD.md');
    assert.equal(count(rpd, START), 1);
    assert.match(rpd, /PB-2/);
    assert.doesNotMatch(rpd, /PB-1\b/, 'the block carries this run\'s data, not the previous one');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a file generated by the tool is later modified in place', async () => {
  const dir = tempDir();
  try {
    const { ask, calls } = asker();
    await offerDocs({ cwd: dir, releaseStatus: status('PB-1'), ask });
    await offerDocs({ cwd: dir, releaseStatus: status('PB-2'), ask });

    assert.equal(calls[1].message, 'Modify AGENTS.md and RPD.md?');
    assert.equal(count(read(dir, 'RPD.md'), START), 1);
    assert.match(read(dir, 'RPD.md'), /PB-2/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('unbalanced markers are reported and the file is left alone', async () => {
  const dir = tempDir();
  try {
    const broken = `# Mine\n${START}\nno end marker\n`;
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), broken);
    fs.writeFileSync(path.join(dir, 'RPD.md'), '# Mine\n');
    const { ask } = asker();
    const written = await offerDocs({ cwd: dir, releaseStatus: status(), ask });

    assert.deepEqual(written.map(w => w.result), ['failed', 'updated']);
    assert.equal(read(dir, 'AGENTS.md'), broken);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('planDocs decides per file and describeDocsPrompt words each case', () => {
  const only = (...present) => planDocs('/x', (p) => present.includes(path.basename(p)));
  assert.equal(describeDocsPrompt(only()), 'Generate AGENTS.md and RPD.md?');
  assert.equal(describeDocsPrompt(only('AGENTS.md', 'RPD.md')), 'Modify AGENTS.md and RPD.md?');
  assert.equal(describeDocsPrompt(only('AGENTS.md')), 'Modify AGENTS.md and generate RPD.md?');
  assert.equal(describeDocsPrompt(only('RPD.md')), 'Generate AGENTS.md and modify RPD.md?');
  // PRD.md is not the tool's file: it never counts as RPD.md
  assert.equal(describeDocsPrompt(only('PRD.md')), 'Generate AGENTS.md and RPD.md?');
});

test('upsertManagedBlock keeps text before and after the block', () => {
  const existing = `intro\n\n${START}\nold\n${END}\n\noutro\n`;
  const updated = upsertManagedBlock(existing, 'new');
  assert.equal(updated, `intro\n\n${START}\nnew\n${END}\n\noutro\n`);
  assert.equal(upsertManagedBlock(updated, 'new'), updated);
});
