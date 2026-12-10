'use strict';

const fs = require('fs');
const path = require('path');
const inquirer = require('inquirer');
const logger = require('../utils/logger');
const { generateAgentsMd } = require('./agents-generator');
const { generateRpdMd } = require('./rpd-generator');

// The documents offered at the end of a release, in prompt order. RPD.md is the tool's own file
// name (Release Process Document) — not to be confused with a PRD.
const DOCS = [
  { file: 'AGENTS.md', write: (cwd) => generateAgentsMd(cwd) },
  { file: 'RPD.md', write: (cwd, releaseStatus) => generateRpdMd(cwd, releaseStatus) }
];

// Decides, per file, whether it will be generated (missing) or modified (already there).
function planDocs(cwd, exists = fs.existsSync) {
  return DOCS.map(doc => {
    const present = exists(path.join(cwd, doc.file));
    return { file: doc.file, exists: present, action: present ? 'modify' : 'generate' };
  });
}

// One question for the whole step, worded per file: "Generate AGENTS.md and RPD.md?",
// "Modify AGENTS.md and RPD.md?", or — when only one exists — "Modify AGENTS.md and generate RPD.md?".
function describeDocsPrompt(plan) {
  const verb = (action) => (action === 'modify' ? 'Modify' : 'Generate');
  const [first, second] = plan;
  if (first.action === second.action) {
    return `${verb(first.action)} ${first.file} and ${second.file}?`;
  }
  return `${verb(first.action)} ${first.file} and ${verb(second.action).toLowerCase()} ${second.file}?`;
}

async function askWithInquirer(message, defaultAnswer) {
  const { generateDocs } = await inquirer.prompt([
    { type: 'confirm', name: 'generateDocs', message, default: defaultAnswer }
  ]);
  return generateDocs;
}

// Asks once and then writes the documents. Existing files are never overwritten: only the
// tool-managed block (between the release-cherry-pick markers) is replaced, or appended if the file
// has none yet. Returns the list of { file, result } actually written ('generated' | 'updated' | 'failed').
async function offerDocs({ cwd, releaseStatus, ask = askWithInquirer }) {
  const plan = planDocs(cwd);
  const touchesExisting = plan.some(item => item.exists);
  // Creating files is harmless; changing someone's existing files is opt-in
  const confirmed = await ask(describeDocsPrompt(plan), !touchesExisting);
  if (!confirmed) {
    return [];
  }

  const written = [];
  for (const [index, item] of plan.entries()) {
    try {
      const result = await DOCS[index].write(cwd, releaseStatus);
      written.push({ file: item.file, result });
    } catch (error) {
      logger.warn(`Could not update ${item.file}: ${error.message}`);
      written.push({ file: item.file, result: 'failed' });
    }
  }
  return written;
}

module.exports = { planDocs, describeDocsPrompt, offerDocs };
