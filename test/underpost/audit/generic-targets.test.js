// The deployment targets of this checkout agree with the configuration and the catalogs: each CD workflow keeps the
// contract of its deployment, a generic one is the template output, and only a product owns a lifecycle script.

import { describe, expect, it } from 'vitest';
import fs from 'fs-extra';
import { BUILD_STRATEGIES, loadDeployCatalog } from '@underpostnet/runtime/catalog';
import { unslicedTree } from '../../support/tree.js';
import { dockerfileProblems } from '../../../packages/underpost-cli/src/server/release/image-build.js';
import {
  GENERIC_OPERATIONS,
  routedDeployIds,
  workflowDefects,
} from '../../../packages/underpost-cli/src/server/release/generic-target.js';
import {
  configuredDeployIds,
  deploymentTargetOf,
} from '../../../packages/underpost-cli/src/server/release/deployment-target.js';

const inEngine = unslicedTree ? it : it.skip;
// The route table and the configuration are private: a checkout without them has no member to check.
const withConfiguration = unslicedTree && routedDeployIds('.').length > 0 ? it : it.skip;

describe('generic deployment targets', () => {
  inEngine('finds no CD workflow that disagrees with the configuration and the catalogs', async () => {
    expect(await workflowDefects()).toEqual([]);
  });

  withConfiguration('gives each member of the cluster one CD workflow of its own', async () => {
    const targets = await Promise.all(routedDeployIds('.').map((deployId) => deploymentTargetOf(deployId)));
    expect(new Set(targets.map(({ cdWorkflowPath }) => cdWorkflowPath)).size).toBe(targets.length);
    for (const { deployId, cdWorkflowPath } of targets) {
      expect(configuredDeployIds('.'), deployId).toContain(deployId);
      expect(fs.existsSync(cdWorkflowPath), cdWorkflowPath).toBe(true);
    }
  });

  withConfiguration('lets only a product that declares its CD workflow own a lifecycle script', async () => {
    const owners = [];
    for (const deployId of configuredDeployIds('.')) {
      const { generic } = await deploymentTargetOf(deployId);
      const scripts = GENERIC_OPERATIONS.filter((operation) => fs.existsSync(`deploy/${deployId}/${operation}.sh`));
      if (generic) expect(scripts, deployId).toEqual([]);
      else owners.push(deployId);
    }
    expect(owners).toEqual(['dd-cyberia']);
  });

  inEngine(
    'keeps no directory of a generic target: dd-test, dd-core, dd-prototype and dd-static run the shared scripts',
    () => {
      for (const deployId of ['dd-test', 'dd-core', 'dd-prototype', 'dd-static'])
        expect(fs.existsSync(`deploy/${deployId}`), deployId).toBe(false);
      for (const operation of GENERIC_OPERATIONS)
        expect(fs.existsSync(`deploy/lib/generic/${operation}.sh`), operation).toBe(true);
      expect(fs.statSync('deploy/target.sh').mode & 0o111).not.toBe(0);
    },
  );

  inEngine(
    'gives each deployment an image build: the framework default, else the build its product declares',
    async () => {
      const products = fs
        .readdirSync('src/projects')
        .filter((name) => fs.existsSync(`src/projects/${name}/catalog-${name}.js`))
        .map((name) => `dd-${name}`);
      expect((await loadDeployCatalog('dd-no-product')).capabilities.build.strategy).toBe('framework-default');
      for (const deployId of new Set(['dd-no-product', ...products, ...configuredDeployIds('.')])) {
        const { build, rollout } = (await loadDeployCatalog(deployId)).capabilities;
        expect(BUILD_STRATEGIES, deployId).toContain(build?.strategy);
        // A first deployment takes its pod count from the profile: no target is without one.
        expect(rollout?.baselineReplicas, deployId).toBeGreaterThan(0);
        if (build.strategy === 'prebuilt') continue;
        expect(fs.existsSync(build.dockerfile), `${deployId}: ${build.dockerfile}`).toBe(true);
        const dockerfile = fs.readFileSync(build.dockerfile, 'utf8');
        expect(dockerfileProblems(dockerfile), build.dockerfile).toEqual([]);
        // The image build makes the client of each deployment: a pod only runs the runtime.
        expect(dockerfile, build.dockerfile).toMatch(
          /underpost-cli\/bin\/index\.js client \S+ --env production|pwa-builder\.js build /,
        );
      }
    },
  );
});
