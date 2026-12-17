'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { simpleGit } = require('simple-git');
const { createFixture } = require('./helpers/git-fixture');
const { runExtraChecks, runCustomChecks, globToRegex } = require('../src/git/extra-checks');

function scenario() {
  const fx = createFixture();
  fx.git('checkout', '-q', 'staging');
  fx.commit('base', {
    'lang/en/messages.php': "<?php\nreturn ['welcome' => 'Hello', 'bye' => 'Bye'];\n",
    'lang/en.json': '{"Save changes": "Save changes"}\n',
    'resources/views/home.blade.php': '<p>old</p>\n'
  });
  fx.git('push', '-q', 'origin', 'staging');
  return fx;
}

const config = (release = {}) => ({ release, git: { branchPrefix: { release: 'release/' } } });

test('missing-translations: only dotted keys that no lang file of the release defines are reported', async () => {
  const fx = scenario();
  try {
    fx.branch('release/PB-1-x');
    fx.commit('[PB-1] screen', {
      'resources/views/home.blade.php': "<p>{{ __('messages.welcome') }} {{ __('messages.ghost') }} {{ __('Save changes') }} {{ __('Some new sentence.') }}</p>\n",
      'lang/en/messages.php': "<?php\nreturn ['welcome' => 'Hello', 'bye' => 'Bye', 'added' => 'Added'];\n",
      'app/Foo.php': "<?php\n__('messages.added');\n"
    });
    const { findings } = await runExtraChecks({ git: simpleGit(fx.work), config: config({ builtinChecks: ['missing-translations'] }), releaseBranch: 'release/PB-1-x', stagingBranch: 'staging', taskId: 'PB-1' });
    assert.deepEqual(findings.map(f => f.name), ['messages.ghost']);
    assert.equal(findings[0].check, 'missing-translations');
    assert.equal(findings[0].severity, 'warn');
    assert.equal(findings[0].file, 'resources/views/home.blade.php');
  } finally {
    fx.cleanup();
  }
});

test('missing-translations: a project without lang files reports nothing', async () => {
  const fx = createFixture();
  try {
    fx.branch('release/PB-1-x');
    fx.commit('[PB-1] code', { 'app/Foo.php': "<?php\n__('messages.ghost');\n" });
    const { findings } = await runExtraChecks({ git: simpleGit(fx.work), config: config({ builtinChecks: ['missing-translations'] }), releaseBranch: 'release/PB-1-x', stagingBranch: 'staging' });
    assert.deepEqual(findings, []);
  } finally {
    fx.cleanup();
  }
});

test('phpunit-final-methods: a test helper named like a final TestCase method is reported; test* methods and non-test files are not', async () => {
  const fx = scenario();
  try {
    fx.branch('release/PB-1-x');
    fx.commit('[PB-1] tests', {
      'tests/Feature/FooTest.php': "<?php\nclass FooTest extends TestCase {\n  protected function status($code) {}\n  public function testStatus() {}\n  private function name() {}\n}\n",
      'app/Models/Thing.php': "<?php\nclass Thing { public function status() {} }\n"
    });
    const { findings } = await runExtraChecks({ git: simpleGit(fx.work), config: config({ builtinChecks: ['phpunit-final-methods'] }), releaseBranch: 'release/PB-1-x', stagingBranch: 'staging' });
    assert.deepEqual(findings.map(f => f.name).sort(), ['name', 'status']);
    assert.ok(findings.every(f => f.file === 'tests/Feature/FooTest.php' && f.line > 0));
  } finally {
    fx.cleanup();
  }
});

test('phpunit-final-methods: release.phpunitFinalMethods replaces the default list', async () => {
  const fx = scenario();
  try {
    fx.branch('release/PB-1-x');
    fx.commit('[PB-1] tests', { 'tests/FooTest.php': "<?php\nclass FooTest extends TestCase {\n  function status() {}\n  function custom() {}\n}\n" });
    const { findings } = await runExtraChecks({ git: simpleGit(fx.work), config: config({ builtinChecks: ['phpunit-final-methods'], phpunitFinalMethods: ['custom'] }), releaseBranch: 'release/PB-1-x', stagingBranch: 'staging' });
    assert.deepEqual(findings.map(f => f.name), ['custom']);
  } finally {
    fx.cleanup();
  }
});

test('release-overlap: lists the files shared with another recent release branch; own task, disjoint and stale ones are ignored', async () => {
  const fx = scenario();
  try {
    fx.branch('release/PB-2-other');
    fx.commit('[PB-2] touches home', { 'resources/views/home.blade.php': '<p>pb2</p>\n', 'app/Only2.php': '<?php\n' });
    fx.push('release/PB-2-other');
    fx.branch('release/PB-3-disjoint');
    fx.commit('[PB-3] elsewhere', { 'app/Only3.php': '<?php\n' });
    fx.push('release/PB-3-disjoint');
    fx.branch('release/PB-1-x');
    fx.commit('[PB-1] touches home', { 'resources/views/home.blade.php': '<p>pb1</p>\n' });
    const git = simpleGit(fx.work);
    const run = (extra = {}) => runExtraChecks({ git, config: config({ builtinChecks: ['release-overlap'], ...extra }), releaseBranch: 'release/PB-1-x', stagingBranch: 'staging', taskId: 'PB-1' });
    const { findings } = await run();
    assert.equal(findings.length, 1);
    assert.equal(findings[0].name, 'origin/release/PB-2-other');
    assert.deepEqual(findings[0].files, ['resources/views/home.blade.php']);
    assert.match(findings[0].detail, /conflict/);
    // the activity window: three days later, a 1-day window no longer reaches a branch committed now
    const { findings: none } = await runExtraChecks({ git, config: config({ builtinChecks: ['release-overlap'], overlapDays: 1 }), releaseBranch: 'release/PB-1-x', stagingBranch: 'staging', taskId: 'PB-1', now: Date.now() + 3 * 86400 * 1000 });
    assert.deepEqual(none, []);
  } finally {
    fx.cleanup();
  }
});

test('custom checks: pattern over added lines, files glob, severity and message', () => {
  const added = new Map([
    ['app/A.php', [{ line: 3, text: 'dd($x);' }]],
    ['tests/A.php', [{ line: 1, text: 'dd($y);' }]],
    ['app/B.php', [{ line: 2, text: 'ok();' }]]
  ]);
  const findings = runCustomChecks(added, [{ name: 'no-dd', pattern: '\\bdd\\(', files: ['app/**'], severity: 'block', message: 'debug call left in' }]);
  assert.equal(findings.length, 1);
  assert.deepEqual({ check: findings[0].check, severity: findings[0].severity, file: findings[0].file, line: findings[0].line, detail: findings[0].detail }, { check: 'no-dd', severity: 'block', file: 'app/A.php', line: 3, detail: 'debug call left in' });
  assert.ok(globToRegex('app/**/*.php').test('app/Http/X.php'));
  assert.ok(!globToRegex('app/*.php').test('app/Http/X.php'));
});

test('a base ref git cannot resolve reports nothing instead of failing', async () => {
  const fx = scenario();
  try {
    fx.branch('release/PB-1-x');
    fx.commit('[PB-1] x', { 'app/Foo.php': "<?php\n__('messages.ghost');\n" });
    const out = await runExtraChecks({ git: simpleGit(fx.work), config: config(), releaseBranch: 'release/PB-1-x', stagingBranch: 'staging', baseRef: 'origin/release/nope' });
    assert.deepEqual(out, { findings: [], ran: [] });
  } finally {
    fx.cleanup();
  }
});

test('no builtin and no custom checks: nothing runs', async () => {
  const out = await runExtraChecks({ git: {}, config: config({ builtinChecks: [], checks: [] }), releaseBranch: 'x', stagingBranch: 'staging' });
  assert.deepEqual(out, { findings: [], ran: [] });
});
