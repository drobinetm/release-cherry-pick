'use strict';

const inquirer = require('inquirer');
const logger = require('../utils/logger');

// What to do with the files the model would not decide (needs_human): the person is asked ONCE for all of them
//   1. the AI decides (default)  2. choose per file  3. I answer the questions  4. leave them  5. abort the task
// Non-interactive: --ai-decide decides every one, --no-ai-decide leaves every one.
function createDecisionHandlers({ options, dryRun = false }) {
  let disclosed = false;
  const disclose = () => {
    if (disclosed) return;
    disclosed = true;
    logger.warn('Decisive mode sends the same SOURCE CODE as before plus the raw diffs of the task\'s commits and the source tip version of each file to the AI provider.');
  };

  const choiceFor = async (item, mode) => {
    if (mode === 'decide') return { mode: 'decide' };
    if (mode === 'leave' || mode === 'abort') return { mode };
    // answer: free text, appended to the prompt as HUMAN_ANSWER
    const { answer } = await inquirer.prompt([{ type: 'input', name: `humanAnswer:${item.file}`, message: `Your answer for ${item.file}:` }]).then(answers => ({ answer: answers[`humanAnswer:${item.file}`] }));
    return answer && String(answer).trim() !== '' ? { mode: 'answer', answer: String(answer).trim() } : { mode: 'leave' };
  };

  async function decide(items) {
    for (const item of items) {
      logger.warn(item.reason.startsWith(item.file) ? item.reason : `${item.file}: ${item.reason}`);
      for (const question of item.questions) logger.warn(`  ? ${question}`);
    }
    const result = {};
    if (options.aiDecide === true) {
      disclose();
      for (const item of items) result[item.file] = { mode: 'decide' };
      return result;
    }
    if (options.aiDecide === false) {
      for (const item of items) result[item.file] = { mode: 'leave' };
      return result;
    }

    const { aiDecisionAll } = await inquirer.prompt([{
      type: 'list', name: 'aiDecisionAll', default: 'decide',
      message: `${items.length} file(s) need a decision the AI would not take on its own. What now?`,
      choices: [
        { name: 'Resolve them yourself (the AI decides)', value: 'decide' },
        { name: 'Let me choose file by file', value: 'each' },
        { name: 'I will answer the questions', value: 'answer' },
        { name: 'Leave them for me (kept as on the base, listed as pending)', value: 'leave' },
        { name: 'Abort this task', value: 'abort' }
      ]
    }]);
    for (const item of items) {
      let mode = aiDecisionAll;
      if (mode === 'each') {
        ({ [`aiDecision:${item.file}`]: mode } = await inquirer.prompt([{
          type: 'list', name: `aiDecision:${item.file}`, default: 'decide', message: `${item.file}:`,
          choices: [
            { name: 'Resolve it yourself (the AI decides)', value: 'decide' },
            { name: 'I will answer the questions', value: 'answer' },
            { name: 'Leave this file for me', value: 'leave' },
            { name: 'Abort this task', value: 'abort' }
          ]
        }]));
      }
      if (mode === 'decide') disclose();
      result[item.file] = await choiceFor(item, mode);
      if (mode === 'abort') {
        for (const other of items) result[other.file] = { mode: 'abort' };
        break;
      }
    }
    return result;
  }

  // ONE confirmation for everything the model decided; the diff is against OURS (the release branch's version)
  async function confirmDecisions(reviews) {
    logger.header('AI decided');
    for (const review of reviews) {
      logger.info(`${review.file} (confidence: ${review.report.confidence || 'n/a'})`);
      const diff = String(review.diff).split('\n');
      for (const line of diff.slice(0, 60)) logger.info(`  ${line}`);
      if (diff.length > 60) logger.info(`  ... ${diff.length - 60} more line(s)`);
      for (const item of review.report.assumptions || []) logger.warn(`  assumption: ${item.what} — ${item.why} (risk: ${item.risk})`);
      for (const item of review.report.verify || []) logger.warn(`  verify: ${item}`);
      for (const item of review.report.evidence || []) logger.info(`  evidence: ${item.tool} ${item.args} — ${item.finding}`);
      if ((review.report.toolCalls || []).length > 0) logger.info(`  ${review.report.toolCalls.length} read-only tool call(s) ran for this file`);
    }
    if (dryRun || (options.aiDecide === true && options.acceptAiDecisions === true)) {
      logger.info('Accepted without asking (--dry-run, or --ai-decide with --accept-ai-decisions).');
      return true;
    }
    const { acceptAiDecisions } = await inquirer.prompt([{
      type: 'confirm', name: 'acceptAiDecisions', default: false,
      message: `Keep these ${reviews.length} decision(s) of the AI on the release branch?`
    }]);
    return acceptAiDecisions;
  }

  return { decide, confirmDecisions };
}

module.exports = { createDecisionHandlers };
