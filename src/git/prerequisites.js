'use strict';

const { createGit } = require('./instance');
const { classifyCommit, parseLog } = require('./dependencies');

const defaultGit = createGit();

const FIELD = '\x1f';
const RECORD = '\x1e';
const LONG_LIVED = /^(HEAD|develop|development|main|master|staging|production|prod)$/i;
const TASK_IN_NAME = /(?:^|[^A-Za-z0-9])([A-Z]+-[A-Z]*\d[A-Z0-9]*)(?![A-Za-z0-9])/i;
const MAX_BRANCHES = 5;

// A task's hunks can reference code that only OTHER commits of the source branch add (see "needs" in ownership.js). This module
// answers, read-only and from git history alone: who introduced it, which task it belongs to, which branches of the repository
// carry it (the branch the task was built on), and whether a release that already carries it exists. Nothing is created.
//   returns null when nothing is needed, else
//   { needs: [{ kind, name, file, expected, introducedBy: { hash, author, subject } | null, taskId }],
//     tasks: [{ taskId, commits }], untagged: number,
//     branches: [{ branch, taskId, unreleased, coversAll }]   (smallest first: the closest foundation),
//     releases: ['release/…']                                 (remote release branches that already carry all of it) }
async function analyzePrerequisites({ git = defaultGit, sourceRef, stagingBranch, taskId, needs, isKnownTask = async () => false, releasePrefix = 'release/' }) {
  if (!needs || needs.length === 0) return null;
  const baseRef = `origin/${stagingBranch}`;

  const items = [];
  for (const need of needs) {
    const raw = await git.raw(['log', sourceRef, '--not', baseRef, '--diff-filter=A', '--reverse', `--format=%H${FIELD}%an${FIELD}%s${FIELD}%b${RECORD}`, '--', need.expected]);
    const [commit] = parseLog(raw);
    const task = commit ? await classifyCommit(commit, taskId, isKnownTask) : null;
    items.push({
      kind: need.kind, name: need.name, file: need.file, expected: need.expected,
      introducedBy: commit ? { hash: commit.hash, author: commit.author, subject: commit.subject } : null,
      taskId: task
    });
  }

  const byTask = new Map();
  for (const item of items) {
    if (!item.taskId || !item.introducedBy) continue;
    if (!byTask.has(item.taskId)) byTask.set(item.taskId, []);
    byTask.get(item.taskId).push(item.introducedBy);
  }
  const hashes = [...new Set(items.filter(item => item.introducedBy).map(item => item.introducedBy.hash))];

  // Branches (other than the base, the source and the long-lived ones) that carry every introducing commit and are not on the
  // base yet; the smallest one is the closest foundation, a bigger one than the source cannot be what the source was built on
  const sourceTip = (await git.raw(['rev-parse', sourceRef])).trim();
  const sourceUnreleased = Number((await git.raw(['rev-list', '--count', sourceRef, '--not', baseRef])).trim());
  const containing = new Map();
  for (const hash of hashes) {
    const out = await git.raw(['for-each-ref', '--format=%(refname)', '--contains', hash, 'refs/remotes/origin/']);
    for (const name of out.split('\n').map(line => line.trim()).filter(Boolean)) {
      const branch = name.replace(/^refs\/remotes\/origin\//, '');
      containing.set(branch, (containing.get(branch) || 0) + 1);
    }
  }

  const branches = [];
  const releases = [];
  const carriers = [];
  for (const [branch, covered] of containing) {
    if (LONG_LIVED.test(branch) || branch === stagingBranch || `origin/${branch}` === sourceRef || branch === sourceRef) continue;
    const coversAll = covered === hashes.length;
    if (branch.startsWith(releasePrefix)) {
      carriers.push(branch);
      if (coversAll) releases.push(branch);
      continue;
    }
    if ((await git.raw(['rev-parse', `origin/${branch}`])).trim() === sourceTip) continue;
    const unreleased = Number((await git.raw(['rev-list', '--count', `origin/${branch}`, '--not', baseRef])).trim());
    if (unreleased === 0 || unreleased > sourceUnreleased) continue;
    const match = branch.match(TASK_IN_NAME);
    const tipTime = Number((await git.raw(['log', '-1', '--format=%ct', `origin/${branch}`])).trim());
    branches.push({ branch, taskId: match ? match[1].toUpperCase() : null, unreleased, coversAll, tipTime });
  }
  branches.sort((a, b) => Number(b.coversAll) - Number(a.coversAll) || a.unreleased - b.unreleased || a.branch.localeCompare(b.branch));

  return {
    needs: items,
    tasks: [...byTask].map(([id, commits]) => ({ taskId: id, commits })),
    untagged: items.filter(item => item.introducedBy && !item.taskId).length,
    branches: branches.slice(0, MAX_BRANCHES),
    // equivalent foundations: the covering branches whose size is within 5% of the smallest (siblings built on the same base tie)
    // oldest tip first: a foundation exists before the work built on top of it
    closest: branches.filter(item => item.coversAll && item.unreleased <= Math.ceil(((branches.find(other => other.coversAll) || {}).unreleased || 0) * 1.05)).sort((a, b) => a.tipTime - b.tipTime).map(item => item.branch),
    releases: releases.sort(),
    // remote release branches that carry at least one of the needed files (a base to stack on)
    carriers: carriers.sort()
  };
}

// The question to the person and the BLOCKED reason: what is missing, where it lives and what to release first
function describePrerequisites(analysis, taskId) {
  const names = analysis.needs.slice(0, 4).map(item => `${item.name.split('\\').pop()} (${item.kind}, needed by ${item.file})`);
  const more = analysis.needs.length > names.length ? `, and ${analysis.needs.length - names.length} more` : '';
  const lines = [`${taskId} needs code that is not on the base and that other work adds: ${names.join('; ')}${more}.`];
  const authors = [...new Set(analysis.needs.map(item => item.introducedBy && item.introducedBy.author).filter(Boolean))];
  if (analysis.tasks.length > 0) lines.push(`  Introduced by tagged work: ${analysis.tasks.map(task => `${task.taskId} (${task.commits.length} commit(s))`).join(', ')}`);
  if (analysis.needs.some(item => item.kind === 'migration')) lines.push('  A migration is a schema (and maybe data) change: take it along (answer include) only when the team agrees it ships with this release; it is never edited.');
  if (analysis.untagged > 0) lines.push(`  ${analysis.untagged} of them were added by untagged commits${authors.length ? ` (${authors.slice(0, 3).join(', ')})` : ''}`);
  if (analysis.releases.length > 0) {
    lines.push(`  A release that already carries it exists: ${analysis.releases.join(', ')} — get it merged into the base first, then run ${taskId} again.`);
  } else if (analysis.branches.length > 0) {
    const label = (item) => `${item.branch}${item.taskId ? ` (${item.taskId})` : ''}, ${item.unreleased} commit(s) not on the base${item.coversAll ? '' : ', covers only part'}`;
    const closest = analysis.closest.map(name => analysis.branches.find(item => item.branch === name)).filter(Boolean);
    const first = closest[0] || analysis.branches[0];
    lines.push(`  It lives on: ${closest.length > 0 ? closest.map(label).join('; ') : label(first)}${analysis.branches.length > Math.max(closest.length, 1) ? ` (also carried by ${analysis.branches.length - Math.max(closest.length, 1)} larger branch(es))` : ''}`);
    if (closest.length > 1) lines.push('  These branches share the same base and are listed oldest first (a foundation exists before the work built on it): release the first one unless you know the task was built on another.');
    lines.push(`  Release it first: release-cherry-pick release -b ${first.branch} — then run ${taskId} again.`);
  } else {
    lines.push('  No other branch carries it: it comes only from commits of the source branch itself.');
  }
  return lines.join('\n');
}

module.exports = { analyzePrerequisites, describePrerequisites };
