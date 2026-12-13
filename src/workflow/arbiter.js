'use strict';

const { spawnSync } = require('node:child_process');
const { createGit } = require('../git/instance');
const { arbitrateFile } = require('../git/arbiter');
const { computeOwnership } = require('../git/ownership');
const { getCommitsToCherryPick } = require('../git/cherry-pick');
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

// Many blobs with ONE git process (git cat-file --batch). specs: ['<ref>:<path>', ...] -> Map spec -> text, or null when absent
function readBlobs(specs, cwd = process.cwd()) {
  const result = new Map();
  if (specs.length === 0) return result;
  const run = spawnSync('git', ['cat-file', '--batch'], { cwd, input: specs.join('\n') + '\n', maxBuffer: 1 << 30 });
  if (run.status !== 0) throw new AppError(`git cat-file failed: ${String(run.stderr || '').trim()}`);
  const out = run.stdout;
  let position = 0;
  for (const spec of specs) {
    const end = out.indexOf(0x0a, position);
    const header = out.toString('utf8', position, end);
    position = end + 1;
    if (/ missing$/.test(header)) {
      result.set(spec, null);
      continue;
    }
    const size = Number(header.split(' ')[2]);
    result.set(spec, out.toString('utf8', position, position + size));
    position += size + 1;
  }
  return result;
}

// READ-ONLY. For the files of the task (or, for a branch without a task ID or with --all-files, every file its commits touch),
// which conflict between staging and the branch, and which of those conflict regions develop settles. Nothing is checked out,
// written or pushed. With a task ID the branch side is the TASK'S version of each file (the ownership strategy's: the branch point
// plus only the task's hunks), so other tasks' changes on the same branch are not counted.
async function runArbiter({ branch, taskId = null, allFiles = false, develop = 'develop', staging = 'staging', git = createGit(), fetch = true } = {}) {
  if (fetch) {
    try { await git.fetch(); } catch (error) { logger.warn(`Could not fetch from origin (continuing with what is here): ${error.message}`); }
  }
  const sourceRef = await resolveRef(git, branch);
  const stagingRef = await resolveRef(git, staging);
  const developRef = await resolveRef(git, develop);
  const base = (await git.raw(['merge-base', stagingRef, sourceRef])).trim();

  let files;
  let scope;
  let ownership = null;
  if (taskId && !allFiles) {
    const seeds = (await getCommitsToCherryPick(branch, taskId, staging, { sourceRef })).map(commit => ({ hash: commit.hash, message: commit.message }));
    ownership = await computeOwnership({ git, sourceRef, stagingBranch: staging, taskId, seeds });
    files = [...new Set([...ownership.owned.keys(), ...ownership.shared.keys()])].sort();
    scope = { kind: 'task', taskId, commits: seeds.length, owned: ownership.owned.size, shared: ownership.shared.size };
  } else {
    const names = (await git.raw(['log', '--no-merges', '--name-only', '--format=', `${stagingRef}..${sourceRef}`])).split('\n').map(line => line.trim()).filter(Boolean);
    files = [...new Set(names)].sort();
    scope = { kind: 'branch', reason: taskId ? '--all-files' : 'the branch has no task ID', files: files.length };
  }

  // staging and the base for every file in one go; the branch's tip too unless the task's own version is used
  const specs = files.flatMap(file => [`${stagingRef}:${file}`, `${base}:${file}`, ...(ownership ? [] : [`${sourceRef}:${file}`])]);
  const blobs = readBlobs(specs);

  const candidates = [];
  for (const file of files) {
    const ours = blobs.get(`${stagingRef}:${file}`);
    const baseContent = blobs.get(`${base}:${file}`);
    const theirs = ownership ? await ownership.stateContent(file) : blobs.get(`${sourceRef}:${file}`);
    // nothing to arbitrate when staging never moved on this file or already has the branch's version
    if (ours === baseContent || ours === theirs) continue;
    candidates.push({ file, ours, base: baseContent, theirs });
  }
  // develop only for the files that can conflict
  const developBlobs = readBlobs(candidates.map(candidate => `${developRef}:${candidate.file}`));
  const results = candidates.map(candidate => ({ file: candidate.file, ...arbitrateFile({ ours: candidate.ours, base: candidate.base, theirs: candidate.theirs, develop: developBlobs.get(`${developRef}:${candidate.file}`) }) }));

  const regions = results.flatMap(result => result.regions);
  const conflicting = results.filter(result => result.conflict);
  return {
    branch, sourceRef, staging: stagingRef, develop: developRef, base: base.slice(0, 8), scope,
    filesTouched: files.length,
    conflictingFiles: conflicting.length,
    regions: regions.length,
    settledByDevelop: regions.filter(region => RESOLVABLE.has(region.status)).length,
    byStatus: regions.reduce((acc, region) => ({ ...acc, [region.status]: (acc[region.status] || 0) + 1 }), {}),
    files: conflicting
  };
}

function describeScope(scope) {
  return scope.kind === 'task'
    ? `the task ${scope.taskId}: ${scope.commits} tagged commit(s), ${scope.owned} owned and ${scope.shared} shared file(s) (its own hunks only)`
    : `every file the branch's commits touch (${scope.reason})`;
}

function formatArbiter(report) {
  const lines = [
    `Develop as arbiter (read-only): ${report.sourceRef} against ${report.staging}, develop = ${report.develop}`,
    `Scope: ${describeScope(report.scope)}`,
    `${report.filesTouched} file(s) in scope; ${report.conflictingFiles} conflict between staging and the branch; ${report.regions} conflict region(s), ${report.settledByDevelop} settled by develop.`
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

module.exports = { runArbiter, formatArbiter, readBlobs };
