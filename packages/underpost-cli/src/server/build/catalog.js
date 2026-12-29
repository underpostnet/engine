/**
 * The product contexts of a checkout, and the capabilities Core reads from product catalogs.
 * @module packages/underpost-cli/src/server/build/catalog.js
 * @namespace Catalog
 */

import fs from 'fs-extra';
import nodePath from 'node:path';
import { loadProductCatalogs } from '@underpostnet/runtime/catalog';
import { satisfiesRange } from '@underpostnet/runtime/provider';
import { workspaceRootFactory } from '../runtime/environment.js';

/** The environment key that names the product contexts of a run: deploy ids, separated by commas. */
const PRODUCT_CONTEXT_ENV_KEY = 'UNDERPOST_PRODUCT_CONTEXT';

/**
 * The deploy ids a run names as its product contexts.
 * @param {string} [value] - The value of {@link PRODUCT_CONTEXT_ENV_KEY}.
 * @returns {string[]}
 * @memberof Catalog
 */
const namedProductContexts = (value = process.env[PRODUCT_CONTEXT_ENV_KEY] ?? '') =>
  `${value}`
    .split(',')
    .map((deployId) => deployId.trim())
    .filter(Boolean);

/** The version of a package the checkout holds; '' when it holds none. */
const installedVersion = (root, name) => {
  const manifest = nodePath.join(root, 'node_modules', name, 'package.json');
  return fs.existsSync(manifest) ? `${fs.readJsonSync(manifest).version ?? ''}` : '';
};

/**
 * Whether this checkout is each product's context. A product's context is active where its
 * catalog is present and the manifest declares every package the catalog pins: the product
 * repository, and the build that installed the catalog. The engine checkout is not. A run that
 * names a product takes the packages the checkout holds: each pin installed at a version of its
 * range. It reads the manifest and changes nothing.
 *
 * @method loadProductContexts
 * @param {object} [packageJson] - The checkout's manifest; `./package.json` otherwise.
 * @param {object} [options]
 * @param {string[]} [options.named] - The products the run names; {@link namedProductContexts} otherwise.
 * @param {string} [options.root] - The checkout that holds `node_modules`.
 * @returns {Promise<Array<{deployId: string, templatePaths: string[], pins: Object<string, string>,
 *   missing: string[], active: boolean}>>}
 * @memberof Catalog
 */
const loadProductContexts = async (
  packageJson = JSON.parse(fs.readFileSync('./package.json', 'utf8')),
  { named = namedProductContexts(), root = workspaceRootFactory() } = {},
) =>
  (await loadProductCatalogs(workspaceRootFactory())).map(({ deployId, templatePaths, packageDependencies }) => {
    const declared = { ...packageJson.devDependencies, ...packageJson.dependencies };
    const held = (name) => satisfiesRange(installedVersion(root, name), packageDependencies[name]);
    const missing = Object.keys(packageDependencies).filter((name) =>
      named.includes(deployId) ? !held(name) : !declared[name],
    );
    return { deployId, templatePaths, pins: packageDependencies, missing, active: missing.length === 0 };
  });

/**
 * Refuses a named product context this checkout cannot give: an unknown product, or a pin the checkout does not hold.
 * @param {Array<{deployId: string, pins: object, missing: string[], active: boolean}>} contexts - The contexts.
 * @param {string[]} [named] - The products the run names.
 * @throws {Error} An expected error that names the packages to install.
 * @memberof Catalog
 */
const assertNamedProductContexts = (contexts, named = namedProductContexts()) => {
  const refusal = (message) => Object.assign(new Error(message), { expected: true });
  for (const deployId of named) {
    const context = contexts.find((entry) => entry.deployId === deployId);
    if (!context) throw refusal(`Product context ${deployId}: this checkout holds no product catalog of that deploy`);
    if (context.active) continue;
    const spec = (name) => `'${name}@${context.pins[name]}'`;
    throw refusal(
      `Product context ${deployId}: the checkout does not hold ${context.missing.map(spec).join(', ')}. ` +
        `Install the pins of the catalog with no change of the manifest: npm install --no-save ` +
        `${Object.keys(context.pins).map(spec).join(' ')}`,
    );
  }
};

/**
 * The IPFS node the cluster of some deploys needs: the most replicas their catalogs declare.
 * @param {object[]} catalogs - The catalogs of the deploys.
 * @returns {{replicas: number}|null} Null when no catalog declares the capability.
 * @memberof Catalog
 */
const clusterIpfsFactory = (catalogs = []) => {
  const replicas = Math.max(0, ...catalogs.map(({ capabilities }) => capabilities?.ipfs?.replicas ?? 0));
  return replicas ? { replicas } : null;
};

/**
 * The datastores the cluster of some deploys needs besides MongoDB and Valkey: every one a catalog declares.
 * @param {object[]} catalogs - The catalogs of the deploys.
 * @returns {string[]}
 * @memberof Catalog
 */
const clusterDatastoresFactory = (catalogs = []) => [
  ...new Set(catalogs.flatMap(({ capabilities }) => capabilities?.datastores ?? [])),
];

/**
 * The image a catalog declares for one instance in one environment, at a version.
 * @param {object} catalog - The catalog of the deploy.
 * @param {{environment: string, instanceId: string, version: string}} target
 * @returns {string|undefined} Undefined when the catalog declares no image for the instance.
 * @memberof Catalog
 */
const instanceImageFactory = (catalog, { environment, instanceId, version }) => {
  const image = (catalog?.capabilities?.images ?? []).find(
    (entry) => entry.instance === instanceId && entry.environment === environment,
  );
  return image ? `${image.name}:${version}` : undefined;
};

export {
  PRODUCT_CONTEXT_ENV_KEY,
  assertNamedProductContexts,
  clusterDatastoresFactory,
  clusterIpfsFactory,
  instanceImageFactory,
  loadProductContexts,
  namedProductContexts,
};
