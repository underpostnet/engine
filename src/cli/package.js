/**
 * Package domain: the manifests a deploy id owns.
 *
 * Every generated `package.json` in the project comes from one builder,
 * {@link module:src/server/build/package.js}: a deploy id's own manifest under
 * `engine-private/conf/<deploy-id>/`, the standalone product CLI's, and the copy published with
 * a product's instances. This domain is the operator surface over that builder — the place a
 * person or a workflow asks for those manifests by deploy id, rather than each build script
 * merging dependency maps its own way.
 *
 * What a deploy adds to the engine's manifest is declared in its product catalog
 * (`packageName`, `packageBin`, `packageDependencies`, `packageScripts`); a deploy id without a
 * catalog is the engine manifest under its own identity, which is the default and needs no
 * declaration.
 * @module src/cli/package.js
 * @namespace UnderpostPackage
 */

import fs from 'fs-extra';
import nodePath from 'node:path';
import { evidenceStampFactory } from '../server/build/evidence.js';
import { loggerFactory } from '@underpost/runtime/logging';
import { loadDeployCatalog } from '@underpost/runtime/catalog';
import {
  dependencyInventoryFactory,
  deployPackagePathFactory,
  installDeployDependencies,
  lockProductImage,
  productDependencyPlanFactory,
  productImageContextFactory,
  renamePackage,
  setPackageRepository,
  syncDeployPackages,
} from '../server/build/package.js';
import {
  exportPackageProjection,
  lockPackageProjection,
  projectionBoundaryFactory,
} from '../server/release/package-projection.js';
import { storageRootsFactory } from '@underpost/runtime/storage';
import Underpost from '../index.js';

const logger = loggerFactory(import.meta);

/**
 * @class UnderpostPackage
 * @description Generates the package manifests a deploy id owns, and installs what its catalog pins.
 * @memberof UnderpostPackage
 */
class UnderpostPackage {
  static API = {
    /**
     * @method callback
     * @description Runs the requested package operations for a deploy id, or for every deploy id
     * in the private configuration tree when none is named. With no operation selected, `--sync`
     * is what the command is for and is what it does.
     * @param {string} [deployId] - Deploy id to act on; every deploy id with a manifest otherwise.
     * @param {object} [options] - Command options.
     * @param {boolean} [options.sync] - Regenerate the deploy manifests from the engine's and the catalog.
     * @param {boolean} [options.install] - Install the deploy catalog's pinned dependencies into this checkout.
     * @param {string} [options.rename] - Rename this checkout's package, manifest and lockfile together.
     * @param {string} [options.setRepo] - Point this checkout's package at a repository.
     * @param {boolean} [options.dryRun] - Resolve what `--sync` would write without writing it.
     * @returns {Promise<{synced: Array<object>, installed: string[], renamed: string, repository: object}>} What the run resolved.
     * @memberof UnderpostPackage
     */
    async callback(deployId = '', options = {}) {
      if (options.dependencyInventory) return UnderpostPackage.API.dependencyInventory(options);
      if (options.boundary) return UnderpostPackage.API.boundary(options.boundary, options);
      if (options.export) return UnderpostPackage.API.exportProjection(options.export, options);
      if (options.lockPackage) {
        const result = lockPackageProjection({ root: process.cwd(), id: options.lockPackage });
        console.log(
          options.json
            ? JSON.stringify(result, null, 2)
            : `${options.lockPackage}: ${result.lockfile} (${result.resolved} packages, sha256 ${result.sha256})`,
        );
        return result;
      }
      if (options.plan || options.lock || options.imageContext)
        return UnderpostPackage.API.dependencyPlan(deployId, options);
      const deployIds = `${deployId ?? ''}`
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean);
      const install = options.install === true;
      const rename = `${options.rename ?? ''}`.trim();
      const setRepo = `${options.setRepo ?? ''}`.trim();
      const sync = options.sync === true || !(install || rename || setRepo);

      const synced = sync ? await syncDeployPackages({ deployIds, dryRun: options.dryRun === true }) : [];

      const installed = [];
      if (install) {
        // The pins are a deploy's own declaration, so there is no meaningful "install every
        // deploy's dependencies" into one checkout.
        if (deployIds.length === 0) throw new Error('[package] --install requires a deploy id');
        for (const id of deployIds) installed.push(...(await installDeployDependencies(id)));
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
     * Prints the imports that leave the sources of a package projection, by target. Reads only.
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
              `${id}: ${boundary.modules} modules, ${boundary.edges.length} imports leave the package`,
              ...Object.entries(boundary.targets)
                .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
                .map(([target, count]) => `  ${String(count).padStart(3)} ${target}`),
            ].join('\n'),
      );
      return boundary;
    },

    /**
     * Writes the preview of a package projection outside the checkout: no remote, no commit.
     * @param {string} id - `underpost` or `pwa-builder`.
     * @param {{out?: string, json?: boolean}} [options]
     * @returns {object}
     * @memberof UnderpostPackage
     */
    exportProjection(id, options = {}) {
      const out = options.out
        ? nodePath.resolve(options.out)
        : nodePath.join(storageRootsFactory().stateRoot, 'projections', `${id}-${Date.now()}`);
      const result = exportPackageProjection({ root: process.cwd(), id, out, toolVersion: Underpost.version });
      console.log(
        options.json
          ? JSON.stringify(result.export, null, 2)
          : `${id}: ${result.files} files in ${result.out}; no remote, no commit`,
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
      if (options.lock) {
        const lock = lockProductImage({ plan });
        console.log(
          options.json
            ? JSON.stringify({ evidence: evidenceStampFactory(), ...lock }, null, 2)
            : `${deployId}: ${lock.manifest} and ${lock.lockfile} (${lock.resolved} packages, sha256 ${lock.sha256})` +
                `${lock.overrides.length ? `; overrides ${lock.overrides.join(', ')}` : ''}`,
        );
        return lock;
      }
      if (options.imageContext) {
        const context = productImageContextFactory({
          plan,
          out: nodePath.resolve(options.imageContext),
          source: evidenceStampFactory(),
        });
        console.log(
          options.json
            ? JSON.stringify(context, null, 2)
            : `${deployId}: ${context.files} files in ${context.out} (lockfile sha256 ${context.lockfile})`,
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
      const columns = ['PACKAGE', 'DECLARED', 'GROUPS', 'IMPORTERS', 'DISTS'];
      const widths = columns.map((column, i) => Math.max(column.length, ...rows.map((row) => row[i].length)));
      const line = (values) =>
        values
          .map((value, i) => value.padEnd(widths[i]))
          .join('  ')
          .trimEnd();
      console.log(
        [
          `modules by group: ${Object.entries(inventory.groups)
            .map(([group, count]) => `${group} ${count}`)
            .join(', ')}`,
          line(columns),
          ...rows.map(line),
        ].join('\n'),
      );
      return inventory;
    },
  };
}

export default UnderpostPackage;
