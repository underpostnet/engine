/**
 * Product catalogs by convention: `src/projects/<suffix>/catalog-<suffix>.js` under an application root, loaded
 * lazily by deploy id. A deploy id without a catalog resolves to the empty catalog.
 * @module @underpost/runtime/catalog
 */

import fs from 'fs-extra';
import nodePath from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Empty product catalog returned for deploy ids without a dedicated module.
 *
 * The `package*` fields are the deploy's package manifest contract, read by
 * {@link module:src/server/build/package.js}: a deploy id with no catalog gets the engine
 * manifest under its own identity, and one with a catalog adds exactly what it declares here.
 * The dependency plan fields (schema 1) describe a product target: its runtime, the modules its image starts
 * (`entryPoints`), the packages it loads by computed import (`dynamicImports`), its system tools, its build targets
 * and its Node line. `runtimes` maps each runtime id the product owns to its module in the product directory;
 * `computedImports` names each module with a computed `import()` whose targets the plan resolves, and why;
 * `artifacts` holds the pinned downloads of its image build, written to `artifacts.json` of the build context.
 */
const EMPTY_CATALOG = {
  schemaVersion: 1,
  runtime: '',
  entryPoints: ['src/server.js'],
  dynamicImports: [],
  systemTools: [],
  artifacts: {},
  buildTargets: [],
  nodeVersion: '',
  runtimes: {},
  computedImports: {},
  sourcePaths: [],
  privateConfPaths: [],
  templatePaths: [],
  moves: [],
  copies: [],
  keywords: [],
  description: '',
  packageName: '',
  packageBin: {},
  packageDependencies: {},
  packageScripts: {},
  releaseRepositories: [],
  graphify: false,
};

/** The catalog module of a product directory under a root. */
const catalogPath = (root, suffix) => nodePath.resolve(root, 'src/projects', suffix, `catalog-${suffix}.js`);

/**
 * Loads the catalog of one deploy id: `dd-cyberia` loads `catalog-cyberia.js`.
 * @param {string} deployId - A deploy id.
 * @param {{root?: string}} [options] - The application root; the working directory otherwise.
 * @returns {Promise<object>} The catalog, merged over {@link EMPTY_CATALOG}.
 */
const loadDeployCatalog = async (deployId, { root = '.' } = {}) => {
  const suffix = `${deployId ?? ''}`.split('dd-')[1];
  if (!suffix || !fs.existsSync(catalogPath(root, suffix))) return EMPTY_CATALOG;
  const mod = await import(pathToFileURL(catalogPath(root, suffix)).href);
  return { ...EMPTY_CATALOG, ...(mod.default ?? {}) };
};

/**
 * Loads every product catalog under an application root, the base `underpost` directory excepted.
 * @param {string} root - The application root.
 * @returns {Promise<object[]>} Each catalog with the `deployId` it loads for.
 */
const loadProductCatalogs = async (root) => {
  if (!root) throw new Error('[catalog] loadProductCatalogs needs the application root');
  const projects = nodePath.join(root, 'src/projects');
  if (!fs.existsSync(projects)) return [];
  const catalogs = [];
  for (const file of (await fs.readdir(projects)).sort()) {
    if (file === 'underpost' || !fs.existsSync(catalogPath(root, file))) continue;
    const mod = await import(pathToFileURL(catalogPath(root, file)).href);
    if (mod.default) catalogs.push({ ...EMPTY_CATALOG, ...mod.default, deployId: `dd-${file}` });
  }
  return catalogs;
};

export { EMPTY_CATALOG, loadDeployCatalog, loadProductCatalogs };
