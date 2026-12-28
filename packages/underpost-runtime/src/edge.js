/**
 * The edge of a node: what each node role is allowed to do, as one table the rest of the platform reads, the fixed
 * identity of the WireGuard edge, and the addresses of this machine.
 *
 * A role is an infrastructure function and a trust boundary. It is not an environment and not an
 * application responsibility: a product derives its own permissions from the role and its
 * capabilities, and adds none to this table.
 *
 * The table separates three memberships that a machine can hold on its own: a WireGuard peer, a
 * Kubernetes node and a Kubernetes administrator. A worker runs the kubelet; that is not permission
 * to administer the cluster. A workstation is a WireGuard peer; that is not a Kubernetes node and
 * not a fleet member that the control node syncs or repairs.
 *
 * @module @underpostnet/runtime/edge
 */

import os from 'node:os';

/**
 * @constant NODE_CAPABILITIES
 * @description Capabilities held by each role, derived from the operations the repository gates:
 * - `host-configuration`: `underpost host` on the machine itself.
 * - `wireguard-hub`, `haproxy`, `forward-proxy`, `edge-routing`: the public edge.
 * - `wireguard-spoke`: a tunnel to a hub.
 * - `fleet-member`: the fleet syncs its checkout, probes its tunnel and repairs it over SSH.
 * - `kubernetes-node`: runs the kubelet and routes pod traffic into the tunnel.
 * - `release-import`: takes the images of a private release, for itself or for a Kubernetes node that is one of its VMs.
 * - `kubernetes-administration`, `cluster-secret-administration`, `cron-publication`: cluster authority.
 * - `event-service`: the event dispatcher.
 * - `release-execution`: plans, acquires, builds and transfers a private release.
 * - `baremetal-provisioning`: the MAAS provisioning controller of the host LAN. No role holds it: a node document
 *   assigns it ({@link ASSIGNED_CAPABILITIES}).
 * - `private-release-build`: builds the images of a private release for its coordinator. A node document assigns it.
 * - `nfs-root-storage`: stores and exports the NFS roots of network-root nodes on its persistent mount. A node
 *   document assigns it.
 * - `lxd-vm-host`: runs the LXD virtual machines of a signed topology plan. A node document assigns it to a hypervisor,
 *   which is no Kubernetes node: its VMs are.
 * - `node-metrics`: a host metrics collector that Prometheus scrapes.
 */
const NODE_CAPABILITIES = Object.freeze({
  hub: Object.freeze([
    'host-configuration',
    'wireguard-hub',
    'haproxy',
    'forward-proxy',
    'edge-routing',
    'fleet-member',
    'node-metrics',
  ]),
  control: Object.freeze([
    'host-configuration',
    'wireguard-spoke',
    'fleet-member',
    'kubernetes-node',
    'release-import',
    'kubernetes-administration',
    'cluster-secret-administration',
    'cron-publication',
    'event-service',
    'release-execution',
    'node-metrics',
  ]),
  worker: Object.freeze([
    'host-configuration',
    'wireguard-spoke',
    'fleet-member',
    'kubernetes-node',
    'release-import',
    'node-metrics',
  ]),
  hypervisor: Object.freeze([
    'host-configuration',
    'wireguard-spoke',
    'fleet-member',
    'release-import',
    'node-metrics',
  ]),
  workstation: Object.freeze(['host-configuration', 'wireguard-spoke']),
});

/** The roles the topology defines. Ordered hub-first, as every fleet listing is. */
const NODE_ROLES = Object.freeze(Object.keys(NODE_CAPABILITIES));

/**
 * Capabilities that reach the Kubernetes API with cluster-wide authority. No role acquires them by
 * side effect: holding `kubectl`, joining the cluster or reaching the tunnel grants none of them.
 */
const CLUSTER_ADMIN_CAPABILITIES = Object.freeze([
  'kubernetes-administration',
  'cluster-secret-administration',
  'cron-publication',
]);

/**
 * Capabilities that no role holds, each with the roles a node document can assign it to. A Kubernetes control plane
 * holds one only when its document names it. A hub is assigned none; a workstation never builds a release.
 */
const ASSIGNED_CAPABILITIES = Object.freeze({
  'baremetal-provisioning': Object.freeze(['control', 'worker', 'workstation']),
  'private-release-build': Object.freeze(['control', 'worker']),
  'nfs-root-storage': Object.freeze(['worker']),
  'lxd-vm-host': Object.freeze(['hypervisor']),
});

/**
 * The capabilities a node document assigns that its role can hold.
 * @param {{role?: string, capabilities?: string[]}} node - The node document.
 * @returns {string[]}
 */
const assignedCapabilitiesOf = ({ role = '', capabilities = [] } = {}) =>
  Object.entries(ASSIGNED_CAPABILITIES)
    .filter(([capability, roles]) => roles.includes(role) && (capabilities ?? []).includes(capability))
    .map(([capability]) => capability);

/**
 * The capabilities of a node: those of its role and those of {@link ASSIGNED_CAPABILITIES} its document assigns.
 * @param {{role?: string, capabilities?: string[]}} node - The node document.
 * @returns {string[]}
 */
const nodeCapabilitiesOf = (node = {}) => [...(NODE_CAPABILITIES[node.role] ?? []), ...assignedCapabilitiesOf(node)];

/**
 * Refuses an operation on a node that does not hold the capability.
 * @param {{node: {nodeName?: string, role?: string, capabilities?: string[]}, capability: string, operation: string}}
 *   params
 * @throws {Error} When the node does not hold the capability.
 */
const assertNodeCapability = ({ node, capability, operation }) => {
  if (nodeCapabilitiesOf(node).includes(capability)) return;
  throw new Error(
    `[capability] ${operation} requires '${capability}', which node ${node.nodeName || '(unset)'} does not hold` +
      (Object.hasOwn(ASSIGNED_CAPABILITIES, capability)
        ? `: its node document must name it in "capabilities"`
        : `: the '${node.role || '(unset)'}' role lacks it`),
  );
};

/**
 * Whether a role holds a capability.
 * @param {string} role - One of {@link NODE_ROLES}.
 * @param {string} capability - Capability name.
 * @returns {boolean} True when the role holds it; false for an unknown role.
 */
const roleHasCapability = (role, capability) => (NODE_CAPABILITIES[role] || []).includes(capability);

/**
 * Whether a role runs the host metrics collector as a service: no DaemonSet of the cluster reaches it.
 * @param {string} role - One of {@link NODE_ROLES}.
 * @returns {boolean} True for a hub and a hypervisor.
 */
const runsCollectorService = (role) =>
  roleHasCapability(role, 'node-metrics') && !roleHasCapability(role, 'kubernetes-node');

/**
 * Refuses an operation the role does not hold the capability for. An unknown role holds nothing.
 * @param {object} params - Assertion context.
 * @param {string} params.role - Role of the node the operation would run on.
 * @param {string} params.capability - Capability the operation requires.
 * @param {string} params.operation - Operation being attempted, named in the refusal.
 * @throws {Error} When the role does not hold the capability.
 */
const assertRoleCapability = ({ role, capability, operation }) => {
  if (roleHasCapability(role, capability)) return;
  const held = NODE_CAPABILITIES[role];
  throw new Error(
    `[capability] ${operation} requires '${capability}', which the '${role || '(unset)'}' role does not hold; ` +
      (held ? `it holds ${held.join(', ')}` : `known roles are ${NODE_ROLES.join(', ')}`),
  );
};

/**
 * @constant UNDERPOST_EDGE
 * @description Fixed identity of the edge subsystem: paths, ports and resource
 * names that both ends of a tunnel have to agree on.
 */
const UNDERPOST_EDGE = {
  interfaceName: 'wg0',
  listenPort: 51820,
  // The hub's own address, and the subnet a spoke routes back through it. Both
  // sides of every tunnel have to agree on the second one, so it is declared
  // once here rather than defaulted separately at each end.
  cidr: '10.0.0.1/24',
  tunnelCidr: '10.0.0.0/24',
  // Held below the 30s NAT mapping most consumer routers use, so a spoke's
  // outbound session is refreshed before the ISP forgets it exists.
  keepalive: 25,
  wireguardDir: '/etc/wireguard',
  haproxyDir: '/etc/haproxy',
  haproxyConfName: 'haproxy.cfg',
  sniMapName: 'domain2backend.map',
  httpMapName: 'domain2backend-http.map',
  statsSocket: '/var/lib/haproxy/stats',
  natChainPrefix: 'UNDERPOST_WG',
  sysctlPath: '/etc/sysctl.d/99-underpost-wireguard.conf',
  packages: ['wireguard-tools', 'haproxy', 'iptables'],
  httpPort: 80,
  httpsPort: 443,
  // Spoke-side SSH. The public port is per-edge and lives in topology,
  // because exposing SSH is a decision, not a default.
  sshPort: 22,
  defaultSshForwardPort: 2222,
  // A peer is considered live within this window: WireGuard re-handshakes at
  // least every 120s while traffic flows, so a longer gap means the link is
  // down rather than merely idle.
  handshakeStaleSeconds: 180,
  // The one TCP port a peer outside the fleet may open to a fleet peer.
  workstationPort: 7735,
  peerChain: 'UNDERPOST_WG_PEERS',
};

/**
 * @method hostAddressesFactory
 * @description This machine's own routable IPv4 addresses, read from its interfaces.
 * @returns {Set<string>} Addresses, excluding loopback.
 */
const hostAddressesFactory = () =>
  new Set(
    Object.values(os.networkInterfaces())
      .flat()
      .filter((entry) => entry?.family === 'IPv4' && !entry.internal)
      .map((entry) => entry.address),
  );

/** Return an interface address without its CIDR prefix. */
const tunnelAddressFactory = (address) => `${address || ''}`.trim().split('/')[0];

export {
  ASSIGNED_CAPABILITIES,
  assignedCapabilitiesOf,
  CLUSTER_ADMIN_CAPABILITIES,
  NODE_CAPABILITIES,
  NODE_ROLES,
  UNDERPOST_EDGE,
  assertNodeCapability,
  assertRoleCapability,
  hostAddressesFactory,
  nodeCapabilitiesOf,
  roleHasCapability,
  runsCollectorService,
  tunnelAddressFactory,
};
