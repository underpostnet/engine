/**
 * Values a workflow step passes to the steps after it, through the file `GITHUB_ENV` names.
 * @module packages/underpost-cli/src/server/github/workflow-env.js
 * @namespace WorkflowEnv
 */

import crypto from 'node:crypto';
import fs from 'node:fs';

/**
 * The `GITHUB_ENV` lines of each value: `NAME=value` for one line, else a block under a random delimiter. A value
 * that holds its delimiter as a line is refused, so no value can end its block early and set another variable.
 * @param {Record<string, string>} values - Variable names and values.
 * @param {() => string} [delimiterFactory] - The delimiter of a multi-line value.
 * @returns {string}
 * @memberof WorkflowEnv
 */
const githubEnvLines = (values, delimiterFactory = () => `EOF_${crypto.randomUUID()}`) =>
  Object.entries(values)
    .map(([name, raw]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`[github-env] '${name}' is not a variable name`);
      const value = `${raw ?? ''}`;
      if (!value.includes('\n')) return `${name}=${value}\n`;
      const delimiter = delimiterFactory();
      if (value.split('\n').some((line) => line.replace(/\r$/, '') === delimiter))
        throw new Error(`[github-env] the value of ${name} holds its delimiter as a line`);
      return `${name}<<${delimiter}\n${value}\n${delimiter}\n`;
    })
    .join('');

/**
 * Appends values to the file `GITHUB_ENV` names.
 * @param {Record<string, string>} values - Variable names and values.
 * @param {string} [file] - The environment file of the step.
 * @memberof WorkflowEnv
 */
const appendGithubEnv = (values, file = process.env.GITHUB_ENV) => {
  if (!file) throw new Error('[github-env] GITHUB_ENV names no file: run this in a workflow step');
  fs.appendFileSync(file, githubEnvLines(values));
};

export { appendGithubEnv, githubEnvLines };
