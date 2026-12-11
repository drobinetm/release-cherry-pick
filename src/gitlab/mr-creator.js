'use strict';

const logger = require('../utils/logger');
const { GitLabError } = require('../utils/errors');
const gitlab = require('./client');
const { generateMRTitleAndDescription } = require('./ai-description');
const { AI_LABEL, AI_DECIDED_LABEL, touchedByAi, hasDecided, buildAiReportSection, buildAiDecidedSection } = require('../report/ai-report');

function buildFallbackTitle(config, taskId, description) {
  const format = (config.release && config.release.mrTitleFormat) || '[{taskId}] {description}';
  return format.replace('{taskId}', taskId).replace('{description}', description);
}

function buildFallbackDescription(taskId, description, commits) {
  let mrDescription = `## ${taskId}: ${description}\n\n### Commits incluidos:\n\n`;
  for (const commit of commits) {
    mrDescription += `- ${commit.hash}: ${commit.message}\n`;
  }
  return mrDescription;
}

// "Depends on" section appended to the MR description when the branch is stacked on the release
// branches of other tasks (their MRs must be merged first)
function buildDependenciesSection(dependencies = []) {
  if (dependencies.length === 0) return '';
  const lines = dependencies.map(dep => `- ${dep.taskId}: ${dep.mrLink || `branch \`${dep.branch}\` (no MR link)`}`);
  return `\n\n### Depends on\n\nThis MR is stacked on the following release(s); merge them first:\n\n${lines.join('\n')}\n`;
}

// Says that the final state of the files was applied instead of the commit series
function buildSnapshotSection(snapshot) {
  if (!snapshot) return '';
  return `\n\n### Snapshot strategy\n\nThe commits of this task could not be applied one by one, so the final state of ${snapshot.files} file(s) was applied as a 3-way merge against the base, keeping only the task's own hunks${snapshot.wiring.length ? ` (shared files merged by the AI: ${snapshot.wiring.map(file => `\`${file}\``).join(', ')})` : ''}. Review the diff against the source branch.\n`;
}

function buildOwnershipSection(report) {
  if (!report) return '';
  const lines = ['', '', '### File-ownership strategy', '', `This release carries the task's files, not its commit series: **${report.owned} owned file(s)** (the task's own code) and **${report.shared.length} shared file(s)** where only the task's hunks were applied.`];
  if (report.shared.length > 0) {
    lines.push('', 'Shared files (only the task\'s hunks):', ...report.shared.slice(0, 30).map(item => `- \`${item.file}\` — ${item.hunks} hunk(s) from ${item.commits.join(', ')}`));
  }
  const reasons = Object.entries(report.leftByReason || {});
  if (reasons.length > 0) lines.push('', `Left out (${report.leftOut} file(s) of the branch): ${reasons.map(([reason, count]) => `${count} ${reason}`).join('; ')}.`);
  if (report.wiring.length > 0) lines.push('', `Merged by the AI because both sides changed them: ${report.wiring.map(file => `\`${file}\``).join(', ')}.`);
  if ((report.addAdd || []).length > 0) lines.push('', `Introduced independently on both sides (add/add, merged 2-way): ${report.addAdd.map(file => `\`${file}\``).join(', ')}.`);
  if ((report.notApplicable || []).length > 0) lines.push('', 'Hunks not applicable:', ...report.notApplicable.map(item => `- ${item.commit.slice(0, 8)} \`${item.file}\` — ${item.reason}`));
  if (report.warnings.length > 0) lines.push('', 'Warnings:', ...report.warnings.map(item => `- ${item}`));
  if (report.unresolved.length > 0) lines.push('', 'References the tool could not find on the branch (check them):', ...report.unresolved.map(item => `- ${item}`));
  return `${lines.join('\n')}\n`;
}

async function createMR(config, { sourceBranch, targetBranch, taskId, description, commits = [], reviewers = [], members = null, dependencies = [], aiResolved = [], snapshot = null, ownership = null, aiNotice = '' }) {
  let title = buildFallbackTitle(config, taskId, description);
  let mrDescription = buildFallbackDescription(taskId, description, commits);

  const aiResult = await generateMRTitleAndDescription(config, taskId, description, commits);
  if (aiResult) {
    title = aiResult.title;
    mrDescription = aiResult.description;
  }
  mrDescription += buildDependenciesSection(dependencies);
  mrDescription += buildSnapshotSection(snapshot);
  mrDescription += buildOwnershipSection(ownership);

  // Conflicts settled by the AI: a person must review them before this can merge, so the MR is a
  // Draft, labelled, and says what the model decided file by file
  const aiTouched = touchedByAi(aiResolved);
  if (aiTouched) {
    title = `Draft: ${title.replace(/^\s*(draft:|\[draft\])\s*/i, '')}`;
  }
  mrDescription += aiResolved.length > 0 ? `\n\n${buildAiReportSection(aiResolved)}` : '';
  mrDescription += aiResolved.length > 0 && aiNotice ? `\n\n> **AI model notice:** ${aiNotice}\n` : '';
  mrDescription += hasDecided(aiResolved) ? `\n\n${buildAiDecidedSection(aiResolved)}` : '';

  try {
    const result = await gitlab.createMergeRequest(config, {
      sourceBranch,
      targetBranch,
      title,
      description: mrDescription,
      reviewers,
      assignees: config.release.defaultAssignees || [],
      labels: aiTouched ? [...new Set([...(config.release.defaultLabels || []), AI_LABEL, ...(hasDecided(aiResolved) ? [AI_DECIDED_LABEL] : [])])] : (config.release.defaultLabels || []),
      squash: config.release.mrSquash !== false,
      removeSourceBranch: config.release.mrRemoveSourceBranch !== false,
      members
    });

    logger.success(`MR created: ${result.url}`);
    return result;
  } catch (error) {
    throw new GitLabError(`Failed to create MR for ${taskId}: ${error.message}`);
  }
}

module.exports = {
  createMR,
  buildDependenciesSection,
  buildSnapshotSection,
  buildOwnershipSection,
  buildFallbackTitle,
  buildFallbackDescription
};
