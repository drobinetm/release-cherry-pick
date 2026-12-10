'use strict';

const { createGit } = require('./instance');
const { GitError } = require('../utils/errors');

const defaultGit = createGit();

const FIELD = '\x1f';
const RECORD = '\x1e';
// "[PB-123] description": the team's tag convention, which names the task a commit belongs to
const TAG = /^\[([A-Z]+-[A-Z]*\d[A-Z0-9]*)\]/i;
// Any task ID written in free text ("PB-123: fix", "see PB-124")
const MENTION = /(?:^|[^A-Za-z0-9])([A-Z]+-[A-Z]*\d[A-Z0-9]*)(?![A-Za-z0-9])/gi;

// Which task a commit belongs to, as far as its message says: the "[XX-123]" tag in the title, or
// else the first other task ID mentioned in the message that `isKnownTask` accepts (so that
// "UTF-8" or "COVID-19" in a message are not taken for tasks). null means "untagged".
async function classifyCommit(commit, ownTaskId, isKnownTask = async () => false) {
  const own = String(ownTaskId).toUpperCase();
  const tag = commit.subject.match(TAG);
  if (tag) {
    return tag[1].toUpperCase();
  }

  for (const text of [commit.subject, commit.body || '']) {
    for (const match of text.matchAll(MENTION)) {
      const id = match[1].toUpperCase();
      if (id !== own && await isKnownTask(id)) {
        return id;
      }
    }
  }
  return null;
}

function parseLog(raw) {
  return raw.split(RECORD)
    .map(record => record.replace(/^\n+/, ''))
    .filter(record => record.trim() !== '')
    .map((record, rank) => {
      const [hash, author, subject, body] = record.split(FIELD);
      return { hash, author, subject, body: (body || '').trim(), rank };
    });
}

// Files in `files` that don't exist on origin/<stagingBranch> at all: their content can only come
// from commits that are not part of the release yet.
async function findFilesMissingOnStaging(files, stagingBranch, git = defaultGit) {
  const missing = [];
  for (const file of files) {
    // ls-tree prints nothing for an unknown path (cat-file would only signal it on stderr)
    const out = await git.raw(['ls-tree', '--name-only', `origin/${stagingBranch}`, '--', file]);
    if (out.trim() === '') {
      missing.push(file);
    }
  }
  return missing;
}

// After a cherry-pick of a task conflicted in `files`: which other unreleased commits touch those
// files? They are on `sourceRef`, not on origin/<stagingBranch> and not in the set being released
// (`selectedHashes`), oldest first. Each one is attributed to a task (title tag, or an ID mentioned
// in its message) or put in the "untagged" bucket. Deterministic: no heuristics beyond git history
// and the commit messages.
//   returns { tasks: [{ taskId, commits }], untagged: [commit], missingFiles: [file] }
// `tasks` are in the order their oldest commit appears in history, which is the order they should
// be released in.
async function analyzeConflictDependencies({ sourceRef, stagingBranch, taskId, files, selectedHashes = [], isKnownTask }, git = defaultGit) {
  const result = { tasks: [], untagged: [], missingFiles: [] };
  if (!files || files.length === 0) {
    return result;
  }

  try {
    const raw = await git.raw([
      'log', sourceRef, '--not', `origin/${stagingBranch}`, '--no-merges', '--reverse',
      `--format=%H${FIELD}%an${FIELD}%s${FIELD}%b${RECORD}`,
      '--', ...files
    ]);
    const selected = new Set(selectedHashes);
    const own = String(taskId).toUpperCase();
    const byTask = new Map();

    for (const commit of parseLog(raw)) {
      if (selected.has(commit.hash)) continue;
      const owner = await classifyCommit(commit, own, isKnownTask);
      if (owner === own) continue;
      if (owner) {
        if (!byTask.has(owner)) byTask.set(owner, []);
        byTask.get(owner).push(commit);
      } else {
        result.untagged.push(commit);
      }
    }

    result.tasks = [...byTask].map(([id, commits]) => ({ taskId: id, commits }));
    result.missingFiles = await findFilesMissingOnStaging(files, stagingBranch, git);
    return result;
  } catch (error) {
    throw new GitError(`Failed to analyze dependencies of ${taskId}: ${error.message}`);
  }
}

// Distributes the untagged commits the user chose over the dependency tasks, in the order those
// are released: each goes to the first dependency whose newest commit is not older than it (so it
// lands no later than the work built on top of it), or to the last dependency otherwise. With no
// dependency task at all they are returned as `own`, to be released with the task itself.
function assignUntaggedCommits(chosen, tasks) {
  const byTask = new Map(tasks.map(task => [task.taskId, []]));
  const own = [];

  if (tasks.length === 0) {
    return { byTask, own: [...chosen].sort((a, b) => a.rank - b.rank) };
  }

  const newest = tasks.map(task => Math.max(...task.commits.map(commit => commit.rank)));
  for (const commit of [...chosen].sort((a, b) => a.rank - b.rank)) {
    let index = newest.findIndex(rank => rank >= commit.rank);
    if (index === -1) index = tasks.length - 1;
    byTask.get(tasks[index].taskId).push(commit);
  }
  return { byTask, own };
}

function describeCommit(commit) {
  return `${commit.hash.slice(0, 8)} ${commit.author ? `(${commit.author}) ` : ''}${commit.subject}`;
}

// "PB-T1480 (3 commits), plus 4 untagged commit(s)" — the headline of the question to the user
function describeDependencies(analysis) {
  const parts = analysis.tasks.map(task => `${task.taskId} (${task.commits.length} commit${task.commits.length === 1 ? '' : 's'})`);
  const text = parts.length > 0 ? parts.join(', ') : 'no other tagged task';
  return analysis.untagged.length > 0
    ? `${text}, plus ${analysis.untagged.length} untagged commit${analysis.untagged.length === 1 ? '' : 's'}`
    : text;
}

module.exports = {
  classifyCommit,
  parseLog,
  findFilesMissingOnStaging,
  analyzeConflictDependencies,
  assignUntaggedCommits,
  describeCommit,
  describeDependencies
};
