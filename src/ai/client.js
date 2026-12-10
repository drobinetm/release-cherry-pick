'use strict';

const Anthropic = require('@anthropic-ai/sdk');
const {
  DEFAULT_PROVIDER,
  loadProviderCatalog,
  resolveApiKey,
  resolveBaseURL
} = require('../config/ai-providers');

const DEFAULT_MAX_TOKENS = 4096;

async function generateWithAnthropic({ apiKey, model, prompt, baseURL, maxTokens = DEFAULT_MAX_TOKENS }) {
  const client = new Anthropic({ apiKey, baseURL: baseURL || undefined });
  const response = await client.messages.create({
    model,
    max_tokens: maxTokens,
    messages: [{ role: 'user', content: prompt }]
  });
  const textBlock = response.content.find((b) => b.type === 'text');
  if (!textBlock) {
    throw new Error('Anthropic response contained no text block');
  }
  return textBlock.text.trim();
}

const GOOGLE_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

async function generateWithGoogle({ apiKey, model, prompt, maxTokens = DEFAULT_MAX_TOKENS }) {
  // The key goes in a header, never in the URL, where it would end up in proxy/access logs
  const url = `${GOOGLE_API_BASE}/models/${encodeURIComponent(model)}:generateContent`;
  const response = await globalThis.fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: maxTokens }
    })
  });

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(`Google API error ${response.status}: ${errorBody}`);
  }

  const data = await response.json();
  const parts = data.candidates && data.candidates[0] && data.candidates[0].content
    ? data.candidates[0].content.parts || []
    : [];
  const text = parts.map((part) => part.text || '').join('').trim();
  if (!text) {
    throw new Error('Google response contained no content');
  }
  return text;
}

async function generateWithOpenAICompatible({ apiKey, model, prompt, baseURL, maxTokens = DEFAULT_MAX_TOKENS }) {
  if (!baseURL) {
    throw new Error('No API base URL configured for this provider');
  }
  const url = `${String(baseURL).replace(/\/+$/, '')}/chat/completions`;
  const response = await globalThis.fetch(url, {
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
  });

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(`Provider API error ${response.status}: ${errorBody}`);
  }

  const data = await response.json();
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
  return content.trim();
}

// Resolves provider, key, endpoint and model from the config. Returns { settings } when AI can be
// used, or { problem } saying why not (callers decide whether that is a warning or an error).
async function resolveAiSettings(config) {
  if (!config.ai || !config.ai.enabled) {
    return { problem: 'AI is disabled (ai.enabled is false)' };
  }

  const providerId = String(config.ai.provider || DEFAULT_PROVIDER).toLowerCase();
  const catalog = await loadProviderCatalog().catch(() => ({}));
  const providerEntry = catalog[providerId];

  const apiKey = resolveApiKey(config, providerId, providerEntry);
  if (!apiKey) {
    const envHint = providerEntry ? ' or its env var' : '';
    return { problem: `no API key for ${providerId} (config.ai.apiKey${envHint})` };
  }

  const model = config.ai.model;
  if (!model) {
    return { problem: 'no model saved in configuration' };
  }

  return { settings: { providerId, apiKey, model, baseURL: resolveBaseURL(providerId, providerEntry, config) } };
}

// One prompt in, the model's text out, through whichever provider the settings name
async function completeText(settings, prompt, { maxTokens = DEFAULT_MAX_TOKENS } = {}) {
  const { providerId, apiKey, model, baseURL } = settings;
  if (providerId === 'anthropic' || (baseURL && baseURL.includes('api.anthropic.com'))) {
    return generateWithAnthropic({ apiKey, model, prompt, baseURL, maxTokens });
  }
  if (providerId === 'google') {
    return generateWithGoogle({ apiKey, model, prompt, maxTokens });
  }
  return generateWithOpenAICompatible({ apiKey, model, prompt, baseURL, maxTokens });
}

module.exports = {
  DEFAULT_MAX_TOKENS,
  resolveAiSettings,
  completeText,
  generateWithAnthropic,
  generateWithGoogle,
  generateWithOpenAICompatible
};
