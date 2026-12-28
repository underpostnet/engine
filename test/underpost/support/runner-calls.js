'use strict';

/**
 * The `run` invocations a source holds, and the check of each one against the contract of its runner. The check
 * reads the same contract as the command: `runnerInputFactory`.
 * @module test/underpost/support/runner-calls.js
 */

import {
  RUNNER_INPUTS,
  givenOptions,
  optionTypeOf,
  runnerInputFactory,
} from '../../../packages/underpost-cli/src/server/rollout/runner-input.js';

/** A command of the CLI of a checkout, then `run` and the runner. */
const INVOCATION = /(?:\bnode bin|\bunderpost|\$\{(?:cli|underpost)\})\s+run\s+([a-z][a-z0-9-]*)(?![\w-])/g;

/** The argument list a product CLI gives the helper that starts the CLI of the checkout. */
const HELPER_CALL = /\brunUnderpostCommand\(\s*\[/g;

/** One element of an argument list: a string, a list another list takes with `...`, or an expression. */
const ELEMENT = /'([^'\n]*)'|\.\.\.\s*([A-Za-z_$][\w$.]*)|`[^`]*`|([A-Za-z_$][\w$.]*)/g;

/** A value the source does not fix: a variable, a substitution, a template expression or a `<placeholder>`. */
const isOpen = (word) => /\$|`|<[^<>\s]+>/.test(word);

/** A valid value of each option type, for a value the source does not fix. */
const SAMPLES = Object.freeze({
  string: 'value',
  count: '1',
  whole: '0',
  list: 'a',
  id: 'a',
  ids: 'a',
  environment: 'development',
  environments: 'development',
  colour: 'green',
  deployment: 'dep-20260101T000000000Z-abcdef',
  revision: '0'.repeat(40),
});

const camelCase = (flag) => flag.replace(/-([a-z0-9])/g, (_, letter) => letter.toUpperCase());

/** The quote a position of a line is inside, or ''. A backtick quotes a JavaScript template and inline code. */
const quoteAt = (line, end) => {
  let quote = '';
  for (let index = 0; index < end; index++) {
    const char = line[index];
    if (char === '\\') index++;
    else if (quote) quote = char === quote ? '' : quote;
    else if (`'"\``.includes(char)) quote = char;
  }
  return quote;
};

/** The index after the bracket that closes the one at `start`. */
const closing = (text, start, open, close) => {
  let depth = 0;
  for (let index = start; index < text.length; index++) {
    if (text[index] === open) depth++;
    else if (text[index] === close && --depth === 0) return index + 1;
  }
  return text.length;
};

/**
 * The words of one command, from its first argument to its end: a control operator, a redirection, a comment or the
 * end of the string that holds it. A quoted part joins its word; a substitution and an expansion stay as they are.
 * @param {string} text - The source after the runner name.
 * @param {string} [enclosing] - The quote that holds the command: it ends the command.
 * @returns {string[]}
 */
const commandWords = (text, enclosing = '') => {
  const words = [];
  let word = null;
  const push = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  for (let index = 0; index < text.length;) {
    const char = text[index];
    const rest = text.slice(index);
    if (char === enclosing) break;
    if (char === '\\') {
      // A quote the enclosing string escapes quotes a word of the command.
      if (text[index + 1] !== enclosing) word = `${word ?? ''}${text[index + 1] ?? ''}`;
      index += 2;
    } else if (/\s/.test(char)) {
      push();
      index++;
    } else if (/^\$\(|^\$\{/.test(rest)) {
      const end = closing(text, index + 1, text[index + 1], text[index + 1] === '(' ? ')' : '}');
      word = `${word ?? ''}${text.slice(index, end)}`;
      index = end;
    } else if (/^<[^<>\s]+>/.test(rest)) {
      const [placeholder] = /^<[^<>\s]+>/.exec(rest);
      word = `${word ?? ''}${placeholder}`;
      index += placeholder.length;
    } else if (char === "'" || char === '"') {
      const end = text.indexOf(char, index + 1);
      if (end < 0) break;
      word = `${word ?? ''}${text.slice(index + 1, end)}`;
      index = end + 1;
    } else if (/[;&|()<>`]/.test(char) || (char === '#' && word === null)) break;
    else {
      word = `${word ?? ''}${char}`;
      index++;
    }
  }
  push();
  return words;
};

/** The lines of a source with each `\` continuation joined, and the number of the first line of each one. */
const logicalLines = (source) => {
  const lines = [];
  let pending = null;
  source.split('\n').forEach((line, index) => {
    const text = pending ? `${pending.text} ${line.trimStart()}` : line;
    const number = pending ? pending.number : index + 1;
    if (/\\\s*$/.test(line)) pending = { text: text.replace(/\\\s*$/, ''), number };
    else {
      lines.push({ text, number });
      pending = null;
    }
  });
  if (pending) lines.push(pending);
  return lines;
};

/** The code of a Markdown source: each line of a fenced block, and each inline span. */
const markdownCode = (source) => {
  const blocks = [];
  const spans = [];
  let fenced = false;
  source.split('\n').forEach((line, index) => {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    else if (fenced) blocks.push(line);
    else for (const [, text] of line.matchAll(/`([^`]+)`/g)) spans.push({ text, number: index + 1, span: true });
    if (!fenced || /^\s*(```|~~~)/.test(line)) blocks.push('');
  });
  return [...logicalLines(blocks.join('\n')), ...spans];
};

/**
 * The `run` invocations of a source.
 * @param {string} source
 * @param {{markdown?: boolean}} [options] - A Markdown source: only its code is a command.
 * @returns {Array<{runner: string, words: string[], line: number, nameOnly: boolean, partial: boolean}>} `nameOnly`:
 *   a comment line or an inline span with no argument names the runner and is no command. `partial`: the call takes
 *   more arguments than the source shows.
 */
const runnerCalls = (source, { markdown = false } = {}) => {
  const calls = [];
  for (const { text, number, span = false } of markdown ? markdownCode(source) : logicalLines(source)) {
    const comment = !markdown && /^\s*(#|\/\/|\/?\*)/.test(text);
    // `${NAME:+ flags}` gives its flags when the variable is set: the check reads that form.
    let line = text;
    for (let before = ''; before !== line;) {
      before = line;
      line = line.replace(/\$\{\w+:\+([^{}]*)\}/g, '$1');
    }
    // A synopsis names its optional parts in brackets: each one is checked, and none is required.
    const synopsis = markdown && /\[[^\]]+\]/.test(line);
    if (synopsis) line = line.replace(/\[options\]/g, ' ... ').replace(/[[\]]/g, ' ');
    for (const match of line.matchAll(INVOCATION)) {
      const words = commandWords(line.slice(match.index + match[0].length), span ? '' : quoteAt(line, match.index));
      calls.push({
        runner: match[1],
        words,
        line: number,
        nameOnly: comment || (span && words.length === 0),
        partial: synopsis,
      });
    }
  }
  if (!markdown)
    for (const match of source.matchAll(HELPER_CALL)) {
      const start = match.index + match[0].length - 1;
      const [first, runner, ...rest] = [...source.slice(start, closing(source, start, '[', ']')).matchAll(ELEMENT)];
      if (first?.[1] !== 'run' || !runner?.[1]) continue;
      calls.push({
        runner: runner[1],
        // A list the call takes with `...` can give any flag; any other expression is one value.
        words: rest.map(([text, literal, list]) => literal ?? (list ? `$(${list})` : `\${${text}}`)),
        line: source.slice(0, match.index).split('\n').length,
        nameOnly: false,
        partial: false,
      });
    }
  return calls;
};

/**
 * What the contract of its runner refuses in one invocation.
 * @param {{runner: string, words: string[], partial?: boolean, nameOnly?: boolean}} call
 * @returns {string[]} One line for each problem; empty for a call the contract takes.
 */
const callProblems = ({ runner, words, partial = false, nameOnly = false }) => {
  if (!Object.hasOwn(RUNNER_INPUTS, runner)) return [`run ${runner}: no such runner`];
  if (nameOnly) return [];
  const options = {};
  const problems = [];
  let path;
  // A whole word that is a substitution can give any flag: the call is checked as a part of its arguments.
  let open = partial;
  for (let index = 0; index < words.length; index++) {
    const word = words[index];
    if (/^(\.\.\.|…)$/.test(word)) {
      open = true;
      continue;
    }
    if (!word.startsWith('--')) {
      // A whole word that is a substitution can give the path or any flag.
      if (/^(\$\(|\$\{|\$\w)/.test(word)) open = true;
      else if (path !== undefined) problems.push(`run ${runner}: one positional path, not also "${word}"`);
      else path = isOpen(word) ? (SAMPLES[RUNNER_INPUTS[runner].path] ?? 'value') : word;
      continue;
    }
    const [flag, inline] = word.slice(2).split(/=(.*)/s);
    const negated = flag.startsWith('no-') && optionTypeOf(runner, camelCase(flag.slice(3))) === 'switch';
    const name = camelCase(negated ? flag.slice(3) : flag);
    const type = optionTypeOf(runner, name);
    if (!type) {
      // The contract gives the reason. A word after a flag it does not take is the value of that flag.
      try {
        givenOptions(runner, { options: { [name]: true } });
      } catch (error) {
        problems.push(`run ${runner}: ${error.message}`);
      }
      // The flag can stand for an option the runner needs: the reason above is the one report.
      open = true;
      if (inline === undefined && words[index + 1] !== undefined && !words[index + 1].startsWith('--')) index++;
      continue;
    }
    if (type === 'boolean' || type === 'switch') {
      options[name] = !negated;
      continue;
    }
    const value = inline ?? words[index + 1];
    if (inline === undefined) index++;
    if (value === undefined || value.startsWith('--')) {
      problems.push(`run ${runner}: --${flag} takes a value`);
      if (value !== undefined) index--;
      continue;
    }
    options[name] = isOpen(value) ? SAMPLES[type] : value;
  }
  try {
    (open ? givenOptions : runnerInputFactory)(runner, { path, options });
  } catch (error) {
    problems.push(`run ${runner}: ${error.message}`);
  }
  return problems;
};

export { callProblems, commandWords, runnerCalls };
