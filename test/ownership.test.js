'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { simpleGit } = require('simple-git');
const { createFixture } = require('./helpers/git-fixture');
const { computeOwnership, alreadyContains } = require('../src/git/ownership');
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

// (F) a file the base and the branch each introduced on their own, which the task then modified
function addAddScenario() {
  const fx = createFixture();
  fx.git('checkout', '-q', 'staging');
  fx.commit('base', { 'composer.json': '{}' });
  fx.git('push', '-q', 'origin', 'staging');
  fx.branch('feature/PB-T1-sla');
  const body = (extra = '') => `<?php\nclass Sla\n{\n    public function rule(): string\n    {\n        return 'pivots';\n    }\n${extra}}\n`;
  fx.commit('sla command (untagged)', { 'app/Sla.php': body() });
  const tagged = fx.commit('[PB-T1] incomplete pivots are within', { 'app/Sla.php': body("\n    public function incomplete(): string\n    {\n        return 'Within';\n    }\n") });
  fx.push('feature/PB-T1-sla');
  fx.git('checkout', '-q', 'staging');
  // the base evolved its own version (a timezone setting the branch never had)
  fx.commit('staging adds its own sla', { 'app/Sla.php': "<?php\nclass Sla\n{\n    protected string $timezone = 'America/Havana';\n    public function rule(): string\n    {\n        return 'staging';\n    }\n}\n" });
  fx.git('push', '-q', 'origin', 'staging');
  return { fx, tagged, git: simpleGit(fx.work) };
}

test('F: a file introduced on both sides is an add/add: 2-way input with the branch tip as THEIRS and the task\'s diffs as the delta, never a deletion', async () => {
  const { fx, tagged, git } = addAddScenario();
  try {
    const ownership = await computeOwnership({ git, sourceRef: 'origin/feature/PB-T1-sla', stagingBranch: 'staging', taskId: 'PB-T1', seeds: [{ hash: tagged, message: '[PB-T1] incomplete pivots are within' }] });
    assert.deepEqual([...ownership.addAdd], ['app/Sla.php']);

    fx.git('checkout', '-q', '-b', 'release/PB-T1-sla', 'staging');
    let seen = null;
    const result = await applyOwnership({
      git, cwd: fx.work, sourceRef: 'origin/feature/PB-T1-sla', stagingBranch: 'staging', taskId: 'PB-T1', ownership,
      resolveFile: async ({ filePath, input }) => {
        seen = { filePath, input };
        return { stop: { resolved: false, kind: 'needs_human', reason: 'too different', questions: [] } };
      }
    });
    assert.equal(result.success, false);
    assert.equal(seen.filePath, 'app/Sla.php');
    assert.match(seen.input.values.conflictType, /^add\/add \(independent versions\)/);
    assert.match(seen.input.values.theirsContent, /return 'Within';/, 'THEIRS is the branch tip version');
    assert.doesNotMatch(seen.input.values.theirsContent, /deletes the file/);
    assert.match(seen.input.values.oursContent, /America\/Havana/, 'OURS keeps the base-only timezone');
    assert.match(seen.input.delta, /# commit [0-9a-f]{9} \[PB-T1\] incomplete pivots are within/);
    assert.match(seen.input.delta, /\+\s+return 'Within';/, 'the delta is what the task changed');
    assert.deepEqual(result.notApplicable, []);
  } finally {
    fx.cleanup();
  }
});

test('a hunk that cannot be located is reported as not applicable and never becomes a deletion', async () => {
  const { fx, tagged, git } = addAddScenario();
  try {
    const ownership = await computeOwnership({ git, sourceRef: 'origin/feature/PB-T1-sla', stagingBranch: 'staging', taskId: 'PB-T1', seeds: [{ hash: tagged, message: '[PB-T1] incomplete pivots are within' }] });
    ownership.addAdd.clear(); // pretend it is a plain shared file: the hunk has no place to land on an empty base
    fx.git('checkout', '-q', '-b', 'release/PB-T1-sla', 'staging');
    let seen = null;
    const result = await applyOwnership({
      git, cwd: fx.work, sourceRef: 'origin/feature/PB-T1-sla', stagingBranch: 'staging', taskId: 'PB-T1', ownership,
      resolveFile: async ({ input }) => { seen = input; return { stop: { resolved: false, kind: 'needs_human', reason: 'x', questions: [] } }; }
    });
    assert.equal(result.success, false);
    assert.equal(result.notApplicable.length, 1);
    assert.match(result.notApplicable[0].reason, /not in the file/);
    assert.doesNotMatch(seen.values.theirsContent, /deletes the file/);
    assert.match(seen.values.theirsContent, /class Sla/);
  } finally {
    fx.cleanup();
  }
});

test('"already present" needs the added lines together, not just each one somewhere: common lines never hide a real change', () => {
  const before = 'a\nb\n';
  const after = 'a\nreturn;\n}\nb\n';
  // every added line exists in the state, but not as the same consecutive block
  assert.equal(alreadyContains('x\nreturn;\ny\n}\n', before, after), false);
  assert.equal(alreadyContains('x\nreturn;\n}\ny\n', before, after), true);
  assert.equal(alreadyContains('anything', 'same\n', 'same\n'), false, 'nothing added: not a reason to skip silently');
});

test('an add/add file with no AI stops the task naming the file, and a file missing on the tip is reported as not applicable', async () => {
  const { fx, tagged, git } = addAddScenario();
  try {
    const ownership = await computeOwnership({ git, sourceRef: 'origin/feature/PB-T1-sla', stagingBranch: 'staging', taskId: 'PB-T1', seeds: [{ hash: tagged, message: '[PB-T1] incomplete pivots are within' }] });
    fx.git('checkout', '-q', '-b', 'release/PB-T1-sla', 'staging');
    const plain = await applyOwnership({ git, cwd: fx.work, sourceRef: 'origin/feature/PB-T1-sla', stagingBranch: 'staging', taskId: 'PB-T1', ownership });
    assert.equal(plain.success, false);
    assert.match(plain.reason, /app\/Sla\.php/);
    assert.equal(fx.git('rev-list', '--count', 'staging..release/PB-T1-sla'), '0');

    // the file is not on the tip of the source any more: reported, never silently dropped
    const gone = await applyOwnership({ git, cwd: fx.work, sourceRef: 'staging~1', stagingBranch: 'staging', taskId: 'PB-T1', ownership });
    assert.ok(gone.notApplicable.some(item => item.file === 'app/Sla.php' && /does not exist on the task branch tip/.test(item.reason)));
  } finally {
    fx.cleanup();
  }
});
