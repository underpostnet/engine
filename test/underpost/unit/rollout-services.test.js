// The plans and the side effects of the rollout use cases. The shell harness answers every command, the cluster reads
// come from one in-memory table, and the configuration and the operation records live in scratch directories. No test
// reaches a cluster.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import Underpost from '../../../packages/underpost-cli/src/index.js';
import {
  instanceInputFactory,
  instancePromoteInputFactory,
  promoteInputFactory,
  syncInputFactory,
} from '../../../packages/underpost-cli/src/server/rollout/runner-input.js';
import { deployInstances } from '../../../packages/underpost-cli/src/server/rollout/instance-rollout.js';
import { promoteInstances } from '../../../packages/underpost-cli/src/server/rollout/instance-promotion.js';
import {
  openRolloutOperation,
  operationRecords,
  withRolloutOperation,
} from '../../../packages/underpost-cli/src/server/rollout/operation.js';
import { deploymentDescriptors } from '../../../packages/underpost-cli/src/server/release/deployment-descriptor.js';
import { promoteTraffic } from '../../../packages/underpost-cli/src/server/rollout/traffic-promotion.js';
import { syncDeployment } from '../../../packages/underpost-cli/src/server/rollout/deploy-sync.js';
import { shellHarness } from '../../support/shell-harness.js';
import { deploymentStore } from '../support/deployment-store.js';
import { authorizeTestProcess } from '../support/authorized-process.js';

authorizeTestProcess();

const DEPLOY_ID = 'dd-fixture-rollout';
const ENV = 'development';

let cwd;
let scratch;
let harness;
/** The cluster: the colour each traffic Service routes, and the pods and ready endpoints of each colour Deployment. */
let cluster;

/** The commands that change a cluster or a host. */
const changes = () => harness.calls.filter((call) => !/^kubectl get |^kubectl diff /.test(call));
const records = (deployId = DEPLOY_ID) => operationRecords(deployId, ENV);
const colourOf = (name) => /-(blue|green)(-service)?$/.exec(name)?.[1];
const baseOf = (name) => name.replace(/-(development|production)-(blue|green)(-service)?$/, '');

beforeEach(() => {
  cwd = process.cwd();
  scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-rollout-services-'));
  process.chdir(scratch);
  vi.stubEnv('XDG_STATE_HOME', nodePath.join(scratch, 'state'));
  const conf = `./engine-private/conf/${DEPLOY_ID}`;
  fs.outputJsonSync(`${conf}/conf.server.json`, {});
  fs.outputJsonSync('./engine-private/deploy/conf.cluster.json', {
    environments: {
      development: {
        context: 'kind-kind',
        profile: 'recommended',
        routing: { provider: 'contour' },
        tls: { mode: 'none' },
      },
    },
  });
  fs.outputJsonSync(`${conf}/conf.instances.json`, [
    {
      id: 'game',
      host: 'game.fixture.test',
      path: '/',
      fromPort: 8081,
      toPort: 8081,
      cmd: { development: ['exec game'] },
    },
  ]);
  harness = shellHarness();
  // The deployment serves blue with two pods; green has two ready pods that take no traffic.
  cluster = {
    traffic: { [DEPLOY_ID]: 'blue', [`${DEPLOY_ID}-game`]: 'blue' },
    pods: { [DEPLOY_ID]: { blue: 2, green: 2 }, [`${DEPLOY_ID}-game`]: { blue: 3 } },
    endpoints: { [DEPLOY_ID]: { blue: 2, green: 2 }, [`${DEPLOY_ID}-game`]: { blue: 3 } },
  };
  vi.spyOn(Underpost.ingress, 'provider').mockReturnValue('contour');
  vi.spyOn(Underpost.deploy, 'getCurrentTraffic').mockImplementation((deployId) => cluster.traffic[deployId] ?? null);
  vi.spyOn(Underpost.deploy, 'deploymentReplicas').mockImplementation(
    ({ deployment }) => cluster.pods[baseOf(deployment)]?.[colourOf(deployment)] ?? null,
  );
  vi.spyOn(Underpost.deploy, 'deploymentRollout').mockReturnValue('ready');
  vi.spyOn(Underpost.deploy, 'serviceReadyEndpoints').mockImplementation(
    ({ service }) => cluster.endpoints[baseOf(service)]?.[colourOf(service)] ?? 0,
  );
  vi.spyOn(Underpost.deploy, 'serviceHasReadyEndpoints').mockImplementation(
    ({ service }) => (cluster.endpoints[baseOf(service)]?.[colourOf(service)] ?? 0) > 0,
  );
  // A route change moves the traffic Service of the deployment.
  vi.spyOn(Underpost.deploy, 'switchTraffic').mockImplementation((deployId, env, traffic) => {
    cluster.traffic[deployId] = traffic;
  });
  deploymentStore();
});

afterEach(() => {
  harness.restore();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.chdir(cwd);
  fs.removeSync(scratch);
});

/** Leaves an operation record of a target that stopped after a change. */
const stopAfterChange = (deployId) =>
  withRolloutOperation({ runner: 'fixture', deployId, env: ENV, plan: {} }, async (operation) => {
    await operation.stage('route', async () => {});
    throw new Error('stopped');
  }).catch(() => {});

describe('rollout services: promote', () => {
  const promote = (options = {}) =>
    promoteTraffic(promoteInputFactory({ options: { deployId: DEPLOY_ID, env: ENV, traffic: 'green', ...options } }));

  it('plans a dry run with no lock, labels its snapshot as not reserved and changes nothing', async () => {
    const result = await promote({ dryRun: true });
    expect(result).toMatchObject({ dryRun: true, snapshotNotReserved: true });
    const { targets } = result;
    expect(targets).toMatchObject([{ deployId: DEPLOY_ID, from: 'blue', to: 'green', action: 'switch', replicas: 2 }]);
    expect(targets[0].result).toBe('planned');
    expect(Underpost.deploy.switchTraffic).not.toHaveBeenCalled();
    expect(changes()).toEqual([]);
    expect(records()).toEqual([]);
  });

  it('routes the colour, verifies it and records the operation', async () => {
    const { targets } = await promote();
    expect(targets).toMatchObject([{ to: 'green', result: 'promoted' }]);
    expect(Underpost.deploy.switchTraffic).toHaveBeenCalledWith(
      DEPLOY_ID,
      ENV,
      'green',
      2,
      expect.any(String),
      expect.objectContaining({ deployment: '' }),
    );
    expect(records()).toMatchObject([{ runner: 'promote', state: 'succeeded' }]);
    expect(records()[0].stages.map(({ name, event }) => `${name}:${event}`)).toEqual([
      'route:begin',
      'route:done',
      'verify:begin',
      'verify:done',
    ]);
  });

  it('routes once: the same command again changes nothing, and its record has no stage', async () => {
    await promote();
    const again = await promote();
    expect(again.targets).toMatchObject([{ action: 'none', result: 'already-serving' }]);
    expect(Underpost.deploy.switchTraffic).toHaveBeenCalledTimes(1);
    expect(records()).toHaveLength(2);
    expect(records()[0]).toMatchObject({ state: 'succeeded', stages: [] });
  });

  it('never selects a colour, and refuses a colour that takes no traffic before any change', async () => {
    cluster.endpoints[DEPLOY_ID].green = 0;
    await expect(promote()).rejects.toThrow(
      `${DEPLOY_ID} ${ENV} takes no traffic on green: its Deployment is ready with 0 ready endpoints`,
    );
    expect(records()).toMatchObject([{ state: 'failed-before-change', stages: [] }]);
  });

  it('takes the lock of the target before it reads it: a held target is refused with no read', async () => {
    const held = await openRolloutOperation({ runner: 'fixture', deployId: DEPLOY_ID, env: ENV, plan: {} });
    try {
      await expect(promote()).rejects.toThrow(`${DEPLOY_ID} ${ENV} is in an operation`);
      expect(Underpost.deploy.getCurrentTraffic).not.toHaveBeenCalled();
      expect(Underpost.deploy.switchTraffic).not.toHaveBeenCalled();
    } finally {
      held.end('failed-before-change');
    }
  });

  it('promotes several targets one transaction each, in the order of their ids, and stops at the first failure', async () => {
    const other = 'dd-fixture-alpha';
    fs.outputJsonSync(`./engine-private/conf/${other}/conf.server.json`, {});
    fs.outputFileSync('./engine-private/deploy/dd.routes', `${DEPLOY_ID},${other}`);
    cluster.traffic[other] = 'blue';
    cluster.pods[other] = { blue: 1, green: 1 };
    cluster.endpoints[other] = { blue: 1, green: 0 };
    const error = await promoteTraffic(
      promoteInputFactory({ options: { all: true, env: ENV, traffic: 'green' } }),
    ).catch((thrown) => thrown);
    expect(error.targets.map(({ deployId, result }) => [deployId, result])).toEqual([
      [other, 'not-started'],
      [DEPLOY_ID, 'not-started'],
    ]);
    expect(Underpost.deploy.switchTraffic).not.toHaveBeenCalled();
    cluster.endpoints[other].green = 1;
    const { targets } = await promoteTraffic(
      promoteInputFactory({ options: { all: true, env: ENV, traffic: 'green' } }),
    );
    expect(targets.map(({ deployId, result }) => [deployId, result])).toEqual([
      [other, 'promoted'],
      [DEPLOY_ID, 'promoted'],
    ]);
  });

  it('returns to the colour it served when the verification fails', async () => {
    Underpost.deploy.switchTraffic.mockImplementation(() => {});
    const error = await promote().catch((thrown) => thrown);
    expect(error.message).toContain(`${DEPLOY_ID} ${ENV} routes blue, not green`);
    expect(error.targets).toMatchObject([{ result: 'rolled-back' }]);
    expect(Underpost.deploy.switchTraffic.mock.calls.map(([, , traffic]) => traffic)).toEqual(['green', 'blue']);
    expect(records()).toMatchObject([{ state: 'rolled-back' }]);
    expect(records()[0].closedAt).not.toBe('');
  });

  it('leaves the target to an operator when the colour it served stops serving, and takes it back with --recover', async () => {
    Underpost.deploy.switchTraffic.mockImplementation(() => {
      cluster.endpoints[DEPLOY_ID].blue = 0;
    });
    const error = await promote().catch((thrown) => thrown);
    expect(error.targets).toMatchObject([{ result: 'recovery-required' }]);
    expect(records()).toMatchObject([{ state: 'recovery-required', closedAt: '' }]);
    await expect(promote({ dryRun: true })).rejects.toThrow('is inconsistent');
    Underpost.deploy.switchTraffic.mockImplementation((deployId, env, traffic) => {
      cluster.traffic[deployId] = traffic;
    });
    expect((await promote({ recover: true })).targets).toMatchObject([{ result: 'promoted' }]);
    expect(records().every(({ closedAt }) => closedAt)).toBe(true);
  });

  it('refuses a production route change that no deployment descriptor proves', async () => {
    await expect(promote({ env: 'production' })).rejects.toThrow(
      `No deployment of ${DEPLOY_ID} production deployed green: nothing proves what it runs`,
    );
    expect(Underpost.deploy.switchTraffic).not.toHaveBeenCalled();
  });
});

describe('rollout services: sync', () => {
  const sync = (options = {}) =>
    syncDeployment(syncInputFactory({ options: { deployId: DEPLOY_ID, env: ENV, kubeadm: true, ...options } }), {});

  it('renders the manifests of the colour it names, under a profile with no cluster access', async () => {
    const result = await sync({ renderOnly: true, replicas: '1' });
    expect(result).toMatchObject({ mode: 'render', deploys: 'green', replicas: 1, result: 'rendered' });
    expect(harness.calls).toHaveLength(1);
    expect(harness.calls[0]).toMatch(
      / deploy --kubeadm --replicas 1 --versions green --build-manifest .* dd-fixture-rollout development$/,
    );
    expect(Underpost.deploy.getCurrentTraffic).not.toHaveBeenCalled();
    expect(records()).toEqual([]);
  });

  it('plans a dry run: the colour that takes no traffic, the pods of the colour that serves, each stage', async () => {
    const result = await sync({ dryRun: true, timezone: 'none', deployIdCronJobs: 'none' });
    expect(result).toMatchObject({
      state: 'initialized',
      live: 'blue',
      deploys: 'green',
      replicas: 2,
      result: 'planned',
    });
    expect(result.stages.filter(({ skipped }) => skipped).map(({ name }) => name)).toEqual([
      'image',
      'timezone',
      'cron',
      'gateway',
      'fallback',
    ]);
    expect(result).toMatchObject({
      mode: 'release',
      artifactPolicy: 'ephemeral',
      operation: 'sync-and-deploy',
      replicasFrom: 'serving-colour',
      snapshotNotReserved: true,
    });
    expect(result.stages.slice(0, 3).map(({ name }) => name)).toEqual(['plan', 'resolve', 'configure']);
    expect(changes()).toEqual([]);
    expect(records()).toEqual([]);
    expect(deploymentDescriptors(DEPLOY_ID, ENV)).toEqual([]);
  });

  it('makes an ephemeral deployment under its lock and advances it to verified, with the image of its pods', async () => {
    vi.spyOn(Underpost.kubectl, 'get').mockReturnValue([]);
    vi.spyOn(Underpost.host, 'apply').mockReturnValue(undefined);
    vi.spyOn(Underpost.app, 'apply').mockResolvedValue(undefined);
    vi.spyOn(Underpost.monitor, 'monitorReadyRunner').mockResolvedValue({});
    vi.spyOn(Underpost.ingress, 'reconcile').mockResolvedValue({ plan: [], unchanged: [] });
    vi.spyOn(Underpost.tls, 'reconcile').mockResolvedValue({ unready: [], unchanged: [] });
    const result = await sync({ timezone: 'none', deployIdCronJobs: 'none', cmd: 'underpost start --run' });
    const [descriptor, ...others] = deploymentDescriptors(DEPLOY_ID, ENV);
    expect(others).toEqual([]);
    expect(result).toMatchObject({ result: 'promoted', deployment: descriptor.deploymentId, deploys: 'green' });
    expect(descriptor).toMatchObject({
      artifactPolicy: 'ephemeral',
      state: 'verified',
      operationId: records()[0].operationId,
      artifacts: { image: { reference: Underpost.deploy.defaultImageFactory(), source: 'platform-default' } },
      workload: { command: 'underpost start --run' },
      rollout: { replicas: 2, replicasFrom: 'serving-colour', colour: { candidate: 'green', previous: 'blue' } },
    });
    expect(descriptor.transitions.map(({ state }) => state)).toEqual([
      'planned',
      'resolved',
      'configured',
      'applied',
      'ready',
      'promoted',
      'verified',
    ]);
    // The deployment names the image and the start: the deploy commands name the deployment, never --cmd.
    const deploys = harness.calls.filter((command) => / deploy /.test(command));
    expect(deploys.length).toBeGreaterThan(0);
    for (const command of deploys) {
      expect(command).toContain(`--deployment '${descriptor.deploymentId}'`);
      expect(command).not.toContain('--cmd');
    }
    expect(
      records()[0]
        .stages.filter(({ event }) => event === 'done')
        .map(({ name }) => name),
    ).toEqual(expect.arrayContaining(['plan', 'resolve', 'configure', 'host-config', 'app-config', 'candidate-apply']));
  });

  it('takes the pod count the caller names over the count of the colour that serves', async () => {
    expect(await sync({ dryRun: true, replicas: '4' })).toMatchObject({ replicas: 4, replicasFrom: '--replicas' });
  });

  it('starts no first deployment: the refusal under the lock changes nothing and closes its record', async () => {
    cluster.traffic[DEPLOY_ID] = null;
    cluster.pods[DEPLOY_ID] = {};
    cluster.endpoints[DEPLOY_ID] = {};
    await expect(sync()).rejects.toThrow('routes no deployment: sync-and-deploy starts no first deployment');
    expect(changes()).toEqual([]);
    const [record, ...earlier] = records();
    expect(earlier).toEqual([]);
    expect(record).toMatchObject({ runner: 'sync', state: 'failed-before-change', stages: [] });
    expect(record.closedAt).not.toBe('');
    // A closed record blocks nothing: the same refusal again, and no inconsistent target.
    await expect(sync({ dryRun: true })).rejects.toThrow('routes no deployment');
  });

  it('recovers a routed colour that serves nothing only with --recover, and a pod count', async () => {
    cluster.pods[DEPLOY_ID] = { green: 2 };
    cluster.endpoints[DEPLOY_ID] = {};
    await expect(sync({ dryRun: true })).rejects.toThrow('is inconsistent: the routed colour blue serves nothing');
    await expect(sync({ dryRun: true, recover: true })).rejects.toThrow(
      `sync takes --replicas <n>: ${DEPLOY_ID} ${ENV} has no pod count on blue`,
    );
    expect(await sync({ dryRun: true, recover: true, replicas: '2' })).toMatchObject({
      state: 'inconsistent',
      deploys: 'green',
      result: 'planned',
    });
  });
});

describe('rollout services: instance', () => {
  const instance = (options = {}) =>
    deployInstances(
      instanceInputFactory({ options: { deployId: DEPLOY_ID, instanceId: 'game', env: ENV, ...options } }),
      {},
    );

  it('plans a dry run: the colour that takes no traffic, with the pods of the colour that serves', async () => {
    const result = await instance({ dryRun: true });
    expect(result).toMatchObject({ result: 'planned', hosts: ['game.fixture.test'], snapshotNotReserved: true });
    expect(result.instances.game).toMatchObject({
      live: 'blue',
      deploys: 'green',
      replicas: 3,
      image: { source: 'declared' },
    });
    expect(changes()).toEqual([]);
    expect(records(`${DEPLOY_ID}-game`)).toEqual([]);
  });

  it('refuses to replace the colour that serves', async () => {
    await expect(instance({ dryRun: true, traffic: 'blue' })).rejects.toThrow(
      'game serves blue: an instance rollout deploys the colour that takes no traffic',
    );
  });

  it('refuses an instance with no pod count when no colour of it serves', async () => {
    cluster.traffic[`${DEPLOY_ID}-game`] = null;
    await expect(instance({ dryRun: true })).rejects.toThrow(
      `instance takes --replicas <n>: game of ${DEPLOY_ID} has no serving colour to take the count from`,
    );
    expect((await instance({ dryRun: true, replicas: '1' })).instances.game).toMatchObject({
      deploys: 'blue',
      replicas: 1,
    });
  });

  it('refuses a family whose last operation stopped, unless the run recovers it', async () => {
    await stopAfterChange(`${DEPLOY_ID}-game`);
    await expect(instance({ dryRun: true })).rejects.toThrow(`${DEPLOY_ID}/game ${ENV} is inconsistent: operation op-`);
    expect((await instance({ dryRun: true, recover: true })).result).toBe('planned');
  });

  it('takes the lock of the deployment first: a held deployment refuses the rollout before any read', async () => {
    const held = await openRolloutOperation({ runner: 'fixture', deployId: DEPLOY_ID, env: ENV, plan: {} });
    try {
      await expect(instance()).rejects.toThrow(`${DEPLOY_ID}-game ${ENV} is in an operation`);
      expect(Underpost.deploy.getCurrentTraffic).not.toHaveBeenCalled();
      expect(deploymentDescriptors(`${DEPLOY_ID}-game`, ENV)).toEqual([]);
    } finally {
      held.end('failed-before-change');
    }
  });

  it('closes the ephemeral deployment it made when its rollout fails before the route', async () => {
    vi.spyOn(Underpost.host, 'apply').mockReturnValue(undefined);
    vi.spyOn(Underpost.kubectl, 'get').mockReturnValue([]);
    vi.spyOn(Underpost.deploy, 'buildGrpcServiceManifest').mockReturnValue('');
    vi.spyOn(Underpost.image, 'pullDockerHubImage').mockReturnValue(undefined);
    vi.spyOn(Underpost.namespace, 'podScheduling').mockReturnValue({});
    vi.spyOn(Underpost.deploy, 'resolveDeployNodes').mockReturnValue([]);
    vi.spyOn(Underpost.monitor, 'monitorReadyRunner').mockRejectedValue(new Error('the pods did not become ready'));
    await expect(instance()).rejects.toThrow('the pods did not become ready');
    const [descriptor] = deploymentDescriptors(`${DEPLOY_ID}-game`, ENV);
    expect(descriptor).toMatchObject({
      artifactPolicy: 'ephemeral',
      component: { kind: 'instance', workload: DEPLOY_ID, family: 'game', instances: ['game'] },
      state: 'failed-before-promotion',
      artifacts: { image: { instances: { game: Underpost.deploy.defaultImageFactory() } } },
      rollout: { instances: { game: { candidate: 'green', previous: 'blue', replicas: 3 } } },
    });
  });
});

describe('rollout services: instance-promote', () => {
  const promote = (options = {}) =>
    promoteInstances(
      instancePromoteInputFactory({
        options: { deployId: DEPLOY_ID, instanceId: 'game', env: ENV, traffic: 'green', ...options },
      }),
    );

  it('plans a dry run of the routes of each host and changes nothing', async () => {
    const result = await promote({ dryRun: true });
    expect(result).toMatchObject({ action: 'switch', result: 'planned', snapshotNotReserved: true });
    expect(result.instances.game).toMatchObject({
      host: 'game.fixture.test',
      selected: true,
      from: 'blue',
      to: 'green',
    });
    expect(Object.keys(result.hosts)).toEqual(['game.fixture.test']);
    expect(changes()).toEqual([]);
    expect(fs.existsSync(Underpost.deploy.gatewayConfDirFactory({ deployId: DEPLOY_ID, env: ENV }))).toBe(false);
    expect(records(`${DEPLOY_ID}-game`)).toEqual([]);
  });

  it('refuses a family whose last operation stopped, unless the run recovers it', async () => {
    await stopAfterChange(`${DEPLOY_ID}-game`);
    await expect(promote({ dryRun: true })).rejects.toThrow('Examine its routes, then promote it with --recover');
    expect((await promote({ dryRun: true, recover: true })).result).toBe('planned');
  });
});
