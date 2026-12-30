// The signed topology plan of a hypervisor with real OpenSSH signatures, and its staged run on two hosts with a fake
// LXD provider: no test here starts a VM or proves a network between two machines.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import nodePath from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import {
  EXECUTOR_ACTIONS,
  HYPERVISOR_STAGES,
} from '../../../../packages/underpost-cli/src/server/auth/executor-actions.js';
import {
  removeRemnants,
  runTopologyStages,
  withVmHost,
} from '../../../../packages/underpost-cli/src/server/hypervisor/topology-authority.js';
import {
  convergeHostTopology,
  hypervisorSession,
} from '../../../../packages/underpost-cli/src/server/hypervisor/topology-host.js';
import {
  createTopologyPlan,
  readTopologyPlan,
  resolveImage,
  topologyPlanBody,
  topologyPlansOf,
} from '../../../../packages/underpost-cli/src/server/hypervisor/topology-plan.js';
import {
  declareHypervisor,
  topologySpecOf,
} from '../../../../packages/underpost-cli/src/server/hypervisor/topology.js';
import { PLAN_FILES } from '../../../../packages/underpost-cli/src/server/provisioning/commissioning-plan.js';
import {
  readCommissioningRecord,
  recoveryStatus,
} from '../../../../packages/underpost-cli/src/server/provisioning/commissioning-record.js';
import { ACCESS, FINGERPRINT, TOKEN, fakeLxdProvider, fakeWorld } from '../../support/fake-lxd-provider.js';

const IMAGE = { alias: 'rockylinux/9', serial: '20261225_0803', fingerprint: 'a'.repeat(64) };
const CLUSTER = 'lab-k3s';
const HOSTS = { 'hv-0': '192.0.2.20', 'hv-1': '192.0.2.21' };
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

let root;
let key;
let authorityKey;
let conf;
/** What the fake hosts hold: their VMs, and the cluster that the VMs make. */
let world;
let requests;

const keyPair = (name) => {
  const file = nodePath.join(root, name);
  spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', name, '-f', file]);
  return { file, publicKey: fs.readFileSync(`${file}.pub`, 'utf8').trim() };
};

const peers = () => Object.keys(conf.machines).map((id, index) => ({ id, address: `10.0.0.${index + 8}/32` }));
const specOf = (nodeId) =>
  topologySpecOf({
    conf,
    nodeId,
    managementHostOf: (id) => HOSTS[id],
    hub: { hubHost: '203.0.113.10', publicKey: 'hub-key', listenPort: 51820, peers: peers() },
  });

/** The requests of the authority to one host, through the contract and the session of the executor action. */
const requestTo =
  (nodeId, planId) =>
  async (stage, { plan, secret, ...fields } = {}) => {
    const text = secret ?? (plan ? topologyPlanBody(plan) : '');
    const args = {
      stage,
      nodeId,
      planId: HYPERVISOR_STAGES[stage].plan === false ? '' : planId,
      ...(plan ? { planSha256: sha256(text) } : {}),
      ...(secret ? { tokenSha256: sha256(text) } : {}),
      ...fields,
    };
    expect(EXECUTOR_ACTIONS.hypervisor.args(args)).toEqual([]);
    requests.push(`${nodeId} ${stage}${fields.vm ? ` ${fields.vm}` : ''}`);
    const answer = await hypervisorSession({
      args,
      body: [Buffer.from(text)],
      authorityKey,
      self: nodeId,
      tunnelFileOf: ({ address, publicKey, endpoint }) => `${address} ${publicKey} ${endpoint}`,
      provider: fakeLxdProvider(world, nodeId),
      planRoot: nodePath.join(root, `host-${nodeId}`),
    });
    return JSON.parse(JSON.stringify(answer));
  };

const signedPlan = (nodeId) =>
  createTopologyPlan({ spec: specOf(nodeId), image: IMAGE, key, root: nodePath.join(root, 'authority') });

const run = (signed, change = {}) => {
  const { nodeId, planId, spec } = signed.plan;
  return runTopologyStages({
    ...signed,
    host: requestTo(nodeId, planId),
    server: requestTo(spec.cluster.server.hypervisor, planId),
    peerKeys: () => ({ ...world.registered }),
    registerPeers: async (keys) => Object.assign(world.registered, keys),
    hubNode: 'hub-01',
    recordFingerprint: async (fingerprint) => (conf.clusters[CLUSTER].fingerprint = fingerprint),
    markInService: async () => world.inService.push(nodeId),
    signingKey: key,
    sleep: async () => {},
    ...change,
  });
};

/** Bootstraps the cluster on the first host. */
const bootstrap = async () => {
  world.hub = ['k3s-control', 'k3s-worker', 'k3s-worker-2'];
  const signed = signedPlan('hv-0');
  return { signed, result: await run(signed) };
};

beforeEach(() => {
  root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-topology-test-'));
  const pair = keyPair('master');
  key = pair.file;
  authorityKey = pair.publicKey.split(' ').slice(0, 2).join(' ');
  conf = declareHypervisor({
    conf: { clusters: {}, hypervisors: {}, machines: {} },
    nodeId: 'hv-0',
    clusterId: CLUSTER,
    roles: ['server', 'agent'],
  });
  requests = [];
  world = {
    ...fakeWorld(['hv-0', 'hv-1']),
    registered: { 'k3s-control': '', 'k3s-worker': '' },
    inService: [],
  };
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('the signed topology plan', () => {
  it('pins the newest VM image of the catalog by its digest', async () => {
    const items = (digest) => ({ items: { 'lxd.tar.xz': { 'combined_disk-kvm-img_sha256': digest } } });
    const catalog = {
      products: {
        'rockylinux:9:arm64:default': {
          arch: 'arm64',
          aliases: 'rockylinux/9',
          versions: { 3: items('c'.repeat(64)) },
        },
        'rockylinux:9:amd64:default': {
          arch: 'amd64',
          aliases: 'rockylinux/9/default,rockylinux/9',
          versions: { 20261225: items('b'.repeat(64)), 20261224: items('a'.repeat(64)), 20261226: { items: {} } },
        },
      },
    };
    const request = async () => ({ ok: true, json: async () => catalog });
    const imageOf = (architecture, alias = 'rockylinux/9') => resolveImage({ alias, architecture, request });
    expect(await imageOf('amd64')).toEqual({
      alias: 'rockylinux/9',
      serial: '20261225',
      fingerprint: 'b'.repeat(64),
    });
    expect(await imageOf('arm64')).toMatchObject({ serial: '3', fingerprint: 'c'.repeat(64) });
    await expect(imageOf('amd64', 'rockylinux/10')).rejects.toThrow(/has no VM image rockylinux\/10 for amd64/);
  });

  it('is refused with a changed byte, for another host and with the key of another authority', () => {
    const { directory, plan } = signedPlan('hv-0');
    expect(topologyPlansOf('hv-0', nodePath.join(root, 'authority'))).toEqual([directory]);
    const read = (change) => () => readTopologyPlan({ directory, authorityKey, nodeId: 'hv-0', ...change });
    expect(read()().plan).toEqual(plan);
    expect(read({ nodeId: 'hv-1' })).toThrow(/the plan is for hv-0, not hv-1/);
    const other = keyPair('other').publicKey.split(' ').slice(0, 2).join(' ');
    expect(read({ authorityKey: other })).toThrow();
    const file = nodePath.join(directory, PLAN_FILES.plan);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('3072', '9999'));
    expect(read()).toThrow();
  });

  it('replaces the plan of its host, and never with an older one', async () => {
    const older = createTopologyPlan({
      spec: specOf('hv-0'),
      image: IMAGE,
      key,
      root: nodePath.join(root, 'authority'),
      now: new Date('2026-01-01T00:00:00Z'),
    });
    const newer = signedPlan('hv-0');
    const send = ({ directory, plan }) => requestTo('hv-0', plan.planId)('plan', { plan: directory });
    await send(older);
    expect(await send(newer)).toMatchObject({ planId: newer.plan.planId });
    await expect(send(older)).rejects.toThrow(/holds the newer plan/);
    await expect(requestTo('hv-0', older.plan.planId)('storage')).rejects.toThrow(/holds the topology plan/);
  });
});

describe('the staged run of a topology', () => {
  it('waits for the hub approval and the handshake, then bootstraps the cluster and puts the host in service', async () => {
    const signed = signedPlan('hv-0');
    const first = await run(signed, { registerPeers: null });
    expect(first.waiting).toMatch(/WireGuard keys of k3s-control, k3s-worker: run the same command .*approve-hub/);
    const second = await run(signed);
    expect(second.waiting).toMatch(/hub-01 gives no handshake to k3s-control, k3s-worker: commit and push/);
    expect(world.registered).toEqual({ 'k3s-control': 'key-k3s-control', 'k3s-worker': 'key-k3s-worker' });
    expect(world.inService).toEqual([]);
    world.hub = ['k3s-control', 'k3s-worker'];
    const { record, waiting } = await run(signed);
    expect(waiting).toBe('');
    expect(record.state).toBe('ready');
    expect(world).toMatchObject({
      made: ['k3s-control', 'k3s-worker'],
      labels: ['k3s-worker'],
      tokens: [],
      inService: ['hv-0'],
    });
    expect(conf.clusters[CLUSTER].fingerprint).toBe(FINGERPRINT);
    expect(world.tunnels['k3s-worker']).toBe('10.0.0.9 hub-key 203.0.113.10:51820');
    const stored = fs.readFileSync(nodePath.join(signed.directory, PLAN_FILES.record), 'utf8');
    expect(stored).not.toContain('0123456789abcdef');
    expect(fs.readdirSync(signed.directory).filter((name) => /^report-\d+\.json$/.test(name))).toHaveLength(1);
  });

  it('makes a cluster of one server VM, then joins an agent of the same host with a new plan', async () => {
    conf = declareHypervisor({
      conf: { clusters: {}, hypervisors: {}, machines: {} },
      nodeId: 'hv-0',
      clusterId: CLUSTER,
    });
    world.registered = { 'k3s-control': '' };
    const { result } = await bootstrap();
    expect(result.record.state).toBe('ready');
    const joined = result.record.entries.find(({ stage }) => stage === 'k3s-worker-joined');
    expect(joined).toMatchObject({ result: 'not-applicable', reason: 'the plan has no agent VM on hv-0' });
    expect(world.nodes.map(({ name }) => name)).toEqual(['k3s-control']);

    conf = declareHypervisor({ conf, nodeId: 'hv-0', roles: ['agent'] });
    world.registered['k3s-worker'] = '';
    expect((await run(signedPlan('hv-0'))).record.state).toBe('ready');
    expect(world.made).toEqual(['k3s-control', 'k3s-worker']);
    expect(world.nodes.map(({ name }) => name)).toEqual(['k3s-control', 'k3s-worker']);
    expect(conf.clusters[CLUSTER].fingerprint).toBe(FINGERPRINT);
  });

  it('adds a second hypervisor with an agent only, which joins the server VM of the first one', async () => {
    await bootstrap();
    conf = declareHypervisor({ conf, nodeId: 'hv-1', clusterId: CLUSTER });
    world.registered['k3s-worker-2'] = '';
    requests = [];
    const { record } = await run(signedPlan('hv-1'));
    expect(record.state).toBe('ready');
    const entry = record.entries.find(({ stage }) => stage === 'k3s-control-initialized');
    expect(entry).toMatchObject({ result: 'not-applicable', reason: `k3s-control on hv-0 serves ${FINGERPRINT}` });
    expect(requests).toContain('hv-0 k3s-token k3s-control');
    expect(requests).toContain('hv-1 k3s-agent k3s-worker-2');
    expect(requests.some((request) => request.endsWith('k3s-server k3s-control'))).toBe(false);
    expect(world.nodes.map(({ name }) => name)).toEqual(['k3s-control', 'k3s-worker', 'k3s-worker-2']);
  });

  it('refuses a cluster with another fingerprint, before it asks for a token', async () => {
    await bootstrap();
    conf = declareHypervisor({ conf, nodeId: 'hv-1', clusterId: CLUSTER });
    world.registered['k3s-worker-2'] = '';
    const signed = signedPlan('hv-1');
    world.fingerprint = FINGERPRINT.replace(/1$/, '2');
    requests = [];
    await expect(run(signed)).rejects.toThrow(/k3s-control serves the cluster .*2, and the plan is for .*1/);
    expect(requests).not.toContain('hv-0 k3s-token k3s-control');
  });

  it('continues after a failed join with the same VMs, and leaves no token', async () => {
    world.joinFails = true;
    await expect(bootstrap()).rejects.toThrow(/k3s-worker-joined of tp-.* failed: the server does not answer/);
    expect(world.tokens).toEqual([]);
    const [directory] = topologyPlansOf('hv-0', nodePath.join(root, 'authority'));
    const signed = { directory, ...readTopologyPlan({ directory, authorityKey, nodeId: 'hv-0' }) };
    const failed = readCommissioningRecord(nodePath.join(directory, PLAN_FILES.record), {
      ...signed.plan,
      digest: signed.digest,
    });
    expect(recoveryStatus(failed)).toMatchObject({ state: 'failed', next: 'k3s-worker-joined', retrySafe: true });
    world.joinFails = false;
    requests = [];
    expect((await run(signed)).record.state).toBe('ready');
    expect(world.made).toEqual(['k3s-control', 'k3s-worker']);
    expect(requests).not.toContain('hv-0 vm-create k3s-control');
  });

  it('makes a lost VM again and joins it, and does nothing on a ready host', async () => {
    const { signed } = await bootstrap();
    requests = [];
    await run(signed);
    expect(requests).toEqual(['hv-0 status']);
    delete world.vms['hv-0']['k3s-worker'];
    world.keys['k3s-worker'] = 'new-key';
    requests = [];
    const { record } = await run(signed);
    expect(record.state).toBe('ready');
    expect(world.made).toEqual(['k3s-control', 'k3s-worker', 'k3s-worker']);
    expect(world.registered['k3s-worker']).toBe('new-key');
    // The node of the lost VM still looks Ready: it leaves before the new VM joins.
    expect(requests.indexOf('hv-0 k3s-forget k3s-control')).toBeLessThan(requests.indexOf('hv-0 k3s-agent k3s-worker'));
    expect(requests).toContain('hv-0 k3s-agent k3s-worker');
  });

  it('never makes the server VM of a live cluster again', async () => {
    const { signed } = await bootstrap();
    delete world.vms['hv-0']['k3s-control'];
    await expect(run(signed)).rejects.toThrow(/k3s-control is gone, and the cluster lab-k3s .* with it/);
    await expect(run(signedPlan('hv-0'))).rejects.toThrow(/vm-plan-validated .* k3s-control is gone/);
    expect(world.made).toEqual(['k3s-control', 'k3s-worker']);
  });

  it('refuses a host with no virtualization, a kubeadm member and two VMs with one identity', async () => {
    world.host.kvm = false;
    await expect(bootstrap()).rejects.toThrow(/no \/dev\/kvm: turn on the CPU virtualization/);
    Object.assign(world.host, { kvm: true, kubeadm: true });
    await expect(bootstrap()).rejects.toThrow(/member of a kubeadm cluster/);
    world.host.kubeadm = false;
    world.keys = { 'k3s-control': 'one', 'k3s-worker': 'one' };
    await expect(bootstrap()).rejects.toThrow(/two VMs share an identity: one/);
  });
});

describe('the cleanup and the MAAS view of a hypervisor', () => {
  const remove = (names) => {
    const { spec, planId } = signedPlan('hv-0').plan;
    const lines = [];
    const host = requestTo('hv-0', planId);
    return removeRemnants({ names, spec, host, server: host, log: (line) => lines.push(line) }).then(() => lines);
  };

  it('deletes what the operator names, and the next run makes a declared VM again', async () => {
    const { signed } = await bootstrap();
    world.vms['hv-0'].old = { name: 'old', status: 'Running', owner: 'hv-0', memoryMiB: 1024 };
    world.nodes.push({ name: 'old', ready: true });
    world.volumes = ['left', 'kept'];
    expect(await remove(['old', 'left', 'k3s-worker', 'unknown'])).toEqual([
      'old is deleted',
      'left is deleted',
      'k3s-worker is deleted',
      'unknown is not in the LXD project underpost-k3s',
    ]);
    expect(Object.keys(world.vms['hv-0'])).toEqual(['k3s-control']);
    expect(world.volumes).toEqual(['kept']);
    expect(world.nodes.map(({ name }) => name)).toEqual(['k3s-control']);
    expect((await run(signed)).record.state).toBe('ready');
    expect(world.made).toEqual(['k3s-control', 'k3s-worker', 'k3s-worker']);
  });

  it('refuses the server VM of a live cluster before it deletes anything', async () => {
    await bootstrap();
    requests = [];
    await expect(remove(['k3s-worker', 'k3s-control'])).rejects.toThrow(/k3s-control holds the data of the cluster/);
    expect(requests).toEqual([]);
  });

  it('gives MAAS each VM and the host after the work, also after a failure of the work', async () => {
    const certificate = '-----BEGIN CERTIFICATE-----\nQUJD\n-----END CERTIFICATE-----\n';
    const trace = [];
    const lines = [];
    let refused = null;
    const maas = async (stage, fields = {}) => {
      const args = { stage, nodeId: 'hv-0', planId: '', address: HOSTS['hv-0'], ...fields };
      expect(EXECUTOR_ACTIONS.commission.args(args)).toEqual([]);
      trace.push([stage, ...(fields.vms ?? []).map(({ name, macAddress }) => `${name} ${macAddress}`)].join(' '));
      if (refused) throw refused;
      const vmHost = { id: 3, name: 'hv-0', machines: [{ name: 'k3s-control', status: 'Deployed' }] };
      return stage === 'vm-host-register' ? { vmHost, certificate, controller: '192.0.2.2' } : { vmHost };
    };
    const host = requestTo('hv-0', signedPlan('hv-0').plan.planId);
    const around = (work) => withVmHost({ maas, host, log: (line) => lines.push(line) }, work);
    // A host with no LXD has nothing that MAAS can read.
    expect(await around(async () => 'done')).toBe('done');
    expect(trace).toEqual([]);
    await run(signedPlan('hv-0'), { registerPeers: null });
    const vms = Object.values(world.vms['hv-0']).map(({ name, macAddress }) => `${name} ${macAddress}`);
    expect(vms).toHaveLength(2);
    const register = ['vm-host-register', ...vms].join(' ');

    expect(await around(async () => 'done')).toBe('done');
    expect(trace.splice(0)).toEqual([register, 'vm-host-refresh']);
    expect(requests.at(-1)).toBe('hv-0 maas-access');
    expect(world.readers).toEqual({ maas: { certificate, source: '192.0.2.2', address: HOSTS['hv-0'] } });
    expect(lines).toEqual(['MAAS has the VM host hv-0, with the VMs: k3s-control (Deployed)']);
    const failed = around(async () => {
      throw new Error('the VM does not start');
    });
    await expect(failed).rejects.toThrow('the VM does not start');
    expect(trace.splice(0)).toEqual([register, 'vm-host-refresh']);
    refused = new Error('no answer');
    expect(await around(async () => 'done')).toBe('done');
    expect(trace).toEqual([register]);
    expect(lines.at(-1)).toMatch(/not converged, the next run tries again: no answer/);
  });

  it('gives Prometheus the metrics of a host, and gives back the certificate that proves the host', async () => {
    const certificate = '-----BEGIN CERTIFICATE-----\nQUJD\n-----END CERTIFICATE-----\n';
    const access = { certificate, address: '192.0.2.5' };
    await expect(requestTo('hv-0', '')('metrics-access', access)).rejects.toThrow(/holds no topology plan/);
    await bootstrap();
    expect(await requestTo('hv-0', '')('metrics-access', access)).toMatchObject({ authority: 'certificate of hv-0' });
    expect(world.readers.prometheus).toEqual({ certificate, source: '192.0.2.5', address: HOSTS['hv-0'] });
    const request = { stage: 'metrics-access', nodeId: 'hv-0', planId: '', ...access };
    expect(EXECUTOR_ACTIONS.hypervisor.args(request)).toEqual([]);
    expect(EXECUTOR_ACTIONS.hypervisor.args({ ...request, certificate: 'key' }).join()).toMatch(/no PEM certificate/);
  });

  it('refuses a VM with no MAC address for MAAS, and reads the hardware of one VM', async () => {
    const register = { stage: 'vm-host-register', nodeId: 'hv-0', planId: '', address: HOSTS['hv-0'] };
    const problemsOf = (vms) => EXECUTOR_ACTIONS.commission.args({ ...register, vms }).join();
    expect(problemsOf([])).toBe('');
    for (const vms of [undefined, [{ name: 'k3s-control', macAddress: '' }], [{ name: 'a b', macAddress: '' }]])
      expect(problemsOf(vms)).toMatch(/vms is no list of 64 VMs at most/);
    await run(signedPlan('hv-0'), { registerPeers: null });
    const { text } = await requestTo('hv-0', '')('vm-hardware', { vm: 'k3s-control' });
    expect(text).toContain(world.vms['hv-0']['k3s-control'].macAddress);
  });
});

describe('the topology step of a fleet sync', () => {
  /** What the step does on a host, with the methods of the provider that it calls. */
  const sync = async (signed, change = {}) => {
    const calls = [];
    const provider = new Proxy(fakeLxdProvider(world, 'hv-0'), {
      get:
        (target, name) =>
        async (...args) => {
          calls.push(name);
          return target[name](...args);
        },
    });
    const report = await convergeHostTopology({
      held: signed.plan,
      declared: specOf('hv-0'),
      tunnelFileOf: ({ address }) => address,
      provider,
      ...change,
    });
    return { report, calls: [...new Set(calls)].sort() };
  };

  it('converges the network and the tunnels, also for a new hypervisor, and makes no VM', async () => {
    const { signed } = await bootstrap();
    world.host.lxd = '5.21';
    conf = declareHypervisor({ conf, nodeId: 'hv-1', clusterId: CLUSTER });
    const { report, calls } = await sync(signed);
    expect(report.warnings).toEqual([]);
    expect(report.machines.map(({ id }) => id)).toEqual(['k3s-control', 'k3s-worker']);
    expect(calls).toEqual(['ensureNetwork', 'ensureTunnel', 'hostState', 'k3sStatus']);
  });

  it('reports a VM that is lost, stopped or foreign, and touches none of them', async () => {
    const { signed } = await bootstrap();
    world.host.lxd = '5.21';
    const { 'k3s-control': control } = world.vms['hv-0'];
    control.status = 'Stopped';
    world.vms['hv-0'] = { 'k3s-control': control, old: { name: 'old', status: 'Running' } };
    world.volumes = ['left'];
    const { report, calls } = await sync(signed);
    expect(report.warnings).toEqual([
      'missing VMs: k3s-worker',
      'VMs of no topology plan: old',
      'volumes that no VM uses: left',
      'stopped VMs: k3s-control: node bin lxd --restore starts them',
    ]);
    expect(calls).toEqual(['ensureNetwork', 'hostState']);
    world.host.lxd = '';
    expect((await sync(signed)).report.warnings).toEqual(['LXD is not installed']);
  });
});

describe('the hypervisor request', () => {
  it('runs one stage of a plan at a time on a host, also when the caller of the first one is gone', async () => {
    const { plan, directory } = signedPlan('hv-0');
    const host = requestTo('hv-0', plan.planId);
    await host('plan', { plan: directory });
    const events = [];
    let running = 0;
    world.onSetup = async (id) => {
      events.push(`${id} ${++running}`);
      await new Promise((resolve) => setTimeout(resolve, 50));
      running -= 1;
    };
    await Promise.all(['k3s-control', 'k3s-worker'].map((vm) => host('vm-setup', { vm })));
    expect(events.sort()).toEqual(['k3s-control 1', 'k3s-worker 1']);
  });

  it('takes no VM that the plan does not name, and no K3s server of another host', async () => {
    const { signed } = await bootstrap();
    const { planId } = signed.plan;
    await expect(requestTo('hv-0', planId)('vm-create', { vm: 'other' })).rejects.toThrow(/has no VM other/);
    await expect(requestTo('hv-0', planId)('k3s-members', { vm: 'k3s-worker' })).rejects.toThrow(
      /the K3s server of lab-k3s is k3s-control on hv-0/,
    );
    const { args } = EXECUTOR_ACTIONS.hypervisor;
    const request = { stage: 'k3s-token', nodeId: 'hv-0', planId: '', vm: 'k3s-control', agent: 'k3s-worker' };
    expect(args(request)).toEqual([]);
    expect(args({ ...request, agent: '--all' }).join()).toMatch(/agent is no VM name/);
    expect(args({ ...request, planId: 'cp-20261226T120318877Z-ec8b40' }).join()).toMatch(/plan/);
    expect(EXECUTOR_ACTIONS.hypervisor.operations(request, { nodeId: 'hv-0' })[0].operation).toBe(
      'hypervisor.join-token',
    );
  });

  it('gives the access of the cluster from the host of its server VM only', async () => {
    await bootstrap();
    expect(await requestTo('hv-0', '')('k3s-access', { vm: 'k3s-control' })).toEqual({ access: ACCESS });
    await expect(requestTo('hv-0', '')('k3s-access', { vm: 'k3s-worker' })).rejects.toThrow(/the K3s server/);
    const request = { stage: 'k3s-access', nodeId: 'hv-0', planId: '', vm: 'k3s-control' };
    expect(EXECUTOR_ACTIONS.hypervisor.operations(request, { nodeId: 'hv-0' })[0].operation).toBe(
      'hypervisor.cluster-access',
    );
  });
});
