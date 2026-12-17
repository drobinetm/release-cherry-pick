'use strict';

// config --init asks for the extra checks (builtinChecks, overlapDays) and saves them.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');
const { createFixture, TOOL_DIR } = require('./helpers/git-fixture');

function runWizard(fx, answers) {
  const env = { ...process.env, RELEASE_CHERRY_PICK_CONFIG_DIR: path.join(fx.root, 'config') };
  const answerArgs = Object.entries(answers).flatMap(([name, value]) => ['--answer', `${name}=${JSON.stringify(value)}`]);
  const result = spawnSync(process.execPath, [path.join(TOOL_DIR, 'scripts/sandbox/run-config.js'), '--work', fx.work, ...answerArgs], { env, encoding: 'utf8' });
  const out = `${result.stdout}${result.stderr}`;
  const saved = out.match(/--- saved (.+) ---/);
  return { code: result.status, out, config: saved ? JSON.parse(fs.readFileSync(saved[1], 'utf8')) : null };
}

test('the wizard saves the chosen built-in checks and the overlap window; the project\'s own checks are left alone', () => {
  const fx = createFixture();
  try {
    const { code, out, config } = runWizard(fx, { builtinChecks: ['release-overlap', 'missing-translations'], overlapDays: '30' });
    assert.equal(code, 0, out);
    assert.deepEqual(config.release.builtinChecks, ['release-overlap', 'missing-translations']);
    assert.equal(config.release.overlapDays, 30);
    assert.deepEqual(config.release.checks, []);
  } finally {
    fx.cleanup();
  }
});

test('with release-overlap unchecked the window is not asked and keeps its value', () => {
  const fx = createFixture();
  try {
    const { code, out, config } = runWizard(fx, { builtinChecks: ['phpunit-final-methods'] });
    assert.equal(code, 0, out);
    assert.deepEqual(config.release.builtinChecks, ['phpunit-final-methods']);
    assert.equal(config.release.overlapDays, 60);
  } finally {
    fx.cleanup();
  }
});

test('choosing no built-in check saves an empty list', () => {
  const fx = createFixture();
  try {
    const { code, out, config } = runWizard(fx, { builtinChecks: [] });
    assert.equal(code, 0, out);
    assert.deepEqual(config.release.builtinChecks, []);
  } finally {
    fx.cleanup();
  }
});
