# Changelog

All notable changes to `release-cherry-pick` are listed here, newest first. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [semantic versioning](https://semver.org).

Add every change under **Unreleased** as you make it. `npm version` (see [RELEASING.md](RELEASING.md)) renames that section to the new version and date.

## [Unreleased]

## [1.13.0] - 2026-12-17

### Added

- `--commit-trailer "[TASK:]Key=value"` (e.g. `No-tests=<reason>`) adds a trailer line to the commits the tool makes, and `--commit-env "[TASK:]NAME=value"` sets an environment variable for those commits and their hooks, per task. Both are shown in the plan, the log and the summary, never applied silently. The plan warns when `.husky` has a `No-tests` rule and no trailer was given.
- `release.baseChecks`: commands that `--plan` runs once on the clean base; one that already fails there is reported (`baseChecks` in the plan) before any commit fails because of it.
- The plan shows, per task, the order of the tagged commits of the source branch (`timeline`) and warns (`warnings`) when it carries another task's commits before its own (it cannot go out without that task) or after.
- `release.directoryRenames` (default `false`).
- The order in which to merge the run's MRs, at the end of the summary and in the `summary` event (`mergeOrder`): chains, numbered steps, independents last, Draft and retarget notes, built from GitLab and not from memory (it says when it is not verified). `--merge-order-file <path>`, or `<file>-resultado.md` next to `-f <file>`, writes it.

### Fixed

- Cherry-picks run with `merge.directoryRenames=false`: a new file under a directory that staging moved is no longer redirected there and reported as a conflict (`UA`) that is not one.
- A task stopped by `needs_dependency` is rolled back whole (no partial branch kept, local branch deleted, tree back on the base).

## [1.12.0] - 2026-12-17

### Added

- MR options for one run: `--mr-squash` / `--no-mr-squash` and `--mr-remove-source-branch` / `--no-mr-remove-source-branch` (override `release.mrSquash` and `release.mrRemoveSourceBranch`), `--mr-title-prefix <text>` (`[PRO-79]` gives `[PRO-79][PB-T1492] title`; a Draft keeps `Draft: ` first) and `--mr-description-append <text>` / `--mr-description-append-file <path>` (text at the end of the MR description, e.g. the associated tasks).

## [1.11.0] - 2026-12-17

### Added

- Dependency verdict at plan time: a task whose code references what only unreleased work adds is `blocked-dependency` in `release --plan` (also with the strategy `commits`, where it used to be `ready` with `prerequisites: null`). `prerequisites.dependencies[]` says per branch whether it is on staging, whether it is merged in develop only, and its GitLab merge request (none, opened, merged, closed; unknown without a token); `prerequisites.proposal` gives the order: the dependency first as its own release, then the task stacked on it with `--base`. The real run with `--strategy commits` asks `prerequisites@TASK` (default stop) before creating any branch.

### Fixed

- A task that failed halfway no longer leaves staged files on staging that make the next task fail ("Your index contains uncommitted changes"): the tracked changes are dropped before each task and after an error.

## [1.10.0] - 2026-12-17

### Added

- Extra checks before the push, over the lines the release adds. They only report: with an AI or an invoking agent each finding is confirmed or dismissed with a reason (request `kind: verify`, `input.step: "extra checks"`, `input.findings[].check`), without one it stays a warning; only a confirmed finding of a `release.checks` entry with `severity: "block"` stops the task (BLOCKED). Built-in (`release.builtinChecks`, all on by default): `missing-translations` (dotted lang keys the new code uses that no `lang/` file of the release defines), `phpunit-final-methods` (test helpers named like a final PHPUnit 10+ `TestCase` method; list in `release.phpunitFinalMethods`, not verified against a live install) and `release-overlap` (files shared with other `origin/release/*` branches active in the last `release.overlapDays` days, default 60). Your own: `release.checks` `{ name, pattern, files?, severity?, message? }`. `release --no-extra-checks` skips them for a run; `config --init` asks for `builtinChecks` and `overlapDays`.
- `finding` NDJSON event (`--json`) for every extra check finding and for `mr-conflict`, and the findings as notes in the summary.
- `mr-conflict`: after an MR is created the tool asks GitLab whether it conflicts with its target and, if so, reports it with the MR URL. It never blocks and never touches the branch.
- Documentation: "Extra checks" in `docs/safety-checks.md`, the keys in `docs/configuration.md`, the event and flag in `docs/host-mode.md`; the agent skill (published in agent-toolkit, canonical) was brought up to date and is linked from the README (skills.sh).

### Fixed

- A `use` import that a commit only moves is no longer reported as a missing class.
- `config --init` could not save when the AI was off (`ai.maxConflictFiles must be a non-negative integer`): the AI limits are kept now.
- The request of `kind: verify` says which check flagged its findings (`input.step`, and `check` per finding for the extra checks).

- With `--base` (or a release of the run it is stacked on), the file-ownership strategy no longer computes the task's prerequisites only against staging: what the base already carries is not missing. Before, a task whose hunks reference components that the base release has was stacked on another release by itself, ignoring `--base`, and the plan listed those components as prerequisites and showed `origin/staging` as its base.

## [1.9.0] - 2026-12-13

### Added

- Develop as the arbiter of every conflict, configurable: `release.useArbiter` (default `false`, asked by `config --init`) and `release.arbiterBranch` (default `develop`). When it is on, the conflict handed to the AI provider or the invoking agent carries what that branch holds for each conflict region (the `ARBITER` block of the prompt, the `arbiter` field of a host request) in the commit-by-commit, ownership and snapshot strategies. `release --arbiter`, `--no-arbiter` and `--arbiter-branch <branch>` override it for a run, and the `arbiter` command takes its default branch from the config.
- A "To review" list in the summary of every release (console, `release-summary.md` and the `review` field of each `summary` result): the files and branches to look at for possible inconsistencies or errors, each with the reason. It covers files written or dropped by the AI or the agent (confidence, assumptions, what was left out, whether the arbiter confirmed it), files kept as the release has them, files that differ from the source, pending conflicts, the blocking file of a BLOCKED, commits skipped as already applied, and the branches: the release, those it is stacked on, the source and the arbiter.
- The checks the tool runs on its own (reference check and tree parity check) no longer block a release by themselves: what they flag goes first to the AI or the invoking agent as a request of `kind: verify` (schema `verify-response.schema.json`, one verdict per finding: `real` or `false_positive` with a reason). A false positive is dismissed and stays in the summary's review list; with no verdict, no AI or on any failure the finding stays real, as before.
- The agent skill uses the arbiter whenever the config enables it, and checks its answers before sending them: OURS is searched for what an answer adds (no duplicates), a syntax check runs, and the result is compared with THEIRS.

- `release.orphanToResolver` (default `false`, asked by `config --init`) and `release --orphan-to-resolver` / `--no-orphan-to-resolver`: a file whose every hunk is orphan but that references nothing missing is handed to the AI or the invoking agent instead of stopping the task with "needs a dependency" before anyone sees it (a real dependency can still be answered as `needs_dependency`; something missing still stops). The agent skill always passes the flag and says how to judge those requests.

### Fixed

- The check that the included files do not reference code missing on the release no longer reads views and components named inside Blade (`{{-- --}}`) or HTML comments, nor names ending in a dot or a dash (`<x-transactions.*>` in a staging note blocked a release as "component transactions. is missing").
- A file whose every hunk is orphan (its surrounding code changed on the release branch) is no longer reported as a missing dependency and BLOCKED when the release already has everything the commit adds: the file is kept as it is (`already_applied`), no AI call is made, and the commit is skipped if nothing is left to apply.

## [1.8.0] - 2026-12-13

### Added

- A release whose files reference code it does not carry is no longer just BLOCKED when the answer exists: the tool looks for a release branch of this run or on origin that already carries it and stacks the release on it (its MR targets it and says "Depends on"); this now also happens after the commit-by-commit series (the release restarts on that base), not only for file ownership. When nothing carries it, the BLOCKED reason says which branch introduces it, so it can be released first. `--no-dependencies` keeps the previous behaviour.
- `--base <branch>`: stack the release on an existing release branch on origin by hand.
- Two release rules in the prompt, `AGENTS.md`, `CLAUDE.md` and the skill: investigate dependencies (stack on an existing release, else release the introducing branch first) and use develop as the arbiter for contested conflict regions.

## [1.7.1] - 2026-12-13

### Fixed

- `release-cherry-pick update` passes `--config.minimum-release-age=0` to pnpm 12, which holds back versions published less than a day ago: right after a release `@latest` resolved to an older version (1.1.0) while the command had just confirmed the newer one. The update notice shows the same command.

## [1.7.0] - 2026-12-13

### Changed

- `arbiter` is limited to the task's own files (owned and shared, from the task ID in the branch name or `--task <ID>`) and uses the task's version of each file on the branch side, so other tasks' hunks on the same branch no longer count; `--all-files` (and a branch without a task ID) keeps the previous scope. Blobs are read in batch with one `git cat-file --batch` process and develop only for the files that can conflict.

## [1.6.0] - 2026-12-13

### Added

- `release-cherry-pick arbiter -b <branch>`: read-only report of which conflicts between staging and a branch develop already settles. For the files the branch touches it merges staging and the branch from their base and classifies each conflict region by whether develop holds what both sides added (`develop-has-both`, `develop-has-both-with-extras`, `develop-consistent`, `develop-lacks-theirs`, `develop-lacks-ours`, `develop-partial`, `not-in-develop`, `no-evidence`), comparing content, not SHAs. It writes nothing and does not run tests.

## [1.5.0] - 2026-12-13

### Changed

- A branch given to `-b` whose name has no task ID (e.g. `feature/reminder-morph`) is released as a whole: the tool proposes the release branch (`releaseBranchName`, answer key `releaseBranchName@<branch>`, default `release/<ID of the run>-<branch>` when the run has an ID to borrow; empty skips it), and every non-merge commit of the branch that staging lacks goes to it, tagged or not (no file ownership, no closure). The ID is optional: it is taken from the name the user gives, and without one the MR title is just the description. This replaces the `taskIdForBranch` question of 1.4.0.

## [1.4.0] - 2026-12-13

### Added

- A branch given to `-b` whose name has no task ID (e.g. `refactor/reminder-morph`) is no longer skipped: the tool asks for the task ID to release it under, proposing the IDs of the rest of the run (`taskIdForBranch`, answer key `taskIdForBranch@<branch>`; empty skips it). Its release branch is `release/<ID>-<branch name with slashes as dashes>`, e.g. `release/PB-T1468-refactor-reminder-morph`.

## [1.3.0] - 2026-12-13

### Changed

- `release-cherry-pick update` installs with pnpm (`pnpm add --global release-cherry-pick@latest`), which does not run dependencies' install scripts by default. If pnpm is missing it says so and exits with 127 instead of falling back to npm; the update notice shows the pnpm command.
- The README is now a short quick start; the long explanations moved to `docs/` (commit selection, dependencies, safety checks, AI conflicts, configuration, merge requests, agent skill, updating, development).

## [1.2.0] - 2026-12-12

### Added

- `release-cherry-pick update` runs `npm install -g release-cherry-pick@latest` (`--check` only reports whether a newer version is published).
- A one-line notice on stderr when a newer version is published. It reads a cache (`update-check.json` in the configuration directory) refreshed in the background at most once a day, and never delays a command. It stays quiet in CI, with `--json`, without a terminal, and with `RELEASE_CHERRY_PICK_NO_UPDATE_CHECK=1` (or `NO_UPDATE_NOTIFIER`).
- Release by file ownership (default): the task's owned files plus only its hunks of shared files, as one commit; `--by-commits` keeps the previous strategy.
- Prerequisite detection: a task whose hunks need a class, component, view or config that only other work adds stops before anything is created; the plan says what is missing, who introduced it and what to release first (`include`, `ignore` or stop).
- Stacked releases: a dependent task is released on top of its base's release branch (also one already on origin), taking along what the base lacks; its MR targets the base's release branch and says "Depends on".
- Host mode: the invoking agent (Claude Code, OpenCode, Codex, Cursor…) answers conflicts through request and response files, with no provider, model or API key configured; `--plan`, `--answers`, `--json`, `--resume`, `--host-dir`, `--host-wait`, `--host-agent`, `--push`, and JSON Schemas under `schemas/`.
- A generic agent skill (`skills/release-cherry-pick`) to drive the tool in host mode.
- AI conflict resolution (opt-in) with read-only investigation tools, native tool calling, a JSON protocol or prefetch, model-derived budgets, hunk-patch answers for large files, and a conflict benchmark.
- `--ai-decide` and `--accept-ai-decisions`: let the AI decide what it refused to resolve, with checks, assumptions and a review; the MR is a Draft with the `ai-resolved` label.
- Merge request text in `release.mrLanguage` (`en` by default, `es`): title, branch facts, what it resolves, scope, dependencies and what to review, never naming the model or the agent; `--title TASK=text` sets a task's title.
- `--dry-run`, `--snapshot`, `--closure-all`, `--no-closure`, `--with-dependencies`, `--max-dependency-depth`, `--ignore-existing`, `--accept-tree-differences`, `--keep-on-conflict`.
- Checks before anything is pushed: tree parity with the source branch, referenced files and the base schema; migrations are never edited (a task's own migrations come along).
- The commit closure of a task (the code its commits depend on), not only the commits tagged with its ID; stops when the task is already being released; `BLOCKED` status.
- `AGENTS.md` and `RPD.md` generated or updated at the end of a release.
- A `node:test` suite (`npm test`).

### Changed

- Three-way merges use the histogram diff, so big views conflict only where they really do.
- A big file is answered with hunk patches in host mode instead of stopping the task.
- Secrets are kept out of the configuration file unless `security.persistSecrets` allows it, and the data sent to an AI provider is disclosed and asked for.
- The Google API key is sent in the `x-goog-api-key` header instead of the query string.
- `@anthropic-ai/sdk` bumped to `^1.19.0`.

### Fixed

- A missing staging branch fails early with a clear error.
- The MR links the base MR of an earlier run, and "what it resolves" lists clean one-line subjects.
- Promised hunks are judged by net effect; unresolved imports are rejected; an included migration no longer counts as a missing column.
- Provider calls time out and the run aborts cleanly when conflict resolution fails.

## [1.1.0] - 2026-11-23

### Added

- Local-first branch lookup (`--local`, `--remote`, `git.branchSource`), extra commits by hash (`PB-123[abc1234]`, `--commits`), wizard prefixes and MR labels.

## [1.0.3], [1.0.2], [1.0.1]

- Publishing to npm from a `v*` tag with Trusted Publishing and provenance; README and packaging fixes.
