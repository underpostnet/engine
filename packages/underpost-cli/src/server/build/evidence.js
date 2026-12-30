/**
 * The provenance of a generated report: when, from which source, with which toolchain and dependency tree, and by
 * whom it was made.
 * @module packages/underpost-cli/src/server/build/evidence.js
 * @namespace Evidence
 */

import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { githubSlug, headRevision, remoteUrl } from '@underpostnet/runtime/git';
import { workingTreeChanges } from '../git/git.js';
import { identityFactory } from '../runtime/environment.js';
import { runCommandSync } from '../runtime/process.js';

/** The top-level packages of `node_modules` against the lockfile: `matches lockfile`, or how many differ. */
const nodeModulesState = (root) => {
  const modules = nodePath.join(root, 'node_modules');
  const lockPath = nodePath.join(root, 'package-lock.json');
  if (!fs.existsSync(modules)) return 'not installed';
  if (!fs.existsSync(lockPath)) return 'installed without a lockfile';
  const locked = fs.readJsonSync(lockPath).packages ?? {};
  const installed = fs
    .readdirSync(modules)
    .filter((name) => !name.startsWith('.'))
    .flatMap((name) =>
      name.startsWith('@') ? fs.readdirSync(nodePath.join(modules, name)).map((scoped) => `${name}/${scoped}`) : [name],
    )
    .map((name) => `node_modules/${name}`);
  const present = new Set(installed);
  const extra = installed.filter((key) => !locked[key]).length;
  const missing = Object.entries(locked).filter(
    ([key, entry]) => /^node_modules\/(@[^/]+\/)?[^/]+$/.test(key) && !entry.optional && !present.has(key),
  ).length;
  return extra + missing === 0
    ? 'matches lockfile'
    : `reused: ${extra} top-level packages not in the lockfile, ${missing} missing`;
};

/**
 * The Node and npm versions of this process.
 * @param {{env?: object}} [params] - The environment that resolves `npm`.
 * @returns {{node: string, npm: string}} `npm` is empty when it does not run.
 * @memberof Evidence
 */
const toolchainOf = ({ env } = {}) => {
  let npm = '';
  try {
    npm = `${runCommandSync('npm', ['--version'], { env, disableLog: true, silentOnError: true }).stdout}`.trim();
  } catch {
    npm = '';
  }
  return { node: process.version, npm };
};

/**
 * The toolchain a dependency tree depends on: {@link toolchainOf} and the platform.
 * @param {{env?: object}} [params]
 * @returns {{node: string, npm: string, platform: string}}
 * @memberof Evidence
 */
const installToolchainOf = (params) => ({ ...toolchainOf(params), platform: `${process.platform}-${process.arch}` });

/**
 * The provenance stamp of a report made in a checkout.
 * @param {object} [params]
 * @param {string} [params.root='.'] - The checkout.
 * @returns {{generatedAt: string, repository: string, commit: string, dirtyPaths: number, node: string, npm: string,
 *   os: string, arch: string, command: string, nodeModules: string, identity: object}}
 * @memberof Evidence
 */
const evidenceStampFactory = ({ root = '.' } = {}) => {
  const commit = headRevision(root);
  return {
    generatedAt: new Date().toISOString(),
    repository: githubSlug(remoteUrl(root)) || '',
    commit,
    dirtyPaths: commit ? workingTreeChanges(root).length : 0,
    ...toolchainOf(),
    os: `${os.type()} ${os.release()}`,
    arch: process.arch,
    command: ['underpost', ...process.argv.slice(2)].join(' '),
    nodeModules: nodeModulesState(root),
    identity: identityFactory(),
  };
};

export { evidenceStampFactory, installToolchainOf, toolchainOf };
