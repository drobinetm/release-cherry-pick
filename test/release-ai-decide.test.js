'use strict';

// End-to-end: "resolve it yourself" — a person delegates what the model refused to decide (needs_human). Fixtures
// have the shapes of the real PB-T1480 cases: Roles.php (a constant), CreateTransactionAfterEmail (an SLA block)
// and the sidebar (a menu entry). Mock provider, temp repos.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFixture, runRelease } = require('./helpers/git-fixture');
const answers = require('./helpers/model-answers');
const { buildAiDecidedSection, hasDecided, AI_DECIDED_LABEL } = require('../src/report/ai-report');
const { DELEGATED_DECISION, renderDecisivePrompt } = require('../src/ai/conflict-prompt');

const ROLES = 'app/Constants/Roles.php';
const LISTENER = 'app/Listeners/CreateTransactionAfterEmail.php';
const SIDEBAR = 'resources/views/layouts/sidebar-activity.blade.php';

const roles = (...consts) => `<?php\nclass Roles\n{\n    const ADMIN = 'admin';\n${consts.map(line => `    ${line}\n`).join('')}}\n`;
const listener = (...lines) => `<?php\nclass CreateTransactionAfterEmail\n{\n    public function handle($event)\n    {\n        $this->store($event);\n${lines.map(line => `        ${line}\n`).join('')}    }\n}\n`;
const sidebar = (...links) => `<div class="menu">\n    <a href="{{ route('activity_dashboard') }}">Produccion</a>\n${links.map(line => `    ${line}\n`).join('')}</div>\n`;

const EXEC = "const EXECUTIVE_ACCOUNT = 'executive_account';";
const SLA = 'SlaEvaluator::recompute($event->transaction);';
const MENU = "<a href=\"{{ route('kpi-dashboard.show', ['dashboardId' => 'production']) }}\">KPIs Operativos</a>";

// The files evolved through an untagged commit, so the task's hunks (which build on it) do not apply to the
// branch point; staging moved on its own too
function fixture() {
  const fx = createFixture();
  fx.git('checkout', '-q', 'staging');
  fx.commit('base', { [ROLES]: roles(), [LISTENER]: listener(), [SIDEBAR]: sidebar() });
  fx.git('push', '-q', 'origin', 'staging');
  fx.branch('feature/PB-1-x');
  fx.commit('intermediate work (untagged)', { [ROLES]: roles("const MANAGER = 'manager';"), [LISTENER]: listener('$this->notify($event);'), [SIDEBAR]: sidebar("<a href=\"{{ route('claims') }}\">Claims</a>") });
  fx.commit('[PB-1] kpi dashboard wiring', {
    [ROLES]: roles("const MANAGER = 'manager';", EXEC),
    [LISTENER]: listener('$this->notify($event);', SLA),
    [SIDEBAR]: sidebar("<a href=\"{{ route('claims') }}\">Claims</a>", MENU)
  });
  fx.push('feature/PB-1-x');
  fx.git('checkout', '-q', 'staging');
  fx.commit('staging moves on', { [ROLES]: roles("const SUPERVISOR = 'supervisor';"), [LISTENER]: listener('$this->log($event);'), [SIDEBAR]: sidebar("<a href=\"{{ route('reports') }}\">Reports</a>") });
  fx.git('push', '-q', 'origin', 'staging');
  return fx;
}

// what a model that does the job returns for each file: OURS plus what the task needs
const decided = {
  [ROLES]: roles("const SUPERVISOR = 'supervisor';", EXEC),
  [LISTENER]: listener('$this->log($event);', SLA),
  [SIDEBAR]: sidebar("<a href=\"{{ route('reports') }}\">Reports</a>", MENU)
};
const decisive = (file, extra = {}) => answers.resolved(file, decided[file], { confidence: 'medium', assumptions: [{ what: `ported the intent of the hunk into ${file}`, why: 'the hunk built on an intermediate commit', risk: 'low' }], verify: [`open ${file} and check the new line`], ...extra });
const refuse = (file) => answers.needsHuman(file, [`Where does the task's change go in ${file}?`]);
const run = (fx, responses, args = [], given = {}, config = {}) => runRelease(fx, ['-b', 'PB-1', '--ai-resolve', ...args], given, { files: true, ai: { responses, config } });
const accept = { acceptOwnership: true };
const localReleases = (fx) => fx.localBranches().filter(name => name.startsWith('release/'));
const show = (fx, file) => fx.git('show', `release/PB-1-x:${file}`);

test('--ai-decide: needs_human is delegated, the decisive prompt carries the principles, the raw diffs and the tip, and the result has the constant, the SLA block and the menu entry', () => {
  const fx = fixture();
  try {
    const { code, out, aiRequests } = run(fx, [refuse(ROLES), refuse(LISTENER), refuse(SIDEBAR), decisive(ROLES), decisive(LISTENER), decisive(SIDEBAR)], ['--ai-decide', '--accept-ai-decisions'], accept);
    assert.equal(code, 0, out);
    assert.equal(aiRequests.length, 6);

    const first = aiRequests[0].messages[0].content;
    assert.doesNotMatch(first, /DELEGATED_DECISION/, 'the first pass is the normal prompt');
    const second = aiRequests[3].messages[0].content;
    assert.match(second, /## DELEGATED_DECISION/);
    assert.match(second, /Intent over literal hunks/);
    assert.match(second, /OURS is the base's truth/);
    assert.match(second, /"assumptions"/);
    assert.match(second, /# commit [0-9a-f]{9} \[PB-1\] kpi dashboard wiring/, 'the RAW diffs of the providing commit');
    assert.match(second, /const MANAGER = 'manager';/, 'the source TIP version (THEIRS)');
    assert.match(second, /SHARED_FILES/);

    assert.match(show(fx, ROLES), /EXECUTIVE_ACCOUNT/);
    assert.match(show(fx, ROLES), /SUPERVISOR/, 'OURS-only behaviour is kept');
    assert.match(show(fx, LISTENER), /SlaEvaluator::recompute/);
    assert.match(show(fx, SIDEBAR), /KPIs Operativos/);
    assert.match(out, /RESOLVED-BY-AI \(decided\)/);
    assert.match(out, /AI decided/);
    assert.match(out, /assumption: ported the intent/);
    assert.match(out, /verify: open /);
  } finally {
    fx.cleanup();
  }
});

test('a decisive answer that leaves out a promised hunk is refused, retried once with the reason, and then the file is pending', () => {
  const fx = fixture();
  try {
    const lazyRoles = answers.resolved(ROLES, roles("const SUPERVISOR = 'supervisor';"), { confidence: 'medium' });
    const { code, out, aiRequests } = run(fx, [refuse(ROLES), refuse(LISTENER), refuse(SIDEBAR), lazyRoles, lazyRoles, decisive(LISTENER), decisive(SIDEBAR)], ['--ai-decide', '--accept-ai-decisions', '--keep-on-conflict'], accept);
    assert.equal(code, 0, out);
    assert.equal(aiRequests.length, 7, 'one retry for the file that dropped the hunk, none more');
    assert.match(aiRequests[4].messages[0].content, /YOUR PREVIOUS ANSWER WAS REJECTED: promised hunk [0-9a-f]{9} app\/Constants\/Roles\.php not present in the result: .*EXECUTIVE_ACCOUNT/);
    assert.match(out, /needs a person: app\/Constants\/Roles\.php/);
    assert.match(out, /resolved by the AI: .*CreateTransactionAfterEmail\.php/);
    assert.deepEqual(localReleases(fx), ['release/PB-1-x'], 'the branch with the resolved files is kept');
    assert.doesNotMatch(show(fx, ROLES), /EXECUTIVE_ACCOUNT/, 'never silently accepted: the pending file is as on the base');
    assert.match(show(fx, LISTENER), /SlaEvaluator/);
  } finally {
    fx.cleanup();
  }
});

test('option 2: the person answers the questions and the answer reaches the prompt as HUMAN_ANSWER', () => {
  const fx = fixture();
  try {
    const given = { ...accept, aiDecisionAll: 'answer', [`humanAnswer:${ROLES}`]: 'Add EXECUTIVE_ACCOUNT right after ADMIN', [`humanAnswer:${LISTENER}`]: 'Recompute the SLA after notify', [`humanAnswer:${SIDEBAR}`]: 'Menu entry below Produccion' };
    const high = (file) => answers.resolved(file, decided[file]);
    const { code, out, aiRequests } = run(fx, [refuse(ROLES), refuse(LISTENER), refuse(SIDEBAR), high(ROLES), high(LISTENER), high(SIDEBAR)], [], given);
    assert.equal(code, 0, out);
    assert.match(aiRequests[3].messages[0].content, /## HUMAN_ANSWER[\s\S]*Add EXECUTIVE_ACCOUNT right after ADMIN/);
    assert.doesNotMatch(aiRequests[3].messages[0].content, /## DELEGATED_DECISION/, 'answering is not delegating');
    assert.match(show(fx, ROLES), /EXECUTIVE_ACCOUNT/);
  } finally {
    fx.cleanup();
  }
});

test('option 3: the file is left in its base state, listed as pending, and the branch with the others is kept', () => {
  const fx = fixture();
  try {
    const goodRoles = answers.resolved(ROLES, decided[ROLES]);
    const { code, out, aiRequests } = run(fx, [goodRoles, refuse(LISTENER), refuse(SIDEBAR)], ['--keep-on-conflict'], { ...accept, aiDecisionAll: 'leave' });
    assert.equal(code, 0, out);
    assert.equal(aiRequests.length, 3, 'no decisive call');
    assert.match(out, /needs a person: .*CreateTransactionAfterEmail\.php/);
    assert.deepEqual(localReleases(fx), ['release/PB-1-x']);
    assert.match(show(fx, ROLES), /EXECUTIVE_ACCOUNT/);
    assert.doesNotMatch(show(fx, LISTENER), /SlaEvaluator/);
    assert.doesNotMatch(show(fx, SIDEBAR), /KPIs Operativos/);
  } finally {
    fx.cleanup();
  }
});

test('option 4: abort the task: nothing is kept', () => {
  const fx = fixture();
  try {
    const { code, out } = run(fx, [refuse(ROLES), refuse(LISTENER), refuse(SIDEBAR)], ['--keep-on-conflict'], { ...accept, aiDecisionAll: 'abort' });
    assert.equal(code, 0, out);
    assert.match(out, /aborted by the user/);
    assert.deepEqual(localReleases(fx), []);
  } finally {
    fx.cleanup();
  }
});

test('--no-ai-decide: needs_human stays pending without asking and without a decisive call', () => {
  const fx = fixture();
  try {
    const { code, out, aiRequests } = run(fx, [refuse(ROLES), refuse(LISTENER), refuse(SIDEBAR)], ['--no-ai-decide'], accept);
    assert.equal(code, 0, out);
    assert.equal(aiRequests.length, 3);
    assert.doesNotMatch(out, /\[auto-answer\] .*need a decision/);
    assert.match(out, /CONFLICT \(needs human\)/);
  } finally {
    fx.cleanup();
  }
});

test('without --accept-ai-decisions the decisions are listed and confirmed once; declining leaves them pending', () => {
  const fx = fixture();
  try {
    const all = [refuse(ROLES), refuse(LISTENER), refuse(SIDEBAR), decisive(ROLES), decisive(LISTENER), decisive(SIDEBAR)];
    const asked = run(fx, all, ['--ai-decide'], { ...accept, acceptAiDecisions: false });
    assert.equal(asked.code, 0, asked.out);
    assert.match(asked.out, /Keep these 3 decision\(s\) of the AI on the release branch\?/);
    assert.deepEqual(localReleases(fx), [], 'nothing resolved is kept once the decisions are declined');
  } finally {
    fx.cleanup();
  }
});

test('ai.maxDecisiveCalls limits the delegated calls of a run', () => {
  const fx = fixture();
  try {
    const { code, out, aiRequests } = run(fx, [refuse(ROLES), refuse(LISTENER), refuse(SIDEBAR), decisive(ROLES)], ['--ai-decide', '--accept-ai-decisions', '--keep-on-conflict'], accept, { maxDecisiveCalls: 1 });
    assert.equal(code, 0, out);
    assert.equal(aiRequests.length, 4);
    assert.match(out, /the limit of 1 decisive AI calls per run was reached/);
  } finally {
    fx.cleanup();
  }
});

test('the MR and the summary say what the AI decided: Draft label, assumptions and what to verify', () => {
  const aiResolved = [{ commit: 'ownership', message: 'files of PB-1', files: [
    { path: ROLES, action: 'write', decisive: true, report: { confidence: 'medium', assumptions: [{ what: 'constant placed after ADMIN', why: 'no order in the file', risk: 'low' }], verify: ['grep EXECUTIVE_ACCOUNT'] } },
    { path: LISTENER, action: 'write', decisive: false, report: { confidence: 'high' } }
  ] }];
  assert.equal(hasDecided(aiResolved), true);
  assert.equal(AI_DECIDED_LABEL, 'ai-decided');
  const section = buildAiDecidedSection(aiResolved);
  assert.match(section, /### Decisions to review/);
  assert.match(section, /Roles\.php` \(confidence: medium\)/);
  assert.match(section, /assumption: constant placed after ADMIN — no order in the file \(risk: low\)/);
  assert.match(section, /verify: grep EXECUTIVE_ACCOUNT/);
  assert.doesNotMatch(section, /CreateTransactionAfterEmail/, 'only what the AI decided on its own');
  assert.equal(buildAiDecidedSection([{ commit: 'x', message: 'y', files: [{ path: 'a', action: 'write', report: {} }] }]), '');
});

test('the delegated prompt is the normal one plus the block, and the first pass never has it', () => {
  const values = { taskId: 'PB-1', filePath: 'a', oursContent: 'o', theirsContent: 't', conflictedContent: 'c', commitDelta: 'd' };
  const normal = renderDecisivePrompt(values, { decisive: false });
  const delegated = renderDecisivePrompt(values);
  assert.ok(delegated.startsWith(normal));
  assert.equal(delegated.slice(normal.length).trim(), DELEGATED_DECISION.trim());
  assert.match(renderDecisivePrompt(values, { decisive: false, humanAnswer: 'put it first' }), /## HUMAN_ANSWER[\s\S]*put it first/);
});
