'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { scenario } = require('./helpers/closure-scenario');
const { createFixture } = require('./helpers/git-fixture');
const { simpleGit } = require('simple-git');
const { computeTaskClosure, describeClosure, classify, DEFAULT_THRESHOLDS } = require('../src/git/closure');
const { extractViewReferences, extractConfigReferences, referencesOf, pathIndex } = require('../src/git/references');
const { expandCommitsWithClosure } = require('../src/workflow/closure-flow');
const ReleaseStatus = require('../src/git/release-status');

const seeds = (c) => [{ hash: c.tagged, message: '[PB-9] dashboard' }];
const reasons = (closure) => Object.fromEntries(closure.candidates.map(entry => [entry.hash, entry.reason]));

test('the closure adds what the task needs even when the commits carry no task ID', async () => {
  const { fx, c, git } = scenario();
  try {
    const closure = await computeTaskClosure({ git, sourceRef: 'origin/feature/PB-9-x', stagingBranch: 'staging', taskId: 'PB-9', seeds: seeds(c) });
    const by = reasons(closure);

    assert.equal(by[c.tagged], 'tagged');
    assert.equal(by[c.engine], 'file-closure', 'adds the class the task references');
    assert.equal(by[c.styles], 'file-closure', 'adds the Blade partial the task includes');
    assert.equal(by[c.touch], 'file-closure', 'untagged commit touching the same file');
    assert.equal(by[c.helper], 'needed-by', 'tagged for another task but its class is needed');
    assert.equal(by[c.other], 'other-task', 'unrelated work of another task stays out');
    assert.equal(closure.entries.some(e => e.hash === c.other), false);

    // history order is kept
    assert.deepEqual(closure.entries.map(e => e.hash), [c.engine, c.tagged, c.styles, c.helper, c.touch]);
    assert.match(closure.entries.find(e => e.hash === c.engine).detail, /adds app\/Kpi\/Engine\.php, referenced by app\/Http\/Dash\.php/);
    assert.match(describeClosure(closure), /5 commit\(s\) \(.*\); 1 already on the base; 3 ignored/);
  } finally {
    fx.cleanup();
  }
});

test('lock churn, docs, style-only commits are never picked; a patch already on the base is not applied', async () => {
  const { fx, c, git } = scenario();
  try {
    const closure = await computeTaskClosure({ git, sourceRef: 'origin/feature/PB-9-x', stagingBranch: 'staging', taskId: 'PB-9', seeds: seeds(c) });
    const by = reasons(closure);
    assert.equal(by[c.docs], 'ignored');
    assert.equal(by[c.lock], 'ignored');
    assert.equal(by[c.style], 'ignored');
    assert.match(closure.candidates.find(e => e.hash === c.docs).detail, /documentation\/specs/);
    assert.match(closure.candidates.find(e => e.hash === c.lock).detail, /lock\/generated/);
    assert.deepEqual(closure.alreadyOnBase.map(e => e.hash), [c.dup], 'same patch, other SHA');
    assert.equal(closure.candidates.some(e => e.hash === c.dup), false);

    // a commit given by hash is never ignored
    const forced = await computeTaskClosure({ git, sourceRef: 'origin/feature/PB-9-x', stagingBranch: 'staging', taskId: 'PB-9', seeds: [...seeds(c), { hash: c.docs, message: 'docs: notes' }], explicitHashes: [c.docs.slice(0, 10)] });
    assert.equal(reasons(forced)[c.docs], 'selected');
  } finally {
    fx.cleanup();
  }
});

test('references nothing provides are reported as unresolved', async () => {
  const { fx, c, git } = scenario();
  try {
    const closure = await computeTaskClosure({ git, sourceRef: 'origin/feature/PB-9-x', stagingBranch: 'staging', taskId: 'PB-9', seeds: seeds(c) });
    assert.deepEqual(closure.unresolved.map(u => [u.kind, u.name]), [['view', 'kpi.inc._missing']]);
  } finally {
    fx.cleanup();
  }
});

test('maxDepth 0 keeps just the chosen commits', async () => {
  const { fx, c, git } = scenario();
  try {
    const closure = await computeTaskClosure({ git, sourceRef: 'origin/feature/PB-9-x', stagingBranch: 'staging', taskId: 'PB-9', seeds: seeds(c), maxDepth: 0 });
    assert.deepEqual(closure.entries.map(e => e.hash), [c.tagged]);
  } finally {
    fx.cleanup();
  }
});

test('expandCommitsWithClosure: --with-dependencies takes the defaults, asking lets the user change them', async () => {
  const { fx, c, git } = scenario();
  try {
    const branchInfo = { taskId: 'PB-9', branchName: 'feature/PB-9-x', sourceRef: 'origin/feature/PB-9-x' };
    const base = { branchInfo, commits: seeds(c), stagingBranch: 'staging', maxDepth: 2, git };
    const never = { pick: async () => assert.fail('asked') };

    const yes = new ReleaseStatus();
    const auto = await expandCommitsWithClosure({ ...base, mode: 'yes', releaseStatus: yes, ask: never });
    assert.deepEqual(auto.commits.map(x => x.hash), [c.engine, c.tagged, c.styles, c.helper, c.touch]);
    assert.match(JSON.stringify(yes.pendingNotes.get('PB-9')), /Commit closure: 5 commit/);

    // the user drops the helper and adds the other task's commit
    let shown;
    const ask = { pick: async (candidates) => { shown = candidates.map(e => ({ hash: e.hash, selected: e.selected })); return [c.engine, c.tagged, c.styles, c.touch, c.other]; } };
    const picked = await expandCommitsWithClosure({ ...base, mode: 'ask', releaseStatus: new ReleaseStatus(), ask });
    assert.deepEqual(picked.commits.map(x => x.hash), [c.engine, c.tagged, c.styles, c.other, c.touch]);
    assert.equal(shown.find(e => e.hash === c.other).selected, false, 'other-task is off by default');
    assert.equal(shown.find(e => e.hash === c.engine).selected, true);

    // nothing to add: no question at all
    const quiet = await expandCommitsWithClosure({ ...base, commits: [{ hash: c.dup, message: 'x' }], mode: 'ask', releaseStatus: new ReleaseStatus(), ask: never });
    assert.equal(quiet.commits.length, 0, 'a commit already on the base under another SHA is not applied');
  } finally {
    fx.cleanup();
  }
});

test('reference extraction: Blade, view(), config() and project classes', () => {
  const blade = "@extends('layouts.app')\n@include('kpi.inc._styles', ['a' => 1])\n@includeWhen($x, 'kpi.inc.when')\n@include('pkg::skipped')\n{{ view('kpi.other') }}";
  assert.deepEqual(extractViewReferences(blade).sort(), ['kpi.inc._styles', 'kpi.inc.when', 'kpi.other', 'layouts.app']);
  assert.deepEqual(extractConfigReferences("config('kpi.enabled') config(\"mail.from\")").sort(), ['kpi', 'mail']);

  const refs = referencesOf('app/Dash.php', "use ProApp\\Kpi\\Engine;\nview('kpi.show');\nuse Illuminate\\Support\\Str;", [{ prefix: 'ProApp\\', dirs: ['app'] }]);
  assert.deepEqual(refs.map(r => [r.kind, r.name, r.expected]), [
    ['view', 'kpi.show', 'resources/views/kpi/show.blade.php'],
    ['class', 'ProApp\\Kpi\\Engine', 'app/Kpi/Engine.php']
  ]);
  const index = pathIndex(['modules/x/resources/views/kpi/show.blade.php', 'app/Kpi/Engine.php']);
  assert.ok(refs.every(r => r.satisfiedBy(index)), 'views match by suffix, classes by PSR-4 path');
  assert.ok(!refs[1].satisfiedBy(pathIndex(['app/Other.php'])));
});

test('classify: tag, loose mention, other task, untagged', () => {
  const commit = (subject, body = '') => ({ subject, body });
  assert.equal(classify(commit('[PB-9] x'), 'PB-9'), 'tagged');
  assert.equal(classify(commit('[PB-8] x'), 'PB-9'), 'other-task');
  assert.equal(classify(commit('fix PB-9: x'), 'PB-9'), 'loose');
  assert.equal(classify(commit('fix', 'for PB-9'), 'PB-9'), 'loose');
  assert.equal(classify(commit('fix PB-90'), 'PB-9'), 'untagged');
});

test('a tagged commit whose subject starts like a style commit is real work and is kept', async () => {
  const fx = createFixture();
  try {
    fx.branch('feature/PB-9-x');
    const tagged = fx.commit('[PB-9] format dates in the report', { 'report.php': '<?php\nformat();\n' });
    const untagged = fx.commit('style: apply pint', { 'other.php': '<?php\n$x=1;\n' });
    fx.push('feature/PB-9-x');
    fx.git('checkout', '-q', 'staging');
    const closure = await computeTaskClosure({
      git: simpleGit(fx.work), sourceRef: 'origin/feature/PB-9-x', stagingBranch: 'staging', taskId: 'PB-9', seeds: [{ hash: tagged, message: '[PB-9] format dates in the report' }]
    });
    assert.equal(closure.candidates.find(e => e.hash === tagged).reason, 'tagged');
    assert.equal(closure.candidates.find(e => e.hash === untagged).reason, 'ignored', 'the subject heuristic still applies to commits nobody chose');
  } finally {
    fx.cleanup();
  }
});

test('an untagged commit that adds an @include\'d view is picked by the closure, and parity fails if it is left out', async () => {
  const { fx, c, git } = scenario({ missingPartial: false });
  try {
    const closure = await computeTaskClosure({ git, sourceRef: 'origin/feature/PB-9-x', stagingBranch: 'staging', taskId: 'PB-9', seeds: [{ hash: c.tagged, message: '[PB-9] dashboard' }] });
    const partial = closure.entries.find(entry => entry.hash === c.styles);
    assert.ok(partial, 'the commit that adds _styles.blade.php (no task ID) belongs to the task');
    assert.match(partial.detail, /adds resources\/views\/kpi\/inc\/_styles\.blade\.php, referenced by resources\/views\/kpi\/show\.blade\.php/);

    const { checkTreeParity } = require('../src/git/parity');
    const parityOf = (release, selectedHashes) => checkTreeParity({ git, releaseBranch: release, sourceRef: 'origin/feature/PB-9-x', stagingBranch: 'staging', selectedHashes });

    // Only the tagged commit: the page includes a partial that does not exist -> the check fails
    fx.git('checkout', '-q', '-b', 'release/tagged-only', 'staging');
    fx.git('cherry-pick', c.engine, c.tagged);
    const incomplete = await parityOf('release/tagged-only', [c.tagged]);
    assert.ok(incomplete.missingReferences.some(ref => ref.kind === 'view' && ref.name === 'kpi.inc._styles'), 'the left-out partial is reported');

    // The closure: everything the page needs is there
    fx.git('checkout', '-q', 'staging');
    fx.git('checkout', '-q', '-b', 'release/closure', 'staging');
    fx.git('cherry-pick', ...closure.entries.map(entry => entry.hash));
    const complete = await parityOf('release/closure', closure.entries.map(entry => entry.hash));
    assert.deepEqual(complete.missingReferences, []);
  } finally {
    fx.cleanup();
  }
});

// Two tasks edit one big controller (18 commits). Task PB-11's closure must not drag in task B's
// untagged work through it, but must still find the untagged commit that adds a view its Blade @includes.
function hubScenario() {
  const fx = createFixture();
  fx.commit('composer + controller', {
    'composer.json': JSON.stringify({ autoload: { 'psr-4': { 'ProApp\\\\': 'app/' } } }),
    'app/Http/BigController.php': Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n') + '\n'
  });
  fx.git('push', '-q', 'origin', 'staging');
  fx.branch('feature/PB-11-x');
  const touch = (n, message) => fx.commit(message, { 'app/Http/BigController.php': Array.from({ length: 40 }, (_, i) => (i === n ? `edit ${n} ${message}` : `line ${i}`)).join('\n') + '\n' });
  const b = [];
  for (let i = 0; i < 8; i++) b.push(touch(i, `B work ${i}`));
  const a1 = fx.commit('[PB-11] dashboard page', {
    'resources/views/a/show.blade.php': "@include('a.inc._part')\n",
    'app/Http/BigController.php': Array.from({ length: 40 }, (_, i) => (i === 30 ? 'edit 30 A' : `line ${i}`)).join('\n') + '\n'
  });
  const part = fx.commit('part partial (no task id)', { 'resources/views/a/inc/_part.blade.php': '<div></div>\n' });
  for (let i = 8; i < 16; i++) b.push(touch(i, `B work ${i}`));
  fx.push('feature/PB-11-x');
  fx.git('checkout', '-q', 'staging');
  return { fx, a1, part, b, git: simpleGit(fx.work) };
}

test('a hub file does not recruit: task A keeps its view, task B\'s untagged commits stay out', async () => {
  const { fx, a1, part, b, git } = hubScenario();
  try {
    const closure = await computeTaskClosure({ git, sourceRef: 'origin/feature/PB-11-x', stagingBranch: 'staging', taskId: 'PB-11', seeds: [{ hash: a1, message: '[PB-11] dashboard page' }] });

    assert.deepEqual(closure.entries.map(e => [e.hash, e.reason]), [[a1, 'tagged'], [part, 'file-closure']].sort((x, y) => closure.candidates.findIndex(c => c.hash === x[0]) - closure.candidates.findIndex(c => c.hash === y[0])));
    assert.match(closure.entries.find(e => e.hash === part).detail, /adds resources\/views\/a\/inc\/_part\.blade\.php, referenced by resources\/views\/a\/show\.blade\.php/);

    for (const hash of b) {
      const entry = closure.candidates.find(e => e.hash === hash);
      assert.equal(entry.selected, false);
      assert.equal(entry.reason, 'shared');
      assert.match(entry.detail, /touches the hub app\/Http\/BigController\.php \(17 commits\)/);
    }
    assert.deepEqual(closure.hubs, [{ file: 'app/Http/BigController.php', commits: 17, blocked: 16 }]);
    assert.deepEqual(closure.thresholds, DEFAULT_THRESHOLDS);
  } finally {
    fx.cleanup();
  }
});

test('the thresholds are the knobs: a high hub limit alone does not recruit shared files, a low ownership percentage does', async () => {
  const { fx, a1, part, b, git } = hubScenario();
  try {
    const base = { git, sourceRef: 'origin/feature/PB-11-x', stagingBranch: 'staging', taskId: 'PB-11', seeds: [{ hash: a1, message: '[PB-11] dashboard page' }] };

    const noHub = await computeTaskClosure({ ...base, hubThreshold: 100 });
    assert.equal(noHub.hubs.length, 0);
    assert.deepEqual(noHub.entries.map(e => e.hash).sort(), [a1, part].sort(), 'only 1 of 17 commits is the task\'s: the file is shared, not owned');
    assert.match(noHub.candidates.find(e => e.hash === b[0]).detail, /which the task only shares \(1 of 17 commits selected\)/);

    const loose = await computeTaskClosure({ ...base, hubThreshold: 100, ownedPercent: 5 });
    assert.ok(b.every(hash => loose.entries.some(e => e.hash === hash)), 'with a low ownership percentage the file recruits');
  } finally {
    fx.cleanup();
  }
});

test('a file the task adds is owned: untagged commits touching it are recruited; a shared base file never recruits', async () => {
  const fx = createFixture();
  try {
    fx.commit('base', { 'shared.php': 'a\nb\nc\nd\ne\nf\ng\nh\n' });
    fx.git('push', '-q', 'origin', 'staging');
    fx.branch('feature/PB-13-x');
    const added = fx.commit('[PB-13] new service', { 'app/Service.php': '<?php\n1\n', 'shared.php': 'A\nb\nc\nd\ne\nf\ng\nh\n' });
    const fix = fx.commit('service fix, no id', { 'app/Service.php': '<?php\n2\n' });
    const noise = [1, 2, 3].map(n => fx.commit(`someone else ${n}`, { 'shared.php': `A\nb\nc\nd\ne\nf\ng\n${'h'.repeat(n + 1)}\n` }));
    fx.push('feature/PB-13-x');
    fx.git('checkout', '-q', 'staging');

    const closure = await computeTaskClosure({
      git: simpleGit(fx.work), sourceRef: 'origin/feature/PB-13-x', stagingBranch: 'staging', taskId: 'PB-13', seeds: [{ hash: added, message: '[PB-13] new service' }]
    });
    assert.equal(closure.candidates.find(e => e.hash === fix).reason, 'file-closure');
    assert.match(closure.candidates.find(e => e.hash === fix).detail, /touches app\/Service\.php, owned by the task/);
    for (const hash of noise) {
      assert.equal(closure.candidates.find(e => e.hash === hash).reason, 'shared', 'shared.php exists on the base: the task only edits it');
    }
  } finally {
    fx.cleanup();
  }
});

test('expandCommitsWithClosure: shared commits are off, a question of their own, and --closure-all includes them', async () => {
  const { fx, a1, part, b, git } = hubScenario();
  try {
    const branchInfo = { taskId: 'PB-11', branchName: 'feature/PB-11-x', sourceRef: 'origin/feature/PB-11-x' };
    const base = { branchInfo, commits: [{ hash: a1, message: '[PB-11] dashboard page' }], stagingBranch: 'staging', maxDepth: 2, git };

    const defaults = await expandCommitsWithClosure({ ...base, mode: 'yes', releaseStatus: new ReleaseStatus(), ask: { pick: async () => assert.fail('asked') } });
    assert.deepEqual(defaults.commits.map(c => c.hash), [a1, part]);

    let shownReasons;
    const asked = await expandCommitsWithClosure({
      ...base, mode: 'ask', releaseStatus: new ReleaseStatus(),
      ask: { pick: async (candidates, taskId, hubs) => { shownReasons = [candidates.filter(c => c.reason === 'shared').length, hubs[0].file]; return [a1, part]; } }
    });
    assert.deepEqual(shownReasons, [16, 'app/Http/BigController.php']);
    assert.equal(asked.commits.length, 2);

    const all = await expandCommitsWithClosure({ ...base, mode: 'yes', all: true, releaseStatus: new ReleaseStatus(), ask: { pick: async () => assert.fail('asked') } });
    assert.equal(all.commits.length, 2 + b.length);
  } finally {
    fx.cleanup();
  }
});

test('the closure thresholds are validated in the config', () => {
  const { getDefaultConfig } = require('../src/config/defaults');
  const { validateConfig } = require('../src/config/validator');
  const config = getDefaultConfig();
  assert.equal(validateConfig(config), true);
  assert.equal(config.release.closureHubThreshold, 15);
  assert.equal(config.release.closureOwnedPercent, 50);
  config.release.closureHubThreshold = 0;
  config.release.closureOwnedPercent = 150;
  assert.throws(() => validateConfig(config), (error) => /closureHubThreshold/.test(error.message) && /closureOwnedPercent/.test(error.message));
});

test('--closure-all also works when what was left out is only shared (no hub files involved)', async () => {
  const fx = createFixture();
  try {
    fx.commit('base', { 'shared.php': 'a\nb\nc\nd\ne\nf\ng\nh\n' });
    fx.git('push', '-q', 'origin', 'staging');
    fx.branch('feature/PB-14-x');
    const tagged = fx.commit('[PB-14] edit', { 'shared.php': 'A\nb\nc\nd\ne\nf\ng\nh\n' });
    const noise = [1, 2, 3].map(n => fx.commit(`someone else ${n}`, { 'shared.php': `A\nb\nc\nd\ne\nf\ng\n${'h'.repeat(n + 1)}\n` }));
    fx.push('feature/PB-14-x');
    fx.git('checkout', '-q', 'staging');

    const branchInfo = { taskId: 'PB-14', branchName: 'feature/PB-14-x', sourceRef: 'origin/feature/PB-14-x' };
    const base = { branchInfo, commits: [{ hash: tagged, message: '[PB-14] edit' }], stagingBranch: 'staging', maxDepth: 2, git: simpleGit(fx.work), mode: 'yes', ask: { pick: async () => assert.fail('asked') } };

    const plain = await expandCommitsWithClosure({ ...base, releaseStatus: new ReleaseStatus() });
    assert.deepEqual(plain.commits.map(c => c.hash), [tagged]);
    assert.equal(plain.closure.hubs.length, 0, 'no hub: the commits are only shared');

    const all = await expandCommitsWithClosure({ ...base, all: true, releaseStatus: new ReleaseStatus() });
    assert.deepEqual(all.commits.map(c => c.hash), [tagged, ...noise]);
  } finally {
    fx.cleanup();
  }
});
