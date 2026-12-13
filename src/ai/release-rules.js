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
  'GitFlow: whatever is on staging went through develop, so the task branch (which merged develop) is the reference. When both sides change the same lines and contradict, the task\'s version prevails; keep what only staging has and the task did not touch (hotfixes, newer unrelated work); when both are valid, combine them; environment config (URLs, keys, flags) stays as on staging; if unsure, ask the author instead of guessing.',
  'The migrations and seeders the task\'s code needs belong to the task\'s release: bring them as the branch has them, never rewrite them or the queries to fit staging\'s schema; a later fix to them ships with its own release.',
  'In shared files carry only the task\'s own hunks; other tasks\' constructor parameters, bindings and permissions leak otherwise.',
  'Never discard behaviour that exists only in OURS (extra redirects, permission checks, imports) because the commit deleted something it never saw: return needs_human.',
  'Sort inputs before comm or join, and do not use loose regexes (role also matches Controller).',
  'Never claim something was delivered or applied without checking the real state.',
  'Ask before a force-push, before retargeting MRs, or before anything that was not requested.',
  'Dependencies first, never a dead end: when the release\'s files reference code it does not carry, investigate before answering that something is missing. First look for a release branch or open MR on origin that already carries it (git ls-tree on origin/release/* for the missing paths) and stack this release on it: its MR targets that branch and lists it under "Depends on". If none does, find the branch that introduces the code (git log --diff-filter=A on the missing paths, then the branches that contain that commit) and propose releasing it first, stacked, so each MR carries only its own work and the conflicts of the others disappear.',
  'When a conflict region is contested, check what develop holds (release-cherry-pick arbiter -b <branch>, compared by content): if develop has what both sides added, its text is the resolution; if it lacks one side, return needs_human with what you found.'
];

module.exports = { RELEASE_RULES };
