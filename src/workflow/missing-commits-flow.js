'use strict';

const inquirer = require('inquirer');
const logger = require('../utils/logger');
const { collectNeeds, findMissingCommits } = require('../git/missing-commits');

const LIST_LIMIT = 15;

const prompts = {
  async confirm(message) {
    const { includeNeededCommits } = await inquirer.prompt([
      { type: 'confirm', name: 'includeNeededCommits', message, default: false }
    ]);
    return includeNeededCommits;
  }
};

// The AI (or the pre-checks) said the commit needs something that isn't on the release branch. Instead
// of only stopping, look for the commits of the source branch that introduce it. Returns
//   { kind: 'none', notFound }   no commit introduces it (the caller reports BLOCKED)
//   { kind: 'declined', additions, reason }
//   { kind: 'accepted', additions, commits }   `commits` is the enlarged set, in history order
// `state` ({ decision }) makes it one question per task: once answered, later rounds reuse it.
async function resolveMissingCommits({ branchInfo, commits, outcome, stagingBranch, mode, maxDepth, releaseStatus, git, ask = prompts, state = {} }) {
  const { taskId } = branchInfo;
  const needs = collectNeeds(outcome);
  if (needs.length === 0) return { kind: 'none', notFound: [] };

  const { additions, notFound } = await findMissingCommits({
    git, sourceRef: branchInfo.sourceRef || `origin/${branchInfo.branchName}`, stagingBranch, taskId, current: commits, needs, maxDepth
  });
  if (additions.length === 0) return { kind: 'none', notFound };

  logger.warn(`${taskId} needs ${additions.length} more commit(s) that don't carry its ID:`);
  for (const entry of additions.slice(0, LIST_LIMIT)) {
    logger.warn(`  ${entry.hash.slice(0, 8)} (${entry.author}) ${entry.subject} [${entry.detail}]`);
  }
  if (additions.length > LIST_LIMIT) logger.warn(`  ...and ${additions.length - LIST_LIMIT} more`);
  if (notFound.length > 0) {
    logger.warn(`No commit of the source branch introduces: ${notFound.map(need => need.label).join(', ')}`);
  }

  if (state.decision === undefined || state.decision === null) {
    state.decision = mode === 'yes' ? true : mode === 'no' ? false
      : await ask.confirm(`${taskId} needs ${additions.length} more commit(s) to exist on the release branch (listed above). Include them and restart the series?`);
  }
  if (!state.decision) {
    return { kind: 'declined', additions, reason: `Needs ${additions.length} commit(s) that don't carry its ID (${additions.slice(0, 3).map(entry => entry.detail).join('; ')}); including them was declined` };
  }

  releaseStatus.addNote(taskId, `${additions.length} commit(s) were added because the task needs them (${additions.map(entry => `${entry.hash.slice(0, 8)} ${entry.subject} [${entry.detail}]`).slice(0, 5).join('; ')}${additions.length > 5 ? '; ...' : ''})`);
  const added = additions.map(entry => ({ hash: entry.hash, message: entry.subject }));
  return { kind: 'accepted', additions, commits: [...commits, ...added], added };
}

module.exports = { resolveMissingCommits, prompts };
