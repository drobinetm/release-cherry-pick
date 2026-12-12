'use strict';

// The version lifecycle stamps CHANGELOG.md, and the changelog itself keeps the shape the stamp relies on.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stamp } = require('../scripts/stamp-changelog');

test('Unreleased becomes the new version and a fresh Unreleased is left on top', () => {
  const text = '# Changelog\n\n## [Unreleased]\n\n### Added\n\n- a thing\n\n## [1.0.0] - 2026-01-01\n\n- old\n';
  const out = stamp(text, '1.1.0', '2026-02-02');
  assert.match(out, /## \[Unreleased\]\n\n## \[1\.1\.0\] - 2026-02-02\n\n### Added\n\n- a thing/);
  assert.match(out, /## \[1\.0\.0\] - 2026-01-01/);
});

test('an empty Unreleased or a missing one stops the release', () => {
  assert.throws(() => stamp('# C\n\n## [Unreleased]\n\n## [1.0.0] - x\n', '1.1.0', 'd'), /nothing under/);
  assert.throws(() => stamp('# C\n', '1.1.0', 'd'), /no "## \[Unreleased\]"/);
});

test('the real CHANGELOG.md can be stamped and package.json runs the stamp on npm version', () => {
  const root = path.join(__dirname, '..');
  assert.ok(stamp(fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8'), '9.9.9', '2099-01-01').includes('## [9.9.9] - 2099-01-01'));
  assert.match(require('../package.json').scripts.version, /stamp-changelog/);
});
