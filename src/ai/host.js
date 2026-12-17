'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const logger = require('../utils/logger');
const { ConfigError } = require('../utils/errors');
const { REQUEST_SCHEMA_ID, RESPONSE_SCHEMA, VERIFY_RESPONSE_SCHEMA, validateHostAnswer } = require('./host-schemas');

// HOST MODE. The AI of the tool is the agent that invoked it (Claude Code, OpenCode, Codex, Cursor...): for every AI decision
// the tool writes request-<n>.json in a run directory and waits for response-<n>.json. A malformed answer gets
// request-<n>.retry-<k>.json (at most 2 retries) before the file becomes pending for a person. Every deterministic check
// (markers, verify commands, promised hunks, imports, references, parity, newline) applies to a host answer exactly as to a
// provider answer: this module only moves text.

const MAX_RETRIES = 2;
const DEFAULT_WAIT_SECONDS = 900;
const DEFAULT_POLL_MS = 500;
const EXIT_TIMEOUT = 75;

const HOST_RULES = 'Do not edit files in the worktree (repo.worktree): the tool applies and validates your answer. Investigate with your own tools using the refs in repo.*; if you need to run something, do it in a SEPARATE scratch checkout.';

const hostBlock = (responseFile) => [
  '## HOST (you are the invoking agent)',
  'You are the invoking agent. You may investigate the repository with your own tools using the refs in repo.* before answering (git log -S, git show, grep, running tests in a SEPARATE scratch checkout if needed). Before writing a file, check with those tools that everything your result references (classes, imports, components, views, config) exists on repo.baseRef (git ls-tree, git grep); if it exists only in the history of the source branch and nothing in OWNED_FILES provides it, answer needs_dependency and name it and the branch that carries it (git log --diff-filter=A, git branch -r --contains). Do not modify files in repo.worktree. Reply with the JSON object only, written to ' + responseFile + '.'
].join('\n');

// The agent did not answer within --host-wait: the run stops with exit code 75 and can be resumed
class HostTimeoutError extends Error {
  constructor({ runDir, request, waitSeconds }) {
    super(`host mode: no answer to request ${request} within ${waitSeconds} s; the run can be resumed with the same arguments and --resume (run directory: ${runDir})`);
    this.name = 'HostTimeoutError';
    this.code = 'HOST_TIMEOUT';
    this.exitCode = EXIT_TIMEOUT;
    this.runDir = runDir;
    this.request = request;
  }
}

const sha = (text) => crypto.createHash('sha256').update(String(text)).digest('hex');
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// tmp + rename: the agent never reads a half-written request
function writeAtomic(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

const newRunId = () => `${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}-${crypto.randomBytes(3).toString('hex')}`;

// Where the run's files live: --host-dir, else a new directory under the OS temp dir. Never inside the repository: the
// requests hold source code and must not end up in a commit.
function resolveRunDir({ hostDir = null, repoRoot = null, runId = null, tmpDir = os.tmpdir() }) {
  const id = runId || newRunId();
  const dir = path.resolve(hostDir || path.join(tmpDir, 'release-cherry-pick-host', id));
  const real = (target) => {
    let current = target;
    const rest = [];
    while (!fs.existsSync(current) && path.dirname(current) !== current) { rest.unshift(path.basename(current)); current = path.dirname(current); }
    return path.join(fs.realpathSync(current), ...rest);
  };
  if (repoRoot) {
    const root = fs.realpathSync(repoRoot);
    const resolved = real(dir);
    if (resolved === root || resolved.startsWith(`${root}${path.sep}`)) {
      throw new ConfigError(`--host-dir ${dir} is inside the repository: the requests hold source code and must not end up in a commit (use a directory outside ${root})`);
    }
  }
  if (fs.existsSync(dir)) {
    // A directory somebody else owns, or that others can write to, could feed the run answers it never asked the agent for
    const stat = fs.statSync(dir);
    if (!stat.isDirectory()) throw new ConfigError(`--host-dir ${dir} is not a directory`);
    if (process.platform !== 'win32') {
      if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw new ConfigError(`--host-dir ${dir} belongs to another user`);
      if ((stat.mode & 0o022) !== 0) throw new ConfigError(`--host-dir ${dir} is writable by group or others (mode ${(stat.mode & 0o777).toString(8)}): use a private directory (chmod 700)`);
    }
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { runId: id, runDir: dir };
}

// The INPUT of the prompt as structured data
function structuredInput(input) {
  const values = (input && input.values) || {};
  return {
    oursContent: values.oursContent || '', theirsContent: values.theirsContent || '', conflictedContent: values.conflictedContent || '', commitDelta: values.commitDelta || '',
    ownedFiles: values.ownedFiles || '', sharedFiles: values.sharedFiles || '', leftOut: values.leftOut || '', missingSymbols: values.missingSymbols || '',
    anchorCheck: values.anchorCheck || '', knownSymbols: values.knownSymbols || '', followingCommits: values.followingCommits || '', taskClosure: values.taskClosure || '',
    commitsAlreadyOnBase: values.commitsAlreadyOnBase || '', investigation: values.investigation || '', arbiter: values.arbiter || '',
    orphanHunks: (input && input.checks && input.checks.orphan) || { total: 0, orphans: [] },
    // Only for a request of kind verify
    ...(input && Array.isArray(input.findings) ? { findings: input.findings, step: input.step || '' } : {})
  };
}

// `waitSeconds` 0 means "do not wait": the first unanswered request times out at once (used by --plan-less dry probes and tests)
//   allowReuse  reuse an answer already in the run directory (same prompt): only for a directory this tool created (it has run.json)
function createHostChannel({ runDir, runId = null, waitSeconds = DEFAULT_WAIT_SECONDS, pollMs = DEFAULT_POLL_MS, agent = null, onEvent = null, allowReuse = true } = {}) {
  if (!runDir) throw new Error('createHostChannel needs a runDir');
  let counter = 0;
  let context = { worktree: process.cwd(), task: null, releaseBranch: null, baseRef: null, sourceRef: null, sourceTip: null };
  const emit = (event) => { if (onEvent) onEvent(event); };
  const file = (name) => path.join(runDir, name);

  async function waitFor(name, request) {
    const deadline = Date.now() + waitSeconds * 1000;
    const target = file(name);
    for (;;) {
      if (fs.existsSync(target)) {
        // A file still being written (no atomic rename by the agent) is read again once its size is stable
        const size = fs.statSync(target).size;
        await sleep(Math.min(150, pollMs));
        if (fs.existsSync(target) && fs.statSync(target).size === size && size > 0) return fs.readFileSync(target, 'utf8');
      }
      if (Date.now() >= deadline) {
        writeAtomic(file('state.json'), JSON.stringify({ runId, runDir, waitingFor: name, request, at: new Date().toISOString() }, null, 2));
        throw new HostTimeoutError({ runDir, request, waitSeconds });
      }
      await sleep(pollMs);
    }
  }

  // The text of the agent's answer for one prompt. `meta`: { kind, mode, file, taskId, conflictType, input, limits }
  async function request(prompt, meta = {}) {
    const n = ++counter;
    const base = {
      schema: REQUEST_SCHEMA_ID,
      id: n,
      kind: meta.kind || 'resolve',
      task: meta.taskId || context.task || null,
      file: meta.file || '',
      conflictType: meta.conflictType || '',
      mode: meta.mode || 'normal',
      input: structuredInput(meta.input),
      repo: { worktree: context.worktree, releaseBranch: context.releaseBranch, baseRef: context.baseRef, sourceRef: context.sourceRef, sourceTip: context.sourceTip },
      outputSchema: meta.kind === 'verify' ? VERIFY_RESPONSE_SCHEMA : RESPONSE_SCHEMA,
      rules: HOST_RULES,
      limits: { ...(meta.limits || {}), waitSeconds }
    };
    const put = (name, responseName, extra, body) => {
      const responseFile = file(responseName);
      // An answer left by an earlier run is not the answer to this request
      fs.rmSync(responseFile, { force: true });
      const payload = { ...base, ...extra, prompt: `${hostBlock(responseFile)}\n\n${body}`, promptBody: body, responseFile };
      writeAtomic(file(name), JSON.stringify(payload, null, 2));
      return payload;
    };

    // The same request answered before (a resumed run): reuse the answer instead of asking again
    const requestName = `request-${n}.json`;
    const responseName = `response-${n}.json`;
    if (allowReuse && fs.existsSync(file(requestName)) && fs.existsSync(file(responseName))) {
      try {
        const earlier = JSON.parse(fs.readFileSync(file(requestName), 'utf8'));
        if (sha(earlier.promptBody) === sha(prompt)) {
          const text = fs.readFileSync(file(responseName), 'utf8');
          if (!validateHostAnswer(text, base.kind)) {
            logger.info(`host: request ${n} (${base.file}) was answered before: reusing response-${n}.json`);
            emit({ event: 'resolved', request: n, file: base.file, reused: true });
            return text;
          }
        }
      } catch {
        // an unreadable earlier request: ask again
      }
      fs.rmSync(file(responseName), { force: true });
    }

    put(requestName, responseName, { retriesLeft: MAX_RETRIES }, prompt);
    logger.info(`host: request ${n} (${base.kind}, ${base.file}) written to ${file(requestName)}; waiting for ${responseName}${agent ? ` from ${agent}` : ''}`);
    emit({ event: 'request', request: n, kind: base.kind, file: base.file, requestFile: file(requestName), responseFile: file(responseName) });

    let text = await waitFor(responseName, n);
    for (let k = 1; k <= MAX_RETRIES; k++) {
      const error = validateHostAnswer(text, base.kind);
      if (!error) break;
      emit({ event: 'check_failed', request: n, file: base.file, check: 'answer shape', message: error, retry: k });
      logger.warn(`host: the answer to request ${n} is not usable (${error}); asking again (${k}/${MAX_RETRIES})`);
      const name = `request-${n}.retry-${k}.json`;
      const answerName = `response-${n}.retry-${k}.json`;
      put(name, answerName, { kind: 'retry', retry: { k, of: n, error }, retriesLeft: MAX_RETRIES - k }, `${prompt}\n\n## PREVIOUS ANSWER REJECTED\n${error}\nAnswer again with the JSON object only.`);
      emit({ event: 'request', request: n, kind: 'retry', file: base.file, retry: k, requestFile: file(name), responseFile: file(answerName) });
      text = await waitFor(answerName, n);
    }
    emit({ event: 'resolved', request: n, file: base.file, usable: !validateHostAnswer(text, base.kind) });
    return text;
  }

  return {
    runDir,
    runId,
    request,
    setContext(next) { context = { ...context, ...next }; },
    get requests() { return counter; }
  };
}

module.exports = { createHostChannel, resolveRunDir, HostTimeoutError, EXIT_TIMEOUT, DEFAULT_WAIT_SECONDS, MAX_RETRIES, hostBlock, HOST_RULES };
