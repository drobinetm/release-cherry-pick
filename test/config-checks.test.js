'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { validateConfig } = require('../src/config/validator');
const { getDefaultConfig } = require('../src/config/defaults');

const withRelease = (release) => ({ ...getDefaultConfig(), release: { ...getDefaultConfig().release, ...release } });

test('the default config is valid and enables the three built-in checks with a 60 day window', () => {
  const config = getDefaultConfig();
  assert.equal(validateConfig(config), true);
  assert.deepEqual(config.release.builtinChecks, ['missing-translations', 'phpunit-final-methods', 'release-overlap']);
  assert.equal(config.release.overlapDays, 60);
  assert.deepEqual(config.release.checks, []);
});

test('a valid custom check passes', () => {
  assert.equal(validateConfig(withRelease({ checks: [{ name: 'no-dd', pattern: '\\bdd\\(', files: ['app/**'], severity: 'block', message: 'x' }] })), true);
});

test('invalid release.checks entries are all reported', () => {
  assert.throws(() => validateConfig(withRelease({ checks: [{ name: '', pattern: '(' }, { name: 'a', pattern: 'x', severity: 'fatal' }, 'nope'] })), (error) => {
    assert.match(error.message, /release\.checks\[0\]\.name/);
    assert.match(error.message, /release\.checks\[0\]\.pattern is not a valid regular expression/);
    assert.match(error.message, /release\.checks\[1\]\.severity must be "warn" or "block"/);
    assert.match(error.message, /release\.checks\[2\] must be an object/);
    return true;
  });
});

test('unknown built-in check names and a bad overlap window are rejected', () => {
  assert.throws(() => validateConfig(withRelease({ builtinChecks: ['nope'] })), /release\.builtinChecks/);
  assert.throws(() => validateConfig(withRelease({ overlapDays: 0 })), /release\.overlapDays/);
});
