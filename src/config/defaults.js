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
  // persistSecrets=false keeps gitlab.token and ai.apiKey out of the config file (they're still used
  // for the current run when typed in, but saved copies are blanked): use GITLAB_TOKEN and the
  // provider's API-key env var (or RELEASE_CHERRY_PICK_AI_KEY) instead. Defaults to true so
  // existing config files keep working unchanged.
  security: {
    persistSecrets: true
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
    language: 'es',
    // Provider the user has agreed to send task IDs/descriptions and commit messages to (see
    // ai-consent.js); asking again whenever the provider changes. Empty = not asked yet.
    acknowledgedProvider: '',
    // Limits of the AI conflict resolution (--ai-resolve): files per commit, bytes per file, calls per run
    maxConflictFiles: 15,
    // 0 = derived from the model (context window and output limit, see ai/budget.js); a value > 0 is a hard cap
    maxConflictFileBytes: 0,
    maxConflictCalls: 30,
    // Calls where a person delegated the decision (--ai-decide); they have a limit of their own
    maxDecisiveCalls: 15,
    // Optional "provider/model" used ONLY to resolve conflicts (needs its own key: env var or conflictApiKey)
    conflictModel: '',
    conflictApiKey: '',
    // Override of what the model can do: { toolCalling, structuredOutput, reasoning, contextWindow, maxOutput }
    capabilities: {}
  },
  release: {
    autoCreateMR: true,
    // Do everything locally but never push nor open a merge request (also --dry-run)
    dryRun: false,
    mrTitleFormat: '[{taskId}] {description}',
    // Language of the MR description sections: "en" (default) or "es"
    mrLanguage: 'en',
    // GitLab usernames, picked from the real project members in the setup wizard
    defaultReviewers: [],
    defaultAssignees: [],
    // GitLab label names added to every MR, picked from the project's labels in the setup wizard
    defaultLabels: [],
    mrSquash: true,
    mrRemoveSourceBranch: true,
    // Let git detect directory renames while cherry-picking (off by default: a new file in a directory that staging moved elsewhere
    // is otherwise redirected there and reported as a conflict that is not one)
    directoryRenames: false,
    // Commands that must pass on the CLEAN base, run by --plan once when the working tree is the base: [{ name, command: ["vendor/bin/phpstan", "analyse"], timeoutSeconds }].
    // A failure there is reported as "fails on the base" (commits that go through a hook running it will fail whatever they change). No shell.
    baseChecks: [],
    // Commands run for every file the AI resolved, before the cherry-pick continues: "php -l {file}"
    // ({file} is replaced by the path; no shell, so no pipes). Empty = no check.
    verifyCommands: [],
    // How many levels of unreleased dependencies a conflicting task may pull in (see --with-dependencies)
    dependencyMaxDepth: 3,
    // Rounds of "commits that touch the same files / add what the code references" when growing a
    // task's commits into its closure
    closureMaxDepth: 2,
    // A file touched by more than this many unreleased commits is a "hub": the closure never grows
    // through it (a big controller everybody edits would pull in half the branch)
    closureHubThreshold: 15,
    // A file is "owned" by the task when a selected commit adds it, or at least this % of the commits
    // touching it are already selected; only owned files recruit untagged commits
    closureOwnedPercent: 50,
    // Use `arbiterBranch` (develop) as the arbiter of every conflict: for each conflicted file the tool
    // checks what that branch holds (compared by content) and hands the result to whoever resolves it
    // (the AI provider or the invoking agent). Also --arbiter / --no-arbiter.
    // When every hunk of a file is orphan (its surroundings changed on the release) but nothing the commit references is missing,
    // hand the file to whoever resolves it (the AI or the invoking agent) instead of stopping with "needs a dependency": it can
    // tell a real dependency from code that only moved. Also --orphan-to-resolver / --no-orphan-to-resolver.
    orphanToResolver: false,
    useArbiter: false,
    arbiterBranch: 'develop',
    // Checks that run on what the release adds before anything is pushed. They only report: with an AI or an invoking agent, each
    // finding is confirmed or dismissed by it (with a reason); without one it stays a warning. Built-in: missing-translations (lang
    // keys the code uses that no lang file defines), phpunit-final-methods (test helpers named like a final PHPUnit method),
    // release-overlap (files shared with other release/* branches active in the last overlapDays days). --no-extra-checks skips all.
    builtinChecks: ['missing-translations', 'phpunit-final-methods', 'release-overlap'],
    overlapDays: 60,
    // Method names treated as final in PHPUnit's TestCase; empty = the built-in list
    phpunitFinalMethods: [],
    // Your own checks over the lines the release adds: { name, pattern (regex), files (globs, optional), severity ("warn" | "block"),
    // message }. "block" stops the task as BLOCKED when the finding is confirmed.
    checks: [],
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
