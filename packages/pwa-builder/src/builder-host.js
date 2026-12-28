/**
 * The host port of the Builder and the contract of the application it builds. A host gives named capabilities with
 * {@link installBuilderHost}; each capability serves one use of the Builder, and each operation names the ones it
 * needs ({@link OPERATIONS}). The Builder imports no host module. Standalone, it has the identity, logs, locks and
 * project input of {@link STANDALONE_CAPABILITIES}; every other capability refuses with its name.
 * @module @underpostnet/pwa-builder/host
 * @namespace BuilderHost
 */

import fs from 'fs-extra';
import { createRequire } from 'node:module';
import nodePath from 'node:path';
import { pathToFileURL } from 'node:url';
import { projectDirectoryFactory } from './project.js';

/**
 * The capabilities a host can give, each with the members its contract requires.
 * @constant {Object<string, {about: string, members: string[]}>}
 * @memberof BuilderHost
 */
const CAPABILITIES = Object.freeze({
  identity: { about: 'the version a build records', members: ['version'] },
  logging: { about: 'the logger of each Builder module', members: ['loggerFactory'] },
  project: {
    about: 'the configuration of the application project',
    members: ['readConf', 'readInstances', 'loadHook', 'localAddress', 'serverConf', 'appEnv'],
  },
  locks: { about: 'one writer of a build root at a time on the host', members: ['acquire', 'lockName'] },
  archive: {
    about: 'zip archives of build trees',
    members: ['extractZipTo', 'findZipEntry', 'isZipBuffer', 'loadZip', 'zipFromLocalFiles'],
  },
  publication: {
    about: 'the atomic replacement of a published directory',
    members: ['publishDirectory', 'recoverPublication', 'recoverPublications', 'stagingDirectoryFactory'],
  },
  documentation: {
    about: 'the documentation of a client: documents, coverage reports, TypeDoc and the repository identity',
    members: [
      'DEFAULT_TYPEDOC_CONFIG_PATH',
      'DOCS_DOMAINS',
      'DOCS_VIEWS',
      'coverageReportCandidates',
      'coverageReportsFactory',
      'coverageUnavailablePage',
      'docsDocumentsFactory',
      'docsNavigationFactory',
      'docsReferencesFactory',
      'fetchPackageBin',
      'frontMatterOf',
      'repositoryIdentity',
      'resolveCoverageReportPath',
      'typedocOptionsFactory',
      'typedocPackageFactory',
    ],
  },
  tasks: {
    about: 'child processes under the resource budget of the host',
    members: [
      'MEMORY_RESERVE_ENV',
      'WARNING_EVENTS',
      'memoryRequirementFactory',
      'reserveOverrideNotice',
      'resourceHistoryFactory',
      'resourceProfileFactory',
      'runManagedProcess',
      'runMetricsFactory',
      'taskAdmissionFactory',
      'terminationReason',
    ],
  },
  release: {
    about: 'the release id, the source revision and the client build of a release bundle',
    members: ['assertReleaseId', 'clientBuildCommand', 'sourceRevision'],
  },
  transport: { about: 'the object store that carries release bundles', members: ['objectStore'] },
});

/**
 * The capabilities each operation needs, and the optional ones with the work that needs them.
 * @constant {Object<string, {requires: string[], optional: Object<string, string>}>}
 * @memberof BuilderHost
 */
const OPERATIONS = Object.freeze({
  build: {
    requires: ['identity', 'logging', 'project', 'locks'],
    optional: {
      archive: '--build-zip, --split, --merge-zip and --unzip',
      documentation: 'a client with `docs`, and TypeDoc',
      publication: 'TypeDoc and coverage sites',
      tasks: 'TypeDoc',
    },
  },
  static: { requires: ['identity', 'logging'], optional: { documentation: 'a page with documentation links' } },
  bundle: { requires: ['identity', 'logging', 'project'] },
  'bundle-push': {
    requires: ['identity', 'logging', 'project', 'locks', 'archive', 'publication', 'tasks', 'release', 'transport'],
  },
  'bundle-pull': { requires: ['identity', 'logging', 'project', 'archive', 'publication', 'release', 'transport'] },
});

const INTERRUPT_SIGNALS = Object.freeze(['SIGINT', 'SIGTERM', 'SIGHUP']);

/** @returns {object} A logger that writes to the console. */
const consoleLoggerFactory = () => ({
  error: (...args) => console.error(...args),
  warn: (...args) => console.warn(...args),
  info: (...args) => console.log(...args),
  debug: () => undefined,
});

/** The version of the application in the working directory, read once. */
let applicationVersion;

/**
 * The capabilities a standalone Builder has.
 * @constant {Object<string, object>}
 * @memberof BuilderHost
 */
const STANDALONE_CAPABILITIES = Object.freeze({
  identity: Object.freeze({
    get version() {
      applicationVersion ??= fs.readJsonSync('./package.json', { throws: false })?.version ?? '0.0.0';
      return applicationVersion;
    },
  }),
  logging: Object.freeze({ loggerFactory: consoleLoggerFactory }),
  locks: Object.freeze({
    acquire: async () => ({ release: () => undefined, attach: () => undefined }),
    lockName: (...parts) => parts.join('-'),
  }),
  project: projectDirectoryFactory(),
});

const installed = {};

/**
 * Installs capabilities of a host. Each one must give every member of its contract; a getter stays a getter.
 * @param {Object<string, object>} capabilities - Capability name → its members.
 * @returns {object} The installed capabilities.
 * @throws {Error} On an unknown capability or a missing member.
 * @memberof BuilderHost
 */
const installBuilderHost = (capabilities = {}) => {
  for (const [name, members] of Object.entries(capabilities)) {
    const contract = CAPABILITIES[name];
    if (!contract) throw new Error(`[pwa-builder] unknown capability "${name}": one of ${Object.keys(CAPABILITIES)}`);
    const missing = contract.members.filter((member) => !(member in members));
    if (missing.length) throw new Error(`[pwa-builder] the "${name}" capability lacks ${missing.join(', ')}`);
    installed[name] = members;
  }
  return installed;
};

/**
 * One capability: the installed one, else the standalone one.
 * @param {string} name
 * @returns {object}
 * @throws {Error} When neither exists.
 * @memberof BuilderHost
 */
const hostCapability = (name) => {
  const capability = installed[name] ?? STANDALONE_CAPABILITIES[name];
  if (capability) return capability;
  const contract = CAPABILITIES[name];
  if (!contract) throw new Error(`[pwa-builder] unknown capability "${name}"`);
  throw Object.assign(
    new Error(
      `[pwa-builder] this needs the "${name}" capability (${contract.about}): a host gives it, ` +
        `for example the Underpost CLI through \`underpost pwa\``,
    ),
    { capability: name },
  );
};

/**
 * Whether a capability is available, installed or standalone.
 * @param {string} name
 * @returns {boolean}
 * @memberof BuilderHost
 */
const hasCapability = (name) => Boolean(installed[name] ?? STANDALONE_CAPABILITIES[name]);

/**
 * Refuses an operation that lacks a capability it requires, or an optional one its options select.
 * @param {string} operation - A key of {@link OPERATIONS}.
 * @param {string[]} [selected] - The optional capabilities the options of this run need.
 * @throws {Error} Naming every missing capability.
 * @memberof BuilderHost
 */
const assertOperation = (operation, selected = []) => {
  const { requires, optional } = OPERATIONS[operation] ?? {};
  if (!requires) throw new Error(`[pwa-builder] unknown operation "${operation}"`);
  const missing = [...requires, ...selected].filter((name) => !hasCapability(name));
  if (missing.length === 0) return;
  throw Object.assign(
    new Error(
      `[pwa-builder] ${operation} needs ${missing
        .map((name) => `"${name}" (${optional?.[name] ?? CAPABILITIES[name].about})`)
        .join(', ')}: a host gives it, for example the Underpost CLI through \`underpost pwa ${operation.replace('-', ' ')}\``,
    ),
    { capabilities: missing },
  );
};

/**
 * A logger that resolves the logging capability at each call.
 * @param {ImportMeta} meta
 * @returns {object}
 * @memberof BuilderHost
 */
const builderLogger = (meta) => {
  const loggers = new Map();
  const current = () => {
    const factory = hostCapability('logging').loggerFactory;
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
 * The build manifest schemas this Builder writes.
 * @constant {number[]}
 * @memberof BuilderHost
 */
const BUILD_MANIFEST_SCHEMAS = Object.freeze([1]);

/**
 * The modules of the application that the Builder conforms to, with the names each must export: a path from the
 * application root, or a package subpath the application installs (its route contract).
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
  '@underpostnet/runtime/routes': Object.freeze([
    'API_BASE_PATH',
    'apiPathOf',
    'instanceOriginsFactory',
    'publicClientIdFactory',
    'statusPageBuildSegment',
    'statusPageRoutesFactory',
    'viewShipsBundle',
  ]),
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
 * @throws {Error} On a missing export, or a build manifest schema this Builder does not write.
 * @memberof BuilderHost
 */
const loadApplicationContract = async (root = process.cwd()) => {
  const resolved = nodePath.resolve(root);
  if (loadedRoot === resolved) return resolved;
  const modules = {};
  const require = createRequire(nodePath.join(resolved, 'package.json'));
  for (const [file, names] of Object.entries(APPLICATION_CONTRACT)) {
    let path = nodePath.join(resolved, file);
    if (!file.startsWith('src/'))
      try {
        path = require.resolve(file);
      } catch {
        path = '';
      }
    if (!path || !fs.existsSync(path)) throw new Error(`[pwa-builder] the application at ${resolved} has no ${file}`);
    const module = await import(pathToFileURL(path).href);
    for (const name of names) {
      if (!(name in module)) throw new Error(`[pwa-builder] ${file} does not export "${name}"`);
      modules[name] = module[name];
    }
  }
  if (!BUILD_MANIFEST_SCHEMAS.includes(modules.BUILD_MANIFEST_SCHEMA))
    throw new Error(
      `[pwa-builder] the application reads build manifest schema ${modules.BUILD_MANIFEST_SCHEMA}; ` +
        `this Builder writes ${BUILD_MANIFEST_SCHEMAS.join(', ')}`,
    );
  Object.assign(appContract, modules);
  loadedRoot = resolved;
  return resolved;
};

export {
  APPLICATION_CONTRACT,
  BUILD_MANIFEST_SCHEMAS,
  CAPABILITIES,
  INTERRUPT_SIGNALS,
  OPERATIONS,
  STANDALONE_CAPABILITIES,
  appContract,
  assertOperation,
  builderLogger,
  hasCapability,
  hostCapability,
  installBuilderHost,
  loadApplicationContract,
};
