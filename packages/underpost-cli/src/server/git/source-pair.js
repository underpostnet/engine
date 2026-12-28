/**
 * The source pair of a node: the engine checkout and its private configuration checkout.
 * @module packages/underpost-cli/src/server/git/source-pair.js
 * @namespace SourcePair
 */

import { branchHead, refName } from '@underpostnet/runtime/git';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { shellExec } from '../runtime/process.js';
import { syncRepository } from './git.js';

const logger = loggerFactory(import.meta);

/**
 * The branch channel of a source pair: a valid branch name that each repository holds. It is read before either
 * checkout changes, so a missing branch never leaves the pair split.
 * @param {string[]} repositories
 * @param {string} branch
 * @returns {string} The branch name.
 * @throws {Error} When the name is invalid, or a repository has no such branch.
 * @memberof SourcePair
 */
const sourcePairBranch = (repositories, branch) => {
  const name = refName(branch);
  for (const repository of repositories)
    if (!branchHead(repository, name)) throw new Error(`${repository} has no branch ${name}: publish it first`);
  return name;
};

/**
 * Brings the engine and its private checkout to the tip of their repositories, then installs the engine. The private
 * checkout is a repository of its own: the engine sync does not reach it. `dryRun` reports what each sync discards and
 * changes nothing.
 * @param {object} params
 * @param {string} params.root - The engine checkout.
 * @param {string} params.engine - The engine repository.
 * @param {string} params.enginePrivate - The private configuration repository.
 * @param {string} [params.branch] - The branch of both repositories; the default branch of each otherwise.
 * @param {boolean} [params.dryRun]
 * @returns {{engine: object, enginePrivate: object, installed: boolean}}
 * @memberof SourcePair
 */
const syncSourcePair = ({ root, engine, enginePrivate, branch = '', dryRun = false }) => {
  const channel = branch ? sourcePairBranch([engine, enginePrivate], branch) : '';
  logger.info('Sync of the source pair', { root, engine, enginePrivate, branch: channel, dryRun });
  const result = {
    engine: syncRepository({ path: root, repository: engine, branch: channel, dryRun }),
    enginePrivate: syncRepository({
      path: `${root}/engine-private`,
      repository: enginePrivate,
      branch: channel,
      dryRun,
    }),
    installed: false,
  };
  // Everything after the sync runs from the new tree: its dependencies install first.
  if (!dryRun) {
    shellExec(`cd ${root} && npm install`);
    result.installed = true;
  }
  return result;
};

export { sourcePairBranch, syncSourcePair };
