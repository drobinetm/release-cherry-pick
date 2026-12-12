'use strict';

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { simpleGit } = require('simple-git');
const { createFixture } = require('./helpers/git-fixture');
const { computeOwnership, alreadyContains } = require('../src/git/ownership');
const { applyOwnership, describeOwnership, missingPromised, promisedIdentifiers } = require('../src/git/ownership-apply');
const { collectNeeds } = require('../src/git/missing-commits');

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

// (G) shared hunks that come from INTERMEDIATE commits and do not apply onto the branch point
const ROLES = (extra = '') => `<?php\nnamespace App;\n\nclass Roles\n{\n    const ADMIN = 'admin';\n    const AGENT = 'agent';\n${extra}}\n`;
function rolesScenario() {
  const fx = createFixture();
  fx.git('checkout', '-q', 'staging');
  fx.commit('base', { 'composer.json': JSON.stringify({ autoload: { 'psr-4': { 'App\\': 'app/' } } }), 'app/Roles.php': ROLES() });
  fx.git('push', '-q', 'origin', 'staging');
  fx.branch('feature/PB-T1-roles');
  fx.commit('manager role', { 'app/Roles.php': ROLES("    const MANAGER = 'manager';\n") });
  fx.commit('executive account role', { 'app/Roles.php': ROLES("    const MANAGER = 'manager';\n    const EXECUTIVE_ACCOUNT = 'executive_account';\n") });
  const tagged = fx.commit('[PB-T1] dashboard for executives', { 'app/Kpi/Dash.php': '<?php\nnamespace App\\Kpi;\n\nuse App\\Roles;\n\nclass Dash\n{\n    public function role()\n    {\n        return Roles::EXECUTIVE_ACCOUNT;\n    }\n}\n' });
  fx.push('feature/PB-T1-roles');
  fx.git('checkout', '-q', 'staging');
  fx.commit('staging adds a supervisor', { 'app/Roles.php': ROLES("    const SUPERVISOR = 'supervisor';\n") });
  fx.git('push', '-q', 'origin', 'staging');
  return { fx, tagged, git: simpleGit(fx.work) };
}
const rolesOwnership = (git, tagged) => computeOwnership({ git, sourceRef: 'origin/feature/PB-T1-roles', stagingBranch: 'staging', taskId: 'PB-T1', seeds: [{ hash: tagged, message: '[PB-T1] dashboard for executives' }] });
const applyRoles = (fx, git, ownership, extra) => applyOwnership({ git, cwd: fx.work, sourceRef: 'origin/feature/PB-T1-roles', stagingBranch: 'staging', taskId: 'PB-T1', ownership, ...extra });

test('G: hunks that do not apply onto the branch point reach the model as raw diffs with the tip version, never an empty delta', async () => {
  const { fx, tagged, git } = rolesScenario();
  try {
    const ownership = await rolesOwnership(git, tagged);
    assert.equal(ownership.shared.get('app/Roles.php').hunks.length, 1);
    fx.git('checkout', '-q', '-b', 'release/PB-T1-roles', 'staging');
    let seen = null;
    const result = await applyRoles(fx, git, ownership, { resolveFile: async ({ input }) => {
      seen = input;
      return { stop: { resolved: false, kind: 'needs_human', reason: 'x', questions: [] } };
    } });
    assert.equal(result.success, false);
    assert.match(seen.delta, /# commit [0-9a-f]{9} executive account role/);
    assert.match(seen.delta, /\+\s+const EXECUTIVE_ACCOUNT/);
    assert.match(seen.values.theirsContent, /EXECUTIVE_ACCOUNT/, 'THEIRS is the branch tip version');
    assert.match(seen.values.commitMessage, /task's intent; they may not apply literally/);
    assert.equal(result.notApplicable.length, 1);
  } finally {
    fx.cleanup();
  }
});

test('G: an answer that drops a promised hunk is rejected, retried once with the feedback, and then left to a person', async () => {
  const { fx, tagged, git } = rolesScenario();
  try {
    const ownership = await rolesOwnership(git, tagged);
    fx.git('checkout', '-q', '-b', 'release/PB-T1-roles', 'staging');
    const prompts = [];
    // a model that says "resolved" keeping OURS and nothing of the task
    const lazy = async ({ filePath, input }) => {
      prompts.push(input.values.commitMessage);
      fs.writeFileSync(path.join(fx.work, filePath), input.ours);
      await git.raw(['add', filePath]);
      return { entry: { action: 'write', file: filePath } };
    };
    const result = await applyRoles(fx, git, ownership, { resolveFile: lazy });
    assert.equal(prompts.length, 2, 'one retry, no more');
    assert.match(prompts[1], /YOUR PREVIOUS ANSWER WAS REJECTED: promised hunk [0-9a-f]{9} app\/Roles\.php not present in the result: .*EXECUTIVE_ACCOUNT/);
    assert.equal(result.success, false);
    assert.equal(result.pending.length, 1);
    assert.match(result.pending[0].reason, /promised hunk .* not present in the result/);
    assert.equal(fs.readFileSync(path.join(fx.work, 'app/Roles.php'), 'utf8'), fx.git('show', 'HEAD:app/Roles.php') + '\n', 'the file is back as on the release');

    // a model that ports the intent is accepted on the retry
    const good = async ({ filePath, input }) => {
      const answer = prompts.length === 2 ? input.ours : input.ours.replace("const AGENT = 'agent';", "const AGENT = 'agent';\n    const EXECUTIVE_ACCOUNT = 'executive_account';");
      prompts.push('x');
      fs.writeFileSync(path.join(fx.work, filePath), answer);
      await git.raw(['add', filePath]);
      return { entry: { action: 'write', file: filePath } };
    };
    const second = await applyRoles(fx, git, ownership, { resolveFile: good });
    assert.equal(second.success, true, second.reason);
    assert.match(fx.git('show', 'HEAD:app/Roles.php'), /EXECUTIVE_ACCOUNT/);
  } finally {
    fx.cleanup();
  }
});

test('G: every conflicted file is processed; the resolved ones are committed and the pending ones stay as on the base', async () => {
  const { fx, tagged, git } = rolesScenario();
  try {
    fx.git('checkout', '-q', 'feature/PB-T1-roles');
    fx.commit('[PB-T1] second shared file', { 'app/Other.php': '<?php\nclass Other {}\n' });
    fx.push('feature/PB-T1-roles');
    fx.git('checkout', '-q', 'staging');
    fx.commit('staging has its own Other', { 'app/Other.php': '<?php\nclass Other { /* staging */ }\n' });
    fx.git('push', '-q', 'origin', 'staging');
    const ownership = await computeOwnership({ git, sourceRef: 'origin/feature/PB-T1-roles', stagingBranch: 'staging', taskId: 'PB-T1', seeds: [
      { hash: tagged, message: '[PB-T1] dashboard' }, { hash: fx.git('rev-parse', 'origin/feature/PB-T1-roles'), message: '[PB-T1] second shared file' }
    ] });
    fx.git('checkout', '-q', '-b', 'release/PB-T1-roles', 'staging');
    const calls = [];
    const resolveFile = async ({ filePath, input }) => {
      calls.push(filePath);
      if (filePath === 'app/Other.php') return { stop: { resolved: false, kind: 'needs_human', reason: 'both sides changed Other', questions: ['Which Other wins?'] } };
      const fixed = input.ours.replace("const AGENT = 'agent';", "const AGENT = 'agent';\n    const EXECUTIVE_ACCOUNT = 'executive_account';");
      fs.writeFileSync(path.join(fx.work, filePath), fixed);
      await git.raw(['add', filePath]);
      return { entry: { action: 'write', file: filePath } };
    };
    const result = await applyRoles(fx, git, ownership, { resolveFile, keepPartial: true });
    assert.deepEqual(calls.sort(), ['app/Other.php', 'app/Roles.php'], 'the first needs_human does not stop the rest');
    assert.equal(result.success, false);
    assert.equal(result.partial, true);
    assert.deepEqual(result.wiring, ['app/Roles.php']);
    assert.deepEqual(result.pending.map(item => item.file), ['app/Other.php']);
    assert.deepEqual(result.pending[0].questions, ['Which Other wins?']);
    assert.match(fx.git('log', '-1', '--format=%s'), /partial: 1 file\(s\) still pending/);
    assert.match(fx.git('show', 'HEAD:app/Roles.php'), /EXECUTIVE_ACCOUNT/);
    assert.match(fx.git('show', 'HEAD:app/Other.php'), /staging/, 'the pending file is as on the base');
  } finally {
    fx.cleanup();
  }
});

test('G: after applying, a class constant an owned file uses must exist in the release tree, else the task needs the commit that defines it', async () => {
  const { fx, tagged, git } = rolesScenario();
  try {
    const ownership = await rolesOwnership(git, tagged);
    ownership.shared.delete('app/Roles.php'); // the hunk that defines the constant never made it
    fx.git('checkout', '-q', '-b', 'release/PB-T1-roles', 'staging');
    const result = await applyRoles(fx, git, ownership);
    assert.equal(result.success, false);
    assert.equal(result.stop.kind, 'needs_dependency');
    assert.deepEqual(result.stop.missingSymbols, ['EXECUTIVE_ACCOUNT']);
    assert.match(result.reason, /Roles::EXECUTIVE_ACCOUNT \(used by app\/Kpi\/Dash\.php\)/);
    assert.equal(fx.git('rev-list', '--count', 'staging..release/PB-T1-roles'), '0', 'nothing is committed');
  } finally {
    fx.cleanup();
  }
});

// The second pass starts clean, a dependency stop survives the decision step, declining leaves a clean index, and a kept
// partial branch never holds a file that uses an undefined constant
function twoFilesScenario() {
  const s = rolesScenario();
  const { fx } = s;
  fx.git('checkout', '-q', 'feature/PB-T1-roles');
  fx.commit('[PB-T1] second shared file', { 'app/Other.php': '<?php\nclass Other {}\n' });
  fx.push('feature/PB-T1-roles');
  fx.git('checkout', '-q', 'staging');
  fx.commit('staging has its own Other', { 'app/Other.php': '<?php\nclass Other { /* staging */ }\n' });
  fx.git('push', '-q', 'origin', 'staging');
  return s;
}
const twoFilesOwnership = (fx, git, tagged) => computeOwnership({ git, sourceRef: 'origin/feature/PB-T1-roles', stagingBranch: 'staging', taskId: 'PB-T1', seeds: [
  { hash: tagged, message: '[PB-T1] dashboard' }, { hash: fx.git('rev-parse', 'origin/feature/PB-T1-roles'), message: '[PB-T1] second shared file' }
] });
const portRole = (input) => input.ours.replace("const AGENT = 'agent';", "const AGENT = 'agent';\n    const EXECUTIVE_ACCOUNT = 'executive_account';");

test('the rejection feedback of a retry does not leak into the next pass', async () => {
  const { fx, tagged, git } = rolesScenario();
  try {
    const ownership = await rolesOwnership(git, tagged);
    fx.git('checkout', '-q', '-b', 'release/PB-T1-roles', 'staging');
    const seen = [];
    const resolveFile = async ({ filePath, input, decisive }) => {
      seen.push({ decisive: Boolean(decisive), message: input.values.commitMessage });
      if (!decisive) {
        fs.writeFileSync(path.join(fx.work, filePath), input.ours); // drops the promised hunk, twice
        await git.raw(['add', filePath]);
        return { entry: { action: 'write', file: filePath } };
      }
      return { stop: { resolved: false, kind: 'needs_human', reason: 'x', questions: [] } };
    };
    // first pass: the lazy answer is rejected and retried; it ends pending as needs_human, then the person delegates
    await applyRoles(fx, git, ownership, { resolveFile, decide: async (items) => Object.fromEntries(items.map(item => [item.file, { mode: 'decide' }])) });
    const decisivePass = seen.filter(call => call.decisive);
    assert.equal(decisivePass.length, 1);
    assert.doesNotMatch(decisivePass[0].message, /PREVIOUS ANSWER WAS REJECTED/);
    assert.match(seen[1].message, /PREVIOUS ANSWER WAS REJECTED/, 'the retry itself carries it');
  } finally {
    fx.cleanup();
  }
});

test('a dependency stop is not turned into a plain needs_human by the decision step', async () => {
  const { fx, tagged, git } = twoFilesScenario();
  try {
    const ownership = await twoFilesOwnership(fx, git, tagged);
    fx.git('checkout', '-q', '-b', 'release/PB-T1-roles', 'staging');
    const resolveFile = async ({ filePath }) => (filePath === 'app/Other.php'
      ? { stop: { resolved: false, kind: 'needs_dependency', reason: 'needs Thing', missingSymbols: ['Thing'], needsCommits: [], file: filePath, files: [] } }
      : { stop: { resolved: false, kind: 'needs_human', reason: 'unsure', questions: ['?'] } });
    const result = await applyRoles(fx, git, ownership, { resolveFile, decide: async (items) => Object.fromEntries(items.map(item => [item.file, { mode: 'leave' }])) });
    assert.equal(result.success, false);
    assert.equal(result.stop.kind, 'needs_dependency');
    assert.deepEqual(result.stop.missingSymbols, ['Thing']);
    assert.deepEqual(result.pending.map(item => item.file).sort(), ['app/Other.php', 'app/Roles.php']);
  } finally {
    fx.cleanup();
  }
});

test('declining the AI decisions puts those files back and keeps only the other resolved ones in a clean partial commit', async () => {
  const { fx, tagged, git } = twoFilesScenario();
  try {
    const ownership = await twoFilesOwnership(fx, git, tagged);
    fx.git('checkout', '-q', '-b', 'release/PB-T1-roles', 'staging');
    const resolveFile = async ({ filePath, input, decisive }) => {
      if (filePath === 'app/Other.php' && !decisive) return { stop: { resolved: false, kind: 'needs_human', reason: 'unsure', questions: [] } };
      const content = filePath === 'app/Roles.php' ? portRole(input) : input.ours.replace('/* staging */', '/* staging */ /* task */');
      fs.writeFileSync(path.join(fx.work, filePath), content);
      await git.raw(['add', filePath]);
      return { entry: { path: filePath, action: 'write', decisive: Boolean(decisive), report: {} } };
    };
    const result = await applyRoles(fx, git, ownership, {
      resolveFile, keepPartial: true,
      decide: async (items) => Object.fromEntries(items.map(item => [item.file, { mode: 'decide' }])),
      confirmDecisions: async () => false
    });
    assert.equal(result.partial, true);
    assert.deepEqual(result.pending.map(item => item.file), ['app/Other.php']);
    assert.match(fx.git('show', 'HEAD:app/Roles.php'), /EXECUTIVE_ACCOUNT/);
    assert.doesNotMatch(fx.git('show', 'HEAD:app/Other.php'), /task/, 'the declined decision is back to the base');
    assert.equal(fx.git('status', '--porcelain'), '', 'nothing staged or modified is left behind');
  } finally {
    fx.cleanup();
  }
});

test('a kept partial branch does not hold a file that uses a constant the release does not define', async () => {
  const { fx, tagged, git } = twoFilesScenario();
  try {
    const ownership = await twoFilesOwnership(fx, git, tagged);
    ownership.shared.delete('app/Roles.php'); // the hunk that defines EXECUTIVE_ACCOUNT never comes
    fx.git('checkout', '-q', '-b', 'release/PB-T1-roles', 'staging');
    const resolveFile = async () => ({ stop: { resolved: false, kind: 'needs_human', reason: 'unsure', questions: [] } });
    const result = await applyRoles(fx, git, ownership, { resolveFile, keepPartial: true });
    // the owned Dash.php (uses Roles::EXECUTIVE_ACCOUNT) is applied cleanly; Other.php is pending
    assert.deepEqual(result.pending.map(item => item.file).sort(), ['app/Kpi/Dash.php', 'app/Other.php']);
    assert.match(result.pending.find(item => item.file === 'app/Kpi/Dash.php').reason, /uses Roles::EXECUTIVE_ACCOUNT, which is not defined/);
    assert.equal(fx.git('status', '--porcelain'), '');
    assert.equal(result.partial, false, 'nothing is left to keep');
  } finally {
    fx.cleanup();
  }
});

test('a dependency-stopped file is offered like the others; once it is resolved its stop does not outlive it', async () => {
  const { fx, tagged, git } = twoFilesScenario();
  try {
    const ownership = await twoFilesOwnership(fx, git, tagged);
    fx.git('checkout', '-q', '-b', 'release/PB-T1-roles', 'staging');
    const resolveFile = async ({ filePath, input, decisive, humanAnswer }) => {
      if (filePath === 'app/Other.php') {
        if (!decisive && !humanAnswer) return { stop: { resolved: false, kind: 'needs_dependency', reason: 'needs Thing', missingSymbols: ['Thing'], needsCommits: [], file: filePath, files: [] } };
        fs.writeFileSync(path.join(fx.work, filePath), input.ours.replace('/* staging */', '/* staging */ /* task */'));
        await git.raw(['add', filePath]);
        return { entry: { path: filePath, action: 'write', decisive: Boolean(decisive), report: {} } };
      }
      return { stop: { resolved: false, kind: 'needs_human', reason: 'unsure', questions: ['?'] } };
    };
    let offered = null;
    const result = await applyRoles(fx, git, ownership, { resolveFile, decide: async (items) => {
      offered = items.map(item => item.file).sort();
      return Object.fromEntries(items.map(item => [item.file, item.file === 'app/Other.php' ? { mode: 'answer', answer: 'ignore Thing' } : { mode: 'leave' }]));
    } });
    assert.deepEqual(offered, ['app/Other.php', 'app/Roles.php'], 'dependency stops are part of the decision screen');
    assert.deepEqual(result.pending.map(item => item.file), ['app/Roles.php']);
    assert.equal(result.stop.kind, 'needs_human', 'the stale dependency stop of the resolved file is gone');
  } finally {
    fx.cleanup();
  }
});

// The promised-hunk check looks at the NET effect, not at every word a hunk ever added
const hunkOf = (adds, removes = []) => ({ commit: 'c', hunk: { header: '@@ -1,1 +1,1 @@', lines: [...removes.map(text => ({ type: '-', text })), ...adds.map(text => ({ type: '+', text }))] } });
const orderOf = (...hashes) => new Map(hashes.map((hash, index) => [hash, index]));

test('net effect: what a later task hunk removes, or the source tip no longer has, is never required', () => {
  const first = { ...hunkOf(['    private FakeAlertsPort $alerts;']), commit: 'a' };
  const second = { ...hunkOf(['    private EloquentAlerts $alerts;'], ['    private FakeAlertsPort $alerts;']), commit: 'b' };
  const answer = '<?php\nclass X { private EloquentAlerts $alerts; }\n';
  const order = orderOf('a', 'b');
  assert.deepEqual(missingPromised([first, second], answer, '<?php\nclass X {}\n', { order }), [], 'superseded by a later hunk');
  assert.equal(missingPromised([first], answer, '<?php\nclass X {}\n', { order })[0].missing[0], 'FakeAlertsPort', 'alone it is still promised');
  // the final version of the file on the tip does not have it either
  assert.deepEqual(missingPromised([first], answer, '<?php\nclass X {}\n', { tip: answer, order }), []);
  // a human-readable label is not an identifier; a route name is
  const label = hunkOf(["    'label' => 'Ejecutivo de Cuentas',", "    'route' => 'kpi-dashboard.show',"]);
  const promised = promisedIdentifiers(label.hunk, '<?php\n');
  assert.ok(promised.includes('kpi-dashboard.show'));
  assert.ok(!promised.some(id => /Ejecutivo|Cuentas/.test(id)), promised.join(','));
});

test('a hunk that only reformats (a line split in two, tabs turned into spaces) promises nothing; a word it really introduces is still promised', () => {
  const reformat = hunkOf([
    '    /**', '     * @return mixed', '     */',
    '    if (',
    '        ((Carbon::parse($reminder->hour))->diffinMinutes(Carbon::now()) == 0)',
    '    ) {',
    '    $reminders = Reminder::whereState(RemindersState::ABIERTO)'
  ], [
    '\t/**', '\t * @return mixed', '\t */',
    '\tif (((Carbon::parse($reminder->hour))->diffinMinutes(Carbon::now()) == 0)',
    '\t) {',
    "\t$reminders = Reminder::where('state', 'Abierto')"
  ]);
  const promised = promisedIdentifiers(reformat.hunk, '<?php\n');
  assert.ok(!promised.includes('mixed') && !promised.includes('diffinMinutes'), promised.join(','));
  assert.ok(promised.includes('whereState') && promised.includes('RemindersState'), promised.join(','));
});

test('a creation hunk of a file the base already has is not a task hunk, even when it mentions an owned class', async () => {
  const fx = createFixture();
  try {
    fx.git('checkout', '-q', 'staging');
    fx.commit('base', { 'composer.json': JSON.stringify({ autoload: { 'psr-4': { 'App\\': 'app/' } } }) });
    fx.git('push', '-q', 'origin', 'staging');
    fx.branch('feature/PB-T1-prov');
    // the branch CREATES the provider (and registers other features' things plus Dash); staging has its own later
    fx.commit('provider created with many registrations', { 'app/Providers/AppProvider.php': '<?php\nclass AppProvider {\n    public function register() {\n        $this->app->bind(Dash::class);\n        $this->app->bind(ReminderRepository::class);\n    }\n}\n' });
    const tagged = fx.commit('[PB-T1] dashboard', { 'app/Kpi/Dash.php': '<?php\nnamespace App\\Kpi;\nclass Dash {}\n' });
    fx.push('feature/PB-T1-prov');
    fx.git('checkout', '-q', 'staging');
    fx.commit('staging has its own provider', { 'app/Providers/AppProvider.php': '<?php\nclass AppProvider {\n    public function register() {}\n}\n' });
    fx.git('push', '-q', 'origin', 'staging');
    const ownership = await computeOwnership({ git: simpleGit(fx.work), sourceRef: 'origin/feature/PB-T1-prov', stagingBranch: 'staging', taskId: 'PB-T1', seeds: [{ hash: tagged, message: '[PB-T1] dashboard' }] });
    assert.ok(ownership.owned.has('app/Kpi/Dash.php'));
    assert.ok(!ownership.shared.has('app/Providers/AppProvider.php'), 'the creation hunk brings other features\' bindings');
  } finally {
    fx.cleanup();
  }
});

test('an answer that imports a class that exists nowhere is rejected and retried', async () => {
  const { fx, tagged, git } = rolesScenario();
  try {
    const ownership = await rolesOwnership(git, tagged);
    fx.git('checkout', '-q', '-b', 'release/PB-T1-roles', 'staging');
    const messages = [];
    const resolveFile = async ({ filePath, input }) => {
      messages.push(input.values.commitMessage);
      const ported = input.ours.replace("const AGENT = 'agent';", "const AGENT = 'agent';\n    const EXECUTIVE_ACCOUNT = 'executive_account';");
      const content = messages.length === 1 ? ported.replace('namespace App;', 'namespace App;\n\nuse App\\Reminders\\ReminderRepository;') : ported;
      fs.writeFileSync(path.join(fx.work, filePath), content);
      await git.raw(['add', filePath]);
      return { entry: { path: filePath, action: 'write', report: {} } };
    };
    const result = await applyRoles(fx, git, ownership, { resolveFile });
    assert.equal(messages.length, 2);
    assert.match(messages[1], /the answer imports App\\Reminders\\ReminderRepository, which does not exist on the release branch/);
    assert.equal(result.success, true, result.reason);
    assert.doesNotMatch(fx.git('show', 'HEAD:app/Roles.php'), /ReminderRepository/);
  } finally {
    fx.cleanup();
  }
});

test('a path built from a model-written class name is only probed on disk inside the repository', () => {
  const { isInsideRepo } = require('../src/git/ownership-apply');
  assert.equal(isInsideRepo('/repo', 'app/Kpi/Dash.php'), true);
  for (const outside of ['../etc/passwd', 'app/../../etc/passwd', '/etc/passwd', '.', '']) assert.equal(isInsideRepo('/repo', outside), false, outside);
});

test('a missing prerequisite the model could not name is searched by what the task hunks add', async () => {
  const { fx, tagged, git } = rolesScenario();
  try {
    const ownership = await rolesOwnership(git, tagged);
    fx.git('checkout', '-q', '-b', 'release/PB-T1-roles', 'staging');
    const resolveFile = async ({ filePath }) => ({ stop: { resolved: false, kind: 'needs_dependency', reason: 'depends on unreleased work', missingSymbols: [], missingFiles: [], needsCommits: [], file: filePath, files: [] } });
    const result = await applyRoles(fx, git, ownership, { resolveFile });
    assert.equal(result.stop.kind, 'needs_dependency');
    assert.ok(result.stop.needsCommits.includes('text:EXECUTIVE_ACCOUNT'), result.stop.needsCommits.join(','));
    assert.deepEqual(collectNeeds({ needsCommits: ['text:kpi-dashboard.show'] }), [{ label: 'kpi-dashboard.show', search: 'kpi-dashboard.show' }]);
  } finally {
    fx.cleanup();
  }
});
