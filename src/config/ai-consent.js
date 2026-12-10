'use strict';

const inquirer = require('inquirer');
const logger = require('../utils/logger');
const { saveConfig } = require('./loader');
const { DEFAULT_PROVIDER, loadProviderCatalog, resolveBaseURL } = require('./ai-providers');

const ALLOW = 'allow';
const DISABLE = 'disable';

function providerKey(ai) {
  return String((ai && ai.provider) || DEFAULT_PROVIDER).toLowerCase();
}

// True when AI is on and the user hasn't yet agreed to send data to the configured provider.
// Changing the provider asks again: the data goes to a different third party.
function needsAiConsent(ai) {
  if (!ai || !ai.enabled) return false;
  return String(ai.acknowledgedProvider || '').toLowerCase() !== providerKey(ai);
}

function describeAiDisclosure(providerName, endpoint) {
  const where = endpoint ? ` (${endpoint})` : '';
  return [
    `AI is enabled: for every MR, this tool sends the following to ${providerName}${where}:`,
    '  - the task ID and task description',
    '  - the hash and message of each commit being released',
    'This data leaves your machine and is handled under that provider\'s terms.',
    'You can turn AI off at any time: run "release-cherry-pick config", answer "no" to the AI question, or set ai.enabled to false.'
  ].join('\n');
}

async function askConsent(providerName) {
  const { decision } = await inquirer.prompt([
    {
      type: 'list',
      name: 'decision',
      message: `Allow sending this data to ${providerName}?`,
      choices: [
        { name: `Yes, send it to ${providerName} (asked once per provider)`, value: ALLOW },
        { name: 'No, turn AI off (MR content will use the template)', value: DISABLE }
      ],
      default: DISABLE
    }
  ]);
  return decision;
}

async function describeProvider(ai) {
  const id = providerKey(ai);
  const catalog = await loadProviderCatalog().catch(() => ({}));
  const entry = catalog[id];
  const name = (entry && entry.name) || id;
  const baseURL = id === 'google' ? 'https://generativelanguage.googleapis.com' : resolveBaseURL(id, entry, { ai });
  let endpoint = '';
  if (baseURL) {
    try {
      endpoint = new URL(baseURL).host;
    } catch {
      // not a URL: show no endpoint rather than failing the notice
    }
  }
  return { name, endpoint };
}

// Shows the notice and asks; returns 'allow' or 'disable'. `ask` is injectable for tests.
async function requestAiConsent(ai, { ask = askConsent, describe = describeProvider } = {}) {
  const { name, endpoint } = await describe(ai);
  logger.warn(describeAiDisclosure(name, endpoint));
  return ask(name);
}

// Release-time gate: before any request is made, make sure the user agreed to this provider.
// The answer is saved (acknowledgedProvider, or ai.enabled=false), so it's asked once.
async function ensureAiConsent(config, deps) {
  if (!needsAiConsent(config && config.ai)) {
    return config;
  }

  const decision = await requestAiConsent(config.ai, deps);
  if (decision === ALLOW) {
    config.ai.acknowledgedProvider = providerKey(config.ai);
    logger.success('AI data sharing acknowledged; this won\'t be asked again for this provider');
  } else {
    config.ai.enabled = false;
    logger.info('AI turned off: MR titles/descriptions will use the template. Re-enable it with "release-cherry-pick config".');
  }
  saveConfig(config);
  return config;
}

module.exports = {
  needsAiConsent,
  describeAiDisclosure,
  requestAiConsent,
  ensureAiConsent,
  ALLOW,
  DISABLE
};
