# Configuration

## Configure

```bash
# Initialize/update configuration
node src/index.js config --init

# Show current configuration
node src/index.js config --show
```

## Task file format

```
*PB-I3217*: Al gestionar autos de una póliza y al renovar una póliza de auto, el campo Endoso no está listando los posibles valores a seleccionar.
*PB-I3218*: Error al listar "Coberturas afectadas" (Configuraciones / Reclamos / Coberturas afectadas).
*PB-I3220*: Corregir redirección del login [+3f2a9c1, +8d1e004]
```

A markdown list works too (`- PB-I3217: ...`, `1. PB-I3217: ...`), lines starting with `#` are comments, and any other line is reported as ignored instead of being dropped silently. Pass the file with `--file tasks.txt` (an agent given a file of tasks does exactly that, see below).

The tool resolves each task ID to its real branch automatically — local first, then `origin` (see [commit-selection.md](commit-selection.md)) — asking you to disambiguate if more than one branch matches. An optional `[+hash, ...]` at the end of a line adds those commits to the task's cherry-pick (see "Finding the task's commits" in [commit-selection.md](commit-selection.md)); it isn't part of the description used for the MR title.

## Configuration file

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
    "useArbiter": false,
    "arbiterBranch": "develop",
    "builtinChecks": ["missing-translations", "phpunit-final-methods", "release-overlap"],
    "overlapDays": 60,
    "phpunitFinalMethods": [],
    "checks": [],
    "verifyCommands": [],
    "branches": []
  }
}
```

**Hooks and the base:** `release.directoryRenames` (default `false`: cherry-picks run with `merge.directoryRenames=false`) and `release.baseChecks` (default `[]`; `[{ "name", "command": ["program", "arg"], "timeoutSeconds" }]`, run once by `--plan` on a clean base, see [safety-checks.md](safety-checks.md)). Edited in the config file.

**Extra checks before the push** (see [safety-checks.md](safety-checks.md)): `release.builtinChecks` lists the built-in ones to run (`missing-translations`, `phpunit-final-methods`, `release-overlap`; an empty list runs none), `release.overlapDays` is the activity window of `release-overlap`, `release.phpunitFinalMethods` replaces the built-in list of final PHPUnit method names, and `release.checks` holds your own checks, e.g. `{ "name": "no-dd", "pattern": "\\bdd\\(", "files": ["app/**/*.php"], "severity": "block", "message": "debug call left in" }` (regex over the added lines; `severity` is `warn` or `block`). `config --init` asks which built-in checks to run and the `release-overlap` window; `release.checks` and `release.phpunitFinalMethods` are edited in the config file. `release --no-extra-checks` skips them for a run. The config is validated: a bad pattern or severity is reported up front.

`ai.provider`/`ai.model` are empty by default: with AI enabled and no model saved, `release` asks you to pick a provider and model once and saves them. `ai.baseURL` is empty too, so each provider uses its own API endpoint unless you override it. `config --show` masks `gitlab.token` and `ai.apiKey` (e.g. `glpat-****WxYz`, `sk-ant-****9z8y`), and the wizard hides both while you type them.

### Develop as the arbiter of conflicts

With `release.useArbiter: true` (the wizard asks it; default `false`) every conflicted file is handed to whoever resolves it (the AI provider, or the invoking agent in host mode) together with what `release.arbiterBranch` (default `develop`) holds for each conflict region, compared by content (the same read-only check as `release-cherry-pick arbiter`): where develop has what both sides did, its text is the resolution; where it lacks one side, the answer is `needs_human` with what was found. The report is the `ARBITER` block of the prompt and the `arbiter` field of a host request's `input`. `release --arbiter` / `--no-arbiter` turn it on or off for one run and `--arbiter-branch <branch>` picks another branch (it implies `--arbiter`). A branch that does not exist, or a file that is not on it, only means no evidence. The `arbiter` command takes its default branch from `release.arbiterBranch` too.

### Orphan hunks: stop or let the resolver decide

When every hunk of a conflicted file edits code that is no longer on the release branch (its surroundings were rewritten), the tool normally stops the task with "needs a dependency" without asking anyone. With `release.orphanToResolver: true` (default `false`; asked by `config --init`; `release --orphan-to-resolver` / `--no-orphan-to-resolver` for one run) a file that references nothing missing (no class, file or constant the commit needs is absent) is handed to the AI provider or the invoking agent instead, which can tell a real dependency from code that only moved and can still answer `needs_dependency`. A file that does reference something missing still stops. The skill always passes `--orphan-to-resolver`.

### Keeping secrets out of the config file

Prefer environment variables: `GITLAB_TOKEN` for GitLab and, for the AI key, either `RELEASE_CHERRY_PICK_AI_KEY` (any provider) or the provider's own variable (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, …). A value in the config file wins over the environment, so leave `gitlab.token` / `ai.apiKey` empty to use them. A key the wizard finds in an environment variable is used to list models but is never copied into the file.

`config --init` asks **"Save the GitLab token and AI API key in the config file?"** (`security.persistSecrets`). Answer *no* and the saved file always has both blanked — a token typed in the wizard or at release time is used for that run only. Files from older versions have no `security` section and behave as before (`persistSecrets: true`).

### AI and your data

With `ai.enabled`, every MR sends the **task ID, task description and the hash + message of each released commit** to the AI provider. The first time a provider is used (in `config --init` or at release time) the tool names it, shows what is sent and asks for an explicit yes; the answer is stored in `ai.acknowledgedProvider` and asked again only if you change provider. Answering no turns AI off. To turn it off at any time: answer *no* to "Enable AI…" in `config --init`, or set `ai.enabled` to `false` — MR titles then come from `release.mrTitleFormat`. `ai.language` (default `es`) sets the language of the generated title/description: a code like `en`, `pt-BR` or a plain name.

Any option missing from the file is filled in from these defaults when it's loaded, so config files written by older versions keep working; the merged result is validated up front, and every problem (wrong type, invalid value) is reported in a single clear error.

`config --init` asks for every option above. Source branch prefixes are picked from a list: the configured ones (checked), the prefixes this repo's branches actually use (with how many branches each, shown when 2+ branches share it) and common ones (`feature/`, `hotfix/`, `bugfix/`, `feat/`, `fix/`, `chore/`); **+ Add another prefix…** adds your own. The release prefix is asked separately. When `autoCreateMR` is on, it uses the GitLab token (the one just entered, or `GITLAB_TOKEN`) to list the **real GitLab project members** so you pick `defaultReviewers` (preselected in each MR's reviewer prompt, still editable per MR) and `defaultAssignees` (assigned automatically to every MR) from them. It also lists the **project's labels** (including those inherited from parent groups) to pick `defaultLabels`, added to every MR. If there's no token yet or an API call fails, it falls back to typing comma-separated usernames / labels. Older configs with `release.defaultReviewerPattern` (a regex over usernames) still work — it's used when `defaultReviewers` is empty — and running the wizard migrates it into the explicit list.

GitLab authentication uses a personal access token stored in `gitlab.token` (or the `GITLAB_TOKEN` environment variable, which takes effect when the config value is empty). The GitLab host and project path are both resolved from the `origin` remote URL (SSH `git@host:group/proj.git`, `ssh://…`, or HTTPS, with or without credentials) — no `projectId` is stored. Set `gitlab.host` only when the remote's host isn't the GitLab web host, e.g. an SSH alias from `~/.ssh/config`. The AI API key can also be supplied via `RELEASE_CHERRY_PICK_AI_KEY` or the provider's own environment variable (e.g. `ANTHROPIC_API_KEY`) instead of the config file.

[← Back to the documentation index](README.md)
