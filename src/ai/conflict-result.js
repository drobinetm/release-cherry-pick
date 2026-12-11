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

function endsWithNewline(text) {
  return text.endsWith('\n');
}

// Applies the acceptance rules to a parsed answer for `filePath`, given OURS (the file on the
// release branch, null when it doesn't exist there). Returns one of:
//   { outcome: 'accepted', action: 'write'|'drop', content?, report }
//   { outcome: 'needs_human', reason, questions }
//   { outcome: 'needs_dependency', reason, missingSymbols }
// Everything that isn't clearly acceptable becomes needs_human: a wrong silent merge is worse than asking.
function evaluateModelResult(result, { filePath, ours }, { decisive = false } = {}) {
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
    verify: stringList(result.verify)
  };

  if (result.action === 'drop') {
    if (!isDocumentationFile(filePath)) {
      return human('the model wants to drop a file that is not documentation, specs or planning notes');
    }
    return { outcome: 'accepted', action: 'drop', report };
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
  isLockOrGeneratedFile,
  isSecretFile,
  isDocumentationFile
};
