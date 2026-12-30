/**
 * The commissioning commands of `underpost baremetal`. The parties keep apart:
 * - the authority (the workstation of the operator) checks the policy, the cluster and the MAAS address, signs the
 *   plan, builds the boot medium or the NFS root release, starts the session and enrolls the node;
 * - the MAAS provisioning controller that the node document names watches MAAS, and for an install it serves the boot
 *   and runs the controller stages. It is this host or a fleet node, reached through the `commission` executor action;
 * - for an NFS root, the boot service of the deployment policy serves the boot files (`commission`), and the NFS
 *   target of the node document holds and exports the releases and the state of the node (`nfs-root`). A stage of this
 *   host runs in this process, after the same decision;
 * - the Kubernetes control plane issues the join token through its own typed actions.
 * It reads the documents that own each fact and gives them to the provisioning modules, which hold the rules.
 * @module packages/underpost-cli/src/cli/commissioning.js
 * @namespace UnderpostCommissioning
 */

import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { runCommandSync } from '@underpostnet/runtime/process';
import Underpost from '../index.js';
import { assertNodeCapability } from '@underpostnet/runtime/edge';
import { authContext, fleetNodes, masterKeyOf, nodeConnection } from './auth.js';
import { readClusterConf } from './namespace.js';
import { kickstartLibrary } from './kickstart.js';
import {
  lastFleetSync,
  lastSyncFile,
  readNodeConfig,
  readNodeConfigs,
  readNodeIdentity,
  readTopology,
  wireguardClientConfFactory,
  writeNodeIdentity,
} from './wireguard.js';
import { authorityReasons, decide } from '../server/auth/authorization.js';
import { bindingOf, hostAccountsOf } from '../server/auth/policy.js';
import { loginsOf } from '../server/auth/host-accounts.js';
import { EXECUTOR_ACTIONS } from '../server/auth/executor-actions.js';
import { catalogDigest } from '../server/auth/operation-registry.js';
import { requestStatus, sendRequest } from '../server/auth/request-client.js';
import { ensureIptablesRule } from '../server/ops/host-tooling.js';
import { commitHolds, mirrorOf, sourceBundles } from '../server/git/source-bundle.js';
import {
  administratorsOf,
  provisioningSpecOf,
  provisioningSpecProblems,
} from '../server/provisioning/node-provisioning-spec.js';
import {
  PLAN_ARTIFACTS,
  PLAN_FILES,
  PLAN_MAX_LIFETIME_MS,
  commissioningPathsOf,
  commissioningRoot,
  commissioningSignerLine,
  readCommissioningPlan,
  readSignedDocument,
  writeSignedDocument,
} from '../server/provisioning/commissioning-plan.js';
import {
  nextStage,
  stageEvidence,
  readCommissioningRecord,
  recoveryStatus,
  writeCommissioningRecord,
} from '../server/provisioning/commissioning-record.js';
import {
  CONTROLLER_STAGES,
  commissionSession,
  controllerKeyOf,
  plansOf,
  receivedPlanOf,
  runControllerStages,
} from '../server/provisioning/commissioning-controller.js';
import { cidrContains, verifyManagementAddress } from '../server/provisioning/management-address.js';
import {
  readDeploymentConfig,
  readWorkflowProfiles,
  resolveNodeConfig,
  withFleetDeclaration,
} from '../server/provisioning/baremetal-config.js';
import {
  AUTHORITY_STAGES,
  createCommissioningPlan,
  runAuthorityStages,
  withdrawMember,
} from '../server/provisioning/commissioning-authority.js';
import { joinEndpointProblems, joinVersionsOf } from '../server/provisioning/cluster-membership.js';
import {
  BOOT_DIRECTORY,
  BOOT_FILES,
  MEDIUM_LABEL,
  buildCommissioningMedium,
  buildIpxeBoot,
  fetchBootIso,
  stageIpxeBoot,
} from '../server/provisioning/commissioning-medium.js';
import {
  BOOT_ARTIFACTS,
  TFTP_FILES,
  latestReleaseOf,
  releaseIdOf,
  rootfsBuildPathsOf,
  rootfsManifestDigest,
  rootfsManifestOf,
  rootfsManifestProblems,
} from '../server/provisioning/nfs-root.js';
import { BOOT_ADAPTERS } from '../server/provisioning/boot-adapters.js';
import { bootSession } from '../server/provisioning/nfs-root-boot.js';
import { runNfsRootSession } from '../server/provisioning/nfs-root-session.js';
import { nfsRootSession } from '../server/provisioning/nfs-root-storage.js';
import { EEPROM_FILES, eepromBundleOf, writeEepromBundle } from '../server/provisioning/rpi-eeprom.js';
import { canonicalJson } from '../server/runtime/canonical-json.js';
import { CORE_INSTALL_SCRIPT } from '../server/release/core-environment.js';
import { hostLockName, withHostLock } from '../server/runtime/host-lock.js';
import { transferProgress, withOutputStatus } from '../server/runtime/progress.js';
import { bulkScratch, removeScratch } from '../server/runtime/scratch.js';
import { startBootServer } from '../server/provisioning/boot-server.js';
import { hypervisorSession } from '../server/hypervisor/topology-host.js';

const logger = loggerFactory(import.meta);
const scriptsRoot = nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), '../../scripts');

const refusal = (message) => Object.assign(new Error(`[commissioning] ${message}`), { expected: true });

const quiet = { silentOnError: true, disableLog: true };

/** The verified policy of this host and its authority key. */
const verifiedAuthority = () => {
  const context = authContext();
  if (context.verified.state !== 'verified') throw refusal(`the policy of this host is ${context.verified.state}`);
  return { context, authorityKey: context.verified.policy.authority.credential.publicKey };
};

/** Refuses unless this process is the root-workstation authority. */
const requireAuthority = (context) => {
  const reasons = authorityReasons(context.verified, context.identity);
  if (reasons.length) throw refusal(`only the root-workstation authority runs this: ${reasons.join('; ')}`);
};

/**
 * The fleet node that a document names for one part of a commissioning, with the capability its own document assigns.
 * No role and no other node stands in for it.
 * @param {string} nodeId
 * @param {{nodes?: Function, source?: string, capability?: string}} [part] - `nodes`: {@link fleetNodes}; `source`:
 *   the field that names the node. The MAAS provisioning controller by default.
 * @returns {object} The fleet node.
 * @memberof UnderpostCommissioning
 */
const controllerNodeOf = (
  nodeId,
  { nodes = fleetNodes, source = 'provisioning.controller.id', capability = 'baremetal-provisioning' } = {},
) => {
  const node = nodes().find(({ nodeName }) => nodeName === nodeId);
  if (!node) throw refusal(`${source} '${nodeId || ''}' names no fleet node`);
  if (!node.capabilities.includes(capability))
    throw refusal(`${nodeId} holds no ${capability} capability: its node document must assign it`);
  return node;
};

/** The three hosts of an NFS root: its MAAS controller, its boot service and its NFS target. */
const nfsRootHostsOf = (config, { nodes = fleetNodes } = {}) => ({
  controller: controllerNodeOf(config.controller.nodeId, { nodes }),
  bootService: controllerNodeOf(config.boot.service.nodeId, { nodes, source: 'the boot service' }),
  nfsTarget: controllerNodeOf(config.rootfs.storage.nodeId, {
    nodes,
    source: 'provisioning.rootfs.storage.targetNode',
    capability: 'nfs-root-storage',
  }),
});

/** Whether a node is this host: its controller stages then run here, with no executor request. */
const isThisNode = (nodeId) => readNodeIdentity().nodeName === nodeId;

/**
 * The nodes that a provisioning configuration is checked against: each one with its document and the management
 * address of its peer.
 * @param {{nodes?: Function, documents?: Function}} [sources]
 * @returns {import('../server/provisioning/baremetal-config.js').FleetEntry[]}
 * @memberof UnderpostCommissioning
 */
const provisioningFleetOf = ({ nodes = fleetNodes, documents = readNodeConfigs } = {}) => {
  const provisioning = new Map(documents().map((node) => [node.nodeName, node.provisioning]));
  return nodes().map(({ nodeName, role, lifecycle, capabilities, host }) => ({
    nodeId: nodeName,
    role,
    lifecycle,
    capabilities,
    managementHost: host,
    provisioning: provisioning.get(nodeName),
  }));
};

/**
 * The resolved bare-metal configuration of a node: its workflow profile, the deployment policy of
 * `conf.baremetal.json` (or `baremetalConfig`) and the provisioning section of its document, checked against the
 * other node documents.
 * @param {string} nodeId
 * @param {{baremetalConfig?: string}} [options]
 * @returns {{node: object, deployment: object, resolved: object}}
 * @memberof UnderpostCommissioning
 */
const resolvedNodeOf = (nodeId, { baremetalConfig } = {}) => {
  const node = readNodeConfig(nodeId);
  if (!node.role) throw refusal(`${nodeId} has no node document in engine-private/deploy/nodes`);
  if (!node.provisioning)
    throw refusal(`${nodeId} has no provisioning section: record it with wireguard --peer-add --provisioning-workflow`);
  const profiles = readWorkflowProfiles();
  const deployment = readDeploymentConfig({ ...(baremetalConfig ? { file: baremetalConfig } : {}), profiles });
  const fleet = provisioningFleetOf();
  const { architecture, provisioning } = node;
  const resolved = resolveNodeConfig({ nodeId, architecture, provisioning, deployment, profiles, fleet });
  return { node, deployment, resolved };
};

/** The one IPv4 address of this host in a subnet: the address a node reaches its provisioning controller at. */
const localAddressIn = (subnet) => {
  const found = Object.values(os.networkInterfaces())
    .flat()
    .filter((entry) => entry?.family === 'IPv4' && cidrContains(subnet, entry.address))
    .map(({ address }) => address);
  return found.length === 1 ? found[0] : '';
};

/**
 * The source pair of a commissioning: the pins the operator gives, else the channel and the pair of the last fleet
 * sync this host drove. The set checks the pair against the published heads either way, so a channel that moved since
 * the sync stops the command.
 * @param {object} options - `branch`, `expectEngineHead`, `expectEnginePrivateHead`, `repoEngine`,
 *   `repoEnginePrivate`.
 * @param {{deploymentSet?: Function, last?: Function}} [sources] - {@link UnderpostWireguard.deploymentSet} and
 *   {@link lastFleetSync}.
 * @returns {object} The deployment set.
 * @memberof UnderpostCommissioning
 */
const sourceSetOf = (
  options = {},
  { deploymentSet = (set) => Underpost.wireguard.deploymentSet(set), last = lastFleetSync } = {},
) => {
  if (options.expectEngineHead || options.expectEnginePrivateHead) return deploymentSet(options);
  const synced = last();
  if (!synced)
    throw refusal(
      'this host recorded no fleet sync: run node bin wireguard --sync first, or pin --branch and both ' +
        `--expect-*-head (${lastSyncFile()} is absent)`,
    );
  if (options.branch && options.branch !== synced.branch)
    throw refusal(`the last fleet sync sent ${synced.branch}, not ${options.branch}: sync it first, or pin both heads`);
  logger.info('[commissioning] the pair of the last fleet sync', {
    branch: synced.branch,
    engine: synced.engine.commit,
    enginePrivate: synced.enginePrivate.commit,
    syncedAt: synced.syncedAt,
  });
  return deploymentSet({
    ...options,
    branch: synced.branch,
    repoEngine: options.repoEngine ?? synced.engine.repository,
    repoEnginePrivate: options.repoEnginePrivate ?? synced.enginePrivate.repository,
    expectEngineHead: synced.engine.commit,
    expectEnginePrivateHead: synced.enginePrivate.commit,
  });
};

/** A known_hosts file of the pinned host keys of a node. */
const knownHostsOf = ({ directory, nodeId, host, port }) => {
  const keys = readNodeConfig(nodeId).sshHostKeys ?? [];
  const file = nodePath.join(directory, 'known_hosts');
  const lines = keys.map((key) => `${port === 22 ? host : `[${host}]:${port}`} ${key}\n`);
  fs.writeFileSync(file, lines.join(''), { mode: 0o600 });
  return file;
};

/** The executor connection of the root binding of a node, over its management address. */
const rootConnectionOf = ({ nodeId, scratch }) => {
  const connection = nodeConnection({ node: nodeId, user: 'root' });
  if (!connection) throw refusal(`no linked key of the root binding reaches ${nodeId}: link the fleet-sync key`);
  const { host, port } = connection;
  return { ...connection, knownHosts: knownHostsOf({ directory: scratch, nodeId, host, port }) };
};

/** Refuses a node whose executor runs another operation catalog: it does not know the typed actions. */
const sameCatalog = (status) => {
  if (status.catalog !== catalogDigest())
    throw refusal(`node ${status.nodeId} runs catalog ${status.catalog}, not ${catalogDigest()}: upgrade it first`);
};

/** The check of an executor status: the node itself, with the operation catalog of this host. */
const isNode = (nodeName) => (status) => {
  sameCatalog(status);
  if (status.nodeId !== nodeName) throw refusal(`the address of ${nodeName} is node ${status.nodeId}`);
};

/**
 * The output of one fixed diagnostic of a node, over its management address. Reads of different nodes can run at the same
 * time: each one has its own pinned host keys.
 * @param {{nodeId: string, name: string, send?: Function, connect?: Function}} params - `name`: a diagnostic of the
 *   executor.
 * @returns {Promise<string>}
 * @memberof UnderpostCommissioning
 */
const readDiagnostic = async ({ nodeId, name, send = sendRequest, connect = rootConnectionOf }) => {
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-diagnose-'));
  try {
    const connection = connect({ nodeId, scratch });
    const request = { connection, action: 'diagnose', args: { name }, expect: isNode(nodeId) };
    const { ok, stdout, stderr } = await send(request);
    if (!ok) throw refusal(`diagnose ${name} on ${nodeId} failed: ${`${stderr}`.trim().slice(-400)}`);
    return stdout;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
};

/** The stages of each action that run the CLI itself: MAAS, the session of an installer and the packages of an NFS server. */
const CLI_STAGES = Object.freeze({
  commission: [
    ...['start', 'network', 'discover'],
    ...['inventory-status', 'inventory-apply', 'vm-host-status', 'vm-host-register', 'vm-host-refresh'],
  ],
  'nfs-root': ['service'],
  hypervisor: [],
});

/**
 * One stage of the `commission`, the `nfs-root` or the `hypervisor` action on the host that owns it. The caller
 * authorized it: the executor for a signed request, {@link stageRequest} for a stage of this host.
 * @param {{action: string, args: object, body?: AsyncIterable<Buffer>, authorityKey: string, self: string,
 *   write?: Function, signal?: AbortSignal, run?: Function}} params - `self`: the node id of this host; `write`: takes
 *   the output of a stage that streams, and `signal` ends that stage.
 * @returns {Promise<object>} The answer.
 * @memberof UnderpostCommissioning
 */
const hostStage = async ({
  action,
  args,
  body = [],
  authorityKey,
  self,
  write = (name, text) => process[name].write(text),
  signal,
  run,
}) => {
  if (CLI_STAGES[action].includes(args.stage)) return controllerAction({ args });
  const session = { args, body, root: commissioningRoot(), authorityKey, self };
  if (action === 'nfs-root') return nfsRootSession(session);
  if (action === 'hypervisor') return hypervisorSession({ ...session, tunnelFileOf: wireguardClientConfFactory, run });
  return args.stage.startsWith('boot-')
    ? bootSession({ ...session, write, signal })
    : commissionSession({ ...session, run });
};

/** The bytes of files, one after the other. */
async function* fileChunks(files) {
  for (const file of files) yield* fs.createReadStream(file);
}

/**
 * Why the authority cannot run a stage on this host in process: its operation decided for the authority, on the
 * capabilities of the node document. No executor action and no WireGuard call is involved.
 * @param {object} node - A fleet node.
 * @param {string} [operation]
 * @returns {string[]}
 * @memberof UnderpostCommissioning
 */
const localStageProblems = (node, operation = 'baremetal.session') => {
  const { decision, reasons } = decide({
    operation,
    scope: { nodeIds: [node.nodeName] },
    actor: { kind: 'authority', principalId: 'authority', reasons: [] },
    executor: { nodeRole: node.role, capabilities: node.capabilities },
  });
  return decision === 'allow' ? [] : [`${operation} on ${node.nodeName}: ${reasons.join('; ')}`];
};

/** The time between two status lines of a stage that sends no file: it can wait for a person or for a machine. */
const WAIT_STATUS_MS = 60 * 1000;

/**
 * One commissioning stage on the node that owns it: `commission` on a MAAS provisioning controller or a boot service,
 * `nfs-root` on an NFS target. A stage of another node is a signed request, with a status line while it is quiet; one of
 * this host runs here.
 * @param {{node: object, action?: string, stage: string, nodeId?: string, planId?: string, body?: string|string[],
 *   stream?: boolean|Function, log?: (text: string) => void, signal?: AbortSignal, quiet?: boolean, scratch: string,
 *   send?: Function, connect?: Function, here?: Function}} params - `node`: the fleet node that owns the stage;
 *   `stream`: copies its output, to a function when it is one, in the place of an answer; `log`: takes the standard
 *   error of another node as it arrives, beside the answer; `signal`: ends the stage; `quiet`: the caller shows the
 *   status line; `here`: {@link isThisNode}; each other field is an argument of the stage.
 * @returns {Promise<object>} The answer of the node.
 * @memberof UnderpostCommissioning
 */
const stageRequest = async ({
  node,
  action = 'commission',
  stage,
  nodeId = '',
  planId = '',
  body = '',
  stream = false,
  log = null,
  signal,
  quiet = false,
  scratch,
  send = sendRequest,
  connect = rootConnectionOf,
  here = isThisNode,
  ...fields
}) => {
  const args = { stage, nodeId, planId, ...fields };
  if (here(node.nodeName)) {
    const contract = EXECUTOR_ACTIONS[action];
    const problems = contract.args(args);
    if (!problems.length) problems.push(...localStageProblems(node, contract.operations(args, node)[0].operation));
    if (problems.length) throw refusal(`${action} ${stage} is refused here: ${problems.join('; ')}`);
    return hostStage({
      action,
      args,
      body: fileChunks([body].flat().filter(Boolean)),
      authorityKey: verifiedAuthority().authorityKey,
      self: node.nodeName,
      ...(typeof stream === 'function' ? { write: stream } : {}),
      signal,
    });
  }
  const bytes = [body]
    .flat()
    .filter(Boolean)
    .reduce((sum, file) => sum + fs.statSync(file).size, 0);
  const { sent, state } = transferProgress({ bytes, receiver: node.nodeName });
  const shown = quiet ? ({ work }) => work(stream) : withOutputStatus;
  const result = await shown({
    label: `${action} ${stage} on ${node.nodeName}`,
    state,
    ...(bytes ? {} : { everyMs: WAIT_STATUS_MS }),
    ...(log ? { write: (_name, text) => log(text) } : {}),
    work: (write) =>
      send({
        connection: { ...connect({ nodeId: node.nodeName, scratch }), keepAlive: true },
        action,
        args,
        body,
        stream: log ? (name, text) => name === 'stderr' && write(name, text) : stream && write,
        sent,
        signal,
        expect: isNode(node.nodeName),
      }),
  });
  if (!result.ok)
    throw refusal(`${action} ${stage} on ${node.nodeName} failed: ${`${result.stderr}`.trim().slice(-400)}`);
  return stream ? {} : JSON.parse(`${result.stdout}`.trim().split('\n').at(-1));
};

/**
 * Sends a signed plan directory to a node that serves the plan: the plan, its artifacts, its record and its iPXE boot
 * files. The node verifies the signature before it keeps them.
 * @param {{directory: string, plan: object, scratch: string, session: Function, stage?: string}} params - `session`:
 *   a {@link stageRequest} of that node; `stage`: its stage that takes a plan.
 * @returns {Promise<object>} The receipt of the node.
 * @memberof UnderpostCommissioning
 */
const sendPlan = async ({ directory, plan, scratch, session, stage = 'receive' }) => {
  const names = [
    PLAN_FILES.plan,
    PLAN_FILES.signature,
    PLAN_FILES.record,
    ...Object.values(PLAN_ARTIFACTS),
    ...BOOT_FILES.map((name) => `${BOOT_DIRECTORY}/${name}`),
  ].filter((name) => fs.existsSync(nodePath.join(directory, name)));
  const archive = nodePath.join(scratch, 'plan.tar');
  const packed = runCommandSync(
    'tar',
    ['-c', '-f', archive, '--owner=0', '--group=0', '-C', directory, ...names],
    quiet,
  );
  if (packed.code !== 0) throw refusal(`tar did not pack the plan: ${`${packed.stderr}`.trim()}`);
  return session({ stage, nodeId: plan.nodeId, planId: plan.planId, body: archive, scratch });
};

/**
 * The typed cluster operations of an enrollment: the membership with the facts of the cluster, and the token, on the
 * control-plane node; the join on the node. Each runs as a signed executor request over the management address of
 * its node, the fleet path; the token goes in the request body only. A token and a join run on a fresh policy
 * confirmation of their node.
 * @param {{plan: object|null, scratch: string, send?: Function, nodes?: Function, connect?: Function,
 *   confirmed?: Function}} params - `plan`: the plan of a join; `send`: {@link sendRequest}; `nodes`: the fleet nodes
 *   with their management addresses; `connect`: the executor connection of the root binding of a node; `confirmed`:
 *   {@link UnderpostWireguard.withConfirmation}.
 * @returns {object}
 * @memberof UnderpostCommissioning
 */
const clusterOperationsOf = ({
  plan,
  scratch,
  send = sendRequest,
  nodes = fleetNodes,
  connect = rootConnectionOf,
  confirmed = (nodeId, work) => Underpost.wireguard.withConfirmation(nodeId, work),
}) => {
  const managementHostOf = (nodeId) => {
    const host = nodes().find(({ nodeName }) => nodeName === nodeId)?.host;
    if (!host) throw refusal(`the WireGuard peer of ${nodeId} names no managementHost`);
    return host;
  };
  const via = (nodeId) => connect({ nodeId, scratch });
  const answer = async (params) => {
    const result = await send({ ...params, expect: sameCatalog });
    if (!result.ok)
      throw refusal(`${params.action} on ${params.connection.host} failed: ${`${result.stderr}`.trim().slice(-400)}`);
    return JSON.parse(`${result.stdout}`.trim().split('\n').at(-1));
  };
  const tokenRequest = (nodeId, args) =>
    confirmed(nodeId, () => answer({ connection: via(nodeId), action: 'cluster-token', args }));
  return {
    managementHostOf,
    membership: ({ via: nodeId, nodeName, clusterFingerprint }) =>
      answer({ connection: via(nodeId), action: 'cluster-member', args: { nodeName, clusterFingerprint } }),
    issue: ({ via: nodeId, nodeName, clusterFingerprint, controlPlane }) =>
      tokenRequest(nodeId, { stage: 'issue', nodeName, clusterFingerprint, controlPlane, tokenId: '' }),
    revoke: ({ via: nodeId, nodeName, clusterFingerprint, controlPlane, tokenId }) =>
      tokenRequest(nodeId, { stage: 'revoke', nodeName, clusterFingerprint, controlPlane, tokenId }),
    assignRole: ({ via: nodeId, nodeName, clusterFingerprint }) =>
      tokenRequest(nodeId, { stage: 'role', nodeName, clusterFingerprint, controlPlane: false, tokenId: '' }),
    remove: ({ via: nodeId, nodeName, clusterFingerprint }) =>
      tokenRequest(nodeId, { stage: 'remove', nodeName, clusterFingerprint, controlPlane: false, tokenId: '' }),
    leave: async ({ nodeId, nodeName, topology }) => {
      const args = { operation: 'leave-worker', topology, nodeName };
      const request = { connection: via(nodeId), action: 'cluster-join', args, stream: true, expect: sameCatalog };
      const result = await confirmed(nodeId, () => send(request));
      if (!result.ok) throw refusal(`the reset of ${nodeId} failed: ${`${result.stderr}`.trim().slice(-400)}`);
    },
    prepare: async ({ nodeId, topology, nodeName, kubernetesVersion, crioVersion }) => {
      const args = { operation: 'prepare-member', topology, nodeName, kubernetesVersion, crioVersion };
      const request = { connection: via(nodeId), action: 'cluster-join', args, stream: true, expect: sameCatalog };
      const result = await confirmed(nodeId, () => send(request));
      if (!result.ok) throw refusal(`the preparation of ${nodeId} failed: ${`${result.stderr}`.trim().slice(-400)}`);
    },
    join: async ({ nodeId, operation, topology, nodeName, endpoint, kubernetesVersion, crioVersion, token }) => {
      const secretFile = nodePath.join(scratch, 'join.secret');
      const secret = JSON.stringify({ token: token.token, certificateKey: token.certificateKey });
      fs.writeFileSync(secretFile, secret, { mode: 0o600, flag: 'wx' });
      try {
        const request = {
          connection: via(nodeId),
          action: 'cluster-join',
          args: {
            operation,
            topology,
            nodeName,
            endpoint,
            caHash: token.caHash,
            tokenId: token.tokenId,
            advertiseAddress: operation === 'join-control-plane' ? plan.spec.network.address : '',
            secretSha256: crypto.createHash('sha256').update(secret).digest('hex'),
            kubernetesVersion,
            crioVersion,
          },
          body: secretFile,
          stream: true,
          expect: sameCatalog,
        };
        const result = await confirmed(nodeId, () => send(request));
        if (!result.ok) throw refusal(`the ${operation} of ${nodeId} failed: ${`${result.stderr}`.trim().slice(-400)}`);
      } finally {
        fs.rmSync(secretFile, { force: true });
      }
    },
  };
};

/**
 * Why the policy does not let the root binding of a node run one executor action as one operation; empty when it
 * does. The authority checks each party of a plan before it signs: a missing grant fails before any disk is touched.
 * @param {{policy: object, node: object, action: string, operation: string}} params - `node`: a fleet node.
 * @returns {string[]}
 * @memberof UnderpostCommissioning
 */
const grantProblems = ({ policy, node, action, operation }) => {
  const binding = bindingOf(policy, { nodeId: node.nodeName, unixUsername: 'root' });
  if (!binding) return [`the policy binds no root account on ${node.nodeName}`];
  const problems = (binding.actions ?? []).includes(action)
    ? []
    : [`the root binding of ${node.nodeName} holds no executor action ${action}`];
  const { decision, reasons } = decide({
    operation,
    scope: { nodeIds: [node.nodeName] },
    actor: { kind: 'account', principalId: binding.principalId, binding, reasons: [] },
    executor: { nodeRole: node.role, capabilities: node.capabilities },
    freshness: { current: true, revision: policy.revision, confirmedAt: new Date().toISOString() },
  });
  if (decision !== 'allow') problems.push(`${operation} on ${node.nodeName}: ${reasons.join('; ')}`);
  return problems;
};

/**
 * The parties of a plan and the grants each needs: the provisioning controller runs the session; for an NFS root, the
 * boot service publishes the boot files and the NFS target stores and exports the release; for a join, the
 * control plane issues the token, the node joins, and the event dispatcher repairs it in service. No party holds the
 * grant of another. A party that is this host needs the decision for the authority in place of a grant.
 * @param {{policy: object, spec: object, nodes?: Function, here?: Function}} params - `here`: {@link isThisNode}.
 * @returns {string[]}
 * @memberof UnderpostCommissioning
 */
const partyProblems = ({ policy, spec, nodes = fleetNodes, here = isThisNode }) => {
  const node = (nodeId) =>
    nodes().find(({ nodeName }) => nodeName === nodeId) ?? { nodeName: nodeId, capabilities: [] };
  const sessionOn = (party) =>
    here(party.nodeName)
      ? localStageProblems(party)
      : grantProblems({ policy, node: party, action: 'commission', operation: 'baremetal.session' });
  const controller = controllerNodeOf(spec.controller.nodeId, { nodes });
  const problems = sessionOn(controller);
  if (spec.boot) {
    const { bootService, nfsTarget } = nfsRootHostsOf(spec, { nodes });
    if (bootService.nodeName !== controller.nodeName) problems.push(...sessionOn(bootService));
    problems.push(...grantProblems({ policy, node: nfsTarget, action: 'nfs-root', operation: 'nfs-root.publish' }));
  }
  if (spec.cluster.operation.startsWith('join-')) {
    const controlPlane = node(spec.cluster.controlPlane);
    problems.push(
      ...grantProblems({ policy, node: controlPlane, action: 'cluster-token', operation: 'cluster.membership-token' }),
      ...grantProblems({ policy, node: controlPlane, action: 'cluster-member', operation: 'cluster.membership-read' }),
      ...grantProblems({
        policy,
        node: node(spec.identity.nodeId),
        action: 'cluster-join',
        operation: 'cluster.membership-join',
      }),
      ...Underpost.event.bindingProblems({ policy, nodeId: spec.identity.nodeId }),
    );
  }
  return problems;
};

/**
 * The cluster check of a spec before the authority signs its plan: a join needs a cluster whose endpoint, certificate
 * and versions pass, so no disk is wiped for a join that cannot succeed. A node that is a ready member passes.
 * @param {{spec: object, cluster: object}} params - `cluster`: {@link clusterOperationsOf}.
 * @returns {Promise<object|null>} The facts of the cluster, or null for a node with no membership.
 * @memberof UnderpostCommissioning
 */
const clusterPreflight = async ({ spec, cluster }) => {
  const { operation, controlPlane, kubernetesNodeName, fingerprint } = spec.cluster;
  if (!operation.startsWith('join-')) return null;
  const membership = await cluster.membership({
    via: controlPlane,
    nodeName: kubernetesNodeName,
    clusterFingerprint: fingerprint,
  });
  const problems = membership.ready
    ? []
    : [
        ...joinEndpointProblems(membership.cluster, { managementHost: cluster.managementHostOf(controlPlane) }),
        ...joinVersionsOf(membership.cluster).problems,
      ];
  if (problems.length)
    throw refusal(
      `the ${operation} of ${spec.identity.nodeId} cannot succeed, so no plan is signed: ${problems.join('; ')}`,
    );
  return membership.cluster;
};

/**
 * Why the hosts of an NFS root cannot take a release now: the NFS target with its storage, its NFS service and its
 * Kubernetes membership, and the boot service with its boot loaders. It changes nothing.
 * @param {{spec: object, cluster: object, session: Function, nodes?: Function, controlPlane: string,
 *   clusterFingerprint: string, kubernetesNodeName: string}} params - `session`: a {@link stageRequest};
 *   `controlPlane`: the control-plane node that reads the membership; `kubernetesNodeName`: the name of the target
 *   in the cluster.
 * @returns {Promise<string[]>}
 * @memberof UnderpostCommissioning
 */
const nfsRootPreflight = async ({
  spec,
  cluster,
  session,
  nodes = fleetNodes,
  controlPlane,
  clusterFingerprint,
  kubernetesNodeName,
}) => {
  const { nodeId } = spec.identity;
  const { bootService, nfsTarget } = nfsRootHostsOf(spec, { nodes });
  const target = await session({ node: nfsTarget, ...targetStatusRequestOf(spec) });
  const boot = await session({ node: bootService, ...bootStatusRequestOf(spec) });
  const problems = [
    ...target.problems.map((problem) => `NFS target ${nfsTarget.nodeName}: ${problem}`),
    ...boot.problems.map((problem) => `boot service ${bootService.nodeName}: ${problem}`),
  ];
  if (!controlPlane || !kubernetesNodeName)
    problems.push(`NFS target ${nfsTarget.nodeName}: conf.cluster.json names no cluster that it is a worker of`);
  else {
    const { ready, message } = await cluster.membership({
      via: controlPlane,
      nodeName: kubernetesNodeName,
      clusterFingerprint,
    });
    if (!ready)
      problems.push(`NFS target ${nfsTarget.nodeName} is not Ready in the cluster: ${message || 'no member'}`);
  }
  return problems;
};

/** The storage policy of an NFS target, as its requests take it. */
const storageArgsOf = ({ exportRoot, mountPoint, device, serial, primaryDisk, minFreeBytes, address }) => ({
  exportRoot,
  mountPoint,
  device,
  serial,
  primaryDisk,
  minFreeBytes,
  address,
});

/** The `status` request of the NFS target of a spec. */
const targetStatusRequestOf = ({ identity, network, rootfs }) => ({
  action: 'nfs-root',
  stage: 'status',
  nodeId: identity.nodeId,
  address: network.address,
  storage: storageArgsOf(rootfs.storage),
});

/** The `boot-status` request of the boot service of a spec. */
const bootStatusRequestOf = ({ identity, hardware, boot }) => ({
  stage: 'boot-status',
  nodeId: identity.nodeId,
  architecture: hardware.architecture,
  address: boot.service.address,
});

/**
 * The newest signed release and the newest signed plan of a node on this authority, by their ids and digests.
 * @param {string} nodeId
 * @returns {{release: object|null, plan: object|null}}
 * @memberof UnderpostCommissioning
 */
const signedReleaseOf = (nodeId) => {
  const root = commissioningRoot();
  const { base } = rootfsBuildPathsOf({ root, nodeId });
  const releaseId = latestReleaseOf(fs.existsSync(base) ? fs.readdirSync(base) : []);
  const file = releaseId ? rootfsBuildPathsOf({ root, nodeId, releaseId }).manifest : '';
  const newest = plansOf({ root, nodeId }).at(-1);
  if (!newest && !fs.existsSync(`${file}.sig`)) return { release: null, plan: null };
  const { authorityKey } = verifiedAuthority();
  const signed = newest && readCommissioningPlan({ directory: newest.directory, authorityKey, now: new Date(0) });
  return {
    release: fs.existsSync(`${file}.sig`)
      ? { releaseId, manifestDigest: rootfsManifestDigest(readSignedDocument({ file, authorityKey })) }
      : null,
    plan: signed ? { planId: signed.plan.planId, digest: signed.digest, expiresAt: signed.plan.expiresAt } : null,
  };
};

/**
 * The artifact of the plan of an NFS root: the signed manifest of a release. With `build`, it builds and signs a new
 * release on this host; else it takes the last signed build of the node here.
 * @param {{spec: object, build: boolean, logins: Array<{user: string, hash: string}>, signingKey: string,
 *   authorityKey: string}} params - `logins`: the console logins of a new release.
 * @returns {object} The manifest.
 * @memberof UnderpostCommissioning
 */
const rootfsReleaseOf = async ({ spec, build, logins, signingKey, authorityKey }) => {
  const { nodeId } = spec.identity;
  const root = commissioningRoot();
  if (!build) {
    const { base } = rootfsBuildPathsOf({ root, nodeId });
    const releaseId = latestReleaseOf(fs.existsSync(base) ? fs.readdirSync(base) : []);
    const file = rootfsBuildPathsOf({ root, nodeId, releaseId }).manifest;
    if (!releaseId || !fs.existsSync(`${file}.sig`))
      throw refusal(`${nodeId} has no signed NFS root release here: build one with --nfs-build`);
    return readSignedDocument({ file, authorityKey });
  }
  const releaseId = releaseIdOf();
  logger.info(`[commissioning] ${nodeId}: building release ${releaseId} of its NFS root`);
  const built = await Underpost.baremetal.buildNfsRoot({ spec, releaseId, logins });
  const manifest = rootfsManifestOf({ spec, releaseId, ...built, builtAt: new Date().toISOString() });
  const problems = rootfsManifestProblems(manifest, spec);
  if (problems.length) throw refusal(`the release ${releaseId} is not valid: ${problems.join('; ')}`);
  writeSignedDocument({
    file: rootfsBuildPathsOf({ root, nodeId, releaseId }).manifest,
    document: manifest,
    key: signingKey,
  });
  return manifest;
};

/** The shortest password of an administrator. */
const PASSWORD_MIN_LENGTH = 12;

/** Reads a new password twice from the terminal and prints its SHA-512 crypt hash: no argument or file holds it. */
const NEW_PASSWORD_SCRIPT = `set -euo pipefail
exec < /dev/tty 2> /dev/tty
for _ in 1 2 3; do
  read -rsp "New password of $1, on its '$3' keyboard (at least $2 characters): " first; echo >&2
  read -rsp "The same password again: " second; echo >&2
  if [ "\${#first}" -lt "$2" ]; then echo 'The password is too short.' >&2
  elif [ "$first" != "$second" ]; then echo 'The passwords are not equal.' >&2
  else printf '%s\n' "$first" | openssl passwd -6 -stdin; exit 0; fi
done
exit 1`;

/**
 * The password hash of an administrator of a node, which the operator types at the terminal.
 * @param {{user: string, nodeId: string, keyboard: string, run?: Function}} params - `keyboard`: the layout of the
 *   console of the node, which takes the password at a login.
 * @returns {string} A SHA-512 crypt hash.
 * @memberof UnderpostCommissioning
 */
const newPasswordHash = ({ user, nodeId, keyboard, run = runCommandSync }) => {
  const values = [`${user} on ${nodeId}`, `${PASSWORD_MIN_LENGTH}`, keyboard];
  const args = ['--norc', '-c', NEW_PASSWORD_SCRIPT, 'new-password', ...values];
  const { code, stdout } = run('bash', args, { silentOnError: true, disableLog: true });
  if (code !== 0) throw refusal(`no password of ${user} on ${nodeId}: type it on a terminal`);
  return `${stdout}`.trim();
};

/**
 * The console logins of a node: each administrator of the policy, and each other user of `--console-account`, who has no
 * privilege. An administrator that the file does not name types a new password at the terminal.
 * @param {{file: string, spec: object, consoleUsers?: string[], password?: Function}} params - `file`: the password file,
 *   or empty; `consoleUsers`: the console accounts of the policy; `password`: {@link newPasswordHash}.
 * @returns {Array<{user: string, hash: string}>}
 * @memberof UnderpostCommissioning
 */
const consoleLoginsOf = ({ file, spec, consoleUsers = [], password = newPasswordHash }) => {
  const { nodeId } = spec.identity;
  const given = file ? loginsOf(fs.readFileSync(file, 'utf8')) : [];
  const administrators = administratorsOf(spec);
  const others = given.filter(({ user }) => !administrators.includes(user));
  for (const { user } of others) {
    if (spec.auth.bindings.some(({ unixUsername }) => unixUsername === user))
      throw refusal(`--console-account names ${user}, a service account of the policy on ${nodeId}`);
    if (consoleUsers.length && !consoleUsers.includes(user))
      throw refusal(`--console-account names ${user}: the policy declares ${consoleUsers.join(', ')} on ${nodeId}`);
  }
  return [
    ...administrators.map(
      (user) =>
        given.find((login) => login.user === user) ?? {
          user,
          hash: password({ user, nodeId, keyboard: spec.system.keyboard }),
        },
    ),
    ...others,
  ];
};

/**
 * Refuses an engine commit that holds no {@link CORE_INSTALL_SCRIPT}: the enrollment script of this checkout runs it.
 * @param {{repository: string, branch: string, commit: string}} engine - The engine source of the plan.
 * @param {{mirror?: Function}} [params] - {@link mirrorOf}.
 * @memberof UnderpostCommissioning
 */
const assertInstaller = (engine, { mirror = mirrorOf } = {}) => {
  if (!commitHolds({ gitDir: mirror(engine), commit: engine.commit, path: CORE_INSTALL_SCRIPT }))
    throw refusal(
      `the fleet runs engine ${engine.commit.slice(0, 12)}, which is older than this checkout: publish the control ` +
        'plane and run node bin wireguard --sync first',
    );
};

/**
 * Signs the commissioning plan of a node, as the authority. Before any MAAS read it checks the spec, resolves the MAAS
 * provisioning controller of the node document, and checks the grants of each party and the cluster of a join. Then
 * it checks the management address in MAAS, which reserves a fixed address. An `iso-ram` plan holds the console logins
 * ({@link consoleLoginsOf}) with the install artifacts, and a build puts them in the release. The controller key of an
 * install comes from the controller unless `controllerKey` names it. A `chroot-container` plan holds the signed manifest of a release of the NFS root: the hosts that will store and serve it are checked before the build
 * ({@link nfsRootPreflight}).
 * @param {string} nodeId
 * @param {object} options - `withoutCluster` (an OS and network test), `controllerKey` (a public key line),
 *   `controllerAddress`, `authorityAddress`, `bootstrapHttpServerPort`, `baremetalConfig`,
 *   `planLifetime` (hours), `consoleAccount` (a file), `masterKey`, `build` (a new NFS root release) and the source
 *   pins of {@link sourceSetOf}: the pair of the last fleet sync by default.
 * @returns {Promise<{planId: string, directory: string, digest: string, manifest?: object}>}
 * @memberof UnderpostCommissioning
 */
const createPlan = async (nodeId, options = {}) => {
  const { context, authorityKey } = verifiedAuthority();
  requireAuthority(context);
  const { node, deployment, resolved } = resolvedNodeOf(nodeId, options);
  const set = sourceSetOf(options);
  const production = readClusterConf()?.production;
  const spec = provisioningSpecOf({
    nodeId,
    node,
    topology: readTopology(),
    groups: production?.groups ?? {},
    clusterFingerprint: production?.cluster?.fingerprint ?? '',
    policy: context.verified.policy,
    policyDigest: context.verified.digest,
    resolved,
    sources: set,
    withoutCluster: options.withoutCluster === true,
  });
  const problems = provisioningSpecProblems(spec);
  if (problems.length) throw refusal(`${nodeId} cannot be commissioned: ${problems.join('; ')}`);
  const install = spec.workflow.type === 'iso-ram';
  const hours = options.planLifetime ? Number(options.planLifetime) : 24;
  if (!(hours > 0) || hours * 3600 * 1000 > PLAN_MAX_LIFETIME_MS) throw refusal('--plan-lifetime is 1 to 168 hours');
  const build = options.build === true;
  if (!install && !build && options.consoleAccount)
    throw refusal('the release of an NFS root holds its console logins: give --console-account with --nfs-build');
  const authority =
    options.authorityAddress || fleetNodes().find(({ nodeName }) => nodeName === context.identity.nodeId)?.host;
  if (!authority) throw refusal('this node has no management address: give --authority-address <ip>');
  const controller = controllerNodeOf(spec.controller.nodeId);
  const local = isThisNode(controller.nodeName);
  const { subnet } = deployment.network;
  const address =
    options.controllerAddress ||
    (cidrContains(subnet, controller.host) ? controller.host : '') ||
    (local ? localAddressIn(subnet) : '');
  if (install && !cidrContains(subnet, address))
    throw refusal(`the controller ${controller.nodeName} has no one address in ${subnet}: give --controller-address`);
  const taken = fleetNodes().find(({ nodeName, host }) => nodeName !== nodeId && host && host === spec.network.address);
  if (taken) throw refusal(`${spec.network.address} is the management address of ${taken.nodeName}`);
  const grants = partyProblems({ policy: context.verified.policy, spec });
  if (grants.length) throw refusal(`the policy does not let the parties of the plan act: ${grants.join('; ')}`);
  // The enrollment sends this pair after the install: a pair that no node may receive stops the plan here.
  (await sourceBundles({ set: spec.sources })).cleanup();
  assertInstaller(spec.sources.engine);
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-plan-'));
  try {
    const cluster = clusterOperationsOf({ plan: null, scratch });
    const facts = await clusterPreflight({ spec, cluster });
    const session = (params) => stageRequest({ node: controller, scratch, ...params });
    const reserved = await session({
      stage: 'network',
      nodeId,
      macAddresses: [spec.network.macAddress],
      address: spec.network.address,
      networkMode: spec.boot?.networkMode ?? '',
    });
    if (reserved.problems.length)
      throw refusal(`MAAS holds no management address for ${nodeId}: ${reserved.problems.join('; ')}`);
    const { network } = reserved;
    if (!install) {
      const target = readNodeConfig(spec.rootfs.storage.nodeId);
      const unfit = await nfsRootPreflight({
        spec,
        cluster,
        session: (params) => stageRequest({ scratch, ...params }),
        controlPlane: production?.groups?.control?.[0] ?? '',
        clusterFingerprint: production?.cluster?.fingerprint ?? '',
        kubernetesNodeName: target.kubernetesNodeName ?? '',
      });
      if (unfit.length) throw refusal(`no host can serve the NFS root of ${nodeId}: ${unfit.join('; ')}`);
    }
    const signingKey = masterKeyOf(context.verified.paths, options);
    let party = { nodeId: controller.nodeName };
    let artifacts;
    let manifest = null;
    const { console: consoleUsers } = hostAccountsOf(context.verified.policy, nodeId);
    const logins = install || build ? consoleLoginsOf({ file: options.consoleAccount, spec, consoleUsers }) : [];
    if (logins.length)
      logger.info(`[commissioning] ${nodeId}: the users that log in at its console, and the keyboard it expects`, {
        users: logins.map(({ user }) => user),
        keyboard: spec.system.keyboard,
      });
    if (install) {
      const publicKey =
        typeof options.controllerKey === 'string' && options.controllerKey
          ? options.controllerKey
          : (await session({ stage: 'controller-key' })).publicKey;
      const port = Number(options.bootstrapHttpServerPort) || resolved.config.controller.bootstrapHttpServerPort;
      const bootUrl = `http://${address}:${port}/${nodeId}`;
      party = { ...party, address, bootUrl, publicKey };
      artifacts = {
        kickstart: Underpost.kickstart.kickstartFactory({
          lang: 'en_US.UTF-8',
          keyboard: spec.system.keyboard,
          timezone: spec.system.timezone,
          network: spec.network,
          nodeId,
          workflowId: spec.workflow.id,
          authoritySigner: commissioningSignerLine(authorityKey),
          mediumLabel: MEDIUM_LABEL,
          planBaseUrl: bootUrl,
        }),
        library: kickstartLibrary(),
        system: Underpost.system.factory.rocky.provisionScript({
          hostname: spec.identity.hostname,
          system: spec.system,
          network: spec.network,
          ssh: spec.ssh,
          auth: spec.auth,
        }),
        commission: fs.readFileSync(nodePath.join(scriptsRoot, 'node-commission.sh'), 'utf8'),
      };
    } else {
      manifest = await rootfsReleaseOf({ spec, build, logins, signingKey, authorityKey });
      artifacts = { rootfs: canonicalJson(manifest) };
    }
    const result = createCommissioningPlan({
      spec,
      artifacts,
      logins,
      controller: party,
      network,
      authority,
      signingKey,
      root: commissioningRoot(),
      lifetimeMs: hours * 3600 * 1000,
    });
    logger.info('[commissioning] plan signed', {
      node: nodeId,
      planId: result.planId,
      directory: result.directory,
      controller: controller.nodeName,
      network,
      ...(install
        ? { storage: spec.storage }
        : { rootfs: manifest.releaseId, bootService: manifest.endpoints.boot, nfsTarget: manifest.endpoints.nfs }),
      cluster: facts ? { endpoint: facts.endpoint, versions: facts.versions } : spec.cluster.operation,
    });
    return manifest ? { ...result, manifest } : result;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
};

/**
 * Builds and signs a new release of the NFS root of a node, as the authority, and signs the plan that brings it to its
 * NFS target and boot service. It publishes nothing.
 * @param {string} nodeId
 * @param {object} options - The options of {@link createPlan}.
 * @returns {Promise<object>} The plan and the signed manifest.
 * @memberof UnderpostCommissioning
 */
const buildRootfs = async (nodeId, options = {}) => {
  const made = await createPlan(nodeId, { ...options, build: true });
  const { manifest } = made;
  const { boot, nfs, state } = manifest.endpoints;
  logger.info('[commissioning] NFS root release built and signed: run the session next', {
    node: manifest.nodeId,
    releaseId: manifest.releaseId,
    manifestDigest: rootfsManifestDigest(manifest),
    image: manifest.image,
    tree: manifest.tree,
    boot: manifest.boot,
    bootService: boot,
    nfsTarget: nfs,
    state,
    plan: made.directory,
    next: `node bin baremetal ${nodeId} --commission`,
  });
  return made;
};

/** The plan of a plan directory of this authority and the session token beside it. */
const sessionOf = (directory) => {
  const { authorityKey } = verifiedAuthority();
  const { plan } = readCommissioningPlan({ directory, authorityKey });
  const paths = commissioningPathsOf({ root: commissioningRoot(), nodeId: plan.nodeId, planId: plan.planId });
  if (nodePath.resolve(paths.plan) !== nodePath.resolve(directory) || !fs.existsSync(paths.token))
    throw refusal(`${directory} is no plan this authority made: its session token is missing`);
  return { plan, paths, token: fs.readFileSync(paths.token, 'utf8').trim() };
};

/** Sends a plan to its provisioning controller, and logs the receipt. A local controller holds it already. */
const deliverPlan = async ({ directory, plan }) => {
  const controller = controllerNodeOf(plan.controller.nodeId);
  if (isThisNode(controller.nodeName)) return { received: false, directory, planId: plan.planId };
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-plan-'));
  try {
    const session = (params) => stageRequest({ node: controller, scratch, ...params });
    const receipt = await sendPlan({ directory, plan, scratch, session });
    logger.info(`[commissioning] the provisioning controller ${controller.nodeName} holds the plan`, receipt);
    return receipt;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
};

/**
 * Builds the iPXE boot medium of a node, as the authority: it signs a new plan, signs the boot files of the plan,
 * builds the iPXE ISO and sends the plan to the MAAS controller node.
 * @param {string} nodeId
 * @param {object} options - The options of {@link createPlan}, `ipxeBuildIso` (the output file, `.` for
 *   `./ipxe-<node>.iso`) and `bootIso` (a local copy of the boot ISO; its digest is still checked).
 * @returns {Promise<object>} The plan and the boot medium.
 * @memberof UnderpostCommissioning
 */
const buildBoot = async (nodeId, options = {}) => {
  const made = await createPlan(nodeId, options);
  const { plan, paths, token } = sessionOf(made.directory);
  const root = commissioningRoot();
  const boot = await buildIpxeBoot({
    directory: made.directory,
    plan,
    bootIsoFile:
      options.bootIso || fetchBootIso({ bootIso: plan.spec.os.bootIso, cacheDir: nodePath.join(root, 'iso') }),
    token,
    sourceDir: nodePath.join(root, 'ipxe'),
    output: nodePath.join(paths.base, 'ipxe.iso'),
    logPath: nodePath.join(paths.base, 'ipxe-build.log'),
    log: (step) => logger.info(`[commissioning] ${plan.nodeId}: ${step}`),
  });
  fs.writeFileSync(nodePath.join(paths.base, 'boot-medium.json'), `${JSON.stringify(boot, null, 2)}\n`);
  const output = nodePath.resolve(
    options.ipxeBuildIso && options.ipxeBuildIso !== '.' ? options.ipxeBuildIso : `ipxe-${nodeId}.iso`,
  );
  fs.copyFileSync(boot.file, output);
  fs.chmodSync(output, 0o600);
  await deliverPlan({ directory: made.directory, plan });
  logger.info('[commissioning] iPXE boot medium built: write it to a USB device, start the session, then boot', {
    node: plan.nodeId,
    planId: plan.planId,
    controller: plan.controller.nodeId,
    iso: output,
    sha256: boot.sha256,
    next: `node bin baremetal ${nodeId} --commission`,
  });
  return { ...made, boot: { ...boot, file: output } };
};

/**
 * Builds the commissioning medium of a plan directory, as the authority: `medium.iso` beside the plan directory. It
 * sends the plan to the MAAS controller node.
 * @param {string} directory
 * @param {{bootIso?: string}} [options] - `bootIso`: a local copy of the boot ISO; its digest is still checked.
 * @returns {Promise<object>} The medium: file, SHA-256, size.
 * @memberof UnderpostCommissioning
 */
const buildMedium = async (directory, options = {}) => {
  const { context } = verifiedAuthority();
  requireAuthority(context);
  const { plan, paths, token } = sessionOf(directory);
  const medium = buildCommissioningMedium({
    directory,
    plan,
    bootIsoFile:
      options.bootIso ||
      fetchBootIso({ bootIso: plan.spec.os.bootIso, cacheDir: nodePath.join(commissioningRoot(), 'iso') }),
    token,
    output: nodePath.join(paths.base, 'medium.iso'),
  });
  fs.writeFileSync(nodePath.join(paths.base, 'medium.json'), `${JSON.stringify(medium, null, 2)}\n`);
  await deliverPlan({ directory, plan });
  logger.info('[commissioning] medium built: write it to a USB device, check its SHA-256, boot the machine from it', {
    node: plan.nodeId,
    ...medium,
  });
  return medium;
};

/** A plan this host holds as its MAAS provisioning controller, and the key of its authority. */
const controllerPlanOf = (directory) => {
  const { authorityKey } = verifiedAuthority();
  const { plan, digest } = readCommissioningPlan({ directory, authorityKey });
  const self = readNodeIdentity();
  if (self.nodeName !== plan.controller.nodeId)
    throw refusal(
      `this host is ${self.nodeName || '(no node)'}, not ${plan.controller.nodeId}, the controller of the plan`,
    );
  assertNodeCapability({ node: self, capability: 'baremetal-provisioning', operation: 'a commissioning session' });
  return { plan, digest, authorityKey };
};

/**
 * The MAAS discovery of the machine of a plan at its management address. An install takes no earlier discovery. An NFS
 * root takes the one MAAS holds: the mount of its release proves the boot, and MAAS reports a known address again only
 * once in 10 minutes.
 * @param {{plan: object}} params
 * @returns {Promise<object>} The {@link UnderpostBaremetal.discoverMachine} output.
 * @memberof UnderpostCommissioning
 */
const discoverPlanMachine = ({ plan }) => {
  const { macAddresses } = plan.spec.hardware;
  if (plan.workflowType === 'iso-ram') Underpost.baremetal.clearDiscoveries({ macAddresses });
  return Underpost.baremetal.discoverMachine({ macAddresses, address: plan.network.address });
};

/** Logs the end of a session with what the operator does next, and gives its record. */
const sessionResult = ({ plan, directory, record }) => {
  const { next, reason, action } = recoveryStatus(record);
  logger.info(`[commissioning] ${plan.nodeId} is ${record.state}: ${reason || action}`, {
    next: recoveryCommandOf({ plan, record, directory }) || next,
  });
  return record;
};

/**
 * Runs the controller stages of an install plan on this host, its provisioning controller. It refuses a plan of another
 * controller before it reads MAAS. It serves the boot files of an iPXE plan until the run ends. It removes the stale
 * MAAS discoveries of the machine of the plan, and waits for MAAS to observe it at its management address. A run
 * continues a stopped one from its record.
 * @param {{directory: string, discover?: Function, serve?: Function}} params - `discover`:
 *   {@link discoverPlanMachine}.
 * @returns {Promise<object>} The record.
 * @memberof UnderpostCommissioning
 */
const runSession = async ({ directory, discover = discoverPlanMachine, serve = startBootServer }) => {
  const root = commissioningRoot();
  const { plan, digest, authorityKey } = controllerPlanOf(directory);
  if (plan.workflowType !== 'iso-ram') throw refusal(`${plan.planId} is of an NFS root: the authority drives it`);
  const record = readCommissioningRecord(nodePath.join(directory, PLAN_FILES.record), { ...plan, digest });
  if (!CONTROLLER_STAGES.includes(nextStage(record))) return record;
  let server = null;
  let httpRoot = '';
  try {
    if (fs.existsSync(nodePath.join(directory, BOOT_DIRECTORY))) {
      httpRoot = bulkScratch('boot-files');
      stageIpxeBoot({
        directory,
        plan,
        bootIsoFile: fetchBootIso({ bootIso: plan.spec.os.bootIso, cacheDir: nodePath.join(root, 'iso') }),
        httpRoot,
      });
      const { hostname: host, port } = new URL(plan.controller.bootUrl);
      ensureIptablesRule('INPUT', [
        '-p',
        'tcp',
        '-s',
        plan.network.subnet.cidr,
        '--dport',
        port,
        '-m',
        'conntrack',
        '--ctstate',
        'NEW',
        '-j',
        'ACCEPT',
      ]);
      server = await serve({ root: httpRoot, host, port: Number(port) });
      logger.info(`[commissioning] ${plan.nodeId}: the boot files are on ${plan.controller.bootUrl}/${plan.planId}`, {
        next: 'turn Secure Boot off in the firmware, then boot the machine from its USB device now',
      });
    }
    const done = await runControllerStages({
      directory,
      authorityKey,
      controllerKey: controllerKeyOf({ root }),
      discover: () => discover({ plan }),
      servedAt: server?.servedAt,
      leaseRoot: root,
      log: (stage) => logger.info(`[commissioning] ${plan.nodeId}: ${stage} passed`),
      waiting: (reason) => logger.info(`[commissioning] ${plan.nodeId}: ${reason}`),
    });
    return sessionResult({ plan, directory, record: done });
  } finally {
    await server?.close();
    if (httpRoot) removeScratch(httpRoot);
  }
};

/** The directory of the working directory that takes the files an operator carries to a node. */
const ARTIFACTS_DIRECTORY = 'artifacts';

/**
 * Writes the EEPROM bundle of a node: the configuration of its bootloader, with the scripts that apply and check it from
 * an SD card. The operator does it one time for a node: a new release changes nothing in it.
 * @param {{nodeId: string, boot: object, model: string, plan?: {planId: string, digest: string}|null,
 *   directory?: string}} params - `boot`: the boot section of a signed plan, or of a resolved configuration.
 * @returns {Promise<object|null>} What the EEPROM holds and where the bundle and its zip are; null for a boot adapter with
 *   no EEPROM.
 * @memberof UnderpostCommissioning
 */
const prepareEeprom = async ({ nodeId, boot, model, plan = null, directory = ARTIFACTS_DIRECTORY }) => {
  const { eepromBoard: board } = BOOT_ADAPTERS[boot.adapter];
  if (!board) return null;
  const { adapter, service, tftpPrefix, networkMode, staticNetwork } = boot;
  const bundle = eepromBundleOf({
    nodeId,
    adapter,
    board,
    model,
    service,
    tftpPrefix,
    networkMode,
    staticNetwork,
    plan,
  });
  const written = await writeEepromBundle({ directory, bundle });
  const { network, tftp, config: file } = bundle.manifest;
  return { ...written, board, network, tftp, configSha256: file.sha256, plan };
};

/**
 * `--eeprom-config`: the EEPROM bundle of a node from its newest signed plan, else from its configuration.
 * @param {string} nodeId
 * @param {{eepromConfig: string|boolean, baremetalConfig?: string}} options - `eepromConfig`: the parent directory.
 * @returns {Promise<object>} The {@link prepareEeprom} output.
 * @memberof UnderpostCommissioning
 */
const eepromConfig = async (nodeId, options) => {
  const newest = plansOf({ root: commissioningRoot(), nodeId }).at(-1);
  const { config } = resolvedNodeOf(nodeId, options).resolved;
  let source = { boot: config.boot, model: config.machine.model };
  if (newest) {
    const { authorityKey } = verifiedAuthority();
    const { plan, digest } = readCommissioningPlan({ directory: newest.directory, authorityKey, now: new Date(0) });
    source = { boot: plan.spec.boot, model: plan.spec.hardware.model, plan: { planId: plan.planId, digest } };
  } else logger.warn(`[commissioning] ${nodeId} has no signed plan here: the bundle takes its configuration`);
  if (!source.boot) throw refusal(`${nodeId} installs a disk: it has no EEPROM configuration`);
  const written = await prepareEeprom({
    nodeId,
    ...source,
    ...(typeof options.eepromConfig === 'string' ? { directory: options.eepromConfig } : {}),
  });
  if (!written) throw refusal(`the boot adapter ${source.boot.adapter} has no EEPROM`);
  console.log(fs.readFileSync(nodePath.join(written.directory, EEPROM_FILES.config), 'utf8'));
  logger.info(`[commissioning] ${nodeId}: follow ${EEPROM_FILES.readme} of the bundle one time`, written);
  return written;
};

/**
 * The session of an NFS root from this authority, which holds the session token of the plan: each stage is a typed
 * request to the NFS target, the boot service or the MAAS controller of the plan. The transfer archive goes when the
 * target verified it.
 * @param {{directory: string, plan: object, digest: string, token: string, authorityKey: string, root: string,
 *   scratch: string, nodes?: Function, request?: Function, eeprom?: Function}} params - `digest`: of the plan; `token`: the
 *   session token; `root`: the commissioning root of this authority; `request`: {@link stageRequest}; `eeprom`:
 *   {@link prepareEeprom}.
 * @returns {Promise<object>} The record.
 * @memberof UnderpostCommissioning
 */
const runRemoteRootfs = async ({
  directory,
  plan,
  digest,
  token,
  authorityKey,
  root,
  scratch,
  nodes,
  request = stageRequest,
  eeprom = prepareEeprom,
}) => {
  const { nodeId, planId, spec, rootfs } = plan;
  const { controller, bootService, nfsTarget } = nfsRootHostsOf(spec, { nodes });
  const { archive, boot } = rootfsBuildPathsOf({ root, nodeId, releaseId: rootfs.releaseId });
  const session = (node, action) => (params) => request({ node, action, nodeId, planId, scratch, ...params });
  const target = session(nfsTarget, 'nfs-root');
  const service = session(bootService);
  const maas = session(controller);
  const planHolders = new Set();
  /** Sends the plan to a node once in a run. */
  const sendOnce = async (node, stage, send) => {
    if (planHolders.has(node.nodeName)) return;
    await sendPlan({ directory, plan, scratch, session: send, stage });
    planHolders.add(node.nodeName);
  };
  const log = (stage) => logger.info(`[commissioning] ${nodeId}: ${stage} passed`);
  /** Runs a wait for the node, and shows each request it sends to its boot service. */
  const whileItBoots = (wait) =>
    withOutputStatus({
      label: `waits for ${nodeId}`,
      state: () => `no boot request of ${nodeId} yet`,
      everyMs: WAIT_STATUS_MS,
      work: async (write) => {
        const stop = new AbortController();
        const requests = service({
          stage: 'boot-requests',
          planId: '',
          macAddresses: spec.hardware.macAddresses,
          address: spec.network.address,
          stream: write,
          signal: stop.signal,
          quiet: true,
        }).catch(({ message }) => {
          if (!stop.signal.aborted) write('stderr', `[boot] ${bootService.nodeName} shows no requests: ${message}\n`);
        });
        try {
          return await wait();
        } finally {
          stop.abort();
          await requests;
        }
      },
    });
  return runNfsRootSession({
    directory,
    authorityKey,
    leaseRoot: root,
    log,
    hosts: {
      transfer: async () => {
        logger.info(
          `[commissioning] ${nodeId}: sends ${rootfs.releaseId} to ${nfsTarget.nodeName}. After Ctrl-C, the same command sends it again`,
        );
        await sendPlan({ directory, plan, scratch, session: target, stage: 'plan' });
        const evidence = await target({ stage: 'receive', body: fs.existsSync(archive) ? archive : '' });
        fs.rmSync(archive, { force: true });
        return evidence;
      },
      reservation: async () => {
        const { problems } = await maas({
          stage: 'network',
          planId: '',
          macAddresses: [spec.network.macAddress],
          address: spec.network.address,
          networkMode: spec.boot.networkMode,
        });
        return problems;
      },
      exportRelease: () => {
        const file = nodePath.join(scratch, 'session.token');
        fs.writeFileSync(file, token, { mode: 0o600 });
        const tokenSha256 = crypto.createHash('sha256').update(token).digest('hex');
        return target({ stage: 'export', tokenSha256, body: file }).finally(() => fs.rmSync(file, { force: true }));
      },
      publish: async () => {
        await sendOnce(bootService, 'receive', service);
        const files = Object.keys(TFTP_FILES).map((name) => nodePath.join(boot, BOOT_ARTIFACTS[name]));
        return service({ stage: 'boot-publish', body: files });
      },
      eeprom: async () => {
        const evidence = await eeprom({
          nodeId,
          boot: spec.boot,
          model: spec.hardware.model,
          plan: { planId, digest },
        });
        if (!evidence) return { skipped: `the boot adapter ${spec.boot.adapter} has no EEPROM` };
        logger.info(
          `[commissioning] ${nodeId}: ${evidence.changed ? 'apply this EEPROM bundle one time, before the node boots' : 'the EEPROM configuration did not change'}`,
          { bundle: evidence.directory, archive: evidence.archive, configSha256: evidence.configSha256 },
        );
        return { evidence };
      },
      discover: async () => {
        await sendOnce(controller, 'receive', maas);
        logger.info(`[commissioning] ${nodeId}: the release is served: power on the node now`);
        return whileItBoots(() => maas({ stage: 'discover', quiet: true }));
      },
      mounted: async () => {
        const { firmware } = await service({ stage: 'boot-activate', planId: '', releaseId: rootfs.releaseId });
        if (firmware?.changed.length)
          logger.info(
            `[commissioning] ${nodeId}: ${bootService.nodeName} now serves the pinned firmware to it`,
            firmware,
          );
        logger.info(
          `[commissioning] ${nodeId}: waits for the mount of ${rootfs.releaseId}. Turn the node off and on if it did not boot`,
        );
        return whileItBoots(() => target({ stage: 'mounted', quiet: true }));
      },
    },
  });
};

/**
 * Starts the commissioning session of the newest plan of a node, or of `plan`, from the workstation of the
 * operator. For an install: on this host when it is the provisioning controller of the plan, else through the
 * `commission` action of that controller, whose output streams here, and whose record comes back into the plan
 * directory. For an NFS root: {@link runRemoteRootfs}.
 * @param {string} nodeId
 * @param {{plan?: string}} [options]
 * @returns {Promise<object>} The record.
 * @memberof UnderpostCommissioning
 */
const commission = (nodeId, options = {}) => singleSession(() => driveSession(nodeId, options));

/** Runs the one commissioning session of this host: a second one is refused, also for another node. */
const singleSession = (work) =>
  withHostLock(
    {
      name: hostLockName('commission', commissioningRoot()),
      label: 'this host runs one commissioning session at a time',
      wait: false,
    },
    work,
  );

/** Refuses a plan of another MAC than the node document has: its boot files are of another machine. */
const assertPlanMachine = ({ planId, nodeId, workflowType, spec }, node) => {
  const signed = spec.hardware.macAddresses.join(', ');
  const declared = (node.provisioning?.machine?.macAddresses ?? []).join(', ');
  if (signed !== declared)
    throw refusal(
      `${planId} is for the MAC ${signed}, and the node document of ${nodeId} has ${declared || 'none'}: make a new ` +
        `plan with ${workflowType === 'iso-ram' ? '--ipxe-build-iso' : '--nfs-build'}`,
    );
};

const driveSession = async (nodeId, options) => {
  const { authorityKey } = verifiedAuthority();
  const root = commissioningRoot();
  const directory = options.plan || receivedPlanOf({ root, nodeId, authorityKey });
  const { plan, digest } = readCommissioningPlan({ directory, authorityKey });
  if (plan.nodeId !== nodeId) throw refusal(`the plan is for ${plan.nodeId}, not ${nodeId}`);
  assertPlanMachine(plan, readNodeConfig(nodeId));
  const controller = controllerNodeOf(plan.controller.nodeId);
  if (plan.workflowType === 'iso-ram' && isThisNode(controller.nodeName)) return runSession({ directory });
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-session-'));
  try {
    if (plan.workflowType === 'chroot-container') {
      const { token } = sessionOf(directory);
      const record = await runRemoteRootfs({ directory, plan, digest, token, authorityKey, root, scratch });
      return sessionResult({ plan, directory, record });
    }
    const session = (params) => stageRequest({ node: controller, scratch, ...params });
    logger.info(`[commissioning] ${plan.nodeId}: the session runs on ${controller.nodeName}`, { planId: plan.planId });
    await session({ stage: 'start', nodeId: plan.nodeId, planId: plan.planId, stream: true });
    const record = await syncControllerRecord({ directory, plan, digest, scratch, session });
    return sessionResult({ plan, directory, record });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
};

/**
 * One stage of {@link CLI_STAGES}: `service` on an NFS target, each other one on the provisioning controller.
 * @param {{args: object}} params
 * @returns {Promise<object>} The answer.
 * @memberof UnderpostCommissioning
 */
const controllerAction = async ({ args }) => {
  if (args.stage === 'network') {
    const self = readNodeIdentity();
    assertNodeCapability({ node: self, capability: 'baremetal-provisioning', operation: 'a MAAS address check' });
    return verifyManagementAddress({
      maas: (command) => Underpost.baremetal.maasCliExec(command),
      nodeId: args.nodeId,
      network: readDeploymentConfig().network,
      macAddress: args.macAddresses[0],
      address: args.address,
      networkMode: args.networkMode,
    });
  }
  if (args.stage === 'service') return Underpost.baremetal.setupNfsTarget();
  if (args.stage === 'vm-host-register')
    return Underpost.baremetal.registerVmHost({
      name: args.nodeId,
      address: args.address,
      subnet: readDeploymentConfig().network.subnet,
      vms: args.vms,
    });
  if (args.stage.startsWith('vm-host-'))
    return Underpost.baremetal.vmHostState({ address: args.address, refresh: args.stage === 'vm-host-refresh' });
  if (args.stage.startsWith('inventory-'))
    return Underpost.baremetal.convergeInventory({
      nodeId: args.nodeId,
      machine: args.machine,
      apply: args.stage === 'inventory-apply',
    });
  const directory = commissioningPathsOf({ root: commissioningRoot(), nodeId: args.nodeId, planId: args.planId }).plan;
  if (args.stage === 'discover') return discoverPlanMachine(controllerPlanOf(directory));
  const record = await singleSession(() => runSession({ directory }));
  return { state: record.state, next: nextStage(record) };
};

/**
 * Takes the record of the MAAS controller node into a plan directory of the authority when the controller stages
 * continue the record held here.
 * @param {{directory: string, plan: object, digest: string, scratch: string, session: Function}} params - `session`:
 *   a {@link stageRequest} of the controller of the plan.
 * @returns {Promise<object>} The record.
 * @memberof UnderpostCommissioning
 */
const syncControllerRecord = async ({ directory, plan, digest, scratch, session }) => {
  const file = nodePath.join(directory, PLAN_FILES.record);
  const local = readCommissioningRecord(file, { ...plan, digest });
  if (!CONTROLLER_STAGES.includes(nextStage(local))) return local;
  const { record } = await session({ stage: 'record', nodeId: plan.nodeId, planId: plan.planId, scratch });
  const copy = nodePath.join(scratch, PLAN_FILES.record);
  writeCommissioningRecord(copy, record);
  const remote = readCommissioningRecord(copy, { ...plan, digest });
  if (local.entries.some((entry, index) => remote.entries[index]?.digest !== entry.digest))
    throw refusal('the record of the controller does not continue the record here');
  writeCommissioningRecord(file, remote);
  return remote;
};

/**
 * Puts a node in service: its control plane gives a worker its role and lets workloads on it, then its document
 * leaves commissioning. A cluster node that the event dispatcher cannot repair is refused: it would stop each sync of
 * the control node. A refusal leaves the node closed for workloads, and the next `--enroll` asks again.
 * @param {{nodeId: string, spec: object, policy: object, cluster: object, write?: Function}} params - `cluster`:
 *   {@link clusterOperationsOf}; `write` takes the node out of commissioning in its document.
 * @returns {Promise<void>}
 * @memberof UnderpostCommissioning
 */
const putInService = async ({
  nodeId,
  spec,
  policy,
  cluster,
  write = () => writeNodeIdentity({ ...readNodeConfig(nodeId), lifecycle: '' }),
}) => {
  const { operation, controlPlane: via, kubernetesNodeName: nodeName, fingerprint: clusterFingerprint } = spec.cluster;
  const problems = operation.startsWith('join-') ? Underpost.event.bindingProblems({ policy, nodeId }) : [];
  if (problems.length)
    throw refusal(`${nodeId} is ready, but the fleet cannot take it in service: ${problems.join('; ')}`);
  if (operation === 'join-worker') {
    try {
      await cluster.assignRole({ via, nodeName, clusterFingerprint });
    } catch (error) {
      throw refusal(
        `${nodeId} is ready, but ${via} did not open it for workloads: run --enroll again. The reason: ${error.message}`,
      );
    }
    logger.info(`[commissioning] ${nodeId}: ${via} gave it the role worker and opened it for workloads`);
  }
  write();
};

/**
 * Makes the release of a ready plan the active one on its NFS target. The release before it stays for a rollback.
 * @param {{plan: object, scratch: string, nodes?: Function, request?: Function}} params
 * @returns {Promise<object>} The releases of the node on the target.
 * @memberof UnderpostCommissioning
 */
const settleRootfs = async ({ plan, scratch, nodes, request = stageRequest }) => {
  const { nfsTarget: node } = nfsRootHostsOf(plan.spec, { nodes });
  const { nodeId, planId } = plan;
  const settled = await request({ node, action: 'nfs-root', stage: 'settle', nodeId, planId, scratch });
  logger.info(`[commissioning] ${nodeId}: ${node.nodeName} holds ${settled.active} as its active release`, {
    previous: settled.previous,
    removed: settled.removed,
  });
  return settled;
};

/**
 * Brings a node back to a retained release: its NFS target exports the release again, then the boot service boots it.
 * It changes no file of a release and nothing of the state, and restarts nothing. A second run changes nothing.
 * @param {{nodeId: string, config: object, releaseId: string, scratch: string, nodes?: Function,
 *   request?: Function}} params - `config`: the resolved configuration of the node; `request`: {@link stageRequest}.
 * @returns {Promise<{target: object, boot: object, mounted: string[]}>} `mounted`: the releases the node runs now.
 * @memberof UnderpostCommissioning
 */
const restoreRootfs = async ({ nodeId, config, releaseId, scratch, nodes, request = stageRequest }) => {
  const { bootService, nfsTarget } = nfsRootHostsOf(config, { nodes });
  const session = (params) => request({ scratch, nodeId, ...params });
  const { network, rootfs } = config;
  const held = await session({
    node: nfsTarget,
    ...targetStatusRequestOf({ identity: { nodeId }, network, rootfs }),
  });
  const { planId } = held.releases[releaseId] ?? {};
  if (!planId)
    throw refusal(
      `${nfsTarget.nodeName} holds no release ${releaseId} of ${nodeId}: it holds ` +
        `${Object.keys(held.releases).join(', ') || 'none'}`,
    );
  const target = await session({ node: nfsTarget, action: 'nfs-root', stage: 'restore', planId });
  const boot = await session({ node: bootService, stage: 'boot-activate', releaseId });
  return { target, boot, mounted: held.mounted.releases };
};

/**
 * `--nfs-rollback`: {@link restoreRootfs} as the authority. The operator restarts the node after it.
 * @param {string} nodeId
 * @param {{nfsRollback: string, baremetalConfig?: string}} options - `nfsRollback`: the release id.
 * @returns {Promise<object>} The state of the NFS target and of the boot service.
 * @memberof UnderpostCommissioning
 */
const rollbackRootfs = async (nodeId, options) => {
  const { context } = verifiedAuthority();
  requireAuthority(context);
  const releaseId = `${options.nfsRollback}`;
  const { config } = resolvedNodeOf(nodeId, options).resolved;
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-rollback-'));
  try {
    const restored = await restoreRootfs({ nodeId, config, releaseId, scratch });
    logger.info(`[commissioning] ${nodeId} boots ${releaseId} at its next start: restart the node now`, {
      nfsTarget: restored.target.target,
      bootService: restored.boot.service,
      mounted: restored.mounted,
    });
    return restored;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
};

/**
 * Brings the MAAS record of a node to the lifecycle of its document: `Deployed` in service, `New` in commissioning.
 * MAAS is inventory, so a failure is a warning that names the command to run.
 * @param {string} nodeId
 * @returns {Promise<void>}
 * @memberof UnderpostCommissioning
 */
const syncInventory = async (nodeId) => {
  logger.info(`[commissioning] ${nodeId}: comparing its MAAS record with its lifecycle`);
  try {
    const { problems, machine } = await withFleetDeclaration(() =>
      Underpost.baremetal.reconcileNode(nodeId, { apply: true }),
    );
    if (problems.length) throw new Error(problems.join('; '));
    logger.info(`[commissioning] ${nodeId}: MAAS holds it as ${machine.status} (${machine.systemId})`);
  } catch (error) {
    logger.warn(
      `[commissioning] ${nodeId}: its MAAS record is not converged. Run: node bin baremetal ${nodeId} ` +
        `--maas-reconcile --apply. The reason: ${error.message}`,
    );
  }
};

/** Why an NFS-root node does not answer: the reason its state script left on its NFS target, else what to do. */
const stateFailureOf = async ({ spec, scratch }) => {
  const { nfsTarget } = nfsRootHostsOf(spec);
  const { stateFailure } = await stageRequest({ node: nfsTarget, scratch, ...targetStatusRequestOf(spec) });
  return stateFailure || 'it starts now, or it has no power';
};

/**
 * The plan directory an option names, or the newest plan of a node when the option has no value.
 * @param {string} nodeId
 * @param {string|boolean} value - The option value.
 * @returns {string}
 * @memberof UnderpostCommissioning
 */
const planDirectoryOf = (nodeId, value) => {
  if (typeof value === 'string') return value;
  if (!nodeId) throw refusal('name a node or a plan directory');
  const newest = plansOf({ root: commissioningRoot(), nodeId }).at(-1);
  if (!newest) throw refusal(`${nodeId} has no plan here: build one with --nfs-build or --ipxe-build-iso`);
  return newest.directory;
};

/**
 * Enrolls the node of a plan directory, as the authority. For an install, it takes the record of the controller stages
 * from the MAAS controller node first. With `approveHubChange`, it writes the WireGuard key the node made to its peer
 * in `conf.wireguard.json`. Each run continues from the record and the live state of the node. One run at a time enrolls a
 * node: the node ends what an earlier run left there.
 * @param {string} directory - The plan directory.
 * @param {object} options - `masterKey`, `approveHubChange` and the source pins of {@link sourceSetOf}: `sources-synced` checks that the node holds that pair, the pair of
 *   the last fleet sync by default.
 * @returns {Promise<{record: object, waiting: string}>}
 * @memberof UnderpostCommissioning
 */
const enroll = (directory, options = {}) =>
  withHostLock(
    {
      // The directory of a node holds its plans.
      name: hostLockName('enroll', nodePath.dirname(nodePath.resolve(directory))),
      label: 'one enrollment of a node runs at a time',
      wait: false,
    },
    () => runEnrollment(directory, options),
  );

/** The enrollment of {@link enroll}, under its lock. */
const runEnrollment = async (directory, options) => {
  const { context, authorityKey } = verifiedAuthority();
  requireAuthority(context);
  const { plan, digest } = readCommissioningPlan({ directory, authorityKey, now: new Date(0) });
  const { nodeId, spec } = plan;
  const peer = (readTopology()[spec.wireguard.hubHost]?.peers ?? []).find(({ id }) => id === spec.wireguard.peerId);
  const paths = commissioningPathsOf({ root: commissioningRoot(), nodeId, planId: plan.planId });
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-enroll-'));
  const cluster = clusterOperationsOf({ plan, scratch });
  const hypervisor = spec.identity.role === 'hypervisor';
  try {
    if (plan.workflowType === 'iso-ram') {
      const controller = controllerNodeOf(plan.controller.nodeId);
      const session = (params) => stageRequest({ node: controller, scratch, ...params });
      if (!isThisNode(controller.nodeName)) await syncControllerRecord({ directory, plan, digest, scratch, session });
    }
    const result = await runAuthorityStages({
      directory,
      authorityKey,
      signingKey: masterKeyOf(context.verified.paths, options),
      commissioningKey: paths.key,
      bootTokenFile: paths.token,
      pinHostKeys: (sshHostKeys) => writeNodeIdentity({ ...readNodeConfig(nodeId), sshHostKeys }),
      markInService: async () => {
        // The topology of a hypervisor puts it in service.
        if (hypervisor) return;
        await putInService({ nodeId, spec, policy: context.verified.policy, cluster });
        if (plan.workflowType === 'chroot-container') await settleRootfs({ plan, scratch });
        await syncInventory(nodeId);
      },
      ...(plan.workflowType === 'chroot-container'
        ? { stateFailure: async () => stateFailureOf({ spec, scratch }) }
        : {}),
      executorStatus: () => requestStatus({ connection: rootConnectionOf({ nodeId, scratch }) }),
      bundles: () => sourceBundles({ set: spec.sources }),
      peerWireguardKey: peer?.publicKey ?? '',
      registerPeer: options.approveHubChange
        ? (publicKey) =>
            withFleetDeclaration(() =>
              Underpost.wireguard.peerAdd({
                peerAdd: spec.wireguard.peerId,
                hubHost: spec.wireguard.hubHost,
                publicKey,
                buildConf: true,
              }),
            )
        : null,
      expectedPair: () => {
        const { engine, enginePrivate, policy } = sourceSetOf(options);
        return { engine: engine.commit, enginePrivate: enginePrivate.commit, policyDigest: policy.digest };
      },
      cluster,
      log: (stage) => logger.info(`[commissioning] ${nodeId}: ${stage} passed`),
      progress: (line) => logger.info(`[commissioning] ${nodeId}: ${line}`),
    });
    if (result.waiting) logger.warn(`[commissioning] ${nodeId} is blocked: ${result.waiting}`);
    else if (spec.cluster.withoutCluster)
      logger.info(
        `[commissioning] ${nodeId} is ready without cluster: it stays in commissioning; report.json holds the report`,
      );
    else if (hypervisor)
      logger.info(`[commissioning] ${nodeId}: its operating system is ready, and its topology comes next`);
    else
      logger.info(
        `[commissioning] ${nodeId} is ready and in service: report.json holds the signed final report. Commit and ` +
          'push engine-private, then sync the control node, so that the fleet uses the node.',
      );
    return result;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
};

/**
 * Takes the worker of a plan directory out of its cluster, as the authority, only when it runs no workload. The node
 * keeps its identity, tunnel and sources: `--enroll` with the same directory joins it again.
 * @param {string} directory - The plan directory.
 * @returns {Promise<{record: object, removed: boolean}>}
 * @memberof UnderpostCommissioning
 */
const unenroll = async (directory) => {
  const { context, authorityKey } = verifiedAuthority();
  requireAuthority(context);
  const { nodeId } = readCommissioningPlan({ directory, authorityKey, now: new Date(0) }).plan;
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-unenroll-'));
  try {
    const result = await withdrawMember({
      directory,
      authorityKey,
      cluster: clusterOperationsOf({ plan: null, scratch }),
      markCommissioning: () => writeNodeIdentity({ ...readNodeConfig(nodeId), lifecycle: 'commissioning' }),
    });
    await syncInventory(nodeId);
    logger.info(
      `[commissioning] ${nodeId} ${result.removed ? 'left the cluster' : 'was no member of the cluster'}: its ` +
        `kubeadm state is reset. Commit and push engine-private, so that the fleet leaves the node out. Join it ` +
        `again with: node bin baremetal ${nodeId} --enroll ${directory}`,
    );
    return result;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
};

/** The public key line of the controller key of this host. */
const printControllerKey = () => {
  const { publicKey } = controllerKeyOf({ root: commissioningRoot() });
  console.log(publicKey);
  return publicKey;
};

/** The NFS root part of a status: its hosts, the evidence of each one, and the releases they hold now. */
const rootfsStatusOf = async ({ plan, manifest, record, nodes, request = stageRequest }) => {
  const { releaseId, endpoints } = manifest;
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-status-'));
  // A host that does not answer is part of the status, never a reason to give none.
  const live = async (read) => {
    try {
      return await read();
    } catch (error) {
      return { unreachable: error.message };
    }
  };
  try {
    const hosts = (name) => nfsRootHostsOf(plan.spec, { nodes })[name];
    return {
      releaseId,
      manifestDigest: rootfsManifestDigest(manifest),
      nfsTarget: endpoints.nfs,
      bootService: endpoints.boot,
      state: endpoints.state,
      evidence: {
        transfer: stageEvidence(record, 'rootfs-verified') ?? null,
        export: stageEvidence(record, 'nfs-exported') ?? null,
        boot: stageEvidence(record, 'tftp-published') ?? null,
        eeprom: stageEvidence(record, 'eeprom-config-prepared') ?? null,
        mount: stageEvidence(record, 'nfs-root-mounted') ?? null,
      },
      live: {
        nfsTarget: await live(() =>
          request({ node: hosts('nfsTarget'), scratch, ...targetStatusRequestOf(plan.spec) }),
        ),
        bootService: await live(() =>
          request({ node: hosts('bootService'), scratch, ...bootStatusRequestOf(plan.spec) }),
        ),
      },
    };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
};

/**
 * The command that repeats or continues the stage a record waits for; empty for a ready or a stopped record. It names the
 * plan only when the node has a newer one.
 */
const recoveryCommandOf = ({ plan, record, directory }) => {
  const stage = nextStage(record);
  if (record.state === 'recovery-required' || !stage) return '';
  const newest = plansOf({ root: commissioningRoot(), nodeId: plan.nodeId }).at(-1)?.planId ?? plan.planId;
  const older = newest !== plan.planId;
  const command = `node bin baremetal ${plan.nodeId}`;
  if (AUTHORITY_STAGES[plan.workflowType].includes(stage)) return `${command} --enroll${older ? ` ${directory}` : ''}`;
  return `${command} --commission${older ? ` --plan ${directory}` : ''}`;
};

/**
 * The recovery status of the record of a plan directory: the last complete stage, the host that owns the next one,
 * whether a disk write began, and the command that continues. For an NFS root also its NFS target, its boot service,
 * the evidence of each one and the releases they hold now.
 * @param {{directory: string, authorityKey: string, nodes?: Function, request?: Function}} params
 * @returns {Promise<object>}
 * @memberof UnderpostCommissioning
 */
const commissioningStatusOf = async ({ directory, authorityKey, nodes, request }) => {
  // An expired plan still has a status: only its signature and digests are checked here.
  const { plan, digest, artifacts } = readCommissioningPlan({ directory, authorityKey, now: new Date(0) });
  const record = readCommissioningRecord(nodePath.join(directory, PLAN_FILES.record), { ...plan, digest });
  return {
    planId: plan.planId,
    nodeId: plan.nodeId,
    workflowType: plan.workflowType,
    planDigest: digest,
    artifacts: plan.artifacts,
    artifactsPresent: Object.keys(artifacts).filter((name) => artifacts[name]),
    ...(plan.workflowType === 'iso-ram'
      ? { storage: plan.spec.storage }
      : { rootfs: await rootfsStatusOf({ plan, manifest: JSON.parse(artifacts.rootfs), record, nodes, request }) }),
    ...recoveryStatus(record),
    command: recoveryCommandOf({ plan, record, directory }),
  };
};

/**
 * `--commissioning-status`: prints {@link commissioningStatusOf} of a plan directory.
 * @param {string} directory
 * @returns {Promise<object>}
 * @memberof UnderpostCommissioning
 */
const status = async (directory) => {
  const { authorityKey } = verifiedAuthority();
  const answer = await commissioningStatusOf({ directory, authorityKey });
  console.log(JSON.stringify(answer, null, 2));
  return answer;
};

export {
  bootStatusRequestOf,
  assertInstaller,
  assertPlanMachine,
  consoleLoginsOf,
  buildBoot,
  buildMedium,
  buildRootfs,
  clusterOperationsOf,
  clusterPreflight,
  commission,
  commissioningStatusOf,
  controllerAction,
  controllerNodeOf,
  createPlan,
  discoverPlanMachine,
  eepromConfig,
  enroll,
  grantProblems,
  hostStage,
  newPasswordHash,
  nfsRootHostsOf,
  nfsRootPreflight,
  provisioningFleetOf,
  resolvedNodeOf,
  restoreRootfs,
  rollbackRootfs,
  partyProblems,
  planDirectoryOf,
  prepareEeprom,
  printControllerKey,
  putInService,
  readDiagnostic,
  rootConnectionOf,
  runRemoteRootfs,
  runSession,
  sameCatalog,
  settleRootfs,
  signedReleaseOf,
  sourceSetOf,
  sendPlan,
  requireAuthority,
  stageRequest,
  status,
  storageArgsOf,
  syncInventory,
  syncControllerRecord,
  targetStatusRequestOf,
  unenroll,
  verifiedAuthority,
};
