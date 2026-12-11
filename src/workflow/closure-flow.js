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
  ['file-closure', 'file-closure (owned): untagged commits that touch files the task owns or add what its code references'],
  ['needed-by', 'needed-by: tagged for another task, but this task\'s code needs them'],
  ['shared', 'shared: untagged commits that only share hub or shared files with the task (off by default)'],
  ['other-task', 'other-task: tagged for another task (off by default)'],
  ['ignored', 'ignored: lock files, docs/specs, style-only or scratch commits (off by default)']
];

const describeEntry = (entry) => {
  const files = entry.files.slice(0, 3).join(', ') + (entry.files.length > 3 ? `, +${entry.files.length - 3}` : '');
  return `${entry.hash.slice(0, 8)} (${entry.author}) ${entry.subject} — ${files}${entry.detail ? ` [${entry.detail}]` : ''}`;
};

const SHARED_CHOICE = '__shared__';

const prompts = {
  // Returns the hashes the user keeps selected. The "shared" group is collapsed into one choice
  // (off by default) that includes all of it: those commits only share hub or shared files with the task.
  async pick(candidates, taskId, hubs = []) {
    const choices = [];
    for (const [reason, title] of GROUPS) {
      let group = candidates.filter(entry => entry.reason === reason);
      if (group.length === 0) continue;
      if (reason === 'shared') {
        choices.push(new inquirer.Separator(`── ${title} (${group.length})`));
        const top = hubs.slice(0, 3).map(hub => hub.file).join(', ');
        choices.push({ name: `include all ${group.length} shared commit(s)${top ? ` — they come through hub files such as ${top}` : ''}`, value: SHARED_CHOICE, checked: false });
        continue;
      }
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
    if (taskClosure.includes(SHARED_CHOICE)) {
      return [...taskClosure.filter(value => value !== SHARED_CHOICE), ...candidates.filter(entry => entry.reason === 'shared').map(entry => entry.hash)];
    }
    return taskClosure;
  }
};

// Grows the commits chosen for a task into its closure (see git/closure.js) and lets the user
// confirm the list. `mode`: 'ask' (prompt, only when something was added or dropped), 'yes' (take the
// defaults without asking). Returns { commits, closure } with `commits` in history order.
async function expandCommitsWithClosure({ branchInfo, commits, explicitHashes = [], stagingBranch, mode, maxDepth, hubThreshold, ownedPercent, all = false, releaseStatus, git, ask = prompts }) {
  const { taskId } = branchInfo;
  const closure = await computeTaskClosure({
    git, sourceRef: branchInfo.sourceRef || `origin/${branchInfo.branchName}`, stagingBranch, taskId,
    seeds: commits, explicitHashes, maxDepth, hubThreshold, ownedPercent
  });

  const seedHashes = new Set(commits.map(commit => commit.hash));
  const added = closure.entries.filter(entry => !seedHashes.has(entry.hash));
  const dropped = closure.candidates.filter(entry => entry.reason === 'ignored' && seedHashes.has(entry.hash));
  const seedsOnBase = commits.filter(commit => closure.alreadyOnBase.some(item => item.hash === commit.hash));

  const shared = closure.candidates.filter(entry => entry.reason === 'shared');
  const otherTasks = closure.candidates.filter(entry => entry.reason === 'other-task');
  // --closure-all has work to do whenever shared or other-task commits exist, hubs or not
  const nothingToDo = added.length === 0 && dropped.length === 0 && seedsOnBase.length === 0 && closure.hubs.length === 0
    && shared.length === 0 && !(all && otherTasks.length > 0);
  if (nothingToDo) {
    return { commits, closure };
  }

  // Totals first, and the hub files that kept commits out: a reviewer must see why the list is what it is
  logger.info(`${taskId}: closure — ${describeClosure(closure)}; ${shared.length} shared commit(s) left out${all ? ' (included: --closure-all)' : ''}`);
  if (closure.hubs.length > 0) {
    logger.info(`${taskId}: hub files (touched by more than ${closure.thresholds.hubThreshold} commits) that were not followed:`);
    for (const hub of closure.hubs.slice(0, 10)) {
      logger.info(`  ${hub.file} — ${hub.commits} commits, ${hub.blocked} not recruited`);
    }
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

  // Only something added needs confirming: dropped / already-on-base commits are just reported
  let chosen = new Set(closure.entries.map(entry => entry.hash));
  if (all) {
    // --closure-all: everything that shares files with the task or belongs to other tasks, too
    for (const entry of closure.candidates) if (entry.reason === 'shared' || entry.reason === 'other-task') chosen.add(entry.hash);
  } else if ((added.length > 0 || shared.length > 0) && mode === 'ask') {
    chosen = new Set(await ask.pick(closure.candidates, taskId, closure.hubs));
  }
  closure.entries = closure.candidates.filter(entry => chosen.has(entry.hash));
  // Candidates the user switched on or off keep their state, so later steps see the final list
  for (const entry of closure.candidates) entry.selected = chosen.has(entry.hash);

  releaseStatus.addNote(taskId, `Commit closure: ${describeClosure(closure)}`);
  if (seedsOnBase.length > 0) {
    releaseStatus.addNote(taskId, `${seedsOnBase.length} commit(s) already on the base under another SHA were not applied: ${seedsOnBase.map(commit => `${commit.hash.slice(0, 8)} ${commit.message}`).join('; ')}`);
  }
  return { commits: [...closure.entries.map(entry => ({ hash: entry.hash, message: entry.subject })), ...closure.outside], closure };
}

module.exports = { expandCommitsWithClosure, prompts, GROUPS };
