// The workload operations the run façade calls: a one-off cluster job, the stop of Deployments, a redeploy and the
// port listeners of the host. The shell harness answers every command: no command reaches the host or a cluster.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import Underpost from '../../../packages/underpost-cli/src/index.js';
import {
  clusterJobManifestFactory,
  hostAliasesFactory,
  runClusterJob,
} from '../../../packages/underpost-cli/src/server/ops/cluster-job.js';
import { portRangesFactory, stopPortListeners } from '../../../packages/underpost-cli/src/server/ops/port-listeners.js';
import { stopWorkloads } from '../../../packages/underpost-cli/src/server/rollout/workload-stop.js';
import { redeployDeployment } from '../../../packages/underpost-cli/src/server/rollout/redeploy.js';
import { operationRecords, rolloutLockName } from '../../../packages/underpost-cli/src/server/rollout/operation.js';
import { deployInputFactory } from '../../../packages/underpost-cli/src/server/rollout/runner-input.js';
import {
  planDeployment,
  readDescriptor,
  transitionDeployment,
} from '../../../packages/underpost-cli/src/server/release/deployment-descriptor.js';
import { hostLockHolders } from '../../../packages/underpost-cli/src/server/runtime/host-lock.js';
import { shellHarness } from '../../support/shell-harness.js';
import { DIGEST } from '../support/deployment-store.js';

let harness;

beforeEach(() => {
  harness = shellHarness();
});

afterEach(() => {
  harness.restore();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('a cluster job', () => {
  const params = {
    name: 'job-a',
    namespace: 'lab',
    args: ['echo ready'],
    env: { API_KEY: 'secret-value', PORT: 4001 },
  };

  it('carries the host store as its environment, and a redacted render hides every value', () => {
    expect(clusterJobManifestFactory(params)).toContain('value: "secret-value"');
    const redacted = clusterJobManifestFactory({ ...params, redact: true });
    expect(redacted).not.toContain('secret-value');
    expect(redacted).not.toContain('4001');
    expect(redacted).toContain('- name: API_KEY\n          value: "<redacted>"');
  });

  it('parses host aliases', () => {
    expect(hostAliasesFactory('10.0.0.1=a.test,b.test; 10.0.0.2=c.test')).toEqual([
      { ip: '10.0.0.1', hostnames: ['a.test', 'b.test'] },
      { ip: '10.0.0.2', hostnames: ['c.test'] },
    ]);
  });

  it('prints only the redacted manifest on a dry run and runs no command', async () => {
    vi.spyOn(Underpost.host.store, 'list').mockReturnValue({ API_KEY: 'secret-value' });
    const printed = vi.spyOn(console, 'log').mockImplementation(() => {});
    const result = await runClusterJob({ name: 'job-a', namespace: 'lab', args: ['echo ready'], dryRun: true });
    expect(result).toEqual({ name: 'job-a', namespace: 'lab', ready: false, dryRun: true });
    expect(printed.mock.calls.flat().join('\n')).not.toContain('secret-value');
    expect(harness.calls).toEqual([]);
  });
});

describe('the table of kubectl', () => {
  it('reads the node of a restarted pod, not its nominated node', () => {
    harness.route({
      match: 'kubectl get pods',
      stdout:
        'NAMESPACE   NAME        READY   STATUS    RESTARTS     AGE   IP          NODE         NOMINATED NODE\n' +
        'data        mongodb-0   1/1     Running   1 (5m ago)   9m    10.42.1.7   k3s-worker   <none>\n',
    });
    expect(Underpost.kubectl.get('mongodb')[0]).toMatchObject({
      NAME: 'mongodb-0',
      RESTARTS: '1 (5m ago)',
      NODE: 'k3s-worker',
    });
  });
});

describe('port listeners', () => {
  it('parses single ports and ranges', () => {
    expect(portRangesFactory('4001+2,3000')).toEqual([4001, 4002, 4003, 3000]);
    expect(portRangesFactory([8080])).toEqual([8080]);
  });

  it('refuses a value that is not a port range', () => {
    for (const ports of ['0', '70000', 'http', '4001+-1'])
      expect(() => portRangesFactory(ports)).toThrow(expect.objectContaining({ expected: true }));
  });

  it('stops the listeners of each port as root, through the privilege boundary', () => {
    stopPortListeners('4001+1');
    expect(harness.calls).toHaveLength(2);
    for (const command of harness.calls) expect(command.startsWith("'sudo'")).toBe(true);
    expect(harness.ran('lsof -t -i:4002')).toBe(true);
  });
});

describe('the stop of workloads', () => {
  it('plans literal Deployments on a dry run, labels the plan as not reserved and deletes nothing', async () => {
    vi.spyOn(Underpost.ingress, 'provider').mockReturnValue('contour');
    const result = await stopWorkloads({
      names: ['dd-core-production-green'],
      env: 'production',
      namespace: 'default',
      options: {},
      dryRun: true,
    });
    expect(result).toMatchObject({
      planned: ['dd-core-production-green'],
      stopped: [],
      dryRun: true,
      snapshotNotReserved: true,
    });
    expect(harness.calls).toEqual([]);
  });

  it('refuses a selection it cannot plan', async () => {
    vi.spyOn(Underpost.ingress, 'provider').mockReturnValue('contour');
    await expect(stopWorkloads({ env: 'production', namespace: 'default', options: {}, dryRun: true })).rejects.toThrow(
      expect.objectContaining({ expected: true }),
    );
  });

  it('stops the idle colour of a deployment under its rollout lock, with a record of the delete', async () => {
    const cwd = process.cwd();
    const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-stop-'));
    process.chdir(scratch);
    vi.stubEnv('XDG_STATE_HOME', nodePath.join(scratch, 'state'));
    try {
      vi.spyOn(Underpost.ingress, 'provider').mockReturnValue('contour');
      let lockAtRead = -1;
      vi.spyOn(Underpost.deploy, 'getCurrentTraffic').mockImplementation(() => {
        lockAtRead = hostLockHolders(rolloutLockName('dd-fixture', 'test')).length;
        return 'blue';
      });
      vi.spyOn(Underpost.kubectl, 'get').mockReturnValue([{ NAME: 'dd-fixture-test-green' }]);
      const result = await stopWorkloads({
        deployId: 'dd-fixture',
        env: 'test',
        namespace: 'default',
        options: {},
      });
      expect(result).toMatchObject({ planned: ['dd-fixture-test-green'], stopped: ['dd-fixture-test-green'] });
      expect(lockAtRead).toBe(1);
      expect(harness.calls).toEqual([
        'kubectl delete deployment dd-fixture-test-green -n default --ignore-not-found',
        'kubectl delete svc dd-fixture-test-green-service -n default --ignore-not-found',
      ]);
      const [record] = operationRecords('dd-fixture', 'test');
      expect(record).toMatchObject({ runner: 'stop', state: 'succeeded', operationId: result.operationId });
      expect(record.stages.map(({ name, event }) => `${name}:${event}`)).toEqual(['delete:begin', 'delete:done']);
    } finally {
      process.chdir(cwd);
      fs.removeSync(scratch);
    }
  });
});

describe('a deploy', () => {
  const IMAGE = `localhost/example/workload@${DIGEST}`;
  const CONFIGURATION = { configMap: { name: 'conf-1', uid: 'uid-conf' }, secret: { name: 'env-1', uid: 'uid-env' } };
  let cwd;
  let scratch;
  /** What the cluster holds of the green Deployment of the deployment, and of its configuration. */
  let live;
  let lockAtRead;

  /** A deployment of `env` that deployed green, moved through `states`. */
  const deployed = (states, env = 'production') => {
    const { deploymentId } = planDeployment({ deployId: 'dd-fixture', env, channel: 'private', replicas: 3 });
    const sections = {
      resolved: { sources: { shared: { commit: 'c0ffee' } } },
      built: { artifacts: { image: { reference: IMAGE, digest: DIGEST, nodes: [] }, bundle: null, content: null } },
      configured:
        env === 'production'
          ? { configuration: CONFIGURATION }
          : {
              artifacts: { image: { strategy: 'runtime-image', source: 'given', reference: 'example/workload:v1' } },
              workload: { command: '', skipFullBuild: false, pullBundle: false },
            },
      applied: { rollout: { replicas: 3, colour: { candidate: 'green', previous: 'blue' } } },
    };
    for (const state of states) transitionDeployment(readDescriptor(deploymentId), state, sections[state] ?? {});
    return deploymentId;
  };
  const VERIFIED = ['resolved', 'built', 'distributed', 'configured', 'applied', 'ready', 'promoted', 'verified'];
  const deploy = (options) => redeployDeployment(deployInputFactory({ options }));
  const records = (env = 'production') => operationRecords('dd-fixture', env);
  const changes = () => harness.calls.filter((command) => !/^kubectl get /.test(command));

  beforeEach(() => {
    cwd = process.cwd();
    scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-redeploy-'));
    process.chdir(scratch);
    vi.stubEnv('XDG_STATE_HOME', nodePath.join(scratch, 'state'));
    fs.outputJsonSync('./engine-private/conf/dd-fixture/conf.server.json', {});
    live = { image: IMAGE, replicas: 3, uids: { configmap: 'uid-conf', secret: 'uid-env' } };
    lockAtRead = [];
    harness.restore();
    harness = shellHarness([
      {
        match: /^kubectl get deployment dd-fixture-\w+-green .*containers\[0\]\.image/,
        get stdout() {
          return live.image;
        },
      },
      {
        match: /^kubectl get deployment dd-fixture-\w+-green .*\.spec\.replicas/,
        get stdout() {
          return `${live.replicas}`;
        },
      },
      {
        match: /^kubectl get configmap conf-1 /,
        get stdout() {
          return live.uids.configmap;
        },
      },
      {
        match: /^kubectl get secret env-1 /,
        get stdout() {
          return live.uids.secret;
        },
      },
    ]);
    // The target serves blue; green runs three ready pods of the verified deployment.
    vi.spyOn(Underpost.ingress, 'provider').mockReturnValue('contour');
    vi.spyOn(Underpost.deploy, 'getCurrentTraffic').mockImplementation(() => {
      lockAtRead.push(hostLockHolders(rolloutLockName('dd-fixture', 'production')).length);
      return 'blue';
    });
    vi.spyOn(Underpost.deploy, 'deploymentReplicas').mockImplementation(({ deployment }) =>
      deployment.endsWith('-blue') ? 2 : 3,
    );
    vi.spyOn(Underpost.deploy, 'deploymentRollout').mockReturnValue('ready');
    vi.spyOn(Underpost.deploy, 'serviceReadyEndpoints').mockImplementation(({ service }) =>
      service.includes('blue') ? 2 : 3,
    );
    vi.spyOn(Underpost.deploy, 'switchTraffic').mockReturnValue(undefined);
    vi.spyOn(Underpost.kubectl, 'get').mockReturnValue([]);
    vi.spyOn(Underpost.monitor, 'monitorReadyRunner').mockResolvedValue({});
    vi.spyOn(Underpost.deployment, 'verify').mockResolvedValue({ ok: true });
  });

  afterEach(() => {
    process.chdir(cwd);
    fs.removeSync(scratch);
  });

  it('takes one exact deployment, and no pod count, image, command or route from its caller', () => {
    expect(() => deployInputFactory({ options: { deployId: 'dd-fixture', env: 'production' } })).toThrow(
      'deploy reconciles one verified deployment: deploy --deployment <id>',
    );
    const deployment = 'dep-20261206T000000000Z-abcdef';
    for (const [name, value, reason] of [
      ['replicas', '2', 'it takes no --replicas'],
      ['image', 'example/other:v1', 'it takes no --image'],
      ['cmd', 'start', 'it takes no --cmd'],
      ['traffic', 'green', 'promote --deployment <id> routes a deployment'],
    ])
      expect(() => deployInputFactory({ options: { deployment, [name]: value } })).toThrow(reason);
  });

  it('plans a dry run with no lock and no record, and only reads the cluster', async () => {
    const deploymentId = deployed(VERIFIED);
    const plan = await deploy({ deployment: deploymentId, dryRun: true });
    expect(plan).toMatchObject({
      deployment: deploymentId,
      colour: 'green',
      serves: false,
      replicas: 3,
      replicasFrom: 'deployment',
      action: 'none',
      result: 'planned',
      snapshotNotReserved: true,
    });
    expect(changes()).toEqual([]);
    expect(records()).toEqual([]);
  });

  it('changes nothing when the colour already runs its deployment, under the rollout lock', async () => {
    const deploymentId = deployed(VERIFIED);
    expect(await deploy({ deployment: deploymentId })).toMatchObject({ result: 'already-reconciled' });
    expect(changes()).toEqual([]);
    expect(lockAtRead).toEqual([1]);
    expect(records()[0]).toMatchObject({ runner: 'deploy', state: 'succeeded', stages: [] });
    expect(hostLockHolders(rolloutLockName('dd-fixture', 'production'))).toEqual([]);
  });

  it('restarts the colour only when asked: a pod template change, then readiness and the pod check, no route', async () => {
    const deploymentId = deployed(VERIFIED);
    expect(await deploy({ deployment: deploymentId, restart: true })).toMatchObject({ result: 'restarted' });
    expect(changes()).toEqual(['kubectl rollout restart deployment/dd-fixture-production-green -n default']);
    expect(Underpost.monitor.monitorReadyRunner).toHaveBeenCalledWith(
      'dd-fixture',
      'production',
      'green',
      [],
      'default',
      { readyGate: 'runtime' },
    );
    expect(Underpost.deployment.verify).toHaveBeenCalledWith(deploymentId, { colour: 'green', dryRun: true });
    expect(Underpost.deploy.switchTraffic).not.toHaveBeenCalled();
    expect(readDescriptor(deploymentId).state).toBe('verified');
    expect(records()[0].stages.map(({ name, event }) => `${name}:${event}`)).toEqual([
      'restart:begin',
      'restart:done',
      'ready:begin',
      'ready:done',
      'verify:begin',
      'verify:done',
    ]);
  });

  it('applies the deployment again when its colour drifted, and keeps every route', async () => {
    const deploymentId = deployed(VERIFIED);
    live.image = 'localhost/example/workload:latest';
    expect(await deploy({ deployment: deploymentId })).toMatchObject({ action: 'apply', result: 'reconciled' });
    const applies = changes();
    expect(applies).toHaveLength(2);
    for (const command of applies) {
      expect(command).toContain(`--versions green --replicas 3 --deployment '${deploymentId}'`);
      expect(command).not.toContain('--build-manifest --sync');
    }
    expect(applies[0]).toContain('--build-manifest --info-router --traffic blue');
    expect(applies[1]).toContain('--disable-update-proxy');
    expect(Underpost.deploy.switchTraffic).not.toHaveBeenCalled();
  });

  it('refuses a deployment that is not verified, and names the operation that runs it', async () => {
    const configured = deployed(['resolved', 'built', 'distributed', 'configured']);
    await expect(deploy({ deployment: configured })).rejects.toThrow(
      `Deployment ${configured} is configured: deploy reconciles a verified deployment only. Run it with sync ` +
        `--deployment ${configured}.`,
    );
    expect(changes()).toEqual([]);
    expect(records()[0]).toMatchObject({ state: 'failed-before-change' });
  });

  it('refuses before any change a deployment whose configuration the cluster no longer holds', async () => {
    const deploymentId = deployed(VERIFIED);
    live.uids.secret = '';
    await expect(deploy({ deployment: deploymentId, restart: true })).rejects.toThrow(
      `Deployment ${deploymentId} names what the cluster no longer holds: secret env-1. Nothing was changed.`,
    );
    expect(changes()).toEqual([]);
  });

  it('refuses a deployment of another target than the one the caller names', async () => {
    const deploymentId = deployed(VERIFIED);
    await expect(deploy({ deployment: deploymentId, env: 'test' })).rejects.toThrow(
      `Deployment ${deploymentId} is dd-fixture production, not dd-fixture test`,
    );
  });

  it('reconciles an ephemeral deployment of a development target the same way', async () => {
    const deploymentId = deployed(
      ['resolved', 'configured', 'applied', 'ready', 'promoted', 'verified'],
      'development',
    );
    live.image = 'example/workload:v1';
    expect(await deploy({ deployment: deploymentId, restart: true })).toMatchObject({
      artifactPolicy: 'ephemeral',
      result: 'restarted',
    });
    expect(changes()).toEqual(['kubectl rollout restart deployment/dd-fixture-development-green -n default']);
  });
});
