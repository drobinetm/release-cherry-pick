'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { simpleGit } = require('simple-git');
const { createFixture } = require('./helpers/git-fixture');
const answers = require('./helpers/model-answers');
const { resolveCommitConflicts, splitCommand, limitsFromConfig } = require('../src/workflow/conflict-resolution');
const { parseModelResponse, evaluateModelResult, isLockOrGeneratedFile, isSecretFile, isDocumentationFile } = require('../src/ai/conflict-result');
const { BASE_PROMPT, CONFLICT_PROMPT, INSERTIONS, PLACEHOLDERS, renderConflictPrompt } = require('../src/ai/conflict-prompt');
const http = require('node:http');
const { spawnSync } = require('node:child_process');
const { generateWithOpenAICompatible, completeText, AiTruncatedError } = require('../src/ai/client');
const { TOOL_DIR } = require('./helpers/git-fixture');
const { findOrphanHunks, extractClassReferences, findMissingSymbols, listUnmergedFiles } = require('../src/git/conflict-context');

const BASE = '<?php\nreturn [\n    \'a\',\n];\n';
const OURS = '<?php\nreturn [\n    \'a\',\n    \'b\',\n];\n';
const THEIRS = '<?php\nreturn [\n    \'a\',\n    \'c\',\n];\n';
const MERGED = '<?php\nreturn [\n    \'a\',\n    \'b\',\n    \'c\',\n];\n';

// A temp repo stopped on a cherry-pick conflict in routes.php, and a mock provider that records
// the prompts it receives and answers with the canned texts, in order
function setup(files = { 'routes.php': { base: BASE, ours: OURS, theirs: THEIRS } }) {
  const fx = createFixture();
  const commit = fx.conflict({ files });
  const git = simpleGit(fx.work);
  const prompts = [];
  const queue = [];
  const complete = async (prompt) => {
    prompts.push(prompt);
    const next = queue.shift();
    if (next instanceof Error) throw next;
    return next;
  };
  const run = (extra = {}) => resolveCommitConflicts({
    git, cwd: fx.work, config: extra.config || { ai: {}, release: {} }, taskId: 'PB-1', baseBranch: 'staging',
    commits: [commit], index: 0, complete, budget: extra.budget || { calls: 0 }
  });
  return { fx, git, commit, prompts, queue, run };
}

const read = (fx, file) => fs.readFileSync(path.join(fx.work, file), 'utf8');

test('the prompt is the validated one plus the listed insertions: every placeholder is declared and filled', () => {
  const found = [...new Set([...CONFLICT_PROMPT.matchAll(/\{\{(\w+)\}\}/g)].map(match => match[1]))];
  assert.deepEqual(found.sort(), [...PLACEHOLDERS].sort());
  assert.match(BASE_PROMPT, /^You are a senior release engineer resolving ONE git cherry-pick conflict for ONE file\./);
  assert.match(CONFLICT_PROMPT, /A wrong silent merge is worse than asking\./);

  // Removing the insertions gives back the validated prompt exactly
  let stripped = CONFLICT_PROMPT;
  for (const insertion of INSERTIONS) {
    stripped = stripped.replace(insertion.add, () => '');
  }
  assert.equal(stripped, BASE_PROMPT);

  // What was asked for in the follow-up
  assert.match(CONFLICT_PROMPT, /TASK_CLOSURE \(commits selected for this task/);
  assert.match(CONFLICT_PROMPT, /COMMITS_ALREADY_ON_BASE/);
  assert.match(CONFLICT_PROMPT, /A commit listed in TASK_CLOSURE belongs to the task even if its message has no task id\. Never treat OURS as incomplete just because the task id is missing from a commit; do not copy THEIRS code that is not in the delta or not required by a closure commit\./);
  assert.match(CONFLICT_PROMPT, /"needs_commits": \[ "<symbol or path the delta requires that exists in THEIRS' history but not in OURS>" \]/);

  const sample = 'price = "$&" // $1 `x`';
  const filled = renderConflictPrompt({ taskId: 'PB-1', oursContent: sample });
  assert.ok(filled.includes(sample), 'file contents are inserted as they are');
  assert.doesNotMatch(filled, /\{\{/);

  // Verbatim against the source it was taken from, when that file is around
  const source = process.env.RCP_CONFLICT_PROMPT_FILE;
  if (source && fs.existsSync(source)) {
    assert.equal(BASE_PROMPT, fs.readFileSync(source, 'utf8'));
  }
});

test('resolved with high confidence: the file is written and staged, and the prompt carries the source', async () => {
  const { fx, commit, prompts, queue, run } = setup();
  try {
    queue.push(answers.resolved('routes.php', MERGED));
    const result = await run();

    assert.equal(result.resolved, true);
    assert.deepEqual(result.files.map(f => [f.path, f.action]), [['routes.php', 'write']]);
    assert.equal(result.files[0].report.confidence, 'high');
    assert.equal(read(fx, 'routes.php'), MERGED);
    assert.equal(fx.git('diff', '--cached', '--name-only'), 'routes.php');
    assert.equal(fx.git('diff', '--name-only', '--diff-filter=U'), '');

    assert.equal(prompts.length, 1, 'one call per file');
    assert.ok(prompts[0].includes(`COMMIT: ${commit.hash.slice(0, 9)} [PB-1] change`));
    assert.ok(prompts[0].includes('FILE: routes.php   (conflict type: content (both modified))'));
    assert.ok(prompts[0].includes("    'b',"), 'OURS is in the prompt');
    assert.ok(prompts[0].includes('<<<<<<<'), 'and so is the conflicted file');
    assert.ok(prompts[0].includes('0 of 1 hunks orphan'));
  } finally {
    fx.cleanup();
  }
});

test('needs_human: nothing is applied and the model\'s questions come back', async () => {
  const { fx, queue, run } = setup();
  try {
    queue.push(answers.needsHuman('routes.php', ['Keep the staging redirect or the new one?']));
    const result = await run();
    assert.equal(result.resolved, false);
    assert.equal(result.kind, 'needs_human');
    assert.deepEqual(result.questions, ['Keep the staging redirect or the new one?']);
    assert.match(read(fx, 'routes.php'), /<<<<<<</, 'the file was not touched');
    assert.deepEqual((await listUnmergedFiles(simpleGit(fx.work))).map(f => f.path), ['routes.php'], 'and it is still unmerged');
  } finally {
    fx.cleanup();
  }
});

test('needs_dependency is reported with the missing symbols, nothing fabricated', async () => {
  const { fx, queue, run } = setup();
  try {
    queue.push(answers.needsDependency('routes.php', ['App\\Kpi\\KpiHistory']));
    const result = await run();
    assert.equal(result.kind, 'needs_dependency');
    assert.deepEqual(result.missingSymbols, ['App\\Kpi\\KpiHistory']);
    assert.match(read(fx, 'routes.php'), /<<<<<<</);
  } finally {
    fx.cleanup();
  }
});

test('malformed JSON, prose around the JSON and low confidence are never accepted', async () => {
  const cases = [
    ['not json at all', /invalid AI answer/],
    ['Here is the fix: ' + answers.resolved('routes.php', MERGED), /invalid AI answer/],
    ['', /invalid AI answer/],
    [answers.resolved('routes.php', MERGED, { confidence: 'medium' }), /confidence/],
    [answers.resolved('routes.php', MERGED, { confidence: 'low' }), /confidence/],
    [answers.resolved('routes.php', MERGED, { status: 'maybe' }), /invalid AI answer/]
  ];
  for (const [text, expected] of cases) {
    const { fx, queue, run } = setup();
    try {
      queue.push(text);
      const result = await run();
      assert.equal(result.resolved, false, text);
      assert.equal(result.kind, 'needs_human', text);
      assert.match(result.reason, expected, text);
      assert.match(read(fx, 'routes.php'), /<<<<<<</);
    } finally {
      fx.cleanup();
    }
  }
});

test('a single markdown fence around the JSON is tolerated', async () => {
  const { fx, queue, run } = setup();
  try {
    queue.push('```json\n' + answers.resolved('routes.php', MERGED) + '\n```');
    assert.equal((await run()).resolved, true);
  } finally {
    fx.cleanup();
  }
});

test('content with conflict markers or other line endings is rejected', async () => {
  const bad = [
    OURS.replace("    'b',", "<<<<<<< HEAD\n    'b',\n=======\n    'c',\n>>>>>>> abc1234"),
    MERGED.replace(/\n/g, '\r\n')
  ];
  for (const content of bad) {
    const { fx, queue, run } = setup();
    try {
      queue.push(answers.resolved('routes.php', content));
      const result = await run();
      assert.equal(result.resolved, false);
      assert.equal(result.kind, 'needs_human');
      assert.match(read(fx, 'routes.php'), /<<<<<<</, 'the conflicted file is left as it was');
    } finally {
      fx.cleanup();
    }
  }
});

test('an answer for a file outside the conflicted list is rejected, and nothing else is touched', async () => {
  const { fx, queue, run } = setup();
  try {
    queue.push(answers.resolved('app/Other.php', '<?php\n'));
    const result = await run();
    assert.equal(result.resolved, false);
    assert.match(result.reason, /not for routes\.php/);
    assert.ok(!fs.existsSync(path.join(fx.work, 'app/Other.php')));
  } finally {
    fx.cleanup();
  }
});

test('"drop" is only accepted for documentation, specs and planning files', () => {
  const dropped = (file) => evaluateModelResult(JSON.parse(answers.raw({ file, action: 'drop', content: undefined })), { filePath: file, ours: 'x\n' });
  assert.equal(dropped('docs/plan.md').outcome, 'accepted');
  assert.equal(dropped('openspec/changes/x/tasks.txt').outcome, 'accepted');
  assert.equal(dropped('app/Service.php').outcome, 'needs_human');
  assert.equal(isDocumentationFile('README.md'), true);
});

test('a lock file conflict keeps the release branch\'s version and is never sent to the AI', async () => {
  const lock = { base: '{"v":1}\n', ours: '{"v":2}\n', theirs: '{"v":3}\n' };
  const { fx, prompts, run } = setup({ 'composer.lock': lock });
  try {
    const result = await run();
    assert.equal(result.resolved, true);
    assert.deepEqual(result.files.map(f => [f.path, f.action]), [['composer.lock', 'kept_ours']]);
    assert.equal(read(fx, 'composer.lock'), lock.ours);
    assert.equal(prompts.length, 0);
    assert.equal(isLockOrGeneratedFile('packages/x/pnpm-lock.yaml'), true);
    assert.equal(isLockOrGeneratedFile('src/lock.js'), false);
  } finally {
    fx.cleanup();
  }
});

test('secret files are never sent to the provider', async () => {
  const env = { base: 'KEY=1\n', ours: 'KEY=2\n', theirs: 'KEY=3\n' };
  const { fx, prompts, run } = setup({ '.env': env });
  try {
    const result = await run();
    assert.equal(result.kind, 'needs_human');
    assert.match(result.reason, /never sent/);
    assert.equal(prompts.length, 0);
    assert.equal(isSecretFile('config/.env.production'), true);
    assert.equal(isSecretFile('keys/server.pem'), true);
    assert.equal(isSecretFile('src/environment.js'), false);
  } finally {
    fx.cleanup();
  }
});

test('a failing verify command rejects the file; a passing one lets it through', async () => {
  for (const [command, resolved] of [['node -e "process.exit(0)" {file}', true], ['node -e "console.error(\'syntax error\');process.exit(1)" {file}', false]]) {
    const { fx, queue, run } = setup();
    try {
      queue.push(answers.resolved('routes.php', MERGED));
      const result = await run({ config: { ai: {}, release: { verifyCommands: [command] } } });
      assert.equal(result.resolved, resolved, command);
      if (!resolved) {
        assert.equal(result.kind, 'needs_human');
        assert.match(result.reason, /verify command .* failed for routes\.php: syntax error/);
      }
    } finally {
      fx.cleanup();
    }
  }
  assert.deepEqual(splitCommand('php -l "{file}" --x \'a b\''), ['php', '-l', '{file}', '--x', 'a b']);
});

test('guardrails: too many files, too large a file and the call budget stop before any call', async () => {
  const two = { 'a.php': { base: 'a\n', ours: 'b\n', theirs: 'c\n' }, 'b.php': { base: 'a\n', ours: 'b\n', theirs: 'c\n' } };
  let s = setup(two);
  try {
    const result = await s.run({ config: { ai: { maxConflictFiles: 1 }, release: {} } });
    assert.equal(result.kind, 'needs_human');
    assert.match(result.reason, /2 conflicted files in one commit \(the limit is 1\)/);
    assert.equal(s.prompts.length, 0);
  } finally {
    s.fx.cleanup();
  }

  s = setup();
  try {
    const result = await s.run({ config: { ai: { maxConflictFileBytes: 20 }, release: {} } });
    assert.match(result.reason, /larger than/);
    assert.equal(s.prompts.length, 0);
  } finally {
    s.fx.cleanup();
  }

  s = setup();
  try {
    const result = await s.run({ config: { ai: { maxConflictCalls: 2 }, release: {} }, budget: { calls: 2 } });
    assert.match(result.reason, /limit of 2 AI calls/);
    assert.equal(s.prompts.length, 0);
  } finally {
    s.fx.cleanup();
  }
});

test('a provider error is retried once, never more', async () => {
  let s = setup();
  try {
    s.queue.push(new Error('503'), answers.resolved('routes.php', MERGED));
    assert.equal((await s.run()).resolved, true);
    assert.equal(s.prompts.length, 2);
  } finally {
    s.fx.cleanup();
  }

  s = setup();
  try {
    s.queue.push(new Error('503'), new Error('503 again'), answers.resolved('routes.php', MERGED));
    const result = await s.run();
    assert.equal(result.kind, 'needs_human');
    assert.match(result.reason, /AI provider failed: 503 again/);
    assert.equal(s.prompts.length, 2);
  } finally {
    s.fx.cleanup();
  }
});

test('when every hunk edits code that is not on the release branch, it is a dependency and no AI call is made', async () => {
  const lines = (...rest) => rest.join('\n') + '\n';
  const files = {
    'kpi.php': {
      base: lines('one', 'two', 'three', 'four', 'five', 'six', 'seven'),
      ours: lines('completely', 'different', 'content', 'here'),
      theirs: lines('one', 'two', 'three', 'FOUR', 'five', 'six', 'seven')
    }
  };
  const { fx, prompts, run } = setup(files);
  try {
    const result = await run();
    assert.equal(result.kind, 'needs_dependency');
    assert.match(result.reason, /all 1 hunk\(s\) of kpi\.php edit code that is not on the release branch/);
    assert.equal(prompts.length, 0);
  } finally {
    fx.cleanup();
  }
});

test('deterministic pre-checks: orphan hunks, class references and missing symbols', async () => {
  const delta = ['diff --git a/x b/x', '--- a/x', '+++ b/x', '@@ -3,4 +3,5 @@', ' alpha', ' beta', ' gamma', '-old', '+new', ' tail'].join('\n');
  const here = findOrphanHunks(delta, 'alpha\n\nbeta\ngamma\nold\n');
  assert.equal(here.orphans.length, 0, 'blank lines are not a difference');
  const gone = findOrphanHunks(delta, 'alpha\nbeta\nother\n');
  assert.deepEqual([gone.total, gone.orphans.length, gone.orphans[0].missing], [1, 1, ['gamma']]);

  assert.deepEqual(extractClassReferences([
    'use ProBroker\\Kpi\\KpiHistory;',
    'use ProBroker\\Support\\{Arr, Str as S};',
    'use function ProBroker\\helper;',
    '$x = \\ProBroker\\Kpi\\KpiProviders::make();',
    "$y = 'no class here';"
  ]).sort(), ['ProBroker\\Kpi\\KpiHistory', 'ProBroker\\Kpi\\KpiProviders', 'ProBroker\\Support\\Arr', 'ProBroker\\Support\\Str']);

  // PSR-4 from composer.json: KpiHistory exists on staging, KpiProviders doesn't and the commit doesn't add it
  const fx = createFixture();
  try {
    fx.commit('composer + classes', {
      'composer.json': JSON.stringify({ autoload: { 'psr-4': { 'ProBroker\\': 'app/' } } }),
      'app/Kpi/KpiHistory.php': '<?php\n'
    });
    fx.git('push', '-q', 'origin', 'staging');
    fx.branch('feature/PB-9-x');
    const hash = fx.commit('[PB-9] uses classes', {
      'app/Kpi/Added.php': '<?php\n',
      'app/Controller.php': '<?php\nuse ProBroker\\Kpi\\KpiHistory;\nuse ProBroker\\Kpi\\KpiProviders;\nuse ProBroker\\Kpi\\Added;\nuse Illuminate\\Support\\Str;\n'
    });
    const delta = fx.git('diff', `${hash}^`, hash, '--', 'app/Controller.php');
    fx.git('checkout', '-q', 'staging');
    const { missing, known } = await findMissingSymbols(simpleGit(fx.work), { delta, commitHash: hash });
    assert.deepEqual(missing.map(m => [m.name, m.expected]), [['ProBroker\\Kpi\\KpiProviders', 'app/Kpi/KpiProviders.php']]);
    assert.deepEqual(known, ['ProBroker\\Kpi\\KpiHistory']);
  } finally {
    fx.cleanup();
  }
});

test('listUnmergedFiles reports the conflict type of each path', async () => {
  const { fx, git } = setup({ 'a.php': { base: 'a\n', ours: 'b\n', theirs: 'c\n' } });
  try {
    assert.deepEqual(await listUnmergedFiles(git), [{ path: 'a.php', code: 'UU' }]);
  } finally {
    fx.cleanup();
  }
});

test('parseModelResponse / evaluateModelResult basics', () => {
  assert.ok(parseModelResponse(answers.resolved('a', 'x\n')).result);
  assert.match(parseModelResponse('[]').error, /not a JSON object/);
  assert.equal(evaluateModelResult(JSON.parse(answers.resolved('a.php', 'x\n')), { filePath: 'a.php', ours: null }).outcome, 'accepted');
  assert.equal(evaluateModelResult(JSON.parse(answers.resolved('a.php', '')), { filePath: 'a.php', ours: 'x\n' }).outcome, 'needs_human');
});

test('a provider that never answers times out instead of hanging the release', async () => {
  const server = http.createServer(() => { /* never responds */ });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseURL = `http://127.0.0.1:${server.address().port}/v1`;
  try {
    await assert.rejects(
      generateWithOpenAICompatible({ apiKey: 'k', model: 'm', prompt: 'p', baseURL, timeoutMs: 150 }),
      /did not answer within/
    );
    await assert.rejects(
      completeText({ providerId: 'other', apiKey: 'k', model: 'm', baseURL }, 'p', { timeoutMs: 150 }),
      /did not answer within/
    );
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('a resolver that throws leaves no cherry-pick in progress: it is aborted and reported as unresolved', () => {
  const fx = createFixture();
  try {
    const commit = fx.conflict({ files: { 'routes.php': { base: BASE, ours: OURS, theirs: THEIRS } } });
    fx.git('cherry-pick', '--abort');

    // cherry-pick.js binds to the working directory when it loads, so it runs in a child process there
    const script = `
      process.chdir(${JSON.stringify(fx.work)});
      const { cherryPickCommits } = require(${JSON.stringify(`${TOOL_DIR}/src/git/cherry-pick`)});
      cherryPickCommits('feature/PB-1-x', 'PB-1', 'staging', [${JSON.stringify(commit)}], {
        resolveConflict: async () => { throw new Error('boom'); }
      }).then(result => console.log('RESULT ' + JSON.stringify(result)));
    `;
    const run = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(run.stdout.split('RESULT ')[1]);

    assert.equal(result.success, false);
    assert.equal(result.conflicts[0].resolution.kind, 'needs_human');
    assert.match(result.conflicts[0].resolution.reason, /boom/);
    assert.equal(fx.git('status', '--porcelain'), '');
    assert.throws(() => fx.git('rev-parse', '-q', '--verify', 'CHERRY_PICK_HEAD'), 'no cherry-pick left in progress');
  } finally {
    fx.cleanup();
  }
});

test('an answer cut off at the token limit is needs_human with a clear message, and is not retried', async () => {
  const { fx, queue, prompts, run } = setup();
  try {
    queue.push(new AiTruncatedError('provider'), answers.resolved('routes.php', MERGED));
    const result = await run();
    assert.equal(result.kind, 'needs_human');
    assert.match(result.reason, /cut off at the output token limit: the file is too large for the AI to rewrite in one answer/);
    assert.equal(prompts.length, 1, 'asking again would be cut off at the same place');
  } finally {
    fx.cleanup();
  }

  // truncated JSON that a provider returned as if it were complete
  const second = setup();
  try {
    second.queue.push(answers.resolved('routes.php', MERGED).slice(0, 80));
    const result = await second.run();
    assert.equal(result.kind, 'needs_human');
    assert.match(result.reason, /cut off \(truncated JSON\)/);
  } finally {
    second.fx.cleanup();
  }
});

test('providers that report running out of tokens raise AiTruncatedError', async () => {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: '{"status": "resol' }, finish_reason: 'length' }] }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await assert.rejects(
      generateWithOpenAICompatible({ apiKey: 'k', model: 'm', prompt: 'p', baseURL: `http://127.0.0.1:${server.address().port}/v1` }),
      (error) => error instanceof AiTruncatedError && error.code === 'AI_TRUNCATED'
    );
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('the default file-size limit is derived from the model (0), an explicit value is a hard cap', () => {
  const { getDefaultConfig } = require('../src/config/defaults');
  assert.equal(getDefaultConfig().ai.maxConflictFileBytes, 0);
  const big = { toolCalling: true, contextWindow: 200000, maxOutput: 32000, mode: 'native' };
  const derived = limitsFromConfig({ ai: { maxConflictFileBytes: 0 } }, big).maxFileBytes;
  assert.ok(derived > 51200, `a 200k-context model takes files beyond 50 KB (${derived})`);
  assert.equal(limitsFromConfig({ ai: { maxConflictFileBytes: 1000 } }, big).maxFileBytes, 1000);
  assert.equal(limitsFromConfig({ ai: { maxConflictFileBytes: 9e9 } }, big).maxFileBytes, derived, 'a cap above the model\'s room does not widen it');
});

test('a class that only exists in an untagged commit: pre-check lists it and needs_dependency carries needs_commits', async () => {
  const fx = createFixture();
  try {
    fx.commit('composer + controller', {
      'composer.json': JSON.stringify({ autoload: { 'psr-4': { 'ProBroker\\': 'app/' } } }),
      'app/Controller.php': '<?php\nclass Controller\n{\n    public function index()\n    {\n        return 1;\n    }\n}\n'
    });
    fx.git('push', '-q', 'origin', 'staging');
    fx.branch('feature/PB-1-x');
    fx.commit('add history class', { 'app/Kpi/KpiHistory.php': '<?php\nnamespace ProBroker\\Kpi;\nclass KpiHistory {}\n' });
    const hash = fx.commit('[PB-1] use history', { 'app/Controller.php': '<?php\nuse ProBroker\\Kpi\\KpiHistory;\nclass Controller\n{\n    public function index()\n    {\n        return KpiHistory::latest();\n    }\n}\n' });
    fx.push('feature/PB-1-x');
    fx.git('checkout', '-q', 'staging');
    fx.commit('staging moves on', { 'app/Controller.php': '<?php\nclass Controller\n{\n    public function index()\n    {\n        return 2;\n    }\n}\n' });
    try { fx.git('cherry-pick', hash); } catch { /* the conflict is the point */ }

    const prompts = [];
    const result = await resolveCommitConflicts({
      git: simpleGit(fx.work), cwd: fx.work, config: { ai: {}, release: {} }, taskId: 'PB-1', baseBranch: 'staging',
      commits: [{ hash, message: '[PB-1] use history' }], index: 0, budget: { calls: 0 },
      closure: { entries: [{ hash, subject: '[PB-1] use history', reason: 'tagged' }], alreadyOnBase: [{ hash: 'f'.repeat(40), subject: '[PB-0] already there' }] },
      complete: async (prompt) => {
        prompts.push(prompt);
        return answers.needsDependency('app/Controller.php', ['ProBroker\\Kpi\\KpiHistory'], { needs_commits: ['ProBroker\\Kpi\\KpiHistory'] });
      }
    });

    assert.equal(result.kind, 'needs_dependency');
    assert.deepEqual(result.needsCommits, ['ProBroker\\Kpi\\KpiHistory']);
    assert.deepEqual(result.missingFiles, ['app/Kpi/KpiHistory.php']);
    assert.ok(prompts[0].includes('- ProBroker\\Kpi\\KpiHistory (expected at app/Kpi/KpiHistory.php)'));
    assert.ok(prompts[0].includes(`${hash.slice(0, 9)} [PB-1] use history  [tagged]`));
    assert.ok(prompts[0].includes('fffffffff [PB-0] already there'));
  } finally {
    fx.cleanup();
  }
});

test('a missing or extra final newline is normalised to the release branch convention, not rejected', () => {
  const evaluate = (content, ours) => evaluateModelResult(JSON.parse(answers.resolved('routes.php', content)), { filePath: 'routes.php', ours });
  const missing = evaluate(MERGED.trimEnd(), OURS);
  assert.equal(missing.outcome, 'accepted');
  assert.equal(missing.content, MERGED);
  assert.deepEqual(missing.report.normalized, ['final newline copied from the release branch']);
  const extra = evaluate(MERGED, OURS.trimEnd());
  assert.equal(extra.outcome, 'accepted');
  assert.equal(extra.content, MERGED.trimEnd());
});
