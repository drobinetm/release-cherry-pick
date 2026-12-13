'use strict';

// The words of the merge request description, in the language of release.mrLanguage ("en" by default, "es"). The description never
// names the model, the agent or the provider that helped: it says what the branch is, what it resolves and what to review.

const TEXT = {
  en: {
    summary: 'Summary',
    intro: (task, target) => `This merge request brings the work of **${task}** into \`${target}\`.`,
    task: 'Task', source: 'Source branch', release: 'Release branch', target: 'Target branch',
    resolves: 'What it resolves',
    more: (count) => `...and ${count} more change(s)`,
    scope: 'Scope',
    dependsOn: 'Depends on',
    dependsIntro: 'This MR is stacked on the following release(s); merge them first:',
    noLink: 'no MR link',
    stackedNote: 'When the base MR is merged and its branch removed, GitLab retargets this one to the base branch.',
    conflicts: 'Conflict resolution',
    conflictsIntro: 'Some conflicts in this release were resolved automatically and must be reviewed by a person.',
    decided: 'Decisions to review',
    decidedIntro: 'These files could not be settled mechanically. Review every one of them before merging.',
    assumption: 'assumption', evidence: 'evidence', verify: 'verify', risk: 'risk', confidence: 'confidence',
    keptStaging: 'kept from the release branch', carried: 'carried from the task', ignored: 'left out from the task\'s version',
    lockKept: 'lock/generated file, the release branch\'s version was kept (regenerate it if needed)',
    dropped: 'dropped', written: 'written'
  },
  es: {
    summary: 'Resumen',
    intro: (task, target) => `Este merge request incorpora el trabajo de **${task}** en \`${target}\`.`,
    task: 'Tarea', source: 'Rama de origen', release: 'Rama de release', target: 'Rama destino',
    resolves: 'Qué resuelve',
    more: (count) => `...y ${count} cambio(s) más`,
    scope: 'Alcance',
    dependsOn: 'Depende de',
    dependsIntro: 'Este MR está apilado sobre el/los siguiente(s) release(s); mézclalos primero:',
    noLink: 'sin enlace al MR',
    stackedNote: 'Cuando el MR base se mezcle y su rama se elimine, GitLab redirige este MR a la rama base.',
    conflicts: 'Resolución de conflictos',
    conflictsIntro: 'Algunos conflictos de este release se resolvieron de forma automática y deben ser revisados por una persona.',
    decided: 'Decisiones a revisar',
    decidedIntro: 'Estos archivos no pudieron resolverse de forma mecánica. Revisa cada uno antes de mezclar.',
    assumption: 'suposición', evidence: 'evidencia', verify: 'verificar', risk: 'riesgo', confidence: 'confianza',
    keptStaging: 'conservado de la rama de release', carried: 'traído de la tarea', ignored: 'omitido de la versión de la tarea',
    lockKept: 'archivo de lock/generado, se conservó la versión de la rama de release (regenéralo si hace falta)',
    dropped: 'eliminado', written: 'escrito'
  }
};

// "es", "es-CU", "Spanish", "español" -> 'es'; anything else -> 'en'
function normalizeLanguage(value) {
  const text = String(value || '').trim().toLowerCase();
  return /^(es|spa|span|espa)/.test(text) ? 'es' : 'en';
}

const words = (language) => TEXT[normalizeLanguage(language)];

// "[PB-1] feat(reminder): implement X." -> "Implement X"
function cleanSubject(subject) {
  const first = String(subject || '').split('\n')[0];
  const text = first
    .replace(/\s*\[[A-Za-z]+-[A-Za-z]*\d+[A-Za-z0-9]*\]:?\s*/g, ' ')
    .trim()
    .replace(/\s\d\.\s.*$/, '')
    .replace(/^\s*\[[A-Za-z]+-[A-Za-z]*\d+[A-Za-z0-9]*\]:?\s*/, '')
    .replace(/^(feat|fix|refactor|chore|docs|test|perf|style|build|ci)(\([^)]*\))?!?:\s*/i, '')
    .replace(/\s*\[,?\d+\]\s*$/, '')
    .replace(/\.$/, '')
    .trim();
  const short = text.length > 110 ? `${text.slice(0, 107).replace(/\s+\S*$/, '')}...` : text;
  return short ? short.charAt(0).toUpperCase() + short.slice(1) : '';
}

// Title, branch facts and a one-line statement of what the MR is
function buildSummarySection({ language, taskId, description, taskBranch, releaseBranch, targetBranch }) {
  const w = words(language);
  const lines = [`## ${w.summary}`, '', w.intro(taskId || description, targetBranch), ''];
  if (taskId) lines.push(`- **${w.task}:** ${taskId}${description ? ` — ${description}` : ''}`);
  if (taskBranch) lines.push(`- **${w.source}:** \`${taskBranch}\``);
  lines.push(`- **${w.release}:** \`${releaseBranch}\``, `- **${w.target}:** \`${targetBranch}\``);
  return lines.join('\n');
}

// What the work does, from the subjects of the task's own commits
function buildResolvesSection({ language, commits = [] }) {
  const w = words(language);
  const seen = new Set();
  const items = [];
  for (const commit of commits) {
    const text = cleanSubject(commit.message || commit.subject);
    if (text && !seen.has(text.toLowerCase())) {
      seen.add(text.toLowerCase());
      items.push(text);
    }
  }
  if (items.length === 0) return '';
  const shown = items.slice(0, 12).map(item => `- ${item}`);
  if (items.length > 12) shown.push(`- ${w.more(items.length - 12)}`);
  return `## ${w.resolves}\n\n${shown.join('\n')}`;
}

// The tool's own reasons, in Spanish for the "es" language (anything else stays as written)
const REASONS_ES = [
  ['not referenced by the task', 'no referenciado por la tarea'],
  ['documentation, lock or scratch file', 'documentación, archivos lock o temporales'],
  ['not on the source tip any more', 'ya no está en la punta de la rama de origen'],
  ['belongs to another task', 'pertenece a otra tarea'],
  ['the place the hunk edits is not in the file', 'el lugar que edita el hunk no está en el archivo'],
  ['does not apply cleanly onto the task version of the file; skipped', 'no se aplica limpiamente sobre la versión de la tarea; omitido']
];
function translateReason(text, language) {
  if (normalizeLanguage(language) !== 'es') return text;
  let result = String(text);
  for (const [english, spanish] of REASONS_ES) result = result.split(english).join(spanish);
  return result;
}

module.exports = { translateReason, TEXT, words, normalizeLanguage, cleanSubject, buildSummarySection, buildResolvesSection };
