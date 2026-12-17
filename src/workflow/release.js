'use strict';

const fs = require('fs');
const path = require('path');
const inquirer = require('inquirer');
const logger = require('../utils/logger');
const { loadConfig, saveConfig } = require('../config/loader');
const { setupWizard, ensureAiSettings } = require('../config/setup');
const { ensureAiConsent } = require('../config/ai-consent');
const { parseBranchListFile, parseCommitSpecs, parseBranchEntries, isCommitHash, describeBranch, isTaskId } = require('../git/branch-parser');
const { selectBranchesInteractively, getBranchCatalog, countCommitsBetween, resolveBranchNameForTaskId } = require('../git/branch-selector');
const { branchInfoFromName, proposeTaskIds } = require('./branch-task-id');
const { releaseBranchFor, createReleaseBranch, discardReleaseBranch, pushBranch, assertStagingBranchExists } = require('../git/release-branch');
const { captureStartingPoint, restoreStartingPoint, runInterruptible, discardTrackedChanges } = require('../git/repo-state');
const { cherryPickCommits, getCommitsToCherryPick, getBranchCommits, findLooseTaskCommits, orderCommitsByHistory, resolveExtraCommits } = require('../git/cherry-pick');
const gitlab = require('../gitlab/client');
const { configureGitCredentials } = require('../git/git-auth');
const { selectReviewer } = require('../gitlab/reviewer-selector');
const { createMR, buildMrExtras } = require('../gitlab/mr-creator');
const { runBaseChecks } = require('../git/base-checks');
const mergeOrder = require('../report/merge-order');
const { parseTaskSpecs, contextForTask, setCommitContext, getCommitContext, detectCommitHooks } = require('../git/commit-context');
const ReleaseStatus = require('../git/release-status');
const { generateMarkdownSummary } = require('../report/summary');
const { offerDocs } = require('../doc/docs-flow');
const { resolveDependencies, dependenciesExplainConflict } = require('./dependencies-flow');
const { createAiConflictGate } = require('./ai-conflict-gate');
const { expandCommitsWithClosure } = require('./closure-flow');
const { checkExistingRelease } = require('./existing-release-flow');
const { resolveMissingCommits } = require('./missing-commits-flow');
const { checkTreeParity, confirmUnexplainedDifferences } = require('../git/parity');
const { findUnknownColumns, findMigrationsFor } = require('../git/schema-check');
const { resolveCommitConflicts, resolveFileWithAi, limitsFromConfig, runVerifyCommand } = require('./conflict-resolution');
const { createToolbox } = require('../ai/tools');
const { applySnapshot } = require('../git/snapshot');
const { resolveArbiterBranch } = require('../git/arbiter-input');
const { verifyFindings } = require('./verify-findings');
const { runExtraChecks } = require('../git/extra-checks');
const { filterNeedsNotOnBase } = require('../git/base-needs');
const { applyOwnership, buildOwnershipReport } = require('../git/ownership-apply');
const { planOwnership } = require('./ownership-flow');
const { resolvePrerequisites } = require('./prerequisites-flow');
const { analyzePrerequisites, describePrerequisites } = require('../git/prerequisites');
const { createDecisionHandlers } = require('./ai-decision-flow');
const answers = require('../utils/answers');
const events = require('../utils/events');
const { buildTaskPlan, plannedQuestions, answersTemplate, formatPlan } = require('./plan');
const { PLAN_SCHEMA_ID } = require('../ai/host-schemas');
const { createGit } = require('../git/instance');
const { touchedByAi, listKeptOursFiles, listAiFiles } = require('../report/ai-report');
const { findSupersetBranch } = require('../git/task-branches');
const { ConfigError, GitError } = require('../utils/errors');

// How many times a task may restart its series with commits found for missing prerequisites
const MAX_MISSING_ROUNDS = 3;

async function runRelease(options = {}) {
  // --resume <runId>: the same release again from the saved run (answered requests are reused)
  if (options.resume) {
    const { prepareResume } = require('./host-run');
    let repoRoot;
    try {
      repoRoot = String(await createGit().raw(['rev-parse', '--show-toplevel'])).trim();
    } catch {
      repoRoot = null;
    }
    options = prepareResume(options, { repoRoot });
    // before the first line of output: with --json stdout carries only events
    if (options.json) events.enable();
    logger.info(`Resuming host run ${options.resume} (${options.hostDir}); the other options are the ones it was started with`);
  }
  if (options.local && options.remote) {
    throw new ConfigError('--local and --remote cannot be used together');
  }
  if (options.local && options.listBranches) {
    throw new ConfigError('--local cannot be combined with --list-branches: that mode opens the MR straight from the source branch, which must exist on origin');
  }
  if (options.withDependencies && options.dependencies === false) {
    throw new ConfigError('--with-dependencies and --no-dependencies cannot be used together');
  }
  // Non-interactive operation (an agent without a TTY): --answers <file> answers every prompt, --yes takes the defaults (only with
  // --dry-run or --accept-defaults), --plan answers with defaults and records the questions, --json prints NDJSON events on stdout
  if (options.yes && !(options.dryRun || options.acceptDefaults)) {
    throw new ConfigError('--yes needs --dry-run or --accept-defaults: defaults are only taken for you when nothing can be pushed, or when you say so');
  }
  const planMode = Boolean(options.plan);
  let answersFile = {};
  if (options.answers) {
    try {
      answersFile = JSON.parse(require('fs').readFileSync(options.answers, 'utf8'));
    } catch (error) {
      throw new ConfigError(`--answers ${options.answers} cannot be read as JSON: ${error.message}`, { cause: error });
    }
    if (answersFile === null || typeof answersFile !== 'object' || Array.isArray(answersFile)) throw new ConfigError('--answers must be a JSON object: { "<prompt name>": value, "<prompt name>@<TASK-ID>": value }');
  }
  if (options.json) events.enable();
  const prompts = options.answers || options.yes || planMode || options.json
    ? answers.install({ answers: answersFile, yes: Boolean(options.yes), record: planMode, fallbacks: { saveReport: false, generateDocs: false } })
    : null;
  // --commits PB-123=abc1234,... : extra commits to cherry-pick per task (malformed values fail here)
  const commitsByTask = parseCommitSpecs(options.commits);
  // --title PB-123=text : the task's title for the MR
  const titlesByTask = parseTitleSpecs(options.title);
  // -b "PB-123[abc1234,def5678],PB-124": task IDs / branch names, each with optional extra commits
  const branchEntries = options.branches && !options.file ? parseBranchEntries(options.branches) : null;

  logger.header('Release Cherry-Pick');
  const hasExtraCommits = commitsByTask.size > 0 || (branchEntries || []).some(e => e.extraCommits.length > 0);
  if (options.listBranches && hasExtraCommits) {
    logger.warn('Extra commits (--commits or [hash] in -b) are ignored with --list-branches, which doesn\'t cherry-pick anything');
  }

  // Fail fast (before any prompt) on uncommitted changes / a cherry-pick in progress, and remember
  // where HEAD is so it can be restored once all branches are processed
  const startingPoint = await captureStartingPoint();

  // Check and setup configuration
  let config = loadConfig();
  if (!config) {
    logger.warn('Configuration not found');
    const { setupNow } = await inquirer.prompt([
      {
        type: 'confirm',
        name: 'setupNow',
        message: 'Do you want to set up configuration now?',
        default: true
      }
    ]);

    if (setupNow) {
      config = await setupWizard();
      if (!config) {
        logger.error('Configuration setup cancelled');
        return;
      }
    } else {
      logger.error('Configuration is required');
      return;
    }
  }

  // Feature 1: if AI is enabled but provider/model were never saved, ask now and persist
  // Host mode (--ai-mode host, or ai.provider "host"): the AI is the invoking agent, so there is no provider to pick and no
  // third-party disclosure or consent screen
  const hostMode = options.aiMode === 'host' || Boolean(config.ai && config.ai.provider === 'host');
  const aiModeName = hostMode ? 'host' : (config.ai && config.ai.enabled ? 'provider' : 'none');
  if (!hostMode) {
    config = await ensureAiSettings(config);
    // ...and make sure the user agreed to send task/commit data to that provider (asked once)
    config = await ensureAiConsent(config);
  }
  // May the AI try to resolve cherry-pick conflicts? (--ai-resolve / --no-ai-resolve, else asked once)
  // --plan creates nothing: no run directory, no provider call, no remote
  const aiGate = planMode
    ? { available: false, budget: { calls: 0 }, capabilities: null, authorized: async () => false }
    : await createAiConflictGate({ options, config, onEvent: events.emit });
  // How this run was started, so --resume can start it again
  if (aiGate.host && !planMode) {
    const { writeRunFile } = require('./host-run');
    let repoRoot;
    try {
      repoRoot = String(await createGit().raw(['rev-parse', '--show-toplevel'])).trim();
    } catch {
      repoRoot = null;
    }
    writeRunFile({ runId: aiGate.host.runId, runDir: aiGate.host.runDir, repoRoot, options, answers: answersFile });
  }
  // MR titles and descriptions never go to the agent: they use the template
  if (hostMode) config = { ...config, ai: { ...config.ai, enabled: false } };
  // MR options of this run: they win over release.mrSquash / release.mrRemoveSourceBranch, and add to the title and the description
  const mrExtras = buildMrExtras(options);
  // Trailers and hook environment of the commits, per task (see git/commit-context.js)
  const commitSpecs = { trailers: parseTaskSpecs(options.commitTrailer, '--commit-trailer'), env: parseTaskSpecs(options.commitEnv, '--commit-env') };
  if (options.mrSquash !== undefined || options.mrRemoveSourceBranch !== undefined) {
    config = { ...config, release: { ...config.release, ...(options.mrSquash !== undefined ? { mrSquash: options.mrSquash } : {}), ...(options.mrRemoveSourceBranch !== undefined ? { mrRemoveSourceBranch: options.mrRemoveSourceBranch } : {}) } };
  }
  const hostLabel = `the invoking agent${aiGate.hostAgent ? ` (${aiGate.hostAgent})` : ''}`;

  // Dry run: everything happens locally; nothing is pushed and no MR is created (--dry-run or release.dryRun)
  const dryRun = Boolean(options.dryRun || config.release.dryRun);
  // Host mode never pushes nor opens an MR unless --push says so
  const noRemote = planMode || dryRun || (hostMode && options.push !== true);
  if (dryRun) logger.warn('Dry run: branches are created locally, but nothing is pushed and no merge request is opened.');

  // Preflight: make sure we have a valid GitLab token before doing any GitLab work
  if (hostMode && !dryRun && !planMode && options.push !== true) logger.warn('Host mode: nothing is pushed and no merge request is opened unless you pass --push.');
  if (config.release.autoCreateMR && !noRemote) {
    await gitlab.ensureAuthenticated(config);
  }

  // If a GitLab token is configured (or entered just above), reuse it to authenticate git
  // fetch/pull/push against origin too, so an HTTPS remote doesn't prompt for a username/password
  // on every git operation for the rest of this run.
  if (!noRemote) await configureGitCredentials(config);

  // Release checks out and pulls the staging branch, so make sure it exists before touching anything
  await assertStagingBranchExists(config.git.stagingBranch);

  // Get branches to process. Every source branch is listed once up front: local ones (by default)
  // plus origin's, the fallback for branches that don't exist locally.
  let branches = [];
  const sourceMode = resolveSourceMode(options, config);
  const catalog = await getBranchCatalog(config.git.branchPrefix, sourceMode);
  const branchNames = [...catalog.keys()].sort();
  // Which of several branches for one task ID contains all the tagged commits of the others
  const compareBranches = async (taskId, names) => {
    try {
      const candidates = names.map(name => ({
        name,
        ref: sourceMode === 'local' && catalog.get(name) && catalog.get(name).local ? name : `origin/${name}`
      }));
      return await findSupersetBranch(taskId, candidates, config.git.stagingBranch);
    } catch (error) {
      logger.warn(`Could not compare the branches of ${taskId}: ${error.message}`);
      return {};
    }
  };

  if (options.file) {
    // Parse branches from file
    try {
      const branchList = parseBranchListFile(options.file);
      logger.info(`Loaded ${branchList.length} task(s) from file, resolving real branch names...`);
      branches = await resolveTasksToBranches(branchList, config.git.branchPrefix, branchNames, sourceMode, compareBranches);
    } catch (error) {
      logger.error(error.message);
      return;
    }
  } else if (branchEntries) {
    // Comma-separated list: each entry may be a bare task ID ("PB-123", resolved to its real
    // branch) or a full branch name ("feature/PB-123-list-user"), optionally with "[hash,...]"
    const resolved = await resolveTasksToBranches(
      branchEntries.filter(e => isTaskId(e.name)).map(e => ({ taskId: e.name, extraCommits: e.extraCommits })),
      config.git.branchPrefix,
      branchNames,
      sourceMode,
      compareBranches
    );

    const proposals = proposeTaskIds(branchEntries.map(e => e.name), config.git.branchPrefix);
    for (const entry of branchEntries) {
      if (isTaskId(entry.name)) {
        branches.push(resolved.find(b => b.taskId === entry.name.toUpperCase()));
      } else {
        const info = await branchInfoFromName(entry.name, config, { proposals });
        if (info) {
          if (!catalog.has(info.branchName)) {
            info.missingReason = await describeMissingBranch(info, branchNames, config.git.branchPrefix, sourceMode);
          }
          if (entry.extraCommits.length > 0) {
            info.extraHashes = [...entry.extraCommits];
          }
          branches.push(info);
        }
      }
    }
  } else {
    // Feature 2: use branches saved in configuration when present; otherwise select interactively
    const savedBranches = Array.isArray(config.release && config.release.branches)
      ? config.release.branches
      : [];

    let selectedBranches = [];

    if (savedBranches.length > 0) {
      const { useSaved } = await inquirer.prompt([
        {
          type: 'confirm',
          name: 'useSaved',
          message: `Use ${savedBranches.length} branch(es) saved in configuration? (${savedBranches.join(', ')})`,
          default: true
        }
      ]);

      if (useSaved) {
        for (const saved of savedBranches) {
          if (catalog.has(saved)) {
            selectedBranches.push(saved);
          } else {
            logger.warn(`Saved branch no longer exists ${describeLocation(sourceMode)}: ${saved} (skipped)`);
          }
        }

        if (selectedBranches.length === 0) {
          logger.warn(`No saved branches still exist ${describeLocation(sourceMode)}; falling back to interactive selection`);
        }
      }
    } else {
      logger.info('No branches saved in configuration yet; select them interactively');
    }

    if (selectedBranches.length === 0) {
      selectedBranches = await selectBranchesInteractively(config.git.branchPrefix, branchNames);
      if (selectedBranches.length === 0) {
        logger.warn('No branches selected');
        return;
      }

      const { saveSelection } = await inquirer.prompt([
        {
          type: 'confirm',
          name: 'saveSelection',
          message: 'Save this branch selection as default in configuration?',
          default: true
        }
      ]);

      if (saveSelection) {
        if (!config.release || typeof config.release !== 'object') {
          config.release = {};
        }
        config.release.branches = selectedBranches;
        saveConfig(config);
        logger.success(`Saved ${selectedBranches.length} branch(es) to configuration`);
      }
    }

    const proposals = proposeTaskIds(selectedBranches, config.git.branchPrefix);
    branches = [];
    for (const branch of selectedBranches) {
      const info = await branchInfoFromName(branch, config, { proposals });
      if (info) branches.push(info);
    }
  }

  // Decide which ref each branch is released from: the local branch or origin's copy
  await attachSourceRefs(branches, catalog, sourceMode);
  attachExtraHashes(branches, commitsByTask);
  attachTitles(branches, titlesByTask);

  // Branch info for a task found as a dependency of another one (same lookup as the requested ones)
  const buildBranchInfoForTask = async (taskId) => {
    const [info] = await resolveTasksToBranches([{ taskId }], config.git.branchPrefix, branchNames, sourceMode, compareBranches);
    await attachSourceRefs([info], catalog, sourceMode);
    attachExtraHashes([info], commitsByTask);
    attachTitles([info], titlesByTask);
    return info;
  };

  // Process each branch
  const releaseStatus = new ReleaseStatus();
  // After an MR is created: does GitLab say it conflicts with its target? Reported as a note and a "finding" event (never blocks:
  // the MR exists already, and fixing it is for a person: merge or rebase the target into the release branch, no force-push).
  const reportMrConflict = async (taskId, mr, targetBranch) => {
    if (!mr || !mr.iid) return;
    try {
      const result = await gitlab.getMergeRequestConflict(config, mr.iid);
      if (result.state !== 'conflict') return;
      const detail = `the merge request conflicts with ${targetBranch}: GitLab cannot merge it as it is (${mr.url}); a person has to bring ${targetBranch} into the release branch and resolve it`;
      releaseStatus.addNote(taskId, `[mr-conflict] ${detail}`);
      logger.warn(`${taskId}: [mr-conflict] ${detail}`);
      events.emit({ event: 'finding', task: taskId, check: 'mr-conflict', severity: 'warn', status: 'real', confirmed: false, detail, url: mr.url });
    } catch (error) {
      logger.warn(`${taskId}: could not check whether the MR conflicts with ${targetBranch}: ${error.message}`);
    }
  };
  // Release branches this run produced, by task: a dependent task is stacked on them (its MR targets the base's release branch)
  const releasedBranches = new Map();
  const branchHasFile = (branch, file) => git.raw(['cat-file', '-e', `${branch}:${file}`]).then(() => true, () => false);
  let projectMembers = null;
  // Release branches created in this run that ended up with nothing worth keeping (conflict,
  // skipped, error): they were never pushed and equal staging, so they're deleted at the end
  const emptyBranches = [];
  let toolsDisclosed = false;
  // The branch being processed right now, while it's still local-only; if Ctrl+C interrupts it
  // midway, it's unfinished and unpushed, so it's discarded too
  let unfinishedBranch = null;

  // What to do when a task's conflict is explained by other unreleased work: ask (default),
  // --with-dependencies (release them) or --no-dependencies (report the task as BLOCKED)
  const dependencyMode = options.withDependencies ? 'yes' : (options.dependencies === false ? 'no' : 'ask');
  const maxDepth = resolveMaxDependencyDepth(options, config);
  // Commit closure: besides the commits that carry the task ID, those its code depends on (see
  // git/closure.js). --no-closure (or --no-dependencies) keeps the tagged commits only; with
  // --with-dependencies the defaults are taken without asking.
  const defaultClosureMode = options.closure === false || dependencyMode === 'no' ? 'off' : dependencyMode;
  // When a series fails (renamed trees, missing intermediate states): apply the final state of the
  // task's files instead? --snapshot yes, --no-snapshot no, else asked once per task
  const snapshotMode = options.snapshot === true ? 'yes' : (options.snapshot === false ? 'no' : 'ask');
  // The develop arbiter: when on (release.useArbiter, --arbiter), what that branch holds for each conflict region
  // goes into every conflict handed to the AI or the invoking agent. --no-arbiter turns it off for the run.
  const arbiterBranch = resolveArbiterBranch(options, config);
  // --orphan-to-resolver / --no-orphan-to-resolver override release.orphanToResolver for this run (see git/conflict-resolution)
  if (options.orphanToResolver !== undefined) config.release.orphanToResolver = Boolean(options.orphanToResolver);
  // Default strategy: the unit of selection is the FILE (owned files + only the task's hunks of shared ones).
  // --by-commits (or --no-closure, or -l) keeps the commit-by-commit series
  const defaultStrategy = options.byCommits || options.closure === false || options.listBranches ? 'commits' : 'files';
  const closureDepth = Number.isInteger(config.release.closureMaxDepth) ? config.release.closureMaxDepth : 2;
  const closureHubThreshold = Number.isInteger(config.release.closureHubThreshold) ? config.release.closureHubThreshold : 15;
  const closureOwnedPercent = Number.isInteger(config.release.closureOwnedPercent) ? config.release.closureOwnedPercent : 50;
  const git = createGit();
  const isKnownTask = async (taskId) => (await resolveBranchNameForTaskId(taskId, branchNames, config.git.branchPrefix)).length > 0;

  const plans = [];
  // Cleanup (return to the starting branch, delete empty release branches) runs when the loop
  // ends, if it throws, and on Ctrl+C
  // The same event as the end-of-run summary; also sent when a stopper (no answer, no agent) ends the run after some tasks finished
  let mergeOrderReport = null;
  const language = (config.release && config.release.mrLanguage) === 'es' ? 'es' : 'en';
  const buildMergeOrderReport = async () => {
    if (planMode) return null;
    const results = releaseStatus.getSummary().results;
    if (!results.some(result => result.mrLink)) return null;
    try {
      const lookup = !noRemote && gitlab.getToken(config)
        ? { getMr: (iid) => gitlab.getMergeRequest(config, iid), findBySource: (branch) => gitlab.findMergeRequestsBySourceBranch(config, branch) }
        : null;
      const collected = await mergeOrder.collectMergeRequests({ results, lookup, stagingBranch: config.git.stagingBranch });
      if (collected.nodes.length === 0) return null;
      const order = mergeOrder.buildMergeOrder({ nodes: collected.nodes, stagingBranch: config.git.stagingBranch, verified: collected.verified });
      const markdown = mergeOrder.render(order, language);
      let file = null;
      const target = options.mergeOrderFile || (options.file ? path.join(path.dirname(path.resolve(options.file)), `${path.basename(options.file, path.extname(options.file))}-resultado.md`) : null);
      if (target) {
        fs.writeFileSync(path.resolve(target), markdown, 'utf8');
        file = path.resolve(target);
      }
      return { verified: collected.verified, markdown, file, chains: order.chains.length, independents: order.independents.length };
    } catch (error) {
      logger.warn(`Could not build the merge order: ${error.message}`);
      return null;
    }
  };
  const summaryEvent = () => {
    const summary = releaseStatus.getSummary();
    return {
      event: 'summary',
      ...(mergeOrderReport ? { mergeOrder: mergeOrderReport } : {}),
      counts: { total: summary.total, procede: summary.procede, noProcede: summary.noProcede, conflict: summary.conflict, skipped: summary.skipped, blocked: summary.blocked, aiResolved: summary.aiResolved },
      results: summary.results.map(result => ({ task: result.taskId, branch: result.branch, status: result.status, mrLink: result.mrLink, reason: result.reason, conflicts: result.conflicts, questions: result.questions, needsHuman: result.needsHuman, partial: result.partial, notes: result.notes, review: result.review }))
    };
  };
  try {
  await runInterruptible(async (signal) => {
    const outcome = (status, branch = null, mrLink = null) => ({ status, branch, mrLink });

    // Releases one task and returns { status, branch, mrLink }. With `baseOwner` the release branch
    // is stacked on a dependency's release branch (and its MR targets it) instead of staging.
    // When the cherry-pick conflicts because the task builds on other unreleased work, and the user
    // agrees, those dependencies are released first (recursively, `chain` guards against cycles
    // and `depth` against runaway chains) and the task is retried on top of them.
    const processTaskInner = async (branchInfo, { chain = [], depth = 0, baseOwner = null, extraCommits = [] } = {}) => {
      const { taskId } = branchInfo;
      answers.setTask(taskId);
      // A task that failed halfway must not leave staged files behind for this one (the run began on a clean tree)
      if (!planMode) {
        const leftovers = await discardTrackedChanges();
        if (leftovers.length > 0) logger.warn(`Dropped ${leftovers.length} uncommitted file(s) left by the previous task before starting ${taskId}`);
      }
      // A branch released as a whole (it had no task ID) takes every commit it has, no tag filter: so no
      // file ownership and no closure, which both work from the task's tagged commits
      const strategy = branchInfo.wholeBranch ? 'commits' : defaultStrategy;
      const closureMode = branchInfo.wholeBranch ? 'off' : defaultClosureMode;
      const stagingBranch = config.git.stagingBranch;
      const expectedBranch = releaseBranchFor(branchInfo, config.git.branchPrefix);
      let createdBranch = null;

      if (branchInfo.missingReason) {
        if (planMode) {
          plans.push({ task: taskId, sourceBranch: branchInfo.branchName, status: 'no-branch', reason: branchInfo.missingReason, commits: [], expectedConflicts: [], checks: {} });
          return outcome('PLANNED');
        }
        logger.error(branchInfo.missingReason);
        releaseStatus.markNoProcede(taskId, expectedBranch, [branchInfo.missingReason]);
        return outcome('NO PROCEDE');
      }

      // Release branches this one is stacked on, nearest last; `base` is the one to branch from
      const stacked = baseOwner ? [baseOwner] : [];
      let base = baseOwner ? baseOwner.branch : null;
      // --base: stack this release on an existing release branch (its MR targets it and says "Depends on")
      if (!baseOwner && options.base) {
        const wanted = String(options.base).replace(/^origin\//, '');
        const found = /^[0-9a-f]{40,64}$/.test(String(await git.raw(['rev-parse', '--verify', '--quiet', `origin/${wanted}^{commit}`]).catch(() => '')).trim());
        if (!found) {
          const reason = `--base ${wanted}: that branch was not found on origin`;
          if (planMode) {
            plans.push({ task: taskId, sourceBranch: branchInfo.branchName, status: 'no-branch', reason, commits: [], expectedConflicts: [], checks: {} });
            return outcome('PLANNED');
          }
          logger.error(reason);
          releaseStatus.markNoProcede(taskId, expectedBranch, [reason]);
          return outcome('NO PROCEDE');
        }
        base = wanted;
        stacked.push({ taskId: ((wanted.match(/[A-Z]+-[A-Z]*\d[A-Z0-9]*/i) || [wanted])[0]).toUpperCase(), branch: wanted, mrLink: null });
        releaseStatus.addNote(taskId, `Stacked on ${wanted} (--base)`);
      }

      // Is somebody already releasing this task? (release/*<ID>* on origin, open or merged MRs)
      // (not for a branch released as a whole: its ID, if any, was only borrowed for the MR; the name clash is checked when the branch is created)
      const existing = branchInfo.wholeBranch
        ? { action: 'proceed' }
        : await checkExistingRelease({ branchInfo, config, git, mode: options.ignoreExisting ? 'ignore' : 'ask' });
      if (existing.action === 'abort') {
        if (planMode) {
          plans.push({ task: taskId, sourceBranch: branchInfo.branchName, sourceRef: branchInfo.sourceRef || null, releaseBranch: expectedBranch, status: 'skipped', reason: existing.reason, existingRelease: { action: existing.action, reason: existing.reason }, commits: [], expectedConflicts: [], checks: {} });
          return outcome('PLANNED');
        }
        logger.warn(`${taskId}: ${existing.reason}. Nothing was created.`);
        releaseStatus.markSkipped(taskId, expectedBranch, existing.reason);
        return outcome('SKIPPED');
      }
      if (existing.action === 'use-base') {
        logger.info(`${taskId}: stacking on the existing release branch ${existing.base}`);
        const entry = { taskId, branch: existing.base, mrLink: existing.mrLink };
        stacked.push(entry);
        base = existing.base;
      }
      if (signal.interrupted) return outcome('INTERRUPTED');
      const handled = new Set([taskId]);
      const seenUntagged = new Set();

      try {
        // Pick the commits first: it may prompt, and an invalid commit hash should fail before
        // any release branch is created. Only commits tagged "[taskId]" that aren't on staging,
        // plus — if the user agrees — the ones mentioning the task without following the
        // convention, plus any given by hash (or chosen as dependencies of another task).
        let commits = options.listBranches ? null : await selectTaskCommits(branchInfo, config, releaseStatus);
        if (signal.interrupted) return outcome('INTERRUPTED');
        if (commits && extraCommits.length > 0) {
          commits = await addCommits(branchInfo, commits, extraCommits, stagingBranch);
        }
        // The task's closure: what its code depends on belongs to it even without its ID
        let closure = null;
        if (commits && closureMode !== 'off' && strategy === 'commits') {
          const expanded = await expandCommitsWithClosure({
            branchInfo, commits, explicitHashes: [...(branchInfo.extraHashes || []), ...extraCommits.map(commit => commit.hash)],
            stagingBranch, mode: closureMode, maxDepth: closureDepth, releaseStatus, git,
            hubThreshold: closureHubThreshold, ownedPercent: closureOwnedPercent, all: Boolean(options.closureAll)
          });
          commits = expanded.commits;
          closure = expanded.closure;
        }
        if (signal.interrupted) return outcome('INTERRUPTED');
        // --plan stops here: everything it needs is known and nothing was created
        if (planMode) {
          plans.push(await buildTaskPlan({ git, cwd: process.cwd(), branchInfo, commits, closure, strategy, stagingBranch, existing, expectedBranch, config, base, lookupMrs: gitlab.getToken(config) ? (branch) => gitlab.findMergeRequestsBySourceBranch(config, branch) : null, commitContext: contextForTask(taskId, commitSpecs), commitHooks: detectCommitHooks(process.cwd()) }));
          return outcome('PLANNED');
        }

        // Strategy commits: what the selected commits reference that only unreleased work adds stops the task here, before any
        // branch exists (the files strategy asks the same question after computing the ownership)
        if (commits && closure && (closure.unresolved || []).length > 0 && dependencyMode !== 'yes') {
          const needs = await filterNeedsNotOnBase({ git, base, needs: closure.unresolved.map(item => ({ kind: item.kind, name: item.name, file: item.file, expected: item.expected })) });
          const probe = await analyzePrerequisites({ git, sourceRef: branchInfo.sourceRef || `origin/${branchInfo.branchName}`, stagingBranch, taskId, needs, releasePrefix: config.git.branchPrefix.release || 'release/' });
          if (probe && probe.needs.some(item => item.introducedBy)) {
            const prerequisite = await resolvePrerequisites({
              ownership: { needs }, git, sourceRef: branchInfo.sourceRef || `origin/${branchInfo.branchName}`, stagingBranch, taskId,
              mode: dependencyMode, isKnownTask, releasePrefix: config.git.branchPrefix.release || 'release/', releaseStatus
            });
            if (prerequisite.kind === 'stop') {
              const first = (prerequisite.analysis.closest && prerequisite.analysis.branches.find(item => item.branch === prerequisite.analysis.closest[0])) || prerequisite.analysis.branches[0];
              const target = prerequisite.analysis.releases[0] || (first && first.branch);
              releaseStatus.markBlocked(taskId, expectedBranch, target ? [{ taskId: (first && first.taskId) || target, branch: target }] : [], prerequisite.reason);
              return outcome('BLOCKED', expectedBranch);
            }
          }
        }

        // Missing prerequisites found while resolving conflicts are searched in the source history
        // and added once (one question per task), restarting the series with the enlarged set
        const missingState = {};
        let missingRounds = 0;
        // Accepted missing commits: enlarge the set, drop the local attempt; the caller then retries
        const applyMissingCommits = async (missing) => {
          missingRounds++;
          commits = await addCommits(branchInfo, commits, missing.added, stagingBranch);
          if (closure) {
            const order = new Map(commits.map((commit, position) => [commit.hash, position]));
            closure.entries = [...closure.entries, ...missing.additions.map(entry => ({ ...entry, selected: true }))].sort((a, b) => order.get(a.hash) - order.get(b.hash));
          }
          await discardReleaseBranch(createdBranch, base || stagingBranch);
          createdBranch = null;
          unfinishedBranch = null;
          logger.info(`Restarting ${taskId} with ${commits.length} commit(s)`);
        };

        // The commit-by-commit series failed: offer the final state of the task's files instead (see
        // git/snapshot.js). Returns a cherry-pick-like result when it worked, else null (the attempt
        // is left on the release branch for the caller to report and discard).
        // Host mode: tell the agent where the release is (its requests carry repo.*)
        const setHostContext = async (branch) => {
          if (!aiGate.host) return;
          const sourceRef = branchInfo.sourceRef || `origin/${branchInfo.branchName}`;
          let sourceTip;
          try {
            sourceTip = String(await git.raw(['rev-parse', sourceRef])).trim();
          } catch {
            sourceTip = null;
          }
          aiGate.host.setContext({ task: taskId, releaseBranch: branch, baseRef: base || `origin/${stagingBranch}`, sourceRef, sourceTip, worktree: process.cwd() });
        };
        // A partial ownership release (some files resolved, some pending): keep the local branch for a person or a
        // second run to finish? --keep-on-conflict / --no-keep-on-conflict, else asked (default yes). Never pushed.
        const keepPartialBranch = async (result) => {
          if (!result || !result.partial) return false;
          let keep = options.keepOnConflict;
          if (keep === undefined) {
            ({ keepOnConflict: keep } = await inquirer.prompt([{
              type: 'confirm', name: 'keepOnConflict', default: true,
              message: `Keep the local branch ${createdBranch} with the files already resolved (nothing is pushed)?`
            }]));
          }
          if (keep) logger.info(`${createdBranch} is kept locally with the resolved files; the pending ones are left as on ${base || stagingBranch}`);
          return Boolean(keep);
        };
        let snapshotTried = strategy === 'files';
        let ownershipPlan = null;
        let ownershipAsked = false;
        let includeFiles = [];
        let prerequisitesHandled = false;
        // In 'ask' mode it is only offered when a plain text conflict doesn't explain the failure:
        // a renamed/deleted file, or prerequisites that don't exist on the base. --snapshot always tries.
        const maybeSnapshot = async (why, plausible) => {
          if (options.listBranches || snapshotMode === 'no' || snapshotTried || !commits || commits.length === 0) return null;
          if (snapshotMode === 'ask' && !plausible) return null;
          snapshotTried = true;
          logger.warn(`${taskId}: applying its ${commits.length} commit(s) one by one failed (${why}).`);
          let accepted = snapshotMode === 'yes';
          if (!accepted) {
            ({ useSnapshot: accepted } = await inquirer.prompt([{
              type: 'confirm', name: 'useSnapshot', default: false,
              message: `Apply the final state of the files of ${taskId} instead of its commit series (snapshot strategy)?`
            }]));
          }
          if (!accepted) return null;

          await discardReleaseBranch(createdBranch, base || stagingBranch);
          const fresh = await createReleaseBranch(branchInfo.branchName, stagingBranch, config.git.branchPrefix, { baseBranch: base, releaseName: expectedBranch });
          if (!fresh.success) {
            throw new GitError(`Could not recreate ${fresh.branch} for the snapshot: ${fresh.reason}`);
          }
          createdBranch = fresh.branch;
          await setHostContext(createdBranch);
          unfinishedBranch = createdBranch;

          const useAi = aiGate.available && await aiGate.authorized();
          const limits = limitsFromConfig(config, aiGate.capabilities);
          const resolveFile = useAi
            ? ({ filePath, input, done }) => resolveFileWithAi({
              git, cwd: process.cwd(), filePath, input, complete: aiGate.complete, budget: aiGate.budget, limits,
              verifyCommands: config.release.verifyCommands || [], done, what: 'snapshot'
            })
            : null;
          const applied = await applySnapshot({
            git, cwd: process.cwd(), sourceRef: branchInfo.sourceRef || `origin/${branchInfo.branchName}`, stagingBranch, taskId,
            baseBranch: base || stagingBranch, selected: commits, closure, resolveFile, arbiterBranch
          });
          if (!applied.success) {
            logger.warn(`Snapshot failed: ${applied.reason}`);
            releaseStatus.addNote(taskId, `The snapshot strategy was tried and failed: ${applied.reason}`);
            await git.raw(['reset', '--hard', 'HEAD']);
            return null;
          }
          logger.success(`${taskId}: snapshot applied (${applied.files.length} file(s))`);
          return {
            success: true,
            commitsCherryPicked: 1,
            commitsAlreadyApplied: 0,
            conflicts: [],
            commits,
            aiResolved: applied.aiEntries.length > 0 ? [{ commit: 'snapshot', message: `final state of ${taskId}'s files`, files: applied.aiEntries, by: aiGate.host ? hostLabel : undefined }] : [],
            snapshot: { files: applied.files.length, wiring: applied.wiring }
          };
        };

        // Code this release needs and does not carry: FIRST look for a release branch that already has it (of this run, or on origin;
        // its MR is what this one waits for), else release first the branch that introduces it. Used before the branch exists (file
        // ownership) and after the series (a referenced file that is missing), so a release is never BLOCKED while a release that fixes
        // it exists. `needs`: [{ file, kind, name, expected }]. Returns { analysis, foundation } (stack on it), { analysis, blocked }
        // (the dependency was released first and failed) or { analysis } when nothing provides it.
        const locateFoundation = async (needs) => {
          const analysis = await analyzePrerequisites({ git, sourceRef: branchInfo.sourceRef || `origin/${branchInfo.branchName}`, stagingBranch, taskId, needs, isKnownTask, releasePrefix: config.git.branchPrefix.release || 'release/' });
          const wanted = [...new Set(needs.map(item => item.expected))];
          // The release branch (of this run, or already on origin) that carries the most of what the task needs; the rest is taken along
          const stackable = async () => {
            const already = new Set(stacked.map(item => item.branch));
            const own = [...releasedBranches.values()].reverse().map(item => ({ ...item, ref: item.branch }));
            // release branches on origin (a file-ownership release is a NEW commit: it does not contain the original commits, so look at the files)
            const recent = (await git.raw(['for-each-ref', '--sort=-committerdate', '--count=40', '--format=%(refname:short)', `refs/remotes/origin/${config.git.branchPrefix.release || 'release/'}`]).catch(() => '')).split('\n').map(line => line.trim().replace(/^origin\//, '')).filter(Boolean);
            const remote = [...new Set([...(analysis.carriers || []), ...recent])].filter(name => !own.some(item => item.branch === name)).map(name => ({ taskId: ((name.match(/[A-Z]+-[A-Z]*\d[A-Z0-9]*/i) || [name])[0]).toUpperCase(), branch: name, mrLink: null, ref: `origin/${name}` }));
            let best = null;
            for (const candidate of [...own, ...remote]) {
              if (already.has(candidate.branch)) continue;
              const has = await Promise.all(wanted.map(file => branchHasFile(candidate.ref, file)));
              const covered = has.filter(Boolean).length;
              if (covered > 0 && (!best || covered > best.covered)) best = { ...candidate, covered, remaining: wanted.filter((_, index) => !has[index]) };
            }
            return best;
          };
          let foundation = await stackable();
          if (!foundation && depth < maxDepth) {
            const requested = (analysis.closest || []).concat(analysis.branches.map(item => item.branch))
              .map(name => branches.find(info => info.branchName === name && info.taskId !== taskId && !chain.includes(info.taskId) && !releasedBranches.has(info.taskId)))
              .find(Boolean);
            if (requested) {
              logger.header(`Dependency of ${taskId}: ${requested.taskId}`);
              const baseResult = await processTask(requested, { chain: [...chain, taskId], depth: depth + 1, baseOwner: stacked.length > 0 ? stacked[stacked.length - 1] : null });
              if (signal.interrupted) return { analysis };
              handled.add(requested.taskId);
              answers.setTask(taskId);
              foundation = await stackable();
              if (!foundation) {
                return { analysis, blocked: { reason: `Depends on ${requested.taskId}, which ended ${baseResult.status}`, dependency: { taskId: requested.taskId, branch: baseResult.branch, status: baseResult.status } } };
              }
            }
          }
          if (foundation && !foundation.mrLink && !noRemote && config.release.autoCreateMR) {
            // a release of an earlier run: its MR is what the dependent one must wait for
            try {
              const open = (await gitlab.findMergeRequestsForTask(config, foundation.taskId)).find(mr => mr.sourceBranch === foundation.branch && mr.state === 'opened');
              if (open) foundation.mrLink = open.url;
            } catch (error) {
              logger.warn(`Could not look up the MR of ${foundation.branch}: ${error.message}`);
            }
          }
          return { analysis, foundation };
        };
        // Stacks this release on `foundation` (its MR will target it and say "Depends on"); returns what it does not have
        const stackOn = (foundation) => {
          logger.info(`${taskId} needs what ${foundation.taskId} adds: stacking its release on ${foundation.branch}`);
          releaseStatus.addNote(taskId, `Stacked on ${foundation.taskId} (${foundation.branch}): it needs code that release adds`);
          stacked.push({ taskId: foundation.taskId, branch: foundation.branch, mrLink: foundation.mrLink });
          base = foundation.branch;
          return foundation.remaining;
        };

        for (;;) {
          // File ownership: what the task owns, decided read-only before any branch is created
          if (strategy === 'files' && commits && commits.length > 0) {
            ownershipPlan = await planOwnership({
              git, sourceRef: branchInfo.sourceRef || `origin/${branchInfo.branchName}`, stagingBranch, taskId, seeds: commits,
              mode: ownershipAsked ? 'yes' : closureMode, ask: true, includeFiles
            });
            ownershipAsked = true;
            // Stacked on a base (--base, or a release of this run): what it already carries is not missing
            if (base && ownershipPlan.ownership && ownershipPlan.ownership.needs) {
              ownershipPlan.ownership.needs = await filterNeedsNotOnBase({ git, base, needs: ownershipPlan.ownership.needs });
            }
            if (!ownershipPlan.accepted) {
              releaseStatus.markNoProcede(taskId, expectedBranch, ['The file list was declined']);
              return outcome('NO PROCEDE', expectedBranch);
            }
            // What the task's hunks reference but only other work adds: decided before anything is created
            if (!prerequisitesHandled && ownershipPlan.ownership.needs && ownershipPlan.ownership.needs.length > 0) {
              // The prerequisite is on a release that already exists, or is another task of this run: stack this one on its release branch
              if (dependencyMode !== 'no') {
                const located = await locateFoundation(ownershipPlan.ownership.needs);
                if (signal.interrupted) return outcome('INTERRUPTED');
                if (located.blocked) {
                  logger.error(`${taskId}: ${located.blocked.reason}`);
                  releaseStatus.markBlocked(taskId, expectedBranch, [located.blocked.dependency], located.blocked.reason);
                  return outcome('BLOCKED', expectedBranch);
                }
                if (located.foundation) {
                  const remaining = stackOn(located.foundation);
                  prerequisitesHandled = true;
                  if (remaining.length > 0) {
                    logger.info(`  not on ${located.foundation.branch}, taken along with ${taskId}: ${remaining.slice(0, 5).join(', ')}${remaining.length > 5 ? ', ...' : ''}`);
                    releaseStatus.addNote(taskId, `Took along ${remaining.length} file(s) the base release does not have: ${remaining.slice(0, 5).join(', ')}${remaining.length > 5 ? ', ...' : ''}`);
                    includeFiles = remaining;
                  }
                  continue;
                }
              }
              const prerequisite = await resolvePrerequisites({
                ownership: ownershipPlan.ownership, git, sourceRef: branchInfo.sourceRef || `origin/${branchInfo.branchName}`, stagingBranch, taskId,
                mode: dependencyMode, isKnownTask, releasePrefix: config.git.branchPrefix.release || 'release/', releaseStatus
              });
              prerequisitesHandled = true;
              if (prerequisite.kind === 'stop') {
                const first = (prerequisite.analysis.closest && prerequisite.analysis.branches.find(item => item.branch === prerequisite.analysis.closest[0])) || prerequisite.analysis.branches[0];
                const target = prerequisite.analysis.releases[0] || (first && first.branch);
                releaseStatus.markBlocked(taskId, expectedBranch, target ? [{ taskId: (first && first.taskId) || target, branch: target }] : [], prerequisite.reason);
                return outcome('BLOCKED', expectedBranch);
              }
              if (prerequisite.kind === 'include') {
                includeFiles = prerequisite.files;
                continue;
              }
            }
          }
          if (signal.interrupted) return outcome('INTERRUPTED');
          // Create release branch
          const releaseBranch = await createReleaseBranch(
            branchInfo.branchName,
            stagingBranch,
            config.git.branchPrefix,
            { baseBranch: base, releaseName: expectedBranch }
          );

          if (!releaseBranch.success) {
            releaseStatus.markNoProcede(taskId, releaseBranch.branch, [releaseBranch.reason]);
            return outcome('NO PROCEDE', releaseBranch.branch);
          }
          createdBranch = releaseBranch.branch;
          await setHostContext(createdBranch);
          unfinishedBranch = createdBranch;
          if (signal.interrupted) return outcome('INTERRUPTED');

          if (options.listBranches) {
            // -l: skip cherry-pick entirely. The release branch is left identical to staging —
            // it's only a reserved name for this task — and the MR is opened straight from the
            // original source branch into staging, so GitLab (not this tool) does the actual merge.
            let mrLink = null;
            if (noRemote) {
              logger.info(`${dryRun ? 'dry run' : 'host mode (no --push)'}: would push ${releaseBranch.branch} and open MR to ${stagingBranch}`);
            } else if (config.release.autoCreateMR) {
              try {
                await pushBranch(releaseBranch.branch);
                unfinishedBranch = null;
                if (signal.interrupted) return outcome('INTERRUPTED');

                if (!projectMembers) {
                  projectMembers = await gitlab.getProjectMembers(config);
                }
                const reviewers = await selectReviewer(projectMembers, config.release);
                if (signal.interrupted) return outcome('INTERRUPTED');

                // Commits are only read to build the MR description text, nothing is cherry-picked
                // here — so merge commits are kept in the list instead of being excluded/warned
                // about as "can't cherry-pick a merge", which wouldn't apply in this mode.
                const listed = await getCommitsToCherryPick(branchInfo.branchName, taskId, stagingBranch, {
                  excludeMerges: false,
                  sourceRef: branchInfo.sourceRef
                });

                const mr = await createMR(config, {
                  sourceBranch: branchInfo.branchName,
                  targetBranch: stagingBranch,
                  taskId: branchInfo.hasTaskId === false ? null : taskId,
                  description: branchInfo.description,
                  commits: listed,
                  reviewers,
                  members: projectMembers,
                  ...mrExtras
                });
                mrLink = mr.url;
                await reportMrConflict(taskId, mr, stagingBranch);
              } catch (error) {
                if (signal.interrupted) return outcome('INTERRUPTED');
                if (answers.isRunStopper(error)) throw error;
                logger.warn(`Failed to create MR: ${error.message}`);
              }
            }

            releaseStatus.markProcede(taskId, releaseBranch.branch, mrLink);
            unfinishedBranch = null;
            logger.success(`${taskId} completed successfully (no cherry-pick — MR opened from ${branchInfo.branchName})`);
            return outcome('PROCEDE', releaseBranch.branch, mrLink);
          }

          // When a commit conflicts the cherry-pick is left in progress for this callback: the
          // dependency flow gets the first say (other unreleased work may explain the conflict),
          // then — only if the user authorized it — the AI tries to resolve the files
          const resolveConflict = async ({ commits: picked, index, files }) => {
            if (!aiGate.available || options.listBranches) return null;
            const explained = await dependenciesExplainConflict({
              branchInfo, commits: picked, conflictFiles: files, depth, maxDepth, handled, seenUntagged, stagingBranch, isKnownTask, git
            });
            if (explained || !(await aiGate.authorized())) return null;
            return resolveCommitConflicts({
              git, cwd: process.cwd(), config, taskId, baseBranch: base || stagingBranch,
              commits: picked, index, complete: aiGate.complete, budget: aiGate.budget, closure, capabilities: aiGate.capabilities, arbiterBranch
            });
          };
          // The AI step shared by every strategy: only when authorized (--ai-resolve / the one-time gate)
          const applyByFiles = async () => {
            const useAi = aiGate.available && await aiGate.authorized();
            if (useAi && aiGate.capabilities && aiGate.capabilities.warnings.length > 0) releaseStatus.addNote(taskId, `AI model notice: ${aiGate.capabilities.warnings.join('; ')}`);
            // Native tool calling or the JSON protocol: the model investigates (read-only) before it answers
            const mode = aiGate.capabilities && aiGate.capabilities.mode;
            let tools = null;
            if (useAi && (mode === 'native' || mode === 'protocol')) {
              const budgets = limitsFromConfig(config, aiGate.capabilities).budgets;
              const toolbox = createToolbox({
                git, cwd: process.cwd(), stagingBranch, sourceRef: branchInfo.sourceRef || `origin/${branchInfo.branchName}`,
                runVerify: runVerifyCommand, verifyCommands: config.release.verifyCommands || [], maxResultBytes: budgets.toolResultBytes
              });
              tools = { mode, toolbox, createSession: () => aiGate.createToolSession(toolbox.definitions) };
              if (!toolsDisclosed) {
                toolsDisclosed = true;
                logger.warn(`The AI provider also receives what its investigation tools read (files, history and diffs of the task's branch; secret files are never read). Mode: ${mode}.`);
              }
            }
            const toolCallsBefore = aiGate.budget.toolCalls || 0;
            const resolveFile = useAi
              ? ({ filePath, input, done, decisive, humanAnswer, retry }) => resolveFileWithAi({
                git, cwd: process.cwd(), filePath, input, complete: aiGate.complete, budget: aiGate.budget, limits: limitsFromConfig(config, aiGate.capabilities),
                verifyCommands: config.release.verifyCommands || [], done, what: 'ownership', decisive, humanAnswer, tools, retry
              })
              : null;
            const applied = await applyOwnership({
              git, cwd: process.cwd(), sourceRef: branchInfo.sourceRef || `origin/${branchInfo.branchName}`, stagingBranch, taskId,
              baseBranch: base || stagingBranch, ownership: ownershipPlan.ownership, resolveFile, arbiterBranch,
              // resolved files stay on the local branch unless the user said otherwise (--no-keep-on-conflict)
              keepPartial: options.keepOnConflict !== false,
              // the model cannot investigate by itself (or --ai-mode prefetch): the tool does it first and puts the facts in the prompt
              prefetch: useAi && aiGate.capabilities && aiGate.capabilities.mode === 'prefetch' ? { maxBytes: Math.min(12000, Math.floor(limitsFromConfig(config, aiGate.capabilities).budgets.promptBytes / 8)) } : null,
              // needs_human is not the end: the person may delegate the decision (only with the AI authorized)
              ...(useAi ? createDecisionHandlers({ options, dryRun }) : {})
            });
            if ((aiGate.budget.toolCalls || 0) > toolCallsBefore) releaseStatus.addNote(taskId, `AI investigation (${mode}): ${aiGate.budget.toolCalls - toolCallsBefore} read-only tool call(s) were run for the AI; they are listed per file in the AI report`);
            for (const item of applied.notApplicable || []) logger.warn(`hunk not applicable: ${item.commit.slice(0, 8)} ${item.file} — ${item.reason}`);
            if (applied.success) {
              logger.success(`${taskId}: ${applied.files.length} file(s) applied by ownership (${applied.owned} owned, ${applied.shared} shared)`);
              return {
                success: true, commitsCherryPicked: 1, commitsAlreadyApplied: 0, conflicts: [], commits,
                aiResolved: applied.aiEntries.length > 0 ? [{ commit: 'ownership', message: `files of ${taskId}`, files: applied.aiEntries, by: aiGate.host ? hostLabel : undefined }] : [],
                ownershipReport: buildOwnershipReport(ownershipPlan.ownership, applied)
              };
            }
            await git.raw(['reset', '--hard', 'HEAD']);
            // What the AI settled and what still needs a person, shown apart (never "all unmerged")
            if (applied.wiring.length > 0 || applied.pending.length > 0) {
              logger.info(`${taskId}: resolved by the AI: ${applied.wiring.length ? applied.wiring.join(', ') : '(none)'}`);
              for (const item of applied.pending) {
                logger.warn(`${taskId}: needs a person: ${item.file} — ${item.reason}`);
                for (const question of item.questions) logger.warn(`  ? ${question}`);
              }
              if (applied.aborted) logger.warn(`${taskId}: aborted by the user`);
              if (applied.wiring.length > 0) releaseStatus.addNote(taskId, `Resolved by the AI${applied.partial ? ' and kept on the local release branch' : ''}: ${applied.wiring.join(', ')}`);
            }
            return {
              success: false, partial: applied.partial, partialInfo: applied.partial ? { applied: applied.files.length, byAi: applied.wiring.length, pending: applied.pending.length } : null, commitsCherryPicked: 0, commitsAlreadyApplied: 0,
              conflicts: [{ commit: 'ownership', files: applied.pending.map(item => item.file), unmerged: [], resolution: applied.stop || null, reason: applied.reason, questions: applied.pending.flatMap(item => item.questions) }],
              commits
            };
          };
          let cherryPickResult = strategy === 'files' && ownershipPlan
            ? await applyByFiles()
            : await cherryPickCommits(branchInfo.branchName, taskId, stagingBranch, commits, { resolveConflict, directoryRenames: Boolean(config.release.directoryRenames) });
          if (signal.interrupted) return outcome('INTERRUPTED');

          failure: if (!cherryPickResult.success) {
            const conflictFiles = cherryPickResult.conflicts.flatMap(c => c.files);
            // Is it something other than a plain text conflict? A renamed / deleted / added-on-one-side file
            let failureIsNotPlainText = cherryPickResult.conflicts.some(conflict => (conflict.unmerged || []).some(item => ['DU', 'UD', 'DD', 'AU', 'UA'].includes(item.code)));
            // ...or an intermediate state that doesn't exist on the base: a later commit of the series
            // touches the same files again, so the final state may apply where the first step doesn't
            if (!failureIsNotPlainText && snapshotMode === 'ask') {
              for (const conflict of cherryPickResult.conflicts) {
                const position = commits.findIndex(commit => commit.hash === conflict.commit);
                for (const later of commits.slice(position + 1)) {
                  const touched = (await git.raw(['diff-tree', '--no-commit-id', '--name-only', '-r', later.hash])).split('\n');
                  if (touched.some(name => conflict.files.includes(name))) failureIsNotPlainText = true;
                }
              }
            }
            // What the AI concluded about the commit that stopped the series, if it looked at it
            const aiOutcome = cherryPickResult.conflicts.map(c => c.resolution).filter(Boolean).pop() || null;

            if (aiOutcome && aiOutcome.kind === 'needs_human') {
              // The AI wouldn't guess: a person decides. Show what it asked, report CONFLICT.
              logger.warn(`${taskId}: the AI could not resolve the conflict safely — ${aiOutcome.reason}`);
              for (const question of aiOutcome.questions || []) {
                logger.warn(`  ? ${question}`);
              }
              const snapped = await maybeSnapshot(aiOutcome.reason, failureIsNotPlainText);
              if (snapped) {
                cherryPickResult = snapped;
                break failure;
              }
              const keptBranch = await keepPartialBranch(cherryPickResult);
              releaseStatus.markConflict(taskId, releaseBranch.branch, conflictFiles, {
                needsHuman: true, questions: [...new Set([...(aiOutcome.questions || []), ...cherryPickResult.conflicts.flatMap(c => c.questions || [])])], reason: aiOutcome.reason,
                partial: keptBranch ? cherryPickResult.partialInfo : null
              });
              if (!keptBranch) emptyBranches.push(createdBranch);
              unfinishedBranch = null;
              return outcome('CONFLICT', releaseBranch.branch);
            }

            // The commit needs something the release branch lacks: look for the commits of the source
            // branch that introduce it (views, classes, constants, the code its hunks edit) and, with a
            // yes, restart the series with them. BLOCKED only when no commit introduces it.
            if (aiOutcome && aiOutcome.kind === 'needs_dependency' && missingRounds < MAX_MISSING_ROUNDS) {
              const missing = await resolveMissingCommits({
                branchInfo, commits, outcome: aiOutcome, stagingBranch, mode: dependencyMode, maxDepth: closureDepth,
                releaseStatus, git, state: missingState
              });
              if (signal.interrupted) return outcome('INTERRUPTED');
              if (missing.kind === 'accepted') {
                await applyMissingCommits(missing);
                continue;
              }
              if (missing.kind === 'declined') {
                releaseStatus.markBlocked(taskId, releaseBranch.branch, [], missing.reason);
                emptyBranches.push(createdBranch);
                unfinishedBranch = null;
                return outcome('BLOCKED', releaseBranch.branch);
              }
            }

            // Is the conflict explained by other unreleased work? (never acts without a yes). When
            // the AI found missing prerequisites, the files that should provide them are searched too.
            const missingFiles = aiOutcome && aiOutcome.kind === 'needs_dependency' ? (aiOutcome.missingFiles || []) : [];
            const resolution = await resolveDependencies({
              branchInfo, commits, conflictFiles: [...new Set([...conflictFiles, ...missingFiles])], depth, maxDepth, chain, handled, seenUntagged,
              mode: dependencyMode, stagingBranch, releaseStatus, isKnownTask
            });
            if (signal.interrupted) return outcome('INTERRUPTED');

            if (resolution.kind === 'none') {
              const snapped = await maybeSnapshot(aiOutcome && aiOutcome.reason ? aiOutcome.reason : `conflict in ${conflictFiles.slice(0, 3).join(', ')}`, failureIsNotPlainText || Boolean(aiOutcome && aiOutcome.kind === 'needs_dependency'));
              if (snapped) {
                cherryPickResult = snapped;
                break failure;
              }
              // A task that depends on unreleased work is rolled back whole: nothing partial is kept (it would be a release that cannot
              // work), the half-built local branch is deleted and the tree goes back to the base
              const dependencyStop = Boolean(aiOutcome && aiOutcome.kind === 'needs_dependency');
              const keptBranch = dependencyStop ? false : await keepPartialBranch(cherryPickResult);
              if (!keptBranch) emptyBranches.push(createdBranch);
              unfinishedBranch = null;
              if (dependencyStop) {
                await discardTrackedChanges();
                logger.info(`${taskId}: rolled back, the local branch ${createdBranch} will be deleted and nothing was pushed`);
              }
              if (aiOutcome && aiOutcome.kind === 'needs_dependency') {
                // Depends on work that isn't on the release branch and can't be found: never stub it
                const symbols = (aiOutcome.missingSymbols || []).join(', ');
                const reason = `${aiOutcome.reason}${symbols ? `; missing: ${symbols}` : ''}`;
                logger.warn(`${taskId} is blocked: ${reason}`);
                if (aiOutcome.file) releaseStatus.addReview(taskId, { files: [{ path: aiOutcome.file, reason: `blocked here: ${aiOutcome.reason}` }] });
                releaseStatus.markBlocked(taskId, releaseBranch.branch, [], reason);
                return outcome('BLOCKED', releaseBranch.branch);
              }
              // Plain conflict: do nothing further for this branch (no push, no MR) — just record it.
              releaseStatus.markConflict(taskId, releaseBranch.branch, conflictFiles, { partial: keptBranch ? cherryPickResult.partialInfo : null });
              return outcome('CONFLICT', releaseBranch.branch);
            }

            if (resolution.kind === 'declined' || resolution.kind === 'cycle') {
              releaseStatus.markBlocked(taskId, releaseBranch.branch, resolution.dependsOn, resolution.reason);
              emptyBranches.push(createdBranch);
              unfinishedBranch = null;
              return outcome('BLOCKED', releaseBranch.branch);
            }

            // Authorized: drop the conflicted attempt (local, never pushed), release the
            // dependencies one on top of the other, then retry this task on top of them
            await discardReleaseBranch(createdBranch, base || stagingBranch);
            createdBranch = null;
            unfinishedBranch = null;

            for (const dependency of resolution.tasks) {
              const dependencyId = dependency.taskId;
              logger.header(`Dependency of ${taskId}: ${dependencyId}`);
              const dependencyInfo = await buildBranchInfoForTask(dependencyId);
              const dependencyResult = await processTask(dependencyInfo, {
                chain: [...chain, taskId],
                depth: depth + 1,
                baseOwner: stacked.length > 0 ? stacked[stacked.length - 1] : null,
                extraCommits: resolution.extraByTask.get(dependencyId) || []
              });
              if (signal.interrupted) return outcome('INTERRUPTED');
              handled.add(dependencyId);

              if (dependencyResult.status === 'PROCEDE' || dependencyResult.status === 'RESOLVED-BY-AI') {
                stacked.push({ taskId: dependencyId, branch: dependencyResult.branch, mrLink: dependencyResult.mrLink });
                base = dependencyResult.branch;
              } else if (dependencyResult.status !== 'SKIPPED') {
                // The chain stops here: nothing is created for the dependents
                const reason = `Depends on ${dependencyId}, which ended ${dependencyResult.status}`;
                logger.error(`${taskId}: ${reason}`);
                releaseStatus.markBlocked(taskId, expectedBranch, [{ taskId: dependencyId, branch: dependencyResult.branch, status: dependencyResult.status }], reason);
                return outcome('BLOCKED', expectedBranch);
              }
            }

            if (resolution.own.length > 0) {
              commits = await addCommits(branchInfo, commits, resolution.own, stagingBranch);
            }
            logger.info(`Retrying ${taskId} on top of ${base || stagingBranch}`);
            continue;
          }

          if (cherryPickResult.commitsCherryPicked === 0) {
            // No real commits landed (either none were found tagged for this task, or they were
            // all already applied / empty diffs) — nothing to push or open an MR for.
            const reason = cherryPickResult.commitsAlreadyApplied > 0
              ? `Changes already present on ${base || stagingBranch} — nothing to release`
              : `No commits tagged [${taskId}] found on ${branchInfo.branchName}`;
            releaseStatus.markSkipped(taskId, releaseBranch.branch, reason);
            logger.warn(`${taskId}: ${reason}`);
            emptyBranches.push(createdBranch);
            unfinishedBranch = null;
            return outcome('SKIPPED', releaseBranch.branch);
          }

          // Before anything is pushed: the release must end up where the source branch is for the files
          // it touched, whatever it references must exist, and its queries must fit the base's schema
          const parity = await checkTreeParity({
            git, releaseBranch: releaseBranch.branch, sourceRef: branchInfo.sourceRef || `origin/${branchInfo.branchName}`,
            stagingBranch, selectedHashes: commits.map(commit => commit.hash), aiFiles: listAiFiles(cherryPickResult.aiResolved)
          });

          // The checks above are plain text matching: whoever decides (the AI or the agent) confirms what they flagged before it blocks
          // (a name inside a comment is not a reference). A dismissed finding stays in the summary's review list with the reason.
          const sourceRefForVerify = branchInfo.sourceRef || `origin/${branchInfo.branchName}`;
          const readRelease = async (path) => git.raw(['show', `${releaseBranch.branch}:${path}`]).catch(() => '');
          if (parity.missingReferences.length > 0) {
            const verified = await verifyFindings({
              gate: aiGate, taskId, step: 'reference check', budget: aiGate.budget, maxCalls: limitsFromConfig(config, aiGate.capabilities).maxCalls,
              findings: await Promise.all(parity.missingReferences.map(async ref => ({
                ref, kind: 'missing-reference', file: ref.file, detail: `references ${ref.kind} "${ref.name}", expected at ${ref.expected}, which is not on the release branch`, name: ref.name, content: await readRelease(ref.file)
              })))
            });
            parity.missingReferences = verified.real.map(finding => finding.ref);
            for (const item of verified.dismissed) {
              releaseStatus.addReview(taskId, { files: [{ path: item.finding.file, reason: `flagged by the reference check (${item.finding.name}), judged a false positive: ${item.reason}` }] });
            }
            if (verified.dismissed.length > 0) releaseStatus.addNote(taskId, `${verified.dismissed.length} finding(s) of the reference check were dismissed as false positives (see the review list)`);
          }
          if (parity.unexplained.length > 0) {
            const verified = await verifyFindings({
              gate: aiGate, taskId, step: 'tree parity check', budget: aiGate.budget, maxCalls: limitsFromConfig(config, aiGate.capabilities).maxCalls,
              findings: await Promise.all(parity.unexplained.map(async path => ({
                kind: 'unexplained-difference', file: path, detail: `the release differs from ${sourceRefForVerify} in this file and the tool found no explanation (hunks may be missing)`,
                excerpt: (await git.raw(['diff', sourceRefForVerify, releaseBranch.branch, '--', path]).catch(() => '')).slice(0, 1500)
              })))
            });
            parity.unexplained = verified.real.map(finding => finding.file);
            for (const item of verified.dismissed) {
              releaseStatus.addReview(taskId, { files: [{ path: item.finding.file, reason: `differs from the source with no automatic explanation, judged fine: ${item.reason}` }] });
            }
            if (verified.dismissed.length > 0) releaseStatus.addNote(taskId, `${verified.dismissed.length} unexplained difference(s) from the source were judged fine (see the review list)`);
          }

          if (parity.missingReferences.length > 0) {
            const listing = parity.missingReferences.slice(0, 5).map(ref => `${ref.file} -> ${ref.kind} ${ref.name} (${ref.expected})`).join('; ');
            logger.error(`${taskId}: included files reference things that don't exist on the release branch: ${listing}`);
            if (missingRounds < MAX_MISSING_ROUNDS) {
              const missing = await resolveMissingCommits({
                branchInfo, commits, outcome: { missingFiles: [...new Set(parity.missingReferences.map(ref => ref.expected))] },
                stagingBranch, mode: dependencyMode, maxDepth: closureDepth, releaseStatus, git, state: missingState
              });
              if (signal.interrupted) return outcome('INTERRUPTED');
              if (missing.kind === 'accepted') {
                await applyMissingCommits(missing);
                continue;
              }
            }
            // A release that already carries it (stack on it), or the branch that introduces it (release it first): never just BLOCKED
            let located = {};
            if (dependencyMode !== 'no') {
              located = await locateFoundation(parity.missingReferences);
              if (signal.interrupted) return outcome('INTERRUPTED');
              if (located.foundation && located.foundation.branch !== base) {
                const previousBase = base;
                const remaining = stackOn(located.foundation);
                if (remaining.length > 0) {
                  releaseStatus.addNote(taskId, `${located.foundation.branch} does not carry ${remaining.length} of the missing file(s): ${remaining.slice(0, 5).join(', ')}${remaining.length > 5 ? ', ...' : ''}`);
                }
                await discardReleaseBranch(createdBranch, previousBase || stagingBranch);
                createdBranch = null;
                unfinishedBranch = null;
                logger.info(`Restarting ${taskId} on ${located.foundation.branch}`);
                continue;
              }
            }
            const where = located.blocked ? located.blocked.reason : (located.analysis ? describePrerequisites(located.analysis, taskId) : '');
            releaseStatus.addReview(taskId, { files: parity.missingReferences.map(ref => ({ path: ref.file, reason: `references ${ref.kind} ${ref.name}, which is not on the release branch (${ref.expected})` })) });
            releaseStatus.markBlocked(taskId, releaseBranch.branch, located.blocked ? [located.blocked.dependency] : [], `Included files reference missing files: ${listing}${where ? `\n${where}` : ''}`);
            emptyBranches.push(createdBranch);
            unfinishedBranch = null;
            return outcome('BLOCKED', releaseBranch.branch);
          }

          if (parity.unexplained.length > 0) {
            const decision = await confirmUnexplainedDifferences({ taskId, unexplained: parity.unexplained, accept: Boolean(options.acceptTreeDifferences) });
            if (!decision.accepted) {
              releaseStatus.markBlocked(taskId, releaseBranch.branch, [], decision.blockedReason);
              emptyBranches.push(createdBranch);
              unfinishedBranch = null;
              return outcome('BLOCKED', releaseBranch.branch);
            }
            releaseStatus.addNote(taskId, decision.note);
            releaseStatus.addReview(taskId, { files: parity.unexplained.map(path => ({ path, reason: 'differs from the source branch with no explanation (hunks may be missing); you accepted it' })) });
          }
          // Pre-push checks that only report (translations, PHPUnit, overlapping releases, release.checks): whoever decides (the AI or the
          // agent) confirms or dismisses each finding; a confirmed finding with severity "block" stops the task, the rest become notes.
          if (options.extraChecks !== false) {
            const extraBase = base ? await git.raw(['rev-parse', '--verify', `origin/${base}`]).then(out => (String(out).trim() ? `origin/${base}` : base), () => base) : null;
            const extra = await runExtraChecks({ git, config, releaseBranch: releaseBranch.branch, stagingBranch, baseRef: extraBase, taskId });
            if (extra.findings.length > 0) {
              const verified = await verifyFindings({
                gate: aiGate, taskId, step: 'extra checks', budget: aiGate.budget, maxCalls: limitsFromConfig(config, aiGate.capabilities).maxCalls,
                findings: extra.findings
              });
              const emitFinding = (finding, status, reason) => events.emit({
                event: 'finding', task: taskId, check: finding.check, severity: finding.severity, status, confirmed: verified.asked, file: finding.file,
                ...(finding.line ? { line: finding.line } : {}), detail: finding.detail, ...(reason ? { reason } : {})
              });
              for (const finding of verified.real) emitFinding(finding, 'real');
              for (const item of verified.dismissed) {
                emitFinding(item.finding, 'dismissed', item.reason);
                releaseStatus.addReview(taskId, { files: [{ path: item.finding.file, reason: `flagged by the ${item.finding.check} check, judged a false positive: ${item.reason}` }] });
              }
              if (verified.dismissed.length > 0) releaseStatus.addNote(taskId, `${verified.dismissed.length} finding(s) of the extra checks were dismissed as false positives (see the review list)`);
              for (const finding of verified.real.slice(0, 10)) {
                releaseStatus.addNote(taskId, `[${finding.check}] ${finding.file}${finding.line ? `:${finding.line}` : ''}: ${finding.detail}`);
                logger.warn(`${taskId}: [${finding.check}] ${finding.file}: ${finding.detail}`);
              }
              if (verified.real.length > 10) releaseStatus.addNote(taskId, `... and ${verified.real.length - 10} more finding(s) of the extra checks`);
              const blocking = verified.real.filter(finding => finding.severity === 'block');
              if (blocking.length > 0) {
                releaseStatus.markBlocked(taskId, releaseBranch.branch, [], `Blocked by release.checks: ${blocking.slice(0, 5).map(finding => `[${finding.check}] ${finding.file}: ${finding.detail}`).join('; ')}`);
                emptyBranches.push(createdBranch);
                unfinishedBranch = null;
                return outcome('BLOCKED', releaseBranch.branch);
              }
            }
          }
          // What a person should look at after the run: the source to compare with, the arbiter used, commits skipped as already applied,
          // and the files that differ from the source for a known reason
          releaseStatus.addReview(taskId, {
            branches: [
              { branch: branchInfo.sourceRef || `origin/${branchInfo.branchName}`, why: 'the source: compare the release with it (the tree parity check ran)' },
              ...(arbiterBranch ? [{ branch: arbiterBranch, why: 'the arbiter used for the conflicts (its content was compared, nothing was merged from it)' }] : [])
            ],
            files: [...parity.explained].map(([path, why]) => ({ path, reason: `differs from the source on purpose: ${why}` })),
            commits: (cherryPickResult.skipped || []).map(item => ({ hash: item.hash, message: item.message, why: `skipped: ${item.why}` }))
          });
          if (parity.explained.size > 0) {
            releaseStatus.addNote(taskId, `Release differs from source in ${parity.explained.size} file(s), explained: ${[...parity.explained].slice(0, 5).map(([file, why]) => `${file} (${why})`).join('; ')}${parity.explained.size > 5 ? '; ...' : ''}`);
          }

          try {
            const unknownColumns = await findUnknownColumns({ git, releaseBranch: releaseBranch.branch, stagingBranch });
            if (unknownColumns.length > 0) {
              const text = unknownColumns.slice(0, 8).map(item => `${item.column} (${item.file})`).join(', ');
              logger.warn(`${taskId} uses columns not present on ${stagingBranch}: ${text} — include its migration with the task (migrations are never rewritten)`);
              releaseStatus.addNote(taskId, `Uses columns not present on ${stagingBranch}: ${text}`);
              // The migrations that create them live on the source branch and are NOT part of the release: say which, never take them
              const candidates = await findMigrationsFor({ git, sourceRef: branchInfo.sourceRef || `origin/${branchInfo.branchName}`, stagingBranch, columns: unknownColumns });
              for (const item of candidates) {
                const advice = item.migrations.length > 0
                  ? `${item.column}: not released, created by ${item.migrations.slice(0, 3).join(', ')} on the source branch — a schema (and maybe data) change: decide with the team and release it BEFORE this one`
                  : `${item.column}: no migration of the source branch creates it`;
                logger.warn(`  ${advice}`);
                releaseStatus.addNote(taskId, `Schema: ${advice}`);
              }
            }
          } catch (error) {
            logger.warn(`Could not compare the queries with the base schema: ${error.message}`);
          }

          if (cherryPickResult.ownershipReport) {
            const report = cherryPickResult.ownershipReport;
            releaseStatus.addNote(taskId, `File-ownership strategy: ${report.owned} owned file(s) and ${report.shared.length} shared file(s) with only the task's hunks; ${report.leftOut} file(s) of the branch left out${report.wiring.length ? `; merged by the AI: ${report.wiring.join(', ')}` : ''}`);
          }
          if (cherryPickResult.snapshot) {
            releaseStatus.addNote(taskId, `Snapshot strategy used: the final state of ${cherryPickResult.snapshot.files} file(s) was applied instead of the commit series${cherryPickResult.snapshot.wiring.length ? ` (merged by the AI: ${cherryPickResult.snapshot.wiring.join(', ')})` : ''}`);
          }

          // Create MR if configured: stacked releases target their dependency's release branch
          // (GitLab retargets it to staging when that MR is merged and its branch removed)
          let mrLink = null;
          if (noRemote) {
            logger.info(`${dryRun ? 'dry run' : 'host mode (no --push)'}: would push ${releaseBranch.branch} and open MR to ${base || stagingBranch}`);
          } else if (config.release.autoCreateMR) {
            try {
              await pushBranch(releaseBranch.branch);
              // Pushed: from here on the branch is kept even if interrupted
              unfinishedBranch = null;
              if (signal.interrupted) return outcome('INTERRUPTED');

              if (!projectMembers) {
                projectMembers = await gitlab.getProjectMembers(config);
              }
              const reviewers = await selectReviewer(projectMembers, config.release);
              if (signal.interrupted) return outcome('INTERRUPTED');

              const mr = await createMR(config, {
                sourceBranch: releaseBranch.branch,
                targetBranch: base || stagingBranch,
                taskId: branchInfo.hasTaskId === false ? null : taskId,
                description: branchInfo.description,
                taskBranch: branchInfo.branchName,
                commits: cherryPickResult.commits,
                reviewers,
                members: projectMembers,
                dependencies: stacked,
                aiResolved: cherryPickResult.aiResolved,
                snapshot: cherryPickResult.snapshot || null,
                ownership: cherryPickResult.ownershipReport || null,
                ...mrExtras
              });
              mrLink = mr.url;
              await reportMrConflict(taskId, mr, base || stagingBranch);
            } catch (error) {
              if (signal.interrupted) return outcome('INTERRUPTED');
              if (answers.isRunStopper(error)) throw error;
              logger.warn(`Failed to create MR: ${error.message}`);
            }
          }

          const dependsOn = stacked.map(dep => ({ ...dep, status: 'PROCEDE' }));
          const keptOurs = listKeptOursFiles(cherryPickResult.aiResolved);
          if (keptOurs.length > 0) {
            releaseStatus.addNote(taskId, `Lock/generated file(s) conflicted and the release branch's version was kept (regenerate them if needed): ${keptOurs.join(', ')}`);
          }
          unfinishedBranch = null;
          if (touchedByAi(cherryPickResult.aiResolved)) {
            // Settled by the AI: delivered as a Draft MR (see createMR) and reported as such
            releasedBranches.set(taskId, { taskId, branch: releaseBranch.branch, mrLink });
            releaseStatus.markResolvedByAi(taskId, releaseBranch.branch, mrLink, dependsOn, cherryPickResult.aiResolved);
            logger.success(`${taskId} completed, with conflicts resolved by the AI: review the files it wrote`);
            return outcome('RESOLVED-BY-AI', releaseBranch.branch, mrLink);
          }
          releasedBranches.set(taskId, { taskId, branch: releaseBranch.branch, mrLink });
          releaseStatus.markProcede(taskId, releaseBranch.branch, mrLink, dependsOn);
          logger.success(`${taskId} completed successfully`);
          return outcome('PROCEDE', releaseBranch.branch, mrLink);
        }
      } catch (error) {
        // Ctrl+C also kills the running git command, so its error is expected — just stop
        if (signal.interrupted) return outcome('INTERRUPTED');
        // The invoking agent did not answer in time: stop the whole run (exit 75), it is not a failed task
        if (answers.isRunStopper(error)) throw error;
        logger.error(`Failed to process ${taskId}: ${error.message}`);
        releaseStatus.markNoProcede(taskId, createdBranch || expectedBranch, [error.message]);
        await discardTrackedChanges();
        // Errors before the push leave an unpushed branch behind (push failures are handled above
        // and keep the branch as PROCEDE), so it's safe to discard
        if (unfinishedBranch) {
          emptyBranches.push(unfinishedBranch);
          unfinishedBranch = null;
        }
        return outcome('NO PROCEDE', createdBranch || expectedBranch);
      }
    };

    // Each task makes its commits with its own trailers and hook environment, which are never silent: logged and noted. A task released
    // as the dependency of another restores the context of the one that asked for it.
    const processTask = async (branchInfo, taskOptions) => {
      const previous = getCommitContext();
      const context = contextForTask(branchInfo.taskId, commitSpecs);
      if (!planMode) {
        for (const trailer of context.trailers) {
          logger.warn(`${branchInfo.taskId}: commits get the trailer "${trailer.name}: ${trailer.value}" (--commit-trailer)`);
          releaseStatus.addNote(branchInfo.taskId, `Commit trailer added by --commit-trailer: ${trailer.name}: ${trailer.value}`);
        }
        for (const [name, value] of Object.entries(context.env)) {
          const shown = `${name}=${value.length > 40 ? `${value.slice(0, 40)}...` : value}`;
          logger.warn(`${branchInfo.taskId}: the hooks of its commits run with ${shown} (--commit-env)`);
          releaseStatus.addNote(branchInfo.taskId, `Hooks of its commits ran with ${shown} (--commit-env): checks they would have run were skipped on purpose`);
        }
      }
      setCommitContext(context);
      try {
        return await processTaskInner(branchInfo, taskOptions);
      } finally {
        setCommitContext(previous);
      }
    };

    for (const branchInfo of branches) {
      if (signal.interrupted) break;
      if (releasedBranches.has(branchInfo.taskId)) continue; // already released as the base of another task
      logger.header(`Processing ${branchInfo.taskId}`);
      await processTask(branchInfo);
    }
  }, () => restoreStartingPoint(
    startingPoint,
    unfinishedBranch ? [...emptyBranches, unfinishedBranch] : emptyBranches
  ));
  } catch (error) {
    // What was finished before the run had to stop is still reported (those tasks stay as they are)
    if (answers.isRunStopper(error) && !planMode && releaseStatus.getSummary().total > 0) {
      releaseStatus.displaySummary();
      events.emit(summaryEvent());
    }
    throw error;
  }

  // --plan: nothing was created; print what is known and the questions a real run would ask
  if (planMode) {
    const seen = new Set();
    const questions = [...(prompts ? prompts.recorded : []), ...plannedQuestions(plans, { strategy: defaultStrategy, hostOrAi: aiModeName !== 'none' })].filter(question => !seen.has(question.key) && seen.add(question.key));
    const plan = { schema: PLAN_SCHEMA_ID, generatedAt: new Date().toISOString(), strategy: defaultStrategy, ai: { mode: aiModeName }, baseChecks: await runBaseChecks({ git, config, stagingBranch: config.git.stagingBranch }), tasks: plans, questions, answersTemplate: answersTemplate(questions) };
    if (prompts) prompts.restore();
    events.emit({ event: 'plan', plan });
    logger.log(formatPlan(plan));
    if (!options.json) {
      logger.log('\n--- plan (JSON) ---');
      logger.log(JSON.stringify(plan, null, 2));
    }
    return plan;
  }

  // The order in which the run's MRs have to be merged, from what GitLab says (never from memory); written next to the task file
  mergeOrderReport = await buildMergeOrderReport();

  // Display summary
  releaseStatus.displaySummary();
  if (mergeOrderReport) {
    logger.header(language === 'es' ? 'Orden de merge' : 'Merge order');
    logger.log(mergeOrderReport.markdown);
    if (mergeOrderReport.file) logger.success(`Saved ${mergeOrderReport.file}`);
  }
  events.emit(summaryEvent());

  // Optional final recap: just the release branches this run actually created and kept (PROCEDE),
  // handy for scripting/copy-paste instead of parsing the full status report above.
  if (options.listBranches) {
    const createdBranches = releaseStatus.getCreatedBranches();
    logger.header('Release Branches Created');
    if (createdBranches.length === 0) {
      logger.info('No release branches were created in this run');
    } else {
      for (const branch of createdBranches) {
        logger.log(`  - ${branch}`);
      }
    }
  }

  // Offer to save the report to a file so conflicts are visible outside the console too
  const { saveReport } = await inquirer.prompt([
    {
      type: 'confirm',
      name: 'saveReport',
      message: 'Save release summary to release-summary.md?',
      default: true
    }
  ]);

  if (saveReport) {
    const markdown = generateMarkdownSummary(releaseStatus);
    const summaryPath = path.join(process.cwd(), 'release-summary.md');
    fs.writeFileSync(summaryPath, markdown, 'utf8');
    logger.success(`Saved ${summaryPath}`);
  }

  // AGENTS.md / RPD.md: generate the missing ones, update the tool-managed block of existing ones
  await offerDocs({ cwd: process.cwd(), releaseStatus });

  if (prompts) prompts.restore();
  logger.success('Release process completed');
}

// Resolves each { taskId, description? } to its real branch among `branchNames`; prompts when
// several match. Tasks without a description (bare IDs from -b) get one derived from the branch name.
async function resolveTasksToBranches(tasks, branchPrefix = {}, branchNames = [], source = 'local', compare = null) {
  const branches = [];

  for (const task of tasks) {
    const taskId = task.taskId.toUpperCase();
    const matches = await resolveBranchNameForTaskId(taskId, branchNames, branchPrefix);
    let branchName;
    let missingReason = null;

    if (matches.length === 1) {
      branchName = matches[0];
      logger.info(`${taskId} -> ${branchName}`);
    } else if (matches.length > 1) {
      logger.warn(`Multiple branches match ${taskId}: ${matches.join(', ')}`);
      // When one branch has every tagged commit of the others, releasing it can't leave work out
      const { superset, notes = {} } = compare ? await compare(taskId, matches) : {};
      if (superset) {
        logger.info(`${taskId}: ${superset} contains all the tagged commits of the other branch(es); it's the default`);
      }
      answers.setTask(taskId);
      const { chosenBranch: chosen } = await inquirer.prompt([
        {
          type: 'list',
          name: 'chosenBranch',
          message: `Select the branch for ${taskId}:`,
          choices: matches.map(name => ({ name: notes[name] ? `${name} — ${notes[name]}` : name, value: name })),
          default: superset || undefined
        }
      ]);
      branchName = chosen;
    } else {
      // Only labels the task in the summary; it's reported as not processed
      branchName = `${branchPrefix.feature || 'feature/'}${taskId.toLowerCase()}`;
      missingReason = `No branch found ${describeLocation(source)} matching ${taskId}`;
    }

    const description = task.description || describeBranch(branchName, branchPrefix);
    const branchInfo = { taskId, description, branchName };
    if (task.extraCommits && task.extraCommits.length > 0) {
      branchInfo.extraHashes = [...task.extraCommits];
    }
    if (missingReason) {
      branchInfo.missingReason = missingReason;
    }
    branches.push(branchInfo);
  }

  return branches;
}

// 'local' (the default, from config.git.branchSource) or 'remote', overridden by --local/--remote.
// --list-branches opens each MR straight from the source branch, so that branch must be on origin.
function resolveSourceMode(options, config) {
  if (options.remote) return 'remote';
  if (options.local) return 'local';
  const configured = config.git.branchSource || 'local';
  if (options.listBranches) {
    if (configured === 'local') {
      logger.info('--list-branches opens each MR from the source branch, so branches are resolved on origin');
    }
    return 'remote';
  }
  return configured;
}

function describeLocation(source) {
  return source === 'local' ? 'locally or on origin' : 'on origin';
}

// Sets branchInfo.sourceRef: the local branch when it exists locally (in local mode), origin's copy
// otherwise. A local branch missing commits that are on origin would silently leave them out of the
// release, so in that case the user picks which version to release (default: origin's).
async function attachSourceRefs(branches, catalog, source) {
  for (const branchInfo of branches) {
    if (branchInfo.missingReason) continue;
    const { branchName, taskId } = branchInfo;
    const where = catalog.get(branchName);
    const remoteRef = `origin/${branchName}`;

    if (!where) {
      branchInfo.missingReason = `Branch ${branchName} not found ${describeLocation(source)}`;
      continue;
    }

    if (source !== 'local' || !where.local) {
      branchInfo.sourceRef = remoteRef;
      if (source === 'local') {
        logger.info(`${taskId}: ${branchName} doesn't exist locally, using ${remoteRef}`);
      }
      continue;
    }

    branchInfo.sourceRef = branchName;
    if (!where.remote) continue;

    const behind = await countCommitsBetween(branchName, remoteRef);
    if (behind === 0) continue;

    const ahead = await countCommitsBetween(remoteRef, branchName);
    logger.warn(`${taskId}: local ${branchName} is missing ${behind} commit(s) that are on ${remoteRef}` +
      (ahead > 0 ? `, and has ${ahead} commit(s) not pushed` : ''));
    answers.setTask(taskId);
    const { chosenSource: chosen } = await inquirer.prompt([
      {
        type: 'list',
        name: 'chosenSource',
        message: `Which version of ${branchName} should be released?`,
        choices: [
          { name: `${remoteRef} (includes the ${behind} commit(s) from origin)`, value: remoteRef },
          { name: `Local ${branchName} as it is${ahead > 0 ? ` (includes the ${ahead} unpushed commit(s))` : ''}`, value: branchName }
        ],
        default: remoteRef
      }
    ]);
    branchInfo.sourceRef = chosen;
  }
}

// The commits to release for a task: the ones tagged "[TASK-ID] ..." and, when some commits mention
// the task ID without following that convention (e.g. "PB-700: fix"), the user decides whether to
// include them too (default: no). Either way it's recorded as a note in the release summary, so a
// partially released task never goes unnoticed.
async function selectTaskCommits(branchInfo, config, releaseStatus) {
  const { branchName, taskId } = branchInfo;
  const base = config.git.stagingBranch;
  if (branchInfo.wholeBranch) {
    const all = await getBranchCommits(branchName, base, { sourceRef: branchInfo.sourceRef });
    logger.info(`${branchName}: ${all.length} commit(s) that ${base} lacks go to the release branch`);
    return all;
  }
  const sourceOptions = { sourceRef: branchInfo.sourceRef };
  const tagged = await getCommitsToCherryPick(branchName, taskId, base, {
    ...sourceOptions,
    // Recorded in the summary, not only logged: a task whose tagged commits include a merge
    // would otherwise look complete when it isn't
    onSkippedMerges: merges => releaseStatus.addNote(taskId, `${merges.length} tagged merge commit(s) were skipped — a merge can't be cherry-picked; its changes should already be covered by the task's own commits: ${merges.map(describeCommit).join('; ')}`)
  });
  const loose = await findLooseTaskCommits(branchName, taskId, base, sourceOptions);
  let commits = tagged;

  if (loose.length > 0) {
    const list = loose.map(describeCommit);
    logger.warn(`${loose.length} commit(s) on ${branchName} mention ${taskId} but don't follow the "[${taskId}] ..." convention:`);
    for (const line of list) {
      logger.warn(`  ${line}`);
    }

    const { includeLoose } = await inquirer.prompt([
      {
        type: 'confirm',
        name: 'includeLoose',
        message: `Include ${loose.length === 1 ? 'it' : 'them'} in the ${taskId} release too?`,
        default: false
      }
    ]);

    const outcome = includeLoose ? 'included at your request' : 'NOT included';
    releaseStatus.addNote(taskId, `${loose.length} commit(s) mention ${taskId} without the "[${taskId}] ..." convention and were ${outcome}: ${list.join('; ')}`);
    if (includeLoose) {
      commits = [...tagged, ...loose];
    }
  }

  // Commits given by hash (task file "[+hash]" or --commits); with none given and nothing found,
  // offer to type them, as a commit with no task ID at all can't be found any other way
  let hashes = branchInfo.extraHashes || [];
  if (hashes.length === 0 && commits.length === 0) {
    hashes = await askForCommitHashes(branchInfo);
  }
  if (hashes.length > 0) {
    const added = await addCommitsByHash(hashes, commits, branchInfo, base, releaseStatus);
    if (added.length > 0) {
      commits = [...commits, ...added];
    }
  }

  return commits.length > tagged.length
    ? orderCommitsByHistory(branchName, commits, base, sourceOptions)
    : commits;
}

// Validates commit hashes given for a task and returns the ones to cherry-pick on top of `current`.
// Unknown/ambiguous hashes and merge commits fail the task (nothing has been created yet); commits
// already on staging are skipped with a note; commits not on the source branch need confirmation.
async function addCommitsByHash(hashes, current, branchInfo, base, releaseStatus) {
  const { taskId, branchName } = branchInfo;
  const resolved = await resolveExtraCommits(hashes, { sourceRef: branchInfo.sourceRef, baseBranch: base });

  if (resolved.errors.length > 0) {
    throw new GitError(`Invalid commit(s) for ${taskId}: ${resolved.errors.join('; ')}`);
  }

  if (resolved.alreadyOnBase.length > 0) {
    const list = resolved.alreadyOnBase.map(describeCommit);
    logger.warn(`${taskId}: ${list.length} commit(s) given by hash are already on ${base} — skipped: ${list.join('; ')}`);
    releaseStatus.addNote(taskId, `${list.length} commit(s) given by hash were already on ${base} and were skipped: ${list.join('; ')}`);
  }

  let candidates = resolved.commits;
  if (resolved.offBranch.length > 0) {
    const list = resolved.offBranch.map(describeCommit);
    logger.warn(`${taskId}: ${list.length} commit(s) given by hash are not on ${branchName}:`);
    for (const line of list) {
      logger.warn(`  ${line}`);
    }
    const { includeOffBranch } = await inquirer.prompt([
      {
        type: 'confirm',
        name: 'includeOffBranch',
        message: `Include ${list.length === 1 ? 'it' : 'them'} in the ${taskId} release anyway?`,
        default: false
      }
    ]);
    if (!includeOffBranch) {
      const off = new Set(resolved.offBranch.map(c => c.hash));
      candidates = candidates.filter(c => !off.has(c.hash));
      releaseStatus.addNote(taskId, `${list.length} commit(s) given by hash are not on ${branchName} and were NOT included: ${list.join('; ')}`);
    }
  }

  const present = new Set(current.map(c => c.hash));
  const added = candidates.filter(c => !present.has(c.hash));
  if (added.length > 0) {
    const list = added.map(describeCommit);
    logger.info(`${taskId}: adding ${added.length} commit(s) given by hash: ${list.join('; ')}`);
    releaseStatus.addNote(taskId, `${added.length} commit(s) added by hash: ${list.join('; ')}`);
  }
  return added;
}

// Asked when a task has no commits to release: the commit may just be missing its "[TASK-ID]" tag
async function askForCommitHashes({ taskId, branchName }) {
  const { enterHashes } = await inquirer.prompt([
    {
      type: 'confirm',
      name: 'enterHashes',
      message: `No commits tagged "[${taskId}] ..." found on ${branchName}. Enter the hash(es) of the commit(s) to release?`,
      default: false
    }
  ]);
  if (!enterHashes) {
    return [];
  }

  const { commitHashes } = await inquirer.prompt([
    {
      type: 'input',
      name: 'commitHashes',
      message: 'Commit hash(es), comma-separated (blank to skip):',
      filter: (value) => String(value || '').split(',').map(hash => hash.trim()).filter(Boolean),
      validate: (value) => {
        const list = Array.isArray(value) ? value : String(value || '').split(',').map(h => h.trim()).filter(Boolean);
        const bad = list.filter(hash => !isCommitHash(hash));
        return bad.length === 0 || `Not commit hashes: ${bad.join(', ')}`;
      }
    }
  ]);
  return commitHashes;
}

// --title PB-123="Some title" (repeatable): Map taskId -> title
function parseTitleSpecs(specs = []) {
  const titles = new Map();
  for (const spec of specs) {
    const index = String(spec).indexOf('=');
    const taskId = index > 0 ? String(spec).slice(0, index).trim().toUpperCase() : '';
    const title = index > 0 ? String(spec).slice(index + 1).trim() : '';
    if (!taskId || !title) throw new ConfigError(`--title expects TASK-ID=text, got "${spec}"`);
    titles.set(taskId, title);
  }
  return titles;
}

function attachTitles(branches, titles) {
  for (const info of branches) {
    const title = info && info.taskId ? titles.get(String(info.taskId).toUpperCase()) : null;
    if (title) info.description = title;
  }
}

// Adds the --commits hashes to each task's own (from the task file); warns about task IDs in
// --commits that aren't part of this release.
function attachExtraHashes(branches, commitsByTask) {
  for (const [taskId, hashes] of commitsByTask) {
    const targets = branches.filter(b => b && b.taskId === taskId);
    if (targets.length === 0) {
      logger.warn(`--commits ${taskId}=... ignored: ${taskId} is not part of this release`);
      continue;
    }
    for (const branchInfo of targets) {
      branchInfo.extraHashes = [...new Set([...(branchInfo.extraHashes || []), ...hashes])];
    }
  }
}

// Adds `extra` commits (the user's picks among a task's dependencies) to `commits`, without
// duplicates and in the order of the task's own history
async function addCommits(branchInfo, commits, extra, stagingBranch) {
  const present = new Set(commits.map(commit => commit.hash));
  const added = extra.filter(commit => !present.has(commit.hash));
  if (added.length === 0) return commits;
  return orderCommitsByHistory(branchInfo.branchName, [...commits, ...added], stagingBranch, { sourceRef: branchInfo.sourceRef });
}

// --max-dependency-depth, else release.dependencyMaxDepth (default 3): how many levels of
// unreleased dependencies a conflicting task may pull in
function resolveMaxDependencyDepth(options, config) {
  const raw = options.maxDependencyDepth !== undefined ? options.maxDependencyDepth : (config.release && config.release.dependencyMaxDepth);
  const depth = raw === undefined || raw === null || raw === '' ? 3 : Number(raw);
  if (!Number.isInteger(depth) || depth < 0 || depth > 10) {
    throw new ConfigError(`--max-dependency-depth / release.dependencyMaxDepth must be an integer between 0 and 10 (got ${JSON.stringify(raw)})`);
  }
  return depth;
}

function describeCommit(commit) {
  return `${commit.hash.slice(0, 8)} ${commit.message}`;
}

// Why a branch given by full name can't be released: it doesn't exist (typo, other name, already
// deleted). Lists the branches of the same task so the user can spot the right name.
async function describeMissingBranch({ branchName, taskId }, branchNames, branchPrefix, source = 'local') {
  const similar = await resolveBranchNameForTaskId(taskId, branchNames, branchPrefix);
  const location = describeLocation(source);
  const hint = similar.length > 0
    ? ` Branches ${location} for ${taskId}: ${similar.join(', ')}`
    : ` No branch ${location} matches ${taskId}.`;
  return `Branch ${branchName} not found ${location}.${hint}`;
}

module.exports = { runRelease };
