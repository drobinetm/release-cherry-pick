'use strict';

const path = require('path');
const { isSecretFile } = require('./conflict-result');
const { loadRange } = require('../git/closure');
const { readPsr4Map, psr4Paths } = require('../git/conflict-context');
const { referencesOf, pathIndex } = require('../git/references');
const { symbolHistory, tableFacts } = require('../git/investigation');

// The read-only tool set the model may use to investigate (native tool calling or the JSON protocol). Everything is a git
// READ on an allowed ref: the release branch, the base branch, the source tip and the commits of the source range. No
// writes, no shell, no network; secret files are never shown; every result is capped.

const REFS = ['release', 'base', 'source'];
const refProperty = { type: 'string', description: 'release (the release branch now), base (the branch being released onto), source (the task\'s source tip) or a commit hash of the source range' };

const TOOL_DEFINITIONS = [
  { name: 'read_file', description: 'Read a file (optionally a line range) at a ref.', parameters: { type: 'object', properties: { ref: refProperty, path: { type: 'string' }, start: { type: 'integer', description: 'first line (1-based)' }, end: { type: 'integer', description: 'last line' } }, required: ['ref', 'path'] } },
  { name: 'grep', description: 'Find a fixed string in the files of a ref (file:line:text).', parameters: { type: 'object', properties: { ref: refProperty, pattern: { type: 'string' }, paths: { type: 'array', items: { type: 'string' }, description: 'limit to these paths or folders' }, ignoreCase: { type: 'boolean' } }, required: ['ref', 'pattern'] } },
  { name: 'git_log', description: 'Commits of the source range (not on the base branch), oldest first; optionally only those that change a path or the number of occurrences of a symbol (git log -S).', parameters: { type: 'object', properties: { path: { type: 'string' }, symbol: { type: 'string' } } } },
  { name: 'git_show', description: 'The diff of one commit of the source range for one path.', parameters: { type: 'object', properties: { commit: { type: 'string' }, path: { type: 'string' } }, required: ['commit', 'path'] } },
  { name: 'file_exists', description: 'Whether a path exists at a ref.', parameters: { type: 'object', properties: { ref: refProperty, path: { type: 'string' } }, required: ['ref', 'path'] } },
  { name: 'class_exists', description: 'Whether a PHP class (fully qualified name) exists at a ref, through the PSR-4 map.', parameters: { type: 'object', properties: { fqcn: { type: 'string' }, ref: refProperty }, required: ['fqcn'] } },
  { name: 'schema', description: 'What the migrations say about a table: on the base branch and only on the source branch.', parameters: { type: 'object', properties: { table: { type: 'string' } }, required: ['table'] } },
  { name: 'references', description: 'The views, components, config files and classes a file uses, and whether each exists on the release branch.', parameters: { type: 'object', properties: { file: { type: 'string' }, ref: refProperty }, required: ['file'] } },
  { name: 'lint', description: 'Run the configured syntax check (release.verifyCommands) on a file of the working tree.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }
];

const MAX_ARGUMENT_BYTES = 500;

function describeArgs(args) {
  return JSON.stringify(args).slice(0, 160);
}

// `runVerify(template, file, cwd)` -> { ok, command, output } (injected: it is the one thing that starts a process, and
// only from release.verifyCommands)
function createToolbox({ git, cwd, stagingBranch, sourceRef, runVerify = null, verifyCommands = [], maxResultBytes = 12000 }) {
  const baseRef = `origin/${stagingBranch}`;
  const log = [];
  let rangeHashes = null;
  const treeCache = new Map();
  let psr4 = null;

  const loadRangeHashes = async () => {
    if (!rangeHashes) rangeHashes = new Set((await loadRange(git, sourceRef, stagingBranch)).map(commit => commit.hash));
    return rangeHashes;
  };

  const cap = (text) => {
    const value = String(text);
    if (Buffer.byteLength(value, 'utf8') <= maxResultBytes) return value;
    return `${Buffer.from(value, 'utf8').subarray(0, maxResultBytes).toString('utf8').replace(/\uFFFD$/, '')}\n... (result cut at ${maxResultBytes} bytes: ask for a narrower range or path)`;
  };

  // release | base | source | a commit of the source range. Anything else is refused.
  const resolveRef = async (ref) => {
    if (ref === 'release') return 'HEAD';
    if (ref === 'base') return baseRef;
    if (ref === 'source') return sourceRef;
    if (typeof ref === 'string' && /^[0-9a-f]{7,40}$/i.test(ref)) {
      const out = String(await git.raw(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).catch(() => '')).trim();
      if (out && (await loadRangeHashes()).has(out)) return out;
      throw new Error(`commit ${ref} is not a commit of the source range`);
    }
    throw new Error(`ref must be one of ${REFS.join(', ')} or a commit hash of the source range`);
  };

  const safePath = (value, what = 'path') => {
    if (typeof value !== 'string' || value === '' || value.length > 300) throw new Error(`${what} must be a non-empty string`);
    if (value.includes('\0') || value.startsWith('-') || path.posix.isAbsolute(value.replace(/\\/g, '/'))) throw new Error(`${what} must be a path inside the repository`);
    const normalized = path.posix.normalize(value.replace(/\\/g, '/'));
    if (normalized === '..' || normalized.startsWith('../')) throw new Error(`${what} must be a path inside the repository`);
    if (isSecretFile(normalized)) throw new Error(`${normalized} may hold secrets: it is never shown`);
    return normalized === '.' ? '' : normalized;
  };

  const tree = async (ref) => {
    if (!treeCache.has(ref)) {
      const out = await git.raw(['ls-tree', '-r', '--name-only', ref]);
      treeCache.set(ref, new Set(String(out).split('\n').filter(Boolean)));
    }
    return treeCache.get(ref);
  };

  const blob = async (ref, file) => {
    const out = await git.raw(['show', `${ref}:${file}`]).catch(() => null);
    return out === null ? null : String(out);
  };

  const implementations = {
    async read_file({ ref, path: file, start, end }) {
      const resolved = await resolveRef(ref);
      const clean = safePath(file);
      const content = await blob(resolved, clean);
      if (content === null) return `${clean} does not exist at ${ref}`;
      if (content.includes('\0')) return `${clean} is a binary file`;
      const lines = content.split('\n');
      const from = Number.isInteger(start) && start > 0 ? start : 1;
      const to = Number.isInteger(end) && end >= from ? Math.min(end, lines.length) : lines.length;
      return lines.slice(from - 1, to).map((line, index) => `${from + index}: ${line}`).join('\n');
    },
    async grep({ ref, pattern, paths = [], ignoreCase = false }) {
      const resolved = await resolveRef(ref);
      if (typeof pattern !== 'string' || pattern === '' || pattern.length > 200) throw new Error('pattern must be a non-empty string of at most 200 characters');
      const scope = (Array.isArray(paths) ? paths : []).slice(0, 20).map(item => safePath(item, 'paths entry'));
      const args = ['grep', '-n', '-I', '-F', ...(ignoreCase ? ['-i'] : []), '-e', pattern, resolved, '--', ...scope];
      const out = String(await git.raw(args).catch(() => ''));
      const rows = out.split('\n').filter(Boolean).map(line => line.slice(resolved.length + 1)).filter(line => !isSecretFile(line.split(':')[0]));
      return rows.length === 0 ? 'no match' : `${rows.slice(0, 60).join('\n')}${rows.length > 60 ? `\n... ${rows.length - 60} more match(es)` : ''}`;
    },
    async git_log({ path: file, symbol }) {
      const args = ['log', sourceRef, '--not', baseRef, '--no-merges', '--reverse', '--format=%h %s'];
      if (symbol !== undefined) {
        if (typeof symbol !== 'string' || symbol === '' || symbol.length > 200) throw new Error('symbol must be a non-empty string of at most 200 characters');
        args.push(`-S${symbol}`);
      }
      if (file !== undefined) args.push('--', safePath(file));
      const rows = String(await git.raw(args)).split('\n').filter(Boolean);
      if (rows.length === 0) return 'no commit of the source range matches';
      if (typeof symbol === 'string') {
        const history = await symbolHistory(git, sourceRef, stagingBranch, symbol, 15);
        if (history.length === 0) return `no commit of the source range adds or removes ${symbol}`;
        return history.map(commit => `${commit.hash.slice(0, 9)} ${commit.subject} (${commit.removed > commit.added ? 'removes' : 'adds'} ${symbol})`).join('\n');
      }
      return `${rows.slice(0, 40).join('\n')}${rows.length > 40 ? `\n... ${rows.length - 40} more commit(s)` : ''}`;
    },
    async git_show({ commit, path: file }) {
      const resolved = await resolveRef(commit);
      const clean = safePath(file);
      const out = String(await git.raw(['show', '--format=%h %s', '-U3', resolved, '--', clean]).catch(() => ''));
      return out.trim() === '' ? `commit ${commit} does not change ${clean}` : out;
    },
    async file_exists({ ref, path: file }) {
      const resolved = await resolveRef(ref);
      const clean = safePath(file);
      return (await tree(resolved)).has(clean) ? `yes: ${clean} exists at ${ref}` : `no: ${clean} does not exist at ${ref}`;
    },
    async class_exists({ fqcn, ref = 'release' }) {
      const resolved = await resolveRef(ref);
      if (typeof fqcn !== 'string' || !/^\\?[A-Za-z_][\w\\]*$/.test(fqcn)) throw new Error('fqcn must be a PHP class name such as App\\Models\\User');
      if (!psr4) psr4 = await readPsr4Map(git, sourceRef);
      const paths = psr4Paths(fqcn.replace(/^\\/, ''), psr4);
      if (paths.length === 0) return `${fqcn} is not under a PSR-4 prefix of the project (a vendor or framework class cannot be checked)`;
      const files = await tree(resolved);
      const found = paths.find(candidate => files.has(candidate));
      return found ? `yes: ${fqcn} is ${found} at ${ref}` : `no: ${fqcn} would be ${paths[0]}, which does not exist at ${ref}`;
    },
    async schema({ table }) {
      if (typeof table !== 'string' || !/^\w{1,64}$/.test(table)) throw new Error('table must be a table name');
      return tableFacts(git, sourceRef, stagingBranch, table);
    },
    async references({ file, ref = 'source' }) {
      const resolved = await resolveRef(ref);
      const clean = safePath(file, 'file');
      const content = await blob(resolved, clean);
      if (content === null) return `${clean} does not exist at ${ref}`;
      if (!psr4) psr4 = await readPsr4Map(git, sourceRef);
      const index = pathIndex(await tree('HEAD'));
      const refs = referencesOf(clean, content, psr4);
      if (refs.length === 0) return `${clean} references nothing that can be checked`;
      return refs.slice(0, 60).map(item => `${item.kind} ${item.name}: ${item.satisfiedBy(index) ? 'exists' : 'MISSING'} on the release branch (expected ${item.expected})`).join('\n');
    },
    async lint({ path: file }) {
      if (!runVerify || verifyCommands.length === 0) throw new Error('no release.verifyCommands are configured');
      const clean = safePath(file);
      const results = [];
      for (const template of verifyCommands) {
        const check = await runVerify(template, clean, cwd);
        results.push(`${check.command}: ${check.ok ? 'ok' : `FAILED${check.output ? ` — ${check.output}` : ''}`}`);
      }
      return results.join('\n');
    }
  };

  const definitions = TOOL_DEFINITIONS.filter(definition => definition.name !== 'lint' || (runVerify && verifyCommands.length > 0));

  // Always resolves: an error is a result the model can read and correct
  async function call(name, args = {}) {
    const entry = { tool: name, args, ok: false, bytes: 0 };
    log.push(entry);
    try {
      const definition = definitions.find(item => item.name === name);
      if (!definition) throw new Error(`unknown tool ${JSON.stringify(name)}; the tools are ${definitions.map(item => item.name).join(', ')}`);
      if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new Error('args must be an object');
      if (Buffer.byteLength(JSON.stringify(args), 'utf8') > MAX_ARGUMENT_BYTES) throw new Error(`the arguments are larger than ${MAX_ARGUMENT_BYTES} bytes`);
      for (const key of Object.keys(args)) if (!(key in definition.parameters.properties)) throw new Error(`${name} has no argument ${JSON.stringify(key)}`);
      for (const key of definition.parameters.required || []) if (args[key] === undefined) throw new Error(`${name} needs ${key}`);
      for (const [key, value] of Object.entries(args)) {
        const type = definition.parameters.properties[key].type;
        const okType = type === 'integer' ? Number.isInteger(value) : (type === 'array' ? Array.isArray(value) : typeof value === type);  
        if (!okType) throw new Error(`${name}.${key} must be ${type === 'integer' ? 'an integer' : `a ${type}`}`);
      }
      const text = cap(await implementations[name](args));
      entry.ok = true;
      entry.bytes = Buffer.byteLength(text, 'utf8');
      entry.finding = text.split('\n')[0].slice(0, 200);
      return { ok: true, text };
    } catch (error) {
      const text = `error: ${error.message}`;
      entry.bytes = Buffer.byteLength(text, 'utf8');
      entry.finding = text.slice(0, 200);
      return { ok: false, text };
    }
  }

  return { definitions, call, log, describeArgs };
}

module.exports = { TOOL_DEFINITIONS, createToolbox, describeArgs, REFS };
