'use strict';

const { createGit } = require('./instance');
const { loadRange, equivalentOnBase, computeTaskClosure } = require('./closure');
const { readPsr4Map, psr4Paths } = require('./conflict-context');

const defaultGit = createGit();

const ADDED = new Set(['A', 'R', 'C']);
// A PHP class name (Vendor\\Pkg\\Name) is a symbol even though it has backslashes; anything with a
// separator or a file extension is a path
const CLASS_NAME = /^[A-Za-z_]\w*(\\[A-Za-z_]\w*)+$/;
function looksLikePath(text) {
  if (CLASS_NAME.test(text)) return false;
  return /[\\/]/.test(text) || /\.[a-z]{2,5}$/i.test(text);
}

// What is missing, from the pre-checks and the model, as a list of needs:
//   { label, path?, symbol?, search?, within? }
// `path` is a file that should exist, `symbol` a class (found through its PSR-4 path) or constant,
// `search` a line of code that should exist in `within` (an orphan hunk's anchor).
function collectNeeds({ missingSymbols = [], missingFiles = [], needsCommits = [], orphan = null, file = null }) {
  const needs = [];
  const seen = new Set();
  const add = (need) => {
    const key = need.path || need.search || need.symbol;
    if (!seen.has(key)) {
      seen.add(key);
      needs.push(need);
    }
  };
  for (const path of missingFiles) add({ label: path, path });
  for (const item of [...needsCommits, ...missingSymbols]) {
    // "text:kpi-dashboard.show": something a hunk adds, searched in the source history instead of looked up as a path or class
    if (item.startsWith('text:')) add({ label: item.slice(5), search: item.slice(5) });
    else add(looksLikePath(item) ? { label: item, path: item } : { label: item, symbol: item });
  }
  if (orphan && file) {
    for (const hunk of orphan.orphans || []) {
      for (const line of hunk.missing) add({ label: `${file}: ${line}`, search: line, within: file });
    }
  }
  return needs;
}

// The commits of `sourceRef` (not on the base) that introduce what is missing: the oldest commit that
// ADDED the expected path (git log --diff-filter=A), or for a symbol/line the oldest commit whose
// change adds it (-S). Their own prerequisites are pulled in by the same rules as the closure
// (files they touch, views/classes/config they reference). Never selects commits whose patch is
// already on the base. Returns
//   additions  [{ hash, subject, author, files, reason, detail }] in history order, not yet in `current`
//   found      the needs something was found for;  notFound  the needs no commit introduces
async function findMissingCommits({ git = defaultGit, sourceRef, stagingBranch, taskId, current, needs, maxDepth = 2 }) {
  const range = await loadRange(git, sourceRef, stagingBranch);
  const equivalent = await equivalentOnBase(git, sourceRef, stagingBranch);
  const usable = range.filter(commit => !equivalent.has(commit.hash));
  const currentHashes = new Set(current.map(commit => commit.hash));
  const psr4 = await readPsr4Map(git, `origin/${stagingBranch}`);

  const introducers = [];
  const found = [];
  const notFound = [];
  for (const need of needs) {
    let paths = need.path ? [need.path] : (need.symbol ? psr4Paths(need.symbol, psr4) : []);
    if (need.symbol && paths.length === 0 && /^[\w\\]+$/.test(need.symbol)) {
      paths = [`${need.symbol.split('\\').pop()}.php`];
    }

    let introducer = null;
    for (const path of paths) {
      introducer = usable.find(commit => commit.changes.some(change => ADDED.has(change.status) && (change.path === path || change.path.endsWith(`/${path}`))));
      if (introducer) break;
    }
    if (!introducer && (need.symbol || need.search)) {
      const text = need.search || need.symbol.split('\\').pop();
      const args = ['log', sourceRef, '--not', `origin/${stagingBranch}`, '--no-merges', '--reverse', '--format=%H', `-S${text}`];
      if (need.within) args.push('--', need.within);
      const hashes = (await git.raw(args)).split('\n').map(line => line.trim()).filter(Boolean);
      introducer = usable.find(commit => hashes.includes(commit.hash)) || null;
    }

    if (introducer) {
      found.push(need);
      if (!currentHashes.has(introducer.hash) && !introducers.some(item => item.commit.hash === introducer.hash)) {
        introducers.push({ commit: introducer, need });
      }
    } else {
      notFound.push(need);
    }
  }

  if (introducers.length === 0) {
    return { additions: [], found, notFound };
  }

  // Enlarge the set with the introducers and let the closure rules add what those need in turn
  const closure = await computeTaskClosure({
    git, sourceRef, stagingBranch, taskId,
    seeds: [...current, ...introducers.map(item => ({ hash: item.commit.hash, message: item.commit.subject }))],
    explicitHashes: introducers.map(item => item.commit.hash),
    maxDepth
  });
  const byIntroducer = new Map(introducers.map(item => [item.commit.hash, item.need]));
  const additions = closure.entries
    .filter(entry => !currentHashes.has(entry.hash))
    .map(entry => {
      const need = byIntroducer.get(entry.hash);
      return {
        hash: entry.hash, subject: entry.subject, author: entry.author, files: entry.files,
        reason: 'needed-by', detail: need ? `needed by ${need.label}` : entry.detail
      };
    });
  return { additions, found, notFound };
}

module.exports = { collectNeeds, findMissingCommits };
