'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { mergeWithDefaults, withoutSecrets, shouldPersistSecrets } = require('../src/config/loader');
const { getDefaultConfig } = require('../src/config/defaults');
const { validateConfig } = require('../src/config/validator');

test('mergeWithDefaults fills in missing options and keeps the saved ones', () => {
  const merged = mergeWithDefaults(getDefaultConfig(), { git: { stagingBranch: 'develop' }, ai: { enabled: false } });
  assert.equal(merged.git.stagingBranch, 'develop');
  assert.equal(merged.git.branchSource, 'local');
  assert.equal(merged.ai.enabled, false);
  assert.equal(merged.ai.language, 'es');
  assert.equal(merged.security.persistSecrets, true);
  assert.deepEqual(merged.release.defaultLabels, []);
});

test('mergeWithDefaults replaces arrays instead of merging them and keeps unknown keys', () => {
  const merged = mergeWithDefaults({ list: ['a', 'b'], nested: { x: 1 } }, { list: ['c'], extra: true, nested: { y: 2 } });
  assert.deepEqual(merged.list, ['c']);
  assert.equal(merged.extra, true);
  assert.deepEqual(merged.nested, { x: 1, y: 2 });
});

test('an old config file without the newer sections still validates once merged', () => {
  const old = { git: { stagingBranch: 'staging' }, gitlab: { token: 'glpat-x' }, ai: { enabled: true, apiKey: 'k' } };
  const merged = mergeWithDefaults(getDefaultConfig(), old);
  assert.equal(validateConfig(merged), true);
});

test('validateConfig rejects an empty ai.language and a non-boolean persistSecrets', () => {
  const config = getDefaultConfig();
  config.ai.language = '';
  config.security.persistSecrets = 'no';
  assert.throws(() => validateConfig(config), (error) => {
    assert.match(error.message, /ai\.language/);
    assert.match(error.message, /security\.persistSecrets/);
    return true;
  });
});

test('withoutSecrets blanks the token and API key only when persistSecrets is false', () => {
  const config = getDefaultConfig();
  config.gitlab.token = 'glpat-secret';
  config.ai.apiKey = 'sk-secret';

  assert.equal(shouldPersistSecrets(config), true);
  assert.equal(withoutSecrets(config), config);

  config.security.persistSecrets = false;
  assert.equal(shouldPersistSecrets(config), false);
  const safe = withoutSecrets(config);
  assert.equal(safe.gitlab.token, '');
  assert.equal(safe.ai.apiKey, '');
  // the in-memory config keeps them for the current run
  assert.equal(config.gitlab.token, 'glpat-secret');
  assert.equal(config.ai.apiKey, 'sk-secret');
});

test('saveConfig writes no secret to disk when persistSecrets is false', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcp-config-'));
  process.env.RELEASE_CHERRY_PICK_CONFIG_DIR = dir;
  try {
    const { saveConfig, getConfigPath } = require('../src/config/loader');
    const config = getDefaultConfig();
    config.gitlab.token = 'glpat-secret';
    config.ai.apiKey = 'sk-secret';
    config.security.persistSecrets = false;
    saveConfig(config);
    const written = fs.readFileSync(getConfigPath(), 'utf8');
    assert.ok(!written.includes('glpat-secret'));
    assert.ok(!written.includes('sk-secret'));
  } finally {
    delete process.env.RELEASE_CHERRY_PICK_CONFIG_DIR;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a saved config that chose ai.language and never release.mrLanguage keeps that language for the MRs', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { execFileSync } = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcp-lang-'));
  try {
    const run = (saved) => execFileSync(process.execPath, ['-e', `
      const fs = require('fs'), path = require('path');
      const loader = require(${JSON.stringify(path.join(__dirname, '..', 'src/config/loader'))});
      const file = loader.getConfigPath();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, ${JSON.stringify(JSON.stringify(saved))});
      console.log(loader.loadConfig({ validate: false }).release.mrLanguage);
    `], { cwd: dir, env: { ...process.env, RELEASE_CHERRY_PICK_CONFIG_DIR: path.join(dir, 'cfg') }, encoding: 'utf8' }).trim();
    assert.equal(run({ ai: { language: 'es' } }), 'es');
    assert.equal(run({ ai: { language: 'en' } }), 'en');
    assert.equal(run({ ai: { language: 'es' }, release: { mrLanguage: 'en' } }), 'en', 'an explicit mrLanguage wins');
    assert.equal(run({}), 'en', 'English by default');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
