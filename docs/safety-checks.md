# Safety checks

What the tool verifies before it pushes anything. Back to the [README](../README.md).

## Why these checks exist

They come from a real release that was incomplete: the task was released from its `[TASK-ID]` commits plus a file set, while the team's own release branch was the right base. A tag is a hint, not completeness. The rules the tool (and its AI prompt) follow are in [`AGENTS.md`](../AGENTS.md): look for an existing release first, build the closure by file history, compare with the source tip and check that included views/classes exist, compare the base schema, carry only the task's hunks in shared files, never drop OURS-only behaviour, and never claim something was applied without checking.

## Snapshot strategy: when the commit series can't be applied

Some series fail even though the work is fine: files renamed or moved on the base, or intermediate states that never existed there (the first commit conflicts with a change that a later commit of the same series undoes). When the series fails for such a reason — a deleted/renamed/added-on-one-side file, a later commit of the series touching the same files, prerequisites that nothing provides — the tool offers, once per task, to apply the **final state** of the files the task's commits touch instead (`--snapshot` accepts without asking and tries it for any failed series, `--no-snapshot` never offers it):

1. For each file: *task state* = the file at the branch point plus the changes of **only the selected commits** that touch it, applied one after the other (3-way each), so other tasks' hunks in shared files — their constructor parameters, bindings, permissions — never come along.
2. *Result* = 3-way merge of (release version, branch-point version, task state). Clean results are written and staged.
3. Files that changed on both sides (wiring files) are merged by the AI when it is authorized (`--ai-resolve`; the same prompt and acceptance rules, with the task's closure as context) — otherwise the snapshot stops and the task is reported `CONFLICT` with the list.
4. One commit `[TASK] snapshot of the task's final state (N file(s))` is created, the pre-push checks above run, and the MR description and the summary record that the snapshot strategy was used (a *Snapshot strategy* section; Draft + `ai-resolved` if the AI merged anything).

## Checks before anything is pushed

After the series is applied and before the push, for the files the selected commits touched:

- **Tree parity**: the release branch is compared with the source branch's tip (`git diff <release> <source tip> -- <files>`). A difference must have a reason — commits deliberately left out touch the file, the AI adapted it, the base changed it since the branch was cut, or a commit from another branch was included — and those are listed in the summary. Any other difference means hunks may be missing: *"release differs from source in N files"* with the list, and you must confirm (`--accept-tree-differences` confirms without asking); not confirmed → the task is `BLOCKED` and nothing is pushed.
- **Referenced files exist**: Blade `@include`/`@extends`/`@each`/`@component`, `view()`, `config('file.key')` and project PHP classes (`use`/FQCN, by `composer.json` PSR-4) used by those files must exist on the release branch. A missing one is a **hard failure**: the commits that add it are searched in the source history (same as for a conflicting commit: listed, asked once, series restarted) and, if none does, the task is `BLOCKED`. This runs even with `--no-closure`.
- **Schema warning**: query-builder/Eloquent columns added by the release (`where('col')`, `orderBy`, `select`, …, also `Model::where`) that no migration on the release branch creates are warned about — *"uses columns not present on staging: …"* — and noted in the summary, so a person (or the AI) adapts the query. Only a warning: raw SQL and dynamic names are not analyzed, and nothing is guessed.

## Extra checks (report only, never guess)

After the checks above and still before the push, `release.builtinChecks` and `release.checks` run over **the lines the release adds** over its base. They are plain text matching and only report; with an AI or an invoking agent each finding is **confirmed or dismissed with a reason** (the same `verify` request as the reference check, `step: "extra checks"`), without one it stays a warning. A dismissed finding goes to the summary's review list. Every finding is also a `finding` event with `--json`. `--no-extra-checks` skips all of them for one run.

| Check | Flags | Default |
|---|---|---|
| `missing-translations` | Dotted keys (`messages.welcome`) used in `__()`, `trans()`, `trans_choice()`, `@lang()`, `Lang::get()` that no `lang/` or `resources/lang/` file of the release branch (staging plus what the release adds) defines: the screen would show the literal key and tests do not catch it. Plain sentences fall back to themselves and are not keys. A project without lang files reports nothing. | warn |
| `phpunit-final-methods` | A method declared in a test file (`tests/`, `*Test.php`) with the name of a final PHPUnit 10+ `TestCase` method (`status`, `name`, …): the suite would not even run. The list is `release.phpunitFinalMethods` (empty = built-in list, from PHPUnit 10's TestCase API, not verified against a live install). | warn |
| `release-overlap` | Other `origin/release/*` branches with a commit in the last `release.overlapDays` days (default 60) that change files this release also changes, with the file list per branch: whichever reaches the base second will conflict. Branches of the same task are left to the existing-release preflight. | warn |
| `mr-conflict` | After the MR is created, GitLab says it conflicts with its target (`has_conflicts` / `detailed_merge_status: conflict`, polled while GitLab is still computing). Never blocks and never touches the branch: a person brings the target into the release branch and resolves it, no force-push. | warn |
| your own (`release.checks`) | `{ "name", "pattern", "files", "severity", "message" }`: a regular expression over the added lines of the files matching the `files` globs. `severity: "block"` stops the task as `BLOCKED` when the finding is confirmed; `warn` (default) only reports. | warn |

A check that cannot run (git failure, unreadable file) never stops a release.

## Stacked on unreleased work (dependency verdict)

What the task's code references and only unreleased work adds (a class, interface, view or migration) is a dependency, with the strategy `files` and with `commits`. `release --plan` reports the task as `blocked-dependency`, never `ready`, with, per branch that carries it: whether it is on staging, whether it is merged only in develop (merged in develop is not released), and its GitLab merge request (none, opened, merged, closed; unknown without a token) — and the order to release things: the dependency first as its own release (or its open MR / existing release branch), then the task with `--base`. The real run asks the same question (`prerequisites@TASK`, default stop) before any branch is created. Between tasks the tool drops the tracked changes a failed task left staged, so the next task does not fail on a dirty index. References no unreleased commit adds (third-party classes) are not dependencies.

## Hooks, trailers and a base that already fails

- **Commit hooks.** `--commit-trailer "[TASK:]Key=value"` adds a trailer line (`No-tests: <reason>`) to every commit the tool makes for the task: cherry-picks (made with `--edit` and an editor that appends the line), and the single commits of the files and snapshot strategies. `--commit-env "[TASK:]NAME=value"` sets a variable for those commits and their hooks. Neither is silent: the plan lists them under `warnings`/`commitContext`, and the log and the summary notes say that the checks the variable skips did not run. The plan also warns when `.husky` holds a hook that asks for a `No-tests:` line and no trailer was given.
- **A base that already fails.** `release.baseChecks` (e.g. `[{ "name": "phpstan", "command": ["vendor/bin/phpstan", "analyse", "--no-progress"] }]`, no shell) are run once by `--plan` when the working tree is the clean base (same tree as `origin/<staging>`); a failure is reported as "already fails on the base" so a hook that runs it is known to reject every commit before any change. It never skips anything by itself: whether to pass a skip variable is decided per task with `--commit-env`.
- **Directory renames.** Cherry-picks run with `merge.directoryRenames=false`: when staging moved a directory (`app/Infrastructure` to `packages/.../src`), git no longer redirects a new file of the old path and reports a conflict that is not one. `release.directoryRenames: true` restores git's default.
- **A task that needs unreleased work** (`needs_dependency`) is rolled back whole: no partial branch is kept, the local branch is deleted and the tree goes back to the base. A commit that becomes empty after a resolution is skipped and listed in the summary as already on the release.
- **Entangled branches.** The plan shows the order of the tagged commits of the source branch and warns when another task's commits sit before the task's own (it cannot go out without that task) or after.
- **Local tests with another checkout's vendor** break on an optimized classmap that points at the package's paths: put the rebuild first in `release.verifyCommands` (e.g. `composer dump-autoload`).

## Merge order of the MRs

At the end of a run that opened MRs, the summary lists the order in which to merge them (in `release.mrLanguage`): one chain per dependency tree, numbered steps, the MRs that hang from the same base in one step ("in any order among themselves"), the independent ones last, ✅ for an MR to staging (or already merged) and ⭕ for a stacked one, Draft marked, and a note to retarget to staging when a base enters. It is built from GitLab (the state, Draft and target of each MR, and the MRs found by the source branch they point at, even from an earlier run or without a task), not from what the run remembers; without a token or an answer it says it is not verified. `--merge-order-file <path>`, or `<file>-resultado.md` next to `-f <file>`, writes it.

## Is somebody already releasing the task?

Before creating anything for a task the tool looks on `origin` for release branches that carry its ID — `release/*<TASK-ID>*`, any suffix, case-insensitive, the ID not being part of a longer one (your configured release prefix is used) — and, when a GitLab token is available, for **open or merged MRs** whose source branch or title names it. If it finds any it stops and asks: *stop* (default; the task is reported as `SKIPPED — Already being released: …` and nothing is created), *use `origin/<branch>` as the base* (your release is stacked on it, like a dependency; not offered for a branch with the very name this run would create) or *continue anyway*. `--ignore-existing` continues without asking. If the MR list can't be read the branches are still checked.

## Develop as arbiter (read-only)

`release-cherry-pick arbiter -b <branch> [--task <ID>] [--all-files] [--develop develop] [--json]` writes nothing. Its scope is the **task's own files** (the ownership strategy's owned and shared files, using the task ID in the branch name or `--task`), and on the branch side it uses the task's version of each file, so other tasks' hunks on the same branch do not count; a branch without a task ID, or `--all-files`, covers every file its commits touch. For those files it merges staging and the branch from their base and, for each conflict region, asks whether **develop** already holds what both sides added (compared by content, never by SHA: staging's cherry-picks have other ones; lines a side removed count too: develop must have removed them as well). Statuses: `develop-has-both` (develop's text is the resolution), `develop-has-both-with-extras` (evidence only: develop has other work in that span), `develop-consistent` (only one side changed anything meaningful and develop agrees), `develop-lacks-theirs` / `develop-lacks-ours` (a person decides), `develop-partial`, `not-in-develop`, `no-evidence`. It is a read-only report: it does not resolve conflicts inside a release, and it does not run tests.

[← Back to the documentation index](README.md)
