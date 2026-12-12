'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { simpleGit } = require('simple-git');
const { createFixture } = require('./helpers/git-fixture');
const { createToolbox, TOOL_DEFINITIONS } = require('../src/ai/tools');

// staging: composer, a base class, a secret and a view; the source branch adds a class (twice edited), a view include and a migration
function scenario() {
  const fx = createFixture();
  fx.git('checkout', '-q', 'staging');
  fx.commit('base', {
    'composer.json': JSON.stringify({ autoload: { 'psr-4': { 'App\\': 'app/' } } }),
    'app/Base.php': '<?php\nnamespace App;\nclass Base {}\n',
    '.env': 'SECRET=abc\n',
    'config/secrets.json': '{}\n'
  });
  fx.git('push', '-q', 'origin', 'staging');
  fx.branch('feature/PB-T1-x');
  const c = {};
  c.first = fx.commit('[PB-T1] kpi with a legacy flag', { 'app/Kpi.php': '<?php\nnamespace App;\nclass Kpi { const LEGACY_FLAG = 1; }\n', 'resources/views/kpi.blade.php': "@include('kpi.missing')\n" });
  c.second = fx.commit('[PB-T1] modern flag', { 'app/Kpi.php': '<?php\nnamespace App;\nclass Kpi { const MODERN_FLAG = 1; }\n', 'database/migrations/2026_create_kpis.php': "<?php\nSchema::create('kpis', function () {});\n" });
  fx.push('feature/PB-T1-x');
  fx.git('checkout', '-q', 'staging');
  c.outside = fx.commit('staging moves on', { 'app/Later.php': '<?php\n' });
  fx.git('push', '-q', 'origin', 'staging');
  const git = simpleGit(fx.work);
  const make = (extra = {}) => createToolbox({ git, cwd: fx.work, stagingBranch: 'staging', sourceRef: 'origin/feature/PB-T1-x', ...extra });
  return { fx, c, git, make };
}

test('the tool set is read-only and fixed; lint exists only with verify commands', () => {
  const names = TOOL_DEFINITIONS.map(tool => tool.name);
  assert.deepEqual(names, ['read_file', 'grep', 'git_log', 'git_show', 'file_exists', 'class_exists', 'schema', 'references', 'lint']);
  const { fx, make } = scenario();
  try {
    assert.ok(!make().definitions.some(tool => tool.name === 'lint'));
    assert.ok(make({ runVerify: async () => ({ ok: true, command: 'x' }), verifyCommands: ['php -l {file}'] }).definitions.some(tool => tool.name === 'lint'));
    for (const tool of TOOL_DEFINITIONS) assert.ok(tool.parameters.properties && tool.description, tool.name);
  } finally {
    fx.cleanup();
  }
});

test('refs: release, base, source and the commits of the source range; nothing else', async () => {
  const { fx, c, make } = scenario();
  try {
    const box = make();
    for (const ref of ['release', 'base', 'source', c.first, c.first.slice(0, 8)]) {
      const result = await box.call('file_exists', { ref, path: 'composer.json' });
      assert.ok(result.ok, `${ref}: ${result.text}`);
    }
    for (const ref of ['origin/other', 'main', 'HEAD~1', '--all', c.outside, 'refs/heads/staging', '', 42]) {
      const result = await box.call('file_exists', { ref, path: 'composer.json' });
      assert.equal(result.ok, false, String(ref));
      assert.match(result.text, /^error: (ref must be one of|commit .* is not a commit of the source range|file_exists\.ref must be a string)/);
    }
    assert.match((await box.call('file_exists', { ref: 'source', path: 'app/Kpi.php' })).text, /^yes/);
    assert.match((await box.call('file_exists', { ref: 'base', path: 'app/Kpi.php' })).text, /^no/);
    assert.match((await box.call('file_exists', { ref: 'release', path: 'app/Later.php' })).text, /^yes/, 'release is the checked-out branch');
  } finally {
    fx.cleanup();
  }
});

test('paths: no escaping the repository, no options, and secret files are never shown', async () => {
  const { fx, make } = scenario();
  try {
    const box = make();
    for (const bad of ['../outside', '/etc/passwd', '-rf', 'a/../../b', '', 'x\0y']) {
      assert.equal((await box.call('read_file', { ref: 'source', path: bad })).ok, false, JSON.stringify(bad));
    }
    for (const secret of ['.env', 'config/secrets.json', 'deploy/id_rsa', 'certs/site.pem']) {
      const result = await box.call('read_file', { ref: 'base', path: secret });
      assert.equal(result.ok, false, secret);
      assert.match(result.text, /may hold secrets: it is never shown/);
    }
    // a grep that would hit a secret file never lists it
    const found = await box.call('grep', { ref: 'base', pattern: 'SECRET' });
    assert.doesNotMatch(found.text, /\.env/);
    assert.match(found.text, /no match/);
  } finally {
    fx.cleanup();
  }
});

test('read_file, grep, git_log and git_show answer from the allowed refs', async () => {
  const { fx, c, make } = scenario();
  try {
    const box = make();
    assert.match((await box.call('read_file', { ref: 'source', path: 'app/Kpi.php' })).text, /^1: <\?php\n2: namespace App;\n3: class Kpi \{ const MODERN_FLAG = 1; \}/);
    assert.equal((await box.call('read_file', { ref: 'source', path: 'app/Kpi.php', start: 3, end: 3 })).text, '3: class Kpi { const MODERN_FLAG = 1; }');
    assert.match((await box.call('read_file', { ref: 'release', path: 'app/Kpi.php' })).text, /does not exist at release/);
    assert.match((await box.call('grep', { ref: 'source', pattern: 'MODERN_FLAG' })).text, /app\/Kpi\.php:3:/);
    assert.match((await box.call('grep', { ref: 'source', pattern: 'modern_flag', ignoreCase: true, paths: ['app'] })).text, /app\/Kpi\.php/);

    const log = (await box.call('git_log', {})).text;
    assert.match(log, /kpi with a legacy flag\n.*modern flag/);
    assert.doesNotMatch(log, /staging moves on/, 'only the source range');
    const history = (await box.call('git_log', { symbol: 'LEGACY_FLAG' })).text.split('\n');
    assert.match(history[0], new RegExp(c.first.slice(0, 9) + '.*adds LEGACY_FLAG'));
    assert.match(history[1], new RegExp(c.second.slice(0, 9) + '.*removes LEGACY_FLAG'));
    assert.match((await box.call('git_log', { symbol: 'NO_SUCH_THING' })).text, /no commit of the source range matches/);
    assert.match((await box.call('git_log', { path: 'app/Kpi.php' })).text, /modern flag/);

    assert.match((await box.call('git_show', { commit: c.second, path: 'app/Kpi.php' })).text, /-class Kpi \{ const LEGACY_FLAG = 1; \}\n\+class Kpi \{ const MODERN_FLAG = 1; \}/);
    assert.equal((await box.call('git_show', { commit: c.outside, path: 'app/Later.php' })).ok, false, 'a commit outside the range is refused');
    assert.match((await box.call('git_show', { commit: c.first, path: 'app/Base.php' })).text, /does not change app\/Base\.php/);
  } finally {
    fx.cleanup();
  }
});

test('class_exists, schema and references use the PSR-4 map, the migrations and the release tree', async () => {
  const { fx, make } = scenario();
  try {
    const box = make();
    assert.match((await box.call('class_exists', { fqcn: 'App\\Base' })).text, /^yes: App\\Base is app\/Base\.php at release/);
    assert.match((await box.call('class_exists', { fqcn: 'App\\Kpi' })).text, /^no: App\\Kpi would be app\/Kpi\.php, which does not exist at release/);
    assert.match((await box.call('class_exists', { fqcn: 'App\\Kpi', ref: 'source' })).text, /^yes/);
    assert.match((await box.call('class_exists', { fqcn: 'Illuminate\\Support\\Str' })).text, /not under a PSR-4 prefix/);
    assert.equal((await box.call('class_exists', { fqcn: 'not a class' })).ok, false);

    assert.match((await box.call('schema', { table: 'kpis' })).text, /migrations on staging mention it: none; migrations only on the source branch: [0-9a-f]+ \[PB-T1\] modern flag/);
    assert.equal((await box.call('schema', { table: "x'; drop" })).ok, false);

    const refs = (await box.call('references', { file: 'resources/views/kpi.blade.php' })).text;
    assert.match(refs, /view kpi\.missing: MISSING on the release branch/);
  } finally {
    fx.cleanup();
  }
});

test('lint runs only the configured verify commands on a safe path', async () => {
  const { fx, make } = scenario();
  try {
    const seen = [];
    const box = make({ verifyCommands: ['php -l {file}'], runVerify: async (template, file) => { seen.push([template, file]); return { ok: false, command: 'php -l ' + file, output: 'syntax error' }; } });
    const result = await box.call('lint', { path: 'app/Base.php' });
    assert.equal(result.text, 'php -l app/Base.php: FAILED — syntax error');
    assert.deepEqual(seen, [['php -l {file}', 'app/Base.php']]);
    assert.equal((await box.call('lint', { path: '../x' })).ok, false);
    assert.match((await make().call('lint', { path: 'a' })).text, /unknown tool "lint"/);
  } finally {
    fx.cleanup();
  }
});

test('the result cap never leaves half a multibyte character behind', async () => {
  const { fx, make } = scenario();
  try {
    fx.git('checkout', '-q', 'feature/PB-T1-x');
    fx.commit('[PB-T1] accents', { 'app/Acc.php': '\u00e9'.repeat(100) + '\n' });
    fx.push('feature/PB-T1-x');
    const cut = (await make({ maxResultBytes: 60 }).call('read_file', { ref: 'source', path: 'app/Acc.php' })).text;
    const kept = cut.split('\n... (result cut')[0];
    assert.ok(Buffer.byteLength(kept, 'utf8') <= 60);
    assert.doesNotMatch(kept, /\uFFFD/);
  } finally {
    fx.cleanup();
  }
});

test('git_log with a symbol says so when the symbol history comes back empty', async () => {
  let logs = 0;
  const git = { raw: async (args) => (args[0] === 'log' && logs++ === 0 ? 'abc1234 [PB-T1] subject\n' : '') };
  const box = createToolbox({ git, cwd: '/repo', stagingBranch: 'staging', sourceRef: 'origin/feature/x' });
  assert.match((await box.call('git_log', { symbol: 'GONE' })).text, /no commit of the source range adds or removes GONE/);
});

test('arguments are validated and results are capped; every call is logged', async () => {
  const { fx, make } = scenario();
  try {
    const box = make({ maxResultBytes: 60 });
    assert.match((await box.call('nope', {})).text, /unknown tool "nope"; the tools are/);
    assert.match((await box.call('read_file', { ref: 'source' })).text, /needs path/);
    assert.match((await box.call('read_file', { ref: 'source', path: 'a', extra: 1 })).text, /has no argument "extra"/);
    assert.match((await box.call('read_file', { ref: 'source', path: 'a', start: 'x' })).text, /must be an integer/);
    assert.match((await box.call('read_file', { ref: 'source', path: 5 })).text, /must be a string/);
    assert.match((await box.call('read_file', 'oops')).text, /args must be an object/);
    assert.match((await box.call('grep', { ref: 'source', pattern: 'x'.repeat(300) })).text, /at most 200 characters/);
    assert.match((await box.call('read_file', { ref: 'source', path: 'x'.repeat(600) })).text, /larger than 500 bytes/);
    const cut = await box.call('read_file', { ref: 'source', path: 'app/Kpi.php' });
    assert.ok(cut.ok);
    assert.match(cut.text, /result cut at 60 bytes/);
    assert.ok(Buffer.byteLength(cut.text.split('\n... (result cut')[0], 'utf8') <= 60);
    assert.equal(box.log.length, 9);
    assert.equal(box.log.at(-1).tool, 'read_file');
    assert.equal(box.log.at(-1).ok, true);
    assert.equal(box.log[0].ok, false);
  } finally {
    fx.cleanup();
  }
});
