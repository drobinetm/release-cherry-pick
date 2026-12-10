'use strict';

const Anthropic = require('@anthropic-ai/sdk');
const logger = require('../utils/logger');
const {
  DEFAULT_PROVIDER,
  loadProviderCatalog,
  resolveApiKey,
  resolveBaseURL
} = require('../config/ai-providers');

const DEFAULT_LANGUAGE = 'es';

// "es" -> "Spanish", "pt-BR" -> "Portuguese (Brazil)"; anything Intl can't resolve is used as typed
// (e.g. "Spanish", "español"), so ai.language accepts a language code or a plain name.
function languageName(language) {
  const value = String(language || DEFAULT_LANGUAGE).trim() || DEFAULT_LANGUAGE;
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(value) || value;
  } catch {
    return value;
  }
}

function buildPrompt(taskId, description, commitLines, language = DEFAULT_LANGUAGE) {
  const lang = languageName(language);
  return `You are writing the title and description of a GitLab merge request for a release cherry-pick.
Task ID: ${taskId}
Task description: ${description}
Included commits:
${commitLines}

Write all the content in ${lang}, regardless of the language of the task description or the commit messages:
1. A concise MR title in ${lang}, at most ~72 characters, starting with "[${taskId}] " followed by a short summary.
2. A clear MR description in Markdown, in ${lang}, summarizing the change and referencing ${taskId}.

Return ONLY JSON, with no markdown fences, exactly like this: {"title": "...", "description": "..."}`;
}

async function generateWithAnthropic({ apiKey, model, prompt, baseURL }) {
  const client = new Anthropic({ apiKey, baseURL: baseURL || undefined });
  const response = await client.messages.create({
    model,
    max_tokens: 4096,
    messages: [{ role: 'user', content: prompt }]
  });
  const textBlock = response.content.find((b) => b.type === 'text');
  if (!textBlock) {
    throw new Error('Anthropic response contained no text block');
  }
  return textBlock.text.trim();
}

const GOOGLE_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

async function generateWithGoogle({ apiKey, model, prompt }) {
  // The key goes in a header, never in the URL, where it would end up in proxy/access logs
  const url = `${GOOGLE_API_BASE}/models/${encodeURIComponent(model)}:generateContent`;
  const response = await globalThis.fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: 4096 }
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

async function generateWithOpenAICompatible({ apiKey, model, prompt, baseURL }) {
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
      max_tokens: 4096,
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

async function generateMRTitleAndDescription(config, taskId, description, commits = []) {
  if (!config.ai || !config.ai.enabled) {
    return null;
  }

  const providerId = String(config.ai.provider || DEFAULT_PROVIDER).toLowerCase();

  const catalog = await loadProviderCatalog().catch(() => ({}));
  const providerEntry = catalog[providerId];

  const apiKey = resolveApiKey(config, providerId, providerEntry);
  if (!apiKey) {
    const envHint = providerEntry ? ` or its env var` : '';
    logger.warn(`AI enabled but no API key for ${providerId} (config.ai.apiKey${envHint}); using template MR content`);
    return null;
  }

  const baseURL = resolveBaseURL(providerId, providerEntry, config);
  const model = config.ai.model;
  if (!model) {
    logger.warn('AI enabled but no model saved in configuration; using template MR content');
    return null;
  }

  const commitLines = commits.map((c) => `- ${c.hash}: ${c.message}`).join('\n') || '(no commit messages available)';
  const prompt = buildPrompt(taskId, description, commitLines, config.ai.language);

  try {
    let rawText;
    if (providerId === 'anthropic' || (baseURL && baseURL.includes('api.anthropic.com'))) {
      rawText = await generateWithAnthropic({ apiKey, model, prompt, baseURL });
    } else if (providerId === 'google') {
      rawText = await generateWithGoogle({ apiKey, model, prompt });
    } else {
      rawText = await generateWithOpenAICompatible({ apiKey, model, prompt, baseURL });
    }

    const cleaned = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    const parsed = JSON.parse(cleaned);
    if (!parsed.title || !parsed.description) {
      return null;
    }

    return { title: parsed.title, description: parsed.description };
  } catch (error) {
    logger.warn(`AI MR content generation failed, falling back to template: ${error.message}`);
    return null;
  }
}

module.exports = {
  generateMRTitleAndDescription,
  buildPrompt,
  languageName,
  generateWithAnthropic,
  generateWithGoogle
};
