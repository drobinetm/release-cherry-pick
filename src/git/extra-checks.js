'use strict';

const { createGit } = require('./instance');

const defaultGit = createGit();

// Checks that run on what the release adds over its base, before anything is pushed. They are plain text matching and only
// REPORT: each finding goes through verifyFindings (the AI or the invoking agent confirms or dismisses it) and, with severity
// "warn", ends as a note and a "finding" event; only severity "block" (a custom check) can stop a release.
//
// Built-in checks (release.builtinChecks): missing-translations, phpunit-final-methods, release-overlap.
// Custom checks (release.checks): { name, pattern, files?, severity?, message? } over the lines the release adds.

const BUILTIN_CHECKS = ['missing-translations', 'phpunit-final-methods', 'release-overlap'];

// Public methods PHPUnit 10+ declares final on TestCase: a test helper with one of these names stops the suite from running
// ("Cannot override final method"). Based on PHPUnit 10's TestCase API, not verified against a live install; override it with
// release.phpunitFinalMethods.
const PHPUNIT_FINAL_METHODS = [
  'name', 'status', 'result', 'hasFailed', 'runBare', 'run', 'count', 'dataName', 'dataSetAsString', 'providedData', 'usesDataProvider',
  'size', 'hasSize', 'isLarge', 'isMedium', 'isSmall', 'output', 'hasOutput', 'numberOfAssertionsPerformed'
];

const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function globToRegex(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*' && glob[i + 1] === '*') {
      out += '.*';
      i++;
      if (glob[i + 1] === '/') i++;
    } else if (ch === '*') out += '[^/]*';
    else if (ch === '?') out += '[^/]';
    else out += escapeRegex(ch);
  }
  return new RegExp(`^${out}$`);
}

const matchesAny = (file, globs) => !globs || globs.length === 0 || globs.some(glob => globToRegex(glob).test(file));

// The lines the release adds over its base: Map file -> [{ line, text }]
async function addedLinesByFile(git, baseRef, releaseBranch) {
  const diff = await git.raw(['diff', '-U0', '--no-color', baseRef, releaseBranch]);
  const byFile = new Map();
  let file = null;
  let line = 0;
  for (const row of diff.split('\n')) {
    if (row.startsWith('+++ ')) {
      file = row.startsWith('+++ b/') ? row.slice(6) : null;
    } else if (row.startsWith('@@')) {
      const m = row.match(/\+(\d+)/);
      line = m ? Number(m[1]) : 0;
    } else if (file && row.startsWith('+')) {
      if (!byFile.has(file)) byFile.set(file, []);
      byFile.get(file).push({ line, text: row.slice(1) });
      line++;
    }
  }
  return byFile;
}

const show = (git, branch, file) => git.raw(['show', `${branch}:${file}`]).catch(() => '');
const listTree = async (git, branch, dir) => (await git.raw(['ls-tree', '-r', '--name-only', branch, '--', dir]).catch(() => '')).split('\n').filter(Boolean);

// ---- custom checks (release.checks) ------------------------------------------------------------

function runCustomChecks(added, checks) {
  const findings = [];
  for (const check of checks) {
    let re;
    try {
      re = new RegExp(check.pattern);
    } catch {
      continue; // the validator rejects it earlier; never crash a release over it
    }
    for (const [file, lines] of added) {
      if (!matchesAny(file, check.files)) continue;
      const hit = lines.find(item => re.test(item.text));
      if (!hit) continue;
      findings.push({
        check: check.name, kind: 'custom-check', severity: check.severity === 'block' ? 'block' : 'warn', file, line: hit.line,
        detail: check.message || `the release adds a line matching /${check.pattern}/`, excerpt: `${hit.line}: ${hit.text}`.slice(0, 300)
      });
    }
  }
  return findings;
}

// ---- missing-translations -----------------------------------------------------------------------

const TRANSLATION_CALL = /(?:__|trans|trans_choice|@lang|Lang::get|Lang::choice)\(\s*(['"])([^'"\\]+)\1/g;
const DOTTED_KEY = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/;
const CODE_FILE = /\.(php|js|ts|vue|jsx|tsx)$/;

// Dotted keys ("messages.welcome") the added code uses that the release's lang files (staging plus what the release adds) do not
// define: the screen would show the literal key. Plain sentences ("Save changes") fall back to themselves, so they are not keys.
async function findMissingTranslations({ git, releaseBranch, added }) {
  const used = new Map();
  for (const [file, lines] of added) {
    if (!CODE_FILE.test(file) && !file.endsWith('.blade.php')) continue;
    if (/(^|\/)(lang|tests?)\//.test(file)) continue;
    for (const { line, text } of lines) {
      for (const match of text.matchAll(TRANSLATION_CALL)) {
        const key = match[2];
        if (DOTTED_KEY.test(key) && !used.has(key)) used.set(key, { file, line, text });
      }
    }
  }
  if (used.size === 0) return [];

  const langFiles = [...await listTree(git, releaseBranch, 'lang'), ...await listTree(git, releaseBranch, 'resources/lang')];
  if (langFiles.length === 0) return []; // not a project with translation files: nothing to compare with
  const contents = new Map();
  const read = async (file) => {
    if (!contents.has(file)) contents.set(file, await show(git, releaseBranch, file));
    return contents.get(file);
  };
  const jsonFiles = langFiles.filter(file => file.endsWith('.json'));
  const phpFiles = langFiles.filter(file => file.endsWith('.php'));

  const findings = [];
  for (const [key, where] of used) {
    const segments = key.split('.');
    const group = segments[0];
    const last = segments[segments.length - 1];
    let found = false;
    for (const file of jsonFiles) {
      if ((await read(file)).includes(`"${key}"`)) { found = true; break; }
    }
    for (const file of found ? [] : phpFiles.filter(f => new RegExp(`/${escapeRegex(group)}\\.php$`).test(f) || f.includes(`/${group}/`))) {
      if (new RegExp(`['"]${escapeRegex(last)}['"]\\s*=>`).test(await read(file))) { found = true; break; }
    }
    if (!found) {
      findings.push({
        check: 'missing-translations', kind: 'missing-translation', severity: 'warn', file: where.file, line: where.line, name: key,
        detail: `uses the translation key "${key}", which no lang file of the release defines (the screen would show the literal key; tests do not catch it)`,
        excerpt: `${where.line}: ${where.text}`.slice(0, 300)
      });
    }
  }
  return findings;
}

// ---- phpunit-final-methods ----------------------------------------------------------------------

async function findPhpunitFinalMethods({ git, releaseBranch, added, methods }) {
  const names = methods && methods.length > 0 ? methods : PHPUNIT_FINAL_METHODS;
  const re = new RegExp(`function\\s+(${names.map(escapeRegex).join('|')})\\s*\\(`);
  const findings = [];
  for (const [file, lines] of added) {
    if (!file.endsWith('.php') || !(/(^|\/)tests?\//i.test(file) || /Test(Case)?\.php$/.test(file))) continue;
    for (const { line, text } of lines) {
      const match = text.match(re);
      if (!match) continue;
      findings.push({
        check: 'phpunit-final-methods', kind: 'phpunit-final-method', severity: 'warn', file, line, name: match[1],
        detail: `declares ${match[1]}(), the name of a final PHPUnit 10+ TestCase method: if a test class uses it, the suite does not even run ("Cannot override final method")`,
        excerpt: `${line}: ${text}`.slice(0, 300), content: await show(git, releaseBranch, file)
      });
    }
  }
  return findings;
}

// ---- release-overlap ----------------------------------------------------------------------------

// Other release branches on origin with a commit in the last `days` days that touch files this release also touches: whichever
// of them reaches staging second will conflict. Reports the files per branch; never touches them.
async function findReleaseOverlap({ git, baseRef, releaseBranch, releasePrefix = 'release/', days = 60, taskId = '', now = Date.now() }) {
  const out = await git.raw(['for-each-ref', '--format=%(refname:short) %(committerdate:unix)', `refs/remotes/origin/${releasePrefix}`]).catch(() => '');
  const since = now / 1000 - days * 86400;
  const own = releaseBranch.replace(/^origin\//, '');
  const taskRe = taskId ? new RegExp(`(?<![A-Za-z0-9])${escapeRegex(taskId)}(?![A-Za-z0-9])`, 'i') : null;
  const others = out.split('\n').map(row => row.trim().split(' ')).filter(([name, ts]) => name && Number(ts) >= since)
    .map(([name]) => name).filter(name => name.replace(/^origin\//, '') !== own && !(taskRe && taskRe.test(name)));
  if (others.length === 0) return [];

  const filesOf = async (ref) => new Set((await git.raw(['diff', '--name-only', `${baseRef}...${ref}`]).catch(() => '')).split('\n').filter(Boolean));
  const mine = await filesOf(releaseBranch);
  const findings = [];
  for (const other of others) {
    const shared = [...await filesOf(other)].filter(file => mine.has(file)).sort();
    if (shared.length === 0) continue;
    findings.push({
      check: 'release-overlap', kind: 'release-overlap', severity: 'warn', file: shared[0], name: other,
      detail: `${other} (active in the last ${days} days) also changes ${shared.length} file(s) of this release: ${shared.slice(0, 8).join(', ')}${shared.length > 8 ? ', ...' : ''}; whichever reaches ${baseRef.replace(/^origin\//, '')} second will conflict`,
      files: shared
    });
  }
  return findings;
}

// ---- entry point --------------------------------------------------------------------------------

// Returns { findings: [{ check, kind, severity, file, detail, ... }], ran: [check names] }
async function runExtraChecks({ git = defaultGit, config = {}, releaseBranch, stagingBranch, baseRef = null, taskId = '', now = Date.now() }) {
  const release = config.release || {};
  const base = baseRef || `origin/${stagingBranch}`;
  const builtin = Array.isArray(release.builtinChecks) ? release.builtinChecks : BUILTIN_CHECKS;
  const custom = Array.isArray(release.checks) ? release.checks : [];
  if (builtin.length === 0 && custom.length === 0) return { findings: [], ran: [] };

  let added;
  try {
    added = await addedLinesByFile(git, base, releaseBranch);
  } catch {
    return { findings: [], ran: [] }; // the checks are advisory: a git failure here never stops a release
  }
  const findings = [];
  const ran = [];
  const run = async (name, fn) => {
    ran.push(name);
    try {
      findings.push(...await fn());
    } catch {
      // a check that cannot run never stops a release
    }
  };
  if (builtin.includes('missing-translations')) await run('missing-translations', () => findMissingTranslations({ git, releaseBranch, added }));
  if (builtin.includes('phpunit-final-methods')) await run('phpunit-final-methods', () => findPhpunitFinalMethods({ git, releaseBranch, added, methods: release.phpunitFinalMethods }));
  if (builtin.includes('release-overlap')) {
    await run('release-overlap', () => findReleaseOverlap({ git, baseRef: base, releaseBranch, releasePrefix: (config.git && config.git.branchPrefix && config.git.branchPrefix.release) || 'release/', days: Number.isInteger(release.overlapDays) ? release.overlapDays : 60, taskId, now }));
  }
  if (custom.length > 0) await run('custom', async () => runCustomChecks(added, custom));
  return { findings, ran };
}

module.exports = { runExtraChecks, runCustomChecks, findMissingTranslations, findPhpunitFinalMethods, findReleaseOverlap, addedLinesByFile, globToRegex, BUILTIN_CHECKS, PHPUNIT_FINAL_METHODS };
