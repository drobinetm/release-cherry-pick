'use strict';

const AI_LABEL = 'ai-resolved';

// Files the AI actually changed (written or dropped); lock files kept as OURS are not its work
const isAiFile = (file) => file.action === 'write' || file.action === 'drop';

function touchedByAi(aiResolved = []) {
  return aiResolved.some(entry => entry.files.some(isAiFile));
}

function listAiFiles(aiResolved = []) {
  return [...new Set(aiResolved.flatMap(entry => entry.files.filter(isAiFile).map(file => file.path)))];
}

function listKeptOursFiles(aiResolved = []) {
  return [...new Set(aiResolved.flatMap(entry => entry.files.filter(file => file.action === 'kept_ours').map(file => file.path)))];
}

// "AI conflict resolution" section for the MR description and release-summary.md: per commit and
// file, what the model decided and why (its own words, as data), so a reviewer knows where to look.
// `heading` is the markdown heading level used for the section title.
function buildAiReportSection(aiResolved = [], heading = '###') {
  if (!touchedByAi(aiResolved) && listKeptOursFiles(aiResolved).length === 0) {
    return '';
  }

  const lines = [`${heading} AI conflict resolution`, '', 'Conflicts in this release were resolved by an AI model and must be reviewed by a person.', ''];
  for (const entry of aiResolved) {
    lines.push(`- Commit \`${entry.commit.slice(0, 9)}\` ${entry.message}`);
    for (const file of entry.files) {
      if (file.action === 'kept_ours') {
        lines.push(`  - \`${file.path}\`: lock/generated file, the release branch's version was kept (regenerate it if needed)`);
        continue;
      }
      const report = file.report || {};
      lines.push(`  - \`${file.path}\` (${file.action === 'drop' ? 'dropped' : 'written'}, confidence: ${report.confidence || 'n/a'})`);
      for (const hunk of report.hunks || []) {
        lines.push(`    - hunk ${hunk.index}: ${hunk.decision}${hunk.reason ? ` — ${hunk.reason}` : ''}`);
      }
      if (report.keptFromOurs) lines.push(`    - kept from the release branch: ${report.keptFromOurs}`);
      if (report.carriedFromCommit) lines.push(`    - carried from the commit: ${report.carriedFromCommit}`);
      if (report.ignoredFromTheirs && report.ignoredFromTheirs.toLowerCase() !== 'none') lines.push(`    - ignored from the commit's version: ${report.ignoredFromTheirs}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

module.exports = { AI_LABEL, touchedByAi, listAiFiles, listKeptOursFiles, buildAiReportSection };
