'use strict';

const { createGit } = require('./instance');
const { loadRange, equivalentOnBase, classify, DOC_FILE, SCRATCH_FILE } = require('./closure');
const { treeFiles, readPsr4Map, psr4Paths, readBlob } = require('./conflict-context');
const { pathIndex, referencesOf, extractViewReferences, extractComponentReferences, extractConfigReferences } = require('./references');
const { isLockOrGeneratedFile } = require('../ai/conflict-result');
const { parseLogPatches, added, isAlreadyApplied, RECORD } = require('./hunks');
const { merge3 } = require('./snapshot');

const defaultGit = createGit();
const { extractQueryColumns, extractMigrationColumns } = require('./schema-check');

const ADDED = new Set(['A', 'R', 'C']);
const MAX_TEXT_BYTES = 400 * 1024;

// FILE OWNERSHIP is the unit of selection, not commits. A task's commits drag other tasks' work along
// as soon as they share a file with it, so instead of recruiting commits the task's FILES are decided:
//   OWNED   files that exist on the source tip and not on the base, and were added by a tagged
//           commit or are (transitively, up to maxDepth rounds) referenced by an owned file or by a
//           hunk the task brings into a shared file — Blade @include/@extends/view()/<x-component>,
//           project classes by PSR-4, config files. Their FINAL state at the source tip is what the
//           task needs. An untagged commit touching a file never makes it owned.
//   SHARED  files that exist on the base and are modified by tagged commits, plus base files that
//           need a symbol an owned file uses (a constant defined in an untagged hunk) or that wire an
//           owned class (a schedule line, a binding, a route). Only the task's HUNKS of them are
//           brought; the rest stays as on the base.
//   LEFT OUT everything else touched on the branch, with the reason.
// Deterministic: no AI.

const isText = (content) => typeof content === 'string' && !content.includes('\0') && Buffer.byteLength(content, 'utf8') <= MAX_TEXT_BYTES;

// "const NAME" / "case NAME" defined in a file's content
const definesConstant = (content, name) => new RegExp(`\\b(?:const|case)\\s+${name}\\b`).test(content || '');

function importsOf(content) {
  const imports = new Map();
  for (const match of String(content).matchAll(/^\s*use\s+\\?([A-Za-z_][\w\\]*?)(?:\s+as\s+(\w+))?\s*;/gm)) {
    imports.set(match[2] || match[1].split('\\').pop(), match[1]);
  }
  return imports;
}

const namespaceOf = (content) => (String(content).match(/^\s*namespace\s+([\w\\]+)\s*;/m) || [])[1] || '';

// Short or relative class name -> fully qualified, through the file's imports and namespace
function qualify(short, imports, namespace) {
  const clean = short.replace(/^\\/, '');
  if (short.startsWith('\\')) return clean;
  const first = clean.split('\\')[0];
  if (imports.has(first)) return imports.get(first) + clean.slice(first.length);
  return namespace ? `${namespace}\\${clean}` : null;
}

// Classes a piece of PHP code uses: X::class / X::CONST / X::method(), new X, extends X, implements X
function classNamesIn(text) {
  const names = new Set();
  for (const match of String(text).matchAll(/\b(?:new|extends|implements)\s+(\\?[A-Z][A-Za-z0-9_\\]*)|(\\?\b[A-Z][A-Za-z0-9_\\]*)::/g)) {
    names.add(match[1] || match[2]);
  }
  return [...names];
}

// Class constants used in a piece of code: [{ short, constant }]
function constantsIn(text) {
  return [...String(text).matchAll(/(\\?\b[A-Z][A-Za-z0-9_\\]*)::([A-Z][A-Z0-9_]{2,})\b/g)].map(match => ({ short: match[1], constant: match[2] }));
}

// Artisan command signatures an owned class declares ("kpi:record-values"): schedules and console
// kernels wire commands by that string
function commandSignatures(content) {
  return [...String(content).matchAll(/\$signature\s*=\s*['"]([a-z][\w:.-]*)/g)].map(match => match[1]);
}

// Strings other files use to wire an owned file in: route names an owned route file defines, the path of an
// owned route file (include/require), an owned view's dotted name, an owned config file's key
function wiringTokens(file, content) {
  const tokens = new Set();
  if (/^routes\//.test(file)) {
    for (const match of content.matchAll(/->name\(\s*['"]([\w.-]+)['"]/g)) tokens.add(match[1]);
    for (const match of content.matchAll(/['"]as['"]\s*=>\s*['"]([\w.-]+)['"]/g)) tokens.add(match[1]);
    tokens.add(file.replace(/^routes\//, ''));
    tokens.add(file);
  }
  const view = file.match(/^resources\/views\/(.+?)(?:\.blade)?\.php$/);
  if (view && !view[1].startsWith('components/')) tokens.add(view[1].split('/').join('.'));
  const config = file.match(/^config\/([\w-]+)\.php$/);
  if (config) tokens.add(config[1]);
  return [...tokens].filter(token => token.length >= 6);
}

// Is what a commit added already in `state`? Each run of consecutive added lines has to appear there as the same
// consecutive lines (not just line by line: "}" or "return;" are everywhere)
function alreadyContains(state, before, after) {
  const beforeLines = new Set(String(before).split('\n'));
  const runs = [];
  let run = [];
  for (const line of String(after).split('\n')) {
    if (!beforeLines.has(line)) {
      run.push(line);
    } else if (run.length > 0) {
      runs.push(run);
      run = [];
    }
  }
  if (run.length > 0) runs.push(run);
  const meaningful = runs.filter(lines => lines.some(line => line.trim() !== ''));
  if (meaningful.length === 0) return false;
  const text = String(state);
  return meaningful.every(lines => text.includes(lines.join('\n')));
}

// The hunk that CREATES a file (@@ -0,0 +1,94 @@). When the file already exists on the base it is not a change the task
// carries: it holds whatever the creating commit registered, mostly other features'. A tagged commit's own hunks are exempt.
const isCreationHunk = (hunk) => /^@@ -0,0 /.test(hunk.header);

// Class names an owned PHP file declares (the words that other files use to wire it)
function declaredClasses(content) {
  return [...String(content).matchAll(/^\s*(?:final\s+|abstract\s+)?(?:class|interface|trait|enum)\s+([A-Za-z_]\w*)/gm)].map(match => match[1]);
}

// References (same shape as references.js) of a piece of code that lives in `filePath`, whose full
// content at the tip is `fileContent` (for its imports and namespace)
function referencesInText(filePath, text, fileContent, psr4) {
  const refs = [];
  for (const name of extractViewReferences(text)) {
    const relative = name.split('.').join('/');
    refs.push({ kind: 'view', name, expected: `resources/views/${relative}.blade.php`, satisfiedBy: (index) => index.hasSuffix(`${relative}.blade.php`) || index.hasSuffix(`${relative}.php`) });
  }
  for (const name of extractComponentReferences(text)) {
    const segments = name.split('.');
    const viewPath = `components/${segments.join('/')}.blade.php`;
    const classPath = `View/Components/${segments.map(s => s.split('-').map(p => p.charAt(0).toUpperCase() + p.slice(1)).join('')).join('/')}.php`;
    refs.push({ kind: 'component', name, expected: `resources/views/${viewPath}`, satisfiedBy: (index) => index.hasSuffix(viewPath) || index.hasSuffix(classPath) });
  }
  for (const name of extractConfigReferences(text)) {
    refs.push({ kind: 'config', name, expected: `config/${name}.php`, satisfiedBy: (index) => index.has(`config/${name}.php`) });
  }
  if (/\.php$/i.test(filePath)) {
    const imports = importsOf(fileContent);
    const namespace = namespaceOf(fileContent);
    const fqcns = new Set();
    for (const short of classNamesIn(text)) {
      const fqcn = qualify(short, imports, namespace);
      if (fqcn) fqcns.add(fqcn);
    }
    for (const match of String(text).matchAll(/^\s*use\s+\\?([A-Za-z_][\w\\]*?)(?:\s+as\s+\w+)?\s*;/gm)) fqcns.add(match[1]);
    for (const fqcn of fqcns) {
      const expected = psr4Paths(fqcn, psr4);
      if (expected.length > 0) refs.push({ kind: 'class', name: fqcn, expected: expected[0], satisfiedBy: (index) => expected.some(file => index.has(file)) });
    }
  }
  return refs;
}

// `seeds` are the tagged commits ({ hash, message }); returns
//   owned      Map file -> { reason, detail }
//   shared     Map file -> { hunks: [{ commit, subject, hunk, why }] }   (to bring, history order)
//   leftOut    [{ file, reason, commits }]
//   skipped    hunks already on the base by content: [{ file, commit, why }]
//   unresolved things the task needs that nothing provides: [{ kind, name, file }]
//   needs      things the task's SHARED hunks reference that the base lacks and other commits of the branch add: [{ kind, name, file, expected, adders }] — prerequisites, not taken unless `includeFiles` lists the providing files
//   providers  Map hash -> { subject, files: Set } commits that provide the shared hunks (traceability)
async function computeOwnership({ git = defaultGit, sourceRef, stagingBranch, taskId, seeds = [], maxDepth = 8, includeFiles = [] }) {
  const baseRef = `origin/${stagingBranch}`;
  const range = await loadRange(git, sourceRef, stagingBranch);
  const equivalent = await equivalentOnBase(git, sourceRef, stagingBranch);
  const usable = range.filter(commit => !equivalent.has(commit.hash));
  const seedHashes = new Set(seeds.map(seed => seed.hash));
  const tipFiles = await treeFiles(git, sourceRef);
  const baseFiles = await treeFiles(git, baseRef);
  const baseIndex = pathIndex(baseFiles);
  const psr4 = await readPsr4Map(git, sourceRef);

  // Files added on the branch (not on the base, on the tip) and who added them
  const addedBy = new Map();
  for (const commit of usable) {
    for (const change of commit.changes) {
      if (ADDED.has(change.status) && tipFiles.has(change.path) && !baseFiles.has(change.path)) {
        if (!addedBy.has(change.path)) addedBy.set(change.path, []);
        addedBy.get(change.path).push(commit);
      }
    }
  }
  const newAtTip = [...tipFiles].filter(file => !baseFiles.has(file));
  const isTestFile = (file) => /^tests?\//i.test(file);
  const never = (file) => isLockOrGeneratedFile(file) || DOC_FILE.test(file) || SCRATCH_FILE.test(file);

  const blobs = new Map();
  const tipContent = async (file) => {
    if (!blobs.has(file)) blobs.set(file, await readBlob(git, sourceRef, file));
    return blobs.get(file);
  };
  // The task's version of a file: the changes of commits tagged for ANOTHER task are left out (they are
  // theirs, and would drag their classes in through the references), the rest is chained 3-way from
  // the file as it was on the base. Falls back to the tip when the chain can't be built.
  const stateCache = new Map();
  const warnings = [];
  const otherTask = (commit) => classify(commit, taskId) === 'other-task';
  const stateContent = async (file) => {
    if (stateCache.has(file)) return stateCache.get(file);
    const touching = usable.filter(commit => commit.files.includes(file));
    let result = await tipContent(file);
    if (touching.some(otherTask) && isText(result)) {
      let state = await baseContent(file);
      for (const commit of touching) {
        if (otherTask(commit)) continue;
        const before = await readBlob(git, `${commit.hash}^`, file);
        const after = await readBlob(git, commit.hash, file);
        if (before === after) continue;
        const step = merge3(process.cwd(), state, before, after);
        if (step.conflict) {
          // The commit's change is already in the task's version (the same edit applied twice on the branch, or
          // carried by an earlier commit): nothing to report
          if (alreadyContains(state, before, after)) continue;
          // Typically the same change applied twice on the branch, or an edit that overlaps another task's
          // hunks: left out, and reported so the file gets a human look
          warnings.push({ file, commit: commit.hash, subject: commit.subject, reason: 'does not apply cleanly onto the task version of the file; skipped' });
          continue;
        }
        state = step.content;
      }
      if (state !== null) result = state;
    }
    stateCache.set(file, result);
    return result;
  };
  const baseBlobs = new Map();
  const baseContent = async (file) => {
    if (!baseBlobs.has(file)) baseBlobs.set(file, await readBlob(git, baseRef, file));
    return baseBlobs.get(file);
  };

  // Patches of the whole range, once: hunks per commit and file
  const logText = await git.raw(['log', '-p', '-U2', '--no-merges', '--reverse', sourceRef, '--not', baseRef, `--format=${RECORD}%H`]);
  const patches = new Map(parseLogPatches(logText).map(item => [item.hash, item.files]));

  // OWNED seeds: added by a tagged commit
  const owned = new Map();
  for (const [file, commits] of addedBy) {
    const tagged = commits.find(commit => seedHashes.has(commit.hash));
    if (tagged && !never(file)) owned.set(file, { reason: 'added by a tagged commit', detail: `${tagged.hash.slice(0, 8)} ${tagged.subject}` });
  }

  // Files the person chose to take along although only other work adds them (see prerequisites.js)
  for (const file of includeFiles) {
    if (tipFiles.has(file) && !baseFiles.has(file) && !never(file) && !owned.has(file)) owned.set(file, { reason: 'prerequisite included at your request', detail: (addedBy.get(file) || []).map(commit => commit.hash.slice(0, 8)).join(', ') });
  }

  // A migration taken along as a prerequisite brings its table's other migrations of the branch (they form a sequence) and the
  // seeders those run by name: they are the same change, shipped as the branch has them
  const tablesOf = (text) => [...String(text).matchAll(/Schema::(?:table|create)\(\s*['"](\w+)['"]/g)].map(match => match[1]);
  const isMigration = (file) => /^database\/migrations\/[^/]+\.php$/.test(file);
  const includedMigrations = [...owned].filter(([file, item]) => isMigration(file) && /^prerequisite included/.test(item.reason)).map(([file]) => file);
  if (includedMigrations.length > 0) {
    const tables = new Set();
    for (const file of includedMigrations) for (const table of tablesOf(await tipContent(file))) tables.add(table);
    for (const file of newAtTip) {
      if (!isMigration(file) || owned.has(file) || never(file)) continue;
      const content = await tipContent(file);
      if (isText(content) && tablesOf(content).some(table => tables.has(table))) owned.set(file, { reason: 'prerequisite included at your request (same table as an included migration)', detail: (addedBy.get(file) || []).map(commit => commit.hash.slice(0, 8)).join(', ') });
    }
    for (const [file] of [...owned]) {
      if (!isMigration(file)) continue;
      for (const match of String((await tipContent(file)) || '').matchAll(/['"]--class['"]\s*=>\s*['"](\w+)['"]/g)) {
        const seeder = `database/seeders/${match[1]}.php`;
        if (newAtTip.includes(seeder) && !owned.has(seeder)) owned.set(seeder, { reason: 'prerequisite included at your request (seeder run by an included migration)', detail: (addedBy.get(seeder) || []).map(commit => commit.hash.slice(0, 8)).join(', ') });
      }
    }
  }

  const shared = new Map();
  const skipped = [];
  const providers = new Map();
  const taken = new Set();
  const isSharedFile = (file) => baseFiles.has(file) && tipFiles.has(file) && !owned.has(file) && !never(file);
  const bring = async ({ commit, file, hunk, why }) => {
    const key = `${commit.hash}\0${file}\0${hunk.header}`;
    if (taken.has(key)) return false;
    taken.add(key);
    const onBase = await baseContent(file);
    if (onBase !== null && isAlreadyApplied(onBase, hunk)) {
      skipped.push({ file, commit: commit.hash, why: 'already on the base by content' });
      return false;
    }
    if (!shared.has(file)) shared.set(file, { hunks: [] });
    shared.get(file).hunks.push({ commit: commit.hash, subject: commit.subject, hunk, why });
    if (!providers.has(commit.hash)) providers.set(commit.hash, { subject: commit.subject, files: new Set() });
    providers.get(commit.hash).files.add(file);
    return true;
  };

  // SHARED 1: the hunks of the tagged commits in files that exist on the base
  for (const commit of usable.filter(item => seedHashes.has(item.hash))) {
    for (const filePatch of patches.get(commit.hash) || []) {
      if (!isSharedFile(filePatch.path) || filePatch.binary) continue;
      for (const hunk of filePatch.hunks) await bring({ commit, file: filePatch.path, hunk, why: 'tagged commit' });
    }
  }

  const unresolved = [];
  const scannedFiles = new Set();
  const scannedConsumers = new Set();
  const commitBy = new Map(usable.map(commit => [commit.hash, commit]));

  // Everything the task needs, to a fixed point: owned files and brought hunks pull in what they
  // reference; owned classes pull in the hunks that wire them
  for (let round = 0; round < maxDepth; round++) {
    let changed = false;
    unresolved.length = 0;
    const ownIfNew = (ref, from) => {
      if (ref.satisfiedBy(baseIndex) || ref.satisfiedBy(pathIndex([...owned.keys()]))) return;
      const provider = newAtTip.find(candidate => !owned.has(candidate) && !never(candidate) && ref.satisfiedBy(pathIndex([candidate])));
      if (provider) {
        const by = (addedBy.get(provider) || [])[0];
        owned.set(provider, { reason: `referenced by ${from}`, detail: by ? `added by ${by.hash.slice(0, 8)} ${by.subject}${classify(by, taskId) === 'other-task' ? ' (another task)' : ''}` : 'added by a merge' });
        changed = true;
      } else {
        unresolved.push({ kind: ref.kind, name: ref.name, file: from, expected: ref.expected });
      }
    };

    // A: references of the owned files
    for (const [file] of [...owned]) {
      if (scannedFiles.has(file)) continue;
      const content = await stateContent(file);
      if (!isText(content)) continue;
      scannedFiles.add(file);
      for (const ref of referencesOf(file, content, psr4)) ownIfNew(ref, file);
    }

    // E: consumers — new files of the branch that use something the task owns (a controller that calls an
    // owned builder, a component that renders an owned view model). Files whose every adder is tagged for
    // another task stay with that task.
    const ownedIndex = pathIndex([...owned.keys()]);
    for (const candidate of newAtTip) {
      if (owned.has(candidate) || never(candidate) || scannedConsumers.has(candidate)) continue;
      const adders = addedBy.get(candidate) || [];
      if (adders.length > 0 && adders.every(adder => classify(adder, taskId) === 'other-task')) continue;
      const content = await stateContent(candidate);
      if (!isText(content)) continue;
      scannedConsumers.add(candidate);
      const uses = referencesOf(candidate, content, psr4).find(ref => !ref.satisfiedBy(baseIndex) && ref.satisfiedBy(ownedIndex));
      if (uses) {
        const by = adders[0];
        owned.set(candidate, { reason: `uses ${uses.name}, which the task owns`, detail: by ? `added by ${by.hash.slice(0, 8)} ${by.subject}` : 'added by a merge' });
        changed = true;
      } else {
        scannedConsumers.delete(candidate);
      }
    }

    // F: classes of the same namespace an owned PHP file uses without importing them
    for (const [file] of [...owned]) {
      if (!file.endsWith('.php')) continue;
      const content = await stateContent(file);
      if (!isText(content)) continue;
      const namespace = namespaceOf(content);
      if (!namespace) continue;
      const imported = new Set([...importsOf(content).keys()]);
      const names = new Set();
      for (const match of content.matchAll(/\b(?:new|implements|extends|instanceof)\s+([A-Z]\w+)|\b([A-Z]\w+)\s+\$|\b([A-Z]\w+)::|[(,]\s*\??([A-Z]\w+)\s+\$|:\s*\??([A-Z]\w+)/g)) {
        const name = match.slice(1).find(Boolean);
        if (name && !imported.has(name)) names.add(name);
      }
      for (const name of names) {
        const paths = psr4Paths(`${namespace}\\${name}`, psr4);
        if (paths.length === 0 || paths.some(candidate => owned.has(candidate) || baseFiles.has(candidate))) continue;
        const provider = paths.find(candidate => newAtTip.includes(candidate) && !never(candidate));
        if (!provider) continue;
        const by = (addedBy.get(provider) || [])[0];
        if (by && (addedBy.get(provider) || []).every(adder => classify(adder, taskId) === 'other-task')) continue;
        owned.set(provider, { reason: `same namespace as ${file}, which uses ${name}`, detail: by ? `added by ${by.hash.slice(0, 8)} ${by.subject}` : 'added by a merge' });
        changed = true;
      }
    }

    // G: siblings — a new file of the branch in a directory where most of the new files are owned and
    // whose adders are not all tagged for another task
    const dirOf = (file) => file.slice(0, file.lastIndexOf('/'));
    const newByDir = new Map();
    for (const file of newAtTip) {
      if (never(file) || isTestFile(file)) continue;
      const adders = addedBy.get(file) || [];
      if (adders.length > 0 && adders.every(adder => classify(adder, taskId) === 'other-task')) continue;
      const dir = dirOf(file);
      if (!newByDir.has(dir)) newByDir.set(dir, []);
      newByDir.get(dir).push(file);
    }
    for (const [dir, files] of newByDir) {
      const mine = files.filter(file => owned.has(file));
      // a cluster, not a pair: a directory that holds one file per feature (routes/inc, config) must not turn the neighbour of a single
      // owned file into the task's, which then drags in everything that neighbour references
      if (mine.length < 3 || mine.length * 2 < files.length) continue;
      for (const file of files) {
        if (owned.has(file)) continue;
        const by = (addedBy.get(file) || [])[0];
        owned.set(file, { reason: `sibling of ${mine.length} owned file(s) in ${dir}`, detail: by ? `added by ${by.hash.slice(0, 8)} ${by.subject}` : 'added by a merge' });
        changed = true;
      }
    }

    // C: constants an owned file or a brought hunk uses that the base lacks and an untagged hunk defines
    const constantSources = [];
    for (const [file] of owned) {
      if (!file.endsWith('.php')) continue;
      const content = await stateContent(file);
      if (isText(content)) constantSources.push({ file, content, text: content });
    }
    for (const [file, item] of shared) {
      const content = (await tipContent(file)) || '';
      constantSources.push({ file, content, text: item.hunks.map(entry => added(entry.hunk).join('\n')).join('\n') });
    }
    for (const source of constantSources) {
      const imports = importsOf(source.content);
      const namespace = namespaceOf(source.content);
      for (const { short, constant } of constantsIn(source.text)) {
        const className = qualify(short, imports, namespace);
        if (!className) continue;
        const target = psr4Paths(className, psr4).find(candidate => baseFiles.has(candidate));
        if (!target || owned.has(target)) continue;
        const onBase = await baseContent(target);
        if (onBase === null || definesConstant(onBase, constant)) continue;
        let found = false;
        for (const commit of usable) {
          for (const filePatch of patches.get(commit.hash) || []) {
            if (filePatch.path !== target) continue;
            for (const hunk of filePatch.hunks) {
              if (added(hunk).some(line => definesConstant(line, constant))) {
                if (isCreationHunk(hunk)) continue;
                if (await bring({ commit, file: target, hunk, why: `defines ${className.split('\\').pop()}::${constant}, used by ${source.file}` })) changed = true;
                found = true;
              }
            }
          }
        }
        if (!found) unresolved.push({ kind: 'constant', name: `${className}::${constant}`, file: source.file });
      }
    }

    // D: hunks that wire an owned thing into a file of the base: a class (schedule line, binding), a command
    // signature, a route name an owned route file defines (menu entries), an owned route file's path
    // (the include in routes/web.php), an owned view's name or config file. Hunks of commits tagged for
    // ANOTHER task never count: their wiring belongs to that task.
    const names = new Map();
    for (const [file] of owned) {
      if (!file.endsWith('.php')) continue;
      const content = await stateContent(file);
      if (!isText(content)) continue;
      for (const name of declaredClasses(content)) if (name.length >= 6) names.set(name, file);
      for (const signature of commandSignatures(content)) names.set(signature, file);
    }
    for (const [file] of owned) {
      const content = await stateContent(file);
      for (const token of wiringTokens(file, isText(content) ? content : '')) names.set(token, file);
    }
    if (names.size > 0) {
      const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, (char) => `\\${char}`);
      const pattern = new RegExp(`(?<![\\w-])(${[...names.keys()].map(escape).join('|')})(?![\\w-])`);
      for (const commit of usable) {
        if (otherTask(commit)) continue;
        for (const filePatch of patches.get(commit.hash) || []) {
          if (!isSharedFile(filePatch.path) || filePatch.binary) continue;
          for (const hunk of filePatch.hunks) {
            const hit = added(hunk).map(line => line.match(pattern)).find(Boolean);
            if (hit && !isCreationHunk(hunk) && await bring({ commit: commitBy.get(commit.hash), file: filePatch.path, hunk, why: `wires ${hit[1]}, which the task owns` })) changed = true;
          }
        }
      }
    }
    if (!changed) break;
  }

  // NEEDS: what the task's brought hunks reference that neither the base nor the owned files provide but other commits of the
  // branch add (a class a constructor now asks for, a component a view renders). The hunks cannot work without them.
  const needs = [];
  const ownedAtEnd = pathIndex([...owned.keys()]);
  for (const [file, item] of shared) {
    const text = item.hunks.map(entry => added(entry.hunk).join('\n')).join('\n');
    for (const ref of referencesOf(file, text, psr4)) {
      if (ref.satisfiedBy(baseIndex) || ref.satisfiedBy(ownedAtEnd)) continue;
      const provider = newAtTip.find(candidate => !never(candidate) && ref.satisfiedBy(pathIndex([candidate])));
      if (!provider || needs.some(need => need.expected === provider && need.file === file)) continue;
      needs.push({ kind: ref.kind, name: ref.name, file, expected: provider, adders: (addedBy.get(provider) || []).map(commit => commit.hash) });
    }
  }

  // Columns the task's code queries that no migration of the base creates, and that a migration the branch adds does: the code cannot
  // work on the base's schema without it. Only reported (kind 'migration'); the person decides, and a migration is never edited.
  const migrationFiles = newAtTip.filter(file => /^database\/migrations\/[^/]+\.php$/.test(file) && !never(file));
  if (migrationFiles.length > 0) {
    const known = new Set(['id', 'created_at', 'updated_at', 'deleted_at']);
    const baseLines = await git.raw(['grep', '-h', '-E', '\\$table->|renameColumn', baseRef, '--', 'database/migrations']).catch(() => '');
    for (const line of baseLines.split('\n')) for (const column of extractMigrationColumns(line)) known.add(column);
    // what an owned (included) migration creates is not missing any more
    for (const [file] of owned) {
      if (!isMigration(file)) continue;
      for (const line of String((await tipContent(file)) || '').split('\n')) for (const column of extractMigrationColumns(line)) known.add(column);
    }
    const used = new Map();
    const scan = (file, text) => {
      for (const line of String(text).split('\n')) for (const column of extractQueryColumns(line)) if (!known.has(column) && !used.has(column)) used.set(column, file);
    };
    for (const [file] of owned) {
      if (!file.endsWith('.php') || file.startsWith('database/')) continue;
      const content = await stateContent(file);
      if (isText(content)) scan(file, content);
    }
    for (const [file, item] of shared) scan(file, item.hunks.map(entry => added(entry.hunk).join('\n')).join('\n'));
    for (const [column, file] of used) {
      for (const migration of migrationFiles) {
        const content = await tipContent(migration);
        if (!isText(content) || !content.split('\n').some(line => extractMigrationColumns(line).includes(column))) continue;
        needs.push({ kind: 'migration', name: column, file, expected: migration, adders: (addedBy.get(migration) || []).map(commit => commit.hash) });
        break;
      }
    }
  }

  // ADD/ADD: files the base and the branch each introduced on their own (absent at the branch point): there is no
  // usable BASE for them, so they can only be merged 2-way
  const branchPoint = (await git.raw(['merge-base', sourceRef, baseRef])).trim();
  const branchPointFiles = await treeFiles(git, branchPoint);
  const addAdd = new Set([...shared.keys()].filter(file => !branchPointFiles.has(file)));

  // LEFT OUT: whatever else the branch touches
  const touching = new Map();
  for (const commit of usable) {
    for (const file of commit.files) {
      if (owned.has(file) || shared.has(file)) continue;
      if (!touching.has(file)) touching.set(file, []);
      touching.get(file).push(commit);
    }
  }
  const leftOut = [...touching].map(([file, commits]) => {
    let reason = 'not referenced by the task';
    if (never(file)) reason = 'documentation, lock or scratch file';
    else if (!tipFiles.has(file)) reason = 'not on the source tip any more';
    else if (commits.every(commit => classify(commit, taskId) === 'other-task')) reason = `belongs to another task (${[...new Set(commits.map(commit => (commit.subject.match(/^\[([^\]]+)\]/) || [])[1]))].filter(Boolean).slice(0, 3).join(', ')})`;
    return { file, reason, commits: commits.map(commit => commit.hash) };
  }).sort((a, b) => a.file.localeCompare(b.file));

  return {
    owned, shared, leftOut, skipped, unresolved, needs, warnings, providers, tipFiles, baseFiles, range: usable.length, addAdd,
    // history position of each usable commit (hunks are applied in this order), and the task's version of a file
    order: new Map(usable.map((commit, index) => [commit.hash, index])),
    stateContent
  };
}

module.exports = {
  alreadyContains, importsOf, namespaceOf, qualify, computeOwnership, referencesInText, declaredClasses, definesConstant, constantsIn, classNamesIn };
