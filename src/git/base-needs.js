'use strict';

// What a task's hunks reference but only other work adds ("needs", see git/ownership.js) is computed against staging. When the release
// is stacked on a base (--base, or a release of this run), the base may already carry it: only what the base lacks is still missing.

// The ref of the base release branch: origin's copy when there is one, else the local branch
async function resolveBaseRef(git, base) {
  for (const ref of [`origin/${base}`, base]) {
    const out = await git.raw(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).catch(() => '');
    if (/^[0-9a-f]{40,64}$/.test(String(out).trim())) return ref;
  }
  return null;
}

// needs: [{ expected, ... }]; returns the ones whose expected file is not on the base (all of them when the base cannot be read)
async function filterNeedsNotOnBase({ git, base, needs }) {
  if (!base || !Array.isArray(needs) || needs.length === 0) return needs || [];
  const ref = await resolveBaseRef(git, base);
  if (!ref) return needs;
  const missing = [];
  for (const need of needs) {
    const present = await git.raw(['cat-file', '-e', `${ref}:${need.expected}`]).then(() => true, () => false);
    if (!present) missing.push(need);
  }
  return missing;
}

module.exports = { filterNeedsNotOnBase, resolveBaseRef };
