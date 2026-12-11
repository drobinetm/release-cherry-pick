'use strict';

const { ConfigError } = require('./errors');
const events = require('./events');

// NON-INTERACTIVE operation: every prompt of the release flow is answered from an answers file (--answers <file.json>), from its
// default (--yes, only with --dry-run or --accept-defaults) or, in --plan, recorded with its default. A prompt with none of those
// stops the run with exit code 3 and a needs_decision event that says exactly what to answer.
//
// The answers file is a JSON object: { "<prompt name>": value, "<prompt name>@<TASK-ID>": value }. A "name@TASK" key wins over
// "name". confirm -> true/false; list -> one of the choice values; checkbox -> an array of choice values; input -> a string.

const EXIT_NEEDS_ANSWER = 3;

class AnswerRequiredError extends Error {
  constructor(prompt, template) {
    super(`a decision is needed and no answer was given: "${prompt.name}"${prompt.task ? ` (task ${prompt.task})` : ''} — ${prompt.message}. Add it to the answers file: ${JSON.stringify(template)}`);
    this.name = 'AnswerRequiredError';
    this.code = 'ANSWER_REQUIRED';
    this.exitCode = EXIT_NEEDS_ANSWER;
    this.prompt = prompt;
    this.template = template;
  }
}

// A wrong answer in the answers file is a mistake in the input, not a failed task: the run stops
class AnswerInvalidError extends ConfigError {
  constructor(message) {
    super(message);
    this.name = 'AnswerInvalidError';
    this.code = 'ANSWER_INVALID';
  }
}

// Errors that must end the whole run (never be turned into a failed task): the agent did not answer in time, a prompt has no
// answer, an answer is wrong
const isRunStopper = (error) => Boolean(error && ['HOST_TIMEOUT', 'ANSWER_REQUIRED', 'ANSWER_INVALID'].includes(error.code));

const current = { task: null };
const setTask = (task) => { current.task = task || null; };

const choiceValue = (choice) => (choice !== null && typeof choice === 'object' ? (choice.value !== undefined ? choice.value : choice.name) : choice);
const choiceLabel = (choice) => (choice !== null && typeof choice === 'object' ? String(choice.name !== undefined ? choice.name : choice.value) : String(choice));
const isSeparator = (choice) => choice !== null && typeof choice === 'object' && choice.type === 'separator';

async function choicesOf(question, answers) {
  const raw = typeof question.source === 'function' ? await question.source(answers, '') : (typeof question.choices === 'function' ? question.choices(answers) : question.choices);
  return Array.isArray(raw) ? raw.filter(choice => !isSeparator(choice)) : [];
}

function describe(question, choices, task) {
  return {
    name: question.name,
    task,
    type: question.type || 'input',
    message: typeof question.message === 'function' ? question.message({}) : String(question.message || ''),
    default: defaultFor(question, choices),
    choices: choices.map(choice => ({ value: choiceValue(choice), label: choiceLabel(choice) }))
  };
}

// What the prompt would offer as its default
function defaultFor(question, choices) {
  const given = typeof question.default === 'function' ? question.default({}) : question.default;
  switch (question.type) {
    case 'confirm': return given === undefined ? false : Boolean(given);
    case 'list': case 'rawlist': case 'autocomplete': {
      const values = choices.map(choiceValue);
      if (given !== undefined && values.includes(given)) return given;
      return values.length > 0 ? values[0] : (given !== undefined ? given : null);
    }
    case 'checkbox': case 'checkbox-plus': {
      if (Array.isArray(given)) return given;
      return choices.filter(choice => choice !== null && typeof choice === 'object' && choice.checked).map(choiceValue);
    }
    default: return given === undefined ? '' : given;
  }
}

// The answer given for a prompt, checked against its type and choices; throws ConfigError for a wrong one
function coerce(question, choices, value, key) {
  const fail = (why) => new AnswerInvalidError(`The answer for "${key}" is not valid: ${why}`);
  const values = choices.map(choiceValue);
  switch (question.type) {
    case 'confirm': {
      if (typeof value === 'boolean') return value;
      if (['yes', 'true', 'y'].includes(String(value).toLowerCase())) return true;
      if (['no', 'false', 'n'].includes(String(value).toLowerCase())) return false;
      throw fail('expected true or false');
    }
    case 'list': case 'rawlist': case 'autocomplete': {
      if (values.length === 0) return value;
      const hit = choices.find(choice => choiceValue(choice) === value) || choices.find(choice => choiceLabel(choice) === value);
      if (!hit) throw fail(`expected one of ${values.map(item => JSON.stringify(item)).join(', ')}`);
      return choiceValue(hit);
    }
    case 'checkbox': case 'checkbox-plus': {
      if (!Array.isArray(value)) throw fail('expected an array');
      return value.map(item => {
        if (values.length === 0) return item;
        const hit = choices.find(choice => choiceValue(choice) === item) || choices.find(choice => choiceLabel(choice) === item);
        if (!hit) throw fail(`${JSON.stringify(item)} is not one of ${values.map(entry => JSON.stringify(entry)).join(', ')}`);
        return choiceValue(hit);
      });
    }
    default: {
      if (typeof value !== 'string') throw fail('expected a string');
      return value;
    }
  }
}

// Replaces inquirer.prompt for the rest of the run. Returns { restore, recorded }.
//   answers   the parsed answers file ({} when none)
//   yes       use a prompt's default when it has no answer
//   record    plan mode: never ask, never fail: use the default and remember the question
//   fallbacks { name: value } used when a prompt has no answer and defaults are not allowed (harmless prompts only)
function install({ inquirer = require('inquirer'), answers = {}, yes = false, record = false, fallbacks = {} } = {}) {
  const original = inquirer.prompt;
  const recorded = [];
  inquirer.prompt = async (questions, previous = {}) => {
    const result = { ...previous };
    for (const question of [].concat(questions)) {
      if (typeof question.when === 'function' && !question.when(result)) continue;
      const choices = await choicesOf(question, result);
      const task = current.task;
      const info = describe(question, choices, task);
      const keys = [task ? `${question.name}@${task}` : null, question.name].filter(Boolean);
      const key = keys.find(candidate => Object.prototype.hasOwnProperty.call(answers, candidate));
      let value;
      if (key !== undefined) {
        value = coerce(question, choices, answers[key], key);
      } else if (record || yes) {
        value = info.default;
      } else if (Object.prototype.hasOwnProperty.call(fallbacks, question.name)) {
        // Harmless extras (save the report, write AGENTS.md): not worth stopping a run for
        value = fallbacks[question.name];
      } else {
        const template = { [task ? `${question.name}@${task}` : question.name]: info.default };
        events.emit({ event: 'needs_decision', prompt: info, template });
        throw new AnswerRequiredError(info, template);
      }
      if (record) recorded.push({ ...info, key: task ? `${question.name}@${task}` : question.name });
      result[question.name] = typeof question.filter === 'function' ? question.filter(value) : value;
    }
    return result;
  };
  return { recorded, restore: () => { inquirer.prompt = original; } };
}

module.exports = { install, setTask, isRunStopper, AnswerRequiredError, AnswerInvalidError, EXIT_NEEDS_ANSWER };
