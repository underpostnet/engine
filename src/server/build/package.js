/**
 * Package manifest and archive build utilities.
 *
 * @module src/server/build/package.js
 * @namespace PackageBuilder
 */

import crypto from 'node:crypto';
import fs from 'fs-extra';
import { builtinModules } from 'node:module';
import os from 'node:os';
import nodePath from 'node:path';
import { loggerFactory } from '@underpost/runtime/logging';
import { runCommandSync, shellExec } from '../runtime/process.js';
import { shellArgumentFactory } from '@underpost/runtime/process';
import { CLI_ROOT } from '../runtime/environment.js';
import { loadDeployCatalog, loadProductCatalogs } from '@underpost/runtime/catalog';
import { runtimeRegistryFactory } from '@underpost/runtime/launcher';

const logger = loggerFactory(import.meta);
const STAGED_CLI_PACKAGE = 'underpost-cli.tgz';
const DEPLOY_CONF_ROOT = './engine-private/conf';
const DEPLOY_MANIFEST_INDENT = 4;

/**
 * Modules a production install executes: the CLI, the servers, the client build, and the
 * browser bundles the build compiles. What they import statically has to resolve from
 * `dependencies`, because the runtime images install the package with `--omit=dev`.
 * @constant {string[]}
 * @memberof PackageBuilder
 */
const RUNTIME_ENTRY_POINTS = [
  'bin/index.js',
  'src/server.js',
  'src/api.js',
  'src/proxy.js',
  'src/client.build.js',
  'src/client/*.index.js',
  'src/client/sw/*.js',
  // Loaded by name from a deploy's configuration, so no static import reaches them.
  'src/api/*/*.js',
  'src/ws/*/*.js',
  'src/grpc/*/*.js',
  'src/projects/*/*.js',
];
const BUILTINS = new Set(builtinModules);
// A dynamic import whose argument is not a string literal; esbuild would expand it into a glob.
const NON_LITERAL_IMPORT = /\bimport\((?!\s*(['"])[^'"\n]*\1\s*\))/g;

/**
 * Packs an npm package into a build context under a stable file name.
 *
 * @param {object} params
 * @param {string} params.stagedFileName
 * @param {string} [params.outputPath]
 * @param {string} [params.packagePath]
 * @returns {string} Absolute path to the staged archive.
 * @memberof PackageBuilder
 */
const stagePackageArchive = ({ stagedFileName, outputPath = '.', packagePath = '.' } = {}) => {
  if (!stagedFileName || nodePath.basename(stagedFileName) !== stagedFileName)
    throw new TypeError('stagePackageArchive requires a file name without a directory');

  const sourcePath = nodePath.resolve(packagePath);
  const destinationPath = nodePath.resolve(outputPath);
  if (!fs.existsSync(nodePath.join(sourcePath, 'package.json')))
    throw new Error(`Package manifest not found: ${nodePath.join(sourcePath, 'package.json')}`);

  fs.ensureDirSync(destinationPath);
  const temporaryPath = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-package-'));

  try {
    shellExec(
      `npm pack --ignore-scripts --pack-destination ${shellArgumentFactory(temporaryPath)} ${shellArgumentFactory(sourcePath)}`,
      { silent: true },
    );
    const archives = fs.readdirSync(temporaryPath).filter((entry) => entry.endsWith('.tgz'));
    if (archives.length !== 1)
      throw new Error(
        `Expected exactly one package archive for ${sourcePath}, found ${archives.length}: ${archives.join(', ')}`,
      );

    const stagedPath = nodePath.join(destinationPath, stagedFileName);
    fs.moveSync(nodePath.join(temporaryPath, archives[0]), stagedPath, { overwrite: true });
    logger.info('Staged npm package archive', { source: archives[0], staged: stagedPath });
    return stagedPath;
  } finally {
    fs.removeSync(temporaryPath);
  }
};

/**
 * Stages this engine checkout as the CLI archive consumed by runtime images.
 *
 * @param {string} [outputPath]
 * @returns {string} Absolute path to the staged archive.
 * @memberof PackageBuilder
 */
const stageCliPackage = (outputPath = '.') =>
  stagePackageArchive({
    stagedFileName: STAGED_CLI_PACKAGE,
    outputPath,
    packagePath: CLI_ROOT,
  });

const replaceTemplateReferences = (value, templateRepositoryName, repositoryName) => {
  if (!templateRepositoryName || !repositoryName) return value;
  if (typeof value === 'string') return value.replaceAll(templateRepositoryName, repositoryName);
  if (Array.isArray(value))
    return value.map((entry) => replaceTemplateReferences(entry, templateRepositoryName, repositoryName));
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        replaceTemplateReferences(entry, templateRepositoryName, repositoryName),
      ]),
    );
  return value;
};

/**
 * Builds the development dependency set for a generated product repository.
 *
 * A product's runtime set is the engine's plus whatever its catalog pins, so what stays here is
 * the toolchain the generated repository needs to build and test itself: engine dev
 * dependencies, the template's own, and anything the product already declares at runtime is
 * dropped rather than pinned twice.
 *
 * @param {object} [params]
 * @param {Record<string, string>} [params.engineDependencies]
 * @param {Record<string, string>} [params.engineDevDependencies]
 * @param {Record<string, string>} [params.productDependencies]
 * @param {Record<string, string>} [params.productDevDependencies]
 * @returns {Record<string, string>}
 * @memberof PackageBuilder
 */
const productDevDependenciesFactory = ({
  engineDependencies = {},
  engineDevDependencies = {},
  productDependencies = {},
  productDevDependencies = {},
} = {}) => {
  const developmentDependencies = {
    ...engineDependencies,
    ...engineDevDependencies,
    ...productDevDependencies,
  };

  for (const dependency of Object.keys(productDependencies)) delete developmentDependencies[dependency];

  return developmentDependencies;
};

/**
 * Returns a generated product manifest without mutating its inputs.
 *
 * @param {object} params
 * @param {object} params.basePackageJson
 * @param {object} [params.sourcePackageJson]
 * @param {object} [params.catalog]
 * @param {string} params.confName
 * @param {Record<string, string>} [params.customDependencies]
 * @param {Record<string, string>} [params.customScripts]
 * @param {Record<string, string>} [params.customBin]
 * @param {string} [params.templateRepositoryName]
 * @param {string} [params.repositoryName]
 * @returns {object}
 * @memberof PackageBuilder
 */
const buildProductPackageJson = ({
  basePackageJson,
  sourcePackageJson = basePackageJson,
  catalog = {},
  confName,
  customDependencies,
  customScripts = {},
  customBin,
  templateRepositoryName = 'pwa-microservices-template',
  repositoryName = `engine-${confName?.replace(/^dd-/, '')}`,
} = {}) => {
  if (!basePackageJson || typeof basePackageJson !== 'object')
    throw new TypeError('buildProductPackageJson requires basePackageJson');
  if (!confName) throw new TypeError('buildProductPackageJson requires confName');

  const base = replaceTemplateReferences(basePackageJson, templateRepositoryName, repositoryName);
  const { devDependencies: baseDevDependencies, ...baseManifest } = base;
  const dependencies = customDependencies === undefined ? { ...base.dependencies } : { ...customDependencies };
  const devDependencies =
    customDependencies === undefined
      ? { ...baseDevDependencies }
      : productDevDependenciesFactory({
          engineDependencies: sourcePackageJson?.dependencies,
          engineDevDependencies: sourcePackageJson?.devDependencies,
          productDependencies: dependencies,
          productDevDependencies: baseDevDependencies,
        });

  return {
    ...baseManifest,
    name: confName.replace(/^dd-/, ''),
    ...(catalog.description ? { description: catalog.description } : {}),
    ...(catalog.keywords?.length ? { keywords: [...catalog.keywords] } : {}),
    dependencies,
    ...(Object.keys(devDependencies).length ? { devDependencies } : {}),
    scripts: { ...base.scripts, ...customScripts },
    ...(customBin === undefined ? {} : { bin: { ...customBin } }),
  };
};

/**
 * The manifest a product publishes to npm, from the one its repository runs on.
 *
 * A product repository declares the engine's runtime dependencies because it runs the engine
 * source it ships. Somebody installing the product from the registry does not run that
 * checkout: they get the engine through the published `underpost` package, so the tarball
 * declares that package and the catalog's pins, and everything else stays the toolchain the
 * repository builds and tests itself with. Publishing the repository's manifest unchanged
 * would install a second copy of the engine's dependency set next to `underpost`'s own.
 *
 * The rewrite belongs to the publish step alone — never to the checkout, whose install is what
 * a node and a pod run from.
 * @param {object} params
 * @param {object} params.packageJson - The repository's manifest.
 * @param {object} [params.catalog] - That product's catalog.
 * @param {string} [params.underpostVersion] - Engine CLI version to pin; the manifest's own otherwise.
 * @param {string} [params.underpostPackageName] - The engine package the tarball depends on; `underpost` otherwise.
 * @returns {object} The manifest to publish.
 * @memberof PackageBuilder
 */
const publishedProductPackageJson = ({
  packageJson,
  catalog = {},
  underpostVersion = '',
  underpostPackageName = 'underpost',
} = {}) => {
  if (!packageJson || typeof packageJson !== 'object')
    throw new TypeError('publishedProductPackageJson requires packageJson');

  const version = `${underpostVersion || packageJson.version || ''}`.replace(/^v/, '');
  if (!version) throw new TypeError('publishedProductPackageJson requires a version to pin the engine CLI at');

  const dependencies = { [underpostPackageName]: `^${version}`, ...(catalog.packageDependencies ?? {}) };
  const devDependencies = productDevDependenciesFactory({
    engineDependencies: packageJson.dependencies,
    engineDevDependencies: packageJson.devDependencies,
    productDependencies: dependencies,
  });

  return {
    ...packageJson,
    dependencies,
    ...(Object.keys(devDependencies).length ? { devDependencies } : {}),
  };
};

/**
 * Where a deploy id's package manifest lives.
 *
 * A deploy's manifest is part of its configuration, next to `conf.server.json` and its env
 * files, so it is versioned with them rather than derived on the node.
 * @param {string} deployId - Deploy id (e.g. `dd-cyberia`).
 * @param {string} [confRoot] - Root of the private configuration tree.
 * @returns {string} Path to that deploy's `package.json`.
 * @memberof PackageBuilder
 */
const deployPackagePathFactory = (deployId, confRoot = DEPLOY_CONF_ROOT) => `${confRoot}/${deployId}/package.json`;

/**
 * The npm name a deploy id publishes under.
 *
 * A catalog names its own package; every other deploy id is its own identity without the `dd-`
 * prefix. One rule, so a manifest cannot be renamed by whichever command generated it.
 * @param {string} deployId - Deploy id.
 * @param {object} [catalog] - That deploy's product catalog.
 * @returns {string} Package name.
 * @memberof PackageBuilder
 */
const deployPackageNameFactory = (deployId, catalog = {}) =>
  `${catalog.packageName || `${deployId ?? ''}`.replace(/^dd-/, '')}`;

/**
 * The `start` script a deploy runs under.
 *
 * A catalog may declare its own, and an existing manifest's is preserved — a deploy that starts
 * something other than the engine server (a cron applier, say) keeps saying so across a
 * regeneration. Only a manifest that declares nothing gets the engine default.
 * @param {string} deployId - Deploy id.
 * @param {object} [catalog] - That deploy's product catalog.
 * @param {object} [currentPackageJson] - The manifest being regenerated, when one exists.
 * @returns {string} Start script.
 * @memberof PackageBuilder
 */
const deployStartScriptFactory = (deployId, catalog = {}, currentPackageJson = {}) =>
  catalog.packageScripts?.start ||
  currentPackageJson?.scripts?.start ||
  `node --max-old-space-size=8192 src/server ${deployId}`;

/**
 * Builds a deploy id's package manifest from the engine's, without mutating either input.
 *
 * One generator for every deploy manifest in the project. The engine manifest is the base —
 * its dependencies, overrides and toolchain scripts are what the checkout actually runs on —
 * and the deploy owns only its identity, its `start`, and whatever its catalog adds. A deploy
 * id without a catalog is therefore the engine manifest under its own name, which is the whole
 * default: nothing has to be declared for a new deploy to have a correct manifest.
 *
 * `productIdentity` selects the standalone CLI's bin map over the engine's. It is off for a
 * deploy's own manifest on purpose: that manifest is installed over the engine checkout on
 * hosts and in pods, where `npm link` must keep publishing the engine's command.
 * @param {object} params
 * @param {string} params.deployId - Deploy id the manifest belongs to.
 * @param {object} params.enginePackageJson - The engine's own manifest.
 * @param {object} [params.catalog] - That deploy's product catalog.
 * @param {object} [params.currentPackageJson] - The manifest being regenerated, when one exists.
 * @param {boolean} [params.productIdentity] - Use the catalog's bin map instead of the engine's.
 * @param {Record<string, string>} [params.dependencies] - The exact dependencies of a complete product plan; the
 *   engine dependencies with the catalog additions otherwise. With them, a product with its own runtime starts its
 *   catalog entry point.
 * @returns {object} The generated manifest.
 * @memberof PackageBuilder
 */
const buildDeployPackageJson = ({
  deployId,
  enginePackageJson,
  catalog = {},
  currentPackageJson = {},
  productIdentity = false,
  dependencies,
} = {}) => {
  if (!deployId) throw new TypeError('buildDeployPackageJson requires deployId');
  if (!enginePackageJson || typeof enginePackageJson !== 'object')
    throw new TypeError('buildDeployPackageJson requires enginePackageJson');

  const catalogBin = catalog.packageBin && Object.keys(catalog.packageBin).length ? { ...catalog.packageBin } : null;
  const bin = productIdentity && catalogBin ? catalogBin : enginePackageJson.bin;

  return {
    ...enginePackageJson,
    name: deployPackageNameFactory(deployId, catalog),
    ...(catalog.description ? { description: catalog.description } : {}),
    ...(catalog.keywords?.length ? { keywords: [...catalog.keywords] } : {}),
    scripts: {
      ...enginePackageJson.scripts,
      ...catalog.packageScripts,
      // A catalog-exact manifest starts the entry point of its product runtime, as its image does.
      start:
        dependencies && catalog.runtime && catalog.runtime !== 'nodejs' && catalog.entryPoints?.[0]
          ? `node ${catalog.entryPoints[0]}`
          : deployStartScriptFactory(deployId, catalog, currentPackageJson),
    },
    dependencies: dependencies ?? { ...enginePackageJson.dependencies, ...catalog.packageDependencies },
    ...(bin === undefined ? {} : { bin: { ...bin } }),
  };
};

/**
 * The product-CLI manifest overrides a catalog declares, for {@link buildProductPackageJson}.
 *
 * A product package carries the engine's own runtime dependencies, not the published
 * `underpost` package. A product repository ships the engine source and runs it directly, so
 * depending on the package installed a second copy of the engine whose nested tree `src/`
 * cannot resolve from — and a dependency pinned at a different version there was reachable
 * only as a dev entry, which a production install omits, leaving the deployment unable to
 * import its own modules. A catalog that declares no package contract returns nothing, leaving
 * the base template's manifest as it is.
 * @param {object} params
 * @param {object} params.catalog - The deploy's product catalog.
 * @param {Record<string, string>} [params.engineDependencies] - The engine's runtime dependencies.
 * @returns {{customDependencies?: object, customScripts?: object, customBin?: object}} Overrides.
 * @memberof PackageBuilder
 */
const productPackageOptionsFactory = ({ catalog = {}, engineDependencies = {} } = {}) => {
  const dependencies = catalog.packageDependencies ?? {};
  const bin = catalog.packageBin ?? {};
  if (Object.keys(dependencies).length === 0 && Object.keys(bin).length === 0) return {};

  return {
    customDependencies: { ...engineDependencies, ...dependencies },
    customScripts: { ...catalog.packageScripts },
    ...(Object.keys(bin).length ? { customBin: { ...bin } } : {}),
  };
};

/**
 * Regenerates the package manifest of every deploy id that has one.
 *
 * The engine's manifest is the source: a dependency added there reaches every deploy from here,
 * which is what keeps a node's install from pruning packages the CLI imports. Deploy ids are
 * discovered from the configuration tree rather than listed, so a new deploy is covered by
 * existing.
 * @param {object} [params]
 * @param {string[]} [params.deployIds] - Deploy ids to regenerate; every one that has a manifest otherwise.
 * @param {string} [params.confRoot] - Root of the private configuration tree.
 * @param {object} [params.enginePackageJson] - The engine's own manifest.
 * @param {boolean} [params.dryRun] - Resolve the manifests without writing them.
 * @returns {Promise<Array<{deployId: string, path: string, name: string}>>} What was regenerated.
 * @memberof PackageBuilder
 */
const syncDeployPackages = async ({
  deployIds = [],
  confRoot = DEPLOY_CONF_ROOT,
  enginePackageJson = JSON.parse(fs.readFileSync('./package.json', 'utf8')),
  dryRun = false,
} = {}) => {
  if (!fs.existsSync(confRoot)) {
    logger.warn('No private configuration tree to sync deploy manifests into', { confRoot });
    return [];
  }

  const selected = deployIds.length > 0 ? deployIds : fs.readdirSync(confRoot).sort();
  const synced = [];
  for (const deployId of selected) {
    const manifestPath = deployPackagePathFactory(deployId, confRoot);
    if (!fs.existsSync(manifestPath)) {
      // A deploy id named explicitly is a request, not a discovery: say which one has no
      // manifest instead of reporting a silent no-op.
      if (deployIds.length > 0) logger.warn('Deploy has no package manifest to sync', { deployId, manifestPath });
      continue;
    }

    const currentPackageJson = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const packageJson = buildDeployPackageJson({
      deployId,
      enginePackageJson,
      catalog: await loadDeployCatalog(deployId),
      currentPackageJson,
    });
    if (!dryRun)
      fs.writeFileSync(manifestPath, `${JSON.stringify(packageJson, null, DEPLOY_MANIFEST_INDENT)}\n`, 'utf8');
    synced.push({ deployId, path: manifestPath, name: packageJson.name });
  }

  logger.info('Deploy package manifests synced', { count: synced.length, dryRun, confRoot });
  return synced;
};

/**
 * The `repository` field a package points at.
 *
 * @param {string} slug - Repository `owner/repo` slug.
 * @returns {{type: string, url: string}} Manifest repository entry.
 * @memberof PackageBuilder
 */
const packageRepositoryFactory = (slug) => ({ type: 'git', url: `git+https://github.com/${slug}.git` });

const readManifest = (path) => JSON.parse(fs.readFileSync(path, 'utf8'));
const writeManifest = (path, manifest) =>
  fs.writeFileSync(path, `${JSON.stringify(manifest, null, DEPLOY_MANIFEST_INDENT)}\n`, 'utf8');

/**
 * Renames a checkout's package, in its manifest and its lockfile.
 *
 * Both carry the name, and npm rejects an install where they disagree, so they are one
 * operation. A checkout with no lockfile is renamed just as well.
 * @param {object} params
 * @param {string} params.name - New package name.
 * @param {string} [params.packagePath] - Manifest to rename.
 * @param {string} [params.lockPath] - Lockfile to rename alongside it.
 * @returns {{name: string, files: string[]}} The name applied and where.
 * @memberof PackageBuilder
 */
const renamePackage = ({ name, packagePath = './package.json', lockPath = './package-lock.json' } = {}) => {
  if (!name) throw new TypeError('renamePackage requires name');

  writeManifest(packagePath, { ...readManifest(packagePath), name });
  const files = [packagePath];

  if (fs.existsSync(lockPath)) {
    const lock = readManifest(lockPath);
    writeManifest(lockPath, {
      ...lock,
      name,
      ...(lock.packages?.[''] ? { packages: { ...lock.packages, '': { ...lock.packages[''], name } } } : {}),
    });
    files.push(lockPath);
  }

  logger.info('Package renamed', { name, files });
  return { name, files };
};

/**
 * Points a checkout's package at a repository.
 *
 * @param {object} params
 * @param {string} params.slug - Repository `owner/repo` slug.
 * @param {string} [params.packagePath] - Manifest to update.
 * @returns {{repository: object}} The repository entry applied.
 * @memberof PackageBuilder
 */
const setPackageRepository = ({ slug, packagePath = './package.json' } = {}) => {
  if (!slug) throw new TypeError('setPackageRepository requires slug');

  const repository = packageRepositoryFactory(slug);
  writeManifest(packagePath, { ...readManifest(packagePath), repository });
  logger.info('Package repository set', { slug, packagePath });
  return { repository };
};

/**
 * The install specifiers a deploy's catalog pins, as `name@version`.
 *
 * The pins are the catalog's, so an install and a generated manifest cannot disagree about a
 * version.
 * @param {object} [catalog] - The deploy's product catalog.
 * @returns {string[]} Specifiers, in declaration order.
 * @memberof PackageBuilder
 */
const deployDependencySpecsFactory = (catalog = {}) =>
  Object.entries(catalog.packageDependencies ?? {}).map(([name, version]) => `${name}@${version}`);

/**
 * Installs a deploy's catalog dependencies into the current checkout, at their pinned versions.
 *
 * The manifest takes each pin as the catalog writes it, as {@link buildDeployPackageJson} does:
 * npm refuses a direct dependency whose spec differs from its `overrides` entry.
 * @param {string} deployId - Deploy id whose catalog dependencies are installed.
 * @param {object} [catalog] - Pre-loaded catalog; loaded from the deploy id otherwise.
 * @returns {Promise<string[]>} The dependencies installed, as `name@version`.
 * @memberof PackageBuilder
 */
const installDeployDependencies = async (deployId, catalog) => {
  const deployCatalog = catalog ?? (await loadDeployCatalog(deployId));
  const specs = deployDependencySpecsFactory(deployCatalog);
  if (specs.length === 0) {
    logger.warn('Deploy declares no catalog dependencies', { deployId });
    return specs;
  }
  const dependencies = { ...readManifest('./package.json').dependencies, ...deployCatalog.packageDependencies };
  shellExec(`npm pkg set --json ${shellArgumentFactory(`dependencies=${JSON.stringify(dependencies)}`)}`);
  // `--include=dev` keeps the checkout's dev dependencies when the CLI environment sets NODE_ENV=production.
  shellExec('npm install --include=dev');
  return specs;
};

/**
 * The package a bare import specifier names; empty for relative, absolute and builtin ones.
 * @param {string} specifier - Import specifier.
 * @returns {string} Package name.
 * @memberof PackageBuilder
 */
const importPackageNameFactory = (specifier = '') => {
  if (/^(\.|\/|node:|data:|[a-z]+:\/\/)/.test(specifier)) return '';
  const segments = specifier.split('/');
  const name = specifier.startsWith('@') ? segments.slice(0, 2).join('/') : segments[0];
  return BUILTINS.has(name) ? '' : name;
};

/**
 * The esbuild metafile of the import graph of a set of entry points. esbuild parses every module, so
 * an import-shaped line inside a string or a comment is not an import. Non-code assets stay out of the
 * graph, and a non-literal dynamic import is not expanded: esbuild fails on a glob with no match, and
 * the modules such imports load are entry points already.
 * @param {object} params
 * @param {string} params.root - Package root.
 * @param {string[]} params.entryPoints - Entry point paths or glob patterns, relative to root.
 * @returns {Promise<{inputs: Record<string, {imports: Array<{path: string, kind: string, external?: boolean}>}>, entries: string[]}>}
 * @memberof PackageBuilder
 */
const importMetafileFactory = async ({ root, entryPoints }) => {
  const esbuild = await import('esbuild');
  const entries = entryPoints.flatMap((pattern) => fs.globSync(pattern, { cwd: root }));
  const { metafile } = await esbuild.build({
    absWorkingDir: nodePath.resolve(root),
    entryPoints: entries,
    bundle: true,
    // Shared chunks keep the output to one copy of the graph, not one copy for each entry point.
    splitting: true,
    write: false,
    metafile: true,
    logLevel: 'silent',
    platform: 'node',
    format: 'esm',
    packages: 'external',
    outdir: nodePath.join(os.tmpdir(), 'underpost-runtime-graph'),
    plugins: [
      {
        name: 'literal-dynamic-imports',
        setup(build) {
          build.onLoad({ filter: /\.[cm]?js$/ }, (args) => ({
            contents: fs.readFileSync(args.path, 'utf8').replace(NON_LITERAL_IMPORT, 'import(__dynamic__||'),
            loader: 'js',
          }));
        },
      },
      {
        name: 'code-only',
        setup(build) {
          build.onResolve({ filter: /\.[^./\\]+$/ }, (args) =>
            /\.(?:[cm]?js|json)$/.test(args.path) ? undefined : { path: args.path, external: true },
          );
        },
      },
    ],
  });
  return { inputs: metafile.inputs, entries };
};

/** Importers by package, sorted by package and importer. */
const sortedRegistry = (registry) =>
  Object.fromEntries(
    Object.entries(registry)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, importers]) => [name, importers.sort()]),
  );

/**
 * Walks the import graph from the runtime entry points and collects the packages it reaches.
 * A dynamic `import('name')` is recorded as lazy: it loads on one code path only, so it does not
 * bind a production install the way a static import does.
 * @param {object} [params]
 * @param {string} [params.root] - Package root.
 * @param {string[]} [params.entryPoints] - Entry point paths or glob patterns, relative to root.
 * @returns {Promise<{files: string[], packages: Record<string, string[]>, lazyPackages: Record<string, string[]>}>} Importers by package, relative to root.
 * @memberof PackageBuilder
 */
const runtimeImportGraphFactory = async ({ root = CLI_ROOT, entryPoints = RUNTIME_ENTRY_POINTS } = {}) => {
  const { inputs } = await importMetafileFactory({ root, entryPoints });
  const packages = {};
  const lazyPackages = {};
  for (const [file, input] of Object.entries(inputs))
    for (const { path, kind, external } of input.imports) {
      const name = external ? importPackageNameFactory(path) : '';
      if (!name) continue;
      const importers = ((kind === 'dynamic-import' ? lazyPackages : packages)[name] ??= []);
      if (!importers.includes(file)) importers.push(file);
    }

  for (const name of Object.keys(lazyPackages)) if (packages[name]) delete lazyPackages[name];
  return {
    files: Object.keys(inputs).sort(),
    packages: sortedRegistry(packages),
    lazyPackages: sortedRegistry(lazyPackages),
  };
};

/**
 * Walks an import metafile from its entry files. Without `dynamic`, a dynamic import ends the walk: the
 * result is what the entry files load before any dynamic import runs.
 * @param {Record<string, {imports: Array<{path: string, kind: string, external?: boolean}>}>} inputs - Metafile inputs.
 * @param {string[]} entries - Entry files, relative to the package root.
 * @param {object} [options]
 * @param {boolean} [options.dynamic=false] - Whether dynamic imports are followed.
 * @param {Set<string>} [options.stop] - Modules the walk does not enter.
 * @returns {{files: Set<string>, packages: Record<string, string[]>, parents: Map<string, string>}} The modules,
 *   the importers of each package, and the module that first reached each module.
 * @memberof PackageBuilder
 */
const importReachFactory = (inputs, entries, { dynamic = false, stop = new Set() } = {}) => {
  const files = new Set();
  const packages = {};
  const parents = new Map(entries.map((entry) => [entry, '']));
  const pending = [...entries];
  while (pending.length > 0) {
    const file = pending.shift();
    if (files.has(file) || !inputs[file] || stop.has(file)) continue;
    files.add(file);
    for (const { path, kind, external } of inputs[file].imports) {
      if (kind === 'dynamic-import' && !dynamic) continue;
      if (!external) {
        if (!parents.has(path)) parents.set(path, file);
        pending.push(path);
        continue;
      }
      const name = importPackageNameFactory(path);
      if (name && !(packages[name] ??= []).includes(file)) packages[name].push(file);
    }
  }
  return { files, packages, parents };
};

/**
 * The modules and packages a set of entry points loads before any dynamic import runs: what a
 * command costs before its action loads anything of its own.
 * @param {object} params
 * @param {string} [params.root] - Package root.
 * @param {string[]} params.entryPoints - Entry point paths or glob patterns, relative to root.
 * @returns {Promise<{files: string[], packages: Record<string, string[]>}>} Modules, and importers by package.
 * @memberof PackageBuilder
 */
const startupImportGraphFactory = async ({ root = CLI_ROOT, entryPoints }) => {
  const { inputs, entries } = await importMetafileFactory({ root, entryPoints });
  const { files, packages } = importReachFactory(inputs, entries);
  return { files: [...files].sort(), packages: sortedRegistry(packages) };
};

/**
 * The groups of the engine import graph, by what loads their modules. A `startup` group follows static
 * imports only: what its entry points load before any dynamic import runs.
 * @constant {Array<{name: string, entryPoints: string[], startup?: boolean}>}
 * @memberof PackageBuilder
 */
const IMPORT_GROUPS = Object.freeze([
  { name: 'cli-startup', entryPoints: ['bin/index.js'], startup: true },
  { name: 'cli-command', entryPoints: ['bin/index.js'] },
  { name: 'client-build', entryPoints: ['src/client.build.js', 'packages/pwa-builder/src/*.js'] },
  {
    name: 'app-runtime',
    entryPoints: ['src/server.js', 'src/api.js', 'src/proxy.js', 'src/api/*/*.js', 'src/ws/*/*.js', 'src/grpc/*/*.js'],
  },
  { name: 'browser', entryPoints: ['src/client/*.index.js'] },
  { name: 'service-worker', entryPoints: ['src/client/sw/*.js'] },
  { name: 'product', entryPoints: ['src/projects/*/*.js'] },
]);

/** A package, or a whole scope, a client configuration copies out of `node_modules` into the served tree. */
const DIST_PACKAGE = /node_modules\/((?:@[^/'"\s]+\/)?[^/'"\s]+)/g;

/** An npm package name. */
const PACKAGE_NAME = /^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;

/**
 * The packages that client configurations copy into a build (`node_modules/<name>` paths), with the sources that
 * name each. A scope copied whole (`node_modules/@scope`) copies every declared package of the scope.
 * @param {object} params
 * @param {string} params.root - Package root.
 * @param {string[]} params.sources - Configuration files, relative to root.
 * @param {string[]} params.declared - The declared package names.
 * @returns {Record<string, string[]>}
 * @memberof PackageBuilder
 */
const distPackagesFactory = ({ root, sources, declared }) => {
  const dists = {};
  for (const source of sources.filter((file) => fs.existsSync(nodePath.join(root, file))))
    for (const [, reference] of fs.readFileSync(nodePath.join(root, source), 'utf8').matchAll(DIST_PACKAGE))
      for (const name of reference.startsWith('@') && !reference.includes('/')
        ? declared.filter((entry) => entry.startsWith(`${reference}/`))
        : PACKAGE_NAME.test(reference)
          ? [reference]
          : [])
        if (!(dists[name] ??= []).includes(source)) dists[name].push(source);
  return dists;
};

/**
 * The modules a deploy configuration loads by name: its runtimes, APIs, WebSocket servers and gRPC modules.
 * @param {object} confServer - The `conf.server.json` of a deploy.
 * @param {object} params
 * @param {string} params.root - Package root.
 * @param {Map<string, {module: string}>} params.registry - {@link RuntimeModule.runtimeRegistryFactory} output.
 * @returns {{entries: string[], unresolved: string[]}} Module paths relative to the package root, and the runtimes
 *   no catalog declares.
 * @memberof PackageBuilder
 */
const confEntryPointsFactory = (confServer, { root, registry }) => {
  const entries = new Set();
  const unresolved = new Set();
  for (const paths of Object.values(confServer))
    for (const conf of Object.values(paths ?? {})) {
      if (conf.runtime && registry.has(conf.runtime))
        entries.add(nodePath.relative(root, registry.get(conf.runtime).module));
      else if (conf.runtime) unresolved.add(conf.runtime);
      for (const api of conf.apis ?? []) entries.add(`src/api/${api}/${api}.router.js`);
      if (conf.ws) entries.add(`src/ws/${conf.ws}/${conf.ws}.ws.server.js`);
      if (conf.grpc?.module) entries.add(`src/grpc/${conf.grpc.module}/grpc-server.js`);
    }
  return { entries: [...entries].sort(), unresolved: [...unresolved].sort() };
};

/** The SHA-256 of a file, or an empty string when it does not exist. */
const fileDigest = (path) =>
  fs.existsSync(path) ? crypto.createHash('sha256').update(fs.readFileSync(path)).digest('hex') : '';

/**
 * The plan roles, in report order. A package can have more than one.
 * @constant {string[]}
 * @memberof PackageBuilder
 */
const PLAN_ROLES = Object.freeze(['runtime', 'lazy', 'client-build', 'client-dist', 'declared-dynamic']);

/** Whether an installed package builds or downloads a native binary. */
const nativePackage = (root, name) => {
  const path = nodePath.join(root, 'node_modules', name, 'package.json');
  if (!fs.existsSync(path)) return false;
  const manifest = readManifest(path);
  return Boolean(
    manifest.gypfile ||
    manifest.binary ||
    manifest.scripts?.install ||
    Object.keys(manifest.optionalDependencies ?? {}).some((entry) => /(linux|darwin|win32|musl)/.test(entry)),
  );
};

/**
 * The exact dependency plan of a product target, read-only. It walks the catalog entry points, then the modules the
 * deploy configuration loads by name. Static reach is `runtime`, dynamic-only reach is `lazy`; a target with clients
 * adds the packages its browser and service worker sources bundle (`client-build`) and its client configuration
 * copies (`client-dist`); the catalog adds its `dynamicImports` (`declared-dynamic`). Versions come from the engine
 * manifest, then the catalog pins. The plan is complete when every package has a version, every configured runtime
 * resolves, and the catalog declares each reached module with a computed import.
 * @param {object} params
 * @param {string} params.deployId - The deploy id.
 * @param {object} params.catalog - Its product catalog.
 * @param {string} [params.root] - Package root.
 * @param {object} [params.packageJson] - The engine manifest.
 * @param {string} [params.confRoot] - The private configuration tree.
 * @param {string} [params.catalogPath] - The catalog module, for its hash; default: `src/projects/<id>/catalog-<id>.js`.
 * @returns {Promise<object>} Schema 2: counts of unique packages apart from role memberships, the packages, the
 *   exclusions with a reason, the unresolved analysis and the source hashes.
 * @memberof PackageBuilder
 */
const productDependencyPlanFactory = async ({
  deployId,
  catalog,
  root = CLI_ROOT,
  packageJson = readManifest(nodePath.join(root, 'package.json')),
  confRoot = DEPLOY_CONF_ROOT,
  catalogPath = `src/projects/${deployId.slice('dd-'.length)}/catalog-${deployId.slice('dd-'.length)}.js`,
}) => {
  const confPath = (type) => nodePath.join(root, confRoot, deployId, `conf.${type}.json`);
  const confServer = fs.existsSync(confPath('server')) ? readManifest(confPath('server')) : {};
  const registry = await runtimeRegistryFactory(root);
  const configured = confEntryPointsFactory(confServer, { root, registry });
  // The image of a product holds every runtime its catalog declares; the configuration selects among them.
  const ownRuntimes = [...registry.values()]
    .filter(({ owner }) => owner === deployId)
    .map(({ module }) => nodePath.relative(root, module));
  const entryPoints = [...new Set([...catalog.entryPoints, ...ownRuntimes, ...configured.entries])].filter((entry) =>
    fs.existsSync(nodePath.join(root, entry)),
  );
  const confClient = fs.existsSync(confPath('client')) ? readManifest(confPath('client')) : {};
  // The client build bundles the browser and service worker sources: their packages are client build dependencies.
  const buildEntryPoints =
    Object.keys(confClient).length > 0
      ? IMPORT_GROUPS.filter(({ name }) => ['browser', 'service-worker'].includes(name)).flatMap(
          ({ entryPoints }) => entryPoints,
        )
      : [];
  // The runtime loads its catalog by a computed import: the catalog is walked with the entry points.
  const loaded = [...entryPoints, ...(fs.existsSync(nodePath.join(root, catalogPath)) ? [catalogPath] : [])];
  const { inputs } = await importMetafileFactory({ root, entryPoints: [...loaded, ...buildEntryPoints] });
  const glob = (patterns) => patterns.flatMap((pattern) => fs.globSync(pattern, { cwd: root }));
  const eager = importReachFactory(inputs, glob(loaded)).packages;
  const runtimeReach = importReachFactory(inputs, glob(loaded), { dynamic: true });
  const built = importReachFactory(inputs, glob(buildEntryPoints), { dynamic: true }).packages;
  const versions = { ...packageJson.dependencies, ...catalog.packageDependencies };
  const dists = distPackagesFactory({
    root,
    sources: [nodePath.relative(root, confPath('client'))],
    declared: Object.keys(versions),
  });
  const roles = {};
  const importers = {};
  const add = (name, role, from = []) => {
    if (!(roles[name] ??= []).includes(role)) roles[name].push(role);
    importers[name] = [...new Set([...(importers[name] ?? []), ...from])].sort();
  };
  for (const [name, from] of Object.entries(runtimeReach.packages)) add(name, eager[name] ? 'runtime' : 'lazy', from);
  for (const [name, from] of Object.entries(built)) add(name, 'client-build', from);
  for (const [name, from] of Object.entries(dists)) add(name, 'client-dist', from);
  for (const name of catalog.dynamicImports) add(name, 'declared-dynamic');
  const names = Object.keys(roles).sort();
  const undeclared = names.filter((name) => !versions[name]);
  const computed = new RegExp(NON_LITERAL_IMPORT.source);
  const computedImports = [...runtimeReach.files]
    .filter((file) => computed.test(fs.readFileSync(nodePath.join(root, file), 'utf8')))
    .sort()
    .map((module) => ({ module, declared: catalog.computedImports?.[module] ?? '' }));
  const unresolved = {
    runtimes: configured.unresolved,
    computedImports: computedImports.filter(({ declared }) => !declared).map(({ module }) => module),
  };
  const dependencies = Object.fromEntries(names.filter((name) => versions[name]).map((name) => [name, versions[name]]));
  const excluded = Object.keys(packageJson.dependencies ?? {})
    .filter((name) => !roles[name])
    .sort()
    .map((name) => ({ name, reason: `no entry point of ${deployId} reaches it` }));
  return {
    schemaVersion: 2,
    deployId,
    buildTargets: catalog.buildTargets,
    nodeVersion: catalog.nodeVersion,
    entryPoints,
    complete: undeclared.length === 0 && unresolved.runtimes.length === 0 && unresolved.computedImports.length === 0,
    counts: {
      packages: names.length,
      direct: Object.keys(dependencies).length,
      roles: Object.fromEntries(
        PLAN_ROLES.map((role) => [role, names.filter((name) => roles[name].includes(role)).length]),
      ),
      native: names.filter((name) => nativePackage(root, name)).length,
      excluded: excluded.length,
      undeclared: undeclared.length,
      modules: runtimeReach.files.size,
    },
    modules: [...runtimeReach.files].sort(),
    dependencies,
    packages: names.map((name) => ({
      name,
      version: versions[name] ?? '',
      roles: roles[name],
      native: nativePackage(root, name),
      importers: importers[name],
    })),
    excluded,
    undeclared,
    unresolved,
    computedImports,
    systemTools: catalog.systemTools,
    artifacts: catalog.artifacts ?? {},
    sources: {
      catalog: { path: catalogPath, sha256: fileDigest(nodePath.join(root, catalogPath)) },
      engineManifest: { path: 'package.json', sha256: fileDigest(nodePath.join(root, 'package.json')) },
      confServer: { path: nodePath.relative(root, confPath('server')), sha256: fileDigest(confPath('server')) },
      confClient: { path: nodePath.relative(root, confPath('client')), sha256: fileDigest(confPath('client')) },
    },
  };
};

/**
 * The directory of the image of a product, relative to the package root: its Dockerfile, manifest and lockfile.
 * @param {string} deployId - A product deploy id.
 * @returns {string}
 * @memberof PackageBuilder
 */
const productImageDirectory = (deployId) => `src/projects/${deployId.slice('dd-'.length)}/image`;

/**
 * The manifest of a product image: the exact direct dependencies of its plan and the root overrides its tree needs.
 * It never names the engine version: the image manifest records the source.
 * @param {{plan: object, overrides?: object}} params
 * @returns {object}
 * @memberof PackageBuilder
 */
const productImageManifestFactory = ({ plan, overrides = {}, vendored = {} }) => ({
  name: `${plan.deployId}-image`,
  version: '0.0.0',
  private: true,
  type: 'module',
  ...(plan.nodeVersion ? { engines: { node: plan.nodeVersion } } : {}),
  dependencies: { ...plan.dependencies, ...vendored },
  ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
});

/**
 * The workspace packages a root manifest declares, by package name.
 * @param {string} root
 * @param {object} packageJson - The root manifest.
 * @returns {Record<string, {directory: string, version: string}>}
 * @memberof PackageBuilder
 */
const workspacePackagesFactory = (root, packageJson) =>
  Object.fromEntries(
    (packageJson.workspaces ?? [])
      .flatMap((pattern) => fs.globSync(pattern, { cwd: root }))
      .filter((directory) => fs.existsSync(nodePath.join(root, directory, 'package.json')))
      .map((directory) => {
        const { name, version } = readManifest(nodePath.join(root, directory, 'package.json'));
        return [name, { directory, version }];
      }),
  );

/** The tarball file name `npm pack` gives a package version. */
const packFileName = (name, version) => `${name.replace(/^@/, '').replace('/', '-')}-${version}.tgz`;

/** The npm integrity of a file: `sha512-<base64>`. */
const fileIntegrity = (path) => `sha512-${crypto.createHash('sha512').update(fs.readFileSync(path)).digest('base64')}`;

/**
 * Packs each workspace package a plan depends on into `<out>/vendor`: an image installs it from its tarball, by a
 * `file:` dependency, with no registry.
 * @param {{plan: object, root: string, packageJson: object, out: string}} params
 * @returns {Record<string, string>} The `file:vendor/<tarball>` dependency of each workspace package.
 * @memberof PackageBuilder
 */
const packWorkspaceDependencies = ({ plan, root, packageJson, out }) => {
  const workspaces = workspacePackagesFactory(root, packageJson);
  const vendor = nodePath.join(out, 'vendor');
  fs.mkdirpSync(vendor);
  const vendored = {};
  for (const name of Object.keys(plan.dependencies).filter((name) => workspaces[name])) {
    runCommandSync('npm', ['pack', '--pack-destination', vendor, '--ignore-scripts', '--silent'], {
      cwd: nodePath.join(root, workspaces[name].directory),
      disableLog: true,
    });
    vendored[name] = `file:vendor/${packFileName(name, workspaces[name].version)}`;
  }
  return vendored;
};

/** The package names of a lockfile tree. */
const lockfileNames = (lock) =>
  new Set(
    Object.keys(lock.packages ?? {})
      .filter(Boolean)
      .map((path) => path.split('node_modules/').pop()),
  );

/**
 * Writes the manifest and the lockfile of a product image from its plan. npm resolves the lockfile in a scratch
 * directory with no install script; a root override joins only when its package is in the resolved tree; a workspace
 * package resolves from its packed tarball. Only the two files of the image directory change.
 * @param {object} params
 * @param {object} params.plan - A complete {@link productDependencyPlanFactory} output.
 * @param {string} [params.root] - Package root.
 * @param {object} [params.packageJson] - The engine manifest, for its overrides.
 * @returns {{manifest: string, lockfile: string, sha256: string, resolved: number, overrides: string[]}}
 * @memberof PackageBuilder
 */
const lockProductImage = ({
  plan,
  root = CLI_ROOT,
  packageJson = readManifest(nodePath.join(root, 'package.json')),
}) => {
  if (!plan.complete)
    throw Object.assign(new Error(`[package] the plan of ${plan.deployId} is not complete: read --plan`), {
      expected: true,
    });
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-lock-'));
  try {
    const vendored = packWorkspaceDependencies({ plan, root, packageJson, out: scratch });
    const resolve = (overrides) => {
      fs.writeFileSync(
        nodePath.join(scratch, 'package.json'),
        `${JSON.stringify(productImageManifestFactory({ plan, overrides, vendored }), null, 2)}\n`,
      );
      fs.removeSync(nodePath.join(scratch, 'package-lock.json'));
      runCommandSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], {
        cwd: scratch,
      });
      return readManifest(nodePath.join(scratch, 'package-lock.json'));
    };
    const first = resolve({});
    const tree = lockfileNames(first);
    const overrides = Object.fromEntries(
      Object.entries(packageJson.overrides ?? {}).filter(([name]) => tree.has(name)),
    );
    const lock = Object.keys(overrides).length > 0 ? resolve(overrides) : first;
    const directory = nodePath.join(root, productImageDirectory(plan.deployId));
    fs.mkdirpSync(directory);
    fs.copySync(nodePath.join(scratch, 'package.json'), nodePath.join(directory, 'package.json'));
    fs.copySync(nodePath.join(scratch, 'package-lock.json'), nodePath.join(directory, 'package-lock.json'));
    return {
      manifest: nodePath.relative(root, nodePath.join(directory, 'package.json')),
      lockfile: nodePath.relative(root, nodePath.join(directory, 'package-lock.json')),
      sha256: fileDigest(nodePath.join(directory, 'package-lock.json')),
      resolved: lockfileNames(lock).size,
      overrides: Object.keys(overrides),
    };
  } finally {
    fs.removeSync(scratch);
  }
};

/**
 * Writes the build context of a product image: the modules of its plan, every file of its image directory (the
 * Dockerfile, the locked manifest and their helpers), the packed tarball of each workspace package it depends on
 * (`vendor/`, checked against the lockfile integrity), `artifacts.json` from the catalog pins, and
 * `image-manifest.json` with the source, the plan hashes and each file hash. It refuses a manifest or a lockfile that
 * does not match the plan: the image installs with `npm ci` and never resolves a new version.
 * @param {object} params
 * @param {object} params.plan - A complete {@link productDependencyPlanFactory} output.
 * @param {string} params.out - An absent or empty directory.
 * @param {object} params.source - The source of the build: an evidence stamp.
 * @param {string} [params.root] - Package root.
 * @returns {{out: string, files: number, lockfile: string}}
 * @memberof PackageBuilder
 */
const productImageContextFactory = ({
  plan,
  out,
  source,
  root = CLI_ROOT,
  packageJson = readManifest(nodePath.join(root, 'package.json')),
}) => {
  const stop = (message) => Object.assign(new Error(`[package] ${message}`), { expected: true });
  if (!plan.complete) throw stop(`the plan of ${plan.deployId} is not complete: read --plan`);
  const directory = nodePath.join(root, productImageDirectory(plan.deployId));
  for (const name of ['Dockerfile', 'package.json', 'package-lock.json'])
    if (!fs.existsSync(nodePath.join(directory, name))) throw stop(`${directory}/${name} does not exist: run --lock`);
  if (fs.existsSync(nodePath.join(directory, 'artifacts.json')))
    throw stop(`${directory}/artifacts.json exists: the catalog is its only source`);
  const manifest = readManifest(nodePath.join(directory, 'package.json'));
  const lock = readManifest(nodePath.join(directory, 'package-lock.json'));
  if (fs.existsSync(out) && fs.readdirSync(out).length > 0) throw stop(`${out} is not empty`);
  const vendored = packWorkspaceDependencies({ plan, root, packageJson, out });
  if (JSON.stringify(manifest.dependencies) !== JSON.stringify({ ...plan.dependencies, ...vendored }))
    throw stop(`${directory}/package.json does not match the plan of ${plan.deployId}: run --lock`);
  if (JSON.stringify(lock.packages?.['']?.dependencies) !== JSON.stringify(manifest.dependencies))
    throw stop(`${directory}/package-lock.json does not match its manifest: run --lock`);
  const record = [];
  for (const [name, spec] of Object.entries(vendored)) {
    const tarball = nodePath.join(out, spec.slice('file:'.length));
    if (lock.packages?.[`node_modules/${name}`]?.integrity !== fileIntegrity(tarball))
      throw stop(`${name} changed after its lockfile: run --lock`);
    record.push({ path: nodePath.relative(out, tarball), sha256: fileDigest(tarball) });
  }
  for (const file of plan.modules) {
    fs.copySync(nodePath.join(root, file), nodePath.join(out, file));
    record.push({ path: file, sha256: fileDigest(nodePath.join(root, file)) });
  }
  for (const name of fs.readdirSync(directory).sort()) {
    fs.copySync(nodePath.join(directory, name), nodePath.join(out, name));
    record.push({ path: name, sha256: fileDigest(nodePath.join(directory, name)) });
  }
  if (Object.keys(plan.artifacts ?? {}).length > 0) {
    fs.writeFileSync(nodePath.join(out, 'artifacts.json'), `${JSON.stringify(plan.artifacts, null, 2)}\n`);
    record.push({ path: 'artifacts.json', sha256: fileDigest(nodePath.join(out, 'artifacts.json')) });
  }
  fs.writeFileSync(
    nodePath.join(out, 'image-manifest.json'),
    `${JSON.stringify(
      {
        schemaVersion: 1,
        deployId: plan.deployId,
        source,
        plan: { schemaVersion: plan.schemaVersion, counts: plan.counts, sources: plan.sources },
        lockfile: {
          sha256: fileDigest(nodePath.join(directory, 'package-lock.json')),
          resolved: lockfileNames(lock).size,
        },
        files: record,
      },
      null,
      2,
    )}\n`,
  );
  return { out, files: record.length, lockfile: fileDigest(nodePath.join(directory, 'package-lock.json')) };
};

/**
 * The evidence of the package ownership of every dependency: the import groups that reach it, the CLI command
 * domains that load it, the modules that import it, the client configurations that copy it, and the shortest
 * chain by which the CLI loads it at startup. A domain is a `src/cli/<domain>.js` module, walked without the
 * aggregate `src/index.js` that imports every domain. It reads the graph only; ownership is a decision on top
 * of this evidence.
 * @param {object} [params]
 * @param {string} [params.root] - Package root.
 * @param {object} [params.packageJson] - Manifest; read from root otherwise.
 * @param {object[]} [params.catalogs] - Product catalogs; every one in the tree otherwise.
 * @param {string[]} [params.distSources] - Client configurations, relative to root; the conf manifest and
 *   every `conf.client.json` of the private configuration otherwise.
 * @returns {Promise<{groups: Record<string, number>, packages: Array<object>}>} Module count by group, and one
 *   record per package, sorted by name.
 * @memberof PackageBuilder
 */
const dependencyInventoryFactory = async ({
  root = CLI_ROOT,
  packageJson = readManifest(nodePath.join(root, 'package.json')),
  catalogs,
  distSources = ['underpost.config.js', ...fs.globSync('engine-private/conf/*/conf.client.json', { cwd: root })],
} = {}) => {
  const { inputs } = await importMetafileFactory({
    root,
    entryPoints: [...new Set(IMPORT_GROUPS.flatMap(({ entryPoints }) => entryPoints))],
  });
  const reaches = Object.fromEntries(
    IMPORT_GROUPS.map(({ name, entryPoints, startup }) => [
      name,
      importReachFactory(
        inputs,
        entryPoints.flatMap((pattern) => fs.globSync(pattern, { cwd: root })),
        { dynamic: !startup },
      ),
    ]),
  );
  const catalogPins = Object.assign(
    {},
    ...(catalogs ?? (await loadProductCatalogs(root))).map((catalog) => catalog.packageDependencies ?? {}),
  );
  const declared = {
    ...Object.fromEntries(Object.entries(catalogPins).map(([name, version]) => [name, { version, type: 'catalog' }])),
    ...Object.fromEntries(
      Object.entries(packageJson.devDependencies ?? {}).map(([name, version]) => [
        name,
        { version, type: 'devDependencies' },
      ]),
    ),
    ...Object.fromEntries(
      Object.entries(packageJson.dependencies ?? {}).map(([name, version]) => [
        name,
        { version, type: 'dependencies' },
      ]),
    ),
  };
  const dists = distPackagesFactory({ root, sources: distSources, declared: Object.keys(declared) });

  const names = new Set([
    ...Object.keys(declared),
    ...Object.keys(dists),
    ...Object.values(reaches).flatMap(({ packages }) => Object.keys(packages)),
  ]);
  const aggregates = new Set(['src/index.js', 'src/cli/index.js']);
  const domainReaches = fs
    .globSync('src/cli/*.js', { cwd: root })
    .filter((file) => !aggregates.has(file))
    .sort()
    .map((file) => [
      nodePath.basename(file, '.js'),
      importReachFactory(inputs, [file], { dynamic: true, stop: aggregates }).packages,
    ]);
  const startup = reaches['cli-startup'];
  const chainOf = (file) => {
    const chain = [];
    for (let current = file; current; current = startup.parents.get(current)) chain.unshift(current);
    return chain;
  };
  return {
    groups: Object.fromEntries(Object.entries(reaches).map(([name, { files }]) => [name, files.size])),
    packages: [...names].sort().map((name) => {
      const importers = [...new Set(Object.values(reaches).flatMap(({ packages }) => packages[name] ?? []))].sort();
      return {
        name,
        version: declared[name]?.version ?? '',
        declared: declared[name]?.type ?? 'none',
        groups: Object.keys(reaches).filter((group) => reaches[group].packages[name]),
        domains: domainReaches.filter(([, packages]) => packages[name]).map(([domain]) => domain),
        importers,
        dists: (dists[name] ?? []).sort(),
        startupChain: (startup.packages[name] ?? []).map(chainOf).sort((a, b) => a.length - b.length)[0] ?? [],
      };
    }),
  };
};

/**
 * Checks a manifest against the runtime import graph: every package the graph reaches
 * statically must be declared in `dependencies`, or be pinned by a product catalog for the
 * deploys that load its modules. A package reached only lazily is reported, not counted as a
 * violation.
 * @param {object} [params]
 * @param {string} [params.root] - Package root.
 * @param {object} [params.packageJson] - Manifest to check; read from root otherwise.
 * @param {object[]} [params.catalogs] - Product catalogs; every one in the tree otherwise.
 * @returns {Promise<{dependencies: number, devDependencies: number, runtime: string[], lazy: string[], misplaced: Array<{name: string, declaredIn: string, importers: string[]}>}>} Audit result.
 * @memberof PackageBuilder
 */
const auditRuntimeDependencies = async ({
  root = CLI_ROOT,
  packageJson = readManifest(nodePath.join(root, 'package.json')),
  catalogs,
} = {}) => {
  const { packages, lazyPackages } = await runtimeImportGraphFactory({ root });
  const dependencies = packageJson.dependencies ?? {};
  const devDependencies = packageJson.devDependencies ?? {};
  const catalogDependencies = Object.assign(
    {},
    ...(catalogs ?? (await loadProductCatalogs(root))).map((catalog) => catalog.packageDependencies ?? {}),
  );
  const declaredIn = (name) =>
    dependencies[name]
      ? 'dependencies'
      : catalogDependencies[name]
        ? 'catalog'
        : devDependencies[name]
          ? 'devDependencies'
          : 'none';
  const misplaced = Object.entries(packages)
    .map(([name, importers]) => ({ name, declaredIn: declaredIn(name), importers }))
    .filter(({ declaredIn: origin }) => origin !== 'dependencies' && origin !== 'catalog');
  return {
    dependencies: Object.keys(dependencies).length,
    devDependencies: Object.keys(devDependencies).length,
    runtime: Object.keys(packages),
    lazy: Object.keys(lazyPackages).map((name) => `${name} (${declaredIn(name)})`),
    misplaced,
  };
};

export {
  DEPLOY_CONF_ROOT,
  DEPLOY_MANIFEST_INDENT,
  IMPORT_GROUPS,
  PLAN_ROLES,
  RUNTIME_ENTRY_POINTS,
  STAGED_CLI_PACKAGE,
  auditRuntimeDependencies,
  buildDeployPackageJson,
  buildProductPackageJson,
  dependencyInventoryFactory,
  deployDependencySpecsFactory,
  deployPackageNameFactory,
  deployPackagePathFactory,
  deployStartScriptFactory,
  importMetafileFactory,
  importPackageNameFactory,
  importReachFactory,
  installDeployDependencies,
  lockProductImage,
  packageRepositoryFactory,
  productDevDependenciesFactory,
  productDependencyPlanFactory,
  productImageContextFactory,
  productImageDirectory,
  productImageManifestFactory,
  productPackageOptionsFactory,
  publishedProductPackageJson,
  renamePackage,
  runtimeImportGraphFactory,
  setPackageRepository,
  stageCliPackage,
  startupImportGraphFactory,
  stagePackageArchive,
  syncDeployPackages,
};
