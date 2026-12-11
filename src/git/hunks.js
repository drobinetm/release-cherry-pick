'use strict';

// Unified-diff hunks as data: parse them out of `git show` / `git log -p` output, find the ones that
// matter and apply a single hunk to a file's content without a working tree. Used to take only the
// task's own hunks of a file that other tasks edit too.

const RECORD = '\x1e';

// One file section of a patch -> { path, status, hunks: [{ header, oldStart, lines: [{ type, text }] }] }
function parseFilePatches(text) {
  const files = [];
  let file = null;
  let hunk = null;
  for (const raw of String(text).split('\n')) {
    if (raw.startsWith('diff --git ')) {
      const match = raw.match(/^diff --git a\/(.+) b\/(.+)$/);
      file = { path: match ? match[2] : raw.slice(11), status: 'M', hunks: [] };
      files.push(file);
      hunk = null;
    } else if (!file) {
      continue;
    } else if (raw.startsWith('new file mode')) {
      file.status = 'A';
    } else if (raw.startsWith('deleted file mode')) {
      file.status = 'D';
    } else if (raw.startsWith('Binary files') || raw.startsWith('GIT binary patch')) {
      file.binary = true;
    } else if (raw.startsWith('@@')) {
      const match = raw.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      hunk = { header: raw.replace(/^(@@ [^@]+@@).*$/, '$1'), oldStart: match ? Number(match[1]) : 0, lines: [] };
      file.hunks.push(hunk);
    } else if (hunk && (raw.startsWith('+') || raw.startsWith('-') || raw.startsWith(' '))) {
      hunk.lines.push({ type: raw[0], text: raw.slice(1) });
    }
  }
  return files;
}

// `git log -p` output with the format "%x1e%H" first: [{ hash, files: [...] }]
function parseLogPatches(text) {
  return String(text).split(RECORD).slice(1).map(chunk => {
    const newline = chunk.indexOf('\n');
    return { hash: chunk.slice(0, newline === -1 ? undefined : newline).trim(), files: parseFilePatches(newline === -1 ? '' : chunk.slice(newline + 1)) };
  });
}

const added = (hunk) => hunk.lines.filter(line => line.type === '+').map(line => line.text);
const removed = (hunk) => hunk.lines.filter(line => line.type === '-').map(line => line.text);

const norm = (line) => line.replace(/\s+$/, '');

// Index of the first position where `block` appears in `lines`, nearest to `near`; -1 if absent
function findBlock(lines, block, near = 0) {
  if (block.length === 0) return -1;
  let best = -1;
  for (let i = 0; i + block.length <= lines.length; i++) {
    let ok = true;
    for (let j = 0; j < block.length; j++) {
      if (norm(lines[i + j]) !== norm(block[j])) { ok = false; break; }
    }
    if (ok && (best === -1 || Math.abs(i - near) < Math.abs(best - near))) best = i;
  }
  return best;
}

// Is what the hunk adds already in `content`? (the whole new block, or — for a hunk that only adds —
// every added line in order)
function isAlreadyApplied(content, hunk) {
  const lines = String(content).split('\n');
  const newBlock = hunk.lines.filter(line => line.type !== '-').map(line => line.text);
  if (findBlock(lines, newBlock) !== -1) return true;
  const adds = added(hunk).filter(line => line.trim() !== '');
  if (adds.length === 0 || removed(hunk).length > 0) return false;
  let from = 0;
  for (const line of adds) {
    const at = findBlock(lines.slice(from), [line]);
    if (at === -1) return false;
    from += at + 1;
  }
  return true;
}

// Applies one hunk to `content` (a string): finds the context + removed lines and swaps in the
// context + added ones. Returns { content, applied, reason }. Whitespace at line ends is ignored.
function applyHunk(content, hunk) {
  const lines = String(content).split('\n');
  const oldBlock = hunk.lines.filter(line => line.type !== '+').map(line => line.text);
  const newBlock = hunk.lines.filter(line => line.type !== '-').map(line => line.text);

  // The hunk of a file that is created: nothing to anchor on, the file is just its added lines
  if (oldBlock.length === 0 && String(content).trim() === '') return { content: `${newBlock.join('\n')}\n`, applied: true };

  let at = findBlock(lines, oldBlock, hunk.oldStart - 1);
  let block = oldBlock;
  let replacement = newBlock;
  if (at === -1) {
    // Context that moved or changed: anchor on the removed lines alone, or, for a pure addition, on the
    // context line right before it
    const removedLines = removed(hunk);
    if (removedLines.length > 0) {
      at = findBlock(lines, removedLines, hunk.oldStart - 1);
      block = removedLines;
      replacement = added(hunk);
    } else {
      const before = [];
      for (const line of hunk.lines) {
        if (line.type === ' ') before.push(line.text); else break;
      }
      const anchor = before.length > 0 ? [before[before.length - 1]] : [];
      const found = anchor.length > 0 ? findBlock(lines, anchor, hunk.oldStart - 1) : -1;
      if (found === -1) return { content, applied: false, reason: 'the place the hunk edits is not in the file' };
      lines.splice(found + 1, 0, ...added(hunk));
      return { content: lines.join('\n'), applied: true };
    }
  }
  if (at === -1) return { content, applied: false, reason: 'the lines the hunk changes are not in the file' };
  lines.splice(at, block.length, ...replacement);
  return { content: lines.join('\n'), applied: true };
}

module.exports = { RECORD, parseFilePatches, parseLogPatches, added, removed, isAlreadyApplied, applyHunk, findBlock };
