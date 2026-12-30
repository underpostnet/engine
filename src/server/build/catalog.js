/**
 * The product contexts of a checkout: which product catalogs this checkout can serve.
 * @module src/server/build/catalog.js
 * @namespace Catalog
 */

import fs from 'fs-extra';
import { loadProductCatalogs } from '@underpost/runtime/catalog';
import { CLI_ROOT } from '../runtime/environment.js';

/**
 * Whether this checkout is each product's context. A product's context is active where its
 * catalog is present and the manifest declares every package the catalog pins: the product
 * repository, and the build that installed the catalog. The engine checkout is not.
 *
 * @method loadProductContexts
 * @param {object} [packageJson] - The checkout's manifest; `./package.json` otherwise.
 * @returns {Promise<Array<{deployId: string, templatePaths: string[], missing: string[], active: boolean}>>}
 * @memberof Catalog
 */
const loadProductContexts = async (packageJson = JSON.parse(fs.readFileSync('./package.json', 'utf8'))) =>
  (await loadProductCatalogs(CLI_ROOT)).map(({ deployId, templatePaths, packageDependencies }) => {
    const declared = { ...packageJson.devDependencies, ...packageJson.dependencies };
    const missing = Object.keys(packageDependencies).filter((name) => !declared[name]);
    return { deployId, templatePaths, missing, active: missing.length === 0 };
  });

export { loadProductContexts };
