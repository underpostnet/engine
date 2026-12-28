// The CD workflow of a generic deployment target, from one template, and the checks of each CD workflow against the
// configuration and the catalogs. Each test works in a scratch checkout.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import {
  GENERIC_OPERATIONS,
  GENERIC_WORKFLOW_TEMPLATE,
  cdWorkflowFactory,
  routedDeployIds,
  scaffoldGenericTarget,
  workflowDefects,
} from '../../../packages/underpost-cli/src/server/release/generic-target.js';
import { workflowContractDefects } from '../../../packages/underpost-cli/src/server/release/deployment-target.js';

const TEMPLATE = fs.readFileSync(GENERIC_WORKFLOW_TEMPLATE, 'utf8');
const WORKFLOW = '.github/workflows/engine-shop.cd.yml';

let root;

beforeEach(() => {
  root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-generic-target-'));
  fs.outputFileSync(nodePath.join(root, GENERIC_WORKFLOW_TEMPLATE), TEMPLATE);
});

afterEach(() => fs.removeSync(root));

const read = (path) => fs.readFileSync(nodePath.join(root, path), 'utf8');
const write = (path, text) => fs.outputFileSync(nodePath.join(root, path), text);
const product = (name, capabilities) =>
  write(
    `src/projects/${name}/catalog-${name}.js`,
    `export default { schemaVersion: 1, deployId: 'dd-${name}', displayName: '${name}', capabilities: ${JSON.stringify(capabilities)} };\n`,
  );

describe('cdWorkflowFactory', () => {
  it('fills the name, the deploy id and the conf id, and leaves no placeholder', () => {
    const text = cdWorkflowFactory({ deployId: 'dd-shop', deployConfId: 'engine-shop', template: TEMPLATE });
    expect(text).toContain('name: CD | Engine shop | remote ssh');
    expect(text).toContain('          - engine-shop');
    expect(text).not.toMatch(/__[A-Z_]+__/);
  });

  it('sends each operation as one deploy-target request: a generic target has no script of its own', () => {
    const text = cdWorkflowFactory({ deployId: 'dd-shop', deployConfId: 'engine-shop', template: TEMPLATE });
    expect(text).toContain('--action deploy-target --args "$args"');
    expect(text).toContain(
      '{deployId: "dd-shop", operation: $operation, deploymentId: $deployment, environment: "production"}',
    );
    expect(text).toContain('[ "$operation" != sync-and-deploy ] || operation=sync-deploy');
    expect(text).not.toContain('appleboy/ssh-action');
    expect(text).not.toContain('deploy/dd-shop/');
  });

  it('keeps the contract of its target: typed inputs, no token permission, SSH secrets and pinned actions', () => {
    const target = {
      deployId: 'dd-shop',
      deployConfId: 'engine-shop',
      operations: ['deploy', 'sync-and-deploy', 'init'],
    };
    const source = cdWorkflowFactory({ ...target, template: TEMPLATE });
    expect(workflowContractDefects({ target, source })).toEqual([]);
  });

  it('gives the same text for the same target', () => {
    const make = () => cdWorkflowFactory({ deployId: 'dd-shop', deployConfId: 'engine-shop', template: TEMPLATE });
    expect(make()).toBe(make());
  });

  it('refuses a conf id that is not a workload source repository', () => {
    expect(() =>
      cdWorkflowFactory({ deployId: 'dd-shop', deployConfId: 'engine-shop-private', template: TEMPLATE }),
    ).toThrow('engine-shop-private is not a workload source repository');
  });
});

describe('scaffoldGenericTarget', () => {
  it('plans the workflow only on a dry run, and writes nothing', async () => {
    expect(await scaffoldGenericTarget({ deployId: 'dd-shop', root, dryRun: true })).toEqual([
      { path: WORKFLOW, action: 'create' },
    ]);
    expect(fs.existsSync(nodePath.join(root, '.github'))).toBe(false);
    expect(fs.existsSync(nodePath.join(root, 'deploy/dd-shop'))).toBe(false);
  });

  it('creates the workflow of a new target with no script and no code of its own, then changes nothing', async () => {
    expect(await scaffoldGenericTarget({ deployId: 'dd-shop', root })).toEqual([{ path: WORKFLOW, action: 'create' }]);
    expect(read(WORKFLOW)).toBe(
      cdWorkflowFactory({ deployId: 'dd-shop', deployConfId: 'engine-shop', template: TEMPLATE }),
    );
    expect(fs.existsSync(nodePath.join(root, 'deploy/dd-shop'))).toBe(false);
    expect(await scaffoldGenericTarget({ deployId: 'dd-shop', root })).toEqual([
      { path: WORKFLOW, action: 'unchanged' },
    ]);
  });

  it('writes a workflow with other text again: the generator owns the file', async () => {
    await scaffoldGenericTarget({ deployId: 'dd-shop', root });
    const made = read(WORKFLOW);
    write(WORKFLOW, made.replace('--action deploy-target', '--action cli'));
    expect(await scaffoldGenericTarget({ deployId: 'dd-shop', root, dryRun: true })).toEqual([
      { path: WORKFLOW, action: 'update' },
    ]);
    expect(read(WORKFLOW)).not.toBe(made);
    expect(await scaffoldGenericTarget({ deployId: 'dd-shop', root })).toEqual([{ path: WORKFLOW, action: 'update' }]);
    expect(read(WORKFLOW)).toBe(made);
  });

  it('refuses a target whose catalog owns its workflow, and writes nothing', async () => {
    product('shop', { cdWorkflow: WORKFLOW });
    await expect(scaffoldGenericTarget({ deployId: 'dd-shop', root })).rejects.toMatchObject({
      expected: true,
      message: `The catalog of dd-shop owns ${WORKFLOW}: it is not a generic target`,
    });
    expect(fs.existsSync(nodePath.join(root, WORKFLOW))).toBe(false);
  });

  it('refuses a target that holds a lifecycle script of its own, and writes nothing', async () => {
    write('deploy/dd-shop/init.sh', '#!/bin/bash\n# custom\n');
    await expect(scaffoldGenericTarget({ deployId: 'dd-shop', root })).rejects.toThrow(
      'deploy/dd-shop/init.sh: a generic target runs the scripts of deploy/lib/generic',
    );
    expect(fs.existsSync(nodePath.join(root, WORKFLOW))).toBe(false);
  });

  it('refuses a deploy id that is not dd-<id>', async () => {
    for (const deployId of ['shop', 'dd-../x', 'DD-SHOP'])
      await expect(scaffoldGenericTarget({ deployId, root, dryRun: true })).rejects.toThrow(
        'is not a deploy id dd-<id>',
      );
  });
});

describe('workflowDefects', () => {
  const routed = (...deployIds) => {
    for (const deployId of deployIds) write(`engine-private/conf/${deployId}/conf.server.json`, '{}');
    write('engine-private/deploy/dd.routes', deployIds.join(','));
  };

  it('accepts a workflow that is the template output for its target', async () => {
    routed('dd-shop');
    await scaffoldGenericTarget({ deployId: 'dd-shop', root });
    expect(routedDeployIds(root)).toEqual(['dd-shop']);
    expect(await workflowDefects({ root })).toEqual([]);
  });

  it('names a workflow that is not the template output, and the command that makes it again', async () => {
    await scaffoldGenericTarget({ deployId: 'dd-shop', root });
    fs.appendFileSync(nodePath.join(root, WORKFLOW), '# drift\n');
    expect(await workflowDefects({ root })).toEqual([
      'engine-shop.cd.yml: it is not the generic workflow of dd-shop: run release --generic-target dd-shop',
    ]);
  });

  it('names a member of the cluster that has no workflow', async () => {
    routed('dd-shop', 'dd-store');
    await scaffoldGenericTarget({ deployId: 'dd-shop', root });
    expect(await workflowDefects({ root })).toEqual([
      'dd-store: .github/workflows/engine-store.cd.yml is absent: run release --generic-target dd-store',
    ]);
  });

  it('takes the members from the route table and the configuration, never from the workflow files', async () => {
    // A workflow of a deployment that is not configured adds no member, and a member with no workflow stays one.
    await scaffoldGenericTarget({ deployId: 'dd-ghost', root });
    routed('dd-shop');
    expect(await workflowDefects({ root })).toEqual([
      'dd-shop: .github/workflows/engine-shop.cd.yml is absent: run release --generic-target dd-shop',
    ]);
  });

  it('names a workflow that deploys more than one deployment, and one that takes the deployment of another file', async () => {
    const text = cdWorkflowFactory({ deployId: 'dd-shop', deployConfId: 'engine-shop', template: TEMPLATE });
    write(WORKFLOW, text.replace('          - dd-shop\n', '          - dd-shop\n          - dd-store\n'));
    const defects = await workflowDefects({ root });
    expect(defects).toContain('engine-shop.cd.yml: a CD workflow deploys one deployment, not 2');
    expect(defects).toContain(
      'engine-shop.cd.yml: it takes dd-store, whose CD workflow is .github/workflows/engine-store.cd.yml',
    );
  });

  it('names a product workflow that breaks the contract: the catalog owns the file, not its inputs', async () => {
    product('shop', { cdWorkflow: WORKFLOW });
    const text = cdWorkflowFactory({ deployId: 'dd-shop', deployConfId: 'engine-shop', template: TEMPLATE });
    write(WORKFLOW, text.replace('permissions: {}', 'permissions:\n  contents: write'));
    expect(await workflowDefects({ root })).toEqual([
      'engine-shop.cd.yml: it grants its job token more than a read of its repository: the jobs reach the host with their own secrets',
    ]);
    // Other text is the right of a product: only the contract is checked.
    write(WORKFLOW, `${text}# the product adds its own steps\n`);
    expect(await workflowDefects({ root })).toEqual([]);
  });

  it('names a generic target that holds a lifecycle script', async () => {
    await scaffoldGenericTarget({ deployId: 'dd-shop', root });
    write('deploy/dd-shop/sync-deploy.sh', '#!/bin/bash\n');
    expect(await workflowDefects({ root })).toEqual([
      'deploy/dd-shop/sync-deploy.sh: a generic target runs deploy/lib/generic; a product declares capabilities.cdWorkflow',
    ]);
    expect(GENERIC_OPERATIONS).toEqual(['deploy', 'init', 'package', 'release-group', 'state', 'sync-deploy']);
  });
});
