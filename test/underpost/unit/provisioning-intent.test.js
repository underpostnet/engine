// Unit: what one declaration of a node with an NFS root gives, and the order of the infrastructure steps.

import { describe, expect, it, vi } from 'vitest';
import {
  bindingGapsOf,
  capabilitiesOf,
  deploymentOf,
  requiredBindingsOf,
  storageIntentProblems,
  storagePolicyOf,
} from '../../../packages/underpost-cli/src/server/provisioning/provisioning-intent.js';
import { deploymentProblems } from '../../../packages/underpost-cli/src/server/provisioning/baremetal-config.js';
import { ROLES } from '../../../packages/underpost-cli/src/server/auth/operation-registry.js';
import { EXECUTOR_ACTIONS } from '../../../packages/underpost-cli/src/server/auth/executor-actions.js';
import { convergeSteps, infrastructureSteps } from '../../../packages/underpost-cli/src/cli/provisioning.js';
import {
  DEPLOYMENT,
  NFS_ROOT_PROFILE,
  NFS_ROOT_PROVISIONING,
  NFS_TARGET_POLICY,
  PROFILES,
  resolvedOf,
  storagesOf,
} from '../support/provisioning-fixtures.js';

const HOSTS = { nodeId: 'node-w', controller: 'node-p', bootService: 'node-p', nfsTarget: 'node-n' };
const OPERATOR = { principalId: 'user:operator', user: 'underpost-operator' };

describe('the declaration of a node that installs a disk', () => {
  it('adds its profile only, and needs no NFS storage', () => {
    const held = { ...DEPLOYMENT, profiles: [NFS_ROOT_PROFILE] };
    expect(deploymentOf(held, { workflow: 'rocky9-amd64-iso-ram' })).toEqual({
      ...held,
      profiles: [NFS_ROOT_PROFILE, 'rocky9-amd64-iso-ram'],
    });
  });

  it('needs the capability and the grants of no boot service and no NFS target', () => {
    const hosts = { nodeId: 'node-w', controller: 'node-p' };
    expect(capabilitiesOf(hosts)).toEqual({ 'node-p': ['baremetal-provisioning'] });
    const nodes = ({ authorityId }) =>
      requiredBindingsOf({ ...hosts, authorityId, controlNodeId: 'node-c', operators: [OPERATOR] }).map(
        ({ principalId, nodeId }) => `${principalId} ${nodeId}`,
      );
    const worker = [
      'service:fleet-sync node-w',
      'user:operator node-w',
      'service:event-dispatcher node-w',
      'service:event-dispatcher node-c',
    ];
    expect(nodes({ authorityId: 'node-p' })).toEqual(worker);
    expect(nodes({ authorityId: 'node-a' })).toEqual(['service:fleet-sync node-p', ...worker]);
  });
});

describe('the declaration of a node with an NFS root', () => {
  const EXPLICIT = {
    nfsTarget: 'node-n',
    nfsDevice: NFS_TARGET_POLICY.device,
    nfsSerial: NFS_TARGET_POLICY.serial,
    nfsMountPoint: NFS_TARGET_POLICY.mountPoint,
  };
  const HELD = storagesOf(NFS_TARGET_POLICY);
  const SECOND_DISK = { nfsDevice: '/dev/disk/by-id/ata-B', nfsSerial: 'S2', nfsMountPoint: '/srv/nfs-root-2' };
  const USERS = [{ nodeId: 'node-a', mountPoint: '/srv/nfs-root' }];
  const inventoryOf = (sizeBytes) => ({
    devices: [
      { path: '/dev/sda', byId: ['/dev/disk/by-id/ata-System'], serial: 'SYSTEM', mountPoints: [], sizeBytes: 1e12 },
      {
        path: '/dev/sda3',
        byId: ['/dev/disk/by-id/ata-System-part3', '/dev/disk/by-id/wwn-1-part3'],
        serial: 'SYSTEM',
        mountPoints: ['/', '/srv/nfs-root'],
        sizeBytes,
      },
    ],
    fstab: [],
  });

  it('adds the profile, the boot service and the storage of a target, and is valid', () => {
    const storage = storagePolicyOf({ options: { ...EXPLICIT, nfsTarget: 'node-m' } });
    const next = deploymentOf(
      { ...DEPLOYMENT, profiles: ['rocky9-amd64-iso-ram'], nfsTargets: undefined },
      { workflow: NFS_ROOT_PROFILE, bootService: 'node-b', nfsTarget: 'node-m', storage },
    );
    expect(next.profiles).toEqual(['rocky9-amd64-iso-ram', NFS_ROOT_PROFILE]);
    expect(next.maas.bootService).toBe('node-b');
    expect(next.nfsTargets).toEqual({
      'node-m': {
        '/srv/nfs-root': {
          device: NFS_TARGET_POLICY.device,
          serial: 'S1',
          exportRoot: '/srv/nfs-root/exports',
          primaryDisk: false,
          minFreeBytes: 20 * 1024 ** 3,
        },
      },
    });
    expect(deploymentProblems(next, PROFILES)).toEqual([]);
  });

  it('takes the primary disk from the inventory of the target, and keeps a fifth of a large one free', () => {
    const options = { nfsTarget: 'node-n', nfsPrimaryDiskMount: true };
    const policy = storagePolicyOf({ options, inventory: inventoryOf(5e11) });
    expect(policy).toEqual({
      device: '/dev/disk/by-id/ata-System-part3',
      serial: 'SYSTEM',
      mountPoint: '/srv/nfs-root',
      exportRoot: '/srv/nfs-root/exports',
      primaryDisk: true,
      minFreeBytes: 1e11,
    });
    expect(storagePolicyOf({ options, inventory: inventoryOf(1e10) }).minFreeBytes).toBe(20 * 1024 ** 3);
    expect(storagePolicyOf({ options, held: storagesOf(policy), inventory: inventoryOf(5e11) })).toEqual(policy);
    const unnamed = inventoryOf(5e11);
    unnamed.devices[1].serial = '';
    expect(() => storagePolicyOf({ options, inventory: unnamed })).toThrow(
      /--nfs-device, --nfs-serial, --nfs-mount-point/,
    );
  });

  it('keeps the policy of a target for the same storage, also for its next node', () => {
    const held = { ...NFS_TARGET_POLICY, primaryDisk: true, runtimeBytes: 2 ** 34 };
    expect(storagePolicyOf({ options: EXPLICIT, held: storagesOf(held) })).toEqual(held);
    expect(
      deploymentOf(DEPLOYMENT, { workflow: NFS_ROOT_PROFILE, nfsTarget: 'node-n', storage: NFS_TARGET_POLICY }),
    ).toEqual(DEPLOYMENT);
  });

  it('adds a second disk to a target in use, and leaves the first storage as it is', () => {
    const options = { ...EXPLICIT, ...SECOND_DISK };
    expect(storageIntentProblems({ options, held: HELD, users: USERS })).toEqual([]);
    const storage = storagePolicyOf({ options, held: HELD });
    expect(storage).toMatchObject({ mountPoint: '/srv/nfs-root-2', exportRoot: '/srv/nfs-root-2/exports' });
    const next = deploymentOf(DEPLOYMENT, { nfsTarget: 'node-n', storage });
    expect(Object.keys(next.nfsTargets['node-n'])).toEqual(['/srv/nfs-root', '/srv/nfs-root-2']);
    expect(next.nfsTargets['node-n']['/srv/nfs-root']).toEqual(HELD['/srv/nfs-root']);
    expect(deploymentProblems(next, PROFILES)).toEqual([]);
  });

  it.each([
    ['no target', { nfsTarget: undefined }, [], /give --nfs-target/],
    [
      'no storage',
      { nfsDevice: undefined, nfsSerial: undefined, nfsMountPoint: undefined },
      [],
      /or --nfs-primary-disk/,
    ],
    ['one missing flag', { nfsSerial: undefined }, [], /^give --nfs-serial, or/],
    ['the two forms', { nfsPrimaryDiskMount: true }, [], /takes no --nfs-device, --nfs-serial, --nfs-mount-point/],
    [
      'another disk for a target in use',
      { nfsDevice: '/dev/disk/by-id/ata-B' },
      USERS,
      /stores the root of node-a on .* give that storage, or another --nfs-mount-point/,
    ],
    ['another serial number for a target in use', { nfsSerial: 'S2' }, USERS, /stores the root of node-a on .* \(S1\)/],
  ])('refuses %s, and guesses no value', (_, change, users, problem) => {
    const options = { ...EXPLICIT, ...change };
    expect(storageIntentProblems({ options, held: HELD, users }).join()).toMatch(problem);
  });

  it('detects the primary disk for its first node only, also beside a storage on another disk', () => {
    const options = { nfsTarget: 'node-n', nfsPrimaryDiskMount: true };
    expect(storageIntentProblems({ options, users: [] })).toEqual([]);
    expect(storageIntentProblems({ options, users: [{ nodeId: 'node-b', mountPoint: '/srv/nfs-root-2' }] })).toEqual(
      [],
    );
    expect(storageIntentProblems({ options, held: HELD, users: USERS }).join()).toMatch(
      /stores the root of node-a at \/srv\/nfs-root: for another node give --nfs-device, --nfs-serial, --nfs-mount-point/,
    );
    expect(storageIntentProblems({ options: EXPLICIT, held: HELD, users: USERS })).toEqual([]);
  });

  it('names the capability of each host, and joins the two of one host', () => {
    expect(capabilitiesOf(HOSTS)).toEqual({ 'node-p': ['baremetal-provisioning'], 'node-n': ['nfs-root-storage'] });
    expect(capabilitiesOf({ ...HOSTS, bootService: 'node-b' })).toHaveProperty('node-b', ['baremetal-provisioning']);
  });

  it('requires only roles and executor actions that exist, and no grant for the host of the authority', () => {
    const required = requiredBindingsOf({
      ...HOSTS,
      bootService: 'node-b',
      authorityId: 'node-p',
      controlNodeId: 'node-c',
      operators: [OPERATOR],
    });
    for (const { roles, actions } of required) {
      for (const role of roles) expect(ROLES, role).toHaveProperty(role);
      for (const action of actions) expect(EXECUTOR_ACTIONS, action).toHaveProperty(action);
    }
    const on = (nodeId) => required.filter((entry) => entry.nodeId === nodeId).map(({ principalId }) => principalId);
    expect(on('node-p')).toEqual([]);
    expect(on('node-b')).toEqual(['service:fleet-sync']);
    expect(on('node-n')).toEqual(['service:fleet-sync']);
    expect(on('node-c')).toEqual(['service:event-dispatcher']);
    expect(on('node-w').sort()).toEqual(['service:event-dispatcher', 'service:fleet-sync', 'user:operator']);
  });

  it('finds what a policy lacks, and nothing when it holds each binding', () => {
    const required = requiredBindingsOf({ ...HOSTS, authorityId: 'node-p', operators: [OPERATOR] });
    const held = {
      principals: ['service:fleet-sync', 'service:event-dispatcher', 'user:operator'].map((id) => ({
        id,
        accounts: required
          .filter(({ principalId }) => principalId === id)
          .map(({ nodeId, user, actions, roles, scope }) => ({
            nodeId,
            unixUsername: user,
            actions,
            grants: roles.map((role) => ({ role, scope: { nodeIds: [scope] } })),
          })),
      })),
    };
    expect(bindingGapsOf({ policy: held, required })).toEqual([]);
    const policy = structuredClone(held);
    const [target] = policy.principals[0].accounts;
    target.actions = ['cli'];
    target.grants = [{ role: 'nfs-root-operator', scope: { nodeIds: ['node-z'] } }];
    policy.principals[2].accounts[0].status = 'revoked';
    expect(bindingGapsOf({ policy, required })).toEqual([
      expect.objectContaining({ nodeId: 'node-n', bound: true, actions: ['nfs-root'], roles: ['nfs-root-operator'] }),
      expect.objectContaining({ principalId: 'user:operator', bound: false, privilege: 'break-glass' }),
    ]);
  });
});

describe('the bindings of a hypervisor', () => {
  const sources = { nodeId: 'node-h', authorityId: 'node-p', controller: 'node-p', operators: [] };
  const syncOf = (role) =>
    requiredBindingsOf({ ...sources, role }).find(({ principalId }) => principalId === 'service:fleet-sync');

  it('take the membership of a worker away from the host, and name the VMs in its place', () => {
    const worker = syncOf('worker');
    const policy = {
      principals: [
        {
          id: 'service:fleet-sync',
          accounts: [
            {
              nodeId: 'node-h',
              unixUsername: worker.user,
              actions: worker.actions,
              grants: worker.roles.map((role) => ({ role, scope: { nodeIds: ['node-h'] } })),
            },
          ],
        },
      ],
    };
    expect(bindingGapsOf({ policy, required: [worker] })).toEqual([]);
    expect(bindingGapsOf({ policy, required: [syncOf('hypervisor')] })).toEqual([
      expect.objectContaining({
        actions: ['hypervisor'],
        roles: ['lxd-host-operator'],
        withdrawn: { actions: ['cluster-join'], roles: ['cluster-membership-joiner'] },
      }),
    ]);
  });
});

describe('the reconciliation of the shared infrastructure', () => {
  const { config, warnings } = resolvedOf({ provisioning: NFS_ROOT_PROVISIONING });
  const hosts = Object.fromEntries(
    Object.entries({ controller: 'node-p', bootService: 'node-p', nfsTarget: 'node-n' }).map(([name, nodeName]) => [
      name,
      { nodeName },
    ]),
  );
  const device = (change = {}) => ({
    path: '/dev/sdb1',
    byId: [NFS_TARGET_POLICY.device],
    serial: 'S1',
    fsType: 'xfs',
    label: '',
    uuid: 'u1',
    mountPoints: [],
    parts: [],
    readOnly: false,
    ...change,
  });
  const run = async ({ disk = device(), apply = false, boot = [], address = { problems: [], commands: [] } } = {}) => {
    const state = { disk, service: false };
    const request = vi.fn(async ({ stage }) => {
      if (stage === 'storage-inspect') {
        const fstab = state.disk.mountPoints.length ? [{ source: 'UUID=u1', mountPoint: '/srv/nfs-root' }] : [];
        return { devices: [state.disk], fstab };
      }
      if (stage === 'storage-prepare') state.disk = { ...state.disk, mountPoints: ['/srv/nfs-root'] };
      if (stage === 'service') state.service = true;
      if (stage === 'status') return { problems: state.service ? [] : ['nfs-server.service is not enabled'] };
      return stage === 'boot-status' ? { problems: boot, publication: null } : {};
    });
    const inventory = vi.fn(async ({ apply: change }) =>
      change ? (address.commands = []) : { address: '192.0.2.50', ...address },
    );
    const steps = infrastructureSteps({
      nodeId: 'node-w',
      config: { ...config, warnings },
      deployment: DEPLOYMENT,
      hosts,
      request,
      inventory,
    });
    const stages = () => request.mock.calls.map(([{ stage }]) => stage);
    return { ...(await convergeSteps({ steps, apply })), stages: stages(), inventory };
  };
  const statesOf = ({ steps }) => Object.fromEntries(steps.map(({ id, state }) => [id, state]));

  it('shows each step in order and changes nothing', async () => {
    const shown = await run();
    expect(shown.ready).toBe(false);
    expect(statesOf(shown)).toEqual({
      'nfs-storage': 'change',
      'nfs-service': 'change',
      'boot-service': 'ready',
      'network-boot': 'ready',
      'management-address': 'ready',
    });
    expect(shown.stages).not.toEqual(expect.arrayContaining(['storage-prepare']));
    expect(shown.stages).not.toEqual(expect.arrayContaining(['service']));
  });

  it('converges each step and reads it again, and a second run changes nothing', async () => {
    const address = { problems: [], commands: ['reserved-ips create ip=192.0.2.50'] };
    const done = await run({ apply: true, address });
    expect(done.ready).toBe(true);
    expect(new Set(Object.values(statesOf(done)))).toEqual(new Set(['ready']));
    expect(done.stages).toEqual([
      'storage-inspect',
      'storage-prepare',
      'storage-inspect',
      'status',
      'service',
      'status',
      'boot-status',
    ]);
    expect(done.inventory).toHaveBeenCalledWith({ apply: true });
  });

  it('formats no disk: it names the command with the serial number, and stops there', async () => {
    const stopped = await run({ apply: true, disk: device({ fsType: 'ext4' }) });
    expect(stopped.ready).toBe(false);
    expect(stopped.steps[0]).toMatchObject({ state: 'blocked', host: 'node-n' });
    expect(stopped.steps[0].blocked.join()).toMatch(
      /holds ext4: format it with node bin baremetal node-n --storage-format S1/,
    );
    expect(stopped.steps.slice(1).map(({ state }) => state)).toEqual(Array(4).fill('not-run'));
    expect(stopped.stages).toEqual(['storage-inspect']);
  });

  it('stops at a TFTP server that is not ready, which a person repairs', async () => {
    const disk = device({ mountPoints: ['/srv/nfs-root'] });
    const stopped = await run({ apply: true, disk, boot: ['nothing answers TFTP on UDP port 69'] });
    expect(statesOf(stopped)).toMatchObject({
      'nfs-storage': 'ready',
      'boot-service': 'blocked',
      'management-address': 'not-run',
    });
  });
});
