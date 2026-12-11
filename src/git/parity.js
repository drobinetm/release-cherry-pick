'use strict';

const inquirer = require('inquirer');
const logger = require('../utils/logger');
const { createGit } = require('./instance');
const { isLockOrGeneratedFile } = require('../ai/conflict-result');
const { loadRange, equivalentOnBase } = require('./closure');
const { treeFiles, readPsr4Map, readBlob } = require('./conflict-context');
const { pathIndex, referencesOf } = require('./references');

const defaultGit = createGit();
const CHUNK = 200;

const lines = (text) => text.split('\n').map(line => line.trim()).filter(Boolean);

async function diffNames(git, args, files) {
  const names = new Set();
  for (let i = 0; i < files.length; i += CHUNK) {
    const out = await git.raw([...args, '--', ...files.slice(i, i + CHUNK)]);
    for (const name of lines(out)) names.add(name);
  }
  return names;
}

// Before anything is pushed: does the release branch end up where the source branch is, for the
// files the selected commits touched? Every difference must have a reason:
//   excluded     commits of the source branch that were deliberately left out touch the file
//   adapted      the AI rewrote the file for the base
//   base-moved   the base changed the file since the source branch was cut
// A difference with none of those is "unexplained": hunks may have been lost. It also checks that
// what the touched files reference exists on the release branch (Blade views, config files, project
// classes): a missing one is a hard failure, since the page or class would break.
//   returns { files, differing, explained: Map(file -> reason), unexplained: [file], missingReferences: [...] }
async function checkTreeParity({ git = defaultGit, releaseBranch, sourceRef, stagingBranch, selectedHashes, aiFiles = [] }) {
  const selected = new Set(selectedHashes);
  const touched = new Set();
  const filesOf = new Map();
  for (const hash of selected) {
    const names = lines(await git.raw(['diff-tree', '--no-commit-id', '--name-only', '-r', hash])).filter(name => !isLockOrGeneratedFile(name));
    filesOf.set(hash, names);
    for (const name of names) touched.add(name);
  }
  const files = [...touched].sort();
  const result = { files, differing: [], explained: new Map(), unexplained: [], missingReferences: [] };
  if (files.length === 0) return result;

  // Differences between the release branch and the source tip, restricted to those files
  result.differing = [...await diffNames(git, ['diff', '--name-only', releaseBranch, sourceRef], files)].sort();

  if (result.differing.length > 0) {
    const range = await loadRange(git, sourceRef, stagingBranch);
    const equivalent = await equivalentOnBase(git, sourceRef, stagingBranch);
    const excluded = range.filter(commit => !selected.has(commit.hash) && !equivalent.has(commit.hash));
    const adapted = new Set(aiFiles);
    // Selected commits that are not on the source branch (given by hash, or dependencies' picks from
    // another branch) change files the source tip knows nothing about
    const inRange = new Set(range.map(commit => commit.hash));
    const foreign = [...selected].filter(hash => !inRange.has(hash));
    const mergeBase = (await git.raw(['merge-base', sourceRef, `origin/${stagingBranch}`])).trim();
    const baseMoved = await diffNames(git, ['diff', '--name-only', mergeBase, `origin/${stagingBranch}`], result.differing);

    for (const file of result.differing) {
      const reasons = [];
      const by = excluded.filter(commit => commit.files.includes(file));
      if (by.length > 0) reasons.push(`excluded commits touch it (${by.slice(0, 3).map(commit => commit.hash.slice(0, 8)).join(', ')}${by.length > 3 ? ', ...' : ''})`);
      const from = foreign.filter(hash => (filesOf.get(hash) || []).includes(file));
      if (from.length > 0) reasons.push(`includes commits from outside the source branch (${from.slice(0, 3).map(hash => hash.slice(0, 8)).join(', ')})`);
      if (adapted.has(file)) reasons.push('adapted by the AI');
      if (baseMoved.has(file)) reasons.push('the base changed it since the branch was cut');
      if (reasons.length > 0) result.explained.set(file, reasons.join('; '));
      else result.unexplained.push(file);
    }
  }

  // References of the touched files that nothing on the release branch provides
  const psr4 = await readPsr4Map(git, releaseBranch);
  const index = pathIndex(await treeFiles(git, releaseBranch));
  for (const file of files) {
    const content = await readBlob(git, releaseBranch, file);
    if (content === null) continue;
    for (const ref of referencesOf(file, content, psr4)) {
      if (!ref.satisfiedBy(index)) {
        result.missingReferences.push({ file, kind: ref.kind, name: ref.name, expected: ref.expected });
      }
    }
  }
  return result;
}

const askToAccept = async (message) => {
  const { acceptTreeDifferences } = await inquirer.prompt([{ type: 'confirm', name: 'acceptTreeDifferences', message, default: false }]);
  return acceptTreeDifferences;
};

// The release differs from the source in files nothing explains (hunks may be missing): say so and
// get a yes (`accept` = --accept-tree-differences, else the user is asked; default no). Returns
//   { accepted: true, note }  or  { accepted: false, blockedReason }
async function confirmUnexplainedDifferences({ taskId, unexplained, accept = false, ask = askToAccept }) {
  const list = unexplained.slice(0, 8).join(', ');
  logger.warn(`${taskId}: release differs from source in ${unexplained.length} file(s) with no explanation (hunks may be missing): ${list}`);
  const accepted = accept || await ask(`Release ${taskId} even though it differs from the source in ${unexplained.length} file(s)?`);
  if (!accepted) {
    return { accepted: false, blockedReason: `Release differs from source in ${unexplained.length} file(s) and was not confirmed: ${list}` };
  }
  return { accepted: true, note: `Release differs from source in ${unexplained.length} file(s), accepted by you: ${list}` };
}

module.exports = { checkTreeParity, confirmUnexplainedDifferences };
