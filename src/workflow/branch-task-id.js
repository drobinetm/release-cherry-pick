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

// Branch info for a full branch name. The task ID comes from the name; when the name has none (e.g.
// "refactor/reminder-morph") the user is asked for one, with the IDs of the rest of the run as
// proposals. In non-interactive runs the answer key is "taskIdForBranch@<branch>". An empty answer
// skips the branch. `assignedTaskId` marks an ID that was given, not found in the name, so the
// release branch is named after both (see releaseBranchFor).
async function branchInfoFromName(branchName, config, { proposals = [] } = {}) {
  const found = extractTaskIdFromBranch(branchName, config.git.branchPrefix);
  if (found) {
    return { taskId: found, description: describeBranch(branchName, config.git.branchPrefix), branchName };
  }

  const proposed = proposals[0] || '';
  logger.warn(`${branchName} has no task ID in its name`);
  answers.setTask(branchName);
  const reply = await inquirer.prompt([{
    type: 'input',
    name: 'taskIdForBranch',
    message: `Task ID to release ${branchName} under${proposals.length > 0 ? ` (proposed: ${proposals.join(', ')})` : ''}; leave empty to skip it:`,
    default: proposed,
    filter: value => String(value || '').trim().toUpperCase(),
    validate: value => !value || isTaskId(value) || 'Expected a task ID such as PB-123'
  }]);
  answers.setTask(null);

  const taskId = reply.taskIdForBranch;
  if (!taskId) {
    logger.warn(`Skipping ${branchName}: no task ID given`);
    return null;
  }
  if (!isTaskId(taskId)) {
    logger.warn(`Skipping ${branchName}: "${taskId}" is not a task ID (expected e.g. PB-123)`);
    return null;
  }
  return { taskId, description: describeBranch(branchName, config.git.branchPrefix), branchName, assignedTaskId: true };
}

module.exports = { branchInfoFromName, proposeTaskIds };
