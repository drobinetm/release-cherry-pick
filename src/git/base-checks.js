'use strict';

// release.baseChecks: commands that must pass on the CLEAN base (the project's static analysis, for instance). --plan runs each once
// and reports one that already fails there, because every commit that goes through a hook running it will fail whatever it changes.
// Read-only: it never checks anything out. It runs only when the working tree IS the base (same tree as origin/<staging>, nothing
// changed); otherwise it says so instead of guessing. No shell: the command is a program and its arguments.

const { execFile } = require('child_process');

const DEFAULT_TIMEOUT_SECONDS = 600;
const TAIL = 1500;

function execute(command, { cwd, timeoutMs }) {
  return new Promise(resolve => {
    execFile(command[0], command.slice(1), { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
      const output = `${stdout}${stderr}`.trim();
      if (!error) resolve({ ok: true, output });
      else resolve({ ok: false, timedOut: Boolean(error.killed), notFound: error.code === 'ENOENT', output: output || error.message });
    });
  });
}

// returns [{ name, command, status: 'passed' | 'failed' | 'not-run', detail }]
async function runBaseChecks({ git, cwd = process.cwd(), config, stagingBranch, exec = execute }) {
  const checks = (config && config.release && config.release.baseChecks) || [];
  if (checks.length === 0) return [];
  const base = `origin/${stagingBranch}`;
  const notRun = (reason) => checks.map(check => ({ name: check.name, command: check.command, status: 'not-run', detail: reason }));
  try {
    const headTree = (await git.raw(['rev-parse', 'HEAD^{tree}'])).trim();
    const baseTree = (await git.raw(['rev-parse', `${base}^{tree}`])).trim();
    if (headTree !== baseTree) return notRun(`the working tree is not ${base} (check out ${stagingBranch}, up to date, to run it)`);
    const dirty = (await git.raw(['status', '--porcelain', '--untracked-files=no'])).trim();
    if (dirty) return notRun('the working tree has uncommitted changes');
  } catch (error) {
    return notRun(`could not compare the working tree with ${base}: ${error.message}`);
  }
  const results = [];
  for (const check of checks) {
    const outcome = await exec(check.command, { cwd, timeoutMs: (check.timeoutSeconds || DEFAULT_TIMEOUT_SECONDS) * 1000 });
    if (outcome.ok) results.push({ name: check.name, command: check.command, status: 'passed', detail: '' });
    else if (outcome.notFound) results.push({ name: check.name, command: check.command, status: 'not-run', detail: `${check.command[0]} was not found` });
    else results.push({ name: check.name, command: check.command, status: 'failed', detail: outcome.timedOut ? `timed out after ${check.timeoutSeconds || DEFAULT_TIMEOUT_SECONDS} s` : outcome.output.slice(-TAIL) });
  }
  return results;
}

module.exports = { runBaseChecks };
