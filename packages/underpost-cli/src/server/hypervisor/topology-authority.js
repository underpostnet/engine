/**
 * The stages of a topology plan, which the root-workstation authority runs in order. Each stage is a typed request to
 * the hypervisor of the plan, or to the hypervisor of the server VM. A run continues from the record and from the live
 * state: no stage makes a VM, an identity or a K3s node a second time.
 * @module packages/underpost-cli/src/server/hypervisor/topology-authority.js
 * @namespace TopologyAuthority
 */

import fs from 'node:fs';
import nodePath from 'node:path';
import { PLAN_FILES, writeSignedDocument } from '../provisioning/commissioning-plan.js';
import {
  blockStage,
  failStage,
  nextStage,
  passStage,
  readCommissioningRecord,
  skipStage,
  stageEvidence,
  withdrawStage,
  writeCommissioningRecord,
} from '../provisioning/commissioning-record.js';
import { VM_PROJECT } from './hypervisor-profile.js';
import { capacityProblems, inventoryDifference } from './topology.js';
import { TOPOLOGY_NAMESPACE } from './topology-plan.js';

/** How long the members of a cluster can need to become ready. */
const MEMBERSHIP_LIMIT_MS = 5 * 60 * 1000;
const MEMBERSHIP_POLL_MS = 10 * 1000;

const refusal = (message) => Object.assign(new Error(`[hypervisor] ${message}`), { expected: true });

/** A reason to wait for the operator: the stage is blocked, and the same command continues it. */
class Waiting extends Error {}

/** The values that more than one VM has. */
const repeated = (values) => [...new Set(values.filter((value, index) => values.indexOf(value) !== index))];

/** Why a live node is not the member that a plan declares; empty when it is. */
const memberProblems = ({ members, machine, version }) => {
  const member = members.find(({ name }) => name === machine.id);
  if (!member) return [`${machine.id} is no node of the cluster`];
  return [
    ...(member.ready ? [] : [`${machine.id} is not Ready`]),
    ...(member.address === machine.address ? [] : [`${machine.id} has the node address ${member.address}`]),
    ...(member.version === version ? [] : [`${machine.id} runs ${member.version}, not ${version}`]),
  ];
};

/**
 * Runs the work on a hypervisor, then brings MAAS to what the work leaves, also after a failure: MAAS records each VM and
 * registers the host, the host takes the certificate of MAAS, and MAAS reads the host. MAAS then shows the machine and its
 * VMs as `Deployed`. MAAS is an inventory: when it does not answer, the result of the work stays.
 * @param {{maas: (stage: string, fields?: object) => Promise<{vmHost: object|null, certificate?: string,
 *   controller?: string}>, host: Function, log: (line: string) => void}} params - `maas`: a `commission` request to the
 *   MAAS controller for this hypervisor; `host`: see {@link runTopologyStages}.
 * @param {() => Promise<object>} work
 * @returns {Promise<object>} What `work` returns.
 * @memberof TopologyAuthority
 */
const withVmHost = async ({ maas, host, log }, work) => {
  const converge = async () => {
    const { lxd, instances } = await host('status');
    if (!lxd) return;
    const vms = instances.map(({ name, macAddress }) => ({ name, macAddress }));
    const { certificate, controller } = await maas('vm-host-register', { vms });
    if (certificate) await host('maas-access', { certificate, address: controller });
    const { vmHost } = await maas('vm-host-refresh');
    const shown = vmHost.machines.map(({ name, status }) => `${name} (${status})`);
    log(`MAAS has the VM host ${vmHost.name}, with the VMs: ${shown.join(', ') || 'none'}`);
  };
  try {
    return await work();
  } finally {
    await converge().catch((error) =>
      log(`the MAAS VM host is not converged, the next run tries again: ${error.message}`),
    );
  }
};

/**
 * Deletes what the operator names in the LXD project of a topology: a VM that a plan of the host made, or a volume that
 * no VM uses. The K3s cluster also forgets the VM. The stages that follow make a declared VM again.
 * @param {{names?: string[], spec: object, host: Function, server: Function, log: (line: string) => void}} params -
 *   `spec`: the declared topology; `host`, `server`: see {@link runTopologyStages}.
 * @returns {Promise<void>}
 * @throws {Error} For the server VM of a live cluster, before the first deletion.
 * @memberof TopologyAuthority
 */
const removeRemnants = async ({ names = [], spec: { cluster }, host, server, log }) => {
  if (!names.length) return;
  const { machine: vm } = cluster.server;
  if (cluster.fingerprint && names.includes(vm))
    throw refusal(
      `${vm} holds the data of the cluster ${cluster.id} (${cluster.fingerprint}): empty the fingerprint of the ` +
        'cluster in conf.hypervisor.json first, which declares a new cluster',
    );
  const { instances, volumes } = await host('status');
  for (const name of names) {
    if (volumes.includes(name)) await host('volume-remove', { volume: name });
    else if (instances.some((instance) => instance.name === name)) {
      await host('vm-remove', { vm: name });
      if (cluster.fingerprint) await server('k3s-forget', { vm, agent: name });
    } else {
      log(`${name} is not in the LXD project ${VM_PROJECT}`);
      continue;
    }
    log(`${name} is deleted`);
  }
};

/**
 * Runs the stages of a plan from the next one of its record.
 * @param {object} params
 * @param {string} params.directory - The plan directory of the authority.
 * @param {object} params.plan
 * @param {string} params.digest
 * @param {(stage: string, fields?: object) => Promise<object>} params.host - A `hypervisor` request to the host of the
 *   plan.
 * @param {(stage: string, fields?: object) => Promise<object>} params.server - A `hypervisor` request to the host of
 *   the server VM: the same host, or another one.
 * @param {() => Record<string, string>} params.peerKeys - The public key of each registered WireGuard peer, by id.
 * @param {((keys: Record<string, string>) => Promise<void>)|null} params.registerPeers - Writes the keys of the VMs to
 *   the WireGuard topology; null without the approval of the operator.
 * @param {string} params.hubNode - The node id of the WireGuard hub.
 * @param {(fingerprint: string) => Promise<void>} params.recordFingerprint - Writes the fingerprint of a new cluster.
 * @param {() => Promise<void>} params.markInService - Puts the hypervisor in service.
 * @param {string} params.signingKey
 * @param {(line: string) => void} [params.log]
 * @param {(ms: number) => Promise<void>} [params.sleep]
 * @param {() => Date} [params.now]
 * @param {Function} [params.run] - Signs the report.
 * @returns {Promise<{record: object, waiting: string}>} `waiting`: why the next stage is blocked.
 * @memberof TopologyAuthority
 */
const runTopologyStages = async ({
  directory,
  plan,
  digest,
  host,
  server,
  peerKeys,
  registerPeers = null,
  hubNode,
  recordFingerprint,
  markInService,
  signingKey,
  log = () => {},
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = () => new Date(),
  run,
}) => {
  const { nodeId, planId, spec } = plan;
  const { cluster, machines } = spec;
  const file = nodePath.join(directory, PLAN_FILES.record);
  const actor = { actor: 'authority' };
  let record = readCommissioningRecord(file, { ...plan, digest });
  const write = (next) => {
    record = next;
    writeCommissioningRecord(file, record);
  };
  /** Runs one request for each VM of a list, one after the other. */
  const each = async (stage, select = () => true) => {
    const answers = [];
    for (const { id } of machines.filter(select)) {
      log(`${stage} ${id}`);
      answers.push(await host(stage, { vm: id }));
    }
    return answers;
  };
  const isAgent = ({ role }) => role === 'agent';
  const serverVm = { vm: cluster.server.machine };
  const membersOf = () => server('k3s-members', serverVm);

  const join = async (machine) => {
    const { token } = await server('k3s-token', { ...serverVm, agent: machine.id });
    try {
      await host('k3s-agent', { vm: machine.id, secret: token });
    } finally {
      // An agent that joined uses its own certificate.
      await server('k3s-revoke', { ...serverVm, tokenId: token.split('::')[1].split('.')[0] });
    }
  };

  const verifyMembers = async () => {
    const started = now().getTime();
    for (;;) {
      const { members, fingerprint } = await membersOf();
      const problems = machines.flatMap((machine) => memberProblems({ members, machine, version: cluster.k3sVersion }));
      if (!problems.length) return { members, fingerprint };
      if (now().getTime() - started >= MEMBERSHIP_LIMIT_MS) throw refusal(problems.join('; '));
      log(`waits: ${problems.join('; ')}`);
      await sleep(MEMBERSHIP_POLL_MS);
    }
  };

  /** Refuses a run that would make the server VM of a live cluster again: the data of the cluster was on it. */
  const keepServer = ({ missing }) => {
    const known = cluster.fingerprint || stageEvidence(record, 'k3s-control-initialized')?.fingerprint;
    if (known && missing.includes(cluster.server.machine))
      throw refusal(
        `${cluster.server.machine} is gone, and the cluster ${cluster.id} (${known}) with it. Restore the VM, or empty ` +
          'the fingerprint of the cluster in conf.hypervisor.json: the next plan then makes a new cluster',
      );
  };

  /** Each stage returns its evidence, or why it does not apply. It throws {@link Waiting} for the operator, and another error for a failure. */
  const work = {
    'hypervisor-capability-verified': async () => {
      const { release, kvm, kubeadm, lxd } = await host('status');
      if (!/^rocky 9(\.|$)/.test(release))
        throw refusal(`${nodeId} runs ${release || 'an unknown release'}, not Rocky Linux 9`);
      if (!kvm)
        throw refusal(`${nodeId} has no /dev/kvm: turn on the CPU virtualization (VT-x or AMD-V) in its firmware`);
      if (kubeadm) throw refusal(`${nodeId} is a member of a kubeadm cluster: take it out with --unenroll first`);
      return { release, kvm, lxd };
    },
    'vm-plan-validated': async () => {
      const state = await host('status');
      const problems = capacityProblems({ machines, state });
      if (problems.length) throw refusal(problems.join('; '));
      const { cpus, memoryMiB, diskFreeGiB } = state;
      const difference = inventoryDifference({ machines, instances: state.instances });
      keepServer(difference);
      return { cpus, memoryMiB, diskFreeGiB, ...difference };
    },
    'lxd-host-ready': async () => {
      await host('plan', { plan: directory });
      return host('daemon');
    },
    'lxd-storage-ready': () => host('storage'),
    'lxd-network-ready': () => host('network'),
    'vm-created': async () => ({ machines: await each('vm-create') }),
    'vm-os-verified': async () => ({ machines: await each('vm-setup') }),
    'vm-identity-enrolled': async () => {
      const identities = await each('vm-identity');
      const shared = [
        ...repeated(identities.map(({ machineId }) => machineId)),
        ...repeated(identities.map(({ publicKey }) => publicKey)),
      ];
      if (shared.length) throw refusal(`two VMs share an identity: ${shared.join(', ')}`);
      const held = peerKeys();
      const foreign = identities.filter(({ id, publicKey }) =>
        Object.entries(held).some(([peer, key]) => key === publicKey && peer !== id),
      );
      if (foreign.length)
        throw refusal(`${foreign.map(({ id }) => id).join(', ')} has the WireGuard key of another peer`);
      const fresh = identities.filter(({ id, publicKey }) => held[id] !== publicKey);
      if (fresh.length) {
        if (!registerPeers)
          throw new Waiting(
            `the hub does not know the WireGuard keys of ${fresh.map(({ id }) => id).join(', ')}: run the same command ` +
              'with --approve-hub-change',
          );
        await registerPeers(Object.fromEntries(fresh.map(({ id, publicKey }) => [id, publicKey])));
      }
      return { machines: identities };
    },
    'vm-network-enrolled': async () => {
      const tunnels = await each('vm-tunnel');
      const silent = tunnels.filter(({ handshakeAt }) => !handshakeAt).map(({ id }) => id);
      if (silent.length)
        throw new Waiting(
          `${hubNode} gives no handshake to ${silent.join(', ')}: commit and push engine-private, run node bin wireguard ` +
            `--sync --config-only --nodes ${hubNode}, then run the same command`,
        );
      return { machines: tunnels };
    },
    'k3s-control-initialized': async () => {
      const own = machines.some(({ id }) => id === cluster.server.machine);
      if (!own && !cluster.fingerprint)
        throw refusal(`the cluster ${cluster.id} has no fingerprint: reconcile ${cluster.server.hypervisor} first`);
      const live = own ? await host('k3s-server', serverVm) : await server('k3s-members', serverVm);
      if (cluster.fingerprint && live.fingerprint !== cluster.fingerprint)
        throw refusal(
          `${cluster.server.machine} serves the cluster ${live.fingerprint}, and the plan is for ${cluster.fingerprint}`,
        );
      // The cluster can hold a node of an earlier VM with the name of a new one.
      for (const { id, created } of stageEvidence(record, 'vm-created').machines)
        if (created && id !== cluster.server.machine) await server('k3s-forget', { ...serverVm, agent: id });
      if (!own)
        return {
          notApplicable: `${cluster.server.machine} on ${cluster.server.hypervisor} serves ${live.fingerprint}`,
        };
      if (!cluster.fingerprint) await recordFingerprint(live.fingerprint);
      return { cluster: cluster.id, server: cluster.server, fingerprint: live.fingerprint, version: live.version };
    },
    'k3s-worker-joined': async () => {
      const agents = machines.filter(isAgent);
      if (!agents.length) return { notApplicable: `the plan has no agent VM on ${nodeId}` };
      for (const machine of agents) {
        const present = (await membersOf()).members.find(({ name }) => name === machine.id);
        if (!present?.ready) {
          log(`k3s-agent ${machine.id}`);
          await join(machine);
        }
      }
      return { agents: agents.map(({ id }) => id) };
    },
    'cluster-membership-verified': async () => {
      const { members, fingerprint } = await verifyMembers();
      for (const { id } of machines.filter(isAgent)) await server('k3s-label', { ...serverVm, agent: id });
      return { cluster: cluster.id, fingerprint, members };
    },
    'hypervisor-ready': async () => {
      const { instances } = await host('status');
      const difference = inventoryDifference({ machines, instances });
      const missing = [...difference.missing, ...difference.stopped];
      if (missing.length) throw refusal(`these VMs do not run: ${missing.join(', ')}`);
      return { cluster: cluster.id, machines: machines.map(({ id, role }) => ({ id, role })), ...difference };
    },
  };

  // A VM that is gone or stopped opens its stage again: the stages after it depend on it.
  if (stageEvidence(record, 'vm-created')) {
    const { instances } = await host('status');
    const { missing, stopped } = inventoryDifference({ machines, instances });
    keepServer({ missing });
    if (missing.length || stopped.length)
      write(
        withdrawStage(
          record,
          'vm-created',
          [
            ...(missing.length ? [`missing: ${missing.join(', ')}`] : []),
            ...(stopped.length ? [`stopped: ${stopped.join(', ')}`] : []),
          ].join('; '),
          { ...actor, now: now() },
        ),
      );
  }

  while (record.state !== 'ready') {
    const stage = nextStage(record);
    log(`${stage} starts`);
    try {
      const evidence = await work[stage]();
      if (stage === 'hypervisor-ready') await markInService();
      const change = evidence.notApplicable ? skipStage : passStage;
      write(change(record, stage, evidence.notApplicable ?? evidence, { ...actor, now: now() }));
      log(evidence.notApplicable ? `${stage} does not apply: ${evidence.notApplicable}` : `${stage} passed`);
    } catch (error) {
      if (error instanceof Waiting) {
        write(blockStage(record, stage, error.message, { ...actor, now: now() }));
        return { record, waiting: error.message };
      }
      write(failStage(record, stage, error.message, { ...actor, now: now() }));
      throw refusal(`${nodeId}: ${stage} of ${planId} failed: ${error.message}`);
    }
  }
  const report = nodePath.join(directory, `report-${record.entries.length}.json`);
  writeReport({ file: report, record, key: signingKey, now: now(), run });
  return { record, waiting: '' };
};

/** Signs the report of a ready record, one time for each state of its chain. */
const writeReport = ({ file, record, key, now, run }) => {
  if (fs.existsSync(file)) return;
  writeSignedDocument({
    file,
    document: {
      kind: 'underpost-topology-report',
      schemaVersion: 1,
      planId: record.planId,
      planDigest: record.planDigest,
      nodeId: record.nodeId,
      recordDigest: record.entries.at(-1).digest,
      cluster: stageEvidence(record, 'cluster-membership-verified').fingerprint,
      machines: stageEvidence(record, 'hypervisor-ready').machines,
      signedAt: now.toISOString(),
    },
    key,
    namespace: TOPOLOGY_NAMESPACE,
    run,
  });
};

export { MEMBERSHIP_LIMIT_MS, removeRemnants, runTopologyStages, withVmHost };
