// A Kind reset deletes one named cluster, and only when the current context proves it. The shell harness answers
// every command: no command reaches Docker or a cluster.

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
    [{ clusterName: '' }, 'names its one cluster with --kind-cluster <name>'],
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

  const reset = (clusterName, { context = PROVEN.context } = {}) => {
    harness = shellHarness([
      { match: /^kind get kubeconfig --name /, stdout: `clusters:\n- cluster:\n    server: ${PROVEN.kindServer}\n` },
      { match: /^kind get clusters$/, stdout: PROVEN.clusters.join('\n') },
      { match: /^kubectl config current-context$/, stdout: context },
      { match: /^kubectl config view --minify/, stdout: PROVEN.server },
    ]);
    return () => Underpost.cluster.safeResetKind({ clusterName });
  };
  const run = () => harness.calls.map(privilegedCommand);

  it('deletes the one proven cluster into a scratch kubeconfig, and prunes and removes nothing else', () => {
    expect(reset('underpost-e2e-1')()).toEqual({ deleted: 'underpost-e2e-1' });
    const deletes = run().filter((command) => /kind delete/.test(command));
    expect(deletes).toHaveLength(1);
    expect(deletes[0]).toMatch(/^kind delete cluster --name 'underpost-e2e-1' --kubeconfig '\/.+\/config'$/);
    expect(run().join('\n')).not.toMatch(/kind delete clusters|kind get clusters\)|prune|docker rm|\.kube|rm -rf/);
  });

  it('deletes nothing when the reset names no cluster, or when the context is another one', () => {
    expect(reset('')).toThrow('names its one cluster with --kind-cluster <name>');
    expect(run().filter((command) => /kind delete/.test(command))).toEqual([]);
    harness.restore();
    expect(reset('underpost-e2e-1', { context: 'kind-kind' })).toThrow(
      expect.objectContaining({ expected: true, message: expect.stringContaining('not kind-underpost-e2e-1') }),
    );
    expect(run().filter((command) => /kind delete/.test(command))).toEqual([]);
  });
});
