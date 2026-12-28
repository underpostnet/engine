// `deployment configure` writes its objects into the namespaces of the cluster that runs the deployment: it makes sure
// each one exists before the first object. The configuration itself is a stub; the descriptor store is real.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { PLATFORM_RUNTIMES } from '@underpostnet/runtime/catalog';

const calls = vi.hoisted(() => []);

vi.mock('../../../packages/underpost-cli/src/server/release/workload-config.js', async (importOriginal) => ({
  ...(await importOriginal()),
  materializeConfiguration: ({ releaseNamespace, config }) => {
    calls.push('materialize', config.commit);
    return {
      configMap: { name: 'conf' },
      secret: { name: 'env' },
      release: { namespace: releaseNamespace, secret: { name: 'release-env' } },
    };
  },
  materializeInstanceConfiguration: () => {
    calls.push('materialize');
    return { secrets: { game: { name: 'game-env' } } };
  },
}));

const { default: Underpost } = await import('../../../packages/underpost-cli/src/index.js');
const { planDeployment } = await import('../../../packages/underpost-cli/src/server/release/deployment-descriptor.js');
const { moveDeployment } = await import('../support/deployment-store.js');

const env = 'production';

let cwd;
let scratch;

/** A deployment whose image is on its nodes. */
const distributed = ({ deployId = 'dd-fixture', component } = {}) => {
  const { deploymentId } = planDeployment({ deployId, env, channel: 'private', ...(component ? { component } : {}) });
  moveDeployment(deploymentId, 'resolved', {
    sources: {
      shared: { commit: 'c'.repeat(40) },
      workloadConfig: { repository: 'owner/engine-fixture-config-private', commit: 'a'.repeat(40) },
    },
  });
  moveDeployment(deploymentId, 'built');
  moveDeployment(deploymentId, 'distributed');
  return deploymentId;
};

beforeEach(() => {
  cwd = process.cwd();
  scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-configure-'));
  process.chdir(scratch);
  vi.stubEnv('XDG_STATE_HOME', nodePath.join(scratch, 'state'));
  fs.outputFileSync(PLATFORM_RUNTIMES.express.catalog, `export default { runtime: 'express', capabilities: {} };\n`);
  calls.length = 0;
  vi.spyOn(Underpost.namespace, 'of').mockImplementation((resource) => `underpost-${resource}`);
  vi.spyOn(Underpost.namespace, 'ensure').mockImplementation(async ({ resource, options }) => {
    calls.push(`${resource} ${options.env} ${options.deployId}`);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.chdir(cwd);
  fs.removeSync(scratch);
});

describe('the namespaces of a deployment configuration', () => {
  it('exist before the ConfigMap and the Secrets of a workload', async () => {
    const { state } = await Underpost.deployment.configure(distributed(), {});
    expect(state).toBe('configured');
    // The configuration of the image build: the commit the deployment resolved.
    expect(calls).toEqual([
      'workloads production dd-fixture',
      'releases production dd-fixture',
      'materialize',
      'a'.repeat(40),
    ]);
  });

  it('exist before the Secrets of an instance family', async () => {
    const component = { kind: 'instance', workload: 'dd-fixture', family: 'game', instances: ['game'] };
    await Underpost.deployment.configure(distributed({ deployId: 'dd-fixture-game', component }), {});
    expect(calls).toEqual(['workloads production dd-fixture-game', 'materialize']);
  });

  it('stay as they are in a dry run', async () => {
    await Underpost.deployment.configure(distributed(), { dryRun: true });
    expect(calls).toEqual(['materialize', 'a'.repeat(40)]);
  });
});
