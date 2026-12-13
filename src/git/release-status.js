'use strict';

const logger = require('../utils/logger');
const { listAiFiles } = require('../report/ai-report');
const { buildReviewList, formatReviewLines } = require('../report/review-list');

const STATUS_ICONS = { PROCEDE: '✓', 'RESOLVED-BY-AI': '✎', CONFLICT: '⚠', SKIPPED: '·', BLOCKED: '⛔' };

function statusLabel(result) {
  if (result.status === 'RESOLVED-BY-AI' && (result.aiResolved || []).some(entry => entry.files.some(file => file.decisive))) return 'RESOLVED-BY-AI (decided)';
  if (result.status === 'CONFLICT' && result.partial) return `PARTIAL (${result.partial.applied} applied${result.partial.byAi ? `, ${result.partial.byAi} by the AI` : ''}, ${result.partial.pending} pending)`;
  return result.status === 'CONFLICT' && result.needsHuman ? 'CONFLICT (needs human)' : result.status;
}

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
    // What a person should look at, collected while a task is processed: { files, branches, commits } (see report/review-list.js)
    this.pendingReview = new Map();
  }

  // Something to review for the task: { files: [{ path, reason }], branches: [{ branch, why }], commits: [{ hash, message, why }] }
  addReview(taskId, item = {}) {
    const current = this.pendingReview.get(taskId) || { files: [], branches: [], commits: [] };
    current.files.push(...(item.files || []));
    current.branches.push(...(item.branches || []));
    current.commits.push(...(item.commits || []));
    this.pendingReview.set(taskId, current);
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
      status, // 'PROCEDE' | 'RESOLVED-BY-AI' | 'NO PROCEDE' | 'CONFLICT' | 'SKIPPED' | 'BLOCKED'
      mrLink: details.mrLink || null,
      // Tasks this one was stacked on (or, when BLOCKED, depends on): [{ taskId, branch, mrLink, status }]
      dependsOn: details.dependsOn || [],
      conflicts: details.conflicts || [],
      reason: details.reason || null,
      // CONFLICT the AI could not (or was not allowed to) settle: a person must decide
      needsHuman: Boolean(details.needsHuman),
      questions: details.questions || [],
      // A release branch kept locally with part of the files: { applied, byAi, pending }
      partial: details.partial || null,
      // Commits whose conflicts were resolved on the release branch by the AI: [{ commit, message, files }]
      aiResolved: details.aiResolved || [],
      notes: this.pendingNotes.get(taskId) || [],
      // The files and branches to look at for possible inconsistencies or errors, with the reason of each (always present)
      review: buildReviewList({
        branch, status, dependsOn: details.dependsOn || [], aiResolved: details.aiResolved || [], conflicts: details.conflicts || [],
        extra: this.pendingReview.get(taskId) || {}
      }),
      timestamp: new Date().toISOString()
    });
    this.pendingNotes.delete(taskId);
    this.pendingReview.delete(taskId);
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

  // details: { needsHuman, questions, reason } when the AI looked at the conflict (see conflict-resolution.js)
  markConflict(taskId, branch, conflicts = [], details = {}) {
    this.addResult(taskId, branch, 'CONFLICT', { conflicts, ...details });
  }

  // Released, but some conflicts were resolved by the AI: the MR is a Draft until someone reviews them
  markResolvedByAi(taskId, branch, mrLink = null, dependsOn = [], aiResolved = []) {
    this.addResult(taskId, branch, 'RESOLVED-BY-AI', { mrLink, dependsOn, aiResolved });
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

  getPartialCount() {
    return this.results.filter(r => r.status === 'CONFLICT' && r.partial).length;
  }

  getConflictCount() {
    return this.results.filter(r => r.status === 'CONFLICT').length;
  }

  getSkippedCount() {
    return this.results.filter(r => r.status === 'SKIPPED').length;
  }

  getAiResolvedCount() {
    return this.results.filter(r => r.status === 'RESOLVED-BY-AI').length;
  }

  getBlockedCount() {
    return this.results.filter(r => r.status === 'BLOCKED').length;
  }

  // Release branches actually left behind by this run: only PROCEDE ones were pushed and kept —
  // CONFLICT/SKIPPED/NO PROCEDE branches are either never created or deleted again as empty
  // (see restoreStartingPoint in git/repo-state.js).
  getCreatedBranches() {
    return this.results.filter(r => r.status === 'PROCEDE' || r.status === 'RESOLVED-BY-AI').map(r => r.branch);
  }

  getSummary() {
    return {
      total: this.results.length,
      procede: this.getProcedeCount(),
      noProcede: this.getNoProcedeCount(),
      conflict: this.getConflictCount(),
      skipped: this.getSkippedCount(),
      blocked: this.getBlockedCount(),
      aiResolved: this.getAiResolvedCount(),
      results: this.results
    };
  }

  displaySummary() {
    logger.header('Release Summary');

    console.log('\nResults:');
    console.log('─'.repeat(80));

    for (const result of this.results) {
      const icon = STATUS_ICONS[result.status] || '✖';
      console.log(`${icon} [${result.taskId}] ${result.branch} — ${statusLabel(result)}`);

      if (result.mrLink) {
        console.log(`  MR: ${result.mrLink}`);
      }

      if (result.dependsOn.length > 0) {
        console.log(`  ${result.status === 'BLOCKED' ? 'Blocked by' : 'Stacked on'}: ${describeDependsOn(result.dependsOn)}`);
      }

      if (result.status === 'CONFLICT') {
        console.log(`  Needs manual resolution. Conflicting files: ${result.conflicts.join(', ')}`);
        if (result.reason) {
          console.log(`  AI: ${result.reason}`);
        }
        for (const question of result.questions) {
          console.log(`  ? ${question}`);
        }
      } else if (result.status === 'SKIPPED') {
        console.log(`  ${result.reason || 'Nothing to release — no action needed.'}`);
      } else if ((result.status === 'NO PROCEDE' || result.status === 'BLOCKED') && result.reason) {
        console.log(`  Reason: ${result.reason}`);
      }

      const aiFiles = listAiFiles(result.aiResolved);
      if (aiFiles.length > 0) {
        console.log(`  Files written by the AI (review them): ${aiFiles.join(', ')}`);
      }

      for (const note of result.notes) {
        console.log(`  ⚠ ${note}`);
      }

      for (const line of formatReviewLines(result.review)) {
        console.log(line);
      }
    }

    console.log('─'.repeat(80));
    console.log(`\nTotal: ${this.results.length} | PROCEDE: ${this.getProcedeCount()} | NO PROCEDE: ${this.getNoProcedeCount()} | CONFLICT: ${this.getConflictCount()}${this.getPartialCount() > 0 ? ` (${this.getPartialCount()} partial)` : ''} | SKIPPED: ${this.getSkippedCount()} | BLOCKED: ${this.getBlockedCount()} | RESOLVED-BY-AI: ${this.getAiResolvedCount()}`);
  }
}

module.exports = ReleaseStatus;
module.exports.describeDependsOn = describeDependsOn;
