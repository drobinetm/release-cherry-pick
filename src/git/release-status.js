'use strict';

const logger = require('../utils/logger');

const STATUS_ICONS = { PROCEDE: '✓', CONFLICT: '⚠', SKIPPED: '·', BLOCKED: '⛔' };

// "depends on PB-T1480 (release/PB-T1480-x, MR: https://...)" for each dependency of a result
function describeDependsOn(dependsOn = []) {
  return dependsOn.map(dep => {
    const details = [dep.branch, dep.mrLink ? `MR: ${dep.mrLink}` : null, dep.status].filter(Boolean).join(', ');
    return details ? `${dep.taskId} (${details})` : dep.taskId;
  }).join(', ');
}

class ReleaseStatus {
  constructor() {
    this.results = [];
    // Warnings recorded while a task is processed, attached to its result when it's marked
    this.pendingNotes = new Map();
  }

  // e.g. commits that mention the task ID without following the "[TASK-ID] ..." convention
  addNote(taskId, note) {
    if (!this.pendingNotes.has(taskId)) {
      this.pendingNotes.set(taskId, []);
    }
    this.pendingNotes.get(taskId).push(note);
  }

  addResult(taskId, branch, status, details = {}) {
    this.results.push({
      taskId,
      branch,
      status, // 'PROCEDE' | 'NO PROCEDE' | 'CONFLICT' | 'SKIPPED' | 'BLOCKED'
      mrLink: details.mrLink || null,
      // Tasks this one was stacked on (or, when BLOCKED, depends on): [{ taskId, branch, mrLink, status }]
      dependsOn: details.dependsOn || [],
      conflicts: details.conflicts || [],
      reason: details.reason || null,
      notes: this.pendingNotes.get(taskId) || [],
      timestamp: new Date().toISOString()
    });
    this.pendingNotes.delete(taskId);
  }

  markProcede(taskId, branch, mrLink = null, dependsOn = []) {
    this.addResult(taskId, branch, 'PROCEDE', { mrLink, dependsOn });
  }

  // The task needs other unreleased work first and couldn't (or wasn't allowed to) release it:
  // nothing was pushed for it. dependsOn: [{ taskId, branch?, mrLink?, status? }]
  markBlocked(taskId, branch, dependsOn = [], reason = null) {
    this.addResult(taskId, branch, 'BLOCKED', { dependsOn, reason });
  }

  // reasons: why the branch couldn't be processed (e.g. release branch already exists, git error)
  markNoProcede(taskId, branch, reasons = []) {
    this.addResult(taskId, branch, 'NO PROCEDE', { reason: reasons.join('; ') || null });
  }

  markConflict(taskId, branch, conflicts = []) {
    this.addResult(taskId, branch, 'CONFLICT', { conflicts });
  }

  markSkipped(taskId, branch, reason = null) {
    this.addResult(taskId, branch, 'SKIPPED', { reason });
  }

  getResults() {
    return this.results;
  }

  getProcedeCount() {
    return this.results.filter(r => r.status === 'PROCEDE').length;
  }

  getNoProcedeCount() {
    return this.results.filter(r => r.status === 'NO PROCEDE').length;
  }

  getConflictCount() {
    return this.results.filter(r => r.status === 'CONFLICT').length;
  }

  getSkippedCount() {
    return this.results.filter(r => r.status === 'SKIPPED').length;
  }

  getBlockedCount() {
    return this.results.filter(r => r.status === 'BLOCKED').length;
  }

  // Release branches actually left behind by this run: only PROCEDE ones were pushed and kept —
  // CONFLICT/SKIPPED/NO PROCEDE branches are either never created or deleted again as empty
  // (see restoreStartingPoint in git/repo-state.js).
  getCreatedBranches() {
    return this.results.filter(r => r.status === 'PROCEDE').map(r => r.branch);
  }

  getSummary() {
    return {
      total: this.results.length,
      procede: this.getProcedeCount(),
      noProcede: this.getNoProcedeCount(),
      conflict: this.getConflictCount(),
      skipped: this.getSkippedCount(),
      blocked: this.getBlockedCount(),
      results: this.results
    };
  }

  displaySummary() {
    logger.header('Release Summary');

    console.log('\nResults:');
    console.log('─'.repeat(80));

    for (const result of this.results) {
      const icon = STATUS_ICONS[result.status] || '✖';
      console.log(`${icon} [${result.taskId}] ${result.branch} — ${result.status}`);

      if (result.mrLink) {
        console.log(`  MR: ${result.mrLink}`);
      }

      if (result.dependsOn.length > 0) {
        console.log(`  ${result.status === 'BLOCKED' ? 'Blocked by' : 'Stacked on'}: ${describeDependsOn(result.dependsOn)}`);
      }

      if (result.status === 'CONFLICT') {
        console.log(`  Needs manual resolution. Conflicting files: ${result.conflicts.join(', ')}`);
      } else if (result.status === 'SKIPPED') {
        console.log(`  ${result.reason || 'Nothing to release — no action needed.'}`);
      } else if ((result.status === 'NO PROCEDE' || result.status === 'BLOCKED') && result.reason) {
        console.log(`  Reason: ${result.reason}`);
      }

      for (const note of result.notes) {
        console.log(`  ⚠ ${note}`);
      }
    }

    console.log('─'.repeat(80));
    console.log(`\nTotal: ${this.results.length} | PROCEDE: ${this.getProcedeCount()} | NO PROCEDE: ${this.getNoProcedeCount()} | CONFLICT: ${this.getConflictCount()} | SKIPPED: ${this.getSkippedCount()} | BLOCKED: ${this.getBlockedCount()}`);
  }
}

module.exports = ReleaseStatus;
module.exports.describeDependsOn = describeDependsOn;
