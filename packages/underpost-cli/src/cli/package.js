/**
 * Package domain: the manifests a deploy id owns.
 *
 * Every generated `package.json` in the project comes from one builder,
 * {@link module:packages/underpost-cli/src/server/build/package.js}: a deploy id's own manifest under
 * `engine-private/conf/<deploy-id>/`, the standalone product CLI's, and the copy published with
 * a product's instances. This domain is the operator surface over that builder — the place a
 * person or a workflow asks for those manifests by deploy id, rather than each build script
 * merging dependency maps its own way.
 *
 * What a deploy adds to the engine's manifest is declared in its product catalog
 * (`packageName`, `packageBin`, `packageDependencies`, `packageScripts`); a deploy id without a
 * catalog is the engine manifest under its own identity, which is the default and needs no
 * declaration.
 * @module packages/underpost-cli/src/cli/package.js
 * @namespace UnderpostPackage
 */

import fs from 'fs-extra';
import nodePath from 'node:path';
import { evidenceStampFactory } from '../server/build/evidence.js';
import { loggerFactory, routeLogsToStderr } from '@underpostnet/runtime/logging';
import { loadDeployCatalog, loadProductCatalogs } from '@underpostnet/runtime/catalog';
import {
  DEPLOY_MANIFEST_INDENT,
  buildDeployPackageJson,
  dependencyInventoryFactory,
  deployPackagePathFactory,
  imageTargetFactory,
  installCatalogDependencies,
  lockDeployManifest,
  lockProductImages,
  productDependencyPlanFactory,
  productImageContextFactory,
  renamePackage,
  runtimeMapFactory,
  setPackageRepository,
  stageCliPackage,
  syncDeployPackages,
} from '../server/build/package.js';
import { importEdgeInventoryFactory } from '../server/release/import-edges.js';
import { configuredDeployIds } from '../server/release/lifecycle.js';
import { currentWorkloadImages, manifestSwitchPlan } from '../server/release/manifest-switch.js';
import { packageChannelFactory } from '../server/release/package-channel.js';
import {
  exportPackageProjection,
  lockPackageProjection,
  projectionBoundaryFactory,
} from '../server/release/package-projection.js';
import { routeImageContext } from '../server/release/route-repositories.js';
import { storageRootsFactory } from '@underpostnet/runtime/storage';
import Underpost from '../index.js';
import { textTable } from '../server/runtime/list-output.js';
import { requireWorkspaceModule } from '../server/runtime/workspace-contract.js';

const logger = loggerFactory(import.meta);

/** The deploy ids of a `[deploy-id]` argument: a comma-separated list, or every configured deploy id. */
const deployIdsOf = (deployId, root) => {
  const ids = `${deployId ?? ''}`
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  for (const id of ids) if (!/^dd-[a-z0-9-]+$/.test(id)) throw new Error(`[package] invalid deploy id '${id}'`);
  return ids.length > 0 ? ids : configuredDeployIds(root);
};

/**
 * @class UnderpostPackage
 * @description Generates the package manifests a deploy id owns, and installs what its catalog pins.
 * @memberof UnderpostPackage
 */
class UnderpostPackage {
  static API = {
    /**
     * Packs the Underpost CLI package into a directory as the archive an image build context carries.
     * @param {string} dir
     * @param {{json?: boolean}} [options] - `json` prints `{"archive": <path>}`.
     * @returns {string} The archive.
     * @memberof UnderpostPackage
     */
    stageCli(dir, options = {}) {
      if (options.json) routeLogsToStderr();
      const archive = stageCliPackage(nodePath.resolve(dir));
      console.log(options.json ? JSON.stringify({ archive }) : archive);
      return archive;
    },

    /**
     * Writes the package manifest of one deploy id under its product identity: the bin map of its catalog over the
     * engine's. With `lockfile`, its lockfile beside it too; nothing else changes.
     * @param {string} deployId
     * @param {string} file
     * @param {{lockfile?: boolean}} [options]
     * @returns {Promise<object>} The manifest.
     * @memberof UnderpostPackage
     */
    async writeManifest(deployId, file, options = {}) {
      if (!deployId || deployId.includes(',')) throw new Error('[package] --write-manifest needs one deploy id');
      const manifest = buildDeployPackageJson({
        deployId,
        enginePackageJson: fs.readJsonSync('./package.json'),
        catalog: await loadDeployCatalog(deployId),
        currentPackageJson: fs.readJsonSync(deployPackagePathFactory(deployId)),
        productIdentity: true,
      });
      fs.outputFileSync(file, `${JSON.stringify(manifest, null, DEPLOY_MANIFEST_INDENT)}\n`);
      console.log(file);
      if (options.lockfile) console.log(lockDeployManifest({ manifestPath: file }).lockfile);
      return manifest;
    },

    /**
     * @method callback
     * @description Runs the requested package operations for a deploy id, or for every deploy id
     * in the private configuration tree when none is named. With no operation selected, `--sync`
     * is what the command is for and is what it does.
     * @param {string} [deployId] - Deploy id to act on; every deploy id with a manifest otherwise.
     * @param {object} [options] - Command options.
     * @param {boolean} [options.sync] - Regenerate the deploy manifests from the engine's and the catalog.
     * @param {boolean} [options.install] - Install the pinned dependencies of the named deploys into this checkout; a
     *   run that names none is refused.
     * @param {string} [options.rename] - Rename this checkout's package, manifest and lockfile together.
     * @param {string} [options.setRepo] - Point this checkout's package at a repository.
     * @param {boolean} [options.dryRun] - Resolve what `--sync` would write without writing it.
     * @returns {Promise<{synced: Array<object>, installed: string[], renamed: string, repository: object}>} What the run resolved.
     * @memberof UnderpostPackage
     */
    async callback(deployId = '', options = {}) {
      if (options.stageCli) return UnderpostPackage.API.stageCli(options.stageCli, options);
      if (options.writeManifest) return UnderpostPackage.API.writeManifest(deployId, options.writeManifest, options);
      if (options.dependencyInventory) return UnderpostPackage.API.dependencyInventory(options);
      if (options.boundary) return UnderpostPackage.API.boundary(options.boundary, options);
      if (options.edges) return UnderpostPackage.API.edges(options);
      if (options.export) return UnderpostPackage.API.exportProjection(options.export, options);
      if (options.applicationTemplate) {
        const { packApplicationTemplate } = await import('../server/release/application-template.js');
        const { archive, manifest } = await packApplicationTemplate({
          root: process.cwd(),
          out: nodePath.resolve(options.applicationTemplate),
          version: options.templateVersion || requireWorkspaceModule('catalog').TEMPLATE_VERSION,
        });
        console.log(
          options.json
            ? JSON.stringify(manifest, null, 2)
            : `${archive}: ${manifest.files.length} files, ${manifest.digest}`,
        );
        return manifest;
      }
      if (options.lockPackage) {
        const result = lockPackageProjection({ root: process.cwd(), id: options.lockPackage });
        console.log(
          options.json
            ? JSON.stringify(result, null, 2)
            : `${options.lockPackage}: ${result.lockfile} (${result.resolved} packages, sha256 ${result.sha256})`,
        );
        return result;
      }
      if (options.lock) return UnderpostPackage.API.lockImages(deployId, options);
      if (options.plan || options.imageContext) return UnderpostPackage.API.dependencyPlan(deployId, options);
      if (options.runtimeMap) return UnderpostPackage.API.runtimeMap(deployId, options);
      if (options.switchPlan) return UnderpostPackage.API.switchPlan(deployId, options);
      const deployIds = `${deployId ?? ''}`
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean);
      const install = options.install === true;
      if (install && !deployIds.length)
        throw new Error(
          '[package] --install needs the deploy id whose pins it installs: package <deploy-id> --install. ' +
            'The Core CLI installs with npm ci, and a private release installs its own with prepare-context',
        );
      const rename = `${options.rename ?? ''}`.trim();
      const setRepo = `${options.setRepo ?? ''}`.trim();
      const sync = options.sync === true || !(install || rename || setRepo);

      const synced = sync ? await syncDeployPackages({ deployIds, dryRun: options.dryRun === true }) : [];

      const installed = [];
      if (install) {
        const catalogs = await Promise.all(
          deployIds.map(async (id) => ({ ...(await loadDeployCatalog(id)), deployId: id })),
        );
        installed.push(...installCatalogDependencies(catalogs));
      }

      const renamed = rename ? renamePackage({ name: rename }).name : '';
      const { repository } = setRepo
        ? setPackageRepository({ slug: Underpost.repo.repoSlugFactory(setRepo) })
        : { repository: null };

      logger.info('Package operations complete', {
        deployIds: deployIds.length > 0 ? deployIds : 'all',
        synced: synced.map(({ deployId: id, name }) => `${id} → ${name}`),
        installed,
        renamed: renamed || null,
        repository: repository?.url ?? null,
        dryRun: options.dryRun === true,
      });
      return { synced, installed, renamed, repository };
    },

    /**
     * Prints the boundary of a package projection: its forbidden imports by target, its allowed public imports by
     * package and its computed imports. Reads only.
     * @param {string} id - `underpost` or `pwa-builder`.
     * @param {{json?: boolean}} [options]
     * @returns {Promise<object>}
     * @memberof UnderpostPackage
     */
    async boundary(id, options = {}) {
      const boundary = await projectionBoundaryFactory({ root: process.cwd(), id });
      console.log(
        options.json
          ? JSON.stringify({ evidence: evidenceStampFactory(), ...boundary }, null, 2)
          : [
              `${id}: ${boundary.modules} modules, ${boundary.edges.length} forbidden imports`,
              ...Object.entries(boundary.targets)
                .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
                .map(([target, count]) => `  ${String(count).padStart(3)} ${target}`),
              `Allowed public imports: ${Object.keys(boundary.packages).length} packages`,
              ...Object.entries(boundary.packages).map(([name, count]) => `  ${String(count).padStart(3)} ${name}`),
              `Computed imports (resolved at run time): ${boundary.computed.join(', ') || 'none'}`,
            ].join('\n'),
      );
      return boundary;
    },

    /**
     * Prints the import edges between the owners of the checkout: the totals by direction, the forbidden edges and
     * the modules that compute an import. Reads only.
     * @param {{json?: boolean}} [options]
     * @returns {Promise<object>}
     * @memberof UnderpostPackage
     */
    async edges(options = {}) {
      const root = process.cwd();
      const inventory = await importEdgeInventoryFactory({ root, catalogs: await loadProductCatalogs(root) });
      const forbidden = inventory.edges.filter((edge) => edge.forbidden);
      console.log(
        options.json
          ? JSON.stringify({ evidence: evidenceStampFactory(), ...inventory }, null, 2)
          : [
              `${inventory.modules} modules, ${inventory.edges.length} edges between owners, ${forbidden.length} forbidden`,
              ...Object.entries(inventory.totals).map(
                ([direction, { edges, forbidden, phases }]) =>
                  `  ${direction.padEnd(30)} ${String(edges).padStart(4)} edges, ${String(forbidden).padStart(3)} forbidden ` +
                  JSON.stringify(phases),
              ),
              'Forbidden:',
              ...forbidden.map(
                ({ fromFile, resolvedFile, classification }) => `  ${fromFile} -> ${resolvedFile} (${classification})`,
              ),
              `Computed imports: ${inventory.computed.map(({ file }) => file).join(', ') || 'none'}`,
            ].join('\n'),
      );
      return inventory;
    },

    /**
     * Writes the tree of the repository of a package projection outside the checkout: no remote, no commit. In a
     * workflow run, its record names the run; anywhere else it is a preview.
     * @param {string} id - `underpost`, `underpost-runtime` or `pwa-builder`.
     * @param {{out?: string, json?: boolean}} [options]
     * @returns {object}
     * @memberof UnderpostPackage
     */
    exportProjection(id, options = {}) {
      const out = options.out
        ? nodePath.resolve(options.out)
        : nodePath.join(storageRootsFactory().stateRoot, 'projections', `${id}-${Date.now()}`);
      const { GITHUB_RUN_ID, GITHUB_SERVER_URL, GITHUB_REPOSITORY } = process.env;
      const run = GITHUB_RUN_ID
        ? { id: GITHUB_RUN_ID, url: `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}` }
        : undefined;
      const result = exportPackageProjection({ root: process.cwd(), id, out, toolVersion: Underpost.version, run });
      console.log(
        options.json
          ? JSON.stringify(result.export, null, 2)
          : `${result.export.repository.public} (${result.export.packages.map(({ name }) => name).join(', ')}): ` +
              `${result.files} files in ${result.out}; no remote, no commit`,
      );
      return result;
    },

    /**
     * Prints the ownership evidence of every dependency: the import groups that reach it, its importers,
     * the client configurations that copy it, and how the CLI loads it at startup. Reads only.
     * @param {object} [options] - Command options.
     * @param {boolean} [options.json] - Print the inventory as JSON.
     * @returns {Promise<{groups: Record<string, number>, packages: Array<object>}>} The inventory.
     * @memberof UnderpostPackage
     */
    async dependencyPlan(deployId, options = {}) {
      if (!/^dd-[a-z0-9-]+$/.test(`${deployId ?? ''}`))
        throw new Error(`[package] --plan takes one deploy id: '${deployId ?? ''}'`);
      const plan = await productDependencyPlanFactory({ deployId, catalog: await loadDeployCatalog(deployId) });
      if (options.imageContext) {
        const target = { out: nodePath.resolve(options.imageContext), source: evidenceStampFactory() };
        const context =
          plan.routes === 'image'
            ? await routeImageContext({
                ...target,
                deployId,
                dockerfile: plan.image.dockerfile,
                root: process.cwd(),
              })
            : productImageContextFactory({ ...target, plan });
        console.log(
          options.json
            ? JSON.stringify(context, null, 2)
            : context.lockfile
              ? `${deployId}: ${context.files} files in ${context.out} (lockfile sha256 ${context.lockfile})`
              : `${deployId}: ${context.files} sources in ${context.out}`,
        );
        return context;
      }
      const manifestPath = deployPackagePathFactory(deployId);
      const current = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')).dependencies : {};
      const diff = {
        manifest: manifestPath,
        kept: Object.keys(plan.dependencies).filter((name) => current?.[name]),
        added: Object.keys(plan.dependencies).filter((name) => !current?.[name]),
        removed: Object.keys(current ?? {}).filter((name) => !plan.dependencies[name]),
      };
      if (options.json) {
        console.log(JSON.stringify({ evidence: evidenceStampFactory(), ...plan, diff }, null, 2));
        return { ...plan, diff };
      }
      const width = Math.max(...plan.packages.map(({ name }) => name.length), 4);
      console.log(
        [
          `${deployId}: ${Object.keys(plan.dependencies).length} dependencies from ${plan.entryPoints.join(', ')}`,
          ...plan.packages.map(
            ({ name, version, roles, native, importers }) =>
              `  ${name.padEnd(width)}  ${(version || 'UNDECLARED').padEnd(10)}  ${roles.join(',')}` +
              `${native ? ' native' : ''}  ${importers[0] ?? ''}`,
          ),
          `System tools: ${plan.systemTools.map(({ name }) => name).join(', ') || 'none declared'}`,
          `Against ${diff.manifest}: ${diff.kept.length} kept, ${diff.added.length} added, ${diff.removed.length} ` +
            `removed${diff.removed.length ? ` (${diff.removed.join(' ')})` : ''}. Nothing written.`,
        ].join('\n'),
      );
      return { ...plan, diff };
    },

    /**
     * Writes the manifest and the lockfile of product images from their plans.
     * @param {string} [deployId] - A deploy id or a comma-separated list; every configured deploy id whose image has a
     *   lockfile otherwise.
     * @param {{json?: boolean}} [options]
     * @returns {Promise<object[]>} One entry per image.
     * @memberof UnderpostPackage
     */
    async lockImages(deployId = '', options = {}) {
      const root = process.cwd();
      const plans = [];
      for (const id of deployIdsOf(deployId, root)) {
        const catalog = await loadDeployCatalog(id);
        const { directory } = imageTargetFactory(id, catalog, root);
        if (deployId || (directory && fs.existsSync(nodePath.join(root, directory, 'package-lock.json'))))
          plans.push(await productDependencyPlanFactory({ deployId: id, catalog, root }));
      }
      const images = lockProductImages({ plans, root });
      console.log(
        options.json
          ? JSON.stringify({ evidence: evidenceStampFactory(), images }, null, 2)
          : images
              .map(
                ({ deployId: id, manifest, lockfile, resolved, sha256, overrides }) =>
                  `${id}: ${manifest} and ${lockfile} (${resolved} packages, sha256 ${sha256})` +
                  `${overrides.length ? `; overrides ${overrides.join(', ')}` : ''}`,
              )
              .join('\n'),
      );
      return images;
    },

    /**
     * Prints the runtime map of deploy ids, generated from their catalogs, beside the images their current workload
     * manifests start. Reads only.
     * @param {string} [deployId] - A deploy id or a comma-separated list; every configured deploy id otherwise.
     * @param {{json?: boolean}} [options]
     * @returns {Promise<object[]>} One row per deploy id.
     * @memberof UnderpostPackage
     */
    async runtimeMap(deployId = '', options = {}) {
      const root = process.cwd();
      const deployIds = deployIdsOf(deployId, root);
      const { imageRegistry } = packageChannelFactory();
      const rows = (await runtimeMapFactory({ deployIds, root, imageRegistry })).map((row) => ({
        ...row,
        current: currentWorkloadImages({ root, deployId: row.deployId, runtime: row.runtime }),
      }));
      if (options.json) {
        console.log(JSON.stringify({ evidence: evidenceStampFactory(), rows }, null, 2));
        return rows;
      }
      console.log(
        rows
          .flatMap((row) => [
            `${row.deployId}  ${row.runtime}  image ${row.image.repository}  (${row.catalog})`,
            `  entry ${row.entryPoints.join(', ')}; Dockerfile ${row.image.dockerfile}`,
            `  lockfile ${row.lockfile.path} ${row.lockfile.sha256 ? row.lockfile.sha256.slice(0, 12) : 'ABSENT'} ` +
              `${row.lockfile.matchesPlan ? 'matches the plan' : 'DOES NOT MATCH THE PLAN'}; ${row.dependencies} dependencies`,
            ...row.vendored.map(
              ({ name, version, status, source }) =>
                `  vendored ${name}@${version} ${status.toUpperCase()}` +
                (source.dirty ? ` (uncommitted changes in ${source.directory})` : ''),
            ),
            `  system tools ${row.systemTools.join(', ') || 'none'}; artifacts ${row.artifacts.join(', ') || 'none'}`,
            `  current manifests start ${row.current.images.join(', ') || 'nothing'} (${row.current.paths.length} file(s))`,
          ])
          .join('\n'),
      );
      return rows;
    },

    /**
     * Writes the manifest switch plan of deploy ids into a directory outside the checkout. Reads the generated
     * manifests; applies nothing.
     * @param {string} [deployId] - A deploy id or a comma-separated list; every configured deploy id otherwise.
     * @param {{switchPlan: string, json?: boolean}} options
     * @returns {Promise<object[]>} One plan per deploy id.
     * @memberof UnderpostPackage
     */
    async switchPlan(deployId = '', options = {}) {
      const root = process.cwd();
      const out = nodePath.resolve(options.switchPlan);
      if (out === root || out.startsWith(`${root}${nodePath.sep}`))
        throw new Error(`[package] --switch-plan writes outside the checkout: ${out}`);
      if (fs.existsSync(out) && fs.readdirSync(out).length > 0)
        throw new Error(`[package] --switch-plan needs an absent or empty directory: ${out}`);
      const { imageRegistry } = packageChannelFactory();
      const plans = [];
      for (const id of deployIdsOf(deployId, root)) {
        const catalog = await loadDeployCatalog(id);
        const plan = await productDependencyPlanFactory({ deployId: id, catalog, root });
        plans.push(
          manifestSwitchPlan({ root, deployId: id, catalog, image: plan.image, registry: imageRegistry, out }),
        );
      }
      fs.writeFileSync(nodePath.join(out, 'switch-plan.json'), `${JSON.stringify(plans, null, 2)}\n`);
      if (options.json) console.log(JSON.stringify(plans, null, 2));
      else
        console.log(
          [
            ...plans.flatMap(({ deployId: id, state, image, workloads }) => [
              `${id}: ${state}  ${image}`,
              ...workloads.map(
                ({ source, kind, name, checks }) =>
                  `  ${kind} ${name} (${source}): ` +
                  ['pass', 'pending', 'warn', 'fail']
                    .map((state) => `${checks.filter((check) => check.state === state).length} ${state}`)
                    .join(', '),
              ),
            ]),
            `Written to ${out}. Nothing was applied, and engine-private was not written.`,
          ].join('\n'),
        );
      return plans;
    },

    async dependencyInventory(options = {}) {
      const inventory = await dependencyInventoryFactory();
      if (options.json) {
        console.log(JSON.stringify({ evidence: evidenceStampFactory(), ...inventory }, null, 2));
        return inventory;
      }
      const rows = inventory.packages.map(({ name, declared, groups, importers, dists }) => [
        name,
        declared,
        groups.join(',') || '-',
        `${importers.length}`,
        `${dists.length}`,
      ]);
      console.log(
        [
          `modules by group: ${Object.entries(inventory.groups)
            .map(([group, count]) => `${group} ${count}`)
            .join(', ')}`,
          textTable(['PACKAGE', 'DECLARED', 'GROUPS', 'IMPORTERS', 'DISTS'], rows),
        ].join('\n'),
      );
      return inventory;
    },
  };
}

export default UnderpostPackage;
