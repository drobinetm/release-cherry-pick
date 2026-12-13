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

## Is somebody already releasing the task?

Before creating anything for a task the tool looks on `origin` for release branches that carry its ID — `release/*<TASK-ID>*`, any suffix, case-insensitive, the ID not being part of a longer one (your configured release prefix is used) — and, when a GitLab token is available, for **open or merged MRs** whose source branch or title names it. If it finds any it stops and asks: *stop* (default; the task is reported as `SKIPPED — Already being released: …` and nothing is created), *use `origin/<branch>` as the base* (your release is stacked on it, like a dependency; not offered for a branch with the very name this run would create) or *continue anyway*. `--ignore-existing` continues without asking. If the MR list can't be read the branches are still checked.

## Develop as arbiter (read-only)

`release-cherry-pick arbiter -b <branch> [--task <ID>] [--all-files] [--develop develop] [--json]` writes nothing. Its scope is the **task's own files** (the ownership strategy's owned and shared files, using the task ID in the branch name or `--task`), and on the branch side it uses the task's version of each file, so other tasks' hunks on the same branch do not count; a branch without a task ID, or `--all-files`, covers every file its commits touch. For those files it merges staging and the branch from their base and, for each conflict region, asks whether **develop** already holds what both sides added (compared by content, never by SHA: staging's cherry-picks have other ones; lines a side removed count too: develop must have removed them as well). Statuses: `develop-has-both` (develop's text is the resolution), `develop-has-both-with-extras` (evidence only: develop has other work in that span), `develop-consistent` (only one side changed anything meaningful and develop agrees), `develop-lacks-theirs` / `develop-lacks-ours` (a person decides), `develop-partial`, `not-in-develop`, `no-evidence`. It is a read-only report: it does not resolve conflicts inside a release, and it does not run tests.

[← Back to the documentation index](README.md)
