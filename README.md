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

You give it task IDs (`PB-123`). For each task it creates a release branch off `staging`, cherry-picks the task's work onto it, pushes it and opens a GitLab merge request with a clear title and description. At the end it prints a report of what shipped and what needs you.

Doing this by hand is slow and easy to get wrong, especially with several tasks at once. The tool never resolves a problem behind your back: if something conflicts or already exists, it stops that task and tells you.

## Requirements

- Node.js 18 or newer
- A GitLab personal access token with the `api` scope
- A git repository whose `origin` points to GitLab, with a `staging` branch on `origin` (the name is configurable)
- Optional: an AI provider key, only for AI-written MR text or AI conflict resolution

## Install

```bash
pnpm add --global release-cherry-pick     # recommended
npm install --global release-cherry-pick  # also works
release-cherry-pick --version             # check it works
```

Update later with `release-cherry-pick update` (it uses pnpm; see [docs/updating.md](docs/updating.md)).

## Quick start

Run everything from inside the repository you want to release.

**1. Configure once.** Answer the questions; the file is saved in your home directory, never in the project.

```bash
release-cherry-pick config --init
```

**2. Give it your GitLab token** (or let it ask you the first time).

```bash
export GITLAB_TOKEN=your-token
```

**3. Try it without touching anything.** `--dry-run` does everything locally: no push, no MR.

```bash
release-cherry-pick release -b PB-123 --dry-run
```

**4. Release for real.**

```bash
release-cherry-pick release -b PB-123
```

It asks a few questions (reviewers, confirmations), then prints the MR link and writes `release-summary.md`.

## Everyday commands

| I want to… | Command |
| --- | --- |
| Pick the branches from a list | `release-cherry-pick release` |
| Release one or several tasks | `release-cherry-pick release -b PB-123,PB-124` |
| Release the tasks listed in a file | `release-cherry-pick release --file tasks.txt` |
| Look for branches on `origin` only | `release-cherry-pick release --remote -b PB-123` |
| Add a commit that lacks the `[PB-123]` tag | `release-cherry-pick release -b "PB-123[3f2a9c1]"` |
| Set the MR title | `release-cherry-pick release -b PB-123 --title PB-123="Centralize reminders"` |
| Release the work a task depends on first | `release-cherry-pick release -b PB-123 --with-dependencies` |
| Skip tasks that depend on unreleased work | `release-cherry-pick release -b PB-123 --no-dependencies` |
| Stack the release on an existing release branch |  `release-cherry-pick release -b PB-123 --base release/PB-100-x` |
| Continue although a release branch or MR already exists | `release-cherry-pick release -b PB-123 --ignore-existing` |
| See what would happen, change nothing | `release-cherry-pick release -b PB-123 --plan` |
| Show or change the configuration | `release-cherry-pick config --show` / `config --init` |
| See which conflicts develop already settles (read-only) | `release-cherry-pick arbiter -b feature/my-branch` |
| Update the tool | `release-cherry-pick update` |

All options: `release-cherry-pick release --help`. On PowerShell, put comma lists in quotes: `-b "PB-123,PB-124"`.

### The task file

One task per line, with an optional description that becomes the MR title:

```
PB-123: Fix the login redirect
PB-124: Show the coverages list [+3f2a9c1]
```

`[+3f2a9c1]` adds an untagged commit. Markdown lists work, and `#` starts a comment. More in [docs/configuration.md](docs/configuration.md).

## What you get back

The report marks each task with one status:

| Status | Meaning | What to do |
| --- | --- | --- |
| `PROCEDE` | Branch pushed, MR opened | Review the MR |
| `RESOLVED-BY-AI` | Same, but an AI resolved conflicts | Review the MR carefully |
| `CONFLICT` | The cherry-pick conflicted | Resolve it by hand or use the AI option |
| `BLOCKED` | The task needs unreleased work | Release that work first |
| `SKIPPED` | The changes are already on `staging` | Nothing |
| `NO PROCEDE` | A check failed (for example, a release already exists) | Read the reason |

## How it picks the commits

A branch can carry work of other tasks, so the tool does not copy the whole branch. It starts from the commits tagged `[PB-123]`, then adds the files those commits need, so the release is complete and not too big. It shows you the result and asks once. Details: [docs/commit-selection.md](docs/commit-selection.md), [docs/dependencies.md](docs/dependencies.md) and [docs/safety-checks.md](docs/safety-checks.md).

## Optional: AI

| Use | How |
| --- | --- |
| Write the MR title and description | Enable AI in `config --init` (provider and key) |
| Resolve cherry-pick conflicts | `--ai-resolve`: it sends the conflicted source code, so it asks for your consent first |
| Let your coding agent (Claude Code, OpenCode, Codex…) be the AI | `--ai-mode host`: no provider key and no consent screen |

See [docs/ai-conflicts.md](docs/ai-conflicts.md) and [docs/host-mode.md](docs/host-mode.md). To let an agent drive the tool, install its skill from [skills.sh](https://www.skills.sh/drobinetm/agent-toolkit/release-cherry-pick) (`npx skills add drobinetm/agent-toolkit --skill release-cherry-pick`); details in [docs/agent-skill.md](docs/agent-skill.md).

## Configuration and secrets

The config file lives in your home directory. Prefer environment variables for secrets: `GITLAB_TOKEN` for GitLab and `RELEASE_CHERRY_PICK_AI_KEY` for the AI key. Every option is explained in [docs/configuration.md](docs/configuration.md).

## Documentation

Everything beyond this page is in [docs/](docs/README.md): commit selection, dependencies, safety checks, AI, host mode, configuration, merge requests, updating and development.

## Development

```bash
pnpm install        # or: npm install
npm run setup       # git hooks
npm test            # unit tests
npm run lint
```

Sandbox, package checks and the test strategy: [docs/development.md](docs/development.md). Releasing a new version: [RELEASING.md](RELEASING.md). Changes per version: [CHANGELOG.md](CHANGELOG.md).

## Contributors

<a href="https://github.com/drobinetm/release-cherry-pick/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=drobinetm/release-cherry-pick" alt="Contributors" />
</a>

Made with [contrib.rocks](https://contrib.rocks).

## License

MIT
