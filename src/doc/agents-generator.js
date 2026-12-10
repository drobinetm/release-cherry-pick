'use strict';

const fs = require('fs');
const path = require('path');
const logger = require('../utils/logger');
const { wrapManaged, upsertManagedBlock } = require('./managed-block');

const TITLE = '# AGENTS.md - Project Guidelines';

// Creates AGENTS.md, or — if it already exists — refreshes only the tool-managed block of it,
// keeping the rest of the file. The caller has already asked the user (see docs-flow.js).
async function generateAgentsMd(projectPath) {
  const outputPath = path.join(projectPath, 'AGENTS.md');
  const body = generateAgentsBody();

  if (fs.existsSync(outputPath)) {
    fs.writeFileSync(outputPath, upsertManagedBlock(fs.readFileSync(outputPath, 'utf8'), body), 'utf8');
    logger.success('AGENTS.md updated successfully');
    return 'updated';
  }

  fs.writeFileSync(outputPath, `${TITLE}\n\n${wrapManaged(body)}\n`, 'utf8');
  logger.success('AGENTS.md generated successfully');
  return 'generated';
}

function generateAgentsContent() {
  return `${TITLE}\n\n${generateAgentsBody()}`;
}

function generateAgentsBody() {
  return `## Project Overview

This project uses release-cherry-pick CLI tool for automating release processes.

## Architecture

- \`src/cli/\` - CLI entry points and commands
- \`src/config/\` - Configuration management
- \`src/git/\` - Git operations (branching, cherry-pick)
- \`src/gitlab/\` - GitLab API integration
- \`src/utils/\` - Utility functions and helpers
- \`src/report/\` - Report generation
- \`src/doc/\` - Documentation generation

## Development Guidelines

### Code Style
- Use CommonJS modules (require/module.exports)
- Follow ESLint recommended rules
- Use async/await for asynchronous operations
- Handle errors gracefully with custom error classes

### Git Workflow
- Feature branches: \`feature/*\`
- Hotfix branches: \`hotfix/*\`
- Release branches: \`release/*\`

### Testing
- Run tests with \`npm test\`
- Test configuration changes in isolation

## Configuration

The tool keeps its configuration outside the project, in \`~/.release-cherry-pick/<project>.json\` (it may contain API keys).
See \`src/config/defaults.js\` for default values.

## Commands

- \`release-cherry-pick release\` - Start release process
- \`release-cherry-pick config\` - Configure settings
- \`release-cherry-pick --help\` - Show help
`;
}

module.exports = {
  generateAgentsMd,
  generateAgentsContent,
  generateAgentsBody
};
