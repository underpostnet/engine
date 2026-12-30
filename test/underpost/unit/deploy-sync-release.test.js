// A rollout takes the lock of its target, then reads its state, plans and records the plan. A production rollout
// that names no deployment makes one under the same lock and advances its record at each stage. The scratch checkout
// holds the configuration, the platform catalog and the lifecycle store; the shell harness answers every command.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { PLATFORM_RUNTIMES } from '@underpostnet/runtime/catalog';
import Underpost from '../../../packages/underpost-cli/src/index.js';
import {
  deploymentDescriptors,
  planDeployment,
} from '../../../packages/underpost-cli/src/server/release/deployment-descriptor.js';
import {
  RELEASE_STAGES,
  SYNC_STAGES,
  syncDeployment,
  syncPlan,
} from '../../../packages/underpost-cli/src/server/rollout/deploy-sync.js';
import {
  openRolloutOperation,
  operationRecords,
  rolloutLockName,
} from '../../../packages/underpost-cli/src/server/rollout/operation.js';
import { syncInputFactory } from '../../../packages/underpost-cli/src/server/rollout/runner-input.js';
import { hostLockHolders } from '../../../packages/underpost-cli/src/server/runtime/host-lock.js';
import { shellHarness } from '../../support/shell-harness.js';
import { DIGEST, deploymentStore, moveDeployment as move } from '../support/deployment-store.js';

const DEPLOY_ID = 'dd-fixture-release';
const ENV = 'production';
const BUILD = {
  strategy: 'framework-default',
  image: 'example/express-workload',
  dockerfile: 'src/runtime/express/Dockerfile.staged',
  sources: [],
};
const ROLLOUT = { baselineReplicas: 1, cronJobs: 'none' };

let cwd;
let scratch;
let harness;
/** The cluster: the routed colour, and the pods and the ready endpoints of each colour. */
let cluster;
/** What a recovery reads from the cluster; null when the cluster gives no answer. */
let observed;
/** The holders of the rollout lock at each read of the routed colour. */
let holdersAtRead;

const platformCatalog = (capabilities) =>
  fs.outputFileSync(
    PLATFORM_RUNTIMES.express.catalog,
    `export default { runtime: 'express', capabilities: ${JSON.stringify(capabilities)} };\n`,
  );

const input = (options = {}) =>
  syncInputFactory({ options: { deployId: DEPLOY_ID, env: ENV, kubeadm: true, timezone: 'none', ...options } });
const descriptors = () => deploymentDescriptors(DEPLOY_ID, ENV);
const records = () => operationRecords(DEPLOY_ID, ENV);
const stagesOf = (record) => record.stages.filter(({ event }) => event === 'done').map(({ name }) => name);

beforeEach(() => {
  cwd = process.cwd();
  scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-sync-release-'));
  process.chdir(scratch);
  vi.stubEnv('XDG_STATE_HOME', nodePath.join(scratch, 'state'));
  fs.outputJsonSync(`./engine-private/conf/${DEPLOY_ID}/conf.server.json`, {});
  platformCatalog({ build: BUILD, rollout: ROLLOUT });
  harness = shellHarness();
  // The target serves blue with two ready pods.
  cluster = { traffic: 'blue', pods: { blue: 2 }, endpoints: { blue: 2 } };
  observed = null;
  holdersAtRead = [];
  const colourOf = (name) => /-(blue|green)(-service)?$/.exec(name)[1];
  vi.spyOn(Underpost.ingress, 'provider').mockReturnValue('contour');
  vi.spyOn(Underpost.deploy, 'getCurrentTraffic').mockImplementation(() => {
    holdersAtRead.push(hostLockHolders(rolloutLockName(DEPLOY_ID, ENV)).length);
    return cluster.traffic;
  });
  vi.spyOn(Underpost.deploy, 'deploymentReplicas').mockImplementation(
    ({ deployment }) => cluster.pods[colourOf(deployment)] ?? null,
  );
  vi.spyOn(Underpost.deploy, 'deploymentRollout').mockReturnValue('ready');
  vi.spyOn(Underpost.deploy, 'serviceReadyEndpoints').mockImplementation(
    ({ service }) => cluster.endpoints[colourOf(service)] ?? 0,
  );
  vi.spyOn(Underpost.deploy, 'switchTraffic').mockImplementation((deployId, env, colour) => {
    cluster.traffic = colour;
  });
  vi.spyOn(Underpost.kubectl, 'get').mockReturnValue([]);
  vi.spyOn(Underpost.host, 'read').mockReturnValue({});
  vi.spyOn(Underpost.monitor, 'monitorReadyRunner').mockImplementation(async (deployId, env, colour) => {
    cluster.pods[colour] = 2;
    cluster.endpoints[colour] = 2;
  });
  vi.spyOn(Underpost.tls, 'reconcile').mockResolvedValue({ unready: [], unchanged: [] });
  vi.spyOn(Underpost.ingress, 'reconcile').mockResolvedValue({ plan: [], unchanged: [] });

  // The deployment use cases keep the real descriptor store and reach no host and no cluster.
  deploymentStore({ image: `localhost/${BUILD.image}`, observed: () => observed });
});

afterEach(() => {
  harness.restore();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.chdir(cwd);
  fs.removeSync(scratch);
});

describe('the plan of a production rollout that names no deployment', () => {
  it('refuses an image or a command: the deployment it makes names both', () => {
    expect(() => input({ image: 'example/other:v1' })).toThrow(
      expect.objectContaining({
        expected: true,
        message: '--image: a production sync runs the image and command of the deployment it makes',
      }),
    );
  });

  it('refuses a catalog with no image build', async () => {
    platformCatalog({ rollout: ROLLOUT });
    await expect(syncPlan(input())).rejects.toMatchObject({
      expected: true,
      message: `The catalog of ${DEPLOY_ID} declares no image build`,
    });
  });

  it('plans the release stages before the rollout stages, from the build and the profile of the catalog', async () => {
    const { summary, makes } = await syncPlan(input());
    expect(makes).toBe(true);
    expect(summary).toMatchObject({
      mode: 'release',
      artifactPolicy: 'immutable',
      operation: 'sync-and-deploy',
      deployId: DEPLOY_ID,
      state: 'initialized',
      live: 'blue',
      deploys: 'green',
      replicas: 2,
      replicasFrom: 'serving-colour',
      build: { strategy: 'framework-default', image: BUILD.image },
    });
    expect(summary.stages.map(({ name }) => name)).toEqual([...RELEASE_STAGES.immutable, ...SYNC_STAGES]);
    expect(RELEASE_STAGES).toEqual({
      immutable: ['plan', 'resolve', 'build', 'configure'],
      ephemeral: ['plan', 'resolve', 'configure'],
    });
    // The profile of the catalog sets up no cron job, and the caller gave no flag for it.
    expect(summary.stages.find(({ name }) => name === 'cron').skipped).toBe('the rollout sets up no cron job');
  });

  it('plans on a dry run with no lock, no record, no descriptor and only reads of the cluster', async () => {
    const plan = vi.spyOn(Underpost.deployment, 'plan');
    const result = await syncDeployment({ ...input(), dryRun: true });
    expect(result).toMatchObject({ mode: 'release', dryRun: true, result: 'planned', snapshotNotReserved: true });
    expect(result.observedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(plan).not.toHaveBeenCalled();
    expect(harness.calls.filter((command) => !/^kubectl get /.test(command))).toEqual([]);
    expect(holdersAtRead).toEqual([0]);
    expect(records()).toEqual([]);
    expect(descriptors()).toEqual([]);
  });
});

describe('a production rollout that names no deployment', () => {
  it('holds the lock of its target at each read of it, and records its plan before the first stage', async () => {
    const result = await syncDeployment(input());
    expect(result).toMatchObject({ mode: 'release', result: 'promoted', deploys: 'green' });
    expect(result.deployment).toBe(descriptors()[0].deploymentId);
    expect(holdersAtRead.length).toBeGreaterThan(1);
    expect(holdersAtRead.every((holders) => holders === 1)).toBe(true);
    expect(hostLockHolders(rolloutLockName(DEPLOY_ID, ENV))).toEqual([]);
    const [record] = records();
    expect(record).toMatchObject({ runner: 'sync', state: 'succeeded' });
    expect(record.plan).toMatchObject({ mode: 'release', live: 'blue', deploys: 'green', replicas: 2 });
  });

  it('makes one deployment and advances its record to verified, with the replica intent and both colours', async () => {
    await syncDeployment(input());
    const [descriptor, ...others] = descriptors();
    expect(others).toEqual([]);
    expect(descriptor.transitions.map(({ state }) => state)).toEqual([
      'planned',
      'resolved',
      'built',
      'distributed',
      'configured',
      'applied',
      'ready',
      'promoted',
      'verified',
    ]);
    expect(descriptor).toMatchObject({ schema: 2, artifactPolicy: 'immutable', operationId: records()[0].operationId });
    expect(descriptor.rollout).toMatchObject({
      replicas: 2,
      replicasFrom: 'serving-colour',
      colour: { candidate: 'green', previous: 'blue' },
    });
    expect(Underpost.deployment.plan).toHaveBeenCalledWith(DEPLOY_ID, {
      env: ENV,
      channel: 'private',
      replicas: 2,
      replicasFrom: 'serving-colour',
      operationId: records()[0].operationId,
    });
    expect(cluster.traffic).toBe('green');
  });

  it('runs each stage in order: the deployment, the manifests of it, the candidate, the readiness, the route', async () => {
    await syncDeployment(input());
    const [record] = records();
    expect(stagesOf(record)).toEqual([
      'plan',
      'resolve',
      'build',
      'configure',
      'ssr',
      'manifest-render',
      'candidate-apply',
      'readiness',
      'promotion',
      'routing',
      'tls',
      'post-verify',
    ]);
    const { deploymentId } = descriptors()[0];
    const deploys = harness.calls.filter((command) => / deploy /.test(command));
    expect(deploys).toHaveLength(2);
    for (const command of deploys) {
      expect(command).toContain(`--deployment '${deploymentId}'`);
      expect(command).toContain('--replicas 2 --versions green');
      // The image and the pod command come from the deployment.
      expect(command).not.toContain('--cmd');
    }
    // The ports come from the committed configuration, as in the sealed environment: no `--sync`.
    expect(deploys[0]).toContain(`--build-manifest --info-router --image 'localhost/${BUILD.image}@${DIGEST}'`);
    expect(Underpost.deployment.verify).toHaveBeenCalledWith(deploymentId, { colour: 'green' });
    expect(Underpost.deploy.switchTraffic).toHaveBeenCalledWith(
      DEPLOY_ID,
      ENV,
      'green',
      2,
      expect.any(String),
      expect.objectContaining({ deployment: deploymentId }),
    );
  });

  it('takes the pod count the caller names, and keeps it in the deployment', async () => {
    const result = await syncDeployment(input({ replicas: '3' }));
    expect(result).toMatchObject({ replicas: 3, replicasFrom: '--replicas' });
    expect(descriptors()[0].rollout.replicas).toBe(3);
  });

  it('keeps in the deployment the pod count it planned: a later read of the colour that serves changes none', async () => {
    Underpost.monitor.monitorReadyRunner.mockImplementation(async () => {
      cluster.pods = { blue: 7, green: 2 };
      cluster.endpoints.green = 2;
    });
    const result = await syncDeployment(input());
    expect(result).toMatchObject({ replicas: 2, replicasFrom: 'serving-colour' });
    expect(descriptors()[0].rollout).toMatchObject({ replicas: 2, replicasFrom: 'serving-colour' });
    expect(Underpost.deploy.switchTraffic.mock.calls[0][3]).toBe(2);
  });

  it('refuses a second rollout of the target while the first one holds its lock, before any read', async () => {
    const first = await openRolloutOperation({ runner: 'fixture', deployId: DEPLOY_ID, env: ENV, plan: {} });
    try {
      await expect(syncDeployment(input())).rejects.toMatchObject({
        expected: true,
        message: expect.stringContaining(`${DEPLOY_ID} ${ENV} is in an operation: process ${process.pid}`),
      });
      expect(holdersAtRead).toEqual([]);
      expect(descriptors()).toEqual([]);
      expect(records()).toHaveLength(1);
    } finally {
      first.end('failed-before-change');
    }
  });

  it('closes a refusal of the plan under the lock as failed-before-change, with no descriptor', async () => {
    cluster = { traffic: null, pods: {}, endpoints: {} };
    await expect(syncDeployment(input())).rejects.toThrow('sync-and-deploy starts no first deployment');
    expect(records()[0]).toMatchObject({ state: 'failed-before-change', stages: [] });
    expect(descriptors()).toEqual([]);
    expect(hostLockHolders(rolloutLockName(DEPLOY_ID, ENV))).toEqual([]);
  });

  it('stops before the configuration when the target routes another colour after the build', async () => {
    Underpost.deployment.build.mockImplementation(async (deploymentId) => {
      move(deploymentId, 'built');
      move(deploymentId, 'distributed');
      cluster = { traffic: 'green', pods: { blue: 2, green: 2 }, endpoints: { blue: 2, green: 2 } };
    });
    await expect(syncDeployment(input())).rejects.toThrow(
      `${DEPLOY_ID} ${ENV} changed while its deployment was made: nothing was applied. Sync again.`,
    );
    expect(Underpost.deployment.configure).not.toHaveBeenCalled();
    expect(records()[0]).toMatchObject({ state: 'failed-before-change' });
    expect(descriptors()[0].state).toBe('failed-before-kubernetes-change');
    expect(harness.calls.filter((command) => / deploy /.test(command))).toEqual([]);
  });

  it('closes the deployment when its image build fails: no host changed', async () => {
    Underpost.deployment.build.mockRejectedValue(new Error('the image build failed'));
    await expect(syncDeployment(input())).rejects.toThrow(
      /the image build failed \(operation op-.*: failed-before-change\)/,
    );
    expect(descriptors()[0].state).toBe('failed-before-host-change');
    // A closed deployment and a closed record block no next rollout.
    Underpost.deployment.build.mockImplementation(async (deploymentId) => {
      move(deploymentId, 'built');
      const image = { reference: `localhost/${BUILD.image}@${DIGEST}`, digest: DIGEST, nodes: [] };
      return move(deploymentId, 'distributed', { artifacts: { image, bundle: null, content: null } });
    });
    expect(await syncDeployment(input())).toMatchObject({ result: 'promoted' });
    expect(descriptors().map(({ state }) => state)).toEqual(['verified', 'failed-before-host-change']);
  });

  it('closes the deployment as failed-before-promotion when the candidate does not become ready', async () => {
    Underpost.monitor.monitorReadyRunner.mockRejectedValue(new Error('the pods did not become ready'));
    await expect(syncDeployment(input())).rejects.toThrow(/the pods did not become ready \(operation op-.*: partial\)/);
    const [descriptor] = descriptors();
    expect(descriptor.state).toBe('failed-before-promotion');
    expect(descriptor.errors.at(-1).message).toBe('the pods did not become ready');
    expect(Underpost.deploy.switchTraffic).not.toHaveBeenCalled();
    expect(Underpost.deployment.recover).not.toHaveBeenCalled();
    expect(cluster.traffic).toBe('blue');
  });

  it('closes the deployment as failed-before-promotion when its pods differ from it', async () => {
    Underpost.deployment.verify.mockRejectedValue(new Error('Pods differ: a pod runs another image'));
    await expect(syncDeployment(input())).rejects.toThrow('Pods differ');
    expect(descriptors()[0].state).toBe('failed-before-promotion');
    expect(Underpost.deploy.switchTraffic).not.toHaveBeenCalled();
  });

  it('leaves a stop after the route change to an operator when the cluster does not say what serves', async () => {
    Underpost.deploy.switchTraffic.mockImplementation(() => {
      throw new Error('the route change stopped');
    });
    await expect(syncDeployment(input())).rejects.toThrow(
      /the route change stopped \(operation op-.*: recovery-required\)/,
    );
    expect(Underpost.deployment.recover).toHaveBeenCalledWith(descriptors()[0].deploymentId);
    expect(descriptors()[0].state).toBe('recovery-required');
    expect(records()[0].state).toBe('recovery-required');
    // The record with no end blocks the next rollout of the target.
    await expect(syncDeployment({ ...input(), dryRun: true })).rejects.toThrow(
      /is inconsistent: operation op-\S+ of sync stopped as recovery-required/,
    );
  });
});

describe('the first deployment of a production target', () => {
  beforeEach(() => {
    cluster = { traffic: null, pods: {}, endpoints: {} };
  });

  it('plans from the uninitialized state with the baseline of the rollout profile, and reconciles the certificates', async () => {
    const { summary } = await syncPlan(input({ init: true }));
    expect(summary).toMatchObject({
      mode: 'release',
      operation: 'init',
      state: 'uninitialized',
      live: '',
      deploys: 'green',
      replicas: 1,
      replicasFrom: 'profile-baseline',
    });
    expect(summary.stages.find(({ name }) => name === 'tls').skipped).toBe(undefined);
    expect(summary.stages.find(({ name }) => name === 'fallback').skipped).toBe('no shared gateway');
  });

  it('makes a deployment, advances it to verified and routes its colour', async () => {
    const result = await syncDeployment(input({ init: true }));
    expect(result).toMatchObject({ operation: 'init', result: 'promoted', deploys: 'green', replicas: 1 });
    const [descriptor] = descriptors();
    expect(descriptor.state).toBe('verified');
    expect(descriptor.rollout).toMatchObject({ replicas: 1, colour: { candidate: 'green', previous: '' } });
    expect(Underpost.tls.reconcile).toHaveBeenCalledWith({
      apply: true,
      options: expect.objectContaining({ env: ENV, deployId: DEPLOY_ID }),
    });
    expect(stagesOf(records()[0])).toContain('tls');
    expect(cluster.traffic).toBe('green');
  });

  it('takes the documents of the gateway from the first pod when the host renders none', async () => {
    fs.outputJsonSync(`./engine-private/conf/${DEPLOY_ID}/conf.server.json`, {
      'example.org': { '/': { client: 'default' } },
    });
    fs.outputJsonSync(`./engine-private/conf/${DEPLOY_ID}/conf.ssr.json`, {
      Default: { views: [{ path: '/maintenance', client: 'Maintenance', maintenanceDefault: true }] },
    });
    Underpost.ingress.provider.mockReturnValue('gateway-api');
    vi.spyOn(Underpost.deploy, 'syncStaticAssets').mockReturnValue([
      { source: null, assetPath: 'example.org/root/maintenance/index.html' },
    ]);

    await expect(syncDeployment(input({ init: true, skipFullBuild: true }))).resolves.toMatchObject({
      result: 'promoted',
    });
    expect(stagesOf(records()[0])).toEqual(expect.arrayContaining(['gateway', 'fallback', 'promotion']));

    cluster = { traffic: null, pods: {}, endpoints: {} };
    await expect(syncDeployment(input({ init: true }))).rejects.toThrow('missing configured assets');
  });

  it('takes the documents of a new host from the target: the colour that serves holds none', async () => {
    Underpost.ingress.provider.mockReturnValue('gateway-api');
    vi.spyOn(Underpost.deploy, 'syncStaticAssets').mockReturnValue([
      { source: 'workload', assetPath: 'example.org/root/maintenance/index.html' },
      { source: null, assetPath: 'new.example.org/root/maintenance/index.html' },
    ]);
    const serving = () => (cluster = { traffic: 'blue', pods: { blue: 1 }, endpoints: { blue: 1 } });

    serving();
    await expect(syncDeployment(input({ skipFullBuild: true }))).resolves.toMatchObject({ result: 'promoted' });
    expect(cluster.traffic).toBe('green');

    // A host that renders the documents itself has no reason to miss one.
    serving();
    await expect(syncDeployment(input())).rejects.toThrow(
      'missing configured assets: new.example.org/root/maintenance/index.html',
    );
    expect(cluster.traffic).toBe('blue');
  });

  it('takes the routing and the TLS of its hosts on each rollout, also after a verified one: a host can be new', async () => {
    const skippedOf = async (options) =>
      (await syncPlan(input(options))).summary.stages.filter(({ skipped }) => skipped).map(({ name }) => name);
    cluster = { traffic: 'blue', pods: { blue: 2 }, endpoints: { blue: 2 } };
    await syncDeployment(input());
    const reconciled = { apply: true, options: expect.objectContaining({ env: ENV, deployId: DEPLOY_ID }) };
    expect(Underpost.ingress.reconcile).toHaveBeenCalledExactlyOnceWith(reconciled);
    expect(Underpost.tls.reconcile).toHaveBeenCalledExactlyOnceWith(reconciled);
    expect(Underpost.ingress.reconcile.mock.invocationCallOrder[0]).toBeLessThan(
      Underpost.tls.reconcile.mock.invocationCallOrder[0],
    );
    expect(descriptors()[0].state).toBe('verified');
    const skipped = await skippedOf();
    expect(skipped).not.toContain('routing');
    expect(skipped).not.toContain('tls');
  });

  it('refuses a target that routes a colour, and one whose objects disagree', async () => {
    cluster = { traffic: 'blue', pods: { blue: 2 }, endpoints: { blue: 2 } };
    await expect(syncPlan(input({ init: true }))).rejects.toThrow(
      `${DEPLOY_ID} ${ENV} routes blue: init starts a first deployment only and resets nothing`,
    );
    cluster = { traffic: null, pods: { green: 1 }, endpoints: {} };
    await expect(syncPlan(input({ init: true }))).rejects.toThrow('is inconsistent: green has a Deployment');
    expect(() => input({ init: true, recover: true })).toThrow('init starts a first deployment only');
  });

  it('refuses a catalog with no rollout profile: no count is the default', async () => {
    platformCatalog({ build: BUILD });
    await expect(syncPlan(input({ init: true }))).rejects.toThrow(
      `sync takes --replicas <n>: ${DEPLOY_ID} ${ENV} routes no colour and its catalog declares no rollout profile`,
    );
    expect((await syncPlan(input({ init: true, replicas: '2' }))).summary).toMatchObject({
      replicas: 2,
      replicasFrom: '--replicas',
    });
  });

  it('never starts from a target that gives no answer', async () => {
    harness.restore();
    harness = shellHarness([
      { match: /^kubectl get namespace /, code: 1, stderr: 'Unable to connect to the server: dial tcp: i/o timeout' },
    ]);
    await expect(syncPlan(input({ init: true }))).rejects.toThrow(
      `The state of ${DEPLOY_ID} ${ENV} is unknown: the cluster gives no answer: Unable to connect to the server`,
    );
  });
});

describe('a rollout of a deployment a caller made', () => {
  const configured = (fields = {}) => {
    const { deploymentId } = planDeployment({
      deployId: DEPLOY_ID,
      env: ENV,
      channel: 'private',
      replicas: 4,
      ...fields,
    });
    move(deploymentId, 'resolved');
    move(deploymentId, 'built');
    const image = { reference: `localhost/${BUILD.image}@${DIGEST}`, digest: DIGEST, nodes: [] };
    move(deploymentId, 'distributed', { artifacts: { image, bundle: null, content: null } });
    move(deploymentId, 'configured');
    return deploymentId;
  };

  it('takes the pod count of the deployment over the profile and the colour that serves', async () => {
    const { summary, makes } = await syncPlan(input({ deployment: configured() }));
    expect(makes).toBe(false);
    expect(summary).toMatchObject({ mode: 'rollout', replicas: 4, replicasFrom: 'deployment' });
    expect(summary.stages.map(({ name }) => name)).toEqual(SYNC_STAGES);
  });

  it('makes no second deployment, and advances the one it runs to verified', async () => {
    const deploymentId = configured();
    expect(await syncDeployment(input({ deployment: deploymentId }))).toMatchObject({ result: 'promoted' });
    expect(Underpost.deployment.plan).not.toHaveBeenCalled();
    expect(Underpost.deployment.build).not.toHaveBeenCalled();
    expect(descriptors().map(({ state }) => state)).toEqual(['verified']);
  });

  it('stops at promoted for a deployment of a release group: the group verifies it after its content', async () => {
    const deploymentId = configured({ group: 'grp-20261207T000000000Z-abcdef' });
    expect(await syncDeployment(input({ deployment: deploymentId }))).toMatchObject({ result: 'promoted' });
    expect(descriptors().map(({ state }) => state)).toEqual(['promoted']);
  });

  it('runs a deployment from configured only: a verified one is reconciled by deploy', async () => {
    const deploymentId = configured();
    await syncDeployment(input({ deployment: deploymentId }));
    await expect(syncPlan(input({ deployment: deploymentId }))).rejects.toThrow(
      `Deployment ${deploymentId} is verified: sync runs a deployment from configured. Use deploy --deployment ` +
        `${deploymentId} to reconcile it, or promote to route it.`,
    );
  });

  it('refuses a deployment of another target', async () => {
    const deploymentId = configured();
    fs.outputJsonSync('./engine-private/conf/dd-other/conf.server.json', {});
    await expect(syncPlan({ ...input({ deployment: deploymentId }), deployId: 'dd-other' })).rejects.toThrow(
      `Deployment ${deploymentId} is ${DEPLOY_ID} ${ENV}, not dd-other ${ENV}`,
    );
  });
});
