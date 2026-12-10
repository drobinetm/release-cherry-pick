'use strict';

// AGENTS.md / RPD.md can already exist with the user's own content, so the tool only ever owns one
// delimited block inside them. Re-running replaces that block in place and leaves everything else
// untouched; a file without the block gets it appended.
const START = '<!-- release-cherry-pick:start -->';
const END = '<!-- release-cherry-pick:end -->';

function wrapManaged(body) {
  return `${START}\n${String(body).trim()}\n${END}`;
}

// Returns `existing` with its managed block replaced by (or, if absent, followed by) `body`.
// Throws if the markers are unbalanced, rather than guess which part of the file is the tool's.
function upsertManagedBlock(existing, body) {
  const block = wrapManaged(body);
  const start = existing.indexOf(START);
  const end = existing.indexOf(END);

  if (start === -1 && end === -1) {
    const trimmed = existing.trimEnd();
    return trimmed === '' ? `${block}\n` : `${trimmed}\n\n${block}\n`;
  }

  if (start === -1 || end === -1 || end < start || existing.indexOf(START, start + START.length) !== -1) {
    throw new Error(`unbalanced ${START} / ${END} markers; fix or remove them and try again`);
  }

  return existing.slice(0, start) + block + existing.slice(end + END.length);
}

module.exports = { START, END, wrapManaged, upsertManagedBlock };
