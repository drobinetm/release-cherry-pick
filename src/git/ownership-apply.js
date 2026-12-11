'use strict';

const fs = require('fs');
const path = require('path');
const { readBlob, findOrphanHunks, describeOrphans } = require('./conflict-context');
const { applyHunk } = require('./hunks');
const { merge3, unifiedDiff, isInside, isBinary } = require('./snapshot');
const { GitError } = require('../utils/errors');

// File-ownership strategy, apply side (see ownership.js for how the sets are computed). The code here only
// PREPARES and VERIFIES: whatever does not merge cleanly (an owned file that also changed on the release
// branch, a shared-file hunk that does not apply) is handed to `resolveFile` — the same AI conflict flow the
// commits and the snapshot use — or, without authorization, stops the task as a conflict for a human.
//   owned file  = the task's version of the file (tip, minus other tasks' changes), 3-way merged onto the release
//   shared file = the file at the branch point + only the task's hunks, 3-way merged onto the release

const LIST_LIMIT = 60;

function describeOwnership(ownership) {
  const owned = [...ownership.owned.keys()].sort();
  const shared = [...ownership.shared].sort((a, b) => a[0].localeCompare(b[0])).map(([file, item]) => [
    file,
    ...item.hunks.map(entry => `  - ${entry.hunk.header} (commit ${entry.commit.slice(0, 9)} ${entry.subject}) — ${entry.why}`)
  ].join('\n'));
  const leftOut = ownership.leftOut.map(item => `${item.file} — ${item.reason}`);
  const cut = (items, limit) => (items.length > limit ? [...items.slice(0, limit), `... and ${items.length - limit} more`] : items);
  return {
    ownedFiles: owned.length > 0 ? cut(owned, 200).join('\n') : '(none)',
    sharedFiles: shared.length > 0 ? cut(shared, LIST_LIMIT).join('\n') : '(none)',
    leftOut: leftOut.length > 0 ? cut(leftOut, LIST_LIMIT).join('\n') : '(none)'
  };
}

// The task's own changes to a file as a unified-diff-like text (its hunks, grouped by commit in history order)
function hunksAsDelta(hunks, order) {
  const sorted = [...hunks].sort((x, y) => (order.get(x.commit) ?? 0) - (order.get(y.commit) ?? 0));
  const out = [];
  let current = null;
  for (const entry of sorted) {
    if (entry.commit !== current) {
      out.push(`# commit ${entry.commit.slice(0, 9)} ${entry.subject}`);
      current = entry.commit;
    }
    out.push(entry.hunk.header, ...entry.hunk.lines.map(line => `${line.type}${line.text}`));
  }
  return `${out.join('\n')}\n`;
}

function writeFile(cwd, file, content) {
  const target = path.resolve(cwd, file);
  if (!isInside(cwd, target)) throw new GitError(`Refusing to write ${file}: it resolves outside the repository`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
}

// `git` is on the release branch. Returns { success, files, wiring, aiEntries, reason, stop, owned, shared }.
async function applyOwnership({ git, cwd, sourceRef, stagingBranch, taskId, baseBranch, ownership, closure = null, resolveFile = null }) {
  const mergeBase = (await git.raw(['merge-base', sourceRef, `origin/${stagingBranch}`])).trim();
  const result = { success: false, files: [], wiring: [], aiEntries: [], notApplicable: [], reason: null, stop: null, owned: ownership.owned.size, shared: ownership.shared.size };
  const conflicts = [];

  // What each file should look like for the task
  const targets = [];
  for (const [file] of ownership.owned) targets.push({ file, kind: 'owned' });
  for (const [file, item] of ownership.shared) targets.push({ file, kind: 'shared', hunks: item.hunks });
  targets.sort((a, b) => a.file.localeCompare(b.file));

  for (const target of targets) {
    const { file, kind } = target;
    const baseContent = await readBlob(git, mergeBase, file);
    const release = await readBlob(git, 'HEAD', file);
    let synthetic;
    let unapplied = [];

    // ADD/ADD: the base and the branch each introduced the file (absent at the branch point), so there is no BASE
    // to apply hunks on: a 2-way merge of the release version and the branch's tip version, for the AI or a person
    if (kind === 'shared' && baseContent === null && release !== null && ownership.addAdd && ownership.addAdd.has(file)) {
      const tip = await readBlob(git, sourceRef, file);
      if (tip === null) {
        result.notApplicable.push({ commit: target.hunks[0].commit, file, reason: 'the file does not exist on the task branch tip' });
        continue;
      }
      if (tip === release) continue; // the release already has exactly the branch's version
      const marked = merge3(cwd, release, '', tip);
      conflicts.push({ file, kind: 'addadd', release, baseContent: null, synthetic: tip, marked: marked.conflict ? marked.content : null, unapplied: [], hunks: target.hunks });
      continue;
    }

    if (kind === 'owned') {
      synthetic = await ownership.stateContent(file);
    } else {
      synthetic = baseContent;
      const ordered = [...target.hunks].sort((a, b) => (ownership.order.get(a.commit) ?? 0) - (ownership.order.get(b.commit) ?? 0));
      for (const entry of ordered) {
        const step = applyHunk(synthetic === null ? '' : synthetic, entry.hunk);
        if (step.applied) synthetic = step.content;
        else {
          unapplied.push(`${entry.hunk.header} of ${entry.commit.slice(0, 9)}: ${step.reason}`);
          result.notApplicable.push({ commit: entry.commit, file, reason: step.reason });
        }
      }
      // Never present a hunk that could not be located as "the task deletes the file": show the branch's version
      if (synthetic === null && unapplied.length > 0) synthetic = await readBlob(git, sourceRef, file);
    }

    // Binary files can't be merged as text: take them whole only when the release has nothing of its own there
    if (isBinary(synthetic)) {
      if (release === null || release === baseContent) {
        await git.raw(['checkout', sourceRef, '--', file]);
        result.files.push({ path: file, action: release === null ? 'add' : 'merge' });
      } else {
        conflicts.push({ file, kind, release, baseContent, synthetic, marked: null, unapplied });
      }
      continue;
    }

    const merged = unapplied.length > 0 ? { content: synthetic, conflict: true } : merge3(cwd, release, baseContent, synthetic);
    if (merged.conflict) {
      conflicts.push({ file, kind, release, baseContent, synthetic, marked: unapplied.length > 0 || synthetic === null || release === null ? null : merged.content, unapplied, hunks: target.hunks });
    } else if (merged.content === null) {
      if (release !== null) {
        await git.raw(['rm', '-f', '--', file]);
        result.files.push({ path: file, action: 'delete' });
      }
    } else if (merged.content !== release) {
      writeFile(cwd, file, merged.content);
      await git.raw(['add', '--', file]);
      result.files.push({ path: file, action: release === null ? 'add' : 'merge' });
    }
  }

  result.wiring = conflicts.map(item => item.file);
  if (conflicts.length > 0) {
    if (!resolveFile) {
      result.reason = `${conflicts.length} file(s) changed on both sides or have hunks that do not apply, and need to be merged by hand or by the AI: ${result.wiring.join(', ')}`;
      return result;
    }
    const described = describeOwnership(ownership);
    const subjects = closure && closure.entries ? closure.entries.map(entry => `${entry.hash.slice(0, 9)} ${entry.subject}  [${entry.reason}]`).join('\n') : '(ownership strategy: no commit list)';
    const onBase = closure && closure.alreadyOnBase && closure.alreadyOnBase.length > 0 ? closure.alreadyOnBase.map(item => `${item.hash.slice(0, 9)} ${item.subject}`).join('\n') : '(none)';
    const done = [];
    for (const item of conflicts) {
      const delta = item.kind === 'addadd' ? hunksAsDelta(item.hunks, ownership.order) : unifiedDiff(cwd, item.baseContent, item.synthetic);
      const orphan = findOrphanHunks(delta, item.release);
      const what = item.kind === 'owned'
        ? 'owned file: the whole file belongs to the task, but the release branch also changed it'
        : item.kind === 'addadd'
          ? 'add/add (independent versions): the release branch and the task branch each introduced this file, there is no common BASE; THEIRS is the task branch tip version and the COMMIT DELTA is what the task\'s own commits changed in it'
          : 'shared file: only the listed hunks belong to the task; THEIRS is the branch point plus those hunks alone';
      const input = {
        ours: item.release,
        theirs: item.synthetic,
        conflicted: item.marked,
        delta,
        checks: { orphan: { total: orphan.total, orphans: [] }, missing: [] },
        values: {
          taskId,
          baseBranch: baseBranch || stagingBranch,
          commitHash: 'ownership',
          commitSubject: `files of ${taskId} (file-ownership strategy)`,
          filePath: item.file,
          conflictType: item.kind === 'addadd' ? `add/add (independent versions) — ${what}` : `ownership: 3-way merge of the task's version of the file onto the release branch (${what})`,
          commitMessage: `The files of ${taskId} are applied by ownership instead of commit by commit.${item.kind === 'addadd' ? ' This file was introduced independently on both sides (no BASE): keep what exists only in OURS and carry over only what the COMMIT DELTA adds.' : ''}${item.unapplied.length > 0 ? ` These hunks did not apply to the branch-point version: ${item.unapplied.join('; ')}.` : ''}`,
          commitDelta: delta,
          oursContent: item.release === null ? '(the file does not exist on the release branch)' : item.release,
          conflictedContent: item.marked === null ? '(no conflict markers: the file was added or deleted on one side, or a hunk did not apply)' : item.marked,
          theirsContent: item.synthetic === null ? '(the file does not exist on the task branch)' : item.synthetic,
          missingSymbols: '(none)',
          anchorCheck: describeOrphans(orphan),
          knownSymbols: '(none)',
          followingCommits: '(none)',
          taskClosure: subjects,
          commitsAlreadyOnBase: onBase,
          ownedFiles: described.ownedFiles,
          sharedFiles: described.sharedFiles,
          leftOut: described.leftOut,
          conventions: ''
        }
      };
      const outcome = await resolveFile({ filePath: item.file, input, done });
      if (outcome.stop) {
        result.reason = outcome.stop.reason || "the AI could not merge the task's files";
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
    result.reason = "the task's files are already on the release branch";
    return result;
  }
  await git.commit(`[${taskId}] files of the task (${ownership.owned.size} owned, ${ownership.shared.size} shared with only the task's hunks)`);
  result.success = true;
  return result;
}

// What the MR description and the summary say about an ownership release
function buildOwnershipReport(ownership, applied) {
  const leftByReason = {};
  for (const item of ownership.leftOut) {
    const key = item.reason.replace(/\(.*\)/, '').trim();
    leftByReason[key] = (leftByReason[key] || 0) + 1;
  }
  return {
    files: applied.files.length,
    owned: ownership.owned.size,
    shared: [...ownership.shared].map(([file, item]) => ({ file, hunks: item.hunks.length, commits: [...new Set(item.hunks.map(entry => entry.commit.slice(0, 8)))] })),
    leftOut: ownership.leftOut.length,
    leftByReason,
    wiring: applied.wiring,
    addAdd: [...(ownership.addAdd || [])],
    notApplicable: applied.notApplicable || [],
    warnings: ownership.warnings.map(item => `${item.file}: ${item.commit.slice(0, 8)} ${item.reason}`),
    unresolved: ownership.unresolved.map(item => `${item.kind} ${item.name} (needed by ${item.file})`)
  };
}

module.exports = { applyOwnership, describeOwnership, buildOwnershipReport };
