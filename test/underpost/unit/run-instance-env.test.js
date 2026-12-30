// `run instance` reads the Secrets of its deployment, or projects them outside production. The shell harness answers
// every command, and the run stops when it reads the pods of the first instance Deployment. Every file lives in a
// scratch checkout and a scratch state root.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import Underpost from '../../../packages/underpost-cli/src/index.js';
import UnderpostRun from '../../../packages/underpost-cli/src/cli/run.js';
import {
  planDeployment,
  transitionDeployment,
} from '../../../packages/underpost-cli/src/server/release/deployment-descriptor.js';
import { shellHarness } from '../../support/shell-harness.js';
import { deploymentStore } from '../support/deployment-store.js';
import { authorizeTestProcess } from '../support/authorized-process.js';

authorizeTestProcess();

const DEPLOY_ID = 'dd-fixture';
const ROLLOUT = 'first instance Deployment reached';

describe('run instance reads the Secrets of its deployment, or projects them outside production', () => {
  const cwd = process.cwd();
  let root;
  let applied;
  let harness;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'underpost-run-instance-env-'));
    process.chdir(root);
    vi.stubEnv('XDG_STATE_HOME', path.join(root, 'state'));
    const conf = `engine-private/conf/${DEPLOY_ID}`;
    fs.outputJsonSync(`${conf}/conf.server.json`, {});
    fs.outputJsonSync(`${conf}/conf.instances.json`, [
      {
        id: 'game',
        host: 'game.example.com',
        cmd: { production: ['exec game'], development: ['exec game'] },
        multiInstance: { variants: ['/', '/test'] },
      },
    ]);
    fs.outputFileSync(`${conf}/instances/game/env/production.env`, 'GAME_KEY=value\n');
    fs.outputFileSync(`${conf}/instances/game/env/development.env`, 'GAME_KEY=value\n');

    harness = shellHarness();
    applied = [];
    vi.spyOn(Underpost.ingress, 'provider').mockReturnValue('contour');
    vi.spyOn(Underpost.host, 'apply').mockReturnValue({});
    vi.spyOn(Underpost.app, 'apply').mockImplementation(async (context) => applied.push(context));
    // No colour of the family serves yet.
    vi.spyOn(Underpost.deploy, 'getCurrentTraffic').mockReturnValue('');
    vi.spyOn(Underpost.deploy, 'serviceHasReadyEndpoints').mockReturnValue(false);
    vi.spyOn(Underpost.deploy, 'resolveDeployNodes').mockReturnValue([]);
    vi.spyOn(Underpost.image, 'pullDockerHubImage').mockReturnValue(undefined);
    deploymentStore();
    vi.spyOn(Underpost.kubectl, 'get').mockImplementation(() => {
      throw new Error(ROLLOUT);
    });
  });

  afterEach(() => {
    harness.restore();
    process.chdir(cwd);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.removeSync(root);
  });

  const run = (options = {}) =>
    UnderpostRun.RUNNERS.instance('', {
      deployId: DEPLOY_ID,
      instanceId: 'game',
      namespace: 'fixture-workloads',
      replicas: '1',
      ...options,
    });

  it('refuses a production run without its deployment descriptor, before any read and any Secret', async () => {
    await expect(run({ env: 'production' })).rejects.toThrow(
      'A production instance deploys from its deployment: pass --deployment <id> for dd-fixture/game',
    );
    expect(applied).toEqual([]);
    expect(Underpost.host.apply).not.toHaveBeenCalled();
    expect(harness.calls).toEqual([]);
  });

  it('outside production, applies the Secret of each variant that has an env file, before any Deployment', async () => {
    await expect(run({ env: 'development' })).rejects.toThrow(ROLLOUT);
    expect(applied.map(({ env, args }) => ({ env, args }))).toEqual([
      { env: 'development', args: { 'deploy-id': DEPLOY_ID, 'instance-id': 'game' } },
    ]);
    expect(Underpost.host.apply).toHaveBeenCalledTimes(1);
  });

  it('with a configured deployment, projects no host or instance Secret', async () => {
    const planned = planDeployment({
      deployId: `${DEPLOY_ID}-game`,
      env: 'production',
      channel: 'private',
      component: { kind: 'instance', workload: DEPLOY_ID, family: 'game', instances: ['game', 'game-test'] },
    });
    const configured = [
      ['resolved', {}],
      ['built', { artifacts: { image: { reference: 'registry.example.com/game@sha256:abc' } } }],
      ['distributed', {}],
      ['configured', {}],
    ].reduce((descriptor, [state, sections]) => transitionDeployment(descriptor, state, sections), planned);
    await expect(run({ deployment: configured.deploymentId })).rejects.toThrow(ROLLOUT);
    expect(applied).toEqual([]);
    expect(Underpost.host.apply).not.toHaveBeenCalled();
    expect(Underpost.image.pullDockerHubImage.mock.calls[0][0].dockerhubImage).toBe(
      'registry.example.com/game@sha256:abc',
    );
    await expect(run({ deployment: configured.deploymentId, instanceId: 'other' })).rejects.toThrow(
      `Deployment ${configured.deploymentId} does not deploy dd-fixture/other`,
    );
  });

  it('applies and reads nothing when the run only exposes the instances', async () => {
    const result = await run({ env: 'production', expose: true, replicas: undefined });
    expect(result).toMatchObject({ result: 'exposed', hosts: ['game.example.com', 'game-test.example.com'] });
    expect(applied).toEqual([]);
    expect(Underpost.host.apply).not.toHaveBeenCalled();
    expect(harness.calls).toEqual([]);
  });
});
