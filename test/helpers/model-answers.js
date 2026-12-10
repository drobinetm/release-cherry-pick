'use strict';

// Canned answers of the mock AI provider, in the JSON shape the conflict prompt asks for
const base = {
  status: 'resolved',
  action: 'write',
  hunks: [{ index: 1, decision: 'both', reason: 'both sides added a different entry' }],
  kept_from_ours: 'the entry added on staging',
  carried_from_commit: 'the entry added by the commit',
  ignored_from_theirs: 'none',
  missing_symbols: [],
  questions: [],
  confidence: 'high'
};

const answer = (overrides) => JSON.stringify({ ...base, ...overrides });

module.exports = {
  resolved: (file, content, extra = {}) => answer({ file, content, ...extra }),
  needsHuman: (file, questions = ['Which behaviour should win?'], extra = {}) => answer({ status: 'needs_human', file, action: 'write', questions, confidence: 'medium', ...extra }),
  needsDependency: (file, missing = ['App\\Missing\\Thing'], extra = {}) => answer({ status: 'needs_dependency', file, action: 'write', missing_symbols: missing, ...extra }),
  raw: answer
};
