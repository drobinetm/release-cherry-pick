'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { simpleGit } = require('simple-git');
const { createFixture, runRelease } = require('./helpers/git-fixture');
const { checkTreeParity, confirmUnexplainedDifferences } = require('../src/git/parity');
const { findUnknownColumns, extractQueryColumns, extractMigrationColumns } = require('../src/git/schema-check');

// feature/PB-1-x changes shared.php (selected) and may carry extra commits; release/PB-1-x is built by hand
function setup({ releaseContent = 'selected\n', sourceExtra = false, stagingMoves = false } = {}) {
  const fx = createFixture();
  fx.commit('shared', { 'shared.php': 'base\n', 'composer.json': JSON.stringify({ autoload: { 'psr-4': { 'ProApp\\': 'app/' } } }) });
  fx.git('push', '-q', 'origin', 'staging');
  fx.branch('feature/PB-1-x');
  const selected = fx.commit('[PB-1] change shared', { 'shared.php': 'selected\n' });
  const extra = sourceExtra ? fx.commit('unrelated later change', { 'shared.php': 'selected\nextra\n' }) : null;
  fx.push('feature/PB-1-x');
  fx.git('checkout', '-q', 'staging');
  if (stagingMoves) {
    fx.commit('staging changes shared', { 'shared.php': 'base\nstaging\n' });
    fx.git('push', '-q', 'origin', 'staging');
  }
  fx.branch('release/PB-1-x', 'staging');
  fx.commit('release content', { 'shared.php': releaseContent });
  return { fx, selected, extra, git: simpleGit(fx.work) };
}

const parity = (s, extra = {}) => checkTreeParity({
  git: s.git, releaseBranch: 'release/PB-1-x', sourceRef: 'origin/feature/PB-1-x', stagingBranch: 'staging', selectedHashes: [s.selected], ...extra
});

test('a release that ends where the source is has nothing to explain', async () => {
  const s = setup();
  try {
    const result = await parity(s);
    assert.deepEqual(result.differing, []);
    assert.deepEqual(result.unexplained, []);
    assert.deepEqual(result.missingReferences, []);
  } finally {
    s.fx.cleanup();
  }
});

test('differences must be explained: excluded commits, AI adaptation, a base that moved — else they are reported', async () => {
  let s = setup({ sourceExtra: true });
  try {
    const result = await parity(s);
    assert.deepEqual(result.differing, ['shared.php']);
    assert.match(result.explained.get('shared.php'), /excluded commits touch it \(/);
    assert.deepEqual(result.unexplained, []);
  } finally {
    s.fx.cleanup();
  }

  s = setup({ releaseContent: 'something else\n' });
  try {
    const unexplained = await parity(s);
    assert.deepEqual(unexplained.unexplained, ['shared.php'], 'hunks may have been lost');
    const adapted = await parity(s, { aiFiles: ['shared.php'] });
    assert.deepEqual(adapted.unexplained, []);
    assert.equal(adapted.explained.get('shared.php'), 'adapted by the AI');
  } finally {
    s.fx.cleanup();
  }

  s = setup({ releaseContent: 'base\nstaging\nselected\n', stagingMoves: true });
  try {
    const moved = await parity(s);
    assert.match(moved.explained.get('shared.php'), /the base changed it since the branch was cut/);
  } finally {
    s.fx.cleanup();
  }
});

test('lock files are never compared, and commits from outside the source branch explain their files', async () => {
  const s = setup();
  try {
    // a commit given from elsewhere ends up on the release branch
    const foreign = s.fx.commit('from another branch', { 'shared.php': 'foreign\n', 'composer.lock': '{}\n' });
    const result = await parity(s, { selectedHashes: [s.selected, foreign] });
    assert.ok(!result.files.includes('composer.lock'));
    assert.match(result.explained.get('shared.php') || '', /includes commits from outside the source branch/);
  } finally {
    s.fx.cleanup();
  }
});

test('files referenced by the touched files must exist on the release branch', async () => {
  const fx = createFixture();
  try {
    fx.commit('composer', { 'composer.json': JSON.stringify({ autoload: { 'psr-4': { 'ProApp\\': 'app/' } } }) });
    fx.git('push', '-q', 'origin', 'staging');
    fx.branch('feature/PB-1-x');
    const selected = fx.commit('[PB-1] page', {
      'resources/views/page.blade.php': "@include('partials.header')\n@include('partials.footer')\n",
      'app/Page.php': '<?php\nuse ProApp\\Support\\Format;\nuse ProApp\\Support\\Missing;\nuse Illuminate\\Support\\Str;\nconfig(\'pages.title\');\n',
      'resources/views/partials/header.blade.php': 'header\n',
      'app/Support/Format.php': '<?php\n'
    });
    fx.push('feature/PB-1-x');
    fx.git('checkout', '-q', 'staging');
    fx.branch('release/PB-1-x', 'staging');
    fx.git('cherry-pick', selected);

    const result = await checkTreeParity({
      git: simpleGit(fx.work), releaseBranch: 'release/PB-1-x', sourceRef: 'origin/feature/PB-1-x', stagingBranch: 'staging', selectedHashes: [selected]
    });
    assert.deepEqual(result.missingReferences.map(r => [r.kind, r.name]).sort(), [
      ['class', 'ProApp\\Support\\Missing'], ['config', 'pages'], ['view', 'partials.footer']
    ]);
  } finally {
    fx.cleanup();
  }
});

test('query columns that no migration of the base creates are reported', async () => {
  const fx = createFixture();
  try {
    fx.commit('migrations', {
      'database/migrations/2024_01_01_create_claims.php': "<?php\nSchema::create('claims', function (Blueprint $table) {\n  $table->id();\n  $table->string('name');\n  $table->morphs('owner');\n  $table->timestamps();\n});\n"
    });
    fx.git('push', '-q', 'origin', 'staging');
    fx.branch('release/PB-1-x', 'staging');
    fx.commit('[PB-1] queries', {
      'app/Repo.php': "<?php\nClaim::where('name', 1)->where('owner_type', 'x')->orderBy('claims.created_at')->where('documentable_id', 3)->select('name', 'documentable_type');\nDB::raw(\"foo\");\n"
    });
    const unknown = await findUnknownColumns({ git: simpleGit(fx.work), releaseBranch: 'release/PB-1-x', stagingBranch: 'staging' });
    assert.deepEqual(unknown, [{ column: 'documentable_id', file: 'app/Repo.php' }, { column: 'documentable_type', file: 'app/Repo.php' }]);

    // with the migration that creates them, nothing is reported
    fx.commit('migration', { 'database/migrations/2024_02_01_add_documentable.php': "<?php\n$table->morphs('documentable');\n" });
    assert.deepEqual(await findUnknownColumns({ git: simpleGit(fx.work), releaseBranch: 'release/PB-1-x', stagingBranch: 'staging' }), []);
  } finally {
    fx.cleanup();
  }
});

test('no migrations (not a Laravel project): nothing to compare with', async () => {
  const fx = createFixture();
  try {
    fx.branch('release/PB-1-x', 'staging');
    fx.commit('queries', { 'app/Repo.php': "<?php\nClaim::where('anything', 1);\n" });
    assert.deepEqual(await findUnknownColumns({ git: simpleGit(fx.work), releaseBranch: 'release/PB-1-x', stagingBranch: 'staging' }), []);
  } finally {
    fx.cleanup();
  }
});

test('column extraction from query calls and migrations', () => {
  assert.deepEqual(extractQueryColumns("->where('a.b', 1)->orWhereNull('c')->pluck('d')->select('e', 't.f', 'g(x)')").sort(), ['b', 'c', 'd', 'e', 'f']);
  assert.deepEqual(extractQueryColumns('->where($dynamic, 1)'), []);
  assert.deepEqual(extractMigrationColumns("$table->morphs('owner');"), ['owner_id', 'owner_type', 'owner']);
  assert.deepEqual(extractMigrationColumns('$table->timestamps();'), ['created_at', 'updated_at']);
  assert.deepEqual(extractMigrationColumns("$table->renameColumn('old', 'fresh');").includes('fresh'), true);
});

test('release: a query on a column the base does not have is warned about, in the log and the summary', () => {
  const fx = createFixture();
  try {
    fx.commit('migrations', { 'database/migrations/2024_01_01_create_claims.php': "<?php\n$table->string('name');\n" });
    fx.git('push', '-q', 'origin', 'staging');
    fx.branch('feature/PB-5-x');
    fx.commit('[PB-5] query', { 'app/Repo.php': "<?php\nClaim::where('documentable_id', 1);\n" });
    fx.push('feature/PB-5-x');
    fx.git('checkout', '-q', 'staging');

    const { code, out } = runRelease(fx, ['-b', 'PB-5']);
    assert.equal(code, 0, out);
    assert.match(out, /PB-5 uses columns not present on staging: documentable_id \(app\/Repo\.php\)/);
    assert.match(out, /✓ \[PB-5\] release\/PB-5-x — PROCEDE/);
    assert.match(out, /⚠ Uses columns not present on staging: documentable_id/);
  } finally {
    fx.cleanup();
  }
});

test('unexplained differences need a yes: the flag, the question (default no) and what each answer returns', async () => {
  const unexplained = ['app/A.php', 'app/B.php'];
  const never = async () => assert.fail('asked');
  const flagged = await confirmUnexplainedDifferences({ taskId: 'PB-1', unexplained, accept: true, ask: never });
  assert.equal(flagged.accepted, true);
  assert.match(flagged.note, /differs from source in 2 file\(s\), accepted by you: app\/A\.php, app\/B\.php/);

  const questions = [];
  const yes = await confirmUnexplainedDifferences({ taskId: 'PB-1', unexplained, ask: async (m) => { questions.push(m); return true; } });
  assert.equal(yes.accepted, true);
  assert.equal(questions[0], 'Release PB-1 even though it differs from the source in 2 file(s)?');

  const no = await confirmUnexplainedDifferences({ taskId: 'PB-1', unexplained, ask: async () => false });
  assert.equal(no.accepted, false);
  assert.match(no.blockedReason, /differs from source in 2 file\(s\) and was not confirmed: app\/A\.php, app\/B\.php/);
});
