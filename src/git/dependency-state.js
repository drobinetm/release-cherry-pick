'use strict';

// The state of each branch that a task is stacked on, from git and (when a lookup is given) GitLab, and the order in which to
// release things: the dependency first as its own release, then the task on top of it. Read-only; nothing is created.

const MAX_BRANCHES = 5;

async function isAncestor(git, ref, of) {
  // `merge-base --is-ancestor` answers through its exit code, which simple-git does not turn into a rejection when git writes
  // nothing to stderr: ref is an ancestor of `of` exactly when it holds no commit `of` lacks
  const out = await git.raw(['rev-list', '--count', ref, '--not', of]).catch(() => null);
  return out !== null && Number(String(out).trim()) === 0;
}

async function refExists(git, ref) {
  const out = await git.raw(['rev-parse', '--verify', `${ref}^{commit}`]).catch(() => '');
  return /^[0-9a-f]{40,64}$/.test(String(out).trim());
}

// `lookupMrs(branch)` resolves the merge requests whose SOURCE branch is `branch` ([{ iid, state, url, targetBranch }]) or rejects
// (no token, no network): then the state is "unknown", never a guess.
async function describeDependencyBranch({ git, branch, stagingBranch, developBranch = 'develop', lookupMrs }) {
  const ref = `origin/${branch}`;
  const tipKnown = await refExists(git, ref);
  const inStaging = tipKnown ? await isAncestor(git, ref, `origin/${stagingBranch}`) : false;
  const inDevelop = tipKnown && !inStaging && await refExists(git, `origin/${developBranch}`) ? await isAncestor(git, ref, `origin/${developBranch}`) : false;
  let mr = null;
  let mrChecked = false;
  if (!inStaging && lookupMrs) {
    try {
      const found = await lookupMrs(branch);
      mrChecked = true;
      // an open MR first, then the newest of the rest
      const sorted = [...found].sort((a, b) => (a.state === 'opened' ? -1 : 0) - (b.state === 'opened' ? -1 : 0) || b.iid - a.iid);
      mr = sorted[0] ? { iid: sorted[0].iid, state: sorted[0].state, url: sorted[0].url || null, targetBranch: sorted[0].targetBranch || null } : null;
    } catch {
      mrChecked = false;
    }
  }
  return { branch, inStaging, mergedInDevelopOnly: inDevelop, mr, mrChecked };
}

// What to do, in order, for a blocked task. `dependencies`: [{ branch, task, inStaging, mr, ... }] oldest first.
function buildProposal({ taskId, dependencies, releases, stagingBranch }) {
  const pending = dependencies.filter(item => !item.inStaging);
  if (pending.length === 0) return { steps: [], summary: `Everything ${taskId} needs is already on ${stagingBranch}.` };
  const steps = [];
  let previous = null;
  for (const item of pending) {
    const reuse = (releases || []).find(name => name.includes(item.task || '\u0000'));
    const mrOpen = item.mr && item.mr.state === 'opened';
    let action;
    if (mrOpen) action = `merge its open MR !${item.mr.iid}${item.mr.url ? ` (${item.mr.url})` : ''} into ${stagingBranch}`;
    else if (reuse) action = `use the existing release branch ${reuse} and open its MR`;
    else if (item.mr && item.mr.state === 'merged') action = `its MR !${item.mr.iid} was merged into ${item.mr.targetBranch || 'another branch'}, not into ${stagingBranch}: release it as its own release`;
    else action = `release it as its own release branch and MR: release-cherry-pick release -b ${item.branch}${previous ? ` --base ${previous}` : ''}`;
    steps.push({ order: steps.length + 1, branch: item.branch, task: item.task || null, action, mergedInDevelopOnly: item.mergedInDevelopOnly });
    previous = reuse || `release/${(item.task || item.branch.replace(/^[^/]+\//, ''))}`;
  }
  const last = steps[steps.length - 1];
  steps.push({ order: steps.length + 1, branch: null, task: taskId, action: `then release ${taskId} stacked on it: --base ${previous}` });
  const developNote = pending.some(item => item.mergedInDevelopOnly) ? ' Merged in develop is not released: it is not on ' + stagingBranch + '.' : '';
  return { steps, summary: `${taskId} is stacked on unreleased work: ${pending.map(item => item.branch).join(', ')}. Release ${last.branch} first, then ${taskId} on top of it.${developNote}` };
}

// analysis: result of analyzePrerequisites. Adds `dependencies` and `proposal` to it (a new object).
async function enrichPrerequisites({ git, analysis, taskId, stagingBranch, developBranch, lookupMrs }) {
  const names = [];
  const add = (name) => { if (name && !names.includes(name)) names.push(name); };
  for (const name of analysis.closest || []) add(name);
  for (const item of analysis.branches || []) add(item.branch);
  const dependencies = [];
  for (const branch of names.slice(0, MAX_BRANCHES)) {
    const info = (analysis.branches || []).find(item => item.branch === branch) || {};
    const state = await describeDependencyBranch({ git, branch, stagingBranch, developBranch, lookupMrs });
    const missing = (analysis.needs || []).filter(item => item.taskId && info.taskId && item.taskId === info.taskId).map(item => item.name);
    dependencies.push({ ...state, task: info.taskId || null, unreleased: info.unreleased || null, coversAll: Boolean(info.coversAll), missingSymbols: missing.length ? missing : (analysis.needs || []).slice(0, 10).map(item => item.name), existingRelease: (analysis.releases || []).concat(analysis.carriers || []).find(name => info.taskId && name.includes(info.taskId)) || null });
  }
  // only the foundation that covers everything (the closest ones) is proposed; the others stay as information
  const proposed = dependencies.filter(item => (analysis.closest || []).includes(item.branch)).slice(0, 1);
  const proposal = buildProposal({ taskId, dependencies: proposed.length ? proposed : dependencies.slice(0, 1), releases: analysis.releases, stagingBranch });
  return { ...analysis, dependencies, proposal };
}

module.exports = { describeDependencyBranch, buildProposal, enrichPrerequisites };
