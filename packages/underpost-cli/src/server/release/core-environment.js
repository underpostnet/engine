/**
 * The Core CLI environment of a fleet node: the source pair of a deployment set and the dependency tree of its
 * manifest. A new environment is staged beside the active one, installed and checked there, then activated by rename.
 * The active environment stays as it is until every check passes. No product dependency enters it.
 * @module packages/underpost-cli/src/server/release/core-environment.js
 * @namespace CoreEnvironment
 */

import crypto from 'node:crypto';
import fs from 'fs-extra';
import nodePath from 'node:path';
import { gitOutput } from '@underpostnet/runtime/git';
import { installToolchainOf } from '../build/evidence.js';
import { canonicalJson } from '../runtime/canonical-json.js';
import { materializeSource } from './image-build.js';

/** The stage lives in the Git directory: it shares the file system of the checkout, and no clean or mirror reads it. */
const STAGE_DIRECTORY = 'underpost-core-environment';

/** Installs the locked packages of a checkout, or links a complete tree of the same inputs: every install of a node. */
const CORE_INSTALL_SCRIPT = 'packages/underpost-cli/scripts/core-install.sh';

/** What {@link CORE_INSTALL_SCRIPT} writes into a complete tree: the inputs of the install and the tree npm recorded. */
const INSTALL_MARK = 'node_modules/.underpost-install';

const digestOf = (value) =>
  crypto
    .createHash('sha256')
    .update(typeof value === 'string' ? value : canonicalJson(value))
    .digest('hex');

/** The dependency trees of a checkout: the one of its root and of each workspace. */
const dependencyTrees = (root) =>
  ['.', ...(fs.readJsonSync(nodePath.join(root, 'package.json')).workspaces ?? [])]
    .map((directory) => nodePath.join(directory, 'node_modules'))
    .filter((tree) => fs.existsSync(nodePath.join(root, tree)));

/**
 * Stages the Core environment of a source pair whose commits both checkouts hold, with its dependencies.
 * @param {{engineRoot: string, commits: {engine: string, enginePrivate: string},
 *   install: (root: string) => Promise<void>}} params - `install`: runs {@link CORE_INSTALL_SCRIPT} for the staged root.
 * @returns {Promise<{root: string, discard: () => void}>}
 * @memberof CoreEnvironment
 */
const stageCoreEnvironment = async ({ engineRoot, commits, install }) => {
  const gitDir = nodePath.resolve(engineRoot, gitOutput(['rev-parse', '--git-common-dir'], { cwd: engineRoot }));
  const stage = nodePath.join(gitDir, STAGE_DIRECTORY);
  const root = nodePath.join(stage, 'root');
  const discard = () => fs.removeSync(stage);
  discard();
  fs.mkdirSync(stage, { mode: 0o700 });
  try {
    materializeSource({ repository: 'engine', commit: commits.engine, checkout: engineRoot, target: root });
    materializeSource({
      repository: 'engine-private',
      commit: commits.enginePrivate,
      checkout: nodePath.join(engineRoot, 'engine-private'),
      target: nodePath.join(root, 'engine-private'),
    });
    await install(root);
    if (!fs.existsSync(nodePath.join(root, INSTALL_MARK)))
      throw new Error('the Core install recorded no dependency tree');
    return { root, discard };
  } catch (error) {
    discard();
    throw error;
  }
};

/**
 * The record of a checked environment: what it was made from and its digest.
 * @param {{stage: {root: string}, commits: object, catalog: string, policy: {revision: number, digest: string},
 *   env?: object}} params
 * @returns {{engine: string, enginePrivate: string, node: string, npm: string, platform: string, catalog: string,
 *   policy: object, dependencies: string, digest: string}} `dependencies`: the digest of {@link INSTALL_MARK}.
 * @memberof CoreEnvironment
 */
const sealCoreEnvironment = ({ stage: { root }, commits, catalog, policy, env }) => {
  const environment = {
    ...commits,
    ...installToolchainOf({ env }),
    catalog,
    policy,
    dependencies: digestOf(fs.readFileSync(nodePath.join(root, INSTALL_MARK), 'utf8')),
  };
  return { ...environment, digest: digestOf(environment) };
};

/**
 * Activates a staged environment: `switchSources` points the checkouts at the pair, then each dependency tree takes
 * its place by rename. A failure restores the previous trees and calls `restoreSources`.
 * @param {{engineRoot: string, stage: {root: string}, switchSources: () => void, restoreSources: () => void}} params
 * @memberof CoreEnvironment
 */
const activateCoreEnvironment = ({ engineRoot, stage: { root }, switchSources, restoreSources }) => {
  const kept = nodePath.join(root, '..', 'previous');
  const moved = [];
  const move = (from, to) => {
    fs.mkdirpSync(nodePath.dirname(to));
    fs.renameSync(from, to);
    moved.unshift([to, from]);
  };
  const previous = dependencyTrees(engineRoot);
  try {
    switchSources();
    for (const tree of previous) move(nodePath.join(engineRoot, tree), nodePath.join(kept, tree));
    for (const tree of dependencyTrees(root)) move(nodePath.join(root, tree), nodePath.join(engineRoot, tree));
  } catch (error) {
    try {
      for (const [from, to] of moved) fs.renameSync(from, to);
    } finally {
      restoreSources();
    }
    throw error;
  }
};

export { CORE_INSTALL_SCRIPT, INSTALL_MARK, activateCoreEnvironment, sealCoreEnvironment, stageCoreEnvironment };
