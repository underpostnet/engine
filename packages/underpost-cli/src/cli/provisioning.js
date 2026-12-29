/**
 * The operator commands that prepare a node from the root-workstation authority: its declaration, its resolved plan,
 * and for an NFS root the storage of its NFS target and the reconciliation of its shared infrastructure. Each one shows
 * its changes, and `--apply` makes them. The signed lifecycle of the node is in `commissioning.js`.
 * @module packages/underpost-cli/src/cli/provisioning.js
 * @namespace UnderpostProvisioning
 */

import fs from 'fs-extra';
import nodePath from 'node:path';
import os from 'node:os';
import dotenv from 'dotenv';
import { shellArgumentFactory } from '@underpostnet/runtime/process';
import Underpost from '../index.js';
import { authContext, masterKeyOf, nodeConnection } from './auth.js';
import {
  bootStatusRequestOf,
  controllerNodeOf,
  nfsRootHostsOf,
  provisioningFleetOf,
  resolvedNodeOf,
  signedReleaseOf,
  stageRequest,
  storageArgsOf,
  targetStatusRequestOf,
} from './commissioning.js';
import { readClusterConf } from './namespace.js';
import {
  csvFactory,
  hubHostResolve,
  nodeInService,
  peerRecordOf,
  readNodeConfig,
  readNodeIdentity,
  readTopology,
  writeNodeIdentity,
} from './wireguard.js';
import { bindingsOf } from '../server/auth/policy.js';
import {
  BAREMETAL_CONF_PATH,
  deploymentProblems,
  nfsStorageOf,
  readDeploymentConfig,
  readWorkflowProfiles,
  resolveNodeConfig,
  withFleetDeclaration,
  writeDeploymentConfig,
} from '../server/provisioning/baremetal-config.js';
import { CLUSTER_GROUP_OF_ROLE, HOST_PROFILES, STORAGE_POLICY } from '../server/provisioning/node-provisioning-spec.js';
import { HYPERVISOR_PROFILE } from '../server/hypervisor/hypervisor-profile.js';
import {
  HYPERVISOR_CONF_PATH,
  declareHypervisor,
  readTopologyConf,
  topologyProblems,
  writeTopologyConf,
} from '../server/hypervisor/topology.js';
import { nfsRootPathsOf } from '../server/provisioning/nfs-root.js';
import { storageInventory, storagePlanOf } from '../server/provisioning/nfs-storage-device.js';
import {
  bindingGapsOf,
  capabilitiesOf,
  deploymentOf,
  requiredBindingsOf,
  storageIntentProblems,
  storagePolicyOf,
} from '../server/provisioning/provisioning-intent.js';
import { canonicalJson } from '../server/runtime/canonical-json.js';

/** The host profile of a node with no other declaration. */
const DEFAULT_PROFILE = 'kubeadm-worker';

/** The options of `--configure` that only a hypervisor takes, with their flags. */
const HYPERVISOR_OPTIONS = Object.freeze({
  clusterId: '--cluster-id',
  vmRole: '--vm-role',
  vmRemove: '--vm-remove',
  vmResources: '--vm-resources',
});

/** The options of `--configure` that one workflow type takes, with their flags. */
const TYPE_OPTIONS = Object.freeze({
  'iso-ram': { diskAction: '--disk-action', diskById: '--disk-by-id' },
  'chroot-container': {
    model: '--model',
    bootService: '--boot-service',
    tftpAddress: '--tftp-address',
    nfsTarget: '--nfs-target',
    nfsPrimaryDiskMount: '--nfs-primary-disk-mount',
    nfsDevice: '--nfs-device',
    nfsSerial: '--nfs-serial',
    nfsMountPoint: '--nfs-mount-point',
    networkMode: '--network-mode',
  },
});

const refusal = (message) => Object.assign(new Error(`[baremetal] ${message}`), { expected: true });

const print = (value) => {
  console.log(JSON.stringify(value, null, 2));
  return value;
};

/** Runs `work` with a scratch directory that it does not keep. */
const withScratch = async (work) => {
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-provisioning-'));
  try {
    return await work(scratch);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
};

/** The accounts of the fleet administrators: each `break-glass` binding of a policy, one time. */
const operatorsOf = (policy) => {
  const held = bindingsOf(policy).filter(
    ({ privilege, status }) => privilege === 'break-glass' && status !== 'revoked',
  );
  return [...new Map(held.map(({ principalId, unixUsername: user }) => [principalId, { principalId, user }])).values()];
};

/**
 * The grants that a node and its hosts need, and those that the policy of this host lacks. A host with no verified
 * policy reports the requirements only.
 * @param {{nodeId: string, role?: string, controller: string, bootService?: string, nfsTarget?: string}} hosts
 * @returns {{policy: string, required: object[], missing: object[]|null}}
 * @memberof UnderpostProvisioning
 */
const bindingsFor = ({ nodeId, role, controller, bootService, nfsTarget }) => {
  const { verified } = authContext();
  const policy = verified.state === 'verified' ? verified.policy : null;
  const required = requiredBindingsOf({
    nodeId,
    role,
    authorityId: policy?.authority.nodeId ?? readNodeIdentity().nodeName,
    controlNodeId: readClusterConf()?.production?.groups?.control?.[0] ?? '',
    controller,
    bootService,
    nfsTarget,
    operators: policy ? operatorsOf(policy) : [],
  });
  return { policy: verified.state, required, missing: policy ? bindingGapsOf({ policy, required }) : null };
};

/** The values of a document by the path of their field; a list is one value. */
const fieldsOf = (value, path = '') =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.entries(value).flatMap(([key, held]) => fieldsOf(held, path ? `${path}/${key}` : key))
    : [[path, value ?? null]];

/** The fields that differ between two versions of one document, for a preview. */
const changeOf = (document, before, after) => {
  const held = Object.fromEntries(fieldsOf(before ?? {}));
  const next = Object.fromEntries(fieldsOf(after));
  const fields = [...new Set([...Object.keys(held), ...Object.keys(next)])]
    .filter((path) => canonicalJson(held[path] ?? null) !== canonicalJson(next[path] ?? null))
    .map((path) => ({ ...(path ? { path } : {}), before: held[path] ?? null, after: next[path] ?? null }));
  return fields.length ? [{ document, fields }] : [];
};

/**
 * The disks of an NFS target that has no grant of its storage yet: a read-only CLI request of the fleet sync.
 * @param {string} target
 * @returns {Promise<object>} The `storageInventory` of the target.
 */
const targetInventoryOf = async (target) => {
  if (target === readNodeIdentity().nodeName) return storageInventory();
  const connection = nodeConnection({ node: target, user: 'root' });
  if (!connection) throw refusal(`no linked key of the root binding reaches ${target}: link the fleet-sync key`);
  const answer = await Underpost.ssh.runRequest({
    action: 'cli',
    args: { argv: ['baremetal', '--storage-inspect'] },
    remote: true,
    host: connection.host,
    user: connection.user,
    silent: true,
  });
  try {
    return JSON.parse(answer);
  } catch {
    throw refusal(`${target} printed no inventory: sync this CLI to it with node bin wireguard --sync`);
  }
};

/**
 * The management address that MAAS gives a new node: the reservation of its MAC, else the first free address of the
 * pool of `conf.baremetal.json`. It reserves nothing: `--maas-reconcile` or `--infra-reconcile` does with `--apply`.
 */
const reservableAddressOf = async ({ nodeId, workflow, macAddress, deployment }) => {
  const { problems, address } = await Underpost.baremetal.machineInventory({
    nodeId,
    deployment,
    machine: {
      inService: false,
      macAddresses: [macAddress],
      maasSystemId: '',
      architecture: '',
      workflow,
      address: '',
      addressSource: '',
      requestedMac: '',
      requestedAddress: '',
    },
  });
  if (problems.length) throw refusal(`MAAS gives ${nodeId} no address: ${problems.join('; ')}`);
  return address;
};

/**
 * The text of a values file with the values of a node: each other line stays. The file of another node is refused.
 * @param {{file: string, values: Record<string, string>}} params - `values`: shell variables, with the node id in `NODE`.
 * @returns {string}
 */
const valuesTextOf = ({ file, values }) => {
  const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const { NODE: held } = dotenv.parse(text);
  if (held && held !== values.NODE)
    throw refusal(`${file} holds the values of ${held}: give ${values.NODE} its own file`);
  const kept = text.split('\n').filter((line) => line && !Object.hasOwn(values, line.split('=')[0].trim()));
  const lines = Object.entries(values).map(([name, value]) => `${name}=${shellArgumentFactory(value)}`);
  return `${[...kept, ...lines].join('\n')}\n`;
};

/**
 * The storage of the NFS root of an intent, with its policy on the NFS target. With `nfsPrimaryDiskMount` it reads the
 * disk from the target. A node in service keeps the storage that has its state.
 * @param {{nodeId: string, node: object, options: object, held: object, others: object[],
 *   inventoryOf: Function}} params - `held`: the deployment policy; `others`: the other nodes of the fleet.
 * @returns {Promise<object>} {@link storagePolicyOf}.
 */
const nfsRootStorageOf = async ({ nodeId, node, options, held, others, inventoryOf }) => {
  const { nfsTarget } = options;
  const storages = held.nfsTargets?.[nfsTarget];
  const users = others
    .map((entry) => ({ nodeId: entry.nodeId, ...entry.provisioning?.rootfs?.storage }))
    .filter(({ targetNode }) => targetNode === nfsTarget);
  const intent = storageIntentProblems({ options, held: storages, users });
  if (intent.length) throw refusal(intent.join('; '));
  const inventory = options.nfsPrimaryDiskMount ? await inventoryOf(nfsTarget) : null;
  const storage = storagePolicyOf({ options, held: storages, inventory });
  const bound = node.provisioning?.rootfs?.storage;
  if (
    node.role &&
    nodeInService(node) &&
    bound &&
    (bound.targetNode !== nfsTarget || bound.mountPoint !== storage.mountPoint)
  )
    throw refusal(
      `${nodeId} is in service with its state on ${bound.targetNode} at ${bound.mountPoint}: it stays there`,
    );
  const blockers = inventory ? storagePlanOf({ inventory, storage }).blockers : [];
  if (blockers.length) throw refusal(`the storage of ${nfsTarget} is not usable: ${blockers.join('; ')}`);
  return storage;
};

/** Refuses the install of a disk that the operator does not approve, or that has the system of a node in service. */
const assertInstallApproved = ({ nodeId, node, options }) => {
  const held = node.provisioning?.disk ?? {};
  const { action } = STORAGE_POLICY;
  const disk = { action: options.diskAction || held.action, byId: options.diskById || held.byId };
  if (disk.action !== action)
    throw refusal(`give --disk-action ${action}: the install erases the internal disk of ${nodeId}`);
  if (node.role && nodeInService(node) && (disk.action !== held.action || disk.byId !== held.byId))
    throw refusal(`${nodeId} is in service, and its disk holds its system: give a new machine its own node id`);
};

/**
 * `--configure`: declares a worker one time. From the workflow profile, the machine and the hosts of an NFS root, it
 * derives the deployment policy, the peer and the document of the node, the capabilities of its hosts, its cluster group
 * and the grants of the policy. An `iso-ram` profile needs the approval to erase the disk. With no `managementIp` it
 * takes an address from MAAS. It refuses a declaration that contradicts itself before it writes. With `--apply` it writes
 * each document that changes, one declaration at a time; a second run changes nothing.
 * @param {string} nodeId
 * @param {object} options - `workflow`, `peerId`, `provisioningMac`, `managementIp`, `valuesFile`, `masterKey`, `apply`,
 *   and the ones of its workflow type in {@link TYPE_OPTIONS}.
 * @param {{inventoryOf?: Function, addressOf?: Function}} [reads] - {@link targetInventoryOf} and
 *   {@link reservableAddressOf}.
 * @returns {Promise<object>} The changes, the resolved values, the missing grants and the next commands.
 * @memberof UnderpostProvisioning
 */
const configure = (nodeId, options = {}, reads = {}) => {
  const run = () => declareNode(nodeId, options, reads);
  return options.apply === true ? withFleetDeclaration(run) : run();
};

/**
 * The host profile of a declaration: the given one, else the one of the role that the node has. A node in service and a
 * hypervisor with VMs keep their profile.
 */
const hostProfileOf = ({ nodeId, node, options, nfsRoot }) => {
  const held = Object.keys(HOST_PROFILES).find((name) => HOST_PROFILES[name].role === node.role);
  const profile = options.hostProfile || held || DEFAULT_PROFILE;
  if (!HOST_PROFILES[profile])
    throw refusal(`--host-profile takes ${Object.keys(HOST_PROFILES).join(' or ')}, not '${profile}'`);
  if (held && held !== profile && nodeInService(node))
    throw refusal(`${nodeId} is in service as ${held}: take it out of service with --unenroll before it changes`);
  if (profile !== HYPERVISOR_PROFILE) {
    const foreign = Object.keys(HYPERVISOR_OPTIONS).filter((name) => options[name]);
    if (foreign.length)
      throw refusal(
        `the host profile ${profile} takes no ${foreign.map((name) => HYPERVISOR_OPTIONS[name]).join(', ')}`,
      );
    if (readTopologyConf().hypervisors[nodeId])
      throw refusal(`${nodeId} has VMs in ${HYPERVISOR_CONF_PATH}: remove them before it becomes a ${profile}`);
  } else if (nfsRoot) throw refusal(`a ${HYPERVISOR_PROFILE} host needs an installed disk: give an iso-ram workflow`);
  return profile;
};

/** The resources that `--vm-resources` gives: `<vm>=<cpus>,<memoryMiB>,<diskGiB>`, separated by a semicolon. */
const resourcesOf = (value) =>
  Object.fromEntries(
    `${value ?? ''}`
      .split(';')
      .filter(Boolean)
      .map((entry) => {
        const [, id, cpus, memoryMiB, diskGiB] = /^([a-z0-9-]+)=(\d+),(\d+),(\d+)$/.exec(entry.trim()) ?? [];
        if (!id) throw refusal(`--vm-resources takes <vm>=<cpus>,<memoryMiB>,<diskGiB>, not '${entry}'`);
        return [id, { cpus: Number(cpus), memoryMiB: Number(memoryMiB), diskGiB: Number(diskGiB) }];
      }),
  );

/**
 * The VMs of a hypervisor in the topology document, the WireGuard peers that they lack and the peers of the VMs that
 * leave. A VM is its own peer, with no key until it makes one.
 * @returns {{conf: object, peers: string[], dropped: string[], changes: object[]}}
 */
const machinesDeclarationOf = ({ nodeId, options, topology, hubHost, record, groups, left, deployment }) => {
  const held = readTopologyConf();
  const nodes = [
    ...provisioningFleetOf()
      .filter((entry) => entry.nodeId !== nodeId)
      .map((entry) => readNodeConfig(entry.nodeId)),
    record.node,
  ];
  const conf = declareHypervisor({
    conf: held,
    nodeId,
    clusterId: options.clusterId,
    roles: csvFactory(options.vmRole),
    remove: csvFactory(options.vmRemove),
    resources: resourcesOf(options.vmResources),
    taken: [
      ...nodes.flatMap(({ nodeName, kubernetesNodeName }) => [nodeName, kubernetesNodeName]),
      // A peer with no key and no address in the LAN is free for the VM of its name.
      ...topology[hubHost].peers.filter((peer) => peer.publicKey || peer.managementHost).map(({ id }) => id),
    ],
  });
  const problems = topologyProblems({
    conf,
    nodes,
    groups: Object.fromEntries(
      Object.entries(groups).map(([name, members]) => [
        name,
        left.includes(name) ? members.filter((member) => member !== nodeId) : members,
      ]),
    ),
    managementSubnet: deployment.network?.subnet ?? '',
  });
  if (problems.length) throw refusal(`the topology of ${nodeId} is not valid: ${problems.join('; ')}`);
  const peerOf = (id) => topology[hubHost].peers.find((peer) => peer.id === id);
  const peers = Object.keys(conf.machines).filter((id) => conf.machines[id].hypervisor === nodeId && !peerOf(id));
  const dropped = Object.keys(held.machines).filter((id) => !conf.machines[id] && peerOf(id));
  const { nextHub: hub } = record;
  // Each peer takes the next free tunnel address.
  let next = { ...topology, [hubHost]: { ...hub, peers: hub.peers.filter(({ id }) => !dropped.includes(id)) } };
  const changes = peers.flatMap((peerAdd) => {
    const { peer, nextHub } = peerRecordOf({ options: { peerAdd, buildConf: true }, topology: next, hubHost });
    next = { ...next, [hubHost]: nextHub };
    return changeOf(`peer ${peerAdd}`, undefined, peer);
  });
  return {
    conf,
    peers,
    dropped,
    changes: [
      ...changeOf(HYPERVISOR_CONF_PATH, held, conf),
      ...dropped.flatMap((id) => changeOf(`peer ${id}`, peerOf(id), undefined)),
      ...changes,
    ],
  };
};

const declareNode = async (nodeId, options, { inventoryOf = targetInventoryOf, addressOf = reservableAddressOf }) => {
  if (!nodeId) throw refusal('--configure names a node: baremetal <node-id> --configure');
  const profiles = readWorkflowProfiles();
  const node = readNodeConfig(nodeId);
  const workflow = options.workflow || node.provisioning?.workflow || '';
  const type = profiles[workflow]?.type;
  if (!type)
    throw refusal(`--configure needs a workflow profile: give --workflow ${Object.keys(profiles).join(' or ')}`);
  const foreign = Object.keys(TYPE_OPTIONS)
    .filter((other) => other !== type)
    .flatMap((other) => Object.entries(TYPE_OPTIONS[other]))
    .filter(([name]) => options[name])
    .map(([, flag]) => flag);
  if (foreign.length) throw refusal(`the ${type} profile ${workflow} takes no ${foreign.join(', ')}`);
  const nfsRoot = type === 'chroot-container';
  const profile = hostProfileOf({ nodeId, node, options, nfsRoot });
  const { role } = HOST_PROFILES[profile];
  const { bootService, tftpAddress, nfsTarget, valuesFile } = options;
  const held = readDeploymentConfig({ profiles });
  const others = provisioningFleetOf().filter((entry) => entry.nodeId !== nodeId);
  const macAddress =
    `${options.provisioningMac ?? ''}`.split(',')[0].trim().toLowerCase() ||
    node.provisioning?.machine?.macAddresses?.[0];
  if (!macAddress) throw refusal('give --provisioning-mac <mac>: MAAS shows it in Machines → Discovered');
  if (valuesFile) valuesTextOf({ file: valuesFile, values: { NODE: nodeId } });
  if (!nfsRoot) assertInstallApproved({ nodeId, node, options });
  const storage = nfsRoot ? await nfsRootStorageOf({ nodeId, node, options, held, others, inventoryOf }) : null;
  const deployment = deploymentOf(held, { workflow, bootService, tftpAddress, nfsTarget, storage });
  const managementHost =
    options.managementIp ||
    node.provisioning?.network?.managementAddress ||
    (await addressOf({ nodeId, workflow, macAddress, deployment }));
  const topology = readTopology();
  const hubHost = hubHostResolve({ topology, hubHost: node.hubHost });
  const peerAdd = node.peerId || options.peerId || nodeId;
  const peerOptions = {
    peerAdd,
    hubHost,
    buildConf: true,
    publicKey: topology[hubHost]?.peers.find(({ id }) => id === peerAdd)?.publicKey,
    managementHost,
    nodeName: nodeId,
    nodeRole: role,
    nodeCapabilities: HOST_PROFILES[profile].capabilities,
    provisioningWorkflow: workflow,
    provisioningDiskAction: options.diskAction,
    provisioningDiskById: options.diskById,
    provisioningModel: options.model,
    provisioningNfsTarget: nfsTarget,
    provisioningNfsMountPoint: storage?.mountPoint,
    provisioningNetworkMode: options.networkMode,
    provisioningMac: options.provisioningMac,
  };
  const record = peerRecordOf({ options: peerOptions, topology, hubHost, deployment });
  const hosts = {
    nodeId,
    role,
    controller: deployment.maas.controller,
    ...(nfsRoot ? { bootService: deployment.maas.bootService, nfsTarget } : {}),
  };
  const documents = Object.entries(capabilitiesOf(hosts)).map(([id, needed]) => {
    const current = readNodeConfig(id);
    return {
      id,
      current,
      next: { ...current, capabilities: [...new Set([...current.capabilities, ...needed])].sort() },
    };
  });
  const fleet = [
    ...others.map((entry) => ({
      ...entry,
      capabilities: documents.find(({ id }) => id === entry.nodeId)?.next.capabilities ?? entry.capabilities,
    })),
    {
      nodeId,
      role: record.node.role,
      lifecycle: record.node.lifecycle,
      capabilities: record.node.capabilities,
      managementHost: record.peer.managementHost,
      provisioning: record.node.provisioning,
    },
  ];
  const { architecture, provisioning } = record.node;
  const problems = deploymentProblems(deployment, profiles);
  if (problems.length) throw refusal(`the declaration of ${nodeId} is not valid: ${problems.join('; ')}`);
  const { warnings } = resolveNodeConfig({ nodeId, architecture, provisioning, deployment, profiles, fleet });

  const groups = readClusterConf()?.production?.groups ?? {};
  const group = CLUSTER_GROUP_OF_ROLE[role] ?? '';
  // A host is in the node group of its role only.
  const left = Object.keys(groups).filter((name) => name !== group && groups[name].includes(nodeId));
  const joined = group && !groups[group]?.includes(nodeId) ? [group] : [];
  const vms =
    profile === HYPERVISOR_PROFILE
      ? machinesDeclarationOf({ nodeId, options, topology, hubHost, record, groups, left, deployment })
      : null;
  const grants = bindingsFor(hosts);
  const changes = [
    ...changeOf(BAREMETAL_CONF_PATH, held, deployment),
    ...changeOf(
      `peer ${peerAdd}`,
      topology[hubHost].peers.find(({ id }) => id === peerAdd),
      record.peer,
    ),
    ...changeOf(`node ${nodeId}`, node.role ? node.provisioning : null, provisioning),
    ...documents.flatMap(({ id, current, next }) =>
      changeOf(`capabilities of ${id}`, [...current.capabilities].sort(), next.capabilities),
    ),
    ...(node.role
      ? [
          ...changeOf(`role of ${nodeId}`, node.role, role),
          ...changeOf(`architecture of ${nodeId}`, node.architecture, architecture),
        ]
      : []),
    ...changeOf(
      `capabilities of ${nodeId}`,
      [...(node.capabilities ?? [])].sort(),
      [...record.node.capabilities].sort(),
    ),
    ...joined.flatMap((name) =>
      changeOf(`cluster group ${name}`, groups[name] ?? [], [...(groups[name] ?? []), nodeId]),
    ),
    ...left.flatMap((name) =>
      changeOf(
        `cluster group ${name}`,
        groups[name],
        groups[name].filter((member) => member !== nodeId),
      ),
    ),
    ...(vms?.changes ?? []),
  ];
  const values = {
    NODE: nodeId,
    NODE_ADDRESS: managementHost,
    MAC: macAddress,
    ...(storage
      ? {
          TARGET: nfsTarget,
          DEVICE: storage.device,
          SERIAL: storage.serial,
          NFS_MOUNT: storage.mountPoint,
          NFS_NODE_DIRECTORY: nfsRootPathsOf({ exportRoot: storage.exportRoot, nodeId }).base,
        }
      : {}),
  };
  const apply = options.apply === true;
  if (apply) {
    // A missing key or an unverified policy stops the run before the first write.
    if (grants.missing === null)
      throw refusal(`the policy of this host is ${grants.policy}: run --apply as the authority`);
    if (grants.missing.length) masterKeyOf(authContext().verified.paths, options);
    if (canonicalJson(held) !== canonicalJson(deployment)) writeDeploymentConfig(deployment);
    Underpost.wireguard.peerAdd(peerOptions);
    for (const { next } of documents) writeNodeIdentity(next);
    for (const name of left) Underpost.namespace.assignNode({ record: nodeId, group: name, remove: true, apply });
    for (const name of joined) Underpost.namespace.assignNode({ record: nodeId, group: name, apply });
    if (vms) {
      // The document still names a VM whose peer is gone, so a run that stops here repeats.
      for (const peerRemove of vms.dropped) Underpost.wireguard.peerRemove({ peerRemove, hubHost, buildConf: true });
      writeTopologyConf(vms.conf);
      for (const peerAdd of vms.peers) Underpost.wireguard.peerAdd({ peerAdd, hubHost, buildConf: true });
    }
    if (grants.missing.length) Underpost.auth.convergeBindings(grants.missing, options);
    if (valuesFile) fs.outputFileSync(valuesFile, valuesTextOf({ file: valuesFile, values }), { mode: 0o600 });
  }
  const send = 'commit and push engine-private';
  const remote = [...new Set([hosts.controller, hosts.bootService, nfsTarget])].filter(
    (id) => id !== readNodeIdentity().nodeName,
  );
  return print({
    nodeId,
    applied: apply,
    warnings,
    values,
    changes,
    grants: grants.missing ?? grants.required,
    next: !apply
      ? ['run the same command with --apply']
      : nfsRoot
        ? [
            send,
            `node bin wireguard --sync --config-only --nodes ${remote.join(',')}`,
            `node bin baremetal ${nodeId} --infra-reconcile --apply`,
          ]
        : vms && node.sshHostKeys?.length
          ? [
              send,
              'node bin wireguard --sync --config-only',
              `node bin baremetal ${nodeId} --topology-reconcile --apply --approve-hub-change`,
            ]
          : [
              `node bin baremetal ${nodeId} --maas-reconcile --apply`,
              send,
              'node bin wireguard --sync --config-only',
              `node bin baremetal ${nodeId} --ipxe-build-iso .`,
            ],
  });
};

/**
 * The resolved plan of a node: each value with its source, its warnings, and for an NFS root also the authority, the
 * paths on the NFS target, the newest signed release and plan of this host, and the capabilities and grants it needs.
 * @param {string} nodeId
 * @param {{baremetalConfig?: string}} [options]
 * @returns {object}
 * @memberof UnderpostProvisioning
 */
const resolvedPlanOf = (nodeId, options = {}) => {
  const { resolved } = resolvedNodeOf(nodeId, options);
  const { config } = resolved;
  if (config.workflow.type !== 'chroot-container') return { nodeId, ...resolved };
  const { storage } = config.rootfs;
  const hosts = {
    nodeId,
    controller: config.controller.nodeId,
    bootService: config.boot.service.nodeId,
    nfsTarget: storage.nodeId,
  };
  const { releases, state } = nfsRootPathsOf({ exportRoot: storage.exportRoot, nodeId });
  const { release, plan } = signedReleaseOf(nodeId);
  const grants = bindingsFor(hosts);
  return {
    nodeId,
    ...resolved,
    authority: { nodeId: readNodeIdentity().nodeName, policy: grants.policy },
    nfs: { releases, state, localDisk: 'none' },
    release,
    plan,
    required: { capabilities: capabilitiesOf(hosts), missingGrants: grants.missing ?? grants.required },
  };
};

/** One storage of an NFS target, as its stages take it: the one at `nfsMountPoint`, or the only one it has. */
const storageRequestOf = ({ target, options }) => {
  const deployment = readDeploymentConfig(options.baremetalConfig ? { file: options.baremetalConfig } : {});
  const mounts = Object.keys(deployment.nfsTargets?.[target] ?? {});
  if (!mounts.length)
    throw refusal(`conf.baremetal.json permits no NFS target ${target}: declare it with --configure --nfs-target`);
  const mountPoint = options.nfsMountPoint || (mounts.length === 1 ? mounts[0] : '');
  const storage = nfsStorageOf({ deployment, target, mountPoint });
  if (!storage) throw refusal(`${target} has the storages ${mounts.join(', ')}: name one with --nfs-mount-point`);
  const node = nfsTargetNodeOf(target);
  return { node, storage: storageArgsOf({ ...storage, address: node.host }) };
};

const nfsTargetNodeOf = (target) =>
  controllerNodeOf(target, { source: 'the NFS target', capability: 'nfs-root-storage' });

/** The stage of an NFS target and its answer. */
const targetStage = ({ node, scratch, ...fields }) => stageRequest({ action: 'nfs-root', node, scratch, ...fields });

/** The plan of the storage of a target, without the inventory of its other devices. */
const storageViewOf = ({ inventory, storage, serial = '' }) => {
  const { device, blockers, steps, format } = storagePlanOf({ inventory, storage, serial });
  return { device, blockers, steps, format };
};

/**
 * The storage commands of an NFS target. `--storage-inspect` lists its block devices, mounts and `/etc/fstab` entries,
 * and with no node those of this host. `--storage-prepare` shows the plan that puts the file system, the mount and the
 * directories of the policy in place; with `--apply` it runs it and never formats. `--storage-format <serial>` also
 * formats a disk of its own: its serial number is the authorization, and the target confirms its policy first.
 * @param {string} target - The node id of the NFS target.
 * @param {{storageInspect?: boolean, storagePrepare?: boolean, storageFormat?: string, nfsMountPoint?: string,
 *   apply?: boolean, baremetalConfig?: string}} options
 * @returns {Promise<object>}
 * @memberof UnderpostProvisioning
 */
const targetStorage = (target, options = {}) =>
  withScratch(async (scratch) => {
    if (options.storageInspect) {
      if (!target) return print({ target: readNodeIdentity().nodeName, ...storageInventory() });
      return print(await targetStage({ node: nfsTargetNodeOf(target), scratch, stage: 'storage-inspect' }));
    }
    if (!target) throw refusal('name the NFS target: baremetal <node-id> --storage-prepare');
    const { node, storage } = storageRequestOf({ target, options });
    const request = (stage, fields = {}) => targetStage({ node, scratch, stage, ...fields });
    if (options.storageFormat) {
      const serial = `${options.storageFormat}`;
      return print(
        await Underpost.wireguard.withConfirmation(target, () => request('storage-format', { storage, serial })),
      );
    }
    if (options.apply) return print(await request('storage-prepare', { storage }));
    const { blockers, steps, ...rest } = storageViewOf({ inventory: await request('storage-inspect'), storage });
    return print({ target, applied: false, blockers, steps, ...rest });
  });

/**
 * The steps that make the shared infrastructure of a node with an NFS root ready, in their order. Each step reads its
 * state first. `run` is present for a step that `--apply` can converge, and `blocked` names what only a person decides:
 * the format of a disk, the DHCP server of the LAN or a MAAS that is not installed.
 * @param {{nodeId: string, config: object, deployment: object, hosts: object, request: Function,
 *   inventory: Function}} params - `request`: a {@link stageRequest}; `inventory`: the MAAS entry of the node.
 * @returns {Array<{id: string, host: string, read: () => Promise<{blocked: string[], changes: string[],
 *   observed?: object}>, run?: () => Promise<*>}>}
 * @memberof UnderpostProvisioning
 */
const infrastructureSteps = ({ nodeId, config, deployment, hosts, request, inventory }) => {
  const { nfsTarget, bootService, controller } = hosts;
  const spec = {
    identity: { nodeId },
    network: config.network,
    rootfs: config.rootfs,
    hardware: { architecture: config.architecture },
    boot: config.boot,
  };
  const storage = storageArgsOf(config.rootfs.storage);
  const target = (stage, fields = {}) => request({ action: 'nfs-root', node: nfsTarget, stage, ...fields });
  const { dhcpAuthority, subnet } = deployment.network;
  return [
    {
      id: 'nfs-storage',
      host: nfsTarget.nodeName,
      read: async () => {
        const { device, blockers, steps, format } = storageViewOf({
          inventory: await target('storage-inspect'),
          storage,
        });
        const authorize =
          `${storage.device} holds ${format.erases || 'no file system'}: format it with ` +
          `node bin baremetal ${nfsTarget.nodeName} --storage-format ${device?.serial} ` +
          `--nfs-mount-point ${storage.mountPoint}`;
        return {
          blocked: [...blockers, ...(!blockers.length && format.needed ? [authorize] : [])],
          changes: steps.filter(({ id }) => id !== 'directories').map(({ detail }) => detail),
        };
      },
      run: () => target('storage-prepare', { storage }),
    },
    {
      id: 'nfs-service',
      host: nfsTarget.nodeName,
      read: async () => {
        const { problems, freeBytes } = await request({ node: nfsTarget, ...targetStatusRequestOf(spec) });
        const { mountPoint, minFreeBytes, runtimeBytes } = config.rootfs.storage;
        return { blocked: [], changes: problems, observed: { mountPoint, freeBytes, minFreeBytes, runtimeBytes } };
      },
      run: () => target('service'),
    },
    {
      id: 'boot-service',
      host: bootService.nodeName,
      read: async () => {
        const { problems, publication } = await request({ node: bootService, ...bootStatusRequestOf(spec) });
        return { blocked: problems, changes: [], observed: publication };
      },
    },
    {
      id: 'network-boot',
      host: controller.nodeName,
      read: async () => ({
        blocked: [],
        changes: [],
        observed: {
          subnet,
          dhcpAuthority,
          networkMode: config.boot.networkMode,
          tftpServer: config.boot.service.address,
          notes: config.warnings,
        },
      }),
    },
    {
      id: 'management-address',
      host: controller.nodeName,
      read: async () => {
        if (!config.network.macAddress)
          return {
            blocked: [`${nodeId} has no MAC: give --provisioning-mac to --configure, or run --maas-reconcile`],
            changes: [],
          };
        const { problems, commands = [], address } = await inventory({ apply: false });
        return { blocked: problems, changes: commands, observed: { address } };
      },
      run: () => inventory({ apply: true }),
    },
  ];
};

/**
 * Runs the steps of {@link infrastructureSteps}. A preview reads each step. With `apply`, a step with changes runs and is
 * read again, and the first step that is blocked or does not converge stops the run: the steps after it stay
 * `not-run`, and a second run continues there.
 * @param {{steps: object[], apply: boolean}} params
 * @returns {Promise<{ready: boolean, steps: object[]}>}
 * @memberof UnderpostProvisioning
 */
const convergeSteps = async ({ steps, apply }) => {
  const shown = [];
  let stopped = false;
  for (const { id, host, read, run } of steps) {
    if (stopped) {
      shown.push({ id, host, state: 'not-run' });
      continue;
    }
    try {
      let found = await read();
      const { changes } = found;
      const pending = () => !found.blocked.length && found.changes.length > 0;
      if (apply && run && pending()) {
        await run();
        found = await read();
      }
      const state = found.blocked.length ? 'blocked' : pending() ? 'change' : 'ready';
      shown.push({
        id,
        host,
        state,
        ...found,
        ...(apply && state === 'ready' && changes.length ? { applied: changes } : {}),
      });
    } catch (error) {
      shown.push({ id, host, state: 'failed', error: error.message });
    }
    stopped = apply && shown.at(-1).state !== 'ready';
  }
  return { ready: shown.every(({ state }) => state === 'ready'), steps: shown };
};

/**
 * `--infra-reconcile`: brings the shared infrastructure of a node with an NFS root to its declared state, in one order:
 * the storage and the NFS service of the target, the TFTP server, the network boot, and the reserved address. It turns
 * no DHCP server on and formats no disk. One `--apply` runs at a time.
 * @param {string} nodeId
 * @param {{apply?: boolean, baremetalConfig?: string}} options
 * @returns {Promise<object>}
 * @memberof UnderpostProvisioning
 */
const reconcileInfrastructure = (nodeId, options = {}) => {
  const run = () => withScratch((scratch) => convergeInfrastructure({ nodeId, options, scratch }));
  return options.apply === true ? withFleetDeclaration(run) : run();
};

const convergeInfrastructure = async ({ nodeId, options, scratch }) => {
  if (!nodeId) throw refusal('--infra-reconcile names a node: baremetal <node-id> --infra-reconcile');
  const { deployment, resolved } = resolvedNodeOf(nodeId, options);
  if (!resolved.config.boot) throw refusal(`${nodeId} installs a disk: --infra-reconcile is for an NFS root`);
  const apply = options.apply === true;
  const steps = infrastructureSteps({
    nodeId,
    config: { ...resolved.config, warnings: resolved.warnings },
    deployment,
    hosts: nfsRootHostsOf(resolved.config),
    request: (params) => stageRequest({ scratch, ...params }),
    inventory: (params) => Underpost.baremetal.reconcileNode(nodeId, { ...options, ...params }),
  });
  const outcome = await convergeSteps({ steps, apply });
  if (!outcome.ready) process.exitCode = 1;
  return print({
    nodeId,
    applied: apply,
    ...outcome,
    next: outcome.ready
      ? `node bin baremetal ${nodeId} --nfs-build`
      : `node bin baremetal ${nodeId} --infra-reconcile --apply`,
  });
};

export {
  bindingsFor,
  configure,
  convergeSteps,
  infrastructureSteps,
  reconcileInfrastructure,
  resolvedPlanOf,
  targetStorage,
};
