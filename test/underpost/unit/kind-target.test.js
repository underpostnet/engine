// A Kind reset deletes one cluster, `kind` by default, and only when the current context proves it. The shell harness
// answers every command: no command reaches Docker or a cluster.

import { afterEach, describe, expect, it, vi } from 'vitest';
import Underpost from '../../../packages/underpost-cli/src/index.js';
import { kindClusterOf, kindResetRefusal } from '../../../packages/underpost-cli/src/server/cluster/kind-target.js';
import { privilegedCommand, shellHarness } from '../../support/shell-harness.js';

const PROVEN = {
  clusterName: 'underpost-e2e-1',
  clusters: ['kind', 'underpost-e2e-1'],
  context: 'kind-underpost-e2e-1',
  server: 'https://127.0.0.1:40001',
  kindServer: 'https://127.0.0.1:40001',
};

describe('the proof of a Kind reset', () => {
  it('names the cluster of a kind-<name> context, and none of another context', () => {
    expect(kindClusterOf('kind-underpost-e2e-1')).toBe('underpost-e2e-1');
    expect(kindClusterOf('kubernetes-admin@kubernetes')).toBe('');
    expect(kindClusterOf('')).toBe('');
  });

  it('takes a named cluster that the host has, that the current context names and whose API server it reaches', () => {
    expect(kindResetRefusal(PROVEN)).toBe('');
  });

  it.each([
    [{ clusterName: '' }, '"" is not a Kind cluster name'],
    [{ clusterName: 'Bad_Name' }, '"Bad_Name" is not a Kind cluster name'],
    [{ clusters: ['kind'] }, 'This host has no Kind cluster underpost-e2e-1: it has kind'],
    [{ context: 'kind-kind' }, 'The current context is kind-kind, not kind-underpost-e2e-1'],
    [{ server: 'https://127.0.0.1:40002' }, 'reaches https://127.0.0.1:40002, and Kind gives https://127.0.0.1:40001'],
    [{ kindServer: '' }, 'and Kind gives none for underpost-e2e-1'],
  ])('refuses a reset nothing proves: %o', (change, refusal) => {
    expect(kindResetRefusal({ ...PROVEN, ...change })).toContain(refusal);
  });
});

describe('the Kind reset of the cluster command', () => {
  let harness;
  afterEach(() => {
    harness.restore();
    vi.restoreAllMocks();
  });

  /** A reset on a host whose clusters hold the MongoDB data that `owners` names. */
  const reset = (params, { context = PROVEN.context, owners = [], broken } = {}) => {
    harness = shellHarness([
      ...(broken ? [{ match: broken, code: 1, stderr: 'the API server does not answer' }] : []),
      { match: /^kind get kubeconfig --name /, stdout: `clusters:\n- cluster:\n    server: ${PROVEN.kindServer}\n` },
      { match: /^kind get clusters$/, stdout: PROVEN.clusters.join('\n') },
      ...PROVEN.clusters.map((name) => ({ match: `kind get nodes --name '${name}'`, stdout: `${name}-worker\n` })),
      ...owners.map((name) => ({ match: new RegExp(`^docker inspect ${name}-worker .*Source`), stdout: 'yes' })),
      { match: /^kubectl config current-context$/, stdout: context },
      { match: /^kubectl config view --minify/, stdout: PROVEN.server },
    ]);
    return Underpost.cluster.safeResetKind(params);
  };
  const run = () => harness.calls.map(privilegedCommand);
  const deletes = () => run().filter((command) => /kind delete/.test(command));
  const dataRemovals = () => run().filter((command) => /rm .*\/data\/mongodb/.test(command));
  const E2E = { clusterName: 'underpost-e2e-1' };

  it('deletes the one proven cluster into a scratch kubeconfig, and prunes and removes nothing else', async () => {
    expect(await reset(E2E, { owners: ['underpost-e2e-1'] })).toEqual({ deleted: 'underpost-e2e-1', mongodb: 'kept' });
    expect(deletes()).toHaveLength(1);
    expect(deletes()[0]).toMatch(/^kind delete cluster --name 'underpost-e2e-1' --kubeconfig '\/.+\/config'$/);
    expect(run().join('\n')).not.toMatch(/kind delete clusters|kind get clusters\)|prune|docker rm|\.kube|rm -rf/);
    expect(run().join('\n')).not.toMatch(/kubectl delete|\/data\/mongodb/);
  });

  it('deletes the cluster kind when the reset names none', async () => {
    expect(await reset({}, { context: 'kind-kind' })).toEqual({ deleted: 'kind', mongodb: 'kept' });
    expect(deletes()).toEqual([expect.stringContaining("kind delete cluster --name 'kind' ")]);
  });

  it('deletes nothing when the context is another one', async () => {
    await expect(reset(E2E, { context: 'kind-kind' })).rejects.toMatchObject({
      expected: true,
      message: expect.stringContaining('not kind-underpost-e2e-1'),
    });
    expect(deletes()).toEqual([]);
  });

  it('removes MongoDB with its volumes and data before the cluster, only when the reset asks for it', async () => {
    const removed = await reset({ ...E2E, resetMongodb: true, namespace: 'data' }, { owners: ['underpost-e2e-1'] });
    expect(removed).toEqual({ deleted: 'underpost-e2e-1', mongodb: 'removed' });
    const order = [/delete statefulset mongodb -n data/, /delete pvc mongodb-storage-mongodb-0 -n data/, /delete pv /];
    const at = [...order, /rm .*\/data\/mongodb\/v0/, /kind delete cluster/].map((step) =>
      run().findIndex((command) => step.test(command)),
    );
    expect(at).not.toContain(-1);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    // The nodes of another cluster stay as they are.
    expect(run().filter((command) => /docker exec/.test(command) && !/underpost-e2e-1-worker/.test(command))).toEqual(
      [],
    );
  });

  it.each([
    [['kind', 'underpost-e2e-1'], 'belongs to kind, underpost-e2e-1'],
    [['kind'], 'belongs to kind, not to underpost-e2e-1 alone'],
    [[], 'belongs to no Kind cluster'],
  ])('keeps the MongoDB data that %j hold, and the cluster', async (owners, message) => {
    await expect(reset({ ...E2E, resetMongodb: true, namespace: 'data' }, { owners })).rejects.toMatchObject({
      expected: true,
      message: expect.stringContaining(message),
    });
    expect([...deletes(), ...dataRemovals()]).toEqual([]);
  });

  it('keeps the cluster when the removal of MongoDB fails, so the reset runs again', async () => {
    await expect(
      reset(
        { ...E2E, resetMongodb: true, namespace: 'data' },
        { owners: ['underpost-e2e-1'], broken: /^kubectl delete statefulset/ },
      ),
    ).rejects.toThrow();
    expect([...deletes(), ...dataRemovals()]).toEqual([]);
  });
});
