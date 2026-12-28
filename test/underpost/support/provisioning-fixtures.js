// The owning documents of one node for the provisioning tests: a worker of a fixture fleet, with a Rocky workflow
// profile of the package.

import {
  readWorkflowProfiles,
  resolveNodeConfig,
} from '../../../packages/underpost-cli/src/server/provisioning/baremetal-config.js';
import { machineIdOf } from '../../../packages/underpost-cli/src/server/provisioning/nfs-root.js';

/** A fixture authority key; its private key exists nowhere. */
export const AUTHORITY_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBP0DRpLWm2nN68tPLKv7fYg3u0aemqYbdneyCcv6HRB';
/** A fixture one-time commissioning key; its private key exists nowhere. */
export const COMMISSIONING_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINMBtd4rEqNmJMCMVRRKMozERaXGoWhoAyXJyPHtkWuE';
export const COMMIT_A = 'a'.repeat(40);
export const COMMIT_B = 'b'.repeat(40);
/** A whole-disk name a node document can give to replace the disk selection. */
export const DISK = '/dev/disk/by-id/nvme-Fixture_SSD_1TB_S0000000';

/** A policy that binds the fleet-sync service to root and an administrator on a node, under an authority key. */
export const policyOf = ({ nodeId = 'node-w', authorityKey = AUTHORITY_KEY } = {}) => ({
  revision: 7,
  authority: { credential: { publicKey: authorityKey } },
  principals: [
    {
      id: 'service:fleet-sync',
      status: 'active',
      accounts: [{ nodeId, unixUsername: 'root', privilege: 'none', credentialId: 'fleet' }],
      credentials: [],
    },
    {
      id: 'user:operator',
      status: 'active',
      accounts: [
        { nodeId, unixUsername: 'underpost-operator', privilege: 'break-glass', credentialId: 'operator' },
        { nodeId, unixUsername: 'left', privilege: 'break-glass', credentialId: 'operator', status: 'revoked' },
      ],
      credentials: [],
    },
  ],
});

export const policy = policyOf();

/** The profile of the NFS root of a Raspberry Pi 4. */
export const NFS_ROOT_PROFILE = 'rocky9-arm64-chroot-nfs-pftf-rpi4-uefi';

/** The storage policy of the NFS target of the fixture fleet. */
export const NFS_TARGET_POLICY = Object.freeze({
  exportRoot: '/srv/nfs-root/exports',
  mountPoint: '/srv/nfs-root',
  device: '/dev/disk/by-id/ata-Fixture_SSD-part1',
  serial: 'S1',
  primaryDisk: false,
  minFreeBytes: 2 * 1024 ** 3,
});

/** The storages of one NFS target, as `nfsTargets` holds them: by mount point. */
export const storagesOf = (...storages) =>
  Object.fromEntries(storages.map(({ mountPoint, ...storage }) => [mountPoint, storage]));

/**
 * The deployment policy of the fixture fleet: a flat LAN 192.0.2.0/24 whose MAAS controller and boot service is
 * node-p, and whose NFS target is node-n.
 */
export const DEPLOYMENT = Object.freeze({
  profiles: ['rocky9-amd64-iso-ram', NFS_ROOT_PROFILE],
  maas: { controller: 'node-p', bootstrapHttpServerPort: 8888, bootService: 'node-p' },
  nfsTargets: { 'node-n': storagesOf(NFS_TARGET_POLICY) },
  network: {
    subnet: '192.0.2.0/24',
    gateway: '192.0.2.1',
    dnsServers: ['192.0.2.53'],
    reservations: { start: '192.0.2.50', end: '192.0.2.99' },
    dynamicRange: { start: '192.0.2.100', end: '192.0.2.199' },
    dhcpAuthority: 'maas',
    egress: 'lan-gateway',
    isolation: 'shared-lan',
  },
  system: { timezone: 'America/Santiago', keyboard: 'es' },
});

/** The workflow profiles of the package. */
export const PROFILES = readWorkflowProfiles();

/** The provisioning section of the fixture node: an iso-ram node with its reserved address 192.0.2.50. */
export const PROVISIONING = Object.freeze({
  workflow: 'rocky9-amd64-iso-ram',
  workflowStatus: 'verified',
  machine: { macAddresses: ['00:00:5e:00:53:01'] },
  disk: { action: 'wipe-and-install' },
  network: { managementAddress: '192.0.2.50' },
});

/** The nodes that serve an NFS root in the fixture fleet: the boot service and the NFS target. */
export const FLEET = Object.freeze([
  {
    nodeId: 'node-p',
    role: 'control',
    lifecycle: '',
    capabilities: ['baremetal-provisioning'],
    managementHost: '192.0.2.10',
  },
  {
    nodeId: 'node-n',
    role: 'worker',
    lifecycle: '',
    capabilities: ['nfs-root-storage'],
    managementHost: '192.0.2.30',
  },
]);

/** The resolved configuration of a provisioning section under the fixture deployment. */
export const resolvedOf = ({
  nodeId = 'node-w',
  provisioning = PROVISIONING,
  deployment = DEPLOYMENT,
  fleet = FLEET,
} = {}) => resolveNodeConfig({ nodeId, provisioning, deployment, profiles: PROFILES, fleet });

/** The evidence of the MAAS reservation of 192.0.2.50 for the fixture node. */
export const NETWORK = {
  address: '192.0.2.50',
  macAddress: '00:00:5e:00:53:01',
  subnet: { id: 1, cidr: '192.0.2.0/24' },
  vlan: { id: 5001, vid: 0, primaryRack: 'rack01' },
  reservation: { id: 7, ip: '192.0.2.50', macAddress: '00:00:5e:00:53:01' },
  maasVersion: '3.8.1',
};

/**
 * The inputs of provisioningSpecOf for one node. `change` replaces top-level inputs; `provisioning` and
 * `deployment` change the node section and the policy the resolved configuration comes from.
 */
export const provisioningDocuments = ({
  provisioning = PROVISIONING,
  deployment = DEPLOYMENT,
  fleet = FLEET,
  ...change
} = {}) => {
  const documents = {
    nodeId: 'node-w',
    node: {
      role: 'worker',
      hubHost: '198.51.100.1',
      peerId: 'peer-w',
      kubernetesNodeName: 'node-w',
      sshPort: 22,
      provisioning,
    },
    topology: {
      '198.51.100.1': {
        publicKey: 'hub-key',
        listenPort: 51820,
        peers: [{ id: 'peer-w', address: '10.0.0.9', managementHost: '192.0.2.50', publicKey: '' }],
      },
    },
    groups: { control: ['node-c'], workers: ['node-w'] },
    clusterFingerprint: '16e54db1-0000-4000-8000-000000000001',
    policy,
    policyDigest: 'c'.repeat(64),
    sources: {
      engine: { repository: 'owner/engine-control-private', branch: 'release', commit: COMMIT_A },
      enginePrivate: { repository: 'owner/engine-private', branch: 'release', commit: COMMIT_B },
    },
    ...change,
  };
  return {
    ...documents,
    resolved:
      change.resolved ??
      resolvedOf({ nodeId: documents.nodeId, provisioning: documents.node.provisioning, deployment, fleet }),
  };
};

/** The pinned image of the NFS root profile. */
export const NFS_ROOT_IMAGE = PROFILES[NFS_ROOT_PROFILE].rootfs.image;

/** The provisioning section of the fixture node on the NFS root of a Raspberry Pi 4, exported by node-n. */
export const NFS_ROOT_PROVISIONING = Object.freeze({
  workflow: NFS_ROOT_PROFILE,
  workflowStatus: 'verified',
  machine: { macAddresses: ['00:00:5e:00:53:01'], model: 'Raspberry Pi 4 Model B' },
  rootfs: { storage: { kind: 'nfs', targetNode: 'node-n', mountPoint: NFS_TARGET_POLICY.mountPoint } },
  network: { managementAddress: '192.0.2.50' },
});

/** The inputs of provisioningSpecOf for the fixture node on an NFS root; `change` as for the iso-ram node. */
export const nfsRootDocuments = (change = {}) =>
  provisioningDocuments({ provisioning: NFS_ROOT_PROVISIONING, ...change });

export const NFS_RELEASE = 'rf-20261218T120000Z-abcdef';

/** The parts of a build of the NFS root of a spec that its manifest binds; `change` replaces some of them. */
export const nfsRootBuildOf = (spec, change = {}) => ({
  spec,
  releaseId: NFS_RELEASE,
  image: { digest: spec.rootfs.image.split('@')[1] },
  boot: {
    kernel: '1'.repeat(64),
    initrd: '2'.repeat(64),
    grub: '3'.repeat(64),
    sizes: { kernel: 10, initrd: 20, grub: 30 },
    kernelVersion: '5.14.0-1.el9.aarch64',
  },
  tree: { digest: '4'.repeat(64), entries: 120, bytes: 4096 },
  archive: { sha256: '9'.repeat(64), size: 2048 },
  artifacts: { system: '5'.repeat(64), state: '6'.repeat(64), commission: '7'.repeat(64) },
  machineId: machineIdOf(spec.identity.nodeId),
  builtAt: '2026-12-18T12:00:00.000Z',
  ...change,
});
