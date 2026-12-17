'use strict';

const fs = require('fs');
const path = require('path');

// Everything the conflict-resolution prompt needs about one conflicted file of one commit, read
// from git while the cherry-pick is in progress, plus the deterministic pre-checks (missing
// symbols, orphan hunks). No AI involved here; `git` is injected so tests can use a temp repo.

const { describeArbiter } = require('./arbiter-input');

const CONFLICT_TYPES = {
  UU: 'content (both modified)',
  AA: 'both added',
  DU: 'deleted by us, modified by them',
  UD: 'modified by us, deleted by them',
  AU: 'added by us',
  UA: 'added by them',
  DD: 'both deleted'
};

const CONVENTION_FILES = ['AGENTS.md', 'CLAUDE.md'];
const CONVENTIONS_LIMIT = 6000;

// Unmerged paths of the cherry-pick in progress: [{ path, code }] (code is the two-letter status)
async function listUnmergedFiles(git) {
  const out = await git.raw(['status', '--porcelain=v1', '-z']);
  const files = [];
  const entries = out.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    // Renames carry a second path ("from") as the next NUL-separated field
    if (code[0] === 'R' || code[0] === 'C') i++;
    if (CONFLICT_TYPES[code]) {
      files.push({ path: entry.slice(3), code });
    }
  }
  return files;
}

function describeConflictType(code) {
  return CONFLICT_TYPES[code] || `unmerged (${code})`;
}

// File content at `rev`, or null when the file doesn't exist there
async function readBlob(git, rev, filePath) {
  try {
    return await git.raw(['show', `${rev}:${filePath}`]);
  } catch {
    return null;
  }
}

function readWorkingFile(cwd, filePath) {
  try {
    return fs.readFileSync(path.join(cwd, filePath), 'utf8');
  } catch {
    return null;
  }
}

// ---- orphan hunks ---------------------------------------------------------------------------

// Splits a unified diff of one file into hunks: { header, leading } where `leading` are the context
// lines before the first change (the "anchor" the author edited around)
function parseHunks(diff) {
  const hunks = [];
  let current = null;
  for (const line of String(diff).split('\n')) {
    if (line.startsWith('@@')) {
      current = { header: line.replace(/^(@@ [^@]+@@).*$/, '$1'), leading: [], started: false, oldStart: Number((line.match(/^@@ -(\d+)/) || [])[1] || 0) };
      hunks.push(current);
    } else if (current) {
      if (line.startsWith(' ') && !current.started) {
        current.leading.push(line.slice(1));
      } else if (line.startsWith('+') || line.startsWith('-')) {
        current.started = true;
      }
    }
  }
  return hunks.map(({ header, leading, oldStart }) => ({ header, leading: leading.slice(-3), oldStart }));
}

const normalize = (line) => line.trim().replace(/\s+/g, ' ');

// Hunks whose preceding context (up to 3 lines) can't be found, in order, in OURS: the place the
// author edited is not on the release branch. Returns { total, orphans: [{ header, missing }] }.
function findOrphanHunks(delta, ours) {
  const hunks = parseHunks(delta);
  // Blank lines are ignored on both sides: they're the usual difference between layouts
  const oursLines = String(ours || '').split('\n').map(normalize).filter(line => line !== '');
  const oursSet = new Set(oursLines);
  const orphans = [];

  for (const hunk of hunks) {
    const anchor = hunk.leading.map(normalize).filter(line => line !== '');
    if (anchor.length === 0) continue; // start of file, or only blank context: nothing to check
    const found = oursLines.some((_, start) => anchor.every((line, offset) => oursLines[start + offset] === line));
    if (!found) {
      const absent = anchor.filter(line => !oursSet.has(line));
      orphans.push({ header: hunk.header, missing: absent.length > 0 ? absent : anchor });
    }
  }
  return { total: hunks.length, orphans };
}

// Lines that say nothing about a change: braces, closers, comment fences, very short ones
const isTrivialLine = (line) => line.length < 4 || /^[{}();,[\]*/]+$/.test(line);

// Whether the commit's change is already in OURS (the release branch): every meaningful line the delta ADDS is there and no
// meaningful line it REMOVES is still there. Used when every hunk is orphan: that is not a dependency when the code the
// commit adds is already on the release, only that its surroundings changed since (it is superseded, not blocked).
// Returns { applied, added, removed, missingAdded, keptRemoved }; applied is false when the delta changes nothing meaningful.
function deltaAlreadyApplied(delta, ours) {
  if (typeof ours !== 'string') return { applied: false, added: 0, removed: 0, missingAdded: [], keptRemoved: [] };
  const lines = String(delta || '').split('\n');
  const meaningful = (prefix) => lines
    .filter(line => line.startsWith(prefix) && !line.startsWith(prefix.repeat(3)))
    .map(line => normalize(line.slice(1)))
    .filter(line => line !== '' && !isTrivialLine(line));
  const added = meaningful('+');
  const removed = meaningful('-');
  const present = new Set(ours.split('\n').map(normalize));
  const missingAdded = added.filter(line => !present.has(line));
  const keptRemoved = removed.filter(line => present.has(line));
  return {
    applied: added.length + removed.length > 0 && missingAdded.length === 0 && keptRemoved.length === 0,
    added: added.length, removed: removed.length, missingAdded, keptRemoved
  };
}

function describeOrphans({ total, orphans }) {
  const lines = [`${orphans.length} of ${total} hunks orphan`];
  for (const orphan of orphans) {
    lines.push(`  ${orphan.header} missing anchor: ${orphan.missing.join(' | ')}`);
  }
  return lines.join('\n');
}

// ---- missing symbols (PHP classes) ----------------------------------------------------------

function addedLines(diff) {
  return String(diff).split('\n').filter(line => line.startsWith('+') && !line.startsWith('+++')).map(line => line.slice(1));
}

// The lines a diff adds, minus the `use` imports it also removes: a commit that only moves an import (reorders them, or
// shifts them to another place of the file) adds no dependency, so it must not be reported as a reference to a missing class.
function netAddedLines(diff) {
  const lines = String(diff).split('\n');
  const isUse = (line) => /^\s*use\s/.test(line);
  const removedUses = new Set(lines.filter(line => line.startsWith('-') && !line.startsWith('---')).map(line => line.slice(1).trim()).filter(isUse));
  return addedLines(diff).filter(line => !(isUse(line) && removedUses.has(line.trim())));
}

// Fully-qualified class names referenced by `lines`: "use A\B\C;", "use A\B\{C, D};" and "\A\B\C"
function extractClassReferences(lines) {
  const refs = new Set();
  for (const line of lines) {
    const group = line.match(/^\s*use\s+\\?([A-Za-z_][\w\\]*)\\\{([^}]*)\}\s*;/);
    if (group) {
      for (const member of group[2].split(',')) {
        const name = member.trim().split(/\s+as\s+/i)[0].trim();
        if (name) refs.add(`${group[1]}\\${name}`);
      }
      continue;
    }
    const use = line.match(/^\s*use\s+\\?([A-Za-z_]\w*(?:\\[A-Za-z_]\w*)+)(?:\s+as\s+\w+)?\s*;/);
    if (use) {
      refs.add(use[1]);
      continue;
    }
    if (/^\s*use\s+(function|const)\s/i.test(line)) continue;
    for (const match of line.matchAll(/(?<![\w\\])\\([A-Za-z_]\w*(?:\\[A-Za-z_]\w*)+)/g)) {
      refs.add(match[1]);
    }
  }
  return [...refs];
}

// PSR-4 maps of every composer.json of the tree at `rev` (the root one and those of nested packages,
// e.g. packages/<name>/composer.json): [{ prefix, dirs }] with dirs relative to the repository root,
// longest prefix first
async function readPsr4Map(git, rev = 'HEAD') {
  const names = await git.raw(['ls-tree', '-r', '--name-only', rev])
    .then(out => out.split('\n').filter(name => /(^|\/)composer\.json$/.test(name) && !/(^|\/)(vendor|node_modules)\//.test(name)))
    .catch(() => ['composer.json']);
  const map = [];
  for (const name of names) {
    const raw = await readBlob(git, rev, name);
    if (!raw) continue;
    let composer;
    try {
      composer = JSON.parse(raw);
    } catch {
      continue;
    }
    const base = name.includes('/') ? name.slice(0, name.lastIndexOf('/')) : '';
    for (const section of [composer.autoload, composer['autoload-dev']]) {
      const psr4 = section && section['psr-4'];
      if (!psr4) continue;
      for (const [prefix, dirs] of Object.entries(psr4)) {
        map.push({
          prefix,
          dirs: [].concat(dirs).map(dir => {
            const clean = String(dir).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
            return [base, clean].filter(Boolean).join('/');
          })
        });
      }
    }
  }
  return map.sort((a, b) => b.prefix.length - a.prefix.length);
}

// Paths where `fqcn` would live according to the PSR-4 maps: every matching prefix counts (a nested
// package's `ProBroker\\Core\\` and the root's `ProBroker\\` both claim it), longest first
function psr4Paths(fqcn, map) {
  const paths = [];
  for (const { prefix, dirs } of map) {
    if (fqcn.startsWith(prefix)) {
      const rest = fqcn.slice(prefix.length).replace(/\\/g, '/');
      for (const dir of dirs) paths.push(dir ? `${dir}/${rest}.php` : `${rest}.php`);
    }
  }
  return paths;
}

async function treeFiles(git, rev) {
  const out = await git.raw(['ls-tree', '-r', '--name-only', rev]);
  return new Set(out.split('\n').filter(Boolean));
}

// Classes referenced by the lines the commit ADDS that exist neither on the release branch nor in
// the commit itself. PSR-4 (composer.json) maps a class to its path; with no mapping the tree is
// scanned for a file with the class's name, and a class whose namespace root isn't the project's
// (a vendor class) is not reported: it can't be verified from here.
// Returns { missing: [{ name, expected }], known: [name] }
async function findMissingSymbols(git, { delta, commitHash }) {
  const refs = extractClassReferences(netAddedLines(delta));
  if (refs.length === 0) return { missing: [], known: [] };

  const map = await readPsr4Map(git);
  const present = await treeFiles(git, 'HEAD');
  const added = new Set((await git.raw(['diff-tree', '--no-commit-id', '--name-only', '-r', '--diff-filter=A', commitHash])).split('\n').filter(Boolean));
  const projectRoots = new Set(map.map(({ prefix }) => prefix.split('\\')[0]).filter(Boolean));
  const missing = [];
  const known = [];

  for (const name of refs) {
    const expected = psr4Paths(name, map);
    const suffix = `${name.replace(/\\/g, '/')}.php`;
    const basename = `${name.split('\\').pop()}.php`;
    let exists;
    let isAdded;
    if (expected.length > 0) {
      exists = expected.some(file => present.has(file));
      isAdded = expected.some(file => added.has(file));
    } else {
      const matches = (files) => [...files].some(file => file === suffix || file.endsWith(`/${suffix}`) || path.posix.basename(file) === basename);
      exists = matches(present);
      isAdded = matches(added);
      if (!exists && !isAdded && !projectRoots.has(name.split('\\')[0])) {
        continue; // vendor / framework class: not verifiable here
      }
    }
    if (exists) {
      known.push(name);
    } else if (!isAdded) {
      missing.push({ name, expected: expected[0] || suffix });
    }
  }
  return { missing, known };
}

// ---- input for the prompt -------------------------------------------------------------------

function readConventions(cwd) {
  const parts = [];
  for (const name of CONVENTION_FILES) {
    const text = readWorkingFile(cwd, name);
    if (text && text.trim() !== '') {
      parts.push(`### ${name}\n${text.length > CONVENTIONS_LIMIT ? `${text.slice(0, CONVENTIONS_LIMIT)}\n[...truncated]` : text}`);
    }
  }
  return parts.join('\n\n');
}

// "hash subject  [reason]" for each commit selected for the task (the closure), oldest first. Without
// a computed closure it is the commits being cherry-picked, which are the task's by definition.
function describeTaskClosure(closure, commits) {
  const entries = closure && closure.entries && closure.entries.length > 0
    ? closure.entries.map(entry => `${entry.hash.slice(0, 9)} ${entry.subject}  [${entry.reason}${entry.detail ? `: ${entry.detail}` : ''}]`)
    : commits.map(commit => `${commit.hash.slice(0, 9)} ${commit.message}  [selected]`);
  return capList(entries);
}

// What goes to the provider is bounded: a closure of hundreds of commits would send their subjects
// (and, with the file lists of other tasks, more than the conflict needs) on every call
const CLOSURE_LIST_LIMIT = 60;
function capList(entries) {
  if (entries.length <= CLOSURE_LIST_LIMIT) return entries.join('\n');
  return `${entries.slice(0, CLOSURE_LIST_LIMIT).join('\n')}\n(...and ${entries.length - CLOSURE_LIST_LIMIT} more commits not listed)`;
}

function describeAlreadyOnBase(closure) {
  const entries = (closure && closure.alreadyOnBase) || [];
  return entries.length > 0 ? capList(entries.map(entry => `${entry.hash.slice(0, 9)} ${entry.subject}`)) : '(none)';
}

const isBinary = (text) => typeof text === 'string' && text.includes('\0');

// Values for every placeholder of the conflict prompt, for one file of the commit being applied
// (`commits[index]`), plus the data the caller needs to decide (`ours`, `checks`).
async function buildConflictInput({ git, cwd, taskId, baseBranch, commits, index, file, closure = null, arbiterBranch = null }) {
  const commit = commits[index];
  const hash = commit.hash;
  const [ours, theirs, delta, fullMessage] = await Promise.all([
    readBlob(git, 'HEAD', file.path),
    readBlob(git, hash, file.path),
    git.raw(['diff', `${hash}^`, hash, '--', file.path]),
    git.raw(['log', '-1', '--format=%B', hash])
  ]);
  const conflicted = readWorkingFile(cwd, file.path);

  const following = [];
  for (const later of commits.slice(index + 1)) {
    const touched = (await git.raw(['diff-tree', '--no-commit-id', '--name-only', '-r', later.hash])).split('\n');
    if (touched.includes(file.path)) {
      following.push(`${later.hash.slice(0, 9)} ${later.message}`);
    }
  }

  const orphan = findOrphanHunks(delta, ours);
  const symbols = await findMissingSymbols(git, { delta, commitHash: hash });
  const arbiter = await describeArbiter({ git, branch: arbiterBranch, filePath: file.path, ours, base: arbiterBranch ? await readBlob(git, `${hash}^`, file.path) : null, theirs });

  return {
    ours,
    theirs,
    conflicted,
    delta,
    checks: { orphan, missing: symbols.missing },
    values: {
      taskId,
      baseBranch,
      commitHash: hash.slice(0, 9),
      commitSubject: commit.message,
      filePath: file.path,
      conflictType: describeConflictType(file.code),
      commitMessage: fullMessage.trim(),
      commitDelta: delta,
      oursContent: ours === null ? '(the file does not exist on the release branch)' : ours,
      conflictedContent: conflicted === null ? '(no file in the working tree)' : (/^(<{7}|>{7})/m.test(conflicted) ? conflicted : `(no conflict markers: ${describeConflictType(file.code)})`),
      theirsContent: theirs === null ? '(the file does not exist in the commit)' : theirs,
      missingSymbols: symbols.missing.length > 0 ? symbols.missing.map(({ name, expected }) => `- ${name} (expected at ${expected})`).join('\n') : '(none)',
      anchorCheck: describeOrphans(orphan),
      knownSymbols: symbols.known.length > 0 ? symbols.known.join('\n') : '(none)',
      followingCommits: following.length > 0 ? following.join('\n') : '(none)',
      taskClosure: describeTaskClosure(closure, commits),
      commitsAlreadyOnBase: describeAlreadyOnBase(closure),
      arbiter,
      conventions: readConventions(cwd)
    }
  };
}

module.exports = {
  listUnmergedFiles,
  describeConflictType,
  readBlob,
  isBinary,
  parseHunks,
  findOrphanHunks,
  deltaAlreadyApplied,
  describeOrphans,
  extractClassReferences,
  netAddedLines,
  readPsr4Map,
  psr4Paths,
  treeFiles,
  findMissingSymbols,
  buildConflictInput
};
