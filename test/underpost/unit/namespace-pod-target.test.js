/**
 * The cluster target of a pod whose image holds no workspace: an instance image installs the CLI and nothing else.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import UnderpostNamespace from '../../../packages/underpost-cli/src/cli/namespace.js';

vi.mock('../../../packages/underpost-cli/src/server/runtime/workspace-contract.js', async (importOriginal) => {
  const absent = (name) => {
    throw Object.assign(new Error(`${name} is not in the workspace`), { expected: true });
  };
  return {
    ...(await importOriginal()),
    requireWorkspaceModule: absent,
    loadWorkspaceModule: async (name) => absent(name),
  };
});

// The container of a CI job holds /.dockerenv: here the service environment alone tells a pod.
vi.mock('@underpostnet/runtime/status', async (importOriginal) => ({
  ...(await importOriginal()),
  isOciRuntime: () => Boolean(process.env.KUBERNETES_SERVICE_HOST),
}));

const MISSING = '/nonexistent/engine-private/deploy/conf.cluster.json';

describe('cluster target without a workspace', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('resolves the service account of a pod with no cluster configuration', () => {
    vi.stubEnv('KUBERNETES_SERVICE_HOST', '10.96.0.1');
    expect(UnderpostNamespace.API.target({ path: MISSING, environment: 'production' })).toMatchObject({
      environment: 'production',
      context: '',
      source: 'the service account of the pod',
      cluster: null,
      blockers: [],
      refusal: '',
    });
  });

  it('still needs the placement profiles outside a pod', () => {
    vi.stubEnv('KUBERNETES_SERVICE_HOST', '');
    expect(() => UnderpostNamespace.API.target({ path: MISSING, environment: 'production' })).toThrow(
      'cluster is not in the workspace',
    );
  });
});
