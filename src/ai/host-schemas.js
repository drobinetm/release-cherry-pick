'use strict';

const { parseModelResponse } = require('./conflict-result');

// Host mode: the AI of the tool is the agent that invoked it. The tool writes a REQUEST file for every AI decision and waits
// for a RESPONSE file. These are the JSON Schemas of both (the files under schemas/ are generated from them: see
// scripts/write-schemas.js, and test/host-schemas.test.js keeps them identical).

const REQUEST_SCHEMA_ID = 'release-cherry-pick.host-request/v1';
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
    kind: { enum: ['resolve', 'decide', 'retry'], description: 'retry: a rejected answer is being asked again (see retry).' },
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
        commitsAlreadyOnBase: { type: 'string' }, investigation: { type: 'string' }, orphanHunks: { type: 'object' }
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

// The shape of an answer, before the acceptance rules: a message the agent can act on, or null
function validateHostAnswer(text) {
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

module.exports = { REQUEST_SCHEMA_ID, RESPONSE_SCHEMA_ID, REQUEST_SCHEMA, RESPONSE_SCHEMA, validateHostAnswer };
