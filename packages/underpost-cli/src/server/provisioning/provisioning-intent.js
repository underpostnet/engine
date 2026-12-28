/**
 * The provisioning intent of a node: what the operator declares one time, and each document, capability and grant that
 * follows from it. A node with an NFS root also has a boot service and an NFS target. It is pure: `underpost baremetal <node> --configure` writes the result through the owner of
 * each document.
 * @module packages/underpost-cli/src/server/provisioning/provisioning-intent.js
 * @namespace ProvisioningIntent
 */

import { deviceBelow } from './nfs-storage-device.js';

/** The standard directory of the NFS roots on a primary disk. */
const NFS_MOUNT_POINT = '/srv/nfs-root';

/** The free space that a release leaves on a target. */
const MIN_FREE_BYTES = 20 * 1024 ** 3;

/** The free share of a primary disk: the kubelet of the target removes images and pods below 15 %. */
const PRIMARY_FREE_SHARE = 0.2;

/** The flag of each value that names the storage of a target. */
const STORAGE_FLAGS = Object.freeze({
  device: '--nfs-device',
  serial: '--nfs-serial',
  mountPoint: '--nfs-mount-point',
});

/**
 * The executor actions and the roles of the fleet sync that bring a host into the cluster of its role: a worker joins
 * itself, and a hypervisor runs the VMs that join. A host holds those of its own role only.
 */
const MEMBERSHIP_OF_ROLE = Object.freeze({
  worker: Object.freeze({ actions: ['cluster-join'], roles: ['cluster-membership-joiner'] }),
  hypervisor: Object.freeze({ actions: ['hypervisor'], roles: ['lxd-host-operator'] }),
});

/** The roles of the event dispatcher on a node that it repairs. */
const DISPATCHER_ROLES = Object.freeze(['cluster-viewer', 'network-operator', 'observability-operator']);

/** The storage values that the flags of an intent give. */
const namedStorageOf = ({ nfsDevice: device, nfsSerial: serial, nfsMountPoint: mountPoint }) => ({
  device,
  serial,
  mountPoint,
});

/**
 * Why the flags of an intent do not name one storage of its NFS target; empty when they do. `nfsPrimaryDiskMount` is for
 * the first node on the primary disk of a target. Each other intent gives every value: a storage that the target has, or
 * a new one at a mount point of its own.
 * @param {{options: object, held?: Record<string, object>, users: Array<{nodeId: string, mountPoint: string}>}} params -
 *   `held`: the storages of the target by mount point; `users`: the other nodes that it stores, each with its storage.
 * @returns {string[]}
 * @memberof ProvisioningIntent
 */
const storageIntentProblems = ({ options, held = {}, users }) => {
  const { nfsTarget, nfsPrimaryDiskMount } = options;
  if (!nfsTarget) return ['give --nfs-target <node-id>: the worker that stores the root and the state'];
  const named = namedStorageOf(options);
  const flagsOf = (select) =>
    Object.keys(STORAGE_FLAGS)
      .filter(select)
      .map((name) => STORAGE_FLAGS[name])
      .join(', ');
  const given = flagsOf((name) => named[name]);
  const missing = flagsOf((name) => !named[name]);
  const mountPoint = nfsPrimaryDiskMount ? NFS_MOUNT_POINT : named.mountPoint;
  const sharing = users
    .filter((user) => user.mountPoint === mountPoint)
    .map(({ nodeId }) => nodeId)
    .join(', ');
  if (nfsPrimaryDiskMount) {
    if (given) return [`--nfs-primary-disk-mount reads the storage of ${nfsTarget}: it takes no ${given}`];
    if (sharing)
      return [`${nfsTarget} stores the root of ${sharing} at ${mountPoint}: for another node give ${missing}`];
    return [];
  }
  if (missing)
    return [`give ${missing}, or --nfs-primary-disk-mount for the first node on the primary disk of ${nfsTarget}`];
  const storage = held[mountPoint];
  if (sharing && storage && !sameStorage(storage, named))
    return [
      `${nfsTarget} stores the root of ${sharing} on ${storage.device} (${storage.serial}) at ${mountPoint}: give that ` +
        `storage, or another ${STORAGE_FLAGS.mountPoint}`,
    ];
  return [];
};

/** Whether two storages at one mount point are of one disk. */
const sameStorage = (held, { device, serial }) => held.device === device && held.serial === serial;

/** The standard directory on the primary disk of a target, from the inventory of that target. */
const primaryStorageOf = (inventory) => {
  const disk = deviceBelow({ inventory, directory: NFS_MOUNT_POINT });
  const device = disk?.byId[0] ?? (disk?.uuid ? `/dev/disk/by-uuid/${disk.uuid}` : '');
  if (!device || !disk.serial)
    throw new Error(
      `[baremetal] the target shows no stable name with a serial number for the disk of ${NFS_MOUNT_POINT}: name ` +
        `another storage with ${Object.values(STORAGE_FLAGS).join(', ')}`,
    );
  return {
    device,
    serial: disk.serial,
    mountPoint: NFS_MOUNT_POINT,
    primaryDisk: true,
    minFreeBytes: Math.max(MIN_FREE_BYTES, Math.ceil(disk.sizeBytes * PRIMARY_FREE_SHARE)),
  };
};

/**
 * The storage of an intent that {@link storageIntentProblems} accepts, with its policy. A storage that the target has
 * keeps the policy it has.
 * @param {{options: object, held?: Record<string, object>, inventory?: object}} params - `held`: the storages of the
 *   target by mount point; `inventory`: the `storageInventory` of the target, for `nfsPrimaryDiskMount`.
 * @returns {object}
 * @memberof ProvisioningIntent
 */
const storagePolicyOf = ({ options, held = {}, inventory }) => {
  const named = options.nfsPrimaryDiskMount
    ? primaryStorageOf(inventory)
    : { ...namedStorageOf(options), primaryDisk: false, minFreeBytes: MIN_FREE_BYTES };
  const { mountPoint } = named;
  const storage = held[mountPoint];
  if (storage && sameStorage(storage, named) && (storage.primaryDisk || !named.primaryDisk))
    return { mountPoint, ...storage };
  return { ...storage, exportRoot: `${mountPoint}/exports`, ...named };
};

/**
 * The deployment policy with the profile, the boot service and the storage of an intent. A field that the intent does not
 * name keeps its value, and so does each other storage of the target.
 * @param {object} deployment - `conf.baremetal.json`.
 * @param {{workflow?: string, bootService?: string, tftpAddress?: string, nfsTarget?: string, storage?: object}} intent -
 *   `storage`: {@link storagePolicyOf}, for an NFS root.
 * @returns {object}
 * @memberof ProvisioningIntent
 */
const deploymentOf = (deployment, { workflow, bootService, tftpAddress, nfsTarget, storage }) => {
  const { mountPoint, ...policy } = storage ?? {};
  return {
    ...deployment,
    ...(workflow ? { profiles: [...new Set([...deployment.profiles, workflow])] } : {}),
    maas: {
      ...deployment.maas,
      ...(bootService ? { bootService } : {}),
      ...(tftpAddress ? { tftpAddress } : {}),
    },
    ...(storage
      ? {
          nfsTargets: {
            ...deployment.nfsTargets,
            [nfsTarget]: { ...deployment.nfsTargets?.[nfsTarget], [mountPoint]: policy },
          },
        }
      : {}),
  };
};

/**
 * The capability that each host of an intent needs in its node document.
 * @param {{controller: string, bootService?: string, nfsTarget?: string}} hosts
 * @returns {Record<string, string[]>} The capabilities by node id.
 * @memberof ProvisioningIntent
 */
const capabilitiesOf = ({ controller, bootService, nfsTarget }) => {
  const needed = {};
  for (const [nodeId, capability] of [
    [controller, 'baremetal-provisioning'],
    [bootService, 'baremetal-provisioning'],
    [nfsTarget, 'nfs-root-storage'],
  ])
    if (nodeId) needed[nodeId] = [...new Set([...(needed[nodeId] ?? []), capability])];
  return needed;
};

/**
 * The account bindings that the policy must hold for a node and for its hosts. The authority runs the stages of its own
 * host itself, so that host needs no binding.
 * @param {{nodeId: string, role?: string, authorityId: string, controlNodeId: string, controller: string, bootService?: string,
 *   nfsTarget?: string, operators?: Array<{principalId: string, user: string}>}} params - `operators`: the accounts of
 *   the fleet administrators.
 * @returns {Array<{principalId: string, nodeId: string, user: string, privilege?: string, actions: string[],
 *   roles: string[], scope: string, excluded?: {actions: string[], roles: string[]}}>} `scope`: the node each role
 *   covers; `excluded`: what the binding must not hold, the membership of another role.
 * @memberof ProvisioningIntent
 */
const requiredBindingsOf = ({
  nodeId,
  role = 'worker',
  authorityId,
  controlNodeId,
  controller,
  bootService,
  nfsTarget,
  operators = [],
}) => {
  const fleetSync = (on, actions, roles) => ({
    principalId: 'service:fleet-sync',
    nodeId: on,
    user: 'root',
    actions,
    roles,
    scope: on,
  });
  const dispatcher = (on) => ({
    principalId: 'service:event-dispatcher',
    nodeId: on,
    user: 'underpost-event',
    privilege: 'executor',
    actions: ['cli', 'diagnose', 'probe'],
    roles: [...DISPATCHER_ROLES],
    scope: nodeId,
  });
  const { [role]: membership, ...foreign } = MEMBERSHIP_OF_ROLE;
  const listOf = (name) => Object.values(foreign).flatMap((entry) => entry[name]);
  return [
    ...[...new Set([controller, bootService])]
      .filter((host) => host && host !== authorityId)
      .map((host) => fleetSync(host, ['cli', 'commission'], ['baremetal-commissioner', 'baremetal-operator'])),
    ...(nfsTarget ? [fleetSync(nfsTarget, ['nfs-root'], ['nfs-root-operator'])] : []),
    {
      ...fleetSync(
        nodeId,
        ['deployment-set', 'confirm', 'cli', 'diagnose', ...membership.actions],
        ['fleet-sync-operator', ...membership.roles],
      ),
      excluded: { actions: listOf('actions'), roles: listOf('roles') },
    },
    ...operators.map((operator) => ({
      ...operator,
      nodeId,
      privilege: 'break-glass',
      actions: [],
      roles: [],
      scope: nodeId,
    })),
    dispatcher(nodeId),
    ...(controlNodeId ? [dispatcher(controlNodeId)] : []),
  ];
};

/**
 * How a policy differs from the required bindings; empty when it holds each one and nothing they exclude.
 * @param {{policy: object, required: object[]}} params - `required`: {@link requiredBindingsOf}.
 * @returns {Array<{principalId: string, nodeId: string, user: string, bound: boolean, actions: string[],
 *   roles: string[], scope: string, withdrawn?: {actions: string[], roles: string[]}}>} `bound`: the account has a
 *   binding; `actions` and `roles`: the missing ones; `withdrawn`: the excluded ones that it holds.
 * @memberof ProvisioningIntent
 */
const bindingGapsOf = ({ policy, required }) =>
  required
    .map(({ principalId, nodeId, user, privilege, actions, roles, scope, excluded }) => {
      const binding = policy.principals
        .find(({ id }) => id === principalId)
        ?.accounts?.find(
          (account) => account.nodeId === nodeId && account.unixUsername === user && account.status !== 'revoked',
        );
      const allows = (action) => (binding?.actions ?? []).includes(action);
      const grants = (role) =>
        (binding?.grants ?? []).some((grant) => grant.role === role && (grant.scope?.nodeIds ?? []).includes(scope));
      const withdrawn = {
        actions: (excluded?.actions ?? []).filter(allows),
        roles: (excluded?.roles ?? []).filter(grants),
      };
      return {
        principalId,
        nodeId,
        user,
        ...(binding || !privilege ? {} : { privilege }),
        bound: Boolean(binding),
        actions: actions.filter((action) => !allows(action)),
        roles: roles.filter((role) => !grants(role)),
        scope,
        ...(withdrawn.actions.length || withdrawn.roles.length ? { withdrawn } : {}),
      };
    })
    .filter(({ bound, actions, roles, withdrawn }) => !bound || actions.length || roles.length || withdrawn);

export { bindingGapsOf, capabilitiesOf, deploymentOf, requiredBindingsOf, storageIntentProblems, storagePolicyOf };
