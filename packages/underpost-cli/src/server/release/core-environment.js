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
import { runCommandSync } from '../runtime/process.js';
import { materializeSource } from './image-build.js';

/** The stage lives in the Git directory: it shares the file system of the checkout, and no clean or mirror reads it. */
const STAGE_DIRECTORY = 'underpost-core-environment';

const digestOf = (value) =>
  crypto
    .createHash('sha256')
    .update(typeof value === 'string' || Buffer.isBuffer(value) ? value : canonicalJson(value))
    .digest('hex');

const fileDigest = (file) => (fs.existsSync(file) ? digestOf(fs.readFileSync(file)) : null);

/** The directories of a checkout that can hold a dependency tree: its root and each workspace. */
const packageDirectories = (root) => ['.', ...(fs.readJsonSync(nodePath.join(root, 'package.json')).workspaces ?? [])];

const dependencyTrees = (root) =>
  packageDirectories(root)
    .map((directory) => nodePath.join(directory, 'node_modules'))
    .filter((tree) => fs.existsSync(nodePath.join(root, tree)));

/** The digest of the dependency tree npm recorded in a checkout; null when npm installed none. */
const treeDigest = (root) => fileDigest(nodePath.join(root, 'node_modules/.package-lock.json'));

/** What a Core install depends on: each manifest, the lockfile, the npm configuration and the toolchain. */
const dependencyInputs = ({ root, env }) => ({
  manifests: Object.fromEntries(
    packageDirectories(root).map((directory) => {
      const file = nodePath.join(directory, 'package.json');
      return [file, fileDigest(nodePath.join(root, file))];
    }),
  ),
  lockfile: fileDigest(nodePath.join(root, 'package-lock.json')),
  configuration: fileDigest(nodePath.join(root, '.npmrc')),
  ...installToolchainOf({ env }),
});

/**
 * Stages the Core environment of a source pair whose commits both checkouts hold, and installs its dependencies there.
 * An active tree of the same inputs is linked instead of installed, so an unchanged lockfile needs no registry.
 * @param {{engineRoot: string, commits: {engine: string, enginePrivate: string}, active?: object|null, env?: object,
 *   install: (root: string) => Promise<void>}} params - `active`: the record of the active environment
 *   ({@link sealCoreEnvironment}); `install`: runs `npm ci` in the staged root.
 * @returns {Promise<{root: string, inputs: object, reused: boolean, discard: () => void}>}
 * @memberof CoreEnvironment
 */
const stageCoreEnvironment = async ({ engineRoot, commits, active = null, env, install }) => {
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
    const inputs = dependencyInputs({ root, env });
    const reused = active?.dependencies === digestOf(inputs) && active.tree === treeDigest(engineRoot);
    if (reused)
      for (const tree of dependencyTrees(engineRoot))
        runCommandSync('cp', ['-al', nodePath.join(engineRoot, tree), nodePath.join(root, tree)], {
          disableLog: true,
        });
    else await install(root);
    if (!treeDigest(root)) throw new Error('the Core install recorded no dependency tree');
    return { root, inputs, reused, discard };
  } catch (error) {
    discard();
    throw error;
  }
};

/**
 * The record of a checked environment: what it was made from and its digest.
 * @param {{stage: object, commits: object, catalog: string, policy: {revision: number, digest: string}}} params
 * @returns {{engine: string, enginePrivate: string, manifest: string, lockfile: string, node: string, npm: string,
 *   platform: string, catalog: string, policy: object, dependencies: string, tree: string, digest: string}}
 * @memberof CoreEnvironment
 */
const sealCoreEnvironment = ({ stage: { root, inputs }, commits, catalog, policy }) => {
  const { manifests, lockfile, node, npm, platform } = inputs;
  const environment = {
    ...commits,
    manifest: manifests['package.json'],
    lockfile,
    node,
    npm,
    platform,
    catalog,
    policy,
    dependencies: digestOf(inputs),
    tree: treeDigest(root),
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

export { activateCoreEnvironment, sealCoreEnvironment, stageCoreEnvironment };
