'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { simpleGit } = require('simple-git');
const { createFixture, runRelease } = require('./helpers/git-fixture');
const answers = require('./helpers/model-answers');
const { buildInvestigation, symbolHistory, definitionsAtTip, similarInOurs, tablesIn, partsOf } = require('../src/git/investigation');

// A branch where an identifier is added and then superseded, another one stays, and a table gets its migration
function scenario() {
  const fx = createFixture();
  fx.git('checkout', '-q', 'staging');
  fx.commit('base', { 'app/Alerts.php': '<?php\nclass Alerts\n{\n    public function load() {}\n}\n' });
  fx.git('push', '-q', 'origin', 'staging');
  fx.branch('feature/PB-T1-alerts');
  const c = {};
  c.fake = fx.commit('[PB-T1] alerts with a fake port', { 'app/Alerts.php': '<?php\nclass Alerts\n{\n    private FakeAlertsPort $port;\n    public function load() {}\n}\n' });
  c.real = fx.commit('[PB-T1] real alerts port', {
    'app/Alerts.php': '<?php\nclass Alerts\n{\n    private EloquentAlerts $port;\n    public function load() {}\n}\n',
    'app/EloquentAlerts.php': '<?php\nclass EloquentAlerts\n{\n    public function rows() { return DB::table(\'kpi_values\')->get(); }\n}\n',
    'database/migrations/2026_01_01_create_kpi_values.php': '<?php\nSchema::create(\'kpi_values\', function () {});\n'
  });
  fx.push('feature/PB-T1-alerts');
  fx.git('checkout', '-q', 'staging');
  return { fx, c, git: simpleGit(fx.work) };
}
const hunk = (...lines) => ({ commit: 'x', hunk: { header: '@@ -1 +1 @@', lines: lines.map(text => ({ type: '+', text })) } });

test('a symbol the task adds and a later commit removes is flagged as superseded, with the history that shows it', async () => {
  const { fx, c, git } = scenario();
  try {
    const history = await symbolHistory(git, 'origin/feature/PB-T1-alerts', 'staging', 'FakeAlertsPort');
    assert.deepEqual(history.map(item => [item.hash, item.added > 0, item.removed > 0]), [[c.fake, true, false], [c.real, false, true]]);

    const text = await buildInvestigation({
      git, sourceRef: 'origin/feature/PB-T1-alerts', stagingBranch: 'staging', symbols: ['FakeAlertsPort', 'EloquentAlerts'],
      hunks: [hunk("        return DB::table('kpi_values')->get();")], ours: '<?php\nclass Alerts { /* EloquentAlertsLegacy */ }\n', ownedFiles: ['app/Alerts.php', 'app/EloquentAlerts.php']
    });
    assert.match(text, new RegExp('SYMBOL FakeAlertsPort  \\[SUPERSEDED by ' + c.real.slice(0, 9)));
    assert.match(text, /history \(source range\): .*"\[PB-T1\] alerts with a fake port" \(adds\); .*"\[PB-T1\] real alerts port" \(removes\)/);
    assert.match(text, /SYMBOL FakeAlertsPort[^\n]*\n[^\n]*\n {2}source tip: not present/);
    // the symbol that stays: not flagged, defined at the tip, similar name in OURS, used by owned files
    const eloquent = text.slice(text.indexOf('SYMBOL EloquentAlerts'));
    assert.doesNotMatch(eloquent.split('\n')[0], /SUPERSEDED/);
    assert.match(eloquent, /source tip: app\/EloquentAlerts\.php:2 {2}class EloquentAlerts/);
    assert.match(eloquent, /OURS: does not have it; similar names in OURS: EloquentAlertsLegacy/);
    assert.match(eloquent, /used by owned files: app\/Alerts\.php, app\/EloquentAlerts\.php/);
    // (d) the table the hunk reads, and the migration that exists only on the source branch
    assert.match(text, /TABLE kpi_values: migrations on staging mention it: none; migrations only on the source branch: [0-9a-f]+ \[PB-T1\] real alerts port/);
  } finally {
    fx.cleanup();
  }
});

test('the investigation is bounded and says what it left out', async () => {
  const { fx, git } = scenario();
  try {
    const text = await buildInvestigation({ git, sourceRef: 'origin/feature/PB-T1-alerts', stagingBranch: 'staging', symbols: ['FakeAlertsPort', 'EloquentAlerts'], maxBytes: 200 });
    assert.ok(Buffer.byteLength(text, 'utf8') < 600);
    assert.match(text, /more entries left out: the investigation is bounded/);
    assert.equal(await buildInvestigation({ git, sourceRef: 'origin/feature/PB-T1-alerts', stagingBranch: 'staging', symbols: [] }), '(nothing to investigate)');
  } finally {
    fx.cleanup();
  }
});

test('definitions are ranked before plain mentions and tests last; helpers read identifiers sensibly', async () => {
  const { fx, git } = scenario();
  try {
    const found = await definitionsAtTip(git, 'origin/feature/PB-T1-alerts', 'EloquentAlerts');
    assert.ok(found.total >= 2);
    assert.match(found.shown[0], /class EloquentAlerts/);
    assert.deepEqual((await definitionsAtTip(git, 'origin/feature/PB-T1-alerts', 'NoSuchThing')), { total: 0, shown: [] });
  } finally {
    fx.cleanup();
  }
  assert.deepEqual(partsOf('KPI_ROW_MAPPER'), ['mapper']);
  assert.deepEqual(partsOf('ExecutiveAccount'), ['executive', 'account']);
  assert.deepEqual(similarInOurs('EXECUTIVE_ACCOUNT', 'const EXECUTIVE_ACCOUNTS = 1; const OTHER = 2;'), ['EXECUTIVE_ACCOUNTS']);
  assert.deepEqual(similarInOurs('XY', 'anything'), []);
  assert.deepEqual(tablesIn([hunk("DB::table('kpi_values')->get();", "Schema::hasTable('audits');", "protected $table = 'reminders';")]).sort(), ['audits', 'kpi_values', 'reminders']);
});

// (I) prefetch through the real flow: the prompt carries the investigation and flags what a later commit supersedes
function conflictFixture() {
  const fx = createFixture();
  fx.git('checkout', '-q', 'staging');
  fx.commit('base', { 'a.conf': 'alpha=base\n' });
  fx.git('push', '-q', 'origin', 'staging');
  fx.branch('feature/PB-1-x');
  fx.commit('[PB-1] legacy flag', { 'a.conf': 'alpha=base\nlegacy_flag=on\n' });
  fx.commit('[PB-1] modern flag replaces it', { 'a.conf': 'alpha=base\nmodern_flag=on\n' });
  fx.push('feature/PB-1-x');
  fx.git('checkout', '-q', 'staging');
  fx.commit('staging flag', { 'a.conf': 'alpha=base\nstaging_flag=on\n' });
  fx.git('push', '-q', 'origin', 'staging');
  return fx;
}
const accept = { acceptOwnership: true };

test('prefetch mode: the prompt carries the INVESTIGATION block with the superseded symbol flagged', () => {
  const fx = conflictFixture();
  try {
    const merged = 'alpha=base\nstaging_flag=on\nmodern_flag=on\n';
    const { code, out, aiRequests } = runRelease(fx, ['-b', 'PB-1', '--ai-resolve', '--ai-mode', 'prefetch'], accept, { files: true, ai: { responses: [answers.resolved('a.conf', merged)] } });
    assert.equal(code, 0, out);
    assert.match(out, /mode: prefetch/);
    const prompt = aiRequests[0].messages[0].content;
    assert.match(prompt, /INVESTIGATION \(done by the tool for you, from the source history\):/);
    assert.match(prompt, /SYMBOL legacy_flag {2}\[SUPERSEDED by [0-9a-f]{9} \[PB-1\] modern flag replaces it/);
    assert.doesNotMatch(prompt, /SYMBOL modern_flag {2}\[SUPERSEDED/);
    assert.match(prompt, /- INVESTIGATION: facts the tool gathered from git/);
    assert.equal(fx.git('show', 'release/PB-1-x:a.conf') + '\n', merged);
  } finally {
    fx.cleanup();
  }
});

test('in native mode the tool does not prefetch: the block says there is nothing', () => {
  const fx = conflictFixture();
  try {
    const merged = 'alpha=base\nstaging_flag=on\nmodern_flag=on\n';
    const { code, out, aiRequests } = runRelease(fx, ['-b', 'PB-1', '--ai-resolve', '--ai-mode', 'native'], accept, { files: true, ai: { responses: [answers.resolved('a.conf', merged)] } });
    assert.equal(code, 0, out);
    assert.match(aiRequests[0].messages[0].content, /INVESTIGATION \(done by the tool for you, from the source history\):\n\(none\)/);
  } finally {
    fx.cleanup();
  }
});
