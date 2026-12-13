'use strict';

// The skill that drives host mode depends on docs/host-mode.md and schemas/*.json: they must say what the tool does.

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createFixture, runRelease, runReleaseAsync, startAgent } = require('./helpers/git-fixture');
const answers = require('./helpers/model-answers');
const { SCHEMA_FILES, REQUEST_SCHEMA, RESPONSE_SCHEMA, PLAN_SCHEMA, EVENTS_SCHEMA, RUN_SCHEMA, STATE_SCHEMA, EVENT_NAMES } = require('../src/ai/host-schemas');

const ROOT = path.join(__dirname, '..');
const doc = fs.readFileSync(path.join(ROOT, 'docs', 'host-mode.md'), 'utf8');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

// A small check of what the schemas promise: required keys, const, enum, and the same for the nested objects that have them
function conforms(schema, value, where = 'value') {
  const problems = [];
  const walk = (node, data, at) => {
    if (!node || typeof data !== 'object' || data === null || Array.isArray(data)) return;
    for (const key of node.required || []) if (!(key in data)) problems.push(`${at}.${key} is required`);
    for (const [key, sub] of Object.entries(node.properties || {})) {
      if (!(key in data)) continue;
      if ('const' in sub && data[key] !== sub.const) problems.push(`${at}.${key} must be ${JSON.stringify(sub.const)}`);
      if (sub.enum && !sub.enum.includes(data[key])) problems.push(`${at}.${key}=${JSON.stringify(data[key])} is not one of ${sub.enum.join(', ')}`);
      if (sub.type === 'object' && sub.properties) walk(sub, data[key], `${at}.${key}`);
    }
  };
  walk(schema, value, where);
  return problems;
}

test('the schemas on disk are the ones the code produces, with distinct ids, and npm run schemas exists', () => {
  const run = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'write-schemas.js'), '--check'], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const ids = new Set();
  for (const [name, schema] of Object.entries(SCHEMA_FILES)) {
    assert.deepEqual(readJson(path.join(ROOT, 'schemas', name)), JSON.parse(JSON.stringify(schema)), name);
    assert.ok(schema.$id && !ids.has(schema.$id), name);
    ids.add(schema.$id);
  }
  assert.deepEqual(fs.readdirSync(path.join(ROOT, 'schemas')).sort(), Object.keys(SCHEMA_FILES).sort());
  assert.equal(readJson(path.join(ROOT, 'package.json')).scripts.schemas, 'node scripts/write-schemas.js');
});

test('the documentation covers every flag, event, exit code, run file, request field and prompt that the tool has', () => {
  for (const flag of ['--ai-mode host', '--host-dir', '--host-wait', '--host-agent', '--resume', '--push', '--answers', '--yes', '--accept-defaults', '--plan', '--json', '--ai-decide', '--no-ai-decide', '--accept-ai-decisions', '--keep-on-conflict', '--no-keep-on-conflict', '--dry-run']) {
    assert.ok(doc.includes(flag), `the flag ${flag} is not documented`);
  }
  for (const name of EVENT_NAMES) assert.ok(doc.includes(`| \`${name}\` |`), `the event ${name} has no row`);
  for (const code of ['| 0 |', '| 1 |', '| 3 |', '| 75 |', '| 130 |']) assert.ok(doc.includes(code), code);
  for (const file of ['run.json', 'answers.json', 'request-1.json', 'response-1.json', 'request-1.retry-1.json', 'response-1.retry-1.json', 'state.json']) assert.ok(doc.includes(file), file);
  for (const field of Object.keys(REQUEST_SCHEMA.properties)) assert.ok(doc.includes(`\`${field}\``), `the request field ${field} is not documented`);
  for (const field of Object.keys(RESPONSE_SCHEMA.properties)) assert.ok(doc.includes(`\`${field}\``) || doc.includes(`"${field}"`), `the response field ${field} is not documented`);
  for (const prompt of ['selectedBranches', 'useSaved', 'saveSelection', 'chosenBranch', 'chosenSource', 'existingRelease', 'includeLoose', 'includeOffBranch', 'enterHashes', 'commitHashes', 'taskClosure', 'includeNeededCommits', 'releaseDependencies', 'untaggedCommits', 'acceptOwnership', 'prerequisites', 'acceptTreeDifferences', 'useSnapshot', 'aiDecisionAll', 'aiDecision:<file>', 'humanAnswer:<file>', 'acceptAiDecisions', 'keepOnConflict', 'reviewerUsernames', 'saveReport', 'generateDocs']) {
    assert.ok(doc.includes(prompt), `the prompt ${prompt} is not documented`);
  }
  for (const key of ['strategy', 'expectedConflicts', 'answersTemplate', 'questions', 'ownership', 'closure']) assert.ok(doc.includes(key), key);
});

test('every prompt name in the documented catalog exists in the source (the doc cannot drift)', () => {
  const sources = ['src/workflow/release.js', 'src/workflow/closure-flow.js', 'src/workflow/dependencies-flow.js', 'src/workflow/missing-commits-flow.js', 'src/workflow/ownership-flow.js', 'src/workflow/prerequisites-flow.js', 'src/workflow/existing-release-flow.js', 'src/workflow/ai-decision-flow.js', 'src/git/parity.js', 'src/git/branch-selector.js', 'src/gitlab/reviewer-selector.js', 'src/doc/docs-flow.js']
    .map(file => fs.readFileSync(path.join(ROOT, file), 'utf8')).join('\n');
  for (const prompt of ['selectedBranches', 'useSaved', 'saveSelection', 'chosenBranch', 'chosenSource', 'existingRelease', 'includeLoose', 'includeOffBranch', 'enterHashes', 'commitHashes', 'taskClosure', 'includeNeededCommits', 'releaseDependencies', 'untaggedCommits', 'acceptOwnership', 'prerequisites', 'acceptTreeDifferences', 'useSnapshot', 'aiDecisionAll', 'acceptAiDecisions', 'keepOnConflict', 'reviewerUsernames', 'saveReport', 'generateDocs']) {
    assert.match(sources, new RegExp(`name: ['"\`]${prompt}['"\`]`), `no prompt named ${prompt} in the source`);
  }
  assert.ok(sources.includes('aiDecision:'), 'aiDecision:<file>');
  assert.ok(sources.includes('humanAnswer:'), 'humanAnswer:<file>');
});

test('--help lists the host mode flags', () => {
  const help = spawnSync(process.execPath, [path.join(ROOT, 'src', 'index.js'), 'release', '--help'], { encoding: 'utf8' }).stdout;
  for (const flag of ['--ai-mode <mode>', '--host-dir <dir>', '--host-wait <seconds>', '--host-agent <name>', '--resume <runId>', '--push', '--answers <file>', '--yes', '--accept-defaults', '--plan', '--json']) assert.ok(help.includes(flag), flag);
});

test('what the tool really writes conforms to the schemas: request, state, run, plan, events and a response', async () => {
  const fx = createFixture();
  try {
    fx.git('checkout', '-q', 'staging');
    fx.commit('base', { 'a.conf': 'alpha=base\n' });
    fx.git('push', '-q', 'origin', 'staging');
    fx.branch('feature/PB-1-x');
    fx.commit('[PB-1] alpha for the task', { 'a.conf': 'alpha=task\n' });
    fx.push('feature/PB-1-x');
    fx.git('checkout', '-q', 'staging');
    fx.commit('staging moves alpha', { 'a.conf': 'alpha=staging\n' });
    fx.git('push', '-q', 'origin', 'staging');
    const answersFile = path.join(fx.root, 'answers.json');
    fs.writeFileSync(answersFile, JSON.stringify({ 'acceptOwnership@PB-1': true }));

    // a timeout: request, state and run
    const dir = path.join(fx.root, 'host');
    const timedOut = await runReleaseAsync(fx, ['-b', 'PB-1', '--ai-mode', 'host', '--host-dir', dir, '--host-wait', '1', '--answers', answersFile], {}, { files: true }).done;
    assert.equal(timedOut.code, 75);
    assert.deepEqual(conforms(REQUEST_SCHEMA, readJson(path.join(dir, 'request-1.json'))), []);
    assert.deepEqual(conforms(STATE_SCHEMA, readJson(path.join(dir, 'state.json'))), []);
    assert.deepEqual(conforms(RUN_SCHEMA, readJson(path.join(dir, 'run.json'))), []);
    const request = readJson(path.join(dir, 'request-1.json'));
    // "findings" is only written for a request of kind verify
    assert.deepEqual(Object.keys(request.input).sort(), Object.keys(REQUEST_SCHEMA.properties.input.properties).filter(key => key !== 'findings').sort());
    assert.deepEqual(conforms(RESPONSE_SCHEMA, JSON.parse(answers.resolved('a.conf', 'alpha=staging+task\n'))), []);

    // the events of a run
    fx.git('status');
    const run = runReleaseAsync(fx, ['--resume', dir, '--host-wait', '20', '--json'], {}, { files: true });
    const agent = startAgent(dir, () => answers.resolved('a.conf', 'alpha=staging+task\n'));
    const result = await run.done;
    agent.stop();
    assert.equal(result.code, 0, result.stderr);
    const found = result.stdout.split('\n').filter(Boolean).map(line => JSON.parse(line));
    assert.ok(found.length >= 3);
    for (const event of found) {
      assert.deepEqual(conforms(EVENTS_SCHEMA, event), [], JSON.stringify(event));
      const variant = EVENTS_SCHEMA.oneOf.find(item => item.properties.event.const === event.event);
      assert.deepEqual(variant.required.filter(key => !(key in event)), [], `${event.event} lacks a documented field`);
    }

    // the plan
    fx.git('branch', '-D', 'release/PB-1-x');
    const plan = runRelease(fx, ['-b', 'PB-1', '--plan', '--json'], {}, { files: true });
    const planEvent = JSON.parse(plan.stdout.split('\n').filter(Boolean)[0]);
    assert.deepEqual(conforms(PLAN_SCHEMA, planEvent.plan), []);
    for (const task of planEvent.plan.tasks) assert.deepEqual(PLAN_SCHEMA.properties.tasks.items.required.filter(key => !(key in task)), []);
    for (const question of planEvent.plan.questions) assert.deepEqual(PLAN_SCHEMA.properties.questions.items.required.filter(key => !(key in question)), []);
  } finally {
    fx.cleanup();
  }
});
