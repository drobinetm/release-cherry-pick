'use strict';

const { words } = require('../gitlab/mr-text');

const AI_LABEL = 'ai-resolved';
const AI_DECIDED_LABEL = 'ai-decided';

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

// "Conflict resolution" section for the MR description and release-summary.md: per commit and file, what was decided and why, so a
// reviewer knows where to look. It never names the model, the agent or the provider. `heading` is the markdown heading level.
function buildAiReportSection(aiResolved = [], heading = '###', language = 'en') {
  if (!touchedByAi(aiResolved) && listKeptOursFiles(aiResolved).length === 0) {
    return '';
  }

  const w = words(language);
  const lines = [`${heading} ${w.conflicts}`, '', w.conflictsIntro, ''];
  for (const entry of aiResolved) {
    lines.push(`- Commit \`${entry.commit.slice(0, 9)}\` ${entry.message}`);
    for (const file of entry.files) {
      if (file.action === 'kept_ours') {
        lines.push(`  - \`${file.path}\`: ${w.lockKept}`);
        continue;
      }
      if (file.action === 'already_applied') continue;
      const report = file.report || {};
      lines.push(`  - \`${file.path}\` (${file.action === 'drop' ? w.dropped : w.written}, ${w.confidence}: ${report.confidence || 'n/a'})`);
      for (const hunk of report.hunks || []) {
        lines.push(`    - hunk ${hunk.index}: ${hunk.decision}${hunk.reason ? ` — ${hunk.reason}` : ''}`);
      }
      for (const item of report.evidence || []) lines.push(`    - ${w.evidence}: ${item.tool} ${item.args} — ${item.finding}`);
      if (report.keptFromOurs) lines.push(`    - ${w.keptStaging}: ${report.keptFromOurs}`);
      if (report.carriedFromCommit) lines.push(`    - ${w.carried}: ${report.carriedFromCommit}`);
      if (report.ignoredFromTheirs && report.ignoredFromTheirs.toLowerCase() !== 'none') lines.push(`    - ${w.ignored}: ${report.ignoredFromTheirs}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

// Files the model decided on its own after a person delegated the decision (--ai-decide / "resolve it yourself")
const decidedFiles = (aiResolved = []) => aiResolved.flatMap(entry => entry.files.filter(file => file.decisive && isAiFile(file)));
const hasDecided = (aiResolved = []) => decidedFiles(aiResolved).length > 0;

// "Decisions to review" section: per file, the confidence, the judgement calls (assumptions) and what a reviewer must verify
function buildAiDecidedSection(aiResolved = [], heading = '###', language = 'en') {
  const files = decidedFiles(aiResolved);
  if (files.length === 0) return '';
  const w = words(language);
  const lines = [`${heading} ${w.decided}`, '', w.decidedIntro, ''];
  for (const file of files) {
    const report = file.report || {};
    lines.push(`- \`${file.path}\` (${w.confidence}: ${report.confidence || 'n/a'})`);
    for (const item of report.assumptions || []) lines.push(`  - ${w.assumption}: ${item.what} — ${item.why} (${w.risk}: ${item.risk})`);
    for (const item of report.verify || []) lines.push(`  - ${w.verify}: ${item}`);
    for (const item of report.evidence || []) lines.push(`  - ${w.evidence}: ${item.tool} ${item.args} — ${item.finding}`);
  }
  return `${lines.join('\n')}\n`;
}

module.exports = { AI_LABEL, AI_DECIDED_LABEL, hasDecided, buildAiDecidedSection, touchedByAi, listAiFiles, listKeptOursFiles, buildAiReportSection };
