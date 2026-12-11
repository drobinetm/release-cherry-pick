'use strict';

// Read-only report of the commit closure of a task in a repository: how many commits it proposes,
// by reason, which files are treated as hubs, and optional expectations. Runs only git log / cherry /
// cat-file style reads, never checks anything out and never writes.
// Usage:
//   node scripts/closure-report.js --repo <dir> --source <ref> --task <ID> [--base staging]
//     [--hub-threshold 15] [--owned-percent 50] [--depth 2] [--list]
//     [--by-files [--reference <ref of a finished release>]]   file-ownership view: owned / shared / left out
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
    else if (arg === '--by-files') options.byFiles = true;
    else if (arg === '--reference') options.reference = next();
    else if (arg === '--expect-include') options.expectInclude = next().split(',').filter(Boolean);
    else if (arg === '--expect-exclude') options.expectExclude = next().split(',').filter(Boolean);
    else if (arg === '--expect-path') options.expectPath = next().split(',').filter(Boolean);
    else if (arg === '--expect-exclude-path') options.expectExcludePath = next().split(',').filter(Boolean);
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

  if (options.byFiles) {
    await reportByFiles({ git, range, equivalent, options, seeds });
    return;
  }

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

// File-ownership report (see src/git/ownership.js), optionally compared with a finished release's files
async function reportByFiles({ git, range, equivalent, options, seeds }) {
  const { computeOwnership } = require('../src/git/ownership');
  const ownership = await computeOwnership({ git, sourceRef: options.source, stagingBranch: options.base, taskId: options.task, seeds, maxDepth: options.depth > 2 ? options.depth : 8 });
  const sharedHunks = [...ownership.shared.values()].reduce((sum, item) => sum + item.hunks.length, 0);
  console.log(`range: ${range.length} commits not on origin/${options.base}; ${equivalent.size} already on the base (patch-id); seeds (tagged): ${seeds.length}`);
  console.log(`owned files: ${ownership.owned.size}; shared files: ${ownership.shared.size} (${sharedHunks} hunks from ${ownership.providers.size} commits); left out: ${ownership.leftOut.length}; hunks already on the base: ${ownership.skipped.length}; unresolved: ${ownership.unresolved.length}`);
  const leftByReason = {};
  for (const item of ownership.leftOut) {
    const key = item.reason.replace(/\(.*\)/, '(...)');
    leftByReason[key] = (leftByReason[key] || 0) + 1;
  }
  console.log('left out by reason:', JSON.stringify(leftByReason));
  for (const item of ownership.warnings.slice(0, 10)) console.log(`  warning ${item.file}: ${item.commit.slice(0, 8)} ${item.reason}`);
  for (const item of ownership.unresolved.slice(0, 10)) console.log(`  unresolved ${item.kind} ${item.name} (${item.file})`);

  let failed = false;
  const task = new Set([...ownership.owned.keys(), ...ownership.shared.keys()]);
  if (options.reference) {
    const ignoredPath = /(^|\/)(specs?|docs?|openspec)\/|\.md$/i;
    const reference = (await git.raw(['diff', '--name-only', `origin/${options.base}`, options.reference])).split('\n').filter(Boolean).filter(file => !ignoredPath.test(file));
    // Files the reference release has that the branch never changed relative to the base differ only
    // because the reference was cut from an older base: not the task's business
    const branchChanged = new Set((await git.raw(['diff', '--name-only', `origin/${options.base}`, options.source])).split('\n').filter(Boolean));
    const baseAge = reference.filter(file => !branchChanged.has(file));
    const onTip = reference.filter(file => ownership.tipFiles.has(file) && branchChanged.has(file));
    const covered = onTip.filter(file => task.has(file));
    const missing = onTip.filter(file => !task.has(file));
    const extra = [...task].filter(file => !reference.includes(file));
    console.log(`reference release: ${reference.length} files; ${baseAge.length} differ only because its base is older (ignored); ${onTip.length} are changed by the branch and exist on its tip; covered ${covered.length} (${Math.round(100 * covered.length / Math.max(1, onTip.length))}%); missing ${missing.length}; extra ${extra.length}`);
    for (const file of missing.slice(0, 40)) {
      const left = ownership.leftOut.find(item => item.file === file);
      console.log(`  missing ${file}${left ? ` — ${left.reason}` : ''}`);
    }
    for (const file of extra.slice(0, 60)) {
      const own = ownership.owned.get(file);
      const sh = ownership.shared.get(file);
      console.log(`  extra  ${file} — ${own ? `owned: ${own.reason}, ${own.detail}` : `shared: ${sh.hunks.slice(0, 2).map(item => `${item.commit.slice(0, 8)} ${item.why}`).join(' | ')}`}`);
    }
  }
  for (const pattern of options.expectPath || []) {
    const ok = task.has(pattern);
    console.log(`expect ${pattern} in the task files: ${ok ? 'ok' : 'FAIL'}`);
    failed = failed || !ok;
  }
  for (const pattern of options.expectExcludePath || []) {
    const hits = [...task].filter(file => file.includes(pattern));
    console.log(`expect no file containing ${pattern}: ${hits.length === 0 ? 'ok' : `FAIL (${hits.length}: ${hits.slice(0, 3).join(', ')})`}`);
    failed = failed || hits.length > 0;
  }
  if (options.list) {
    for (const file of [...ownership.owned.keys()].sort()) console.log(`owned  ${file}`);
    for (const [file, item] of [...ownership.shared].sort()) console.log(`shared ${file} (${item.hunks.length} hunk(s))`);
  }
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(2);
});
