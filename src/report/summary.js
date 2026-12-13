'use strict';

const fs = require('fs');
const logger = require('../utils/logger');
const { listAiFiles, buildAiReportSection, buildAiDecidedSection } = require('./ai-report');

function generateSummary(releaseStatus, outputPath = null) {
  const summary = releaseStatus.getSummary();

  const summaryContent = {
    timestamp: new Date().toISOString(),
    summary: {
      total: summary.total,
      procede: summary.procede,
      noProcede: summary.noProcede,
      conflict: summary.conflict,
      skipped: summary.skipped,
      blocked: summary.blocked,
      aiResolved: summary.aiResolved
    },
    results: summary.results.map(r => ({
      taskId: r.taskId,
      branch: r.branch,
      status: r.status,
      mrLink: r.mrLink,
      conflicts: r.conflicts,
      reason: r.reason,
      dependsOn: r.dependsOn,
      needsHuman: r.needsHuman,
      questions: r.questions,
      aiResolved: r.aiResolved,
      notes: r.notes,
      review: r.review
    }))
  };

  if (outputPath) {
    saveSummaryToFile(summaryContent, outputPath);
  }

  return summaryContent;
}

function saveSummaryToFile(summary, outputPath) {
  const content = JSON.stringify(summary, null, 2);
  fs.writeFileSync(outputPath, content, 'utf8');
  logger.info(`Summary saved to: ${outputPath}`);
}

function generateMarkdownSummary(releaseStatus) {
  const summary = releaseStatus.getSummary();

  let markdown = `# Release Summary\n\n`;
  markdown += `**Date:** ${new Date().toLocaleString('es-ES')}\n\n`;
  markdown += `## Statistics\n\n`;
  markdown += `| Metric | Value |\n`;
  markdown += `|--------|-------|\n`;
  markdown += `| Total | ${summary.total} |\n`;
  markdown += `| PROCEDE | ${summary.procede} |\n`;
  markdown += `| NO PROCEDE | ${summary.noProcede} |\n`;
  markdown += `| CONFLICT | ${summary.conflict} |\n`;
  markdown += `| SKIPPED | ${summary.skipped} |\n`;
  markdown += `| BLOCKED | ${summary.blocked} |\n`;
  markdown += `| RESOLVED-BY-AI | ${summary.aiResolved} |\n\n`;

  markdown += `## Results\n\n`;

  for (const result of summary.results) {
    const statusIcon = { PROCEDE: '✅', 'RESOLVED-BY-AI': '🤖', CONFLICT: '⚠️', SKIPPED: 'ℹ️', BLOCKED: '⛔' }[result.status] || '❌';
    markdown += `### ${statusIcon} ${result.taskId}\n\n`;
    markdown += `- **Branch:** ${result.branch}\n`;
    markdown += `- **Status:** ${result.status === 'CONFLICT' && result.partial ? `PARTIAL (${result.partial.applied} applied${result.partial.byAi ? `, ${result.partial.byAi} by the AI` : ''}, ${result.partial.pending} pending)` : result.status === 'CONFLICT' && result.needsHuman ? 'CONFLICT (needs human)' : (result.status === 'RESOLVED-BY-AI' && (result.aiResolved || []).some(entry => entry.files.some(file => file.decisive)) ? 'RESOLVED-BY-AI (decided)' : result.status)}\n`;

    if (result.mrLink) {
      markdown += `- **MR:** [View MR](${result.mrLink})\n`;
    }

    for (const dep of result.dependsOn || []) {
      const label = result.status === 'BLOCKED' ? 'Blocked by' : 'Stacked on';
      const link = dep.mrLink ? `[MR](${dep.mrLink})` : (dep.branch ? `\`${dep.branch}\`` : '');
      markdown += `- **${label}:** ${dep.taskId}${link ? ` — ${link}` : ''}${dep.status ? ` (${dep.status})` : ''}\n`;
    }

    if (result.status === 'CONFLICT') {
      markdown += `- **Needs manual resolution by the user.**\n`;
      markdown += `- **Conflicting files:** ${result.conflicts.join(', ')}\n`;
      if (result.reason) {
        markdown += `- **AI:** ${result.reason}\n`;
      }
      for (const question of result.questions || []) {
        markdown += `- **Question for you:** ${question}\n`;
      }
    } else if (result.status === 'SKIPPED') {
      markdown += `- **${result.reason || 'Nothing to release — no action needed.'}**\n`;
    } else if ((result.status === 'NO PROCEDE' || result.status === 'BLOCKED') && result.reason) {
      markdown += `- **Reason:** ${result.reason}\n`;
    }

    const aiFiles = listAiFiles(result.aiResolved);
    if (aiFiles.length > 0) {
      markdown += `- **Files written by the AI (review them):** ${aiFiles.join(', ')}\n`;
    }

    for (const note of result.notes || []) {
      markdown += `- ⚠️ ${note}\n`;
    }

    // The files and branches to look at for possible inconsistencies or errors (always listed)
    if (result.review) {
      const review = result.review;
      const flagged = review.files.length + review.commits.length > 0;
      markdown += `- **To review${flagged ? ':' : ' — no file was flagged by the tool; compare the branch with its source anyway:'}**\n`;
      for (const item of review.branches) markdown += `  - branch \`${item.branch}\` — ${item.why}\n`;
      for (const file of review.files) markdown += `  - file \`${file.path}\` — ${file.reasons.join('; ')}\n`;
      for (const commit of review.commits) markdown += `  - commit \`${commit.hash.slice(0, 8)}\` ${commit.message} — ${commit.why}\n`;
    }

    markdown += `\n`;
    const aiSection = buildAiReportSection(result.aiResolved, '####');
    if (aiSection) {
      markdown += `${aiSection}\n`;
    }
    const decidedSection = buildAiDecidedSection(result.aiResolved, '####');
    if (decidedSection) {
      markdown += `${decidedSection}\n`;
    }
  }

  return markdown;
}

module.exports = {
  generateSummary,
  generateMarkdownSummary,
  saveSummaryToFile
};
