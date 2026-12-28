// The cluster lifecycle plan in memory: the endpoint stage of an inventory, the edit of one endpoint line, the plan
// schema and its record, the typed steps on a fake control plane and node, the executor action contract and the
// grants of its role. No cluster, host or signature is real here.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import {
  endpointOfText,
  endpointStageOf,
  moveEndpoint,
} from '../../../packages/underpost-cli/src/server/cluster/lifecycle-endpoint.js';
import {
  lifecyclePlanIdOf,
  lifecyclePlanOf,
  lifecyclePlanProblems,
  lifecycleReportOf,
  pendingStepsOf,
  recordStep,
} from '../../../packages/underpost-cli/src/server/cluster/lifecycle-plan.js';
import { osReleaseOf, runLifecycleStep } from '../../../packages/underpost-cli/src/server/cluster/lifecycle-node.js';
import { EXECUTOR_ACTIONS } from '../../../packages/underpost-cli/src/server/auth/executor-actions.js';
import {
  abortRun,
  convergenceProblemsOf,
  followRun,
  inventoryOf,
  progressText,
  runSteps,
  stateOf,
} from '../../../packages/underpost-cli/src/cli/lifecycle.js';
import { decide } from '../../../packages/underpost-cli/src/server/auth/authorization.js';

const FINGERPRINT = '16e54db1-0000-4000-8000-000000000001';
const OLD = 'localhost.localdomain:6443';
const NEW = '192.168.1.85:6443';
const NOW = new Date('2026-12-19T00:00:00.000Z');

const clusterConfiguration = (endpoint = OLD) =>
  [
    'apiServer: {}',
    'apiVersion: kubeadm.k8s.io/v1beta4',
    `controlPlaneEndpoint: ${endpoint}`,
    'kubernetesVersion: v1.33.12',
    'networking:',
    '  podSubnet: 192.168.0.0/16',
    '',
  ].join('\n');

const kubeconfig = (endpoint = OLD) =>
  [
    'apiVersion: v1',
    'clusters:',
    '- cluster:',
    '    certificate-authority-data: AAAA',
    `    server: https://${endpoint}`,
    '  name: ""',
    'contexts: null',
    'current-context: ""',
    'kind: Config',
    'users: null',
    '',
  ].join('\n');

const controlNode = (overrides = {}) => ({
  nodeId: 'localhost.localdomain',
  kubernetesNodeName: 'localhost.localdomain',
  role: 'control',
  managementHost: '192.168.1.85',
  addresses: [{ name: 'eno1', address: '192.168.1.85', dynamic: true }],
  probe: { endpoint: NEW, ok: true, version: 'v1.33.12' },
  kubeconfigs: [
    { file: '/etc/kubernetes/admin.conf', server: OLD },
    { file: '/etc/kubernetes/controller-manager.conf', server: NEW },
    { file: '/etc/kubernetes/kubelet.conf', server: OLD },
  ],
  controlPlane: {
    endpoint: OLD,
    kubeProxyEndpoint: OLD,
    controlPlaneEndpoint: OLD,
    certificateNames: ['kubernetes', 'localhost.localdomain', '10.96.0.1', '192.168.1.85'],
    advertiseAddress: '192.168.1.85',
    certificate: { notAfter: '2027-05-13T00:00:00.000Z' },
    kubeProxyPlan: '',
    nodes: [],
  },
  ...overrides,
});

const workerNode = (overrides = {}) => ({
  nodeId: 'hp-envy-iso-ram-rocky9',
  kubernetesNodeName: 'hp-envy-iso-ram-rocky9',
  role: 'worker',
  managementHost: '192.168.1.191',
  addresses: [{ name: 'enp1s0', address: '192.168.1.191', dynamic: false }],
  probe: { endpoint: NEW, ok: true, version: 'v1.33.12' },
  kubeconfigs: [{ file: '/etc/kubernetes/kubelet.conf', server: OLD }],
  controlPlane: null,
  ...overrides,
});

describe('the endpoint of a cluster text', () => {
  it('reads the endpoint of a ClusterConfiguration and of a kubeconfig', () => {
    expect(endpointOfText(clusterConfiguration(), 'endpoint')).toBe(OLD);
    expect(endpointOfText(kubeconfig(), 'kubeconfig')).toBe(OLD);
    expect(endpointOfText(kubeconfig('192.168.1.85'), 'kubeconfig')).toBe('192.168.1.85:443');
  });

  it('moves one line and nothing else', () => {
    expect(moveEndpoint(clusterConfiguration(), 'endpoint', { from: OLD, to: NEW })).toBe(clusterConfiguration(NEW));
    expect(moveEndpoint(kubeconfig(), 'kubeconfig', { from: OLD, to: NEW })).toBe(kubeconfig(NEW));
  });

  it('refuses a text without the source endpoint, or with it twice', () => {
    expect(() => moveEndpoint(kubeconfig(NEW), 'kubeconfig', { from: OLD, to: NEW })).toThrow(/0 server lines/);
    const twice = `${clusterConfiguration()}extra:\n  controlPlaneEndpoint: ${OLD}\n`;
    expect(() => moveEndpoint(twice, 'endpoint', { from: OLD, to: NEW })).toThrow(/2 controlPlaneEndpoint lines/);
    expect(() => endpointOfText(`${kubeconfig()}- cluster: {server: https://x:1}\n`, 'kubeconfig')).toThrow();
  });
});

describe('the endpoint stage of an inventory', () => {
  const stageOf = (nodes) => endpointStageOf({ nodes, desired: NEW, planId: 'lp-plan', now: NOW });

  it('moves the cluster objects, rolls kube-proxy and moves each remote kubelet, and keeps loopback components', () => {
    const { stage, references, blockers, warnings, interruptions } = stageOf([controlNode(), workerNode()]);
    expect(blockers).toEqual([]);
    expect(stage.steps.map(({ id, node }) => `${id}@${node}`)).toEqual([
      'endpoint-kubeadm-config@localhost.localdomain',
      'endpoint-cluster-info@localhost.localdomain',
      'endpoint-kube-proxy@localhost.localdomain',
      'endpoint-kube-proxy-rollout@localhost.localdomain',
      'endpoint-kubelet-hp-envy-iso-ram-rocky9@hp-envy-iso-ram-rocky9',
    ]);
    expect(stage).toMatchObject({ current: OLD, desired: NEW });
    expect(stage.steps[3]).toMatchObject({ before: { plan: '' }, after: { plan: 'lp-plan' } });
    expect(stage.steps[4]).toMatchObject({ before: { value: OLD }, after: { value: NEW } });
    const kept = references.filter(({ action }) => action === 'keep').map(({ node, source }) => `${node} ${source}`);
    expect(kept).toEqual(
      expect.arrayContaining([
        'localhost.localdomain /etc/kubernetes/admin.conf',
        'localhost.localdomain /etc/kubernetes/kubelet.conf',
        'localhost.localdomain /etc/kubernetes/controller-manager.conf',
      ]),
    );
    expect(warnings).toEqual([
      '192.168.1.85 of localhost.localdomain is a DHCP lease: pin it (node bin ip --static-ipv4) and reserve it',
    ]);
    expect(interruptions).toHaveLength(2);
  });

  it('plans nothing for a cluster at its endpoint', () => {
    const at = controlNode({
      kubeconfigs: [{ file: '/etc/kubernetes/admin.conf', server: OLD }],
      controlPlane: { ...controlNode().controlPlane, endpoint: NEW, kubeProxyEndpoint: NEW, controlPlaneEndpoint: NEW },
    });
    const { stage, blockers } = stageOf([
      at,
      workerNode({ kubeconfigs: [{ file: '/etc/kubernetes/kubelet.conf', server: NEW }] }),
    ]);
    expect(blockers).toEqual([]);
    expect(stage).toBeNull();
  });

  it('blocks a missing name, a node that does not reach the endpoint, another advertise address and an unknown reference', () => {
    const control = controlNode({
      controlPlane: { ...controlNode().controlPlane, certificateNames: ['kubernetes'], advertiseAddress: '10.0.0.2' },
    });
    const worker = workerNode({
      probe: { endpoint: NEW, ok: false, problem: 'connection refused' },
      kubeconfigs: [{ file: '/etc/kubernetes/scheduler.conf', server: '10.9.9.9:6443' }],
      addresses: [],
    });
    const { blockers } = stageOf([control, worker]);
    expect(blockers.join('\n')).toMatch(/certificate holds no name 192\.168\.1\.85/);
    expect(blockers.join('\n')).toMatch(
      /hp-envy-iso-ram-rocky9 does not reach 192\.168\.1\.85:6443.*connection refused/,
    );
    expect(blockers.join('\n')).toMatch(/advertises 10\.0\.0\.2, not 192\.168\.1\.85/);
    expect(blockers.join('\n')).toMatch(/scheduler\.conf reaches 10\.9\.9\.9:6443/);
    expect(blockers.join('\n')).toMatch(/no interface of hp-envy-iso-ram-rocky9 holds 192\.168\.1\.191/);
  });

  it('blocks an expired certificate and a cluster without exactly one control plane', () => {
    const expired = controlNode({
      controlPlane: { ...controlNode().controlPlane, certificate: { notAfter: '2026-01-01T00:00:00.000Z' } },
    });
    expect(stageOf([expired]).blockers.join()).toMatch(/certificate is not valid/);
    expect(stageOf([workerNode()]).blockers).toEqual([
      'the plan reaches 0 control-plane nodes with an admin kubeconfig, not one',
    ]);
  });
});

const planOf = (stages) =>
  lifecyclePlanOf({
    planId: lifecyclePlanIdOf(NOW, Buffer.from('a1b2c3', 'hex')),
    cluster: { fingerprint: FINGERPRINT, environment: 'production' },
    source: { engine: 'a'.repeat(40), enginePrivate: 'b'.repeat(40) },
    config: 'c'.repeat(64),
    policy: { revision: 9, digest: 'd'.repeat(64) },
    capabilities: { endpoint: true },
    nodes: [
      { nodeId: 'localhost.localdomain', kubernetesNodeName: 'localhost.localdomain', role: 'control' },
      { nodeId: 'hp-envy-iso-ram-rocky9', kubernetesNodeName: 'hp-envy-iso-ram-rocky9', role: 'worker' },
    ],
    stages,
    now: NOW,
  });

const endpointPlan = () => planOf([stageOfNodes()]);
const stageOfNodes = () =>
  endpointStageOf({ nodes: [controlNode(), workerNode()], desired: NEW, planId: 'lp-x', now: NOW }).stage;

describe('the lifecycle plan and its record', () => {
  it('validates a plan and refuses a step on a node it does not name', () => {
    const plan = endpointPlan();
    expect(plan.planId).toBe('lp-20261219T000000000Z-a1b2c3');
    expect(lifecyclePlanProblems(plan)).toEqual([]);
    const stray = structuredClone(plan);
    stray.stages[0].steps[0].node = 'vultr';
    expect(lifecyclePlanProblems(stray)).toContain(
      'step endpoint-kubeadm-config runs on vultr, which the plan does not name',
    );
    const twice = structuredClone(plan);
    twice.stages[0].steps[1].id = twice.stages[0].steps[0].id;
    expect(lifecyclePlanProblems(twice).join()).toMatch(/has no unique id/);
  });

  it('runs the steps that did not complete and stops at a step in recovery', () => {
    const plan = endpointPlan();
    const record = { planId: plan.planId, digest: 'd', steps: {}, verification: null };
    recordStep(record, 'endpoint-kubeadm-config', 'completed', {}, NOW);
    recordStep(record, 'endpoint-cluster-info', 'failed', { problems: ['timeout'] }, NOW);
    expect(pendingStepsOf(plan, record).map(({ id }) => id)[0]).toBe('endpoint-cluster-info');
    recordStep(record, 'endpoint-cluster-info', 'recovery-required', { problems: ['drift'] }, NOW);
    expect(() => pendingStepsOf(plan, record)).toThrow(/endpoint-cluster-info .* needs recovery: drift/);
    expect(() => recordStep(record, 'x', 'skipped')).toThrow(/no step state/);
  });

  it('reports a plan complete only when each step completed and the verification passed', () => {
    const plan = endpointPlan();
    const record = { planId: plan.planId, digest: 'd', steps: {}, verification: null };
    for (const step of plan.stages[0].steps) recordStep(record, step.id, 'completed', {}, NOW);
    expect(lifecycleReportOf(plan, record, NOW).complete).toBe(false);
    record.verification = { at: NOW.toISOString(), problems: [] };
    expect(lifecycleReportOf(plan, record, NOW)).toMatchObject({ complete: true, plan: 'd' });
  });
});

/** A control plane in memory: its namespace UID, ConfigMaps and kube-proxy DaemonSet, and each command it ran. */
const fakeControlPlane = ({ uid = FINGERPRINT } = {}) => {
  const configMaps = {
    'kube-system/kubeadm-config': {
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: { namespace: 'kube-system', name: 'kubeadm-config', resourceVersion: '7' },
      data: { ClusterConfiguration: clusterConfiguration() },
    },
  };
  const daemonSet = { spec: { template: { metadata: { annotations: {} } } } };
  const calls = [];
  const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
  const run = (command, args, options = {}) => {
    calls.push([command, ...args].join(' '));
    if (['sleep', 'systemctl'].includes(command)) return ok();
    const rest = args[0] === '--kubeconfig' ? args.slice(2) : args;
    if (command !== 'kubectl') return { code: 127, stdout: '', stderr: `no ${command}` };
    if (rest.join(' ') === 'get --raw /readyz') return ok('ok');
    if (rest.join(' ').startsWith('get namespace kube-system')) return ok(uid);
    if (rest[2] === 'get' && rest[3] === 'configmap') return ok(JSON.stringify(configMaps[`${rest[1]}/${rest[4]}`]));
    if (rest[0] === 'replace') {
      const object = JSON.parse(options.input);
      const key = `${object.metadata.namespace}/${object.metadata.name}`;
      if (object.metadata.resourceVersion !== configMaps[key].metadata.resourceVersion)
        return { code: 1, stdout: '', stderr: 'the object has been modified' };
      configMaps[key] = { ...object, metadata: { ...object.metadata, resourceVersion: '8' } };
      return ok('replaced');
    }
    if (rest[2] === 'get' && rest[3] === 'daemonset') return ok(JSON.stringify(daemonSet));
    if (rest[2] === 'patch') {
      Object.assign(
        daemonSet.spec.template.metadata.annotations,
        JSON.parse(rest.at(-1)).spec.template.metadata.annotations,
      );
      return ok('patched');
    }
    if (rest[2] === 'rollout') return ok('successfully rolled out');
    if (rest[0] === 'get' && rest[1] === 'node') return ok('True');
    return { code: 1, stdout: '', stderr: `unexpected ${rest.join(' ')}` };
  };
  return { run, calls, configMaps, daemonSet };
};

describe('the typed steps on their node', () => {
  let root;
  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-lifecycle-test-'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const control = { nodeName: 'localhost.localdomain' };
  const worker = { nodeName: 'hp-envy-iso-ram-rocky9' };

  it('backs up and moves a ConfigMap endpoint once, then verifies it on a rerun without a change', () => {
    const plan = endpointPlan();
    const cluster = fakeControlPlane();
    const first = runLifecycleStep({
      plan,
      stepId: 'endpoint-kubeadm-config',
      identity: control,
      run: cluster.run,
      root,
    });
    expect(first).toMatchObject({ state: 'completed', before: { value: OLD }, after: { value: NEW }, problems: [] });
    expect(cluster.configMaps['kube-system/kubeadm-config'].data.ClusterConfiguration).toBe(clusterConfiguration(NEW));
    expect(JSON.parse(fs.readFileSync(first.backups[0].file, 'utf8')).data.ClusterConfiguration).toBe(
      clusterConfiguration(),
    );
    const replaces = cluster.calls.filter((call) => call.includes(' replace '));
    const again = runLifecycleStep({
      plan,
      stepId: 'endpoint-kubeadm-config',
      identity: control,
      run: cluster.run,
      root,
    });
    expect(again).toMatchObject({ state: 'completed', unchanged: true });
    expect(cluster.calls.filter((call) => call.includes(' replace '))).toEqual(replaces);
  });

  it('needs recovery when it finds neither the recorded nor the target state, and changes nothing', () => {
    const plan = endpointPlan();
    const cluster = fakeControlPlane();
    cluster.configMaps['kube-system/kubeadm-config'].data.ClusterConfiguration = clusterConfiguration('10.1.1.1:6443');
    const result = runLifecycleStep({
      plan,
      stepId: 'endpoint-kubeadm-config',
      identity: control,
      run: cluster.run,
      root,
    });
    expect(result.state).toBe('recovery-required');
    expect(result.problems.join()).toMatch(/10\.1\.1\.1:6443/);
    expect(cluster.calls.some((call) => call.includes(' replace '))).toBe(false);
  });

  it('refuses a step of another node and a control plane of another cluster', () => {
    const plan = endpointPlan();
    const cluster = fakeControlPlane();
    expect(() =>
      runLifecycleStep({ plan, stepId: 'endpoint-kubeadm-config', identity: worker, run: cluster.run, root }),
    ).toThrow(/runs on localhost\.localdomain, not hp-envy-iso-ram-rocky9/);
    const other = fakeControlPlane({ uid: '16e54db1-0000-4000-8000-000000000002' });
    expect(() =>
      runLifecycleStep({ plan, stepId: 'endpoint-kubeadm-config', identity: control, run: other.run, root }),
    ).toThrow(/of cluster 16e54db1-0000-4000-8000-000000000002/);
  });

  it('rolls kube-proxy once with the plan annotation and waits for the rollout', () => {
    const plan = planOf([
      {
        id: 'endpoint',
        kind: 'endpoint',
        steps: [
          {
            id: 'endpoint-kube-proxy-rollout',
            node: 'localhost.localdomain',
            kind: 'kube-proxy-rollout',
            args: { namespace: 'kube-system', name: 'kube-proxy' },
            before: { plan: '' },
            after: { plan: 'lp-20261219T000000000Z-a1b2c3' },
          },
        ],
      },
    ]);
    const cluster = fakeControlPlane();
    const result = runLifecycleStep({
      plan,
      stepId: 'endpoint-kube-proxy-rollout',
      identity: control,
      run: cluster.run,
      root,
    });
    expect(result).toMatchObject({ state: 'completed', after: { plan: 'lp-20261219T000000000Z-a1b2c3' } });
    expect(cluster.calls.filter((call) => call.includes(' patch '))).toHaveLength(1);
    expect(cluster.calls.some((call) => call.includes('rollout status daemonset/kube-proxy'))).toBe(true);
  });

  it('moves the kubelet kubeconfig of a node, restarts the kubelet and keeps a backup', () => {
    const plan = endpointPlan();
    const kubeletConf = nodePath.join(root, 'kubelet.conf');
    fs.writeFileSync(kubeletConf, kubeconfig(), { mode: 0o600 });
    const cluster = fakeControlPlane();
    const result = runLifecycleStep({
      plan,
      stepId: 'endpoint-kubelet-hp-envy-iso-ram-rocky9',
      identity: worker,
      run: cluster.run,
      root,
      kubeletConf,
    });
    expect(result).toMatchObject({ state: 'completed', after: { value: NEW } });
    expect(fs.readFileSync(kubeletConf, 'utf8')).toBe(kubeconfig(NEW));
    expect(fs.statSync(kubeletConf).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(result.backups[0].file, 'utf8')).toBe(kubeconfig());
    expect(cluster.calls).toContain('systemctl restart kubelet');
    expect(cluster.calls.some((call) => call.startsWith('kubectl --kubeconfig /etc/kubernetes/admin.conf'))).toBe(
      false,
    );
  });
});

describe('the cluster-lifecycle action of the executor', () => {
  const contract = EXECUTOR_ACTIONS['cluster-lifecycle'];
  const inventory = {
    stage: 'inventory',
    clusterFingerprint: FINGERPRINT,
    endpoint: NEW,
    facts: [],
    planId: '',
    step: '',
    planSha256: '',
  };
  const step = {
    stage: 'step',
    clusterFingerprint: FINGERPRINT,
    endpoint: '',
    facts: [],
    planId: 'lp-20261219T000000000Z-a1b2c3',
    step: 'endpoint-kubeadm-config',
    planSha256: 'f'.repeat(64),
  };

  it('accepts an inventory and a step, each as its own operation', () => {
    expect(contract.args(inventory)).toEqual([]);
    expect(contract.args({ ...inventory, endpoint: '' })).toEqual([]);
    expect(contract.args({ ...inventory, facts: ['access', 'baseline', 'kubernetes'] })).toEqual([]);
    expect(contract.args(step)).toEqual([]);
    expect(contract.operations(inventory, { nodeId: 'n' })).toEqual([
      { operation: 'cluster.lifecycle-inventory', scope: { nodeIds: ['n'] } },
    ]);
    expect(contract.operations(step, { nodeId: 'n' })[0].operation).toBe('cluster.lifecycle-maintain');
  });

  it('accepts the progress of a step as a read, with no plan digest', () => {
    const progress = { ...step, stage: 'progress', planSha256: '' };
    expect(contract.args(progress)).toEqual([]);
    expect(contract.operations(progress, { nodeId: 'n' })[0].operation).toBe('cluster.lifecycle-inventory');
    expect(contract.args({ ...progress, planSha256: 'f'.repeat(64) })).toContain('a progress names no plan digest');
    expect(contract.args({ ...progress, step: '../../etc/passwd' })).toContain('step is no step id');
    expect(contract.args({ ...progress, planId: '../x' })).toContain('planId is no lifecycle plan id');
  });

  it('refuses mixed or malformed arguments', () => {
    expect(contract.args({ ...inventory, planId: step.planId })).toContain(
      'an inventory names no plan, step or plan digest',
    );
    expect(contract.args({ ...step, endpoint: NEW })).toContain('a step names no endpoint and no facts');
    expect(contract.args({ ...step, facts: ['baseline'] })).toContain('a step names no endpoint and no facts');
    expect(contract.args({ ...inventory, facts: ['secrets'] })[0]).toMatch(/facts is no list of maintenance/);
    expect(contract.args({ ...inventory, facts: ['access', 'access'] })[0]).toMatch(/facts is no list/);
    expect(contract.args({ ...inventory, facts: 'access' })[0]).toMatch(/facts is no list/);
    expect(contract.args({ ...step, planId: 'cp-20261219T000000000Z-a1b2c3' })).toContain(
      'planId is no lifecycle plan id',
    );
    expect(contract.args({ ...step, step: '../x' })).toContain('step is no step id');
    expect(contract.args({ ...inventory, endpoint: 'host' })).toContain('endpoint is no <host>:<port>');
    expect(contract.args({ ...inventory, stage: 'apply' })[0]).toMatch(/stage is not inventory, progress, step/);
    expect(contract.args({ ...inventory, extra: 1 })[0]).toMatch(/unknown fields: extra/);
  });

  it('grants the steps of a plan to the lifecycle operator only', () => {
    const decision = (operation, role) =>
      decide({
        operation,
        scope: { nodeIds: ['node-c'] },
        actor: {
          kind: 'account',
          principalId: 'service:fleet-sync',
          binding: {
            nodeId: 'node-c',
            unixUsername: 'root',
            privilege: 'none',
            credentialId: 'fleet',
            actions: ['cluster-lifecycle'],
            grants: [{ role, scope: { nodeIds: ['node-c'] } }],
          },
          reasons: [],
        },
        executor: { nodeRole: 'control', capabilities: [] },
        freshness: { current: true, revision: 9, confirmedAt: new Date().toISOString() },
      }).decision;
    expect(decision('cluster.lifecycle-maintain', 'cluster-lifecycle-operator')).toBe('allow');
    expect(decision('cluster.lifecycle-inventory', 'cluster-lifecycle-operator')).toBe('allow');
    expect(decision('cluster.lifecycle-maintain', 'cluster-membership-issuer')).toBe('deny');
    expect(decision('cluster.lifecycle-maintain', 'cluster-viewer')).toBe('deny');
  });
});

describe('the os-release of a node', () => {
  it('reads quoted and bare values', () => {
    expect(osReleaseOf('NAME="Rocky Linux"\nID="rocky"\nVERSION_ID="9.7"\nPLATFORM_ID=platform:el9\n')).toMatchObject({
      ID: 'rocky',
      VERSION_ID: '9.7',
      PLATFORM_ID: 'platform:el9',
    });
  });
});

describe('the authority side of a plan', () => {
  const nodes = [
    {
      nodeId: 'localhost.localdomain',
      kubernetesNodeName: 'localhost.localdomain',
      role: 'control',
      managementHost: '192.168.1.85',
    },
    {
      nodeId: 'hp-envy-iso-ram-rocky9',
      kubernetesNodeName: 'hp-envy-iso-ram-rocky9',
      role: 'worker',
      managementHost: '192.168.1.191',
    },
    {
      nodeId: 'samsung-hoyt6yk',
      kubernetesNodeName: 'samsung-hoyt6yk',
      role: 'worker',
      managementHost: '192.168.1.192',
    },
  ];
  const cluster = { fingerprint: FINGERPRINT, environment: 'production' };

  it('reads the control plane first, then each Kubernetes node, and skips a group member that is none', async () => {
    const asked = [];
    const members = [{ name: 'localhost.localdomain' }, { name: 'hp-envy-iso-ram-rocky9' }, { name: 'stray' }];
    const requests = {
      inventory: async ({ node, endpoint }) => {
        asked.push(`${node.nodeId} ${endpoint}`);
        return node.role === 'control'
          ? { controlPlane: { ...controlNode().controlPlane, nodes: members } }
          : { controlPlane: null };
      },
    };
    const read = await inventoryOf({ cluster, nodes, requests });
    expect(asked).toEqual([`localhost.localdomain ${NEW}`, `hp-envy-iso-ram-rocky9 ${NEW}`]);
    expect(read.desired).toBe(NEW);
    expect(read.absent).toEqual(['samsung-hoyt6yk']);
    expect(read.problems).toEqual(['Kubernetes node stray has no node record in the cluster groups']);
  });

  it('plans the Kubernetes path with the Calico release that the same plan installs, and verifies both', async () => {
    const served = (version, crio) => ({
      kubeadm: [version],
      kubelet: [version],
      kubectl: [version],
      'cri-o': [crio],
    });
    const kubernetes = {
      packages: { kubeadm: '1.32.9', kubelet: '1.32.9', kubectl: '1.32.9', 'cri-o': '1.32.4' },
      repositories: {
        1.32: served('1.32.9', '1.32.4'),
        1.33: served('1.33.12', '1.33.5'),
        1.34: served('1.34.12', '1.34.3'),
        1.35: served('1.35.9', '1.35.1'),
        1.36: served('1.36.2', '1.36.0'),
      },
    };
    const calico = {
      version: '3.29.3',
      operator: 'v1.36.7',
      nativeDefinitions: false,
      fips: false,
      adminPolicies: [],
      pools: [],
      problems: [],
    };
    const [control] = nodes;
    const name = control.kubernetesNodeName;
    const read = (facts, kubeletVersion) => ({
      inventory: async () => ({
        ...controlNode(),
        kubernetes,
        controlPlane: {
          ...controlNode().controlPlane,
          nodes: [{ name, ready: true, kubeletVersion }],
          kubernetes: { apiServer: kubeletVersion, calico: facts, coredns: 'v1.12.0', webhooks: [], csiDrivers: [] },
        },
      }),
    });
    const given = { cluster, nodes: [control], config: 'c', tunnelAddresses: [], wireguardInterface: 'wg0' };
    const state = (capabilities, requests) =>
      stateOf({ environment: 'production', cluster: given, planId: 'lp-plan', capabilities, requests });

    const alone = await state({ kubernetes: 'latest' }, read(calico, 'v1.32.9'));
    expect(alone.stages.kubernetes.path).toMatchObject({ hops: [], blockers: [] });
    expect(alone.warnings.join()).toMatch(/Calico 3\.29\.3 is tested with Kubernetes 1\.29 to 1\.32, not 1\.33/);

    const both = await state({ calico: 'latest', kubernetes: 'latest' }, read(calico, 'v1.32.9'));
    expect(both.blockers).toEqual([]);
    expect(both.stages.calico.stage.to).toBe('3.31.7');
    expect(both.stages.kubernetes.path.hops.map(({ version }) => version)).toEqual(['1.33.12', '1.34.12', '1.35.9']);

    const plan = { stages: [both.stages.calico.stage, both.stages.kubernetes.stage] };
    const late = await state({ calico: 'latest', kubernetes: 'latest' }, read(calico, 'v1.35.9'));
    expect(convergenceProblemsOf({ plan, state: late })).toEqual(['Calico is 3.29.3, not 3.31.7']);
    const done = await state({ calico: 'latest' }, read({ ...calico, version: '3.31.7' }, 'v1.35.9'));
    expect(convergenceProblemsOf({ plan, state: done })).toEqual([]);
  });

  it('records each step, stops at the first that does not complete, and resumes from it', async () => {
    const directory = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-lifecycle-run-'));
    try {
      const plan = endpointPlan();
      const ran = [];
      let fail = 'endpoint-kube-proxy';
      const requests = {
        step: async ({ stepId }) => {
          ran.push(stepId);
          return stepId === fail ? { state: 'failed', problems: ['timeout'] } : { state: 'completed', problems: [] };
        },
      };
      const verify = async () => [];
      await expect(runSteps({ plan, digest: 'd', directory, requests, verify })).rejects.toThrow(
        /endpoint-kube-proxy on localhost\.localdomain is failed: timeout/,
      );
      expect(ran).toEqual(['endpoint-kubeadm-config', 'endpoint-cluster-info', 'endpoint-kube-proxy']);
      expect(fs.existsSync(nodePath.join(directory, 'apply.lock'))).toBe(false);
      fail = '';
      const record = await runSteps({ plan, digest: 'd', directory, requests, verify });
      expect(ran.slice(3)).toEqual([
        'endpoint-kube-proxy',
        'endpoint-kube-proxy-rollout',
        'endpoint-kubelet-hp-envy-iso-ram-rocky9',
      ]);
      expect(Object.values(record.steps).every(({ state }) => state === 'completed')).toBe(true);
      expect(record.verification.problems).toEqual([]);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('refuses a second run while one holds the plan', async () => {
    const directory = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-lifecycle-run-'));
    try {
      fs.writeFileSync(nodePath.join(directory, 'apply.lock'), '1\n');
      await expect(
        runSteps({ plan: endpointPlan(), digest: 'd', directory, requests: {}, verify: async () => [] }),
      ).rejects.toThrow(/another run holds/);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('the progress and the abort of a run', () => {
  let directory;
  beforeEach(() => {
    directory = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-lifecycle-progress-'));
  });
  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

  const stepOf = (id, kind, node, args, before, after) => ({ id, kind, node, args, before, after });
  const name = { kubernetesNodeName: 'worker-a' };
  const plan = {
    planId: 'lp-20261219T000000000Z-a1b2c3',
    nodes: [{ nodeId: 'control-a' }, { nodeId: 'worker-a' }],
    stages: [
      {
        id: 'baseline-reboot',
        kind: 'baseline',
        steps: [
          stepOf('drain-worker-a', 'node-drain', 'control-a', name, { cordoned: false }, { cordoned: true }),
          stepOf('packages-worker-a', 'package-upgrade', 'worker-a', {}, {}, {}),
          stepOf('uncordon-worker-a', 'node-uncordon', 'control-a', name, { cordoned: true }, { cordoned: false }),
        ],
      },
    ],
  };
  const idle = { running: false, loggedAt: '', now: NOW.toISOString(), lines: [] };
  const stopped = async (requests) =>
    expect(
      runSteps({ plan, digest: 'd', directory, requests, verify: async () => [], show: () => {} }),
    ).rejects.toThrow(
      /packages-worker-a on worker-a is failed: no space.*lifecycle abort lp-20261219T000000000Z-a1b2c3/,
    );
  const failing = (ran = []) => ({
    step: async ({ stepId }) => {
      ran.push(stepId);
      return stepId.startsWith('packages') ? { state: 'failed', problems: ['no space'] } : { state: 'completed' };
    },
    progress: async () => idle,
  });

  it('says how long a step runs, how old its last output is, and when it is quiet', () => {
    const at = (seconds) => new Date(NOW.getTime() + seconds * 1000).toISOString();
    const text = (answer, seconds = 250) =>
      progressText({ startedAt: at(0), answer, now: NOW.getTime() + seconds * 1000 });
    const answer = { running: true, loggedAt: at(5000), now: at(5012), lines: ['Upgrading : glibc 120/520'] };
    expect(text(answer)).toBe('4m 10s  change runs  last output 12s ago  Upgrading : glibc 120/520');
    expect(text({ ...answer, now: at(5360) })).toMatch(/QUIET, last output 6m 0s ago/);
    expect(text({ ...answer, running: false, now: at(5360) })).toMatch(/no change runs {2}last output 6m 0s ago/);
    expect(text(idle, 3)).toBe('3s  no output yet');
    expect(text({ problem: 'refused' })).toMatch(/the node gives no progress: refused/);
  });

  it('prints the progress at each interval while a step runs, and a progress failure stops no step', async () => {
    const shown = [];
    let reads = 0;
    let end;
    const requests = {
      step: ({ stepId }) =>
        stepId.startsWith('packages')
          ? new Promise((resolve) => {
              end = () => resolve({ state: 'completed' });
            })
          : Promise.resolve({ state: 'completed' }),
      progress: async () => {
        reads += 1;
        if (reads === 1) throw new Error('connection refused');
        end();
        return { ...idle, running: true, loggedAt: NOW.toISOString(), lines: ['Upgrading : glibc 1/2'] };
      },
    };
    const record = await runSteps({
      plan,
      digest: 'd',
      directory,
      requests,
      verify: async () => [],
      show: (line) => shown.push(line),
      progressMs: 1,
    });
    expect(Object.values(record.steps).every(({ state }) => state === 'completed')).toBe(true);
    expect(shown.join('\n')).toMatch(/packages-worker-a on worker-a\n.*connection refused\n.*Upgrading : glibc 1\/2/);
  });

  it('shows a restart as a wait with its limit, and no progress failure of a node that boots', async () => {
    const reboot = stepOf('reboot-worker-a', 'node-reboot', 'worker-a', { waitSeconds: 900 }, {}, {});
    const answers = [{ state: 'waiting' }, 'down', { state: 'completed' }];
    const shown = [];
    let reads = 0;
    await runSteps({
      plan: { ...plan, stages: [{ ...plan.stages[0], steps: [reboot] }] },
      digest: 'd',
      directory,
      requests: {
        step: async () => {
          const answer = answers.shift();
          if (answer !== 'down') return answer;
          await new Promise((resolve) => setTimeout(resolve, 20));
          throw new Error('[auth] the executor refused status: ssh: connect to host port 22: No route to host');
        },
        progress: async () => {
          reads += 1;
          return idle;
        },
      },
      verify: async () => [],
      show: (line) => shown.push(line),
      progressMs: 1,
      pause: async () => {},
    });
    expect(shown.slice(-2)).toEqual([
      expect.stringMatching(/^ {2}0s of 15m 0s {2}worker-a restarts$/),
      expect.stringMatching(/ of 15m 0s {2}worker-a restarts, no answer yet, as expected \(No route to host\)$/),
    ]);
    expect(reads).toBe(0);
  });

  it('continues after a run whose process ended without a release of its lock', async () => {
    await stopped(failing());
    const lock = nodePath.join(directory, 'apply.lock');
    const ended = childProcess.spawnSync(process.execPath, ['-e', '']).pid;
    fs.writeFileSync(lock, `${ended}\n`);
    const requests = { step: async () => ({ state: 'completed' }), progress: async () => idle };
    const record = await runSteps({ plan, digest: 'd', directory, requests, verify: async () => [], show: () => {} });
    expect(record.steps['uncordon-worker-a'].state).toBe('completed');
    expect(fs.existsSync(lock)).toBe(false);
  });

  it('follows a run from another terminal until it ends, and shows each log line once', async () => {
    await stopped(failing());
    const lock = nodePath.join(directory, 'apply.lock');
    fs.writeFileSync(lock, `${process.pid}\n`);
    const answers = [['a', 'b'], ['b', 'c'], ['c']];
    const shown = [];
    await followRun({
      plan,
      digest: 'd',
      directory,
      follow: true,
      requests: {
        progress: async () => {
          const lines = answers.shift();
          return { ...idle, running: answers.length > 0, lines };
        },
      },
      show: ({ step, active, lines, whole }) => shown.push({ id: step.id, active, lines, whole }),
      pause: async () => {
        if (answers.length === 1) fs.rmSync(lock);
      },
    });
    expect(shown).toEqual([
      { id: 'packages-worker-a', active: true, lines: ['a', 'b'], whole: true },
      { id: 'packages-worker-a', active: true, lines: ['c'], whole: false },
      { id: 'packages-worker-a', active: false, lines: [], whole: true },
    ]);
  });

  it('reads once without follow', async () => {
    const shown = [];
    await followRun({ plan, digest: 'd', directory, requests: {}, show: (state) => shown.push(state) });
    expect(shown).toMatchObject([{ active: false, step: null, answer: null, whole: true }]);
  });

  it('aborts a stopped run: it returns the drained node to service, and the plan takes no other step', async () => {
    await stopped(failing());
    const ran = [];
    const record = await abortRun({ plan, digest: 'd', directory, requests: failing(ran) });
    expect(ran).toEqual(['uncordon-worker-a']);
    expect(record.abortedAt).toBeTruthy();
    expect(record.steps['uncordon-worker-a'].state).toBe('completed');
    expect(JSON.parse(fs.readFileSync(nodePath.join(directory, 'record.json'), 'utf8')).abortedAt).toBeTruthy();
    await abortRun({ plan, digest: 'd', directory, requests: failing(ran) });
    expect(ran).toEqual(['uncordon-worker-a']);
  });

  it('aborts nothing while the change still runs, or when the plan has no uncordon step', async () => {
    await stopped(failing());
    const ran = [];
    const busy = { ...failing(ran), progress: async () => ({ ...idle, running: true }) };
    await expect(abortRun({ plan, digest: 'd', directory, requests: busy })).rejects.toThrow(
      /the change of packages-worker-a still runs on worker-a/,
    );
    const [stage] = plan.stages;
    const renamed = { ...plan, stages: [{ ...stage, steps: stage.steps.slice(0, 2) }] };
    await expect(abortRun({ plan: renamed, digest: 'd', directory, requests: failing(ran) })).rejects.toThrow(
      /no step that returns worker-a to service/,
    );
    expect(ran).toEqual([]);
    expect(JSON.parse(fs.readFileSync(nodePath.join(directory, 'record.json'), 'utf8')).abortedAt).toBeUndefined();
  });
});
