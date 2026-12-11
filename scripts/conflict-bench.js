'use strict';

// Benchmark of the conflict resolution of the CONFIGURED provider/model (or --model provider/model) against fixtures kept
// OUTSIDE the repository: it sends their prompts to the provider, so use fixtures you are allowed to send.
// Usage:
//   node scripts/conflict-bench.js --fixtures <dir> [--config <config.json>] [--model provider/model]
//     [--repetitions 3] [--modes prefetch,protocol,native] [--json <out.json>]
// See src/ai/bench.js for the fixture format.

const fs = require('fs');
const path = require('path');

function parseArgs(argv) {
  const options = { repetitions: 3, modes: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === '--fixtures') options.fixtures = path.resolve(next());
    else if (arg === '--config') options.config = path.resolve(next());
    else if (arg === '--model') options.model = next();
    else if (arg === '--repetitions') options.repetitions = Number(next());
    else if (arg === '--modes') options.modes = next().split(',').filter(Boolean);
    else if (arg === '--json') options.json = path.resolve(next());
    else throw new Error(`Unknown argument ${arg}`);
  }
  if (!options.fixtures) throw new Error('--fixtures <dir> is required (a directory outside the repository)');
  if (!Number.isInteger(options.repetitions) || options.repetitions < 1) throw new Error('--repetitions must be a positive integer');
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const { MODES, loadFixtures, runBench, formatReport } = require('../src/ai/bench');
  const { resolveAiSettings, completeText, createToolSession } = require('../src/ai/client');
  const { resolveCapabilities, describeCapabilities } = require('../src/ai/capabilities');
  const { computeBudgets } = require('../src/ai/budget');
  const { createGit } = require('../src/git/instance');
  const { loadConfig } = require('../src/config/loader');
  const { getDefaultConfig } = require('../src/config/defaults');

  const modes = options.modes || MODES;
  for (const mode of modes) if (!MODES.includes(mode)) throw new Error(`Unknown mode ${mode} (use ${MODES.join(', ')})`);

  let config = options.config ? JSON.parse(fs.readFileSync(options.config, 'utf8')) : loadConfig({ validate: false });
  if (!config) throw new Error('No configuration found: pass --config <file> or run it from a configured repository');
  config = { ...getDefaultConfig(), ...config, ai: { ...getDefaultConfig().ai, ...(config.ai || {}), enabled: true } };
  if (options.model) config.ai.conflictModel = options.model;

  const { settings, problem } = await resolveAiSettings(config, { purpose: 'conflict' });
  if (!settings) throw new Error(`AI is not usable: ${problem}`);
  const capabilities = await resolveCapabilities(config);
  const budgets = computeBudgets(capabilities);
  console.log(describeCapabilities(capabilities));
  for (const warning of capabilities.warnings) console.warn(`warning: ${warning}`);
  console.log(`Sending the fixtures' prompts to ${settings.providerId}/${settings.model}.`);

  const fixtures = loadFixtures(options.fixtures);
  if (fixtures.length === 0) throw new Error(`No fixtures (*.json with "expect" and "prompt" or "values") in ${options.fixtures}`);

  const result = await runBench({
    fixtures, modes, repetitions: options.repetitions, capabilities,
    complete: (prompt) => completeText(settings, prompt, { maxTokens: budgets.maxTokens, timeoutMs: 300000 }),
    createSession: capabilities.toolCalling || modes.includes('native') ? (definitions) => createToolSession(settings, definitions, { maxTokens: budgets.maxTokens, timeoutMs: 300000 }) : null,
    createGitFor: (repo) => createGit(repo),
    onRow: (row) => console.log(`  ${row.pass ? 'PASS' : 'FAIL'} ${row.fixture} [${row.mode} #${row.rep}] ${row.ms} ms${row.pass ? '' : ` — ${row.reasons.join('; ')}`}`)
  });
  console.log(`\n${formatReport(result, `${settings.providerId}/${settings.model}`)}`);
  if (options.json) fs.writeFileSync(options.json, JSON.stringify({ model: `${settings.providerId}/${settings.model}`, capabilities, ...result }, null, 2));
}

main().catch((error) => {
  console.error(error.message);
  process.exit(2);
});
