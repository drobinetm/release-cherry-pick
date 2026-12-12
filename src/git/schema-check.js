'use strict';

const { createGit } = require('./instance');

const defaultGit = createGit();

const BASELINE = new Set(['id', 'created_at', 'updated_at', 'deleted_at']);
const COLUMN_CALLS = 'where|orWhere|whereIn|whereNotIn|whereNull|whereNotNull|orWhereNull|whereBetween|whereDate|whereYear|whereMonth|whereColumn|having|orderBy|orderByDesc|groupBy|pluck|value|sum|avg|min|max|count|increment|decrement';

// Column names the added PHP lines use in query-builder / Eloquent calls: ->where('col', ...),
// ->orderBy('t.col'), ->select('a', 'b')... Raw SQL and dynamic names are not looked at.
function extractQueryColumns(line) {
  const columns = new Set();
  const clean = (name) => {
    const column = name.includes('.') ? name.split('.').pop() : name;
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(column) ? column : null;
  };
  for (const match of line.matchAll(new RegExp(`(?:->|::)(?:${COLUMN_CALLS})\\(\\s*['"]([A-Za-z_][\\w.]*)['"]`, 'g'))) {
    const column = clean(match[1]);
    if (column) columns.add(column);
  }
  for (const select of line.matchAll(/(?:->|::)select\(([^)]*)\)/g)) {
    for (const quoted of select[1].matchAll(/['"]([A-Za-z_][\w.]*)['"]/g)) {
      const column = clean(quoted[1]);
      if (column) columns.add(column);
    }
  }
  return [...columns];
}

// Columns that migrations create: $table->string('x'), timestamps(), softDeletes(), morphs('x'),
// foreignId('x'), renameColumn('old', 'new')...
function extractMigrationColumns(line) {
  const columns = [];
  if (/\$table->timestamps?(Tz)?\(/.test(line)) columns.push('created_at', 'updated_at');
  if (/\$table->softDeletes(Tz)?\(/.test(line)) columns.push('deleted_at');
  if (/\$table->rememberToken\(/.test(line)) columns.push('remember_token');
  if (/\$table->id\(\s*\)/.test(line)) columns.push('id');
  const morph = line.match(/\$table->(?:nullableM|m)orphs\(\s*['"](\w+)['"]/);
  if (morph) columns.push(`${morph[1]}_id`, `${morph[1]}_type`);
  const rename = line.match(/->renameColumn\(\s*['"]\w+['"]\s*,\s*['"](\w+)['"]/);
  if (rename) columns.push(rename[1]);
  const first = line.match(/\$table->\w+\(\s*['"](\w+)['"]/);
  if (first) columns.push(first[1]);
  return columns;
}

// Warns about query columns the commits use that no migration on the release branch creates: the
// base's schema was never compared with the code, and a human (or the AI) must adapt the query.
// Returns [{ column, file }]; [] when there are no migrations to compare with (not a Laravel project).
async function findUnknownColumns({ git = defaultGit, releaseBranch, stagingBranch }) {
  const migrationsOut = await git.raw(['grep', '-h', '-E', '\\$table->|renameColumn', releaseBranch, '--', 'database/migrations']).catch(() => '');
  if (migrationsOut.trim() === '') return [];

  const known = new Set(BASELINE);
  for (const line of migrationsOut.split('\n')) {
    for (const column of extractMigrationColumns(line)) known.add(column);
  }

  const diff = await git.raw(['diff', '-U0', `origin/${stagingBranch}`, releaseBranch, '--', '*.php']);
  const unknown = new Map();
  let file = null;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ ')) {
      file = line.slice(6);
    } else if (line.startsWith('+') && file && !file.startsWith('database/migrations/')) {
      for (const column of extractQueryColumns(line.slice(1))) {
        if (!known.has(column) && !unknown.has(column)) unknown.set(column, file);
      }
    }
  }
  return [...unknown].map(([column, where]) => ({ column, file: where })).sort((a, b) => a.column.localeCompare(b.column));
}

// Migrations of the source branch that the base does not have and that create (or mention) the columns the release uses but the
// base lacks: [{ column, migrations: [file] }]. A migration is a schema (and often data) change: it is only reported, never taken.
async function findMigrationsFor({ git = defaultGit, sourceRef, stagingBranch, columns }) {
  const onBase = new Set((await git.raw(['ls-tree', '-r', '--name-only', `origin/${stagingBranch}`, '--', 'database/migrations']).catch(() => '')).split('\n').filter(Boolean));
  const result = [];
  for (const { column } of columns) {
    const stem = column.replace(/_(id|type)$/, '');
    const patterns = [`['"]${column}['"]`, ...(stem !== column ? [`morphs\\(\\s*['"]${stem}['"]`] : [])];
    const found = new Set();
    for (const pattern of patterns) {
      const raw = await git.raw(['grep', '-l', '-E', pattern, sourceRef, '--', 'database/migrations']).catch(() => '');
      for (const line of raw.split('\n')) {
        const file = line.slice(line.indexOf(':') + 1);
        if (file && !onBase.has(file)) found.add(file);
      }
    }
    result.push({ column, migrations: [...found].sort() });
  }
  return result;
}

module.exports = { findUnknownColumns, findMigrationsFor, extractQueryColumns, extractMigrationColumns };
