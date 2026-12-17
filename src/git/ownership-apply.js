'use strict';

const fs = require('fs');
const path = require('path');
const { readBlob, findOrphanHunks, describeOrphans, readPsr4Map, psr4Paths, treeFiles } = require('./conflict-context');
const { applyHunk, added, removed } = require('./hunks');
const { describeArbiter } = require('./arbiter-input');
const { buildInvestigation } = require('./investigation');
const events = require('../utils/events');
const { importsOf, namespaceOf, qualify, constantsIn, definesConstant } = require('./ownership');
const { needsHuman } = require('../workflow/conflict-resolution');
const { merge3, unifiedDiff, isInside, isBinary } = require('./snapshot');
const { GitError } = require('../utils/errors');
const { commitWithContext } = require('./commit-context');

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

// Words that say nothing about whether a hunk made it into an answer
const COMMON = new Set(['return', 'public', 'private', 'protected', 'static', 'function', 'class', 'const', 'array', 'string', 'false', 'foreach', 'while', 'elseif', 'throw', 'namespace', 'extends', 'implements', 'interface', 'abstract', 'final', 'readonly', 'global', 'include', 'require', 'endif', 'endforeach', 'isset', 'empty']);

const WORD = /[A-Za-z_][\w.-]{4,}/g;
const wordsOf = (text) => new Set((String(text).match(WORD) || []).map(token => token.replace(/[.-]+$/, '')));

// What a hunk brings that OURS lacks: identifiers (constants, classes, methods, route/view names, config keys) and
// identifier-like strings (no spaces) of 12+ characters from its added lines. A hunk whose additions are all already
// in OURS promises nothing. The NET effect counts: what the file's final state on the source tip no longer has, or a
// later hunk of the same file removes, is not promised (a label corrected later, a fake replaced by the real class).
//   tip      the source tip version of the file (null: not known)
//   removedLater  Set of words removed by later task hunks of the file
function promisedIdentifiers(hunk, ours, { tip = null, removedLater = null } = {}) {
  const text = String(ours === null || ours === undefined ? '' : ours);
  const present = wordsOf(text);
  const tipText = tip === null || tip === undefined ? null : String(tip);
  const tipWords = tipText === null ? null : wordsOf(tipText);
  const ids = new Set();
  // What the hunk only moves or reformats (a line split in two, tabs turned into spaces) is not new: the same word on a removed line
  // of the hunk was already there
  const removedWords = wordsOf(removed(hunk).join('\n'));
  const consider = (token, inTip) => {
    if (removedWords.has(token)) return;
    if (removedLater && removedLater.has(token)) return;
    if (tipWords && !inTip) return;
    ids.add(token);
  };
  for (const rawLine of added(hunk)) {
    // Text for people (a label, a sentence in quotes) is not code: it can be corrected later, translated or reworded
    const line = rawLine.replace(/'[^'\n]*'|"[^"\n]*"/g, (literal) => (/^.[\w.:-]*.$/.test(literal) ? literal : "''"));
    for (const match of line.match(WORD) || []) {
      const token = match.replace(/[.-]+$/, '');
      if (token.length >= 5 && !COMMON.has(token.toLowerCase()) && !present.has(token)) consider(token, tipWords && tipWords.has(token));
    }
    for (const match of line.matchAll(/['"]([\w.:-]{12,})['"]/g)) if (!text.includes(match[1])) consider(match[1], tipText !== null && tipText.includes(match[1]));
  }
  return [...ids].slice(0, 12);
}

// Promised hunks whose identifiers are not in `content`: [{ commit, header, missing }]. `entries` are the task hunks of
// the file; they are taken in history order so that a later hunk can supersede an earlier one.
function missingPromised(entries, content, ours, { tip = null, order = null } = {}) {
  const text = content === null ? '' : String(content);
  const sorted = order ? [...entries].sort((a, b) => (order.get(a.commit) ?? 0) - (order.get(b.commit) ?? 0)) : entries;
  return sorted.map((entry, index) => {
    const removedLater = new Set();
    for (const later of sorted.slice(index + 1)) for (const line of removed(later.hunk)) for (const word of wordsOf(line)) removedLater.add(word);
    return { commit: entry.commit, header: entry.hunk.header, missing: promisedIdentifiers(entry.hunk, ours, { tip, removedLater }).filter(id => !text.includes(id)) };
  }).filter(item => item.missing.length > 0);
}

// "use X\Y;" lines an answer ADDED (not in OURS) for a project class that exists nowhere: not in the release tree, not an
// owned file, not defined by the answer itself. `exists(path)` tells whether a path is in the release tree or owned.
function unresolvedImports(content, ours, { psr4, exists }) {
  const before = importsOf(ours === null || ours === undefined ? '' : ours);
  const own = namespaceOf(content);
  const declared = new Set((String(content).match(/^\s*(?:final\s+|abstract\s+)?(?:class|interface|trait|enum)\s+(\w+)/gm) || []).map(line => line.trim().split(/\s+/).pop()));
  const missing = [];
  for (const [alias, fqcn] of importsOf(content)) {
    if (before.get(alias) === fqcn) continue;
    const paths = psr4Paths(fqcn, psr4);
    if (paths.length === 0) continue; // not a project class (vendor, framework): cannot be checked from here
    if (paths.some(candidate => exists(candidate))) continue;
    if (own && fqcn === `${own}\\${alias}` && declared.has(alias)) continue;
    missing.push(fqcn);
  }
  return missing;
}

// Whether `candidate` (a relative path) resolves to a place inside `cwd`
function isInsideRepo(cwd, candidate) {
  const rel = path.relative(cwd, path.resolve(cwd, candidate));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// Class constants (Roles::EXECUTIVE_ACCOUNT) the written files use that the class in the release tree does not define
async function findMissingConstants({ git, cwd, files }) {
  const psr4 = await readPsr4Map(git, 'HEAD');
  const missing = new Map();
  for (const file of files) {
    if (!file.endsWith('.php')) continue;
    const absolute = path.resolve(cwd, file);
    if (!fs.existsSync(absolute)) continue;
    const content = fs.readFileSync(absolute, 'utf8');
    const imports = importsOf(content);
    const namespace = namespaceOf(content);
    for (const { short, constant } of constantsIn(content)) {
      const className = qualify(short, imports, namespace);
      if (!className) continue;
      const target = psr4Paths(className, psr4).find(candidate => fs.existsSync(path.resolve(cwd, candidate)));
      if (!target) continue;
      if (definesConstant(fs.readFileSync(path.resolve(cwd, target), 'utf8'), constant)) continue;
      const key = `${className}::${constant}`;
      if (!missing.has(key)) missing.set(key, { constant, className, target, usedBy: file });
    }
  }
  return [...missing.values()];
}

// Puts a written file back as it is on the release branch (or removes it when the release has no such file)
async function restoreToBase(git, file) {
  let existed = true;
  try {
    await git.raw(['cat-file', '-e', `HEAD:${file}`]);
  } catch {
    existed = false;
  }
  if (existed) await git.raw(['checkout', 'HEAD', '--', file]);
  else await git.raw(['rm', '-f', '--ignore-unmatch', '--', file]);
}

// `git` is on the release branch. `resolveFile` is the AI step (null when it is not authorized). Every file is processed
// even when one needs a person: the result lists what was resolved and what is pending, and with `keepPartial` the
// resolved files are committed while the pending ones stay as on the base.
// Returns { success, partial, files, wiring (merged by the AI), pending [{ file, reason, questions }], aiEntries,
// notApplicable, reason, stop, owned, shared }.
async function applyOwnership({ git, cwd, sourceRef, stagingBranch, taskId, baseBranch, ownership, closure = null, resolveFile = null, keepPartial = false, decide = null, confirmDecisions = null, prefetch = null, arbiterBranch = null }) {
  const mergeBase = (await git.raw(['merge-base', sourceRef, `origin/${stagingBranch}`])).trim();
  const result = { success: false, partial: false, files: [], wiring: [], pending: [], aiEntries: [], notApplicable: [], reason: null, stop: null, owned: ownership.owned.size, shared: ownership.shared.size };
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
      conflicts.push({ file, kind: 'addadd', release, baseContent: null, synthetic: tip, tip, marked: marked.conflict ? marked.content : null, unapplied: [], hunks: target.hunks });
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

    // Hunks that do not apply onto the branch point (they come from intermediate commits): the model gets the
    // branch's tip version and the raw diffs of the providing commits, to port their intent onto OURS
    if (kind === 'shared' && unapplied.length > 0) {
      const tip = await readBlob(git, sourceRef, file);
      // conflict regions (release vs the branch tip, around the branch point) only so that a hunk patch can be numbered
      const regions = tip === null || release === null ? null : merge3(cwd, release, baseContent === null ? '' : baseContent, tip);
      conflicts.push({ file, kind, release, baseContent, synthetic: tip, tip, marked: regions && regions.conflict ? regions.content : null, unapplied, hunks: target.hunks, rawDelta: true });
      continue;
    }

    const merged = merge3(cwd, release, baseContent, synthetic);
    if (merged.conflict) {
      conflicts.push({ file, kind, release, baseContent, synthetic, tip: kind === 'shared' ? await readBlob(git, sourceRef, file) : null, marked: synthetic === null || release === null ? null : merged.content, unapplied, hunks: target.hunks });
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

  const stops = [];
  if (conflicts.length > 0 && !resolveFile) {
    for (const item of conflicts) result.pending.push({ file: item.file, reason: 'needs to be merged by hand or by the AI (changed on both sides, or hunks that do not apply)', questions: [] });
  } else if (conflicts.length > 0) {
    const described = describeOwnership(ownership);
    const subjects = closure && closure.entries ? closure.entries.map(entry => `${entry.hash.slice(0, 9)} ${entry.subject}  [${entry.reason}]`).join('\n') : '(ownership strategy: no commit list)';
    const onBase = closure && closure.alreadyOnBase && closure.alreadyOnBase.length > 0 ? closure.alreadyOnBase.map(item => `${item.hash.slice(0, 9)} ${item.subject}`).join('\n') : '(none)';
    const done = [];
    const undecided = [];

    const psr4 = await readPsr4Map(git, 'HEAD');
    const releaseFiles = await treeFiles(git, 'HEAD');
    // The candidate comes from a class name the model wrote: it is only probed on disk when it stays inside the repository
    const knownPath = (candidate) => releaseFiles.has(candidate) || ownership.owned.has(candidate) || (isInsideRepo(cwd, candidate) && fs.existsSync(path.resolve(cwd, candidate)));
    // Puts a file back as it is on the release branch
    const restore = async (item) => {
      if (item.release === null) await git.raw(['rm', '-f', '--ignore-unmatch', '--', item.file]);
      else await git.raw(['checkout', 'HEAD', '--', item.file]);
    };
    // The AI answer must carry what the task's hunks promise: a "resolved" that silently drops them is not accepted
    const resolveChecked = async (item, input, mode = {}) => {
      let outcome = await resolveFile({ filePath: item.file, input, done, ...mode });
      if (outcome.stop || !item.hunks || item.hunks.length === 0) return outcome;
      const check = () => {
        const written = path.resolve(cwd, item.file);
        const content = fs.existsSync(written) ? fs.readFileSync(written, 'utf8') : '';
        const problems = missingPromised(item.hunks, content, item.release, { tip: item.tip, order: ownership.order })
          .map(entry => ({ commit: entry.commit, header: entry.header, missing: entry.missing, text: `promised hunk ${entry.commit.slice(0, 9)} ${item.file} not present in the result: ${entry.missing.join(', ')}` }));
        for (const fqcn of unresolvedImports(content, item.release, { psr4, exists: knownPath })) {
          problems.push({ commit: '', header: '', missing: [fqcn], text: `the answer imports ${fqcn}, which does not exist on the release branch, in the owned files or in the answer` });
        }
        return problems;
      };
      let missing = check();
      if (missing.length === 0) return outcome;
      const feedback = (items) => items.map(entry => entry.text).join('; ');
      for (const entry of missing) events.emit({ event: 'check_failed', file: item.file, check: entry.commit ? 'promised hunks' : 'imports', message: entry.text });
      await restore(item);
      // The rejection feedback goes to the retry only: a later pass (decisive, or with the person's answer) starts clean
      const retryInput = { ...input, values: { ...input.values, commitMessage: `${input.values.commitMessage} YOUR PREVIOUS ANSWER WAS REJECTED: ${feedback(missing)}. Carry these over (adapted to OURS) or answer needs_human naming what you cannot port.` } };
      outcome = await resolveFile({ filePath: item.file, input: retryInput, done, ...mode, retry: true });
      if (outcome.stop) return outcome;
      missing = check();
      if (missing.length === 0) return outcome;
      await restore(item);
      return { stop: needsHuman(feedback(missing), { files: done, file: item.file, questions: missing.map(entry => (entry.commit ? `Where should ${entry.missing.join(', ')} (hunk ${entry.header} of ${entry.commit.slice(0, 9)}) go in ${item.file}?` : `Does ${entry.missing.join(', ')} really have to be imported in ${item.file}?`)) }) };
    };

    for (const item of conflicts) {
      const raw = item.kind === 'addadd' || item.rawDelta;
      const delta = raw ? hunksAsDelta(item.hunks, ownership.order) : unifiedDiff(cwd, item.baseContent, item.synthetic);
      const orphan = findOrphanHunks(delta, item.release);
      const what = item.kind === 'owned'
        ? 'owned file: the whole file belongs to the task, but the release branch also changed it'
        : item.kind === 'addadd'
          ? 'add/add (independent versions): the release branch and the task branch each introduced this file, there is no common BASE; THEIRS is the task branch tip version and the COMMIT DELTA is what the task\'s own commits changed in it'
          : item.rawDelta
            ? 'shared file: the task\'s hunks come from intermediate commits and do not apply literally; THEIRS is the task branch tip version (it also holds other work: carry over only the COMMIT DELTA) and the COMMIT DELTA is the raw diffs of the providing commits'
            : 'shared file: only the listed hunks belong to the task; THEIRS is the branch point plus those hunks alone';
      // Prefetch mode: the tool investigates FOR the model (symbol history, tip definitions, equivalents, migrations)
      let investigation = '(none)';
      if (prefetch && item.hunks && item.hunks.length > 0) {
        const symbols = [...new Set(item.hunks.flatMap(entry => promisedIdentifiers(entry.hunk, item.release)))].slice(0, 10);
        investigation = await buildInvestigation({
          git, sourceRef, stagingBranch, symbols, hunks: item.hunks, ours: item.release === null ? '' : item.release,
          ownedFiles: [...ownership.owned.keys()], maxBytes: prefetch.maxBytes
        });
      }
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
          commitMessage: `The files of ${taskId} are applied by ownership instead of commit by commit.${item.kind === 'addadd' ? ' This file was introduced independently on both sides (no BASE): keep what exists only in OURS and carry over only what the COMMIT DELTA adds.' : ''}${item.rawDelta ? ' These hunks are the task\'s intent; they may not apply literally to OURS, so port what they do, do not return OURS unchanged.' : ''}${item.unapplied.length > 0 ? ` These hunks did not apply to the branch-point version: ${item.unapplied.join('; ')}.` : ''}`,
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
          investigation,
          arbiter: await describeArbiter({ git, branch: arbiterBranch, filePath: item.file, ours: item.release, base: item.baseContent === undefined ? null : item.baseContent, theirs: item.synthetic }),
          conventions: ''
        }
      };
      const outcome = await resolveChecked(item, input);
      if (outcome.stop) {
        // Not the end: the rest of the files still get their turn, and the person sees everything at once
        result.pending.push({ file: item.file, reason: outcome.stop.reason || "the AI could not merge the task's files", questions: outcome.stop.questions || [], kind: outcome.stop.kind });
        stops.push(outcome.stop);
        // A missing prerequisite the model could not name is searched by what the task's hunks add: the missing-commits flow
        // looks for the commit that introduces it ("text:" needs are searched in the source history)
        if (outcome.stop.kind === 'needs_dependency' && !(outcome.stop.missingSymbols || []).length && !(outcome.stop.needsCommits || []).length && !(outcome.stop.missingFiles || []).length) {
          const wanted = [...new Set((item.hunks || []).flatMap(entry => promisedIdentifiers(entry.hunk, item.release, { tip: item.tip })))].slice(0, 5);
          outcome.stop.needsCommits = wanted.map(text => `text:${text}`);
        }
        // In decisive mode a missing prerequisite is delegated like a needs_human: the tip version has the block
        undecided.push({ item, input });
        continue;
      }
      done.push(outcome.entry);
      result.files.push({ path: item.file, action: outcome.entry.action });
      result.aiEntries.push(outcome.entry);
      result.wiring.push(item.file);
    }

    // A person may delegate what the model refused to decide: every pending file is shown at once, then each one
    // is decided by the model (with its own checks and one retry), answered by the person, left, or the task aborted
    if (undecided.length > 0 && decide) {
      const choices = await decide(undecided.map(({ item }) => {
        const pending = result.pending.find(entry => entry.file === item.file);
        return { file: item.file, reason: pending.reason, questions: pending.questions, kind: pending.kind };
      }));
      for (const { item, input } of undecided) {
        const choice = choices[item.file] || { mode: 'leave' };
        if (choice.mode === 'abort') {
          result.aborted = true;
          result.reason = 'aborted by the user';
          return result;
        }
        if (choice.mode !== 'decide' && choice.mode !== 'answer') continue;
        const mode = choice.mode === 'decide' ? { decisive: true } : { humanAnswer: choice.answer };
        const outcome = await resolveChecked(item, input, mode);
        const pending = result.pending.find(entry => entry.file === item.file);
        if (outcome.stop) {
          pending.reason = outcome.stop.reason || pending.reason;
          pending.questions = outcome.stop.questions && outcome.stop.questions.length > 0 ? outcome.stop.questions : pending.questions;
          continue;
        }
        result.pending.splice(result.pending.indexOf(pending), 1);
        done.push(outcome.entry);
        result.files.push({ path: item.file, action: outcome.entry.action });
        result.aiEntries.push(outcome.entry);
        result.wiring.push(item.file);
      }
      // What is still pending keeps its kind: a dependency stop (with its missing symbols) must not turn into a plain "needs a person"
      // ...but only while its file is still pending: one resolved in this step must not leave a stale stop behind
      const stillPending = new Set(result.pending.map(item => item.file));
      const dependencyStops = stops.filter(stop => stop.kind === 'needs_dependency' && stillPending.has(stop.file));
      const withDependency = new Set(dependencyStops.map(stop => stop.file));
      stops.length = 0;
      stops.push(...dependencyStops);
      for (const pending of result.pending) {
        if (!withDependency.has(pending.file)) stops.push({ resolved: false, kind: 'needs_human', reason: pending.reason, questions: pending.questions });
      }
    }
  }

  // ONE review of everything the model decided on its own, before the branch is finalised
  const decided = result.aiEntries.filter(entry => entry.decisive);
  if (decided.length > 0 && confirmDecisions) {
    const reviews = [];
    for (const entry of decided) {
      const item = conflicts.find(candidate => candidate.file === entry.path);
      const written = path.resolve(cwd, entry.path);
      const finalContent = entry.action === 'drop' || !fs.existsSync(written) ? '' : fs.readFileSync(written, 'utf8');
      reviews.push({ file: entry.path, report: entry.report, diff: unifiedDiff(cwd, item.release, finalContent) });
    }
    if (!(await confirmDecisions(reviews))) {
      for (const entry of decided) {
        await restoreToBase(git, entry.path);
        result.pending.push({ file: entry.path, reason: 'the AI decision was not confirmed', questions: [] });
        result.files = result.files.filter(file => file.path !== entry.path);
        result.wiring = result.wiring.filter(file => file !== entry.path);
      }
      result.aiEntries = result.aiEntries.filter(entry => !entry.decisive);
    }
  }

  if (result.pending.length > 0) {
    // A kept partial branch must not hold files that use a constant nobody defines: those go back to the base too
    if (keepPartial) {
      const missingNow = await findMissingConstants({ git, cwd, files: result.files.filter(item => item.action !== 'delete').map(item => item.path) });
      for (const usedBy of new Set(missingNow.map(item => item.usedBy))) {
        const used = missingNow.filter(item => item.usedBy === usedBy).map(item => `${item.className.split('\\').pop()}::${item.constant}`).join(', ');
        await restoreToBase(git, usedBy);
        result.pending.push({ file: usedBy, reason: `uses ${used}, which is not defined on the release branch`, questions: [] });
        result.files = result.files.filter(file => file.path !== usedBy);
        result.wiring = result.wiring.filter(file => file !== usedBy);
        result.aiEntries = result.aiEntries.filter(entry => entry.path !== usedBy);
      }
    }
    result.stop = stops.find(stop => stop.kind === 'needs_dependency') || stops[0] || null;
    result.reason = `${result.pending.length} file(s) need a person or more work: ${result.pending.map(item => item.file).join(', ')}`;
    if (keepPartial && (await git.raw(['diff', '--cached', '--name-only'])).trim() !== '') {
      await commitWithContext(git, `[${taskId}] files of the task (partial: ${result.pending.length} file(s) still pending)`);
      result.partial = true;
    }
    return result;
  }

  // Every symbol the written files use must exist in the release tree (a constant defined in a hunk that did not come)
  const missingConstants = await findMissingConstants({ git, cwd, files: result.files.filter(item => item.action !== 'delete').map(item => item.path) });
  if (missingConstants.length > 0) {
    result.reason = `missing on the release branch: ${missingConstants.map(item => `${item.className.split('\\').pop()}::${item.constant} (used by ${item.usedBy})`).join(', ')}`;
    result.stop = {
      resolved: false, kind: 'needs_dependency', reason: result.reason, questions: [],
      missingSymbols: missingConstants.map(item => item.constant), missingFiles: [], needsCommits: [],
      orphan: { total: 0, orphans: [] }, file: missingConstants[0].usedBy, files: []
    };
    return result;
  }

  const staged = (await git.raw(['diff', '--cached', '--name-only'])).trim();
  if (staged === '') {
    result.reason = "the task's files are already on the release branch";
    return result;
  }
  await commitWithContext(git, `[${taskId}] files of the task (${ownership.owned.size} owned, ${ownership.shared.size} shared with only the task's hunks)`);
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
    areas: Object.entries([...ownership.owned.keys()].filter(file => !file.startsWith('database/')).reduce((acc, file) => { const folder = file.split('/').slice(0, file.startsWith('packages/') ? 4 : 3).join('/').replace(/\.[a-z]+$/i, ''); acc[folder] = (acc[folder] || 0) + 1; return acc; }, {})).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([folder, count]) => ({ folder, count })),
    database: [...ownership.owned.keys()].filter(file => file.startsWith('database/')).sort(),
    pending: (applied.pending || []).map(item => item.file),
    addAdd: [...(ownership.addAdd || [])],
    notApplicable: applied.notApplicable || [],
    warnings: ownership.warnings.map(item => `${item.file}: ${item.commit.slice(0, 8)} ${item.reason}`),
    unresolved: ownership.unresolved.map(item => `${item.kind} ${item.name} (needed by ${item.file})`)
  };
}

module.exports = { isInsideRepo, applyOwnership, describeOwnership, buildOwnershipReport, promisedIdentifiers, missingPromised };
