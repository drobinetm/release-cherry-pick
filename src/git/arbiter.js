'use strict';

// DEVELOP AS ARBITER (read-only). A task branch and staging both moved away from their common base, so releasing the branch onto
// staging conflicts. When the branch was already merged into develop, develop holds the version somebody reconciled: if it contains
// what BOTH sides added to a conflicting region, that is the evidence for resolving it; if it lacks one side, a person decides.
// Nothing here writes: it compares content (never SHAs, staging's cherry-picks have other ones) and classifies each conflict region.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const normalize = line => line.trim().replace(/\s+/g, ' ');
// Lines that say nothing about a change: braces, closers, comment fences, very short ones
const isTrivial = line => line.length < 4 || /^[{}();,[\]*/]+$/.test(line);

// A 3-way merge (staging = ours, branch = theirs) with the base shown in the markers
function mergeWithBase(ours, base, theirs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcp-arbiter-'));
  try {
    const files = ['ours', 'base', 'theirs'].map(name => path.join(dir, name));
    [ours, base, theirs].forEach((content, i) => fs.writeFileSync(files[i], content));
    const run = spawnSync('git', ['merge-file', '-p', '--diff3', '--diff-algorithm=histogram', '-L', 'ours', '-L', 'base', '-L', 'theirs', ...files], { encoding: 'utf8', maxBuffer: 1 << 28 });
    if (run.status === null || run.status < 0) return { error: 'git merge-file failed', text: '' };
    return { text: run.stdout, conflicts: run.status };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// The conflict regions of a diff3 merge: [{ ours, base, theirs }] (arrays of lines)
function parseRegions(text) {
  const lines = text.split('\n');
  const regions = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('<<<<<<< ours')) continue;
    const region = { ours: [], base: [], theirs: [] };
    let side = region.ours;
    for (i++; i < lines.length && !lines[i].startsWith('>>>>>>> theirs'); i++) {
      if (lines[i].startsWith('||||||| base')) side = region.base;
      else if (lines[i] === '=======') side = region.theirs;
      else side.push(lines[i]);
    }
    regions.push(region);
  }
  return regions;
}

// What a side ADDED to the region: its meaningful lines that the base does not have
function addedLines(side, base) {
  const known = new Set(base.map(normalize));
  return side.map(normalize).filter(line => !known.has(line) && !isTrivial(line));
}

// What a side REMOVED from the region: meaningful base lines it no longer has
function removedLines(side, base) {
  const kept = new Set(side.map(normalize));
  return base.map(normalize).filter(line => !kept.has(line) && !isTrivial(line));
}

// Classifies one region against develop's lines. A side's evidence is what it added (must be in develop) and what it removed
// (must NOT be in develop: develop kept it otherwise). Statuses:
//   develop-has-both   both sides have evidence, all of it agrees with develop, close together, nothing else in between: develop's
//                      text is the resolution
//   develop-has-both-with-extras  same, but develop carries other lines in that span (other work): evidence only, not verbatim
//   develop-consistent only one side changed anything meaningful, and develop agrees with it
//   develop-lacks-theirs / develop-lacks-ours  develop agrees with one side and has none of the other's: a person decides
//   develop-partial    some of the evidence agrees
//   not-in-develop     none does
//   no-evidence        neither side changed a meaningful line
function sideState(side, base, developNorm) {
  const added = addedLines(side, base);
  const removed = removedLines(side, base);
  const positions = added.map(line => developNorm.indexOf(line)).filter(p => p >= 0);
  const removedKept = removed.filter(line => developNorm.includes(line)).length;
  return {
    added: added.length, inDevelop: positions.length, removed: removed.length, removedKept, positions,
    evidence: added.length + removed.length > 0,
    complete: positions.length === added.length && removedKept === 0,
    anyAgrees: positions.length > 0 || (removed.length > 0 && removedKept < removed.length)
  };
}

function classifyRegion(region, developLines) {
  const developNorm = developLines.map(normalize);
  const ours = sideState(region.ours, region.base, developNorm);
  const theirs = sideState(region.theirs, region.base, developNorm);
  const view = state => ({ added: state.added, inDevelop: state.inDevelop, removed: state.removed, removedKept: state.removedKept });
  const summary = { ours: view(ours), theirs: view(theirs) };
  if (!ours.evidence && !theirs.evidence) return { status: 'no-evidence', ...summary };

  const needed = [ours, theirs].filter(state => state.evidence);
  if (needed.every(state => state.complete)) {
    const all = needed.flatMap(state => state.positions);
    if (all.length === 0) return { status: 'develop-consistent', ...summary };
    const from = Math.min(...all);
    const to = Math.max(...all);
    const regionSize = region.ours.length + region.theirs.length;
    if (to - from + 1 > 2 * regionSize + 5) return { status: 'develop-partial', ...summary, note: 'the lines are in develop but far apart' };
    const known = new Set([...region.ours, ...region.theirs, ...region.base].map(normalize));
    const extras = developNorm.slice(from, to + 1).filter(line => line && !isTrivial(line) && !known.has(line)).length;
    const result = { developLines: [from + 1, to + 1], text: developLines.slice(from, to + 1).join('\n') };
    if (needed.length === 1) return { status: 'develop-consistent', ...summary, ...result };
    return { status: extras === 0 ? 'develop-has-both' : 'develop-has-both-with-extras', ...summary, extras, ...result };
  }
  if (needed.length === 2) {
    if (ours.complete && !theirs.anyAgrees) return { status: 'develop-lacks-theirs', ...summary };
    if (theirs.complete && !ours.anyAgrees) return { status: 'develop-lacks-ours', ...summary };
  }
  return { status: needed.some(state => state.anyAgrees) ? 'develop-partial' : 'not-in-develop', ...summary };
}

// One file: merge staging (ours) and the branch (theirs) from their base; every conflict region is classified.
// null content = the file does not exist on that side (nothing to merge line by line: reported as a whole-file conflict).
function arbitrateFile({ ours, base, theirs, develop }) {
  if (ours === null || base === null || theirs === null || develop === null) {
    return { conflict: ours !== theirs, regions: [], note: develop === null ? 'the file is not on develop' : 'added or deleted on one side' };
  }
  if (ours === theirs || ours === base || theirs === base) return { conflict: false, regions: [] };
  const merged = mergeWithBase(ours, base, theirs);
  if (merged.error) return { conflict: true, regions: [], note: merged.error };
  if (!merged.conflicts) return { conflict: false, regions: [] };
  const developLines = develop.split('\n');
  return { conflict: true, regions: parseRegions(merged.text).map(region => ({ lines: { ours: region.ours.length, theirs: region.theirs.length }, ...classifyRegion(region, developLines) })) };
}

module.exports = { arbitrateFile, classifyRegion, parseRegions, mergeWithBase, addedLines };
