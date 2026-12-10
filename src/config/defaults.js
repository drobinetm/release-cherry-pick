'use strict';

const defaultConfig = {
  git: {
    stagingBranch: 'staging',
    // Where source branches are looked up: 'local' (local branches first, origin as a fallback for
    // branches that don't exist locally) or 'remote' (origin only). --local/--remote override it.
    branchSource: 'local',
    branchPrefix: {
      feature: 'feature/',
      hotfix: 'hotfix/',
      release: 'release/'
    }
  },
  gitlab: {
    host: '',
    token: ''
  },
  ai: {
    enabled: true,
    // Left empty on purpose: when AI is enabled and no provider/model is saved, ensureAiSettings
    // asks for them at release time. baseURL stays empty too, so each provider resolves its own
    // endpoint (resolveBaseURL prefers config.ai.baseURL, which would otherwise win for any provider).
    provider: '',
    apiKey: '',
    model: '',
    baseURL: '',
    // Language of the generated MR title/description: a code ("es", "en", "pt-BR") or a name
    language: 'es'
  },
  release: {
    autoCreateMR: true,
    mrTitleFormat: '[{taskId}] {description}',
    // GitLab usernames, picked from the real project members in the setup wizard
    defaultReviewers: [],
    defaultAssignees: [],
    // GitLab label names added to every MR, picked from the project's labels in the setup wizard
    defaultLabels: [],
    mrSquash: true,
    mrRemoveSourceBranch: true,
    branches: []
  }
};

function getDefaultConfig() {
  return JSON.parse(JSON.stringify(defaultConfig));
}

module.exports = {
  getDefaultConfig,
  defaultConfig
};
