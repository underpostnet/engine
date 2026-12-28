// The record of a PersistentVolume: where its data lives. A pure function over API objects; nothing reads a cluster.

import { describe, expect, it } from 'vitest';
import { volumeRecord } from '../../../packages/underpost-cli/src/server/runtime/storage-placement.js';

const affinity = (...nodes) => ({
  required: {
    nodeSelectorTerms: [{ matchExpressions: [{ key: 'kubernetes.io/hostname', operator: 'In', values: nodes }] }],
  },
});
const pv = (name, spec) => ({ metadata: { name }, spec: { persistentVolumeReclaimPolicy: 'Retain', ...spec } });

describe('the record of a PersistentVolume', () => {
  it('names the nodes of a host path or local volume, and marks attachable storage', () => {
    expect(
      volumeRecord(
        pv('pv-a', {
          hostPath: { path: '/data/a' },
          nodeAffinity: affinity('n1'),
          claimRef: { namespace: 'apps', name: 'c' },
        }),
      ),
    ).toMatchObject({ claim: 'apps/c', hostPath: '/data/a', nodes: ['n1'], affinity: 'hostname', attachable: false });
    expect(volumeRecord(pv('pv-b', { local: { path: '/mnt/b' }, nodeAffinity: affinity('n2', 'n1') }))).toMatchObject({
      hostPath: '/mnt/b',
      nodes: ['n1', 'n2'],
    });
    expect(volumeRecord(pv('pv-c', { hostPath: { path: '/data/c' } }))).toMatchObject({ nodes: [], affinity: 'none' });
    expect(volumeRecord(pv('pv-d', { csi: { driver: 'x' } }))).toMatchObject({ attachable: true });
    const zoned = {
      required: {
        nodeSelectorTerms: [
          { matchExpressions: [{ key: 'topology.kubernetes.io/zone', operator: 'In', values: ['z'] }] },
        ],
      },
    };
    expect(volumeRecord(pv('pv-e', { local: { path: '/x' }, nodeAffinity: zoned })).affinity).toBe('other');
  });
});
