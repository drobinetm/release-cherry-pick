# Tasks that depend on unreleased work

## When a task depends on unreleased work

The tool picks the commits whose title starts with `[TASK-ID]`, so a task that builds on *other* work that isn't on `staging` yet — another task's commits, or untagged ones — conflicts even though nothing really clashes. When a cherry-pick conflicts, the files in conflict are looked up in the source branch: any other commit that touches them, isn't on `staging` and isn't already part of the release is grouped by task (title tag `[XX-123]`, or a task ID with a branch mentioned in the message) or put in an **untagged** bucket; a conflicting file that doesn't exist on `staging` at all is reported too. If nothing like that is found, it's a plain `CONFLICT`, exactly as before.

Otherwise you get one question, and **nothing is released without a yes**:

```
PB-T1481 depends on: PB-T1480 (3 commits), plus 4 untagged commits (listed above). Analyze/release the dependencies first?
```

- **No** (or `--no-dependencies`): the task is skipped and reported as `BLOCKED (depends on …)`; nothing is pushed.
- **Yes** (or `--with-dependencies`, which never prompts): each dependency goes through the normal flow (release branch, cherry-pick, push, MR) *first*, in order, recursively — a dependency may have its own — with cycle detection (a cycle ends with every task of it `BLOCKED` and a message naming it) and a maximum depth (`--max-dependency-depth <n>` or `release.dependencyMaxDepth`, default 3). Untagged commits are **never** included automatically: you pick them in a list (none by default) because they may be someone else's unreleased work; with `--with-dependencies` none are included, and the summary says so (use `--commits` for the ones you need). The ones you pick travel in the release of the dependency they follow in history, or in the task's own release when there is no dependency task.
- **Stacking**: the task's release branch is created from its dependency's release branch (not from `staging`), and its MR targets that branch and lists the dependency MR link under *Depends on*. With `release.mrRemoveSourceBranch` on, GitLab retargets it to `staging` once the dependency's MR is merged. If a dependency conflicts or is blocked, the chain stops and no MR is created for its dependents. Remote branches are never deleted or force-pushed; only the local conflicted attempt is discarded before the retry.

The summary shows `PROCEDE` / `CONFLICT` / `BLOCKED` per task, the dependency chain (`Stacked on` / `Blocked by`) with MR links, and — for tasks with several source branches — the prompt defaults to the branch that contains all the tagged commits of the others. Tagged **merge** commits, which can't be cherry-picked, are listed in the summary too.

## A release that already carries what the task needs

A task whose files reference code that is neither on staging nor in its own commits is never just stopped when the answer exists elsewhere. The tool first looks for a **release branch that already carries it** — one of this run, or on origin (the 40 most recent `release/*` branches, by the files that are missing) — and stacks the release on it: the release branch is created from it, its MR targets it and lists it under "Depends on". This happens before the branch exists for the file-ownership strategy, and after the series (when the missing-reference check finds it) for the commit-by-commit one, which restarts the release on that base. If no release carries it, the branch that introduces the code is released first when it is part of the run; otherwise the task is `BLOCKED` and the reason names where the code lives, so it can be released first. `--no-dependencies` keeps the old behaviour (BLOCKED). To choose the base yourself: `release-cherry-pick release -b <branch> --base release/PB-123-x` (the branch must be on origin).

## Order between tasks that depend on each other

**The base goes first, and the dependent task is stacked on it.** When a task needs code that only another unreleased task adds (a class, a component or view, a config file, a column created by a migration), the tool releases that base task first (even if it comes later in the list) and builds the dependent release **on top of the base's release branch**; its MR targets the base's MR, not staging. Passing `PB-T1424,PB-T1468` or `PB-T1468,PB-T1424` gives the same result (a test pins both orders).

If the base is not part of the run, the dependent task stops as **BLOCKED** before creating anything and says what to release first, unless the base is already on staging. A task is only as complete as its prerequisites: a tag is a hint, not completeness. See `prerequisites` in the plan and `docs/host-mode.md`.

[← Back to the documentation index](README.md)
