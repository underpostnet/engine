// An LXD provider whose hosts, VMs and K3s cluster are in the memory of a test. It starts no VM.

import { expect } from 'vitest';
import { hardwareTextOf } from './maas-hardware.js';

const FINGERPRINT = '3f1c2c1e-0000-4000-8000-000000000001';
const TOKEN = 'K10ca::abcdef.0123456789abcdef';

/** The administrator kubeconfig that K3s writes in a server VM. */
const ACCESS = Object.freeze({
  'current-context': 'default',
  clusters: [{ name: 'default', cluster: { server: 'https://127.0.0.1:6443', 'certificate-authority-data': 'Y2E=' } }],
  users: [{ name: 'default', user: { 'client-certificate-data': 'Y2VydA==', 'client-key-data': 'a2V5' } }],
  contexts: [{ name: 'default', context: { cluster: 'default', user: 'default' } }],
});

/**
 * Hypervisors with no VM.
 * @param {string[]} nodeIds
 * @returns {object} `vms`: the VMs of each host; `images`: the digests of the images on a host; `readers`: what the
 *   last access of each LXD reader got; `made`: each VM that was made, in order; `hub`: the VMs that the WireGuard hub answers;
 *   `keys`: the public key of a VM, when it is not `key-<id>`; `onSetup`: runs in the setup of a VM.
 */
const fakeWorld = (nodeIds) => ({
  host: {
    release: 'rocky 9.9',
    kvm: true,
    kubeadm: false,
    cpus: 8,
    memoryMiB: 16000,
    diskFreeGiB: 200,
    lxd: '',
    others: [],
  },
  volumes: [],
  images: [],
  readers: {},
  vms: Object.fromEntries(nodeIds.map((nodeId) => [nodeId, {}])),
  made: [],
  keys: {},
  tunnels: {},
  hub: [],
  nodes: [],
  labels: [],
  tokens: [],
  fingerprint: FINGERPRINT,
});

/**
 * The methods of `lxd-provider.js` that the stages of a host call.
 * @param {object} world - {@link fakeWorld}.
 * @param {string} nodeId
 * @returns {object}
 */
const fakeLxdProvider = (world, nodeId) => {
  const vms = world.vms[nodeId];
  const inCluster = (name) => world.nodes.find((node) => node.name === name);
  return {
    hostState: async () => ({
      ...world.host,
      instances: Object.values(vms),
      images: world.images,
      volumes: world.volumes,
    }),
    ensureDaemon: async ({ network }) => {
      expect(network.downloadLimitMbit).toBeGreaterThan(0);
      world.host.lxd = '5.21';
      return { version: '5.21' };
    },
    ensureReader: async ({ reader, ...access }) => {
      world.readers[reader] = access;
      return { project: 'underpost-k3s', endpoint: `${access.address}:8443`, authority: `certificate of ${nodeId}` };
    },
    guestHardware: async (vm) => hardwareTextOf(vms[vm]),
    ensureStorage: async ({ image }) => ({ pool: 'local', image: image.fingerprint }),
    removeMachine: async ({ vm, owner }) => {
      expect(vms[vm].owner).toBe(owner);
      delete vms[vm];
      return { id: vm, removed: true };
    },
    removeVolume: async (volume) => {
      world.volumes = world.volumes.filter((name) => name !== volume);
      return { volume, removed: true };
    },
    ensureNetwork: async ({ subnet }) => ({ subnet }),
    ensureProfile: async () => {},
    ensureMachine: async ({ machine: { id, address, cpus, memoryMiB, diskGiB }, owner }) => {
      const created = !vms[id];
      if (created) world.made.push(id);
      const macAddress = `00:16:3e:00:53:${id.length.toString(16).padStart(2, '0')}`;
      vms[id] = { name: id, status: 'Running', owner, cpus, memoryMiB, diskGiB, address, macAddress };
      return { id, created };
    },
    setupMachine: async ({ machine: { id, address } }) => {
      await world.onSetup?.(id);
      return { id, address };
    },
    machineIdentity: async (id) => ({ id, machineId: `m-${id}`, publicKey: world.keys[id] ?? `key-${id}` }),
    ensureTunnel: async ({ vm, configuration }) => {
      world.tunnels[vm] = configuration;
      return { id: vm, handshakeAt: world.hub.includes(vm) ? 1766700000 : 0 };
    },
    k3sStatus: async () => ({ version: 'v1.37.4+k3s1', active: true, fingerprint: world.fingerprint }),
    guestK3s: async ({ vm, args, input }) => {
      if (args[0] === 'revoke') world.tokens = world.tokens.filter((id) => `--token-id=${id}` !== args[1]);
      if (!['server', 'agent'].includes(args[0])) return '';
      if (args[0] === 'agent') {
        if (world.joinFails) throw new Error('the server does not answer');
        expect(input).toBe(TOKEN);
      }
      const address = args.find((arg) => arg.startsWith('--node-ip=')).split('=')[1];
      if (!inCluster(vm)) world.nodes.push({ name: vm, ready: true, address, version: 'v1.37.4+k3s1' });
      return '';
    },
    issueToken: async () => (world.tokens.push('abcdef'), TOKEN),
    clusterMembers: async () => world.nodes,
    clusterAccess: async () => ACCESS,
    forgetMember: async ({ agent }) => (world.nodes = world.nodes.filter(({ name }) => name !== agent)),
    labelAgent: async ({ agent }) => world.labels.push(agent),
  };
};

export { ACCESS, FINGERPRINT, TOKEN, fakeLxdProvider, fakeWorld };
