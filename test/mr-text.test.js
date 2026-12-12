'use strict';

// The merge request description: professional (title, branch facts, bullets, what it resolves), in the language of release.mrLanguage
// ("en" by default, "es"), stacked on its dependencies, and it never names the model, the agent or the provider.

const test = require('node:test');
const assert = require('node:assert/strict');
const gitlab = require('../src/gitlab/client');
const { createMR, buildFallbackDescription, buildDependenciesSection, buildOwnershipSection } = require('../src/gitlab/mr-creator');
const { buildAiReportSection, buildAiDecidedSection } = require('../src/report/ai-report');
const { normalizeLanguage, cleanSubject } = require('../src/gitlab/mr-text');
const { getDefaultConfig } = require('../src/config/defaults');
const { validateConfig } = require('../src/config/validator');
const { createFixture, runRelease } = require('./helpers/git-fixture');

const NAMING = /\b(AI|IA|agent|agente|model|modelo|claude|gpt|gemini|copilot|opencode|codex|provider|proveedor|invoking)\b/i;
const commits = [
  { hash: 'a1', message: '[PB-1] feat(reminder): implement clean architecture in reminder logic.' },
  { hash: 'b2', message: '[PB-1] fix(reminder): replace whereState with where [,1]' },
  { hash: 'c3', message: '[PB-1] feat(reminder): implement clean architecture in reminder logic.' }
];
const aiResolved = [{
  commit: 'abcdef123456', message: 'files of the task', by: 'claude-code',
  files: [
    { path: 'app/A.php', action: 'write', decisive: true, report: { confidence: 'high', hunks: [{ index: 1, decision: 'merged', reason: 'both sides added a constant' }], keptFromOurs: 'catch-up option', carriedFromCommit: 'morph switch', assumptions: [{ what: 'relation exists', why: 'the delta uses it', risk: 'medium' }], verify: ['php -l app/A.php'], evidence: [{ tool: 'git log', args: '-S x', finding: 'added once' }], toolCalls: [{ tool: 'git_log' }] } },
    { path: 'composer.lock', action: 'kept_ours' }
  ]
}];

test('the language: "en" by default, "es" for es / español, and a bad value is a config error', () => {
  assert.equal(getDefaultConfig().release.mrLanguage, 'en');
  assert.deepEqual(['es', 'es-CU', 'Spanish', 'español', 'en', '', 'fr', undefined].map(normalizeLanguage), ['es', 'es', 'es', 'es', 'en', 'en', 'en', 'en']);
  const config = getDefaultConfig();
  config.release.mrLanguage = 'fr';
  assert.throws(() => validateConfig(config), /release\.mrLanguage/);
});

test('the description has a title block, bullets for what it resolves and the branch facts, in English and in Spanish', () => {
  const en = buildFallbackDescription('PB-1', 'Centralize reminders', commits, { language: 'en', taskBranch: 'refactor/PB-1-x', releaseBranch: 'release/PB-1-x', targetBranch: 'staging' });
  assert.match(en, /^## Summary\n\nThis merge request brings the work of \*\*PB-1\*\* into `staging`\./);
  assert.match(en, /- \*\*Task:\*\* PB-1 — Centralize reminders/);
  assert.match(en, /- \*\*Source branch:\*\* `refactor\/PB-1-x`/);
  assert.match(en, /- \*\*Release branch:\*\* `release\/PB-1-x`/);
  assert.match(en, /## What it resolves\n\n- Implement clean architecture in reminder logic\n- Replace whereState with where\n/);
  assert.equal((en.match(/Implement clean architecture/g) || []).length, 1, 'repeated subjects are listed once');
  const es = buildFallbackDescription('PB-1', 'Centralizar recordatorios', commits, { language: 'es', taskBranch: 'refactor/PB-1-x', releaseBranch: 'release/PB-1-x', targetBranch: 'staging' });
  assert.match(es, /^## Resumen\n\nEste merge request incorpora el trabajo de \*\*PB-1\*\* en `staging`\./);
  assert.match(es, /## Qué resuelve/);
  assert.match(es, /- \*\*Rama de origen:\*\*/);
  assert.equal(cleanSubject('[PB-9]: fix(x)!: a thing. [,2]'), 'A thing');
});

test('the dependencies section stacks the MR: merge the base first, in both languages', () => {
  const deps = [{ taskId: 'PB-9', branch: 'release/PB-9-base', mrLink: 'https://gitlab.example/mr/9' }];
  assert.match(buildDependenciesSection(deps), /### Depends on[\s\S]*merge them first[\s\S]*- PB-9: https:\/\/gitlab\.example\/mr\/9[\s\S]*retargets this one/);
  assert.match(buildDependenciesSection(deps, 'es'), /### Depende de[\s\S]*mézclalos primero[\s\S]*redirige este MR/);
  assert.equal(buildDependenciesSection([]), '');
});

test('the sections never name the model, the agent or the provider, whoever decided', () => {
  const ownership = { owned: 3, shared: [{ file: 'a.php', hunks: 1, commits: ['abc12345'] }], leftOut: 2, leftByReason: { 'not referenced by the task': 2 }, wiring: ['a.php'], addAdd: [], notApplicable: [], warnings: [], unresolved: [], areas: [{ folder: 'app/Services', count: 2 }], database: ['database/migrations/2026_01_01_x.php'] };
  for (const language of ['en', 'es']) {
    const text = [buildAiReportSection(aiResolved, '###', language), buildAiDecidedSection(aiResolved, '###', language), buildOwnershipSection(ownership, language), buildDependenciesSection([{ taskId: 'PB-9', branch: 'b' }], language)].join('\n');
    assert.doesNotMatch(text, NAMING, `${language}: ${text.match(NAMING)}`);
    assert.match(text, /app\/A\.php/);
    assert.match(text, /database\/migrations\/2026_01_01_x\.php/);
  }
  assert.match(buildAiReportSection(aiResolved, '###', 'es'), /### Resolución de conflictos/);
  assert.match(buildAiDecidedSection(aiResolved, '###', 'en'), /### Decisions to review/);
});

test('createMR sends a Draft with the localized description, the labels, the stacked target and no model or agent name', async () => {
  const real = gitlab.createMergeRequest;
  const sent = [];
  gitlab.createMergeRequest = async (config, params) => { sent.push(params); return { url: 'https://gitlab.example/mr/1' }; };
  try {
    for (const language of ['en', 'es']) {
      const config = { ...getDefaultConfig(), release: { ...getDefaultConfig().release, mrLanguage: language }, ai: { ...getDefaultConfig().ai, enabled: false } };
      await createMR(config, { sourceBranch: 'release/PB-1-x', targetBranch: 'release/PB-9-base', taskId: 'PB-1', description: 'Centralize reminders', taskBranch: 'refactor/PB-1-x', commits, dependencies: [{ taskId: 'PB-9', branch: 'release/PB-9-base', mrLink: 'https://gitlab.example/mr/9' }], aiResolved });
    }
  } finally {
    gitlab.createMergeRequest = real;
  }
  assert.equal(sent.length, 2);
  assert.equal(sent[0].targetBranch, 'release/PB-9-base');
  assert.match(sent[0].title, /^Draft: \[PB-1\] Centralize reminders$/);
  assert.match(sent[0].description, /## Summary/);
  assert.match(sent[1].description, /## Resumen/);
  for (const params of sent) {
    assert.doesNotMatch(params.description + params.title, NAMING);
    assert.doesNotMatch(params.description, /claude-code/);
    assert.match(params.description, /\n- /, 'bullets');
  }
});

test('--title needs TASK-ID=text', () => {
  const fx = createFixture();
  try {
    const { out } = runRelease(fx, ['-b', 'PB-1', '--title', 'no equals sign'], {}, { files: true });
    assert.match(out, /--title expects TASK-ID=text/);
  } finally {
    fx.cleanup();
  }
});

test('in Spanish the tool\'s own reasons are translated and repeated lines are listed once', () => {
  const report = { owned: 1, shared: [], leftOut: 3, leftByReason: { 'not referenced by the task': 2, 'belongs to another task': 1 }, wiring: [], addAdd: [], notApplicable: [{ commit: 'abcdef123', file: 'config/app.php', reason: 'the place the hunk edits is not in the file' }, { commit: 'abcdef123', file: 'config/app.php', reason: 'the place the hunk edits is not in the file' }], warnings: ['a.php: abc12345 does not apply cleanly onto the task version of the file; skipped'], unresolved: [] };
  const es = buildOwnershipSection(report, 'es');
  assert.match(es, /2 no referenciado por la tarea; 1 pertenece a otra tarea/);
  assert.equal((es.match(/el lugar que edita el hunk no está en el archivo/g) || []).length, 1);
  assert.match(es, /no se aplica limpiamente sobre la versión de la tarea; omitido/);
  assert.match(buildOwnershipSection(report, 'en'), /2 not referenced by the task/);
});

test('the subjects of the "what it resolves" list are one clean line: no task tag anywhere, no enumerated body, bounded', () => {
  assert.equal(cleanSubject("fix: [PB-T1424] Toolbar's table from init datatable."), "Toolbar's table from init datatable");
  assert.equal(cleanSubject('[PB-T1424]: fix several issues in reminders logic 1. fix the notifications 2. fix the export'), 'Fix several issues in reminders logic');
  assert.equal(cleanSubject('[PB-1] feat(x): first line\nsecond line of the body'), 'First line');
  assert.ok(cleanSubject('[PB-1] ' + 'word '.repeat(60)).length <= 110);
});
