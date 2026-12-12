'use strict';

// A task's hunks reference code that only OTHER commits of the source branch add (here a Blade component added by an untagged
// commit of the branch the task was built on). The tool must notice it before creating anything, say where it lives and what to
// release first, and only go on when told to.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, runRelease } = require('./helpers/git-fixture');
const { CONFLICT_PROMPT } = require('../src/ai/conflict-prompt');
const { hostBlock } = require('../src/ai/host');
const { simpleGit } = require('simple-git');
const { computeOwnership } = require('../src/git/ownership');

const PAGE = '<div>\n  <p>plain</p>\n</div>\n';
const PAGE_WITH_CARD = '<div>\n  <p>plain</p>\n  <x-widgets.card />\n</div>\n';
const COMPONENT = '<section class="card">{{ $slot }}</section>\n';
const accept = { acceptOwnership: true };
const releases = (fx) => [...fx.localBranches(), ...fx.remoteBranches()].filter(name => name.startsWith('release/'));
const ndjson = (text) => text.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));

// staging has the page; refactor/PB-9-base adds the card component with an UNTAGGED commit; the task branch is built on it and
// its only tagged commit changes the page to render the component
function fixture() {
  const fx = createFixture();
  fx.git('checkout', '-q', 'staging');
  fx.commit('page', { 'resources/views/page.blade.php': PAGE });
  fx.git('push', '-q', 'origin', 'staging');
  fx.branch('refactor/PB-9-base');
  fx.commit('add the card component', { 'resources/views/components/widgets/card.blade.php': COMPONENT });
  fx.push('refactor/PB-9-base');
  fx.branch('feature/PB-1-x', 'refactor/PB-9-base');
  fx.commit('[PB-1] render the card on the page', { 'resources/views/page.blade.php': PAGE_WITH_CARD });
  fx.push('feature/PB-1-x');
  fx.git('checkout', '-q', 'staging');
  return fx;
}
const run = (fx, extra = {}, args = []) => runRelease(fx, ['-b', 'PB-1', ...args], { ...accept, ...extra }, { files: true });

test('--plan reports the missing prerequisite, the branch that carries it and what to release first', () => {
  const fx = fixture();
  try {
    const { code, stdout } = run(fx, {}, ['--plan', '--json']);
    assert.equal(code, 0, stdout);
    const plan = ndjson(stdout).find(event => event.event === 'plan').plan;
    const task = plan.tasks[0];
    assert.equal(task.prerequisites.needs.length, 1);
    assert.deepEqual([task.prerequisites.needs[0].kind, task.prerequisites.needs[0].name, task.prerequisites.needs[0].expected], ['component', 'widgets.card', 'resources/views/components/widgets/card.blade.php']);
    assert.equal(task.prerequisites.needs[0].introducedBy.subject, 'add the card component');
    assert.equal(task.prerequisites.untagged, 1);
    assert.equal(task.prerequisites.branches[0].branch, 'refactor/PB-9-base');
    assert.equal(task.prerequisites.branches[0].taskId, 'PB-9');
    assert.deepEqual(task.prerequisites.closest, ['refactor/PB-9-base']);
    assert.match(task.prerequisites.summary, /Release it first: release-cherry-pick release -b refactor\/PB-9-base/);
    assert.ok(plan.questions.some(question => question.key === 'prerequisites@PB-1' && question.default === 'stop'));
    assert.equal(plan.answersTemplate['prerequisites@PB-1'], 'stop');
    assert.deepEqual(releases(fx), [], 'a plan creates nothing');
  } finally {
    fx.cleanup();
  }
});

test('by default the task is BLOCKED before anything is created, with the prerequisite to release first', () => {
  const fx = fixture();
  try {
    const { code, out } = run(fx, { prerequisites: 'stop' });
    assert.equal(code, 0, out);
    assert.match(out, /BLOCKED/);
    assert.match(out, /Release it first: release-cherry-pick release -b refactor\/PB-9-base/);
    assert.deepEqual(releases(fx), []);
    assert.equal(fx.git('status', '--porcelain'), '');
  } finally {
    fx.cleanup();
  }
});

test('"include" takes the files that provide it into the release', () => {
  const fx = fixture();
  try {
    const { code, out } = run(fx, { prerequisites: 'include' });
    assert.equal(code, 0, out);
    assert.deepEqual(releases(fx).filter(name => !name.includes('/origin/')).length > 0, true, out);
    const branch = fx.localBranches().find(name => name.startsWith('release/'));
    assert.equal(fx.git('show', `${branch}:resources/views/components/widgets/card.blade.php`) + '\n', COMPONENT);
    assert.equal(fx.git('show', `${branch}:resources/views/page.blade.php`) + '\n', PAGE_WITH_CARD);
  } finally {
    fx.cleanup();
  }
});

test('"ignore" goes on, but the later reference check still blocks a release that would reference something missing', () => {
  const fx = fixture();
  try {
    const { code, out } = run(fx, { prerequisites: 'ignore' });
    assert.equal(code, 0, out);
    assert.match(out, /INCOMPLETE/);
    assert.match(out, /Included files reference missing files: .*widgets\.card/);
    assert.match(out, /BLOCKED/);
    assert.deepEqual(releases(fx), [], 'nothing is left behind');
  } finally {
    fx.cleanup();
  }
});

test('a task whose hunks reference only what the base has is not asked anything about prerequisites', () => {
  const fx = createFixture();
  try {
    fx.git('checkout', '-q', 'staging');
    fx.commit('page', { 'resources/views/page.blade.php': PAGE, 'resources/views/components/widgets/card.blade.php': COMPONENT });
    fx.git('push', '-q', 'origin', 'staging');
    fx.branch('feature/PB-1-x');
    fx.commit('[PB-1] render the card on the page', { 'resources/views/page.blade.php': PAGE_WITH_CARD });
    fx.push('feature/PB-1-x');
    fx.git('checkout', '-q', 'staging');
    const { code, stdout } = run(fx, {}, ['--plan', '--json']);
    assert.equal(code, 0, stdout);
    const plan = ndjson(stdout).find(event => event.event === 'plan').plan;
    assert.equal(plan.tasks[0].prerequisites, null);
    assert.ok(!plan.questions.some(question => question.name === 'prerequisites'));
  } finally {
    fx.cleanup();
  }
});

test('the model is told to check the prerequisites itself: in the conflict prompt and in the host block', () => {
  assert.match(CONFLICT_PROMPT, /PREREQUISITE CHECK/);
  assert.match(CONFLICT_PROMPT, /answer "needs_dependency", name it in "needs_commits"/);
  const block = hostBlock('/tmp/response-1.json');
  assert.match(block, /exists on repo\.baseRef/);
  assert.match(block, /needs_dependency/);
  assert.match(block, /git branch -r --contains/);
});

// The task's code queries a column that no migration of the base creates and that a migration of the branch (untagged) does
function migrationFixture() {
  const fx = createFixture();
  fx.git('checkout', '-q', 'staging');
  fx.commit('base', { 'composer.json': JSON.stringify({ autoload: { 'psr-4': { 'App\\\\': 'app/' } } }), 'database/migrations/2026_01_01_000000_create_items_table.php': "<?php\n$table->string('name');\n", 'app/Items.php': '<?php\nclass Items {\n    public function all() { return 1; }\n}\n' });
  fx.git('push', '-q', 'origin', 'staging');
  fx.branch('feature/PB-1-x');
  fx.commit('add the flag column (untagged)', { 'database/migrations/2026_06_23_000000_add_flag_to_items_table.php': "<?php\n$table->boolean('flag');\n" });
  fx.commit('[PB-1] list flagged items', { 'app/Items.php': "<?php\nclass Items {\n    public function all() { return 1; }\n    public function flagged() { return Item::where('flag', 1)->get(); }\n}\n" });
  fx.push('feature/PB-1-x');
  fx.git('checkout', '-q', 'staging');
  return fx;
}

test('a column the task queries that only a migration of the branch creates is a prerequisite; "include" takes the migration', () => {
  const fx = migrationFixture();
  try {
    const plan = ndjson(run(fx, {}, ['--plan', '--json']).stdout).find(event => event.event === 'plan').plan;
    const need = plan.tasks[0].prerequisites.needs[0];
    assert.deepEqual([need.kind, need.name, need.expected], ['migration', 'flag', 'database/migrations/2026_06_23_000000_add_flag_to_items_table.php']);
    assert.match(plan.tasks[0].prerequisites.summary, /A migration is a schema/);

    const { code, out } = run(fx, { prerequisites: 'include' });
    assert.equal(code, 0, out);
    const branch = fx.localBranches().find(name => name.startsWith('release/'));
    assert.ok(branch, out);
    assert.match(fx.git('show', `${branch}:database/migrations/2026_06_23_000000_add_flag_to_items_table.php`), /boolean\('flag'\)/);
  } finally {
    fx.cleanup();
  }
});

test('an included migration brings the other migrations of its table and the seeder they run, as the branch has them', () => {
  const fx = createFixture();
  try {
    fx.git('checkout', '-q', 'staging');
    fx.commit('base', { 'composer.json': JSON.stringify({ autoload: { 'psr-4': { 'App\\\\': 'app/' } } }), 'database/migrations/2026_01_01_000000_create_items_table.php': "<?php\nSchema::create('items', function ($table) { $table->string('name'); });\n", 'app/Items.php': '<?php\nclass Items {\n    public function all() { return 1; }\n}\n' });
    fx.git('push', '-q', 'origin', 'staging');
    fx.branch('feature/PB-1-x');
    fx.commit('add the flag column (untagged)', { 'database/migrations/2026_06_23_000000_add_flag_to_items_table.php': "<?php\nSchema::table('items', function ($table) { $table->boolean('flag'); });\n" });
    fx.commit('drop the old column and backfill (untagged)', { 'database/migrations/2026_06_25_000000_drop_old_from_items_table.php': "<?php\nArtisan::call('db:seed', ['--class' => 'BackfillItems']);\nSchema::table('items', function ($table) { $table->dropColumn('old'); });\n", 'database/seeders/BackfillItems.php': '<?php\nclass BackfillItems {}\n', 'database/migrations/2026_06_26_000000_other_table.php': "<?php\nSchema::create('other', function ($table) { $table->string('x'); });\n" });
    fx.commit('[PB-1] list flagged items', { 'app/Items.php': "<?php\nclass Items {\n    public function all() { return 1; }\n    public function flagged() { return Item::where('flag', 1)->get(); }\n}\n" });
    fx.push('feature/PB-1-x');
    fx.git('checkout', '-q', 'staging');
    const { code, out } = run(fx, { prerequisites: 'include' });
    assert.equal(code, 0, out);
    const branch = fx.localBranches().find(name => name.startsWith('release/'));
    const files = fx.git('ls-tree', '-r', '--name-only', branch).split('\n');
    assert.ok(files.includes('database/migrations/2026_06_23_000000_add_flag_to_items_table.php'));
    assert.ok(files.includes('database/migrations/2026_06_25_000000_drop_old_from_items_table.php'), 'the later migration of the same table');
    assert.ok(files.includes('database/seeders/BackfillItems.php'), 'the seeder it runs');
    assert.ok(!files.includes('database/migrations/2026_06_26_000000_other_table.php'), 'a migration of another table stays out');
  } finally {
    fx.cleanup();
  }
});

// Two tasks that depend on each other in ONE run: the base is released first (whatever the order of the list) and the dependent
// one is stacked on its release branch
function chainFixture() {
  const fx = createFixture();
  fx.git('checkout', '-q', 'staging');
  fx.commit('page', { 'resources/views/page.blade.php': PAGE });
  fx.git('push', '-q', 'origin', 'staging');
  fx.branch('feature/PB-9-base');
  fx.commit('[PB-9] add the card component', { 'resources/views/components/widgets/card.blade.php': COMPONENT });
  fx.push('feature/PB-9-base');
  fx.branch('feature/PB-1-x', 'feature/PB-9-base');
  fx.commit('[PB-1] render the card on the page', { 'resources/views/page.blade.php': PAGE_WITH_CARD });
  fx.push('feature/PB-1-x');
  fx.git('checkout', '-q', 'staging');
  return fx;
}

test('two dependent tasks in one run: the base is released first and the dependent one is stacked on it, in any order', () => {
  for (const list of ['PB-9,PB-1', 'PB-1,PB-9']) {
    const fx = chainFixture();
    try {
      const { code, out } = runRelease(fx, ['-b', list], { ...accept, prerequisites: 'stop' }, { files: true });
      assert.equal(code, 0, out);
      assert.match(out, /\[PB-9\] release\/PB-9-base — PROCEDE/, list);
      assert.match(out, /\[PB-1\] release\/PB-1-x — PROCEDE/, list);
      assert.match(out, /Stacked on:\*\* PB-9|Stacked on PB-9/, list);
      assert.match(out, /Total: 2 \| PROCEDE: 2 \| NO PROCEDE: 0 \| CONFLICT: 0 \| SKIPPED: 0 \| BLOCKED: 0/, list);
      // the dependent release sits on top of the base release, not on staging: the page change is the only extra commit
      assert.equal(fx.git('rev-list', '--count', 'release/PB-9-base..release/PB-1-x'), '1', list);
      assert.equal(fx.git('show', 'release/PB-1-x:resources/views/page.blade.php') + '\n', PAGE_WITH_CARD, list);
    } finally {
      fx.cleanup();
    }
  }
});

test('once the migration is taken along the column is no longer reported as missing', async () => {
  const fx = migrationFixture();
  try {
    const git = simpleGit(fx.work);
    const tagged = fx.git('log', '--format=%H', '--grep=^\\[PB-1\\]', 'origin/feature/PB-1-x');
    const seeds = [{ hash: tagged, message: '[PB-1] list flagged items' }];
    const base = { git, sourceRef: 'origin/feature/PB-1-x', stagingBranch: 'staging', taskId: 'PB-1', seeds };
    assert.equal((await computeOwnership(base)).needs.length, 1);
    assert.equal((await computeOwnership({ ...base, includeFiles: ['database/migrations/2026_06_23_000000_add_flag_to_items_table.php'] })).needs.length, 0);
  } finally {
    fx.cleanup();
  }
});

// The base release carries only part of what the dependent task needs: stack on it and take the rest along
test('the dependent task is stacked on the base release that covers part of what it needs and takes the rest along', () => {
  const fx = createFixture();
  try {
    fx.git('checkout', '-q', 'staging');
    fx.commit('page', { 'resources/views/page.blade.php': PAGE, 'resources/views/other.blade.php': '<p>other</p>\n' });
    fx.git('push', '-q', 'origin', 'staging');
    fx.branch('feature/PB-9-base');
    fx.commit('untagged: the footer component', { 'resources/views/components/widgets/footer.blade.php': '<footer></footer>\n' });
    fx.commit('[PB-9] add the card component', { 'resources/views/components/widgets/card.blade.php': COMPONENT });
    fx.push('feature/PB-9-base');
    fx.branch('feature/PB-1-x', 'feature/PB-9-base');
    fx.commit('[PB-1] render both on the page', { 'resources/views/page.blade.php': '<div>\n  <p>plain</p>\n  <x-widgets.card />\n  <x-widgets.footer />\n</div>\n'.replace(/^/, '') });
    fx.push('feature/PB-1-x');
    fx.git('checkout', '-q', 'staging');
    const { code, out } = runRelease(fx, ['-b', 'PB-9,PB-1'], accept, { files: true });
    assert.equal(code, 0, out);
    assert.match(out, /\[PB-1\] release\/PB-1-x — PROCEDE/);
    assert.equal(fx.git('rev-list', '--count', 'release/PB-9-base..release/PB-1-x'), '1');
    assert.ok(fx.git('ls-tree', '-r', '--name-only', 'release/PB-1-x').split('\n').includes('resources/views/components/widgets/footer.blade.php'), 'what the base release lacks is taken along');
  } finally {
    fx.cleanup();
  }
});

test('the base release already on origin (an earlier run): the dependent task runs alone, stacked on it', () => {
  const fx = chainFixture();
  try {
    const first = runRelease(fx, ['-b', 'PB-9'], accept, { files: true });
    assert.equal(first.code, 0, first.out);
    fx.git('push', '-q', 'origin', 'release/PB-9-base');
    fx.git('checkout', '-q', 'staging');
    fx.git('branch', '-D', 'release/PB-9-base');
    fx.git('fetch', '-q', 'origin');
    const second = runRelease(fx, ['-b', 'PB-1'], accept, { files: true });
    assert.equal(second.code, 0, second.out);
    assert.match(second.out, /\[PB-1\] release\/PB-1-x — PROCEDE/);
    assert.match(second.out, /stacking its release on release\/PB-9-base/);
  } finally {
    fx.cleanup();
  }
});
