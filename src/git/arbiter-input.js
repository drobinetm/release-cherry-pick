'use strict';

const { arbitrateFile } = require('./arbiter');

// The develop arbiter (see git/arbiter.js) as one value of the conflict prompt: for a conflicted file,
// what the arbiter branch holds for each conflict region between OURS (the release branch) and THEIRS
// (the commit, or the task's final state), compared by content. Read-only; nothing is checked out.

const TEXT_LIMIT = 3000;
const TOTAL_LIMIT = 9000;

const LEGEND = 'Statuses: develop-has-both / develop-consistent = the arbiter holds what the sides changed, so its text is the resolution; develop-has-both-with-extras = same, but it carries other work in that span (evidence, not verbatim); develop-lacks-ours / develop-lacks-theirs = it agrees with one side only: answer needs_human and name what you found; develop-partial / not-in-develop / no-evidence = no usable evidence.';

// The ref the arbiter branch is read from: origin's copy when there is one, else the local branch
async function resolveArbiterRef(git, name) {
  for (const ref of [`origin/${name}`, name]) {
    try {
      const out = await git.raw(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
      if (/^[0-9a-f]{40,64}$/.test(out.trim())) return ref;
    } catch {
      // try the next one
    }
  }
  return null;
}

async function readArbiterBlob(git, ref, filePath) {
  try {
    return await git.raw(['show', `${ref}:${filePath}`]);
  } catch {
    return null;
  }
}

const side = state => `${state.inDevelop}/${state.added} added${state.removed ? `, ${state.removed - state.removedKept}/${state.removed} removed` : ''}`;

function formatArbiterResult(ref, result) {
  if (!result.conflict) return `ARBITER ${ref}: no conflict between OURS and THEIRS for this file: nothing to arbitrate.`;
  if (result.regions.length === 0) return `ARBITER ${ref}: ${result.note || 'no conflict regions to classify'}.`;
  const lines = [`ARBITER ${ref} (read-only, compared by content): ${result.regions.length} conflict region(s).`, LEGEND];
  let used = 0;
  result.regions.forEach((region, index) => {
    const detail = region.status === 'no-evidence' ? '' : ` (OURS: ${side(region.ours)}; THEIRS: ${side(region.theirs)} - as the arbiter has them)`;
    lines.push(`region ${index + 1}: ${region.status}${detail}`);
    if (region.text && (region.status === 'develop-has-both' || region.status === 'develop-consistent')) {
      const text = region.text.length > TEXT_LIMIT ? `${region.text.slice(0, TEXT_LIMIT)}\n(...cut)` : region.text;
      if (used + text.length <= TOTAL_LIMIT) {
        used += text.length;
        lines.push(`arbiter text for region ${index + 1} (its lines ${region.developLines[0]}-${region.developLines[1]}):`, text);
      } else {
        lines.push(`(the arbiter text of region ${index + 1} is not listed: size limit; read ${ref}:<file> yourself)`);
      }
    }
  });
  return lines.join('\n');
}

// The value of the `arbiter` placeholder for one file. `branch` null = the arbiter is not enabled.
// ours/base/theirs: the three versions of the file (null when it does not exist on that side).
async function describeArbiter({ git, branch, filePath, ours, base, theirs }) {
  if (!branch) return '(the arbiter is not enabled: release.useArbiter is false)';
  const ref = await resolveArbiterRef(git, branch);
  if (!ref) return `(arbiter ${branch} not found locally or on origin: no evidence)`;
  const develop = await readArbiterBlob(git, ref, filePath);
  if (develop === null) return `(the file is not on ${ref}: no evidence)`;
  return formatArbiterResult(ref, arbitrateFile({ ours, base, theirs, develop }));
}

// What the arbiter said about a file, from the text given to the resolver: { regions, statuses: { <status>: n } }, or null when the
// arbiter was off or had nothing to classify. Kept on the entry of every file the resolver wrote, for the review list.
function summariseArbiter(text) {
  const statuses = {};
  for (const match of String(text || '').matchAll(/^region \d+: (develop-[a-z-]+|not-in-develop|no-evidence)/gm)) {
    statuses[match[1]] = (statuses[match[1]] || 0) + 1;
  }
  const regions = Object.values(statuses).reduce((sum, count) => sum + count, 0);
  return regions > 0 ? { regions, statuses } : null;
}

// The arbiter branch to use in this run, or null when it is off: --no-arbiter wins, then --arbiter / --arbiter-branch,
// then release.useArbiter / release.arbiterBranch.
function resolveArbiterBranch(options = {}, config = {}) {
  if (options.arbiter === false) return null;
  const release = (config && config.release) || {};
  if (options.arbiter !== true && !options.arbiterBranch && !release.useArbiter) return null;
  return options.arbiterBranch || release.arbiterBranch || 'develop';
}

module.exports = { describeArbiter, formatArbiterResult, resolveArbiterRef, resolveArbiterBranch, summariseArbiter };
