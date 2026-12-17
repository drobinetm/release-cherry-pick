'use strict';

// --mr-squash / --mr-remove-source-branch / --mr-title-prefix / --mr-description-append(-file): what reaches the MR.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const gitlab = require('../src/gitlab/client');
const { createMR, buildMrExtras, applyTitlePrefix } = require('../src/gitlab/mr-creator');

const base = { gitlab: {}, ai: { enabled: false }, release: { mrTitleFormat: '[{taskId}] {description}', mrSquash: true, mrRemoveSourceBranch: true, defaultAssignees: [], defaultLabels: [] } };

async function create(config, extra = {}) {
  const real = gitlab.createMergeRequest;
  let sent;
  gitlab.createMergeRequest = async (_config, payload) => { sent = payload; return { url: 'https://gl/mr/1', iid: 1 }; };
  try {
    await createMR(config, { sourceBranch: 'release/PB-1-x', targetBranch: 'staging', taskId: 'PB-1', description: 'Do it', commits: [], ...extra });
  } finally {
    gitlab.createMergeRequest = real;
  }
  return sent;
}

test('the title prefix goes in front of the task tag, once, and a Draft keeps "Draft: " first', async () => {
  assert.equal((await create(base, { titlePrefix: '[PRO-79]' })).title, '[PRO-79][PB-1] Do it');
  assert.equal(applyTitlePrefix('[PRO-79][PB-1] Do it', '[PRO-79]'), '[PRO-79][PB-1] Do it');
  const draft = await create(base, { titlePrefix: '[PRO-79]', aiResolved: [{ commit: 'abc1234567', message: 'x', files: [{ path: 'a.php', action: 'write', confidence: 'high', assumptions: [] }] }] });
  assert.match(draft.title, /^Draft: \[PRO-79\]\[PB-1\]/);
  assert.equal((await create(base)).title, '[PB-1] Do it');
});

test('the appended text ends the description; without it the description is as before', async () => {
  const withText = await create(base, { descriptionAppend: 'Associated tasks: PB-I9' });
  assert.match(withText.description, /\n\nAssociated tasks: PB-I9\n$/);
  assert.ok(!(await create(base)).description.includes('Associated tasks'));
});

test('squash and remove-source-branch follow the config, and false reaches the API as false', async () => {
  assert.equal((await create(base)).squash, true);
  const off = await create({ ...base, release: { ...base.release, mrSquash: false, mrRemoveSourceBranch: false } });
  assert.equal(off.squash, false);
  assert.equal(off.removeSourceBranch, false);
});

test('buildMrExtras reads the text and the file, and a missing file is a clear error', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rcp-mr-')), 'extra.md');
  fs.writeFileSync(file, 'From a file\n');
  assert.deepEqual(buildMrExtras({ mrTitlePrefix: ' [PRO-79] ', mrDescriptionAppend: 'Text', mrDescriptionAppendFile: file }), { titlePrefix: '[PRO-79]', descriptionAppend: 'Text\n\nFrom a file' });
  assert.deepEqual(buildMrExtras({}), { titlePrefix: '', descriptionAppend: '' });
  assert.throws(() => buildMrExtras({ mrDescriptionAppendFile: path.join(os.tmpdir(), 'nope-rcp-missing.md') }), /--mr-description-append-file: cannot read/);
});
