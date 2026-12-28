// The declared topology of the LXD hypervisors, and the commands of the LXD provider. The shell harness stands in for
// every command: no test here starts a VM.

import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import tls from 'node:tls';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import Underpost from '../../../packages/underpost-cli/src/index.js';
import {
  vmHostProblem,
  vmRecordCommandsOf,
} from '../../../packages/underpost-cli/src/server/provisioning/maas-inventory.js';
import {
  cidrsOverlap,
  hostAddressOf,
} from '../../../packages/underpost-cli/src/server/provisioning/management-address.js';
import {
  HYPERVISOR_DEFAULTS,
  VM_PROJECT,
} from '../../../packages/underpost-cli/src/server/hypervisor/hypervisor-profile.js';
import {
  capacityProblems,
  declareHypervisor,
  inventoryDifference,
  sameTopology,
  topologyProblems,
  topologySpecOf,
} from '../../../packages/underpost-cli/src/server/hypervisor/topology.js';
import {
  bridgeSettingsOf,
  ensureDaemon,
  ensureReader,
  ensureMachine,
  ensureStorage,
  guestK3s,
  hostState,
  issueToken,
  networkLink,
  storedImageBytes,
  removeMachine,
  removeVolume,
  vmNetworkFilesOf,
} from '../../../packages/underpost-cli/src/server/hypervisor/lxd-provider.js';
import { shellHarness } from '../../support/shell-harness.js';

const EMPTY = { clusters: {}, hypervisors: {}, machines: {} };
const CLUSTER = 'lab-k3s';
const hypervisor = (nodeName) => ({ nodeName, role: 'hypervisor', capabilities: ['lxd-vm-host'] });
const FIRST = declareHypervisor({ conf: EMPTY, nodeId: 'hv-0', clusterId: CLUSTER, roles: ['server', 'agent'] });
const BOTH = declareHypervisor({ conf: FIRST, nodeId: 'hv-1', clusterId: CLUSTER });
const problemsOf = (conf, change = {}) =>
  topologyProblems({
    conf,
    nodes: [hypervisor('hv-0'), hypervisor('hv-1')],
    managementSubnet: '192.0.2.0/24',
    ...change,
  }).join('\n');
const changed = (conf, change) => {
  const next = structuredClone(conf);
  change(next);
  return next;
};
const specOf = (conf, nodeId = 'hv-0') =>
  topologySpecOf({
    conf,
    nodeId,
    managementHostOf: (id) => ({ 'hv-0': '192.0.2.20', 'hv-1': '192.0.2.21' })[id],
    hub: {
      hubHost: '203.0.113.10',
      publicKey: 'hub-key',
      listenPort: 51820,
      peers: Object.keys(conf.machines).map((id, index) => ({ id, address: `10.0.0.${index + 8}/32` })),
    },
  });

let harness;
afterEach(() => {
  harness?.restore();
  harness = null;
  vi.restoreAllMocks();
});

describe('the declaration of a hypervisor', () => {
  it('takes one server VM from the profile for an empty document, and one agent for each other host', () => {
    const { cluster, clusterId, machines } = HYPERVISOR_DEFAULTS;
    const { name, ...size } = machines.server;
    const control = declareHypervisor({ conf: EMPTY, nodeId: 'hv-0' });
    expect(control).toEqual({
      clusters: { [clusterId]: { ...cluster, apiEndpoint: '10.251.1.10:6443', fingerprint: '' } },
      hypervisors: { 'hv-0': { cluster: clusterId, vmSubnet: '10.251.1.0/24' } },
      machines: { [name]: { hypervisor: 'hv-0', role: 'server', address: '10.251.1.10', ...size } },
    });
    expect(problemsOf(control)).toBe('');
    expect(declareHypervisor({ conf: control, nodeId: 'hv-0' })).toEqual(control);
    const joined = declareHypervisor({ conf: control, nodeId: 'hv-1' });
    expect(joined.machines['k3s-worker']).toMatchObject({ hypervisor: 'hv-1', role: 'agent', address: '10.251.2.10' });
    expect(problemsOf(joined)).toBe('');
  });

  it('adds an agent beside the server and on another host of the same cluster', () => {
    const control = declareHypervisor({ conf: EMPTY, nodeId: 'hv-0', clusterId: CLUSTER });
    expect(declareHypervisor({ conf: control, nodeId: 'hv-0', roles: ['agent'] })).toEqual(FIRST);
    expect(FIRST.machines['k3s-worker']).toMatchObject({ hypervisor: 'hv-0', role: 'agent', address: '10.251.1.11' });
    expect(BOTH.hypervisors['hv-1']).toEqual({ cluster: CLUSTER, vmSubnet: '10.251.2.0/24' });
    expect(BOTH.machines['k3s-worker-2']).toMatchObject({ hypervisor: 'hv-1', role: 'agent', address: '10.251.2.10' });
    expect(problemsOf(FIRST)).toBe('');
    expect(problemsOf(BOTH)).toBe('');
  });

  it('changes nothing the second time, and adds only the VMs that are missing', () => {
    const roles = ['server', 'agent'];
    expect(declareHypervisor({ conf: FIRST, nodeId: 'hv-0', clusterId: CLUSTER, roles })).toEqual(FIRST);
    const more = declareHypervisor({
      conf: FIRST,
      nodeId: 'hv-0',
      clusterId: CLUSTER,
      roles: ['agent', 'agent'],
      resources: { 'k3s-worker-3': { cpus: 4, memoryMiB: 8192, diskGiB: 80 } },
      taken: ['k3s-worker-2'],
    });
    expect(Object.keys(more.machines)).toEqual(['k3s-control', 'k3s-worker', 'k3s-worker-3']);
    expect(more.machines['k3s-worker-3']).toMatchObject({ address: '10.251.1.12', memoryMiB: 8192 });
  });

  it('takes an agent out, and refuses the server and a VM of another host', () => {
    const without = (remove, nodeId = 'hv-0') => declareHypervisor({ conf: BOTH, nodeId, remove });
    expect(Object.keys(without(['k3s-worker', 'unknown']).machines)).toEqual(['k3s-control', 'k3s-worker-2']);
    const empty = without(['k3s-worker-2'], 'hv-1');
    expect(problemsOf(empty)).toBe('');
    // A declared host gets no VM that the operator did not ask for.
    expect(declareHypervisor({ conf: empty, nodeId: 'hv-1' })).toEqual(empty);
    expect(() => without(['k3s-control'])).toThrow(/names k3s-control, the server of lab-k3s/);
    expect(() => without(['k3s-worker-2'])).toThrow(/names k3s-worker-2, which is a VM of hv-1/);
  });

  it('refuses a second cluster on one host, an unknown role and the resources of a VM of another host', () => {
    const declare = (change) => () => declareHypervisor({ conf: BOTH, nodeId: 'hv-0', clusterId: CLUSTER, ...change });
    expect(declare({ clusterId: 'other' })).toThrow(/remove them before it takes other/);
    expect(declare({ roles: ['worker'] })).toThrow(/takes server and agent, not worker/);
    expect(declare({ resources: { 'k3s-worker-2': { cpus: 1 } } })).toThrow(/no VM of hv-0/);
  });
});

describe('the validation of a topology', () => {
  it('names both topologies of a host that is also in a kubeadm node group', () => {
    const problems = problemsOf(FIRST, { groups: { workers: ['hv-0'] } });
    expect(problems).toMatch(
      /hv-0 has two topologies: a hypervisor of conf.hypervisor.json and the kubeadm node group/,
    );
    expect(problemsOf(FIRST, { nodes: [{ nodeName: 'hv-0', role: 'worker', capabilities: ['lxd-vm-host'] }] })).toMatch(
      /hv-0 holds no lxd-vm-host capability/,
    );
  });

  it('needs one server for each cluster', () => {
    const second = changed(FIRST, ({ machines }) => (machines['k3s-worker'].role = 'server'));
    expect(problemsOf(second)).toMatch(/2 server VMs: it needs one/);
    expect(problemsOf(changed(FIRST, ({ machines }) => delete machines['k3s-control']))).toMatch(/0 server VMs/);
  });

  it('refuses networks that overlap, by their exact ranges', () => {
    expect(cidrsOverlap('10.251.0.0/16', '10.251.7.0/24')).toBe(true);
    expect(cidrsOverlap('10.42.0.0/16', '10.43.0.0/16')).toBe(false);
    expect(hostAddressOf('10.251.1.0/24', 10)).toBe('10.251.1.10');
    const pods = changed(FIRST, ({ clusters }) => (clusters[CLUSTER].podCidr = '10.251.0.0/16'));
    expect(problemsOf(pods)).toMatch(/the pods of lab-k3s 10.251.0.0\/16 and the VM network 10.251.0.0\/16 overlap/);
    const subnets = changed(BOTH, ({ hypervisors }) => (hypervisors['hv-1'].vmSubnet = '10.251.1.0/24'));
    expect(problemsOf(subnets)).toMatch(/the VM subnet of hv-0 .* and the VM subnet of hv-1 .* overlap/);
    expect(problemsOf(FIRST, { managementSubnet: '10.251.0.0/20' })).toMatch(/the management network .* overlap/);
  });

  it('refuses a release with no pin, another backend, a small VM, a shared address and the name of a node', () => {
    const cluster = (change) => problemsOf(changed(FIRST, ({ clusters }) => Object.assign(clusters[CLUSTER], change)));
    const worker = (change) =>
      problemsOf(changed(FIRST, ({ machines }) => Object.assign(machines['k3s-worker'], change)));
    expect(cluster({ k3sVersion: 'latest' })).toMatch(/no pinned K3s release/);
    expect(cluster({ flannelBackend: 'host-gw' })).toMatch(/flannelBackend is vxlan/);
    expect(worker({ memoryMiB: 512 })).toMatch(/memoryMiB is a whole number of 2048 or more/);
    expect(worker({ address: '10.251.1.10' })).toMatch(/two VMs have the address 10.251.1.10/);
    expect(worker({ address: '10.251.1.1' })).toMatch(/is no VM address of 10.251.1.0\/24/);
    expect(problemsOf(FIRST, { nodes: [hypervisor('hv-0'), hypervisor('k3s-worker')] })).toMatch(
      /VM k3s-worker: a node of the fleet has this name/,
    );
  });
});

describe('the specification of a topology plan', () => {
  it('holds the VMs of its host, the server of the cluster and a route to each other VM subnet', () => {
    const spec = specOf(BOTH, 'hv-1');
    expect(spec.machines.map(({ id, tunnelAddress }) => [id, tunnelAddress])).toEqual([['k3s-worker-2', '10.0.0.10']]);
    expect(spec.cluster.server).toEqual({ machine: 'k3s-control', hypervisor: 'hv-0', address: '10.251.1.10' });
    expect(spec.network).toMatchObject({
      traffic: 'routed',
      gateway: '10.251.2.1',
      routes: [{ nodeId: 'hv-0', subnet: '10.251.1.0/24', via: '192.0.2.20' }],
    });
    expect(spec.tunnel.endpoint).toBe('203.0.113.10:51820');
  });

  it('stays current for a new route and for the cluster that it made, and for nothing else', () => {
    const signed = { ...specOf(FIRST), image: { serial: '1' } };
    const fingerprint = '3f1c2c1e-0000-4000-8000-000000000001';
    const live = specOf(changed(BOTH, ({ clusters }) => (clusters[CLUSTER].fingerprint = fingerprint)));
    expect(sameTopology(signed, specOf(FIRST))).toBe(true);
    expect(sameTopology(signed, live, fingerprint)).toBe(true);
    expect(sameTopology(signed, live, fingerprint.replace(/1$/, '2'))).toBe(false);
    // An emptied fingerprint asks for a new cluster.
    expect(sameTopology(signed, specOf(FIRST), fingerprint)).toBe(false);
    const larger = changed(FIRST, ({ machines }) => (machines['k3s-worker'].memoryMiB = 4096));
    expect(sameTopology(signed, specOf(larger))).toBe(false);
  });

  it('refuses a host with too little memory, disk or processors, with both numbers', () => {
    const { machines } = specOf(FIRST);
    const state = { memoryMiB: 16000, cpus: 8, diskFreeGiB: 200, instances: [], others: [] };
    expect(capacityProblems({ machines, state })).toEqual([]);
    const small = capacityProblems({ machines, state: { ...state, memoryMiB: 7900, cpus: 1, diskFreeGiB: 90 } }).join();
    expect(small).toMatch(/need 8192 MiB of memory, and the host has 7900 MiB/);
    expect(small).toMatch(/need 100 GiB more disk, and 90 GiB are free/);
    expect(small).toMatch(/VM k3s-control needs 2 CPUs, and the host has 1/);
    const instances = [{ name: 'k3s-worker', diskUsedGiB: 20 }];
    expect(capacityProblems({ machines, state: { ...state, diskFreeGiB: 80, instances } })).toEqual([]);
    // The VMs of another LXD project use the memory of the same host.
    const others = [
      { project: 'maas', name: 'vm-a', status: 'Running', memoryMiB: 8192 },
      { project: 'maas', name: 'vm-b', status: 'Stopped', memoryMiB: 8192 },
    ];
    expect(capacityProblems({ machines, state: { ...state, others } }).join()).toMatch(
      /need 16384 MiB of memory, and the host has 16000 MiB: .*, or stop vm-a of maas$/,
    );
  });

  it('refuses a slow cable and a slow USB connection, and takes a speed that it cannot read', () => {
    const { machines } = specOf(FIRST);
    const state = { memoryMiB: 16000, cpus: 8, diskFreeGiB: 200, instances: [], others: [] };
    const problems = (link) => capacityProblems({ machines, state: { ...state, link: { name: 'eth0', ...link } } });
    expect(problems({ mbit: 1000, usbMbit: 5000 })).toEqual([]);
    expect(problems({ mbit: 0, usbMbit: 0 })).toEqual([]);
    expect(problems({ mbit: 10, usbMbit: 480 })).toEqual([expect.stringMatching(/link eth0 is 10 Mbit\/s.*cable/)]);
    expect(problems({ mbit: 1000, usbMbit: 12 })).toEqual([expect.stringMatching(/USB connection .* is 12 Mbit\/s/)]);
  });

  it('reads the default route, its gateway, and the speed of its cable and of its USB connection', () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-link-'));
    try {
      const usb = nodePath.join(root, 'usb', '1-2');
      const devices = nodePath.join(root, 'net');
      fs.mkdirSync(nodePath.join(usb, '1-2:1.0'), { recursive: true });
      fs.mkdirSync(nodePath.join(devices, 'eth0'), { recursive: true });
      fs.symlinkSync(nodePath.join(usb, '1-2:1.0'), nodePath.join(devices, 'eth0', 'device'));
      fs.writeFileSync(nodePath.join(usb, 'speed'), '12\n');
      fs.writeFileSync(nodePath.join(devices, 'eth0', 'speed'), '1000\n');
      const routes = nodePath.join(root, 'route');
      const row = (name, destination, gateway, mask) =>
        [name, destination, gateway, '0003', '0', '0', '100', mask, '0', '0', '0'].join('\t');
      fs.writeFileSync(
        routes,
        [
          'Iface\tDestination',
          row('wg0', '0000000A', '00000000', '00FFFFFF'),
          row('eth0', '00000000', '010200C0', '00000000'),
        ].join('\n'),
      );
      expect(networkLink({ routes, devices })).toEqual({ name: 'eth0', gateway: '192.0.2.1', mbit: 1000, usbMbit: 12 });
      // An interface that is down has the speed -1.
      fs.writeFileSync(nodePath.join(devices, 'eth0', 'speed'), '-1\n');
      fs.rmSync(nodePath.join(usb, 'speed'));
      expect(networkLink({ routes, devices })).toMatchObject({ mbit: 0, usbMbit: 0 });
      fs.writeFileSync(routes, 'Iface\tDestination\n');
      expect(networkLink({ routes, devices })).toEqual({ name: '', gateway: '', mbit: 0, usbMbit: 0 });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports the VMs that differ, and orders no change', () => {
    const { machines } = specOf(FIRST);
    const instances = [
      { name: 'k3s-control', status: 'Stopped', cpus: 2, memoryMiB: 4096, diskGiB: 30 },
      { name: 'old-vm', status: 'Running' },
    ];
    expect(inventoryDifference({ machines, instances })).toEqual({
      missing: ['k3s-worker'],
      undeclared: ['old-vm'],
      stopped: ['k3s-control'],
      changed: ['k3s-control: memoryMiB is 4096, and the plan has 3072'],
    });
  });
});

describe('the LXD provider', () => {
  const machine = specOf(FIRST).machines[0];
  const image = { alias: 'rockylinux/9', serial: '1', fingerprint: 'a'.repeat(64) };
  const instance = (change = {}) =>
    JSON.stringify([
      {
        name: 'k3s-control',
        type: 'virtual-machine',
        status: 'Running',
        config: { 'user.underpost.hypervisor': 'hv-0', 'volatile.uuid': 'u-1', 'volatile.base_image': 'a'.repeat(64) },
        ...change,
      },
    ]);
  const create = () => ensureMachine({ machine, image, owner: 'hv-0' });
  const LXC = `lxc --project ${VM_PROJECT}`;
  const changes = () => harness.calls.filter((call) => / (init|start|copy|delete|stop|create|move) /.test(call));

  it('makes a VM from the pinned digest with its owner and its resources, then starts it', async () => {
    harness = shellHarness([{ match: / (image )?list/, stdout: '[]' }]);
    harness.route({
      match: (call) => call.startsWith(`${LXC} list`) && harness.ran(`${LXC} start`),
      stdout: instance(),
    });
    expect(await create()).toEqual({ id: 'k3s-control', uuid: 'u-1', image: 'a'.repeat(64), created: true });
    expect(changes()).toEqual([
      `${LXC} image copy images:${'a'.repeat(64)} local: --vm`,
      `${LXC} init ${'a'.repeat(64)} k3s-control --vm --profile admin-profile -c limits.cpu=2 -c limits.memory=3072MiB ` +
        '-c user.underpost.hypervisor=hv-0 -d root,size=30GiB',
      `${LXC} start k3s-control`,
    ]);
  });

  it('keeps a VM that exists, starts it when it is stopped, and refuses one that no plan made', async () => {
    harness = shellHarness([{ match: / list /, stdout: instance() }]);
    expect(await create()).toMatchObject({ created: false });
    expect(changes()).toEqual([]);
    harness.route({ match: / list /, stdout: instance({ status: 'Stopped' }) });
    await create();
    expect(changes()).toEqual([`${LXC} start k3s-control`]);
    harness.route({ match: / list /, stdout: instance({ config: {} }) });
    await expect(create()).rejects.toThrow(/a VM k3s-control exists that no topology plan of hv-0 made/);
  });

  it('says how to continue when the image server dropped the pinned image', async () => {
    harness = shellHarness([
      { match: / (image )?list/, stdout: '[]' },
      { match: / image copy /, code: 1, stderr: 'Error: Could not find the requested image for fingerprint "aa"' },
    ]);
    await expect(create()).rejects.toThrow(
      /not available: Error: Could not find.*make a new plan with --topology-plan/,
    );
    harness.route({
      match: / image copy /,
      code: 1,
      stderr: 'Cannot connect to: images.example:443 (dial tcp: lookup images.example: i/o timeout)',
    });
    await expect(create()).rejects.toThrow(/download of the image .* stopped: .*i\/o timeout.*link and the DNS/);
    expect(harness.ran(`${LXC} init`)).toBe(false);
  });

  it('reads what arrived of an image from the store of LXD', () => {
    const store = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-images-'));
    try {
      expect(storedImageBytes(image.fingerprint, nodePath.join(store, 'absent'))).toBe(0);
      fs.writeFileSync(nodePath.join(store, image.fingerprint), 'meta');
      fs.writeFileSync(nodePath.join(store, `${image.fingerprint}.rootfs`), 'root disk');
      fs.writeFileSync(nodePath.join(store, 'b'.repeat(64)), 'another image');
      expect(storedImageBytes(image.fingerprint, store)).toBe(13);
    } finally {
      fs.rmSync(store, { recursive: true });
    }
  });

  it('limits the downloads and keeps the host awake before it installs LXD', async () => {
    harness = shellHarness([{ match: / project list /, stdout: `[{"name":"${VM_PROJECT}"}]` }]);
    await ensureDaemon({ network: specOf(FIRST).network });
    const at = (text) => harness.calls.findIndex((call) => call.includes(text));
    expect(at('systemctl mask sleep.target suspend.target')).toBe(0);
    expect(at('enable --now')).toBeGreaterThan(0);
    expect(at('dnf -y install')).toBeGreaterThan(at('underpost-vm-network.service'));
    expect(at('snap install lxd')).toBeGreaterThan(at('dnf -y install'));
  });

  it('gives MAAS an identity that reads all and changes nothing, one time', async () => {
    const certificate = tls.rootCertificates[0];
    const id = new X509Certificate(certificate).fingerprint256.replaceAll(':', '').toLowerCase();
    const permissions = [{ entity_type: 'server', url: '/1.0', entitlement: 'viewer' }];
    const access = () => ensureReader({ reader: 'maas', certificate, source: '192.0.2.2', address: '192.0.2.20' });
    const holds = (groups, identities) => {
      harness.calls.length = 0;
      harness.route({ match: /request GET .*groups/, stdout: JSON.stringify(groups) });
      harness.route({ match: /request GET .*identities/, stdout: JSON.stringify(identities) });
    };
    /** Each change of LXD: its method and path, and its body. */
    const changesOf = () =>
      harness.calls
        .map((call) => / query --request (POST|PUT|DELETE) (?:--data (.*) )?(\S+)$/.exec(call))
        .filter(Boolean)
        .map(([, method, data, path]) => [`${method} ${path}`, ...(data ? [JSON.parse(data)] : [])]);
    harness = shellHarness([
      { match: '--query-rich-rule', code: 1 },
      { match: /--project .* query /, code: 1, stderr: 'Error: --project cannot be used with the query command' },
      { match: /request GET \/1\.0$/, stdout: '{"environment":{"certificate":"LXD"}}' },
    ]);
    const group = { description: 'MAAS reads this host', permissions };
    const identity = { name: 'maas', certificate, groups: ['maas'] };

    // A certificate with the rights of a project, from another setup of the same VM host.
    holds([], [{ id, name: 'maas', type: 'Client certificate (restricted)', groups: null }]);
    expect(await access()).toEqual({ project: VM_PROJECT, endpoint: '192.0.2.20:8443', authority: 'LXD' });
    expect(changesOf()).toEqual([
      ['POST /1.0/auth/groups', { name: 'maas', ...group }],
      [`DELETE /1.0/certificates/${id}`],
      ['POST /1.0/auth/identities/tls', identity],
    ]);
    expect(harness.ran('config set core.https_address=192.0.2.20:8443')).toBe(true);
    const rule = harness.calls.find((call) => call.includes('--add-rich-rule'));
    expect(rule).toContain('source address="192.0.2.2" port port="8443"');
    expect(rule).not.toContain('--zone');

    // A group with another right, and the certificate of a VM host that MAAS made again.
    const old = { id: 'c0ffee', name: 'maas', type: 'Client certificate', groups: ['maas'] };
    const other = { id: 'beef', name: 'operator', type: 'Client certificate', groups: ['admins'] };
    holds([{ name: 'maas', permissions: [{ ...permissions[0], entitlement: 'admin' }] }], [old, other]);
    await access();
    expect(changesOf()).toEqual([
      ['PUT /1.0/auth/groups/maas', group],
      ['DELETE /1.0/auth/identities/tls/c0ffee'],
      ['POST /1.0/auth/identities/tls', identity],
    ]);

    holds([{ name: 'maas', permissions }], [{ ...old, id }, other]);
    await access();
    expect(changesOf()).toEqual([]);
  });

  it('gives Prometheus the metrics of the VM project only, on a project that its group can view', async () => {
    const certificate = tls.rootCertificates[0];
    const access = () =>
      ensureReader({ reader: 'prometheus', certificate, source: '192.0.2.5', address: '192.0.2.20' });
    harness = shellHarness([
      { match: '--query-rich-rule', code: 1 },
      { match: /request GET \/1\.0$/, stdout: '{"environment":{"certificate":"LXD"}}' },
    ]);
    await access();
    const group = harness.calls.find((call) => / POST .*\/1\.0\/auth\/groups$/.test(call));
    const { permissions } = JSON.parse(/--data (.*) \S+$/.exec(group)[1]);
    const url = `/1.0/projects/${VM_PROJECT}`;
    expect(permissions).toEqual([
      { entity_type: 'project', url, entitlement: 'can_view' },
      { entity_type: 'project', url, entitlement: 'can_view_metrics' },
    ]);
    expect(harness.ran('source address="192.0.2.5" port port="8443"')).toBe(true);

    // LXD returns the rights in any order: the group does not change again.
    const held = [{ name: 'prometheus', permissions: permissions.toReversed() }];
    harness.route({ match: /request GET .*groups/, stdout: JSON.stringify(held) });
    harness.calls.length = 0;
    await access();
    expect(harness.calls.filter((call) => / (POST|PUT) .*\/1\.0\/auth\/groups/.test(call))).toEqual([]);
  });

  it('keeps a storage pool that exists, and drops the images of earlier plans', async () => {
    const images = JSON.stringify([{ fingerprint: image.fingerprint }, { fingerprint: 'old' }]);
    harness = shellHarness([
      { match: / storage list /, stdout: '[{"name":"local","driver":"zfs"}]' },
      { match: / image list /, stdout: images },
    ]);
    expect(await ensureStorage({ image })).toEqual({
      pool: 'local',
      driver: 'zfs',
      created: false,
      droppedImages: ['old'],
    });
    expect(changes()).toEqual([`${LXC} image delete old`]);
    harness.route({ match: / (storage|image) list /, stdout: '[]' });
    expect(await ensureStorage({ image })).toMatchObject({ driver: 'dir', created: true, droppedImages: [] });
    expect(changes().at(-1)).toBe('lxc --project default storage create local dir');
  });

  it('reads all LXD projects, and names the VMs and the leftover volumes of its own one', async () => {
    const [own] = JSON.parse(instance());
    const lists = {
      list: [
        { ...own, project: VM_PROJECT },
        { ...own, project: 'maas', name: 'vm-a', expanded_config: { 'limits.memory': '4GiB' } },
      ],
      'project list': [{ name: 'default' }, { name: VM_PROJECT }],
      'image list': [{ fingerprint: 'held' }],
      'storage list': [{ name: 'local', driver: 'dir' }],
      'storage volume list': [
        { type: 'custom', name: 'left', used_by: [] },
        { type: 'custom', name: 'used', used_by: ['/1.0/instances/k3s-control'] },
        { type: 'virtual-machine', name: 'k3s-control', used_by: [] },
      ],
    };
    harness = shellHarness([
      { match: /^snap list/, stdout: 'Name Version\nlxd 5.21 1\n' },
      { match: / storage volume list /, stdout: JSON.stringify(lists['storage volume list']) },
      { match: / storage list /, stdout: JSON.stringify(lists['storage list']) },
      { match: / image list /, stdout: JSON.stringify(lists['image list']) },
      { match: / project list /, stdout: JSON.stringify(lists['project list']) },
      { match: /^lxc list --all-projects/, stdout: JSON.stringify(lists.list) },
    ]);
    const { instances, images, volumes, others } = await hostState();
    expect(images).toEqual(['held']);
    expect(instances.map(({ name }) => name)).toEqual(['k3s-control']);
    expect(volumes).toEqual(['left']);
    expect(others).toEqual([{ project: 'maas', name: 'vm-a', status: 'Running', memoryMiB: 4096 }]);
    // Before the first run the host has no project of the topology.
    harness.route({ match: / project list /, stdout: '[{"name":"default"}]' });
    expect((await hostState()).volumes).toEqual([]);
    expect(changes()).toEqual([]);
  });

  it('deletes only what is in its own project: a VM that a plan of the host made, and a volume that no VM uses', async () => {
    harness = shellHarness([
      { match: / storage volume list /, stdout: '[{"type":"custom","name":"used","used_by":["/1.0/instances/x"]}]' },
      { match: /^lxc --project underpost-k3s list /, stdout: instance() },
    ]);
    expect(await removeMachine({ vm: 'gone', owner: 'hv-0' })).toEqual({ id: 'gone', removed: false });
    await expect(removeMachine({ vm: 'k3s-control', owner: 'hv-1' })).rejects.toThrow(/no topology plan of hv-1 made/);
    expect(await removeVolume('used')).toEqual({ volume: 'used', removed: false });
    expect(changes()).toEqual([]);
    expect(await removeMachine({ vm: 'k3s-control', owner: 'hv-0' })).toEqual({ id: 'k3s-control', removed: true });
    expect(changes()).toEqual([`${LXC} delete k3s-control --force`]);
  });

  it('gives a join token on the standard input only, and hides the script in an error', async () => {
    harness = shellHarness([
      { match: / k3s-node-setup\.sh token /, stdout: 'made\nK10ca::abcdef.secret\n' },
      { match: / k3s-node-setup\.sh agent /, code: 1, stderr: 'ERROR: the server does not answer' },
    ]);
    const input = await issueToken({ server: 'k3s-control', agent: 'k3s-worker' });
    expect(input).toBe('K10ca::abcdef.secret');
    let error;
    await guestK3s({ vm: 'k3s-worker', args: ['agent', '--server=https://10.251.1.10:6443'], input }).catch(
      (caught) => (error = caught),
    );
    expect(error.message).toBe('[lxd] k3s-node-setup.sh agent failed in k3s-worker: ERROR: the server does not answer');
    expect(harness.inputs[1]).toBe(input);
    expect(harness.calls.join()).not.toContain('abcdef.secret');
  });

  it('routes the VM subnets, and translates only what leaves the VM network', () => {
    const { network } = specOf(BOTH);
    const { rules, unit } = vmNetworkFilesOf(network);
    expect(rules).toContain('ip saddr 10.251.1.0/24 ip daddr != 10.251.0.0/16 masquerade');
    const limit = HYPERVISOR_DEFAULTS.network.downloadLimitMbit * 125000;
    expect(rules).toContain(`meta l4proto tcp limit rate over ${limit} bytes/second burst ${limit} bytes drop`);
    expect(rules.indexOf('192.168.0.0/16 } accept')).toBeLessThan(rules.indexOf('limit rate'));
    expect(unit).toContain('ExecStart=/usr/sbin/ip route replace 10.251.2.0/24 via 192.0.2.21\n');
    expect(unit).toContain('ExecStop=-/usr/sbin/ip route del 10.251.2.0/24 via 192.0.2.21\n');
    expect(vmNetworkFilesOf(specOf(FIRST).network).unit).not.toContain('ip route');
    expect(bridgeSettingsOf({ gateway: '10.251.1.1/24', nat: false })).toMatchObject({
      'ipv4.address': '10.251.1.1/24',
      'ipv4.nat': 'false',
      'ipv4.dhcp': 'false',
    });
  });
});

describe('the MAAS VM host of a hypervisor', () => {
  const VM = { name: 'k3s-control', macAddress: '00:16:3e:00:53:10' };
  const recordOf = (change = {}) => ({
    system_id: 'vm0001',
    hostname: VM.name,
    status_name: 'Deployed',
    boot_interface: { id: 41, mac_address: VM.macAddress },
    pod: { id: 3 },
    ...change,
  });
  const answers = (project) => ({
    'vm-hosts read': [
      { id: 1, name: 'other', type: 'virsh' },
      { id: 2, name: 'hv-1', type: 'lxd' },
      { id: 3, name: 'hv-0', type: 'lxd' },
    ],
    'vm-host parameters 2': { power_address: '192.0.2.21', project: VM_PROJECT },
    'vm-host parameters 3': { power_address: 'https://192.0.2.20:8443', project, key: 'PRIVATE', certificate: 'PEM' },
    'machines read': [recordOf(), { system_id: 'node01', hostname: 'node-a', status_name: 'Deployed', pod: null }],
  });
  /** A MAAS that answers from a table, and the changes that it gets. */
  const maasOf = (table) => {
    const ran = [];
    vi.spyOn(Underpost.baremetal, 'maasCliExec').mockImplementation((command) => {
      if (!/ read$| parameters /.test(command)) ran.push(command);
      if (command.startsWith('vm-hosts create')) table['vm-hosts read'].push({ id: 3, name: 'hv-0', type: 'lxd' });
      if (command.startsWith('vm-host update')) table['vm-host parameters 3'].project = command.split('project=')[1];
      return table[command] ?? null;
    });
    return ran;
  };
  const shown = { id: 3, name: 'hv-0', project: VM_PROJECT, machines: [{ name: VM.name, status: 'Deployed' }] };

  it('is found by the address of its LXD API with its VMs, without the key of MAAS, and refreshed on request only', () => {
    const ran = maasOf(answers(VM_PROJECT));
    const read = (params) => Underpost.baremetal.vmHostState({ address: '192.0.2.20', ...params }).vmHost;
    expect(read()).toEqual(shown);
    expect(read({ refresh: true, address: '192.0.2.99' })).toBeNull();
    expect(ran).toEqual([]);
    expect(read({ refresh: true })).toEqual(shown);
    expect(ran).toEqual(['vm-host refresh 3']);
  });

  it('gets the record of each VM before the project of the VMs, one time, and gives its certificate only', () => {
    const facts = vi.spyOn(Underpost.baremetal, 'hostNetworkFacts');
    facts.mockReturnValue({ addresses: [{ address: '10.0.0.4' }, { address: '192.0.2.2' }] });
    // A VM has the architecture that the node document of its hypervisor names.
    const cwd = process.cwd();
    const deployment = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'vm-host-'));
    onTestFinished(() => {
      process.chdir(cwd);
      fs.rmSync(deployment, { recursive: true, force: true });
    });
    const document = nodePath.join(deployment, 'engine-private/deploy/nodes/hv-0.json');
    const declare = (fields) =>
      fs.writeFileSync(
        document,
        JSON.stringify({ role: 'hypervisor', hubHost: '203.0.113.1', peerId: 'hv-0', ...fields }),
      );
    fs.mkdirSync(nodePath.dirname(document), { recursive: true });
    process.chdir(deployment);
    declare({ architecture: 'amd64' });
    const host = { name: 'hv-0', address: '192.0.2.20', subnet: '192.0.2.0/24', vms: [VM] };
    const register = () => Underpost.baremetal.registerVmHost(host);
    const create =
      `machines create architecture=amd64/generic mac_addresses=${VM.macAddress} hostname=k3s-control ` +
      'power_type=manual deployed=true';
    const [absent, tracked] = [answers(VM_PROJECT), answers('')];
    absent['vm-hosts read'].pop();
    absent['machines read'] = [];
    tracked['machines read'] = [];
    let ran = maasOf(absent);
    expect(register()).toEqual({ vmHost: { ...shown, machines: [] }, certificate: 'PEM', controller: '192.0.2.2' });
    expect(ran).toEqual([create, `vm-hosts create type=lxd name=hv-0 power_address=192.0.2.20 project=${VM_PROJECT}`]);
    ran = maasOf(tracked);
    register();
    expect(ran).toEqual([create, `vm-host update 3 project=${VM_PROJECT}`]);
    ran = maasOf(answers(VM_PROJECT));
    expect(register().vmHost).toEqual(shown);
    expect(ran).toEqual([]);
    declare({});
    expect(register).toThrow('hv-0.json names no architecture: give it "architecture" with amd64 or arm64');
    expect(ran).toEqual([]);
    facts.mockReturnValue({ addresses: [{ address: '10.0.0.4' }] });
    expect(register).toThrow(/this host has no address in 192.0.2.0\/24/);
  });

  it('keeps the record of a VM that was made again, and makes a new one for a VM that MAAS commissions', () => {
    const commandsOf = (change) =>
      vmRecordCommandsOf({ vms: [VM], machines: [recordOf(change)], architecture: 'amd64' });
    expect(commandsOf()).toEqual([]);
    expect(commandsOf({ boot_interface: { id: 41, mac_address: '00:16:3e:00:53:99' } })).toEqual([
      `interface update vm0001 41 mac_address=${VM.macAddress}`,
    ]);
    expect(commandsOf({ status_name: 'Failed commissioning' })).toEqual([
      'machine delete vm0001',
      expect.stringMatching(/^machines create .* hostname=k3s-control .*deployed=true$/),
    ]);
  });

  it('is a problem when it does not show a live VM as Deployed', () => {
    const problemOf = (vmHost) => vmHostProblem({ vmHost, vms: [VM.name] });
    expect(problemOf(shown)).toBe('');
    expect(vmHostProblem({ vmHost: null, vms: [] })).toBe('');
    for (const vmHost of [null, { ...shown, machines: [{ name: VM.name, status: 'Commissioning' }] }])
      expect(problemOf(vmHost)).toMatch(/does not show k3s-control as Deployed: --topology-reconcile --apply/);
  });
});

describe('the scripts of a VM', () => {
  const source = (name) =>
    fs.readFileSync(new URL(`../../../packages/underpost-cli/scripts/${name}`, import.meta.url), 'utf8');

  it('install a pinned K3s with no engine checkout, and take a token on the standard input', () => {
    const k3s = source('k3s-node-setup.sh');
    expect(k3s).not.toMatch(/npm |node bin|--token=/);
    expect(k3s).toContain('raw.githubusercontent.com/k3s-io/k3s/');
    expect(k3s).not.toContain('get.k3s.io');
  });

  it('write the log of the operating system setup to the standard error only', () => {
    const setup = source('lxd-vm-setup.sh');
    expect(setup.indexOf('exec >&2')).toBeLessThan(setup.indexOf('echo "---'));
    expect(setup).not.toContain('epel');
  });

  it('keep the WireGuard key in the VM', () => {
    const identity = source('lxd-vm-identity.sh');
    expect(identity).toContain('wg pubkey <"$KEY"');
    expect(identity).not.toMatch(/cat "\$KEY"/);
  });
});
