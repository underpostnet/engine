/**
 * The commands of a hypervisor: the root-workstation authority signs and reconciles its topology, and the host itself
 * converges its VM network and its tunnels in a fleet sync.
 * @module packages/underpost-cli/src/cli/hypervisor.js
 * @namespace UnderpostHypervisor
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import nodePath from 'node:path';
import os from 'node:os';
import { assertNodeCapability } from '@underpostnet/runtime/edge';
import { loggerFactory } from '@underpostnet/runtime/logging';
import Underpost from '../index.js';
import { masterKeyOf, nodeConnection } from './auth.js';
import { controllerNodeOf, requireAuthority, stageRequest, syncInventory, verifiedAuthority } from './commissioning.js';
import { architectureOf, readClusterConf } from './namespace.js';
import {
  readNodeConfig,
  readNodeConfigs,
  readNodeIdentity,
  readTopology,
  csvFactory,
  wireguardClientConfFactory,
  writeNodeIdentity,
} from './wireguard.js';
import { HYPERVISOR_STAGES } from '../server/auth/executor-actions.js';
import { freshnessOf } from '../server/auth/operation-registry.js';
import { VM_PROJECT } from '../server/hypervisor/hypervisor-profile.js';
import {
  accessKubeconfigOf,
  capacityProblems,
  inventoryDifference,
  readTopologyConf,
  sameTopology,
  topologyProblems,
  topologySpecOf,
  writeTopologyConf,
} from '../server/hypervisor/topology.js';
import { removeRemnants, runTopologyStages, withVmHost } from '../server/hypervisor/topology-authority.js';
import { convergeHostTopology, stageCodeDigest } from '../server/hypervisor/topology-host.js';
import {
  createTopologyPlan,
  heldPlanDirectory,
  heldTopologyPlan,
  readTopologyPlan,
  resolveImage,
  topologyPlanBody,
  topologyPlansOf,
} from '../server/hypervisor/topology-plan.js';
import { readDeploymentConfig, withFleetDeclaration } from '../server/provisioning/baremetal-config.js';
import { vmHostProblem } from '../server/provisioning/maas-inventory.js';
import { PLAN_FILES } from '../server/provisioning/commissioning-plan.js';
import { readCommissioningRecord, recoveryStatus, stageEvidence } from '../server/provisioning/commissioning-record.js';
import { canonicalJson } from '../server/runtime/canonical-json.js';
import { hostLockName, withHostLock } from '../server/runtime/host-lock.js';
import { runCommand } from '../server/runtime/process.js';

const logger = loggerFactory(import.meta);

const refusal = (message) => Object.assign(new Error(`[hypervisor] ${message}`), { expected: true });

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

/** The management address of a fleet node, which its WireGuard peer records. */
const managementHostOf = (nodeId) => {
  const { hubHost, peerId } = readNodeConfig(nodeId);
  const address = readTopology()[hubHost]?.peers.find(({ id }) => id === peerId)?.managementHost;
  if (!address) throw refusal(`${nodeId} has no management address in conf.wireguard.json`);
  return address;
};

/**
 * The topology of a hypervisor that the documents of `engine-private/deploy` declare.
 * @param {string} nodeId
 * @returns {object} `topologySpecOf`.
 * @memberof UnderpostHypervisor
 */
const declaredTopologyOf = (nodeId) => {
  const conf = readTopologyConf();
  const problems = topologyProblems({
    conf,
    nodes: readNodeConfigs(),
    groups: readClusterConf()?.production?.groups ?? {},
    managementSubnet: readDeploymentConfig().network?.subnet ?? '',
  });
  if (problems.length) throw refusal(`the declared topology is not valid: ${problems.join('; ')}`);
  const { hubHost } = readNodeConfig(nodeId);
  const { downloadLimitMbit } = readDeploymentConfig().network ?? {};
  const hub = { hubHost, ...readTopology()[hubHost] };
  const spec = topologySpecOf({ conf, nodeId, managementHostOf, hub, downloadLimitMbit });
  const alone = spec.machines.filter(({ tunnelAddress }) => !tunnelAddress).map(({ id }) => id);
  if (alone.length)
    throw refusal(`conf.wireguard.json has no peer for ${alone.join(', ')}: run --configure --apply for ${nodeId}`);
  return spec;
};

/**
 * The log of the runs of a plan, beside its record: each line of the authority and the output of each stage. It stays when
 * the terminal is gone.
 * @param {string} directory - The plan directory.
 * @returns {{file: string, line: (text: string) => void, output: (text: string) => void}} `output` also shows its text.
 */
const runLogOf = (directory) => {
  const file = nodePath.join(directory, PLAN_FILES.log);
  const keep = (text) => fs.appendFileSync(file, text, { mode: 0o600 });
  return {
    file,
    line: (text) => keep(`${new Date().toISOString()} ${text}\n`),
    output: (text) => {
      process.stderr.write(text);
      keep(text);
    },
  };
};

/**
 * Runs `work` with the requests of the authority to the hypervisors of a specification and to the MAAS controller.
 * @param {{spec: object, planId?: string, output?: (text: string) => void}} params - `output`: takes the log of each
 *   hypervisor stage as it arrives.
 * @param {(requests: {host: Function, server: Function, maas: Function}) => Promise<*>} work
 * @returns {Promise<*>} What `work` returns.
 */
const withHypervisors = async ({ spec, planId = '', output = (text) => process.stderr.write(text) }, work) => {
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-topology-'));
  const requestTo =
    (nodeId) =>
    async (stage, { plan, secret, ...fields } = {}) => {
      const text = secret ?? (plan ? topologyPlanBody(plan) : '');
      const body = text ? nodePath.join(scratch, `${stage}.body`) : '';
      const { plan: planned, operation } = HYPERVISOR_STAGES[stage];
      const send = () =>
        stageRequest({
          node: controllerNodeOf(nodeId, { source: 'conf.hypervisor.json', capability: 'lxd-vm-host' }),
          action: 'hypervisor',
          stage,
          nodeId,
          planId: planned === false ? '' : planId,
          scratch,
          log: output,
          ...(plan ? { planSha256: sha256(text) } : {}),
          ...(secret ? { tokenSha256: sha256(text) } : {}),
          ...(body ? { body } : {}),
          ...fields,
        });
      if (body) fs.writeFileSync(body, text, { mode: 0o600 });
      try {
        // A stage that gives a credential runs on a fresh policy.
        return await (freshnessOf(operation) === 'sensitive'
          ? Underpost.wireguard.withConfirmation(nodeId, send)
          : send());
      } finally {
        if (body) fs.rmSync(body, { force: true });
      }
    };
  const { nodeId, managementHost: address } = spec.hypervisor;
  const maas = async (stage, fields = {}) => {
    const node = controllerNodeOf(readDeploymentConfig().maas.controller, { source: 'maas.controller' });
    return stageRequest({ node, stage, nodeId, address, scratch, ...fields });
  };
  try {
    return await work({ host: requestTo(nodeId), server: requestTo(spec.cluster.server.hypervisor), maas });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
};

/** The newest signed topology plan of a hypervisor on this authority with its record, or null. */
const newestPlanOf = (nodeId, authorityKey) => {
  const directory = topologyPlansOf(nodeId).at(-1);
  if (!directory) return null;
  const { plan, digest } = readTopologyPlan({ directory, authorityKey, nodeId });
  const record = readCommissioningRecord(nodePath.join(directory, PLAN_FILES.record), { ...plan, digest });
  return { directory, plan, digest, record };
};

/** The fingerprint of the cluster that the plan of a record made; empty for none. */
const bootstrappedBy = (record) => stageEvidence(record, 'k3s-control-initialized')?.fingerprint ?? '';

/** Whether a hypervisor needs no image download for a plan: it has the image, or each VM of the plan. */
const holdsImageOf = ({ spec: { image, machines } }, { images, instances }) =>
  images.includes(image.fingerprint) || machines.every(({ id }) => instances.some(({ name }) => name === id));

/**
 * The signed plan of the declared topology: the newest one while it holds that topology and its image is on the host or
 * is the newest one, else a new one. A new plan takes the capacity check of the live host and the newest image.
 * @param {{nodeId: string, options: object}} params - `options`: `masterKey`.
 * @returns {Promise<{directory: string, plan: object, digest: string, created: boolean}>}
 */
const signedPlanOf = async ({ nodeId, options }) => {
  const { context, authorityKey } = verifiedAuthority();
  requireAuthority(context);
  const spec = declaredTopologyOf(nodeId);
  const newest = newestPlanOf(nodeId, authorityKey);
  const current = newest && sameTopology(newest.plan.spec, spec, bootstrappedBy(newest.record));
  if (current && newest.record.state === 'ready') return { ...newest, created: false };
  const state = await withHypervisors({ spec }, ({ host }) => host('status'));
  if (current && holdsImageOf(newest.plan, state)) return { ...newest, created: false };
  const image = await resolveImage({ alias: spec.cluster.image, architecture: architectureOf(nodeId) });
  if (current && canonicalJson(newest.plan.spec.image) === canonicalJson(image)) return { ...newest, created: false };
  const problems = capacityProblems({ machines: spec.machines, state });
  if (problems.length) throw refusal(`no plan is signed for ${nodeId}: ${problems.join('; ')}`);
  return {
    ...createTopologyPlan({ spec, image, key: masterKeyOf(context.verified.paths, options) }),
    created: true,
  };
};

/**
 * `--topology-show`: the declared topology of a hypervisor, its newest signed plan with the state of its record, how the
 * live VMs differ, the nodes of its cluster and its MAAS VM host. It changes nothing.
 * @param {string} nodeId
 * @returns {Promise<object>}
 * @memberof UnderpostHypervisor
 */
const showTopology = async (nodeId) => {
  const { context, authorityKey } = verifiedAuthority();
  requireAuthority(context);
  const spec = declaredTopologyOf(nodeId);
  const newest = newestPlanOf(nodeId, authorityKey);
  // A host that does not answer is part of the state.
  const [state, k3s, controller] = await withHypervisors({ spec }, ({ host, server, maas }) =>
    Promise.all(
      [
        () => host('status'),
        // A cluster with no fingerprint has no server VM yet.
        async () => spec.cluster.fingerprint && server('k3s-members', { vm: spec.cluster.server.machine }),
        () => maas('vm-host-status'),
      ].map((read) => read().catch((error) => ({ unreachable: error.message }))),
    ),
  );
  const { instances, code, ...host } = state;
  const live = instances
    ? {
        ...host,
        codeCurrent: code === stageCodeDigest(),
        project: VM_PROJECT,
        ...inventoryDifference({ machines: spec.machines, instances }),
        capacity: capacityProblems({ machines: spec.machines, state: { ...host, instances } }),
      }
    : state;
  const vms = (instances ?? []).map(({ name }) => name);
  const maas = controller.unreachable
    ? controller
    : { ...controller, problem: vmHostProblem({ vmHost: controller.vmHost, vms }) };
  const shown = {
    nodeId,
    declared: spec,
    plan: newest && {
      planId: newest.plan.planId,
      image: newest.plan.spec.image,
      current: sameTopology(newest.plan.spec, spec, bootstrappedBy(newest.record)),
      log: runLogOf(newest.directory).file,
      ...recoveryStatus(newest.record),
    },
    live,
    k3s,
    maas,
  };
  console.log(JSON.stringify(shown, null, 2));
  return shown;
};

/** `--topology-plan`: signs the declared topology of a hypervisor when its newest plan does not hold it. */
const planTopology = async (nodeId, options = {}) => {
  const { directory, plan, created } = await signedPlanOf({ nodeId, options });
  const { cluster, network, machines, image } = plan.spec;
  console.log(JSON.stringify({ planId: plan.planId, created, directory, cluster, network, machines, image }, null, 2));
  return plan;
};

/**
 * `--topology-reconcile`: without `apply`, {@link showTopology}. With it, runs the stages of the signed plan from the
 * next one of its record, and signs a plan first when the declared topology has none.
 * @param {string} nodeId
 * @param {object} options - `apply`, `topologyRemove` ({@link removeRemnants}), `approveHubChange` (writes the WireGuard
 *   keys of the VMs to their peers) and `masterKey`.
 * @returns {Promise<{record: object, waiting: string}|object>}
 * @memberof UnderpostHypervisor
 */
const reconcileTopology = async (nodeId, options = {}) => {
  if (options.apply !== true) {
    if (options.topologyRemove) throw refusal('--topology-remove goes with --topology-reconcile --apply');
    return showTopology(nodeId);
  }
  const log = (line) => logger.info(`[hypervisor] ${nodeId}: ${line}`);
  return withHostLock(
    { name: hostLockName('topology', nodeId), label: 'one topology run of a hypervisor at a time', wait: false },
    async () => {
      requireAuthority(verifiedAuthority().context);
      const spec = declaredTopologyOf(nodeId);
      return withHypervisors({ spec }, async ({ host, server, maas }) => {
        // The stages run the code of the host, not the one of this checkout.
        if ((await host('status')).code !== stageCodeDigest())
          throw refusal(
            `${nodeId} has other hypervisor code than this checkout, and nothing was changed: publish the control plane, ` +
              `sync it with ${nodeId} in --nodes, then run the same command`,
          );
        return withVmHost({ maas, host, log }, async () => {
          await removeRemnants({ names: csvFactory(options.topologyRemove), spec, host, server, log });
          return runTopology(nodeId, options, log);
        });
      });
    },
  );
};

const runTopology = async (nodeId, options, show) => {
  const { directory, plan, digest } = await signedPlanOf({ nodeId, options });
  const runLog = runLogOf(directory);
  const log = (line) => {
    show(line);
    runLog.line(line);
  };
  log(`runs ${plan.planId}: ${runLog.file} keeps this log`);
  const { spec, planId } = plan;
  const { hubHost } = readNodeConfig(nodeId);
  const { context } = verifiedAuthority();
  const result = await withHypervisors({ spec, planId, output: runLog.output }, ({ host, server }) =>
    runTopologyStages({
      directory,
      plan,
      digest,
      host,
      server,
      signingKey: masterKeyOf(context.verified.paths, options),
      hubNode: readNodeConfigs().find((node) => node.role === 'hub' && node.hubHost === hubHost)?.nodeName ?? hubHost,
      peerKeys: () => Object.fromEntries(readTopology()[hubHost].peers.map(({ id, publicKey }) => [id, publicKey])),
      registerPeers: options.approveHubChange
        ? (keys) =>
            withFleetDeclaration(() => {
              for (const [peerAdd, publicKey] of Object.entries(keys))
                Underpost.wireguard.peerAdd({ peerAdd, hubHost, publicKey, buildConf: true });
            })
        : null,
      recordFingerprint: (fingerprint) =>
        withFleetDeclaration(() => {
          const conf = readTopologyConf();
          conf.clusters[spec.cluster.id].fingerprint = fingerprint;
          writeTopologyConf(conf);
        }),
      markInService: async () => {
        const node = readNodeConfig(nodeId);
        if (node.lifecycle !== 'commissioning') return;
        const problems = Underpost.event.bindingProblems({ policy: context.verified.policy, nodeId });
        if (problems.length) throw refusal(`the fleet cannot take ${nodeId} in service: ${problems.join('; ')}`);
        writeNodeIdentity({ ...node, lifecycle: '' });
        await syncInventory(nodeId);
      },
      log,
    }),
  ).catch((error) => {
    runLog.line(error.message);
    throw error;
  });
  if (result.waiting) {
    runLog.line(`blocked: ${result.waiting}`);
    logger.warn(`[hypervisor] ${nodeId} is blocked: ${result.waiting}`);
  } else
    log(
      `the topology ${planId} is ready and the host is in service. Commit and push engine-private, then sync the ` +
        'control node, so that the fleet uses it.',
    );
  return result;
};

/**
 * Makes the access of Prometheus to the LXD metrics of a hypervisor: a new client certificate, which LXD trusts in the
 * place of the last one.
 * @param {{nodeId: string, host: Function, source: string}} params - `source`: the address Prometheus connects from.
 * @returns {Promise<{nodeId: string, certificate: string, key: string, authority: string}>} `authority`: the
 *   certificate of the LXD API.
 */
const metricsAccessFrom = async ({ nodeId, host, source }) => {
  const { stdout } = await runCommand(
    'openssl',
    [
      ...['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-sha256'],
      ...['-days', '3650', '-subj', '/CN=prometheus', '-addext', 'extendedKeyUsage=clientAuth'],
      ...['-keyout', '-', '-out', '-'],
    ],
    { silent: true, disableLog: true },
  );
  const [key, certificate] = stdout.match(/-----BEGIN ([A-Z ]+)-----[^-]+-----END \1-----\n/g);
  const { authority } = await host('metrics-access', { certificate, address: source });
  return { nodeId, certificate, key, authority };
};

/**
 * `--cluster-access`: gives root of a node the administrator access to the K3s cluster of a hypervisor. The node reaches
 * the API at the tunnel address of the server VM. The control node runs Prometheus: it also gets
 * {@link metricsAccessFrom}. Each credential is in the body of signed requests only.
 * @param {string} nodeId - The hypervisor.
 * @param {string} receiver - The node that gets the access.
 * @returns {Promise<void>}
 * @memberof UnderpostHypervisor
 */
const giveClusterAccess = async (nodeId, receiver) => {
  requireAuthority(verifiedAuthority().context);
  const { cluster, ...spec } = declaredTopologyOf(nodeId);
  if (!cluster.fingerprint) throw refusal(`${cluster.id} has no fingerprint: run --topology-reconcile --apply first`);
  const peer = readTopology()[readNodeConfig(nodeId).hubHost].peers.find(({ id }) => id === cluster.server.machine);
  const connection = nodeConnection({ node: receiver, user: 'root' });
  if (!connection) throw refusal(`no linked key of the root binding reaches ${receiver}: link the fleet-sync key`);
  const { admin, metrics } = await withHypervisors({ spec: { cluster, ...spec } }, async ({ host, server }) => ({
    admin: (await server('k3s-access', { vm: cluster.server.machine })).access,
    metrics:
      readNodeConfig(receiver).role === 'control'
        ? await metricsAccessFrom({ nodeId, host, source: managementHostOf(receiver) })
        : null,
  }));
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-cluster-access-'));
  /** Runs one CLI command on the receiver, which reads `document` from stdin. */
  const send = (argv, document) => {
    const text = JSON.stringify(document);
    const body = nodePath.join(scratch, 'access.json');
    fs.writeFileSync(body, text, { mode: 0o600 });
    return Underpost.wireguard.withConfirmation(receiver, () =>
      Underpost.ssh.runRequest({
        action: 'cli',
        args: { argv, stdinSha256: sha256(text) },
        body: [body],
        remote: true,
        host: connection.host,
        user: connection.user,
      }),
    );
  };
  try {
    const address = `${peer.address}`.split('/')[0];
    const access = accessKubeconfigOf({ clusterId: cluster.id, address, apiEndpoint: cluster.apiEndpoint, admin });
    await send(['cluster', '--access', '-'], access);
    if (metrics) await send(['monitor', '--all', 'production', '--metrics-access', '-'], metrics);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  logger.info(`[hypervisor] root of ${receiver} reaches ${cluster.id}: kubectl --context ${cluster.id} get nodes`);
  if (metrics)
    logger.info(`[hypervisor] Prometheus of ${receiver} can read the VMs of ${nodeId}: sync the observability stack`);
};

/**
 * The hardware of a VM of a hypervisor, for its MAAS machine. It changes nothing.
 * @param {{nodeId: string, vm: string}} params - `nodeId`: the hypervisor.
 * @returns {Promise<string>}
 * @memberof UnderpostHypervisor
 */
const readMachineHardware = async ({ nodeId, vm }) => {
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-vm-hardware-'));
  try {
    const node = controllerNodeOf(nodeId, { source: 'conf.hypervisor.json', capability: 'lxd-vm-host' });
    const { text } = await stageRequest({ node, action: 'hypervisor', stage: 'vm-hardware', nodeId, vm, scratch });
    return text;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
};

/** The topology plan that this host holds; null for a host that is no hypervisor. */
const hostTopologyPlan = () => {
  const { nodeName: nodeId } = readNodeIdentity();
  if (!nodeId || !fs.existsSync(heldPlanDirectory(nodeId))) return null;
  return heldTopologyPlan({ nodeId, authorityKey: verifiedAuthority().authorityKey });
};

/**
 * `lxd --topology-sync`, the step of a fleet sync on a hypervisor: {@link convergeHostTopology} with the synced
 * documents.
 * @returns {Promise<object>} The report.
 * @throws {Error} When the VM network does not converge.
 * @memberof UnderpostHypervisor
 */
const syncHostTopology = async () => {
  const node = readNodeIdentity();
  assertNodeCapability({ node, capability: 'lxd-vm-host', operation: 'a topology sync' });
  const { nodeName: nodeId } = node;
  const held = hostTopologyPlan();
  const report = held
    ? await convergeHostTopology({
        held,
        declared: declaredTopologyOf(nodeId),
        tunnelFileOf: wireguardClientConfFactory,
      })
    : { nodeId, planId: '', warnings: ['no topology plan'] };
  for (const warning of report.warnings) logger.warn(`[hypervisor] ${nodeId}: ${warning}`);
  if (report.warnings.length)
    logger.warn(`[hypervisor] on the authority: node bin baremetal ${nodeId} --topology-reconcile shows the state`);
  logger.info(`[hypervisor] ${nodeId}: the topology sync is complete`, report);
  return report;
};

export {
  giveClusterAccess,
  hostTopologyPlan,
  planTopology,
  readMachineHardware,
  reconcileTopology,
  showTopology,
  syncHostTopology,
};
