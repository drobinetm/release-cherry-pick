'use strict';

const inquirer = require('inquirer');
const logger = require('../utils/logger');
const { searchableCheckbox } = require('../utils/prompts');
const {
  analyzeConflictDependencies,
  assignUntaggedCommits,
  describeCommit,
  describeDependencies
} = require('../git/dependencies');

// How many untagged commits are listed in the log and offered in the picker
const LIST_LIMIT = 10;
const PICK_LIMIT = 100;

const prompts = {
  async confirm(message) {
    const { releaseDependencies } = await inquirer.prompt([
      { type: 'confirm', name: 'releaseDependencies', message, default: false }
    ]);
    return releaseDependencies;
  },

  // Returns the hashes picked from `commits` (default: none — they may be someone else's work)
  async pick(commits, taskId) {
    const shown = commits.slice(0, PICK_LIMIT);
    const hidden = commits.length - shown.length;
    const { untaggedCommits } = await inquirer.prompt([
      searchableCheckbox({
        name: 'untaggedCommits',
        message: `Untagged commits to release together with the dependencies of ${taskId} (space to toggle, none by default)${hidden > 0 ? `; ${hidden} more not shown — use --commits for those` : ''}:`,
        pageSize: 15
      }, shown.map(commit => ({ name: describeCommit(commit), value: commit.hash })))
    ]);
    return untaggedCommits;
  }
};

const toCommit = commit => ({ hash: commit.hash, message: commit.subject });

// A task's cherry-pick conflicted in `conflictFiles`: decides what to do about the unreleased work
// those files depend on. `mode` is 'ask' (prompt), 'yes' (--with-dependencies) or 'no'
// (--no-dependencies). Never acts on dependencies without a yes. Returns one of:
//   { kind: 'none' }      nothing else explains the conflict: report it as a plain CONFLICT
//   { kind: 'declined', dependsOn, reason }   the task is BLOCKED; nothing is released
//   { kind: 'cycle', dependsOn, reason }      same, because the dependencies lead back to this chain
//   { kind: 'accepted', tasks, own, extraByTask }
//        tasks        dependency tasks to release first, in order: [{ taskId, commits }]
//        extraByTask  untagged commits (the user's picks) to add to each dependency's release
//        own          picks that belong to no dependency: released with the task itself
async function resolveDependencies({
  branchInfo, commits, conflictFiles, depth, maxDepth, chain = [], handled, seenUntagged,
  mode, stagingBranch, releaseStatus, isKnownTask, ask = prompts, git
}) {
  const { taskId, branchName } = branchInfo;

  if (depth >= maxDepth) {
    logger.warn(`${taskId}: not looking for dependencies, the maximum depth (${maxDepth}) is reached`);
    releaseStatus.addNote(taskId, `Dependency depth limit (${maxDepth}) reached: other unreleased work it depends on was not analyzed`);
    return { kind: 'none' };
  }

  const analysis = await analyzeConflictDependencies({
    sourceRef: branchInfo.sourceRef || `origin/${branchName}`,
    stagingBranch,
    taskId,
    files: conflictFiles,
    selectedHashes: commits.map(commit => commit.hash),
    isKnownTask
  }, git);

  const tasks = analysis.tasks.filter(task => !handled.has(task.taskId));
  const untagged = analysis.untagged.filter(commit => !seenUntagged.has(commit.hash));
  if (tasks.length === 0 && untagged.length === 0) {
    return { kind: 'none' };
  }

  // A dependency that is already being released further up (or the task itself) is a cycle:
  // report it without asking, since it can't be solved by releasing anything
  const cyclic = tasks.find(task => task.taskId === taskId || chain.includes(task.taskId));
  if (cyclic) {
    const cycle = [...chain, taskId, cyclic.taskId].join(' -> ');
    logger.error(`Dependency cycle: ${cycle}. Nothing is released for ${taskId}; resolve it manually.`);
    return { kind: 'cycle', dependsOn: [{ taskId: cyclic.taskId }], reason: `Dependency cycle: ${cycle}` };
  }

  logger.warn(`${taskId} conflicted in ${conflictFiles.length} file(s) that other unreleased work touches: ${conflictFiles.slice(0, 5).join(', ')}${conflictFiles.length > 5 ? ', ...' : ''}`);
  if (analysis.missingFiles.length > 0) {
    logger.warn(`Not on ${stagingBranch} at all (added only by commits outside ${taskId}): ${analysis.missingFiles.slice(0, 5).join(', ')}${analysis.missingFiles.length > 5 ? ', ...' : ''}`);
  }
  for (const task of tasks) {
    logger.warn(`  ${task.taskId}: ${task.commits.length} commit(s), e.g. ${describeCommit(task.commits[0])}`);
  }
  if (untagged.length > 0) {
    logger.warn(`  ${untagged.length} untagged commit(s):`);
    for (const commit of untagged.slice(0, LIST_LIMIT)) {
      logger.warn(`    ${describeCommit(commit)}`);
    }
    if (untagged.length > LIST_LIMIT) {
      logger.warn(`    ...and ${untagged.length - LIST_LIMIT} more`);
    }
  }

  const headline = describeDependencies({ tasks, untagged });
  const question = `${taskId} depends on: ${headline}${untagged.length > 0 ? ' (listed above)' : ''}. Analyze/release the dependencies first?`;
  const accepted = mode === 'yes' ? true : mode === 'no' ? false : await ask.confirm(question);

  if (!accepted) {
    logger.warn(`${taskId} skipped: it depends on ${headline}. Nothing was pushed.`);
    return {
      kind: 'declined',
      dependsOn: tasks.map(task => ({ taskId: task.taskId })),
      reason: `Depends on ${headline}; releasing the dependencies first was ${mode === 'no' ? 'disabled (--no-dependencies)' : 'declined'}`
    };
  }

  let chosen = [];
  if (untagged.length > 0) {
    if (mode === 'ask') {
      const picked = new Set(await ask.pick(untagged, taskId));
      chosen = untagged.filter(commit => picked.has(commit.hash));
    } else {
      logger.warn(`${untagged.length} untagged commit(s) are NOT included (they may be someone else's work); add the ones you need with --commits.`);
      releaseStatus.addNote(taskId, `${untagged.length} untagged commit(s) touching the conflicting files were not included: ${untagged.slice(0, LIST_LIMIT).map(describeCommit).join('; ')}`);
    }
    for (const commit of untagged) {
      seenUntagged.add(commit.hash);
    }
  }

  if (tasks.length === 0 && chosen.length === 0) {
    logger.warn(`${taskId}: no dependency task to release and no untagged commit chosen — reporting the conflict`);
    return { kind: 'none' };
  }

  const { byTask, own } = assignUntaggedCommits(chosen, tasks);
  const extraByTask = new Map();
  for (const [dependencyId, list] of byTask) {
    if (list.length > 0) {
      extraByTask.set(dependencyId, list.map(toCommit));
      releaseStatus.addNote(dependencyId, `${list.length} untagged commit(s) were included at your request, as ${taskId} depends on them: ${list.map(describeCommit).join('; ')}`);
    }
  }
  if (own.length > 0) {
    releaseStatus.addNote(taskId, `${own.length} untagged commit(s) were included at your request, as it depends on them: ${own.map(describeCommit).join('; ')}`);
  }

  return { kind: 'accepted', tasks, own: own.map(toCommit), extraByTask };
}

// Would resolveDependencies find something to say about this conflict? (no prompts, no side
// effects.) The AI conflict step uses it to leave the conflict to the dependency flow first.
async function dependenciesExplainConflict({ branchInfo, commits, conflictFiles, depth, maxDepth, handled, seenUntagged, stagingBranch, isKnownTask, git }) {
  if (depth >= maxDepth) return false;
  const analysis = await analyzeConflictDependencies({
    sourceRef: branchInfo.sourceRef || `origin/${branchInfo.branchName}`,
    stagingBranch,
    taskId: branchInfo.taskId,
    files: conflictFiles,
    selectedHashes: commits.map(commit => commit.hash),
    isKnownTask
  }, git);
  return analysis.tasks.some(task => !handled.has(task.taskId)) || analysis.untagged.some(commit => !seenUntagged.has(commit.hash));
}

module.exports = { resolveDependencies, dependenciesExplainConflict, prompts };
