'use strict';

// Deployment targets come from the configuration and the catalog of a checkout. A CD workflow file is checked against
// that declaration: no target is read from it. Everything is in a scratch checkout.

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import {
  CD_SECRETS,
  assertWorkflowTakes,
  configuredDeployIds,
  deploymentTargetFactory,
  deploymentTargetOf,
  workflowContractDefects,
  workflowDeployIds,
} from '../../../packages/underpost-cli/src/server/release/deployment-target.js';
import { cdWorkflow } from '../support/cd-workflow.js';
import { unslicedTree } from '../../support/tree.js';

const PINNED = 'appleboy/ssh-action@0ff4204d59e8e51228ff73bce53f80d53301dee2';

describe('deployment targets', () => {
  let root;
  const write = (file, text) => fs.outputFileSync(path.join(root, file), text);
  const configure = (deployId) => write(`engine-private/conf/${deployId}/conf.server.json`, '{}');
  const declare = (name, text) => write(`.github/workflows/${name}`, text);
  const resolve = (params) => deploymentTargetFactory({ owner: 'acme', root, ...params });
  /** A product catalog that owns the CD workflow of its deployment. */
  const product = (name, capabilities) =>
    write(
      `src/projects/${name}/catalog-${name}.js`,
      `export default { schemaVersion: 1, deployId: 'dd-${name}', displayName: '${name}', capabilities: ${JSON.stringify(capabilities)} };\n`,
    );

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'underpost-target-'));
  });
  afterEach(() => fs.removeSync(root));

  describe('the declaration of a target', () => {
    it('names the configured deployments, and none for a checkout with no configuration', () => {
      expect(configuredDeployIds(root)).to.deep.equal([]);
      configure('dd-shop');
      configure('dd-core');
      // A directory with no server configuration is no deployment.
      write('engine-private/conf/dd-draft/conf.client.json', '{}');
      expect(configuredDeployIds(root)).to.deep.equal(['dd-core', 'dd-shop']);
    });

    it('gives a deployment with no catalog the generic workflow of its source repository', async () => {
      expect(await deploymentTargetOf('dd-new', { root })).to.deep.equal({
        deployId: 'dd-new',
        deployConfId: 'engine-new',
        cdWorkflow: 'engine-new.cd.yml',
        cdWorkflowPath: '.github/workflows/engine-new.cd.yml',
        generic: true,
      });
    });

    it('takes the workflow a product catalog declares', async () => {
      product('shop', { cdWorkflow: '.github/workflows/engine-shop.cd.yml' });
      expect(await deploymentTargetOf('dd-shop', { root })).to.include({
        cdWorkflowPath: '.github/workflows/engine-shop.cd.yml',
        generic: false,
      });
    });

    it('reads no target from a workflow file: a workflow of an unconfigured deploy id resolves nothing', async () => {
      declare('engine-core.cd.yml', cdWorkflow());
      await expect(resolve({ deployId: 'dd-core' })).rejects.toThrow(
        'Unknown deployment "dd-core": the configuration of this checkout holds no deployment',
      );
      configure('dd-shop');
      await expect(resolve({ deployId: 'dd-core' })).rejects.toThrow('holds dd-shop');
    });

    it('refuses a name that is no deploy id', async () => {
      for (const deployId of ['engine-core', 'core', '../dd-core', 'dd-Core', ''])
        await expect(deploymentTargetOf(deployId, { root }), deployId).rejects.toMatchObject({ expected: true });
    });
  });

  describe('the resolver', () => {
    it('resolves the repositories, the workflow and the inputs of a target', async () => {
      configure('dd-core');
      declare('engine-core.cd.yml', cdWorkflow());
      const target = await resolve({ deployId: 'dd-core', branch: 'release/next' });
      expect(target).to.deep.equal({
        deployId: 'dd-core',
        deployConfId: 'engine-core',
        branch: 'release/next',
        sourceRepository: 'acme/engine-core',
        cdRepository: 'acme/engine-core',
        cdWorkflow: 'engine-core.cd.yml',
        cdWorkflowPath: '.github/workflows/engine-core.cd.yml',
        generic: true,
        inputs: { deploy_id: 'dd-core', release_branch: 'release/next' },
      });
      expect(Object.isFrozen(target) && Object.isFrozen(target.inputs)).to.equal(true);
      expect((await resolve({ deployId: 'dd-core' })).inputs.release_branch).to.equal('main');
    });

    it('resolves a configured deployment that the route table does not name', async () => {
      configure('dd-cron');
      write('engine-private/deploy/dd.routes', 'dd-core');
      declare('engine-cron.cd.yml', cdWorkflow({ deployIds: ['dd-cron'] }));
      expect((await resolve({ deployId: 'dd-cron' })).cdWorkflow).to.equal('engine-cron.cd.yml');
    });

    it('names how to make the workflow of a generic target that has none', async () => {
      configure('dd-new');
      await expect(resolve({ deployId: 'dd-new' })).rejects.toThrow(
        'dd-new has no CD workflow .github/workflows/engine-new.cd.yml in this checkout. Run "release ' +
          '--generic-target dd-new", then publish engine-new.',
      );
    });

    it('refuses a workflow that breaks the contract of its target', async () => {
      configure('dd-core');
      declare('engine-core.cd.yml', cdWorkflow({ deployIds: ['dd-test'] }));
      await expect(resolve({ deployId: 'dd-core' })).rejects.toThrow(
        '.github/workflows/engine-core.cd.yml breaks the contract of dd-core: deploy_id takes dd-test',
      );
    });

    it('refuses a missing owner before it reads a file', async () => {
      await expect(resolve({ deployId: 'dd-core', owner: '' })).rejects.toThrow('GITHUB_USERNAME');
    });

    it('refuses a catalog whose workflow names no workload source repository', async () => {
      configure('dd-shop');
      product('shop', { cdWorkflow: '.github/workflows/cyberia-client.cd.yml' });
      await expect(resolve({ deployId: 'dd-shop' })).rejects.toThrow(
        'cyberia-client is not a workload source repository',
      );
    });

    // The private configuration and the engine CD workflows are in the engine repository only.
    it.skipIf(!unslicedTree || configuredDeployIds('.').length === 0)(
      'resolves each routed deployment of this repository',
      async () => {
        const mapping = {
          'dd-core': 'engine-core',
          'dd-cyberia': 'engine-cyberia',
          'dd-static': 'engine-static',
          'dd-prototype': 'engine-prototype',
          'dd-test': 'engine-test',
        };
        for (const [deployId, deployConfId] of Object.entries(mapping)) {
          const target = await deploymentTargetFactory({ deployId, owner: 'acme', root: '.' });
          expect(target.cdWorkflow).to.equal(`${deployConfId}.cd.yml`);
          expect(target.cdRepository).to.equal(`acme/${deployConfId}`);
          expect(target.generic, deployId).to.equal(deployId !== 'dd-cyberia');
        }
      },
    );
  });

  describe('the contract of a CD workflow', () => {
    const target = { deployId: 'dd-core', deployConfId: 'engine-core' };
    const defects = (source) => workflowContractDefects({ target, source });
    const GUARD = "github.repository == 'acme/engine-core'";

    it('accepts a manual dispatch with the two typed inputs and no token permission', () => {
      expect(defects(cdWorkflow())).to.deep.equal([]);
      expect(workflowDeployIds(cdWorkflow())).to.deep.equal(['dd-core']);
      expect(workflowDeployIds('on:\n  push:\n    branches: [master]\n')).to.deep.equal([]);
    });

    it('names a workflow with no manual dispatch', () => {
      expect(defects('on:\n  push:\n    branches: [master]\njobs: {}\n')).to.deep.equal([
        'it takes no manual dispatch',
      ]);
    });

    it('names each input that is absent, not required or with other options', () => {
      expect(defects(cdWorkflow({ deployIds: ['dd-test'] }))).to.deep.equal(['deploy_id takes dd-test']);
      expect(defects(cdWorkflow({ deployIds: ['dd-core', 'dd-test'] }))).to.deep.equal([
        'deploy_id takes dd-core, dd-test',
      ]);
      expect(defects(cdWorkflow().replace('deploy_id', 'target'))).to.deep.equal(['it has no input deploy_id']);
      expect(defects(cdWorkflow().replace('required: true', 'required: false'))).to.deep.equal([
        'deploy_id is not a required choice',
      ]);
    });

    it('names a workflow that takes no release branch, or must take one', () => {
      expect(defects(cdWorkflow().replace('release_branch', 'branch'))).to.deep.equal([
        'it has no input release_branch',
      ]);
      expect(defects(cdWorkflow().replace('required: false', 'required: true'))).to.deep.equal([
        'release_branch is not an optional string',
      ]);
    });

    it('names a workflow with no permissions block, and one that grants its token more than a read of its repository', () => {
      const more =
        'it grants its job token more than a read of its repository: the jobs reach the host with their own secrets';
      expect(defects(cdWorkflow({ permissions: null }))).to.deep.equal([
        'it declares no permissions: the default token can write',
      ]);
      expect(defects(cdWorkflow({ permissions: { contents: 'write' } }))).to.deep.equal([more]);
      expect(defects(cdWorkflow({ permissions: { contents: 'read' } }))).to.deep.equal([more]);
      expect(
        defects(cdWorkflow({ jobs: { deploy: { if: GUARD, permissions: { 'id-token': 'write' }, steps: [] } } })),
      ).to.deep.equal([more]);
      expect(
        defects(cdWorkflow({ jobs: { deploy: { if: GUARD, permissions: { contents: 'read' }, steps: [] } } })),
      ).to.deep.equal([]);
    });

    it('names a job that runs in any repository, or in a repository of another target', () => {
      const anywhere = "job deploy runs in any repository: guard it with github.repository == '<owner>/engine-core'";
      expect(defects(cdWorkflow({ jobs: { deploy: { steps: [] } } }))).to.deep.equal([anywhere]);
      expect(
        defects(cdWorkflow({ jobs: { deploy: { if: "github.repository == 'acme/engine-test'", steps: [] } } })),
      ).to.deep.equal([anywhere]);
      expect(defects(cdWorkflow({ jobs: { deploy: { if: GUARD, steps: [] } } }))).to.deep.equal([]);
    });

    it('names a secret that is not the SSH access of the host, and an action with no commit pin', () => {
      const job = (steps) => cdWorkflow({ jobs: { deploy: { if: GUARD, steps } } });
      expect(CD_SECRETS).to.include('SSH_PRIV_KEY');
      expect(defects(job([{ uses: PINNED, with: { key: '${{ secrets.SSH_PRIV_KEY }}' } }]))).to.deep.equal([]);
      expect(defects(job([{ uses: PINNED, with: { token: '${{ secrets.GITHUB_TOKEN }}' } }]))).to.deep.equal([
        `it reads the secret GITHUB_TOKEN: a CD workflow reads ${CD_SECRETS.join(', ')}`,
      ]);
      expect(defects(job([{ uses: 'appleboy/ssh-action@v1.2.5' }]))).to.deep.equal([
        'it runs appleboy/ssh-action@v1.2.5: an action is pinned by its commit',
      ]);
    });
  });

  describe('the workflow of the repository a dispatch goes to', () => {
    const takes = async (source) => {
      configure('dd-core');
      declare('engine-core.cd.yml', cdWorkflow());
      return assertWorkflowTakes({
        target: await resolve({ deployId: 'dd-core' }),
        repository: 'acme/engine-core',
        ref: 'master',
        source,
      });
    };

    it('takes a dispatch whose inputs the workflow declares', async () => {
      expect(await takes(cdWorkflow())).to.equal(undefined);
    });

    it('refuses a repository that has no such workflow', async () => {
      await expect(takes(null)).rejects.toThrow(
        'acme/engine-core has no engine-core.cd.yml on master. Publish engine-core so that the repository carries',
      );
    });

    it('refuses a workflow that takes no manual dispatch', async () => {
      await expect(takes('on:\n  push:\n    branches: [master]\njobs: {}\n')).rejects.toThrow(
        'engine-core.cd.yml of acme/engine-core on master takes no manual dispatch',
      );
    });

    it('refuses a workflow that lacks an input, and names how to bring it up to date', async () => {
      const earlier =
        'on:\n  workflow_dispatch:\n    inputs:\n      job:\n        type: choice\n        options: [deploy]\n';
      await expect(takes(earlier)).rejects.toThrow(
        'it has no input deploy_id; it has no input release_branch. Publish engine-core',
      );
    });

    it('refuses a value that a choice input does not take', async () => {
      await expect(takes(cdWorkflow({ deployIds: ['dd-test'] }))).rejects.toThrow(
        'deploy_id takes dd-test, not dd-core',
      );
    });
  });
});
