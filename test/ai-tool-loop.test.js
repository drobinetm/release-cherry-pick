'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runToolLoop, parseObject, MAX_CALLS_PER_ROUND } = require('../src/ai/tool-loop');
const { createToolSession } = require('../src/ai/client');
const { TOOL_DEFINITIONS } = require('../src/ai/tools');
const { selectMode } = require('../src/ai/capabilities');
const { evaluateModelResult } = require('../src/ai/conflict-result');
const { buildAiReportSection, buildAiDecidedSection } = require('../src/report/ai-report');
const answers = require('./helpers/model-answers');

// A toolbox that records what it was asked and answers from a table
function fakeToolbox(results = {}) {
  const log = [];
  return {
    definitions: TOOL_DEFINITIONS.filter(tool => tool.name !== 'lint'),
    log,
    describeArgs: (args) => JSON.stringify(args),
    async call(name, args) {
      const entry = { tool: name, args, ok: true, bytes: 3 };
      log.push(entry);
      const text = results[name] || `result of ${name}`;
      entry.finding = text;
      return { ok: true, text };
    }
  };
}
const budgets = (extra = {}) => ({ toolRounds: 3, toolResultBytes: 1000, promptBytes: 100000, ...extra });

// A scripted native session: each step is what the model does next
function scriptedSession(steps) {
  const seen = [];
  let index = 0;
  return {
    seen,
    async start(prompt) { seen.push({ prompt }); return steps[index++]; },
    async submit(results, options = {}) { seen.push({ results, options }); return steps[index++]; }
  };
}
const calls = (...list) => ({ kind: 'tools', calls: list.map(([name, args], i) => ({ id: `c${i}`, name, args })) });
const final = (text) => ({ kind: 'final', text });

test('native: the model calls tools, gets the results and answers; every call is recorded', async () => {
  const toolbox = fakeToolbox({ git_log: 'abc modern flag (removes LEGACY)' });
  const session = scriptedSession([calls(['git_log', { symbol: 'LEGACY' }], ['file_exists', { ref: 'source', path: 'a' }]), final('{"status":"resolved"}')]);
  const out = await runToolLoop({ mode: 'native', prompt: 'P', toolbox, budgets: budgets(), session });
  assert.equal(out.text, '{"status":"resolved"}');
  assert.equal(out.rounds, 1);
  assert.deepEqual(out.calls.map(call => call.tool), ['git_log', 'file_exists']);
  assert.equal(session.seen[0].prompt, 'P');
  assert.deepEqual(session.seen[1].results.map(result => [result.id, result.name, result.text]), [['c0', 'git_log', 'abc modern flag (removes LEGACY)'], ['c1', 'file_exists', 'result of file_exists']]);
  assert.equal(session.seen[1].options.allowTools, true);
});

test('native: the rounds are limited; past the limit the model must answer without tools', async () => {
  const toolbox = fakeToolbox();
  const loop = [calls(['git_log', {}]), calls(['git_log', {}]), calls(['git_log', {}]), calls(['git_log', {}]), final('done')];
  const session = scriptedSession(loop);
  const out = await runToolLoop({ mode: 'native', prompt: 'P', toolbox, budgets: budgets({ toolRounds: 3 }), session });
  assert.equal(out.text, 'done');
  assert.equal(out.calls.length, 3, 'the fourth round ran no tool');
  const last = session.seen.at(-1);
  assert.equal(last.options.allowTools, false);
  assert.match(last.results[0].text, /the investigation budget is used up/);
  // a model that ignores it is an error, not an endless loop
  const stubborn = scriptedSession([calls(['git_log', {}]), calls(['git_log', {}]), calls(['git_log', {}]), calls(['git_log', {}]), calls(['git_log', {}])]);
  await assert.rejects(runToolLoop({ mode: 'native', prompt: 'P', toolbox: fakeToolbox(), budgets: budgets({ toolRounds: 3 }), session: stubborn }), /kept calling tools/);
});

test('native: at most four calls per round, and malformed arguments become an error the model can read', async () => {
  const toolbox = fakeToolbox();
  const many = Array.from({ length: MAX_CALLS_PER_ROUND + 2 }, () => ['git_log', {}]);
  const first = calls(...many).calls;
  const session = scriptedSession([{ kind: 'tools', calls: [{ id: 'bad', name: 'grep', args: {}, argError: 'the arguments are not valid JSON' }, ...first] }, final('ok')]);
  await runToolLoop({ mode: 'native', prompt: 'P', toolbox, budgets: budgets(), session });
  const results = session.seen[1].results;
  assert.equal(results[0].text, 'error: the arguments are not valid JSON');
  assert.equal(results[0].ok, false);
  assert.equal(toolbox.log.length, MAX_CALLS_PER_ROUND - 1, 'the bad call used a slot but ran nothing');
  assert.match(results.at(-1).text, /at most 4 tool calls per round/);
});

// protocol: the model only has text in, text out
function scriptedComplete(replies) {
  const prompts = [];
  let index = 0;
  const complete = async (prompt) => { prompts.push(prompt); return replies[index++]; };
  complete.prompts = prompts;
  return complete;
}

test('protocol: tool calls are JSON objects, the results are appended to the prompt, the final result ends the loop', async () => {
  const toolbox = fakeToolbox({ grep: 'app/Kpi.php:3: MODERN_FLAG' });
  const complete = scriptedComplete(['{"tool":"grep","args":{"ref":"source","pattern":"MODERN_FLAG"}}', '```json\n{"tool":"file_exists","args":{"ref":"source","path":"app/Kpi.php"}}\n```', answers.resolved('a', 'x\n')]);
  const out = await runToolLoop({ mode: 'protocol', prompt: 'THE PROMPT', toolbox, budgets: budgets(), complete });
  assert.match(JSON.parse(out.text).status, /resolved/);
  assert.deepEqual(out.calls.map(call => call.tool), ['grep', 'file_exists']);
  assert.match(complete.prompts[0], /^THE PROMPT\n\n## TOOLS \(read-only investigation\)/);
  assert.match(complete.prompts[0], /- read_file\(\{ ref: string, path: string, start\?: integer, end\?: integer \}\)/);
  assert.doesNotMatch(complete.prompts[0], /INVESTIGATION LOG/);
  assert.match(complete.prompts[1], /## INVESTIGATION LOG[\s\S]*\[1\] grep \{"ref":"source","pattern":"MODERN_FLAG"\}\napp\/Kpi\.php:3: MODERN_FLAG/);
  assert.match(complete.prompts[2], /\[2\] file_exists/);
});

test('protocol: one malformed message is retried with a correction, a second one is an error', async () => {
  const toolbox = fakeToolbox();
  const ok = scriptedComplete(['let me think about that', answers.resolved('a', 'x\n')]);
  const out = await runToolLoop({ mode: 'protocol', prompt: 'P', toolbox, budgets: budgets(), complete: ok });
  assert.match(out.text, /resolved/);
  assert.match(ok.prompts[1], /your previous message was not a JSON object/);
  const bad = scriptedComplete(['nope', 'still nope']);
  await assert.rejects(runToolLoop({ mode: 'protocol', prompt: 'P', toolbox, budgets: budgets(), complete: bad }), /neither a tool call nor a JSON result, twice/);
});

test('protocol: past the round limit the prompt says to answer now, and a model that keeps calling tools is an error', async () => {
  const toolbox = fakeToolbox();
  const call = '{"tool":"git_log","args":{}}';
  const complete = scriptedComplete([call, call, answers.resolved('a', 'x\n')]);
  const out = await runToolLoop({ mode: 'protocol', prompt: 'P', toolbox, budgets: budgets({ toolRounds: 2 }), complete });
  assert.equal(out.calls.length, 2);
  assert.match(complete.prompts[2], /investigation budget is used up: do NOT call another tool/);
  const stubborn = scriptedComplete(Array(10).fill(call));
  await assert.rejects(runToolLoop({ mode: 'protocol', prompt: 'P', toolbox: fakeToolbox(), budgets: budgets({ toolRounds: 1 }), complete: stubborn }), /kept calling tools/);
  assert.deepEqual(parseObject('[1]'), null);
  assert.deepEqual(parseObject('{"a":1}'), { a: 1 });
  assert.equal(parseObject('{broken'), null);
});

test('mode selection: native when the model has tools, protocol from 64k, prefetch below, and the flag forces', () => {
  assert.equal(selectMode({ toolCalling: true, contextWindow: 8000 }), 'native');
  assert.equal(selectMode({ toolCalling: false, contextWindow: 64000 }), 'protocol');
  assert.equal(selectMode({ toolCalling: false, contextWindow: 8000 }), 'prefetch');
  for (const forced of ['native', 'protocol', 'prefetch']) assert.equal(selectMode({ toolCalling: false, contextWindow: 8000 }, forced), forced);
});

test('evidence: what the model cites and what the tools ran reach the report, the AI section and the decided section', () => {
  const evidence = [{ tool: 'git_log', args: { symbol: 'LEGACY' }, finding: 'removed by abc1234' }, { tool: 'x'.repeat(100), args: 'a'.repeat(400), finding: 'y'.repeat(500) }, 'junk'];
  const verdict = evaluateModelResult(JSON.parse(answers.resolved('a.txt', 'x\n', { evidence })), { filePath: 'a.txt', ours: 'o\n' });
  assert.equal(verdict.outcome, 'accepted');
  assert.equal(verdict.report.evidence.length, 2);
  assert.deepEqual(verdict.report.evidence[0], { tool: 'git_log', args: '{"symbol":"LEGACY"}', finding: 'removed by abc1234' });
  assert.equal(verdict.report.evidence[1].tool.length, 40);
  assert.equal(verdict.report.evidence[1].args.length, 200);
  assert.equal(verdict.report.evidence[1].finding.length, 300);
  assert.deepEqual(evaluateModelResult(JSON.parse(answers.resolved('a.txt', 'x\n')), { filePath: 'a.txt', ours: 'o\n' }).report.evidence, []);

  const entry = { commit: 'ownership', message: 'files of PB-1', files: [{ path: 'a.txt', action: 'write', decisive: true, report: { ...verdict.report, confidence: 'medium', toolCalls: [{ tool: 'git_log', args: '{}', ok: true, finding: 'f' }, { tool: 'grep', args: '{}', ok: true, finding: 'g' }] } }] };
  const section = buildAiReportSection([entry]);
  assert.match(section, /evidence: git_log \{"symbol":"LEGACY"\} — removed by abc1234/);
  assert.match(section, /2 read-only tool call\(s\) ran for the AI \(git_log, grep\)/);
  assert.match(buildAiDecidedSection([entry]), /evidence: git_log \{"symbol":"LEGACY"\} — removed by abc1234/);
});

// ---- the per-provider adapters (mocked fetch) ----
async function withFetch(handler, run) {
  const realFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url: String(url), headers: init.headers, body });
    return new globalThis.Response(JSON.stringify(handler(requests.length, body)), { status: 200 });
  };
  try {
    return await run(requests);
  } finally {
    globalThis.fetch = realFetch;
  }
}
const defs = TOOL_DEFINITIONS.slice(0, 2);

test('OpenAI-compatible: tools go as functions, calls come back parsed, results are tool messages, and no tools on the last turn', async () => {
  await withFetch((n) => (n === 1
    ? { choices: [{ message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"ref":"source","path":"a"}' } }, { id: 'c2', type: 'function', function: { name: 'grep', arguments: 'not json' } }] }, finish_reason: 'tool_calls' }] }
    : { choices: [{ message: { content: ' final answer ' }, finish_reason: 'stop' }] }), async (requests) => {
    const session = createToolSession({ providerId: 'acme', apiKey: 'K', model: 'm', baseURL: 'https://x.example/v1' }, defs, { maxTokens: 999 });
    const first = await session.start('PROMPT');
    assert.equal(requests[0].url, 'https://x.example/v1/chat/completions');
    assert.equal(requests[0].headers.Authorization, 'Bearer K');
    assert.equal(requests[0].body.max_tokens, 999);
    assert.deepEqual(requests[0].body.tools.map(tool => [tool.type, tool.function.name]), [['function', 'read_file'], ['function', 'grep']]);
    assert.deepEqual(first.calls.map(call => [call.id, call.name, call.args, call.argError]), [['c1', 'read_file', { ref: 'source', path: 'a' }, undefined], ['c2', 'grep', {}, 'the arguments are not valid JSON']]);
    const second = await session.submit([{ id: 'c1', name: 'read_file', text: 'RESULT', ok: true }, { id: 'c2', name: 'grep', text: 'error', ok: false }], { allowTools: false });
    assert.deepEqual(second, { kind: 'final', text: 'final answer' });
    const sent = requests[1].body;
    assert.equal(sent.tools, undefined, 'no tools once the budget is used up');
    assert.deepEqual(sent.messages.map(message => message.role), ['user', 'assistant', 'tool', 'tool']);
    assert.deepEqual([sent.messages[2].tool_call_id, sent.messages[2].content], ['c1', 'RESULT']);
  });
});

test('Anthropic: tool_use blocks and tool_result messages, over the messages API', async () => {
  await withFetch((n) => (n === 1
    ? { stop_reason: 'tool_use', content: [{ type: 'text', text: 'checking' }, { type: 'tool_use', id: 'tu1', name: 'grep', input: { ref: 'base', pattern: 'x' } }] }
    : { stop_reason: 'end_turn', content: [{ type: 'text', text: 'the answer' }] }), async (requests) => {
    const session = createToolSession({ providerId: 'anthropic', apiKey: 'K', model: 'claude-x', baseURL: '' }, defs, {});
    const first = await session.start('PROMPT');
    assert.equal(requests[0].url, 'https://api.anthropic.com/v1/messages');
    assert.equal(requests[0].headers['x-api-key'], 'K');
    assert.equal(requests[0].body.tools[0].input_schema.type, 'object');
    assert.deepEqual(first.calls, [{ id: 'tu1', name: 'grep', args: { ref: 'base', pattern: 'x' } }]);
    const second = await session.submit([{ id: 'tu1', name: 'grep', text: 'found', ok: false }]);
    assert.deepEqual(second, { kind: 'final', text: 'the answer' });
    const result = requests[1].body.messages.at(-1);
    assert.deepEqual([result.role, result.content[0].type, result.content[0].tool_use_id, result.content[0].is_error], ['user', 'tool_result', 'tu1', true]);
    assert.equal(requests[1].body.messages[1].role, 'assistant');
  });
});

test('Anthropic: the forced last turn keeps the tools (the history has tool_use blocks) and forbids calling them', async () => {
  await withFetch((n) => (n === 1
    ? { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu1', name: 'grep', input: { ref: 'base', pattern: 'x' } }] }
    : { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] }), async (requests) => {
    const session = createToolSession({ providerId: 'anthropic', apiKey: 'K', model: 'claude-x', baseURL: '' }, defs, {});
    await session.start('PROMPT');
    assert.equal(requests[0].body.tool_choice, undefined);
    assert.deepEqual(await session.submit([{ id: 'tu1', name: 'grep', text: 'found', ok: true }], { allowTools: false }), { kind: 'final', text: 'done' });
    assert.equal(requests[1].body.tools.length, defs.length);
    assert.deepEqual(requests[1].body.tool_choice, { type: 'none' });
  });
});

test('Google: function declarations and functionResponse parts', async () => {
  await withFetch((n) => (n === 1
    ? { candidates: [{ content: { parts: [{ functionCall: { name: 'file_exists', args: { ref: 'base', path: 'a' } } }] } }] }
    : { candidates: [{ content: { parts: [{ text: 'google answer' }] }, finishReason: 'STOP' }] }), async (requests) => {
    const session = createToolSession({ providerId: 'google', apiKey: 'K', model: 'gem' }, defs, {});
    const first = await session.start('PROMPT');
    assert.match(requests[0].url, /models\/gem:generateContent$/);
    assert.equal(requests[0].headers['x-goog-api-key'], 'K');
    assert.deepEqual(requests[0].body.tools[0].functionDeclarations.map(item => item.name), ['read_file', 'grep']);
    assert.deepEqual(first.calls.map(call => [call.name, call.args]), [['file_exists', { ref: 'base', path: 'a' }]]);
    const second = await session.submit([{ id: first.calls[0].id, name: 'file_exists', text: 'yes', ok: true }]);
    assert.deepEqual(second, { kind: 'final', text: 'google answer' });
    assert.deepEqual(requests[1].body.contents.at(-1).parts[0].functionResponse, { name: 'file_exists', response: { result: 'yes' } });
  });
});

test('a truncated or failed provider answer is an error, never a half answer', async () => {
  await withFetch(() => ({ choices: [{ message: { content: '{"status":' }, finish_reason: 'length' }] }), async () => {
    const session = createToolSession({ providerId: 'acme', apiKey: 'K', model: 'm', baseURL: 'https://x.example/v1' }, defs, {});
    await assert.rejects(session.start('P'), (error) => error.code === 'AI_TRUNCATED');
  });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new globalThis.Response('nope', { status: 500 });
  try {
    await assert.rejects(createToolSession({ providerId: 'acme', apiKey: 'K', model: 'm', baseURL: 'https://x.example/v1' }, defs, {}).start('P'), /Provider API error 500/);
  } finally {
    globalThis.fetch = realFetch;
  }
}
);
