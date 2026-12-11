'use strict';

const inquirer = require('inquirer');
const logger = require('../utils/logger');
const { findReleaseBranchesForTask } = require('../git/existing-release');
const gitlabClient = require('../gitlab/client');
const { buildReleaseBranchName } = require('../git/release-branch');

const prompts = {
  // choices: [{ name, value }] with values 'abort' | 'continue' | 'use:<branch>'
  async choose(taskId, choices) {
    const { existingRelease } = await inquirer.prompt([
      { type: 'list', name: 'existingRelease', message: `${taskId} already has a release in progress. What now?`, choices, default: 'abort' }
    ]);
    return existingRelease;
  }
};

// Before anything is created for a task: is somebody already releasing it? Looks for release branches
// on origin named after the task (any suffix) and, when a GitLab token is available, for open or
// merged MRs whose source branch or title mentions it. Returns
//   { action: 'proceed' }                         nothing found, or --ignore-existing / "continue anyway"
//   { action: 'abort', reason, branches, mrs }    the user stops: nothing is created
//   { action: 'use-base', base, mrLink, branches, mrs }  stack on that existing release branch
// `mode` is 'ask' or 'ignore'. `lookups` are injectable for tests.
async function checkExistingRelease({ branchInfo, config, git, mode = 'ask', ask = prompts, lookups = {} }) {
  const { taskId } = branchInfo;
  const findBranches = lookups.findBranches || ((id, prefix) => findReleaseBranchesForTask(id, prefix, git));
  const findMrs = lookups.findMergeRequests || (async (id) => (gitlabClient.getToken(config) ? gitlabClient.findMergeRequestsForTask(config, id) : []));

  const prefix = (config.git.branchPrefix && config.git.branchPrefix.release) || 'release/';
  const branches = await findBranches(taskId, prefix);
  let mrs = [];
  try {
    mrs = await findMrs(taskId);
  } catch (error) {
    // Without the MR list the branch check still stands
    logger.warn(`Could not look for merge requests of ${taskId} (${error.message}); only release branches were checked`);
  }

  if (branches.length === 0 && mrs.length === 0) {
    return { action: 'proceed' };
  }

  logger.warn(`${taskId} seems to be already released or in progress:`);
  for (const branch of branches) logger.warn(`  release branch on origin: ${branch}`);
  for (const mr of mrs) logger.warn(`  MR !${mr.iid} (${mr.state}) ${mr.sourceBranch} -> ${mr.targetBranch}: ${mr.title} ${mr.url}`);

  if (mode === 'ignore') {
    logger.warn(`Continuing anyway (--ignore-existing)`);
    return { action: 'proceed', branches, mrs };
  }

  // A branch with the very name this run would create can't be a base: it would clash with it
  const derived = buildReleaseBranchName(branchInfo.branchName, config.git.branchPrefix);
  const choices = [{ name: 'Stop: it is already being released (nothing is created)', value: 'abort' }];
  for (const branch of branches.filter(name => name !== derived)) {
    choices.push({ name: `Use origin/${branch} as the base: stack this release on it`, value: `use:${branch}` });
  }
  choices.push({ name: 'Continue anyway', value: 'continue' });

  const answer = await ask.choose(taskId, choices);
  if (answer === 'continue') return { action: 'proceed', branches, mrs };
  if (typeof answer === 'string' && answer.startsWith('use:')) {
    const base = answer.slice('use:'.length);
    const mr = mrs.find(item => item.sourceBranch === base);
    return { action: 'use-base', base, mrLink: mr ? mr.url : null, branches, mrs };
  }
  const reason = `Already being released: ${[...branches.map(name => `branch ${name}`), ...mrs.map(mr => `MR !${mr.iid} (${mr.state})`)].join(', ')}`;
  return { action: 'abort', reason, branches, mrs };
}

module.exports = { checkExistingRelease, prompts };
