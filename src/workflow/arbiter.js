'use strict';

const { createGit } = require('../git/instance');
const { arbitrateFile } = require('../git/arbiter');
const { AppError } = require('../utils/errors');
const logger = require('../utils/logger');

const RESOLVABLE = new Set(['develop-has-both', 'develop-consistent']);

// With --quiet a missing ref prints nothing and exits 1, which simple-git's raw() does not turn into an error: read the output
async function exists(git, ref) {
  try {
    return /^[0-9a-f]{40,64}$/.test((await git.raw(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).trim());
  } catch {
    return false;
  }
}

// The branch as a ref: origin's copy when there is one (what a release reads), else the local branch
async function resolveRef(git, name) {
  for (const ref of [`origin/${name}`, name]) {
    if (await exists(git, ref)) return ref;
  }
  throw new AppError(`Branch ${name} not found locally or on origin`);
}

async function blobAt(git, ref, file) {
  try {
    return await git.raw(['show', `${ref}:${file}`]);
  } catch {
    return null;
  }
}

// READ-ONLY. For the files the branch's own commits touch (the ones staging lacks), which conflict between staging and the branch,
// and which of those conflict regions develop settles. Nothing is checked out, written or pushed.
async function runArbiter({ branch, develop = 'develop', staging = 'staging', git = createGit(), fetch = true } = {}) {
  if (fetch) {
    try { await git.fetch(); } catch (error) { logger.warn(`Could not fetch from origin (continuing with what is here): ${error.message}`); }
  }
  const sourceRef = await resolveRef(git, branch);
  const stagingRef = await resolveRef(git, staging);
  const developRef = await resolveRef(git, develop);
  const base = (await git.raw(['merge-base', stagingRef, sourceRef])).trim();

  const names = (await git.raw(['log', '--no-merges', '--name-only', '--format=', `${stagingRef}..${sourceRef}`])).split('\n').map(line => line.trim()).filter(Boolean);
  const files = [...new Set(names)].sort();

  const results = [];
  for (const file of files) {
    const [ours, theirs, baseContent, developContent] = await Promise.all([stagingRef, sourceRef, base, developRef].map(ref => blobAt(git, ref, file)));
    // nothing to arbitrate when staging never moved on this file or already has the branch's version
    if (ours === baseContent || ours === theirs) continue;
    const verdict = arbitrateFile({ ours, base: baseContent, theirs, develop: developContent });
    results.push({ file, ...verdict });
  }

  const regions = results.flatMap(result => result.regions);
  const conflicting = results.filter(result => result.conflict);
  return {
    branch, sourceRef, staging: stagingRef, develop: developRef, base: base.slice(0, 8),
    filesTouched: files.length,
    conflictingFiles: conflicting.length,
    regions: regions.length,
    settledByDevelop: regions.filter(region => RESOLVABLE.has(region.status)).length,
    byStatus: regions.reduce((acc, region) => ({ ...acc, [region.status]: (acc[region.status] || 0) + 1 }), {}),
    files: conflicting
  };
}

function formatArbiter(report) {
  const lines = [
    `Develop as arbiter (read-only): ${report.sourceRef} against ${report.staging}, develop = ${report.develop}`,
    `${report.filesTouched} file(s) touched by the branch's commits; ${report.conflictingFiles} conflict between staging and the branch; ${report.regions} conflict region(s), ${report.settledByDevelop} settled by develop.`
  ];
  for (const file of report.files) {
    lines.push('', `${file.file}${file.note ? ` — ${file.note}` : ''}`);
    file.regions.forEach((region, index) => {
      const side = state => `${state.inDevelop}/${state.added} added${state.removed ? `, ${state.removed - state.removedKept}/${state.removed} removed` : ''}`;
      const detail = region.status === 'no-evidence' ? '' : ` (staging: ${side(region.ours)}; branch: ${side(region.theirs)} — as develop has them)`;
      lines.push(`  region ${index + 1}: ${region.status}${detail}`);
    });
  }
  return lines.join('\n');
}

module.exports = { runArbiter, formatArbiter };
