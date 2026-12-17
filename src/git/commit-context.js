'use strict';

// What the commits of ONE task need beyond their message: trailer lines (a commit-msg hook may demand "No-tests: <reason>") and
// environment variables for the hooks the commit runs (a pre-commit hook that honours a skip variable). Both come from the person
// (--commit-trailer, --commit-env), are per task, and are always reported: nothing here is applied silently.
//
// With neither set nothing changes: git runs through simple-git as before. With one of them, the commits are made by
// `runCommitGit` (plain git with that environment) so the hooks see it.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { ConfigError } = require('../utils/errors');

let current = { trailers: [], env: {} };

function setCommitContext(context) {
  current = { trailers: (context && context.trailers) || [], env: (context && context.env) || {} };
}

function getCommitContext() {
  return current;
}

const active = (context = current) => context.trailers.length > 0 || Object.keys(context.env).length > 0;

// "Key=value" (every task) or "TASK:Key=value" (that task). Returns [{ task: string|null, name, value }]
function parseTaskSpecs(list, flag) {
  const specs = [];
  for (const raw of [].concat(list || [])) {
    const match = /^(?:([A-Za-z]+-[A-Za-z]*\d[A-Za-z0-9]*):)?([^=:\s][^=\s]*)=(.*)$/s.exec(String(raw));
    if (!match) throw new ConfigError(`${flag}: "${raw}" is not [TASK:]NAME=value`);
    specs.push({ task: match[1] ? match[1].toUpperCase() : null, name: match[2], value: match[3] });
  }
  return specs;
}

// The context of one task from the parsed options
function contextForTask(taskId, { trailers = [], env = [] } = {}) {
  const mine = (spec) => spec.task === null || spec.task === String(taskId).toUpperCase();
  const checked = trailers.filter(mine);
  for (const trailer of checked) {
    if (/[\r\n]/.test(trailer.value) || !/^[A-Za-z][A-Za-z0-9-]*$/.test(trailer.name)) throw new ConfigError(`--commit-trailer: "${trailer.name}" must be a trailer token (letters, digits, dashes) and the value one line`);
  }
  const vars = {};
  for (const spec of env.filter(mine)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(spec.name)) throw new ConfigError(`--commit-env: "${spec.name}" is not an environment variable name`);
    vars[spec.name] = spec.value;
  }
  return { trailers: checked.map(item => ({ name: item.name, value: item.value })), env: vars };
}

// "message\n\nKey: value" — each trailer once, as the last paragraph
function withTrailers(message, context = current) {
  const lines = context.trailers.map(item => `${item.name}: ${item.value}`).filter(line => !String(message).split('\n').includes(line));
  if (lines.length === 0) return message;
  return `${String(message).replace(/\s+$/, '')}\n\n${lines.join('\n')}\n`;
}

// An editor for git that appends the trailers to the message it is given (used with `cherry-pick --edit`)
let editorPath = null;
function trailerEditor() {
  if (editorPath && fs.existsSync(editorPath)) return editorPath;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcp-editor-'));
  editorPath = path.join(dir, 'append-trailers.js');
  fs.writeFileSync(editorPath, [
    "const fs = require('fs');",
    'const file = process.argv[2];',
    "const lines = JSON.parse(process.env.RCP_TRAILER_LINES || '[]');",
    "let text = fs.readFileSync(file, 'utf8');",
    'const missing = lines.filter(line => !text.split(/\\r?\\n/).includes(line));',
    "if (missing.length) text = text.replace(/\\s+$/, '') + '\\n\\n' + missing.join('\\n') + '\\n';",
    'fs.writeFileSync(file, text);'
  ].join('\n'));
  return editorPath;
}

// Plain git with the task's environment (and the trailer editor). Resolves stdout; rejects with an Error whose message holds what
// git printed, like simple-git's, so callers that look for "CONFLICT" or "is now empty" keep working.
function runCommitGit(args, { cwd = process.cwd(), context = current, edit = false } = {}) {
  const env = { ...process.env, ...context.env };
  if (edit && context.trailers.length > 0) {
    env.RCP_TRAILER_LINES = JSON.stringify(context.trailers.map(item => `${item.name}: ${item.value}`));
    env.GIT_EDITOR = `"${process.execPath}" "${trailerEditor()}"`;
  }
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, env, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        const failure = new Error(`${stdout}${stderr}`.trim() || error.message);
        failure.exitCode = error.code;
        reject(failure);
      } else {
        resolve(stdout);
      }
    });
  });
}

// Adds the trailers to the message git keeps for the commit that `--continue` will make
async function addTrailersToPendingMessage(git, context = current) {
  if (context.trailers.length === 0) return;
  const file = path.resolve(process.cwd(), (await git.raw(['rev-parse', '--git-path', 'MERGE_MSG'])).trim());
  if (!fs.existsSync(file)) return;
  fs.writeFileSync(file, withTrailers(fs.readFileSync(file, 'utf8'), context));
}

// A commit made by this tool (the files and snapshot strategies): `git commit` with the trailers and the task's hook environment
async function commitWithContext(git, message) {
  if (!active()) return git.commit(message);
  return runCommitGit(['commit', '-m', withTrailers(message)]);
}

// Whether the repository's husky hooks ask for a line in the commit message (a "No-tests:" rule): { requireTests, files }
function detectCommitHooks(cwd = process.cwd()) {
  const found = { requireTests: false, files: [] };
  const dir = path.join(cwd, '.husky');
  const read = (file) => { try { return fs.statSync(file).size <= 65536 ? fs.readFileSync(file, 'utf8') : ''; } catch { return ''; } };
  let names;
  try { names = fs.readdirSync(dir).filter(name => !name.startsWith('_') && !name.startsWith('.')); } catch { return found; }
  const seen = new Set();
  const visit = (file, depth) => {
    if (seen.has(file) || depth > 2) return;
    seen.add(file);
    const text = read(file);
    if (/no-tests/i.test(text)) { found.requireTests = true; found.files.push(path.relative(cwd, file)); }
    for (const match of text.matchAll(/(?:node|sh|bash)\s+["']?([^\s"'|;&]+\.(?:cjs|mjs|js|sh))/g)) {
      const target = path.resolve(cwd, match[1].replace(/^\.\//, ''));
      if (target.startsWith(cwd)) visit(target, depth + 1);
    }
  };
  for (const name of names) visit(path.join(dir, name), 0);
  return found;
}

module.exports = { setCommitContext, getCommitContext, parseTaskSpecs, contextForTask, withTrailers, runCommitGit, addTrailersToPendingMessage, commitWithContext, detectCommitHooks, active };
