'use strict';

const inquirer = require('inquirer');
const logger = require('../utils/logger');
const { computeTaskClosure, describeClosure } = require('../git/closure');

// How many commits of the groups that are off by default are offered in the list
const OFF_GROUP_LIMIT = 50;

const GROUPS = [
  ['tagged', 'tagged: the task ID is in the subject'],
  ['loose', 'loose: the task ID is elsewhere in the message'],
  ['selected', 'selected by hash'],
  ['file-closure', 'file-closure: untagged commits that touch the same files or add what the code references'],
  ['needed-by', 'needed-by: tagged for another task, but this task\'s code needs them'],
  ['other-task', 'other-task: tagged for another task (off by default)'],
  ['ignored', 'ignored: lock files, docs/specs, style-only or scratch commits (off by default)']
];

const describeEntry = (entry) => {
  const files = entry.files.slice(0, 3).join(', ') + (entry.files.length > 3 ? `, +${entry.files.length - 3}` : '');
  return `${entry.hash.slice(0, 8)} (${entry.author}) ${entry.subject} — ${files}${entry.detail ? ` [${entry.detail}]` : ''}`;
};

const prompts = {
  // Returns the hashes the user keeps selected
  async pick(candidates, taskId) {
    const choices = [];
    for (const [reason, title] of GROUPS) {
      let group = candidates.filter(entry => entry.reason === reason);
      if (group.length === 0) continue;
      const hidden = ['other-task', 'ignored'].includes(reason) ? Math.max(0, group.length - OFF_GROUP_LIMIT) : 0;
      group = group.slice(0, group.length - hidden);
      choices.push(new inquirer.Separator(`── ${title} (${group.length}${hidden ? ` of ${group.length + hidden}` : ''})`));
      for (const entry of group) {
        choices.push({ name: describeEntry(entry), value: entry.hash, checked: entry.selected });
      }
    }
    const { taskClosure } = await inquirer.prompt([
      { type: 'checkbox', name: 'taskClosure', message: `Commits to release for ${taskId} (space to toggle):`, pageSize: 20, choices }
    ]);
    return taskClosure;
  }
};

// Grows the commits chosen for a task into its closure (see git/closure.js) and lets the user
// confirm the list. `mode`: 'ask' (prompt, only when something was added or dropped), 'yes' (take the
// defaults without asking). Returns { commits, closure } with `commits` in history order.
async function expandCommitsWithClosure({ branchInfo, commits, explicitHashes = [], stagingBranch, mode, maxDepth, releaseStatus, git, ask = prompts }) {
  const { taskId } = branchInfo;
  const closure = await computeTaskClosure({
    git, sourceRef: branchInfo.sourceRef || `origin/${branchInfo.branchName}`, stagingBranch, taskId,
    seeds: commits, explicitHashes, maxDepth
  });

  const seedHashes = new Set(commits.map(commit => commit.hash));
  const added = closure.entries.filter(entry => !seedHashes.has(entry.hash));
  const dropped = closure.candidates.filter(entry => entry.reason === 'ignored' && seedHashes.has(entry.hash));
  const seedsOnBase = commits.filter(commit => closure.alreadyOnBase.some(item => item.hash === commit.hash));

  // Nothing to confirm when no commit was added: dropped / already-on-base commits are only reported
  if (added.length === 0) {
    for (const entry of dropped) {
      logger.warn(`${taskId}: not picking ${entry.hash.slice(0, 8)} ${entry.subject} (${entry.detail})`);
    }
    for (const commit of seedsOnBase) {
      logger.warn(`${taskId}: ${commit.hash.slice(0, 8)} ${commit.message} is already on the base under another SHA — not applied`);
    }
    if (dropped.length === 0 && seedsOnBase.length === 0) {
      return { commits, closure };
    }
    const kept = [...closure.entries.map(entry => ({ hash: entry.hash, message: entry.subject })), ...closure.outside];
    if (seedsOnBase.length > 0) {
      releaseStatus.addNote(taskId, `${seedsOnBase.length} commit(s) already on the base under another SHA were not applied: ${seedsOnBase.map(commit => `${commit.hash.slice(0, 8)} ${commit.message}`).join('; ')}`);
    }
    return { commits: kept, closure };
  }

  if (added.length > 0) {
    logger.info(`${taskId}: ${added.length} more commit(s) belong to the task although they don't carry its ID:`);
    for (const entry of added.slice(0, 15)) {
      logger.info(`  [${entry.reason}] ${describeEntry(entry)}`);
    }
    if (added.length > 15) logger.info(`  ...and ${added.length - 15} more`);
  }
  for (const entry of dropped) {
    logger.warn(`${taskId}: not picking ${entry.hash.slice(0, 8)} ${entry.subject} (${entry.detail})`);
  }
  for (const commit of seedsOnBase) {
    logger.warn(`${taskId}: ${commit.hash.slice(0, 8)} ${commit.message} is already on the base under another SHA — not applied`);
  }

  let chosen = new Set(closure.entries.map(entry => entry.hash));
  if (mode === 'ask') {
    chosen = new Set(await ask.pick(closure.candidates, taskId));
  }
  const entries = closure.candidates.filter(entry => chosen.has(entry.hash));
  closure.entries = entries;
  // Candidates the user switched on or off keep their state, so later steps see the final list
  for (const entry of closure.candidates) entry.selected = chosen.has(entry.hash);

  const finalCommits = [...entries.map(entry => ({ hash: entry.hash, message: entry.subject })), ...closure.outside];
  releaseStatus.addNote(taskId, `Commit closure: ${describeClosure(closure)}`);
  if (seedsOnBase.length > 0) {
    releaseStatus.addNote(taskId, `${seedsOnBase.length} commit(s) already on the base under another SHA were not applied: ${seedsOnBase.map(commit => `${commit.hash.slice(0, 8)} ${commit.message}`).join('; ')}`);
  }
  return { commits: finalCommits, closure };
}

module.exports = { expandCommitsWithClosure, prompts, GROUPS };
