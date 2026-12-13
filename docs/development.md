# Development

To work on the CLI itself, clone the repository and run `npm install`, then `npm run setup` to install the git hooks.

# Testing in development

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

[← Back to the documentation index](README.md)
