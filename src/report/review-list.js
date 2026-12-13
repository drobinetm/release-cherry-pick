'use strict';

// The "To review" list of every result in the release summary: the files and branches a person should look at for possible
// inconsistencies or errors, with the reason for each. It is built from what the run knows (files the AI or the agent wrote or
// settled, what the arbiter did and did not confirm, commits skipped as already applied, differences from the source branch,
// pending conflicts, the branches the release is stacked on). It never names the model or the agent.

const MAX_REASON = 220;
const cut = (text) => (String(text).length > MAX_REASON ? `${String(text).slice(0, MAX_REASON - 3)}...` : String(text));

const BAD_ARBITER = ['develop-lacks-ours', 'develop-lacks-theirs'];
const GOOD_ARBITER = ['develop-has-both', 'develop-consistent'];

function describeStatuses(statuses) {
  return Object.entries(statuses).map(([status, count]) => `${status.replace(/^develop-/, '')} x${count}`).join(', ');
}

// Reasons a file written or settled by the resolver deserves a second look
function reasonsFor(file) {
  const report = file.report || {};
  const reasons = [];
  if (file.action === 'already_applied') {
    reasons.push('kept as the release has it: the commit\'s changes were judged already present, check nothing was lost');
  } else if (file.action === 'kept_ours') {
    reasons.push('lock/generated file kept as the release has it: regenerate it if the commit needed changes');
  } else {
    reasons.push(`conflict ${file.action === 'drop' ? 'resolved by dropping the file' : 'resolved by the AI'}`);
    if (file.decisive) reasons.push('decided on delegation, not asked');
    if (report.confidence && report.confidence !== 'high') reasons.push(`confidence ${report.confidence}`);
    const assumptions = report.assumptions || [];
    if (assumptions.length > 0) reasons.push(`assumption: ${cut(assumptions[0].what || assumptions[0])}${assumptions.length > 1 ? ` (+${assumptions.length - 1} more)` : ''}`);
    for (const item of report.verify || []) reasons.push(`verify: ${cut(item)}`);
    if (report.ignoredFromTheirs && String(report.ignoredFromTheirs).toLowerCase() !== 'none') reasons.push(`left out from the branch: ${cut(report.ignoredFromTheirs)}`);
  }
  if (file.arbiter && file.arbiter.statuses) {
    const statuses = Object.keys(file.arbiter.statuses);
    if (statuses.some(status => BAD_ARBITER.includes(status))) reasons.push(`the arbiter disagrees with one side (${describeStatuses(file.arbiter.statuses)})`);
    else if (!statuses.some(status => GOOD_ARBITER.includes(status))) reasons.push(`the arbiter gave no evidence (${describeStatuses(file.arbiter.statuses)})`);
  }
  return reasons;
}

// extra: what release.js added with ReleaseStatus.addReview: { files: [{ path, reason }], branches: [{ branch, why }], commits: [{ hash, message, why }] }
function buildReviewList({ branch = null, status = null, dependsOn = [], aiResolved = [], conflicts = [], extra = {} } = {}) {
  const files = new Map();
  const add = (path, reason) => {
    if (!path) return;
    if (!files.has(path)) files.set(path, []);
    if (!files.get(path).includes(reason)) files.get(path).push(reason);
  };

  for (const entry of aiResolved) {
    for (const file of entry.files || []) {
      for (const reason of reasonsFor(file)) add(file.path, reason);
    }
  }
  for (const path of conflicts) add(path, 'pending conflict: it needs manual resolution');
  for (const item of extra.files || []) add(item.path, item.reason);

  const branches = [];
  const addBranch = (name, why) => {
    if (name && !branches.some(item => item.branch === name)) branches.push({ branch: name, why });
  };
  if (branch && status !== 'NO PROCEDE' && status !== 'SKIPPED') {
    addBranch(branch, status === 'BLOCKED' ? 'the release branch it would have been (nothing was kept)' : 'the release branch: review its diff against the source branch');
  }
  for (const dep of dependsOn) addBranch(dep.branch, `stacked base${dep.taskId ? ` (${dep.taskId})` : ''}: this release depends on it, review and merge it first; its changes are not in this diff`);
  for (const item of extra.branches || []) addBranch(item.branch, item.why);

  return {
    branches,
    files: [...files].map(([path, reasons]) => ({ path, reasons })),
    commits: (extra.commits || []).map(item => ({ hash: item.hash, message: item.message, why: item.why }))
  };
}

// Console lines of one result (each already indented by two spaces)
function formatReviewLines(review) {
  const lines = [];
  const empty = review.files.length === 0 && review.commits.length === 0;
  lines.push(empty ? '  To review: no file was flagged by the tool; compare the branch with its source anyway' : '  To review:');
  for (const item of review.branches) lines.push(`    branch ${item.branch} — ${item.why}`);
  for (const file of review.files) lines.push(`    file ${file.path} — ${file.reasons.join('; ')}`);
  for (const commit of review.commits) lines.push(`    commit ${commit.hash.slice(0, 8)} ${commit.message} — ${commit.why}`);
  return lines;
}

module.exports = { buildReviewList, formatReviewLines, reasonsFor };
