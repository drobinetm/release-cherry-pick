'use strict';

// End-to-end: the model investigates (native tool calling or the JSON protocol) while resolving a conflict, through the real
// release flow and the mock provider.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, runRelease } = require('./helpers/git-fixture');
const answers = require('./helpers/model-answers');

function fixture() {
  const fx = createFixture();
  fx.git('checkout', '-q', 'staging');
  fx.commit('base', { 'a.conf': 'alpha=base\n' });
  fx.git('push', '-q', 'origin', 'staging');
  fx.branch('feature/PB-1-x');
  fx.commit('[PB-1] legacy flag', { 'a.conf': 'alpha=base\nlegacy_flag=on\n' });
  fx.commit('[PB-1] modern flag replaces it', { 'a.conf': 'alpha=base\nmodern_flag=on\n' });
  fx.push('feature/PB-1-x');
  fx.git('checkout', '-q', 'staging');
  fx.commit('staging flag', { 'a.conf': 'alpha=base\nstaging_flag=on\n' });
  fx.git('push', '-q', 'origin', 'staging');
  return fx;
}
const MERGED = 'alpha=base\nstaging_flag=on\nmodern_flag=on\n';
const EVIDENCE = [{ tool: 'git_log', args: { symbol: 'legacy_flag' }, finding: 'removed by the second commit' }];
const run = (fx, mode, responses, extra = []) => runRelease(fx, ['-b', 'PB-1', '--ai-resolve', '--ai-mode', mode, ...extra], { acceptOwnership: true }, { files: true, ai: { responses } });
const toolCall = (name, args) => ({ tool_calls: [{ name, arguments: args }] });

test('native: the model calls a tool, the result reaches it as a tool message, and the answer is applied', () => {
  const fx = fixture();
  try {
    const { code, out, aiRequests } = run(fx, 'native', [toolCall('git_log', { symbol: 'legacy_flag' }), answers.resolved('a.conf', MERGED, { evidence: EVIDENCE })]);
    assert.equal(code, 0, out);
    assert.equal(aiRequests.length, 2);
    assert.ok(aiRequests[0].tools.some(tool => tool.function.name === 'git_log'), 'the tools are offered natively');
    assert.ok(!aiRequests[0].tools.some(tool => tool.function.name === 'lint'), 'no verify commands, no lint');
    assert.match(aiRequests[0].messages[0].content, /- TOOLS: when tools are available/);
    assert.match(aiRequests[0].messages[0].content, /"evidence": \[/);
    assert.deepEqual(aiRequests[1].messages.map(message => message.role), ['user', 'assistant', 'tool']);
    assert.match(aiRequests[1].messages[2].content, /\[PB-1\] legacy flag \(adds legacy_flag\)\n.*\[PB-1\] modern flag replaces it \(removes legacy_flag\)/);
    assert.equal(fx.git('show', 'release/PB-1-x:a.conf') + '\n', MERGED);
    assert.match(out, /The AI provider also receives what its investigation tools read/);
    assert.match(out, /a\.conf: git_log \{"symbol":"legacy_flag"\} -> \d+ B/, 'every call is logged');
    assert.match(out, /AI investigation \(native\): 1 read-only tool call\(s\)/);
    assert.match(out, /mode: native/);
  } finally {
    fx.cleanup();
  }
});

test('native: the sandbox refuses secrets and unknown refs, and the model reads the refusal', () => {
  const fx = fixture();
  try {
    fx.git('checkout', '-q', 'staging');
    const { code, out, aiRequests } = run(fx, 'native', [{ tool_calls: [{ name: 'read_file', arguments: { ref: 'source', path: '.env' } }, { name: 'read_file', arguments: { ref: 'origin/other', path: 'a.conf' } }, { name: 'git_log', arguments: { symbol: 'legacy_flag' } }] }, answers.resolved('a.conf', MERGED)]);
    assert.equal(code, 0, out);
    const tools = aiRequests[1].messages.filter(message => message.role === 'tool').map(message => message.content);
    assert.match(tools[0], /^error: .*\.env may hold secrets: it is never shown/);
    assert.match(tools[1], /^error: ref must be one of release, base, source or a commit hash of the source range/);
    assert.match(tools[2], /removes legacy_flag/);
  } finally {
    fx.cleanup();
  }
});

test('protocol: the model answers JSON tool calls, the log grows in the prompt, and the final result is applied', () => {
  const fx = fixture();
  try {
    const { code, out, aiRequests } = run(fx, 'protocol', ['{"tool":"git_log","args":{"symbol":"legacy_flag"}}', answers.resolved('a.conf', MERGED, { evidence: EVIDENCE })]);
    assert.equal(code, 0, out);
    assert.equal(aiRequests.length, 2);
    assert.equal(aiRequests[0].tools, undefined, 'no native tools in protocol mode');
    assert.match(aiRequests[0].messages[0].content, /## TOOLS \(read-only investigation\)/);
    assert.doesNotMatch(aiRequests[0].messages[0].content, /INVESTIGATION LOG/);
    assert.match(aiRequests[1].messages[0].content, /## INVESTIGATION LOG[\s\S]*\[1\] git_log \{"symbol":"legacy_flag"\}[\s\S]*removes legacy_flag/);
    assert.equal(fx.git('show', 'release/PB-1-x:a.conf') + '\n', MERGED);
    assert.match(out, /AI investigation \(protocol\): 1 read-only tool call\(s\)/);
  } finally {
    fx.cleanup();
  }
});

test('protocol: a model that never answers with JSON ends the task as a conflict, not a hang', () => {
  const fx = fixture();
  try {
    const { code, out, aiRequests } = run(fx, 'protocol', ['I think we should look at the history', 'still just talking'], ['--no-ai-decide']);
    assert.equal(code, 0, out);
    assert.equal(aiRequests.length, 2);
    assert.match(out, /neither a tool call nor a JSON result, twice/);
    assert.match(out, /CONFLICT|PARTIAL/);
  } finally {
    fx.cleanup();
  }
});

test('prefetch forced: no tools are offered and the investigation is in the prompt instead', () => {
  const fx = fixture();
  try {
    const { code, out, aiRequests } = run(fx, 'prefetch', [answers.resolved('a.conf', MERGED)]);
    assert.equal(code, 0, out);
    assert.equal(aiRequests[0].tools, undefined);
    assert.match(aiRequests[0].messages[0].content, /SYMBOL legacy_flag {2}\[SUPERSEDED by/);
    assert.doesNotMatch(out, /investigation tools read/);
  } finally {
    fx.cleanup();
  }
});
