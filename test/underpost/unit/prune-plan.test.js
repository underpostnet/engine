// The retention plan of immutable objects: every reference of a retained deployment, release group, open deployment or
// live object protects; nothing is eligible without an explicit retention period; the digest names the plan.

import { describe, expect, it } from 'vitest';
import { liveReferences, prunePlan } from '../../../packages/underpost-cli/src/server/release/prune-plan.js';

const digest = (char) => `sha256:${char.repeat(64)}`;
const descriptor = (id, state, createdAt, names, deployId = 'dd-test') => ({
  deploymentId: id,
  deployId,
  state,
  createdAt,
  configuration: {
    configMap: { name: `${names}-conf` },
    secret: { name: `${names}-env` },
    release: { secret: { name: `${names}-release` } },
  },
  artifacts: { image: { digest: digest(names.slice(-1)) } },
});

const objects = ['v1-conf', 'v1-env', 'v2-conf', 'v3-conf', 'v4-conf', 'v5-conf', 'old-conf'].map((name) => ({
  kind: name.endsWith('-env') ? 'secret' : 'configmap',
  name,
  namespace: 'apps',
  uid: `uid-${name}`,
  createdAt: '2026-01-01T00:00:00Z',
}));

const descriptors = [
  descriptor('dep-1', 'verified', '2026-01-01T00:00:00Z', 'v1'),
  descriptor('dep-2', 'verified', '2026-02-01T00:00:00Z', 'v2'),
  descriptor('dep-3', 'verified', '2026-03-01T00:00:00Z', 'v3'),
  descriptor('dep-4', 'configured', '2026-04-01T00:00:00Z', 'v4'),
];

describe('the retention plan', () => {
  it('reads the references of live objects: workloads, revisions, Jobs and pods', () => {
    const references = liveReferences([
      {
        kind: 'ControllerRevision',
        data: {
          spec: { template: { spec: { volumes: [{ projected: { sources: [{ configMap: { name: 'a' } }] } }] } } },
        },
      },
      {
        kind: 'CronJob',
        spec: {
          jobTemplate: {
            spec: { template: { spec: { containers: [{ envFrom: [{ secretRef: { name: 'b' } }], image: 'x' }] } } },
          },
        },
      },
      {
        kind: 'Pod',
        spec: { ephemeralContainers: [{ env: [{ valueFrom: { secretKeyRef: { name: 'c' } } }] }] },
        status: { containerStatuses: [{ imageID: `localhost/x@${digest('f')}` }] },
      },
    ]);
    expect([...references].sort()).toEqual(['configmap/a', `image/${digest('f')}`, 'secret/b', 'secret/c']);
  });

  it('protects the active, previous, open, grouped and live objects, and nothing else without a retention period', () => {
    const plan = prunePlan({
      deployId: 'dd-test',
      env: 'production',
      objects,
      descriptors,
      groups: [{ state: 'verified', components: { engine: 'dep-1' } }],
      references: new Set(['configmap/v5-conf']),
    });
    const reasons = Object.fromEntries(plan.entries.map(({ name, status, reasons: why }) => [name, [status, ...why]]));
    expect(reasons).toEqual({
      'old-conf': ['protected', 'no-retention-policy'],
      'v1-conf': ['protected', 'rollback-eligible'],
      'v1-env': ['protected', 'rollback-eligible'],
      'v2-conf': ['protected', 'previous'],
      'v3-conf': ['protected', 'active'],
      'v4-conf': ['protected', 'open'],
      'v5-conf': ['protected', 'live'],
    });
    expect(plan.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it('keeps the serving verified release group and the two before it, never a fourth', () => {
    const groups = ['dep-1', 'dep-2', 'dep-3', 'dep-4'].map((id) => ({
      state: 'verified',
      components: { engine: id },
    }));
    const all = ['v1', 'v2', 'v3', 'v4'].map((names, index) =>
      descriptor(`dep-${index + 1}`, 'rolled-back', `2026-0${index + 1}-01T00:00:00Z`, names),
    );
    const plan = prunePlan({
      deployId: 'dd-test',
      env: 'production',
      objects: ['v1', 'v2', 'v3', 'v4'].map((names) => ({
        kind: 'configmap',
        name: `${names}-conf`,
        createdAt: '2026-01-01T00:00:00Z',
      })),
      descriptors: all,
      groups,
      references: new Set(),
      retentionDays: 0,
    });
    expect(Object.fromEntries(plan.entries.map(({ name, status }) => [name, status]))).toEqual({
      'v1-conf': 'protected',
      'v2-conf': 'protected',
      'v3-conf': 'protected',
      'v4-conf': 'eligible',
    });
  });

  it('makes an unreferenced object eligible only past an explicit retention period, and changes its digest', () => {
    const base = { deployId: 'dd-test', env: 'production', objects, descriptors, references: new Set() };
    const now = new Date('2026-06-01T00:00:00Z');
    const kept = prunePlan({ ...base, retentionDays: 365, now });
    const due = prunePlan({ ...base, retentionDays: 30, now });
    expect(kept.entries.find(({ name }) => name === 'old-conf')).toMatchObject({
      status: 'protected',
      reasons: ['retention'],
    });
    expect(due.entries.filter(({ status }) => status === 'eligible').map(({ name }) => name)).toEqual([
      'old-conf',
      'v1-conf',
      'v5-conf',
      'v1-env',
    ]);
    expect(due.digest).not.toBe(kept.digest);
    expect(prunePlan({ ...base, retentionDays: 30, now }).digest).toBe(due.digest);
  });
});
