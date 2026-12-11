# AGENTS.md

Guidance for any agent working on `release-cherry-pick`, or running a release with it. See `CLAUDE.md` for the architecture and how to build, test and sandbox it.

## Release rules (lessons from real releases)

A real release of a task was incomplete: it used the commits tagged with the task ID plus a file set, and the team's own release branch (one squashed commit) was the right one. Only 17 of ~107 commits touching the task's files carried the ID; 22 carried other IDs (12 already on the base under other SHAs) and 68 had none; files the task needed (an `@include`d Blade partial, SCSS, a test helper) never conflicted, so nothing noticed them missing. These rules come from that:

- A tag is a hint, not completeness: a commit belongs to the task if its message carries the task ID or the task's code depends on it. Build the closure by file history; the commit that added a referenced file belongs to the task.
- Look for an existing release branch or MR of the task before building one: the team's branch may be the right base.
- Green tests do not prove completeness: compare the release with the source tip (parity) and check that the views, classes and config files the included files reference exist.
- staging is not develop: compare the database schema and adapt the queries to the columns the base has, instead of copying develop's.
- In shared files carry only the task's own hunks; other tasks' constructor parameters, bindings and permissions leak otherwise.
- Never discard behaviour that exists only in OURS (extra redirects, permission checks, imports) because the commit deleted something it never saw: return needs_human.
- Sort inputs before comm or join, and do not use loose regexes (role also matches Controller).
- Never claim something was delivered or applied without checking the real state.
- Ask before a force-push, before retargeting MRs, or before anything that was not requested.

(The same list is in `src/ai/release-rules.js`, in the "RELEASE RULES" block of the conflict prompt and in `CLAUDE.md`; `test/release-rules.test.js` keeps them identical.)

## Working on the tool

- Conventional commits, English for code, comments and UI text, no AI attribution. Never push without being asked.
- Tests use `node:test` and temporary git repos outside the worktree; never run anything against a real GitLab or repository: use the sandbox (`npm run sandbox:create`).
- `BASE_PROMPT` in `src/ai/conflict-prompt.js` is the validated conflict prompt, verbatim: never reword it, add exact `INSERTIONS` with a test.
