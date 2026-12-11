'use strict';

// The investigation loop around ONE conflict answer. Two shapes, both ending in the model's normal final JSON answer:
//   native    the provider's function calling (a session from client.createToolSession)
//   protocol  the model answers {"tool": ..., "args": ...} or its final result; the tool results are appended to the
//             prompt and the whole thing is sent again (works with any text model that is at least medium)
// Bounded by budgets.toolRounds (and, for protocol, the prompt growth); every call is recorded by the toolbox.

const MAX_CALLS_PER_ROUND = 4;

const summarize = (definitions) => definitions.map(item => {
  const properties = Object.entries(item.parameters.properties || {}).map(([key, value]) => `${key}${(item.parameters.required || []).includes(key) ? '' : '?'}: ${value.type}`).join(', ');
  return `- ${item.name}({ ${properties} }): ${item.description}`;
}).join('\n');

// `text` as a JSON object when it is one (a code fence around it is tolerated), else null
function parseObject(text) {
  const body = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  if (!body.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(body);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const isToolCall = (object) => object && typeof object.tool === 'string' && !('status' in object);

async function runNative({ prompt, toolbox, budgets, session }) {
  let step = await session.start(prompt);
  let rounds = 0;
  while (step.kind === 'tools') {
    const results = [];
    const exhausted = rounds >= budgets.toolRounds;
    for (const [index, call] of step.calls.entries()) {
      if (exhausted) results.push({ id: call.id, name: call.name, ok: false, text: 'error: the investigation budget is used up; answer now with what you know' });
      else if (index >= MAX_CALLS_PER_ROUND) results.push({ id: call.id, name: call.name, ok: false, text: `error: at most ${MAX_CALLS_PER_ROUND} tool calls per round` });
      else if (call.argError) results.push({ id: call.id, name: call.name, ok: false, text: `error: ${call.argError}` });
      else results.push({ id: call.id, name: call.name, ...(await toolbox.call(call.name, call.args)) });
    }
    rounds++;
    step = await session.submit(results, { allowTools: !exhausted });
    if (exhausted && step.kind === 'tools') throw new Error('the model kept calling tools after its investigation budget was used up');
  }
  return { text: step.text, rounds };
}

async function runProtocol({ prompt, complete, toolbox, budgets }) {
  const header = [
    '',
    '## TOOLS (read-only investigation)',
    'You may investigate before you answer. To call a tool, answer with ONLY this JSON object and nothing else: {"tool": "<name>", "args": { ... }}. You will get the result and may call another tool. When you are ready, answer with the final JSON result exactly as OUTPUT describes.',
    summarize(toolbox.definitions),
    'Refs: release, base, source or a commit hash of the source range. Nothing else can be read.'
  ].join('\n');
  const transcript = [];
  let malformed = 0;
  let rounds = 0;
  const growth = () => transcript.reduce((sum, item) => sum + Buffer.byteLength(item, 'utf8'), 0);

  for (;;) {
    const exhausted = rounds >= budgets.toolRounds || growth() > budgets.promptBytes * 0.4;
    const text = await complete(`${prompt}\n${header}${transcript.length ? `\n\n## INVESTIGATION LOG (your tool calls so far)\n${transcript.join('\n')}` : ''}${exhausted ? '\n\nThe investigation budget is used up: do NOT call another tool, answer with the final JSON result now.' : ''}`);
    const object = parseObject(text);
    if (object === null) {
      if (malformed++ >= 1) throw new Error('the model answered neither a tool call nor a JSON result, twice');
      transcript.push('(your previous message was not a JSON object: answer with a tool call or the final JSON result)');
      continue;
    }
    if (!isToolCall(object)) return { text, rounds };
    if (exhausted) {
      transcript.push(`(tool ${object.tool} refused: the investigation budget is used up)`);
      if (rounds++ > budgets.toolRounds + 1) throw new Error('the model kept calling tools after its investigation budget was used up');
      continue;
    }
    rounds++;
    const result = await toolbox.call(object.tool, object.args === undefined ? {} : object.args);
    transcript.push(`[${rounds}] ${object.tool} ${JSON.stringify(object.args === undefined ? {} : object.args).slice(0, 200)}\n${result.text}`);
  }
}

// Returns { text (the final answer), rounds, calls: [the toolbox log entries of this run] }
async function runToolLoop({ mode, prompt, toolbox, budgets, session = null, complete = null }) {
  const before = toolbox.log.length;
  const outcome = mode === 'native'
    ? await runNative({ prompt, toolbox, budgets, session })
    : await runProtocol({ prompt, complete, toolbox, budgets });
  return { ...outcome, calls: toolbox.log.slice(before) };
}

module.exports = { runToolLoop, parseObject, MAX_CALLS_PER_ROUND };
