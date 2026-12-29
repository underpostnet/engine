// The declaration of a node on a signed policy, with real OpenSSH keys in a sandbox checkout: the preview writes nothing,
// one --apply writes each document and one policy revision, and a second one changes nothing.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs-extra';
import nodePath from 'node:path';

const state = vi.hoisted(() => ({
  root: '',
  node: { nodeName: 'ws-01', role: 'workstation' },
  owner: process.getuid(),
  uid: process.getuid() || Number(process.env.SUDO_UID) || 0,
  host: { container: [], init: 'systemd', workload: { token: '', podUid: '' } },
  world: null,
  authorityKey: '',
  requests: [],
}));

vi.mock('../../../../packages/underpost-cli/src/server/auth/auth-paths.js', async (importOriginal) =>
  (await import('../../../support/auth-sandbox.js')).sandboxAuthPaths(await importOriginal(), state),
);
vi.mock('../../../../packages/underpost-cli/src/cli/wireguard.js', async (importOriginal) => ({
  ...(await importOriginal()),
  readNodeIdentity: () => state.node,
}));

// A request to another node runs its stage in this process, with the checks of the sender and with the answer as JSON.
vi.mock('../../../../packages/underpost-cli/src/server/auth/request-client.js', async (importOriginal) => ({
  ...(await importOriginal()),
  sendRequest: async ({ action, args, body, stream, expect: check }) => {
    const { EXECUTOR_ACTIONS } = await import('../../../../packages/underpost-cli/src/server/auth/executor-actions.js');
    const { catalogDigest } = await import('../../../../packages/underpost-cli/src/server/auth/operation-registry.js');
    const { hostStage } = await import('../../../../packages/underpost-cli/src/cli/commissioning.js');
    check({ catalog: catalogDigest(), nodeId: args.nodeId });
    expect(EXECUTOR_ACTIONS[action].args(args)).toEqual([]);
    state.requests.push([args.stage, args.vm].filter(Boolean).join(' '));
    if (stream) stream('stderr', `log of ${args.stage}\n`);
    const answer = await hostStage({
      action,
      args,
      body: body ? [fs.readFileSync(body)] : [],
      authorityKey: state.authorityKey,
      self: args.nodeId,
    });
    return { ok: true, stdout: `output of a command\n${JSON.stringify(answer)}\n`, stderr: '' };
  },
}));
vi.mock('../../../../packages/underpost-cli/src/server/hypervisor/lxd-provider.js', async (importOriginal) => {
  const { fakeLxdProvider, fakeWorld } = await import('../../support/fake-lxd-provider.js');
  state.world = fakeWorld(['node-1']);
  return { ...(await importOriginal()), ...fakeLxdProvider(state.world, 'node-1') };
});
vi.mock('../../../../packages/underpost-cli/src/server/hypervisor/topology-plan.js', async (importOriginal) => ({
  ...(await importOriginal()),
  resolveImage: async ({ alias }) => {
    state.catalogReads = (state.catalogReads ?? 0) + 1;
    return { alias, serial: '20261225_0803', fingerprint: 'a'.repeat(64) };
  },
}));

const { machineOfReport } = await import('../../support/maas-hardware.js');
const { WORKSTATION, createAuthSandbox, hostProcess } = await import('../../../support/auth-sandbox.js');
const { readAuthPolicy } = await import('../../../../packages/underpost-cli/src/server/auth/auth-store.js');
const { authPaths } = await import('../../../../packages/underpost-cli/src/server/auth/auth-paths.js');
const { configure, resolvedPlanOf, targetStorage } =
  await import('../../../../packages/underpost-cli/src/cli/provisioning.js');
const { readNodeConfigs } = await import('../../../../packages/underpost-cli/src/cli/wireguard.js');
const { reconcileTopology } = await import('../../../../packages/underpost-cli/src/cli/hypervisor.js');
const { eepromConfig } = await import('../../../../packages/underpost-cli/src/cli/commissioning.js');
const { default: Underpost } = await import('../../../../packages/underpost-cli/src/index.js');

const NODE = 'pi-1';
const DEPLOY = 'engine-private/deploy';
const CERTIFICATE = '-----BEGIN CERTIFICATE-----\nQUJD\n-----END CERTIFICATE-----\n';
const DECLARATION = {
  workflow: 'rocky9-arm64-chroot-nfs-pftf-rpi4-uefi',
  model: 'Raspberry Pi 4 Model B',
  bootService: 'ws-01',
  tftpAddress: '192.0.2.10',
  nfsTarget: 'worker-01',
  nfsPrimaryDiskMount: true,
  networkMode: 'static',
  managementIp: '192.0.2.60',
  provisioningMac: '00:00:5e:00:53:60',
};

const DEVICE = '/dev/disk/by-id/ata-Fixture_1-part3';
/** A machine that installs its internal disk. */
const INSTALL = {
  workflow: 'rocky9-amd64-iso-ram',
  diskAction: 'wipe-and-install',
  peerId: 'lab-node-1',
  provisioningMac: '00:00:5E:00:53:70',
};

const EXPLICIT = {
  nfsPrimaryDiskMount: undefined,
  nfsDevice: DEVICE,
  nfsSerial: 'FIXTURE1',
  nfsMountPoint: '/srv/nfs-root',
};

/** The disks of the target: its system is on the third partition of its one disk. */
const INVENTORY = {
  devices: [
    { path: '/dev/sda', byId: ['/dev/disk/by-id/ata-Fixture_1'], mountPoints: [], parts: ['/dev/sda3'] },
    { path: '/dev/sda3', byId: [DEVICE], uuid: 'u3', fsType: 'xfs', mountPoints: ['/'], parts: [], sizeBytes: 5e11 },
  ].map((device) => ({ ...device, serial: 'FIXTURE1', readOnly: false })),
  fstab: [{ source: 'UUID=u3', mountPoint: '/' }],
};

describe.skipIf(!state.uid)('the declaration of a node', () => {
  const cwd = process.cwd();
  let engine;
  let keys;
  let restore;

  let reads;
  const declare = (nodeId, options) => configure(nodeId, options, reads);
  const document = (name) => fs.readJsonSync(nodePath.join(engine, DEPLOY, name));
  const policy = () => readAuthPolicy({ paths: authPaths() }).policy;
  /** Every file of the deployment, with its content. */
  const files = () =>
    Object.fromEntries(
      fs
        .readdirSync(nodePath.join(engine, DEPLOY), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => nodePath.join(entry.parentPath, entry.name))
        .map((file) => [file, fs.readFileSync(file, 'utf8')]),
    );

  beforeEach(() => {
    state.host = hostProcess();
    state.node = WORKSTATION;
    ({ engine, keys, restore } = createAuthSandbox({ state, keyNames: ['master', 'fleet', 'operator', 'dispatcher'] }));
    process.chdir(engine);
    reads = { inventoryOf: vi.fn(async () => INVENTORY), addressOf: vi.fn(async () => '192.0.2.50') };
    vi.spyOn(process, 'getuid').mockReturnValue(0);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fs.outputJsonSync(`${DEPLOY}/nodes/ws-01.json`, {
      role: 'workstation',
      hubHost: '203.0.113.10',
      peerId: 'ws-01',
      capabilities: ['baremetal-provisioning'],
    });
    fs.outputJsonSync(`${DEPLOY}/conf.wireguard.json`, {
      '203.0.113.10': {
        peers: [
          { id: 'worker-01', address: '10.13.0.2', managementHost: '192.0.2.30', publicKey: 'worker-key' },
          { id: 'ws-01', address: '10.13.0.3', publicKey: 'workstation-key' },
        ],
      },
    });
    fs.outputJsonSync(`${DEPLOY}/conf.baremetal.json`, {
      profiles: ['rocky9-amd64-iso-ram'],
      maas: { controller: 'ws-01', bootstrapHttpServerPort: 8888 },
      network: {
        subnet: '192.0.2.0/24',
        gateway: '192.0.2.1',
        dnsServers: ['192.0.2.1'],
        reservations: { start: '192.0.2.50', end: '192.0.2.99' },
        dhcpAuthority: 'external',
        egress: 'lan-gateway',
        isolation: 'shared-lan',
      },
    });
    fs.outputJsonSync(`${DEPLOY}/conf.cluster.json`, {
      environments: {
        production: {
          profile: 'legacy',
          cluster: { fingerprint: '3f1c2c1e-0000-4000-8000-000000000001' },
          nodes: { groups: { control: ['ws-01'], workers: ['worker-01'] } },
        },
      },
    });
    Underpost.auth.bootstrap({
      masterNode: 'ws-01',
      masterKey: keys.master.file,
      confirmFingerprint: keys.master.fingerprint,
    });
    const add = (id, user, key, options) =>
      Underpost.auth.usersAdd(id, { node: 'worker-01', user, sshKey: keys[key].pub, ...options });
    add('service:fleet-sync', 'root', 'fleet', { executorActions: 'cli' });
    add('user:operator', 'underpost-operator', 'operator', { privilege: 'break-glass' });
    add('service:event-dispatcher', 'underpost-event', 'dispatcher', { privilege: 'executor', executorActions: 'cli' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.chdir(cwd);
    restore();
  });

  it('shows every change and writes nothing, then writes all of them one time', async () => {
    const before = files();
    const shown = await declare(NODE, DECLARATION);
    expect(files()).toEqual(before);
    expect(shown.applied).toBe(false);
    expect(shown.changes.map(({ document: name }) => name)).toEqual([
      './engine-private/deploy/conf.baremetal.json',
      `peer ${NODE}`,
      `node ${NODE}`,
      'capabilities of worker-01',
      'cluster group workers',
    ]);
    expect(shown.warnings.join()).toMatch(/TFTP server is the workstation ws-01 \(192\.0\.2\.10\)/);

    const { revision } = policy();
    expect((await declare(NODE, { ...DECLARATION, apply: true })).applied).toBe(true);
    expect(policy().revision).toBe(revision + 1);
    expect(document('conf.baremetal.json')).toMatchObject({
      maas: { bootService: 'ws-01', tftpAddress: '192.0.2.10' },
      nfsTargets: {
        'worker-01': {
          '/srv/nfs-root': {
            device: DEVICE,
            serial: 'FIXTURE1',
            primaryDisk: true,
            exportRoot: '/srv/nfs-root/exports',
          },
        },
      },
    });
    expect(document(`nodes/${NODE}.json`)).toMatchObject({
      role: 'worker',
      architecture: 'arm64',
      lifecycle: 'commissioning',
      peerId: NODE,
      provisioning: { boot: { networkMode: 'static' }, network: { managementAddress: '192.0.2.60' } },
    });
    expect(document(`nodes/${NODE}.json`).provisioning).not.toHaveProperty('disk');
    expect(document('nodes/worker-01.json').capabilities).toEqual(['nfs-root-storage']);
    expect(document('conf.cluster.json').environments.production.nodes.groups.workers).toEqual(['worker-01', NODE]);
    const accounts = policy().principals.flatMap(({ id, accounts: held = [] }) =>
      held.filter(({ nodeId }) => nodeId === NODE).map(({ unixUsername }) => `${id} ${unixUsername}`),
    );
    expect(accounts.sort()).toEqual([
      'service:event-dispatcher underpost-event',
      'service:fleet-sync root',
      'user:operator underpost-operator',
    ]);

    const after = files();
    const again = await declare(NODE, { ...DECLARATION, apply: true });
    expect(again).toMatchObject({ changes: [], grants: [] });
    expect(files()).toEqual(after);
    expect(reads.addressOf).not.toHaveBeenCalled();
  });

  it('takes a pool address with no --management-ip, and writes the values of the node to its file', async () => {
    const valuesFile = nodePath.join(state.root, 'rpi4.env');
    fs.writeFileSync(valuesFile, "BR=release/one\nDEVICE='old'\n");
    const options = { ...DECLARATION, managementIp: undefined, valuesFile };
    await declare(NODE, options);
    expect(fs.readFileSync(valuesFile, 'utf8')).toBe("BR=release/one\nDEVICE='old'\n");

    const text = [
      'BR=release/one',
      `NODE='${NODE}'`,
      "NODE_ADDRESS='192.0.2.50'",
      "MAC='00:00:5e:00:53:60'",
      "TARGET='worker-01'",
      `DEVICE='${DEVICE}'`,
      "SERIAL='FIXTURE1'",
      "NFS_MOUNT='/srv/nfs-root'",
      `NFS_NODE_DIRECTORY='/srv/nfs-root/exports/nodes/${NODE}'`,
      '',
    ].join('\n');
    for (let run = 0; run < 2; run += 1) {
      await declare(NODE, { ...options, apply: true });
      expect(fs.readFileSync(valuesFile, 'utf8')).toBe(text);
    }
    expect(document(`nodes/${NODE}.json`).provisioning.network.managementAddress).toBe('192.0.2.50');
    // The second run reads the address from the node document.
    expect(reads.addressOf).toHaveBeenCalledTimes(2);
    expect(reads.addressOf).toHaveBeenLastCalledWith(
      expect.objectContaining({ nodeId: NODE, macAddress: '00:00:5e:00:53:60' }),
    );
  });

  it('keeps two nodes of one target apart', async () => {
    const valuesFile = nodePath.join(state.root, 'rpi4.env');
    await declare(NODE, { ...DECLARATION, valuesFile, apply: true });
    const second = {
      ...DECLARATION,
      ...EXPLICIT,
      managementIp: '192.0.2.61',
      provisioningMac: '00:00:5e:00:53:61',
      apply: true,
    };
    const before = files();
    for (const [change, refusal] of [
      [
        { nfsPrimaryDiskMount: true, nfsDevice: '', nfsSerial: '', nfsMountPoint: '' },
        /stores the root of pi-1 at \/srv\/nfs-root: for/,
      ],
      [{ nfsMountPoint: '/srv/other' }, /\/srv\/nfs-root and \/srv\/other name one device/],
      [{ nfsSerial: 'OTHER' }, /stores the root of pi-1 on .* or another --nfs-mount-point/],
      [{ valuesFile }, /holds the values of pi-1: give pi-2 its own file/],
      [{ managementIp: '192.0.2.60' }, /192\.0\.2\.60/],
      [{ provisioningMac: '00:00:5e:00:53:60' }, /00:00:5e:00:53:60/],
    ])
      await expect(declare('pi-2', { ...second, ...change }), `${refusal}`).rejects.toThrow(refusal);
    expect(files()).toEqual(before);

    const { values } = await declare('pi-2', { ...second, valuesFile: nodePath.join(state.root, 'rpi4-2.env') });
    expect(values.NFS_NODE_DIRECTORY).toBe('/srv/nfs-root/exports/nodes/pi-2');
    expect(document('conf.baremetal.json').nfsTargets['worker-01']['/srv/nfs-root'].primaryDisk).toBe(true);
    expect(fs.readFileSync(valuesFile, 'utf8')).toContain("NODE='pi-1'");
    expect(reads.inventoryOf).toHaveBeenCalledTimes(1);
  });

  it('puts a second node on a disk of its own, and keeps the storage of a node in service', async () => {
    await declare(NODE, { ...DECLARATION, apply: true });
    const second = {
      ...DECLARATION,
      nfsPrimaryDiskMount: undefined,
      nfsDevice: '/dev/disk/by-id/ata-Fixture_2',
      nfsSerial: 'FIXTURE2',
      nfsMountPoint: '/srv/nfs-root-2',
      managementIp: '192.0.2.61',
      provisioningMac: '00:00:5e:00:53:61',
      apply: true,
    };
    const { values } = await declare('pi-2', second);
    expect(values).toMatchObject({
      NFS_MOUNT: '/srv/nfs-root-2',
      NFS_NODE_DIRECTORY: '/srv/nfs-root-2/exports/nodes/pi-2',
    });
    const storageOf = (nodeId) => document(`nodes/${nodeId}.json`).provisioning.rootfs.storage;
    expect(storageOf(NODE)).toEqual({ kind: 'nfs', targetNode: 'worker-01', mountPoint: '/srv/nfs-root' });
    expect(storageOf('pi-2')).toEqual({ kind: 'nfs', targetNode: 'worker-01', mountPoint: '/srv/nfs-root-2' });
    await expect(targetStorage('worker-01', { storagePrepare: true })).rejects.toThrow(
      /has the storages \/srv\/nfs-root, \/srv\/nfs-root-2: name one with --nfs-mount-point/,
    );

    const file = `${DEPLOY}/nodes/pi-2.json`;
    const { lifecycle, ...inService } = fs.readJsonSync(file);
    expect(lifecycle).toBe('commissioning');
    fs.writeJsonSync(file, inService);
    const before = files();
    await expect(declare('pi-2', { ...second, ...EXPLICIT })).rejects.toThrow(
      /in service with its state on worker-01 at \/srv\/nfs-root-2/,
    );
    expect(files()).toEqual(before);
  });

  it('repairs a node with no named storage, and keeps every other node readable until then', async () => {
    await declare(NODE, { ...DECLARATION, apply: true });
    const declared = document(`nodes/${NODE}.json`);
    const { mountPoint, ...unnamed } = declared.provisioning.rootfs.storage;
    expect(mountPoint).toBe('/srv/nfs-root');
    fs.writeJsonSync(`${DEPLOY}/nodes/${NODE}.json`, {
      ...declared,
      provisioning: { ...declared.provisioning, rootfs: { storage: unnamed } },
    });
    expect(readNodeConfigs().map(({ nodeName }) => nodeName)).toContain(NODE);
    expect(() => resolvedPlanOf(NODE)).toThrow(/names its storage in .*mountPoint: declare it with --configure/);
    await declare(NODE, { ...DECLARATION, apply: true });
    expect(document(`nodes/${NODE}.json`)).toEqual(declared);
  });

  it('declares two nodes at the same time, and loses none of them', async () => {
    const second = { ...DECLARATION, ...EXPLICIT, managementIp: '192.0.2.61', provisioningMac: '00:00:5e:00:53:61' };
    await Promise.all([declare(NODE, { ...DECLARATION, apply: true }), declare('pi-2', { ...second, apply: true })]);
    expect(document('conf.cluster.json').environments.production.nodes.groups.workers).toEqual([
      'worker-01',
      NODE,
      'pi-2',
    ]);
    expect(document('conf.wireguard.json')['203.0.113.10'].peers.map(({ id }) => id)).toEqual(
      expect.arrayContaining([NODE, 'pi-2']),
    );
    expect(new Set(document('conf.wireguard.json')['203.0.113.10'].peers.map(({ address }) => address)).size).toBe(4);
  });

  it.each([
    ['no address of the TFTP server', { tftpAddress: undefined }, /give conf\.baremetal\.maas\.tftpAddress/],
    ['DHCP with an external DHCP authority', { networkMode: 'dhcp' }, /dhcp needs dhcpAuthority maas/],
    [
      'no storage and no primary disk',
      { nfsPrimaryDiskMount: undefined },
      /give --nfs-device, --nfs-serial, --nfs-mount/,
    ],
    ['a node with no MAC', { provisioningMac: undefined }, /MAAS shows it in Machines → Discovered/],
    ['no workflow profile', { workflow: 'rocky9' }, /give --workflow rocky9-.* or rocky9-/],
    [
      'the hosts of an NFS root for a workflow that installs a disk',
      { workflow: 'rocky9-amd64-iso-ram' },
      /takes no --model, --boot-service, --tftp-address, --nfs-target, --nfs-primary-disk-mount, --network-mode/,
    ],
    ['the disk of an install for an NFS root', { diskAction: 'wipe-and-install' }, /takes no --disk-action/],
    ['a model that the adapter does not boot', { model: 'Raspberry Pi 5' }, /Raspberry Pi 5/],
    ['a target that is a workstation', { nfsTarget: 'ws-01' }, /is a workstation, not a worker/],
  ])('refuses %s before the first write', async (_, change, refusal) => {
    const before = files();
    await expect(declare(NODE, { ...DECLARATION, ...change, apply: true })).rejects.toThrow(refusal);
    expect(files()).toEqual(before);
  });

  it('declares a machine that installs its disk, with no host of an NFS root', async () => {
    const valuesFile = nodePath.join(state.root, 'node-1.env');
    const before = files();
    const shown = await declare('node-1', INSTALL);
    expect(files()).toEqual(before);
    expect(shown.changes.map(({ document: name }) => name)).toEqual([
      'peer lab-node-1',
      'node node-1',
      'cluster group workers',
    ]);

    const { revision } = policy();
    const { next } = await declare('node-1', { ...INSTALL, valuesFile, apply: true });
    expect(next[0]).toBe('node bin baremetal node-1 --maas-reconcile --apply');
    expect(policy().revision).toBe(revision + 1);
    expect(document('conf.baremetal.json')).not.toHaveProperty('nfsTargets');
    expect(document('nodes/node-1.json')).toMatchObject({
      role: 'worker',
      lifecycle: 'commissioning',
      peerId: 'lab-node-1',
      kubernetesNodeName: 'node-1',
      provisioning: {
        workflow: 'rocky9-amd64-iso-ram',
        workflowStatus: 'verified',
        machine: { macAddresses: ['00:00:5e:00:53:70'] },
        disk: { action: 'wipe-and-install' },
        network: { managementAddress: '192.0.2.50' },
      },
    });
    expect(document('conf.wireguard.json')['203.0.113.10'].peers).toContainEqual(
      expect.objectContaining({ id: 'lab-node-1', managementHost: '192.0.2.50', publicKey: '' }),
    );
    expect(document('conf.cluster.json').environments.production.nodes.groups.workers).toEqual(['worker-01', 'node-1']);
    expect(fs.readFileSync(valuesFile, 'utf8')).toBe(
      "NODE='node-1'\nNODE_ADDRESS='192.0.2.50'\nMAC='00:00:5e:00:53:70'\n",
    );

    const after = files();
    expect(await declare('node-1', { ...INSTALL, valuesFile, apply: true })).toMatchObject({ changes: [], grants: [] });
    expect(files()).toEqual(after);
    expect(reads.inventoryOf).not.toHaveBeenCalled();
  });

  it('declares a hypervisor in the place of a worker, with its VMs and with no kubeadm membership', async () => {
    await declare('node-1', { ...INSTALL, apply: true });
    const hypervisor = { hostProfile: 'lxd-vms-k3s' };
    const before = files();
    const shown = await declare('node-1', hypervisor);
    expect(files()).toEqual(before);
    expect(shown.changes.map(({ document: name }) => name)).toEqual([
      'role of node-1',
      'capabilities of node-1',
      'cluster group workers',
      './engine-private/deploy/conf.hypervisor.json',
      'peer k3s-control',
    ]);

    const { revision } = policy();
    await declare('node-1', { ...hypervisor, apply: true });
    expect(policy().revision).toBe(revision + 1);
    const held = document('nodes/node-1.json');
    expect(held).toMatchObject({ role: 'hypervisor', capabilities: ['lxd-vm-host'], lifecycle: 'commissioning' });
    expect(held.kubernetesNodeName ?? '').toBe('');
    expect(held.provisioning.disk).toEqual({ action: 'wipe-and-install' });
    expect(document('conf.cluster.json').environments.production.nodes.groups.workers).toEqual(['worker-01']);
    const topology = document('conf.hypervisor.json');
    expect(Object.keys(topology.machines)).toEqual(['k3s-control']);
    expect(topology.hypervisors['node-1'].cluster).toBe('production-lxd-k3s');
    const vmPeers = () =>
      document('conf.wireguard.json')['203.0.113.10'].peers.filter(({ id }) => id.startsWith('k3s-'));
    expect(vmPeers()).toEqual([expect.objectContaining({ id: 'k3s-control', publicKey: '' })]);
    const sync = policy()
      .principals.find(({ id }) => id === 'service:fleet-sync')
      .accounts.find(({ nodeId }) => nodeId === 'node-1');
    expect(sync.actions).toContain('hypervisor');
    expect(sync.actions).not.toContain('cluster-join');
    expect(sync.grants.map(({ role }) => role).sort()).toEqual(['fleet-sync-operator', 'lxd-host-operator']);

    const after = files();
    expect(await declare('node-1', { apply: true })).toMatchObject({ changes: [], grants: [] });
    expect(files()).toEqual(after);
    await expect(declare('node-1', { hostProfile: 'kubeadm-worker' })).rejects.toThrow(/has VMs in .*conf.hypervisor/);

    // An agent goes in and out of the declaration with its peer.
    await declare('node-1', { vmRole: 'agent', apply: true });
    expect(new Set(vmPeers().map(({ address }) => address)).size).toBe(2);
    const out = await declare('node-1', { vmRemove: 'k3s-worker' });
    expect(out.changes.map(({ document: name }) => name)).toEqual([
      './engine-private/deploy/conf.hypervisor.json',
      'peer k3s-worker',
    ]);
    await declare('node-1', { vmRemove: 'k3s-worker', apply: true });
    expect(files()).toEqual(after);
    expect((await declare('node-1', { vmRemove: 'k3s-worker', apply: true })).changes).toEqual([]);

    // A topology document that is gone comes back the same.
    fs.rmSync(`${DEPLOY}/conf.hypervisor.json`);
    await declare('node-1', { apply: true });
    expect(files()).toEqual(after);
  });

  it('takes a declared hypervisor to service with its command, then adds a worker VM to it', async () => {
    await declare('node-1', { ...INSTALL, hostProfile: 'lxd-vms-k3s', clusterId: 'lab-k3s', apply: true });
    const { world } = state;
    const { id } = policy()
      .principals.find(({ id: principal }) => principal === 'service:fleet-sync')
      .credentials.find(({ purpose }) => purpose === 'ssh-login');
    Underpost.auth.link(id, { key: keys.fleet.file });
    // The install pins the host key of the node.
    const installed = { ...document('nodes/node-1.json'), sshHostKeys: [keys.operator.key] };
    fs.writeJsonSync(`${DEPLOY}/nodes/node-1.json`, installed);
    state.authorityKey = policy().authority.credential.publicKey;
    const vmHosts = [];
    const machines = [];
    const maas = vi.spyOn(Underpost.baremetal, 'maasCliExec').mockImplementation((command) => {
      const [, name, address] =
        /^vm-hosts create type=lxd name=(\S+) power_address=(\S+) project=underpost-k3s$/.exec(command) ?? [];
      if (name) vmHosts.push({ id: 3, name, type: 'lxd', address });
      if (command === 'vm-hosts read') return vmHosts;
      const [, mac, hostname] = /^machines create .*mac_addresses=(\S+) hostname=(\S+) /.exec(command) ?? [];
      if (hostname)
        machines.push({
          system_id: `id-${hostname}`,
          hostname,
          status_name: 'Deployed',
          boot_interface: { mac_address: mac },
        });
      if (command === 'vm-host refresh 3') for (const machine of machines) machine.pod = { id: 3 };
      if (command === 'machines read') return machines;
      return command === 'vm-host parameters 3'
        ? { power_address: vmHosts[0].address, project: 'underpost-k3s', certificate: CERTIFICATE, key: 'PRIVATE' }
        : null;
    });
    vi.spyOn(Underpost.baremetal, 'hostNetworkFacts').mockReturnValue({ addresses: [{ address: '192.0.2.2' }] });
    vi.spyOn(Underpost.baremetal, 'reconcileNode').mockResolvedValue({ problems: [], machine: { status: 'Deployed' } });
    const confirm = vi.spyOn(Underpost.wireguard, 'withConfirmation').mockImplementation((node, work) => work());
    const run = (options) => reconcileTopology('node-1', { apply: true, ...options });

    const vmKeys = () =>
      document('conf.wireguard.json')
        ['203.0.113.10'].peers.filter(({ id }) => id.startsWith('k3s-'))
        .map(({ publicKey }) => publicKey);
    // The host has an engine from before the last publication.
    world.host.code = 'older';
    await expect(run({ approveHubChange: true })).rejects.toThrow(/other hypervisor code .* nothing was changed/);
    expect((await reconcileTopology('node-1')).live.codeCurrent).toBe(false);
    expect(vmHosts).toEqual([]);
    delete world.host.code;

    expect((await run({ approveHubChange: true })).waiting).toMatch(/gives no handshake to k3s-control:/);
    expect(document('nodes/node-1.json').lifecycle).toBe('commissioning');
    expect(vmKeys()).toEqual(['key-k3s-control']);
    // MAAS reads the host also while its topology waits.
    expect(world.maasAccess).toMatchObject({ certificate: CERTIFICATE, controller: '192.0.2.2' });

    world.hub = ['k3s-control'];
    expect((await run()).record.state).toBe('ready');
    expect(world.nodes.map(({ name }) => name)).toEqual(['k3s-control']);
    expect(document('conf.hypervisor.json').clusters['lab-k3s'].fingerprint).toBe(world.fingerprint);
    expect(document('nodes/node-1.json')).not.toHaveProperty('lifecycle');
    const maasCalls = maas.mock.calls.map(([command]) => command);
    expect(maasCalls.filter((command) => command.startsWith('vm-hosts create'))).toHaveLength(1);
    expect(maasCalls.slice(-2)).toEqual(['vm-host refresh 3', 'machines read']);
    // The second run has the VM: it reads no image catalog.
    expect(state.catalogReads).toBe(1);

    const after = files();
    state.requests = [];
    expect((await run()).record.state).toBe('ready');
    expect(state.requests).toEqual(['status', 'status', 'status', 'maas-access']);
    expect(machines.map(({ hostname }) => hostname)).toEqual(['k3s-control']);
    expect(files()).toEqual(after);
    const shown = await reconcileTopology('node-1');
    const runLog = fs.readFileSync(shown.plan.log, 'utf8');
    for (const line of ['log of vm-setup\n', 'blocked: ', 'hypervisor-ready passed\n']) expect(runLog).toContain(line);
    expect(shown).toMatchObject({
      plan: { state: 'ready', current: true },
      live: { codeCurrent: true, missing: [], undeclared: [], stopped: [], changed: [], volumes: [] },
      k3s: { members: [{ name: 'k3s-control' }] },
      maas: { vmHost: { name: 'node-1', machines: [{ name: 'k3s-control', status: 'Deployed' }] }, problem: '' },
    });

    const { next } = await declare('node-1', { vmRole: 'agent', apply: true });
    expect(next.at(-1)).toBe('node bin baremetal node-1 --topology-reconcile --apply --approve-hub-change');
    expect((await run({ approveHubChange: true })).waiting).toMatch(/gives no handshake to k3s-worker:/);
    expect(vmKeys()).toEqual(['key-k3s-control', 'key-k3s-worker']);
    world.hub.push('k3s-worker');
    expect((await run()).record.state).toBe('ready');
    expect(world.made).toEqual(['k3s-control', 'k3s-worker']);
    // The join token of the worker is made, then revoked.
    expect(confirm.mock.calls.map(([node]) => node)).toEqual(['node-1', 'node-1']);
    expect(world.nodes.map(({ name }) => name)).toEqual(['k3s-control', 'k3s-worker']);
    expect(document('nodes/node-1.json')).not.toHaveProperty('lifecycle');

    // MAAS drops the address of the first report of a machine.
    const reports = [];
    vi.spyOn(Underpost.baremetal, 'sendMachineReport').mockImplementation(async ({ systemId, report }) => {
      const first = !reports.includes(systemId);
      reports.push(systemId);
      const machine = machines.find(({ system_id: id }) => id === systemId);
      Object.assign(machine, machineOfReport(report), first ? { ip_addresses: [] } : {});
    });
    const hardware = () => Underpost.baremetal.convergeHardware({ nodeIds: ['node-1'], machines });
    machines[1].pod = null;
    expect(await hardware()).toEqual([
      { nodeId: 'k3s-control', state: 'recorded' },
      {
        nodeId: 'k3s-worker',
        state: 'failed',
        problem: 'MAAS does not show this VM: run baremetal node-1 --topology-reconcile --apply',
      },
    ]);
    expect(reports).toEqual(['id-k3s-control', 'id-k3s-control']);
    expect(machines[0].ip_addresses).toEqual([document('conf.hypervisor.json').machines['k3s-control'].address]);
    machines[1].pod = { id: 3 };
    const states = async () => (await hardware()).map(({ state: result }) => result);
    expect(await states()).toEqual(['unchanged', 'recorded']);
    expect(await states()).toEqual(['unchanged', 'unchanged']);
  });

  it('refuses the options of a hypervisor for a worker, and a hypervisor with no disk', async () => {
    const refused = (change) => expect(declare('node-1', { ...INSTALL, ...change })).rejects;
    await refused({ clusterId: 'lab-k3s' }).toThrow(/kubeadm-worker takes no --cluster-id/);
    await refused({ hostProfile: 'vm-host' }).toThrow(/takes kubeadm-worker or lxd-vms-k3s, not 'vm-host'/);
    await expect(declare(NODE, { ...DECLARATION, hostProfile: 'lxd-vms-k3s', clusterId: 'lab-k3s' })).rejects.toThrow(
      /needs an installed disk/,
    );
  });

  it('corrects the MAC of a node that is not installed, and keeps every other value', async () => {
    const valuesFile = nodePath.join(state.root, 'node-1.env');
    await declare('node-1', { ...INSTALL, valuesFile, apply: true });
    const file = `${DEPLOY}/nodes/node-1.json`;
    const held = fs.readJsonSync(file);
    held.provisioning.machine.maasSystemId = 'abc123';
    fs.writeJsonSync(file, held);
    const { revision } = policy();
    const before = files();

    const correction = { provisioningMac: '00:00:5e:00:53:71', valuesFile };
    const { changes } = await declare('node-1', correction);
    expect(changes).toEqual([
      {
        document: 'node node-1',
        fields: [{ path: 'machine/macAddresses', before: ['00:00:5e:00:53:70'], after: ['00:00:5e:00:53:71'] }],
      },
    ]);
    expect(files()).toEqual(before);
    await declare('node-1', { ...correction, apply: true });
    held.provisioning.machine.macAddresses = ['00:00:5e:00:53:71'];
    expect(fs.readJsonSync(file)).toEqual(held);
    expect(policy().revision).toBe(revision);
    expect(fs.readFileSync(valuesFile, 'utf8')).toContain("MAC='00:00:5e:00:53:71'");
  });

  it('erases no disk without an approval, and never the disk of a node in service', async () => {
    const before = files();
    for (const [change, refusal] of [
      [{ diskAction: undefined }, /give --disk-action wipe-and-install/],
      [{ diskAction: 'format' }, /give --disk-action wipe-and-install/],
      [{ diskById: '/dev/sda' }, /byId/],
    ])
      await expect(declare('node-1', { ...INSTALL, ...change, apply: true }), `${refusal}`).rejects.toThrow(refusal);
    expect(files()).toEqual(before);

    const diskById = '/dev/disk/by-id/ata-Fixture_1';
    await declare('node-1', { ...INSTALL, apply: true });
    await declare('node-1', { ...INSTALL, diskById, apply: true });
    const file = `${DEPLOY}/nodes/node-1.json`;
    const { lifecycle, ...inService } = fs.readJsonSync(file);
    expect(lifecycle).toBe('commissioning');
    expect(inService.provisioning.disk).toEqual({ action: 'wipe-and-install', byId: diskById });
    fs.writeJsonSync(file, inService);
    expect((await declare('node-1', INSTALL)).changes).toEqual([]);
    await expect(declare('node-1', { ...INSTALL, diskById: `${diskById}-other` })).rejects.toThrow(/is in service/);
    fs.writeJsonSync(file, { ...inService, provisioning: { ...inService.provisioning, disk: {} } });
    await expect(declare('node-1', INSTALL)).rejects.toThrow(/is in service, and its disk holds its system/);
  });

  it('resolves the declared node with the source of each value, and writes its EEPROM bundle before a plan', async () => {
    await declare(NODE, { ...DECLARATION, apply: true });
    const plan = resolvedPlanOf(NODE);
    expect(plan).toMatchObject({
      config: { boot: { adapter: 'pftf-rpi4-uefi', tftpPrefix: `underpost/${NODE}/`, networkMode: 'static' } },
      sources: { 'boot.service.address': 'deployment', 'boot.networkMode': 'node' },
      authority: { nodeId: 'ws-01', policy: 'verified' },
      nfs: { state: `/srv/nfs-root/exports/nodes/${NODE}/state`, localDisk: 'none' },
      release: null,
      plan: null,
      required: { missingGrants: [] },
    });
    const { directory } = await eepromConfig(NODE, { eepromConfig: nodePath.join(state.root, 'usb') });
    expect(fs.readFileSync(nodePath.join(directory, 'eeprom-boot.conf'), 'utf8').split('\n')).toEqual(
      expect.arrayContaining([
        'CLIENT_IP=192.0.2.60',
        'SUBNET=255.255.255.0',
        'TFTP_IP=192.0.2.10',
        `TFTP_PREFIX_STR=underpost/${NODE}/`,
      ]),
    );
  });
});
