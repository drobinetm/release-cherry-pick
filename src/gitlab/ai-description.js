'use strict';

const logger = require('../utils/logger');
const { resolveAiSettings, completeText, generateWithAnthropic, generateWithGoogle } = require('../ai/client');

const DEFAULT_LANGUAGE = 'en';

// "es" -> "Spanish", "pt-BR" -> "Portuguese (Brazil)"; anything Intl can't resolve is used as typed
// (e.g. "Spanish", "español"), so ai.language accepts a language code or a plain name.
function languageName(language) {
  const value = String(language || DEFAULT_LANGUAGE).trim() || DEFAULT_LANGUAGE;
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(value) || value;
  } catch {
    return value;
  }
}

function buildPrompt(taskId, description, commitLines, language = DEFAULT_LANGUAGE) {
  const lang = languageName(language);
  return `You are writing the title and description of a GitLab merge request for a release cherry-pick.
Task ID: ${taskId}
Task description: ${description}
Included commits:
${commitLines}

Write all the content in ${lang}, regardless of the language of the task description or the commit messages:
1. A concise MR title in ${lang}, at most ~72 characters, starting with "[${taskId}] " followed by a short summary.
2. A clear MR description in Markdown, in ${lang}, summarizing the change and referencing ${taskId}.

Return ONLY JSON, with no markdown fences, exactly like this: {"title": "...", "description": "..."}`;
}

async function generateMRTitleAndDescription(config, taskId, description, commits = [], language = DEFAULT_LANGUAGE) {
  if (!config.ai || !config.ai.enabled) {
    return null;
  }

  const { settings, problem } = await resolveAiSettings(config);
  if (!settings) {
    logger.warn(`AI enabled but ${problem}; using template MR content`);
    return null;
  }

  const commitLines = commits.map((c) => `- ${c.hash}: ${c.message}`).join('\n') || '(no commit messages available)';
  const prompt = buildPrompt(taskId, description, commitLines, language);

  try {
    const rawText = await completeText(settings, prompt);

    const cleaned = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    const parsed = JSON.parse(cleaned);
    if (!parsed.title || !parsed.description) {
      return null;
    }

    return { title: parsed.title, description: parsed.description };
  } catch (error) {
    logger.warn(`AI MR content generation failed, falling back to template: ${error.message}`);
    return null;
  }
}

module.exports = {
  generateMRTitleAndDescription,
  buildPrompt,
  languageName,
  generateWithAnthropic,
  generateWithGoogle
};
