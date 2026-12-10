'use strict';

const fs = require('fs');
const path = require('path');
const logger = require('../utils/logger');
const { wrapManaged, upsertManagedBlock } = require('./managed-block');

const TITLE = '# RPD - Release Process Document';

// Creates RPD.md, or — if it already exists — replaces only the tool-managed block of it with this
// run's data, keeping the rest of the file. The caller has already asked the user (see docs-flow.js).
async function generateRpdMd(projectPath, releaseStatus) {
  const outputPath = path.join(projectPath, 'RPD.md');
  const body = generateRpdBody(releaseStatus);

  if (fs.existsSync(outputPath)) {
    fs.writeFileSync(outputPath, upsertManagedBlock(fs.readFileSync(outputPath, 'utf8'), body), 'utf8');
    logger.success('RPD.md updated successfully');
    return 'updated';
  }

  fs.writeFileSync(outputPath, `${TITLE}\n\n${wrapManaged(body)}\n`, 'utf8');
  logger.success('RPD.md generated successfully');
  return 'generated';
}

function generateRpdContent(releaseStatus) {
  return `${TITLE}\n\n${generateRpdBody(releaseStatus)}`;
}

function generateRpdBody(releaseStatus) {
  const summary = releaseStatus.getSummary();

  let content = '';
  content += `**Date:** ${new Date().toLocaleString('es-ES')}\n\n`;

  content += `## Summary\n\n`;
  content += `| Metric | Value |\n`;
  content += `|--------|-------|\n`;
  content += `| Total Branches | ${summary.total} |\n`;
  content += `| Successful (PROCEDE) | ${summary.procede} |\n`;
  content += `| Failed (NO PROCEDE) | ${summary.noProcede} |\n`;
  if (summary.aiResolved > 0) {
    content += `| Resolved by AI (Draft MRs) | ${summary.aiResolved} |\n`;
  }
  if (summary.blocked > 0) {
    content += `| Blocked by dependencies | ${summary.blocked} |\n`;
  }
  content += `\n`;

  content += `## Release Details\n\n`;

  for (const result of summary.results) {
    content += `### ${result.taskId}\n\n`;
    content += `- **Branch:** \`${result.branch}\`\n`;
    content += `- **Status:** ${result.status}\n`;
    content += `- **Timestamp:** ${result.timestamp}\n`;

    if (result.mrLink) {
      content += `- **MR:** [View Merge Request](${result.mrLink})\n`;
    }

    if (result.conflicts.length > 0) {
      content += `- **Conflicting Files:**\n`;
      for (const file of result.conflicts) {
        content += `  - \`${file}\`\n`;
      }
    }

    content += `\n`;
  }

  content += `## Process Steps\n\n`;
  content += `1. Branch selection (manual or from file)\n`;
  content += `2. Release branch creation from staging\n`;
  content += `3. Cherry-pick commits from source branches\n`;
  content += `4. Conflict detection and resolution\n`;
  content += `5. GitLab MR creation\n`;
  content += `6. Summary generation\n\n`;

  content += `## Notes\n\n`;
  content += `- All PROCEDE branches have been merged to staging\n`;
  content += `- NO PROCEDE branches require manual conflict resolution\n`;
  content += `- Review MRs before final merge\n`;

  return content;
}

module.exports = {
  generateRpdMd,
  generateRpdContent,
  generateRpdBody
};
