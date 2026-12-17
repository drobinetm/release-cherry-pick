'use strict';

// How the commits of a source branch that are not on the base are ordered by task tag: a branch can carry commits of another task before
// its own work (it was built on them) and some after (the series is woven). A task cannot be released alone when another task's
// commits sit before its own; commits after are carried along by the branch and make the order matter. Read-only.

const TAG = /^\[([A-Za-z]+-[A-Za-z]*\d[A-Za-z0-9]*)\]/;
const FIELD = '\x1f';

// returns { order: [{ task, commits, first, last }] (by first appearance), entangled: [{ task, before, between, after, mustReleaseFirst }],
//           untagged } — "first"/"last" are ISO dates of the oldest and newest commit of that tag
async function analyzeInterleaving({ git, sourceRef, stagingBranch, taskId }) {
  let raw;
  try {
    raw = await git.raw(['log', sourceRef, '--not', `origin/${stagingBranch}`, '--no-merges', '--reverse', `--format=%H${FIELD}%ct${FIELD}%s`]);
  } catch {
    return { order: [], entangled: [], untagged: 0 };
  }
  const commits = raw.split('\n').filter(Boolean).map(line => {
    const [hash, time, ...subject] = line.split(FIELD);
    const match = TAG.exec(subject.join(FIELD));
    return { hash, time: Number(time), task: match ? match[1].toUpperCase() : null };
  });
  const order = [];
  const byTask = new Map();
  commits.forEach((commit, index) => {
    if (!commit.task) return;
    if (!byTask.has(commit.task)) {
      const entry = { task: commit.task, commits: 0, firstTime: commit.time, lastTime: commit.time, indexes: [] };
      byTask.set(commit.task, entry);
      order.push(entry);
    }
    const entry = byTask.get(commit.task);
    entry.commits++;
    entry.lastTime = Math.max(entry.lastTime, commit.time);
    entry.firstTime = Math.min(entry.firstTime, commit.time);
    entry.indexes.push(index);
  });
  const mine = byTask.get(String(taskId).toUpperCase());
  const entangled = [];
  if (mine) {
    const first = mine.indexes[0];
    const last = mine.indexes[mine.indexes.length - 1];
    for (const entry of order) {
      if (entry.task === mine.task) continue;
      const before = entry.indexes.filter(index => index < first).length;
      const after = entry.indexes.filter(index => index > last).length;
      const between = entry.indexes.length - before - after;
      if (before > 0 || between > 0) entangled.push({ task: entry.task, before, between, after, mustReleaseFirst: true });
      else if (after > 0) entangled.push({ task: entry.task, before, between, after, mustReleaseFirst: false });
    }
  }
  const iso = (time) => new Date(time * 1000).toISOString();
  return {
    order: order.map(entry => ({ task: entry.task, commits: entry.commits, first: iso(entry.firstTime), last: iso(entry.lastTime) })),
    entangled,
    untagged: commits.filter(commit => !commit.task).length
  };
}

function describeInterleaving(analysis, taskId) {
  const lines = [];
  for (const item of analysis.entangled) {
    const parts = [];
    if (item.before) parts.push(`${item.before} commit(s) BEFORE ${taskId}'s own`);
    if (item.between) parts.push(`${item.between} between them`);
    if (item.after) parts.push(`${item.after} AFTER them`);
    lines.push(`${taskId}'s branch also carries ${item.task}: ${parts.join(', ')}${item.mustReleaseFirst ? ` — ${taskId} was built on it and cannot go out without ${item.task}` : ' — the series is woven, the order matters'}`);
  }
  return lines;
}

module.exports = { analyzeInterleaving, describeInterleaving };
