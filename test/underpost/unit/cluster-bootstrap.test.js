// The cluster bootstrap: its plan, the identity and the reset token of its cluster, and the coordinator with its
// operation record and its resume. The shell harness answers every command; the configuration, the catalog and the
// records are in a scratch checkout.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { PLATFORM_RUNTIME_CATALOGS } from '@underpostnet/runtime/catalog';
import Underpost from '../../../packages/underpost-cli/src/index.js';
import { EXECUTION_TARGET_ENV_KEY } from '../../../packages/underpost-cli/src/server/build/execution.js';
import {
  RESET_SCOPE,
  assertResetConfirmed,
  bootstrapCluster,
  clusterBootstrapPlanFactory,
  clusterIdentityFactory,
  missingPrerequisites,
  resetTokenFactory,
  resumeIdentityProblem,
  sourceSnapshot,
} from '../../../packages/underpost-cli/src/server/cluster/bootstrap.js';
import { syncDeployment } from '../../../packages/underpost-cli/src/server/rollout/deploy-sync.js';
import { operationRecords } from '../../../packages/underpost-cli/src/server/rollout/operation.js';
import { shellHarness } from '../../support/shell-harness.js';

// The first deployment of a production target is the rollout use case, which has its own tests.
vi.mock('../../../packages/underpost-cli/src/server/rollout/deploy-sync.js', async (importOriginal) => ({
  ...(await importOriginal()),
  syncDeployment: vi.fn(),
}));

// The pause between two infrastructure stages has no use with no control plane.
vi.mock('node:timers/promises', async (importOriginal) => ({
  ...(await importOriginal()),
  setTimeout: async () => undefined,
}));

const PARAMS = {
  cli: 'node bin',
  env: 'production',
  clusterType: 'kubeadm',
  deployList: ['dd-test', 'dd-static'],
  instancesByDeployId: { 'dd-test': { ids: [] }, 'dd-static': { ids: [] } },
  datastores: ['mariadb'],
  gatewayApi: true,
  platformNamespace: 'platform',
  workloadNamespace: 'workloads',
  deployFlags: '--kubeadm',
};
const NAMESPACES = { platform: 'platform', workloads: 'workloads' };
const LIVE = { context: 'kubernetes-admin@kubernetes', server: 'https://10.0.0.5:6443', fingerprint: 'uid-a' };

const ids = (plan) => plan.map(({ id }) => id);
const commands = (plan) => plan.flatMap(({ commands: list }) => list).join('\n');
const identityOf = (overrides = {}) =>
  clusterIdentityFactory({
    env: 'production',
    clusterType: 'kubeadm',
    namespaces: NAMESPACES,
    live: LIVE,
    host: 'node-a',
    ...overrides,
  });

describe('cluster bootstrap plan', () => {
  it('plans no destructive stage, no reset and no data operation without --reset', () => {
    for (const env of ['production', 'development']) {
      const plan = clusterBootstrapPlanFactory({ ...PARAMS, env });
      expect(plan.filter(({ destructive }) => destructive)).toEqual([]);
      expect(ids(plan)).not.toContain('reset');
      expect(commands(plan)).not.toMatch(/--reset|--drop|--import|\bdb\b/);
    }
  });

  it('orders the production stages: target, prerequisites, runtime, datastores, ingress, first deployments, verify', () => {
    expect(ids(clusterBootstrapPlanFactory(PARAMS))).toEqual([
      'target',
      'prerequisites',
      'control-plane',
      'mongodb',
      'mariadb',
      'valkey',
      'ingress',
      'cert-manager',
      'first-deployment:dd-test',
      'first-deployment:dd-static',
      'gateway-report',
      'verify',
    ]);
  });

  it('orders the stages of another environment the same way: each first deployment is a sync of its target', () => {
    expect(ids(clusterBootstrapPlanFactory({ ...PARAMS, env: 'development' }))).toEqual([
      'target',
      'prerequisites',
      'control-plane',
      'mongodb',
      'mariadb',
      'valkey',
      'ingress',
      'first-deployment:dd-test',
      'first-deployment:dd-static',
      'gateway-report',
      'verify',
    ]);
  });

  it('deploys the instances of a development deployment after it, through the instance use case', () => {
    const plan = clusterBootstrapPlanFactory({
      ...PARAMS,
      env: 'development',
      instancesByDeployId: { 'dd-test': { ids: ['api'] }, 'dd-static': { ids: [] } },
    });
    expect(plan.find(({ id }) => id === 'instances:dd-test')).toMatchObject({
      step: 'instances',
      deployId: 'dd-test',
      commands: [],
    });
    expect(ids(plan).indexOf('instances:dd-test')).toBe(ids(plan).indexOf('first-deployment:dd-test') + 1);
  });

  it('plans a Kind reset of the one cluster its context names', () => {
    const plan = clusterBootstrapPlanFactory({ ...PARAMS, clusterType: 'kind', reset: true, kindCluster: 'e2e-1' });
    expect(plan.find(({ id }) => id === 'reset')).toMatchObject({
      about: 'deletes the Kind cluster e2e-1',
      commands: ['node bin cluster --reset --kind --kind-cluster e2e-1'],
      destructive: true,
    });
  });

  it('marks the stages that only read', () => {
    const plan = clusterBootstrapPlanFactory(PARAMS);
    expect(plan.filter(({ mutates }) => !mutates).map(({ id }) => id)).toEqual([
      'target',
      'prerequisites',
      'gateway-report',
      'verify',
    ]);
  });

  it('plans the reset of the cluster runtime as its one destructive stage, before the control plane', () => {
    const plan = clusterBootstrapPlanFactory({ ...PARAMS, reset: true });
    expect(plan.filter(({ destructive }) => destructive)).toEqual([
      expect.objectContaining({ id: 'reset', commands: ['node bin cluster --reset --kubeadm'] }),
    ]);
    expect(ids(plan).indexOf('reset')).toBe(ids(plan).indexOf('control-plane') - 1);
    expect(ids(plan).indexOf('reset')).toBeGreaterThan(ids(plan).indexOf('prerequisites'));
  });

  it('never resets a datastore and never drops, imports or restores a database, with a reset too', () => {
    for (const env of ['production', 'development']) {
      const plan = clusterBootstrapPlanFactory({ ...PARAMS, env, reset: true });
      expect(commands(plan)).not.toMatch(/--reset-mongodb|--drop|--import|--preserveUUID|\bdb\b/);
      expect(ids(plan)).not.toContain('database-restore');
      expect(plan.find(({ id }) => id === 'mongodb').destructive).toBe(false);
    }
  });

  it('makes each production deployment through the first deployment of the rollout, with no pod count', () => {
    const plan = clusterBootstrapPlanFactory(PARAMS);
    expect(plan.find(({ id }) => id === 'first-deployment:dd-test')).toMatchObject({
      step: 'first-deployment',
      deployId: 'dd-test',
      scope: '--kubeadm',
      commands: [],
      mutates: true,
      destructive: false,
    });
    // The rollout use case runs it: no stage runs a runner as a command.
    expect(commands(plan)).not.toMatch(/\brun (sync|instance|deploy)\b|--replicas|--image|--cmd/);
  });

  it('records the instances of a production deployment as skipped, with the reason', () => {
    const plan = clusterBootstrapPlanFactory({
      ...PARAMS,
      instancesByDeployId: { 'dd-test': { ids: ['api'] }, 'dd-static': { ids: [] } },
    });
    expect(plan.find(({ id }) => id === 'instances:dd-test')).toMatchObject({
      commands: [],
      skip: 'a production instance deploys from the deployment of its release',
    });
    expect(ids(plan)).not.toContain('instances:dd-static');
  });

  it('starts the datastores the catalogs declare, and IPFS only when a catalog asks for it', () => {
    const plain = clusterBootstrapPlanFactory({ ...PARAMS, datastores: [] });
    expect(ids(plain)).not.toContain('mariadb');
    expect(ids(plain)).not.toContain('ipfs');
    const ipfs = clusterBootstrapPlanFactory({ ...PARAMS, ipfs: { replicas: 2 } });
    expect(ipfs.find(({ id }) => id === 'ipfs').commands).toEqual([
      'node bin cluster --kubeadm --pull-image --ipfs --replicas 2',
    ]);
  });

  it('installs one routing provider: Contour has no checkpoint and no data plane report', () => {
    const contour = clusterBootstrapPlanFactory({ ...PARAMS, env: 'development', gatewayApi: false });
    expect(contour.find(({ id }) => id === 'ingress').commands).toEqual(['node bin cluster --dev --kubeadm --contour']);
    expect(ids(contour)).not.toContain('fallback-checkpoint');
    expect(ids(contour)).not.toContain('gateway-report');
    const gateway = clusterBootstrapPlanFactory(PARAMS);
    expect(commands(gateway)).not.toContain('--contour');
    expect(gateway.find(({ id }) => id === 'ingress').commands[0]).toBe('node bin cluster --kubeadm --gateway-api');
  });

  it('starts cert-manager only in production, and passes --dev to the cluster in development', () => {
    const plan = clusterBootstrapPlanFactory({ ...PARAMS, env: 'development' });
    expect(ids(plan)).not.toContain('cert-manager');
    expect(plan.find(({ id }) => id === 'control-plane').commands).toEqual(['node bin cluster --dev --kubeadm']);
  });

  it('names the commands a control plane starts from that a host does not have', () => {
    expect(missingPrerequisites('kubeadm', (command) => command !== 'kubelet')).toEqual(['kubelet']);
    expect(missingPrerequisites('kind', () => true)).toEqual([]);
    expect(missingPrerequisites('k3s', () => false)).toEqual(['curl']);
  });
});

describe('the identity of a cluster and its reset token', () => {
  const digest = 'sha256:plan';

  it('names the host, the environment, the distribution, the context, the server, the cluster and the namespaces', () => {
    expect(identityOf()).toEqual({
      host: 'node-a',
      env: 'production',
      clusterType: 'kubeadm',
      context: LIVE.context,
      server: LIVE.server,
      fingerprint: 'uid-a',
      namespaces: NAMESPACES,
    });
    expect(identityOf({ live: {} })).toMatchObject({ context: '', server: '', fingerprint: '' });
  });

  it('gives one token for one cluster and one plan', () => {
    const token = resetTokenFactory({ identity: identityOf(), digest });
    expect(token).toMatch(/^reset-[0-9a-f]{16}$/);
    expect(resetTokenFactory({ identity: identityOf(), digest })).toBe(token);
  });

  it('gives another token for another cluster, context, environment, namespace, host or plan', () => {
    const token = resetTokenFactory({ identity: identityOf(), digest });
    const others = [
      { identity: identityOf({ live: { ...LIVE, fingerprint: 'uid-b' } }), digest },
      { identity: identityOf({ live: { ...LIVE, context: 'kind-kind' } }), digest },
      { identity: identityOf({ live: { ...LIVE, server: 'https://10.0.0.6:6443' } }), digest },
      { identity: identityOf({ env: 'development' }), digest },
      { identity: identityOf({ namespaces: { ...NAMESPACES, workloads: 'other' } }), digest },
      { identity: identityOf({ host: 'node-b' }), digest },
      { identity: identityOf(), digest: 'sha256:other' },
    ];
    for (const other of others) expect(resetTokenFactory(other), JSON.stringify(other)).not.toBe(token);
  });
});

describe('the reset gate', () => {
  const digest = 'sha256:plan';
  const development = identityOf({ env: 'development' });
  const gate = (params) => () => assertResetConfirmed({ identity: development, digest, ...params });

  it('needs nothing without --reset, and lets a dry run plan a reset with no confirmation', () => {
    expect(gate({})).not.toThrow();
    expect(gate({ reset: true, dryRun: true })).not.toThrow();
    expect(gate({ reset: true, dryRun: true, identity: identityOf() })).not.toThrow();
  });

  it('refuses a confirmation or a production override with no --reset', () => {
    expect(gate({ confirmReset: 'reset-0000000000000000' })).toThrow('--confirm-reset takes --reset');
    expect(gate({ allowProduction: true })).toThrow('--allow-production-reset takes --reset');
  });

  it('refuses a reset with no token, with the host name, and with the token of another cluster or plan', () => {
    const other = resetTokenFactory({ identity: identityOf({ env: 'development', host: 'node-b' }), digest });
    const otherPlan = resetTokenFactory({ identity: development, digest: 'sha256:other' });
    for (const confirmReset of ['', 'node-a', other, otherPlan])
      expect(gate({ reset: true, confirmReset }), confirmReset).toThrow(
        expect.objectContaining({
          expected: true,
          message: expect.stringContaining(
            `--reset removes the cluster runtime of node-a (${LIVE.context}, cluster uid-a)`,
          ),
        }),
      );
  });

  it('accepts the token of this cluster and this plan', () => {
    expect(gate({ reset: true, confirmReset: resetTokenFactory({ identity: development, digest }) })).not.toThrow();
  });

  it('refuses a production reset with the exact token, and takes it only with the production override too', () => {
    const identity = identityOf();
    const confirmReset = resetTokenFactory({ identity, digest });
    expect(gate({ reset: true, confirmReset, identity })).toThrow(
      expect.objectContaining({
        expected: true,
        message: expect.stringContaining('A reset of the production cluster of node-a is refused'),
      }),
    );
    expect(gate({ reset: true, allowProduction: true, identity })).toThrow('--reset removes the cluster runtime');
    expect(gate({ reset: true, allowProduction: true, confirmReset, identity })).not.toThrow();
  });
});

describe('the cluster a resume runs on', () => {
  const done = (name, cluster) => ({ name, event: 'done', ...(cluster ? { output: { cluster } } : {}) });
  const begin = (name) => ({ name, event: 'begin' });

  it('has no problem when no stage recorded a cluster, or when the cluster is the recorded one', () => {
    expect(resumeIdentityProblem({ stages: [] }, LIVE)).toBe('');
    expect(resumeIdentityProblem({ stages: [done('target', LIVE)] }, LIVE)).toBe('');
  });

  it('names the context, the server or the fingerprint that is not the recorded one', () => {
    const earlier = { stages: [done('target', { ...LIVE, fingerprint: '' }), done('control-plane', LIVE)] };
    expect(resumeIdentityProblem(earlier, { ...LIVE, fingerprint: 'uid-b' })).toBe(
      'its cluster fingerprint was uid-a, and this host reaches uid-b',
    );
    expect(resumeIdentityProblem(earlier, { ...LIVE, context: 'kind-kind' })).toBe(
      `its cluster context was ${LIVE.context}, and this host reaches kind-kind`,
    );
    expect(resumeIdentityProblem(earlier, { ...LIVE, fingerprint: '' })).toBe(
      'its cluster fingerprint was uid-a, and this host reaches none',
    );
  });

  it('takes the cluster of the last finished stage: a reset makes another one', () => {
    const made = { ...LIVE, fingerprint: 'uid-b' };
    const earlier = { stages: [done('target', LIVE), begin('reset'), done('reset'), done('control-plane', made)] };
    expect(resumeIdentityProblem(earlier, made)).toBe('');
    expect(resumeIdentityProblem(earlier, LIVE)).toContain('its cluster fingerprint was uid-b');
  });

  it('compares nothing when a stage that removes or makes the cluster stopped: that stage runs again', () => {
    for (const name of ['reset', 'control-plane'])
      expect(
        resumeIdentityProblem(
          { stages: [done('target', LIVE), begin(name)] },
          { context: '', server: '', fingerprint: '' },
        ),
        name,
      ).toBe('');
  });
});

describe('the coordinator', () => {
  let cwd;
  let scratch;
  let harness;
  /** What the cluster of this host answers, and the commands that fail. */
  let live;
  let failing;
  /** The colour each deployment routes. */
  let traffic;

  const records = (env = 'development') => operationRecords('cluster', env);
  const ran = (pattern) => harness.calls.filter((command) => pattern.test(command));
  const stagesOf = (record, event = 'done') =>
    record.stages.filter((entry) => entry.event === event).map(({ name }) => name);
  const bootstrap = (params = {}) =>
    bootstrapCluster({
      cli: 'node bin',
      env: 'development',
      clusterType: 'kubeadm',
      deployList: ['dd-fixture'],
      options: {},
      ...params,
    });
  /** The reset report of a dry run: the token the same command takes. */
  const tokenOf = async (params = {}) => (await bootstrap({ ...params, reset: true, dryRun: true })).reset.confirmReset;

  beforeEach(() => {
    cwd = process.cwd();
    scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-bootstrap-'));
    process.chdir(scratch);
    vi.stubEnv('XDG_STATE_HOME', nodePath.join(scratch, 'state'));
    vi.stubEnv(EXECUTION_TARGET_ENV_KEY, '');
    for (const deployId of ['dd-fixture', 'dd-other'])
      fs.outputJsonSync(`./engine-private/conf/${deployId}/conf.server.json`, {});
    fs.outputFileSync(
      PLATFORM_RUNTIME_CATALOGS.nodejs,
      `export default { runtime: 'nodejs', capabilities: ${JSON.stringify({
        datastores: ['mariadb'],
        rollout: { baselineReplicas: 1 },
      })} };\n`,
    );
    live = { ...LIVE };
    failing = null;
    traffic = { 'dd-fixture': 'blue', 'dd-other': 'blue' };
    harness = shellHarness([
      { match: (command) => Boolean(failing?.test(command)), code: 1, stderr: 'the command failed' },
      {
        match: /config current-context/,
        get stdout() {
          return live.context;
        },
      },
      {
        match: /config view --minify/,
        get stdout() {
          return live.server;
        },
      },
      {
        match: /get namespace kube-system /,
        get stdout() {
          return typeof live.fingerprint === 'function' ? live.fingerprint() : live.fingerprint;
        },
      },
    ]);
    syncDeployment.mockReset().mockImplementation(async ({ deployId, env }) => ({
      deployId,
      env,
      deployment: `dep-of-${deployId}`,
      deploys: 'green',
      replicas: 1,
      result: 'promoted',
    }));
    vi.spyOn(Underpost.ingress, 'provider').mockReturnValue('contour');
    vi.spyOn(Underpost.tls, 'reconcile').mockResolvedValue({});
    vi.spyOn(Underpost.deploy, 'getCurrentTraffic').mockImplementation((deployId) => traffic[deployId] ?? null);
    vi.spyOn(Underpost.deploy, 'deploymentReplicas').mockImplementation(({ deployment }) =>
      deployment.endsWith('-blue') ? 1 : null,
    );
    vi.spyOn(Underpost.deploy, 'deploymentRollout').mockReturnValue('ready');
    vi.spyOn(Underpost.deploy, 'serviceReadyEndpoints').mockImplementation(({ service }) =>
      service.includes('blue') ? 1 : 0,
    );
  });

  afterEach(() => {
    harness.restore();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    process.chdir(cwd);
    fs.removeSync(scratch);
  });

  describe('a dry run', () => {
    it('returns the plan and the cluster it reads, runs only reads and records nothing', async () => {
      const result = await bootstrap({ dryRun: true });
      expect(result).toMatchObject({ dryRun: true, reset: null, skipped: [] });
      expect(result.planDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(result.target).toMatchObject({ env: 'development', clusterType: 'kubeadm', ...LIVE });
      expect(result.target.namespaces).toEqual({ platform: expect.any(String), workloads: expect.any(String) });
      expect(ids(result.plan)).toContain('mariadb');
      expect(harness.calls.every((command) => /^kubectl (config|get namespace kube-system) /.test(command))).toBe(true);
      expect(records()).toEqual([]);
    });

    it('names what a reset removes and keeps, the datastores, the data rule and the token', async () => {
      const { reset, plan, target, planDigest } = await bootstrap({ reset: true, dryRun: true });
      expect(plan.filter(({ destructive }) => destructive).map(({ id }) => id)).toEqual(['reset']);
      expect(reset).toMatchObject({
        removes: RESET_SCOPE.kubeadm.removes,
        keeps: ['the data of each hostPath PersistentVolume'],
        datastores: ['mongodb', 'mariadb', 'valkey'],
        confirmReset: resetTokenFactory({ identity: target, digest: planDigest }),
        production: '',
      });
      expect(reset.data).toContain('The reset runs no data operation');
      expect(reset.data).toContain('"db <deploy-id> --import" as a separate operation: dd-fixture');
      expect(ran(/--reset/)).toEqual([]);
    });

    it('says that a production reset is refused without its override', async () => {
      const { reset } = await bootstrap({ env: 'production', reset: true, dryRun: true });
      expect(reset.production).toBe('refused without --allow-production-reset');
    });

    it('names each distribution scope: a Kind reset removes one cluster and keeps every other one', () => {
      expect(Object.keys(RESET_SCOPE)).toEqual(['kubeadm', 'kind', 'k3s']);
      expect(RESET_SCOPE.kind.removes).toEqual([
        'the one Kind cluster the context kind-<name> names, with the data its node containers hold',
      ]);
      expect(RESET_SCOPE.kind.keeps).toContain('every other Kind cluster of this host');
      for (const { removes } of Object.values(RESET_SCOPE))
        expect(removes.join(' ')).not.toMatch(/database|PersistentVolume/);
    });
  });

  describe('a bootstrap with no reset', () => {
    it('runs each stage in order, removes nothing and ends with each deployment initialized', async () => {
      const result = await bootstrap();
      expect(result).toMatchObject({ dryRun: false, skipped: [], reset: null });
      const [record] = records();
      expect(record).toMatchObject({ runner: 'cluster', state: 'succeeded', operationId: result.operationId });
      expect(stagesOf(record)).toEqual([
        'target',
        'prerequisites',
        'control-plane',
        'mongodb',
        'mariadb',
        'valkey',
        'ingress',
        'first-deployment:dd-fixture',
        'verify',
      ]);
      expect(syncDeployment.mock.calls.map(([input]) => input)).toEqual([
        expect.objectContaining({ deployId: 'dd-fixture', env: 'development', operation: 'init', replicas: null }),
      ]);
      expect(ran(/--reset|--drop|--import|\bdb dd-/)).toEqual([]);
      expect(ran(/ cluster /)).toEqual([
        'node bin cluster --dev --kubeadm',
        'node bin cluster --dev --kubeadm --pull-image --mongodb',
        'node bin cluster --dev --kubeadm --pull-image --mariadb',
        'node bin cluster --dev --kubeadm --pull-image --valkey',
        'node bin cluster --dev --kubeadm --contour',
      ]);
    });

    it('records who started it, the cluster, the plan digest, the source snapshot and each stage output', async () => {
      const { planDigest } = await bootstrap();
      const [record] = records();
      expect(record.plan).toMatchObject({
        digest: planDigest,
        target: { env: 'development', clusterType: 'kubeadm', ...LIVE },
        snapshot: { engine: { revision: '', changes: '' }, catalogs: expect.stringMatching(/^[0-9a-f]{64}$/) },
        actor: { user: expect.any(String), pid: process.pid },
        reset: null,
        resumes: '',
      });
      expect(record.plan.stages.map(({ id }) => id)).toEqual(stagesOf(record));
      expect(record.startedAt <= record.closedAt).toBe(true);
      const outputs = Object.fromEntries(
        record.stages
          .filter(({ event, output }) => event === 'done' && output)
          .map(({ name, output }) => [name, output]),
      );
      expect(outputs.target).toEqual({ cluster: LIVE });
      expect(outputs['control-plane']).toEqual({ cluster: LIVE });
      expect(outputs.verify).toEqual({ deployments: [{ deployId: 'dd-fixture', serves: 'blue' }] });
    });

    it('stops before the control plane on a host that lacks a prerequisite, and changes nothing', async () => {
      failing = /^command -v kubeadm$/;
      await expect(bootstrap()).rejects.toMatchObject({
        expected: true,
        message: expect.stringContaining('A kubeadm control plane needs kubeadm on'),
      });
      expect(ran(/ cluster /)).toEqual([]);
      expect(records()[0]).toMatchObject({ state: 'failed-before-change' });
    });

    it('fails when a deployment is not initialized at the end, and names its state', async () => {
      traffic['dd-fixture'] = null;
      vi.spyOn(Underpost.deploy, 'deploymentReplicas').mockReturnValue(null);
      await expect(bootstrap()).rejects.toThrow(/The bootstrap ended and dd-fixture is uninitialized \(\)/);
    });

    it('refuses a second bootstrap of the environment while one runs', async () => {
      let second;
      syncDeployment.mockImplementationOnce(async ({ deployId, env }) => {
        second = await bootstrap().catch((error) => error);
        return { deployId, env, deployment: `dep-of-${deployId}`, deploys: 'green', replicas: 1 };
      });
      await bootstrap();
      expect(second).toMatchObject({ expected: true, message: expect.stringContaining('is in an operation') });
    });
  });

  describe('a production bootstrap', () => {
    it('makes each first deployment through the rollout use case, with its scope and no pod count', async () => {
      const result = await bootstrap({ env: 'production', deployList: ['dd-fixture', 'dd-other'] });
      expect(syncDeployment.mock.calls.map(([input]) => input)).toEqual(
        ['dd-fixture', 'dd-other'].map((deployId) =>
          expect.objectContaining({ deployId, env: 'production', operation: 'init', replicas: null }),
        ),
      );
      for (const [input] of syncDeployment.mock.calls) expect(input.scope).toMatchObject({ kubeadm: true });
      // No stage runs a runner as a command, and the bootstrap applies no workload itself.
      expect(ran(/ run [a-z-]+| deploy dd-/)).toEqual([]);
      const [record] = records('production');
      expect(record.operationId).toBe(result.operationId);
      expect(
        record.stages.find(({ name, event }) => name === 'first-deployment:dd-other' && event === 'done').output,
      ).toEqual({
        deployment: { deployId: 'dd-other', deployment: 'dep-of-dd-other', colour: 'green', replicas: 1 },
      });
    });

    it('stops at a first deployment that fails, and a resume runs it again and no stage before it', async () => {
      syncDeployment.mockRejectedValueOnce(
        Object.assign(new Error('dd-fixture production is unknown'), { expected: true }),
      );
      await expect(bootstrap({ env: 'production' })).rejects.toThrow('dd-fixture production is unknown');
      const [stopped] = records('production');
      expect(stagesOf(stopped, 'failed')).toEqual(['first-deployment:dd-fixture']);
      const clusterCommands = ran(/ cluster /).length;
      await bootstrap({ env: 'production', resume: stopped.operationId });
      expect(ran(/ cluster /)).toHaveLength(clusterCommands);
      expect(syncDeployment).toHaveBeenCalledTimes(2);
    });
  });

  describe('a reset', () => {
    it('deletes only the Kind cluster its context names, and refuses a Kind reset on any other context', async () => {
      live = { context: 'kind-e2e-1', server: 'https://127.0.0.1:40001', fingerprint: 'uid-kind' };
      const { plan, reset } = await bootstrap({ clusterType: 'kind', reset: true, dryRun: true });
      expect(plan.find(({ id }) => id === 'reset').commands).toEqual([
        'node bin cluster --dev --reset --kind --kind-cluster e2e-1',
      ]);
      expect(reset.removes).toEqual(RESET_SCOPE.kind.removes);
      live = { ...LIVE };
      await expect(bootstrap({ clusterType: 'kind', reset: true, dryRun: true })).rejects.toMatchObject({
        expected: true,
        message: expect.stringContaining('A Kind reset deletes the one cluster its context names'),
      });
      expect(records()).toEqual([]);
      expect(ran(/--reset/)).toEqual([]);
    });

    it('refuses a reset with no token before it changes or records anything', async () => {
      await expect(bootstrap({ reset: true })).rejects.toMatchObject({ expected: true });
      await expect(bootstrap({ reset: true, confirmReset: os.hostname() })).rejects.toThrow(
        '--reset removes the cluster runtime',
      );
      expect(harness.calls.every((command) => /^kubectl (config|get namespace kube-system) /.test(command))).toBe(true);
      expect(records()).toEqual([]);
    });

    it('refuses a production reset with its token, and runs it only with the production override', async () => {
      const params = { env: 'production', reset: true };
      const confirmReset = await tokenOf({ env: 'production' });
      await expect(bootstrap({ ...params, confirmReset })).rejects.toThrow('A reset of the production cluster of');
      expect(ran(/--reset/)).toEqual([]);
      expect(records('production')).toEqual([]);
      await bootstrap({ ...params, confirmReset, allowProduction: true });
      expect(ran(/--reset/)).toEqual(['node bin cluster --reset --kubeadm']);
      expect(records('production')[0].plan.reset).toEqual({ confirmed: confirmReset, allowProduction: true });
    });

    it('removes the cluster runtime once, after the prerequisites and before the control plane', async () => {
      await bootstrap({ reset: true, confirmReset: await tokenOf() });
      const clusterCommands = ran(/ cluster /);
      expect(clusterCommands.slice(0, 2)).toEqual([
        'node bin cluster --dev --reset --kubeadm',
        'node bin cluster --dev --kubeadm',
      ]);
      expect(ran(/--reset/)).toHaveLength(1);
      expect(ran(/--reset-mongodb|--drop|--import|\bdb dd-/)).toEqual([]);
      expect(stagesOf(records()[0]).slice(0, 4)).toEqual(['target', 'prerequisites', 'reset', 'control-plane']);
    });

    it('reads the cluster again at the removal, and removes nothing when it is another one', async () => {
      const confirmReset = await tokenOf();
      // The reads of the plan and of the target stage see the confirmed cluster; the read of the removal does not.
      let reads = 0;
      live.fingerprint = () => (++reads > 2 ? 'uid-b' : 'uid-a');
      await expect(bootstrap({ reset: true, confirmReset })).rejects.toMatchObject({
        expected: true,
        message: expect.stringContaining(
          'The cluster fingerprint changed after the confirmation: nothing was removed. Plan the reset again.',
        ),
      });
      expect(ran(/ cluster /)).toEqual([]);
      expect(records()[0]).toMatchObject({ state: 'failed-before-change' });
    });

    it('refuses the token of another plan: more deployments make another token', async () => {
      const confirmReset = await tokenOf();
      await expect(bootstrap({ reset: true, confirmReset, deployList: ['dd-fixture', 'dd-other'] })).rejects.toThrow(
        '--reset removes the cluster runtime',
      );
      expect(ran(/--reset/)).toEqual([]);
    });
  });

  describe('a resume', () => {
    /** A bootstrap that stops at one command, then the id of its operation. */
    const stopAt = async (pattern, params = {}) => {
      failing = pattern;
      const error = await bootstrap(params).catch((caught) => caught);
      failing = null;
      const [record] = records(params.env);
      expect(error.message).toContain(`Resume with --resume ${record.operationId}`);
      harness.calls.length = 0;
      return record.operationId;
    };

    it('names the operation to resume when a stage stops, and keeps each finished stage in its record', async () => {
      const operationId = await stopAt(/--contour$/);
      const [record] = records();
      expect(record).toMatchObject({ operationId, state: 'partial' });
      expect(stagesOf(record)).toEqual(['target', 'prerequisites', 'control-plane', 'mongodb', 'mariadb', 'valkey']);
      expect(stagesOf(record, 'failed')).toEqual(['ingress']);
    });

    it('runs the stage that stopped and the ones after it, and no finished stage again', async () => {
      const operationId = await stopAt(/--contour$/);
      const result = await bootstrap({ resume: operationId });
      expect(result.skipped).toEqual(['target', 'prerequisites', 'control-plane', 'mongodb', 'mariadb', 'valkey']);
      expect(ran(/ cluster /)).toEqual(['node bin cluster --dev --kubeadm --contour']);
      const [resumed, earlier] = records();
      expect(resumed).toMatchObject({ state: 'succeeded', plan: { resumes: operationId } });
      expect(stagesOf(resumed, 'skipped')).toEqual(result.skipped);
      expect(resumed.stages.find(({ event }) => event === 'skipped').detail).toBe(`done in ${operationId}`);
      // The stopped operation ends with the one that completes it.
      expect(earlier.closedAt).not.toBe('');
    });

    it('refuses an unknown operation, a complete one and one of another plan', async () => {
      await expect(bootstrap({ resume: 'op-20261207T000000000Z-abcdef' })).rejects.toThrow(
        'No bootstrap operation op-20261207T000000000Z-abcdef for development',
      );
      const { operationId } = await bootstrap();
      await expect(bootstrap({ resume: operationId })).rejects.toThrow(
        `Operation ${operationId} is complete: there is nothing to resume`,
      );
      const stopped = await stopAt(/--contour$/);
      await expect(bootstrap({ resume: stopped, deployList: ['dd-fixture', 'dd-other'] })).rejects.toThrow(
        `Operation ${stopped} ran another plan: run the same flags, or start with no --resume`,
      );
      expect(ran(/ cluster /)).toEqual([]);
    });

    it('refuses a resume on another cluster', async () => {
      const operationId = await stopAt(/--contour$/);
      live.fingerprint = 'uid-b';
      await expect(bootstrap({ resume: operationId })).rejects.toMatchObject({
        expected: true,
        message: `Operation ${operationId} does not resume here: its cluster fingerprint was uid-a, and this host reaches uid-b`,
      });
      live = { ...LIVE, context: 'kind-kind' };
      await expect(bootstrap({ resume: operationId })).rejects.toThrow('its cluster context was');
      expect(ran(/ cluster /)).toEqual([]);
    });

    it('refuses a resume when the configuration changed after the operation started', async () => {
      execFileSync('git', ['init', '--quiet', nodePath.join(scratch, 'engine-private')]);
      const operationId = await stopAt(/--contour$/);
      fs.outputFileSync('./engine-private/conf/dd-fixture/.env.development', 'PORT=4001\n');
      await expect(bootstrap({ resume: operationId })).rejects.toThrow(
        `The source, the configuration or a catalog changed after operation ${operationId} started`,
      );
      expect(ran(/ cluster /)).toEqual([]);
    });

    it('never removes the cluster again: a finished reset needs no token and does not run', async () => {
      const confirmReset = await tokenOf();
      const operationId = await stopAt(/--pull-image --mongodb$/, { reset: true, confirmReset });
      await bootstrap({ reset: true, resume: operationId });
      expect(ran(/--reset/)).toEqual([]);
      expect(ran(/ cluster /)[0]).toBe('node bin cluster --dev --kubeadm --pull-image --mongodb');
      expect(records()[0].plan.reset).toBe(null);
    });

    it('takes a new confirmation for a reset that did not run', async () => {
      const confirmReset = await tokenOf();
      failing = /^command -v kubelet$/;
      await expect(bootstrap({ reset: true, confirmReset })).rejects.toThrow('needs kubelet');
      failing = null;
      const [{ operationId }] = records();
      await expect(bootstrap({ reset: true, resume: operationId })).rejects.toThrow(
        '--reset removes the cluster runtime',
      );
      expect(ran(/--reset/)).toEqual([]);
      await bootstrap({ reset: true, resume: operationId, confirmReset });
      expect(ran(/--reset/)).toHaveLength(1);
    });

    it('runs a stopped reset again with its token, on the cluster the host then reaches', async () => {
      const confirmReset = await tokenOf();
      const operationId = await stopAt(/--reset --kubeadm$/, { reset: true, confirmReset });
      // The stopped reset removed the control plane: no cluster answers.
      live = { context: '', server: '', fingerprint: '' };
      await expect(bootstrap({ reset: true, resume: operationId })).rejects.toThrow(
        '--reset removes the cluster runtime',
      );
      const again = await tokenOf();
      expect(again).not.toBe(confirmReset);
      await bootstrap({ reset: true, resume: operationId, confirmReset: again });
      expect(ran(/--reset/)).toEqual(['node bin cluster --dev --reset --kubeadm']);
    });
  });

  describe('the source snapshot', () => {
    it('has no revision for a directory that is no checkout, and one digest for the catalogs', () => {
      const catalogs = { 'dd-fixture': { capabilities: { datastores: ['mariadb'] } } };
      const snapshot = sourceSnapshot({ root: scratch, catalogs });
      expect(snapshot.engine).toEqual({ revision: '', changes: '' });
      expect(snapshot.configuration).toEqual({ revision: '', changes: '' });
      expect(sourceSnapshot({ root: scratch, catalogs }).catalogs).toBe(snapshot.catalogs);
      expect(sourceSnapshot({ root: scratch, catalogs: { 'dd-fixture': { capabilities: {} } } }).catalogs).not.toBe(
        snapshot.catalogs,
      );
    });

    it('changes with an uncommitted change of a checkout', () => {
      execFileSync('git', ['init', '--quiet', nodePath.join(scratch, 'engine-private')]);
      const before = sourceSnapshot({ root: scratch, catalogs: {} }).configuration;
      expect(before.changes).toMatch(/^[0-9a-f]{64}$/);
      fs.outputFileSync(nodePath.join(scratch, 'engine-private/conf/dd-fixture/conf.server.json'), '{"a":1}');
      expect(sourceSnapshot({ root: scratch, catalogs: {} }).configuration.changes).not.toBe(before.changes);
    });
  });
});
