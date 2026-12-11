'use strict';

// Lessons from a real release that was incomplete (a task released from its tagged commits plus a
// file set, while the team's own branch was the right one). They live in three places that
// test/release-rules.test.js keeps in sync: here, the "RELEASE RULES" block of the conflict prompt
// (src/ai/conflict-prompt.js), and CLAUDE.md / AGENTS.md for any agent working on this tool or
// running a release with it.
const RELEASE_RULES = [
  'A tag is a hint, not completeness: a commit belongs to the task if its message carries the task ID or the task\'s code depends on it. Build the closure by file history; the commit that added a referenced file belongs to the task.',
  'Look for an existing release branch or MR of the task before building one: the team\'s branch may be the right base.',
  'Green tests do not prove completeness: compare the release with the source tip (parity) and check that the views, classes and config files the included files reference exist.',
  'staging is not develop: compare the database schema and adapt the queries to the columns the base has, instead of copying develop\'s.',
  'In shared files carry only the task\'s own hunks; other tasks\' constructor parameters, bindings and permissions leak otherwise.',
  'Never discard behaviour that exists only in OURS (extra redirects, permission checks, imports) because the commit deleted something it never saw: return needs_human.',
  'Sort inputs before comm or join, and do not use loose regexes (role also matches Controller).',
  'Never claim something was delivered or applied without checking the real state.',
  'Ask before a force-push, before retargeting MRs, or before anything that was not requested.'
];

module.exports = { RELEASE_RULES };
