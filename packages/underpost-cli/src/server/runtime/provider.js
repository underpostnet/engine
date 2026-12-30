/**
 * The optional providers of Core: the optional peer dependencies a feature loads only when it runs. A module of Core
 * imports with no provider installed; a feature without its provider stops with a capability error that names the
 * feature, the package, the range Core declares and the install command. It never installs anything.
 * @module packages/underpost-cli/src/server/runtime/provider.js
 * @namespace Provider
 */

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const manifest = require('../../../package.json');

/**
 * The range Core declares for an optional provider.
 * @param {string} name - The package name.
 * @returns {string}
 * @throws {Error} When Core declares no optional peer dependency of that name.
 * @memberof Provider
 */
const providerRange = (name) => {
  const range = manifest.peerDependencies?.[name];
  if (!range || manifest.peerDependenciesMeta?.[name]?.optional !== true)
    throw new Error(`[provider] ${name} is not an optional peer dependency of ${manifest.name}`);
  return range;
};

/**
 * The capability error of a feature whose provider is absent.
 * @param {{feature: string, name: string}} params
 * @returns {Error} An expected error with `capability` details.
 * @memberof Provider
 */
const capabilityError = ({ feature, name }) => {
  const range = providerRange(name);
  return Object.assign(new Error(`[provider] ${feature} needs ${name} ${range}: npm install ${name}@'${range}'`), {
    expected: true,
    code: 'ERR_UNDERPOST_PROVIDER',
    capability: { feature, package: name, range },
  });
};

/** Whether a load error is the absence of the provider itself, not of a module it imports. */
const isAbsent = (error, name) =>
  ['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'].includes(error?.code) &&
  (`${error.message}`.includes(`'${name}'`) || `${error.message}`.includes(`'${name}/`));

/**
 * Imports a module that needs an optional provider.
 * @param {object} params
 * @param {string} params.feature - What the caller does, for the error.
 * @param {string} params.name - The provider package.
 * @param {() => Promise<object>} [params.load] - The import; the provider package itself otherwise.
 * @returns {Promise<object>} The module.
 * @throws {Error} A capability error when the provider is absent; any other load error as it is.
 * @memberof Provider
 */
const importProvider = async ({ feature, name, load = () => import(name) }) => {
  providerRange(name);
  try {
    return await load();
  } catch (error) {
    if (isAbsent(error, name)) throw capabilityError({ feature, name });
    throw error;
  }
};

/**
 * Loads an optional provider synchronously, for a feature with a synchronous API.
 * @param {{feature: string, name: string, load?: () => object}} params
 * @returns {object} The provider module.
 * @throws {Error} A capability error when the provider is absent.
 * @memberof Provider
 */
const requireProvider = ({ feature, name, load = () => require(name) }) => {
  providerRange(name);
  try {
    return load();
  } catch (error) {
    if (isAbsent(error, name)) throw capabilityError({ feature, name });
    throw error;
  }
};

export { capabilityError, importProvider, providerRange, requireProvider };
