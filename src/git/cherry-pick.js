'use strict';

const { createGit } = require('./instance');
const logger = require('../utils/logger');
const { GitError } = require('../utils/errors');
const { listUnmergedFiles } = require('./conflict-context');
const { active: commitContextActive, getCommitContext, runCommitGit, addTrailersToPendingMessage } = require('./commit-context');

const git = createGit();

// Cherry-picks `commits` (in order) onto the current branch; when not given, the ones tagged
// "[taskId]" on sourceBranch that aren't on baseBranch (see getCommitsToCherryPick).
// `resolveConflict({ commit, commits, index, files })` is called, with the cherry-pick still in
// progress, when a commit conflicts. It returns { resolved: true, files } after staging a complete
// resolution (the commit is then continued and the series goes on), or anything else to leave the
// conflict as it is: the cherry-pick is aborted, as it always was without the callback, and what it
// returned is kept in the conflict entry (`resolution`).
// A cherry-pick, honouring the task's commit context (trailers and hook environment, see commit-context.js) and, unless
// `directoryRenames` is on, with git's directory-rename detection off: a new file in a directory that staging moved elsewhere is
// otherwise redirected there and reported as a conflict that is not one.
function runCherryPick(args, { directoryRenames = false, edit = false } = {}) {
  const config = directoryRenames ? [] : ['-c', 'merge.directoryRenames=false'];
  if (commitContextActive()) return runCommitGit([...config, 'cherry-pick', ...args], { edit });
  return git.raw([...config, 'cherry-pick', ...args]);
}

async function cherryPickCommits(sourceBranch, taskId, baseBranch = null, commitsToPick = null, { resolveConflict = null, directoryRenames = false } = {}) {
  logger.info(`Cherry-picking from ${sourceBranch}`);

  try {
    const commits = commitsToPick || await getCommitsToCherryPick(sourceBranch, taskId, baseBranch);

    if (commits.length === 0) {
      logger.warn(`No commits tagged "[${taskId}]" found on ${sourceBranch} that aren't already on ${baseBranch || 'the base branch'}`);
      return { success: true, commitsCherryPicked: 0, commitsAlreadyApplied: 0, skipped: [], conflicts: [], commits: [], aiResolved: [] };
    }

    logger.info(`Found ${commits.length} commits to cherry-pick`);

    const conflicts = [];
    let pickedCount = 0;
    let emptyCount = 0;
    const aiResolved = [];
    // Commits that were not applied because the release already has what they do: they are listed in the summary for review
    const skipped = [];

    for (const [index, commit] of commits.entries()) {
      try {
        // simple-git has no dedicated cherryPick() method; use raw() for the actual git command.
        const trailers = getCommitContext().trailers.length > 0;
        await runCherryPick([...(trailers ? ['--edit'] : []), commit.hash], { directoryRenames, edit: trailers });
        pickedCount++;
        logger.info(`Cherry-picked: ${commit.message.substring(0, 50)}...`);
      } catch (error) {
        const conflictedFiles = await getConflictingFiles();

        if (error.message.includes('is now empty') && conflictedFiles.length === 0) {
          // Not a real conflict: the patch applied cleanly but produced no net change, meaning
          // this commit's changes are already present in the current tree (e.g. the same fix
          // landed some other way). Skip it and keep going — nothing to resolve here.
          logger.warn(`Commit ${commit.hash} is already applied (empty diff) — skipping: ${commit.message.substring(0, 60)}`);
          await runCherryPick(['--skip'], { directoryRenames });
          emptyCount++;
          skipped.push({ hash: commit.hash, message: commit.message, why: 'applied cleanly but changed nothing: already on the release' });
        } else if (error.message.includes('CONFLICT') || conflictedFiles.length > 0) {
          logger.error(`Conflict detected in commit: ${commit.hash}`);

          // A failure of the callback (or of continuing the commit) must not leave the cherry-pick
          // half done: it is reported like an unresolved conflict and aborted below
          let resolution = null;
          if (resolveConflict) {
            try {
              resolution = await resolveConflict({ commit, commits, index, files: conflictedFiles });
              if (resolution && resolution.resolved) {
                const outcome = await finishResolvedCommit({ directoryRenames });
                if (outcome === 'skipped') {
                  emptyCount++;
                  skipped.push({ hash: commit.hash, message: commit.message, why: 'became empty after the conflict resolution: already on the release' });
                  logger.warn(`Commit ${commit.hash.slice(0, 8)} became empty after the resolution — skipped`);
                } else {
                  pickedCount++;
                  logger.success(`Resolved and cherry-picked: ${commit.message.substring(0, 50)}...`);
                }
                aiResolved.push({ commit: commit.hash, message: commit.message, files: resolution.files });
                continue;
              }
            } catch (hookError) {
              logger.warn(`Conflict resolution failed for ${commit.hash.slice(0, 8)}: ${hookError.message}`);
              resolution = { resolved: false, kind: 'needs_human', reason: `the conflict resolution failed: ${hookError.message}`, questions: [] };
            }
          }

          conflicts.push({
            commit: commit.hash,
            message: commit.message,
            files: conflictedFiles,
            // two-letter status of each unmerged path (UU, DU, UD, AU...): tells a text conflict
            // from a renamed/deleted file
            unmerged: await listUnmergedFiles(git).catch(() => []),
            resolution: resolution || null
          });

          // Abort the cherry-pick and stop touching this branch further
          await git.raw(['cherry-pick', '--abort']);
          break;
        } else {
          throw new GitError(`Cherry-pick failed: ${error.message}`);
        }
      }
    }

    return {
      success: conflicts.length === 0,
      commitsCherryPicked: pickedCount,
      commitsAlreadyApplied: emptyCount,
      skipped,
      conflicts,
      aiResolved,
      commits: conflicts.length === 0 ? commits : []
    };
  } catch (error) {
    throw new GitError(`Cherry-pick operation failed: ${error.message}`);
  }
}

function escapeRegex(string) {
  return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Selects only the commits that belong to this specific task, identified by the team's own
// "[TASK-ID] description" commit message convention — NOT by diffing sourceBranch against a
// base branch. A plain range diff (e.g. staging..sourceBranch) is unreliable in practice:
// branches are often cut from a different/older base than the current staging, so the range
// can include hundreds of unrelated commits, or (if the branch is already absorbed into e.g.
// develop) miss the target commit entirely. Matching by task-id tag, restricted to commits not
// already reachable from baseBranch, reliably isolates just this task's own commit(s) regardless
// of the branch's real topology.
// `excludeMerges` defaults to true for the real cherry-pick path, where a tagged merge commit
// can't be picked as a plain single-parent diff and must be left out with a warning. Callers that
// only read the commit list for text (e.g. an MR description, when nothing is actually being
// cherry-picked) pass `excludeMerges: false` so merge commits are neither dropped nor warned about.
// `onSkippedMerges(commits)` is called with the tagged merge commits left out, so the caller can
// record them in the release summary as well as in the log.
async function getCommitsToCherryPick(sourceBranch, taskId, baseBranch = null, { excludeMerges = true, sourceRef = `origin/${sourceBranch}`, onSkippedMerges = null } = {}) {
  try {
    await git.fetch();

    const args = [
      sourceRef,
      `--grep=^\\[${escapeRegex(taskId)}\\]`,
      '--extended-regexp',
      '--regexp-ignore-case'
    ];
    if (baseBranch) {
      args.push('--not', `origin/${baseBranch}`);
    }

    // git's --grep matches any line of the message, so a commit whose body (not title) has a line
    // starting with "[TASK-ID]" would match too; keep only the ones tagged in the title
    // (simple-git's `message` is the subject line).
    const tagged = taggedSubjectRegex(taskId);

    if (excludeMerges) {
      // A merge commit tagged "[TASK-ID] ..." (e.g. the merge GitLab creates for the MR itself)
      // can't be cherry-picked as a plain single-parent diff — `git cherry-pick` requires an
      // explicit `-m <parent>` for it, and blindly picking "the first parent" would silently apply
      // the wrong diff. Warn about it and leave it out rather than failing the whole branch.
      const merges = await git.log([...args, '--merges', '--reverse']);
      const mergeMatches = merges.all.filter(commit => tagged.test(commit.message));
      if (mergeMatches.length > 0) {
        const list = mergeMatches.map(c => `${c.hash.slice(0, 8)} ${c.message}`).join('; ');
        logger.warn(`${mergeMatches.length} merge commit(s) on ${sourceBranch} are tagged "[${taskId}] ..." but can't be cherry-picked directly (a merge needs "-m <parent>") — skipped: ${list}`);
        if (onSkippedMerges) {
          onSkippedMerges(mergeMatches.map(c => ({ hash: c.hash, message: c.message })));
        }
      }
    }

    // git log lists newest-first by default; --reverse gives chronological (oldest-first)
    // order, which is required for cherry-picking a sequence of dependent commits correctly.
    const log = await git.log([...args, ...(excludeMerges ? ['--no-merges'] : []), '--reverse']);
    return log.all
      .filter(commit => tagged.test(commit.message))
      .map(commit => ({
        hash: commit.hash,
        message: commit.message,
        date: commit.date
      }));
  } catch (error) {
    throw new GitError(`Failed to get commits: ${error.message}`);
  }
}

// Every non-merge commit of the source branch that the base lacks, oldest first: for a branch released as a whole
// (no task tag to filter by)
async function getBranchCommits(sourceBranch, baseBranch, { sourceRef = `origin/${sourceBranch}` } = {}) {
  try {
    await git.fetch();
    const log = await git.log([sourceRef, '--not', `origin/${baseBranch}`, '--no-merges', '--reverse']);
    return log.all.map(commit => ({ hash: commit.hash, message: commit.message, date: commit.date }));
  } catch (error) {
    throw new GitError(`Failed to get the commits of ${sourceBranch}: ${error.message}`);
  }
}

// Completes a cherry-pick whose conflicts were resolved and staged. When the resolution leaves
// nothing to commit (the commit's change was already there) git can't continue it: skip instead.
async function finishResolvedCommit({ directoryRenames = false } = {}) {
  const staged = (await git.raw(['diff', '--cached', '--name-only'])).trim();
  if (staged === '') {
    await runCherryPick(['--skip'], { directoryRenames });
    return 'skipped';
  }
  await addTrailersToPendingMessage(git);
  await runCherryPick(['--continue'], { directoryRenames, edit: getCommitContext().trailers.length > 0 });
  return 'picked';
}

// Title follows the convention for this task: "[TASK-ID] ..." (case-insensitive)
function taggedSubjectRegex(taskId) {
  return new RegExp(`^\\[${escapeRegex(taskId)}\\]`, 'i');
}

// Title follows the convention for *some* task, e.g. "[PB-701] ..."
const ANY_TASK_TAG = /^\[[A-Z]+-[A-Z]*\d[A-Z0-9]*\]/i;

// Commits on sourceBranch (not yet on baseBranch) whose message mentions taskId without following the
// "[TASK-ID] ..." convention — e.g. "PB-700: fix", "(PB-700) fix", "fix PB-700" — so they'd be left
// out of the release silently. Excluded: merge commits (they mention branch names and can't be
// cherry-picked as-is), titles tagged for another task ("[PB-701] ... PB-700"), and IDs that are
// just a prefix of another one (PB-700 vs PB-7000). Commits with no ID at all can't be told apart
// from unrelated history (a branch cut from an old base may carry hundreds), so they're not reported.
async function findLooseTaskCommits(sourceBranch, taskId, baseBranch = null, { sourceRef = `origin/${sourceBranch}` } = {}) {
  const id = escapeRegex(taskId);
  const args = [
    sourceRef,
    `--grep=(^|[^A-Za-z0-9])${id}([^A-Za-z0-9]|$)`,
    '--extended-regexp',
    '--regexp-ignore-case',
    '--no-merges'
  ];
  if (baseBranch) {
    args.push('--not', `origin/${baseBranch}`);
  }
  args.push('--reverse');

  try {
    const log = await git.log(args);
    const mentions = new RegExp(`(^|[^A-Za-z0-9])${id}(?![A-Za-z0-9])`, 'i');
    // Title or body (a "[TASK-ID] ..." line only in the body doesn't count as tagged, so it's loose
    // too); simple-git splits the subject into `message` and the rest into `body`
    return log.all
      .filter(commit => (mentions.test(commit.message) || mentions.test(commit.body || '')) && !ANY_TASK_TAG.test(commit.message))
      .map(commit => ({ hash: commit.hash, message: commit.message, date: commit.date }));
  } catch (error) {
    throw new GitError(`Failed to look for commits mentioning ${taskId}: ${error.message}`);
  }
}

// Returns `commits` in the order they appear on sourceBranch (oldest first), as cherry-picking a
// mix of tagged and loose commits must follow the branch's history, not the order they were found.
// Commits that aren't on the branch (given by hash from elsewhere) go last, in the order given.
async function orderCommitsByHistory(sourceBranch, commits, baseBranch = null, { sourceRef = `origin/${sourceBranch}` } = {}) {
  const args = ['rev-list', '--reverse', sourceRef];
  if (baseBranch) {
    args.push('--not', `origin/${baseBranch}`);
  }
  const order = (await git.raw(args)).trim().split('\n');
  const position = new Map(order.map((hash, index) => [hash, index]));
  const rank = commit => (position.has(commit.hash) ? position.get(commit.hash) : order.length);
  return [...commits].sort((a, b) => rank(a) - rank(b));
}

// True if `commit` is reachable from `ref`. `git merge-base --is-ancestor` only answers through its
// exit code, which simple-git's raw() doesn't surface (it rejects only when git writes to stderr),
// so this checks that the `ref..commit` range is empty instead.
async function isAncestor(commit, ref) {
  const out = await git.raw(['rev-list', '--max-count=1', `${ref}..${commit}`]);
  return out.trim() === '';
}

// Resolves commit hashes the user asked to include (task file "[+hash]", --commits, or the prompt)
// into { hash, message } commits. Returns:
//   commits        cherry-pickable ones (full hash + subject), in the order given
//   alreadyOnBase  reachable from origin/<baseBranch> already — nothing to pick
//   offBranch      subset of `commits` not reachable from sourceRef (the caller asks to confirm)
//   errors         unknown/ambiguous hashes and merge commits
async function resolveExtraCommits(hashes, { sourceRef, baseBranch = null } = {}) {
  const result = { commits: [], alreadyOnBase: [], offBranch: [], errors: [] };
  const seen = new Set();

  for (const input of hashes) {
    let full;
    try {
      // --quiet: an unknown hash prints nothing and exits non-zero, so `full` stays empty
      full = (await git.raw(['rev-parse', '--verify', '--quiet', `${input}^{commit}`])).trim();
    } catch {
      full = '';
    }
    if (!full) {
      result.errors.push(`${input} is not a commit in this repository, or is ambiguous (fetch, or use a longer hash)`);
      continue;
    }
    if (seen.has(full)) continue;
    seen.add(full);

    const parents = (await git.raw(['rev-list', '--parents', '--max-count=1', full])).trim().split(/\s+/).length - 1;
    if (parents > 1) {
      result.errors.push(`${input} is a merge commit, which can't be cherry-picked directly`);
      continue;
    }

    const message = (await git.raw(['log', '-1', '--format=%s', full])).trim();
    const commit = { hash: full, message };
    if (baseBranch && await isAncestor(full, `origin/${baseBranch}`)) {
      result.alreadyOnBase.push(commit);
      continue;
    }
    if (sourceRef && !(await isAncestor(full, sourceRef))) {
      result.offBranch.push(commit);
    }
    result.commits.push(commit);
  }

  return result;
}

async function getConflictingFiles() {
  try {
    const status = await git.status();
    return status.conflicted;
  } catch {
    return [];
  }
}

async function abortCherryPick() {
  try {
    await git.raw(['cherry-pick', '--abort']);
    logger.info('Cherry-pick aborted');
    return true;
  } catch (error) {
    logger.error(`Failed to abort cherry-pick: ${error.message}`);
    return false;
  }
}

module.exports = {
  escapeRegex,
  taggedSubjectRegex,
  cherryPickCommits,
  getCommitsToCherryPick,
  getBranchCommits,
  findLooseTaskCommits,
  orderCommitsByHistory,
  resolveExtraCommits,
  getConflictingFiles,
  abortCherryPick
};
