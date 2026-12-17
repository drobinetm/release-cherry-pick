'use strict';

// Runs runRelease() against the sandbox created by make-sandbox.sh, answering every prompt itself
// (confirms default to "no", so no report/docs files are written). See harness.js for common flags.
// Usage:
//   node scripts/sandbox/run-release.js -b "PB-100,hotfix/PB-I200-favicon" [--work <dir>] [--fake-gitlab]
//   node scripts/sandbox/run-release.js -b PB-600,PB-610   (local-only branch / stale local branch)
//   node scripts/sandbox/run-release.js --remote -b PB-100 (origin only)
//   node scripts/sandbox/run-release.js -b PB-700 --commits PB-700=<hash>   (untagged commit by hash)
//   node scripts/sandbox/run-release.js -f tasks.txt
//   node scripts/sandbox/run-release.js                 (interactive branch selection path)

const { setup } = require('./harness');

const harness = setup(process.argv.slice(2), { confirmDefault: false });
const events = harness.require('src/utils/events');

const options = {};
for (let i = 0; i < harness.rest.length; i++) {
  const arg = harness.rest[i];
  if (arg === '--local') options.local = true;
  else if (arg === '--remote') options.remote = true;
  else if (arg === '--commits') options.commits = [...(options.commits || []), harness.rest[++i]];
  else if (arg === '--title') options.title = [...(options.title || []), harness.rest[++i]];
  else if (arg === '--base') options.base = harness.rest[++i];
  else if (arg === '--ignore-existing') options.ignoreExisting = true;
  else if (arg === '--accept-tree-differences') options.acceptTreeDifferences = true;
  else if (arg === '--snapshot') options.snapshot = true;
  else if (arg === '--no-snapshot') options.snapshot = false;
  else if (arg === '--closure-all') options.closureAll = true;
  else if (arg === '--dry-run') options.dryRun = true;
  else if (arg === '--by-commits') options.byCommits = true;
  else if (arg === '--keep-on-conflict') options.keepOnConflict = true;
  else if (arg === '--ai-mode') options.aiMode = harness.rest[++i];
  else if (arg === '--host-dir') options.hostDir = harness.rest[++i];
  else if (arg === '--host-wait') options.hostWait = harness.rest[++i];
  else if (arg === '--host-agent') options.hostAgent = harness.rest[++i];
  else if (arg === '--push') options.push = true;
  else if (arg === '--resume') options.resume = harness.rest[++i];
  else if (arg === '--answers') options.answers = harness.rest[++i];
  else if (arg === '--yes') options.yes = true;
  else if (arg === '--accept-defaults') options.acceptDefaults = true;
  else if (arg === '--plan') options.plan = true;
  else if (arg === '--json') options.json = true;
  else if (arg === '--ai-decide') options.aiDecide = true;
  else if (arg === '--no-ai-decide') options.aiDecide = false;
  else if (arg === '--accept-ai-decisions') options.acceptAiDecisions = true;
  else if (arg === '--no-keep-on-conflict') options.keepOnConflict = false;
  else if (arg === '--no-closure') options.closure = false;
  else if (arg === '--no-extra-checks') options.extraChecks = false;
  else if (arg === '--mr-squash') options.mrSquash = true;
  else if (arg === '--no-mr-squash') options.mrSquash = false;
  else if (arg === '--mr-remove-source-branch') options.mrRemoveSourceBranch = true;
  else if (arg === '--no-mr-remove-source-branch') options.mrRemoveSourceBranch = false;
  else if (arg === '--ai-resolve') options.aiResolve = true;
  else if (arg === '--no-ai-resolve') options.aiResolve = false;
  else if (arg === '--with-dependencies') options.withDependencies = true;
  else if (arg === '--no-dependencies') options.dependencies = false;
  else if (arg === '--max-dependency-depth') options.maxDependencyDepth = harness.rest[++i];
  else if (arg === '-b' || arg === '--branches') options.branches = harness.rest[++i];
  else if (arg === '-f' || arg === '--file') options.file = harness.rest[++i];
}

harness.require('src/workflow/release')
  .runRelease(options)
  .catch((error) => {
    events.emit({ event: 'error', code: (error && error.code) || 'ERROR', message: error.message, exitCode: (error && error.exitCode) || 1 });
    console.error(error && error.exitCode ? error.message : error);
    process.exit((error && error.exitCode) || 1);
  });
