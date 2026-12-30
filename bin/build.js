#! /usr/bin/env node

import { Command, Option } from 'commander';
import fs from 'fs-extra';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { getCapVariableName } from '../src/client/components/core/CommonJs.js';
import {
  getPathsSSR,
  publishWorkloadConfig,
  deploySourceRepoPath,
  syncDeployIdSources,
  syncDeployIdSourcesBack,
  buildTemplate,
  templateGitignoreFactory,
  updatePrivateEngineSourceRepo,
} from 'underpost/server/runtime/conf';
import { selectDeployIds } from 'underpost/server/network/router';
import { loadDeployCatalog } from '@underpostnet/runtime/catalog';
import { clientPublicTreesFactory } from '@underpostnet/runtime/routes';
import { SOURCE_CHANNELS, STAGED_CLI_PACKAGE } from '@underpostnet/runtime/release';
import { credentialFileToken, runGit } from '@underpostnet/runtime/git';
import {
  buildProductPackageJson,
  installDeployDependencies,
  lockDeployManifest,
  productPackageOptionsFactory,
} from 'underpost/server/build/package';
import {
  COVERAGE_BUNDLE_DIRECTORY,
  bundleCoverageReports,
  coverageReportCommand,
  deployCoverageReports,
} from 'underpost/server/build/coverage';
import { canonicalDocsClient, docsReferencesFactory, typedocOptionsFactory } from 'underpost/server/build/docs';
import { shellExec } from 'underpost/server/runtime/process';
import Underpost from 'underpost';

// The host environment this entrypoint publishes with, read through the domain that owns it
// rather than from a path: the durable source is one file per scope, and naming the pre-split
// file here left the build with no credentials at all once that file was retired.
for (const [key, value] of Object.entries(Underpost.host.read())) process.env[key] = value;

const logger = loggerFactory(import.meta);

const basePath = '../pwa-microservices-template';

/**
 * Assembles a single deploy id's public template under {@link basePath}: pulls in
 * its deploy-id-specific public sources, then mirrors the APIs, client components,
 * SSR assets, manifests, and packaging declared by its conf into the template repo.
 * @param {string} confName - A concrete deploy id (e.g. `dd-prototype`).
 * @param {object} options
 * @param {boolean} [options.force=false] - Pulls the source repo before the sync.
 * @param {string} options.channel - Source channel of the source repo: `public` or `private`.
 */
const buildDeployTemplate = async (confName, { force = false, channel }) => {
  const repoName = Underpost.repo.engineSourceRepoFactory(confName);
  const sourceRepoName = Underpost.repo.engineSourceRepoFactory(confName, channel);
  const catalog = await loadDeployCatalog(confName);
  const { sourcePaths } = catalog;

  if (sourcePaths.length) {
    Underpost.repo.sparseCheckoutDirectory(`conf/${confName}`);
    // Only a path neither tree holds needs the repo: one the engine holds is mirrored out.
    // --force pulls regardless, to bring the repo up to date before the mirror.
    if (
      force ||
      sourcePaths.some((path) => !fs.existsSync(path) && !fs.existsSync(deploySourceRepoPath(sourceRepoName, path)))
    )
      Underpost.repo.pullSourceRepo(sourceRepoName);
  }
  syncDeployIdSources(sourceRepoName, sourcePaths);

  const confDir = `./engine-private/conf/${confName}`;
  const deployConf = {
    server: JSON.parse(fs.readFileSync(`${confDir}/conf.server.json`, 'utf8')),
    client: JSON.parse(fs.readFileSync(`${confDir}/conf.client.json`, 'utf8')),
    ssr: JSON.parse(fs.readFileSync(`${confDir}/conf.ssr.json`, 'utf8')),
  };

  for (const host of Object.keys(deployConf.server)) {
    for (const path of Object.keys(deployConf.server[host])) {
      const { apis, ws } = deployConf.server[host][path];
      if (apis)
        for (const api of apis) {
          const apiSrc = `./src/api/${api}`;
          if (fs.existsSync(apiSrc)) {
            logger.info(`Build`, apiSrc);
            fs.copySync(apiSrc, `${basePath}/src/api/${api}`);
          }
          const serviceSrc = `./src/client/services/${api}`;
          if (fs.existsSync(serviceSrc)) {
            logger.info(`Build`, serviceSrc);
            fs.copySync(serviceSrc, `${basePath}/src/client/services/${api}`);
          }
        }

      if (ws && ws !== 'core' && ws !== 'default') {
        fs.copySync(`./src/ws/${ws}`, `${basePath}/src/ws/${ws}`);
      }
    }
  }

  for (const client of Object.keys(deployConf.client)) {
    const capName = getCapVariableName(client);
    for (const component of Object.keys(deployConf.client[client].components ?? {})) {
      const originPath = `./src/client/components/${component}`;
      if (fs.existsSync(originPath)) {
        logger.info(`Build`, originPath);
        fs.copySync(originPath, `${basePath}/src/client/components/${component}`);
      }
    }
    {
      const originPath = `./src/client/${capName}.index.js`;
      if (fs.existsSync(originPath)) {
        logger.info(`Build`, originPath);
        fs.copyFileSync(originPath, `${basePath}/src/client/${capName}.index.js`);
      }
    }
    // The documents and the TypeDoc readme the client docs build reads.
    const { docs } = deployConf.client[client];
    for (const originPath of [...docsReferencesFactory(docs), docs?.typedoc?.readme].filter(Boolean)) {
      if (!fs.existsSync(originPath)) continue;
      fs.copySync(originPath, `${basePath}/${originPath}`);
    }
  }

  for (const publicId of clientPublicTreesFactory(deployConf.client)) {
    const originPath = `./src/client/public/${publicId}`;
    if (fs.existsSync(originPath)) {
      logger.info(`Build`, originPath);
      fs.copySync(originPath, `${basePath}/src/client/public/${publicId}`);
    }
  }

  for (const client of Object.keys(deployConf.ssr)) {
    const ssrPaths = getPathsSSR(deployConf.ssr[client]);
    for (const originPath of ssrPaths) {
      if (fs.existsSync(originPath)) {
        logger.info(`Build`, originPath);
        fs.copySync(originPath, `${basePath}/${originPath}`);
      }
    }
  }

  if (!fs.existsSync(`${basePath}/.github/workflows`))
    fs.mkdirSync(`${basePath}/.github/workflows`, { recursive: true });

  const sourcePackageJson = JSON.parse(fs.readFileSync(`./package.json`, 'utf8'));
  const basePackageJson = JSON.parse(fs.readFileSync(`${basePath}/package.json`, 'utf8'));

  // A product resolves dependencies from its own lockfile, and the staged CLI package is a local
  // image-build input: the template carries neither.
  const assembled = (src) => {
    const entries = src.split('/');
    return !entries.includes('node_modules') && entries.at(-1) !== STAGED_CLI_PACKAGE;
  };
  const copyTemplatePaths = () => {
    for (const path of catalog.templatePaths) fs.copySync(`.${path}`, `${basePath}${path}`, { filter: assembled });
  };

  // The manifest a product publishes is its catalog's declaration, resolved the same way for
  // every product: only the files a product places in the template are its own business.
  const packageOptions = productPackageOptionsFactory({ catalog, engineDependencies: sourcePackageJson.dependencies });

  switch (confName) {
    case 'dd-cyberia': {
      fs.copyFileSync(
        `./.github/workflows/publish.cyberia.ci.yml`,
        `${basePath}/.github/workflows/publish.cyberia.ci.yml`,
      );
      fs.writeFileSync(`${basePath}/bin/index.js`, fs.readFileSync(`./bin/cyberia.js`, 'utf8'), 'utf8');
      // Canonical Cyberia doc; engine-cyberia/README.md is a generated copy — never hand-edited.
      fs.writeFileSync(`${basePath}/README.md`, fs.readFileSync(`./src/projects/cyberia/readme.md`, 'utf8'), 'utf8');
      copyTemplatePaths();
      break;
    }
    default:
      copyTemplatePaths();
      break;
  }

  const packageJson = buildProductPackageJson({
    basePackageJson,
    sourcePackageJson,
    catalog,
    confName,
    repositoryName: repoName,
    ...packageOptions,
  });
  fs.writeFileSync(`${basePath}/package.json`, JSON.stringify(packageJson, null, 4), 'utf8');
  // The catalog adds packages the engine lockfile does not hold: `npm ci` needs the lockfile of this manifest.
  lockDeployManifest({ manifestPath: `${basePath}/package.json` });
  if (fs.existsSync(`./deploy/${confName}`))
    fs.copySync(`./deploy/${confName}`, `${basePath}/deploy/${confName}`, {
      overwrite: true,
    });

  fs.copyFileSync(`./.github/workflows/${repoName}.ci.yml`, `${basePath}/.github/workflows/${repoName}.ci.yml`);
  if (fs.existsSync(`./.github/workflows/docker-image.${repoName}.ci.yml`))
    fs.copyFileSync(
      `./.github/workflows/docker-image.${repoName}.ci.yml`,
      `${basePath}/.github/workflows/docker-image.${repoName}.ci.yml`,
    );
  if (fs.existsSync(`./.github/workflows/docker-image.${repoName}.dev.ci.yml`))
    fs.copyFileSync(
      `./.github/workflows/docker-image.${repoName}.dev.ci.yml`,
      `${basePath}/.github/workflows/docker-image.${repoName}.dev.ci.yml`,
    );
  fs.copyFileSync(`./.github/workflows/${repoName}.cd.yml`, `${basePath}/.github/workflows/${repoName}.cd.yml`);

  // The template carries the engine default config; a product overwrites it in place with the
  // options its canonical client declares, so the product repo holds one root typedoc config.
  const canonicalClient = canonicalDocsClient(deployConf.client);
  if (canonicalClient) {
    const typedocOptions = typedocOptionsFactory({ docs: deployConf.client[canonicalClient].docs });
    if (typedocOptions) {
      logger.info('Build typedoc config', { client: canonicalClient, to: `${basePath}/typedoc.json` });
      fs.writeFileSync(`${basePath}/typedoc.json`, JSON.stringify(typedocOptions, null, 2), 'utf8');
    }
  }

  if (fs.existsSync(`./manifests/deployment/${confName}-development`))
    fs.copySync(
      `./manifests/deployment/${confName}-development`,
      `${basePath}/manifests/deployment/${confName}-development`,
    );

  fs.copyFileSync(`./manifests/deployment/${confName}-development/proxy.yaml`, `${basePath}/proxy.yaml`);
  fs.copyFileSync(`./manifests/deployment/${confName}-development/deployment.yaml`, `${basePath}/deployment.yaml`);
  const pvPvcPath = `./manifests/deployment/${confName}-development/pv-pvc.yaml`;
  if (fs.existsSync(pvPvcPath)) fs.copyFileSync(pvPvcPath, `${basePath}/pv-pvc.yaml`);

  if (fs.existsSync(`./src/ws/${confName.split('-')[1]}`)) {
    fs.copySync(`./src/ws/${confName.split('-')[1]}`, `${basePath}/src/ws/${confName.split('-')[1]}`);
  }
  fs.writeFileSync(`${basePath}/.gitignore`, templateGitignoreFactory());

  // Process catalog copies — each [src, dest] pair is copied from engine root to the template target.
  if (catalog.copies && catalog.copies.length) {
    for (const [src, dest] of catalog.copies) {
      if (fs.existsSync(src)) {
        logger.info(`Build copy`, `${src} -> ${dest}`);
        fs.copySync(src, `${basePath}/${dest.replace(/^\.\//, '')}`, { filter: assembled });
      }
    }
  }

  // Process catalog moves — each [src, dest] pair is moved from engine src to template dest.
  if (catalog.moves && catalog.moves.length) {
    for (const [src, dest] of catalog.moves) {
      if (fs.existsSync(src)) {
        logger.info(`Build move`, `${src} -> ${dest}`);
        fs.moveSync(src, `${basePath}/${dest.replace(/^\.\//, '')}`, { overwrite: true });
      }
    }
  }
};

/**
 * The coverage reports a deploy id's conf declares, as {@link deployCoverageReports} reads them.
 * The conf is fetched when this checkout does not carry it yet: a CI runner builds from a bare
 * engine tree, and a deploy without source moves never pulls its conf through the assembly.
 * @param {string} deployId - A concrete deploy id.
 * @returns {Array<{id: string, suite?: string, path?: string}>}
 */
const deployReports = (deployId) => {
  Underpost.repo.sparseCheckoutDirectory(`conf/${deployId}`);
  return deployCoverageReports(
    JSON.parse(fs.readFileSync(`./engine-private/conf/${deployId}/conf.client.json`, 'utf8')),
  );
};

/**
 * Runs, once each, the test suites the deploy ids' coverage reports name. A product suite
 * imports the modules its catalog pins, so those dependencies are installed into this
 * checkout first — the same install a product deploy performs before it builds — and the run names those products.
 * @param {string[]} deployIds - Concrete deploy ids.
 */
const runDeployCoverage = async (deployIds) => {
  const suites = new Set();
  const products = [];
  for (const deployId of deployIds) {
    if ((await installDeployDependencies(deployId)).length) products.push(deployId);
    for (const { suite } of deployReports(deployId)) if (suite) suites.add(suite);
  }
  const context = products.length ? ` --product-context ${products.join(',')}` : '';
  for (const suite of suites) shellExec(`${coverageReportCommand({ suite })}${context}`);
};

/**
 * Carries this build stage's coverage HTML reports into the assembled template, so every
 * container started from the published source serves them instead of generating one.
 * @param {string} deployId - A concrete deploy id.
 */
const bundleDeployCoverage = (deployId) => {
  for (const { id, bundled, from, to } of bundleCoverageReports(deployReports(deployId), basePath)) {
    if (bundled) logger.info('Build coverage artifact', { id, from, to });
    else
      logger.warn('No coverage report to bundle; the deploy will publish the unavailable page', {
        id,
        hint: 'node bin/build <deploy-id> --coverage',
        to,
      });
  }
};

const program = new Command();

program
  .name('build')
  .description('Assemble deploy id public templates and sync their private configuration repos.')
  .argument('[conf-name]', 'Deploy id or comma-separated list.')
  .argument('[env]', 'Environment label (informational; kept for CI invocation compatibility).')
  .option('--all', 'Every deploy id of dd.routes, instead of <conf-name>.')
  .option(
    '--conf',
    'Publish the runtime configuration of each deploy id to its private configuration repository and exit: an explicit Git write. The repository becomes the allowlisted projection of engine-private HEAD; a credential refuses it.',
  )
  .option(
    '--no-template-rebuild',
    'Skip the from-scratch base template reconstruction before assembly (assemble onto the existing template).',
  )
  .option(
    '--coverage',
    `Run the test suites the deploy ids' coverage reports name before assembly, so the artifact carries current ${COVERAGE_BUNDLE_DIRECTORY} reports.`,
  )
  .option(
    '--no-coverage',
    'Run no test suite: bundle the reports the run directories already hold, and none where they hold none.',
  )
  .option(
    '--source-sync',
    'After assembling each deploy id, replace the branch tip of its existing private source repo (underpostnet/engine-<id>-private) with the projection: a Git write to that repository only, never a repository creation or rename. Refuses --channel public: CI writes public sources from merged pull requests. Implies --coverage unless --no-coverage.',
    false,
  )
  .option(
    '--dry-run',
    'With --source-sync or --conf: stage and scan each projection, then print its receipt (remote head, added, modified and removed paths). Push nothing.',
    false,
  )
  .option(
    '--expect-head <commit>',
    'With --source-sync or --conf and one deploy id: publish only while the remote branch holds this commit, the remote head of the reviewed dry run; `empty` for a first publication to a branch that does not exist.',
  )
  .option(
    '--branch <branch>',
    'With --source-sync or --conf: the branch channel to publish to, instead of main. `private-release plan --branch` reads the same branch.',
  )
  .addOption(
    new Option(
      '--channel <channel>',
      'Source channel of each deploy id source repo beside the engine: public (../engine-<id>) or private (../engine-<id>-private).',
    )
      .choices(SOURCE_CHANNELS)
      .default('private'),
  )
  .option(
    '--force',
    'Always pull each deploy id source repo before syncing its catalog sourcePaths, instead of only when a path is missing from both trees.',
    false,
  )
  .option(
    '--sync-sources',
    'Copy each deploy id catalog sourcePaths entry from this tree to its source repo and exit (no template assembly). The engine ignores these paths, so the change is reviewed and committed there.',
    false,
  )
  .action(async (confName, env, options) => {
    if (options.sourceSync && options.channel !== 'private')
      throw new Error('--source-sync writes the private channel only: give --channel private');
    if (options.sourceSync) {
      const dirty = runGit(['status', '--porcelain=v1', '--untracked-files=all'], { cwd: process.cwd() })
        .stdout.split('\n')
        .filter(Boolean);
      if (dirty.length) {
        for (const line of dirty) logger.error(`uncommitted: ${line}`);
        throw new Error(
          `--source-sync publishes committed source only: commit the ${dirty.length} paths on a local branch`,
        );
      }
    }
    const deployList = selectDeployIds({ deployList: confName, all: options.all });
    if (options.expectHead !== undefined && deployList.length !== 1)
      throw new Error('--expect-head names the remote head of one deploy id');
    const publication = {
      dryRun: options.dryRun,
      expectHead: options.expectHead,
      branch: options.branch,
      ...(options.conf || options.sourceSync ? { token: credentialFileToken('source-write') } : {}),
    };
    logger.info('Build repository', { basePath, deployList, conf: !!options.conf, channel: options.channel });

    if (options.conf) {
      for (const deployId of deployList)
        console.log(JSON.stringify(await publishWorkloadConfig(deployId, publication)));
      return;
    }

    if (options.syncSources) {
      for (const deployId of deployList) {
        const sourceRepoName = Underpost.repo.engineSourceRepoFactory(deployId, options.channel);
        const { sourcePaths } = await loadDeployCatalog(deployId);
        if (!sourcePaths.length) {
          logger.warn('No sourcePaths declared; nothing to sync back', { deployId });
          continue;
        }
        const mirrored = syncDeployIdSourcesBack(sourceRepoName, sourcePaths);
        for (const repoPath of mirrored) logger.info('Build sync source', repoPath);
        if (mirrored.length !== sourcePaths.length)
          logger.warn('Some declared sources are not in this tree and were left as they are in the source repo', {
            deployId,
            sourceRepoName,
            hint: `node bin/build ${deployId} --channel ${options.channel}`,
            skipped: sourcePaths.length - mirrored.length,
          });
      }
      return;
    }

    // Tests run here, in the build stage, and once per declared suite: the artifact carries
    // each report so no container ever has to produce its own. A source a deploy runs carries
    // the reports of its own run unless --no-coverage; a plain template assembly runs no tests.
    if (!options.dryRun && (options.coverage ?? options.sourceSync)) await runDeployCoverage(deployList);

    for (const deployId of deployList) {
      // Reconstruct the base template from 0 before each deploy id so neither a previous
      // build run nor the deploy id assembled before this one leaks into it. Opt out with
      // --no-template-rebuild.
      if (options.templateRebuild) await buildTemplate({ toPath: basePath });
      await buildDeployTemplate(deployId, { force: options.force, channel: options.channel });
      bundleDeployCoverage(deployId);
      if (options.sourceSync) console.log(JSON.stringify(await updatePrivateEngineSourceRepo(deployId, publication)));
    }
  });

await program.parseAsync();
