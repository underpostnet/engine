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
 * - `kubernetes-administration`, `cluster-secret-administration`, `cron-publication`: cluster authority.
 * - `event-service`: the event dispatcher.
 * - `baremetal-provisioning`: the MAAS controller and machine commissioning on the host LAN.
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
    'kubernetes-administration',
    'cluster-secret-administration',
    'cron-publication',
    'event-service',
    'baremetal-provisioning',
    'node-metrics',
  ]),
  worker: Object.freeze(['host-configuration', 'wireguard-spoke', 'fleet-member', 'kubernetes-node', 'node-metrics']),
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
 * Whether a role holds a capability.
 * @param {string} role - One of {@link NODE_ROLES}.
 * @param {string} capability - Capability name.
 * @returns {boolean} True when the role holds it; false for an unknown role.
 */
const roleHasCapability = (role, capability) => (NODE_CAPABILITIES[role] || []).includes(capability);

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
  CLUSTER_ADMIN_CAPABILITIES,
  NODE_CAPABILITIES,
  NODE_ROLES,
  UNDERPOST_EDGE,
  assertRoleCapability,
  hostAddressesFactory,
  roleHasCapability,
  tunnelAddressFactory,
};
