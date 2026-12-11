'use strict';

const { createGit } = require('./instance');
const { added } = require('./hunks');

const defaultGit = createGit();

// Deterministic investigation done FOR the model (prefetch mode, which works with any model): for each symbol the task's
// hunks add that OURS lacks, what git history says about it. Facts only, bounded; the model decides what to do with them.
//   (a) the commits of the source range that add or remove it (git log -S) and whether a later one supersedes it
//   (b) where the source tip defines it
//   (c) whether OURS has it or something similar
//   (d) migrations / tables the hunks reference
//   (e) which owned files use it

const COMMON_PARTS = new Set(['the', 'and', 'get', 'set', 'new', 'for', 'with', 'from', 'this']);
const DEFINITION = /\b(?:const|function|class|interface|trait|enum|case|define)\b/;

async function raw(git, args) {
  try {
    return String(await git.raw(args) || '');
  } catch {
    return '';
  }
}

const short = (hash) => hash.slice(0, 9);

// The identifier as a whole word (EloquentAlertsLegacy is not EloquentAlerts)
const hasWord = (text, word) => new RegExp(`(?<![\\w.-])${word.replace(/[.*+?^${}()|[\]\\]/g, (char) => `\\${char}`)}(?![\\w.-])`).test(String(text));

// [{ hash, subject, added, removed }] in history order: the commits of the range that change how often `symbol` appears
async function symbolHistory(git, sourceRef, stagingBranch, symbol, limit = 6) {
  const out = await raw(git, ['log', sourceRef, '--not', `origin/${stagingBranch}`, '--no-merges', '--reverse', '--format=%H%x1f%s', `-S${symbol}`]);
  const commits = [];
  for (const line of out.split('\n').filter(Boolean).slice(0, limit)) {
    const [hash, subject] = line.split('\x1f');
    const diff = await raw(git, ['show', '--format=', '-U0', hash]);
    let plus = 0;
    let minus = 0;
    for (const row of diff.split('\n')) {
      if (!row.includes(symbol)) continue;
      if (row.startsWith('+') && !row.startsWith('+++')) plus++;
      else if (row.startsWith('-') && !row.startsWith('---')) minus++;
    }
    commits.push({ hash, subject, added: plus, removed: minus });
  }
  return commits;
}

// Where the source tip mentions `symbol`, definitions first (skipping tests unless nothing else): ['path:line  text']
async function definitionsAtTip(git, sourceRef, symbol, limit = 3) {
  const out = await raw(git, ['grep', '-n', '-I', '-F', '-e', symbol, sourceRef, '--']);
  const hits = out.split('\n').filter(Boolean).map(line => {
    const rest = line.slice(sourceRef.length + 1);
    const match = rest.match(/^(.*?):(\d+):(.*)$/);
    return match ? { file: match[1], line: match[2], text: match[3].trim() } : null;
  }).filter(Boolean);
  const isTest = (hit) => /^tests?\//i.test(hit.file);
  const ranked = [...hits.filter(hit => !isTest(hit) && DEFINITION.test(hit.text)), ...hits.filter(hit => !isTest(hit) && !DEFINITION.test(hit.text)), ...hits.filter(isTest)];
  return { total: hits.length, shown: ranked.slice(0, limit).map(hit => `${hit.file}:${hit.line}  ${hit.text.slice(0, 100)}`) };
}

// Words of an identifier: KPI_ROW_MAPPER -> [kpi, row, mapper]; ExecutiveAccount -> [executive, account]
function partsOf(symbol) {
  return symbol.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).map(part => part.toLowerCase()).filter(part => part.length >= 4 && !COMMON_PARTS.has(part));
}

// Words of OURS that share the identifier's main part: an equivalent the task may be about to duplicate
function similarInOurs(symbol, ours, limit = 3) {
  const parts = partsOf(symbol).sort((a, b) => b.length - a.length);
  if (parts.length === 0 || !ours) return [];
  const main = parts[0];
  const words = new Set(String(ours).match(/[A-Za-z_][\w.-]{3,}/g) || []);
  return [...words].filter(word => word !== symbol && word.toLowerCase().includes(main)).slice(0, limit);
}

// Tables the hunks' added lines refer to
function tablesIn(hunks) {
  const tables = new Set();
  const patterns = [/(?:DB::table|->from|->join|->leftJoin|Schema::(?:table|create|hasTable|hasColumn|dropIfExists))\(\s*['"](\w+)['"]/g, /\$table\s*=\s*['"](\w+)['"]/g];
  for (const entry of hunks) for (const line of added(entry.hunk)) for (const pattern of patterns) for (const match of line.matchAll(pattern)) tables.add(match[1]);
  return [...tables].slice(0, 5);
}

async function tableFacts(git, sourceRef, stagingBranch, table) {
  const onBase = (await raw(git, ['grep', '-l', '-I', '-F', '-e', `'${table}'`, `origin/${stagingBranch}`, '--', 'database/migrations'])).split('\n').filter(Boolean).map(line => line.replace(/^[^:]+:/, ''));
  const onBranch = (await raw(git, ['log', sourceRef, '--not', `origin/${stagingBranch}`, '--no-merges', '--format=%h %s', `-S'${table}'`, '--', 'database/migrations'])).split('\n').filter(Boolean).slice(0, 3);
  return `TABLE ${table}: migrations on ${stagingBranch} mention it: ${onBase.length ? onBase.slice(0, 3).join(', ') : 'none'}; migrations only on the source branch: ${onBranch.length ? onBranch.join(' | ') : 'none'}`;
}

// The INVESTIGATION text for one file. `symbols`: the identifiers the task's hunks add that OURS lacks (the caller knows
// which); `ours`: the file on the release branch; `ownedFiles`: paths of the task's owned files. Bounded by `maxBytes`.
async function buildInvestigation({ git = defaultGit, sourceRef, stagingBranch, symbols, hunks = [], ours = '', ownedFiles = [], maxBytes = 12000 }) {
  const blocks = [];
  for (const symbol of symbols) {
    const history = await symbolHistory(git, sourceRef, stagingBranch, symbol);
    const tip = await definitionsAtTip(git, sourceRef, symbol);
    const last = history[history.length - 1];
    const superseded = history.length > 0 && last.removed > last.added && tip.total === 0;
    const similar = similarInOurs(symbol, ours);
    const used = ownedFiles.length > 0
      ? (await raw(git, ['grep', '-l', '-I', '-F', '-e', symbol, sourceRef, '--', ...ownedFiles.slice(0, 300)])).split('\n').filter(Boolean).map(line => line.slice(sourceRef.length + 1)).slice(0, 4)
      : [];
    const lines = [`SYMBOL ${symbol}${superseded ? `  [SUPERSEDED by ${short(last.hash)} ${last.subject}: the task's final state no longer has it]` : ''}`];
    lines.push(history.length > 0
      ? `  history (source range): ${history.map(commit => `${short(commit.hash)} "${commit.subject.slice(0, 70)}" (${commit.removed > commit.added ? 'removes' : 'adds'})`).join('; ')}`
      : '  history (source range): no commit changes it');
    lines.push(tip.total > 0 ? `  source tip: ${tip.shown.join(' | ')}${tip.total > tip.shown.length ? ` (+${tip.total - tip.shown.length} more)` : ''}` : '  source tip: not present');
    lines.push(hasWord(ours, symbol) ? '  OURS: already has it' : `  OURS: does not have it${similar.length ? `; similar names in OURS: ${similar.join(', ')}` : ''}`);
    if (used.length > 0) lines.push(`  used by owned files: ${used.join(', ')}`);
    blocks.push(lines.join('\n'));
  }
  for (const table of tablesIn(hunks)) blocks.push(await tableFacts(git, sourceRef, stagingBranch, table));

  let text = '';
  for (const block of blocks) {
    if (Buffer.byteLength(text + block, 'utf8') > maxBytes) {
      text += `... (${blocks.length - text.split('\n\n').filter(Boolean).length} more entries left out: the investigation is bounded)`;
      break;
    }
    text += `${block}\n\n`;
  }
  return text.trim() === '' ? '(nothing to investigate)' : text.trim();
}

module.exports = { tableFacts, buildInvestigation, symbolHistory, definitionsAtTip, similarInOurs, tablesIn, partsOf };
