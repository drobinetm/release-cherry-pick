'use strict';

const inquirer = require('inquirer');
const logger = require('../utils/logger');
const { ConfigError } = require('../utils/errors');
const { resolveAiSettings, completeText, createToolSession } = require('../ai/client');
const { resolveCapabilities, describeCapabilities } = require('../ai/capabilities');
const { computeBudgets } = require('../ai/budget');
const { createHostChannel, resolveRunDir, DEFAULT_WAIT_SECONDS } = require('../ai/host');
const { createGit } = require('../git/instance');

// A resolved file can be as large as the file itself, so the answer needs far more room than the
// MR text does
const CONFLICT_MAX_TOKENS = 16384;
// ...and more time to write it than a short MR description takes
const CONFLICT_TIMEOUT_MS = 300000;

const QUESTION = 'Authorize the AI to fix the conflicts found on the branches?';

async function askWithInquirer(message) {
  const { aiResolve } = await inquirer.prompt([{ type: 'confirm', name: 'aiResolve', message, default: false }]);
  return aiResolve;
}

// Whether the AI may try to resolve cherry-pick conflicts in this run. It needs ai.enabled with a
// provider, model and key; then --ai-resolve authorizes it, --no-ai-resolve forbids it, and with
// neither the user is asked, once, the first time a conflict needs it (default: no).
//   { available, authorized(), complete(prompt), budget }
// Host mode: the invoking agent is the AI. No provider, model, key, third-party disclosure or consent screen: every decision is
// handed over through the run directory (see ai/host.js) and the agent's answer goes through the same checks as a provider's.
async function createHostGate({ options, onEvent = null }) {
  const flag = options.aiResolve;
  let repoRoot;
  try {
    repoRoot = String(await createGit().raw(['rev-parse', '--show-toplevel'])).trim() || null;
  } catch {
    repoRoot = null;
  }
  const waitSeconds = options.hostWait === undefined ? DEFAULT_WAIT_SECONDS : Number(options.hostWait);
  if (!Number.isFinite(waitSeconds) || waitSeconds < 0) throw new ConfigError('--host-wait must be a number of seconds (0 or more)');
  const { runId, runDir } = resolveRunDir({ hostDir: options.hostDir || null, repoRoot, runId: options.resume || null });
  // Answers left in the directory are only trusted when this tool made it (run.json), never in one someone else prepared
  const allowReuse = require('fs').existsSync(require('path').join(runDir, 'run.json'));
  const channel = createHostChannel({ allowReuse, runDir, runId, waitSeconds, pollMs: Number(process.env.RCP_HOST_POLL_MS) || undefined, agent: options.hostAgent || null, onEvent });
  logger.info('AI: decisions are made by the invoking agent (host mode); nothing is sent to a configured provider.');
  logger.info(`host: run directory ${runDir} (requests are written there; answer each with response-<n>.json)`);
  return {
    host: channel,
    hostAgent: options.hostAgent || null,
    // Large budgets: the agent is not bound to a configured model's output limit
    capabilities: { providerId: 'host', model: 'invoking-agent', toolCalling: false, structuredOutput: true, reasoning: false, contextWindow: 1000000, maxOutput: 32000, mode: 'host', warnings: [], source: {} },
    createToolSession: null,
    available: flag !== false,
    budget: { calls: 0 },
    complete: (prompt, meta) => channel.request(prompt, meta),
    async authorized() { return flag !== false; }
  };
}

async function createAiConflictGate({ options, config, ask = askWithInquirer, onEvent = null }) {
  if (options.aiMode === 'host' || (config && config.ai && config.ai.provider === 'host')) return createHostGate({ options, onEvent });
  const { settings, problem } = await resolveAiSettings(config, { purpose: 'conflict' });
  const flag = options.aiResolve;
  const forcedMode = ['native', 'protocol', 'prefetch'].includes(options.aiMode) ? options.aiMode : null;
  if (options.aiMode && !forcedMode) throw new ConfigError(`--ai-mode must be native, protocol, prefetch or host (got "${options.aiMode}")`);

  if (flag === true && !settings) {
    throw new ConfigError(`--ai-resolve needs AI to be configured: ${problem}`);
  }

  let decision = flag === true ? true : (flag === false || !settings ? false : null);

  // What the model can do decides how it is asked to investigate; shown once when the AI can be used in this run
  let capabilities = null;
  if (settings && flag !== false) {
    capabilities = await resolveCapabilities(config, { forcedMode });
    logger.info(describeCapabilities(capabilities));
    for (const warning of capabilities.warnings) logger.warn(warning);
  }

  return {
    capabilities,
    // A native tool-calling session for one file (the model's own multi-turn conversation with the read-only tools)
    createToolSession: (definitions) => createToolSession(settings, definitions, { maxTokens: capabilities ? computeBudgets(capabilities).maxTokens : CONFLICT_MAX_TOKENS, timeoutMs: CONFLICT_TIMEOUT_MS }),
    available: Boolean(settings) && flag !== false,
    budget: { calls: 0 },
    // The answer may be as long as the model allows (a hunk patch for a large file is short, a whole file is not)
    complete: (prompt) => completeText(settings, prompt, { maxTokens: capabilities ? computeBudgets(capabilities).maxTokens : CONFLICT_MAX_TOKENS, timeoutMs: CONFLICT_TIMEOUT_MS }),
    async authorized() {
      if (decision === null) {
        logger.warn(`The AI provider (${settings.providerId}) would receive the SOURCE CODE of the conflicted files (the release branch's version, the commit's version and the commit's changes), not just task and commit messages. Lock files and secrets are never sent.`);
        decision = await ask(QUESTION);
      }
      return decision;
    }
  };
}

module.exports = { createAiConflictGate, QUESTION, CONFLICT_MAX_TOKENS };
