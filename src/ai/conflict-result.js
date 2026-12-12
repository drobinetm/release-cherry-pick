'use strict';

const path = require('path');

const STATUSES = ['resolved', 'needs_human', 'needs_dependency'];
const CONFIDENCES = ['high', 'medium', 'low'];

// Documentation, specs and planning notes: the only files whose conflicts may be dropped
const DOC_FILE = /(^|\/)(docs?|specs?|openspec|planning|\.atl)\//i;
const DOC_EXTENSION = /\.(md|mdx|markdown|txt|rst|adoc)$/i;

// Lock and generated files are never sent to the model nor merged by hand: OURS is kept
const LOCK_FILES = new Set([
  'composer.lock', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml',
  'bun.lockb', 'bun.lock', 'poetry.lock', 'pipfile.lock', 'gemfile.lock', 'cargo.lock', 'go.sum',
  'mix-manifest.json'
]);

// Files that may hold secrets are never sent to a provider
const SECRET_FILE = /(^|\/)(\.env(\..*)?|id_rsa.*|id_ed25519.*|.*\.(pem|key|p12|pfx|jks|keystore)|credentials(\..*)?|secrets?(\..*)?)$/i;

const MARKER = /^(<{7}|={7}|>{7})(\s|$)/m;

function isLockOrGeneratedFile(filePath) {
  const name = path.posix.basename(String(filePath).replace(/\\/g, '/')).toLowerCase();
  return LOCK_FILES.has(name) || /\.min\.(js|css)$/.test(name);
}

function isSecretFile(filePath) {
  return SECRET_FILE.test(String(filePath).replace(/\\/g, '/'));
}

function isDocumentationFile(filePath) {
  const normalized = String(filePath).replace(/\\/g, '/');
  return DOC_EXTENSION.test(normalized) || DOC_FILE.test(normalized);
}

function hasConflictMarkers(text) {
  return MARKER.test(text);
}

// The model's answer must be one JSON object; a single surrounding markdown fence is tolerated,
// anything else (prose around it, several objects) is rejected. Returns { result } or { error }.
function parseModelResponse(text) {
  if (typeof text !== 'string' || text.trim() === '') {
    return { error: 'the provider returned an empty answer' };
  }

  let body = text.trim();
  const fenced = body.match(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i);
  if (fenced) {
    body = fenced[1].trim();
  }

  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch (error) {
    // An answer that starts like the JSON object but never closes it was cut off
    const cutOff = body.startsWith('{') && !body.endsWith('}');
    return { error: cutOff ? 'the answer looks cut off (truncated JSON), probably at the output token limit' : `the answer is not valid JSON (${error.message})` };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { error: 'the answer is not a JSON object' };
  }
  if (!STATUSES.includes(parsed.status)) {
    return { error: `unknown status ${JSON.stringify(parsed.status)}` };
  }
  if (!CONFIDENCES.includes(parsed.confidence)) {
    return { error: `unknown confidence ${JSON.stringify(parsed.confidence)}` };
  }
  return { result: parsed };
}

const stringList = (value) => (Array.isArray(value) ? value.filter(item => typeof item === 'string' && item.trim() !== '') : []);

// Conflict regions of a file with markers, in order: [{ start, end, ours, theirs }] (line indexes into text.split('\n'))
function conflictRegions(text) {
  const lines = String(text).split('\n');
  const regions = [];
  let open = null;
  let middle = -1;
  lines.forEach((line, index) => {
    if (/^<{7}(\s|$)/.test(line)) { open = index; middle = -1; }
    else if (open !== null && /^={7}\s*$/.test(line)) middle = index;
    else if (open !== null && middle >= 0 && /^>{7}(\s|$)/.test(line)) {
      regions.push({ start: open, middle, end: index });
      open = null;
      middle = -1;
    }
  });
  return { lines, regions };
}

// The file a PATCH answer describes: every conflict region of `marked` replaced by the model's replacement. Returns
// { content } or { error }. All regions must be covered exactly once; the clean parts of the file are untouched.
function applyPatches(marked, patches) {
  if (typeof marked !== 'string') return { error: 'there is no conflicted version to patch' };
  const { lines, regions } = conflictRegions(marked);
  if (regions.length === 0) return { error: 'the conflicted version has no conflict regions to patch' };
  if (!Array.isArray(patches) || patches.length === 0) return { error: 'the patch answer lists no patches' };
  const byIndex = new Map();
  for (const patch of patches) {
    if (!patch || !Number.isInteger(patch.hunkIndex) || typeof patch.replacement !== 'string') return { error: 'a patch needs an integer hunkIndex and a string replacement' };
    if (patch.hunkIndex < 1 || patch.hunkIndex > regions.length) return { error: `hunkIndex ${patch.hunkIndex} does not exist (there are ${regions.length})` };
    if (byIndex.has(patch.hunkIndex)) return { error: `hunkIndex ${patch.hunkIndex} is patched twice` };
    byIndex.set(patch.hunkIndex, patch.replacement);
  }
  const missing = regions.map((_, index) => index + 1).filter(index => !byIndex.has(index));
  if (missing.length > 0) return { error: `no patch for hunk(s) ${missing.join(', ')}` };

  const crlf = marked.includes('\r\n');
  const out = [];
  let cursor = 0;
  regions.forEach((region, index) => {
    out.push(...lines.slice(cursor, region.start));
    const replacement = byIndex.get(index + 1);
    if (replacement !== '') out.push(...replacement.replace(/\r?\n$/, '').split(/\r?\n/).map(line => (crlf ? `${line}\r` : line)));
    cursor = region.end + 1;
  });
  out.push(...lines.slice(cursor));
  return { content: out.join('\n') };
}

function endsWithNewline(text) {
  return text.endsWith('\n');
}

// Applies the acceptance rules to a parsed answer for `filePath`, given OURS (the file on the
// release branch, null when it doesn't exist there). Returns one of:
//   { outcome: 'accepted', action: 'write'|'drop', content?, report }
//   { outcome: 'needs_human', reason, questions }
//   { outcome: 'needs_dependency', reason, missingSymbols }
// Everything that isn't clearly acceptable becomes needs_human: a wrong silent merge is worse than asking.
function evaluateModelResult(result, { filePath, ours, marked = null }, { decisive = false } = {}) {
  const human = (reason, questions = []) => ({ outcome: 'needs_human', reason, questions });

  if (result.status === 'needs_dependency') {
    return { outcome: 'needs_dependency', reason: 'the commit depends on work that is not on the release branch', missingSymbols: stringList(result.missing_symbols), needsCommits: stringList(result.needs_commits) };
  }
  if (result.status === 'needs_human') {
    return human('the model asked for a human decision', stringList(result.questions));
  }

  // status is "resolved": every one of these must hold
  const accepted = decisive ? ['high', 'medium'] : ['high'];
  if (!accepted.includes(result.confidence)) {
    return human(`resolved with ${result.confidence} confidence (only ${accepted.map(level => `"${level}"`).join(' or ')} ${accepted.length > 1 ? 'are' : 'is'} accepted)`, stringList(result.questions));
  }
  if (result.file !== filePath) {
    return human(`the answer is for ${JSON.stringify(result.file)}, not for ${filePath}`);
  }

  const report = {
    file: filePath,
    action: result.action,
    hunks: Array.isArray(result.hunks) ? result.hunks.map(hunk => ({ index: hunk && hunk.index, decision: hunk && hunk.decision, reason: hunk && hunk.reason })) : [],
    keptFromOurs: typeof result.kept_from_ours === 'string' ? result.kept_from_ours : '',
    carriedFromCommit: typeof result.carried_from_commit === 'string' ? result.carried_from_commit : '',
    ignoredFromTheirs: typeof result.ignored_from_theirs === 'string' ? result.ignored_from_theirs : '',
    confidence: result.confidence,
    assumptions: Array.isArray(result.assumptions) ? result.assumptions.filter(item => item && typeof item === 'object').map(item => ({ what: String(item.what || ''), why: String(item.why || ''), risk: String(item.risk || '') })) : [],
    verify: stringList(result.verify),
    // What the model says it checked with the tools: [{ tool, args (text), finding }]; the toolbox's own log is kept apart
    evidence: Array.isArray(result.evidence) ? result.evidence.filter(item => item && typeof item === 'object').slice(0, 10).map(item => ({ tool: String(item.tool || '').slice(0, 40), args: (typeof item.args === 'string' ? item.args : JSON.stringify(item.args || {})).slice(0, 200), finding: String(item.finding || '').slice(0, 300) })) : []
  };

  if (result.action === 'drop') {
    if (!isDocumentationFile(filePath)) {
      return human('the model wants to drop a file that is not documentation, specs or planning notes');
    }
    return { outcome: 'accepted', action: 'drop', report };
  }

  if (result.action === 'patch') {
    // A hunk patch: the tool builds the file, so the model never has to write it whole
    const applied = applyPatches(marked, result.patches);
    if (applied.error) return human(`the patch answer is not usable: ${applied.error}`);
    result = { ...result, action: 'write', content: applied.content };
    report.action = 'patch';
    report.hunks = result.patches.map(patch => ({ index: patch.hunkIndex, decision: patch.decision, reason: patch.reason }));
  }
  if (result.action !== 'write') {
    return human(`unknown action ${JSON.stringify(result.action)}`);
  }
  if (typeof result.content !== 'string' || result.content === '') {
    return human('the answer has no file content');
  }
  if (hasConflictMarkers(result.content)) {
    return human('the resolved content still has conflict markers');
  }
  // The final newline is a convention of the file, not a decision: copy OURS' instead of rejecting the answer
  if (ours !== null && ours !== undefined) {
    if (endsWithNewline(result.content) !== endsWithNewline(ours)) {
      result = { ...result, content: endsWithNewline(ours) ? `${result.content}${ours.includes('\r\n') ? '\r\n' : '\n'}` : result.content.replace(/(\r?\n)+$/, '') };
      report.normalized = ['final newline copied from the release branch'];
    }
    const oursCrlf = ours.includes('\r\n');
    if ((oursCrlf && /(^|[^\r])\n/.test(result.content)) || (!oursCrlf && result.content.includes('\r\n'))) {
      return human('the resolved content does not keep the line endings of the release branch');
    }
  } else if (!endsWithNewline(result.content)) {
    result = { ...result, content: `${result.content}\n` };
    report.normalized = ['a final newline was added'];
  }

  return { outcome: 'accepted', action: 'write', content: result.content, report };
}

module.exports = {
  parseModelResponse,
  evaluateModelResult,
  hasConflictMarkers,
  conflictRegions,
  applyPatches,
  isLockOrGeneratedFile,
  isSecretFile,
  isDocumentationFile
};
