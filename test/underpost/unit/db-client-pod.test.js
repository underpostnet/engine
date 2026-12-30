import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import os from 'node:os';
import { PassThrough } from 'node:stream';
import { text } from 'node:stream/consumers';
import { loadAll } from 'js-yaml';

// The cluster is the boundary: `kubectl` answers from this record.
const cluster = vi.hoisted(() => ({}));
vi.mock('../../../packages/underpost-cli/src/server/runtime/process.js', async (importOriginal) => ({
  ...(await importOriginal()),
  shellExec: vi.fn((command) => {
    cluster.commands.push(command);
    if (command.startsWith('kubectl get nodes')) return JSON.stringify({ items: cluster.nodes });
    if (command.startsWith('kubectl get events')) return JSON.stringify({ items: cluster.events });
    if (command.includes('--ignore-not-found -o json')) return cluster.pod ? JSON.stringify(cluster.pod) : '';
    if (command.startsWith('kubectl delete')) cluster.pod = null;
    if (command.includes('imageID')) return 'docker.io/library/mongo@sha256:abc';
    if (command.includes('kubectl wait') && !cluster.ready) throw new Error('timed out waiting for the condition');
    return '';
  }),
  shellSpawn: vi.fn(() => {
    const stdin = new PassThrough();
    const exited = text(stdin).then((manifest) => {
      if (cluster.pod) throw Object.assign(new Error('refused'), { code: 1, stderr: 'Error: (AlreadyExists)' });
      cluster.manifests.push(manifest);
    });
    return { stdin, exited };
  }),
}));

const { default: Underpost } = await import('../../../packages/underpost-cli/src/index.js');
const { processRecord } = await import('../../../packages/underpost-cli/src/server/runtime/host-lock.js');

const node = (name, taints) => ({ metadata: { name, labels: { 'kubernetes.io/hostname': name } }, spec: { taints } });

beforeEach(() => {
  Object.assign(cluster, {
    commands: [],
    manifests: [],
    events: [],
    ready: true,
    pod: null,
    nodes: [node('k3s-control'), node('k3s-worker')],
    server: { NAME: 'mongodb-0', NODE: 'k3s-worker' },
  });
  vi.spyOn(Underpost.db, 'providerPods').mockImplementation(() => [cluster.server]);
  vi.spyOn(Underpost.kubectl, 'ensureExecReady').mockReturnValue(true);
});
afterEach(() => vi.restoreAllMocks());

const open = () => Underpost.db.openMongoClient({ deployId: 'dd-test', namespace: 'data', databases: [] });
const podSpec = () => loadAll(cluster.manifests[0])[1].spec;

describe('the client pod of a MongoDB backup', () => {
  it('prefers the node that already holds the image of the server', async () => {
    await open();
    const { affinity, tolerations, containers } = podSpec();
    expect(containers[0].image).toBe('docker.io/library/mongo@sha256:abc');
    expect(affinity.nodeAffinity).toEqual({
      preferredDuringSchedulingIgnoredDuringExecution: [
        {
          weight: 100,
          preference: {
            matchExpressions: [{ key: 'kubernetes.io/hostname', operator: 'In', values: ['k3s-worker'] }],
          },
        },
      ],
    });
    expect(tolerations).toBeUndefined();
  });

  it('tolerates the control-plane taint of that node', async () => {
    const taint = { key: 'node-role.kubernetes.io/control-plane', effect: 'NoSchedule' };
    cluster.nodes = [node('k3s-worker', [taint])];
    await open();
    expect(podSpec().tolerations).toEqual([{ ...taint, operator: 'Exists' }]);
  });

  it('leaves the pod to the scheduler when the server has no node', async () => {
    cluster.server = { NAME: 'mongodb-0', NODE: '<none>' };
    await open();
    expect(podSpec()).not.toHaveProperty('affinity');
  });

  it('names its process, and ends as soon as the run removes it', async () => {
    await open();
    const pod = loadAll(cluster.manifests[0])[1];
    expect(JSON.parse(pod.metadata.annotations['underpost.net/owner'])).toEqual({
      host: os.hostname(),
      ...processRecord(),
    });
    expect(pod.spec.terminationGracePeriodSeconds).toBe(1);
  });

  const left = (owner, metadata = {}) => ({
    metadata: {
      creationTimestamp: new Date().toISOString(),
      annotations: owner ? { 'underpost.net/owner': JSON.stringify(owner) } : {},
      ...metadata,
    },
    spec: { activeDeadlineSeconds: 21600 },
    status: { phase: 'Running' },
  });
  const alive = { host: os.hostname(), ...processRecord() };

  it.each([
    ['a process of this host that ended', left({ ...alive, pid: 2 ** 22 + 1 })],
    ['this host before its last start', left({ ...alive, bootId: 'before' })],
    ['no process', left(null)],
    ['a live process that already removes it', left(alive, { deletionTimestamp: '2026-12-29T10:15:30Z' })],
    ['a process past the deadline of the pod', left(alive, { creationTimestamp: '2026-12-28T10:15:30Z' })],
  ])('replaces a pod that belongs to %s', async (_, pod) => {
    cluster.pod = pod;
    await open();
    expect(cluster.commands.find((command) => command.startsWith('kubectl delete'))).toContain('--timeout=60s');
    expect(cluster.manifests).toHaveLength(1);
  });

  it.each([
    ['this host', alive],
    ['another host', { ...alive, host: 'another', pid: 2 ** 22 + 1 }],
  ])('refuses while a process of %s holds the pod', async (_, owner) => {
    cluster.pod = left(owner);
    await expect(open()).rejects.toThrow(
      `Client pod underpost-db-client-dd-test works for process ${owner.pid} of ${owner.host}: wait until that run ends`,
    );
    expect(cluster.commands.some((command) => command.startsWith('kubectl delete'))).toBe(false);
  });

  it('gives the pod time to download the image, and reports why it did not start', async () => {
    cluster.ready = false;
    cluster.events = [
      { reason: 'Pulling', message: 'Pulling image "mongo"', lastTimestamp: '2026-12-29T10:00:53Z' },
      { reason: 'Scheduled', message: 'assigned data/x to k3s-control', eventTime: '2026-12-29T10:00:51.000000Z' },
    ];
    await expect(open()).rejects.toThrow(
      'Client pod underpost-db-client-dd-test did not start: ' +
        'Scheduled: assigned data/x to k3s-control; Pulling: Pulling image "mongo"',
    );
    expect(cluster.commands.find((command) => command.includes('kubectl wait'))).toContain('--timeout=600s');
    const last = cluster.commands.at(-1);
    expect(last).toContain('kubectl delete');
    expect(last).toContain('underpost-db-client-dd-test');
  });
});
