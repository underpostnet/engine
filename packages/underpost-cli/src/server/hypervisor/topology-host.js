/**
 * The work of an LXD host: one stage of the signed topology plan that it holds, for the `hypervisor` executor action,
 * and the convergence of its VM network and tunnels in a fleet sync.
 * @module packages/underpost-cli/src/server/hypervisor/topology-host.js
 * @namespace TopologyHost
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import nodePath from 'node:path';
import { HYPERVISOR_STAGES } from '../auth/executor-actions.js';
import { readBody } from '../auth/request-body.js';
import { CLI_ROOT } from '../runtime/environment.js';
import { hostLockName, withHostLock } from '../runtime/host-lock.js';
import * as lxd from './lxd-provider.js';
import { inventoryDifference, sameTopology } from './topology.js';
import { heldTopologyPlan, receiveTopologyPlan } from './topology-plan.js';

/** Where a VM keeps the private key that it made. */
const VM_KEY_PATH = '/etc/wireguard/wg0.key';

const PLAN_LIMIT_BYTES = 256 * 1024;
const TOKEN_LIMIT_BYTES = 512;

/** How long a stage waits for the one before it, whose caller is gone: the limit of an image download. */
const STAGE_WAIT_MS = 90 * 60 * 1000;

const refusal = (message) => Object.assign(new Error(`[hypervisor] ${message}`), { expected: true });

/** What runs on a hypervisor: the code of its stages, the scripts of a VM and the profile of the VMs. */
const STAGE_CODE = Object.freeze([
  ...['src/server/hypervisor', 'manifests/lxd/lxd-admin-profile.yaml'],
  ...['lxd-vm-setup.sh', 'lxd-vm-identity.sh', 'k3s-node-setup.sh'].map((name) => `scripts/${name}`),
]);

/**
 * The digest of {@link STAGE_CODE} in this checkout.
 * @returns {string}
 * @memberof TopologyHost
 */
const stageCodeDigest = () => {
  const digest = crypto.createHash('sha256');
  const files = STAGE_CODE.flatMap((path) =>
    path.includes('.') ? [path] : fs.readdirSync(nodePath.join(CLI_ROOT, path)).map((name) => `${path}/${name}`),
  );
  for (const file of files.sort()) digest.update(`${file}\0`).update(fs.readFileSync(nodePath.join(CLI_ROOT, file)));
  return digest.digest('hex');
};

/** The K3s service of a server VM: its release and the fingerprint of its cluster. */
const serviceOf = async ({ provider, vm }) => {
  const { version, active, fingerprint } = await provider.k3sStatus(vm);
  if (!active) throw refusal(`K3s does not run in ${vm}`);
  return { version, fingerprint };
};

/** The stages that act on the plan of this host. Each one reads the live state first. */
const PLAN_STAGES = Object.freeze({
  daemon: ({ provider, spec }) => provider.ensureDaemon({ network: spec.network }),
  storage: ({ provider, spec }) => provider.ensureStorage({ image: spec.image }),
  network: async ({ provider, spec }) => {
    const network = await provider.ensureNetwork(spec.network);
    // The profile names the pool and the bridge.
    await provider.ensureProfile();
    return network;
  },
  'vm-create': ({ provider, spec, machine, self }) =>
    provider.ensureMachine({ machine, image: spec.image, owner: self }),
  'vm-setup': ({ provider, spec, machine }) => provider.setupMachine({ machine, network: spec.network }),
  'vm-identity': ({ provider, machine }) => provider.machineIdentity(machine.id),
  'vm-tunnel': ({ provider, spec, machine, tunnelFileOf }) =>
    provider.ensureTunnel({ vm: machine.id, configuration: machineTunnelOf({ spec, machine, tunnelFileOf }) }),
  'k3s-server': async ({ provider, spec: { cluster }, machine: { id: vm, address } }) => {
    await provider.guestK3s({
      vm,
      args: [
        'server',
        `--version=${cluster.k3sVersion}`,
        `--node-ip=${address}`,
        `--pod-cidr=${cluster.podCidr}`,
        `--service-cidr=${cluster.serviceCidr}`,
        `--flannel-backend=${cluster.flannelBackend}`,
        `--tls-san=${cluster.apiEndpoint.split(':')[0]}`,
      ],
    });
    return serviceOf({ provider, vm });
  },
  'k3s-agent': async ({ provider, spec: { cluster }, machine: { id: vm, address }, args, body }) => {
    const token = await readBody({
      body,
      sha256: args.tokenSha256,
      limit: TOKEN_LIMIT_BYTES,
      label: 'the join token',
    });
    await provider.guestK3s({
      vm,
      args: [
        'agent',
        `--version=${cluster.k3sVersion}`,
        `--server=https://${cluster.apiEndpoint}`,
        `--node-ip=${address}`,
      ],
      input: `${token}`,
    });
    return { id: vm };
  },
});

/** The stage that gives a reader of the LXD API its access: `address` is where the reader connects from. */
const readerStage =
  (reader) =>
  ({ provider, held, self, args: { certificate, address: source } }) => {
    if (!held) throw refusal(`${self} holds no topology plan`);
    return provider.ensureReader({ reader, certificate, source, address: held.spec.hypervisor.managementHost });
  };

/** The stages that name no plan: the state of this host and of a VM, the LXD readers, and the removal of remnants. */
const HOST_STAGES = Object.freeze({
  status: async ({ provider, held }) => ({
    code: stageCodeDigest(),
    ...(await provider.hostState()),
    planId: held?.planId ?? '',
  }),
  'maas-access': readerStage('maas'),
  'metrics-access': readerStage('prometheus'),
  'vm-hardware': async ({ provider, args: { vm } }) => ({ text: await provider.guestHardware(vm) }),
  'vm-remove': ({ provider, self, args: { vm } }) => provider.removeMachine({ vm, owner: self }),
  'volume-remove': ({ provider, args: { volume } }) => provider.removeVolume(volume),
});

/** The stages of the server VM of the cluster, which also serves the agents of other hypervisors. */
const SERVER_STAGES = Object.freeze({
  'k3s-members': async ({ provider, vm }) => ({
    ...(await serviceOf({ provider, vm })),
    members: await provider.clusterMembers(vm),
  }),
  'k3s-label': async ({ provider, vm, args: { agent } }) => {
    await provider.labelAgent({ server: vm, agent });
    return { agent };
  },
  'k3s-forget': async ({ provider, vm, args: { agent } }) => {
    await provider.forgetMember({ server: vm, agent });
    return { agent };
  },
  'k3s-token': async ({ provider, vm, args: { agent } }) => ({
    token: await provider.issueToken({ server: vm, agent }),
  }),
  'k3s-access': async ({ provider, vm }) => ({ access: await provider.clusterAccess(vm) }),
  'k3s-revoke': async ({ provider, vm, args: { tokenId } }) => {
    await provider.guestK3s({ vm, args: ['revoke', `--token-id=${tokenId}`] });
    return { tokenId };
  },
});

/**
 * The wg-quick configuration of a VM. The hub is its only peer.
 * @param {{spec: object, machine: object, tunnelFileOf: Function}} params - `tunnelFileOf`: the factory of a spoke
 *   configuration.
 * @returns {string}
 * @memberof TopologyHost
 */
const machineTunnelOf = ({ spec: { tunnel }, machine, tunnelFileOf }) =>
  tunnelFileOf({
    address: machine.tunnelAddress,
    keyPath: VM_KEY_PATH,
    publicKey: tunnel.hubPublicKey,
    endpoint: tunnel.endpoint,
    cidr: tunnel.cidr,
    forwarding: false,
  });

/**
 * One request of the `hypervisor` action.
 * @param {{args: object, body?: AsyncIterable<Buffer>, authorityKey: string, self: string, tunnelFileOf: Function,
 *   provider?: object, planRoot?: string, run?: Function}} params - `self`: the node id of this host; `tunnelFileOf`:
 *   see {@link machineTunnelOf}; `provider`: the LXD provider.
 * @returns {Promise<object>} The answer.
 * @memberof TopologyHost
 */
const hypervisorSession = async ({
  args,
  body = [],
  authorityKey,
  self,
  tunnelFileOf,
  provider = lxd,
  planRoot,
  run,
}) => {
  const { stage, nodeId, planId, vm } = args;
  if (nodeId !== self) throw refusal(`the request is for ${nodeId}, and this host is ${self}`);
  const trust = { nodeId: self, authorityKey, run, ...(planRoot ? { root: planRoot } : {}) };
  if (stage === 'plan') {
    const text = await readBody({ body, sha256: args.planSha256, limit: PLAN_LIMIT_BYTES, label: 'the topology plan' });
    return receiveTopologyPlan({ body: `${text}`, planId, ...trust });
  }
  const held = heldTopologyPlan(trust);
  if (HOST_STAGES[stage]) return HOST_STAGES[stage]({ provider, held, self, args });
  if (!held) throw refusal(`${self} holds no topology plan`);
  const { spec } = held;
  if (SERVER_STAGES[stage]) {
    const { machine, hypervisor } = spec.cluster.server;
    if (machine !== vm || hypervisor !== self)
      throw refusal(`the K3s server of ${spec.cluster.id} is ${machine} on ${hypervisor}, not ${vm} on ${self}`);
    return SERVER_STAGES[stage]({ provider, vm, args });
  }
  if (held.planId !== planId) throw refusal(`${self} holds the topology plan ${held.planId}, not ${planId}`);
  const machine = spec.machines.find(({ id }) => id === vm);
  if (HYPERVISOR_STAGES[stage].fields.includes('vm') && !machine)
    throw refusal(`the topology plan of ${self} has no VM ${vm}`);
  return withHostLock(
    {
      name: hostLockName('hypervisor-stage', self),
      label: `the stage that runs on ${self}`,
      timeoutMs: STAGE_WAIT_MS,
    },
    () => PLAN_STAGES[stage]({ provider, spec, machine, args, body, self, tunnelFileOf }),
  );
};

/**
 * Brings the VM network of a hypervisor and the WireGuard tunnel of each running VM to the declared topology, and reads
 * the K3s service of each one. It makes, starts, changes and deletes no VM and joins no node: a difference is a warning.
 * @param {{held: object, declared: object, tunnelFileOf: Function, provider?: object}} params - `held`: the plan of
 *   this host; `declared`: the specification of the synced documents.
 * @returns {Promise<{nodeId: string, planId: string, network?: object, machines?: object[], warnings: string[]}>}
 * @throws {Error} When the VM network does not converge.
 * @memberof TopologyHost
 */
const convergeHostTopology = async ({ held, declared, tunnelFileOf, provider = lxd }) => {
  const { nodeId, planId, spec } = held;
  const { fingerprint: cluster } = declared.cluster;
  if (declared.network.subnet !== spec.network.subnet)
    throw refusal(`the VMs of ${nodeId} are in ${spec.network.subnet}, and ${declared.network.subnet} is declared`);
  const { lxd: daemon, instances, volumes } = await provider.hostState();
  if (!daemon) return { nodeId, planId, warnings: ['LXD is not installed'] };
  const warnings = sameTopology(spec, declared, cluster) ? [] : [`the declared topology is not the one of ${planId}`];
  const network = await provider.ensureNetwork(declared.network);
  const { missing, undeclared, stopped, changed } = inventoryDifference({ machines: spec.machines, instances });
  if (missing.length) warnings.push(`missing VMs: ${missing.join(', ')}`);
  if (undeclared.length) warnings.push(`VMs of no topology plan: ${undeclared.join(', ')}`);
  if (volumes.length) warnings.push(`volumes that no VM uses: ${volumes.join(', ')}`);
  if (stopped.length) warnings.push(`stopped VMs: ${stopped.join(', ')}: node bin lxd --restore starts them`);
  warnings.push(...changed);
  const machines = [];
  for (const machine of spec.machines.filter(({ id }) => ![...missing, ...stopped].includes(id))) {
    const { id } = machine;
    try {
      const current = declared.machines.find((entry) => entry.id === id) ?? machine;
      const configuration = machineTunnelOf({ spec: declared, machine: current, tunnelFileOf });
      const { handshakeAt } = await provider.ensureTunnel({ vm: id, configuration });
      const { version, active, fingerprint } = await provider.k3sStatus(id);
      machines.push({ id, handshakeAt, version, active });
      if (!handshakeAt) warnings.push(`${id} has no WireGuard handshake: the hub needs its key`);
      if (!active) warnings.push(`K3s does not run in ${id}`);
      if (fingerprint && cluster && fingerprint !== cluster)
        warnings.push(`${id} serves the cluster ${fingerprint}, not ${cluster}`);
    } catch (error) {
      if (!error.expected) throw error;
      warnings.push(error.message);
    }
  }
  return { nodeId, planId, network, machines, warnings };
};

export { convergeHostTopology, hypervisorSession, stageCodeDigest };
