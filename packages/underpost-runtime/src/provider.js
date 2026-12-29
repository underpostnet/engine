/**
 * The optional packages of an Underpost package: its optional peer dependencies, which a feature loads when it runs.
 * The installation gives a package first, then the global npm root of the user. Without a version in the range, the
 * feature stops before it starts, with an error that names each package and the command that installs it globally.
 * Nothing is installed here.
 * @module @underpostnet/runtime/provider
 */
import fs from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import nodePath from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { npmGlobalRoot } from './process.js';

/** The numbers of a version, or null when it is not one. */
const versionParts = (version) => {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/.exec(`${version ?? ''}`);
  return match ? match.slice(1, 4).map(Number) : null;
};

const compare = (a, b) => a.reduce((order, value, index) => order || Math.sign(value - b[index]), 0);

/**
 * Whether a version satisfies a range: `x.y.z`, `=x.y.z`, `^x.y.z`, `~x.y.z` or `>=x.y.z`. Any other range fails
 * closed.
 * @param {string} version
 * @param {string} range
 * @returns {boolean}
 */
const satisfiesRange = (version, range) => {
  const have = versionParts(version);
  const match = /^(\^|~|>=|=)?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(`${range}`.trim());
  if (!have || !match) return false;
  const want = versionParts(match[2]);
  const [operator = '='] = [match[1]];
  if (operator === '=') return compare(have, want) === 0 && `${version}` === match[2];
  if (compare(have, want) < 0) return false;
  if (operator === '>=') return true;
  if (operator === '~') return have[0] === want[0] && have[1] === want[1];
  // Caret: the first non-zero part stays.
  if (want[0] > 0) return have[0] === want[0];
  if (want[1] > 0) return have[0] === 0 && have[1] === want[1];
  return have[0] === 0 && have[1] === 0 && have[2] === want[2];
};

/** The version of a package in a `node_modules` directory, or an empty string. */
const versionIn = (modules, name) => {
  const manifest = nodePath.join(modules, name, 'package.json');
  return fs.existsSync(manifest) ? `${JSON.parse(fs.readFileSync(manifest, 'utf8')).version ?? ''}` : '';
};

/** The version Node resolves from a directory: the first `node_modules` at or above it that holds the package. */
const resolvedVersion = (directory, name) => {
  for (let at = directory; ; at = nodePath.dirname(at)) {
    const version = versionIn(nodePath.join(at, 'node_modules'), name);
    if (version || at === nodePath.dirname(at)) return version;
  }
};

/** The packages an importer takes from the global npm root: the importer directory, the package and the resolution base. */
const redirects = [];

/** Resolves the redirected packages of the importers from the global npm root; any other specifier as Node does. */
const resolveRedirected = (specifier, context, nextResolve) => {
  const redirect = redirects.find(
    ({ importer, name }) =>
      (specifier === name || specifier.startsWith(`${name}/`)) &&
      context.parentURL?.startsWith(importer) &&
      !context.parentURL.slice(importer.length).includes('node_modules/'),
  );
  if (!redirect) return nextResolve(specifier, context);
  if (context.conditions.includes('require'))
    return { url: pathToFileURL(createRequire(redirect.base).resolve(specifier)).href, shortCircuit: true };
  return nextResolve(specifier, { ...context, parentURL: redirect.base });
};

const redirectToGlobal = ({ importer, name, globalRoot }) => {
  if (redirects.some((entry) => entry.importer === importer && entry.name === name)) return;
  if (redirects.length === 0) registerHooks({ resolve: resolveRedirected });
  redirects.push({ importer, name, base: pathToFileURL(nodePath.join(nodePath.dirname(globalRoot), '_.js')).href });
};

/** The error of a feature that misses packages: each one with its range, and one command for all of them. */
const providerError = ({ feature, missing }) => {
  const named = missing.map(
    ({ name, range, installed }) => `${name} ${range} (${installed ? `installed: ${installed}` : 'not installed'})`,
  );
  const install = `npm install -g ${missing.map(({ name, range }) => `'${name}@${range}'`).join(' ')}`;
  return Object.assign(
    new Error(
      `[provider] ${feature} needs ${named.join(' and ')}. Install globally, then run the command again: ${install}`,
    ),
    { expected: true, code: 'ERR_UNDERPOST_PROVIDER', capability: { feature, packages: missing, install } },
  );
};

/**
 * The optional packages of one Underpost package.
 * @param {object} params
 * @param {string} params.root - The URL of the package directory, with its trailing slash.
 * @param {() => string} [params.globalRoot] - The global npm root.
 * @returns {{providerRange: Function, requirePackages: Function, importProvider: Function, requireProvider: Function}}
 */
const providerFactory = ({ root, globalRoot = npmGlobalRoot }) => {
  const directory = fs.realpathSync(fileURLToPath(root));
  const manifest = JSON.parse(fs.readFileSync(nodePath.join(directory, 'package.json'), 'utf8'));
  const importer = pathToFileURL(`${directory}${nodePath.sep}`).href;

  /**
   * The range the package declares for an optional package.
   * @param {string} name
   * @returns {string}
   * @throws {Error} When the manifest declares no optional peer dependency of that name.
   */
  const providerRange = (name) => {
    const range = manifest.peerDependencies?.[name];
    if (!range || manifest.peerDependenciesMeta?.[name]?.optional !== true)
      throw new Error(`[provider] ${name} is not an optional peer dependency of ${manifest.name}`);
    return range;
  };

  /**
   * Makes the packages of a feature loadable, or stops it.
   * @param {{feature: string, names: string[]}} params
   * @returns {void}
   * @throws {Error} `ERR_UNDERPOST_PROVIDER` with every package that is absent or out of its range.
   */
  const requirePackages = ({ feature, names }) => {
    const missing = [];
    for (const name of names) {
      const range = providerRange(name);
      const own = resolvedVersion(directory, name);
      if (satisfiesRange(own, range)) continue;
      const shared = globalRoot();
      const installed = shared ? versionIn(shared, name) : '';
      if (satisfiesRange(installed, range)) redirectToGlobal({ importer, name, globalRoot: shared });
      else missing.push({ name, range, installed: installed || own });
    }
    if (missing.length > 0) throw providerError({ feature, missing });
  };

  return {
    providerRange,
    requirePackages,

    /**
     * Imports a module that needs optional packages.
     * @param {object} params
     * @param {string} params.feature - What the caller does, for the error.
     * @param {string} params.name - The package.
     * @param {string[]} [params.needs] - Every package the feature loads; the package alone otherwise.
     * @param {() => Promise<object>} params.load - The import, in the module of the caller.
     * @returns {Promise<object>} The module.
     * @throws {Error} `ERR_UNDERPOST_PROVIDER` when a package is missing; any load error as it is.
     */
    async importProvider({ feature, name, needs = [name], load }) {
      requirePackages({ feature, names: needs });
      return await load();
    },

    /**
     * Loads an optional package synchronously, for a feature with a synchronous API.
     * @param {{feature: string, name: string}} params
     * @returns {object} The module.
     * @throws {Error} `ERR_UNDERPOST_PROVIDER` when the package is missing; any load error as it is.
     */
    requireProvider({ feature, name }) {
      requirePackages({ feature, names: [name] });
      return createRequire(pathToFileURL(nodePath.join(directory, 'package.json')))(name);
    },
  };
};

/** The optional packages of this package. */
const runtimeProvider = providerFactory({ root: new URL('../', import.meta.url).href });

export { providerFactory, runtimeProvider, satisfiesRange, versionParts };
