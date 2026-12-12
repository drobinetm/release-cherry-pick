'use strict';

const Anthropic = require('@anthropic-ai/sdk');
const { conflictTarget } = require('./capabilities');
const {
  DEFAULT_PROVIDER,
  loadProviderCatalog,
  resolveApiKey,
  resolveBaseURL
} = require('../config/ai-providers');

const DEFAULT_MAX_TOKENS = 4096;

// The model ran out of output tokens: what it wrote is cut off and must not be used as an answer
class AiTruncatedError extends Error {
  constructor(provider) {
    super(`the ${provider} answer was cut off at the output token limit`);
    this.name = 'AiTruncatedError';
    this.code = 'AI_TRUNCATED';
  }
}
// A provider that never answers must not hang the release
const DEFAULT_TIMEOUT_MS = 120000;

// The whole exchange (headers and body) must finish within `timeoutMs`. Returns { ok, status, text }.
async function requestWithTimeout(url, init, timeoutMs) {
  const controller = new globalThis.AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await globalThis.fetch(url, { ...init, signal: controller.signal });
    return { ok: response.ok, status: response.status, text: await response.text() };
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`the AI provider did not answer within ${Math.round(timeoutMs / 1000)} s`, { cause: error });
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function generateWithAnthropic({ apiKey, model, prompt, baseURL, maxTokens = DEFAULT_MAX_TOKENS, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const client = new Anthropic({ apiKey, baseURL: baseURL || undefined, timeout: timeoutMs, maxRetries: 1 });
  const response = await client.messages.create({
    model,
    max_tokens: maxTokens,
    messages: [{ role: 'user', content: prompt }]
  });
  if (response.stop_reason === 'max_tokens') {
    throw new AiTruncatedError('Anthropic');
  }
  const textBlock = response.content.find((b) => b.type === 'text');
  if (!textBlock) {
    throw new Error('Anthropic response contained no text block');
  }
  return textBlock.text.trim();
}

const GOOGLE_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

async function generateWithGoogle({ apiKey, model, prompt, maxTokens = DEFAULT_MAX_TOKENS, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  // The key goes in a header, never in the URL, where it would end up in proxy/access logs
  const url = `${GOOGLE_API_BASE}/models/${encodeURIComponent(model)}:generateContent`;
  const response = await requestWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: maxTokens }
    })
  }, timeoutMs);

  if (!response.ok) {
    throw new Error(`Google API error ${response.status}: ${response.text}`);
  }

  const data = JSON.parse(response.text);
  if (data.candidates && data.candidates[0] && data.candidates[0].finishReason === 'MAX_TOKENS') {
    throw new AiTruncatedError('Google');
  }
  const parts = data.candidates && data.candidates[0] && data.candidates[0].content
    ? data.candidates[0].content.parts || []
    : [];
  const text = parts.map((part) => part.text || '').join('').trim();
  if (!text) {
    throw new Error('Google response contained no content');
  }
  return text;
}

async function generateWithOpenAICompatible({ apiKey, model, prompt, baseURL, maxTokens = DEFAULT_MAX_TOKENS, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  if (!baseURL) {
    throw new Error('No API base URL configured for this provider');
  }
  const url = `${String(baseURL).replace(/\/+$/, '')}/chat/completions`;
  const response = await requestWithTimeout(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model,
      // Generous budget: some models (e.g. reasoning/"thinking" variants) spend part of
      // max_tokens on hidden reasoning before writing the visible answer, and a small budget can
      // leave `content` empty with finish_reason "length" even though the request "succeeded".
      max_tokens: maxTokens,
      messages: [{ role: 'user', content: prompt }]
    })
  }, timeoutMs);

  if (!response.ok) {
    throw new Error(`Provider API error ${response.status}: ${response.text}`);
  }

  const data = JSON.parse(response.text);
  const choice = data.choices && data.choices[0];
  const content = choice && choice.message ? choice.message.content : null;
  if (!content) {
    // Surface finish_reason (e.g. "length", "content_filter") so a future failure is diagnosable
    // instead of a bare "no content" — this is what happens if max_tokens runs out before the
    // model writes visible output, or if the provider filtered the response.
    const finishReason = choice ? choice.finish_reason : undefined;
    const hint = finishReason ? ` (finish_reason: ${finishReason})` : ` — raw response: ${JSON.stringify(data).slice(0, 300)}`;
    throw new Error(`Provider response contained no content${hint}`);
  }
  if (choice.finish_reason === 'length') {
    throw new AiTruncatedError('OpenAI-compatible provider');
  }
  return content.trim();
}

// Resolves provider, key, endpoint and model from the config. Returns { settings } when AI can be
// used, or { problem } saying why not (callers decide whether that is a warning or an error).
async function resolveAiSettings(config, { purpose = 'text' } = {}) {
  if (!config.ai || !config.ai.enabled) {
    return { problem: 'AI is disabled (ai.enabled is false)' };
  }

  // Conflict resolution may use its own model (ai.conflictModel: "provider/model"); a key saved for another provider is never sent to it
  const target = purpose === 'conflict' ? conflictTarget(config) : { providerId: String(config.ai.provider || DEFAULT_PROVIDER).toLowerCase(), model: config.ai.model, separate: false };
  const providerId = target.providerId;
  // Host mode: the AI is the invoking agent; there is no provider, model or key to resolve
  if (providerId === 'host') return { settings: { providerId: 'host', host: true, model: 'invoking-agent', apiKey: '', baseURL: '' } };
  const catalog = await loadProviderCatalog().catch(() => ({}));
  const providerEntry = catalog[providerId];

  const keyConfig = target.separate ? { ...config, ai: { ...config.ai, apiKey: config.ai.conflictApiKey || '', baseURL: '' } } : config;
  const apiKey = resolveApiKey(keyConfig, providerId, providerEntry);
  if (!apiKey) {
    const envHint = providerEntry ? ' or its env var' : '';
    return { problem: `no API key for ${providerId} (config.ai.apiKey${envHint})` };
  }

  const model = target.model;
  if (!model) {
    return { problem: 'no model saved in configuration' };
  }

  return { settings: { providerId, apiKey, model, baseURL: resolveBaseURL(providerId, providerEntry, keyConfig) } };
}

// One prompt in, the model's text out, through whichever provider the settings name
async function completeText(settings, prompt, { maxTokens = DEFAULT_MAX_TOKENS, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const { providerId, apiKey, model, baseURL } = settings;
  if (settings.host) throw new Error('host mode has no direct provider: the invoking agent answers through the run directory');
  if (providerId === 'anthropic' || (baseURL && baseURL.includes('api.anthropic.com'))) {
    return generateWithAnthropic({ apiKey, model, prompt, baseURL, maxTokens, timeoutMs });
  }
  if (providerId === 'google') {
    return generateWithGoogle({ apiKey, model, prompt, maxTokens, timeoutMs });
  }
  return generateWithOpenAICompatible({ apiKey, model, prompt, baseURL, maxTokens, timeoutMs });
}

// ---- Native tool calling: one multi-turn session per file, per provider ---------------------------------------------
// A session is { start(prompt), submit(results, { allowTools }) } and every step is either
//   { kind: 'tools', calls: [{ id, name, args, argError? }] }   the model wants these read-only tools run, or
//   { kind: 'final', text }                                    its answer.
// `results` are [{ id, name, text, ok }]. The model's text and tool arguments are data, never executed here.

const parseArgs = (raw) => {
  if (raw && typeof raw === 'object') return { args: raw };
  try {
    const parsed = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? { args: parsed } : { args: {}, argError: 'the arguments are not a JSON object' };
  } catch {
    return { args: {}, argError: 'the arguments are not valid JSON' };
  }
};

function openAiToolSession({ apiKey, model, baseURL, definitions, maxTokens, timeoutMs }) {
  if (!baseURL) throw new Error('No API base URL configured for this provider');
  const url = `${String(baseURL).replace(/\/+$/, '')}/chat/completions`;
  const messages = [];
  const tools = definitions.map(item => ({ type: 'function', function: { name: item.name, description: item.description, parameters: item.parameters } }));

  async function post(allowTools) {
    const response = await requestWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, max_tokens: maxTokens, messages, ...(allowTools ? { tools, tool_choice: 'auto' } : {}) })
    }, timeoutMs);
    if (!response.ok) throw new Error(`Provider API error ${response.status}: ${response.text}`);
    const data = JSON.parse(response.text);
    const choice = data.choices && data.choices[0];
    if (!choice || !choice.message) throw new Error('Provider response contained no message');
    messages.push({ role: 'assistant', ...choice.message });
    const calls = (choice.message.tool_calls || []).filter(call => call && call.function);
    if (calls.length > 0) {
      return { kind: 'tools', calls: calls.map(call => ({ id: call.id, name: call.function.name, ...parseArgs(call.function.arguments) })) };
    }
    if (choice.finish_reason === 'length') throw new AiTruncatedError('OpenAI-compatible provider');
    if (!choice.message.content) throw new Error(`Provider response contained no content${choice.finish_reason ? ` (finish_reason: ${choice.finish_reason})` : ''}`);
    return { kind: 'final', text: String(choice.message.content).trim() };
  }

  return {
    async start(prompt) {
      messages.push({ role: 'user', content: prompt });
      return post(true);
    },
    async submit(results, { allowTools = true } = {}) {
      for (const result of results) messages.push({ role: 'tool', tool_call_id: result.id, content: result.text });
      return post(allowTools);
    }
  };
}

function anthropicToolSession({ apiKey, model, baseURL, definitions, maxTokens, timeoutMs }) {
  const base = String(baseURL || 'https://api.anthropic.com').replace(/\/+$/, '');
  const url = base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`;
  const messages = [];
  const tools = definitions.map(item => ({ name: item.name, description: item.description, input_schema: item.parameters }));

  async function post(allowTools) {
    const response = await requestWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
      // The history holds tool_use/tool_result blocks, which the API only accepts together with `tools`: keep them and forbid calls
      body: JSON.stringify({ model, max_tokens: maxTokens, messages, tools, ...(allowTools ? {} : { tool_choice: { type: 'none' } }) })
    }, timeoutMs);
    if (!response.ok) throw new Error(`Anthropic API error ${response.status}: ${response.text}`);
    const data = JSON.parse(response.text);
    const blocks = Array.isArray(data.content) ? data.content : [];
    messages.push({ role: 'assistant', content: blocks });
    const uses = blocks.filter(block => block.type === 'tool_use');
    if (uses.length > 0) return { kind: 'tools', calls: uses.map(block => ({ id: block.id, name: block.name, ...parseArgs(block.input) })) };
    if (data.stop_reason === 'max_tokens') throw new AiTruncatedError('Anthropic');
    const text = blocks.filter(block => block.type === 'text').map(block => block.text).join('').trim();
    if (!text) throw new Error('Anthropic response contained no text block');
    return { kind: 'final', text };
  }

  return {
    async start(prompt) {
      messages.push({ role: 'user', content: prompt });
      return post(true);
    },
    async submit(results, { allowTools = true } = {}) {
      messages.push({ role: 'user', content: results.map(result => ({ type: 'tool_result', tool_use_id: result.id, content: result.text, ...(result.ok ? {} : { is_error: true }) })) });
      return post(allowTools);
    }
  };
}

function googleToolSession({ apiKey, model, definitions, maxTokens, timeoutMs }) {
  const url = `${GOOGLE_API_BASE}/models/${encodeURIComponent(model)}:generateContent`;
  const contents = [];
  const tools = [{ functionDeclarations: definitions.map(item => ({ name: item.name, description: item.description, parameters: item.parameters })) }];

  async function post(allowTools) {
    const response = await requestWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({ contents, ...(allowTools ? { tools } : {}), generationConfig: { maxOutputTokens: maxTokens } })
    }, timeoutMs);
    if (!response.ok) throw new Error(`Google API error ${response.status}: ${response.text}`);
    const data = JSON.parse(response.text);
    const candidate = data.candidates && data.candidates[0];
    const parts = candidate && candidate.content ? candidate.content.parts || [] : [];
    contents.push({ role: 'model', parts });
    const calls = parts.filter(part => part.functionCall);
    if (calls.length > 0) return { kind: 'tools', calls: calls.map((part, index) => ({ id: `${part.functionCall.name}#${index}`, name: part.functionCall.name, ...parseArgs(part.functionCall.args) })) };
    if (candidate && candidate.finishReason === 'MAX_TOKENS') throw new AiTruncatedError('Google');
    const text = parts.map(part => part.text || '').join('').trim();
    if (!text) throw new Error('Google response contained no content');
    return { kind: 'final', text };
  }

  return {
    async start(prompt) {
      contents.push({ role: 'user', parts: [{ text: prompt }] });
      return post(true);
    },
    async submit(results, { allowTools = true } = {}) {
      contents.push({ role: 'user', parts: results.map(result => ({ functionResponse: { name: result.name, response: { result: result.text } } })) });
      return post(allowTools);
    }
  };
}

function createToolSession(settings, definitions, { maxTokens = DEFAULT_MAX_TOKENS, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const { providerId, apiKey, model, baseURL } = settings;
  const common = { apiKey, model, baseURL, definitions, maxTokens, timeoutMs };
  if (providerId === 'anthropic' || (baseURL && baseURL.includes('api.anthropic.com'))) return anthropicToolSession(common);
  if (providerId === 'google') return googleToolSession(common);
  return openAiToolSession(common);
}

module.exports = {
  AiTruncatedError,
  DEFAULT_MAX_TOKENS,
  DEFAULT_TIMEOUT_MS,
  resolveAiSettings,
  completeText,
  createToolSession,
  generateWithAnthropic,
  generateWithGoogle,
  generateWithOpenAICompatible
};
