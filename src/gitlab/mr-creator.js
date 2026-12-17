'use strict';

const fs = require('fs');
const logger = require('../utils/logger');
const { GitLabError, ConfigError } = require('../utils/errors');
const gitlab = require('./client');
const { generateMRTitleAndDescription } = require('./ai-description');
const { AI_LABEL, AI_DECIDED_LABEL, touchedByAi, hasDecided, buildAiReportSection, buildAiDecidedSection } = require('../report/ai-report');

const { words, normalizeLanguage, translateReason, buildSummarySection, buildResolvesSection } = require('./mr-text');

function buildFallbackTitle(config, taskId, description) {
  // A branch released without a task ID has no ID to show: the title is just its description
  if (!taskId) return description;
  const format = (config.release && config.release.mrTitleFormat) || '[{taskId}] {description}';
  return format.replace('{taskId}', taskId).replace('{description}', description);
}

// Without the AI text: the template's own summary and what the task resolves (commit subjects)
function buildFallbackDescription(taskId, description, commits, { language = 'en', taskBranch = '', releaseBranch = '', targetBranch = 'staging' } = {}) {
  return [buildSummarySection({ language, taskId, description, taskBranch, releaseBranch: releaseBranch || taskBranch, targetBranch }), buildResolvesSection({ language, commits })].filter(Boolean).join('\n\n') + '\n';
}

// "Depends on" section appended to the MR description when the branch is stacked on the release
// branches of other tasks (their MRs must be merged first)
function buildDependenciesSection(dependencies = [], language = 'en') {
  if (dependencies.length === 0) return '';
  const w = words(language);
  const lines = dependencies.map(dep => `- ${dep.taskId}: ${dep.mrLink || `branch \`${dep.branch}\` (${w.noLink})`}`);
  return `\n\n### ${w.dependsOn}\n\n${w.dependsIntro}\n\n${lines.join('\n')}\n\n${w.stackedNote}\n`;
}

// Says that the final state of the files was applied instead of the commit series
function buildSnapshotSection(snapshot, language = 'en') {
  if (!snapshot) return '';
  if (normalizeLanguage(language) === 'es') {
    return `\n\n### Estrategia de snapshot\n\nLos commits de esta tarea no pudieron aplicarse uno a uno, así que se aplicó el estado final de ${snapshot.files} archivo(s) como un merge de tres vías contra la base, conservando solo los hunks propios de la tarea${snapshot.wiring.length ? ` (archivos compartidos fusionados: ${snapshot.wiring.map(file => `\`${file}\``).join(', ')})` : ''}. Revisa el diff contra la rama de origen.\n`;
  }
  return `\n\n### Snapshot strategy\n\nThe commits of this task could not be applied one by one, so the final state of ${snapshot.files} file(s) was applied as a 3-way merge against the base, keeping only the task's own hunks${snapshot.wiring.length ? ` (shared files merged: ${snapshot.wiring.map(file => `\`${file}\``).join(', ')})` : ''}. Review the diff against the source branch.\n`;
}

function buildOwnershipSection(report, language = 'en') {
  if (!report) return '';
  const es = normalizeLanguage(language) === 'es';
  const L = es ? {
    title: 'Alcance', lead: `Este release lleva los archivos de la tarea, no su serie de commits: **${report.owned} archivo(s) propio(s)** (el código de la tarea) y **${report.shared.length} archivo(s) compartido(s)** donde solo se aplicaron los hunks de la tarea.`,
    areas: 'Áreas principales', database: 'Migraciones y seeders incluidos', shared: 'Archivos compartidos (solo los hunks de la tarea)', hunks: 'hunk(s) de', left: 'Fuera del release', leftWord: 'archivo(s) de la rama',
    wiring: 'Fusionados porque ambos lados los cambiaron', addAdd: 'Introducidos de forma independiente en ambos lados (add/add, fusión a dos vías)', notApplicable: 'Hunks no aplicables', warnings: 'Advertencias', unresolved: 'Referencias que la herramienta no encontró en la rama (revísalas)'
  } : {
    title: 'Scope', lead: `This release carries the task's files, not its commit series: **${report.owned} owned file(s)** (the task's own code) and **${report.shared.length} shared file(s)** where only the task's hunks were applied.`,
    areas: 'Main areas', database: 'Migrations and seeders included', shared: 'Shared files (only the task\'s hunks)', hunks: 'hunk(s) from', left: 'Left out', leftWord: 'file(s) of the branch',
    wiring: 'Merged because both sides changed them', addAdd: 'Introduced independently on both sides (add/add, merged 2-way)', notApplicable: 'Hunks not applicable', warnings: 'Warnings', unresolved: 'References the tool could not find on the branch (check them)'
  };
  const lines = ['', '', `### ${L.title}`, '', L.lead];
  if ((report.areas || []).length > 0) lines.push('', `${L.areas}:`, ...report.areas.map(item => `- \`${item.folder}/\` — ${item.count}`));
  if ((report.database || []).length > 0) lines.push('', `${L.database}:`, ...report.database.map(file => `- \`${file}\``));
  if (report.shared.length > 0) {
    lines.push('', `${L.shared}:`, ...report.shared.slice(0, 30).map(item => `- \`${item.file}\` — ${item.hunks} ${L.hunks} ${item.commits.join(', ')}`));
  }
  const reasons = Object.entries(report.leftByReason || {});
  if (reasons.length > 0) lines.push('', `${L.left} (${report.leftOut} ${L.leftWord}): ${reasons.map(([reason, count]) => `${count} ${translateReason(reason, language)}`).join('; ')}.`);
  if (report.wiring.length > 0) lines.push('', `${L.wiring}: ${report.wiring.map(file => `\`${file}\``).join(', ')}.`);
  if ((report.addAdd || []).length > 0) lines.push('', `${L.addAdd}: ${report.addAdd.map(file => `\`${file}\``).join(', ')}.`);
  if ((report.notApplicable || []).length > 0) lines.push('', `${L.notApplicable}:`, ...[...new Set(report.notApplicable.map(item => `- ${item.commit.slice(0, 8)} \`${item.file}\` — ${translateReason(item.reason, language)}`))]);
  if (report.warnings.length > 0) lines.push('', `${L.warnings}:`, ...report.warnings.map(item => `- ${translateReason(item, language)}`));
  if (report.unresolved.length > 0) lines.push('', `${L.unresolved}:`, ...report.unresolved.map(item => `- ${item}`));
  return `${lines.join('\n')}\n`;
}

// --mr-title-prefix / --mr-description-append(-file) -> { titlePrefix, descriptionAppend } (both '' when not given)
function buildMrExtras(options = {}) {
  let append = options.mrDescriptionAppend ? String(options.mrDescriptionAppend) : '';
  if (options.mrDescriptionAppendFile) {
    try {
      append = [append, fs.readFileSync(options.mrDescriptionAppendFile, 'utf8')].filter(Boolean).join('\n\n');
    } catch (error) {
      throw new ConfigError(`--mr-description-append-file: cannot read ${options.mrDescriptionAppendFile}: ${error.message}`);
    }
  }
  return { titlePrefix: options.mrTitlePrefix ? String(options.mrTitlePrefix).trim() : '', descriptionAppend: append.trim() };
}

function applyTitlePrefix(title, prefix) {
  if (!prefix || title.startsWith(prefix)) return title;
  return `${prefix}${title}`;
}

async function createMR(config, { sourceBranch, targetBranch, taskId, description, taskBranch = '', commits = [], reviewers = [], members = null, dependencies = [], aiResolved = [], snapshot = null, ownership = null, titlePrefix = '', descriptionAppend = '' }) {
  const language = normalizeLanguage(config.release && config.release.mrLanguage);
  let title = buildFallbackTitle(config, taskId, description);
  let mrDescription = buildFallbackDescription(taskId, description, commits, { language, taskBranch, releaseBranch: sourceBranch, targetBranch });

  const aiResult = await generateMRTitleAndDescription(config, taskId || description, description, commits, language);
  if (aiResult) {
    title = aiResult.title;
    mrDescription = `${buildSummarySection({ language, taskId, description, taskBranch, releaseBranch: sourceBranch, targetBranch })}\n\n${aiResult.description}\n`;
  }
  mrDescription += buildDependenciesSection(dependencies, language);
  mrDescription += buildSnapshotSection(snapshot, language);
  mrDescription += buildOwnershipSection(ownership, language);

  // Conflicts settled automatically: a person must review them before this can merge, so the MR is a Draft, labelled, and says
  // what was decided file by file. It never names who or what decided.
  title = applyTitlePrefix(title, titlePrefix);
  const aiTouched = touchedByAi(aiResolved);
  if (aiTouched) {
    title = `Draft: ${title.replace(/^\s*(draft:|\[draft\])\s*/i, '')}`;
  }
  mrDescription += aiResolved.length > 0 ? `\n\n${buildAiReportSection(aiResolved, '###', language)}` : '';
  mrDescription += hasDecided(aiResolved) ? `\n\n${buildAiDecidedSection(aiResolved, '###', language)}` : '';

  if (descriptionAppend) mrDescription = `${mrDescription.replace(/\s+$/, '')}\n\n${descriptionAppend}\n`;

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
    throw new GitLabError(`Failed to create MR for ${taskId || taskBranch || sourceBranch}: ${error.message}`);
  }
}

module.exports = {
  createMR,
  buildMrExtras,
  applyTitlePrefix,
  buildDependenciesSection,
  buildSnapshotSection,
  buildOwnershipSection,
  buildFallbackTitle,
  buildFallbackDescription
};
