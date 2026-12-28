/**
 * The `underpost github` commands: workflow dispatch, repository metadata and the pull request
 * checks of the development lifecycle, delegated to the GitHub client
 * ({@link module:src/server/github/github-client.js}) and the lifecycle
 * ({@link module:src/server/github/development-lifecycle.js}).
 * @module src/cli/github.js
 * @namespace UnderpostGithub
 */

import { dispatchWorkflow, repositoryMetadata } from '../server/github/github-client.js';
import { pullRequestFindings } from '../server/github/development-lifecycle.js';
import { githubSlug, remoteUrl } from '@underpost/runtime/git';

/** `--input key=value` entries as an object; a value may hold `=`, commas and newlines. */
const inputsFactory = (entries = []) =>
  Object.fromEntries(
    entries.map((entry) => {
      const separator = entry.indexOf('=');
      if (separator < 1) throw new Error(`--input takes key=value, not '${entry}'`);
      return [entry.slice(0, separator), entry.slice(separator + 1)];
    }),
  );

/** The repository a command names, else the GitHub origin of the working directory. */
const repositoryOf = (repository) => {
  const resolved = repository || githubSlug(remoteUrl('.'));
  if (!resolved) throw new Error('Name a repository: the working directory has no GitHub origin');
  return resolved;
};

/**
 * @class UnderpostGithub
 * @memberof UnderpostGithub
 */
class UnderpostGithub {
  static API = {
    /**
     * `underpost github dispatch`: dispatches a workflow and prints the run GitHub created.
     * @param {string} repository
     * @param {string} workflow
     * @param {object} [options] - `ref`, `input` (`key=value` entries).
     * @memberof UnderpostGithub
     */
    async dispatch(repository, workflow, options = {}) {
      const run = await dispatchWorkflow({
        repository,
        workflow,
        ref: options.ref,
        inputs: inputsFactory(options.input),
      });
      console.log(
        run.runId
          ? `Run ${run.runId} created on ${run.ref}: ${run.url}`
          : `Dispatch accepted on ${run.ref}: ${run.url}`,
      );
      return run;
    },

    /**
     * `underpost github repo`: prints the metadata of a repository.
     * @param {string} [repository]
     * @memberof UnderpostGithub
     */
    async repo(repository) {
      const metadata = await repositoryMetadata(repositoryOf(repository));
      console.log(JSON.stringify(metadata, null, 2));
      return metadata;
    },

    /**
     * `underpost github pr-check`: prints each protocol check of a pull request, ok or failed, and
     * exits non-zero when one fails.
     * @param {object} options - `branch`, `title`, `body`.
     * @memberof UnderpostGithub
     */
    prCheck(options = {}) {
      const findings = pullRequestFindings({ branch: options.branch, title: options.title, body: options.body });
      for (const { check, ok, detail } of findings)
        console.log(`${ok ? 'ok' : 'failed'}  ${check.padEnd(6)}  ${detail}`);
      if (findings.some(({ ok }) => !ok)) process.exitCode = 1;
      return findings;
    },
  };
}

export default UnderpostGithub;
