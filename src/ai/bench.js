'use strict';

const fs = require('fs');
const path = require('path');
const { parseModelResponse, evaluateModelResult } = require('./conflict-result');
const { renderConflictPrompt } = require('./conflict-prompt');
const { runToolLoop } = require('./tool-loop');
const { computeBudgets } = require('./budget');
const { BYTES_PER_TOKEN } = require('./budget');
const { createToolbox } = require('./tools');

// Scores the conflict resolution of a provider/model against saved fixtures, per mode, N times each. Nothing here knows
// about a provider: it receives `complete(prompt)` and `createSession(definitions)` (native tool calling) from the caller.
//
// A fixture is a JSON file in the fixtures directory (the directory is external: never commit prompts with real code):
//   {
//     "prompt": "prompt-4.txt"                     a saved prompt (relative to the JSON)   -- or --
//     "values": { ...INPUT values of the prompt }   rendered with the validated prompt
//     "file": "app/Constants/Roles.php"            the path the answer is for (default: the "FILE:" line of the prompt)
//     "ours": "..."                                OURS, for the final-newline / line-ending rules (optional)
//     "repo": "/path/to/clone", "sourceRef": "origin/feature/x", "stagingBranch": "staging"   enables the tool modes
//     "expect": { "status": "resolved", "must_contain": ["EXECUTIVE_ACCOUNT"], "must_not_contain": ["TIMEZONE"], "files": ["app/Constants/Roles.php"] }
//   }
// Modes: prefetch (the prompt as saved, one call), protocol (JSON tool protocol), native (the provider's tool calling).

const MODES = ['prefetch', 'protocol', 'native'];

function loadFixtures(dir) {
  const fixtures = [];
  for (const name of fs.readdirSync(dir).filter(entry => entry.endsWith('.json')).sort()) {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    } catch (error) {
      throw new Error(`${name}: not valid JSON (${error.message})`, { cause: error });
    }
    if (!data || typeof data !== 'object' || !data.expect || (!data.prompt && !data.values)) continue; // not a fixture
    const prompt = data.prompt ? fs.readFileSync(path.resolve(dir, data.prompt), 'utf8') : renderConflictPrompt(data.values);
    const file = data.file || (prompt.match(/^FILE:\s*(\S+)/m) || [])[1];
    if (!file) throw new Error(`${name}: no "file" and no FILE: line in the prompt`);
    fixtures.push({ name: name.replace(/\.json$/, ''), prompt, file, ours: typeof data.ours === 'string' ? data.ours : null, marked: data.values && typeof data.values.conflictedContent === 'string' ? data.values.conflictedContent : null, repo: data.repo || null, sourceRef: data.sourceRef || null, stagingBranch: data.stagingBranch || 'staging', expect: data.expect });
  }
  return fixtures;
}

// { pass, reasons[] } for the model's final text
function scoreAnswer(text, fixture) {
  const expect = fixture.expect;
  const reasons = [];
  const parsed = parseModelResponse(text);
  if (parsed.error) return { pass: false, reasons: [`invalid answer: ${parsed.error}`], status: 'invalid' };
  const verdict = evaluateModelResult(parsed.result, { filePath: fixture.file, ours: fixture.ours, marked: fixture.marked });
  const status = verdict.outcome === 'accepted' ? 'resolved' : verdict.outcome;
  if (expect.status && status !== expect.status) reasons.push(`status ${status}, expected ${expect.status}${verdict.outcome !== 'accepted' && parsed.result.status === 'resolved' ? ` (rejected by the acceptance rules: ${verdict.reason})` : ''}`);
  const body = verdict.outcome === 'accepted' ? String(verdict.content || '') : '';
  if (expect.status === 'resolved' || verdict.outcome === 'accepted') {
    for (const needle of expect.must_contain || []) if (!body.includes(needle)) reasons.push(`must contain ${JSON.stringify(needle)}`);
    for (const needle of expect.must_not_contain || []) if (body.includes(needle)) reasons.push(`must not contain ${JSON.stringify(needle)}`);
  }
  if (Array.isArray(expect.files) && expect.files.length > 0 && !expect.files.includes(parsed.result.file)) reasons.push(`answer is for ${JSON.stringify(parsed.result.file)}, expected one of ${expect.files.join(', ')}`);
  return { pass: reasons.length === 0, reasons, status };
}

const tokens = (text) => Math.ceil(Buffer.byteLength(String(text), 'utf8') / BYTES_PER_TOKEN);

async function runOne({ fixture, mode, complete, createSession, capabilities, createGitFor }) {
  const started = Date.now();
  const row = { fixture: fixture.name, mode, pass: false, reasons: [], ms: 0, promptTokens: tokens(fixture.prompt), answerTokens: 0, toolCalls: 0, error: null };
  try {
    let text;
    if (mode === 'prefetch') {
      text = await complete(fixture.prompt);
    } else {
      const git = createGitFor(fixture.repo);
      const budgets = computeBudgets({ ...capabilities, mode });
      const toolbox = createToolbox({ git, cwd: fixture.repo, stagingBranch: fixture.stagingBranch, sourceRef: fixture.sourceRef, maxResultBytes: budgets.toolResultBytes });
      const outcome = await runToolLoop({
        mode, prompt: fixture.prompt, toolbox, budgets, complete,
        session: mode === 'native' ? createSession(toolbox.definitions) : null
      });
      text = outcome.text;
      row.toolCalls = outcome.calls.length;
    }
    row.answerTokens = tokens(text);
    Object.assign(row, scoreAnswer(text, fixture));
  } catch (error) {
    row.error = error.message;
    row.reasons = [`error: ${error.message}`];
  }
  row.ms = Date.now() - started;
  return row;
}

// Runs every fixture in every mode `repetitions` times. Returns { rows, summary: [{ mode, runs, passRate, avgMs, avgPromptTokens,
// avgAnswerTokens, avgToolCalls }], skipped: [{ fixture, mode, why }] }
async function runBench({ fixtures, modes = MODES, repetitions = 3, complete, createSession = null, capabilities, createGitFor, onRow = null }) {
  const rows = [];
  const skipped = [];
  for (const fixture of fixtures) {
    for (const mode of modes) {
      if (mode !== 'prefetch' && !(fixture.repo && fixture.sourceRef)) { skipped.push({ fixture: fixture.name, mode, why: 'needs "repo" and "sourceRef" in the fixture' }); continue; }
      if (mode === 'native' && !createSession) { skipped.push({ fixture: fixture.name, mode, why: 'this model has no native tool calling session' }); continue; }
      for (let rep = 0; rep < repetitions; rep++) {
        const row = { ...(await runOne({ fixture, mode, complete, createSession, capabilities, createGitFor })), rep: rep + 1 };
        rows.push(row);
        if (onRow) onRow(row);
      }
    }
  }
  const summary = [...new Set(rows.map(row => row.mode))].map(mode => {
    const own = rows.filter(row => row.mode === mode);
    const avg = (field) => Math.round(own.reduce((sum, row) => sum + row[field], 0) / own.length);
    return { mode, runs: own.length, passRate: Math.round((100 * own.filter(row => row.pass).length) / own.length), avgMs: avg('ms'), avgPromptTokens: avg('promptTokens'), avgAnswerTokens: avg('answerTokens'), avgToolCalls: Math.round((own.reduce((sum, row) => sum + row.toolCalls, 0) / own.length) * 10) / 10 };
  });
  return { rows, summary, skipped };
}

function formatReport({ summary, rows, skipped }, label) {
  const lines = [`Conflict benchmark: ${label}`, '', 'mode       runs  pass   avg ms  prompt tok  answer tok  tool calls'];
  for (const item of summary) lines.push(`${item.mode.padEnd(10)} ${String(item.runs).padStart(4)}  ${String(item.passRate + '%').padStart(4)}  ${String(item.avgMs).padStart(7)}  ${String(item.avgPromptTokens).padStart(10)}  ${String(item.avgAnswerTokens).padStart(10)}  ${String(item.avgToolCalls).padStart(10)}`);
  const failing = rows.filter(row => !row.pass);
  if (failing.length > 0) {
    lines.push('', 'Failures:');
    for (const row of failing.slice(0, 30)) lines.push(`  ${row.fixture} [${row.mode} #${row.rep}]: ${row.reasons.join('; ')}`);
    if (failing.length > 30) lines.push(`  ... ${failing.length - 30} more`);
  }
  for (const item of skipped.slice(0, 10)) lines.push(`skipped ${item.fixture} [${item.mode}]: ${item.why}`);
  lines.push('', 'Tokens are estimates (bytes / 3.5), not the provider\'s usage numbers.');
  return lines.join('\n');
}

module.exports = { MODES, loadFixtures, scoreAnswer, runBench, formatReport };
