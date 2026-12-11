'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseModelRef, conflictTarget, selectMode, suitability, resolveCapabilities, describeCapabilities, clearCapabilitiesCache
} = require('../src/ai/capabilities');
const { resolveAiSettings } = require('../src/ai/client');
const { createAiConflictGate } = require('../src/workflow/ai-conflict-gate');
const { loadProviderCatalog } = require('../src/config/ai-providers');
const { validateConfig } = require('../src/config/validator');
const { getDefaultConfig } = require('../src/config/defaults');

const CATALOG = {
  acme: { id: 'acme', env: ['ACME_KEY'], api: 'https://acme.example/v1', models: {
    big: { id: 'big', tool_call: true, structured_output: true, reasoning: true, limit: { context: 200000, output: 32000 } },
    plain: { id: 'plain', tool_call: false, limit: { context: 128000, output: 16000 } },
    tiny: { id: 'tiny', tool_call: false, limit: { context: 16000, output: 2048 } },
    bare: { id: 'bare' }
  } },
  other: { id: 'other', env: ['OTHER_KEY'], api: 'https://other.example/v1', models: { alt: { id: 'alt', tool_call: true, limit: { context: 100000, output: 8192 } } } }
};
const config = (ai = {}) => ({ ai: { enabled: true, provider: 'acme', model: 'big', apiKey: 'main-key', ...ai } });

test('capabilities come from the catalog', async () => {
  const caps = await resolveCapabilities(config(), { catalog: CATALOG });
  assert.deepEqual([caps.toolCalling, caps.structuredOutput, caps.reasoning, caps.contextWindow, caps.maxOutput], [true, true, true, 200000, 32000]);
  assert.deepEqual(Object.values(caps.source), ['catalog', 'catalog', 'catalog', 'catalog', 'catalog']);
  assert.equal(caps.mode, 'native');
  assert.deepEqual(caps.warnings, []);
});

test('ai.capabilities overrides the catalog field by field; the rest still comes from the catalog', async () => {
  const caps = await resolveCapabilities(config({ model: 'plain', capabilities: { toolCalling: true, maxOutput: 64000, contextWindow: -5 } }), { catalog: CATALOG });
  assert.equal(caps.toolCalling, true);
  assert.equal(caps.source.toolCalling, 'override');
  assert.equal(caps.maxOutput, 64000);
  assert.equal(caps.contextWindow, 128000, 'an invalid override value is ignored');
  assert.equal(caps.source.contextWindow, 'catalog');
});

test('an unknown model, or an offline catalog, gets the conservative defaults', async () => {
  for (const [model, catalog] of [['nope', CATALOG], ['big', {}], ['bare', CATALOG]]) {
    const caps = await resolveCapabilities(config({ model }), { catalog });
    assert.deepEqual([caps.toolCalling, caps.structuredOutput, caps.reasoning, caps.contextWindow, caps.maxOutput], [false, false, false, 32000, 4096], model);
    assert.ok(Object.values(caps.source).every(source => source === 'default'));
    assert.equal(caps.mode, 'prefetch');
  }
});

test('the mode follows the model: native > protocol (64k+ context) > prefetch, and --ai-mode forces one', async () => {
  const mode = async (model, forced) => (await resolveCapabilities(config({ model }), { catalog: CATALOG, forcedMode: forced })).mode;
  assert.equal(await mode('big'), 'native');
  assert.equal(await mode('plain'), 'protocol');
  assert.equal(await mode('tiny'), 'prefetch');
  assert.equal(await mode('big', 'prefetch'), 'prefetch');
  assert.equal(selectMode({ toolCalling: false, contextWindow: 64000 }), 'protocol');
  assert.equal(selectMode({ toolCalling: false, contextWindow: 63999 }), 'prefetch');
  assert.equal(selectMode({ toolCalling: true, contextWindow: 1 }, 'bogus'), 'native', 'an unknown forced mode is ignored');
});

test('an unsuitable model is warned about, with the ai.conflictModel recommendation', async () => {
  const tiny = await resolveCapabilities(config({ model: 'tiny' }), { catalog: CATALOG });
  assert.match(tiny.warnings[0], /acme\/tiny has no tool calling and a context of only 16000 tokens/);
  assert.match(tiny.warnings.join(' '), /can write at most 2048 tokens/);
  assert.match(tiny.warnings.at(-1), /ai\.conflictModel/);
  const smallOutput = suitability({ providerId: 'p', model: 'm', toolCalling: true, contextWindow: 200000, maxOutput: 4096 });
  assert.equal(smallOutput.length, 2);
  assert.deepEqual(suitability({ providerId: 'p', model: 'm', toolCalling: false, contextWindow: 128000, maxOutput: 8000 }), []);
});

test('ai.conflictModel selects another provider/model for conflicts only, and the main override does not follow it', async () => {
  assert.deepEqual(parseModelRef('openrouter/anthropic/claude-x'), { providerId: 'openrouter', model: 'anthropic/claude-x' });
  assert.equal(parseModelRef('nomodel'), null);
  assert.equal(parseModelRef('trailing/'), null);
  const cfg = config({ conflictModel: 'other/alt', capabilities: { contextWindow: 1000 } });
  assert.deepEqual(conflictTarget(cfg), { providerId: 'other', model: 'alt', separate: true });
  const caps = await resolveCapabilities(cfg, { catalog: CATALOG });
  assert.equal(caps.providerId, 'other');
  assert.equal(caps.contextWindow, 100000, 'the override describes the main model, not this one');
  assert.equal(describeCapabilities(caps), 'AI: other/alt: tools yes, context 100000, output 8192, mode: native');
});

test('the result is cached in memory per provider/model/override', async () => {
  clearCapabilitiesCache();
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return new globalThis.Response(JSON.stringify(CATALOG), { status: 200 }); };
  try {
    await loadProviderCatalog({ force: true });
    calls = 0;
    const first = await resolveCapabilities(config());
    const second = await resolveCapabilities(config());
    assert.equal(first, second);
    assert.equal(calls, 0, 'the catalog is cached too');
  } finally {
    globalThis.fetch = realFetch;
    clearCapabilitiesCache();
  }
});

test('conflict settings use the conflict model and never send the main key to another provider', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new globalThis.Response(JSON.stringify(CATALOG), { status: 200 });
  const saved = process.env.OTHER_KEY;
  delete process.env.OTHER_KEY;
  try {
    await loadProviderCatalog({ force: true });
    const cfg = config({ conflictModel: 'other/alt' });
    const noKey = await resolveAiSettings(cfg, { purpose: 'conflict' });
    assert.match(noKey.problem, /no API key for other/);
    process.env.OTHER_KEY = 'other-key';
    const withKey = await resolveAiSettings(cfg, { purpose: 'conflict' });
    assert.deepEqual([withKey.settings.providerId, withKey.settings.model, withKey.settings.apiKey, withKey.settings.baseURL], ['other', 'alt', 'other-key', 'https://other.example/v1']);
    const text = await resolveAiSettings(cfg);
    assert.deepEqual([text.settings.providerId, text.settings.model, text.settings.apiKey], ['acme', 'big', 'main-key'], 'MR text keeps the main model');
    const own = await resolveAiSettings(config({ conflictModel: 'other/alt', conflictApiKey: 'dedicated' }), { purpose: 'conflict' });
    assert.equal(own.settings.apiKey, 'dedicated');
  } finally {
    globalThis.fetch = realFetch;
    if (saved === undefined) delete process.env.OTHER_KEY; else process.env.OTHER_KEY = saved;
    clearCapabilitiesCache();
  }
});

test('the gate shows what the model can do once, warns about an unsuitable one, and rejects a bad --ai-mode', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new globalThis.Response(JSON.stringify(CATALOG), { status: 200 });
  const lines = [];
  const realLog = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  try {
    clearCapabilitiesCache();
    await loadProviderCatalog({ force: true });
    await createAiConflictGate({ options: { aiResolve: true }, config: config({ model: 'tiny' }) });
    assert.ok(lines.some(line => /AI: acme\/tiny: tools no, context 16000, output 2048, mode: prefetch/.test(line)), lines.join('\n'));
    assert.ok(lines.some(line => /ai\.conflictModel/.test(line)));
    lines.length = 0;
    await createAiConflictGate({ options: { aiResolve: false }, config: config() });
    assert.equal(lines.length, 0, 'nothing is shown when the AI will not be used');
    await assert.rejects(createAiConflictGate({ options: { aiResolve: true, aiMode: 'magic' }, config: config() }), /--ai-mode must be native, protocol, prefetch or host/);
  } finally {
    console.log = realLog;
    globalThis.fetch = realFetch;
    clearCapabilitiesCache();
  }
});

test('the config accepts a conflict model and capabilities, and rejects malformed ones', () => {
  const base = getDefaultConfig();
  assert.doesNotThrow(() => validateConfig({ ...base, ai: { ...base.ai, conflictModel: 'anthropic/claude-sonnet-4-5', capabilities: { toolCalling: true, contextWindow: 200000 } } }));
  assert.throws(() => validateConfig({ ...base, ai: { ...base.ai, conflictModel: 'no-slash' } }), /ai\.conflictModel/);
  assert.throws(() => validateConfig({ ...base, ai: { ...base.ai, capabilities: { contextWindow: 'big' } } }), /ai\.capabilities/);
  assert.throws(() => validateConfig({ ...base, ai: { ...base.ai, capabilities: { unknownField: true } } }), /ai\.capabilities/);
});
