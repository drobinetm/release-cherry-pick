'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { ConfigError } = require('../utils/errors');

// A host run is a directory: request/response files, run.json (how it was started) and state.json (what it waited for when it
// timed out). --resume <runId> starts the SAME release again from run.json: every request that was answered before is reused
// (same prompt -> same answer, see ai/host.js), so the run continues where it stopped; the release branch is not kept between the
// two runs, because replaying is safer than trusting a half-applied working tree.

const { RUN_SCHEMA_ID } = require('../ai/host-schemas');
// What a resume may change; everything else comes from the saved run
const RESUME_OVERRIDES = ['hostWait', 'hostAgent', 'json', 'push'];

function defaultRunsDir(tmpDir = os.tmpdir()) {
  return path.join(tmpDir, 'release-cherry-pick-host');
}

// The options of a run as plain data (no functions, no undefined)
function serializableOptions(options) {
  const out = {};
  for (const [key, value] of Object.entries(options)) {
    if (value === undefined || typeof value === 'function' || key === 'resume') continue;
    out[key] = value;
  }
  return out;
}

function writeRunFile({ runId, runDir, repoRoot, options, answers }) {
  const file = path.join(runDir, 'run.json');
  let previous = null;
  // Only a RESUME continues the saved run; a new run in an old directory starts its own run.json (and answers copy)
  if (options.resume && fs.existsSync(file)) {
    try {
      previous = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      throw new ConfigError(`${file} is not valid JSON (${error.message}): it cannot be resumed`, { cause: error });
    }
  }
  const saved = serializableOptions({ ...options, hostDir: runDir });
  if (options.answers) {
    // A copy inside the run directory: the run can be resumed even if the original file moves
    fs.writeFileSync(path.join(runDir, 'answers.json'), JSON.stringify(answers || {}, null, 2), { mode: 0o600 });
    saved.answers = path.join(runDir, 'answers.json');
  }
  const run = previous
    ? { ...previous, resumes: [...(previous.resumes || []), new Date().toISOString()] }
    : { schema: RUN_SCHEMA_ID, runId, runDir, cwd: repoRoot, createdAt: new Date().toISOString(), options: saved, resumes: [] };
  fs.writeFileSync(file, JSON.stringify(run, null, 2), { mode: 0o600 });
  return run;
}

// `arg`: a run id (a directory of the runs dir) or the path of a run directory. Returns { runId, runDir, run }
function loadRun(arg, { tmpDir = os.tmpdir() } = {}) {
  const candidates = [path.resolve(String(arg)), path.join(defaultRunsDir(tmpDir), String(arg))];
  const runDir = candidates.find(candidate => fs.existsSync(path.join(candidate, 'run.json')));
  if (!runDir) throw new ConfigError(`--resume ${arg}: no run found (looked for run.json in ${candidates.join(' and ')})`);
  let run;
  try {
    run = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'));
  } catch (error) {
    throw new ConfigError(`--resume ${arg}: run.json is not valid JSON (${error.message})`, { cause: error });
  }
  if (run.schema !== RUN_SCHEMA_ID || !run.options) throw new ConfigError(`--resume ${arg}: ${path.join(runDir, 'run.json')} is not a release-cherry-pick host run`);
  return { runId: run.runId, runDir, run };
}

// The options of a resumed run: the saved ones, plus the few the caller may change. It must be started from the same repository.
function prepareResume(options, { repoRoot = null, tmpDir = os.tmpdir() } = {}) {
  const { runDir, run } = loadRun(options.resume, { tmpDir });
  if (repoRoot && run.cwd) {
    let sameRepository;
    try {
      sameRepository = fs.realpathSync(run.cwd) === fs.realpathSync(repoRoot);
    } catch {
      sameRepository = false; // the repository of the saved run no longer exists (moved or deleted)
    }
    if (!sameRepository) throw new ConfigError(`--resume ${options.resume}: this run was started in ${run.cwd}, not in ${repoRoot}`);
  }
  const merged = { ...run.options, hostDir: runDir, resume: run.runId };
  for (const key of RESUME_OVERRIDES) if (options[key] !== undefined) merged[key] = options[key];
  return merged;
}

module.exports = { RUN_SCHEMA_ID, RESUME_OVERRIDES, defaultRunsDir, serializableOptions, writeRunFile, loadRun, prepareResume };
