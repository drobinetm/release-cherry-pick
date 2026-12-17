#!/usr/bin/env node

'use strict';

const { createProgram } = require('./cli');
const { runRelease } = require('./workflow/release');
const { setupWizard } = require('./config/setup');
const { loadConfig, getConfigPath, getConfigDir } = require('./config/loader');
const logger = require('./utils/logger');
const { extractTaskIdFromBranch } = require('./git/branch-parser');
const { getDefaultConfig } = require('./config/defaults');
const events = require('./utils/events');
const { maskSecret } = require('./utils/secrets');
const { checkForUpdate, runUpdate } = require('./update/update');
const pkg = require('../package.json');

const program = createProgram();

program
  .command('release')
  .description('Start the release process (at the end it can generate or update AGENTS.md and RPD.md, keeping their existing content)')
  .option('-f, --file <path>', 'Path to branch list file')
  .option('-b, --branches <branches>', 'Comma-separated task IDs or branch names, each optionally followed by extra commit hashes in brackets, e.g. "PB-123[abc1234,def5678],PB-124"')
  .option('--local', 'Look up source branches locally first, falling back to origin (default unless git.branchSource is "remote")')
  .option('--remote', 'Look up source branches on origin only')
  .option(
    '--commits <task=hashes>',
    'Extra commits to cherry-pick for a task, e.g. PB-123=abc1234,def5678 (repeatable) — for commits missing the "[TASK-ID]" tag',
    (value, previous) => previous.concat([value]),
    []
  )
  .option(
    '--title <task=text>',
    'The title of a task for the MR, e.g. "PB-123=Centralize reminders" (repeatable); without it the title comes from the branch name',
    (value, previous) => previous.concat([value]),
    []
  )
  .option('--with-dependencies', 'When a task conflicts because it builds on other unreleased work, release those dependencies first without asking (untagged commits are never included automatically)')
  .option('--no-dependencies', 'When a task conflicts because it builds on other unreleased work, do not release the dependencies: report the task as BLOCKED')
  .option('--max-dependency-depth <n>', 'How many levels of dependencies to follow (default: release.dependencyMaxDepth, 3)')
  .option('--ignore-existing', 'Continue even when a release branch (release/*<TASK-ID>*) or an open/merged MR for the task already exists, instead of asking')
  .option('--accept-tree-differences', 'Release even when the release branch differs from the source branch in files with no explanation (hunks may be missing), instead of asking')
  .option('--base <branch>', 'Stack every release of this run on this existing release branch on origin (its MR targets it and says "Depends on") instead of on staging')
  .option('--snapshot', 'When a task\'s commits cannot be applied one by one, apply the final state of the files they touch instead (3-way against the base, only the task\'s hunks) without asking')
  .option('--no-snapshot', 'Never offer the snapshot strategy: a failed series is reported as before')
  .option('--orphan-to-resolver', 'When every hunk of a file edits code that is not on the release but nothing the commit references is missing, hand the file to the AI/agent instead of stopping with "needs a dependency". On by default when release.orphanToResolver is true')
  .option('--no-orphan-to-resolver', 'Stop with "needs a dependency" for such a file, even when release.orphanToResolver is true')
  .option('--arbiter', 'Use the arbiter branch (release.arbiterBranch, develop) in every conflict: what it holds for each conflict region is given to whoever resolves it. On by default when release.useArbiter is true')
  .option('--no-arbiter', 'Do not use the arbiter branch in this run, even when release.useArbiter is true')
  .option('--arbiter-branch <branch>', 'The branch used as arbiter in this run (default: release.arbiterBranch, develop); implies --arbiter')
  .option('--by-commits', 'Release commit by commit (the previous strategy) instead of by file ownership: the task\'s owned files plus only its hunks of shared files, as one commit')
  .option('--resume <runId>', 'Host mode: start again the release of an earlier host run (its id, or its directory) from where it stopped: the requests already answered are reused. The other options are the ones it was started with (only --host-wait, --host-agent, --json and --push can change)')
  .option('--answers <file>', 'Answer every prompt from a JSON file ({ "<prompt name>": value, "<prompt name>@<TASK-ID>": value }) so the run needs no TTY; a prompt without an answer stops the run with exit code 3 and says what to add')
  .option('--yes', 'Take the default of every prompt without an answer (only with --dry-run or --accept-defaults)')
  .option('--accept-defaults', 'Allow --yes outside --dry-run: you accept the defaults of every unanswered prompt')
  .option('--plan', 'Do all the read-only analysis (existing releases, commits, ownership or closure, expected conflicts) and print a plan with the questions and an answers template, WITHOUT creating anything')
  .option('--json', 'Print NDJSON events (plan, request, resolved, needs_decision, check_failed, finding, summary, error) on stdout and everything for people on stderr. Non-interactive: every prompt needs an answer (--answers), or --yes with --dry-run/--accept-defaults')
  .option('--host-dir <dir>', 'Host mode: the directory where the requests for the invoking agent are written and its responses read (default: a new directory under the OS temp dir; never inside the repository)')
  .option('--host-wait <seconds>', 'Host mode: how long to wait for each answer before stopping with exit code 75 (default 900)')
  .option('--host-agent <name>', 'Host mode: the name of the invoking agent, shown in the MR and the summary')
  .option('--push', 'Host mode: allow pushing the release branch and opening the MR (nothing is pushed without it)')
  .option('--merge-order-file <path>', 'Where to write the merge order of the MRs of the run (chains, numbered steps, independent ones; checked against GitLab). With -f <file> it defaults to <file>-resultado.md next to it; it is always shown in the summary')
  .option('--commit-trailer <spec>', 'Add a trailer line to the commits the tool makes: "No-tests=<reason>" (every task) or "PB-T1492:No-tests=<reason>" (that task). Repeatable. For a commit-msg hook that demands one (a "No-tests:" rule); the plan warns when the repository has such a hook', (value, previous) => [...(previous || []), value])
  .option('--commit-env <spec>', 'Set an environment variable for the git commits (and so for their hooks) of a task: "NAME=value" or "PB-T1492:NAME=value". Repeatable. Always shown in the plan, the log and the summary, never applied silently; use it only for what the team authorized (e.g. a skip variable of a hook that fails on the base)', (value, previous) => [...(previous || []), value])
  .option('--mr-squash', 'Tick "Squash commits" on the MR (release.mrSquash, on by default) for this run')
  .option('--no-mr-squash', 'Do not tick "Squash commits" on the MR for this run')
  .option('--mr-remove-source-branch', 'Tick "Delete source branch" on the MR (release.mrRemoveSourceBranch, on by default) for this run')
  .option('--no-mr-remove-source-branch', 'Do not tick "Delete source branch" on the MR for this run')
  .option('--mr-title-prefix <text>', 'Put <text> in front of the MR title, e.g. "[PRO-79]" gives "[PRO-79][PB-T1492] title" (a Draft keeps "Draft: " first)')
  .option('--mr-description-append <text>', 'Add <text> at the end of the MR description (e.g. the associated tasks), under a blank line')
  .option('--mr-description-append-file <path>', 'Like --mr-description-append, reading the text from a file')
  .option('--no-extra-checks', 'Skip the pre-push extra checks (release.builtinChecks: missing translations, PHPUnit final methods, overlap with other release branches; and release.checks) for this run')
  .option('--ai-mode <mode>', 'How the AI investigates while resolving conflicts: native (tool calling), protocol (JSON tool protocol, needs a 64k+ context) or prefetch (the tool investigates first); default: chosen from what the model supports')
  .option('--ai-decide', 'When the AI answers needs_human for a file, let it decide anyway (it is told the decision is delegated; every decision is listed with its assumptions for review). Needs --ai-resolve')
  .option('--no-ai-decide', 'When the AI answers needs_human, never offer to delegate the decision: the file stays pending')
  .option('--accept-ai-decisions', 'With --ai-decide: keep the AI\'s decisions without the final confirmation (they are still marked in the MR and the summary)')
  .option('--keep-on-conflict', 'When some files are resolved and others still need a person, keep the local release branch with the resolved files (never pushed) instead of deleting it; asked when neither flag is given')
  .option('--no-keep-on-conflict', 'Delete the local release branch when some files still need a person')
  .option('--dry-run', 'Do everything locally (branches, cherry-picks, AI conflict resolution, checks, reports) but never push and never create a merge request; prints what would have been pushed')
  .option('--closure-all', 'Include in the closure the commits that only share hub or shared files with the task, and the other tasks\' commits, instead of leaving them off')
  .option('--no-closure', 'Release only the commits that carry the task ID (and the ones given by hash), without adding the commits the task\'s code depends on')
  .option('--ai-resolve', 'When a cherry-pick conflicts, let the configured AI provider try to resolve it (sends the SOURCE CODE of the conflicted files to the provider) without asking; needs ai.enabled with a provider, model and key')
  .option('--no-ai-resolve', 'Never ask nor let the AI resolve cherry-pick conflicts: conflicts are aborted and reported, as before')
  .option('-l, --list-branches', 'Skip cherry-pick: create empty release branches from staging, open each MR from the source branch instead, and list the release branches created at the end')
  .action(async (options) => {
    try {
      await runRelease(options);
    } catch (error) {
      events.emit({ event: 'error', code: (error && error.code) || 'ERROR', message: error.message, exitCode: (error && error.exitCode) || 1 });
      logger.error(error.message);
      // 75: the invoking agent did not answer in time (host mode); 3: a prompt had no answer (--answers / --json)
      process.exit((error && error.exitCode) || 1);
    }
  });

program
  .command('config')
  .description('Configure release-cherry-pick settings')
  .option('--init', 'Initialize configuration')
  .option('--show', 'Show current configuration')
  .action(async (options) => {
    try {
      if (options.init) {
        await setupWizard();
      } else if (options.show) {
        const config = loadConfig();
        if (config) {
          logger.info(`Current configuration (${getConfigPath()}):`);
          const shown = JSON.parse(JSON.stringify(config));
          shown.gitlab.token = maskSecret(shown.gitlab.token);
          shown.ai.apiKey = maskSecret(shown.ai.apiKey);
          console.log(JSON.stringify(shown, null, 2));
        } else {
          logger.warn(`No configuration found for this project (expected at ${getConfigPath()})`);
        }
      } else {
        await setupWizard();
      }
    } catch (error) {
      logger.error(error.message);
      process.exit(1);
    }
  });

program
  .command('arbiter')
  .description('Read-only: which conflicts between staging and a branch develop already settles (develop is compared by content, nothing is written)')
  .requiredOption('-b, --branch <branch>', 'The source branch (local or on origin)')
  .option('--task <id>', 'Limit it to the files of this task (default: the task ID in the branch name, if any)')
  .option('--all-files', 'Every file the branch touches, not only the task\'s')
  .option('--develop <branch>', 'The branch used as arbiter (default: release.arbiterBranch, develop)')
  .option('--no-fetch', 'Do not fetch from origin first')
  .option('--json', 'Print the report as JSON')
  .action(async (options) => {
    try {
      const config = loadConfig({ validate: false });
      const { runArbiter, formatArbiter } = require('./workflow/arbiter');
      const prefixes = (config && config.git && config.git.branchPrefix) || getDefaultConfig().git.branchPrefix;
      const taskId = options.task ? String(options.task).toUpperCase() : extractTaskIdFromBranch(options.branch, prefixes);
      const report = await runArbiter({ branch: options.branch, taskId, allFiles: Boolean(options.allFiles), develop: options.develop || (config && config.release && config.release.arbiterBranch) || 'develop', staging: (config && config.git && config.git.stagingBranch) || 'staging', fetch: options.fetch });
      console.log(options.json ? JSON.stringify(report, null, 2) : formatArbiter(report));
    } catch (error) {
      logger.error(error.message);
      process.exit(1);
    }
  });

program
  .command('update')
  .description('Update release-cherry-pick to the latest published version (runs pnpm add --global release-cherry-pick@latest --config.minimum-release-age=0)')
  .option('--check', 'Only report whether a newer version is published; install nothing')
  .action(async (options) => {
    process.exit(await runUpdate({ currentVersion: pkg.version, dir: getConfigDir(), check: Boolean(options.check) }));
  });

// One line on stderr when a newer version is published (a cached lookup, refreshed at most once a day, never delaying the command).
// Off with RELEASE_CHERRY_PICK_NO_UPDATE_CHECK=1, in CI, with --json and without a terminal.
checkForUpdate({ currentVersion: pkg.version, dir: getConfigDir() });

program.parse(process.argv);
