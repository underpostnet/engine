/**
 * The host services of the Builder and the contract of the application it builds. A host (the Underpost CLI)
 * installs its services with {@link installBuilderHost}; the Builder imports no host module. A standalone Builder
 * has console logs, the version of its process and no host lock; every other service refuses with its name.
 * @module @underpost/pwa-builder/host
 * @namespace BuilderHost
 */

import nodePath from 'node:path';
import { pathToFileURL } from 'node:url';

/** @returns {object} A logger that writes to the console. */
const consoleLoggerFactory = () => ({
  error: (...args) => console.error(...args),
  warn: (...args) => console.warn(...args),
  info: (...args) => console.log(...args),
  debug: () => undefined,
});

/**
 * The services a standalone Builder has: every other service needs a host.
 * @constant {object}
 * @memberof BuilderHost
 */
const STANDALONE_SERVICES = Object.freeze({
  version: process.env.npm_package_version ?? '0.0.0',
  loggerFactory: consoleLoggerFactory,
  acquireHostLock: async () => ({ release: () => undefined }),
  hostLockName: (...parts) => parts.join('-'),
});

const installed = {};

/**
 * The services of the host, read at call time: an installed service, else a standalone one, else a refusal.
 * @type {object}
 * @memberof BuilderHost
 */
const hostServices = new Proxy(installed, {
  get: (services, name) => {
    if (typeof name !== 'string' || name === 'then' || name in services) return services[name];
    if (name in STANDALONE_SERVICES) return STANDALONE_SERVICES[name];
    throw new Error(`[pwa-builder] "${name}" needs a host service: run the build through the Underpost CLI`);
  },
});

/**
 * Installs the services of a host. A getter stays a getter: the Builder reads it at call time.
 * @param {object} services
 * @returns {object} The installed services.
 * @memberof BuilderHost
 */
const installBuilderHost = (services = {}) =>
  Object.defineProperties(installed, Object.getOwnPropertyDescriptors(services));

/**
 * A logger that resolves the installed logger factory at each call.
 * @param {ImportMeta} meta
 * @returns {object}
 * @memberof BuilderHost
 */
const builderLogger = (meta) => {
  const loggers = new Map();
  const current = () => {
    const factory = hostServices.loggerFactory;
    if (!loggers.has(factory)) loggers.set(factory, factory(meta));
    return loggers.get(factory);
  };
  return new Proxy(
    {},
    {
      get:
        (_, level) =>
        (...args) =>
          current()[level]?.(...args),
    },
  );
};

/**
 * The modules of the application that the Builder conforms to, by path from the application root.
 * @constant {Object<string, string[]>}
 * @memberof BuilderHost
 */
const APPLICATION_CONTRACT = Object.freeze({
  'src/client/components/core/BuildManifest.js': Object.freeze([
    'BUILD_MANIFEST_ELEMENT_ID',
    'BUILD_MANIFEST_FILE',
    'BUILD_MANIFEST_REL',
    'BUILD_MANIFEST_SCHEMA',
    'assertBuildManifest',
  ]),
  'src/client/components/core/CommonJs.js': Object.freeze(['documentationHref', 'getCapVariableName']),
});

/**
 * The loaded application contract. {@link loadApplicationContract} fills it before a build reads it.
 * @type {object}
 * @memberof BuilderHost
 */
const appContract = new Proxy(
  {},
  {
    get: (loaded, name) => {
      if (typeof name !== 'string' || name === 'then' || name in loaded) return loaded[name];
      throw new Error(`[pwa-builder] the application contract is not loaded: "${name}" (loadApplicationContract)`);
    },
    set: (loaded, name, value) => Reflect.set(loaded, name, value),
  },
);

let loadedRoot = '';

/**
 * Loads the application contract from an application root. A second call for the same root loads nothing.
 * @param {string} [root=process.cwd()]
 * @returns {Promise<string>} The resolved root.
 * @memberof BuilderHost
 */
const loadApplicationContract = async (root = process.cwd()) => {
  const resolved = nodePath.resolve(root);
  if (loadedRoot === resolved) return resolved;
  for (const [file, names] of Object.entries(APPLICATION_CONTRACT)) {
    const module = await import(pathToFileURL(nodePath.join(resolved, file)).href);
    for (const name of names) {
      if (!(name in module)) throw new Error(`[pwa-builder] ${file} does not export "${name}"`);
      appContract[name] = module[name];
    }
  }
  loadedRoot = resolved;
  return resolved;
};

export {
  APPLICATION_CONTRACT,
  STANDALONE_SERVICES,
  appContract,
  builderLogger,
  hostServices,
  installBuilderHost,
  loadApplicationContract,
};
