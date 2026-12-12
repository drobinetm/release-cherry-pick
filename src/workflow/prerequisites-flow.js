'use strict';

const inquirer = require('inquirer');
const logger = require('../utils/logger');
const { analyzePrerequisites, describePrerequisites } = require('../git/prerequisites');

const prompts = {
  async choose(message, hasFiles) {
    const { prerequisites } = await inquirer.prompt([{
      type: 'list', name: 'prerequisites', default: 'stop', message,
      choices: [
        { name: 'Stop: release the prerequisite first (nothing is created)', value: 'stop' },
        ...(hasFiles ? [{ name: 'Take the files that provide it into this release', value: 'include' }] : []),
        { name: 'Continue without it (the release will be incomplete)', value: 'ignore' }
      ]
    }]);
    return prerequisites;
  }
};

// The task's hunks reference code that only other commits of the source branch add. Decides what to do BEFORE any branch is
// created. `mode`: 'ask' (prompt, default 'stop'), 'yes' (--with-dependencies: take the providing files) or 'no'
// (--no-dependencies: stop). Returns
//   { kind: 'none' }                              nothing is missing
//   { kind: 'stop', analysis, reason }            the task is BLOCKED: release the prerequisite first
//   { kind: 'include', analysis, files }          own the files that provide it, then plan again
//   { kind: 'ignore', analysis }                  go on knowing the release is incomplete
async function resolvePrerequisites({ ownership, git, sourceRef, stagingBranch, taskId, mode, isKnownTask, releasePrefix, releaseStatus, ask = prompts }) {
  const needs = ownership.needs || [];
  if (needs.length === 0) return { kind: 'none' };
  const analysis = await analyzePrerequisites({ git, sourceRef, stagingBranch, taskId, needs, isKnownTask, releasePrefix });
  const text = describePrerequisites(analysis, taskId);
  for (const line of text.split('\n')) logger.warn(line);

  const files = [...new Set(needs.map(item => item.expected))];
  const choice = mode === 'yes' ? 'include' : mode === 'no' ? 'stop' : await ask.choose(`${taskId} cannot work without it. What now?`, files.length > 0);
  if (choice === 'include') {
    releaseStatus.addNote(taskId, `Took ${files.length} file(s) along that only other work adds (${files.slice(0, 5).join(', ')}${files.length > 5 ? ', ...' : ''}), as the task's hunks reference them`);
    return { kind: 'include', analysis, files };
  }
  if (choice === 'ignore') {
    releaseStatus.addNote(taskId, `INCOMPLETE: the task's hunks reference code that is not released with it: ${needs.slice(0, 5).map(item => `${item.name} (${item.kind})`).join(', ')}`);
    return { kind: 'ignore', analysis };
  }
  logger.warn(`${taskId} stopped: it needs code that is not on ${stagingBranch}. Nothing was created or pushed.`);
  return { kind: 'stop', analysis, reason: text };
}

module.exports = { resolvePrerequisites, prompts };
