'use strict';

const { loadProviderCatalog, DEFAULT_PROVIDER } = require('../config/ai-providers');

// What the configured model can do, so the way the AI is asked to investigate adapts to it instead of assuming a
// provider. Sources, in order: config ai.capabilities (an override) > the models.dev catalog (tool_call,
// structured_output, reasoning, limit.context, limit.output) > conservative defaults (no tools, 32k context, 4k
// output) when the model is unknown or the catalog is offline.

const DEFAULTS = { toolCalling: false, structuredOutput: false, reasoning: false, contextWindow: 32000, maxOutput: 4096 };
const FIELDS = Object.keys(DEFAULTS);
// Below this a model cannot carry a conflict prompt plus an investigation loop
const PROTOCOL_MIN_CONTEXT = 64000;
const MIN_OUTPUT = 8000;

const cache = new Map();

// "provider/model" (the model may itself contain slashes: openrouter/anthropic/claude-x) -> { providerId, model }
function parseModelRef(text) {
  const value = String(text || '').trim();
  const slash = value.indexOf('/');
  if (slash <= 0 || slash === value.length - 1) return null;
  return { providerId: value.slice(0, slash).toLowerCase(), model: value.slice(slash + 1) };
}

// The provider/model the conflict resolution uses: ai.conflictModel when set, else the main one
function conflictTarget(config) {
  const ai = (config && config.ai) || {};
  const own = parseModelRef(ai.conflictModel);
  if (own) return { ...own, separate: own.providerId !== String(ai.provider || DEFAULT_PROVIDER).toLowerCase() || own.model !== ai.model };
  return { providerId: String(ai.provider || DEFAULT_PROVIDER).toLowerCase(), model: ai.model || '', separate: false };
}

const isCount = (value) => Number.isInteger(value) && value > 0;

function fromCatalog(entry) {
  if (!entry || typeof entry !== 'object') return {};
  const found = {};
  if (typeof entry.tool_call === 'boolean') found.toolCalling = entry.tool_call;
  if (typeof entry.structured_output === 'boolean') found.structuredOutput = entry.structured_output;
  if (typeof entry.reasoning === 'boolean') found.reasoning = entry.reasoning;
  if (entry.limit && isCount(entry.limit.context)) found.contextWindow = entry.limit.context;
  if (entry.limit && isCount(entry.limit.output)) found.maxOutput = entry.limit.output;
  return found;
}

function fromOverride(override) {
  if (!override || typeof override !== 'object') return {};
  const found = {};
  for (const field of ['toolCalling', 'structuredOutput', 'reasoning']) if (typeof override[field] === 'boolean') found[field] = override[field];
  for (const field of ['contextWindow', 'maxOutput']) if (isCount(override[field])) found[field] = override[field];
  return found;
}

// The way the model is asked to investigate: native tool calling > a JSON protocol (only for a model that is at least
// medium: context >= 64k) > deterministic prefetch. `forced` ('native' | 'protocol' | 'prefetch') is --ai-mode.
function selectMode(capabilities, forced = null) {
  if (forced === 'native' || forced === 'protocol' || forced === 'prefetch') return forced;
  if (capabilities.toolCalling) return 'native';
  if (capabilities.contextWindow >= PROTOCOL_MIN_CONTEXT) return 'protocol';
  return 'prefetch';
}

function suitability(capabilities) {
  const warnings = [];
  if (!capabilities.toolCalling && capabilities.contextWindow < PROTOCOL_MIN_CONTEXT) {
    warnings.push(`${capabilities.providerId}/${capabilities.model} has no tool calling and a context of only ${capabilities.contextWindow} tokens`);
  }
  if (capabilities.maxOutput < MIN_OUTPUT) {
    warnings.push(`${capabilities.providerId}/${capabilities.model} can write at most ${capabilities.maxOutput} tokens per answer`);
  }
  return warnings.length > 0
    ? [...warnings, 'conflict resolution may be unreliable: set ai.conflictModel to a model with tool calling, a context of 64k+ and 8k+ output']
    : [];
}

// { providerId, model, toolCalling, structuredOutput, reasoning, contextWindow, maxOutput, source, mode, warnings }
// `catalog` can be injected (tests); otherwise models.dev is loaded (and cached by ai-providers.js)
async function resolveCapabilities(config, { catalog = null, forcedMode = null } = {}) {
  const target = conflictTarget(config);
  const ai = (config && config.ai) || {};
  const override = target.separate ? {} : ai.capabilities;
  const key = JSON.stringify([target.providerId, target.model, override || null, forcedMode, Boolean(catalog)]);
  if (!catalog && cache.has(key)) return cache.get(key);

  let entry;
  try {
    const loaded = catalog || await loadProviderCatalog();
    const provider = loaded[target.providerId];
    entry = provider && provider.models ? provider.models[target.model] : null;
  } catch {
    entry = null;
  }

  const catalogValues = fromCatalog(entry);
  const overrideValues = fromOverride(override);
  const capabilities = { providerId: target.providerId, model: target.model, source: {} };
  for (const field of FIELDS) {
    if (field in overrideValues) { capabilities[field] = overrideValues[field]; capabilities.source[field] = 'override'; }
    else if (field in catalogValues) { capabilities[field] = catalogValues[field]; capabilities.source[field] = 'catalog'; }
    else { capabilities[field] = DEFAULTS[field]; capabilities.source[field] = 'default'; }
  }
  capabilities.mode = selectMode(capabilities, forcedMode);
  capabilities.warnings = suitability(capabilities);
  if (!catalog) cache.set(key, capabilities);
  return capabilities;
}

// "AI: openai/gpt-x: tools yes, context 128000, output 16384, mode: native"
function describeCapabilities(capabilities) {
  return `AI: ${capabilities.providerId}/${capabilities.model}: tools ${capabilities.toolCalling ? 'yes' : 'no'}, context ${capabilities.contextWindow}, output ${capabilities.maxOutput}, mode: ${capabilities.mode}`;
}

const clearCapabilitiesCache = () => cache.clear();

module.exports = {
  DEFAULTS, PROTOCOL_MIN_CONTEXT, MIN_OUTPUT,
  parseModelRef, conflictTarget, selectMode, suitability, resolveCapabilities, describeCapabilities, clearCapabilitiesCache
};
