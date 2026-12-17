'use strict';

const { parseModelResponse } = require('./conflict-result');

// Host mode: the AI of the tool is the agent that invoked it. The tool writes a REQUEST file for every AI decision and waits
// for a RESPONSE file. These are the JSON Schemas of both (the files under schemas/ are generated from them: see
// scripts/write-schemas.js, and test/host-schemas.test.js keeps them identical).

const REQUEST_SCHEMA_ID = 'release-cherry-pick.host-request/v1';
const PLAN_SCHEMA_ID = 'release-cherry-pick.plan/v1';
const EVENTS_SCHEMA_ID = 'release-cherry-pick.events/v1';
const RUN_SCHEMA_ID = 'release-cherry-pick.host-run/v1';
const STATE_SCHEMA_ID = 'release-cherry-pick.host-state/v1';
const RESPONSE_SCHEMA_ID = 'release-cherry-pick.host-response/v1';

const STATUSES = ['resolved', 'needs_human', 'needs_dependency'];
const CONFIDENCES = ['high', 'medium', 'low'];
const ACTIONS = ['write', 'drop', 'patch'];

const stringArray = { type: 'array', items: { type: 'string' } };

// What the agent writes to response-<n>.json: the same answer object the validated prompt asks for
const RESPONSE_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: RESPONSE_SCHEMA_ID,
  title: 'release-cherry-pick host response',
  description: 'The JSON object the validated conflict prompt asks for, written to response-<n>.json (or response-<n>.retry-<k>.json). The tool validates it, applies it and runs its deterministic checks; nothing in it is executed.',
  type: 'object',
  required: ['status', 'confidence'],
  properties: {
    status: { enum: STATUSES },
    file: { type: 'string', description: 'The path the answer is for (must equal request.file).' },
    action: { enum: ACTIONS, description: 'write: the complete file in content. patch: patches, one per conflict region of conflictedContent. drop: only for documentation/specs.' },
    content: { type: 'string', description: 'The complete resolved file (action write).' },
    patches: {
      type: 'array',
      description: 'action patch: exactly one entry per conflict region of conflictedContent, numbered 1.. in order of appearance.',
      items: {
        type: 'object',
        required: ['hunkIndex', 'replacement'],
        properties: {
          hunkIndex: { type: 'integer', minimum: 1 },
          decision: { enum: ['ours', 'theirs', 'both', 'merged', 'dropped'] },
          replacement: { type: 'string', description: 'The exact lines that replace the region, without markers; an empty string removes it.' },
          reason: { type: 'string' }
        }
      }
    },
    hunks: { type: 'array', items: { type: 'object', properties: { index: { type: 'integer' }, decision: { type: 'string' }, reason: { type: 'string' } } } },
    kept_from_ours: { type: 'string' },
    carried_from_commit: { type: 'string' },
    ignored_from_theirs: { type: 'string' },
    missing_symbols: stringArray,
    needs_commits: stringArray,
    questions: stringArray,
    confidence: { enum: CONFIDENCES },
    assumptions: { type: 'array', items: { type: 'object', properties: { what: { type: 'string' }, why: { type: 'string' }, risk: { type: 'string' } } }, description: 'Judgement calls (required in decisive mode).' },
    verify: { ...stringArray, description: 'What a reviewer must verify.' },
    evidence: { type: 'array', items: { type: 'object', properties: { tool: { type: 'string' }, args: {}, finding: { type: 'string' } } }, description: 'What the agent checked with its own tools before answering.' }
  }
};

// What the tool writes to request-<n>.json (and request-<n>.retry-<k>.json)
const REQUEST_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: REQUEST_SCHEMA_ID,
  title: 'release-cherry-pick host request',
  type: 'object',
  required: ['schema', 'id', 'kind', 'task', 'file', 'conflictType', 'mode', 'prompt', 'input', 'repo', 'outputSchema', 'rules', 'limits', 'responseFile'],
  properties: {
    schema: { const: REQUEST_SCHEMA_ID },
    id: { type: 'integer', minimum: 1, description: 'n of request-<n>.json.' },
    kind: { enum: ['resolve', 'decide', 'retry', 'verify'], description: 'retry: a rejected answer is being asked again (see retry). verify: a deterministic check flagged something and the agent says whether it is real (the answer is a verdict list, see verify-response.schema.json).' },
    task: { type: ['string', 'null'] },
    file: { type: 'string' },
    conflictType: { type: 'string' },
    mode: { enum: ['normal', 'decisive'], description: 'decisive: a person delegated the decision (the prompt carries DELEGATED_DECISION).' },
    prompt: { type: 'string', description: 'The EXACT prompt to follow: the HOST block, then the validated prompt (with DELEGATED_DECISION, HUMAN_ANSWER, the rejection feedback when they apply).' },
    promptBody: { type: 'string', description: 'The prompt without the HOST block.' },
    input: {
      type: 'object',
      description: 'The INPUT of the prompt as structured data.',
      properties: {
        oursContent: { type: 'string' }, theirsContent: { type: 'string' }, conflictedContent: { type: 'string' }, commitDelta: { type: 'string' },
        ownedFiles: { type: 'string' }, sharedFiles: { type: 'string' }, leftOut: { type: 'string' }, missingSymbols: { type: 'string' },
        anchorCheck: { type: 'string' }, knownSymbols: { type: 'string' }, followingCommits: { type: 'string' }, taskClosure: { type: 'string' },
        commitsAlreadyOnBase: { type: 'string' }, investigation: { type: 'string' }, arbiter: { type: 'string' }, orphanHunks: { type: 'object' },
        findings: { type: 'array', description: 'Only for kind verify: what the deterministic check flagged ({ id, kind, file, detail, excerpt }).', items: { type: 'object' } }
      }
    },
    repo: {
      type: 'object',
      required: ['worktree', 'releaseBranch', 'baseRef', 'sourceRef', 'sourceTip'],
      properties: {
        worktree: { type: 'string', description: 'The working tree of the release. Do NOT edit it.' },
        releaseBranch: { type: ['string', 'null'] }, baseRef: { type: ['string', 'null'] }, sourceRef: { type: ['string', 'null'] }, sourceTip: { type: ['string', 'null'] }
      }
    },
    outputSchema: { type: 'object', description: 'The JSON Schema of the answer (schemas/response.schema.json).' },
    rules: { type: 'string' },
    limits: { type: 'object', properties: { maxFileBytes: { type: 'integer' }, answerMode: { enum: ['file', 'patch'] }, waitSeconds: { type: 'integer' }, retriesLeft: { type: 'integer' } } },
    responseFile: { type: 'string', description: 'The absolute path to write the answer to.' },
    retry: { type: 'object', description: 'Only on kind retry.', properties: { k: { type: 'integer' }, of: { type: 'integer' }, error: { type: 'string' } } }
  }
};

const questionSchema = {
  type: 'object',
  required: ['key', 'name', 'type', 'message', 'default'],
  properties: {
    key: { type: 'string', description: 'The key to use in the answers file (name, or name@TASK when it is per task).' },
    name: { type: 'string' }, task: { type: ['string', 'null'] }, type: { enum: ['confirm', 'list', 'rawlist', 'checkbox', 'checkbox-plus', 'autocomplete', 'input', 'password'] },
    message: { type: 'string' }, default: {}, choices: { type: 'array', items: { type: 'object', properties: { value: {}, label: { type: 'string' } } } }
  }
};

// What --plan prints (and the payload of the plan event): everything known without creating anything
const PLAN_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: PLAN_SCHEMA_ID,
  title: 'release-cherry-pick plan',
  type: 'object',
  required: ['schema', 'generatedAt', 'strategy', 'ai', 'tasks', 'questions', 'answersTemplate'],
  properties: {
    schema: { const: PLAN_SCHEMA_ID },
    generatedAt: { type: 'string' },
    strategy: { enum: ['files', 'commits'] },
    ai: { type: 'object', required: ['mode'], properties: { mode: { enum: ['host', 'provider', 'none'] } } },
    baseChecks: { type: 'array', description: 'release.baseChecks run once on the clean base: [{ name, command, status: passed | failed | not-run, detail }]. failed = it already fails on the base, before any change.', items: { type: 'object' } },
    tasks: {
      type: 'array',
      items: {
        type: 'object',
        required: ['task', 'status', 'commits', 'expectedConflicts', 'checks'],
        properties: {
          task: { type: 'string' }, sourceBranch: { type: 'string' }, sourceRef: { type: 'string' }, releaseBranch: { type: 'string' }, baseBranch: { type: 'string' },
          status: { enum: ['ready', 'blocked-dependency', 'no-branch', 'no-commits', 'skipped'] }, reason: { type: ['string', 'null'] },
          existingRelease: { type: ['object', 'null'] },
          commits: { type: 'array', items: { type: 'object', properties: { hash: { type: 'string' }, subject: { type: 'string' } } } },
          strategy: { enum: ['files', 'commits'] },
          prerequisites: { type: ['object', 'null'], description: 'Code the task\'s hunks need that only other commits add: needs (kind, name, file, expected, introducedBy, taskId), tasks, untagged, branches (the closest foundations first), closest, releases (a release that already carries it), dependencies ([{ branch, task, inStaging, mergedInDevelopOnly, mr: { iid, state, url, targetBranch } | null, mrChecked, existingRelease, missingSymbols }]), proposal (steps: release the dependency first, then the task stacked on it with --base) and a human summary. The task is then "blocked-dependency". When present the real run stops (prompt prerequisites, default stop) unless told otherwise.' },
          ownership: { type: ['object', 'null'], description: 'Strategy files: owned (file, reason), shared (file, hunks, commits), addAdd, leftOut (total, byReason), unresolved, warnings.' },
          closure: { type: ['object', 'null'], description: 'Strategy commits: selected, byReason, alreadyOnBase, hubs.' },
          warnings: { type: 'array', items: { type: 'string' }, description: 'Things to know before releasing: a commit-msg hook that asks for a "No-tests:" line, hook environment set with --commit-env, other tasks whose commits the branch carries.' },
          commitContext: { type: 'object', description: 'trailers and env the task\'s commits will carry (--commit-trailer, --commit-env).' },
          timeline: { type: 'object', description: 'order: [{ task, commits, first, last }] of the tagged commits of the source branch not on the base, entangled: [{ task, before, between, after, mustReleaseFirst }], untagged.' },
          expectedConflicts: { type: 'array', items: { type: 'object', properties: { file: { type: 'string' }, kind: { type: 'string' }, why: { type: 'string' } } } },
          checks: { type: 'object', description: 'parity and schema are evaluated after the release branch exists ("after-apply").' }
        }
      }
    },
    questions: { type: 'array', items: questionSchema },
    answersTemplate: { type: 'object', description: 'Every question with its default: edit it and pass it back with --answers.' }
  }
};

// One line of --json output (NDJSON)
const EVENT_NAMES = ['plan', 'request', 'resolved', 'needs_decision', 'check_failed', 'finding', 'summary', 'error'];
const EVENTS_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: EVENTS_SCHEMA_ID,
  title: 'release-cherry-pick events (NDJSON)',
  description: 'With --json, stdout carries one JSON object per line; everything for people goes to stderr.',
  type: 'object',
  required: ['event', 'ts'],
  properties: { event: { enum: EVENT_NAMES }, ts: { type: 'string' } },
  oneOf: [
    { properties: { event: { const: 'plan' }, plan: { $ref: PLAN_SCHEMA_ID } }, required: ['plan'], description: 'The plan (--plan).' },
    { properties: { event: { const: 'request' }, request: { type: 'integer' }, kind: { enum: ['resolve', 'decide', 'retry', 'verify'] }, file: { type: 'string' }, requestFile: { type: 'string' }, responseFile: { type: 'string' }, retry: { type: 'integer' } }, required: ['request', 'requestFile', 'responseFile'], description: 'A request for the invoking agent was written.' },
    { properties: { event: { const: 'resolved' }, request: { type: 'integer' }, file: { type: 'string' }, reused: { type: 'boolean' }, usable: { type: 'boolean' } }, required: ['file'], description: 'An answer was received (usable: it has the right shape; reused: it came from an earlier run) or a file was settled.' },
    { properties: { event: { const: 'needs_decision' }, prompt: { type: 'object' }, template: { type: 'object' } }, required: ['prompt', 'template'], description: 'A prompt has no answer: add template to the answers file and rerun. Exit code 3.' },
    { properties: { event: { const: 'check_failed' }, file: { type: 'string' }, check: { type: 'string' }, message: { type: 'string' }, request: { type: 'integer' }, retry: { type: 'integer' } }, required: ['check', 'message'], description: 'A deterministic check rejected an answer.' },
    { properties: { event: { const: 'finding' }, task: { type: 'string' }, check: { type: 'string' }, severity: { enum: ['warn', 'block'] }, status: { enum: ['real', 'dismissed'] }, confirmed: { type: 'boolean' }, file: { type: 'string' }, line: { type: 'integer' }, detail: { type: 'string' }, reason: { type: 'string' }, url: { type: 'string' } }, required: ['task', 'check', 'severity', 'status', 'detail'], description: 'A pre-push extra check flagged something (check: missing-translations, phpunit-final-methods, release-overlap or the name of a release.checks entry). status: real (kept) or dismissed (false positive, with reason); confirmed: false when nobody was asked (no AI/agent), true when the AI or agent judged it. A real finding with severity block stops the task.' },
    { properties: { event: { const: 'summary' }, results: { type: 'array' }, counts: { type: 'object' }, mergeOrder: { type: 'object', description: 'Order in which the MRs of the run have to be merged: { verified (checked against GitLab), markdown, file (where it was written, or null), chains, independents }.' } }, required: ['results', 'counts'], description: 'The end of the run.' },
    { properties: { event: { const: 'error' }, code: { type: 'string' }, message: { type: 'string' }, exitCode: { type: 'integer' } }, required: ['message'], description: 'The run stopped with an error.' }
  ]
};

// run.json: how a host run was started (what --resume reads)
const RUN_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: RUN_SCHEMA_ID,
  title: 'release-cherry-pick host run',
  description: 'Written to <run dir>/run.json when a host run starts. --resume <runId> starts the same release again from it; the requests already answered are reused.',
  type: 'object',
  required: ['schema', 'runId', 'runDir', 'cwd', 'createdAt', 'options', 'resumes'],
  properties: {
    schema: { const: RUN_SCHEMA_ID }, runId: { type: 'string' }, runDir: { type: 'string' }, cwd: { type: ['string', 'null'], description: 'The repository the run was started in.' },
    createdAt: { type: 'string' }, options: { type: 'object', description: 'The options of the run (answers points to a copy in the run directory).' }, resumes: { type: 'array', items: { type: 'string' } }
  }
};

// state.json: what the run was waiting for when it timed out (exit code 75)
const STATE_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: STATE_SCHEMA_ID,
  title: 'release-cherry-pick host state',
  description: 'Written to <run dir>/state.json when --host-wait expires. Answer the request (write waitingFor) and run again with --resume <runId>.',
  type: 'object',
  required: ['runId', 'runDir', 'waitingFor', 'request', 'at'],
  properties: { runId: { type: ['string', 'null'] }, runDir: { type: 'string' }, waitingFor: { type: 'string', description: 'The response file name that was missing.' }, request: { type: 'integer' }, at: { type: 'string' } }
};

// File name (under schemas/) -> schema. scripts/write-schemas.js writes them; test/host-docs.test.js keeps the files identical.
// What the agent writes to response-<n>.json for a request of kind verify: one verdict per finding
const VERIFY_RESPONSE_SCHEMA_ID = 'release-cherry-pick.verify-response/v1';
const VERIFY_RESPONSE_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: VERIFY_RESPONSE_SCHEMA_ID,
  title: 'release-cherry-pick answer to a verify request',
  description: 'A deterministic check flagged findings; for each one say whether it is real. real keeps the block, false_positive dismisses it (it stays in the summary review list with your reason).',
  type: 'object',
  required: ['verdicts'],
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'verdict', 'reason'],
        properties: {
          id: { type: 'integer', minimum: 1, description: 'The id of the finding.' },
          verdict: { enum: ['real', 'false_positive'] },
          reason: { type: 'string', description: 'Why, in one or two sentences.' },
          evidence: { type: 'array', items: { type: 'object', required: ['tool', 'finding'], properties: { tool: { type: 'string' }, args: {}, finding: { type: 'string' } } } }
        }
      }
    }
  }
};

const SCHEMA_FILES = {
  'request.schema.json': REQUEST_SCHEMA,
  'response.schema.json': RESPONSE_SCHEMA,
  'verify-response.schema.json': VERIFY_RESPONSE_SCHEMA,
  'plan.schema.json': PLAN_SCHEMA,
  'events.schema.json': EVENTS_SCHEMA,
  'run.schema.json': RUN_SCHEMA,
  'state.schema.json': STATE_SCHEMA
};

// The shape of an answer, before the acceptance rules: a message the agent can act on, or null
const VERDICTS = ['real', 'false_positive'];

// The verdict list of a verify answer: { verdicts } or { error }
function parseVerifyAnswer(text) {
  const match = String(text || '').match(/\{[\s\S]*\}/);
  let parsed;
  try {
    parsed = JSON.parse(match ? match[0] : '');
  } catch {
    return { error: 'the answer must be one JSON object: {"verdicts":[{"id":1,"verdict":"real"|"false_positive","reason":"..."}]}' };
  }
  if (!parsed || !Array.isArray(parsed.verdicts)) return { error: '"verdicts" must be a list with one entry per finding' };
  for (const item of parsed.verdicts) {
    if (!item || !Number.isInteger(item.id)) return { error: 'every verdict needs the integer "id" of its finding' };
    if (!VERDICTS.includes(item.verdict)) return { error: `"verdict" must be one of ${VERDICTS.join(', ')}` };
    if (typeof item.reason !== 'string' || item.reason.trim() === '') return { error: 'every verdict needs a "reason"' };
  }
  return { verdicts: parsed.verdicts };
}

function validateHostAnswer(text, kind = 'resolve') {
  if (kind === 'verify') return parseVerifyAnswer(text).error || null;
  const parsed = parseModelResponse(text);
  if (parsed.error) return parsed.error;
  const answer = parsed.result;
  if (answer.status !== 'resolved') return null;
  if (typeof answer.file !== 'string' || answer.file === '') return '"file" must be the path the answer is for';
  if (!ACTIONS.includes(answer.action)) return `"action" must be one of ${ACTIONS.join(', ')} when status is resolved`;
  if (answer.action === 'write' && (typeof answer.content !== 'string' || answer.content === '')) return '"content" must be the complete file when action is write';
  if (answer.action === 'patch' && (!Array.isArray(answer.patches) || answer.patches.length === 0)) return '"patches" must list one entry per conflict region when action is patch';
  return null;
}

module.exports = { RUN_SCHEMA_ID, STATE_SCHEMA_ID, SCHEMA_FILES, RUN_SCHEMA, STATE_SCHEMA, REQUEST_SCHEMA_ID, RESPONSE_SCHEMA_ID, PLAN_SCHEMA_ID, EVENTS_SCHEMA_ID, EVENT_NAMES, REQUEST_SCHEMA, RESPONSE_SCHEMA, PLAN_SCHEMA, EVENTS_SCHEMA, VERIFY_RESPONSE_SCHEMA, VERIFY_RESPONSE_SCHEMA_ID, parseVerifyAnswer, validateHostAnswer };
