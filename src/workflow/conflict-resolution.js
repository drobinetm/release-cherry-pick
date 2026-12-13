'use strict';

const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const logger = require('../utils/logger');
const { getDefaultConfig } = require('../config/defaults');
const { renderConflictPrompt, renderDecisivePrompt } = require('../ai/conflict-prompt');
const { computeBudgets, chooseAnswerMode } = require('../ai/budget');
const { runToolLoop } = require('../ai/tool-loop');
const events = require('../utils/events');
const {
  parseModelResponse,
  evaluateModelResult,
  hasConflictMarkers,
  isLockOrGeneratedFile,
  isSecretFile
} = require('../ai/conflict-result');
const { listUnmergedFiles, buildConflictInput, isBinary, deltaAlreadyApplied } = require('../git/conflict-context');
const { summariseArbiter } = require('../git/arbiter-input');

// The defaults live in config/defaults.js only
const DEFAULT_LIMITS = (() => {
  const ai = getDefaultConfig().ai;
  return { maxFiles: ai.maxConflictFiles, maxFileBytes: ai.maxConflictFileBytes, maxCalls: ai.maxConflictCalls, maxDecisiveCalls: ai.maxDecisiveCalls };
})();
const VERIFY_TIMEOUT_MS = 60000;

// `capabilities` (see ai/capabilities.js) derive the per-call budgets; an explicit ai.maxConflictFileBytes (> 0) is a hard cap on top
function limitsFromConfig(config, capabilities = null) {
  const ai = (config && config.ai) || {};
  const budgets = computeBudgets(capabilities || undefined);
  const explicit = Number.isInteger(ai.maxConflictFileBytes) && ai.maxConflictFileBytes > 0 ? ai.maxConflictFileBytes : 0;
  return {
    maxFiles: Number.isInteger(ai.maxConflictFiles) ? ai.maxConflictFiles : DEFAULT_LIMITS.maxFiles,
    maxFileBytes: explicit ? Math.min(explicit, budgets.maxFileBytes) : budgets.maxFileBytes,
    maxCalls: Number.isInteger(ai.maxConflictCalls) ? ai.maxConflictCalls : DEFAULT_LIMITS.maxCalls,
    maxDecisiveCalls: Number.isInteger(ai.maxDecisiveCalls) ? ai.maxDecisiveCalls : DEFAULT_LIMITS.maxDecisiveCalls,
    orphanToResolver: Boolean(config && config.release && config.release.orphanToResolver),
    budgets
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
// The same answer, after a bounded read-only investigation. A failure is an error like a provider failure (no silent retry:
// the investigation already cost calls).
async function callWithTools({ tools, prompt, complete, budgets, label }) {
  try {
    const session = tools.mode === 'native' ? tools.createSession() : null;
    const outcome = await runToolLoop({ mode: tools.mode, prompt, toolbox: tools.toolbox, budgets, session, complete });
    for (const call of outcome.calls) logger.info(`  ${label}: ${call.tool} ${tools.toolbox.describeArgs(call.args)} -> ${call.ok ? `${call.bytes} B` : call.finding}`);
    return { text: outcome.text, calls: outcome.calls };
  } catch (error) {
    if (error && error.code === 'AI_TRUNCATED') return { error: `${error.message}: the file is too large for the AI to rewrite in one answer` };
    return { error: error.message };
  }
}

async function callProvider(complete, prompt, meta = {}) {
  try {
    return { text: await complete(prompt, meta) };
  } catch (firstError) {
    // The invoking agent did not answer in time: the whole run stops (and can be resumed), it is not a failed file
    if (firstError && firstError.code === 'HOST_TIMEOUT') throw firstError;
    // Cut off at the token limit: asking again would be cut off at the same place
    if (firstError && firstError.code === 'AI_TRUNCATED') {
      return { error: `${firstError.message}: the file is too large for the AI to rewrite in one answer` };
    }
    logger.warn(`AI provider error (${firstError.message}); retrying once`);
    try {
      return { text: await complete(prompt, meta) };
    } catch (secondError) {
      if (secondError && secondError.code === 'HOST_TIMEOUT') throw secondError;
      return { error: secondError.message };
    }
  }
}

const needsHuman = (reason, extra = {}) => ({ resolved: false, kind: 'needs_human', reason, questions: [], ...extra });

// One conflicted file, already described by `input` (see buildConflictInput): guardrails, the
// deterministic orphan check, one provider call, strict acceptance, then write + stage + verify.
// Returns { entry } when the file is done, or { stop } with the result of the whole step (needs_human /
// needs_dependency). Shared by the commit-by-commit flow and the snapshot strategy.
async function resolveFileWithAi({ git, cwd, filePath, input, complete, budget, limits, verifyCommands = [], done = [], what = '', decisive = false, humanAnswer = null, feedback = '', tools = null, retry = false }) {
  const label = filePath;
  const file = { path: filePath };
  const biggest = Math.max(...[input.ours, input.theirs, input.conflicted].map(text => Buffer.byteLength(text || '', 'utf8')));
  if ([input.ours, input.theirs, input.conflicted].some(isBinary)) {
    return { stop: needsHuman(`${label} is a binary file`, { files: done }) };
  }
  if (biggest > limits.maxFileBytes) {
    return { stop: needsHuman(`${label} is larger than ${Math.round(limits.maxFileBytes / 1024)} KB`, { files: done }) };
  }

  // Every hunk edits a place that isn't on the release branch: the commit builds on unreleased
  // work, which is a dependency, not something to guess around (no AI call needed)
  const { orphan, missing } = input.checks;
  // With release.orphanToResolver, a file whose every hunk is orphan but that references nothing that is missing goes to the
  // resolver (AI or agent), which can tell a real dependency from code that only moved; the prompt still lets it answer needs_dependency
  const handToResolver = Boolean(limits.orphanToResolver) && missing.length === 0;
  if (orphan.total > 0 && orphan.orphans.length === orphan.total && !handToResolver) {
    // ...unless the release already carries what the commit adds: then the commit is superseded, not blocked on anything
    const applied = deltaAlreadyApplied(input.delta, input.ours);
    if (applied.applied) {
      await git.raw(['checkout', '--ours', '--', file.path]);
      await git.raw(['add', '--', file.path]);
      events.emit({ event: 'resolved', file: file.path, action: 'already_applied', source: 'tool' });
      logger.info(`${label}: the release already has everything the commit adds (${applied.added} line(s) added, ${applied.removed} removed): kept as it is`);
      return {
        entry: {
          path: file.path,
          action: 'already_applied',
          report: {
            confidence: 'high',
            keptFromOurs: 'the whole file: the release branch already carries what the commit adds',
            carriedFromCommit: 'nothing: its meaningful changes are already on the release',
            evidence: [{ tool: 'tool', args: '', finding: `all ${applied.added} meaningful added line(s) of the delta are in OURS and none of its ${applied.removed} removed line(s) is; every hunk anchor is missing because the surroundings changed` }]
          }
        }
      };
    }
    return {
      stop: {
        resolved: false,
        kind: 'needs_dependency',
        reason: `all ${orphan.total} hunk(s) of ${label} edit code that is not on the release branch`,
        missingSymbols: missing.map(symbol => symbol.name),
        missingFiles: missing.map(symbol => symbol.expected),
        needsCommits: [],
        orphan,
        file: file.path,
        files: done
      }
    };
  }

  if (budget.calls >= limits.maxCalls) {
    return { stop: needsHuman(`the limit of ${limits.maxCalls} AI calls per run was reached`, { files: done }) };
  }
  if (decisive) {
    // A person delegated the decision: these calls have a limit of their own
    const max = Number.isInteger(limits.maxDecisiveCalls) ? limits.maxDecisiveCalls : DEFAULT_LIMITS.maxDecisiveCalls;
    budget.decisive = budget.decisive || 0;
    if (budget.decisive >= max) {
      return { stop: needsHuman(`the limit of ${max} decisive AI calls per run was reached`, { files: done }) };
    }
    budget.decisive++;
  }
  budget.calls++;
  // A file the model cannot write back whole is answered with a hunk patch, which the tool applies
  const fileBytes = Math.max(...[input.ours, input.theirs].map(text => Buffer.byteLength(text || '', 'utf8')));
  const patchMode = limits.budgets ? chooseAnswerMode(limits.budgets, fileBytes, hasConflictMarkers(input.conflicted || '')) === 'patch' : false;
  if (!patchMode && limits.budgets && fileBytes * 1.15 > limits.budgets.maxWholeFileBytes) {
    return { stop: needsHuman(`${label} is too large for the model to write back whole (about ${Math.round(fileBytes / 1024)} KB, output limit about ${Math.round(limits.budgets.maxWholeFileBytes / 1024)} KB) and has no conflict regions to patch`, { files: done }) };
  }
  logger.info(`Asking the AI to ${decisive ? 'decide' : 'resolve'} ${label}${what ? ` (${what})` : ''}${patchMode ? ' [hunk patch]' : ''}...`);
  const prompt = decisive || humanAnswer || feedback || patchMode ? renderDecisivePrompt(input.values, { decisive, humanAnswer, feedback, patchMode }) : renderConflictPrompt(input.values);
  // Native tool calling or the JSON protocol: the model may investigate (read-only) before it answers
  let toolCalls = [];
  const useTools = tools && (tools.mode === 'native' || tools.mode === 'protocol') && tools.toolbox;
  const answer = useTools
    ? await callWithTools({ tools, prompt, complete, budgets: limits.budgets || computeBudgets(), label })
    : await callProvider(complete, prompt, {
      kind: feedback || retry ? 'retry' : (decisive ? 'decide' : 'resolve'), mode: decisive ? 'decisive' : 'normal', file: file.path, taskId: input.values && input.values.taskId,
      conflictType: input.values && input.values.conflictType, input, limits: { maxFileBytes: limits.maxFileBytes, answerMode: patchMode ? 'patch' : 'file' }
    });
  if (answer.calls) {
    toolCalls = answer.calls;
    budget.toolCalls = (budget.toolCalls || 0) + toolCalls.length;
  }
  if (answer.error) {
    return { stop: needsHuman(`the AI provider failed: ${answer.error}`, { files: done }) };
  }

  const parsed = parseModelResponse(answer.text);
  if (parsed.error) {
    events.emit({ event: 'check_failed', file: file.path, check: 'answer shape', message: parsed.error });
    return { stop: needsHuman(`invalid AI answer for ${label}: ${parsed.error}`, { files: done }) };
  }
  const verdict = evaluateModelResult(parsed.result, { filePath: file.path, ours: input.ours, marked: input.conflicted }, { decisive });

  if (verdict.outcome === 'needs_dependency') {
    return {
      stop: {
        resolved: false,
        kind: 'needs_dependency',
        reason: verdict.reason,
        missingSymbols: [...new Set([...verdict.missingSymbols, ...missing.map(symbol => symbol.name)])],
        missingFiles: missing.map(symbol => symbol.expected),
        needsCommits: verdict.needsCommits,
        orphan,
        file: file.path,
        files: done
      }
    };
  }
  if (verdict.outcome === 'needs_human') {
    // The model asking for a person is a decision request; a "resolved" that the rules refuse is a failed check
    if (parsed.result.status === 'resolved') events.emit({ event: 'check_failed', file: file.path, check: 'acceptance rules', message: verdict.reason });
    return { stop: needsHuman(`${label}: ${verdict.reason}`, { questions: verdict.questions, files: done }) };
  }

  // Accepted: apply it to this file only, and only inside the working tree
  const target = path.resolve(cwd, file.path);
  if (!target.startsWith(`${path.resolve(cwd)}${path.sep}`)) {
    return { stop: needsHuman(`${label} resolves outside the repository`, { files: done }) };
  }

  if (verdict.action === 'drop') {
    await git.raw(['rm', '-f', '--', file.path]);
    return { entry: { path: file.path, action: 'drop', report: { ...verdict.report, toolCalls: summariseCalls(toolCalls) }, decisive, arbiter: summariseArbiter(input.values && input.values.arbiter) } };
  }

  fs.writeFileSync(target, verdict.content, 'utf8');
  await git.raw(['add', '--', file.path]);
  for (const template of verifyCommands) {
    const check = await runVerifyCommand(template, file.path, cwd);
    if (!check.ok) {
      events.emit({ event: 'check_failed', file: file.path, check: 'verify command', message: `${check.command}${check.output ? `: ${check.output}` : ''}` });
      return { stop: needsHuman(`the verify command "${check.command}" failed for ${label}${check.output ? `: ${check.output}` : ''}`, { files: done }) };
    }
  }
  events.emit({ event: 'resolved', file: file.path, action: 'write', source: 'ai', decisive: Boolean(decisive) });
  return { entry: { path: file.path, action: 'write', report: { ...verdict.report, toolCalls: summariseCalls(toolCalls) }, decisive, arbiter: summariseArbiter(input.values && input.values.arbiter) } };
}

// What the toolbox actually ran for this file (not what the model says it ran): [{ tool, args, finding }]
function summariseCalls(calls) {
  return calls.map(call => ({ tool: call.tool, args: JSON.stringify(call.args).slice(0, 160), ok: call.ok, finding: call.finding || '' }));
}

// Resolves the conflicts of `commits[index]`, which git left in progress, one file at a time:
// each unmerged file goes to the model once, and its answer is only applied when it passes every
// acceptance rule. Files are written and staged; the caller continues the cherry-pick (or aborts it
// when the result is not `resolved`). The model's text is data: nothing it returns is executed.
//   complete(prompt) -> Promise<string>   the provider (injected)
//   budget { calls }                      AI calls made so far in this run (shared, mutated)
// Returns { resolved: true, files: [{ path, action, report? }] }, or
//   { resolved: false, kind: 'needs_human', reason, questions, files }
//   { resolved: false, kind: 'needs_dependency', reason, missingSymbols, orphan, files }
async function resolveCommitConflicts({ git, cwd, config, taskId, baseBranch, commits, index, complete, budget, closure = null, capabilities = null, arbiterBranch = null }) {
  const limits = limitsFromConfig(config, capabilities);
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

    const input = await buildConflictInput({ git, cwd, taskId, baseBranch, commits, index, file, closure, arbiterBranch });
    const outcome = await resolveFileWithAi({ git, cwd, filePath: file.path, input, complete, budget, limits, verifyCommands, done, what: commits[index].hash.slice(0, 8) });
    if (outcome.stop) return outcome.stop;
    done.push(outcome.entry);
  }

  return { resolved: true, files: done };
}

module.exports = {
  DEFAULT_LIMITS,
  limitsFromConfig,
  needsHuman,
  resolveFileWithAi,
  splitCommand,
  runVerifyCommand,
  resolveCommitConflicts
};
