/**
 * The layered bare-metal configuration. Each layer owns its fields, and a higher layer overrides only the fields the
 * lower one permits:
 * 1. `baremetal/profiles/<id>.json` of the package: reusable workflow profiles (type, architecture, OS and its signed
 *    sources, hardware boot adapter, console defaults). A profile names no machine, address, MAC, disk or storage
 *    node.
 * 2. `engine-private/deploy/conf.baremetal.json`: the deployment policy (enabled profiles, the MAAS controller, the
 *    persistent boot service, the permitted NFS root targets with their storage policy, the management network, the
 *    console settings). It holds no secret and no machine identity.
 * 3. `engine-private/deploy/nodes/<node-id>.json`, section `provisioning`: the machine (MACs, model, MAAS system id),
 *    its selected profile and its status, the authorization to install its disk or the NFS target of its root, its boot
 *    network mode and its reserved management address.
 * The schemas of `baremetal/schemas/` check each layer before any host, MAAS, network or cluster change.
 * @module packages/underpost-cli/src/server/provisioning/baremetal-config.js
 * @namespace BaremetalConfig
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import { isIP } from 'node:net';
import nodePath from 'node:path';
import { canonicalJson } from '../runtime/canonical-json.js';
import { hostLockName, withHostLock } from '../runtime/host-lock.js';
import { readSchema, schemaProblems } from '../runtime/json-schema.js';
import { bootMachineProblems, bootProfileProblems } from './boot-adapters.js';
import { addressPlanProblems, bootNetworkProblems, cidrContains, staticAddressOf } from './management-address.js';
import { RUNTIME_IMAGE_BYTES, tftpNodeDirectoryOf } from './nfs-root.js';

const PACKAGE_ROOT = nodePath.resolve(import.meta.dirname, '../../..');
const BAREMETAL_ROOT = nodePath.join(PACKAGE_ROOT, 'baremetal');
const PROFILE_ROOT = nodePath.join(BAREMETAL_ROOT, 'profiles');
const SCHEMA_ROOT = nodePath.join(BAREMETAL_ROOT, 'schemas');

/** The deployment configuration, beside the other `conf.*.json` of the deployment. */
const BAREMETAL_CONF_PATH = './engine-private/deploy/conf.baremetal.json';

/**
 * Runs a change of the declared fleet, one at a time on this host: the policy, the topology, the cluster groups and the
 * node documents are read and then replaced whole.
 * @param {() => Promise<*>|*} work
 * @returns {Promise<*>}
 * @memberof BaremetalConfig
 */
const withFleetDeclaration = (work) =>
  withHostLock(
    {
      name: hostLockName('fleet-declaration', nodePath.dirname(BAREMETAL_CONF_PATH)),
      label: 'the declaration of the fleet',
    },
    work,
  );

/** The template of a deployment configuration for a consumer of the package. */
const BAREMETAL_CONF_EXAMPLE = nodePath.join(PACKAGE_ROOT, 'underpost.baremetal.config.example.json');

/** The status of the workflow of a node: `incomplete` blocks every plan until the operator verifies the profile. */
const WORKFLOW_STATUSES = Object.freeze(['verified', 'incomplete']);

/**
 * The boot trust of a workflow type on its network. `signed-ipxe`: a boot medium that runs only images the authority
 * signed. An NFS root has no verified boot: `isolated-network` on a proven isolated segment,
 * `restricted-lan-ip-filtered` on a shared LAN, where one reserved address and a firewall rule limit the export.
 */
const trustProfileOf = (type, isolation) =>
  type === 'iso-ram' ? 'signed-ipxe' : isolation === 'isolated' ? 'isolated-network' : 'restricted-lan-ip-filtered';

const digestOf = (value) =>
  crypto
    .createHash('sha256')
    .update(canonicalJson(value ?? null))
    .digest('hex');

const schemaOf = (file) => readSchema(SCHEMA_ROOT, file);

/**
 * Why a workflow profile is not valid; empty when it is. The schema checks its fields, and its type its sections: a
 * disk install has a boot ISO and a storage policy, an NFS root has a root file system and a boot adapter.
 * @param {object} profile
 * @param {string} [id]
 * @returns {string[]}
 * @memberof BaremetalConfig
 */
const profileProblems = (profile, id = 'profile') => {
  const problems = schemaProblems(schemaOf('workflow-profile.schema.json'), profile, id);
  if (problems.length) return problems;
  if (profile.type === 'iso-ram') {
    if (!profile.os.bootIso) problems.push(`${id}: an iso-ram profile names os.bootIso`);
    if (!profile.storage) problems.push(`${id}: an iso-ram profile names its storage policy`);
    if (profile.rootfs || profile.boot) problems.push(`${id}: an iso-ram profile has no rootfs and no boot adapter`);
  } else {
    if (!profile.rootfs || !profile.boot)
      problems.push(`${id}: a chroot-container profile names its rootfs and its boot adapter`);
    else
      problems.push(...bootProfileProblems(profile.boot, profile.architecture).map((problem) => `${id}: ${problem}`));
    if (profile.storage || profile.os.bootIso) problems.push(`${id}: a chroot-container profile installs no disk`);
  }
  return problems;
};

/**
 * The workflow profiles of the package, by id (the file name). It throws on the first profile that is not valid.
 * @param {string} [root]
 * @returns {Record<string, object>}
 * @memberof BaremetalConfig
 */
const readWorkflowProfiles = (root = PROFILE_ROOT) =>
  Object.fromEntries(
    fs
      .readdirSync(root)
      .filter((name) => name.endsWith('.json'))
      .sort()
      .map((name) => {
        const id = name.slice(0, -'.json'.length);
        const profile = JSON.parse(fs.readFileSync(nodePath.join(root, name), 'utf8'));
        const problems = profileProblems(profile, id);
        if (problems.length) throw new Error(`[baremetal] profile ${id} is not valid: ${problems.join('; ')}`);
        return [id, profile];
      }),
  );

/**
 * The storage of an NFS target at one of its mount points; null when the policy permits none there.
 * @param {{deployment: object, target: string, mountPoint: string}} params
 * @returns {object|null}
 * @memberof BaremetalConfig
 */
const nfsStorageOf = ({ deployment, target, mountPoint }) => {
  const storage = deployment.nfsTargets?.[target]?.[mountPoint];
  return storage ? { mountPoint, ...storage } : null;
};

/** Why the storages of one NFS target contradict each other; empty when they do not. */
const nfsTargetProblems = (storages) =>
  Object.entries(storages).flatMap(([mountPoint, { exportRoot, device }], index, all) => {
    const problems = [];
    if (exportRoot !== mountPoint && !exportRoot.startsWith(`${mountPoint}/`))
      problems.push(`the export root ${exportRoot} is not on its mount ${mountPoint}`);
    for (const [other, held] of all) {
      if (mountPoint.startsWith(`${other}/`)) problems.push(`the mount ${mountPoint} is below the mount ${other}`);
      if (all.findIndex(([path]) => path === other) < index && held.device === device)
        problems.push(`${other} and ${mountPoint} name one device ${device}`);
    }
    return problems;
  });

/**
 * Why a deployment configuration is not valid; empty when it is: its schema, its profiles and its address plan.
 * @param {object} deployment
 * @param {Record<string, object>} profiles
 * @returns {string[]}
 * @memberof BaremetalConfig
 */
const deploymentProblems = (deployment, profiles) => {
  const problems = schemaProblems(schemaOf('deployment.schema.json'), deployment, 'conf.baremetal');
  if (problems.length) return problems;
  for (const id of deployment.profiles)
    if (!profiles[id]) problems.push(`conf.baremetal.profiles names '${id}', which is no profile of the package`);
  for (const [nodeId, storages] of Object.entries(deployment.nfsTargets ?? {}))
    problems.push(...nfsTargetProblems(storages).map((problem) => `conf.baremetal.nfsTargets.${nodeId}: ${problem}`));
  if (new Set(deployment.profiles).size !== deployment.profiles.length)
    problems.push('conf.baremetal.profiles names one profile twice');
  const { dhcpAuthority, dynamicRange } = deployment.network;
  if (dhcpAuthority === 'maas' && !dynamicRange)
    problems.push('conf.baremetal.network.dhcpAuthority maas needs network.dynamicRange');
  if (dhcpAuthority === 'external' && dynamicRange)
    problems.push('conf.baremetal.network.dynamicRange is not accepted: the DHCP authority is external');
  problems.push(...addressPlanProblems(deployment.network));
  return problems;
};

/**
 * The deployment configuration: `file`, else `engine-private/deploy/conf.baremetal.json`. It throws when the file is
 * missing or not valid.
 * @param {{file?: string, profiles?: Record<string, object>}} [params]
 * @returns {object}
 * @memberof BaremetalConfig
 */
const readDeploymentConfig = ({ file = BAREMETAL_CONF_PATH, profiles = readWorkflowProfiles() } = {}) => {
  if (!fs.existsSync(file))
    throw new Error(
      `[baremetal] no deployment configuration ${file}: start from ${BAREMETAL_CONF_EXAMPLE} or give --baremetal-config`,
    );
  const deployment = JSON.parse(fs.readFileSync(file, 'utf8'));
  const problems = deploymentProblems(deployment, profiles);
  if (problems.length) throw new Error(`[baremetal] ${file} is not valid: ${problems.join('; ')}`);
  return deployment;
};

/**
 * Replaces the deployment configuration with one rename. {@link deploymentProblems} checked it.
 * @param {object} deployment
 * @param {string} [file]
 * @returns {void}
 * @memberof BaremetalConfig
 */
const writeDeploymentConfig = (deployment, file = BAREMETAL_CONF_PATH) => {
  const staged = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(staged, `${JSON.stringify(deployment, null, 2)}\n`);
  fs.renameSync(staged, file);
};

/**
 * A deployment configuration with new values. It writes nothing and checks no value: {@link deploymentProblems} does.
 * @param {object} deployment
 * @param {Record<string, string>} values - Each value by the path of its field, with `/` between the keys
 *   (`maas/controller`). A value is JSON or plain text; an empty one removes the field.
 * @returns {{deployment: object, changes: Array<{path: string, before: *, after: *}>}}
 * @memberof BaremetalConfig
 */
const deploymentWith = (deployment, values) => {
  const next = structuredClone(deployment);
  const changes = [];
  for (const [path, text] of Object.entries(values)) {
    const keys = path.split('/');
    if (!keys.every((key) => /^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(key)))
      throw new Error(`[baremetal] '${path}' is no path of a field: write it as maas/controller`);
    let after = text;
    try {
      after = JSON.parse(text);
    } catch {
      // Plain text is a string value.
    }
    const last = keys.pop();
    let holder = next;
    for (const key of keys) {
      if (!Object.hasOwn(holder, key)) holder[key] = {};
      holder = holder[key];
      if (holder === null || typeof holder !== 'object' || Array.isArray(holder))
        throw new Error(`[baremetal] '${path}' names a field in '${key}', which holds no fields`);
    }
    const before = Object.hasOwn(holder, last) ? holder[last] : null;
    if (text === '') delete holder[last];
    else holder[last] = after;
    if (canonicalJson(before) !== canonicalJson(text === '' ? null : after))
      changes.push({ path, before, after: text === '' ? null : after });
  }
  return { deployment: next, changes };
};

/**
 * Why the provisioning section of a node document does not match `node.schema.json`; empty when it does.
 * @param {object} provisioning
 * @param {string} [path]
 * @returns {string[]}
 * @memberof BaremetalConfig
 */
const provisioningSchemaProblems = (provisioning, path = 'provisioning') =>
  schemaProblems(schemaOf('node.schema.json').properties.provisioning, provisioning, path);

/**
 * A node of the fleet as the bare-metal configuration reads it.
 * @typedef {{nodeId: string, provisioning?: object, role?: string, lifecycle?: string, capabilities?: string[],
 *   managementHost?: string}} FleetEntry
 * @memberof BaremetalConfig
 */

/**
 * The boot section of an NFS-root node: its adapter, how its firmware gets an address, its TFTP directory, and the TFTP
 * server. That server is the boot service of the policy at `maas.tftpAddress`, else at its management address. It is
 * never the authority address of a command. The firmware pin stays in the profile, where the boot service reads it.
 * @param {{nodeId: string, provisioning: object, deployment: object, profile: object, fleet: FleetEntry[]}} params
 * @returns {object}
 * @memberof BaremetalConfig
 */
const bootSectionOf = ({ nodeId, provisioning, deployment, profile, fleet }) => {
  const { bootService = '', tftpAddress } = deployment.maas;
  const networkMode = provisioning.boot?.networkMode ?? 'dhcp';
  const address = tftpAddress ?? fleet.find((entry) => entry.nodeId === bootService)?.managementHost ?? '';
  const { subnet, gateway } = deployment.network;
  const host = staticAddressOf({ address: provisioning.network.managementAddress ?? '', network: deployment.network });
  return {
    adapter: profile.boot.adapter,
    hardware: profile.boot.hardware ?? [],
    networkMode,
    staticNetwork:
      networkMode === 'static'
        ? { address: host.address, netmask: host.netmask, gateway: cidrContains(subnet, address) ? '' : gateway }
        : null,
    tftpPrefix: `${tftpNodeDirectoryOf(nodeId)}/`,
    service: { nodeId: bootService, address },
  };
};

/**
 * Why the services an NFS-root node needs at each boot are not ready to name in a plan; empty when they are. The NFS
 * target is a permitted worker in service with the capability `nfs-root-storage`, on its own management address. The
 * boot service and the MAAS controller hold the capability `baremetal-provisioning`.
 * @param {{nodeId: string, provisioning: object, deployment: object, fleet: FleetEntry[], boot: object}} params -
 *   `boot`: {@link bootSectionOf}.
 * @returns {string[]}
 * @memberof BaremetalConfig
 */
const nfsRootServiceProblems = ({ nodeId, provisioning, deployment, fleet, boot }) => {
  const problems = [];
  const entryOf = (id) => fleet.find((entry) => entry.nodeId === id);
  const holds = (entry, capability) => (entry.capabilities ?? []).includes(capability);
  const service = ({ id, name, capability }) => {
    const entry = entryOf(id);
    if (!entry) return problems.push(`${nodeId}: ${name} '${id}' is no node of the fleet`);
    if (id === nodeId) problems.push(`${nodeId}: ${name} is the node itself`);
    if (entry.lifecycle) problems.push(`${nodeId}: ${name} ${id} is in ${entry.lifecycle}, not in service`);
    if (!holds(entry, capability))
      problems.push(`${nodeId}: ${name} ${id} holds no ${capability} capability: its node document must assign it`);
    return problems;
  };
  const { targetNode: target, mountPoint } = provisioning.rootfs?.storage ?? {};
  if (!target) problems.push(`${nodeId}: an NFS root names its node in provisioning.rootfs.storage.targetNode`);
  else {
    if (!mountPoint)
      problems.push(
        `${nodeId}: an NFS root names its storage in provisioning.rootfs.storage.mountPoint: declare it with --configure`,
      );
    else if (!nfsStorageOf({ deployment, target, mountPoint }))
      problems.push(`${nodeId}: conf.baremetal.nfsTargets permits no NFS root on '${target}' at ${mountPoint}`);
    service({ id: target, name: 'the NFS target', capability: 'nfs-root-storage' });
    const { role, managementHost } = entryOf(target) ?? {};
    if (role && role !== 'worker') problems.push(`${nodeId}: the NFS target ${target} is a ${role}, not a worker`);
    if (role && isIP(`${managementHost ?? ''}`) !== 4)
      problems.push(`${nodeId}: the WireGuard peer of the NFS target ${target} names no IPv4 managementHost`);
  }
  const { bootService, controller } = deployment.maas;
  if (!bootService) problems.push(`${nodeId}: conf.baremetal.maas.bootService names no boot service`);
  else {
    service({ id: bootService, name: 'the boot service', capability: 'baremetal-provisioning' });
    if (isIP(boot.service.address) !== 4)
      problems.push(
        `${nodeId}: the TFTP server ${bootService} has no address: give conf.baremetal.maas.tftpAddress its LAN IPv4 address`,
      );
  }
  service({ id: controller, name: 'the MAAS controller', capability: 'baremetal-provisioning' });
  problems.push(
    ...bootNetworkProblems({ networkMode: boot.networkMode, network: deployment.network }).map(
      (problem) => `${nodeId}: ${problem}`,
    ),
  );
  return problems;
};

/**
 * Why the provisioning section of a node document is not valid against the deployment and the fleet; empty when it
 * is. Another node with one of its MACs or its management address is a conflict.
 * @param {{nodeId: string, architecture?: string, provisioning: object, deployment: object,
 *   profiles: Record<string, object>, fleet?: FleetEntry[]}} params - `architecture`: the one of the node document;
 *   `fleet`: the node documents of the fleet.
 * @returns {string[]}
 * @memberof BaremetalConfig
 */
const nodeProvisioningProblems = ({ nodeId, architecture, provisioning, deployment, profiles, fleet = [] }) => {
  const problems = provisioningSchemaProblems(provisioning, `${nodeId}.provisioning`);
  if (problems.length) return problems;
  const { workflow, workflowStatus, machine, disk, rootfs, network } = provisioning;
  if (workflow) {
    const profile = profiles[workflow];
    const { type } = profile ?? {};
    if (!deployment.profiles.includes(workflow))
      problems.push(`${nodeId} names workflow '${workflow}', which conf.baremetal does not enable`);
    if (!WORKFLOW_STATUSES.includes(workflowStatus))
      problems.push(`${nodeId} names workflow '${workflow}' with no workflowStatus ${WORKFLOW_STATUSES.join(' or ')}`);
    if (type && architecture && architecture !== profile.architecture)
      problems.push(`${nodeId} is ${architecture}, its workflow '${workflow}' is ${profile.architecture}`);
    if (type === 'iso-ram' && workflowStatus === 'verified' && disk?.action !== 'wipe-and-install')
      problems.push(`${nodeId}: an iso-ram install needs the explicit disk.action wipe-and-install of its document`);
    if (type === 'iso-ram' && (rootfs || provisioning.boot))
      problems.push(`${nodeId}: an iso-ram install has no provisioning.rootfs and no provisioning.boot`);
    if (type === 'chroot-container') {
      if (disk)
        problems.push(
          `${nodeId}: an NFS root has no local disk, its state is on the NFS target: remove provisioning.disk`,
        );
      const boot = bootSectionOf({ nodeId, provisioning, deployment, profile, fleet });
      problems.push(...bootMachineProblems({ boot, model: machine.model }).map((problem) => `${nodeId}: ${problem}`));
      if (workflowStatus === 'verified')
        problems.push(...nfsRootServiceProblems({ nodeId, provisioning, deployment, fleet, boot }));
    }
  } else if (workflowStatus) problems.push(`${nodeId} names a workflowStatus and no workflow`);
  if (new Set(machine.macAddresses).size !== machine.macAddresses.length)
    problems.push(`${nodeId} names one MAC address twice`);
  for (const other of fleet.filter((entry) => entry.nodeId !== nodeId && entry.provisioning)) {
    for (const mac of machine.macAddresses)
      if ((other.provisioning.machine?.macAddresses ?? []).includes(mac))
        problems.push(`${mac} is a MAC of ${nodeId} and of ${other.nodeId}`);
    if (network.managementAddress && other.provisioning.network?.managementAddress === network.managementAddress)
      problems.push(`${network.managementAddress} is the management address of ${nodeId} and of ${other.nodeId}`);
    if (machine.maasSystemId && other.provisioning.machine?.maasSystemId === machine.maasSystemId)
      problems.push(`MAAS machine ${machine.maasSystemId} is ${nodeId} and ${other.nodeId}`);
  }
  return problems;
};

/**
 * What an operator must know about a valid NFS-root configuration before a plan.
 * @param {{deployment: object, boot: object, fleet: FleetEntry[]}} params
 * @returns {string[]}
 */
const nfsRootWarnings = ({ deployment, boot, fleet }) => {
  const { nodeId, address } = boot.service;
  const warnings = [];
  if (fleet.find((entry) => entry.nodeId === nodeId)?.role === 'workstation')
    warnings.push(
      `the TFTP server is the workstation ${nodeId} (${address}): the node starts only while it is on, at this address`,
    );
  if (deployment.network.dhcpAuthority === 'external')
    warnings.push(
      `the DHCP server of ${deployment.network.subnet} is external: ${nodeId} answers the UEFI network boot of the ` +
        'declared nodes only',
    );
  return warnings;
};

/**
 * The effective bare-metal configuration of one node, with the layer each value comes from, its warnings, and the
 * digests of the three layers that a signed plan binds. It throws when a layer is not valid.
 * @param {{nodeId: string, architecture?: string, provisioning: object, deployment: object,
 *   profiles: Record<string, object>, fleet?: object[]}} params - Those of {@link nodeProvisioningProblems}.
 * @returns {{profileId: string, config: object, sources: Record<string, string>, warnings: string[], digests: object}}
 * @memberof BaremetalConfig
 */
const resolveNodeConfig = ({ nodeId, architecture, provisioning, deployment, profiles, fleet = [] }) => {
  const problems = nodeProvisioningProblems({ nodeId, architecture, provisioning, deployment, profiles, fleet });
  if (!problems.length && !provisioning.workflow) problems.push(`${nodeId} names no provisioning.workflow profile`);
  if (problems.length) throw new Error(`[baremetal] ${problems.join('; ')}`);
  const profileId = provisioning.workflow;
  const profile = profiles[profileId];
  const { machine, disk, network: nodeNetwork } = provisioning;
  const pick = (name) => (deployment.system?.[name] ? 'deployment' : 'profile');
  const address = nodeNetwork.managementAddress ?? '';
  const nfsRoot = profile.type === 'chroot-container';
  const { targetNode: target = '', mountPoint } = provisioning.rootfs?.storage ?? {};
  const storage = nfsRoot ? nfsStorageOf({ deployment, target, mountPoint }) : null;
  const boot = nfsRoot ? bootSectionOf({ nodeId, provisioning, deployment, profile, fleet }) : null;
  const config = {
    workflow: {
      id: profileId,
      status: provisioning.workflowStatus,
      type: profile.type,
      trustProfile: trustProfileOf(profile.type, deployment.network.isolation),
    },
    architecture: profile.architecture,
    os: profile.os,
    storage:
      profile.type === 'iso-ram'
        ? {
            policy: profile.storage.selectionPolicy,
            action: disk?.action ?? '',
            autoSelect: true,
            onAmbiguous: profile.storage.onAmbiguous,
            device: disk?.byId ?? '',
            layout: 'gpt-xfs',
          }
        : null,
    rootfs: nfsRoot
      ? {
          ...profile.rootfs,
          storage: {
            kind: 'nfs',
            nodeId: target,
            address: fleet.find((entry) => entry.nodeId === target)?.managementHost ?? '',
            runtimeBytes: RUNTIME_IMAGE_BYTES,
            ...storage,
          },
        }
      : null,
    ...(nfsRoot ? { boot } : {}),
    system: {
      timezone: deployment.system?.timezone ?? profile.system.timezone,
      keyboard: deployment.system?.keyboard ?? profile.system.keyboard,
    },
    controller: {
      nodeId: deployment.maas.controller,
      bootstrapHttpServerPort: deployment.maas.bootstrapHttpServerPort,
    },
    machine: {
      macAddresses: [...machine.macAddresses],
      maasSystemId: machine.maasSystemId ?? '',
      ...(nfsRoot ? { model: machine.model ?? '' } : {}),
    },
    network: {
      macAddress: machine.macAddresses[0] ?? '',
      subnet: deployment.network.subnet,
      ...staticAddressOf({ address, network: deployment.network }),
    },
  };
  return {
    profileId,
    config,
    sources: {
      workflow: 'node',
      'workflow.status': 'node',
      'workflow.type': 'profile',
      'workflow.trustProfile': 'profile+deployment',
      architecture: 'profile',
      os: 'profile',
      storage: profile.type === 'iso-ram' ? 'profile+node' : 'none',
      rootfs: nfsRoot ? 'profile+node' : 'none',
      ...(nfsRoot
        ? {
            'rootfs.storage.nodeId': 'node',
            'rootfs.storage.address': 'topology',
            'rootfs.storage.exportRoot': 'deployment',
            'rootfs.storage.mountPoint': 'node',
            'rootfs.storage.device': 'deployment',
            'rootfs.storage.serial': 'deployment',
            'rootfs.storage.primaryDisk': 'deployment',
            'rootfs.storage.minFreeBytes': 'deployment',
            'rootfs.storage.runtimeBytes': storage?.runtimeBytes ? 'deployment' : 'default',
            boot: 'profile',
            'boot.networkMode': provisioning.boot?.networkMode ? 'node' : 'default',
            'boot.staticNetwork': 'node+deployment',
            'boot.tftpPrefix': 'node',
            'boot.service.nodeId': 'deployment',
            'boot.service.address': deployment.maas.tftpAddress ? 'deployment' : 'topology',
          }
        : {}),
      'system.timezone': pick('timezone'),
      'system.keyboard': pick('keyboard'),
      controller: 'deployment',
      machine: 'node',
      'network.address': 'node',
      'network.subnet': 'deployment',
      'network.gateway': 'deployment',
      'network.dnsServers': 'deployment',
    },
    warnings: nfsRoot ? nfsRootWarnings({ deployment, boot, fleet }) : [],
    digests: { profile: digestOf(profile), deployment: digestOf(deployment), node: digestOf(provisioning) },
  };
};

export {
  BAREMETAL_CONF_EXAMPLE,
  BAREMETAL_CONF_PATH,
  PROFILE_ROOT,
  SCHEMA_ROOT,
  WORKFLOW_STATUSES,
  deploymentProblems,
  deploymentWith,
  nfsStorageOf,
  nodeProvisioningProblems,
  profileProblems,
  provisioningSchemaProblems,
  readDeploymentConfig,
  readWorkflowProfiles,
  resolveNodeConfig,
  trustProfileOf,
  withFleetDeclaration,
  writeDeploymentConfig,
};
