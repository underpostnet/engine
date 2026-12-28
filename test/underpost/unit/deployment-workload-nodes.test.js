// The signed plan of a release is the only source of its workload nodes: the deployment records them, and its pods run there.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';

const RELEASE = 'rel-20261224T120000000Z-a1b2c3';
const signed = vi.hoisted(() => ({ target: {} }));

vi.mock('../../../packages/underpost-cli/src/server/release/private-release.js', async (importOriginal) => ({
  ...(await importOriginal()),
  allowedSignersOf: () => '',
  readManifest: ({ releaseId }) => ({
    manifest: { releaseId, deployId: 'dd-lab', digest: 'd'.repeat(64), target: signed.target },
  }),
}));
vi.mock('../../../packages/underpost-cli/src/cli/auth.js', async (importOriginal) => ({
  ...(await importOriginal()),
  authContext: () => ({}),
  releaseSigners: () => [],
}));

const { default: Underpost } = await import('../../../packages/underpost-cli/src/index.js');

describe('the workload nodes of a deployment', () => {
  const cwd = process.cwd();
  const previous = process.env.XDG_STATE_HOME;
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'workload-nodes-'));
    process.env.XDG_STATE_HOME = nodePath.join(root, 'state');
    process.chdir(root);
    for (const node of ['worker-1', 'worker-2'])
      fs.outputJsonSync(`engine-private/deploy/nodes/${node}.json`, {
        hubHost: '203.0.113.1',
        peerId: node,
        role: 'worker',
        kubernetesNodeName: node,
      });
    const section = { profile: 'recommended', nodes: { groups: { workers: ['worker-1', 'worker-2'] } } };
    fs.outputJsonSync('engine-private/deploy/conf.cluster.json', {
      environments: { production: section, development: section },
    });
    signed.target = { namespace: 'apps', workloadNodes: ['worker-2'], nodes: ['worker-2', 'control-1'] };
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.chdir(cwd);
    if (previous === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = previous;
    fs.removeSync(root);
  });

  const nodesOf = async (options) => (await Underpost.deployment.plan('dd-lab', options)).cluster.nodes;

  it('takes the workload nodes of its release, never a node that only takes the images', async () => {
    expect(await nodesOf({ release: RELEASE })).toEqual(['worker-2']);
  });

  it('refuses a node list next to a release, and a release whose plan names no workload node', async () => {
    await expect(nodesOf({ release: RELEASE, nodes: 'worker-1' })).rejects.toThrow(
      '--nodes and --release exclude each other',
    );
    signed.target = { namespace: 'apps', nodes: ['worker-1'] };
    await expect(nodesOf({ release: RELEASE })).rejects.toThrow('names no workload node: make a new plan');
  });

  it('takes the requested nodes, else the placement, without a release', async () => {
    expect(await nodesOf({ env: 'test', nodes: 'worker-1' })).toEqual(['worker-1']);
    expect(await nodesOf({ env: 'development' })).toEqual(['worker-1', 'worker-2']);
  });

  it('requires the nodes of the deployment in its pod template', () => {
    const { nodes, affinity } = Underpost.namespace.podScheduling({
      resource: 'workloads',
      environment: 'production',
      nodes: ['worker-2'],
    });
    expect(nodes).toEqual(['worker-2']);
    expect(affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms).toEqual([
      { matchExpressions: [{ key: 'kubernetes.io/hostname', operator: 'In', values: ['worker-2'] }] },
    ]);
  });
});
