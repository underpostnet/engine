/**
 * The source pair of a node: the engine checkout and its private configuration checkout.
 * @module packages/underpost-cli/src/server/git/source-pair.js
 * @namespace SourcePair
 */

import { loggerFactory } from '@underpostnet/runtime/logging';
import { shellExec } from '../runtime/process.js';
import { syncRepository } from './git.js';

const logger = loggerFactory(import.meta);

/**
 * Brings the engine and its private checkout to the tip of their repositories, then installs the engine. The private
 * checkout is a repository of its own: the engine sync does not reach it. `dryRun` reports what each sync discards and
 * changes nothing.
 * @param {object} params
 * @param {string} params.root - The engine checkout.
 * @param {string} params.engine - The engine repository.
 * @param {string} params.enginePrivate - The private configuration repository.
 * @param {boolean} [params.dryRun]
 * @returns {{engine: object, enginePrivate: object, installed: boolean}}
 * @memberof SourcePair
 */
const syncSourcePair = ({ root, engine, enginePrivate, dryRun = false }) => {
  logger.info('Sync of the source pair', { root, engine, enginePrivate, dryRun });
  const result = {
    engine: syncRepository({ path: root, repository: engine, dryRun }),
    enginePrivate: syncRepository({ path: `${root}/engine-private`, repository: enginePrivate, dryRun }),
    installed: false,
  };
  // Everything after the sync runs from the new tree: its dependencies install first.
  if (!dryRun) {
    shellExec(`cd ${root} && npm install`);
    result.installed = true;
  }
  return result;
};

export { syncSourcePair };
