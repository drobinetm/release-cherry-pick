'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { loadRange, equivalentOnBase } = require('./closure');
const { readBlob, findOrphanHunks, describeOrphans } = require('./conflict-context');
const { describeArbiter } = require('./arbiter-input');
const { isLockOrGeneratedFile } = require('../ai/conflict-result');
const { GitError } = require('../utils/errors');
const { commitWithContext } = require('./commit-context');

// "Snapshot" strategy: when the commits of a task cannot be applied one by one (renamed or moved
// trees, intermediate states that don't exist on the base), apply the FINAL state of the files they
// touch instead, as a 3-way merge against the base, keeping only the task's own hunks:
//   synthetic = the file at the branch point + the deltas of the selected commits that touch it, one
//               after the other (so other tasks' hunks in shared files never come along)
//   result    = 3-way merge of (release version, branch-point version, synthetic)
// Clean results are written; the rest (wiring files, where both sides changed) go to `resolveFile`
// (the AI, when authorized) or stop the snapshot. Deterministic apart from that.

// Paths come from git, but nothing is written outside the working tree whatever they say
const isInside = (root, target) => target.startsWith(`${path.resolve(root)}${path.sep}`);
const isBinary = (text) => typeof text === 'string' && text.includes('\0');

// histogram aligns the repeated lines of markup and scripts (closing tags, braces) by their unique neighbours: on a real 3,000-line Blade
// view the default diff produced 606 conflicting lines in 3 regions, histogram 50 lines in 2 (the ones that are really in conflict)
const MERGE_FILE_ARGS = ['merge-file', '-p', '--diff-algorithm=histogram', '-L', 'release', '-L', 'base', '-L', 'task'];

function gitMergeFile(cwd, ours, base, theirs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcp-snapshot-'));
  try {
    const files = [ours, base, theirs].map((content, index) => {
      const file = path.join(dir, String(index));
      fs.writeFileSync(file, content);
      return file;
    });
    const run = spawnSync('git', [...MERGE_FILE_ARGS, ...files], { cwd, encoding: 'utf8', maxBuffer: 1 << 28 });
    if (run.status === null || run.status < 0) {
      return { content: run.stdout || '', conflict: true };
    }
    return { content: run.stdout, conflict: run.status > 0 };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 3-way merge of strings, where null means "the file does not exist"
function merge3(cwd, ours, base, theirs) {
  if (ours === theirs) return { content: ours, conflict: false };
  if (ours === base) return { content: theirs, conflict: false };
  if (theirs === base) return { content: ours, conflict: false };
  // added or deleted on one side while the other changed it: nothing to merge line by line
  if (ours === null || base === null || theirs === null || isBinary(ours) || isBinary(theirs) || isBinary(base)) {
    return { content: ours, conflict: true };
  }
  return gitMergeFile(cwd, ours, base, theirs);
}

function unifiedDiff(cwd, before, after) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcp-snapshot-'));
  try {
    const a = path.join(dir, 'before');
    const b = path.join(dir, 'after');
    fs.writeFileSync(a, before || '');
    fs.writeFileSync(b, after || '');
    const out = spawnSync('git', ['diff', '--no-index', '--no-color', '--', a, b], { cwd, encoding: 'utf8' }).stdout || '';
    // The temporary directory is random: keep it out of the text, so the same input always renders the same prompt (a host run
    // that is resumed compares prompts to reuse its answers)
    return out.split(`${dir.replace(/^\/+/, '')}/`).join('');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function changedFiles(git, hash) {
  const out = await git.raw(['diff-tree', '--no-commit-id', '--name-status', '-r', hash]);
  return out.split('\n').filter(line => line.includes('\t')).map(line => {
    const parts = line.split('\t');
    return { status: parts[0][0], path: parts[parts.length - 1] };
  });
}

// `git` is on the release branch (the base of the snapshot). `resolveFile({ filePath, input })` is
// the AI step for files that cannot be merged cleanly and returns { entry } | { stop } (see
// resolveFileWithAi), or is null when the AI is not authorized.
// Returns { success, files: [{ path, action }], wiring: [path], aiEntries, reason, stop }.
async function applySnapshot({ git, cwd, sourceRef, stagingBranch, taskId, baseBranch, selected, closure = null, resolveFile = null, arbiterBranch = null }) {
  const range = await loadRange(git, sourceRef, stagingBranch);
  const equivalent = await equivalentOnBase(git, sourceRef, stagingBranch);
  const selectedHashes = new Set(selected.map(commit => commit.hash));
  const inRange = range.filter(commit => selectedHashes.has(commit.hash)).map(commit => commit.hash);
  // commits given from elsewhere come last, in the order given
  const ordered = [...inRange, ...selected.map(commit => commit.hash).filter(hash => !inRange.includes(hash) && !equivalent.has(hash))];

  const perFile = new Map();
  for (const hash of ordered) {
    for (const change of await changedFiles(git, hash)) {
      if (isLockOrGeneratedFile(change.path)) continue;
      if (!perFile.has(change.path)) perFile.set(change.path, []);
      perFile.get(change.path).push(hash);
    }
  }

  const mergeBase = (await git.raw(['merge-base', sourceRef, `origin/${stagingBranch}`])).trim();
  const result = { success: false, files: [], wiring: [], aiEntries: [], reason: null, stop: null };
  const conflicts = [];

  for (const [file, hashes] of [...perFile].sort((a, b) => a[0].localeCompare(b[0]))) {
    const baseContent = await readBlob(git, mergeBase, file);
    let synthetic = baseContent;
    let syntheticConflict = false;
    for (const hash of hashes) {
      const before = await readBlob(git, `${hash}^`, file);
      const after = await readBlob(git, hash, file);
      if (before === after) continue;
      const step = merge3(cwd, synthetic, before, after);
      synthetic = step.content;
      if (step.conflict) { syntheticConflict = true; break; }
    }

    const release = await readBlob(git, 'HEAD', file);
    const merged = syntheticConflict ? { content: synthetic, conflict: true } : merge3(cwd, release, baseContent, synthetic);

    if (!merged.conflict) {
      if (merged.content === null) {
        if (release !== null) {
          await git.raw(['rm', '-f', '--', file]);
          result.files.push({ path: file, action: 'delete' });
        }
      } else if (merged.content !== release) {
        const target = path.resolve(cwd, file);
        if (!isInside(cwd, target)) {
          throw new GitError(`Refusing to write ${file}: it resolves outside the repository`);
        }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, merged.content, 'utf8');
        await git.raw(['add', '--', file]);
        result.files.push({ path: file, action: release === null ? 'add' : 'merge' });
      }
    } else {
      conflicts.push({ file, release, baseContent, synthetic, marked: syntheticConflict || synthetic === null || release === null ? null : merged.content });
    }
  }

  result.wiring = conflicts.map(item => item.file);
  if (conflicts.length > 0) {
    if (!resolveFile) {
      result.reason = `${conflicts.length} file(s) changed on both sides and need to be merged by hand or by the AI: ${result.wiring.join(', ')}`;
      return result;
    }
    const subjects = closure && closure.entries ? closure.entries.map(entry => `${entry.hash.slice(0, 9)} ${entry.subject}  [${entry.reason}]`).join('\n') : selected.map(commit => `${commit.hash.slice(0, 9)} ${commit.message}`).join('\n');
    const onBase = closure && closure.alreadyOnBase && closure.alreadyOnBase.length > 0 ? closure.alreadyOnBase.map(item => `${item.hash.slice(0, 9)} ${item.subject}`).join('\n') : '(none)';
    const done = [];
    for (const item of conflicts) {
      const delta = unifiedDiff(cwd, item.baseContent, item.synthetic);
      const orphan = findOrphanHunks(delta, item.release);
      const input = {
        ours: item.release,
        theirs: item.synthetic,
        conflicted: item.marked,
        delta,
        checks: { orphan: { total: orphan.total, orphans: [] }, missing: [] },
        values: {
          taskId,
          baseBranch: baseBranch || stagingBranch,
          commitHash: 'snapshot',
          commitSubject: `final state of ${taskId}'s files (snapshot strategy)`,
          filePath: item.file,
          conflictType: 'snapshot: 3-way merge of the task\'s final state onto the release branch',
          commitMessage: `The commits of ${taskId} could not be applied one by one, so the final state of the files they touch is merged instead. THEIRS below is the file at the branch point plus ONLY the selected commits' changes.`,
          commitDelta: delta,
          oursContent: item.release === null ? '(the file does not exist on the release branch)' : item.release,
          conflictedContent: item.marked === null ? '(no conflict markers: the file was added or deleted on one side)' : item.marked,
          theirsContent: item.synthetic === null ? '(the task deletes the file)' : item.synthetic,
          missingSymbols: '(none)',
          anchorCheck: describeOrphans(orphan),
          knownSymbols: '(none)',
          followingCommits: '(none)',
          taskClosure: subjects,
          commitsAlreadyOnBase: onBase,
          arbiter: await describeArbiter({ git, branch: arbiterBranch, filePath: item.file, ours: item.release, base: item.baseContent === undefined ? null : item.baseContent, theirs: item.synthetic }),
          conventions: ''
        }
      };
      const outcome = await resolveFile({ filePath: item.file, input, done });
      if (outcome.stop) {
        result.reason = outcome.stop.reason || 'the AI could not merge the task\'s final state';
        result.stop = outcome.stop;
        return result;
      }
      done.push(outcome.entry);
      result.files.push({ path: item.file, action: outcome.entry.action });
      result.aiEntries.push(outcome.entry);
    }
  }

  const staged = (await git.raw(['diff', '--cached', '--name-only'])).trim();
  if (staged === '') {
    result.reason = 'the final state of the task\'s files is already on the release branch';
    return result;
  }
  await commitWithContext(git, `[${taskId}] snapshot of the task's final state (${result.files.length} file(s))`);
  result.success = true;
  return result;
}

module.exports = { MERGE_FILE_ARGS, applySnapshot, merge3, unifiedDiff, isInside, isBinary };
