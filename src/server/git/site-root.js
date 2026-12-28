/**
 * The document root of a repository-backed runtime: its checkout, its commit identity and its `origin`.
 * @module src/server/git/site-root.js
 * @namespace SiteRoot
 */
'use strict';

import fs from 'fs-extra';
import nodePath from 'node:path';
import { githubCredential, isGithubHttpsUrl } from '../github/github-credential.js';
import { loggerFactory } from '../ops/logger.js';
import { environmentValueFactory } from '../runtime/environment.js';
import { chownHostPath, hostOwner } from '../runtime/process.js';
import { repositoryIdentityFactory } from '../storage/repository.js';
import {
  cloneRepository,
  commitChanges,
  declareSafeDirectory,
  isReachable,
  pushRepository,
  remoteUrl,
  remoteUrlFactory,
  runGit,
} from './git.js';

const logger = loggerFactory(import.meta);

/**
 * The commit identity of this host: `user.name` from the repository owner, `user.email` from `GITHUB_EMAIL`.
 * @returns {Array<[string, string]>} Set `git config` entries.
 * @memberof SiteRoot
 */
const gitIdentity = () =>
  Object.entries({
    'user.name': repositoryIdentityFactory().owner,
    'user.email': environmentValueFactory('GITHUB_EMAIL'),
  }).filter(([, value]) => value);

/**
 * Initializes a git repository at a path, or keeps the one there, and sets the commit identity and `origin`.
 * @param {{path: string, origin?: string}} options - The repository path, and `owner/repo` or a clone URL.
 * @returns {void}
 * @memberof SiteRoot
 */
const initLocalRepo = ({ path: repoPath, origin }) => {
  const dir = nodePath.resolve(repoPath);
  // The web server user owns a document root; git refuses another owner's tree until it is declared safe.
  declareSafeDirectory(dir);
  if (!fs.existsSync(`${dir}/.git`)) {
    fs.mkdirpSync(dir);
    runGit(['init', '--quiet', dir]);
  }
  for (const [key, value] of gitIdentity()) runGit(['config', key, value], { cwd: dir });
  runGit(['config', 'core.filemode', 'false'], { cwd: dir });
  if (!origin) return;
  const url = remoteUrlFactory(origin);
  const current = remoteUrl(dir);
  if (current !== url) runGit(['remote', current ? 'set-url' : 'add', 'origin', url], { cwd: dir });
};

/**
 * Puts the checkout of the repository a route declares at its document root. A `.git` directory marks a
 * provisioned root. The clone goes to a temporary path first, so an interrupted run leaves no partial tree.
 * @param {{host: string, siteRoot: string, repository: string, owner?: string}} options - Virtual host, absolute
 *   document root, repository URL or `owner/repo`, and the owner of the served tree.
 * @returns {{accessible: boolean, cloned: boolean}} Whether the remote answered, and whether this call cloned.
 * @memberof SiteRoot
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
  chownHostPath(siteRoot, {
    owner: hostOwner(owner),
    modes: { directory: '0755', file: '0755' },
    reason: 'gives the document root to the web server user',
  });
  return { accessible: true, cloned: true };
};

/**
 * Commits every change of a site root and pushes it to a repository. A clean tree pushes the current commit.
 * @param {{siteRoot: string, repository: string, message: string, force?: boolean}} options - Document root,
 *   `owner/repo` or a clone URL, the commit message, and whether the push replaces the remote branch.
 * @returns {{committed: boolean, revision: string}}
 * @memberof SiteRoot
 */
const persistSiteRoot = ({ siteRoot, repository, message, force = false }) => {
  runGit(['add', '-A'], { cwd: siteRoot });
  const staged = runGit(['diff', '--cached', '--quiet'], { cwd: siteRoot, allowFailure: true }).code !== 0;
  if (staged) commitChanges({ path: siteRoot, message });
  const { revision } = pushRepository({ path: siteRoot, repository, force });
  return { committed: staged, revision };
};

export { gitIdentity, initLocalRepo, persistSiteRoot, provisionSiteRoot };
