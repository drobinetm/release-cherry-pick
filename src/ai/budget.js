'use strict';

const { DEFAULTS } = require('./capabilities');

// What one conflict call may carry and ask for, derived from the model (see capabilities.js), not a fixed number.
const BYTES_PER_TOKEN = 3.5;
// The validated prompt (rules, release rules, output schema) before any file is put in it
const BASE_PROMPT_TOKENS = 4500;
const SAFETY = 0.85;

// { promptBytes, outputBytes, maxFileBytes, maxWholeFileBytes, patchOnly, toolRounds, toolResultBytes, maxTokens }
//   promptBytes        what the prompt may carry in total (OURS, THEIRS, CONFLICTED, delta, lists)
//   maxFileBytes       the largest file it may be asked to resolve: a file shows up about three times in the prompt
//   maxWholeFileBytes  the largest file the model can write back whole in one answer
//   patchOnly          the output limit is small (< 8k tokens): always ask for a hunk patch
//   toolRounds / toolResultBytes  the investigation loop (native or protocol; 0 in prefetch mode)
function computeBudgets(capabilities = DEFAULTS) {
  const context = capabilities.contextWindow || DEFAULTS.contextWindow;
  const output = capabilities.maxOutput || DEFAULTS.maxOutput;
  const reservedOutput = Math.min(output, Math.floor(context / 2));
  const promptTokens = Math.max(2000, context - reservedOutput - BASE_PROMPT_TOKENS);
  const promptBytes = Math.floor(promptTokens * BYTES_PER_TOKEN * SAFETY);
  const outputBytes = Math.floor(output * BYTES_PER_TOKEN * 0.8);

  const mode = capabilities.mode || 'prefetch';
  let toolRounds = mode === 'native' ? 12 : (mode === 'protocol' ? 8 : 0);
  if (context < 64000) toolRounds = Math.min(toolRounds, 4);
  const toolResultBytes = toolRounds > 0 ? Math.min(24000, Math.floor(promptBytes / (toolRounds * 3))) : 0;

  return {
    promptBytes,
    outputBytes,
    maxFileBytes: Math.floor(promptBytes / 4),
    maxWholeFileBytes: outputBytes,
    patchOnly: output < 8000,
    toolRounds,
    toolResultBytes,
    maxTokens: Math.min(output, 32768)
  };
}

// 'patch' when the model cannot (or should not) echo the whole file: the output limit is small or the file does not fit
// in it with room for the JSON around it. Needs the conflict markers to number the hunks.
function chooseAnswerMode(budgets, fileBytes, hasMarkers) {
  if (!hasMarkers) return 'file';
  if (budgets.patchOnly || fileBytes * 1.15 > budgets.maxWholeFileBytes) return 'patch';
  return 'file';
}

module.exports = { BYTES_PER_TOKEN, computeBudgets, chooseAnswerMode };
