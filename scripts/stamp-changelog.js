'use strict';

// Runs from the "version" npm lifecycle (`npm version patch|minor|major`): renames "## [Unreleased]" in CHANGELOG.md to the
// new version and date, and leaves a fresh empty "## [Unreleased]" on top. The "version" script then stages the file so it is
// part of the version commit. A changelog with nothing under Unreleased stops the release.

const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', 'CHANGELOG.md');

function stamp(text, version, date) {
  const marker = '## [Unreleased]';
  const start = text.indexOf(marker);
  if (start === -1) throw new Error('CHANGELOG.md has no "## [Unreleased]" section');
  const bodyStart = start + marker.length;
  const next = text.indexOf('\n## [', bodyStart);
  const body = text.slice(bodyStart, next === -1 ? text.length : next);
  if (!/^\s*- /m.test(body)) throw new Error('CHANGELOG.md has nothing under "## [Unreleased]": describe the changes before releasing');
  return `${text.slice(0, start)}${marker}\n\n## [${version}] - ${date}${text.slice(bodyStart)}`;
}

if (require.main === module) {
  try {
    const version = process.env.npm_package_version || require('../package.json').version;
    const date = new Date().toISOString().slice(0, 10);
    fs.writeFileSync(FILE, stamp(fs.readFileSync(FILE, 'utf8'), version, date));
    console.log(`CHANGELOG.md: Unreleased -> ${version} (${date})`);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

module.exports = { stamp };
