'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildPrompt, languageName, generateWithGoogle } = require('../src/gitlab/ai-description');
const { needsAiConsent, ensureAiConsent, ALLOW, DISABLE } = require('../src/config/ai-consent');
const { resolveApiKey, GENERIC_API_KEY_ENV } = require('../src/config/ai-providers');

test('buildPrompt writes in English by default and in the configured language otherwise', () => {
  assert.match(buildPrompt('PB-1', 'desc', '- abc: msg'), /in English/);
  assert.match(buildPrompt('PB-1', 'desc', '- abc: msg', 'es'), /in Spanish/);
  assert.match(buildPrompt('PB-1', 'desc', '- abc: msg', 'Klingon'), /in klingon/i);
  assert.match(buildPrompt('PB-1', 'desc', '- abc: msg'), /starting with "\[PB-1\] "/);
});

test('languageName resolves codes and passes plain names through', () => {
  assert.equal(languageName('es'), 'Spanish');
  assert.equal(languageName(''), 'English');
  assert.equal(languageName('Français'), 'Français');
});

test('the Google API key is sent in x-goog-api-key, never in the URL', async () => {
  const realFetch = globalThis.fetch;
  let seen;
  globalThis.fetch = async (url, init) => {
    seen = { url: String(url), headers: init.headers };
    return new globalThis.Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: ' hi ' }] } }] }), { status: 200 });
  };
  try {
    const text = await generateWithGoogle({ apiKey: 'secret-key', model: 'gemini-x', prompt: 'p' });
    assert.equal(text, 'hi');
    assert.ok(!seen.url.includes('secret-key') && !seen.url.includes('key='));
    assert.equal(seen.headers['x-goog-api-key'], 'secret-key');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('resolveApiKey: config file, then RELEASE_CHERRY_PICK_AI_KEY, then the provider env var', () => {
  const saved = { generic: process.env[GENERIC_API_KEY_ENV], provider: process.env.FAKE_PROVIDER_KEY };
  const entry = { env: 'FAKE_PROVIDER_KEY' };
  try {
    process.env.FAKE_PROVIDER_KEY = 'from-provider-env';
    assert.equal(resolveApiKey({ ai: { apiKey: '' } }, 'fake', entry), 'from-provider-env');
    process.env[GENERIC_API_KEY_ENV] = 'from-generic-env';
    assert.equal(resolveApiKey({ ai: { apiKey: '' } }, 'fake', entry), 'from-generic-env');
    assert.equal(resolveApiKey({ ai: { apiKey: 'from-file' } }, 'fake', entry), 'from-file');
  } finally {
    for (const [name, value] of [[GENERIC_API_KEY_ENV, saved.generic], ['FAKE_PROVIDER_KEY', saved.provider]]) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});

test('needsAiConsent: only when AI is on and the current provider was not acknowledged', () => {
  assert.equal(needsAiConsent({ enabled: false, provider: 'openai' }), false);
  assert.equal(needsAiConsent({ enabled: true, provider: 'openai', acknowledgedProvider: '' }), true);
  assert.equal(needsAiConsent({ enabled: true, provider: 'openai', acknowledgedProvider: 'OpenAI' }), false);
  assert.equal(needsAiConsent({ enabled: true, provider: 'google', acknowledgedProvider: 'openai' }), true);
});

test('ensureAiConsent records the acknowledgement, or turns AI off, and asks only once', async () => {
  const describe = async () => ({ name: 'OpenAI', endpoint: 'api.openai.com' });
  const noSave = { ask: async () => ALLOW, describe };

  const allowed = { ai: { enabled: true, provider: 'openai', acknowledgedProvider: '' }, security: { persistSecrets: true } };
  const dir = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'rcp-consent-'));
  process.env.RELEASE_CHERRY_PICK_CONFIG_DIR = dir;
  try {
    await ensureAiConsent(allowed, noSave);
    assert.equal(allowed.ai.acknowledgedProvider, 'openai');
    assert.equal(allowed.ai.enabled, true);

    let asked = 0;
    await ensureAiConsent(allowed, { describe, ask: async () => { asked++; return ALLOW; } });
    assert.equal(asked, 0);

    const declined = { ai: { enabled: true, provider: 'openai', acknowledgedProvider: '' }, security: { persistSecrets: true } };
    await ensureAiConsent(declined, { describe, ask: async () => DISABLE });
    assert.equal(declined.ai.enabled, false);
    assert.equal(declined.ai.acknowledgedProvider, '');
  } finally {
    delete process.env.RELEASE_CHERRY_PICK_CONFIG_DIR;
    require('node:fs').rmSync(dir, { recursive: true, force: true });
  }
});
