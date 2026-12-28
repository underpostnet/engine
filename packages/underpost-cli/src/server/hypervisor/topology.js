/**
 * The declared topology of the LXD hypervisors: the K3s clusters, the VM network of each physical host and the VMs, in
 * `engine-private/deploy/conf.hypervisor.json`. A VM has one name in the fleet: its LXD instance, its hostname, its
 * WireGuard peer and its Kubernetes node. This module is pure but for the two functions that read and write the file.
 * @module packages/underpost-cli/src/server/hypervisor/topology.js
 * @namespace HypervisorTopology
 */

import fs from 'fs-extra';
import { UNDERPOST_EDGE, nodeCapabilitiesOf } from '@underpostnet/runtime/edge';
import { canonicalJson } from '../runtime/canonical-json.js';
import { cidrContains, cidrOf, cidrsOverlap, hostAddressOf } from '../provisioning/management-address.js';
import { HYPERVISOR_DEFAULTS, HYPERVISOR_PROFILE, LXD_K3S_TOPOLOGY, VM_PROJECT } from './hypervisor-profile.js';

/** The topology document, beside the other `conf.*.json` of the deployment. */
const HYPERVISOR_CONF_PATH = './engine-private/deploy/conf.hypervisor.json';

/** The smallest VM that K3s and a Rocky Linux 9 guest run on. */
const VM_MINIMUM = Object.freeze({ cpus: 1, memoryMiB: 2048, diskGiB: 20 });

const VM_ROLES = Object.freeze(Object.keys(HYPERVISOR_DEFAULTS.machines));
const VM_SUPERNET = HYPERVISOR_DEFAULTS.network.supernet;

/** The flannel backends that this network carries: VXLAN on the routed VM subnets. */
const FLANNEL_BACKENDS = Object.freeze(['vxlan']);

const NAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const K3S_RELEASE = /^v\d+\.\d+\.\d+\+k3s\d+$/;
const UID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const refusal = (message) => Object.assign(new Error(`[hypervisor] ${message}`), { expected: true });

const emptyTopology = () => ({ clusters: {}, hypervisors: {}, machines: {} });

/** The topology document; an empty one when the deployment has none. */
const readTopologyConf = (file = HYPERVISOR_CONF_PATH) =>
  fs.existsSync(file) ? { ...emptyTopology(), ...fs.readJsonSync(file) } : emptyTopology();

/** Writes the topology document whole. */
const writeTopologyConf = (conf, file = HYPERVISOR_CONF_PATH) => {
  const staged = `${file}.${process.pid}.tmp`;
  fs.outputFileSync(staged, `${JSON.stringify(conf, null, 2)}\n`);
  fs.renameSync(staged, file);
};

const machinesOf = (conf, select) =>
  Object.entries(conf.machines)
    .map(([id, machine]) => ({ id, ...machine, cluster: conf.hypervisors[machine.hypervisor]?.cluster ?? '' }))
    .filter(select);

/**
 * The node groups of a cluster: `control` holds its server VM, `workers` its agent VMs.
 * @param {object} conf
 * @param {string} clusterId
 * @returns {{control: string[], workers: string[]}} The VMs by name.
 * @memberof HypervisorTopology
 */
const clusterGroupsOf = (conf, clusterId) => {
  const vmsOf = (wanted) =>
    machinesOf(conf, ({ cluster, role }) => cluster === clusterId && role === wanted).map(({ id }) => id);
  return { control: vmsOf('server'), workers: vmsOf('agent') };
};

/**
 * The hypervisors of a cluster.
 * @param {object} conf
 * @param {string} clusterId
 * @returns {string[]} Their node names.
 * @memberof HypervisorTopology
 */
const clusterHostsOf = (conf, clusterId) =>
  Object.keys(conf.hypervisors).filter((nodeId) => conf.hypervisors[nodeId].cluster === clusterId);

/**
 * The API port of each server VM.
 * @param {object} conf
 * @returns {Record<string, number>} By VM name, which is also its WireGuard peer id.
 * @memberof HypervisorTopology
 */
const apiPortsOf = (conf) =>
  Object.fromEntries(
    machinesOf(conf, ({ role, cluster }) => role === 'server' && conf.clusters[cluster]).map(({ id, cluster }) => [
      id,
      Number(conf.clusters[cluster].apiEndpoint.split(':')[1]),
    ]),
  );

/**
 * The kubeconfig that reaches a cluster from another host. Its one context has the id of the cluster.
 * @param {{clusterId: string, address: string, apiEndpoint: string, admin: object}} params - `address`: where the API
 *   answers for that host; `apiEndpoint`: the endpoint of the certificate; `admin`: the kubeconfig of the server VM.
 * @returns {object}
 * @memberof HypervisorTopology
 */
const accessKubeconfigOf = ({ clusterId: name, address, apiEndpoint, admin }) => {
  const [host, port] = apiEndpoint.split(':');
  const { 'certificate-authority-data': authority } = admin.clusters[0].cluster;
  const { 'client-certificate-data': certificate, 'client-key-data': key } = admin.users[0].user;
  const cluster = {
    server: `https://${address}:${port}`,
    'tls-server-name': host,
    'certificate-authority-data': authority,
  };
  return {
    apiVersion: 'v1',
    kind: 'Config',
    clusters: [{ name, cluster }],
    users: [{ name, user: { 'client-certificate-data': certificate, 'client-key-data': key } }],
    contexts: [{ name, context: { cluster: name, user: name } }],
  };
};

/**
 * A received {@link accessKubeconfigOf}: only its known fields stay, so it names no program and no file.
 * @param {string} text
 * @returns {{context: string, text: string}}
 * @memberof HypervisorTopology
 */
const clusterAccessOf = (text) => {
  try {
    const { contexts, ...admin } = JSON.parse(text);
    const [{ name }] = contexts;
    const { cluster } = admin.clusters[0];
    const { hostname: address, port } = new URL(cluster.server);
    const conf = accessKubeconfigOf({
      clusterId: name,
      address,
      apiEndpoint: `${cluster['tls-server-name']}:${port}`,
      admin,
    });
    const values = [
      cluster['tls-server-name'],
      ...Object.values(conf.clusters[0].cluster),
      ...Object.values(conf.users[0].user),
    ];
    if (contexts.length === 1 && NAME.test(name) && values.every((value) => typeof value === 'string' && value))
      return { context: name, text: JSON.stringify(conf) };
  } catch {
    // The refusal below has no text of the credential.
  }
  throw refusal('the cluster access is no kubeconfig of baremetal --cluster-access');
};

/**
 * The fleet node that acts for a Kubernetes node: the hypervisor of a VM, else the node itself.
 * @param {string} name
 * @param {object} [conf]
 * @returns {string}
 * @memberof HypervisorTopology
 */
const hostNodeOf = (name, conf = readTopologyConf()) => conf.machines[name]?.hypervisor ?? name;

/**
 * The VMs that a hypervisor runs.
 * @param {string} nodeId
 * @param {object} [conf]
 * @returns {string[]} Their names; none for a node that is no hypervisor.
 * @memberof HypervisorTopology
 */
const hostedMachinesOf = (nodeId, conf = readTopologyConf()) =>
  machinesOf(conf, ({ hypervisor }) => hypervisor === nodeId).map(({ id }) => id);

/** The gateway of a VM subnet: its first host address, which the bridge of the hypervisor holds. */
const gatewayOf = (subnet) => hostAddressOf(subnet, 1);

/** The first value of a sequence that a test accepts. */
const firstOf = (start, limit, accept) => {
  for (let number = start; number <= limit; number++) if (accept(number)) return number;
  return null;
};

/**
 * The topology document with a hypervisor, without the VMs of `remove` and with at least the VMs of `roles` on it. What
 * the declaration does not say comes from {@link HYPERVISOR_DEFAULTS}. What the document holds stays: a second call
 * changes nothing.
 * @param {{conf: object, nodeId: string, clusterId?: string, roles?: string[], remove?: string[],
 *   resources?: Record<string, {cpus: number, memoryMiB: number, diskGiB: number}>, taken?: string[]}} params - `roles`:
 *   by default the VMs of the profile for a new hypervisor, and none for one that the document holds; `resources`: new
 *   resources by VM; `taken`: names that a new VM cannot have.
 * @returns {object}
 * @memberof HypervisorTopology
 */
const declareHypervisor = ({
  conf,
  nodeId,
  clusterId: given = '',
  roles = [],
  remove = [],
  resources = {},
  taken = [],
}) => {
  const next = structuredClone(conf);
  const held = next.hypervisors[nodeId];
  const clusterId = given || held?.cluster || HYPERVISOR_DEFAULTS.clusterId;
  if (held && held.cluster !== clusterId)
    throw refusal(`${nodeId} runs the VMs of ${held.cluster}: remove them before it takes ${clusterId}`);
  if (!held) {
    const used = Object.values(next.hypervisors).map(({ vmSubnet }) => vmSubnet);
    const [a, b] = VM_SUPERNET.split('.');
    const third = firstOf(1, 254, (number) => !used.includes(`${a}.${b}.${number}.0/24`));
    if (third === null) throw refusal(`${VM_SUPERNET} has no free /24`);
    next.hypervisors[nodeId] = { cluster: clusterId, vmSubnet: `${a}.${b}.${third}.0/24` };
  }
  const { vmSubnet } = next.hypervisors[nodeId];
  for (const id of remove.filter((name) => next.machines[name])) {
    const { hypervisor, role } = next.machines[id];
    if (hypervisor !== nodeId) throw refusal(`--vm-remove names ${id}, which is a VM of ${hypervisor}`);
    if (role === 'server') throw refusal(`--vm-remove names ${id}, the server of ${clusterId}: the cluster needs it`);
    delete next.machines[id];
  }
  const serverOf = () => machinesOf(next, ({ cluster, role }) => cluster === clusterId && role === 'server')[0];
  const initial = serverOf() ? HYPERVISOR_DEFAULTS.roles.join : HYPERVISOR_DEFAULTS.roles.bootstrap;
  const wanted = roles.length || held ? roles : initial;
  const foreign = wanted.filter((role) => !VM_ROLES.includes(role));
  if (foreign.length) throw refusal(`--vm-role takes ${VM_ROLES.join(' and ')}, not ${foreign.join(', ')}`);
  for (const role of VM_ROLES) {
    const { name, ...size } = HYPERVISOR_DEFAULTS.machines[role];
    const present = machinesOf(next, (machine) => machine.hypervisor === nodeId && machine.role === role).length;
    for (let missing = wanted.filter((entry) => entry === role).length - present; missing > 0; missing--) {
      const names = [...taken, ...Object.keys(next.machines)];
      const nameOf = (number) => (number === 1 ? name : `${name}-${number}`);
      const number = firstOf(1, 999, (candidate) => !names.includes(nameOf(candidate)));
      const addresses = Object.values(next.machines).map(({ address }) => address);
      const free = (candidate) => !addresses.includes(hostAddressOf(vmSubnet, candidate));
      const host = firstOf(HYPERVISOR_DEFAULTS.network.firstHost, 250, free);
      if (host === null) throw refusal(`${vmSubnet} of ${nodeId} has no free address`);
      next.machines[nameOf(number)] = { hypervisor: nodeId, role, address: hostAddressOf(vmSubnet, host), ...size };
    }
  }
  for (const [id, values] of Object.entries(resources)) {
    if (next.machines[id]?.hypervisor !== nodeId)
      throw refusal(`--vm-resources names ${id}, which is no VM of ${nodeId}`);
    Object.assign(next.machines[id], values);
  }
  next.clusters[clusterId] ??= {
    ...HYPERVISOR_DEFAULTS.cluster,
    apiEndpoint: serverOf() ? `${serverOf().address}:${HYPERVISOR_DEFAULTS.network.apiPort}` : '',
    fingerprint: '',
  };
  return next;
};

/** Why the values of a cluster are not valid; empty when they are. */
const clusterProblems = (id, cluster) => {
  const problems = [];
  const need = (condition, problem) => condition || problems.push(`cluster ${id}: ${problem}`);
  need(NAME.test(id), 'its id is no name of lower-case letters, digits and hyphens');
  need(cluster.type === LXD_K3S_TOPOLOGY, `its type is ${LXD_K3S_TOPOLOGY}, not '${cluster.type}'`);
  need(K3S_RELEASE.test(`${cluster.k3sVersion}`), `k3sVersion '${cluster.k3sVersion}' is no pinned K3s release`);
  const { image } = HYPERVISOR_DEFAULTS.cluster;
  need(cluster.image === image, `its image is ${image}, not '${cluster.image}'`);
  need(FLANNEL_BACKENDS.includes(cluster.flannelBackend), `its flannelBackend is ${FLANNEL_BACKENDS.join(' or ')}`);
  for (const name of ['podCidr', 'serviceCidr']) need(cidrOf(cluster[name])?.aligned, `${name} is no network`);
  need(cluster.fingerprint === '' || UID.test(`${cluster.fingerprint}`), 'its fingerprint is no UID of kube-system');
  need(/^[A-Za-z0-9.-]+:\d{2,5}$/.test(`${cluster.apiEndpoint}`), 'its apiEndpoint is no <host>:<port>');
  return problems;
};

/** Why the values of a VM are not valid; empty when they are. */
const machineProblems = ({ id, machine, conf, names }) => {
  const problems = [];
  const need = (condition, problem) => condition || problems.push(`VM ${id}: ${problem}`);
  const subnet = conf.hypervisors[machine.hypervisor]?.vmSubnet;
  need(NAME.test(id), 'its id is no name of lower-case letters, digits and hyphens');
  need(!names.includes(id), 'a node of the fleet has this name');
  need(VM_ROLES.includes(machine.role), `its role is ${VM_ROLES.join(' or ')}`);
  need(Boolean(subnet), `its hypervisor '${machine.hypervisor}' is not in the topology`);
  need(
    subnet && cidrContains(subnet, machine.address) && machine.address !== gatewayOf(subnet),
    `its address ${machine.address} is no VM address of ${subnet}`,
  );
  for (const [name, least] of Object.entries(VM_MINIMUM))
    need(Number.isInteger(machine[name]) && machine[name] >= least, `${name} is a whole number of ${least} or more`);
  return problems;
};

/** Each pair of networks that share an address, with the names of both. */
const overlapProblems = (networks) =>
  networks.flatMap(([name, cidr], index) =>
    networks
      .slice(index + 1)
      .filter(([, other]) => cidrsOverlap(cidr, other))
      .map(([otherName, other]) => `${name} ${cidr} and ${otherName} ${other} overlap`),
  );

/**
 * Why a host is no hypervisor; empty when its node document and the node groups agree on that one topology.
 * @param {{nodeId: string, node?: object, groups?: Record<string, string[]>}} params - `groups`: the node groups of
 *   `conf.cluster.json`.
 * @returns {string[]}
 * @memberof HypervisorTopology
 */
const hostProblems = ({ nodeId, node, groups = {} }) => {
  if (!node?.role) return [`${nodeId} has no node document`];
  const memberships = Object.keys(groups).filter((group) => groups[group].includes(nodeId));
  return [
    ...(nodeCapabilitiesOf(node).includes('lxd-vm-host')
      ? []
      : [
          `${nodeId} holds no lxd-vm-host capability: declare it with --configure --host-profile ${HYPERVISOR_PROFILE}`,
        ]),
    ...memberships.map(
      (group) =>
        `${nodeId} has two topologies: a hypervisor of conf.hypervisor.json and the kubeadm node group '${group}' of ` +
        'conf.cluster.json',
    ),
    ...(node.kubernetesNodeName ? [`${nodeId} is a hypervisor, and its document names a Kubernetes node`] : []),
  ];
};

/**
 * Why a topology document cannot drive its hypervisors; empty when it can.
 * @param {{conf: object, nodes: object[], groups?: Record<string, string[]>, managementSubnet?: string}} params -
 *   `nodes`: the node documents of the fleet.
 * @returns {string[]}
 * @memberof HypervisorTopology
 */
const topologyProblems = ({ conf, nodes, groups = {}, managementSubnet = '' }) => {
  const names = nodes.flatMap(({ nodeName, kubernetesNodeName }) => [nodeName, kubernetesNodeName].filter(Boolean));
  const problems = [
    ...Object.entries(conf.clusters).flatMap(([id, cluster]) => clusterProblems(id, cluster)),
    ...Object.entries(conf.machines).flatMap(([id, machine]) => machineProblems({ id, machine, conf, names })),
  ];
  const addresses = Object.values(conf.machines).map(({ address }) => address);
  for (const address of new Set(addresses.filter((entry, index) => addresses.indexOf(entry) !== index)))
    problems.push(`two VMs have the address ${address}`);
  for (const [nodeId, { cluster, vmSubnet }] of Object.entries(conf.hypervisors)) {
    problems.push(...hostProblems({ nodeId, node: nodes.find(({ nodeName }) => nodeName === nodeId), groups }));
    if (!conf.clusters[cluster]) problems.push(`${nodeId} names the cluster '${cluster}', which is not declared`);
    if (cidrOf(vmSubnet)?.prefix !== 24 || !cidrOf(vmSubnet).aligned || !cidrContains(VM_SUPERNET, gatewayOf(vmSubnet)))
      problems.push(`${nodeId}: vmSubnet '${vmSubnet}' is no /24 of ${VM_SUPERNET}`);
  }
  for (const id of Object.keys(conf.clusters)) {
    const roles = machinesOf(conf, ({ cluster }) => cluster === id).map(({ role }) => role);
    const servers = roles.filter((role) => role === 'server').length;
    // A second server needs an etcd quorum, which this topology does not bootstrap.
    if (servers !== 1) problems.push(`cluster ${id} has ${servers} server VMs: it needs one`);
  }
  const shared = [
    ...(managementSubnet ? [['the management network', managementSubnet]] : []),
    ['the WireGuard tunnel', UNDERPOST_EDGE.tunnelCidr],
    ['the VM network', VM_SUPERNET],
  ];
  return [
    ...problems,
    ...overlapProblems(shared),
    ...overlapProblems(
      Object.entries(conf.hypervisors).map(([nodeId, { vmSubnet }]) => [`the VM subnet of ${nodeId}`, vmSubnet]),
    ),
    // Two clusters can use the same pod network: it is inside the VXLAN of each one.
    ...Object.entries(conf.clusters).flatMap(([id, { podCidr, serviceCidr }]) =>
      overlapProblems([[`the pods of ${id}`, podCidr], [`the services of ${id}`, serviceCidr], ...shared]).filter(
        (problem) => problem.includes(id),
      ),
    ),
  ];
};

/**
 * The network of the VMs of one hypervisor: its bridge, and a route to the VM subnet of each other hypervisor of the
 * same cluster over the management network. Traffic between VM subnets keeps its addresses; the hypervisor translates
 * only what leaves {@link VM_SUPERNET}.
 * @param {{conf: object, nodeId: string, managementHostOf: (nodeId: string) => string}} params
 * @returns {{subnet: string, gateway: string, supernet: string, routes: Array<{nodeId: string, subnet: string,
 *   via: string}>}}
 * @memberof HypervisorTopology
 */
const vmNetworkOf = ({ conf, nodeId, managementHostOf }) => {
  const { cluster, vmSubnet: subnet } = conf.hypervisors[nodeId];
  return {
    subnet,
    gateway: gatewayOf(subnet),
    supernet: VM_SUPERNET,
    routes: Object.entries(conf.hypervisors)
      .filter(([id, entry]) => id !== nodeId && entry.cluster === cluster)
      .map(([id, { vmSubnet }]) => ({ nodeId: id, subnet: vmSubnet, via: managementHostOf(id) }))
      .sort((a, b) => a.nodeId.localeCompare(b.nodeId)),
  };
};

/**
 * What a plan of one hypervisor authorizes: its cluster with the server VM that its agents join, its VM network and its
 * VMs with their WireGuard peers.
 * @param {{conf: object, nodeId: string, managementHostOf: Function, hub: {hubHost: string, publicKey: string,
 *   listenPort: number, peers: Array<{id: string, address: string}>}, downloadLimitMbit?: number}} params - `hub`: the
 *   WireGuard hub of the hypervisor; `downloadLimitMbit`: the limit of the management network.
 * @returns {object}
 * @memberof HypervisorTopology
 */
const topologySpecOf = ({
  conf,
  nodeId,
  managementHostOf,
  hub,
  downloadLimitMbit = HYPERVISOR_DEFAULTS.network.downloadLimitMbit,
}) => {
  const host = conf.hypervisors[nodeId];
  if (!host) throw refusal(`${nodeId} is not in conf.hypervisor.json: declare it with --configure --apply`);
  const [server] = machinesOf(conf, ({ cluster, role }) => cluster === host.cluster && role === 'server');
  return {
    profile: HYPERVISOR_PROFILE,
    hypervisor: { nodeId, managementHost: managementHostOf(nodeId) },
    cluster: {
      id: host.cluster,
      ...conf.clusters[host.cluster],
      server: server ? { machine: server.id, hypervisor: server.hypervisor, address: server.address } : null,
    },
    network: {
      traffic: 'routed',
      dns: [...HYPERVISOR_DEFAULTS.network.dns],
      downloadLimitMbit,
      ...vmNetworkOf({ conf, nodeId, managementHostOf }),
    },
    tunnel: {
      hubPublicKey: hub.publicKey,
      endpoint: `${hub.hubHost}:${hub.listenPort}`,
      cidr: UNDERPOST_EDGE.tunnelCidr,
    },
    machines: machinesOf(conf, ({ hypervisor }) => hypervisor === nodeId)
      .map(({ id, role, address, cpus, memoryMiB, diskGiB }) => ({
        id,
        role,
        address,
        cpus,
        memoryMiB,
        diskGiB,
        tunnelAddress: `${hub.peers.find((peer) => peer.id === id)?.address ?? ''}`.split('/')[0],
      }))
      // The server first: an agent joins it.
      .sort((a, b) => VM_ROLES.indexOf(a.role) - VM_ROLES.indexOf(b.role) || a.id.localeCompare(b.id)),
  };
};

/**
 * Why a hypervisor cannot hold or download its VMs; empty when it can. Memory is never shared between VMs, and a disk
 * image can grow to its full size.
 * @param {{machines: object[], state: object}} params - `state`: `hostState` of the LXD provider.
 * @returns {string[]}
 * @memberof HypervisorTopology
 */
const capacityProblems = ({ machines, state }) => {
  const { reserve, linkMbit } = HYPERVISOR_DEFAULTS;
  const { name: link, mbit, usbMbit } = state.link ?? {};
  const problems = [];
  if (mbit && mbit < linkMbit)
    problems.push(
      `the network link ${link} is ${mbit} Mbit/s, and a hypervisor needs ${linkMbit}: use another cable, then another ` +
        'port of the switch',
    );
  if (usbMbit && usbMbit < linkMbit)
    problems.push(
      `the USB connection of the network adapter ${link} is ${usbMbit} Mbit/s, and a hypervisor needs ${linkMbit}: ` +
        'connect the adapter to a USB 3 port of the machine, with no hub',
    );
  const undeclared = state.instances
    .filter(({ name }) => !machines.some(({ id }) => id === name))
    .map((instance) => ({ project: VM_PROJECT, ...instance }));
  const running = [...undeclared, ...state.others].filter(({ status }) => status === 'Running');
  const memory = [...machines, ...running].reduce((sum, { memoryMiB }) => sum + memoryMiB, reserve.memoryMiB);
  const disk = machines.reduce((sum, { id, diskGiB }) => {
    const used = state.instances.find(({ name }) => name === id)?.diskUsedGiB ?? 0;
    return sum + Math.max(0, diskGiB - used);
  }, reserve.diskGiB);
  if (memory > state.memoryMiB)
    problems.push(
      `the VMs and ${reserve.memoryMiB} MiB for the host need ${memory} MiB of memory, and the host has ` +
        `${state.memoryMiB} MiB: lower memoryMiB with --configure --vm-resources` +
        (running.length ? `, or stop ${running.map(({ project, name }) => `${name} of ${project}`).join(', ')}` : ''),
    );
  if (disk > state.diskFreeGiB)
    problems.push(
      `the VMs and ${reserve.diskGiB} GiB for the host need ${disk} GiB more disk, and ${state.diskFreeGiB} GiB ` +
        'are free: lower diskGiB with --configure --vm-resources',
    );
  for (const { id, cpus } of machines)
    if (cpus > state.cpus) problems.push(`VM ${id} needs ${cpus} CPUs, and the host has ${state.cpus}`);
  return problems;
};

/**
 * How the live VMs of a hypervisor differ from its plan. Nothing here is an order to delete or to change a VM.
 * @param {{machines: object[], instances: object[]}} params
 * @returns {{missing: string[], undeclared: string[], stopped: string[], changed: string[]}}
 * @memberof HypervisorTopology
 */
const inventoryDifference = ({ machines, instances }) => {
  const instanceOf = (id) => instances.find(({ name }) => name === id);
  return {
    missing: machines.filter(({ id }) => !instanceOf(id)).map(({ id }) => id),
    undeclared: instances.filter(({ name }) => !machines.some(({ id }) => id === name)).map(({ name }) => name),
    stopped: machines.filter(({ id }) => instanceOf(id) && instanceOf(id).status !== 'Running').map(({ id }) => id),
    changed: machines.flatMap((machine) => {
      const live = instanceOf(machine.id);
      if (!live) return [];
      return ['cpus', 'memoryMiB', 'diskGiB']
        .filter((name) => live[name] !== machine[name])
        .map((name) => `${machine.id}: ${name} is ${live[name]}, and the plan has ${machine[name]}`);
    }),
  };
};

/**
 * Whether a signed specification is still what the documents declare. A fleet sync owns the routes to the other
 * hypervisors.
 * @param {object} signed - The specification of a plan.
 * @param {object} declared - {@link topologySpecOf} now.
 * @param {string} [bootstrapped] - The fingerprint of the cluster that a plan with no fingerprint made.
 * @returns {boolean}
 * @memberof HypervisorTopology
 */
const sameTopology = (signed, declared, bootstrapped = '') => {
  const comparable = ({ image, cluster, network: { routes, ...network }, ...spec }) => ({
    ...spec,
    network,
    cluster: { ...cluster, fingerprint: cluster.fingerprint || bootstrapped },
  });
  // An emptied fingerprint declares a new cluster.
  return (
    Boolean(declared.cluster.fingerprint) === Boolean(signed.cluster.fingerprint || bootstrapped) &&
    canonicalJson(comparable(signed)) === canonicalJson(comparable(declared))
  );
};

export {
  HYPERVISOR_CONF_PATH,
  accessKubeconfigOf,
  apiPortsOf,
  capacityProblems,
  clusterAccessOf,
  clusterGroupsOf,
  clusterHostsOf,
  declareHypervisor,
  hostNodeOf,
  hostedMachinesOf,
  inventoryDifference,
  readTopologyConf,
  sameTopology,
  topologyProblems,
  topologySpecOf,
  vmNetworkOf,
  writeTopologyConf,
};
