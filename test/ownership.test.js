'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { simpleGit } = require('simple-git');
const { createFixture } = require('./helpers/git-fixture');
const { computeOwnership } = require('../src/git/ownership');
const { applyOwnership, describeOwnership } = require('../src/git/ownership-apply');

const PROVIDER = (listen, boot) => `<?php
namespace App\\Providers;

class EventServiceProvider
{
    protected $listen = [
        ${listen}
    ];

    // filler 1
    // filler 2
    // filler 3
    // filler 4
    // filler 5
    // filler 6
    // filler 7
    // filler 8

    public function boot()
    {
        ${boot}
    }
}
`;
const klass = (namespace, name, uses = [], body = '') => `<?php
namespace App\\${namespace};

${uses.map(use => `use App\\${use};`).join('\n')}

class ${name}
{
    ${body}
}
`;

// A branch where a REMINDERS refactor (untagged, wired into the event provider) sits next to the task's own
// dashboard (tagged), which needs an untagged Widget class
function scenario() {
  const fx = createFixture();
  fx.git('checkout', '-q', 'staging');
  fx.commit('base', {
    'composer.json': JSON.stringify({ autoload: { 'psr-4': { 'App\\': 'app/' } } }),
    'app/Providers/EventServiceProvider.php': PROVIDER('// LISTEN', '// BOOT')
  });
  fx.git('push', '-q', 'origin', 'staging');
  fx.branch('feature/PB-T1-dashboard');
  const c = {};
  c.reminders = fx.commit('reminders module', {
    'app/Repositories/ReminderRepository.php': klass('Repositories', 'ReminderRepository'),
    'app/Listeners/CreateFulfillTransaction.php': klass('Listeners', 'CreateFulfillTransaction', ['Repositories\\ReminderRepository'], 'private ReminderRepository $repo;')
  });
  c.wire = fx.commit('wire the reminders listener', {
    'app/Providers/EventServiceProvider.php': PROVIDER('\\App\\Listeners\\CreateFulfillTransaction::class => [],', '// BOOT')
  });
  c.widget = fx.commit('widget', { 'app/Kpi/Widget.php': klass('Kpi', 'Widget') });
  c.tagged = fx.commit('[PB-T1] dashboard', {
    'app/Kpi/Dashboard.php': klass('Kpi', 'Dashboard', ['Kpi\\Widget'], 'private Widget $widget;'),
    'app/Providers/EventServiceProvider.php': PROVIDER('\\App\\Listeners\\CreateFulfillTransaction::class => [],', 'Dashboard::boot();')
  });
  fx.push('feature/PB-T1-dashboard');
  fx.git('checkout', '-q', 'staging');
  return { fx, c, git: simpleGit(fx.work) };
}

const options = (git, c) => ({ git, sourceRef: 'origin/feature/PB-T1-dashboard', stagingBranch: 'staging', taskId: 'PB-T1', seeds: [{ hash: c.tagged, message: '[PB-T1] dashboard' }] });

test('a file becomes owned through the task, never through a wiring hunk of another feature (the Reminder leak)', async () => {
  const { fx, c, git } = scenario();
  try {
    const ownership = await computeOwnership(options(git, c));
    assert.deepEqual([...ownership.owned.keys()].sort(), ['app/Kpi/Dashboard.php', 'app/Kpi/Widget.php']);
    assert.match(ownership.owned.get('app/Kpi/Widget.php').reason, /referenced by app\/Kpi\/Dashboard\.php/);

    // the shared provider carries ONLY the task's hunk, not the one that wires the reminders listener
    const hunks = ownership.shared.get('app/Providers/EventServiceProvider.php').hunks;
    assert.deepEqual(hunks.map(entry => entry.commit), [c.tagged]);
    assert.ok(!ownership.providers.has(c.wire));

    const left = Object.fromEntries(ownership.leftOut.map(item => [item.file, item.reason]));
    assert.match(left['app/Repositories/ReminderRepository.php'], /not referenced by the task/);
    assert.match(left['app/Listeners/CreateFulfillTransaction.php'], /not referenced by the task/);
  } finally {
    fx.cleanup();
  }
});

test('a file added by a commit tagged for another task is not owned unless an owned file references it', async () => {
  const { fx, c, git } = scenario();
  try {
    fx.git('checkout', '-q', 'feature/PB-T1-dashboard');
    fx.commit('[PB-T9] supervision', { 'app/Kpi/Supervision.php': klass('Kpi', 'Supervision') });
    fx.push('feature/PB-T1-dashboard');
    fx.git('checkout', '-q', 'staging');
    const ownership = await computeOwnership(options(git, c));
    assert.ok(!ownership.owned.has('app/Kpi/Supervision.php'));
    assert.match(ownership.leftOut.find(item => item.file === 'app/Kpi/Supervision.php').reason, /another task \(PB-T9\)/);
  } finally {
    fx.cleanup();
  }
});

test('applying by ownership writes the owned files and only the task hunks of the shared one, as one commit', async () => {
  const { fx, c, git } = scenario();
  try {
    const ownership = await computeOwnership(options(git, c));
    fx.git('checkout', '-q', '-b', 'release/PB-T1-dashboard', 'staging');
    const result = await applyOwnership({ git, cwd: fx.work, sourceRef: 'origin/feature/PB-T1-dashboard', stagingBranch: 'staging', taskId: 'PB-T1', ownership });
    assert.equal(result.success, true, result.reason);
    assert.equal(fx.git('rev-list', '--count', 'staging..release/PB-T1-dashboard'), '1');
    const files = fx.git('ls-tree', '-r', '--name-only', 'release/PB-T1-dashboard').split('\n');
    assert.ok(files.includes('app/Kpi/Dashboard.php') && files.includes('app/Kpi/Widget.php'));
    assert.ok(!files.some(file => /Reminder|CreateFulfill/.test(file)));
    const provider = fx.git('show', 'release/PB-T1-dashboard:app/Providers/EventServiceProvider.php');
    assert.match(provider, /Dashboard::boot\(\);/);
    assert.doesNotMatch(provider, /CreateFulfillTransaction/);
    assert.match(fx.git('log', '-1', '--format=%s'), /^\[PB-T1\] files of the task \(2 owned, 1 shared/);
  } finally {
    fx.cleanup();
  }
});

test('a conflict is never resolved by the code: without the AI it stops the task, with it the AI gets the ownership lists', async () => {
  const { fx, c, git } = scenario();
  try {
    const ownership = await computeOwnership(options(git, c));
    // the release base moves the same line the task edits
    fx.git('checkout', '-q', 'staging');
    fx.commit('staging edits boot', { 'app/Providers/EventServiceProvider.php': PROVIDER('// LISTEN', 'Other::boot();') });
    const run = { git, cwd: fx.work, sourceRef: 'origin/feature/PB-T1-dashboard', stagingBranch: 'staging', taskId: 'PB-T1', ownership };

    fx.git('checkout', '-q', '-b', 'release/a', 'staging');
    const plain = await applyOwnership(run);
    assert.equal(plain.success, false);
    assert.match(plain.reason, /EventServiceProvider\.php/);
    await git.raw(['reset', '--hard', 'HEAD']);

    let seen = null;
    const stopped = await applyOwnership({ ...run, resolveFile: async ({ filePath, input }) => {
      seen = { filePath, input };
      return { stop: { resolved: false, kind: 'needs_human', reason: 'both sides changed the boot method', questions: [] } };
    } });
    assert.equal(stopped.success, false);
    assert.equal(stopped.stop.kind, 'needs_human');
    assert.equal(seen.filePath, 'app/Providers/EventServiceProvider.php');
    assert.match(seen.input.values.ownedFiles, /app\/Kpi\/Dashboard\.php/);
    assert.match(seen.input.values.sharedFiles, /EventServiceProvider\.php[\s\S]*\[PB-T1\]|EventServiceProvider\.php\n {2}- @@/);
    assert.match(seen.input.values.leftOut, /ReminderRepository\.php — not referenced by the task/);
    assert.match(seen.input.values.conflictType, /shared file: only the listed hunks belong to the task/);
    assert.equal(fx.git('rev-list', '--count', 'staging..release/a'), '0', 'nothing committed on a stop');
    assert.ok(describeOwnership(ownership).ownedFiles.includes('Widget.php'));
  } finally {
    fx.cleanup();
  }
});
