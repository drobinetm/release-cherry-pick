'use strict';

const { createGit } = require('./instance');
const logger = require('../utils/logger');
const { GitError } = require('../utils/errors');

const git = createGit();

function buildReleaseBranchName(sourceBranch, branchPrefix = {}) {
  let name = sourceBranch;
  for (const prefix of Object.values(branchPrefix)) {
    if (prefix && prefix !== branchPrefix.release && name.startsWith(prefix)) {
      name = name.slice(prefix.length);
      break;
    }
  }
  return `${branchPrefix.release || 'release/'}${name}`;
}

// Release branch of a branch info. A branch whose name carries no task ID (the ID was given by the
// user) gets "<release>/<ID>-<branch name with slashes as dashes>", e.g. refactor/reminder-morph under
// PB-T1468 -> release/PB-T1468-refactor-reminder-morph; otherwise the usual name.
function releaseBranchFor(branchInfo, branchPrefix = {}) {
  if (branchInfo.assignedTaskId) {
    return `${branchPrefix.release || 'release/'}${branchInfo.taskId}-${branchInfo.branchName.replace(/\/+/g, '-')}`;
  }
  return buildReleaseBranchName(branchInfo.branchName, branchPrefix);
}

// Fails fast, with an actionable message, when the staging branch can't be used as the base:
// createReleaseBranch checks it out and pulls it from origin, so it must exist on origin (a local
// copy alone isn't enough: the pull would fail with a raw git error).
async function assertStagingBranchExists(stagingBranch) {
  try {
    await git.fetch();
  } catch (error) {
    throw new GitError(`Could not fetch from origin to check the staging branch "${stagingBranch}": ${error.message}`);
  }

  const remote = (await git.branch(['-r'])).all.includes(`origin/${stagingBranch}`);
  if (remote) {
    return true;
  }

  const local = (await git.branchLocal()).all.includes(stagingBranch);
  throw new GitError(
    local
      ? `Staging branch "${stagingBranch}" exists locally but not on origin, so it can't be pulled. Push it, or set git.stagingBranch to the right branch (release-cherry-pick config).`
      : `Staging branch "${stagingBranch}" was not found locally or on origin. Check git.stagingBranch (release-cherry-pick config) or fetch the branch.`
  );
}

// `baseBranch` (a local release branch of a dependency) stacks the new release branch on top of it
// instead of on staging: the task builds on work that isn't on staging yet.
async function createReleaseBranch(sourceBranch, stagingBranch = 'staging', branchPrefix = {}, { baseBranch = null, releaseName = null } = {}) {
  const releaseBranchName = releaseName || buildReleaseBranchName(sourceBranch, branchPrefix);

  logger.info(`Creating release branch: ${releaseBranchName}`);

  try {
    // Fetch latest changes
    await git.fetch();

    // Check if release branch already exists (exact name match: a substring check would make
    // e.g. release/PB-12 look taken just because release/PB-123 exists)
    const remoteBranches = await git.branch(['-r']);
    const existsOnOrigin = remoteBranches.all.includes(`origin/${releaseBranchName}`);

    if (existsOnOrigin) {
      // Deleting/overwriting a remote branch here would be a destructive action on shared
      // state (it may already have commits or an open MR) — never do it automatically, even
      // behind a confirmation prompt. Report it and let the user resolve it manually.
      logger.error(`Release branch ${releaseBranchName} already exists on origin. Resolve this manually (delete it, or pick a different branch) and re-run.`);
      return {
        success: false,
        branch: releaseBranchName,
        reason: `Release branch ${releaseBranchName} already exists on origin — needs manual decision by the user`
      };
    }

    // A local-only leftover (e.g. from an earlier run, possibly with manual work on it) is not
    // deleted automatically either — same reasoning, and it's the user's work to decide about.
    const localBranches = await git.branchLocal();
    if (localBranches.all.includes(releaseBranchName)) {
      logger.error(`Release branch ${releaseBranchName} already exists locally. If it's not needed, delete it with \`git branch -D ${releaseBranchName}\` and re-run.`);
      return {
        success: false,
        branch: releaseBranchName,
        reason: `Release branch ${releaseBranchName} already exists locally — delete it (\`git branch -D ${releaseBranchName}\`) if it's not needed and re-run`
      };
    }

    // Checkout staging (or the dependency's release branch) and create the release branch
    if (baseBranch) {
      // A dependency's release branch: the local one if it exists, else the one on origin
      if (localBranches.all.includes(baseBranch)) {
        await git.checkout(baseBranch);
        await git.checkoutLocalBranch(releaseBranchName);
      } else {
        await git.checkoutBranch(releaseBranchName, `origin/${baseBranch}`);
      }
    } else {
      await git.checkout(stagingBranch);
      await git.pull('origin', stagingBranch);
      await git.checkoutLocalBranch(releaseBranchName);
    }

    logger.success(`Release branch ${releaseBranchName} created from ${baseBranch || stagingBranch}`);

    return { success: true, created: true, branch: releaseBranchName };
  } catch (error) {
    throw new GitError(`Failed to create release branch: ${error.message}`);
  }
}

// Drops a local release branch this run just created (a conflicted attempt, before retrying it on
// top of its dependencies): moves to `returnTo` first. Never touches remote branches.
async function discardReleaseBranch(branchName, returnTo) {
  try {
    // A base that only exists on origin is left detached: checking it out by name would create a
    // local tracking branch nobody asked for
    const hasLocal = (await git.branchLocal()).all.includes(returnTo);
    await git.checkout(hasLocal ? returnTo : `origin/${returnTo}`);
    await git.raw(['branch', '-D', branchName]);
    logger.info(`Discarded local release branch ${branchName}`);
    return true;
  } catch (error) {
    throw new GitError(`Failed to discard release branch ${branchName}: ${error.message}`);
  }
}

async function checkoutBranch(branchName) {
  try {
    await git.checkout(branchName);
    logger.info(`Checked out branch: ${branchName}`);
    return true;
  } catch (error) {
    throw new GitError(`Failed to checkout branch: ${error.message}`);
  }
}

async function getLatestCommitHash(branchName) {
  try {
    const result = await git.log([branchName, '-1']);
    return result.latest.hash;
  } catch (error) {
    throw new GitError(`Failed to get commit hash: ${error.message}`);
  }
}

async function pushBranch(branchName) {
  try {
    await git.push(['-u', 'origin', branchName]);
    logger.success(`Pushed ${branchName} to origin`);
    return true;
  } catch (error) {
    throw new GitError(`Failed to push branch ${branchName}: ${error.message}`);
  }
}

module.exports = {
  buildReleaseBranchName,
  releaseBranchFor,
  assertStagingBranchExists,
  discardReleaseBranch,
  createReleaseBranch,
  checkoutBranch,
  getLatestCommitHash,
  pushBranch
};
