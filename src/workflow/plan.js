'use strict';

const { readBlob } = require('../git/conflict-context');
const { applyHunk } = require('../git/hunks');
const { merge3 } = require('../git/snapshot');
const { computeOwnership } = require('../git/ownership');
const { analyzePrerequisites, describePrerequisites } = require('../git/prerequisites');
const { filterNeedsNotOnBase } = require('../git/base-needs');
const { enrichPrerequisites } = require('../git/dependency-state');
const { analyzeInterleaving, describeInterleaving } = require('../git/interleaving');
const { PLAN_SCHEMA_ID } = require('../ai/host-schemas');

// --plan: everything that can be known WITHOUT creating anything (no branch, no commit, no file written): the commits chosen, the
// file ownership (or the closure), the files that are expected to conflict, the questions the real run would ask with their
// defaults and an answers template. Parity and schema checks need the release branch, so they are reported as "after apply".

const LIST_LIMIT = 300;
const cut = (items) => ({ total: items.length, items: items.slice(0, LIST_LIMIT), truncated: items.length > LIST_LIMIT });

// Which files the real run would hand to the AI (or a person): changed on both sides, hunks that do not apply, add/add.
// Read-only: it merges strings and never touches the working tree.
async function predictConflicts({ git, cwd, sourceRef, stagingBranch, ownership }) {
  const baseRef = `origin/${stagingBranch}`;
  const mergeBase = (await git.raw(['merge-base', sourceRef, baseRef])).trim();
  const found = [];
  const targets = [
    ...[...ownership.owned.keys()].map(file => ({ file, kind: 'owned' })),
    ...[...ownership.shared].map(([file, item]) => ({ file, kind: 'shared', hunks: item.hunks }))
  ].sort((a, b) => a.file.localeCompare(b.file));

  for (const target of targets) {
    const { file, kind } = target;
    const base = await readBlob(git, mergeBase, file);
    const release = await readBlob(git, baseRef, file);
    if (kind === 'shared' && base === null && release !== null && ownership.addAdd && ownership.addAdd.has(file)) {
      const tip = await readBlob(git, sourceRef, file);
      if (tip !== null && tip !== release) found.push({ file, kind: 'add/add', why: 'both sides introduced the file independently: a 2-way merge is needed' });
      continue;
    }
    let synthetic;
    if (kind === 'owned') {
      synthetic = await ownership.stateContent(file);
    } else {
      synthetic = base;
      const unapplied = [];
      const ordered = [...target.hunks].sort((a, b) => (ownership.order.get(a.commit) ?? 0) - (ownership.order.get(b.commit) ?? 0));
      for (const entry of ordered) {
        const step = applyHunk(synthetic === null ? '' : synthetic, entry.hunk);
        if (step.applied) synthetic = step.content;
        else unapplied.push(entry.commit.slice(0, 9));
      }
      if (unapplied.length > 0) {
        found.push({ file, kind: 'shared', why: `${unapplied.length} hunk(s) from intermediate commits do not apply onto the branch point (the AI gets the raw diffs and the tip version)` });
        continue;
      }
    }
    if (synthetic === null || (typeof synthetic === 'string' && synthetic.includes('\0'))) {
      if (release !== null && release !== base) found.push({ file, kind, why: 'binary or deleted on one side while the release branch changed it' });
      continue;
    }
    if (merge3(cwd, release, base, synthetic).conflict) found.push({ file, kind, why: 'changed on both sides: it will be merged by the AI or a person' });
  }
  return found;
}

function summarizeOwnership(ownership) {
  const leftByReason = {};
  for (const item of ownership.leftOut) {
    const key = item.reason.replace(/\(.*\)/, '').trim();
    leftByReason[key] = (leftByReason[key] || 0) + 1;
  }
  return {
    owned: cut([...ownership.owned].map(([file, item]) => ({ file, reason: item.reason }))),
    shared: cut([...ownership.shared].map(([file, item]) => ({ file, hunks: item.hunks.length, commits: [...new Set(item.hunks.map(entry => entry.commit.slice(0, 9)))] }))),
    addAdd: [...(ownership.addAdd || [])],
    leftOut: { total: ownership.leftOut.length, byReason: leftByReason },
    unresolved: ownership.unresolved.map(item => `${item.kind} ${item.name} (needed by ${item.file})`),
    warnings: ownership.warnings.map(item => `${item.file}: ${item.commit.slice(0, 9)} ${item.reason}`)
  };
}

// Code the task references that only other, unreleased work adds: the dependency verdict (is it on staging, does it have an MR) and
// the order to release things. A task with such a prerequisite is "blocked-dependency", never "ready". Needs nothing provides at all
// (third-party classes, for instance) are not a dependency: only what an unreleased commit of the source history adds counts.
async function attachPrerequisites(plan, { git, sourceRef, stagingBranch, taskId, needs, config, lookupMrs, requireIntroducer = false }) {
  const analysis = await analyzePrerequisites({ git, sourceRef, stagingBranch, taskId, needs, releasePrefix: (config && config.git && config.git.branchPrefix && config.git.branchPrefix.release) || 'release/' });
  if (!analysis) return;
  if (requireIntroducer && !analysis.needs.some(item => item.introducedBy)) return;
  const enriched = await enrichPrerequisites({ git, analysis, taskId, stagingBranch, developBranch: (config && config.release && config.release.arbiterBranch) || 'develop', lookupMrs });
  plan.prerequisites = { ...enriched, summary: [describePrerequisites(analysis, taskId), enriched.proposal.summary].filter(Boolean).join('\n') };
  plan.status = 'blocked-dependency';
  plan.reason = enriched.proposal.summary;
}

// One task of the plan. `commits`: the chosen commits ([{ hash, message|subject }]); `closure`: by-commits closure or null
// `base`: the release branch this one is stacked on (--base), or null: what it carries is not missing
// `lookupMrs(branch)`: the merge requests of a source branch (see gitlab/client.js), or null when there is no way to ask.
async function buildTaskPlan({ git, cwd, branchInfo, commits, closure, strategy, stagingBranch, existing, expectedBranch, config, base = null, lookupMrs = null, commitContext = null, commitHooks = null }) {
  const taskId = branchInfo.taskId;
  const sourceRef = branchInfo.sourceRef || `origin/${branchInfo.branchName}`;
  const plan = {
    task: taskId,
    sourceBranch: branchInfo.branchName,
    sourceRef,
    releaseBranch: expectedBranch,
    baseBranch: `origin/${base || stagingBranch}`,
    status: 'ready',
    existingRelease: existing && existing.action !== 'none' ? { action: existing.action, reason: existing.reason || null, base: existing.base || null } : null,
    commits: (commits || []).map(commit => ({ hash: commit.hash, subject: commit.message || commit.subject || '' })),
    strategy,
    ownership: null,
    prerequisites: null,
    closure: null,
    expectedConflicts: [],
    warnings: [],
    checks: { parity: 'after-apply', schema: 'after-apply' }
  };
  if (!commits || commits.length === 0) {
    plan.status = 'no-commits';
    return plan;
  }
  // What the commits of this task will carry: shown here so nothing is applied silently
  if (commitContext && (commitContext.trailers.length > 0 || Object.keys(commitContext.env).length > 0)) {
    plan.commitContext = { trailers: commitContext.trailers.map(item => `${item.name}: ${item.value}`), env: Object.keys(commitContext.env).map(name => `${name}=${commitContext.env[name]}`) };
    for (const name of Object.keys(commitContext.env)) plan.warnings.push(`its commits will run their hooks with ${name}=${commitContext.env[name]} (--commit-env): the checks that variable skips will not run`);
  }
  if (commitHooks && commitHooks.requireTests && !(commitContext && commitContext.trailers.some(item => /^no-tests$/i.test(item.name)))) {
    plan.warnings.push(`the repository has a commit-msg hook that asks for a "No-tests: <reason>" line (${commitHooks.files.join(', ')}): a commit that changes code without a test is rejected and the run stops; pass --commit-trailer "${taskId}:No-tests=<reason>" if the team agrees`);
  }
  // The order of the tagged commits of the source branch: a branch built on, or woven with, another task's commits
  const timeline = await analyzeInterleaving({ git, sourceRef, stagingBranch, taskId });
  if (timeline.order.length > 0) plan.timeline = { order: timeline.order, entangled: timeline.entangled, untagged: timeline.untagged };
  plan.warnings.push(...describeInterleaving(timeline, taskId));
  if (strategy === 'files') {
    const ownership = await computeOwnership({ git, sourceRef, stagingBranch, taskId, seeds: commits.map(commit => ({ hash: commit.hash, message: commit.message || commit.subject })) });
    plan.ownership = summarizeOwnership(ownership);
    ownership.needs = await filterNeedsNotOnBase({ git, base, needs: ownership.needs });
    await attachPrerequisites(plan, { git, sourceRef, stagingBranch, taskId, needs: ownership.needs, config, lookupMrs });
    plan.expectedConflicts = await predictConflicts({ git, cwd, sourceRef, stagingBranch, ownership });
  } else if (closure) {
    const counts = {};
    for (const entry of closure.entries || []) counts[entry.reason] = (counts[entry.reason] || 0) + 1;
    // what the selected files reference and nothing on the base, in the selection or in the range provides
    const needs = filterNeedsNotOnBase({ git, base, needs: (closure.unresolved || []).map(item => ({ kind: item.kind, name: item.name, file: item.file, expected: item.expected })) });
    await attachPrerequisites(plan, { git, sourceRef, stagingBranch, taskId, needs: await needs, config, lookupMrs, requireIntroducer: true });
    plan.closure = { selected: (closure.entries || []).length, byReason: counts, alreadyOnBase: (closure.alreadyOnBase || []).length, hubs: (closure.hubs || []).slice(0, 10).map(hub => ({ file: hub.file, commits: hub.commits })) };
  }
  if (config && config.release && Array.isArray(config.release.verifyCommands) && config.release.verifyCommands.length > 0) plan.checks.verifyCommands = config.release.verifyCommands;
  return plan;
}

// Questions the real run asks after the branch exists (so --plan cannot reach them): shown with their defaults
function plannedQuestions(tasks, { strategy, hostOrAi }) {
  const questions = [];
  for (const task of tasks) {
    if (task.status !== 'ready' && task.status !== 'blocked-dependency') continue;
    if (task.prerequisites) questions.push({ name: 'prerequisites', task: task.task, type: 'list', message: `${task.task} needs code that only other work adds: stop and release the prerequisite first, take the providing files along, or continue incomplete`, default: 'stop', choices: ['stop', 'include', 'ignore'].map(value => ({ value, label: value })), key: `prerequisites@${task.task}` });
    if (strategy === 'files' && task.ownership) questions.push({ name: 'acceptOwnership', task: task.task, type: 'confirm', message: `Release these ${task.ownership.owned.total} owned and ${task.ownership.shared.total} shared file(s) of ${task.task}?`, default: true, choices: [], key: `acceptOwnership@${task.task}` });
    if (task.expectedConflicts.length > 0 && hostOrAi) {
      questions.push({ name: 'aiDecisionAll', task: task.task, type: 'list', message: `${task.expectedConflicts.length} file(s) are expected to need a decision the AI may not take on its own (only asked if it answers needs_human)`, default: 'decide', choices: ['decide', 'each', 'answer', 'leave', 'abort'].map(value => ({ value, label: value })), key: 'aiDecisionAll' });
      questions.push({ name: 'acceptAiDecisions', task: task.task, type: 'confirm', message: 'Keep the decisions the AI took on its own? (only asked if some were decisive)', default: false, choices: [], key: 'acceptAiDecisions' });
      questions.push({ name: 'keepOnConflict', task: task.task, type: 'confirm', message: 'Keep the local release branch with the files already resolved? (only asked if some files stay pending)', default: true, choices: [], key: 'keepOnConflict' });
    }
  }
  questions.push({ name: 'saveReport', task: null, type: 'confirm', message: 'Save release-summary.md?', default: false, choices: [], key: 'saveReport' });
  questions.push({ name: 'generateDocs', task: null, type: 'confirm', message: 'Generate or modify AGENTS.md and RPD.md?', default: false, choices: [], key: 'generateDocs' });
  return questions;
}

// { "<key>": default } for every question, to edit and pass back with --answers
function answersTemplate(questions) {
  const template = {};
  for (const question of questions) if (!(question.key in template)) template[question.key] = question.default;
  return template;
}

function formatPlan(plan) {
  const lines = [`Release plan (nothing was created): ${plan.tasks.length} task(s), strategy ${plan.strategy}, AI ${plan.ai.mode}`];
  for (const check of plan.baseChecks || []) {
    lines.push(check.status === 'failed' ? `BASE CHECK FAILED: ${check.name} already fails on the base, before any change (commits that run it through a hook will fail whatever they change): ${String(check.detail).split('\n').slice(-3).join(' | ')}` : `base check ${check.name}: ${check.status}${check.detail ? ` (${check.detail})` : ''}`);
  }
  for (const task of plan.tasks) {
    lines.push('', `${task.task}: ${task.status}${task.reason ? ` — ${task.reason}` : ''}`);
    if (task.status === 'no-branch') continue;
    lines.push(`  source ${task.sourceRef} -> release ${task.releaseBranch} (base ${task.baseBranch})`);
    if (task.existingRelease) lines.push(`  existing release: ${task.existingRelease.action}${task.existingRelease.reason ? ` — ${task.existingRelease.reason}` : ''}`);
    lines.push(`  ${task.commits.length} commit(s) chosen`);
    if (task.ownership) {
      lines.push(`  ownership: ${task.ownership.owned.total} owned, ${task.ownership.shared.total} shared (only the task's hunks), ${task.ownership.leftOut.total} left out`);
      if (task.ownership.addAdd.length > 0) lines.push(`  add/add (introduced on both sides): ${task.ownership.addAdd.join(', ')}`);
      for (const item of task.ownership.unresolved) lines.push(`  unresolved: ${item}`);
    }
    if (task.prerequisites) {
      lines.push('  PREREQUISITES MISSING:');
      for (const line of task.prerequisites.summary.split('\n')) lines.push(`    ${line}`);
      for (const item of task.prerequisites.dependencies || []) {
        const mr = item.mr ? `MR !${item.mr.iid} ${item.mr.state}${item.mr.targetBranch ? ` -> ${item.mr.targetBranch}` : ''}` : (item.mrChecked ? 'no MR' : 'MR unknown');
        lines.push(`    ${item.branch}: ${item.inStaging ? 'on staging' : 'NOT on staging'}${item.mergedInDevelopOnly ? ' (merged in develop only)' : ''}, ${mr}`);
      }
      for (const step of (task.prerequisites.proposal && task.prerequisites.proposal.steps) || []) lines.push(`    ${step.order}. ${step.action}`);
    }
    for (const warning of task.warnings || []) lines.push(`  WARNING: ${warning}`);
    if (task.timeline && task.timeline.order.length > 1) lines.push(`  commit order on the source branch (oldest first): ${task.timeline.order.map(item => `${item.task} x${item.commits}`).join(' -> ')}`);
    if (task.closure) lines.push(`  closure: ${task.closure.selected} commit(s) ${JSON.stringify(task.closure.byReason)}`);
    if (task.expectedConflicts.length > 0) {
      lines.push(`  expected to conflict (${task.expectedConflicts.length}):`);
      for (const item of task.expectedConflicts.slice(0, 20)) lines.push(`    ${item.file} — ${item.why}`);
    }
  }
  lines.push('', `Questions the real run asks (answer them with --answers; defaults shown in the plan JSON): ${plan.questions.map(question => question.key).join(', ')}`);
  return lines.join('\n');
}

module.exports = { PLAN_SCHEMA_ID, predictConflicts, summarizeOwnership, buildTaskPlan, plannedQuestions, answersTemplate, formatPlan };
