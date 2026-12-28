/**
 * The document root of a repository-backed site: its checkout at the root, and the push of its changes.
 * @module src/projects/lampp/runtime/site-root.js
 * @namespace LamppSiteRoot
 */

import fs from 'fs-extra';
import {
  cloneRepository,
  commitChanges,
  githubCredential,
  isGithubHttpsUrl,
  isReachable,
  pushRepository,
  remoteUrlFactory,
  runGit,
} from '@underpostnet/runtime/git';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { chownTree } from './files.js';

const logger = loggerFactory(import.meta);

/**
 * Puts the checkout of the repository a route declares at its document root. A `.git` directory marks a
 * provisioned root. The clone goes to a temporary path first, so an interrupted run leaves no partial tree.
 * @param {{host: string, siteRoot: string, repository: string, owner?: string}} options - Virtual host, absolute
 *   document root, repository URL or `owner/repo`, and the owner of the served tree.
 * @returns {{accessible: boolean, cloned: boolean}} Whether the remote answered, and whether this call cloned.
 */
const provisionSiteRoot = ({ host, siteRoot, repository, owner = 'daemon:daemon' }) => {
  // An `env:` reference to a variable the process did not receive resolves to an empty string.
  const reference = `${repository ?? ''}`.trim();
  if (!reference) {
    logger.error(
      `${host}: no repository resolved for ${siteRoot} — the conf route's reference is empty, ` +
        `so its 'env:' variable is missing from this process's environment`,
    );
    return { accessible: false, cloned: false };
  }
  if (!githubCredential() && isGithubHttpsUrl(remoteUrlFactory(reference)))
    logger.warn(`${host}: no GitHub credential — git operations will fail for private repositories`);
  if (!isReachable(reference)) {
    logger.warn(`${host}: remote repository not accessible (${reference})`);
    return { accessible: false, cloned: false };
  }
  if (fs.existsSync(`${siteRoot}/.git`)) {
    logger.info(`${host}: repo already present at ${siteRoot}`);
    return { accessible: true, cloned: false };
  }
  // The image or a mount can provide the directory: copy into it, because a rename onto it fails.
  const populateInPlace = fs.existsSync(siteRoot);
  if (populateInPlace) logger.warn(`${host}: ${siteRoot} holds no checkout; provisioning ${reference} into it`);
  logger.info(`${host}: cloning ${reference} → ${siteRoot}`);
  const tmp = `${siteRoot}.tmp`;
  fs.removeSync(tmp);
  cloneRepository({ repository: reference, destination: tmp });
  if (populateInPlace) {
    fs.copySync(tmp, siteRoot, { overwrite: true, preserveTimestamps: true });
    fs.removeSync(tmp);
  } else fs.moveSync(tmp, siteRoot);
  chownTree(siteRoot, { owner, modes: { directory: '0755', file: '0755' } });
  return { accessible: true, cloned: true };
};

/**
 * Commits every change of a site root and pushes it to a repository. A clean tree pushes the current commit.
 * @param {{siteRoot: string, repository: string, message: string, force?: boolean}} options - Document root,
 *   `owner/repo` or a clone URL, the commit message, and whether the push replaces the remote branch.
 * @returns {{committed: boolean, revision: string}}
 */
const persistSiteRoot = ({ siteRoot, repository, message, force = false }) => {
  runGit(['add', '-A'], { cwd: siteRoot });
  const staged = runGit(['diff', '--cached', '--quiet'], { cwd: siteRoot, allowFailure: true }).code !== 0;
  if (staged) commitChanges({ path: siteRoot, message });
  const { revision } = pushRepository({ path: siteRoot, repository, force });
  return { committed: staged, revision };
};

export { persistSiteRoot, provisionSiteRoot };
