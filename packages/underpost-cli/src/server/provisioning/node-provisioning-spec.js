/**
 * The Node Provisioning Contract: the one desired state of a bare-metal node that every provisioning provider reads.
 * It is derived from the documents that own each fact and is never stored as an editable copy:
 * - the resolved bare-metal configuration of the node ({@link resolveNodeConfig}): its workflow profile, the
 *   deployment policy of `conf.baremetal.json` and the `provisioning` section of its node document;
 * - `engine-private/deploy/nodes/<node>.json`: identity, role, hub and peer, SSH port and host keys, and the
 *   capabilities it assigns;
 * - `engine-private/deploy/conf.wireguard.json`: the tunnel address, the hub and the management host;
 * - `engine-private/deploy/conf.cluster.json`: the node group of the cluster environment;
 * - `engine-private/deploy/conf.identity.json`: the authority, the policy revision and the account bindings;
 * - the deployment set of the fleet: the pinned private source pair.
 * @module packages/underpost-cli/src/server/provisioning/node-provisioning-spec.js
 * @namespace NodeProvisioningSpec
 */

import crypto from 'node:crypto';
import { isIP } from 'node:net';
import { nodeCapabilitiesOf } from '@underpostnet/runtime/edge';
import { canonicalJson } from '../runtime/canonical-json.js';
import { authorityFingerprint, bindingsOf, sshPublicKeyOf } from '../auth/policy.js';
import { bootAdapterProblems, bootMachineProblems } from './boot-adapters.js';
import { rockyPackages } from './rocky-baseline.js';
import { KUBEADM_TOPOLOGY } from '../auth/executor-actions.js';
import { HYPERVISOR_DEFAULTS, HYPERVISOR_PROFILE, LXD_K3S_TOPOLOGY } from '../hypervisor/hypervisor-profile.js';
import { cidrContains } from './management-address.js';

/**
 * The format of the spec of each workflow type. Schema 6: a resolved workflow profile and a static, MAAS-reserved
 * management address. Schema 8: also the boot section, the NFS target and the hardware model of a diskless NFS root.
 */
const PROVISIONING_SCHEMAS = Object.freeze({ 'iso-ram': 6, 'chroot-container': 8 });

/** The workflow types: a Rocky install to disk, and a node-specific Rocky NFS root with its state on NFS. */
const WORKFLOW_TYPES = Object.freeze(['iso-ram', 'chroot-container']);

/** The boot trusts each workflow type can have: see {@link trustProfileOf}. */
const TRUST_PROFILES = Object.freeze({
  'iso-ram': Object.freeze(['signed-ipxe']),
  'chroot-container': Object.freeze(['isolated-network', 'restricted-lan-ip-filtered']),
});

/** The roles a bare-metal commissioning can give: a hub is a rented edge host, never installed from here. */
const COMMISSIONED_ROLES = Object.freeze(['control', 'worker', 'hypervisor', 'workstation']);

/** The host profiles that `--configure` declares, each with its role and the capabilities of its node document. */
const HOST_PROFILES = Object.freeze({
  'kubeadm-worker': Object.freeze({ role: 'worker', capabilities: Object.freeze([]) }),
  [HYPERVISOR_PROFILE]: HYPERVISOR_DEFAULTS.node,
});

/** The node group of each Kubernetes role in `conf.cluster.json`. */
const CLUSTER_GROUP_OF_ROLE = Object.freeze({ control: 'control', worker: 'workers' });

/** The Kubernetes membership operations a spec can request. */
const CLUSTER_OPERATIONS = Object.freeze(['none', 'bootstrap-control-plane', 'join-worker', 'join-control-plane']);

/**
 * The cluster topologies of the fleet, each with its machines and its Kubernetes distribution. A commissioned host
 * that requests a membership is of {@link KUBEADM_TOPOLOGY}. The VMs of a hypervisor are of {@link LXD_K3S_TOPOLOGY}
 * and come from its topology plan. Kind comes from the workstation sandbox.
 */
const CLUSTER_TOPOLOGIES = Object.freeze({
  [KUBEADM_TOPOLOGY]: Object.freeze({ machines: 'physical', distribution: 'kubeadm' }),
  [LXD_K3S_TOPOLOGY]: Object.freeze({ machines: 'lxd-vm', distribution: 'k3s' }),
  'workstation-kind': Object.freeze({ machines: 'docker', distribution: 'kind' }),
});

/**
 * The storage policy of a commissioning workflow: the installer wipes the one disk that `primary-internal-v1` of
 * `scripts/rocky-commission-lib.sh` selects, and an ambiguous selection fails before any write.
 */
const STORAGE_POLICY = Object.freeze({
  selectionPolicy: 'primary-internal-v1',
  action: 'wipe-and-install',
  autoSelect: true,
  onAmbiguous: 'fail',
});

const UID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const NODE_ID = /^[a-z0-9][a-z0-9.-]{0,252}$/;
const MAC_ADDRESS = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;
const DISK_BY_ID = /^\/dev\/disk\/by-id\/[A-Za-z0-9._:-]+$/;
const PINNED_IMAGE = /^[a-z0-9.-]+(:[0-9]+)?\/[a-z0-9._/-]+(:[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$/;
const STABLE_DEVICE = /^\/dev\/disk\/by-(id|uuid)\/[A-Za-z0-9._:-]+$/;
const HOST_PATH = /^(\/[A-Za-z0-9][A-Za-z0-9._-]*)+$/;
const IPV4 = /^((25[0-5]|2[0-4][0-9]|1?[0-9]{1,2})\.){3}(25[0-5]|2[0-4][0-9]|1?[0-9]{1,2})$/;
const INTERFACE = /^[a-z][a-z0-9]{1,14}$/;
const GPG_FINGERPRINT = /^[0-9A-F]{40}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const ARCHITECTURES = Object.freeze({ amd64: 'x86_64', arm64: 'aarch64' });

const isIPv4 = (value) => isIP(`${value ?? ''}`) === 4;
const httpsUrl = (value) => /^https:\/\/[A-Za-z0-9.-]+(:[0-9]+)?\/\S*$/.test(`${value ?? ''}`);
const digestOf = (value) =>
  crypto
    .createHash('sha256')
    .update(canonicalJson(value ?? null))
    .digest('hex');

/**
 * The membership operation of a role in the node groups, and the control-plane node it joins through: a worker joins
 * the first control node; a control node joins the first other control node, or bootstraps a cluster it is alone in.
 */
const clusterOperationOf = ({ role, nodeId, groups }) => {
  const others = (groups.control ?? []).filter((member) => member !== nodeId);
  if (role === 'worker') return { operation: 'join-worker', controlPlane: others[0] ?? '' };
  if (role === 'control')
    return others.length
      ? { operation: 'join-control-plane', controlPlane: others[0] }
      : { operation: 'bootstrap-control-plane', controlPlane: '' };
  return { operation: 'none', controlPlane: '' };
};

/**
 * The spec of one node, from its owning documents. It validates nothing: {@link provisioningSpecProblems} does.
 * @param {{nodeId: string, node: object, topology: object, groups: object, environment?: string, policy: object,
 *   policyDigest: string, resolved: object, sources: object, clusterFingerprint?: string,
 *   withoutCluster?: boolean}} sources - `node`: the node document; `topology`: `conf.wireguard.json`; `groups`: the
 *   node groups of the cluster environment; `clusterFingerprint`: the UID of `kube-system` that `conf.cluster.json`
 *   names for it; `resolved`: {@link resolveNodeConfig} output; `sources`: the deployment set (`engine`,
 *   `enginePrivate`); `withoutCluster`: the operator approved an OS and network test with no Kubernetes membership.
 * @returns {object}
 * @memberof NodeProvisioningSpec
 */
const provisioningSpecOf = ({
  nodeId,
  node = {},
  topology = {},
  groups = {},
  clusterFingerprint = '',
  environment = 'production',
  policy = null,
  policyDigest = '',
  resolved,
  sources = {},
  withoutCluster = false,
}) => {
  const { config, digests } = resolved;
  const hub = topology[`${node.hubHost ?? ''}`] ?? {};
  const peer = (hub.peers ?? []).find(({ id }) => id === node.peerId) ?? {};
  const group = Object.keys(groups).find((name) => (groups[name] ?? []).includes(nodeId)) ?? '';
  const { macAddresses } = config.machine;
  const authority = policy?.authority?.credential ?? {};
  const { packages, modules } = rockyPackages();
  const pick = ({ repository, branch, commit } = {}) => ({ repository, branch, commit });
  const membership = withoutCluster
    ? { operation: 'none', controlPlane: '' }
    : clusterOperationOf({ role: node.role, nodeId, groups });
  const nfsRoot = config.workflow.type === 'chroot-container';
  return {
    schemaVersion: PROVISIONING_SCHEMAS[config.workflow.type],
    // The SHA-256 of the canonical JSON of each source document, as this spec read it.
    provenance: {
      node: digestOf(node),
      topology: digestOf(topology),
      cluster: digestOf({ groups, fingerprint: clusterFingerprint }),
      policy: policyDigest,
      profile: digests.profile,
      deployment: digests.deployment,
      sources: digestOf(sources),
      baseline: digestOf({ packages, modules }),
    },
    identity: {
      nodeId,
      hostname: nodeId,
      role: node.role ?? '',
      capabilities: nodeCapabilitiesOf(node),
    },
    controller: { nodeId: config.controller.nodeId },
    workflow: { ...config.workflow },
    hardware: { architecture: config.architecture, macAddresses, ...(nfsRoot ? { model: config.machine.model } : {}) },
    os: {
      distribution: config.os.distribution,
      version: `${config.os.version}`,
      release: `${config.os.release}`,
      architecture: ARCHITECTURES[config.architecture] ?? '',
      bootIso: { url: config.os.bootIso?.url ?? '', sha256: config.os.bootIso?.sha256 ?? '' },
      repositories: { ...config.os.repositories },
      gpgKey: { url: config.os.gpgKey.url, fingerprint: config.os.gpgKey.fingerprint },
    },
    storage: config.storage ? { ...config.storage } : null,
    // The NFS root of a chroot-container node: its pinned image and its NFS target, which also holds its state.
    rootfs: config.rootfs ? { ...config.rootfs } : null,
    // The boot adapter, the address mode and TFTP directory, and the TFTP server of the node.
    ...(nfsRoot ? { boot: { ...config.boot } } : {}),
    // The MAAS-reserved management address, which the node configures statically.
    network: { ...config.network, dnsServers: [...config.network.dnsServers] },
    wireguard: {
      peerId: node.peerId ?? '',
      address: peer.address ?? '',
      managementHost: peer.managementHost ?? '',
      hubHost: node.hubHost ?? '',
      hubPublicKey: hub.publicKey ?? '',
      endpoint: hub.listenPort ? `${node.hubHost}:${hub.listenPort}` : '',
    },
    ssh: { port: Number(node.sshPort) || 22, hostKeys: [...(node.sshHostKeys ?? [])].sort() },
    auth: {
      authority: { fingerprint: authorityFingerprint(policy), publicKey: authority.publicKey ?? '' },
      policy: { revision: policy?.revision ?? 0, digest: policyDigest },
      bindings: bindingsOf(policy)
        .filter((binding) => binding.nodeId === nodeId && binding.status !== 'revoked')
        .map(({ principalId, unixUsername, privilege }) => ({ principalId, unixUsername, privilege }))
        .sort((a, b) => `${a.unixUsername}`.localeCompare(`${b.unixUsername}`)),
    },
    system: {
      timezone: config.system.timezone,
      keyboard: config.system.keyboard,
      ntp: [],
      // NFSv3 carries no SELinux labels: an NFS root runs with SELinux disabled.
      selinux: nfsRoot ? 'disabled' : 'enforcing',
      firewall: 'firewalld',
      packages,
      modules,
    },
    cluster: {
      environment,
      topology: membership.operation === 'none' ? '' : KUBEADM_TOPOLOGY,
      fingerprint: membership.operation === 'none' ? '' : clusterFingerprint,
      group,
      kubernetesNodeName: node.kubernetesNodeName ?? '',
      withoutCluster: Boolean(withoutCluster),
      ...membership,
    },
    sources: { engine: pick(sources.engine), enginePrivate: pick(sources.enginePrivate) },
  };
};

/**
 * The Unix accounts of the administrators of a node: the `break-glass` bindings of the policy.
 * @param {object} spec - {@link provisioningSpecOf} output.
 * @returns {string[]}
 * @memberof NodeProvisioningSpec
 */
const administratorsOf = (spec) =>
  spec.auth.bindings.filter(({ privilege }) => privilege === 'break-glass').map(({ unixUsername }) => unixUsername);

/**
 * Why a spec cannot drive a commissioning; an empty list when it can.
 * @param {object} spec - {@link provisioningSpecOf} output.
 * @returns {string[]}
 * @memberof NodeProvisioningSpec
 */
const provisioningSpecProblems = (spec) => {
  const problems = [];
  const need = (condition, problem) => condition || problems.push(problem);
  const { identity, workflow, hardware, os, storage, rootfs, boot, network } = spec;
  const { wireguard, ssh, auth, system, cluster, sources } = spec;
  need(
    Boolean(spec.schemaVersion) && spec.schemaVersion === PROVISIONING_SCHEMAS[workflow.type],
    `schemaVersion is not ${PROVISIONING_SCHEMAS[workflow.type]}`,
  );
  need(NODE_ID.test(`${identity.nodeId}`), `node id '${identity.nodeId}' is not a node name`);
  need(
    identity.hostname === identity.nodeId,
    `hostname '${identity.hostname}' is not the node id '${identity.nodeId}'`,
  );
  for (const [name, value] of Object.entries(spec.provenance ?? {}))
    need(DIGEST.test(`${value}`), `provenance.${name} is no SHA-256 digest`);
  need(
    COMMISSIONED_ROLES.includes(identity.role),
    `role '${identity.role || '(none)'}' is not commissioned here: ${COMMISSIONED_ROLES.join(', ')}`,
  );
  need(Boolean(workflow.id), 'the node document names no provisioning.workflow');
  need(
    WORKFLOW_TYPES.includes(workflow.type),
    `workflow '${workflow.id}' is of type '${workflow.type}', not ${WORKFLOW_TYPES.join(' or ')}`,
  );
  need(
    workflow.status === 'verified',
    `the workflow profile '${workflow.id}' of the node is ${workflow.status || 'unknown'}: verify its OS, image, ` +
      'repositories and install requirements, then set workflowStatus verified',
  );
  need(
    (TRUST_PROFILES[workflow.type] ?? []).includes(workflow.trustProfile),
    `trust profile '${workflow.trustProfile}' is no trust of a ${workflow.type} workflow`,
  );
  need(Boolean(ARCHITECTURES[hardware.architecture]), `architecture '${hardware.architecture}' is not supported`);
  need(hardware.macAddresses.length > 0, 'provisioning.machine.macAddresses names no MAC address');
  need(
    hardware.macAddresses.every((mac) => MAC_ADDRESS.test(mac)),
    'provisioning.machine.macAddresses holds a value that is not a MAC address',
  );
  need(
    new Set(hardware.macAddresses).size === hardware.macAddresses.length,
    'provisioning.machine.macAddresses names one MAC address twice',
  );
  need(os.distribution === 'rocky' && os.version === '9', 'the workflow installs no Rocky Linux 9 (os section)');
  need(
    httpsUrl(os.repositories.baseos) && httpsUrl(os.repositories.appstream),
    'os.repositories needs HTTPS baseos and appstream URLs',
  );
  need(
    /^9\.[0-9]{1,2}$/.test(os.release) &&
      [os.repositories.baseos, os.repositories.appstream].every(
        (url) => `${url}`.includes(`/${os.release}/`) && `${url}`.includes(`/${os.architecture}/`),
      ),
    'os.release is no Rocky 9 minor release that both repository URLs name for the architecture',
  );
  need(httpsUrl(os.gpgKey.url), 'os.gpgKey.url is not an HTTPS URL');
  need(GPG_FINGERPRINT.test(`${os.gpgKey.fingerprint}`), 'os.gpgKey.fingerprint is not a 40-digit OpenPGP fingerprint');
  if (workflow.type === 'chroot-container') {
    need(
      PINNED_IMAGE.test(`${rootfs?.image}`),
      `rootfs.image '${rootfs?.image}' is no image pinned by its @sha256: digest`,
    );
    need(INTERFACE.test(`${rootfs?.interface}`), `rootfs.interface '${rootfs?.interface}' is no interface name`);
    const adapterProblems = bootAdapterProblems(boot, hardware.architecture);
    problems.push(...(adapterProblems.length ? adapterProblems : bootMachineProblems({ boot, model: hardware.model })));
    need(
      !boot?.staticNetwork || boot.staticNetwork.address === network.address,
      'the static boot address is not the management address of the node',
    );
    const storageNode = rootfs?.storage ?? {};
    need(
      storageNode.kind === 'nfs' &&
        HOST_PATH.test(`${storageNode.exportRoot}`) &&
        HOST_PATH.test(`${storageNode.mountPoint}`) &&
        STABLE_DEVICE.test(`${storageNode.device}`) &&
        Boolean(storageNode.serial) &&
        storageNode.minFreeBytes > 0 &&
        storageNode.runtimeBytes > 0,
      'rootfs.storage names no export root on a persistent mount of a stable device',
    );
    for (const [name, endpoint] of Object.entries({ 'the NFS target': storageNode, 'the boot service': boot?.service }))
      need(
        NODE_ID.test(`${endpoint?.nodeId}`) &&
          endpoint.nodeId !== identity.nodeId &&
          IPV4.test(`${endpoint.address}`) &&
          endpoint.address !== network.address,
        `${name} is no other node with a management address`,
      );
    need(!storage, 'an NFS root installs no disk: it has no storage policy');
  } else {
    need(
      httpsUrl(os.bootIso.url) && DIGEST.test(`${os.bootIso.sha256}`),
      'os.bootIso is no HTTPS URL with the SHA-256 of the boot ISO',
    );
    need(
      storage?.policy === STORAGE_POLICY.selectionPolicy &&
        storage?.action === STORAGE_POLICY.action &&
        storage?.autoSelect === STORAGE_POLICY.autoSelect &&
        storage?.onAmbiguous === STORAGE_POLICY.onAmbiguous,
      `the workflow names no storage ${JSON.stringify(STORAGE_POLICY)}`,
    );
    need(
      !storage?.device || DISK_BY_ID.test(storage.device),
      'provisioning.disk.byId names no /dev/disk/by-id/ device',
    );
    need(!rootfs && !boot, 'a disk install has no NFS root and no boot adapter');
  }
  need(
    NODE_ID.test(`${spec.controller?.nodeId}`) && spec.controller.nodeId !== identity.nodeId,
    'maas.controller of conf.baremetal.json names no MAAS provisioning controller other than the node',
  );
  need(
    IPV4.test(`${network.address}`) && cidrContains(network.subnet, network.address),
    `the node document names no management address in ${network.subnet}: run --maas-reconcile`,
  );
  need(
    cidrContains(network.subnet, network.gateway) && network.gateway !== network.address,
    `the gateway ${network.gateway} is not another address of ${network.subnet}`,
  );
  need(
    network.dnsServers.length > 0 && network.dnsServers.every((server) => IPV4.test(`${server}`)),
    'the management network names no IPv4 DNS server',
  );
  need(
    !wireguard.managementHost || wireguard.managementHost === network.address,
    `the WireGuard peer names managementHost ${wireguard.managementHost}, not the management address of the node`,
  );
  need(
    Boolean(wireguard.peerId && isIPv4(wireguard.address) && wireguard.hubPublicKey && wireguard.endpoint),
    `the node has no WireGuard peer '${wireguard.peerId}' on hub '${wireguard.hubHost}'`,
  );
  need(Number.isInteger(ssh.port) && ssh.port >= 1 && ssh.port <= 65535, `SSH port '${ssh.port}'`);
  try {
    need(
      sshPublicKeyOf(auth.authority.publicKey).fingerprint === auth.authority.fingerprint,
      'the authority key does not match its fingerprint',
    );
  } catch {
    problems.push('the policy names no authority key');
  }
  need(DIGEST.test(`${auth.policy.digest}`) && auth.policy.revision > 0, 'no verified policy revision');
  need(
    auth.bindings.some(({ unixUsername }) => unixUsername === 'root'),
    `the policy binds no root account on ${identity.nodeId}: add its service:fleet-sync binding first`,
  );
  need(
    administratorsOf(spec).length > 0,
    `the policy binds no administrator on ${identity.nodeId}: add one with auth users add user:<name> ` +
      `--node ${identity.nodeId} --user <account> --privilege break-glass`,
  );
  need(Boolean(system.timezone && system.keyboard), 'the workflow names no system.timezone and system.keyboard');
  const group = CLUSTER_GROUP_OF_ROLE[identity.role];
  if (group)
    need(
      cluster.group === group && Boolean(cluster.kubernetesNodeName),
      `a ${identity.role} is in node group '${group}' of ${cluster.environment} with a kubernetesNodeName; ` +
        `it is in '${cluster.group || 'none'}'`,
    );
  else
    need(
      !cluster.group,
      `${identity.nodeId} has two topologies: the role ${identity.role} of its node document and the node group ` +
        `'${cluster.group}' of ${cluster.environment} in conf.cluster.json`,
    );
  need(!cluster.withoutCluster || Boolean(group), `a ${identity.role} has no membership to leave out`);
  need(CLUSTER_OPERATIONS.includes(cluster.operation), `cluster operation '${cluster.operation}' is unknown`);
  need(
    cluster.operation !== 'bootstrap-control-plane',
    'the first control plane of a cluster is an operator step: commission a control node into a cluster that has one',
  );
  if (cluster.operation !== 'none') {
    need(cluster.topology === KUBEADM_TOPOLOGY, `a ${cluster.operation} is of topology ${KUBEADM_TOPOLOGY}`);
    need(
      UID.test(`${cluster.fingerprint}`),
      `${cluster.environment} of conf.cluster.json names no cluster.fingerprint: a join needs the cluster it joins`,
    );
  } else need(!cluster.topology, 'a node with no cluster operation is of no cluster topology');
  need(
    !cluster.operation.startsWith('join-') || Boolean(cluster.controlPlane),
    `a ${cluster.operation} needs another node in node group 'control' of ${cluster.environment}`,
  );
  for (const name of ['engine', 'enginePrivate'])
    need(
      Boolean(sources[name].repository && sources[name].branch) && COMMIT.test(`${sources[name].commit}`),
      `sources.${name} is no pinned repository, branch and commit`,
    );
  return problems;
};

/**
 * The digest of a spec: the SHA-256 of its canonical JSON.
 * @param {object} spec
 * @returns {string}
 * @memberof NodeProvisioningSpec
 */
const provisioningSpecDigest = (spec) => crypto.createHash('sha256').update(canonicalJson(spec)).digest('hex');

export {
  CLUSTER_GROUP_OF_ROLE,
  CLUSTER_OPERATIONS,
  CLUSTER_TOPOLOGIES,
  COMMISSIONED_ROLES,
  HOST_PROFILES,
  MAC_ADDRESS,
  PROVISIONING_SCHEMAS,
  STORAGE_POLICY,
  TRUST_PROFILES,
  WORKFLOW_TYPES,
  administratorsOf,
  provisioningSpecDigest,
  provisioningSpecOf,
  provisioningSpecProblems,
};
