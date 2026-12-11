'use strict';

const { createGit } = require('./instance');

const defaultGit = createGit();

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Release branches on origin that already carry the task ID, whatever their suffix:
// origin/release/*<TASK-ID>* (case-insensitive, the ID not being part of a longer one).
// Returns the branch names without the "origin/" prefix.
async function findReleaseBranchesForTask(taskId, releasePrefix = 'release/', git = defaultGit) {
  const out = await git.raw(['for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin']);
  const matcher = new RegExp(`^origin/${escapeRegex(releasePrefix)}.*(?<![A-Za-z0-9])${escapeRegex(taskId)}(?![A-Za-z0-9])`, 'i');
  return out.split('\n').map(line => line.trim()).filter(name => matcher.test(name)).map(name => name.slice('origin/'.length));
}

module.exports = { findReleaseBranchesForTask };
