/**
 * Product catalogs by convention: `src/projects/<suffix>/catalog-<suffix>.js` under an application root, loaded
 * lazily by deploy id. A deploy id without a catalog resolves to the catalog of a platform runtime: the one whose
 * `deployList` file names it, else the Express runtime. A product catalog of a platform runtime adds its computed
 * imports and its image target to the ones of that runtime.
 * @module @underpostnet/runtime/catalog
 */

import fs from 'fs-extra';
import nodePath from 'node:path';
import { pathToFileURL } from 'node:url';
import { redactSensitiveText } from './logging.js';

/**
 * Empty product catalog returned for deploy ids without a dedicated module.
 *
 * The `package*` fields are the deploy's package manifest contract, read by
 * {@link module:packages/underpost-cli/src/server/build/package.js}: a deploy id with no catalog gets the engine
 * manifest under its own identity, and one with a catalog adds exactly what it declares here.
 * The dependency plan fields (schema 1) describe a product target: its runtime, the modules its image starts
 * (`entryPoints`), the packages it loads by computed import (`dynamicImports`), its system tools, its build targets
 * and its Node line. `runtimes` maps each runtime id the product owns to its module in the product directory;
 * `computedImports` names each module with a computed `import()` whose targets the plan resolves, and why;
 * `artifacts` holds the pinned downloads of its image build, written to `artifacts.json` of the build context.
 * `capabilities` holds what Core reads from a product as data: see {@link CATALOG_CAPABILITIES}.
 */
const EMPTY_CATALOG = {
  schemaVersion: 1,
  displayName: '',
  runtime: '',
  entryPoints: [],
  dynamicImports: [],
  systemTools: [],
  artifacts: {},
  buildTargets: [],
  nodeVersion: '',
  runtimes: {},
  computedImports: {},
  runtimeFiles: [],
  sourcePaths: [],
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
  image: {},
  deployList: '',
  jobs: {},
  capabilities: {},
};

/**
 * The capabilities a product catalog may declare. Each one is data that Core reads; a catalog declares no other.
 * @constant {Object<string, string>}
 */
const CATALOG_CAPABILITIES = Object.freeze({
  ipfs: 'The IPFS node a deploy of the product needs in its cluster: `{ replicas }`.',
  datastores: 'The datastores a deploy of the product needs in its cluster besides MongoDB and Valkey: `[name]`.',
  images: 'The image of one instance in one environment: `[{ instance, environment, name }]`.',
  release: 'The product files a version bump rewrites: `{ versionFiles: [{ file, patterns, optional? }] }`.',
  database: 'The environment keys that name the databases a data release of the product writes: `{ keys }`.',
  environment:
    'The application keys of the product its workload environment carries, besides the platform ones, and the exact ' +
    'keys each instance runtime reads: `{ keys, instances?: { [runtime]: keys } }`.',
  hooks: 'The module of the product directory that gives each hook: `{ [hook]: file }`. See {@link PRODUCT_HOOKS}.',
  build:
    'The image of the workload, by strategy. `framework-default` and `project-hook` build a staged image on the ' +
    'control host: `{ strategy, image, dockerfile, sources, endpoints? }`, with the release repositories the context ' +
    'carries beside the workload source, and the public endpoints its dependency reads may reach ' +
    '(`[{ host, category }]`, see DEPENDENCY_CATEGORIES). `client: "image"`: the Dockerfile builds the client, so a ' +
    'production pod builds and restores no client bundle. `routes: "image"`: the image holds the content of every ' +
    'route and serves it itself; the context carries the repositories the server configuration names, and the pod ' +
    'starts the image entry with no engine. `resources: { [component]: { memory?, cpus?, disk?, ' +
    'timeoutMinutes? } }` sizes the build of each image of a release over BUILD_RESOURCES. `prebuilt` runs an image ' +
    'by digest: ' +
    '`{ strategy, image, digest }`. A catalog that declares none takes the `framework-default` build of the platform.',
  rollout:
    'The rollout profile of the workload: `{ baselineReplicas, replicas?, timeoutResponse?, cronJobs? }`. ' +
    '`baselineReplicas` is the pod count of a first deployment, `replicas` the pod count of ' +
    'every rollout, `timeoutResponse` the response timeout of each route, `cronJobs: "none"` a rollout that sets up ' +
    'no cron job. A production pod runs the image of `build` by digest.',
  cdWorkflow:
    'The CD workflow the product owns in place of the generic one: its path, `.github/workflows/<conf>.cd.yml`.',
  releaseGroup:
    'The release group a private release of the workload runs: `{ components }`, the step components it carries ' +
    'beside the images of the release, e.g. `data` and `content`. `deploy/target.sh <deploy-id> release-group` ' +
    'runs it. A deploy without one runs no private release.',
  commands:
    'The operation of the platform catalog each command of the product CLI is: ' +
    '`{ "<command words>[ --<option>[ <value>]]": "<operation id>" }`. See {@link commandOperation}.',
  hostOperations:
    'The commands of the product CLI a private release runs on its control node, in an isolated execution context: ' +
    '`{ [name]: { command, component, values?, presence? } }`. `command` is the command line after the CLI name, a ' +
    '`product.local` one; `component` the release component whose stage needs it; `values` the environment keys it ' +
    'reads; `presence` the secret keys it only checks for, given without their value.',
});

/**
 * The build strategies of a workload image. `framework-default`: the staged build of the platform runtime.
 * `project-hook`: the staged build of the Dockerfile the product owns. `prebuilt`: an image the product releases,
 * named by digest.
 * @constant {Readonly<string[]>}
 */
const BUILD_STRATEGIES = Object.freeze(['framework-default', 'project-hook', 'prebuilt']);

/**
 * The resources of one image build that the catalog does not size: the memory limit of its container, its CPUs, the
 * free storage the build node needs, and its longest run. `memory` and `disk` are whole MiB (`m`) or GiB (`g`).
 * @constant
 */
const BUILD_RESOURCES = Object.freeze({ memory: '4g', cpus: 2, disk: '10g', timeoutMinutes: 90 });

const BUILD_SIZE = /^[1-9]\d*[mg]$/;
const BUILD_COMPONENT = /^[a-z][a-z0-9-]*$/;

/** The problems of the `build.resources` of a catalog. */
const buildResourceProblems = (resources) => {
  if (!isRecord(resources)) return ['build.resources is not an object'];
  const problems = [];
  for (const [component, declared] of Object.entries(resources)) {
    const at = `build.resources.${component}`;
    if (!BUILD_COMPONENT.test(component)) problems.push(`${at} is not a component name`);
    if (!isRecord(declared)) {
      problems.push(`${at} is not an object`);
      continue;
    }
    for (const key of Object.keys(declared).filter((name) => !Object.hasOwn(BUILD_RESOURCES, name)))
      problems.push(`${at}.${key} is not one of ${Object.keys(BUILD_RESOURCES).join(', ')}`);
    for (const key of ['memory', 'disk'])
      if (declared[key] !== undefined && !BUILD_SIZE.test(`${declared[key]}`))
        problems.push(`${at}.${key} is not a size such as 512m or 5g`);
    if (declared.cpus !== undefined && !(Number.isFinite(declared.cpus) && declared.cpus > 0))
      problems.push(`${at}.cpus is not a positive number`);
    if (
      declared.timeoutMinutes !== undefined &&
      !(Number.isInteger(declared.timeoutMinutes) && declared.timeoutMinutes > 0)
    )
      problems.push(`${at}.timeoutMinutes is not a positive integer`);
  }
  return problems;
};

/**
 * The resources one image build runs with: what the catalog declares for it over {@link BUILD_RESOURCES}.
 * @param {object} [declared] - One entry of `build.resources`.
 * @returns {{memoryBytes: number, cpus: number, diskBytes: number, timeoutMs: number}}
 */
const buildResourcesOf = (declared = {}) => {
  const { memory, cpus, disk, timeoutMinutes } = { ...BUILD_RESOURCES, ...declared };
  const bytes = (size) => Number(size.slice(0, -1)) * 1024 ** (size.endsWith('g') ? 3 : 2);
  return { memoryBytes: bytes(memory), cpus, diskBytes: bytes(disk), timeoutMs: timeoutMinutes * 60 * 1000 };
};

/** The categories of a public endpoint the dependency reads of a staged build may reach. */
const DEPENDENCY_CATEGORIES = Object.freeze([
  'oci-registry',
  'npm-registry',
  'go-proxy',
  'go-checksum',
  'rpm-repository',
  'tool-archive',
]);

const ENDPOINT_HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** The keys of a rollout profile. */
const ROLLOUT_KEYS = Object.freeze(['baselineReplicas', 'replicas', 'timeoutResponse', 'cronJobs']);

/** The datastores a catalog can ask the cluster bootstrap for. */
const CLUSTER_DATASTORES = Object.freeze(['mariadb']);

/**
 * The hooks Core calls on a product, each with the export it reads from the module the catalog names.
 * @constant {Object<string, {export: string, type: string, about: string}>}
 */
const PRODUCT_HOOKS = Object.freeze({
  composeStacks: {
    export: 'composeStacks',
    type: 'object',
    about: 'The Docker Compose stacks by compose id: `{ [id]: ({ deployId, env, nginx }) => stack }`.',
  },
  instanceEnv: {
    export: 'buildInstanceEnv',
    type: 'function',
    about: 'The env of one custom instance: `({ deployId, instance, environment, env }) => env`.',
  },
  ssrData: {
    export: 'ssrData',
    type: 'function',
    about: 'The build-time data of the SSR components of a client: `(params) => ({ data, files })`.',
  },
});

const ENVIRONMENTS = ['development', 'test', 'production'];
const IMAGE_NAME = /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/;
const IMAGE_DIGEST = /^sha256:[0-9a-f]{64}$/;
const ROUTE_TIMEOUT = /^\d+(ms|s|m|h)$/;
const DATABASE_KEY = /^DB_NAME_[A-Z0-9_]+$/;
const ENVIRONMENT_KEY = /^[A-Z][A-Z0-9_]*$/;
const INSTANCE_RUNTIME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const HOST_COMMAND_WORD = /^[a-z0-9-][a-z0-9:._-]*$/;
const isRecord = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

/** A declaration of the `commands` capability: command words, then the options that qualify it. */
const COMMAND_DECLARATION = /^[a-z][a-z0-9:-]*( [a-z][a-z0-9:-]*)*( --[a-z][a-z0-9-]*( [a-z0-9][a-z0-9-]*)?)*$/;

/** An operation id of the platform catalog. */
const OPERATION_ID = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+)+$/;

/** The `camelCase` key of a parsed `--kebab-case` option. */
const optionKey = (flag) => flag.replace(/-([a-z0-9])/g, (_, letter) => letter.toUpperCase());

/**
 * The operation one product command is: the declaration whose words begin the command and whose options the command
 * holds. More words win, then more options, then the first declaration. An option with a value holds only that value.
 * @param {Object<string, string>} commands - The `commands` capability of a catalog.
 * @param {string[]} words - The command words, then any argument.
 * @param {object} [options] - The parsed options, by `camelCase` key.
 * @returns {string} The operation id; '' when no declaration matches.
 */
const commandOperation = (commands = {}, words = [], options = {}) => {
  let best = null;
  for (const [declaration, operation] of Object.entries(commands)) {
    const [path, ...qualifiers] = declaration.split(/ (?=--)/);
    const prefix = path.split(' ');
    if (prefix.some((word, index) => words[index] !== word)) continue;
    const holds = qualifiers.every((qualifier) => {
      const [flag, value] = qualifier.slice(2).split(' ');
      const held = options[optionKey(flag)];
      return value === undefined ? held !== undefined && held !== false : `${held}` === value;
    });
    if (!holds) continue;
    const rank = prefix.length * 100 + qualifiers.length;
    if (!best || rank > best.rank) best = { operation, rank };
  }
  return best?.operation ?? '';
};
/**
 * The options of a command line, by `camelCase` key: the next word is the value of an option that takes one.
 * @param {string[]} tokens
 * @returns {object}
 */
const commandLineOptions = (tokens = []) => {
  const options = {};
  tokens.forEach((token, index) => {
    if (!token.startsWith('--')) return;
    const [flag, value] = token.slice(2).split('=');
    const next = tokens[index + 1];
    options[optionKey(flag)] = value ?? (next && !next.startsWith('--') ? next : true);
  });
  return options;
};

/**
 * The command and the operation of one product command line: the words before the first option, then its options.
 * @param {Object<string, string>} commands - The `commands` capability of a catalog.
 * @param {string[]} argv - The command line after the CLI name.
 * @returns {{command: string[], operation: string}} The longest declared command path the line begins with, and its
 *   operation id; '' when no declaration matches.
 */
const commandLineOperation = (commands = {}, argv = []) => {
  const end = argv.findIndex((token) => token.startsWith('-'));
  const words = end < 0 ? [...argv] : argv.slice(0, end);
  const command = Object.keys(commands)
    .map((declaration) => declaration.split(/ (?=--)/)[0].split(' '))
    .filter((path) => path.every((word, index) => words[index] === word))
    .reduce((longest, path) => (path.length > longest.length ? path : longest), []);
  return { command, operation: commandOperation(commands, words, commandLineOptions(argv)) };
};
const isRelativeFile = (file) =>
  typeof file === 'string' &&
  file !== '' &&
  !nodePath.isAbsolute(file) &&
  nodePath.posix.normalize(file) === file &&
  !file.split('/').includes('..');
const duplicatesOf = (values) => [...new Set(values.filter((value, index) => values.indexOf(value) !== index))];

/**
 * The problems of the capabilities of a catalog: an unknown capability, or a value of the wrong shape.
 * @param {object} capabilities
 * @returns {string[]} Empty when every capability is valid.
 */
const catalogCapabilityProblems = (capabilities = {}) => {
  if (!isRecord(capabilities)) return ['capabilities is not an object'];
  const problems = Object.keys(capabilities)
    .filter((name) => !Object.hasOwn(CATALOG_CAPABILITIES, name))
    .map((name) => `unknown capability ${name}`);
  const { ipfs, datastores, images, release, database, environment, hooks, build, cdWorkflow, rollout } = capabilities;
  if (datastores !== undefined) {
    if (!Array.isArray(datastores) || datastores.some((name) => !CLUSTER_DATASTORES.includes(name)))
      problems.push(`datastores is not a list of ${CLUSTER_DATASTORES.join(', ')}`);
    else for (const name of duplicatesOf(datastores)) problems.push(`datastores declares ${name} twice`);
  }
  if (build !== undefined) {
    if (!BUILD_STRATEGIES.includes(build?.strategy))
      problems.push(`build.strategy is not one of ${BUILD_STRATEGIES.join(', ')}`);
    if (!IMAGE_NAME.test(`${build?.image ?? ''}`)) problems.push('build.image is not an image name');
    if (build?.strategy === 'prebuilt') {
      if (!IMAGE_DIGEST.test(`${build.digest ?? ''}`)) problems.push('build.digest is not sha256:<64 hex>');
    } else {
      if (!isRelativeFile(build?.dockerfile)) problems.push('build.dockerfile is not a relative path');
      if (!Array.isArray(build?.sources) || build.sources.some((name) => !INSTANCE_RUNTIME.test(`${name}`)))
        problems.push('build.sources is not a list of repository names');
      if (build?.client !== undefined && build.client !== 'image') problems.push('build.client is not "image"');
      if (build?.routes !== undefined && build.routes !== 'image') problems.push('build.routes is not "image"');
      if (build?.resources !== undefined) problems.push(...buildResourceProblems(build.resources));
      if (
        build?.endpoints !== undefined &&
        (!Array.isArray(build.endpoints) ||
          build.endpoints.some(
            (endpoint) =>
              !ENDPOINT_HOST.test(`${endpoint?.host}`) || !DEPENDENCY_CATEGORIES.includes(endpoint?.category),
          ))
      )
        problems.push(
          `build.endpoints is not a list of { host, category } with a category of ${DEPENDENCY_CATEGORIES.join(', ')}`,
        );
    }
  }
  if (rollout !== undefined) {
    const isCount = (value) => Number.isInteger(value) && value > 0;
    for (const key of Object.keys(isRecord(rollout) ? rollout : {}).filter((name) => !ROLLOUT_KEYS.includes(name)))
      problems.push(`rollout.${key} is not a key of the rollout profile`);
    if (!isCount(rollout?.baselineReplicas)) problems.push('rollout.baselineReplicas is not a positive integer');
    if (rollout?.replicas !== undefined && !isCount(rollout.replicas))
      problems.push('rollout.replicas is not a positive integer');
    if (rollout?.timeoutResponse !== undefined && !ROUTE_TIMEOUT.test(`${rollout.timeoutResponse}`))
      problems.push('rollout.timeoutResponse is not a duration such as 10000ms');
    if (rollout?.cronJobs !== undefined && rollout.cronJobs !== 'none') problems.push('rollout.cronJobs is not "none"');
  }
  if (cdWorkflow !== undefined && !/^\.github\/workflows\/[a-z0-9-]+\.cd\.yml$/.test(`${cdWorkflow}`))
    problems.push('cdWorkflow is not a path .github/workflows/<conf>.cd.yml');
  if (ipfs !== undefined && !(Number.isInteger(ipfs?.replicas) && ipfs.replicas > 0))
    problems.push('ipfs.replicas is not a positive integer');
  if (images !== undefined) {
    if (!Array.isArray(images)) problems.push('images is not a list');
    else {
      images.forEach(({ instance, environment, name } = {}, index) => {
        if (typeof instance !== 'string' || !instance) problems.push(`images[${index}].instance is empty`);
        if (!ENVIRONMENTS.includes(environment))
          problems.push(`images[${index}].environment is not one of ${ENVIRONMENTS}`);
        if (!IMAGE_NAME.test(`${name ?? ''}`)) problems.push(`images[${index}].name is not an image name`);
      });
      for (const key of duplicatesOf(images.map(({ instance, environment } = {}) => `${instance} ${environment}`)))
        problems.push(`images declares ${key} twice`);
    }
  }
  if (release !== undefined) {
    const versionFiles = release?.versionFiles;
    if (!Array.isArray(versionFiles)) problems.push('release.versionFiles is not a list');
    else {
      versionFiles.forEach(({ file, patterns, optional } = {}, index) => {
        if (!isRelativeFile(file)) problems.push(`release.versionFiles[${index}].file is not a relative path`);
        if (optional !== undefined && typeof optional !== 'boolean')
          problems.push(`release.versionFiles[${index}].optional is not a boolean`);
        if (!Array.isArray(patterns) || !patterns.length || patterns.some((kind) => typeof kind !== 'string' || !kind))
          problems.push(`release.versionFiles[${index}].patterns is not a list of pattern names`);
      });
      for (const file of duplicatesOf(versionFiles.map(({ file } = {}) => file)))
        problems.push(`release.versionFiles declares ${file} twice`);
    }
  }
  if (database !== undefined) {
    const keys = database?.keys;
    if (!Array.isArray(keys) || !keys.length) problems.push('database.keys is not a list');
    else {
      for (const key of keys)
        if (!DATABASE_KEY.test(`${key}`)) problems.push(`database.keys ${key} is not a DB_NAME_ key`);
      for (const key of duplicatesOf(keys)) problems.push(`database.keys declares ${key} twice`);
    }
  }
  const keyListProblems = (keys, label) => {
    if (!Array.isArray(keys) || !keys.length) return [`${label} is not a list`];
    return [
      ...keys
        .filter((key) => !ENVIRONMENT_KEY.test(`${key}`))
        .map((key) => `${label} ${key} is not an environment key`),
      ...duplicatesOf(keys).map((key) => `${label} declares ${key} twice`),
    ];
  };
  if (environment !== undefined) {
    problems.push(...keyListProblems(environment?.keys, 'environment.keys'));
    const instances = environment?.instances;
    if (instances !== undefined && !isRecord(instances)) problems.push('environment.instances is not an object');
    else
      for (const [runtime, keys] of Object.entries(instances ?? {})) {
        if (!INSTANCE_RUNTIME.test(runtime)) problems.push(`environment.instances ${runtime} is not a runtime name`);
        problems.push(...keyListProblems(keys, `environment.instances.${runtime}`));
      }
  }
  if (capabilities.hostOperations !== undefined) {
    if (!isRecord(capabilities.hostOperations)) problems.push('hostOperations is not an object');
    else
      for (const [name, declared] of Object.entries(capabilities.hostOperations)) {
        const at = `hostOperations.${name}`;
        const { command, component, values, presence } = isRecord(declared) ? declared : {};
        if (!INSTANCE_RUNTIME.test(name)) problems.push(`${at} is not an operation name`);
        if (!INSTANCE_RUNTIME.test(`${component}`)) problems.push(`${at}.component is not a component name`);
        if (!Array.isArray(command) || !command.length || command.some((word) => !HOST_COMMAND_WORD.test(`${word}`)))
          problems.push(`${at}.command is not a list of command words`);
        else if (commandLineOperation(capabilities.commands, command).operation !== 'product.local')
          problems.push(`${at}.command is no product.local command of the catalog`);
        for (const [list, keys] of Object.entries({ values, presence }))
          if (keys !== undefined) problems.push(...keyListProblems(keys, `${at}.${list}`));
      }
  }
  if (capabilities.commands !== undefined) {
    if (!isRecord(capabilities.commands)) problems.push('commands is not an object');
    else
      for (const [declaration, operation] of Object.entries(capabilities.commands)) {
        if (!COMMAND_DECLARATION.test(declaration)) problems.push(`commands "${declaration}" is not a command`);
        if (!OPERATION_ID.test(`${operation}`)) problems.push(`commands "${declaration}" names no operation id`);
      }
  }
  const { releaseGroup } = capabilities;
  if (releaseGroup !== undefined) {
    const components = releaseGroup?.components;
    if (!Array.isArray(components) || components.some((name) => !INSTANCE_RUNTIME.test(`${name}`)))
      problems.push('releaseGroup.components is not a list of component names');
    else for (const name of duplicatesOf(components)) problems.push(`releaseGroup.components declares ${name} twice`);
  }
  if (hooks !== undefined) {
    if (!isRecord(hooks)) problems.push('hooks is not an object');
    else
      for (const [hook, file] of Object.entries(hooks)) {
        if (!Object.hasOwn(PRODUCT_HOOKS, hook)) problems.push(`unknown hook ${hook}`);
        if (!isRelativeFile(file) || !file.endsWith('.js')) problems.push(`hooks.${hook} is not a relative .js file`);
      }
  }
  return problems;
};

/** The version of the catalog format this runtime reads. */
const CATALOG_SCHEMA_VERSION = 1;

/**
 * The problems of the declaration of a product catalog: its format version, its display name, a credential in any
 * value, and its capabilities.
 * @param {object} product - The default export of a product catalog.
 * @returns {string[]} Empty when the declaration is valid.
 */
const catalogDeclarationProblems = (product = {}) => {
  const problems = [];
  if (product.schemaVersion !== CATALOG_SCHEMA_VERSION)
    problems.push(`schemaVersion is ${product.schemaVersion ?? 'missing'}, not ${CATALOG_SCHEMA_VERSION}`);
  if (typeof product.displayName !== 'string' || !product.displayName.trim()) problems.push('displayName is empty');
  const text = JSON.stringify(product) ?? '';
  if (redactSensitiveText(text) !== text) problems.push('a value holds a credential');
  return [...problems, ...catalogCapabilityProblems(product.capabilities)];
};

/** A product catalog with its declaration checked: an invalid one stops its loader. */
const checkedProduct = (product, label) => {
  const problems = catalogDeclarationProblems(product);
  if (problems.length)
    throw Object.assign(new Error(`[catalog] ${label}: ${problems.join('; ')}`), { code: 'ERR_UNDERPOST_CATALOG' });
  return product;
};

/**
 * The runtimes the platform owns, relative to the application root: the catalog of each one, and the module of each one
 * the launcher starts. A product catalog registers its own runtimes in `runtimes`.
 * @constant {Readonly<Object<string, {catalog: string, module?: string}>>}
 */
const PLATFORM_RUNTIMES = Object.freeze({
  express: Object.freeze({
    catalog: 'src/runtime/express/catalog-express.js',
    module: 'src/runtime/express/express.js',
  }),
  'core-job': Object.freeze({ catalog: 'src/runtime/core-job/catalog-core-job.js' }),
});

const platformRuntimeCatalog = async (runtime, root) => {
  const declared = PLATFORM_RUNTIMES[runtime]?.catalog;
  const path = declared && nodePath.resolve(root, declared);
  return path && fs.existsSync(path) ? ((await import(pathToFileURL(path).href)).default ?? {}) : {};
};

/** The deploy ids a private list file names, separated by commas or white space. */
const listedDeployIds = (root, file) => {
  const path = nodePath.resolve(root, file);
  return fs.existsSync(path)
    ? fs
        .readFileSync(path, 'utf8')
        .split(/[\s,]+/)
        .filter(Boolean)
    : [];
};

/**
 * The platform runtime of a deploy with no product catalog: the runtime whose `deployList` file names the deploy id,
 * else `express`.
 * @param {string} deployId
 * @param {string} root - The application root.
 * @returns {Promise<string>}
 */
const platformRuntimeOf = async (deployId, root) => {
  for (const runtime of Object.keys(PLATFORM_RUNTIMES)) {
    const { deployList } = await platformRuntimeCatalog(runtime, root);
    if (deployList && listedDeployIds(root, deployList).includes(deployId)) return runtime;
  }
  return 'express';
};

/** The capabilities every deploy has unless its catalog declares its own: the image build and the rollout profile. */
const frameworkCapabilities = async (root) => {
  const { build, rollout } = (await platformRuntimeCatalog('express', root)).capabilities ?? {};
  return { ...(build ? { build } : {}), ...(rollout ? { rollout } : {}) };
};

const catalogPath = (root, suffix) => nodePath.resolve(root, 'src/projects', suffix, `catalog-${suffix}.js`);

const loadDeployCatalog = async (deployId, { root = '.' } = {}) => {
  const suffix = `${deployId ?? ''}`.split('dd-')[1];
  if (!suffix || !fs.existsSync(catalogPath(root, suffix))) {
    const runtime = await platformRuntimeCatalog(await platformRuntimeOf(deployId, root), root);
    return {
      ...EMPTY_CATALOG,
      ...runtime,
      capabilities: { ...(await frameworkCapabilities(root)), ...runtime.capabilities },
    };
  }
  const { default: declared } = await import(pathToFileURL(catalogPath(root, suffix)).href);
  const product = declared ? checkedProduct(declared, deployId) : {};
  // A product catalog that names no runtime runs the platform runtime.
  const platform = await platformRuntimeCatalog(product.runtime || 'express', root);
  return {
    ...EMPTY_CATALOG,
    ...(product.runtime ? {} : platform),
    ...product,
    computedImports: { ...platform.computedImports, ...product.computedImports },
    image: { ...platform.image, ...product.image },
    // The pinned downloads of the platform runtime, each of which the product does not pin itself.
    artifacts: {
      ...platform.artifacts,
      ...product.artifacts,
      files: { ...platform.artifacts?.files, ...product.artifacts?.files },
    },
    // A product capability replaces the capability of that name of the platform runtime it runs.
    capabilities: {
      ...(await frameworkCapabilities(root)),
      ...(product.runtime ? {} : platform.capabilities),
      ...product.capabilities,
    },
  };
};

/**
 * One hook of the product of a deploy: the export {@link PRODUCT_HOOKS} names, from the module its catalog declares
 * under `capabilities.hooks`. The module is a file of the product directory, by name and by real path.
 * @param {string} deployId - The deploy id of the product.
 * @param {string} hook - A key of {@link PRODUCT_HOOKS}.
 * @param {{root?: string}} [options] - The application root.
 * @returns {Promise<*>} The hook, or null when the catalog declares none.
 * @throws {Error} When the hook is unknown, or its module or export breaks the contract.
 */
const loadProductHook = async (deployId, hook, { root = '.' } = {}) => {
  if (!Object.hasOwn(PRODUCT_HOOKS, hook)) throw new Error(`[catalog] unknown product hook ${hook}`);
  const contract = PRODUCT_HOOKS[hook];
  const file = (await loadDeployCatalog(deployId, { root })).capabilities?.hooks?.[hook];
  if (!file) return null;
  const fail = (problem) =>
    Object.assign(new Error(`[catalog] ${deployId} hook ${hook}: ${file} ${problem}`), { code: 'ERR_UNDERPOST_HOOK' });
  const directory = nodePath.dirname(catalogPath(root, `${deployId}`.split('dd-')[1]));
  const modulePath = nodePath.join(directory, file);
  if (!fs.existsSync(modulePath)) throw fail('is missing');
  if (fs.lstatSync(modulePath).isSymbolicLink()) throw fail('is a symbolic link');
  const realDirectory = fs.realpathSync(directory);
  if (nodePath.relative(realDirectory, fs.realpathSync(modulePath)).startsWith('..'))
    throw fail('is outside the product directory');
  const value = (await import(pathToFileURL(modulePath).href))[contract.export];
  if (typeof value !== contract.type || value === null)
    throw fail(`does not export ${contract.export} as ${contract.type}`);
  return value;
};

const loadProductCatalogs = async (root) => {
  if (!root) throw new Error('[catalog] loadProductCatalogs needs the application root');
  const projects = nodePath.join(root, 'src/projects');
  if (!fs.existsSync(projects)) return [];
  const catalogs = [];
  for (const file of (await fs.readdir(projects)).sort()) {
    if (file === 'underpost' || !fs.existsSync(catalogPath(root, file))) continue;
    const mod = await import(pathToFileURL(catalogPath(root, file)).href);
    if (mod.default)
      catalogs.push({ ...EMPTY_CATALOG, ...checkedProduct(mod.default, `dd-${file}`), deployId: `dd-${file}` });
  }
  return catalogs;
};

export {
  BUILD_RESOURCES,
  BUILD_STRATEGIES,
  DEPENDENCY_CATEGORIES,
  CATALOG_CAPABILITIES,
  CATALOG_SCHEMA_VERSION,
  CLUSTER_DATASTORES,
  EMPTY_CATALOG,
  PLATFORM_RUNTIMES,
  PRODUCT_HOOKS,
  buildResourcesOf,
  catalogCapabilityProblems,
  catalogDeclarationProblems,
  commandLineOperation,
  commandLineOptions,
  commandOperation,
  loadDeployCatalog,
  loadProductCatalogs,
  loadProductHook,
  platformRuntimeOf,
};
