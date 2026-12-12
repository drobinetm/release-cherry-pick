'use strict';

const inquirer = require('inquirer');
const logger = require('../utils/logger');
const { computeOwnership } = require('../git/ownership');

// Shows what the file-ownership strategy would release for a task and asks once for confirmation.
// `mode` is 'yes' (--with-dependencies: take it without asking), 'no' (--no-dependencies: decline) or 'ask'.
// Returns { ownership, accepted }.
async function planOwnership({ git, sourceRef, stagingBranch, taskId, seeds, maxDepth = 8, mode = 'ask', ask = true, includeFiles = [] }) {
  const ownership = await computeOwnership({ git, sourceRef, stagingBranch, taskId, seeds: seeds.map(seed => ({ hash: seed.hash, message: seed.message || seed.subject })), maxDepth, includeFiles });
  if (!ask) return { ownership, accepted: true };

  const sharedHunks = [...ownership.shared.values()].reduce((sum, item) => sum + item.hunks.length, 0);
  logger.info(`File ownership for ${taskId}: ${ownership.owned.size} owned file(s), ${ownership.shared.size} shared file(s) with only the task's ${sharedHunks} hunk(s), ${ownership.leftOut.length} file(s) of the branch left out`);

  const byFolder = new Map();
  for (const file of ownership.owned.keys()) {
    const folder = file.split('/').slice(0, 3).join('/');
    byFolder.set(folder, (byFolder.get(folder) || 0) + 1);
  }
  for (const [folder, count] of [...byFolder].sort((a, b) => b[1] - a[1]).slice(0, 12)) logger.info(`  owned  ${String(count).padStart(3)}  ${folder}/`);
  for (const [file, item] of [...ownership.shared].sort().slice(0, 15)) {
    const commits = [...new Set(item.hunks.map(entry => entry.commit.slice(0, 8)))].join(', ');
    logger.info(`  shared ${item.hunks.length} hunk(s)  ${file}  (from ${commits})`);
  }
  const addAdd = [...(ownership.addAdd || [])];
  if (addAdd.length > 0) {
    logger.warn(`  ${addAdd.length} file(s) were introduced on BOTH sides (add/add) and will need merging, most likely by the AI:`);
    for (const file of addAdd.slice(0, 15)) logger.warn(`    add/add  ${file}`);
  }
  if (ownership.providers.size > 0) logger.info(`  ${ownership.providers.size} commit(s) provide the shared hunks; only those hunks are taken, never the whole commit`);
  const leftByReason = {};
  for (const item of ownership.leftOut) {
    const key = item.reason.replace(/\(.*\)/, '').trim();
    leftByReason[key] = (leftByReason[key] || 0) + 1;
  }
  logger.info(`  left out: ${Object.entries(leftByReason).map(([reason, count]) => `${count} ${reason}`).join('; ')}`);
  for (const item of ownership.warnings.slice(0, 5)) logger.warn(`  ${item.file}: ${item.commit.slice(0, 8)} ${item.reason}`);
  for (const item of ownership.unresolved.slice(0, 5)) logger.warn(`  unresolved ${item.kind} ${item.name} (needed by ${item.file})`);
  for (const item of (ownership.needs || []).slice(0, 5)) logger.warn(`  needs ${item.kind} ${item.name} (referenced by the task's hunks in ${item.file}; only other commits add it)`);

  if (mode === 'yes') return { ownership, accepted: true };
  if (mode === 'no') return { ownership, accepted: false };
  const { acceptOwnership: accepted } = await inquirer.prompt([{
    type: 'confirm', name: 'acceptOwnership', default: true,
    message: `Release these ${ownership.owned.size} owned and ${ownership.shared.size} shared file(s) of ${taskId}?`
  }]);
  return { ownership, accepted };
}

module.exports = { planOwnership };
