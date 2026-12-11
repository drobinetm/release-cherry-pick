'use strict';

const { createGit } = require('./instance');
const { GitError } = require('../utils/errors');
const { isLockOrGeneratedFile } = require('../ai/conflict-result');
const { treeFiles, readPsr4Map, readBlob } = require('./conflict-context');
const { pathIndex, referencesOf } = require('./references');

const defaultGit = createGit();

const FIELD = '\x1f';
const RECORD = '\x1e';
const TAG = /^\[([A-Z]+-[A-Z]*\d[A-Z0-9]*)\]/i;
const ADDED = new Set(['A', 'R', 'C']);

// A task's commits are not only the ones that carry its ID: whatever its code depends on belongs to
// it too. The closure starts from the commits already chosen (tagged, loose, by hash) and adds,
// until nothing new appears or `maxDepth` rounds pass:
//   file-closure  untagged commits that touch files the selected commits touch, and the commits that
//                 ADDED files the selected code references (Blade views, project classes, config)
//   needed-by     the same, when the commit that adds the file is tagged for another task
// Commits tagged for another task are listed but not selected unless something needs them; commits
// whose change is already on the base under another SHA (git cherry) are never applied; and
// lock-file churn, docs/specs, style-only and scratch commits are never picked. Deterministic: no AI.

// Commits of `sourceRef` not on origin/<stagingBranch>, oldest first, with their files:
// { hash, author, subject, body, changes: [{ status, path }], files, rank }
async function loadRange(git, sourceRef, stagingBranch) {
  try {
    const raw = await git.raw([
      'log', sourceRef, '--not', `origin/${stagingBranch}`, '--no-merges', '--reverse', '--name-status',
      `--format=${RECORD}%H${FIELD}%an${FIELD}%s${FIELD}%b${FIELD}`
    ]);
    return raw.split(RECORD).slice(1).map((chunk, rank) => {
      const [hash, author, subject, body, rest = ''] = chunk.split(FIELD);
      const changes = rest.split('\n').filter(line => line.includes('\t')).map(line => {
        const parts = line.split('\t');
        return { status: parts[0][0], path: parts[parts.length - 1] };
      });
      return { hash, author, subject, body: (body || '').trim(), changes, files: changes.map(change => change.path), rank };
    });
  } catch (error) {
    throw new GitError(`Failed to read the commits of ${sourceRef}: ${error.message}`);
  }
}

// Hashes of the commits of `sourceRef` whose patch is already on the base under another SHA
// (squash, cherry-pick): git cherry compares patch IDs
async function equivalentOnBase(git, sourceRef, stagingBranch) {
  const out = await git.raw(['cherry', `origin/${stagingBranch}`, sourceRef]);
  return new Set(out.split('\n').filter(line => line.startsWith('-')).map(line => line.slice(1).trim()));
}

function classify(commit, taskId) {
  const own = String(taskId).toUpperCase();
  const tag = commit.subject.match(TAG);
  if (tag) return tag[1].toUpperCase() === own ? 'tagged' : 'other-task';
  const mention = new RegExp(`(^|[^A-Za-z0-9])${own.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9])`, 'i');
  return mention.test(commit.subject) || mention.test(commit.body) ? 'loose' : 'untagged';
}

// Documentation and planning files (a bare .txt can be data, so it does not count here)
const DOC_FILE = /\.(?:md|mdx|markdown|rst|adoc)$|(?:^|\/)(?:docs?|specs?|openspec|planning|\.atl)\//i;

const STYLE_SUBJECT = /^(?:\[[^\]]+\]\s*)?(?:style|format|formatting|lint|pint|prettier)\b|\b(?:apply|run)(?:ing)? (?:pint|prettier|php-cs-fixer)\b|\bcode style\b/i;
const SCRATCH_FILE = /(^|\/)(?:tmp|temp|scratch|debug)[\w.-]*\.(?:php|js|ts)$|(?:Scratch|Debug)\w*Test\.php$/i;

// Why a commit must never be picked (null when it may be). The subject heuristic ("style: ...") only
// applies to commits nobody chose: a tagged "[PB-1] format dates in the report" is real work.
async function ignoredReason(git, commit, { chosen = false } = {}) {
  const files = commit.files;
  if (files.length > 0 && files.every(isLockOrGeneratedFile)) return 'lock/generated files only';
  if (files.length > 0 && files.every(file => DOC_FILE.test(file))) return 'documentation/specs only (dropped)';
  if (files.length > 0 && files.every(file => SCRATCH_FILE.test(file))) return 'scratch/debug files only';
  if (!chosen && STYLE_SUBJECT.test(commit.subject)) return 'style/format only';
  if (files.length > 0) {
    const diff = await git.raw(['diff-tree', '-p', '-w', '--ignore-blank-lines', '--no-commit-id', commit.hash]);
    if (diff.trim() === '') return 'whitespace-only change';
  }
  return null;
}

const REASON_FOR_KIND = { tagged: 'tagged', loose: 'loose', untagged: 'file-closure', 'other-task': 'needed-by' };

const select = (entry, reason, detail) => {
  entry.selected = true;
  entry.reason = reason;
  entry.detail = detail;
};
const free = (entry) => !entry.selected && entry.reason !== 'ignored';
const addsPath = (entry, ref) => entry.changes.some(change => ADDED.has(change.status) && ref.satisfiedBy(pathIndex([change.path])));

// Every commit of the range as a candidate with its starting state: the chosen ones selected, the
// ones that must never be picked ignored, other tasks' commits listed, patches already on the base apart
async function buildCandidates({ git, range, equivalent, seedHashes, explicit, taskId }) {
  const alreadyOnBase = [];
  const candidates = [];
  for (const commit of range) {
    if (equivalent.has(commit.hash)) {
      alreadyOnBase.push({ hash: commit.hash, subject: commit.subject });
      continue;
    }
    const entry = { ...commit, kind: classify(commit, taskId), reason: null, detail: '', selected: false };
    const chosen = seedHashes.has(commit.hash) || entry.kind === 'tagged' || entry.kind === 'loose';
    const given = [...explicit].some(hash => commit.hash.startsWith(hash));
    const ignored = given ? null : await ignoredReason(git, commit, { chosen });
    if (ignored) {
      entry.reason = 'ignored';
      entry.detail = ignored;
    } else if (seedHashes.has(commit.hash)) {
      select(entry, entry.kind === 'tagged' || entry.kind === 'loose' ? entry.kind : 'selected', '');
    } else if (entry.kind === 'other-task') {
      entry.reason = 'other-task';
    }
    candidates.push(entry);
  }
  return { candidates, alreadyOnBase };
}

// How the closure may grow through each file (see fileRole):
//   hub     touched by more than `hubThreshold` unreleased commits: never recruits (a big controller
//           everybody edits would pull in half the branch)
//   owned   added by a selected commit, or at least `ownedPercent` % of the commits touching it are
//           already selected: recruits the untagged commits that touch it
//   shared  exists on the base and the task only edits it: its task hunks come from the chosen commits
const DEFAULT_THRESHOLDS = { hubThreshold: 15, ownedPercent: 50 };

function fileStats(candidates) {
  const stats = new Map();
  for (const entry of candidates) {
    if (entry.reason === 'ignored') continue;
    for (const change of entry.changes) {
      const stat = stats.get(change.path) || { touching: 0, selected: 0, addedBySelected: false };
      stat.touching++;
      if (entry.selected) {
        stat.selected++;
        if (ADDED.has(change.status)) stat.addedBySelected = true;
      }
      stats.set(change.path, stat);
    }
  }
  return stats;
}

function fileRole(stat, { hubThreshold, ownedPercent }) {
  if (stat.touching > hubThreshold) return 'hub';
  if (stat.addedBySelected || (stat.selected * 100) / stat.touching >= ownedPercent) return 'owned';
  return 'shared';
}

// Touch rule: untagged commits that touch a file the task owns (see fileRole) are recruited
function selectTouching(candidates, thresholds) {
  const stats = fileStats(candidates);
  let changed = false;
  for (const entry of candidates) {
    if (!free(entry) || entry.kind !== 'untagged') continue;
    const owned = entry.files.find(file => {
      const stat = stats.get(file);
      return stat && stat.selected > 0 && fileRole(stat, thresholds) === 'owned';
    });
    if (owned) {
      select(entry, 'file-closure', `touches ${owned}, owned by the task`);
      changed = true;
    }
  }
  return changed;
}

// What was left out because it only shares files with the task: marks those candidates 'shared' (off
// by default, listed apart) and finds the hub files behind it. Returns [{ file, commits, blocked }],
// the hubs that kept untagged commits out, most blocking first.
function markShared(candidates, thresholds) {
  const stats = fileStats(candidates);
  const hubs = new Map();
  for (const entry of candidates) {
    if (!free(entry) || entry.kind !== 'untagged') continue;
    let via = null;
    for (const file of entry.files) {
      const stat = stats.get(file);
      if (!stat || stat.selected === 0) continue;
      const role = fileRole(stat, thresholds);
      if (role === 'hub') {
        via = { file, text: `touches the hub ${file} (${stat.touching} commits)` };
        const hub = hubs.get(file) || { file, commits: stat.touching, blocked: 0 };
        hub.blocked++;
        hubs.set(file, hub);
        break;
      }
      via = via || { file, text: `touches ${file}, which the task only shares (${stat.selected} of ${stat.touching} commits selected)` };
    }
    if (via) {
      entry.reason = 'shared';
      entry.detail = via.text;
    }
  }
  return [...hubs.values()].sort((a, b) => b.blocked - a.blocked || b.commits - a.commits);
}

// Reference rule: commits that add what the selected files reference. Returns { changed, unresolved }
// where `unresolved` are references nothing on the base, in the selection or in the range provides.
async function selectReferenced({ candidates, content, psr4, baseIndex }) {
  const addedBySelected = new Set(candidates.filter(entry => entry.selected).flatMap(entry => entry.changes.filter(c => ADDED.has(c.status)).map(c => c.path)));
  const available = pathIndex(addedBySelected);
  const unresolved = [];
  let changed = false;
  for (const entry of candidates.filter(candidate => candidate.selected)) {
    for (const change of entry.changes) {
      if (change.status === 'D') continue;
      for (const ref of referencesOf(change.path, await content(change.path), psr4)) {
        if (ref.satisfiedBy(baseIndex) || ref.satisfiedBy(available)) continue;
        const adder = candidates.find(candidate => free(candidate) && addsPath(candidate, ref));
        if (adder) {
          select(adder, REASON_FOR_KIND[adder.kind], `adds ${ref.expected}, referenced by ${change.path}`);
          changed = true;
        } else if (!candidates.some(candidate => candidate.selected && addsPath(candidate, ref))) {
          unresolved.push({ file: change.path, kind: ref.kind, name: ref.name, expected: ref.expected });
        }
      }
    }
  }
  return { changed, unresolved };
}

// `seeds` are the commits already chosen ({ hash, message }); `explicitHashes` the ones the user
// gave by hash (never ignored). Returns
//   entries        the selected commits, oldest first: { hash, author, subject, files, reason, detail }
//   candidates     every commit of the range not on the base, selected or not, with its reason
//   alreadyOnBase  [{ hash, subject }] equivalent patches already on the base
//   outside        seeds that are not in the range (given by hash from elsewhere), kept as they are
//   unresolved     references of selected files that nothing on the base or in the range provides
//   hubs           files that many commits touch, which kept untagged commits out: [{ file, commits, blocked }]
//   thresholds     the hub / ownership thresholds used
async function computeTaskClosure({ git = defaultGit, sourceRef, stagingBranch, taskId, seeds = [], explicitHashes = [], maxDepth = 2, hubThreshold = DEFAULT_THRESHOLDS.hubThreshold, ownedPercent = DEFAULT_THRESHOLDS.ownedPercent }) {
  const thresholds = { hubThreshold, ownedPercent };
  const range = await loadRange(git, sourceRef, stagingBranch);
  const equivalent = await equivalentOnBase(git, sourceRef, stagingBranch);
  const { candidates, alreadyOnBase } = await buildCandidates({
    git, range, equivalent, seedHashes: new Set(seeds.map(seed => seed.hash)), explicit: new Set(explicitHashes), taskId
  });
  const outside = seeds.filter(seed => !range.some(commit => commit.hash === seed.hash) && !equivalent.has(seed.hash));

  const baseIndex = pathIndex(await treeFiles(git, `origin/${stagingBranch}`));
  const psr4 = await readPsr4Map(git, `origin/${stagingBranch}`);
  const blobs = new Map();
  const content = async (file) => {
    if (!blobs.has(file)) blobs.set(file, await readBlob(git, sourceRef, file));
    return blobs.get(file);
  };

  let unresolved = [];
  for (let round = 0; round < maxDepth; round++) {
    const touched = selectTouching(candidates, thresholds);
    const referenced = await selectReferenced({ candidates, content, psr4, baseIndex });
    unresolved = referenced.unresolved;
    if (!touched && !referenced.changed) break;
  }

  const hubs = markShared(candidates, thresholds);
  return { entries: candidates.filter(entry => entry.selected), candidates, alreadyOnBase, outside, unresolved, hubs, thresholds };
}

// "12 commits: 5 tagged, 4 file-closure, 3 needed-by; 2 already on the base; 1 ignored"
function describeClosure(closure) {
  const counts = {};
  for (const entry of closure.entries) counts[entry.reason] = (counts[entry.reason] || 0) + 1;
  const parts = Object.entries(counts).map(([reason, count]) => `${count} ${reason}`);
  const ignored = closure.candidates.filter(entry => entry.reason === 'ignored').length;
  return `${closure.entries.length + closure.outside.length} commit(s)${parts.length ? ` (${parts.join(', ')})` : ''}` +
    `; ${closure.alreadyOnBase.length} already on the base${ignored ? `; ${ignored} ignored` : ''}`;
}

module.exports = {
  DOC_FILE,
  SCRATCH_FILE,
  DEFAULT_THRESHOLDS,
  loadRange,
  equivalentOnBase,
  classify,
  ignoredReason,
  computeTaskClosure,
  describeClosure
};
