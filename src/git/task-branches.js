'use strict';

const { createGit } = require('./instance');
const { escapeRegex } = require('./cherry-pick');

const defaultGit = createGit();

// Hashes of the commits tagged "[taskId] ..." on `ref` that aren't on origin/<stagingBranch>
async function taggedCommitHashes(ref, taskId, stagingBranch, git = defaultGit) {
  const tag = new RegExp(`^\\[${escapeRegex(taskId)}\\]`, 'i');
  const out = await git.raw([
    'log', ref, `--grep=^\\[${escapeRegex(taskId)}\\]`, '--extended-regexp', '--regexp-ignore-case',
    '--no-merges', '--not', `origin/${stagingBranch}`, '--format=%H%x09%s'
  ]);
  return new Set(out.split('\n').filter(Boolean).map(line => line.split('\t')).filter(([, subject]) => tag.test(subject || '')).map(([hash]) => hash));
}

// Several branches for one task ID: finds the one whose tagged commits include every other
// candidate's ("superset"), so releasing it can't leave work out. `candidates` are { name, ref }.
// Returns { superset, sets, notes }: `superset` is a branch name or null (none contains all the
// others), `notes[name]` is a short remark for the prompt.
async function findSupersetBranch(taskId, candidates, stagingBranch, git = defaultGit) {
  const sets = new Map();
  for (const candidate of candidates) {
    sets.set(candidate.name, await taggedCommitHashes(candidate.ref, taskId, stagingBranch, git));
  }

  const contains = (a, b) => [...sets.get(b)].every(hash => sets.get(a).has(hash));
  const notes = {};
  for (const { name } of candidates) {
    notes[name] = `${sets.get(name).size} tagged commit(s)`;
  }

  const supersets = candidates.map(c => c.name).filter(name => candidates.every(other => contains(name, other.name)));
  if (supersets.length === 0) {
    return { superset: null, sets, notes };
  }

  // Equal sets: nothing to tell them apart, the first one is as good as any
  const best = supersets.find(name => candidates.some(other => other.name !== name && sets.get(name).size > sets.get(other.name).size)) || supersets[0];
  const identical = candidates.every(other => sets.get(other.name).size === sets.get(best).size);
  notes[best] = identical
    ? `${notes[best]}, same as the other branch(es)`
    : `${notes[best]}, contains all the tagged commits of the other branch(es)`;
  return { superset: best, sets, notes, identical };
}

module.exports = { taggedCommitHashes, findSupersetBranch };
