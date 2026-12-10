'use strict';

const Anthropic = require('@anthropic-ai/sdk');
const logger = require('../utils/logger');
const {
  DEFAULT_PROVIDER,
  loadProviderCatalog,
  resolveApiKey,
  resolveBaseURL
} = require('../config/ai-providers');

function buildPrompt(taskId, description, commitLines) {
  return `Estás generando el título y la descripción de un merge request de GitLab para un cherry-pick de release.
ID de tarea: ${taskId}
Descripción de la tarea: ${description}
Commits incluidos:
${commitLines}

Escribe todo el contenido en español, sin importar en qué idioma esté la descripción de la tarea o los mensajes de los commits:
1. Un título de MR conciso, en español, máx. ~72 caracteres, que empiece con "[${taskId}] " seguido de un resumen breve.
2. Una descripción de MR clara en Markdown, en español, que resuma el cambio y haga referencia a ${taskId}.

Devuelve SOLO JSON, sin fences de markdown, exactamente así: {"title": "...", "description": "..."}`;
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

async function generateWithGoogle({ apiKey, model, prompt }) {
  // The key goes in a header, never in the URL, where it would end up in proxy/access logs
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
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
  const prompt = buildPrompt(taskId, description, commitLines);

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

module.exports = { generateMRTitleAndDescription };