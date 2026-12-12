<div align="center">

# release-cherry-pick

**Automates release cherry-picking and GitLab merge-request creation from the command line.**

[![Node.js](https://img.shields.io/badge/node-%3E%3D18-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![GitLab API](https://img.shields.io/badge/GitLab-REST%20API%20%2B%20PAT-FC6D26?logo=gitlab&logoColor=white)](https://docs.gitlab.com/api/rest/)
[![AI](https://img.shields.io/badge/AI-Anthropic%20Claude-D97757)](https://docs.anthropic.com)
[![CLI](https://img.shields.io/badge/type-CLI-informational)](#)

</div>

## What it does

Shipping a release by hand — creating a release branch, cherry-picking each fix onto it, writing an MR title/description, picking a reviewer, checking the right MR checkboxes — is repetitive and error-prone, especially when releasing several unrelated tasks at once. `release-cherry-pick` is run **from inside the project being released** and automates that whole sequence for a list of tasks.

## What it solves

Given a list of task IDs (from a file, a `-b` flag, or interactive branch selection), for each one it:

1. **Creates a release branch off `staging`**, named after the original branch (prefix stripped): `feature/PB-123-list-user` → `release/PB-123-list-user`.
2. **Authenticates to GitLab** with a personal access token (`gitlab.token` in config, or the `GITLAB_TOKEN` env var), prompting for one if missing and validating it against `GET /user`.
3. **Cherry-picks only that task's own commits** onto the release branch — matched by the team's `[TASK-ID] description` commit message convention (not a naive branch diff, which breaks when a branch wasn't cut from a recent `staging`).
4. **Drafts the MR title and description with Anthropic Claude** from the picked commits, falling back to a static template if AI is disabled or fails.
5. **Lists real GitLab project members** for the reviewer prompt, pre-selecting your configured default reviewers.
6. **Creates the MR** with squash-commits and delete-source-branch checked by default, assigned to your configured default assignees and tagged with your configured default labels.
7. **Never auto-resolves problems for you**: if cherry-picking conflicts, or the release branch already exists remotely, it stops touching that branch immediately and reports it — you decide manually. Branches whose changes are already present get reported as `SKIPPED`, not silently pushed.
8. **Produces a final report** (console + `release-summary.md`) showing exactly which branches shipped, which need manual conflict resolution, which were skipped, and the MR link for each.

## Requirements

- Node.js >= 18
- A GitLab personal access token with the `api` scope (set as `gitlab.token` in config, or export `GITLAB_TOKEN`)
- Run from inside the git repository you're releasing (it needs an `origin` remote pointing at GitLab)
- (Optional) an API key for an AI provider, for AI-generated MR titles/descriptions
- The staging branch (`git.stagingBranch`, default `staging`) must exist on `origin`; `release` stops with a clear error otherwise, before touching your working tree

## Installation

```bash
npm install release-cherry-pick            # local — run it with `npx release-cherry-pick`
npm install --global release-cherry-pick   # global — `release-cherry-pick` on your PATH
```

Or with pnpm:

```bash
pnpm add release-cherry-pick               # local
pnpm add --global release-cherry-pick      # global
```

### Updating

```bash
release-cherry-pick update           # runs: npm install -g release-cherry-pick@latest
release-cherry-pick update --check   # only says whether a newer version is published
```

When a newer version is published, the tool prints one line on stderr (`Update available: release-cherry-pick 1.2.0 → 1.3.0`). The lookup is cached in `update-check.json` in the configuration directory and refreshed in the background at most once a day, so it never slows a command down. It stays quiet in CI, with `--json`, when stderr is not a terminal, and when `RELEASE_CHERRY_PICK_NO_UPDATE_CHECK=1` (or `NO_UPDATE_NOTIFIER=1`) is set. `RELEASE_CHERRY_PICK_REGISTRY` points the lookup at another npm registry. A local install is updated with `npm install release-cherry-pick@latest`; with `npx`, use `npx release-cherry-pick@latest`. What changed in each version is in [CHANGELOG.md](CHANGELOG.md).

To work on the CLI itself, clone the repository and run `npm install`, then `npm run setup` to install the git hooks.

## Usage

### Run a release

```bash
# Interactive — pick branches from the repo
node src/index.js release

# From a branch-list file
node src/index.js release --file branches.txt

# Direct — comma-separated task IDs and/or full branch names
node src/index.js release --branches PB-123,PB-124
node src/index.js release --branches feature/PB-123-list-user,hotfix/PB-124-fix-favicon

# Look up branches on origin only (ignore local branches)
node src/index.js release --remote --branches PB-123

# Also cherry-pick commits that are missing the "[PB-123]" tag: hashes in brackets after the task
node src/index.js release --branches "PB-123[3f2a9c1,8d1e004],PB-124[a1b2c3d],PB-125"

# ...or with --commits (repeatable, one per task)
node src/index.js release --branches PB-123,PB-124 --commits PB-123=3f2a9c1,8d1e004

# A task that builds on unreleased work: release that work first (--with-dependencies), or just
# report the task as BLOCKED (--no-dependencies); without either you're asked (see below)
node src/index.js release --branches PB-123 --with-dependencies --max-dependency-depth 2

# Apply the final state of the task's files when its commits can't be applied one by one
node src/index.js release --branches PB-123 --snapshot --ai-resolve

# Release even if the release branch differs from the source in files with no explanation
node src/index.js release --branches PB-123 --accept-tree-differences

# Continue even if release/*PB-123* or an MR for PB-123 already exists
node src/index.js release --branches PB-123 --ignore-existing

# Include the commits that only share hub or shared files with the task, and other tasks' commits
node src/index.js release --branches PB-123 --closure-all
node src/index.js release --branches PB-123 --by-commits   # previous strategy: commit by commit, with the commit closure
node src/index.js release --branches PB-123 --dry-run   # everything locally: nothing is pushed, no MR is created

# Only the commits that carry the task ID, without growing them into the task's closure
node src/index.js release --branches PB-123 --no-closure

# Let the configured AI try to resolve cherry-pick conflicts (sends the conflicted files' source code)
node src/index.js release --branches PB-123 --ai-resolve
```

In PowerShell, **quote comma-separated lists** (`-b "PB-123,PB-124"`): unquoted, PowerShell turns `PB-123,PB-124` into an array and the npm `.ps1` shim passes it on as `PB-123 PB-124`.

**Commits missing the task tag.** Commits are found by their `[TASK-ID] description` title. One that mentions the ID loosely (`PB-123: fix`) is detected and offered; one with no ID at all (`fix typo`) can only be added by hash: in brackets after the task in `-b` (`PB-123[<hash>,<hash>]`, a leading `+` on each hash is optional), with `--commits PB-123=<hash>[,<hash>...]`, with `[+<hash>, ...]` at the end of the task's line in the branch list file, or by typing it when a task has no tagged commits (the tool offers it). Each hash is checked before the release branch is created: unknown/ambiguous hashes and merge commits make the task `NO PROCEDE`, commits already on staging are skipped, and a commit that isn't on the task's branch needs your confirmation. Added commits are cherry-picked in branch-history order with the tagged ones and listed under the task in the summary. Hashes given for the same task in several ways are merged. They're ignored with `--list-branches`, which doesn't cherry-pick.

A bare task ID is resolved to its real branch (same as the file input); for a full branch name, the task ID is extracted from it. Branches whose name doesn't start with a task ID are skipped with a warning.

**Where branches are looked up.** By default (`git.branchSource: "local"`) the tool looks at your **local** feature/hotfix branches first and falls back to `origin` for branches you don't have locally, so a branch you haven't pushed can be released too. Commits are cherry-picked from whichever copy was chosen; the release branch is still created from `origin/staging` and pushed, and the MR is opened from it, so the source branch never needs to be on origin. If your local copy is **behind** `origin` (someone pushed commits you haven't pulled), the tool says so and asks which version to release — `origin`'s by default — instead of silently leaving those commits out. Use `--remote` (or `git.branchSource: "remote"`) to look at `origin` only, and `--local` to force local-first when the config says `remote`. `--list-branches` opens each MR straight from the source branch, so it always looks branches up on `origin` and can't be combined with `--local`.

### Why these checks exist

They come from a real release that was incomplete: the task was released from its `[TASK-ID]` commits plus a file set, while the team's own release branch was the right base. A tag is a hint, not completeness. The rules the tool (and its AI prompt) follow are in [`AGENTS.md`](AGENTS.md): look for an existing release first, build the closure by file history, compare with the source tip and check that included views/classes exist, compare the base schema, carry only the task's hunks in shared files, never drop OURS-only behaviour, and never claim something was applied without checking.

### Snapshot strategy: when the commit series can't be applied

Some series fail even though the work is fine: files renamed or moved on the base, or intermediate states that never existed there (the first commit conflicts with a change that a later commit of the same series undoes). When the series fails for such a reason — a deleted/renamed/added-on-one-side file, a later commit of the series touching the same files, prerequisites that nothing provides — the tool offers, once per task, to apply the **final state** of the files the task's commits touch instead (`--snapshot` accepts without asking and tries it for any failed series, `--no-snapshot` never offers it):

1. For each file: *task state* = the file at the branch point plus the changes of **only the selected commits** that touch it, applied one after the other (3-way each), so other tasks' hunks in shared files — their constructor parameters, bindings, permissions — never come along.
2. *Result* = 3-way merge of (release version, branch-point version, task state). Clean results are written and staged.
3. Files that changed on both sides (wiring files) are merged by the AI when it is authorized (`--ai-resolve`; the same prompt and acceptance rules, with the task's closure as context) — otherwise the snapshot stops and the task is reported `CONFLICT` with the list.
4. One commit `[TASK] snapshot of the task's final state (N file(s))` is created, the pre-push checks above run, and the MR description and the summary record that the snapshot strategy was used (a *Snapshot strategy* section; Draft + `ai-resolved` if the AI merged anything).

### Checks before anything is pushed

After the series is applied and before the push, for the files the selected commits touched:

- **Tree parity**: the release branch is compared with the source branch's tip (`git diff <release> <source tip> -- <files>`). A difference must have a reason — commits deliberately left out touch the file, the AI adapted it, the base changed it since the branch was cut, or a commit from another branch was included — and those are listed in the summary. Any other difference means hunks may be missing: *"release differs from source in N files"* with the list, and you must confirm (`--accept-tree-differences` confirms without asking); not confirmed → the task is `BLOCKED` and nothing is pushed.
- **Referenced files exist**: Blade `@include`/`@extends`/`@each`/`@component`, `view()`, `config('file.key')` and project PHP classes (`use`/FQCN, by `composer.json` PSR-4) used by those files must exist on the release branch. A missing one is a **hard failure**: the commits that add it are searched in the source history (same as for a conflicting commit: listed, asked once, series restarted) and, if none does, the task is `BLOCKED`. This runs even with `--no-closure`.
- **Schema warning**: query-builder/Eloquent columns added by the release (`where('col')`, `orderBy`, `select`, …, also `Model::where`) that no migration on the release branch creates are warned about — *"uses columns not present on staging: …"* — and noted in the summary, so a person (or the AI) adapts the query. Only a warning: raw SQL and dynamic names are not analyzed, and nothing is guessed.

### Is somebody already releasing the task?

Before creating anything for a task the tool looks on `origin` for release branches that carry its ID — `release/*<TASK-ID>*`, any suffix, case-insensitive, the ID not being part of a longer one (your configured release prefix is used) — and, when a GitLab token is available, for **open or merged MRs** whose source branch or title names it. If it finds any it stops and asks: *stop* (default; the task is reported as `SKIPPED — Already being released: …` and nothing is created), *use `origin/<branch>` as the base* (your release is stacked on it, like a dependency; not offered for a branch with the very name this run would create) or *continue anyway*. `--ignore-existing` continues without asking. If the MR list can't be read the branches are still checked.

### Commit closure: what the task's code depends on

Commits are found by their `[TASK-ID]` title, but a task's code also depends on commits that don't carry its ID (another author's engine, a Blade partial, a test helper): they never conflict, so nothing would notice them missing. Before creating the release branch the tool grows the chosen commits into the task's **closure** (`src/git/closure.js`, no AI), looking at the commits of the source branch that aren't on `staging`:

| Reason | What it is | Default |
|---|---|---|
| `tagged` / `loose` | the task ID is in the subject / elsewhere in the message | on |
| `file-closure` | untagged commits that touch **files the task owns**, and the commits that **added** the files the selected code references (Blade `@include`/`@extends`/`view()`, `config()`, project PHP classes by `composer.json` PSR-4; the file must not be on the base), repeated until nothing new appears (`release.closureMaxDepth`, default 2) | on |
| `shared` | untagged commits that only share a *hub* or a *shared* file with the task (see below) | off |
| `needed-by` | tagged for another task, but the task's code needs it (it adds a referenced file) | on |
| `other-task` | tagged for another task, not needed | off |
| `ignored` | lock-file churn, docs/specs-only, whitespace-only and scratch/debug commits, plus commits whose subject looks like `style:`/`format:`/`lint:` when nobody chose them (a *tagged* `[PB-1] format dates…` is real work and is kept): never picked | off |

**Which files recruit.** Following every file the task touches pulled in far too much on a real branch (a bulk-update commit arrived just because it and the task both edit a big controller: 189 proposed commits against about 107 that belong). So the closure only grows through files the task *owns*:

- a **hub** is a file touched by more than `release.closureHubThreshold` (default **15**) unreleased commits: the closure never grows through it — the task's own hunks in it come from the chosen commits;
- a file is **owned** when a selected commit *adds* it, or at least `release.closureOwnedPercent` (default **50**) % of the unreleased commits touching it are already selected;
- any other file the task touches is **shared** (it exists on the base and the task only edits it): it never recruits.

### File ownership (default strategy)

The unit of selection is the **file**, not the commit. For each task the tool computes, read-only, from the source tip:

- **owned files** — files the task adds on the branch (added by a commit tagged with its ID) and everything an owned file needs that the base lacks: Blade views/partials/components, config files, PSR-4 classes (nested packages included), same-namespace classes, constants, consumers of owned code, and siblings in directories that are mostly owned. A file added only by commits tagged for **another** task is never owned unless an owned file references it.
- **shared files** — files the base already has: only the task's **hunks** are taken (the hunks of its tagged commits, plus the hunks that wire an owned class, command, route or view into them: a schedule line, a binding, a menu entry, a route include). Wiring hunks of commits tagged for another task never count, and a reference found in a shared hunk never makes the referenced file owned (so another feature wired into the same provider does not leak in).
- **left out** — everything else, each with its reason (not referenced by the task / belongs to another task / documentation, lock or scratch file / not on the source tip).

You see the totals, the owned folders, the shared files with the commits that provide each hunk and what was left out, and confirm once (`--with-dependencies` takes it, `--no-dependencies` declines). The result is **one commit** on the release branch: owned files as they are on the task's version of the tip, shared files as branch point + only the task's hunks, both 3-way merged onto the release. The tool never resolves a conflict itself: anything that does not merge cleanly (an owned file that also changed on the release branch, a hunk that does not apply) goes through the same AI conflict flow as commits (`--ai-resolve` / the one-time authorization; the prompt INPUT carries OWNED_FILES, SHARED_FILES with the hunks to bring and their commits, LEFT_OUT and the release rules), or stops the task as CONFLICT (needs human). Files that the release branch and the task branch each introduced on their own (**add/add**) have no common base: they are flagged on the ownership screen and merged 2-way by the AI (or a person), keeping what only exists on the release side and carrying over only what the task's commits changed. A hunk that cannot be located is reported as `hunk not applicable` instead of being dropped or turned into a deletion. Hunks that do not apply onto the branch point are shown to the model as the raw diffs of the commits that provide them (with the branch tip version as THEIRS), and an AI answer that leaves out something a promised hunk adds is rejected once and then left to a person. All conflicting files are processed before stopping: the report lists what the AI resolved and what still needs a person, and the local release branch keeps the resolved files (`--keep-on-conflict`, default asked; `--no-keep-on-conflict` deletes it; never pushed). A class constant used by the released files that the release tree does not define blocks the task and looks for the commit that introduces it. When the model answers `needs_human` for a file the tool does not stop: it lists every such file with the reason and the questions and asks once — **resolve them yourself (the AI decides)** (default), choose file by file, **I will answer the questions** (your text goes into the prompt as `HUMAN_ANSWER`), leave them for me (kept as on the base, listed as pending), or abort the task. `--ai-decide` takes the first option for every file without asking, `--no-ai-decide` the fourth (needs `--ai-resolve`). In decisive mode the prompt is the same plus a `DELEGATED_DECISION` block (intent over literal hunks, keep what only OURS has, carry what the task's code needs, never import other tasks' code, smallest change, record `assumptions` and `verify`); medium confidence is accepted, but only if every deterministic check passes (no conflict markers, `release.verifyCommands`, line endings, the promised hunks are present, referenced constants exist); a failed check gets one retry with the reason, then the file is pending. `ai.maxDecisiveCalls` (default 15) limits these calls per run. Every decision is shown with its diff against the release branch and its assumptions and confirmed once (`--accept-ai-decisions` together with `--ai-decide`, or `--dry-run`, skips the question); the MR is a Draft labelled `ai-resolved` and `ai-decided` with an "AI decided" section, and the summary shows `RESOLVED-BY-AI (decided)`. **Data disclosure:** decisive mode sends the same source code as normal conflict resolution plus the raw diffs of the task's commits and the source tip version of the file. **Host mode** (`--ai-mode host`, or `ai.provider: "host"`): the AI of the tool is the agent that invoked it (Claude Code, OpenCode, Codex, Cursor...), not a provider with its own key. For every AI decision the tool writes `request-<n>.json` (schema `release-cherry-pick.host-request/v1`: the exact prompt with a HOST block first, the same input as structured data, `repo.*` refs, the answer's JSON Schema) in a run directory (`--host-dir`, default a new directory under the OS temp dir — never inside the repository) and waits for `response-<n>.json` (`--host-wait <seconds>`, default 900; on timeout it exits with code 75). A malformed answer gets `request-<n>.retry-<k>.json` with the error (at most 2 retries) before the file is pending for a person. Every deterministic check applies to the agent's answer exactly as to a provider's; there is no third-party disclosure or consent screen; nothing is pushed and no MR is opened without `--push`; the MR and summary say the conflicts were decided by the invoking agent (`--host-agent <name>`). Re-running with the same `--host-dir` reuses the answers already given (only in a directory the tool made — it has `run.json` — and which only you can write to), and `release --resume <runId>` starts **the same release again** from the run's `run.json` (the options and the answers file are saved in the run directory; only `--host-wait`, `--host-agent`, `--json` and `--push` can change) so the agent is only asked for what is still open — after exit code 75 or after an interruption. The release branch is not kept between the two runs: replaying the answers is safer than trusting a half-applied working tree. **Everything an agent or a skill needs is in [`docs/host-mode.md`](docs/host-mode.md)** (flags, exit codes, the request and response contracts, the checks, the prompt catalog, `--plan`, the events) and the JSON Schemas in [`schemas/`](schemas/) (`request`, `response`, `plan`, `events`, `run`, `state`; regenerate with `npm run schemas`). **Without a TTY** (an agent driving the tool): `--answers <file.json>` answers every prompt by name (`{ "acceptOwnership": true, "taskClosure@PB-1": [...] }`; a `name@TASK-ID` key wins over `name`); a prompt with no answer stops the run with **exit code 3** and says what to add (`needs_decision` event); `--yes` takes the defaults of the unanswered ones, only with `--dry-run` or `--accept-defaults`. `--plan` does all the read-only analysis — existing releases, the commits chosen, the file ownership (or the closure), the files expected to conflict — and prints a plan with the questions the real run will ask and an `answersTemplate` to edit and pass back with `--answers`, **without creating anything** (parity and schema checks need the release branch and are reported as `after-apply`). `--json` prints NDJSON events on stdout (`plan`, `request`, `resolved`, `needs_decision`, `check_failed`, `summary`, `error`) and all human output on stderr. **Model capabilities:** at the start of a run in which the AI can be used the tool prints what the model can do (`AI: provider/model: tools yes/no, context N, output M, mode: native|protocol|prefetch`). They come from `ai.capabilities` (a per-field override: `toolCalling`, `structuredOutput`, `reasoning`, `contextWindow`, `maxOutput`), else from the models.dev catalog, else conservative defaults (no tools, 32k context, 4k output). A model with no tool calling and under a 64k context, or with under 8k output, is flagged as unsuitable (also in the summary and the MR) and `ai.conflictModel` (`provider/model`, asked by `config --init`, with its key from the provider's env var or `ai.conflictApiKey`) is recommended: it is used only to resolve conflicts, the MR text keeps the main model. `--ai-mode native|protocol|prefetch` forces a mode. **Prefetch** (the mode for a model that cannot investigate by itself, and the one `--ai-mode prefetch` forces): before the single call the tool investigates for the model and adds an `INVESTIGATION` block to the prompt — for each symbol the task's hunks add that OURS lacks: the commits of the source range that add or remove it (`git log -S`) and whether a later one supersedes it (`SUPERSEDED by <commit>`), where the source tip defines it, similar names already in OURS, the owned files that use it, and the migrations that mention the tables the hunks read — bounded by the model's budget. **Tools (native and protocol modes):** the model may investigate read-only before it answers, with `read_file`, `grep`, `git_log` (optionally `-S` on a symbol), `git_show`, `file_exists`, `class_exists` (PSR-4), `schema`, `references` and, only when `release.verifyCommands` exist, `lint`. Refs are `release`, `base`, `source` or a commit of the source range — nothing else; there are no writes, no shell and no network; secret files are never read and every result is capped by the model's budget. With **tool calling** (`native`) the provider's own function calling is used (OpenAI-compatible, Anthropic, Google); otherwise, with a 64k+ context, a **JSON protocol** (`{"tool": ..., "args": ...}` or the final result; one retry on a malformed message). The loop is bounded by tool rounds and bytes; every call is logged and listed per file in the AI report, and the final answer carries `evidence` (`[{tool, args, finding}]`) shown in the review screen and the MR "AI decided" section. **Data disclosure:** the tool results (file contents, history and diffs of the task's branch) are also sent to the provider; the tool says so once per run. **Benchmark:** `node scripts/conflict-bench.js --fixtures <dir> [--config <config.json>] [--model provider/model] [--repetitions 3] [--modes prefetch,protocol,native] [--json out.json]` scores the CONFIGURED provider/model (or `--model`) against fixtures kept outside the repository, per mode and repetition, and prints the pass rate, time, estimated tokens and tool calls per mode. A fixture is a JSON file next to its prompt: `{ "prompt": "prompt-4.txt" (or "values": {...} to render the validated prompt), "file": "app/X.php", "ours": "..." (optional), "repo": "/path/to/clone", "sourceRef": "origin/feature/x" (these two enable the protocol and native modes), "expect": { "status": "resolved", "must_contain": [...], "must_not_contain": [...], "files": [...] } }`. The answer must also pass the acceptance rules to count as resolved. It sends the fixtures' prompts to the provider, so use fixtures you may send; only small synthetic examples live in `scripts/bench-fixtures/`. **Budgets:** per-call budgets are derived from the model (context window and output limit: how many bytes the prompt may carry, the largest file it may be given, tool rounds and bytes per tool result), so `ai.maxConflictFileBytes` now defaults to `0` = derived (a value > 0 is a hard cap). A file the model cannot write back whole, or any file when its output limit is under 8k tokens, is answered as a **hunk patch** (`action: "patch"`, one `replacement` per conflict region); the tool applies it and the same acceptance rules (no markers, line endings, promised hunks, imports) run on the result. `--by-commits` (or `--no-closure`, or `-l`) keeps the commit-by-commit series. `node scripts/closure-report.js --repo <dir> --source <ref> --task <ID> --by-files [--reference <ref of a finished release>] [--expect-path p,…] [--expect-exclude-path text,…]` prints the owned/shared/left-out sets and compares them with a finished release's files, read-only.

The untagged commits left out because they only share hub/shared files are the `shared` group: collapsed into a single, **off-by-default** choice in the list ("include all N shared commits — they come through hub files such as …"). The tool always prints the totals and the 10 hub files that kept commits out. `--closure-all` turns on the `shared` and `other-task` groups too. To tune the thresholds for a repository, or to see what a task's closure would be without releasing anything, `node scripts/closure-report.js --repo <dir> --source <ref> --task <ID> [--base staging] [--hub-threshold N] [--owned-percent N] [--list] [--expect-include h,… --expect-exclude h,… --expect-path p,…]` prints the counts by reason and the hub files, read-only.

Commits whose **patch is already on `staging`** under another SHA (squash, cherry-pick; `git cherry`) are listed as already on the base and not applied. When something was added you get one checkbox list grouped by reason (author, subject, files), in history order; `--with-dependencies` takes the defaults without asking, `--no-closure` (or `--no-dependencies`) keeps only the commits that carry the ID, as before. Commits given by hash are never ignored. The release summary notes the closure ("Commit closure: 12 commit(s) (5 tagged, 4 file-closure, 3 needed-by); 2 already on the base; 1 ignored").

### When a task depends on unreleased work

The tool picks the commits whose title starts with `[TASK-ID]`, so a task that builds on *other* work that isn't on `staging` yet — another task's commits, or untagged ones — conflicts even though nothing really clashes. When a cherry-pick conflicts, the files in conflict are looked up in the source branch: any other commit that touches them, isn't on `staging` and isn't already part of the release is grouped by task (title tag `[XX-123]`, or a task ID with a branch mentioned in the message) or put in an **untagged** bucket; a conflicting file that doesn't exist on `staging` at all is reported too. If nothing like that is found, it's a plain `CONFLICT`, exactly as before.

Otherwise you get one question, and **nothing is released without a yes**:

```
PB-T1481 depends on: PB-T1480 (3 commits), plus 4 untagged commits (listed above). Analyze/release the dependencies first?
```

- **No** (or `--no-dependencies`): the task is skipped and reported as `BLOCKED (depends on …)`; nothing is pushed.
- **Yes** (or `--with-dependencies`, which never prompts): each dependency goes through the normal flow (release branch, cherry-pick, push, MR) *first*, in order, recursively — a dependency may have its own — with cycle detection (a cycle ends with every task of it `BLOCKED` and a message naming it) and a maximum depth (`--max-dependency-depth <n>` or `release.dependencyMaxDepth`, default 3). Untagged commits are **never** included automatically: you pick them in a list (none by default) because they may be someone else's unreleased work; with `--with-dependencies` none are included, and the summary says so (use `--commits` for the ones you need). The ones you pick travel in the release of the dependency they follow in history, or in the task's own release when there is no dependency task.
- **Stacking**: the task's release branch is created from its dependency's release branch (not from `staging`), and its MR targets that branch and lists the dependency MR link under *Depends on*. With `release.mrRemoveSourceBranch` on, GitLab retargets it to `staging` once the dependency's MR is merged. If a dependency conflicts or is blocked, the chain stops and no MR is created for its dependents. Remote branches are never deleted or force-pushed; only the local conflicted attempt is discarded before the retry.

The summary shows `PROCEDE` / `CONFLICT` / `BLOCKED` per task, the dependency chain (`Stacked on` / `Blocked by`) with MR links, and — for tasks with several source branches — the prompt defaults to the branch that contains all the tagged commits of the others. Tagged **merge** commits, which can't be cherry-picked, are listed in the summary too.

### Resolving conflicts with AI (opt-in)

By default a conflicting cherry-pick is aborted, its local release branch deleted and the task reported as `CONFLICT`. With AI configured (`ai.enabled`, provider, model and key) the tool can try to fix it instead. The first time a conflict needs it, once per run and *after* the dependency question above, you're asked:

```
Authorize the AI to fix the conflicts found on the branches?   (default: No)
```

**This sends the SOURCE CODE of the conflicted files** (the release branch's version, the commit's version, the commit's changes, the conflicted file with its markers, the later commits touching it, the subjects of the task's commits — its closure — and of the commits already on the base, at most 60 each, and your `AGENTS.md`/`CLAUDE.md` conventions) to the AI provider, on top of what the AI notice already says; the question warns about it. **Secrets are filtered only by file name**: `.env*`, keys/certificates and `credentials`/`secrets` files are never sent, but a secret written inside an ordinary source file (a token in a config class, say) *is* sent as part of it. If that is a risk for your repository, don't use `--ai-resolve`. `--ai-resolve` answers yes without asking (and fails early if AI isn't configured), `--no-ai-resolve` answers no; answering no keeps the behaviour above exactly.

On yes the cherry-pick stays in progress and, for each unmerged file of the commit, the tool computes the input without any AI — the commit's delta, the file on the release branch, the file with markers, the commit's version, *missing symbols* (PHP classes the commit's added lines reference that exist neither on the release branch, by `composer.json` PSR-4 or a scan of the tree, nor in the commit) and *orphan hunks* (hunks whose preceding context isn't in the file on the release branch) — fills the validated prompt (`src/ai/conflict-prompt.js`) and calls the provider **once** per file (a provider error is retried once; an invalid answer never is). The answer is a JSON object, and it's applied only if **all** hold: `status` is `resolved` with `confidence` `high`; `file` is the conflicted path; the action is `write` (complete content, no conflict markers, same final newline and line endings as the release branch) or `drop` (documentation, specs and planning files only); and every `release.verifyCommands` entry passes for the file (for example `["php -l {file}"]`; no shell is used). Then the file is written and staged and, when the commit's files are all done, the cherry-pick continues.

| The AI says / something fails | Result |
|---|---|
| `resolved`, accepted | the series continues; the task ends **RESOLVED-BY-AI** |
| `needs_human`, malformed or non-JSON answer, low/medium confidence, markers in the content, a file outside the conflicted list, a failing verify command, a guardrail | cherry-pick aborted, branch deleted, **CONFLICT (needs human)** with the model's questions |
| `needs_dependency`, or every hunk of a file is orphan (no AI call is made) | the tool **searches the source branch's history** for the commits that introduce what is missing (the oldest commit that *added* the expected file — `git log --diff-filter=A` —, or that added the symbol/constant/anchor line — `-S`), pulls in their own prerequisites by the closure rules, lists them as "needed by <symbol>", asks **once per task** and restarts the series with the enlarged set. **BLOCKED** only when no commit of the branch introduces it (or you decline). Stubs are never invented |

Guardrails (`ai.maxConflictFiles` 15 per commit, `ai.maxConflictFileBytes` 50 KB per file, `ai.maxConflictCalls` 30 per run): beyond them it's `needs_human`. Lock and generated files (`composer.lock`, `package-lock.json`, `pnpm-lock.yaml`, …) are never sent nor merged by hand: the release branch's version is kept and reported; `.env`/key files are never sent; files outside the conflicted list are never touched; the model's text is data, never executed. **Nothing is pushed until the whole series is resolved.** When the AI wrote anything, the MR is created as a **Draft** (`Draft:` title) with the label `ai-resolved` and an *AI conflict resolution* section in its description (per file: hunk decisions, what was kept from the release branch, what was carried from the commit, what was ignored, confidence); the same report goes to `release-summary.md`, and the console summary lists the files the AI wrote. Renamed trees ("snapshot apply") are not handled: the series simply fails and is reported.

### AGENTS.md and RPD.md

At the end of `release` you're asked once about the two documents, looking at the current directory (each file is checked on its own; the tool's file is `RPD.md`, the *Release Process Document*):

| AGENTS.md / RPD.md | Question | Result |
|---|---|---|
| neither exists | `Generate AGENTS.md and RPD.md?` | both are created |
| both exist | `Modify AGENTS.md and RPD.md?` (default no) | both are updated with this run's data |
| only one exists | e.g. `Modify AGENTS.md and generate RPD.md?` | the missing one is created, the existing one updated |

Existing files are never overwritten. The tool only owns the part between `<!-- release-cherry-pick:start -->` and `<!-- release-cherry-pick:end -->`: it's replaced in place on every run (running twice doesn't duplicate anything) and, in a file that doesn't have the markers yet, appended at the end — everything you wrote stays as it is. If the markers are unbalanced the file is left untouched and a warning explains why.

### Configure

```bash
# Initialize/update configuration
node src/index.js config --init

# Show current configuration
node src/index.js config --show
```

### Branch list file format

```
*PB-I3217*: Al gestionar autos de una póliza y al renovar una póliza de auto, el campo Endoso no está listando los posibles valores a seleccionar.
*PB-I3218*: Error al listar "Coberturas afectadas" (Configuraciones / Reclamos / Coberturas afectadas).
*PB-I3220*: Corregir redirección del login [+3f2a9c1, +8d1e004]
```

A markdown list works too (`- PB-I3217: ...`, `1. PB-I3217: ...`), lines starting with `#` are comments, and any other line is reported as ignored instead of being dropped silently. Pass the file with `--file tasks.txt` (an agent given a file of tasks does exactly that, see below).

The tool resolves each task ID to its real branch automatically — local first, then `origin` (see above) — asking you to disambiguate if more than one branch matches. An optional `[+hash, ...]` at the end of a line adds those commits to the task's cherry-pick (see "Commits missing the task tag" above); it isn't part of the description used for the MR title.

### Configuration file

Since it can hold secrets (`gitlab.token`, `ai.apiKey`), the configuration is **never stored inside the project**. It lives in your home directory, one file per project: `~/.release-cherry-pick/<project>.json` (e.g. `C:\Users\<you>\.release-cherry-pick\gitlab.example.com_group_project.json`). The file name comes from the `origin` remote (host + project path), so it's the same whether you cloned over SSH or HTTPS and doesn't change if you move the folder; repos without a remote use the folder name plus a short hash of its path. `config --show` prints the file's location. On Linux/macOS the file is created readable by your user only. Set `RELEASE_CHERRY_PICK_CONFIG_DIR` to use another directory.

```json
{
  "git": {
    "stagingBranch": "staging",
    "branchSource": "local",
    "branchPrefix": {
      "feature": "feature/",
      "hotfix": "hotfix/",
      "release": "release/"
    }
  },
  "gitlab": {
    "host": "",
    "token": ""
  },
  "security": {
    "persistSecrets": true
  },
  "ai": {
    "enabled": true,
    "provider": "",
    "apiKey": "",
    "model": "",
    "baseURL": "",
    "language": "es",
    "acknowledgedProvider": "",
    "maxConflictFiles": 15,
    "maxConflictFileBytes": 51200,
    "maxConflictCalls": 30
  },
  "release": {
    "autoCreateMR": true,
    "dryRun": false,
    "mrTitleFormat": "[{taskId}] {description}",
    "defaultReviewers": [],
    "defaultAssignees": [],
    "defaultLabels": [],
    "mrSquash": true,
    "mrRemoveSourceBranch": true,
    "dependencyMaxDepth": 3,
    "closureMaxDepth": 2,
    "closureHubThreshold": 15,
    "closureOwnedPercent": 50,
    "verifyCommands": [],
    "branches": []
  }
}
```

`ai.provider`/`ai.model` are empty by default: with AI enabled and no model saved, `release` asks you to pick a provider and model once and saves them. `ai.baseURL` is empty too, so each provider uses its own API endpoint unless you override it. `config --show` masks `gitlab.token` and `ai.apiKey` (e.g. `glpat-****WxYz`, `sk-ant-****9z8y`), and the wizard hides both while you type them.

#### Keeping secrets out of the config file

Prefer environment variables: `GITLAB_TOKEN` for GitLab and, for the AI key, either `RELEASE_CHERRY_PICK_AI_KEY` (any provider) or the provider's own variable (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, …). A value in the config file wins over the environment, so leave `gitlab.token` / `ai.apiKey` empty to use them. A key the wizard finds in an environment variable is used to list models but is never copied into the file.

`config --init` asks **"Save the GitLab token and AI API key in the config file?"** (`security.persistSecrets`). Answer *no* and the saved file always has both blanked — a token typed in the wizard or at release time is used for that run only. Files from older versions have no `security` section and behave as before (`persistSecrets: true`).

#### AI and your data

With `ai.enabled`, every MR sends the **task ID, task description and the hash + message of each released commit** to the AI provider. The first time a provider is used (in `config --init` or at release time) the tool names it, shows what is sent and asks for an explicit yes; the answer is stored in `ai.acknowledgedProvider` and asked again only if you change provider. Answering no turns AI off. To turn it off at any time: answer *no* to "Enable AI…" in `config --init`, or set `ai.enabled` to `false` — MR titles then come from `release.mrTitleFormat`. `ai.language` (default `es`) sets the language of the generated title/description: a code like `en`, `pt-BR` or a plain name.

Any option missing from the file is filled in from these defaults when it's loaded, so config files written by older versions keep working; the merged result is validated up front, and every problem (wrong type, invalid value) is reported in a single clear error.

`config --init` asks for every option above. Source branch prefixes are picked from a list: the configured ones (checked), the prefixes this repo's branches actually use (with how many branches each, shown when 2+ branches share it) and common ones (`feature/`, `hotfix/`, `bugfix/`, `feat/`, `fix/`, `chore/`); **+ Add another prefix…** adds your own. The release prefix is asked separately. When `autoCreateMR` is on, it uses the GitLab token (the one just entered, or `GITLAB_TOKEN`) to list the **real GitLab project members** so you pick `defaultReviewers` (preselected in each MR's reviewer prompt, still editable per MR) and `defaultAssignees` (assigned automatically to every MR) from them. It also lists the **project's labels** (including those inherited from parent groups) to pick `defaultLabels`, added to every MR. If there's no token yet or an API call fails, it falls back to typing comma-separated usernames / labels. Older configs with `release.defaultReviewerPattern` (a regex over usernames) still work — it's used when `defaultReviewers` is empty — and running the wizard migrates it into the explicit list.

GitLab authentication uses a personal access token stored in `gitlab.token` (or the `GITLAB_TOKEN` environment variable, which takes effect when the config value is empty). The GitLab host and project path are both resolved from the `origin` remote URL (SSH `git@host:group/proj.git`, `ssh://…`, or HTTPS, with or without credentials) — no `projectId` is stored. Set `gitlab.host` only when the remote's host isn't the GitLab web host, e.g. an SSH alias from `~/.ssh/config`. The AI API key can also be supplied via `RELEASE_CHERRY_PICK_AI_KEY` or the provider's own environment variable (e.g. `ANTHROPIC_API_KEY`) instead of the config file.

## Merge requests

Every MR description is a professional summary: a title, the branch facts (task, source branch, release branch, target), a bullet list of **what it resolves**, the scope of the release (owned and shared files, migrations and seeders taken along), the dependencies and, when conflicts were settled automatically, the files and decisions a person must review. **It never names the model, the agent or the provider.**

- **Language:** `release.mrLanguage` (`"en"` by default, `"es"`), asked by `config --init`. It applies to every section and to the generated summary.
- **Title:** `--title PB-123="Centralize reminders"` (repeatable) gives the task's title; without it the title comes from the branch name. Write it in the MR's language.
- **Stacked MRs:** when a task needs code another task of the run adds, the base is released first and the dependent MR targets the base's release branch ("Depends on" lists the MRs to merge first). GitLab retargets it to the base branch when the MR below is merged.

## Order between tasks that depend on each other

**The base goes first, and the dependent task is stacked on it.** When a task needs code that only another unreleased task adds (a class, a component or view, a config file, a column created by a migration), the tool releases that base task first (even if it comes later in the list) and builds the dependent release **on top of the base's release branch**; its MR targets the base's MR, not staging. Passing `PB-T1424,PB-T1468` or `PB-T1468,PB-T1424` gives the same result (a test pins both orders).

If the base is not part of the run, the dependent task stops as **BLOCKED** before creating anything and says what to release first, unless the base is already on staging. A task is only as complete as its prerequisites: a tag is a hint, not completeness. See `prerequisites` in the plan and `docs/host-mode.md`.

## Driving it from an agent (Claude Code, OpenCode, Codex, Cursor…)

In **host mode** the agent that runs the tool is its AI: no provider, model or key to configure, and the model that answers is the one already active in the agent's session. It works the same in any agent that can run shell commands and read and write files, OpenCode included.

The agent skill that drives the tool lives in [`skills/release-cherry-pick/SKILL.md`](skills/release-cherry-pick/SKILL.md) and is also published in [agent-toolkit](https://github.com/drobinetm/agent-toolkit). Install it for your agent:

```bash
npx skills add drobinetm/agent-toolkit --skill release-cherry-pick -a claude-code   # or: -a opencode, -a codex
```

Or copy the folder by hand: Claude Code `.claude/skills/release-cherry-pick/` (`~/.claude/skills/` for all projects), OpenCode `.opencode/skills/release-cherry-pick/` (`~/.config/opencode/skills/` for all projects), or `.agents/skills/` for the agents that read that path.

When the user gives a **file with the tasks** (one "TASK-ID: description" per line), the skill passes it as is with `--file <path>` instead of `-b`, so the plan, the run and the summary cover every task of the file; the description of each line is the MR title unless `--title` overrides it.

The flow the skill runs: `release-cherry-pick release -b <TASK> --plan --json` (read-only) → an answers file → `release-cherry-pick release -b <TASK> --ai-mode host --json --answers <file> --host-agent <name>` in the background → the agent answers each `request-<n>.json` with a `response-<n>.json`. Nothing is pushed without `--push`. Before releasing, the plan checks what the task's hunks need: a class, a Blade component or view, or a config file that is not on the base and that only other commits of the source branch add (for example a base refactor the task was built on). When something is missing the plan lists it under `prerequisites` (who introduced it, the branches that carry it, a release that already carries it) and the real run stops with the task BLOCKED before creating anything, telling you what to release first; `--answers` `prerequisites@TASK` = `include` takes the providing files along. Full contract: [`docs/host-mode.md`](docs/host-mode.md).

## Testing in development

`npm test` runs the automated unit tests (`test/*.test.js`, the built-in `node:test` runner — no extra dependencies): the commit-tag regex, release-branch naming, config merge/validation and secret stripping, `-b`/`--commits` parsing, AI prompt/consent/key handling, and the AGENTS.md/RPD.md prompt flow. They never touch a real GitLab or repository. To validate a change end to end, first install the git hooks once per clone (the repo has no `prepare` script on purpose, so nothing hook-related ships in the published package):

   ```bash
   npm run setup                          # installs the Husky pre-commit hook (lint-staged → eslint --fix)
   ```

1. **Run the unit tests and the smoke script**:
   ```bash
   npm test
   ```
   The AI conflict tests use a mock provider (no network). With the validated conflict bundles at hand, point `RCP_CONFLICT_BUNDLES_DIR` at their folder (`bundleA2.txt`, `bundleB.txt`, `bundleC.txt`; they hold a private project's code, so they are not in the repo) and `RCP_CONFLICT_PROMPT_FILE` at the prompt file to also check the template against them. In the sandbox, `--fake-ai <file.json>` (a JSON array of canned answers) replaces the provider: `npm run sandbox:run -- -b PB-300 --ai-resolve --fake-ai answers.json`.
   The smoke script exercises branch parsing, config defaults, status tracking, and report/doc generation:
   ```bash
   node test-e2e.js
   ```
2. **Syntax-check everything** after editing:
   ```bash
   find src -name "*.js" -exec node --check {} \;
   ```
3. **Run the full release flow against the synthetic sandbox** — a throwaway local `origin` (bare repo) plus a clone with prepared branches covering each scenario (normal feature/hotfix, untagged commit that must not be picked, real conflict, already-applied change → `SKIPPED`, two branches with the same task ID, branch with no task ID, a local-only branch `PB-600`, a local branch `PB-610` that is behind origin, and `PB-700`, whose only commit has no task tag — release it with `--commits PB-700=<hash>`; `PB-810`, which builds on `PB-800` plus an untagged helper commit, and `PB-820`/`PB-830`, which need each other — try `-b PB-810`, `-b PB-810 --with-dependencies`, `-b PB-810 --no-dependencies` and `-b PB-820 --with-dependencies`). Its config has `autoCreateMR: false`, so nothing is pushed and the GitLab API is never called:
   ```bash
   npm run sandbox:create                                  # (re)creates it in $TMPDIR/release-cherry-pick-sandbox
   npm run sandbox:run -- -b "PB-100,hotfix/PB-I200-favicon,PB-300,PB-400,PB-500,feature/refactor"
   npm run sandbox:run -- -f tasks.txt                     # --file path (tasks.txt lives in the sandbox)
   npm run sandbox:run                                     # interactive-selection path
   ```
   `sandbox:run` auto-answers every prompt (list → first choice, checkbox → the checked choices or all if none are, confirm → no), so it runs unattended. Re-run `sandbox:create` before each run to start from a clean state.

   Two more flags work with both `sandbox:run` and `sandbox:config` (the setup wizard, whose prompts default to their current values):
   - `--fake-gitlab` intercepts `fetch()` calls to the GitLab REST API (`/user`, project members, project labels, `POST merge_requests` — which prints the request body it received and returns a fake URL) and sets a fake `GITLAB_TOKEN`, so the real client, member-selection and MR-creation code run end to end with no GitLab. Release branches are pushed to the sandbox's local `origin` only.
   - `--answer name=value` forces the answer of a prompt by name (value parsed as JSON when possible).
   ```bash
   npm run sandbox:config -- --fake-gitlab --answer autoCreateMR=true --answer 'defaultAssignees=["abel"]'
   npm run sandbox:run -- --fake-gitlab -b "PB-100,PB-300"   # shows the MR request body, incl. reviewer_ids/assignee_ids
   ```

   To validate the **published npm package** instead of the checkout — registry tarball integrity and contents (no keys, no install lifecycle scripts, MIT, secret scan, password+mask prompts), a real `npm install` of the tarball with `--version`/`--help`/`config --show`, the mutated cherry-pick flow twice (`autoCreateMR: false` → nothing pushed; `autoCreateMR: true` → push + MR body against the fake GitLab), a secrets pass (config `0600`/`0700`, no raw token in the console output, generated report or git metadata, masked `config --show`) and a final phase against the local checkout proving simple-git ≥4.0.2 with the `GIT_CONFIG_*` token header reaching git through `createGit()`:
   ```bash
   npm run test:package                  # prints a PASS/FAIL report; flags: --version <v>, --sandbox <dir>, --keep
   ```
4. **Exercise the real git flow against an isolated, disposable mirror** — never test branch creation, cherry-picking, or pushes directly against a real project. Clone a mirror of the target repo so pushes/branch deletes only touch your local disk:
   ```bash
   git clone --mirror <path-or-url-to-target-repo> /tmp/rcp-test/mirror.git
   git clone /tmp/rcp-test/mirror.git /tmp/rcp-test/work
   cd /tmp/rcp-test/work
   # run release-cherry-pick's functions/CLI here — origin points only at the local mirror
   ```
   This gives you real branches, real commit history, and real conflict scenarios with zero risk to the actual GitLab project.
5. **GitLab API behavior** (token validation, listing reviewers, MR creation) and **AI generation** need a real token (PAT with `api` scope) and a real Anthropic key respectively to exercise end-to-end — verify these manually against a test GitLab project before relying on them in production.

## Contributors

<a href="https://github.com/drobinetm/release-cherry-pick/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=drobinetm/release-cherry-pick" alt="Contributors" />
</a>

Made with [contrib.rocks](https://contrib.rocks).

## License

MIT
