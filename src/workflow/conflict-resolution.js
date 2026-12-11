'use strict';

const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const logger = require('../utils/logger');
const { getDefaultConfig } = require('../config/defaults');
const { renderConflictPrompt } = require('../ai/conflict-prompt');
const {
  parseModelResponse,
  evaluateModelResult,
  isLockOrGeneratedFile,
  isSecretFile
} = require('../ai/conflict-result');
const { listUnmergedFiles, buildConflictInput, isBinary } = require('../git/conflict-context');

// The defaults live in config/defaults.js only
const DEFAULT_LIMITS = (() => {
  const ai = getDefaultConfig().ai;
  return { maxFiles: ai.maxConflictFiles, maxFileBytes: ai.maxConflictFileBytes, maxCalls: ai.maxConflictCalls };
})();
const VERIFY_TIMEOUT_MS = 60000;

function limitsFromConfig(config) {
  const ai = (config && config.ai) || {};
  return {
    maxFiles: Number.isInteger(ai.maxConflictFiles) ? ai.maxConflictFiles : DEFAULT_LIMITS.maxFiles,
    maxFileBytes: Number.isInteger(ai.maxConflictFileBytes) ? ai.maxConflictFileBytes : DEFAULT_LIMITS.maxFileBytes,
    maxCalls: Number.isInteger(ai.maxConflictCalls) ? ai.maxConflictCalls : DEFAULT_LIMITS.maxCalls
  };
}

// Splits "php -l {file}" into program and arguments (single/double quotes group words). No shell
// is involved: pipes, redirects and variables are not interpreted, and a file path can never
// inject anything.
function splitCommand(template) {
  const tokens = [];
  let current = '';
  let quote = null;
  let started = false;
  for (const char of String(template)) {
    if (quote) {
      if (char === quote) quote = null; else current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started || current !== '') tokens.push(current);
      current = '';
      started = false;
    } else {
      current += char;
    }
  }
  if (started || current !== '') tokens.push(current);
  return tokens;
}

// Runs one release.verifyCommands entry for a written file ("php -l {file}"). The commands come
// from the user's own config, never from the model. Resolves { ok, output, command }.
function runVerifyCommand(template, filePath, cwd) {
  const [program, ...args] = splitCommand(template).map(token => token.split('{file}').join(filePath));
  return new Promise((resolve) => {
    if (!program) {
      resolve({ ok: false, output: 'empty command', command: template });
      return;
    }
    execFile(program, args, { cwd, timeout: VERIFY_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ ok: !error, output: `${stdout || ''}${stderr || ''}`.trim().slice(0, 2000) || (error ? error.message : ''), command: template });
    });
  });
}

// One provider call; a provider error (network, rate limit) is retried once, an invalid answer never is
async function callProvider(complete, prompt) {
  try {
    return { text: await complete(prompt) };
  } catch (firstError) {
    // Cut off at the token limit: asking again would be cut off at the same place
    if (firstError && firstError.code === 'AI_TRUNCATED') {
      return { error: `${firstError.message}: the file is too large for the AI to rewrite in one answer` };
    }
    logger.warn(`AI provider error (${firstError.message}); retrying once`);
    try {
      return { text: await complete(prompt) };
    } catch (secondError) {
      return { error: secondError.message };
    }
  }
}

const needsHuman = (reason, extra = {}) => ({ resolved: false, kind: 'needs_human', reason, questions: [], ...extra });

// Resolves the conflicts of `commits[index]`, which git left in progress, one file at a time:
// each unmerged file goes to the model once, and its answer is only applied when it passes every
// acceptance rule. Files are written and staged; the caller continues the cherry-pick (or aborts it
// when the result is not `resolved`). The model's text is data: nothing it returns is executed.
//   complete(prompt) -> Promise<string>   the provider (injected)
//   budget { calls }                      AI calls made so far in this run (shared, mutated)
// Returns { resolved: true, files: [{ path, action, report? }] }, or
//   { resolved: false, kind: 'needs_human', reason, questions, files }
//   { resolved: false, kind: 'needs_dependency', reason, missingSymbols, orphan, files }
async function resolveCommitConflicts({ git, cwd, config, taskId, baseBranch, commits, index, complete, budget, closure = null }) {
  const limits = limitsFromConfig(config);
  const verifyCommands = (config && config.release && config.release.verifyCommands) || [];
  const done = [];

  const unmerged = await listUnmergedFiles(git);
  if (unmerged.length === 0) {
    return needsHuman('the cherry-pick stopped but git lists no unmerged file', { files: done });
  }
  if (unmerged.length > limits.maxFiles) {
    return needsHuman(`${unmerged.length} conflicted files in one commit (the limit is ${limits.maxFiles})`, { files: done });
  }

  for (const file of unmerged) {
    const label = file.path;

    // Secrets are never sent to a provider; lock/generated files are never merged by hand
    if (isSecretFile(file.path)) {
      return needsHuman(`${label} may contain secrets and is never sent to the AI provider`, { files: done });
    }
    if (isLockOrGeneratedFile(file.path)) {
      const existsOnRelease = await git.raw(['ls-tree', '--name-only', 'HEAD', '--', file.path]).then(out => out.trim() !== '');
      if (existsOnRelease) {
        await git.raw(['checkout', '--ours', '--', file.path]);
        await git.raw(['add', '--', file.path]);
      } else {
        await git.raw(['rm', '-f', '--', file.path]);
      }
      logger.warn(`${label} is a lock/generated file: kept the release branch's version, regenerate it if the commit needed changes`);
      done.push({ path: file.path, action: 'kept_ours' });
      continue;
    }

    const input = await buildConflictInput({ git, cwd, taskId, baseBranch, commits, index, file, closure });
    const biggest = Math.max(...[input.ours, input.theirs, input.conflicted].map(text => Buffer.byteLength(text || '', 'utf8')));
    if ([input.ours, input.theirs, input.conflicted].some(isBinary)) {
      return needsHuman(`${label} is a binary file`, { files: done });
    }
    if (biggest > limits.maxFileBytes) {
      return needsHuman(`${label} is larger than ${Math.round(limits.maxFileBytes / 1024)} KB`, { files: done });
    }

    // Every hunk edits a place that isn't on the release branch: the commit builds on unreleased
    // work, which is a dependency, not something to guess around (no AI call needed)
    const { orphan, missing } = input.checks;
    if (orphan.total > 0 && orphan.orphans.length === orphan.total) {
      return {
        resolved: false,
        kind: 'needs_dependency',
        reason: `all ${orphan.total} hunk(s) of ${label} edit code that is not on the release branch`,
        missingSymbols: missing.map(symbol => symbol.name),
        missingFiles: missing.map(symbol => symbol.expected),
        needsCommits: [],
        orphan,
        file: file.path,
        files: done
      };
    }

    if (budget.calls >= limits.maxCalls) {
      return needsHuman(`the limit of ${limits.maxCalls} AI calls per run was reached`, { files: done });
    }
    budget.calls++;
    logger.info(`Asking the AI to resolve ${label} (${commits[index].hash.slice(0, 8)})...`);
    const answer = await callProvider(complete, renderConflictPrompt(input.values));
    if (answer.error) {
      return needsHuman(`the AI provider failed: ${answer.error}`, { files: done });
    }

    const parsed = parseModelResponse(answer.text);
    if (parsed.error) {
      return needsHuman(`invalid AI answer for ${label}: ${parsed.error}`, { files: done });
    }
    const verdict = evaluateModelResult(parsed.result, { filePath: file.path, ours: input.ours });

    if (verdict.outcome === 'needs_dependency') {
      return {
        resolved: false,
        kind: 'needs_dependency',
        reason: verdict.reason,
        missingSymbols: [...new Set([...verdict.missingSymbols, ...missing.map(symbol => symbol.name)])],
        missingFiles: missing.map(symbol => symbol.expected),
        needsCommits: verdict.needsCommits,
        orphan,
        file: file.path,
        files: done
      };
    }
    if (verdict.outcome === 'needs_human') {
      return needsHuman(`${label}: ${verdict.reason}`, { questions: verdict.questions, files: done });
    }

    // Accepted: apply it to this file only, and only inside the working tree
    const target = path.resolve(cwd, file.path);
    if (!target.startsWith(`${path.resolve(cwd)}${path.sep}`)) {
      return needsHuman(`${label} resolves outside the repository`, { files: done });
    }

    if (verdict.action === 'drop') {
      await git.raw(['rm', '-f', '--', file.path]);
      done.push({ path: file.path, action: 'drop', report: verdict.report });
      continue;
    }

    fs.writeFileSync(target, verdict.content, 'utf8');
    await git.raw(['add', '--', file.path]);
    for (const template of verifyCommands) {
      const check = await runVerifyCommand(template, file.path, cwd);
      if (!check.ok) {
        return needsHuman(`the verify command "${check.command}" failed for ${label}${check.output ? `: ${check.output}` : ''}`, { files: done });
      }
    }
    done.push({ path: file.path, action: 'write', report: verdict.report });
  }

  return { resolved: true, files: done };
}

module.exports = {
  DEFAULT_LIMITS,
  limitsFromConfig,
  splitCommand,
  runVerifyCommand,
  resolveCommitConflicts
};
