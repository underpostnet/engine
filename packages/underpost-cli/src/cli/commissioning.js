/**
 * The commissioning commands of `underpost baremetal`. Three parties keep apart:
 * - the authority (the workstation of the operator) checks the policy, the cluster and the MAAS address, signs the
 *   plan, builds the boot medium or the NFS root release, starts the session and enrolls the node;
 * - the MAAS provisioning controller that the node document names serves the boot, watches MAAS and runs the
 *   controller stages. It is this host or a fleet node, reached through the `commission` executor action; the
 *   controller of an NFS root is this host;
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
  writeNodeIdentity,
} from './wireguard.js';
import { authorityReasons, decide } from '../server/auth/authorization.js';
import { bindingOf } from '../server/auth/policy.js';
import { catalogDigest } from '../server/auth/operation-registry.js';
import { requestStatus, sendRequest } from '../server/auth/request-client.js';
import { ensureIptablesRule } from '../server/ops/host-tooling.js';
import { sourceBundles } from '../server/git/source-bundle.js';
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
  controllerKeyOf,
  receivedPlanOf,
  runControllerStages,
  runNfsRootControllerStages,
} from '../server/provisioning/commissioning-controller.js';
import { cidrContains, verifyManagementAddress } from '../server/provisioning/management-address.js';
import {
  readDeploymentConfig,
  readWorkflowProfiles,
  resolveNodeConfig,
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
  latestReleaseOf,
  nfsExportRoot,
  nfsRootPathsOf,
  releaseIdOf,
  rootfsManifestDigest,
  rootfsManifestOf,
  rootfsManifestProblems,
} from '../server/provisioning/nfs-root.js';
import { canonicalJson } from '../server/runtime/canonical-json.js';
import { bulkScratch, removeScratch } from '../server/runtime/scratch.js';
import { startBootServer } from '../server/provisioning/boot-server.js';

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
 * The MAAS provisioning controller of a node document: the fleet node that `provisioning.controller.id` names, with
 * the `baremetal-provisioning` capability its own document assigns. No role and no other node stands in for it.
 * @param {string} nodeId
 * @param {Function} [nodes] - {@link fleetNodes}.
 * @returns {object} The fleet node.
 * @memberof UnderpostCommissioning
 */
const controllerNodeOf = (nodeId, nodes = fleetNodes) => {
  const node = nodes().find(({ nodeName }) => nodeName === nodeId);
  if (!node) throw refusal(`provisioning.controller.id '${nodeId || ''}' names no fleet node`);
  if (!node.capabilities.includes('baremetal-provisioning'))
    throw refusal(`${nodeId} holds no baremetal-provisioning capability: its node document must assign it`);
  return node;
};

/** Whether a node is this host: its controller stages then run here, with no executor request. */
const isThisNode = (nodeId) => readNodeIdentity().nodeName === nodeId;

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
  const fleet = readNodeConfigs().map(({ nodeName, provisioning }) => ({ nodeId: nodeName, provisioning }));
  const resolved = resolveNodeConfig({ nodeId, provisioning: node.provisioning, deployment, profiles, fleet });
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

/**
 * One `commission` request to a MAAS provisioning controller node: its controller key, the management network of a
 * target, a plan archive in the body, the start of the controller stages (streamed), or the record of a plan.
 * @param {{controller: object, stage: string, nodeId?: string, planId?: string, macAddresses?: string[],
 *   address?: string, firmwareBoot?: boolean, body?: string, stream?: boolean, scratch: string, send?: Function,
 *   connect?: Function}} params
 * @returns {Promise<object>} The answer of the controller node.
 * @memberof UnderpostCommissioning
 */
const controllerSession = async ({
  controller,
  stage,
  nodeId = '',
  planId = '',
  body = '',
  stream = false,
  scratch,
  send = sendRequest,
  connect = rootConnectionOf,
  ...network
}) => {
  const result = await send({
    connection: connect({ nodeId: controller.nodeName, scratch }),
    action: 'commission',
    args: { stage, nodeId, planId, ...network },
    body,
    stream,
    expect: (status) => {
      sameCatalog(status);
      if (status.nodeId !== controller.nodeName)
        throw refusal(`${controller.host} is node ${status.nodeId}, not the controller ${controller.nodeName}`);
    },
  });
  if (!result.ok)
    throw refusal(`commission ${stage} on ${controller.nodeName} failed: ${`${result.stderr}`.trim().slice(-400)}`);
  return stream ? {} : JSON.parse(`${result.stdout}`.trim().split('\n').at(-1));
};

/**
 * Sends a signed plan directory to the MAAS controller node: the plan, its artifacts, its record and its iPXE boot
 * files. The controller node verifies the signature before it keeps them.
 * @param {{directory: string, plan: object, scratch: string, session: Function}} params - `session`: a
 *   {@link controllerSession} of the controller of the plan.
 * @returns {Promise<object>} The receipt of the controller node.
 * @memberof UnderpostCommissioning
 */
const sendPlan = async ({ directory, plan, scratch, session }) => {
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
  return session({ stage: 'receive', nodeId: plan.nodeId, planId: plan.planId, body: archive, scratch });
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
 * Why the authority cannot run the session of a controller on this host: the operation decided for the authority, on
 * the capabilities of the controller document. No executor action and no WireGuard call is involved.
 * @param {object} controller - A fleet node.
 * @returns {string[]}
 * @memberof UnderpostCommissioning
 */
const localSessionProblems = (controller) => {
  const { decision, reasons } = decide({
    operation: 'baremetal.session',
    scope: { nodeIds: [controller.nodeName] },
    actor: { kind: 'authority', principalId: 'authority', reasons: [] },
    executor: { nodeRole: controller.role, capabilities: controller.capabilities },
  });
  return decision === 'allow' ? [] : [`baremetal.session on ${controller.nodeName}: ${reasons.join('; ')}`];
};

/**
 * The parties of a plan and the grants each needs: the provisioning controller runs the session; for a join, the
 * control plane issues the token, the node joins, and the event dispatcher repairs it in service. No party holds the
 * grant of another.
 * @param {{policy: object, spec: object, controller: object, local: boolean, nodes?: Function}} params - `local`:
 *   this host is the controller, so the authority runs its session in process.
 * @returns {string[]}
 * @memberof UnderpostCommissioning
 */
const partyProblems = ({ policy, spec, controller, local, nodes = fleetNodes }) => {
  const node = (nodeId) =>
    nodes().find(({ nodeName }) => nodeName === nodeId) ?? { nodeName: nodeId, capabilities: [] };
  const problems = local
    ? localSessionProblems(controller)
    : grantProblems({ policy, node: controller, action: 'commission', operation: 'baremetal.session' });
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
 * The artifact of the plan of an NFS root: the signed manifest of a release. With `build`, it builds and signs a new
 * release; else it takes the newest signed release of the node.
 * @param {{spec: object, server: string, build: boolean, signingKey: string, authorityKey: string, scratch: string}}
 *   params - `server`: the management address of the provisioning controller.
 * @returns {object} The manifest.
 * @memberof UnderpostCommissioning
 */
const rootfsReleaseOf = ({ spec, server, build, signingKey, authorityKey, scratch }) => {
  const { nodeId } = spec.identity;
  const exportRoot = nfsExportRoot();
  if (!build) {
    const { releases } = nfsRootPathsOf({ exportRoot, nodeId });
    const releaseId = latestReleaseOf(fs.existsSync(releases) ? fs.readdirSync(releases) : []);
    if (!releaseId) throw refusal(`${nodeId} has no signed NFS root release: build one with --nfs-build`);
    return readSignedDocument({ file: nfsRootPathsOf({ exportRoot, nodeId, releaseId }).manifest, authorityKey });
  }
  const releaseId = releaseIdOf();
  logger.info(`[commissioning] ${nodeId}: building release ${releaseId} of its NFS root`);
  const built = Underpost.baremetal.buildNfsRoot({ spec, releaseId, server });
  const manifest = rootfsManifestOf({ spec, releaseId, server, ...built, builtAt: new Date().toISOString() });
  const problems = rootfsManifestProblems(manifest, spec);
  if (problems.length) throw refusal(`the release ${releaseId} is not valid: ${problems.join('; ')}`);
  const file = nodePath.join(scratch, 'manifest.json');
  writeSignedDocument({ file, document: manifest, key: signingKey });
  Underpost.baremetal.storeRootfsManifest({ nodeId, releaseId, file });
  return manifest;
};

/** The shortest password of an administrator. */
const PASSWORD_MIN_LENGTH = 12;

/** Reads a new password twice from the terminal and prints its SHA-512 crypt hash: no argument or file holds it. */
const NEW_PASSWORD_SCRIPT = `set -euo pipefail
exec < /dev/tty 2> /dev/tty
for _ in 1 2 3; do
  read -rsp "New password of $1 (at least $2 characters): " first; echo >&2
  read -rsp "The same password again: " second; echo >&2
  if [ "\${#first}" -lt "$2" ]; then echo 'The password is too short.' >&2
  elif [ "$first" != "$second" ]; then echo 'The passwords are not equal.' >&2
  else printf '%s\n' "$first" | openssl passwd -6 -stdin; exit 0; fi
done
exit 1`;

/**
 * The password hash of an administrator of a node, which the operator types at the terminal.
 * @param {{user: string, nodeId: string, run?: Function}} params
 * @returns {string} A SHA-512 crypt hash.
 * @memberof UnderpostCommissioning
 */
const newPasswordHash = ({ user, nodeId, run = runCommandSync }) => {
  const args = ['--norc', '-c', NEW_PASSWORD_SCRIPT, 'new-password', `${user} on ${nodeId}`, `${PASSWORD_MIN_LENGTH}`];
  const { code, stdout } = run('bash', args, { silentOnError: true, disableLog: true });
  if (code !== 0) throw refusal(`no password of ${user} on ${nodeId}: type it on a terminal`);
  return `${stdout}`.trim();
};

/**
 * The console login of `--console-account`: a user with no privilege and no account of the policy.
 * @param {string} file - One `<user>:<SHA-512 crypt hash>` line.
 * @param {object} spec
 * @returns {{user: string, hash: string}}
 * @memberof UnderpostCommissioning
 */
const consoleAccountOf = (file, spec) => {
  const [, user, hash] = /^([a-z_][a-z0-9_-]{0,31}):(\$6\$[^\s:]+)$/.exec(fs.readFileSync(file, 'utf8').trim()) ?? [];
  if (!user || user === 'root')
    throw refusal('--console-account holds no <user>:<SHA-512 crypt hash> line of a user other than root');
  if (spec.auth.bindings.some(({ unixUsername }) => unixUsername === user))
    throw refusal(`--console-account names ${user}, an account of the policy on ${spec.identity.nodeId}`);
  return { user, hash };
};

/**
 * Signs the commissioning plan of a node, as the authority. Before any MAAS read it checks the spec, resolves the MAAS
 * provisioning controller of the node document, and checks the grants of each party and the cluster of a join. Then
 * it checks the management address in MAAS, which reserves a fixed address. An `iso-ram` plan holds the install
 * artifacts with the console password of each administrator, which the operator types. Its controller key comes from
 * the controller unless `controllerKey` names it. A `chroot-container` plan holds the signed manifest of a release of
 * the NFS root, which this host serves: it is the provisioning controller of the node.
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
  if (!install && options.consoleAccount) throw refusal('an NFS root has no console account');
  const consoleAccounts = options.consoleAccount ? [consoleAccountOf(options.consoleAccount, spec)] : [];
  const authority =
    options.authorityAddress || fleetNodes().find(({ nodeName }) => nodeName === context.identity.nodeId)?.host;
  if (!authority) throw refusal('this node has no management address: give --authority-address <ip>');
  const controller = controllerNodeOf(spec.controller.nodeId);
  const local = isThisNode(controller.nodeName);
  if (!install && !local)
    throw refusal(
      `${controller.nodeName} is the provisioning controller of ${nodeId}: an NFS root is built and served on its ` +
        'controller, so run --nfs-build there',
    );
  const { subnet } = deployment.network;
  const address =
    options.controllerAddress ||
    (cidrContains(subnet, controller.host) ? controller.host : '') ||
    (local ? localAddressIn(subnet) : '');
  if (!cidrContains(subnet, address))
    throw refusal(`the controller ${controller.nodeName} has no one address in ${subnet}: give --controller-address`);
  const taken = fleetNodes().find(({ nodeName, host }) => nodeName !== nodeId && host && host === spec.network.address);
  if (taken) throw refusal(`${spec.network.address} is the management address of ${taken.nodeName}`);
  const grants = partyProblems({ policy: context.verified.policy, spec, controller, local });
  if (grants.length) throw refusal(`the policy does not let the parties of the plan act: ${grants.join('; ')}`);
  // The enrollment sends this pair after the install: a pair that no node may receive stops the plan here.
  (await sourceBundles({ set: spec.sources })).cleanup();
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-plan-'));
  try {
    const facts = await clusterPreflight({ spec, cluster: clusterOperationsOf({ plan: null, scratch }) });
    const session = (params) => controllerSession({ controller, scratch, ...params });
    const reserved = local
      ? verifyManagementAddress({
          maas: (command) => Underpost.baremetal.maasCliExec(command),
          nodeId,
          network: deployment.network,
          macAddress: spec.network.macAddress,
          address: spec.network.address,
          firmwareBoot: !install,
        })
      : await session({
          stage: 'network',
          nodeId,
          macAddresses: [spec.network.macAddress],
          address: spec.network.address,
          firmwareBoot: !install,
        });
    if (reserved.problems.length)
      throw refusal(`MAAS holds no management address for ${nodeId}: ${reserved.problems.join('; ')}`);
    const { network } = reserved;
    const signingKey = masterKeyOf(context.verified.paths, options);
    let party = { nodeId: controller.nodeName, address };
    let artifacts;
    let logins = [];
    let manifest = null;
    if (install) {
      logins = [
        ...administratorsOf(spec).map((user) => ({ user, hash: newPasswordHash({ user, nodeId }) })),
        ...consoleAccounts,
      ];
      const publicKey =
        typeof options.controllerKey === 'string' && options.controllerKey
          ? options.controllerKey
          : local
            ? controllerKeyOf({ root: commissioningRoot() }).publicKey
            : (await session({ stage: 'controller-key' })).publicKey;
      const port = Number(options.bootstrapHttpServerPort) || resolved.config.controller.bootstrapHttpServerPort;
      const bootUrl = `http://${address}:${port}/${nodeId}`;
      party = { ...party, bootUrl, publicKey };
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
      manifest = rootfsReleaseOf({
        spec,
        server: address,
        build: options.build === true,
        signingKey,
        authorityKey,
        scratch,
      });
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
      ...(install ? { storage: spec.storage } : { rootfs: manifest.releaseId }),
      cluster: facts ? { endpoint: facts.endpoint, versions: facts.versions } : spec.cluster.operation,
    });
    return manifest ? { ...result, manifest } : result;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
};

/**
 * Builds and signs a new release of the NFS root of a node, as the authority on the provisioning controller of the
 * node, and signs the plan that serves it. It changes no published release.
 * @param {string} nodeId
 * @param {object} options - The options of {@link createPlan}.
 * @returns {Promise<object>} The plan and the signed manifest.
 * @memberof UnderpostCommissioning
 */
const buildRootfs = async (nodeId, options = {}) => {
  const made = await createPlan(nodeId, { ...options, build: true });
  const { manifest } = made;
  logger.info('[commissioning] NFS root release built and signed: start the session, then power on the node', {
    node: manifest.nodeId,
    releaseId: manifest.releaseId,
    manifestDigest: rootfsManifestDigest(manifest),
    image: manifest.image,
    tree: manifest.tree,
    boot: manifest.boot,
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
    const session = (params) => controllerSession({ controller, scratch, ...params });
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

/**
 * Runs the controller stages of a plan on this host, its provisioning controller. It refuses a plan of another
 * controller before it reads MAAS. For an `iso-ram` plan it serves the boot files of an iPXE plan until the run ends;
 * for a `chroot-container` plan it checks and publishes the release of the plan. It removes the stale MAAS
 * discoveries of the machine of the plan, and waits for MAAS to observe it at its management address. A run continues
 * a stopped one from its record.
 * @param {{directory: string, discover?: Function, clear?: Function, serve?: Function, discoveryTimeoutMs?: number}}
 *   params - `discover`: the MAAS discovery of a MAC address of the plan at an address; `clear`: the removal of its
 *   discoveries.
 * @returns {Promise<object>} The record.
 * @memberof UnderpostCommissioning
 */
const runSession = async ({
  directory,
  discoveryTimeoutMs = 30 * 60 * 1000,
  discover = (machine) => Underpost.baremetal.discoverMachine({ ...machine, timeoutMs: discoveryTimeoutMs }),
  clear = (macAddresses) => Underpost.baremetal.clearDiscoveries({ macAddresses }),
  serve = startBootServer,
}) => {
  const { authorityKey } = verifiedAuthority();
  const root = commissioningRoot();
  const { plan, digest } = readCommissioningPlan({ directory, authorityKey });
  const self = readNodeIdentity();
  if (self.nodeName !== plan.controller.nodeId)
    throw refusal(
      `this host is ${self.nodeName || '(no node)'}, not ${plan.controller.nodeId}, the controller of the plan`,
    );
  assertNodeCapability({ node: self, capability: 'baremetal-provisioning', operation: 'a commissioning session' });
  const record = readCommissioningRecord(nodePath.join(directory, PLAN_FILES.record), { ...plan, digest });
  if (!CONTROLLER_STAGES[plan.workflowType].includes(nextStage(record))) return record;
  const observe = (macAddresses) => {
    clear(macAddresses);
    return discover({ macAddresses, address: plan.network.address });
  };
  const report = (done) => {
    const status = recoveryStatus(done);
    const enrollNext = status.next === AUTHORITY_STAGES[plan.workflowType][0];
    logger.info(`[commissioning] ${plan.nodeId} is ${done.state}: ${status.reason || status.action}`, {
      next: enrollNext ? `node bin baremetal --enroll ${directory}` : status.next,
    });
    return done;
  };
  if (plan.workflowType === 'chroot-container') {
    const { token } = commissioningPathsOf({ root, nodeId: plan.nodeId, planId: plan.planId });
    if (!fs.existsSync(token)) throw refusal(`${directory} has no session token beside it: sign a new plan`);
    const done = await runNfsRootControllerStages({
      directory,
      authorityKey,
      leaseRoot: root,
      host: {
        observe: (manifest) => Underpost.baremetal.observeNfsRoot(manifest),
        publish: (params) =>
          Underpost.baremetal.publishNfsRoot({ ...params, directory, token: fs.readFileSync(token, 'utf8').trim() }),
        connections: (address) => Underpost.baremetal.nfsConnections(address),
      },
      discover: (macAddresses) => {
        logger.info(`[commissioning] ${plan.nodeId}: the release is served: power on the node now`);
        return observe(macAddresses);
      },
      log: (stage) => logger.info(`[commissioning] ${plan.nodeId}: ${stage} passed`),
    });
    return report(done);
  }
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
      discover: observe,
      leaseRoot: root,
      log: (stage) => logger.info(`[commissioning] ${plan.nodeId}: ${stage} passed`),
      waiting: (reason) => logger.info(`[commissioning] ${plan.nodeId}: ${reason}`),
    });
    return report(done);
  } finally {
    await server?.close();
    if (httpRoot) removeScratch(httpRoot);
  }
};

/**
 * Starts the commissioning session of the newest plan of a node, or of `plan`, from the workstation of the
 * operator: on this host when it is the provisioning controller of the plan, else through the `commission` action of
 * that controller, whose output streams here. The record of the controller comes back into the plan directory.
 * @param {string} nodeId
 * @param {{plan?: string}} [options]
 * @returns {Promise<object>} The record.
 * @memberof UnderpostCommissioning
 */
const commission = async (nodeId, options = {}) => {
  const { authorityKey } = verifiedAuthority();
  const root = commissioningRoot();
  const directory = options.plan || receivedPlanOf({ root, nodeId, authorityKey });
  const { plan, digest } = readCommissioningPlan({ directory, authorityKey });
  if (plan.nodeId !== nodeId) throw refusal(`the plan is for ${plan.nodeId}, not ${nodeId}`);
  const controller = controllerNodeOf(plan.controller.nodeId);
  if (isThisNode(controller.nodeName)) return runSession({ directory });
  if (plan.workflowType === 'chroot-container')
    throw refusal(`${controller.nodeName} serves the NFS root of ${plan.nodeId}: run --commission there`);
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-session-'));
  try {
    const session = (params) => controllerSession({ controller, scratch, ...params });
    logger.info(`[commissioning] ${plan.nodeId}: the session runs on ${controller.nodeName}`, { planId: plan.planId });
    await session({ stage: 'start', nodeId: plan.nodeId, planId: plan.planId, stream: true });
    const record = await syncControllerRecord({ directory, plan, digest, scratch, session });
    const status = recoveryStatus(record);
    logger.info(`[commissioning] ${plan.nodeId} is ${record.state}: ${status.reason || status.action}`, {
      next: status.next === 'first-boot-verified' ? `node bin baremetal --enroll ${directory}` : status.next,
    });
    return record;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
};

/**
 * One `start` or `network` request of the `commission` executor action, on the provisioning controller.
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
      firmwareBoot: args.firmwareBoot === true,
    });
  }
  const directory = commissioningPathsOf({ root: commissioningRoot(), nodeId: args.nodeId, planId: args.planId }).plan;
  const record = await runSession({ directory });
  return { state: record.state, next: nextStage(record) };
};

/**
 * Takes the record of the MAAS controller node into a plan directory of the authority when the controller stages
 * continue the record held here.
 * @param {{directory: string, plan: object, digest: string, scratch: string, session: Function}} params - `session`:
 *   a {@link controllerSession} of the controller of the plan.
 * @returns {Promise<object>} The record.
 * @memberof UnderpostCommissioning
 */
const syncControllerRecord = async ({ directory, plan, digest, scratch, session }) => {
  const file = nodePath.join(directory, PLAN_FILES.record);
  const local = readCommissioningRecord(file, { ...plan, digest });
  if (!CONTROLLER_STAGES[plan.workflowType].includes(nextStage(local))) return local;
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
 * Puts a node in service: its document leaves commissioning, then its control plane gives a worker its role. A cluster
 * node that the event dispatcher cannot repair is refused: it would stop each sync of the control node. The role
 * is for display, so a refusal is a warning: the next `--enroll` asks again.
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
  const problems = spec.cluster.operation.startsWith('join-')
    ? Underpost.event.bindingProblems({ policy, nodeId })
    : [];
  if (problems.length)
    throw refusal(`${nodeId} is ready, but the fleet cannot take it in service: ${problems.join('; ')}`);
  write();
  const { operation, controlPlane: via, kubernetesNodeName: nodeName, fingerprint: clusterFingerprint } = spec.cluster;
  if (operation !== 'join-worker') return;
  try {
    await cluster.assignRole({ via, nodeName, clusterFingerprint });
    logger.info(`[commissioning] ${nodeId}: ${via} gave it the role worker`);
  } catch (error) {
    logger.warn(
      `[commissioning] ${nodeId} has no role yet: sync ${via}, then run --enroll again. The reason: ${error.message}`,
    );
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
    const { problems, machine } = await Underpost.baremetal.reconcileNode(nodeId, { apply: true });
    if (problems.length) throw new Error(problems.join('; '));
    logger.info(`[commissioning] ${nodeId}: MAAS holds it as ${machine.status} (${machine.systemId})`);
  } catch (error) {
    logger.warn(
      `[commissioning] ${nodeId}: its MAAS record is not converged. On the MAAS controller, run: node bin baremetal ` +
        `${nodeId} --maas-reconcile --apply. The reason: ${error.message}`,
    );
  }
};

/**
 * Enrolls the node of a plan directory, as the authority. It takes the record of the controller stages
 * from the MAAS controller node first. With `approveHubChange`, it writes the WireGuard key the node made to its peer
 * in `conf.wireguard.json`. Each run continues from the record and the live state of the node.
 * @param {string} directory - The plan directory.
 * @param {object} options - `masterKey`, `approveHubChange` and the source pins of {@link sourceSetOf}: `sources-synced` checks that the node holds that pair, the pair of
 *   the last fleet sync by default.
 * @returns {Promise<{record: object, waiting: string}>}
 * @memberof UnderpostCommissioning
 */
const enroll = async (directory, options = {}) => {
  const { context, authorityKey } = verifiedAuthority();
  requireAuthority(context);
  const { plan, digest } = readCommissioningPlan({ directory, authorityKey, now: new Date(0) });
  const { nodeId, spec } = plan;
  const peer = (readTopology()[spec.wireguard.hubHost]?.peers ?? []).find(({ id }) => id === spec.wireguard.peerId);
  const paths = commissioningPathsOf({ root: commissioningRoot(), nodeId, planId: plan.planId });
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-enroll-'));
  const cluster = clusterOperationsOf({ plan, scratch });
  try {
    const controller = controllerNodeOf(plan.controller.nodeId);
    if (!isThisNode(controller.nodeName))
      await syncControllerRecord({
        directory,
        plan,
        digest,
        scratch,
        session: (params) => controllerSession({ controller, scratch, ...params }),
      });
    const result = await runAuthorityStages({
      directory,
      authorityKey,
      signingKey: masterKeyOf(context.verified.paths, options),
      commissioningKey: paths.key,
      bootTokenFile: paths.token,
      pinHostKeys: (sshHostKeys) => writeNodeIdentity({ ...readNodeConfig(nodeId), sshHostKeys }),
      markInService: async () => {
        await putInService({ nodeId, spec, policy: context.verified.policy, cluster });
        await syncInventory(nodeId);
      },
      executorStatus: () => requestStatus({ connection: rootConnectionOf({ nodeId, scratch }) }),
      bundles: () => sourceBundles({ set: spec.sources }),
      peerWireguardKey: peer?.publicKey ?? '',
      registerPeer: options.approveHubChange
        ? (publicKey) =>
            Underpost.wireguard.peerAdd({
              peerAdd: spec.wireguard.peerId,
              hubHost: spec.wireguard.hubHost,
              publicKey,
              buildConf: true,
            })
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
        `again with: node bin baremetal --enroll ${directory}`,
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

/**
 * Prints the recovery status of the record of a plan directory: the last complete stage, whether a disk write began,
 * and what the operator does next.
 * @param {string} directory
 * @returns {object}
 * @memberof UnderpostCommissioning
 */
const status = (directory) => {
  const { authorityKey } = verifiedAuthority();
  // An expired plan still has a status: only its signature and digests are checked here.
  const { plan, digest, artifacts } = readCommissioningPlan({ directory, authorityKey, now: new Date(0) });
  const record = readCommissioningRecord(nodePath.join(directory, PLAN_FILES.record), { ...plan, digest });
  const answer = {
    planId: plan.planId,
    nodeId: plan.nodeId,
    workflowType: plan.workflowType,
    planDigest: digest,
    artifacts: plan.artifacts,
    artifactsPresent: Object.keys(artifacts).filter((name) => artifacts[name]),
    ...(plan.workflowType === 'iso-ram' ? { storage: plan.spec.storage } : { rootfs: plan.rootfs }),
    ...recoveryStatus(record),
  };
  console.log(JSON.stringify(answer, null, 2));
  return answer;
};

export {
  consoleAccountOf,
  buildBoot,
  buildMedium,
  buildRootfs,
  clusterOperationsOf,
  clusterPreflight,
  commission,
  controllerAction,
  controllerNodeOf,
  controllerSession,
  createPlan,
  enroll,
  grantProblems,
  newPasswordHash,
  resolvedNodeOf,
  partyProblems,
  printControllerKey,
  putInService,
  rootConnectionOf,
  runSession,
  sameCatalog,
  sourceSetOf,
  sendPlan,
  status,
  syncInventory,
  syncControllerRecord,
  unenroll,
};
