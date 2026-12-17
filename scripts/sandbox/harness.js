'use strict';

// Shared setup for the sandbox runners: parses the common flags, chdirs into the sandbox, makes
// every Inquirer prompt answer itself and, with --fake-gitlab, replaces the GitLab REST API with a fake.
//
// Common flags:
//   --work <dir>           sandbox clone to run in (default: $TMPDIR/release-cherry-pick-sandbox/work)
//   --tool <dir>           tool to load instead of this checkout (e.g. an installed copy under
//                          <prefix>/node_modules/release-cherry-pick) — inquirer is resolved from it
//   --answer name=value    force the answer of the prompt named `name` (repeatable); value is parsed
//                          as JSON when possible, e.g. --answer autoCreateMR=true --answer 'x=["a"]'
//   --fake-ai <file>       intercept the AI provider ("fakeai", an OpenAI-compatible endpoint) and the
//                          models.dev catalog: each chat completion returns the next string of the JSON
//                          array in <file>; every request body is appended to <file>.requests (JSON lines)
//   --fake-gitlab          intercept fetch() calls to <host>/api/v4 (GET /user, project members, POST
//                          merge_requests — which prints the request body and returns a fake URL), so
//                          the real src/gitlab/client.js runs with no GitLab; sets a fake GITLAB_TOKEN
//
// Auto-answers (when not forced): list/searchable list -> its default if any, else the first choice;
// checkbox -> the checked choices (or all if none are checked); input -> its default; confirm ->
// `confirmDefault` (see setup()).

const os = require('os');
const path = require('path');

const TOOL_DIR = path.resolve(__dirname, '..', '..');

const FAKE_MEMBERS = [
  { id: 1, username: 'cheiner', name: 'Cheiner Reviewer' },
  { id: 2, username: 'abel', name: 'Abel Developer' },
  { id: 3, username: 'ariel', name: 'Ariel Developer' },
  { id: 4, username: 'drobinet', name: 'D. Robinet' }
];

const FAKE_LABELS = [
  { name: 'release', description: 'Ready to ship' },
  { name: 'hotfix', description: '' },
  { name: 'needs review', description: 'Waiting for a reviewer' }
];

function parseArgs(argv) {
  const options = { workDir: path.join(os.tmpdir(), 'release-cherry-pick-sandbox', 'work'), toolDir: TOOL_DIR, answers: {}, fakeGitlab: false, rest: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--work') options.workDir = path.resolve(argv[++i]);
    else if (arg === '--tool') options.toolDir = path.resolve(argv[++i]);
    else if (arg === '--fake-gitlab') options.fakeGitlab = true;
    else if (arg === '--fake-ai') options.fakeAi = path.resolve(argv[++i]);
    else if (arg === '--answer') {
      const [name, ...value] = argv[++i].split('=');
      const raw = value.join('=');
      try {
        options.answers[name] = JSON.parse(raw);
      } catch {
        options.answers[name] = raw;
      }
    } else options.rest.push(arg);
  }
  return options;
}

function installFakeGitlab() {
  const realFetch = globalThis.fetch;
  if (!process.env.GITLAB_TOKEN) {
    process.env.GITLAB_TOKEN = 'fake-sandbox-token';
  }

  globalThis.fetch = async (url, init = {}) => {
    const { pathname } = new URL(url);
    if (!pathname.startsWith('/api/v4/')) {
      return realFetch(url, init);
    }
    const method = init.method || 'GET';
    const json = (status, body) => new globalThis.Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

    if (method === 'GET' && pathname === '/api/v4/user') return json(200, { id: 2, username: 'abel' });
    if (method === 'GET' && /\/members\/all$/.test(pathname)) return json(200, FAKE_MEMBERS);
    if (method === 'GET' && /\/labels$/.test(pathname)) return json(200, FAKE_LABELS);
    if (method === 'POST' && /\/merge_requests$/.test(pathname)) {
      const body = JSON.parse(init.body);
      console.log(`  [fake-gitlab] POST ${pathname} ${JSON.stringify({ ...body, description: `(${body.description.length} chars)` })}`);
      return json(201, { iid: 1, web_url: `https://gitlab.example.com/group/project/-/merge_requests/1?source=${body.source_branch}` });
    }
    if (method === 'GET' && /\/merge_requests$/.test(pathname)) return json(200, []);
    // RCP_FAKE_MR_CONFLICT=1: GitLab reports every MR as conflicting with its target
    if (method === 'GET' && /\/merge_requests\/\d+$/.test(pathname)) {
      const conflict = process.env.RCP_FAKE_MR_CONFLICT === '1';
      return json(200, { iid: 1, has_conflicts: conflict, detailed_merge_status: conflict ? 'conflict' : 'mergeable', merge_status: conflict ? 'cannot_be_merged' : 'can_be_merged' });
    }
    return json(404, { message: `fake gitlab: unsupported ${method} ${pathname}` });
  };
}

const FAKE_AI_BASE = 'http://fake-ai.test/v1';

function installFakeAi(file) {
  const fs = require('fs');
  const realFetch = globalThis.fetch;
  const responses = JSON.parse(fs.readFileSync(file, 'utf8'));
  let next = 0;

  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    const json = (status, body) => new globalThis.Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

    if (target === 'https://models.dev/api.json') {
      return json(200, { fakeai: { id: 'fakeai', name: 'Fake AI', env: '', api: FAKE_AI_BASE, models: { 'fake-model': { id: 'fake-model', tool_call: true } } } });
    }
    if (target === `${FAKE_AI_BASE}/chat/completions`) {
      fs.appendFileSync(`${file}.requests`, `${init.body}\n`);
      if (next >= responses.length) {
        return json(500, { error: 'fake-ai: no more canned responses' });
      }
      // A canned response is the text of the answer, or { tool_calls: [{ name, arguments }] } for native tool calling
      const canned = responses[next++];
      if (canned && typeof canned === 'object' && Array.isArray(canned.tool_calls)) {
        const message = { content: null, tool_calls: canned.tool_calls.map((call, index) => ({ id: `call_${next}_${index}`, type: 'function', function: { name: call.name, arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments || {}) } })) };
        return json(200, { choices: [{ message, finish_reason: 'tool_calls' }] });
      }
      return json(200, { choices: [{ message: { content: canned }, finish_reason: 'stop' }] });
    }
    return realFetch(url, init);
  };
}

function choiceValue(choice) {
  return typeof choice === 'string' ? choice : choice.value;
}

function setup(argv, { confirmDefault }) {
  const options = parseArgs(argv);
  const toolDir = options.toolDir;

  // simple-git captures the cwd when its modules load, so chdir before requiring the tool
  process.chdir(options.workDir);

  // Keep the sandbox's config inside the sandbox, never in the real ~/.release-cherry-pick
  process.env.RELEASE_CHERRY_PICK_CONFIG_DIR = path.join(path.dirname(options.workDir), 'config');

  if (options.fakeGitlab) {
    installFakeGitlab();
  }
  if (options.fakeAi) {
    installFakeAi(options.fakeAi);
  }

  // Resolved through the tool dir so --tool works for an installed copy too, where inquirer is
  // hoisted next to the package instead of living inside it.
  const inquirer = require(require.resolve('inquirer', { paths: [toolDir] }));
  inquirer.prompt = async (questions, previous = {}) => {
    const answers = { ...previous };
    for (const q of [].concat(questions)) {
      if (typeof q.when === 'function' && !q.when(answers)) continue;

      // Searchable prompts (autocomplete / checkbox-plus) provide their choices through source()
      const choices = typeof q.source === 'function' ? await q.source(answers, '') : q.choices;

      let value;
      if (q.name in options.answers) value = options.answers[q.name];
      else if (q.type === 'list' || q.type === 'autocomplete') {
        const values = choices.map(choiceValue);
        value = q.default !== undefined && values.includes(q.default) ? q.default : values[0];
      } else if (q.type === 'checkbox' || q.type === 'checkbox-plus') {
        const checked = choices.filter(c => c.checked);
        value = (checked.length > 0 ? checked : choices).map(choiceValue);
      } else if (q.type === 'confirm') value = confirmDefault === 'default' ? q.default : confirmDefault;
      else value = q.default;

      console.log(`  [auto-answer] ${q.message} -> ${JSON.stringify(value)}`);
      answers[q.name] = value;
    }
    return answers;
  };
  // src/utils/prompts.js registers custom prompt types (autocomplete, checkbox-plus); since every
  // prompt is answered above, registering is a no-op here.
  inquirer.registerPrompt = () => {};
  inquirer.prompt.registerPrompt = () => {};

  return { ...options, require: (relative) => require(path.join(toolDir, relative)) };
}

module.exports = { setup, FAKE_MEMBERS };
