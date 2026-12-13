'use strict';

const inquirer = require('inquirer');
const answers = require('../utils/answers');
const logger = require('../utils/logger');
const { extractTaskIdFromBranch, describeBranch, isTaskId } = require('../git/branch-parser');

// Task IDs worth proposing for a branch that has none: the ones of the other branches in the same run
function proposeTaskIds(names, branchPrefix) {
  const ids = [];
  for (const name of names) {
    const id = isTaskId(name) ? name.toUpperCase() : extractTaskIdFromBranch(name, branchPrefix);
    if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

// The release branch proposed for a branch without a task ID: "<release>/<ID>-<branch with / as ->"
// when the run has an ID to borrow, else "<release>/<branch with / as ->"
function proposeReleaseBranch(branchName, branchPrefix, proposals = []) {
  const slug = branchName.replace(/\/+/g, '-');
  return `${branchPrefix.release || 'release/'}${proposals[0] ? `${proposals[0]}-` : ''}${slug}`;
}

// The ID a release branch name carries, if any: "release/PB-T1468-reminder-morph" -> "PB-T1468"
function taskIdOfReleaseBranch(releaseBranch, branchPrefix) {
  return extractTaskIdFromBranch(releaseBranch, branchPrefix);
}

// Branch info for a full branch name. The task ID comes from the name. When the name has none
// (e.g. "refactor/reminder-morph") the user is asked for the release branch to create, with a
// proposal; the ID is optional and is taken from the name they give. Such a branch is released as
// a whole (`wholeBranch`): every commit of it that the base lacks goes to the release branch, with
// no filtering by task tag. Without an ID, `taskId` is just a label (the source branch name) and
// `hasTaskId` is false. In non-interactive runs the answer key is "releaseBranchName@<branch>";
// an empty answer skips the branch.
async function branchInfoFromName(branchName, config, { proposals = [] } = {}) {
  const found = extractTaskIdFromBranch(branchName, config.git.branchPrefix);
  if (found) {
    return { taskId: found, hasTaskId: true, description: describeBranch(branchName, config.git.branchPrefix), branchName };
  }

  const proposed = proposeReleaseBranch(branchName, config.git.branchPrefix, proposals);
  logger.warn(`${branchName} has no task ID in its name: it is released as a whole under a release branch of your choice`);
  answers.setTask(branchName);
  const reply = await inquirer.prompt([{
    type: 'input',
    name: 'releaseBranchName',
    message: `Release branch for all the commits of ${branchName} (an ID in its name, e.g. PB-123, goes to the MR); leave empty to skip it:`,
    default: proposed,
    filter: value => String(value || '').trim(),
    validate: value => !value || /^[\w./-]+$/.test(value) || 'Use letters, digits, ".", "_", "-" and "/" only'
  }]);
  answers.setTask(null);

  const releaseBranch = reply.releaseBranchName;
  if (!releaseBranch) {
    logger.warn(`Skipping ${branchName}: no release branch given`);
    return null;
  }
  if (!/^[\w./-]+$/.test(releaseBranch) || releaseBranch.endsWith('/') || releaseBranch.includes('..')) {
    logger.warn(`Skipping ${branchName}: "${releaseBranch}" is not a valid branch name`);
    return null;
  }
  const taskId = taskIdOfReleaseBranch(releaseBranch, config.git.branchPrefix);
  return {
    taskId: taskId || branchName,
    hasTaskId: Boolean(taskId),
    description: describeBranch(branchName, config.git.branchPrefix),
    branchName,
    releaseBranch,
    wholeBranch: true
  };
}

module.exports = { branchInfoFromName, proposeTaskIds, proposeReleaseBranch };
