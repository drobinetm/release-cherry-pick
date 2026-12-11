'use strict';

// Read-only report of the commit closure of a task in a repository: how many commits it proposes,
// by reason, which files are treated as hubs, and optional expectations. Runs only git log / cherry /
// cat-file style reads, never checks anything out and never writes.
// Usage:
//   node scripts/closure-report.js --repo <dir> --source <ref> --task <ID> [--base staging]
//     [--hub-threshold 15] [--owned-percent 50] [--depth 2] [--list]
//     [--expect-include <hash,...>] [--expect-exclude <hash,...>] [--expect-path <path,...>]
// Exit code 1 when an expectation fails.

const path = require('path');

function parseArgs(argv) {
  const options = { base: 'staging', depth: 2, list: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === '--repo') options.repo = path.resolve(next());
    else if (arg === '--source') options.source = next();
    else if (arg === '--task') options.task = next();
    else if (arg === '--base') options.base = next();
    else if (arg === '--hub-threshold') options.hubThreshold = Number(next());
    else if (arg === '--owned-percent') options.ownedPercent = Number(next());
    else if (arg === '--depth') options.depth = Number(next());
    else if (arg === '--list') options.list = true;
    else if (arg === '--expect-include') options.expectInclude = next().split(',').filter(Boolean);
    else if (arg === '--expect-exclude') options.expectExclude = next().split(',').filter(Boolean);
    else if (arg === '--expect-path') options.expectPath = next().split(',').filter(Boolean);
    else throw new Error(`Unknown argument ${arg}`);
  }
  for (const required of ['repo', 'source', 'task']) {
    if (!options[required]) throw new Error(`--${required} is required`);
  }
  return options;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  // The git modules bind to the working directory: go to the repository first
  process.chdir(options.repo);
  const { createGit } = require('../src/git/instance');
  const { computeTaskClosure, loadRange, equivalentOnBase, classify } = require('../src/git/closure');

  const git = createGit();
  const range = await loadRange(git, options.source, options.base);
  const equivalent = await equivalentOnBase(git, options.source, options.base);
  const seeds = range
    .filter(commit => !equivalent.has(commit.hash) && classify(commit, options.task) === 'tagged')
    .map(commit => ({ hash: commit.hash, message: commit.subject }));

  const closureOptions = { git, sourceRef: options.source, stagingBranch: options.base, taskId: options.task, seeds, maxDepth: options.depth };
  if (options.hubThreshold !== undefined) closureOptions.hubThreshold = options.hubThreshold;
  if (options.ownedPercent !== undefined) closureOptions.ownedPercent = options.ownedPercent;
  const closure = await computeTaskClosure(closureOptions);

  const count = (items, key) => items.reduce((acc, item) => ({ ...acc, [item[key]]: (acc[item[key]] || 0) + 1 }), {});
  console.log(`range: ${range.length} commits not on origin/${options.base}; ${closure.alreadyOnBase.length} already on the base (patch-id); seeds (tagged): ${seeds.length}`);
  console.log(`selected: ${closure.entries.length}`, JSON.stringify(count(closure.entries, 'reason')));
  console.log('candidates by reason:', JSON.stringify(count(closure.candidates, 'reason')));
  if (closure.hubs) {
    console.log(`hub files (touched by more than ${closure.thresholds ? closure.thresholds.hubThreshold : '?'} commits) that blocked recruiting: ${closure.hubs.length}`);
    for (const hub of closure.hubs.slice(0, 10)) {
      console.log(`  ${String(hub.commits).padStart(4)} commits  ${String(hub.blocked).padStart(4)} not recruited  ${hub.file}`);
    }
  }

  let failed = false;
  const selected = new Map(closure.entries.map(entry => [entry.hash, entry]));
  const byPrefix = (prefix) => [...selected.keys()].find(hash => hash.startsWith(prefix));
  for (const prefix of options.expectInclude || []) {
    const ok = Boolean(byPrefix(prefix));
    console.log(`expect include ${prefix}: ${ok ? 'ok' : 'FAIL'}`);
    failed = failed || !ok;
  }
  for (const prefix of options.expectExclude || []) {
    const ok = !byPrefix(prefix);
    console.log(`expect exclude ${prefix}: ${ok ? 'ok' : 'FAIL'}`);
    failed = failed || !ok;
  }
  for (const file of options.expectPath || []) {
    const touching = closure.candidates.filter(entry => entry.reason !== 'ignored' && entry.files.includes(file));
    const missing = touching.filter(entry => !entry.selected);
    console.log(`expect all ${touching.length} commit(s) touching ${file} selected: ${missing.length === 0 ? 'ok' : `FAIL (${missing.length} missing)`}`);
    failed = failed || missing.length > 0;
  }
  if (options.list) {
    for (const entry of closure.entries) {
      console.log(`${entry.hash.slice(0, 9)} [${entry.reason}] (${entry.author}) ${entry.subject}`);
    }
  }
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(2);
});
