// The owning documents of one node for the provisioning tests: a worker of a fixture fleet, with a Rocky workflow
// profile of the package.

import {
  readWorkflowProfiles,
  resolveNodeConfig,
} from '../../../packages/underpost-cli/src/server/provisioning/baremetal-config.js';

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

/** The deployment policy of the fixture fleet: a flat LAN 192.0.2.0/24 whose MAAS controller is node-p. */
export const DEPLOYMENT = Object.freeze({
  profiles: ['rocky9-amd64-iso-ram', 'rocky9-arm64-chroot-nfs'],
  maas: { controller: 'node-p', bootstrapHttpServerPort: 8888 },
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

/** The resolved configuration of a provisioning section under the fixture deployment. */
export const resolvedOf = ({
  nodeId = 'node-w',
  provisioning = PROVISIONING,
  deployment = DEPLOYMENT,
  fleet = [],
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
export const provisioningDocuments = ({ provisioning = PROVISIONING, deployment = DEPLOYMENT, ...change } = {}) => {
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
      resolvedOf({ nodeId: documents.nodeId, provisioning: documents.node.provisioning, deployment }),
  };
};

/** The pinned image of the NFS root profile, and the by-id name of the state volume of the fixture node. */
export const NFS_ROOT_IMAGE = PROFILES['rocky9-arm64-chroot-nfs'].rootfs.image;
export const STATE_DISK = '/dev/disk/by-id/usb-Fixture_State_0000';

/** The inputs of provisioningSpecOf for the fixture node on an arm64 NFS root; `change` as for the iso-ram node. */
export const nfsRootDocuments = (change = {}) =>
  provisioningDocuments({
    provisioning: {
      workflow: 'rocky9-arm64-chroot-nfs',
      workflowStatus: 'verified',
      machine: { macAddresses: ['00:00:5e:00:53:01'] },
      disk: { byId: STATE_DISK },
      network: { managementAddress: '192.0.2.50' },
    },
    ...change,
  });
