'use strict';

const { ConfigError } = require('../utils/errors');

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Validates a complete (already merged with defaults) config. Collects every problem and throws a
// single ConfigError listing them all, so a broken file is reported up front with a clear message.
function validateConfig(config, source = 'configuration') {
  const errors = [];

  const expect = (value, name, check, description) => {
    if (!check(value)) {
      errors.push(`${name} must be ${description} (got ${JSON.stringify(value)})`);
    }
  };
  const isString = v => typeof v === 'string';
  const isNonEmptyString = v => typeof v === 'string' && v.trim() !== '';
  const isBoolean = v => typeof v === 'boolean';
  const isStringArray = v => Array.isArray(v) && v.every(isNonEmptyString);

  for (const section of ['git', 'gitlab', 'ai', 'release', 'security']) {
    if (!isPlainObject(config[section])) {
      errors.push(`${section} must be an object`);
    }
  }

  if (errors.length === 0) {
    const { git, gitlab, ai, release, security } = config;

    expect(security.persistSecrets, 'security.persistSecrets', isBoolean, 'true or false');

    expect(git.stagingBranch, 'git.stagingBranch', isNonEmptyString, 'a non-empty string');
    expect(git.branchSource, 'git.branchSource', v => v === 'local' || v === 'remote', '"local" or "remote"');
    if (isPlainObject(git.branchPrefix)) {
      for (const [type, prefix] of Object.entries(git.branchPrefix)) {
        expect(prefix, `git.branchPrefix.${type}`, isString, 'a string');
      }
      expect(git.branchPrefix.release, 'git.branchPrefix.release', isNonEmptyString, 'a non-empty string');
      const hasSourcePrefix = Object.entries(git.branchPrefix)
        .some(([type, prefix]) => type !== 'release' && isNonEmptyString(prefix));
      if (!hasSourcePrefix) {
        errors.push('git.branchPrefix must define at least one source prefix besides release (e.g. "feature": "feature/")');
      }
    } else {
      errors.push('git.branchPrefix must be an object');
    }

    expect(gitlab.host, 'gitlab.host', isString, 'a string');
    expect(gitlab.token, 'gitlab.token', isString, 'a string');

    // provider/model may be empty: the wizard saves them blank when AI is off, and
    // ensureAiSettings asks for them at release time when AI is on but they're missing
    expect(ai.enabled, 'ai.enabled', isBoolean, 'true or false');
    expect(ai.provider, 'ai.provider', isString, 'a string');
    expect(ai.apiKey, 'ai.apiKey', isString, 'a string');
    expect(ai.model, 'ai.model', isString, 'a string');
    expect(ai.baseURL, 'ai.baseURL', isString, 'a string');
    for (const key of ['maxConflictFiles', 'maxConflictFileBytes', 'maxConflictCalls', 'maxDecisiveCalls']) {
      expect(ai[key], `ai.${key}`, v => Number.isInteger(v) && v >= 0, 'a non-negative integer');
    }
    expect(ai.acknowledgedProvider, 'ai.acknowledgedProvider', isString, 'a string');
    expect(ai.conflictModel, 'ai.conflictModel', v => v === '' || (typeof v === 'string' && /^[^/\s]+\/\S+$/.test(v)), 'empty, or "provider/model" (e.g. "anthropic/claude-sonnet-4-5")');
    expect(ai.conflictApiKey, 'ai.conflictApiKey', isString, 'a string');
    expect(ai.capabilities, 'ai.capabilities', v => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.entries(v).every(([key, value]) => (['toolCalling', 'structuredOutput', 'reasoning'].includes(key) && typeof value === 'boolean') || (['contextWindow', 'maxOutput'].includes(key) && Number.isInteger(value) && value > 0)), 'an object with toolCalling/structuredOutput/reasoning (true or false) and contextWindow/maxOutput (positive integers)');
    expect(ai.language, 'ai.language', isNonEmptyString, 'a non-empty string (e.g. "es" or "en")');

    expect(release.autoCreateMR, 'release.autoCreateMR', isBoolean, 'true or false');
    expect(release.dryRun, 'release.dryRun', isBoolean, 'true or false');
    expect(release.mrTitleFormat, 'release.mrTitleFormat', isNonEmptyString, 'a non-empty string');
    expect(release.mrLanguage, 'release.mrLanguage', value => value === 'en' || value === 'es', '"en" or "es"');
    expect(release.mrSquash, 'release.mrSquash', isBoolean, 'true or false');
    expect(release.mrRemoveSourceBranch, 'release.mrRemoveSourceBranch', isBoolean, 'true or false');
    expect(release.directoryRenames, 'release.directoryRenames', isBoolean, 'true or false');
    expect(release.baseChecks, 'release.baseChecks', value => Array.isArray(value) && value.every(item => item && typeof item === 'object' && isNonEmptyString(item.name) && Array.isArray(item.command) && item.command.length > 0 && item.command.every(part => typeof part === 'string' && part !== '') && (item.timeoutSeconds === undefined || (Number.isInteger(item.timeoutSeconds) && item.timeoutSeconds >= 1))), 'a list of { name, command: ["program", "arg"...], timeoutSeconds? }');
    expect(release.verifyCommands, 'release.verifyCommands', isStringArray, 'a list of commands, e.g. ["php -l {file}"]');
    expect(release.closureHubThreshold, 'release.closureHubThreshold', v => Number.isInteger(v) && v >= 1, 'a positive integer');
    expect(release.closureOwnedPercent, 'release.closureOwnedPercent', v => Number.isInteger(v) && v >= 0 && v <= 100, 'an integer between 0 and 100');
    expect(release.closureMaxDepth, 'release.closureMaxDepth', v => Number.isInteger(v) && v >= 0 && v <= 10, 'an integer between 0 and 10');
    expect(release.dependencyMaxDepth, 'release.dependencyMaxDepth', v => Number.isInteger(v) && v >= 0 && v <= 10, 'an integer between 0 and 10');
    expect(release.orphanToResolver, 'release.orphanToResolver', isBoolean, 'true or false');
    expect(release.useArbiter, 'release.useArbiter', isBoolean, 'true or false');
    expect(release.arbiterBranch, 'release.arbiterBranch', isNonEmptyString, 'a non-empty branch name (e.g. "develop")');
    expect(release.defaultReviewers, 'release.defaultReviewers', isStringArray, 'a list of GitLab usernames');
    expect(release.defaultAssignees, 'release.defaultAssignees', isStringArray, 'a list of GitLab usernames');
    expect(release.defaultLabels, 'release.defaultLabels', isStringArray, 'a list of GitLab label names');
    expect(release.branches, 'release.branches', isStringArray, 'a list of branch names');

    // Pre-push checks (src/git/extra-checks.js)
    const knownBuiltin = ['missing-translations', 'phpunit-final-methods', 'release-overlap'];
    expect(release.builtinChecks, 'release.builtinChecks', v => Array.isArray(v) && v.every(name => knownBuiltin.includes(name)), `a list of built-in check names (${knownBuiltin.join(', ')})`);
    expect(release.overlapDays, 'release.overlapDays', v => Number.isInteger(v) && v >= 1 && v <= 3650, 'an integer between 1 and 3650');
    expect(release.phpunitFinalMethods, 'release.phpunitFinalMethods', isStringArray, 'a list of method names (empty = the built-in list)');
    if (!Array.isArray(release.checks)) {
      errors.push(`release.checks must be a list of { name, pattern, files?, severity?, message? } (got ${JSON.stringify(release.checks)})`);
    } else {
      release.checks.forEach((check, index) => {
        const where = `release.checks[${index}]`;
        if (!isPlainObject(check)) {
          errors.push(`${where} must be an object { name, pattern, files?, severity?, message? }`);
          return;
        }
        expect(check.name, `${where}.name`, isNonEmptyString, 'a non-empty string');
        expect(check.pattern, `${where}.pattern`, isNonEmptyString, 'a non-empty regular expression');
        if (isNonEmptyString(check.pattern)) {
          try {
            new RegExp(check.pattern);
          } catch (error) {
            errors.push(`${where}.pattern is not a valid regular expression: ${error.message}`);
          }
        }
        if (check.files !== undefined) expect(check.files, `${where}.files`, isStringArray, 'a list of globs, e.g. ["app/**/*.php"]');
        if (check.severity !== undefined) expect(check.severity, `${where}.severity`, v => v === 'warn' || v === 'block', '"warn" or "block"');
        if (check.message !== undefined) expect(check.message, `${where}.message`, isString, 'a string');
      });
    }

    if (release.defaultReviewerPattern !== undefined) {
      try {
        new RegExp(release.defaultReviewerPattern, 'i');
      } catch (error) {
        errors.push(`release.defaultReviewerPattern is not a valid regular expression: ${error.message}`);
      }
    }
  }

  if (errors.length > 0) {
    throw new ConfigError(`Invalid ${source}:\n  - ${errors.join('\n  - ')}`);
  }

  return true;
}

module.exports = {
  validateConfig
};
