/**
 * `underpost auth`: the one command surface of authentication and authorization. One signed policy
 * (`engine-private/deploy/conf.identity.json`) holds the root-workstation authority and the account bindings of every
 * other actor: `(nodeId, unixUsername, one ssh-login key) → grants (role + scope) → operations`. `authorizeProcess`
 * decides every CLI invocation before its action runs and enters its context, which the protected use cases of the
 * public API require. `reconcile` writes the bindings of this node into OpenSSH and sudoers and installs the executor
 * that every service key is forced to; `wireguard --sync` reaches each node only through that executor. A WireGuard
 * peer is a machine, never a principal; Kubernetes, GitHub and MAAS keep their own authorization.
 * @module packages/underpost-cli/src/cli/auth.js
 * @namespace UnderpostAuth
 */

import crypto from 'node:crypto';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { commandLineOperation, loadProductCatalogs } from '@underpostnet/runtime/catalog';
import { UNDERPOST_EDGE, nodeCapabilitiesOf } from '@underpostnet/runtime/edge';
import { runCommandSync } from '../server/runtime/process.js';
import { readDescriptor, workloadOf } from '../server/release/deployment-descriptor.js';
import { readGroup } from '../server/release/release-group.js';
import { findReleaseDirectory } from '../server/release/private-release.js';
import { EXECUTOR_SEARCH_PATH, authPaths, hostEvidence, systemOwner } from '../server/auth/auth-paths.js';
import { HOST_VOLUME_ROOT } from '../server/runtime/environment.js';
import { hostedMachinesOf } from '../server/hypervisor/topology.js';
import { selectDeployIds } from '../server/network/router.js';
import { trackedFiles } from '../server/git/git.js';
import { enterAuthorization } from '../server/auth/use-case-guard.js';
import {
  CLASSES,
  OPERATIONS,
  ROLES,
  SCOPE_DIMENSIONS,
  catalogDigest,
  operationCatalog,
  operationsOf,
  operationsOfRole,
} from '../server/auth/operation-registry.js';
import {
  AUTH_PROTOCOL,
  CREDENTIAL_PURPOSES,
  POLICY_SCHEMA,
  PRINCIPAL_ID,
  PRIVILEGES,
  activeCredentialOf,
  authorityFingerprint,
  bindingOf,
  bindingsOf,
  credentialById,
  credentialsOf,
  hostAccountsOf,
  isActive,
  machineDigestOf,
  POLICY_FRESHNESS,
  policyDigest,
  policyProblems,
  principalById,
  principalTypeOf,
  rolesOf,
  signatureKeyOf,
  sshPublicKeyOf,
} from '../server/auth/policy.js';
import { authorityReasons, decide, hostFreshness, resolveActor, signerDecision } from '../server/auth/authorization.js';
import {
  accessPlan,
  accessReportOf,
  authorizedKeysScript,
  rootLoginScript,
  rootPolicyReportOf,
} from '../server/auth/ssh-access.js';
import { accessFactsOf, accountRowsOf } from '../server/auth/access-audit.js';
import { hostAccountsReportOf, hostAccountsScript, loginsOf, setPasswords } from '../server/auth/host-accounts.js';
import { listPrinter } from '../server/runtime/list-output.js';
import { pinnedClusterOf, workloadIdOf } from '../server/auth/workload-identity.js';
import {
  CONFIRMATION_ENV,
  confirmationReasons,
  confirmationRequestOf,
  consumeConfirmation,
  invocationDigestOf,
  signConfirmation,
} from '../server/auth/confirmation.js';
import { shellArgumentFactory } from '@underpostnet/runtime/process';
import {
  appendDecision,
  applyPolicyState,
  currentProfile,
  installTrustAnchor,
  keyFileFingerprint,
  linkLocalCredential,
  linkedCredentials,
  listProfiles,
  localSigningKey,
  policyStateReason,
  proveKey,
  publicKeyText,
  readAuthPolicy,
  readDelegation,
  readLocalCredentials,
  readMachineId,
  readMasterLink,
  readPolicyFile,
  readSession,
  readTrustAnchor,
  removeSession,
  removeTrustAnchor,
  selectProfile,
  writeMasterLink,
  writeSession,
  writeSignedPolicy,
  writeSystemFile,
} from '../server/auth/auth-store.js';
import { readNodeConfigs, readNodeIdentity, readTopology, servingNodeOf, topologyFactory } from './wireguard.js';
import Underpost from '../index.js';

const logger = loggerFactory(import.meta);

const refusal = (message) => Object.assign(new Error(`[auth] ${message}`), { expected: true });

const parseList = (value) =>
  `${value ?? ''}`
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

const print = (value) => {
  console.log(JSON.stringify(value, null, 2));
  return value;
};

/** The session lifetime of `auth login`, and of the automatic login of a service principal. */
const SESSION_TTL = Object.freeze({ human: '8h', service: '1h' });

/** `30m`, `8h` or `2d` in milliseconds. */
const durationOf = (value) => {
  const match = /^(\d+)([mhd])$/.exec(`${value}`);
  if (!match) throw refusal(`duration ${value} is not <number>m, h or d`);
  return Number(match[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2]];
};

/**
 * The nodes of the fleet: each node document with its role, lifecycle, capabilities, WireGuard peer, sshd port, pinned
 * SSH host keys and management address (the public address of a hub, the management host of a peer).
 * @returns {Array<{nodeName: string, role: string, lifecycle: string, capabilities: string[], peerId: string,
 *   sshPort: number, hostKeys: string[], host: string}>}
 * @memberof UnderpostAuth
 */
const fleetNodes = () => {
  let topology = {};
  try {
    topology = topologyFactory(readTopology());
  } catch {
    topology = {};
  }
  return readNodeConfigs().map((node) => ({
    nodeName: node.nodeName,
    role: node.role,
    lifecycle: node.lifecycle || '',
    capabilities: nodeCapabilitiesOf(node),
    peerId: node.peerId || '',
    sshPort: node.sshPort || UNDERPOST_EDGE.sshPort,
    hostKeys: node.sshHostKeys,
    host:
      node.role === 'hub'
        ? node.hubHost
        : (topology[node.hubHost]?.peers.find((peer) => peer.id === node.peerId)?.managementHost ?? ''),
  }));
};

/**
 * The identity of this process: its effective Unix account, the node document of this machine, its machine id,
 * whether it runs in a container and the workload its pod declares.
 * @param {object} paths
 * @returns {import('../server/auth/authorization.js').ProcessIdentity}
 * @memberof UnderpostAuth
 */
const processIdentity = (paths) => {
  const { nodeName = '', role = '', capabilities = [] } = readNodeIdentity();
  const host = hostEvidence();
  const container = host.container.length > 0;
  return {
    uid: process.getuid(),
    unixUsername: os.userInfo().username,
    nodeId: nodeName,
    nodeRole: role,
    nodeCapabilities: capabilities,
    machineId: readMachineId(paths),
    container,
    workload: container ? host.workload : { token: '', podUid: '' },
  };
};

/**
 * Writes a signed session for the binding of this account: the key proves possession by signing it.
 * @param {{verified: object, identity: object, binding: object, profile: string, key: string, ttl: string,
 *   run?: Function}} params
 * @returns {object} The session.
 * @memberof UnderpostAuth
 */
const openSession = ({ verified, identity, binding, profile, key, ttl, run }) => {
  const credential = credentialById(verified.policy, binding.credentialId);
  const now = new Date();
  const session = {
    protocol: AUTH_PROTOCOL,
    sessionId: crypto.randomUUID(),
    profile,
    principalId: binding.principalId,
    nodeId: identity.nodeId,
    uid: identity.uid,
    unixUsername: identity.unixUsername,
    credentialId: credential.id,
    fingerprint: credential.fingerprint,
    policy: { revision: verified.policy.revision, digest: verified.digest },
    catalog: catalogDigest(),
    issuedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + durationOf(ttl)).toISOString(),
  };
  writeSession({ paths: verified.paths, session, key, run });
  return session;
};

/** The delegation the executor gave this root process for the request it runs, or null. */
const delegationOf = (paths, identity) => {
  const requestId = `${process.env.UNDERPOST_AUTH_REQUEST ?? ''}`.trim();
  if (!requestId || identity.uid !== 0) return null;
  const delegation = readDelegation({ paths, requestId });
  if (!delegation) throw refusal(`request ${requestId} has no delegation on this host`);
  return delegation;
};

/**
 * What one command knows about authorization: the verified policy, the process identity and the actor. A root process
 * that the executor starts for a verified request acts as the binding of that request. A service principal whose
 * login key is linked on this host logs in by itself when its session is absent or stale.
 * @param {{paths?: object, run?: Function}} [params]
 * @returns {{verified: object, identity: object, actor: object, profile: string, session: object|null}}
 * @memberof UnderpostAuth
 */
const authContext = ({ paths = authPaths(), run } = {}) => {
  const verified = readAuthPolicy({ paths, run });
  const identity = processIdentity(paths);
  const delegation = delegationOf(paths, identity);
  if (delegation)
    return { verified, identity, actor: resolveActor({ verified, identity, delegation }), profile: '', session: null };
  const profile = currentProfile(paths);
  const binding =
    verified.state === 'verified'
      ? bindingOf(verified.policy, { nodeId: identity.nodeId, unixUsername: identity.unixUsername })
      : null;
  const credential = binding ? credentialById(verified.policy, binding.credentialId) : null;
  const sessionOf = (name) => {
    try {
      return { session: readSession({ paths, profile: name, publicKey: credential.publicKey, run }), error: '' };
    } catch (error) {
      return { session: null, error: `${error.message}: run auth login ${name}` };
    }
  };
  let { session, error } = credential ? sessionOf(profile) : { session: null, error: 'no session' };
  let actor = resolveActor({ verified, identity, session, sessionError: error });
  const link = readLocalCredentials(paths)[binding?.credentialId];
  if (actor.kind === 'unknown' && binding && principalTypeOf(binding.principalId) === 'service' && link) {
    try {
      session = openSession({
        verified,
        identity,
        binding,
        profile: 'service',
        key: link.path,
        ttl: SESSION_TTL.service,
        run,
      });
      actor = resolveActor({ verified, identity, session });
    } catch (loginError) {
      actor = { ...actor, reasons: [...actor.reasons, `automatic service login failed: ${loginError.message}`] };
    }
  }
  return { verified, identity, actor, profile: session?.profile ?? profile, session };
};

/** The deploy id a private release belongs to, read from its plan. */
const releaseDeployId = (releaseId) => {
  if (!releaseId) return '';
  return fs.readJsonSync(nodePath.join(findReleaseDirectory(releaseId), 'plan.json')).deployId;
};

/** The workload a `deployment` subject names: a deploy id, a deployment id or a release group id. */
const deploymentDeployId = (operation, subject) => {
  if (!subject || operation === 'check-pod') return '';
  if (/^dep-/.test(subject)) return workloadOf(readDescriptor(subject));
  if (/^grp-/.test(subject)) return readGroup(subject).deployId;
  return subject;
};

/** The cron deployment of this checkout: `engine-private/deploy/dd.cron`. */
const cronDeployId = () => {
  const path = 'engine-private/deploy/dd.cron';
  return fs.existsSync(path) ? fs.readFileSync(path, 'utf8').trim() : '';
};

/** The workload, environment and instance family a deployment id names, read from its descriptor. */
const deploymentTarget = (deploymentId) => {
  const descriptor = readDescriptor(deploymentId);
  const { env, component } = descriptor;
  return {
    deployId: workloadOf(descriptor),
    env,
    instanceIds: component?.kind === 'instance' ? [component.family] : [],
  };
};

/** The repository a push of a checkout writes: the push URL of the remote it names, else of the remote it tracks. */
const pushRepository = (path, remote = '') => {
  const git = (args) =>
    `${runCommandSync('git', ['-C', path, ...args], { disableLog: true, silentOnError: true }).stdout ?? ''}`.trim();
  const tracked = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']).split('/')[0];
  return git(['remote', 'get-url', '--push', remote || tracked || 'origin']);
};

/** The branch a push of a checkout writes by default: its current branch. */
const pushBranch = (path) =>
  `${runCommandSync('git', ['-C', path, 'rev-parse', '--abbrev-ref', 'HEAD'], { disableLog: true, silentOnError: true }).stdout ?? ''}`
    .trim()
    .replace(/^HEAD$/, '');

/** The read-only resolvers of a target the arguments name only by reference or by a configured default. */
const RESOLVERS = Object.freeze({
  releaseDeployId,
  deploymentDeployId,
  deploymentTarget,
  cronDeployId,
  pushRepository,
  pushBranch,
  selectDeployIds: (selection) => selectDeployIds(selection),
  selectNodes: (options) => Underpost.namespace.selectNodes(options),
  hostedMachines: (nodeId) => hostedMachinesOf(nodeId),
});

/**
 * Records one decision in the journal of this account and the system log. IDs, fingerprints and reasons only.
 * @param {{context: object, decision: object, scope: object, path: string, executionId: string}} params
 * @memberof UnderpostAuth
 */
const recordDecision = ({ context, decision, scope, path, executionId }) => {
  const { verified, identity, actor } = context;
  const credential = actor.binding ? credentialById(verified.policy, actor.binding.credentialId) : null;
  appendDecision(verified.paths, {
    at: new Date().toISOString(),
    executionId,
    route: path,
    operation: decision.operation,
    class: decision.class,
    decision: decision.decision,
    reasons: decision.reasons,
    actor: { kind: actor.kind, principal: actor.principalId },
    ...(credential ? { credential: { id: credential.id, fingerprint: credential.fingerprint } } : {}),
    executor: {
      uid: identity.uid,
      account: identity.unixUsername,
      node: identity.nodeId,
      role: identity.nodeRole,
      capabilities: identity.nodeCapabilities ?? [],
    },
    scope,
    policy: verified.policy ? { revision: verified.policy.revision, digest: verified.digest } : null,
    catalog: catalogDigest(),
    ...(context.session ? { session: context.session.sessionId } : {}),
    ...(actor.delegation ? { request: actor.delegation.requestId } : {}),
  });
};

/** The allowed invocations of this process whose outcome the exit records. */
const pendingOutcomes = new Map();

process.on('exit', (code) => {
  for (const [executionId, paths] of pendingOutcomes)
    if (fs.existsSync(nodePath.dirname(paths.decisions)))
      appendDecision(paths, {
        at: new Date().toISOString(),
        executionId,
        outcome: code === 0 ? 'completed' : 'failed',
        exitCode: code,
      });
  pendingOutcomes.clear();
});

/**
 * Decides one CLI invocation before its action runs: each operation the selected action is, for the actor of this
 * process. A local-development invocation reads nothing. A denial prints one JSON record on stderr and throws: no
 * subprocess, cluster request or file change happens. The exit of an allowed invocation records its outcome.
 * @param {{path: string, args: Array<*>, options: object, paths?: object, run?: Function,
 *   entries?: Array<{operation: string, scope: object}>}} invocation - `entries` are the operations of a command the
 *   catalog of a product resolved.
 * @returns {{decisions: object[], actor: object|null, executionId?: string}}
 * @memberof UnderpostAuth
 */
const guardInvocation = ({ path, args = [], options = {}, paths, run, entries: resolved }) => {
  const draft = resolved ?? operationsOf({ path, args, options });
  if (draft.every(({ operation, unclassified }) => !unclassified && OPERATIONS[operation].class === CLASSES.LOCAL))
    return { decisions: draft.map((entry) => ({ ...entry, decision: 'allow', class: CLASSES.LOCAL })), actor: null };
  const context = authContext({ paths, run });
  const { nodeRole, nodeCapabilities, uid, container } = context.identity;
  const executor = { nodeRole, capabilities: nodeCapabilities, uid, container };
  const freshness = hostFreshness(context.verified);
  const executionId = crypto.randomUUID();
  const entries = resolved ?? operationsOf({ path, args, options, node: context.identity.nodeId, resolve: RESOLVERS });
  const decideAll = (confirmed) =>
    entries.map(({ operation, scope, unclassified }) => ({
      ...decide({ operation, scope, unclassified, actor: context.actor, executor, freshness, confirmed }),
      scope,
    }));
  let decisions = decideAll([]);
  const needed = decisions.filter(({ confirmation }) => confirmation);
  if (needed.length) {
    const { confirmed, reasons } = confirmInvocation({ context, invocation: { path, args, options }, needed, run });
    decisions = decideAll(confirmed).map((decision) =>
      decision.confirmation ? { ...decision, reasons: [...decision.reasons, ...reasons] } : decision,
    );
  }
  for (const decision of decisions)
    if (decision.class !== CLASSES.LOCAL)
      recordDecision({ context, decision, scope: decision.scope, path, executionId });
  const denied = decisions.filter(({ decision }) => decision === 'deny');
  if (denied.length) {
    console.error(
      JSON.stringify({
        authorization: 'denied',
        route: path,
        actor: {
          kind: context.actor.kind,
          principal: context.actor.principalId,
          account: context.identity.unixUsername,
          node: context.identity.nodeId || null,
        },
        denied: denied.map(({ operation, reasons, scope }) => ({ operation, reasons, scope })),
        policy: context.verified.state,
      }),
    );
    throw refusal(
      `${path} is not authorized: ${denied.map(({ operation, reasons }) => `${operation}: ${reasons.join('; ')}`).join(' | ')}`,
    );
  }
  pendingOutcomes.set(executionId, context.verified.paths);
  return { decisions, actor: context.actor, executionId };
};

/**
 * The operations a signed confirmation confirms for one invocation, recorded as used; else the request the authority
 * signs with `auth confirm`, written to the state of this account. `UNDERPOST_CONFIRMATION` names the signed file.
 * @param {{context: object, invocation: {path: string, args: Array<*>, options: object}, needed: object[],
 *   run?: Function}} params
 * @returns {{confirmed: string[], reasons: string[]}}
 * @memberof UnderpostAuth
 */
const confirmInvocation = ({ context, invocation, needed, run }) => {
  const { verified, identity, actor } = context;
  const expected = {
    principalId: actor.principalId,
    nodeId: identity.nodeId,
    invocation: invocationDigestOf(invocation),
    policy: { revision: verified.policy?.revision, digest: verified.digest },
    catalog: catalogDigest(),
    operations: needed.map(({ operation, scope }) => ({ operation, scope })),
  };
  const file = process.env[CONFIRMATION_ENV];
  if (file) {
    // Only root writes the journal of used confirmations: an account sends a confirmed request to its executor.
    if (process.getuid() !== 0)
      return {
        confirmed: [],
        reasons: ['a confirmation runs as root: send the request through the executor of the node'],
      };
    const confirmation = fs.readJsonSync(file, { throws: false });
    const reasons = confirmationReasons({ confirmation, expected, trustAnchor: readTrustAnchor(verified.paths), run });
    if (reasons.length) return { confirmed: [], reasons };
    try {
      consumeConfirmation({ directory: verified.paths.requests, nonce: confirmation.document.nonce });
    } catch (error) {
      return { confirmed: [], reasons: [error.message] };
    }
    return { confirmed: needed.map(({ operation }) => operation), reasons: [] };
  }
  const requestFile = writeConfirmationRequest({
    paths: verified.paths,
    request: confirmationRequestOf({ ...expected, invocation }),
  });
  return { confirmed: [], reasons: [confirmationRequestReason(requestFile)] };
};

/** Writes a confirmation request to the state of this account, where `auth confirm` reads it. */
const writeConfirmationRequest = ({ paths, request }) => {
  const file = nodePath.join(
    nodePath.dirname(paths.decisions),
    'confirmations',
    `${request.invocation.digest.slice(0, 16)}.request.json`,
  );
  fs.outputJsonSync(file, request, { spaces: 2, mode: 0o600 });
  return file;
};

/** The two commands that confirm a request, with its path. */
const confirmationRequestReason = (file) =>
  `the request is ${file}: as root on the workstation, sign it with node bin auth confirm ${file}, then run this ` +
  `command again with ${CONFIRMATION_ENV}=${file}.confirmation in front of it`;

/**
 * The confirmation a `cli` request to a node carries. An invocation no destructive operation selects carries none. Else
 * it carries the signed file `UNDERPOST_CONFIRMATION` names when that file confirms this invocation on this node; with
 * no such file, the request for one is written here, for the verified policy of this host, and nothing is sent.
 * @param {{invocation: {path: string, args: Array<*>, options: object}, node: string, principalId: string,
 *   paths?: object}} params
 * @returns {{confirmation?: object, reason?: string}}
 * @memberof UnderpostAuth
 */
const nodeConfirmation = ({ invocation, node, principalId, paths = authPaths() }) => {
  const needed = invocationOperations({ ...invocation, node }).filter(
    ({ operation }) => OPERATIONS[operation]?.confirmation,
  );
  if (!needed.length) return {};
  const file = process.env[CONFIRMATION_ENV];
  const confirmation = file ? fs.readJsonSync(file, { throws: false }) : null;
  const signed = Boolean(confirmation?.document) && typeof confirmation.signature === 'string';
  if (
    signed &&
    confirmation.document.nodeId === node &&
    confirmation.document.invocation?.digest === invocationDigestOf(invocation)
  )
    return { confirmation };
  const verified = readAuthPolicy({ paths });
  if (verified.state !== 'verified') throw refusal(policyStateReason(verified));
  const request = confirmationRequestOf({
    principalId,
    nodeId: node,
    invocation,
    operations: needed.map(({ operation, scope }) => ({ operation, scope })),
    policy: { revision: verified.policy.revision, digest: verified.digest },
    catalog: catalogDigest(),
  });
  const reason = confirmationRequestReason(writeConfirmationRequest({ paths, request }));
  if (!file) return { reason };
  const named = signed ? 'confirms another command line or node' : 'auth confirm did not sign';
  return { reason: `${CONFIRMATION_ENV} names ${file}, which ${named}: ${reason}` };
};

/**
 * Decides one command line of a product CLI before it runs: the `commands` of the product catalog that names the CLI
 * give its operation, and the guard decides it for the target deployment. A command the catalog does not name runs for
 * no actor. The product CLI records its own outcome: the decision is recorded here.
 * @param {string} cli - The command of the product, a key of `packageBin`.
 * @param {string[]} argv - The command line after the CLI name.
 * @param {{deployId?: string, env?: string, root?: string, paths?: object, run?: Function}} [options] - The target:
 *   the deployment and the environment the command acts on.
 * @returns {Promise<{path: string, operation: string, decisions: object[]}>}
 * @memberof UnderpostAuth
 */
const guardProduct = async (cli, argv = [], { deployId, env, root = process.cwd(), paths, run } = {}) => {
  const catalog = (await loadProductCatalogs(root)).find(({ packageBin }) => Object.hasOwn(packageBin ?? {}, cli));
  if (!catalog) throw refusal(`no product catalog names the command ${cli}`);
  const { command, operation } = commandLineOperation(catalog.capabilities?.commands ?? {}, argv);
  const path = [cli, ...command].join(' ');
  if (!operation) throw refusal(`${cli} ${argv.join(' ')} names no command of the ${cli} catalog: no actor runs it`);
  const { decisions, executionId } = guardInvocation({
    path,
    args: argv,
    options: {},
    paths,
    run,
    entries: [
      {
        operation,
        scope: { ...(deployId ? { deployIds: [deployId] } : {}), ...(env ? { environments: [env] } : {}) },
      },
    ],
  });
  pendingOutcomes.delete(executionId);
  return { path, operation, decisions };
};

/**
 * Decides one invocation (`guardInvocation`) and enters its context for this process: the protected use cases of the
 * public API run only after it. The CLI calls it before each action; a program that imports the API calls it through
 * `Underpost.auth.authorizeProcess` before it calls a protected use case.
 * @param {{path: string, args?: Array<*>, options?: object}} invocation - A command path of the catalog, with the
 *   arguments and options the CLI would parse.
 * @returns {{decisions: object[], actor: object|null, executionId?: string}}
 * @memberof UnderpostAuth
 */
const authorizeProcess = (invocation) => {
  const result = guardInvocation(invocation);
  enterAuthorization({ path: invocation.path, ...result });
  return result;
};

/**
 * The operations of one invocation on a node, each with its target scope, resolved as the CLI of that node resolves
 * them.
 * @param {{path: string, args?: Array<*>, options?: object, node: string}} invocation
 * @returns {Array<{operation: string, scope: object, unclassified?: string}>}
 * @memberof UnderpostAuth
 */
const invocationOperations = ({ path, args = [], options = {}, node }) =>
  operationsOf({ path, args, options, node, resolve: RESOLVERS });

/**
 * The SSH connection this host uses to reach a node: the binding on that node whose login key this user linked here.
 * The binding of the actor's own principal wins; several others are ambiguous. A node that pins no SSH host key is
 * refused: every connection checks the host key strictly.
 * @param {{node: string, user?: string, context?: object}} params
 * @returns {{node: string, user: string, host: string, port: number, keyPath: string, principalId: string,
 *   credentialId: string}|null}
 * @memberof UnderpostAuth
 */
const nodeConnection = ({ node, user = '', context = authContext() }) => {
  const { verified, actor } = context;
  const target = fleetNodes().find((entry) => entry.nodeName === node);
  if (!target?.host || verified.state !== 'verified') return null;
  if (!target.hostKeys.length)
    throw refusal(
      `node ${node} pins no SSH host key: run node bin wireguard --node-config on ${node} and push engine-private`,
    );
  const linked = linkedCredentials({ paths: verified.paths, policy: verified.policy, purpose: 'ssh-login' });
  const candidates = bindingsOf(verified.policy)
    .filter(
      (binding) => binding.nodeId === node && binding.status !== 'revoked' && (!user || binding.unixUsername === user),
    )
    .flatMap((binding) =>
      linked.filter(({ credential }) => credential.id === binding.credentialId).map((link) => ({ binding, ...link })),
    );
  const own = candidates.filter(({ binding }) => binding.principalId === actor.principalId);
  const chosen = own.length ? own : candidates;
  if (chosen.length !== 1) {
    if (chosen.length > 1)
      logger.warn(`[auth] linked keys of several bindings reach ${node}: give the account`, {
        accounts: chosen.map(({ binding }) => `${binding.unixUsername} (${binding.principalId})`),
      });
    return null;
  }
  const [{ binding, credential, path }] = chosen;
  return {
    node,
    user: binding.unixUsername,
    host: target.host,
    port: target.sshPort,
    keyPath: path,
    principalId: binding.principalId,
    credentialId: credential.id,
  };
};

/**
 * The SSH connection to the node at a management address, for `Underpost.ssh.resolveConnection`, or null.
 * @param {{host: string, user?: string}} params
 * @returns {object|null}
 * @memberof UnderpostAuth
 */
const connectionFor = ({ host, user = '' }) => {
  const node = servingNodeOf(fleetNodes().filter((entry) => entry.host === host));
  return node ? nodeConnection({ node: node.nodeName, user }) : null;
};

/**
 * The `known_hosts` of every pinned fleet node, written from the node documents for this account, then the
 * `~/.ssh/known_hosts` of the account, which holds a host verified out of band.
 * @returns {string} The value of `UserKnownHostsFile`.
 * @memberof UnderpostAuth
 */
const knownHostsFiles = () => {
  const paths = authPaths();
  const lines = fleetNodes()
    .filter(({ host }) => host)
    .flatMap(({ host, sshPort, hostKeys }) =>
      hostKeys.map((key) => `${sshPort === 22 ? host : `[${host}]:${sshPort}`} ${key}\n`),
    );
  fs.mkdirSync(nodePath.dirname(paths.knownHosts), { recursive: true, mode: 0o700 });
  fs.writeFileSync(paths.knownHosts, lines.join(''), { mode: 0o600 });
  return `${paths.knownHosts} ${nodePath.join(os.userInfo().homedir, '.ssh', 'known_hosts')}`;
};

/**
 * The `ssh` options that check the host key strictly: an unknown or changed host key fails the connection.
 * @returns {string[]}
 * @memberof UnderpostAuth
 */
const hostKeyOptions = () => ['-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${knownHostsFiles()}`];

/** The id of a new credential: the principal or authority name, the purpose and a short digest of the key. */
const credentialIdOf = (name, tag, fingerprint) =>
  `${name}-${tag}-${crypto.createHash('sha256').update(fingerprint).digest('hex').slice(0, 8)}`;

/** The key options of `users add`, by purpose, with the short name of their credential ids. */
const KEY_OPTIONS = Object.freeze({
  sshKey: { purpose: 'ssh-login', tag: 'login' },
  approvalKey: { purpose: 'release-approval', tag: 'approval' },
  manifestKey: { purpose: 'release-manifest-signing', tag: 'manifest' },
});

/**
 * The scope the `--scope <dimension>=<value>[,<value>]` options name, by dimension; a dimension they do not name is
 * absent.
 * @param {{scope?: string|string[]}} options
 * @returns {Object<string, string[]>}
 * @memberof UnderpostAuth
 */
/** The fields of a public JWK: a private field never enters the policy. */
const scopeOfOptions = (options) => {
  const scope = {};
  for (const entry of [options.scope ?? []].flat()) {
    const [, dimension, values] = /^([A-Za-z]+)=(.+)$/.exec(`${entry}`) ?? [];
    if (!SCOPE_DIMENSIONS.includes(dimension))
      throw refusal(`--scope ${entry} is not <dimension>=<values>; the dimensions are ${SCOPE_DIMENSIONS.join(', ')}`);
    scope[dimension] = [...new Set([...(scope[dimension] ?? []), ...parseList(values)])].sort();
  }
  return scope;
};

/** Adds the values of a scope to one grant of an account, or the grant itself. Returns what it added. */
const addGrant = (account, role, scope) => {
  if (!ROLES[role]) throw refusal(`role ${role} is unknown: use ${Object.keys(ROLES).join(', ')}`);
  if (!Object.keys(scope).length) throw refusal(`--grant ${role} needs --scope <dimension>=<values>`);
  const grant = account.grants.find((entry) => entry.role === role);
  if (!grant) {
    account.grants = [...account.grants, { role, scope }].sort((a, b) => a.role.localeCompare(b.role));
    return { role, scope };
  }
  const added = {};
  for (const [dimension, values] of Object.entries(scope)) {
    const fresh = values.filter((value) => !(grant.scope[dimension] ?? []).includes(value));
    if (fresh.length) grant.scope[dimension] = [...(grant.scope[dimension] ?? []), ...fresh].sort();
    if (fresh.length) added[dimension] = fresh;
  }
  return { role, scope: added };
};

/**
 * Removes the values of a scope from the grants a filter names, and from each workload when it names none. A grant
 * whose dimension keeps no value leaves its binding: a missing dimension never widens a grant.
 * @param {object} policy
 * @param {Object<string, string[]>} scope
 * @param {{id?: string, node?: string, user?: string, grant?: string}} filter
 * @returns {string[]} Each grant and workload that changed.
 */
const removeScope = (policy, scope, { id, node, user, grant }) => {
  const dimensions = Object.entries(scope);
  const holds = (held) => dimensions.some(([key, values]) => held[key]?.some((value) => values.includes(value)));
  const narrow = (held) => {
    for (const [key, values] of dimensions)
      if (held[key]) held[key] = held[key].filter((value) => !values.includes(value));
    return dimensions.every(([key]) => !held[key] || held[key].length);
  };
  const changed = [];
  for (const principal of policy.principals.filter((entry) => !id || entry.id === id))
    for (const account of principal.accounts ?? []) {
      if ((node && account.nodeId !== node) || (user && account.unixUsername !== user)) continue;
      account.grants = account.grants.filter((held) => {
        if ((grant && held.role !== grant) || !holds(held.scope)) return true;
        const kept = narrow(held.scope);
        changed.push(`${account.unixUsername}@${account.nodeId} ${held.role}${kept ? '' : ' (grant removed)'}`);
        return kept;
      });
    }
  if (id || node || user || grant) return changed;
  for (const workload of (policy.workloads ?? []).filter((entry) => holds(entry.scope))) {
    if (!narrow(workload.scope)) throw refusal(`${workload.id} keeps no scope: revoke it with auth workloads revoke`);
    changed.push(workload.id);
  }
  return changed;
};

/** Adds a credential of a key option to a principal, or finds the one it already holds. Returns its id. */
const credentialOfKey = (policy, principal, option, path) => {
  const { purpose, tag } = KEY_OPTIONS[option];
  const { key, fingerprint } = sshPublicKeyOf(publicKeyText(path));
  const held = credentialsOf(policy).find((credential) => credential.fingerprint === fingerprint);
  if (held && (held.principalId !== principal.id || held.purpose !== purpose))
    throw refusal(`key ${fingerprint} is credential ${held.id} of ${held.principalId} already`);
  if (held) {
    if (held.status !== 'active') throw refusal(`key ${fingerprint} is ${held.status}: a revoked key never returns`);
    return { id: held.id, added: false };
  }
  const id = credentialIdOf(principal.id.split(':')[1], tag, fingerprint);
  principal.credentials.push({ id, purpose, publicKey: key, status: 'active', createdAt: new Date().toISOString() });
  return { id, added: true };
};

/** The one active login key of a principal, for a binding that names no key. */
const loginKeyOf = (principal) => {
  const held = principal.credentials.filter(({ purpose, status }) => purpose === 'ssh-login' && status === 'active');
  if (held.length !== 1)
    throw refusal(`${principal.id} holds ${held.length} active login keys: name one with --ssh-key <key>.pub`);
  return { id: held[0].id, added: false };
};

/** The account binding a `--node`/`--user` pair names on a principal. */
const accountOf = (principal, options) => {
  if (!options.node || !options.user)
    throw refusal('give the account binding with --node <node-id> --user <unix-user>');
  return (principal.accounts ?? []).find(
    (account) => account.nodeId === options.node && account.unixUsername === options.user,
  );
};

/** Revokes a credential in place. */
const revokeCredential = (credential, reason) =>
  Object.assign(credential, { status: 'revoked', revokedAt: new Date().toISOString(), reason });

/**
 * Refuses a policy change unless this process is the root-workstation authority.
 * @param {object} context
 * @memberof UnderpostAuth
 */
const requireAuthority = (context) => {
  const reasons = authorityReasons(context.verified, context.identity);
  if (reasons.length) throw refusal(`only the root-workstation authority changes the policy: ${reasons.join('; ')}`);
};

/** The master key that signs the policy: `--master-key`, else the link `auth bootstrap` wrote. */
const masterKeyOf = (paths, options) => {
  const keyPath = options.masterKey || readMasterLink(paths)?.keyPath;
  if (!keyPath) throw refusal('no master key is linked on this host: give --master-key <file>');
  return keyPath;
};

/** The columns of `auth accounts list`. */
const ACCOUNT_COLUMNS = Object.freeze({
  node: 'NODE',
  user: 'USER',
  kind: 'KIND',
  principal: 'PRINCIPAL',
  sudo: 'SUDO',
  password: 'PASSWORD',
  state: 'STATE',
});

/**
 * Applies one change to the verified policy as the authority: raises the revision, validates, signs a staged copy with
 * the master key, verifies it, replaces the policy file and records it as applied. A change that leaves the policy as
 * it is signs no revision: `changed` is null. A dry run writes nothing.
 * @param {object} options - `dryRun`, `masterKey`.
 * @param {(policy: object) => object} change - Changes the policy in place and returns what changed.
 * @param {{signingKey?: string, context?: object}} [params] - `signingKey`: the key that signs instead of the master
 *   key (an authority commit).
 * @returns {{policy: object, changed: object|null}}
 * @memberof UnderpostAuth
 */
const editPolicy = (options, change, { signingKey, context = authContext() } = {}) => {
  requireAuthority(context);
  const { verified } = context;
  const next = structuredClone(verified.policy);
  const changed = change(next);
  if (policyDigest(next) === policyDigest(verified.policy)) {
    logger.info(`[auth] the change leaves revision ${verified.policy.revision} as it is: no revision is signed`);
    return { policy: verified.policy, changed: null };
  }
  next.revision = verified.policy.revision + 1;
  const problems = policyProblems(next, { previous: verified.applied ?? undefined });
  if (problems.length) throw refusal(`the change makes the policy invalid: ${problems.join('; ')}`);
  if (options.dryRun) return { policy: next, changed };
  const key = signingKey || masterKeyOf(verified.paths, options);
  writeSignedPolicy({
    path: verified.paths.policy,
    policy: next,
    key,
    accept: (staged) => {
      const signed = readAuthPolicy({ paths: { ...verified.paths, policy: staged } });
      if (signed.state !== 'verified')
        throw refusal(`the signed policy does not verify: ${signed.problems.join('; ')}`);
    },
  });
  const reread = readAuthPolicy({ paths: verified.paths });
  if (reread.state !== 'verified') throw refusal(`the signed policy does not verify: ${reread.problems.join('; ')}`);
  applyPolicyState({ verified: reread, confirm: true });
  return { policy: next, changed };
};

/**
 * Declares a user in the `hostAccounts` section of a policy, as a console or a retired account. The last declaration
 * wins: one for every node replaces the ones of single nodes, and one that repeats the fleet leaves no section.
 * @param {object} policy
 * @param {{user: string, kind: 'console'|'retired', node?: string}} params
 * @memberof UnderpostAuth
 */
const declareHostAccount = (policy, { user, kind, node = '' }) => {
  const { nodes = {}, ...fleet } = policy.hostAccounts ?? { console: [], retired: [] };
  const without = (section) =>
    Object.fromEntries(
      ['console', 'retired'].map((name) => [name, (section?.[name] ?? []).filter((held) => held !== user)]),
    );
  const withUser = (section) => {
    const next = without(section);
    return { ...next, [kind]: [...next[kind], user].sort() };
  };
  const sections = {
    ...nodes,
    ...(node ? { [node]: fleet[kind].includes(user) ? without(nodes[node]) : withUser(nodes[node]) } : {}),
  };
  const kept = Object.entries(sections)
    .map(([nodeId, section]) => [nodeId, node ? section : without(section)])
    .filter(([, section]) => section.console.length || section.retired.length)
    .sort(([a], [b]) => a.localeCompare(b));
  policy.hostAccounts = {
    ...(node ? fleet : withUser(fleet)),
    ...(kept.length ? { nodes: Object.fromEntries(kept) } : {}),
  };
};

/** One signed change of the person accounts: {@link declareHostAccount}. A user or a node that it cannot name is refused. */
const changeHostAccount = ({ user, kind, options }) => {
  const { node = '' } = options;
  const { policy, changed } = editPolicy(options, (draft) => {
    const active = bindingsOf(draft).filter(
      ({ status, nodeId }) => status !== 'revoked' && nodeId !== draft.authority.nodeId,
    );
    if (node && !active.some(({ nodeId }) => nodeId === node))
      throw refusal(`${node} is no node of the policy, or it is the authority, which keeps its own accounts`);
    const holder = active.find(({ unixUsername, nodeId }) => unixUsername === user && (!node || nodeId === node));
    if (holder)
      throw refusal(
        `${user}@${holder.nodeId} is an account of ${holder.principalId}: end it first with node bin auth users revoke ` +
          `${holder.principalId} --node ${holder.nodeId} --user ${user} --reason <text>`,
      );
    declareHostAccount(draft, { user, kind, node });
    return { user, state: kind, nodes: node || 'every node but the authority' };
  });
  return print({
    revision: policy.revision,
    changed,
    dryRun: Boolean(options.dryRun),
    next: options.dryRun
      ? []
      : [
          'commit and push engine-private',
          `run node bin wireguard --sync --config-only${node ? ` --nodes ${node}` : ''} as the authority`,
        ],
  });
};

/** Gives the bindings and scopes of a policy that name a node the same place under its new name. */
const copyNodePlace = (policy, { from, to }) => {
  const renamed = (nodeIds) => [...new Set(nodeIds.map((nodeId) => (nodeId === from ? to : nodeId)))].sort();
  const active = ({ status }) => status !== 'revoked';
  for (const principal of policy.principals)
    for (const account of (principal.accounts ?? []).filter((held) => held.nodeId === from && active(held))) {
      const place = { nodeId: to, unixUsername: account.unixUsername };
      const other = bindingOf(policy, place);
      if (other && active(other) && other.principalId !== principal.id)
        throw refusal(`${place.unixUsername}@${to} is bound to ${other.principalId}, not ${principal.id}`);
      if (!other || !active(other)) {
        for (const holder of policy.principals)
          holder.accounts = (holder.accounts ?? []).filter(
            (held) => held.nodeId !== to || held.unixUsername !== place.unixUsername,
          );
        principal.accounts.push({ ...structuredClone(account), ...place, grants: [] });
      }
      const target = principal.accounts.find((held) => held.nodeId === to && held.unixUsername === place.unixUsername);
      for (const { role, scope } of account.grants)
        addGrant(target, role, { ...scope, ...(scope.nodeIds ? { nodeIds: renamed(scope.nodeIds) } : {}) });
      if (account.actions) target.actions = [...new Set([...(target.actions ?? []), ...account.actions])];
    }
  for (const scope of nodeScopesOf(policy, from)) scope.nodeIds = [...new Set([...scope.nodeIds, to])].sort();
  const sections = policy.hostAccounts?.nodes;
  if (sections?.[from]) sections[to] ??= structuredClone(sections[from]);
};

/** Each scope that names a node, outside the bindings of the node itself. */
const nodeScopesOf = (policy, nodeId) =>
  [
    ...policy.principals.flatMap(({ accounts = [] }) =>
      accounts
        .filter((account) => account.nodeId !== nodeId && account.status !== 'revoked')
        .flatMap(({ grants }) => grants.map(({ scope }) => scope)),
    ),
    ...(policy.workloads ?? []).map(({ scope }) => scope),
  ].filter((scope) => scope.nodeIds?.includes(nodeId));

/**
 * The policy revision of a node rename. Each active binding of the node holds under the new name the same credential,
 * grants, privilege and actions, and each other scope that names the node names the new one too. With `retire`, the
 * old name leaves the policy: its bindings are revoked and no scope names it. A policy that is converged gets no
 * revision.
 * @param {object} options - `dryRun`, `masterKey`.
 * @param {{from: string, to: string, retire?: boolean, context?: object}} params - `from`, `to`: node ids.
 * @returns {{revision: number, changed: object|null}}
 * @memberof UnderpostAuth
 */
const renameNodeBindings = (options, { from, to, retire = false, context = authContext() }) => {
  if (context.verified.policy?.authority?.nodeId === from)
    throw refusal(`${from} is the root workstation of the authority: no command renames it`);
  const { policy, changed } = editPolicy(
    options,
    (draft) => {
      const accounts = draft.principals.flatMap(({ accounts: held = [] }) =>
        held.filter(({ nodeId, status }) => nodeId === from && status !== 'revoked'),
      );
      copyNodePlace(draft, { from, to });
      if (retire) {
        for (const account of accounts) account.status = 'revoked';
        if (draft.hostAccounts?.nodes) delete draft.hostAccounts.nodes[from];
        for (const scope of nodeScopesOf(draft, from)) scope.nodeIds = scope.nodeIds.filter((id) => id !== from);
      }
      return { [retire ? 'revoked' : 'bound']: accounts.map((a) => `${a.unixUsername}@${retire ? from : to}`) };
    },
    { context },
  );
  return { revision: policy.revision, changed };
};

/**
 * The script of the executor: it clears the environment, keeps the caller that sudo names and runs the executor of the
 * engine checkout with the Node binary of root.
 * @param {{execPath: string, engineRoot: string}} params
 * @returns {string}
 * @memberof UnderpostAuth
 */
const executorScript = ({ execPath, engineRoot }) =>
  [
    '#!/bin/sh',
    '# Written by underpost auth reconcile: the forced command of every service key. Do not edit.',
    `cd ${shellArgumentFactory(engineRoot)} || exit 3`,
    `exec /usr/bin/env -i HOME=/root LANG=C.UTF-8 PATH=${EXECUTOR_SEARCH_PATH} \\`,
    `  \${SUDO_UID:+SUDO_UID="$SUDO_UID"} ${shellArgumentFactory(execPath)} ${shellArgumentFactory(
      nodePath.join(engineRoot, 'packages/underpost-cli/bin/exec.js'),
    )}`,
    '',
  ].join('\n');

/**
 * The first path under a root that another user than root owns or can write; '' when there is none. `prune` names
 * paths that hold data the executor never loads, such as the PersistentVolumes of HOST_VOLUME_ROOT.
 * @param {string} root
 * @param {Function} run
 * @param {string[]} [prune]
 * @returns {string}
 * @memberof UnderpostAuth
 */
const untrustedPath = (root, run, prune = []) =>
  `${
    run(
      'find',
      [
        ...[root, '-xdev', ...prune.flatMap((path) => ['-path', path, '-prune', '-o'])],
        ...['(', '(', '!', '-user', '0', '!', '-user', `${systemOwner()}`, ')'],
        ...['-o', '-perm', '/022', ')', '!', '-type', 'l', '-print', '-quit'],
      ],
      { disableLog: true, silentOnError: true, input: '' },
    ).stdout ?? ''
  }`.trim();

/**
 * Installs the executor of this node (root only): the Node binary of root and the engine checkout it runs must belong
 * to root, with no write access for another user, or the executor is refused.
 * @param {{paths: object, engineRoot: string, dryRun?: boolean, run: Function}} params
 * @returns {{path: string, ok: boolean, changed: boolean, problem?: string}}
 * @memberof UnderpostAuth
 */
const installExecutor = ({ paths, engineRoot, dryRun = false, run }) => {
  const execPath = fs.realpathSync(process.execPath);
  const problem = [execPath, nodePath.dirname(execPath), engineRoot]
    .map((path) => untrustedPath(path, run, path === engineRoot ? [HOST_VOLUME_ROOT] : []))
    .find(Boolean);
  if (problem)
    return { path: paths.executor, ok: false, changed: false, problem: `${problem} is writable by another user` };
  const script = executorScript({ execPath, engineRoot });
  const changed = !fs.existsSync(paths.executor) || fs.readFileSync(paths.executor, 'utf8') !== script;
  if (changed && !dryRun) writeSystemFile(paths.executor, script, 0o755);
  return { path: paths.executor, ok: true, changed };
};

/** The SSH accounts a principal changes, with the key `reconcile` writes for each. */
const accessOf = (policy, principalId) =>
  accessPlan(policy)
    .filter((entry) => entry.principalId === principalId)
    .map(({ node, user, keys, privilege }) => ({
      account: `${user}@${node}`,
      key: keys[0]?.credentialId ?? null,
      privilege,
    }));

const credentialView = ({ id, purpose, fingerprint, status, expiresAt, revokedAt, reason }) => ({
  id,
  purpose,
  fingerprint,
  status,
  ...(expiresAt ? { expiresAt } : {}),
  ...(revokedAt ? { revokedAt, reason } : {}),
});

/** The policy of this checkout: verified when this host can verify it, else read as it is. */
const policyForReading = (paths = authPaths()) => {
  const verified = readAuthPolicy({ paths });
  return verified.policy ?? readPolicyFile(paths.policy);
};

/** The view of an actor: who it is, by which binding and key, under which policy. */
const actorView = (context) => {
  const { verified, identity, actor, session } = context;
  const binding = actor.binding;
  const credential = binding ? credentialById(verified.policy, binding.credentialId) : null;
  return {
    actor: actor.kind,
    principal: actor.principalId,
    node: identity.nodeId || null,
    nodeRole: identity.nodeRole || null,
    unixAccount: identity.unixUsername,
    uid: identity.uid,
    credential: credential ? { id: credential.id, fingerprint: credential.fingerprint } : null,
    roles: binding ? rolesOf(binding) : actor.kind === 'authority' ? ['(root-workstation authority)'] : [],
    grants: binding?.grants ?? null,
    session: session ? { profile: session.profile, expiresAt: session.expiresAt } : null,
    policy: verified.policy ? { state: verified.state, revision: verified.policy.revision } : { state: verified.state },
    ...(actor.reasons.length ? { reasons: actor.reasons } : {}),
  };
};

/** The private key files the checkout at a directory tracks; none when it is no Git checkout. */
const privateKeysIn = (root) =>
  (fs.existsSync(nodePath.join(root, '.git')) ? trackedFiles(root) : [])
    .filter((path) => {
      const stat = fs.statSync(path, { throwIfNoEntry: false });
      return (
        stat?.isFile() && stat.size < 65536 && /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(fs.readFileSync(path, 'utf8'))
      );
    })
    .map((path) => nodePath.relative(process.cwd(), path))
    .sort();

/** The access the account of this process has beyond the policy: unrestricted sudo, an admin kubeconfig. */
const hostBypasses = ({ run = runCommandSync } = {}) => {
  const bypasses = [];
  const { username: user, homedir: home } = os.userInfo();
  const rules = `${run('sudo', ['-n', '-l'], { disableLog: true, silentOnError: true, input: '' }).stdout ?? ''}`;
  if (/\(ALL(\s*:\s*ALL)?\)\s*(NOPASSWD:\s*)?ALL\b/.test(rules))
    bypasses.push(`${user} has unrestricted sudo: a break-glass host administrator who can bypass the policy`);
  for (const path of ['/etc/kubernetes/admin.conf', '/etc/kubernetes/super-admin.conf'])
    try {
      fs.accessSync(path, fs.constants.R_OK);
      bypasses.push(`${user} can read ${path}: a cluster-admin credential outside Kubernetes RBAC`);
    } catch {
      // Not readable by this account.
    }
  const kubeconfig = nodePath.join(home, '.kube', 'config');
  if (fs.existsSync(kubeconfig)) {
    const can = run('kubectl', ['auth', 'can-i', '*', '*', '--all-namespaces', '--kubeconfig', kubeconfig], {
      disableLog: true,
      silentOnError: true,
      input: '',
    });
    if (`${can.stdout ?? ''}`.trim() === 'yes')
      bypasses.push(`${kubeconfig} is cluster-admin: kubectl reaches every resource without Underpost authorization`);
  }
  return bypasses;
};

/**
 * The signer decision of a release document, recorded; a denial throws unless `enforce` is false.
 * @param {{context: object, operation: string, scope: {deployId: string}, releaseId?: string, document: string,
 *   principal: string, fingerprint: string, enforce?: boolean}} params
 * @returns {{document: string, principal: string, fingerprint: string, credentialId: string|null, decision: string,
 *   reasons: string[]}}
 * @memberof UnderpostAuth
 */
const checkSigner = ({ context, operation, scope, releaseId, document, principal, fingerprint, enforce = true }) => {
  const { policy } = context.verified;
  const result = signerDecision({
    policy,
    document: SIGNED_DOCUMENTS[document],
    principal,
    fingerprint,
    credential: policy ? activeCredentialOf(policy, fingerprint) : null,
    scope,
  });
  if (enforce) {
    appendDecision(context.verified.paths, {
      at: new Date().toISOString(),
      operation,
      document,
      decision: result.decision,
      reasons: result.reasons,
      signer: { principal: principal || null, credential: result.credentialId, fingerprint },
      scope,
      ...(releaseId ? { releaseId } : {}),
      policy: policy ? { revision: policy.revision, digest: context.verified.digest } : null,
    });
    if (result.decision !== 'allow')
      throw refusal(`the ${document} signature of ${operation} is not authorized: ${result.reasons.join('; ')}`);
  }
  return { document, principal, fingerprint, credentialId: result.credentialId, ...result };
};

/**
 * The signed documents of a release: the purpose of the key that signs each, the principal type that holds that key
 * and the role its binding needs, if any.
 * @constant
 * @memberof UnderpostAuth
 */
const SIGNED_DOCUMENTS = Object.freeze({
  plan: Object.freeze({ purpose: 'release-approval', principalType: 'human', role: 'private-release-approver' }),
  manifest: Object.freeze({ purpose: 'release-manifest-signing', principalType: 'service', role: null }),
  bundle: Object.freeze({ purpose: 'release-manifest-signing', principalType: 'service', role: null }),
});

/**
 * Checks the signer of each signed document of a release that was read and verified: the plan (`approvedBy`) and,
 * when read, the manifest (`signer`).
 * @param {{context: object, operation: string, read: {directory: string, plan: object, approvedBy: string,
 *   manifest?: object, signer?: string}, enforce?: boolean}} params
 * @returns {object[]}
 * @memberof UnderpostAuth
 */
const releaseSigners = ({ context, operation, read, enforce = true }) => {
  const scope = { deployId: read.plan.deployId };
  const documents = [['plan', read.approvedBy], ...(read.manifest ? [['manifest', read.signer]] : [])];
  return documents.map(([document, principal]) =>
    checkSigner({
      context,
      operation,
      scope,
      releaseId: read.plan.releaseId,
      document,
      principal,
      enforce,
      fingerprint: signatureKeyOf(fs.readFileSync(nodePath.join(read.directory, `${document}.json.sig`), 'utf8'))
        .fingerprint,
    }),
  );
};

/**
 * The linked local key of a signing purpose (`--credential` when several are linked).
 * @param {{context: object, options: object, purpose: string, run?: Function}} params
 * @returns {{key: string, fingerprint: string, credential: object}}
 * @memberof UnderpostAuth
 */
const signingKeyFor = ({ context, options = {}, purpose, run }) => {
  const { policy, paths } = context.verified;
  if (!policy) throw refusal(policyStateReason(context.verified));
  const { key, credential } = localSigningKey({ paths, policy, purpose, credentialId: options.credential, run });
  return { key, fingerprint: credential.fingerprint, credential };
};

/**
 * @class UnderpostAuth
 * @memberof UnderpostAuth
 */
class UnderpostAuth {
  static API = {
    /**
     * Decides one invocation for this process and enters its context: a program that imports the API calls it before
     * a protected use case. A denial throws.
     * @param {{path: string, args?: Array<*>, options?: object}} invocation
     * @returns {{decisions: object[], actor: object|null}}
     * @memberof UnderpostAuth
     */
    authorizeProcess(invocation) {
      return authorizeProcess(invocation);
    },

    /**
     * Decides one command line of a product CLI (`guardProduct`). It prints nothing on stdout, which belongs to the
     * product command; a denial prints its record on stderr and throws.
     * @param {string} cli
     * @param {string[]} argv
     * @param {{deployId?: string, env?: string}} [options]
     * @returns {Promise<object>}
     * @memberof UnderpostAuth
     */
    guard(cli, argv = [], options = {}) {
      return guardProduct(cli, argv, { deployId: options.deployId, env: options.env });
    },

    /**
     * Creates the trust root on the root workstation, once: the policy with its one authority, the trust anchor of
     * this host, the master key link and the first applied state. It verifies uid 0 in the host OS (never a container),
     * the node document and the machine, the dedicated key in /root/.ssh and the proof of the key; the first trust
     * needs the fingerprint confirmed. A second authority is refused.
     * @param {{masterNode: string, masterUser?: string, masterKey: string, confirmFingerprint?: string,
     *   dryRun?: boolean, run?: Function}} options
     * @returns {object}
     * @memberof UnderpostAuth
     */
    bootstrap(options = {}) {
      const run = options.run ?? runCommandSync;
      const paths = authPaths();
      const identity = processIdentity(paths);
      if (!options.masterNode || !options.masterKey)
        throw refusal('bootstrap needs --master-node <node-id> and --master-key <file>');
      const { key, fingerprint } = sshPublicKeyOf(publicKeyText(options.masterKey));
      const node = readNodeConfigs().find(({ nodeName }) => nodeName === options.masterNode);
      const host = hostEvidence();
      const keyFile = nodePath.resolve(`${options.masterKey}`.replace(/\.pub$/, ''));
      const keyStat = fs.existsSync(keyFile) ? fs.statSync(keyFile) : null;
      const checks = [
        [identity.uid === 0, `uid ${identity.uid} is 0`],
        [
          !host.container.length,
          `this process runs on the host, not in a container (evidence: ${host.container.join(', ') || 'none'})`,
        ],
        [host.init === 'systemd', 'PID 1 is systemd, the init of the host'],
        [
          nodePath.dirname(keyFile) === paths.authorityKeys &&
            keyStat?.uid === systemOwner() &&
            (keyStat.mode & 0o077) === 0,
          `the master key ${keyFile} is a dedicated key in ${paths.authorityKeys}, owned by root, mode 0600`,
        ],
        [(options.masterUser ?? 'root') === 'root', `the master account ${options.masterUser ?? 'root'} is root`],
        [Boolean(node), `node ${options.masterNode} has a document`],
        [node?.role === 'workstation', `node ${options.masterNode} has the workstation role`],
        [
          identity.nodeId === options.masterNode,
          `this machine is node ${options.masterNode} (it is ${identity.nodeId || 'none'})`,
        ],
        [Boolean(identity.machineId), 'this machine has a machine id'],
      ];
      const failed = checks.filter(([holds]) => !holds).map(([, check]) => check);
      const verified = readAuthPolicy({ paths, run });
      const anchor = readTrustAnchor(paths);
      const existing = readPolicyFile(paths.policy);
      const machine = machineDigestOf({ machineId: identity.machineId, nodeId: options.masterNode });
      const same =
        verified.state === 'verified' &&
        verified.policy.authority.nodeId === options.masterNode &&
        authorityFingerprint(verified.policy) === fingerprint &&
        verified.policy.authority.machine === machine;
      if (!same && (anchor.length || existing))
        failed.push(
          existing?.schemaVersion !== undefined && existing.schemaVersion !== POLICY_SCHEMA
            ? `${paths.policy} has schema ${existing.schemaVersion}: re-enroll its principals with auth users add after ` +
                'moving it aside; bootstrap never rewrites a policy it cannot verify'
            : 'this host already holds a trust anchor or a policy of another authority: rotate it with auth authority',
        );
      const report = {
        masterNode: options.masterNode,
        masterUser: 'root',
        fingerprint,
        policy: paths.policy,
        trustAnchor: paths.trustAnchor,
        checks: checks.map(([holds, check]) => ({ check, holds })),
        unchanged: same,
        dryRun: Boolean(options.dryRun),
      };
      if (options.dryRun) return print({ ...report, refused: failed, confirm: `--confirm-fingerprint ${fingerprint}` });
      if (failed.length) throw refusal(`bootstrap is refused: ${failed.join('; ')}`);
      if (options.confirmFingerprint !== fingerprint)
        throw refusal(`confirm the master key out of band: --confirm-fingerprint ${fingerprint}`);
      proveKey({ key: options.masterKey, publicKey: key, run });
      if (!same) {
        const policy = {
          schemaVersion: POLICY_SCHEMA,
          revision: 1,
          authority: {
            nodeId: options.masterNode,
            unixUsername: 'root',
            uid: 0,
            machine,
            credential: { id: credentialIdOf('master', 'root', fingerprint), publicKey: key },
          },
          principals: [],
        };
        const problems = policyProblems(policy);
        if (problems.length) throw refusal(`the first policy is invalid: ${problems.join('; ')}`);
        writeSignedPolicy({ path: paths.policy, policy, key: options.masterKey, run });
        installTrustAnchor({ paths, publicKey: key, fingerprint });
      }
      writeMasterLink(paths, { keyPath: nodePath.resolve(options.masterKey), fingerprint });
      const applied = readAuthPolicy({ paths, run });
      if (applied.state !== 'verified')
        throw refusal(`the first policy does not verify: ${applied.problems.join('; ')}`);
      applyPolicyState({ verified: applied, confirm: true });
      appendDecision(paths, {
        at: new Date().toISOString(),
        operation: 'auth.bootstrap',
        decision: 'allow',
        authority: { nodeId: options.masterNode, fingerprint },
        policy: { revision: applied.policy.revision, digest: applied.digest },
      });
      return print({
        ...report,
        revision: applied.policy.revision,
        digest: applied.digest,
        next: [
          'enroll each account: node bin auth users add <principal> --node <node> --user <unix-user> --ssh-key <key>.pub --grant <role> --scope <dimension>=<values>',
          `on a new node, as root: node bin auth trust install --public-key <copy of the master .pub> --fingerprint ${fingerprint}`,
          'commit and push engine-private, then run node bin wireguard --sync',
        ],
      });
    },

    /**
     * Logs in the binding of this Unix account on this node: the key proves possession by signing a short-lived
     * session. The key is `--key` (a private key, or a `.pub` held by the SSH agent), else the linked login key.
     * @param {string} [profile]
     * @param {{key?: string, ttl?: string, run?: Function}} [options]
     * @returns {object}
     * @memberof UnderpostAuth
     */
    login(profile = 'default', options = {}) {
      const run = options.run ?? runCommandSync;
      const paths = authPaths();
      const verified = readAuthPolicy({ paths, run });
      if (verified.state !== 'verified') throw refusal(policyStateReason(verified));
      const identity = processIdentity(paths);
      const binding = bindingOf(verified.policy, { nodeId: identity.nodeId, unixUsername: identity.unixUsername });
      if (!binding || binding.status === 'revoked')
        throw refusal(`account ${identity.unixUsername} on ${identity.nodeId || '(no node)'} has no active binding`);
      const credential = credentialById(verified.policy, binding.credentialId);
      if (!isActive(verified.policy, credential)) throw refusal(`credential ${credential.id} is not active`);
      const key = options.key || readLocalCredentials(paths)[credential.id]?.path;
      if (!key) throw refusal(`give the login key of ${credential.id}: auth login ${profile} --key <file>`);
      if (options.key) linkLocalCredential({ paths, credential, key: options.key, run });
      else if (keyFileFingerprint(key, run) !== credential.fingerprint)
        throw refusal(`${key} is no longer the key of ${credential.id}`);
      const ttl = options.ttl || SESSION_TTL[principalTypeOf(binding.principalId)];
      openSession({ verified, identity, binding, profile, key, ttl, run });
      return print(actorView(authContext({ paths, run })));
    },

    /**
     * Lists the auth profiles of this user, and the selected one.
     * @returns {object}
     * @memberof UnderpostAuth
     */
    profiles() {
      const paths = authPaths();
      return print({ current: currentProfile(paths), profiles: listProfiles(paths) });
    },

    /**
     * Selects an auth profile of this user.
     * @param {string} profile
     * @returns {object}
     * @memberof UnderpostAuth
     */
    use(profile) {
      if (!profile) throw refusal('use needs a profile');
      selectProfile(authPaths(), profile);
      return print(actorView(authContext()));
    },

    /**
     * Ends a session of this user: the selected profile, or the one named.
     * @param {string} [profile]
     * @returns {object}
     * @memberof UnderpostAuth
     */
    logout(profile) {
      const paths = authPaths();
      const name = profile || currentProfile(paths);
      return print({ profile: name, removed: removeSession(paths, name) });
    },

    /**
     * Prints who this process acts as: the actor, its principal, node, Unix account, key, roles, scope, session and
     * policy revision.
     * @returns {object}
     * @memberof UnderpostAuth
     */
    whoami() {
      return print(actorView(authContext()));
    },

    /**
     * Prints the auth state of this host: the policy, its authority and signer, the trust anchor, the applied state,
     * the bindings of each node, the actor and the linked keys.
     * @returns {object}
     * @memberof UnderpostAuth
     */
    status() {
      const context = authContext();
      const { verified } = context;
      const { paths, policy } = verified;
      const plan = policy ? accessPlan(policy) : [];
      return print({
        state: verified.state,
        problems: verified.problems,
        policy: {
          path: paths.policy,
          revision: policy?.revision ?? null,
          signer: verified.signer || null,
          applied: verified.applied ? { revision: verified.applied.revision, at: verified.applied.appliedAt } : null,
        },
        authority: policy
          ? {
              nodeId: policy.authority.nodeId,
              fingerprint: authorityFingerprint(policy),
              successor: policy.authority.successor
                ? sshPublicKeyOf(policy.authority.successor.publicKey).fingerprint
                : null,
            }
          : null,
        trustAnchor: readTrustAnchor(paths).map(({ fingerprint }) => fingerprint),
        nodes: fleetNodes().map(({ nodeName, role, capabilities, peerId }) => ({
          nodeName,
          role,
          capabilities,
          wireguardPeer: peerId || null,
          accounts: plan
            .filter(({ node }) => node === nodeName)
            .map(({ user, principalId, keys, privilege }) => ({
              user,
              principalId,
              key: keys[0]?.credentialId ?? null,
              privilege,
            })),
        })),
        whoami: actorView(context),
        linked: Object.entries(readLocalCredentials(paths)).map(([id, { provider, fingerprint }]) => ({
          id,
          provider,
          active: Boolean(policy && credentialsOf(policy).some((c) => c.id === id && isActive(policy, c))),
          fingerprint,
        })),
        providers:
          'OpenSSH and sudoers take the bindings; Kubernetes RBAC, GitHub and MAAS keep their own authorization',
      });
    },

    /**
     * Checks the auth state of this host. Prints problems, warnings and the access that bypasses the policy; throws on
     * a problem.
     * @returns {{problems: string[], warnings: string[], bypasses: string[]}}
     * @memberof UnderpostAuth
     */
    doctor() {
      const context = authContext();
      const { verified, actor, identity } = context;
      const { paths, policy } = verified;
      const problems = [...verified.problems];
      const warnings = [];
      if (verified.state === 'verified' && !verified.current)
        warnings.push(`policy revision ${policy.revision} is not applied here: run auth reconcile as root`);
      for (const [tier, age] of Object.entries(POLICY_FRESHNESS))
        if (verified.current && !(Date.parse(verified.applied.confirmedAt ?? '') > Date.now() - age))
          warnings.push(
            `the authority confirmed this policy ${verified.applied.confirmedAt ? `at ${verified.applied.confirmedAt}` : 'never'}: ` +
              `${tier} operations are denied to accounts here until node bin wireguard --sync --confirm runs`,
          );
      if (policy) {
        const credentials = credentialsOf(policy).filter((credential) => isActive(policy, credential));
        if (credentials.filter(({ purpose }) => purpose === 'release-approval').length === 1)
          warnings.push('one release-approval key: keep a second one to rotate');
        const soon = Date.now() + 30 * 24 * 3600 * 1000;
        for (const credential of credentials)
          if (credential.expiresAt && Date.parse(credential.expiresAt) < soon)
            warnings.push(`credential ${credential.id} expires at ${credential.expiresAt}`);
        const nodes = new Set(fleetNodes().map(({ nodeName }) => nodeName));
        for (const { nodeId, unixUsername, status } of bindingsOf(policy))
          if (status !== 'revoked' && !nodes.has(nodeId))
            problems.push(`account ${unixUsername}@${nodeId}: node ${nodeId} has no document`);
        if (!nodes.has(policy.authority.nodeId))
          problems.push(`the authority node ${policy.authority.nodeId} has no document`);
        if (actor.kind === 'unknown') warnings.push(`this process is no actor: ${actor.reasons.join('; ')}`);
      }
      for (const [id, entry] of Object.entries(readLocalCredentials(paths))) {
        try {
          if (keyFileFingerprint(entry.path) !== entry.fingerprint) problems.push(`the linked key of ${id} changed`);
        } catch (error) {
          problems.push(`the linked key of ${id}: ${error.message}`);
        }
      }
      try {
        for (const key of privateKeysIn('engine-private'))
          warnings.push(`${key} is a private key in a shared repository: treat it as exposed, rotate it and remove it`);
      } catch (error) {
        warnings.push(`no private key scan of engine-private: ${error.message}`);
      }
      const bypasses = hostBypasses();
      print({ state: verified.state, node: identity.nodeId || null, problems, warnings, bypasses });
      if (problems.length) throw refusal(`${problems.length} problems`);
      return { problems, warnings, bypasses };
    },

    /**
     * Adds a principal, its keys and one account binding in one signed revision: the binding takes the `--ssh-key`
     * login key, or the one active login key of the principal, and with `--grant` one role with its `--scope`. An
     * existing binding of the account is changed with `users grant` or `users rotate-key`.
     * @param {string} id
     * @param {object} options - `node`, `user`, `sshKey`, `approvalKey`, `manifestKey`, `grant`, `scope`,
     *   `privilege`, `executorActions`, `dryRun`, `masterKey`.
     * @returns {object}
     * @memberof UnderpostAuth
     */
    usersAdd(id, options = {}) {
      if (!PRINCIPAL_ID.test(`${id}`)) throw refusal(`${id} is not user:<name> or service:<name>`);
      const { policy, changed } = editPolicy(options, (draft) => {
        const changes = { created: false, credentials: [], binding: null };
        let principal = principalById(draft, id);
        if (!principal) {
          principal = { id, status: 'active', credentials: [], accounts: [] };
          draft.principals.push(principal);
          changes.created = true;
        }
        for (const option of Object.keys(KEY_OPTIONS).filter((name) => options[name] && name !== 'sshKey')) {
          const { id: credentialId, added } = credentialOfKey(draft, principal, option, options[option]);
          if (added) changes.credentials.push(credentialId);
        }
        if (options.node || options.user || options.sshKey) {
          const other = bindingOf(draft, { nodeId: options.node, unixUsername: options.user });
          if (other && other.status !== 'revoked')
            throw refusal(
              other.principalId === id
                ? `${options.user}@${options.node} is bound already: use users grant or users rotate-key`
                : `${options.user}@${options.node} is bound to ${other.principalId}`,
            );
          for (const holder of draft.principals)
            holder.accounts = (holder.accounts ?? []).filter(
              (account) => account.nodeId !== options.node || account.unixUsername !== options.user,
            );
          const { id: credentialId, added } = options.sshKey
            ? credentialOfKey(draft, principal, 'sshKey', options.sshKey)
            : loginKeyOf(principal);
          if (added) changes.credentials.push(credentialId);
          const account = {
            nodeId: options.node,
            unixUsername: options.user,
            credentialId,
            grants: [],
            privilege: options.privilege || 'none',
            ...(options.executorActions ? { actions: parseList(options.executorActions) } : {}),
          };
          if (options.grant) addGrant(account, options.grant, scopeOfOptions(options));
          principal.accounts.push(account);
          changes.binding = `${account.unixUsername}@${account.nodeId}`;
        }
        return changes;
      });
      return print({
        principal: id,
        revision: policy.revision,
        changed,
        ssh: accessOf(policy, id),
        dryRun: Boolean(options.dryRun),
        next: options.dryRun
          ? []
          : ['commit and push engine-private', 'run node bin wireguard --sync as the authority'],
      });
    },

    /**
     * Gives an account binding one more grant, more scope values of a grant it holds, another sudo state, or the
     * executor actions it may request, in one signed revision.
     * @param {string} id
     * @param {object} options - `node`, `user`, `grant`, `scope`, `privilege`, `executorActions`, `dryRun`.
     * @returns {object}
     * @memberof UnderpostAuth
     */
    usersGrant(id, options = {}) {
      if (!options.grant && !options.privilege && !options.executorActions)
        throw refusal('users grant needs --grant <role>, --privilege or --executor-actions');
      const { policy, changed } = editPolicy(options, (draft) => {
        const principal = principalById(draft, id);
        if (!principal) throw refusal(`principal ${id} is unknown`);
        const account = accountOf(principal, options);
        if (!account || account.status === 'revoked')
          throw refusal(
            `${id} has no active binding ${options.user}@${options.node}: make it with users add, with no --dry-run`,
          );
        const grant = options.grant ? addGrant(account, options.grant, scopeOfOptions(options)) : null;
        if (options.privilege) account.privilege = options.privilege;
        if (options.executorActions) account.actions = parseList(options.executorActions);
        return {
          binding: `${account.unixUsername}@${account.nodeId}`,
          grant,
          privilege: account.privilege,
          ...(account.actions ? { actions: account.actions } : {}),
        };
      });
      return print({ principal: id, revision: policy.revision, changed, dryRun: Boolean(options.dryRun) });
    },

    /**
     * Brings the bindings to what {@link module:packages/underpost-cli/src/server/provisioning/provisioning-intent.js}
     * requires, in one signed revision: a new binding takes the one active login key of its principal, and a binding
     * loses only the actions and roles that its gap withdraws.
     * @param {object[]} gaps - The output of `bindingGapsOf`.
     * @param {{dryRun?: boolean, masterKey?: string}} [options]
     * @returns {{revision: number, changed: object[]|null}}
     * @memberof UnderpostAuth
     */
    convergeBindings(gaps, options = {}) {
      const { policy, changed } = editPolicy(options, (draft) => {
        for (const { principalId, nodeId, user, privilege = 'none', actions, roles, scope, withdrawn } of gaps) {
          const principal = principalById(draft, principalId);
          if (!principal) throw refusal(`principal ${principalId} is unknown: make it with users add`);
          let account = accountOf(principal, { node: nodeId, user });
          if (!account || account.status === 'revoked') {
            const holder = bindingOf(draft, { nodeId, unixUsername: user });
            if (holder && holder.status !== 'revoked')
              throw refusal(`${user}@${nodeId} is bound to ${holder.principalId}`);
            principal.accounts = principal.accounts.filter((entry) => entry !== account);
            account = { nodeId, unixUsername: user, credentialId: loginKeyOf(principal).id, grants: [], privilege };
            principal.accounts.push(account);
          }
          if (withdrawn) {
            account.actions = (account.actions ?? []).filter((action) => !withdrawn.actions.includes(action));
            for (const grant of withdrawn.roles)
              removeScope(draft, { nodeIds: [scope] }, { id: principalId, node: nodeId, user, grant });
          }
          if (actions.length) account.actions = [...new Set([...(account.actions ?? []), ...actions])];
          for (const role of roles) addGrant(account, role, { nodeIds: [scope] });
        }
        return gaps;
      });
      return { revision: policy.revision, changed };
    },

    /**
     * Revokes in one signed revision: a principal (its keys and bindings), a credential (and the bindings of its key),
     * a binding (`--node --user`), or one grant of a binding (`--node --user --grant`). A revoked key never returns.
     * With `--scope`, it removes only those scope values: from the grants the id and the other options name, or from
     * every grant and workload of the policy without them.
     * @param {string} [id] - A principal id or a credential id; optional with `--scope`.
     * @param {object} options - `reason`, `node`, `user`, `grant`, `scope`, `dryRun`.
     * @returns {object}
     * @memberof UnderpostAuth
     */
    usersRevoke(id, options = {}) {
      const scope = scopeOfOptions(options);
      const scoped = Object.keys(scope).length > 0;
      if (!id && !scoped) throw refusal('users revoke needs a principal id, a credential id or --scope');
      if (!options.reason && !options.grant && !scoped) throw refusal('users revoke needs --reason <text>');
      const { policy, changed } = editPolicy(options, (draft) => {
        const principal = principalById(draft, id);
        if (scoped) {
          if (id && !principal) throw refusal(`principal ${id} is unknown`);
          return { scope, from: removeScope(draft, scope, { ...options, id }) };
        }
        if (principal && options.node) {
          const account = accountOf(principal, options);
          if (!account) throw refusal(`${id} has no binding ${options.user}@${options.node}`);
          if (options.grant) {
            if (!account.grants.some(({ role }) => role === options.grant))
              throw refusal(`${options.user}@${options.node} holds no ${options.grant} grant`);
            account.grants = account.grants.filter(({ role }) => role !== options.grant);
            return { binding: `${account.unixUsername}@${account.nodeId}`, grant: options.grant };
          }
          account.status = 'revoked';
          return { binding: `${account.unixUsername}@${account.nodeId}` };
        }
        if (principal) {
          principal.status = 'revoked';
          const active = principal.credentials.filter(({ status }) => status === 'active');
          active.forEach((credential) => revokeCredential(credential, options.reason));
          principal.accounts.forEach((account) => (account.status = 'revoked'));
          return { principal: id, credentials: active.map((credential) => credential.id) };
        }
        const holder = draft.principals.find(({ credentials }) => credentials.some((c) => c.id === id));
        const credential = holder?.credentials.find((c) => c.id === id);
        if (!credential) throw refusal(`${id} is no principal and no credential`);
        if (credential.status === 'revoked') throw refusal(`credential ${id} is revoked already`);
        revokeCredential(credential, options.reason);
        const bindings = holder.accounts.filter((account) => account.credentialId === id);
        bindings.forEach((account) => (account.status = 'revoked'));
        return { credentials: [id], bindings: bindings.map((a) => `${a.unixUsername}@${a.nodeId}`) };
      });
      return print({ revision: policy.revision, changed, dryRun: Boolean(options.dryRun) });
    },

    /**
     * Confirms one destructive invocation: the authority reads the request a node wrote, checks its policy and catalog,
     * and signs it with the master key. The confirmation expires (`--ttl`, at most 30m) and runs once.
     * @param {string} requestFile - The request the guard of the node wrote.
     * @param {object} options - `ttl` (default 10m), `masterKey`.
     * @returns {{file: string, nonce: string, expiresAt: string}}
     * @memberof UnderpostAuth
     */
    confirm(requestFile, options = {}) {
      const context = authContext();
      requireAuthority(context);
      const request = fs.readJsonSync(requestFile);
      if (request.policy?.digest !== context.verified.digest)
        throw refusal('the request names another policy: run the command again on the node for a new request');
      if (request.catalog !== catalogDigest()) throw refusal('the request names another operation catalog');
      logger.info('Confirm', {
        principal: request.principalId,
        node: request.nodeId,
        invocation: request.invocation,
        operations: request.operations,
      });
      const { document, signature } = signConfirmation({
        request,
        key: masterKeyOf(context.verified.paths, options),
        ttlMs: durationOf(options.ttl ?? '10m'),
      });
      const file = `${requestFile}.confirmation`;
      fs.writeJsonSync(file, { document, signature }, { spaces: 2, mode: 0o600 });
      return print({ file, nonce: document.nonce, expiresAt: document.expiresAt });
    },

    /**
     * Pins a cluster as a workload issuer in one signed revision: its issuer URL and the public keys that sign its
     * ServiceAccount tokens, the JWKS the operator read with `kubectl get --raw /openid/v1/jwks`. A token of any other
     * issuer or key identifies no workload.
     * @param {string} id
     * @param {object} options - `issuer`, `jwks` (a JWKS file), `dryRun`.
     * @returns {object}
     * @memberof UnderpostAuth
     */
    clustersPin(id, options = {}) {
      if (!options.issuer || !options.jwks) throw refusal('clusters pin needs --issuer <url> and --jwks <file>');
      const jwks = fs.readJsonSync(options.jwks);
      const maxTokenSeconds = options.maxTokenSeconds === undefined ? undefined : Number(options.maxTokenSeconds);
      const maxPinAgeSeconds = options.maxPinDays === undefined ? undefined : Number(options.maxPinDays) * 24 * 3600;
      let pin;
      const { policy, changed } = editPolicy(options, (draft) => {
        const previous = (draft.clusters ?? []).find((cluster) => cluster.id === id);
        try {
          pin = pinnedClusterOf({ id, issuer: options.issuer, jwks, previous, maxTokenSeconds, maxPinAgeSeconds });
        } catch (error) {
          throw refusal(`clusters pin ${id}: ${error.message}`);
        }
        draft.clusters = [...(draft.clusters ?? []).filter((cluster) => cluster.id !== id), pin];
        return { cluster: id, issuer: options.issuer, jwks: pin.jwks, keys: pin.keys.map(({ kid }) => kid) };
      });
      return print({
        revision: policy.revision,
        changed,
        dryRun: Boolean(options.dryRun),
        cluster: id,
        issuer: pin.issuer,
        maxTokenSeconds: pin.maxTokenSeconds,
        jwks: pin.jwks,
        keys: pin.keys.map(({ kid, alg, notAfter }) => ({ kid, alg, ...(notAfter ? { notAfter } : {}) })),
      });
    },

    /**
     * Registers a workload in one signed revision: the ServiceAccount `<cluster>/<namespace>/<serviceAccount>` of a
     * pinned cluster, the exact workload operations it runs and their scope.
     * @param {string} name - `<cluster>/<namespace>/<serviceAccount>`.
     * @param {object} options - `operations`, `scope`, `dryRun`.
     * @returns {object}
     * @memberof UnderpostAuth
     */
    workloadsAdd(name, options = {}) {
      const [cluster, namespace, serviceAccount, ...rest] = `${name}`.split('/');
      if (rest.length || !serviceAccount) throw refusal('workloads add needs <cluster>/<namespace>/<serviceAccount>');
      const operations = parseList(options.operations);
      const id = workloadIdOf({ cluster, namespace, serviceAccount });
      const { policy, changed } = editPolicy(options, (draft) => {
        draft.workloads = [
          ...(draft.workloads ?? []).filter((workload) => workload.id !== id),
          { id, cluster, namespace, serviceAccount, operations, scope: scopeOfOptions(options), status: 'active' },
        ];
        return { workload: id, operations };
      });
      return print({ revision: policy.revision, changed, dryRun: Boolean(options.dryRun) });
    },

    /**
     * Revokes a registered workload in one signed revision: its token identifies no workload after it.
     * @param {string} name - `<cluster>/<namespace>/<serviceAccount>`.
     * @param {object} options - `reason`, `dryRun`.
     * @returns {object}
     * @memberof UnderpostAuth
     */
    workloadsRevoke(name, options = {}) {
      if (!options.reason) throw refusal('workloads revoke needs --reason <text>');
      const id = `workload:${name}`;
      const { policy, changed } = editPolicy(options, (draft) => {
        const workload = (draft.workloads ?? []).find((entry) => entry.id === id);
        if (!workload) throw refusal(`${id} is no registered workload`);
        Object.assign(workload, { status: 'revoked', revokedAt: new Date().toISOString(), reason: options.reason });
        return { workload: id };
      });
      return print({ revision: policy.revision, changed, dryRun: Boolean(options.dryRun) });
    },

    /**
     * Replaces the login key of an account binding in one signed revision: the binding takes the new key and the old
     * key is revoked when no other binding uses it. The binding never holds two keys.
     * @param {string} id
     * @param {object} options - `node`, `user`, `sshKey`, `dryRun`.
     * @returns {object}
     * @memberof UnderpostAuth
     */
    usersRotateKey(id, options = {}) {
      if (!options.sshKey) throw refusal('users rotate-key needs --ssh-key <key>.pub');
      const { policy, changed } = editPolicy(options, (draft) => {
        const principal = principalById(draft, id);
        if (!principal) throw refusal(`principal ${id} is unknown`);
        const account = accountOf(principal, options);
        if (!account || account.status === 'revoked')
          throw refusal(
            `${id} has no active binding ${options.user}@${options.node}: make it with users add, with no --dry-run`,
          );
        const previous = account.credentialId;
        const { id: credentialId } = credentialOfKey(draft, principal, 'sshKey', options.sshKey);
        if (credentialId === previous) throw refusal(`${options.sshKey} is the key the binding holds`);
        account.credentialId = credentialId;
        const shared = principal.accounts.some(
          (other) => other.credentialId === previous && other.status !== 'revoked',
        );
        if (!shared)
          revokeCredential(
            principal.credentials.find((c) => c.id === previous),
            'rotated',
          );
        return {
          binding: `${account.unixUsername}@${account.nodeId}`,
          from: previous,
          to: credentialId,
          revoked: !shared,
        };
      });
      return print({ principal: id, revision: policy.revision, changed, dryRun: Boolean(options.dryRun) });
    },

    /**
     * Lists the principals, or shows one with its credentials and account bindings.
     * @param {string} [id]
     * @returns {object}
     * @memberof UnderpostAuth
     */
    users(id) {
      const policy = policyForReading();
      if (!policy) throw refusal(`no policy at ${authPaths().policy}`);
      const view = ({ id: principalId, status, accounts = [] }) => ({
        id: principalId,
        type: principalTypeOf(principalId),
        status,
        accounts: accounts.map(({ nodeId, unixUsername, credentialId, grants, privilege, status: state }) => ({
          account: `${unixUsername}@${nodeId}`,
          key: credentialId,
          grants,
          privilege,
          ...(state ? { status: state } : {}),
        })),
        credentials: credentialsOf(policy)
          .filter((credential) => credential.principalId === principalId)
          .map(credentialView),
      });
      if (!id) return print(policy.principals.map(view));
      const principal = principalById(policy, id);
      if (!principal) throw refusal(`principal ${id} is unknown`);
      return print({ ...view(principal), ssh: accessOf(policy, id) });
    },

    /**
     * Lists the Unix accounts of this node against the policy: root, each person and each account the policy names. Every
     * node of the fleet answers it through `wireguard --cmd`.
     * @param {{json?: boolean, field?: string, run?: Function}} options
     * @returns {object[]} {@link accountRowsOf}.
     * @memberof UnderpostAuth
     */
    accountsList({ json, field, run = runCommandSync } = {}) {
      const show = listPrinter({ columns: ACCOUNT_COLUMNS, fields: ['uid'], field, json });
      const { verified, identity } = authContext({ run });
      if (verified.state !== 'verified') throw refusal(policyStateReason(verified));
      if (!identity.nodeId) throw refusal('this machine has no node document in engine-private/deploy/nodes');
      const rows = accountRowsOf({ policy: verified.policy, nodeId: identity.nodeId, facts: accessFactsOf({ run }) });
      show(rows);
      return rows;
    },

    /**
     * Declares a console account, on one node or on every node but the authority, in one signed revision: a login at the
     * machine, with no privilege and no SSH. `auth reconcile` makes it.
     * @param {string} user
     * @param {{node?: string, dryRun?: boolean, masterKey?: string}} [options]
     * @returns {object}
     * @memberof UnderpostAuth
     */
    accountsAdd: (user, options = {}) => changeHostAccount({ user, kind: 'console', options }),

    /**
     * Declares an account that one node, or every node but the authority, removes, in one signed revision. `auth
     * reconcile` removes it; its home stays, owned by root.
     * @param {string} user
     * @param {{node?: string, dryRun?: boolean, masterKey?: string}} [options]
     * @returns {object}
     * @memberof UnderpostAuth
     */
    accountsRetire: (user, options = {}) => changeHostAccount({ user, kind: 'retired', options }),

    /**
     * Gives accounts of this node the passwords of a file: the console accounts and the administrators of the policy.
     * @param {{consoleAccount: string, run?: Function}} options - `consoleAccount`: the file, or `-` for stdin.
     * @returns {object}
     * @memberof UnderpostAuth
     */
    accountsPassword({ consoleAccount, run = runCommandSync } = {}) {
      if (!consoleAccount) throw refusal('auth accounts password needs --console-account <file>');
      if (process.getuid() !== 0) throw refusal('a password change writes system files: run it as root');
      const { verified, identity } = authContext({ run });
      if (verified.state !== 'verified') throw refusal(policyStateReason(verified));
      const logins = loginsOf(fs.readFileSync(consoleAccount === '-' ? 0 : consoleAccount, 'utf8'));
      const { policy } = verified;
      return print({ node: identity.nodeId, changed: setPasswords({ policy, nodeId: identity.nodeId, logins, run }) });
    },

    /**
     * Lists the roles, or shows one with the operations it grants.
     * @param {string} [role]
     * @returns {object}
     * @memberof UnderpostAuth
     */
    roles(role) {
      if (role) {
        if (!ROLES[role]) throw refusal(`role ${role} is unknown: use ${Object.keys(ROLES).join(', ')}`);
        return print({ role, description: ROLES[role], operations: operationsOfRole(role) });
      }
      return print({
        authority: 'the root-workstation authority: implicit, unrestricted, no role',
        roles: Object.entries(ROLES).map(([id, description]) => ({
          id,
          description,
          operations: operationsOfRole(id).length,
        })),
        purposes: Object.entries(CREDENTIAL_PURPOSES).map(([id, { principalTypes }]) => ({ id, principalTypes })),
        privileges: PRIVILEGES,
      });
    },

    /**
     * Prints the operation catalog, or the operations of one domain.
     * @param {string} [domain]
     * @returns {object[]}
     * @memberof UnderpostAuth
     */
    operations(domain) {
      const catalog = operationCatalog().filter((operation) => !domain || operation.domain === domain);
      if (domain && !catalog.length) throw refusal(`domain ${domain} has no operation`);
      return print(catalog);
    },

    /**
     * Prints the decision of one operation for the actor of this process and one target. Records nothing.
     * @param {string} operation
     * @param {{scope?: string|string[]}} options - The target, as `--scope <dimension>=<values>`.
     * @returns {object}
     * @memberof UnderpostAuth
     */
    check(operation, options = {}) {
      if (!OPERATIONS[operation]) throw refusal(`operation ${operation} is unknown: see auth operations list`);
      const context = authContext();
      const scope = scopeOfOptions(options);
      return print({
        ...decide({
          operation,
          scope,
          actor: context.actor,
          executor: {
            nodeRole: context.identity.nodeRole,
            capabilities: context.identity.nodeCapabilities,
            uid: context.identity.uid,
            container: context.identity.container,
          },
          freshness: hostFreshness(context.verified),
        }),
        scope,
        whoami: actorView(context),
      });
    },

    /**
     * Links a credential of the policy to a key of this user, once per host: a `.pub` file uses the SSH agent, another
     * file is the private key. Writes only the local link file.
     * @param {string} id
     * @param {{key: string, dryRun?: boolean}} options
     * @returns {object}
     * @memberof UnderpostAuth
     */
    link(id, options = {}) {
      if (!options.key) throw refusal('link needs --key <file>');
      const policy = policyForReading();
      const credential = credentialsOf(policy).find((entry) => entry.id === id);
      if (!credential) throw refusal(`credential ${id} is unknown`);
      return print(linkLocalCredential({ paths: authPaths(), credential, key: options.key, dryRun: options.dryRun }));
    },

    /**
     * Adds an authority key to the trust anchor of this host, as root: the fingerprint, read on the root workstation,
     * must match.
     * @param {{publicKey: string, fingerprint: string, dryRun?: boolean}} options
     * @returns {object}
     * @memberof UnderpostAuth
     */
    trustInstall(options = {}) {
      if (!options.publicKey || !options.fingerprint)
        throw refusal('trust install needs --public-key <file> and --fingerprint <SHA256:...>');
      return print(
        installTrustAnchor({
          paths: authPaths(),
          publicKey: fs.readFileSync(options.publicKey, 'utf8'),
          fingerprint: options.fingerprint,
          dryRun: options.dryRun,
        }),
      );
    },

    /**
     * Removes an authority key from the trust anchor of this host, as root; the last key stays.
     * @param {{fingerprint: string, dryRun?: boolean}} options
     * @returns {object}
     * @memberof UnderpostAuth
     */
    trustRemove(options = {}) {
      if (!options.fingerprint) throw refusal('trust remove needs --fingerprint <SHA256:...>');
      return print(removeTrustAnchor({ paths: authPaths(), fingerprint: options.fingerprint, dryRun: options.dryRun }));
    },

    /**
     * Stages the successor of the master key: the current authority signs a revision that names it, after the
     * successor proves it can sign. Every host that applies this revision trusts both keys.
     * @param {{successorKey: string, confirmFingerprint: string, dryRun?: boolean, masterKey?: string}} options
     * @returns {object}
     * @memberof UnderpostAuth
     */
    authorityStage(options = {}) {
      if (!options.successorKey) throw refusal('authority stage needs --successor-key <file>');
      const { key, fingerprint } = sshPublicKeyOf(publicKeyText(options.successorKey));
      if (options.confirmFingerprint !== fingerprint)
        throw refusal(`confirm the successor key out of band: --confirm-fingerprint ${fingerprint}`);
      if (!options.dryRun) proveKey({ key: options.successorKey, publicKey: key });
      const { policy } = editPolicy(options, (draft) => {
        if (draft.authority.successor) throw refusal('a successor is staged already: commit it first');
        draft.authority.successor = { id: credentialIdOf('master', 'root', fingerprint), publicKey: key };
        return { successor: fingerprint };
      });
      return print({
        revision: policy.revision,
        successor: fingerprint,
        dryRun: Boolean(options.dryRun),
        next: [
          'commit and push engine-private',
          'run auth reconcile as root on every host',
          'then auth authority commit',
        ],
      });
    },

    /**
     * Commits the staged successor: it signs a revision in which it is the authority key and the old key is retired.
     * The successor key becomes the master key link of this host.
     * @param {{successorKey: string, dryRun?: boolean}} options
     * @returns {object}
     * @memberof UnderpostAuth
     */
    authorityCommit(options = {}) {
      if (!options.successorKey) throw refusal('authority commit needs --successor-key <file>');
      const context = authContext();
      const { key, fingerprint } = sshPublicKeyOf(publicKeyText(options.successorKey));
      const staged = context.verified.policy?.authority?.successor;
      if (!staged || sshPublicKeyOf(staged.publicKey).fingerprint !== fingerprint)
        throw refusal(`${fingerprint} is not the staged successor`);
      const { policy } = editPolicy(
        options,
        (draft) => {
          const retired = draft.authority.credential;
          draft.authority.retired = [
            ...(draft.authority.retired ?? []),
            {
              id: retired.id,
              fingerprint: sshPublicKeyOf(retired.publicKey).fingerprint,
              retiredAt: new Date().toISOString(),
            },
          ];
          draft.authority.credential = { id: staged.id, publicKey: key };
          delete draft.authority.successor;
          return { authority: fingerprint, retired: retired.id };
        },
        { signingKey: options.successorKey, context },
      );
      if (!options.dryRun)
        writeMasterLink(context.verified.paths, { keyPath: nodePath.resolve(options.successorKey), fingerprint });
      return print({ revision: policy.revision, authority: fingerprint, dryRun: Boolean(options.dryRun) });
    },

    /**
     * Applies the verified policy on this host, as root: the applied state and the trust anchor, the root login
     * policy of a node whose root has a service binding, then the account, the `authorized_keys` block and the sudoers
     * file of each binding of this node, then its console and its retired accounts. A key, a sudoers rule or an account
     * the policy does not know is reported, never removed: a node that holds such a key or rule is not converged.
     * @param {{dryRun?: boolean, run?: Function}} options
     * @returns {object} The report. Throws after the report when an account failed.
     * @memberof UnderpostAuth
     */
    reconcile(options = {}) {
      const run = options.run ?? runCommandSync;
      if (process.getuid() !== 0) throw refusal('reconcile writes system files: run it as root');
      const { verified, identity } = authContext({ run });
      if (verified.state !== 'verified') throw refusal(policyStateReason(verified));
      if (!identity.nodeId) throw refusal('this machine has no node document in engine-private/deploy/nodes');
      const authority = !authorityReasons(verified, identity).length;
      const applied = applyPolicyState({ verified, dryRun: options.dryRun, confirm: authority });
      const plan = accessPlan(verified.policy, { executor: verified.paths.executor }).filter(
        ({ node }) => node === identity.nodeId,
      );
      const declared = hostAccountsOf(verified.policy, identity.nodeId);
      const services = plan.filter(({ principalId }) => principalTypeOf(principalId) === 'service');
      const executor = services.length
        ? installExecutor({ paths: verified.paths, engineRoot: process.cwd(), dryRun: options.dryRun, run })
        : null;
      // Before the account scripts: the script of root then reads the effective value of the new policy.
      const rootPolicy = services.some(({ user }) => user === 'root')
        ? (() => {
            const input = rootLoginScript({ consoleAccounts: declared.console, dryRun: options.dryRun });
            const { stdout, stderr } = run('sh', ['-s'], { disableLog: true, silentOnError: true, input });
            const { error } = rootPolicyReportOf(stdout);
            return error && !`${stdout}`.trim() ? `${error}: ${`${stderr}`.trim().slice(-300)}` : error;
          })()
        : '';
      const accounts = plan.map(({ user, principalId, keys, removed, privilege, sudoRule }) => {
        const entry = { user, key: keys[0]?.credentialId ?? null, privilege };
        const script = authorizedKeysScript({ user, principalId, keys, removed, sudoRule, dryRun: options.dryRun });
        try {
          return {
            ...entry,
            ...accessReportOf(run('sh', ['-s'], { disableLog: true, input: script }).stdout),
          };
        } catch (error) {
          return { ...entry, ok: false, error: `${error.stderr || error.message}`.trim().slice(-500) };
        }
      });
      const input = hostAccountsScript({ ...declared, engineRoot: process.cwd(), dryRun: options.dryRun });
      const hostAccounts = hostAccountsReportOf(
        run('sh', ['-s'], { disableLog: true, silentOnError: true, input }).stdout,
      );
      // Root of a node with a service binding takes keys with a forced command only.
      const rootLogin = accounts.find(({ user }) => user === 'root')?.rootLogin;
      const rootForced = !services.some(({ user }) => user === 'root') || rootLogin === 'forced-commands-only';
      const converged =
        accounts.every(
          ({ ok, unmanaged = [], unmanagedSudo = [] }) => ok && !unmanaged.length && !unmanagedSudo.length,
        ) &&
        hostAccounts.ok &&
        executor?.ok !== false &&
        rootForced;
      const report = print({
        node: identity.nodeId,
        revision: verified.policy.revision,
        digest: verified.digest,
        dryRun: Boolean(options.dryRun),
        applied,
        executor,
        ...(rootForced ? {} : { rootLogin: `PermitRootLogin is ${rootLogin ?? 'unknown'}, not forced-commands-only` }),
        ...(rootPolicy ? { rootPolicy } : {}),
        accounts,
        hostAccounts,
        converged,
      });
      const failed = accounts.filter(({ ok }) => !ok);
      if (failed.length)
        throw refusal(`${failed.length} accounts failed: ${failed.map(({ user }) => user).join(', ')}`);
      return report;
    },
  };
}

export default UnderpostAuth;
export {
  SIGNED_DOCUMENTS,
  UnderpostAuth,
  authContext,
  authorizeProcess,
  checkSigner,
  connectionFor,
  executorScript,
  fleetNodes,
  guardInvocation,
  guardProduct,
  hostKeyOptions,
  invocationOperations,
  knownHostsFiles,
  masterKeyOf,
  nodeConfirmation,
  nodeConnection,
  releaseSigners,
  renameNodeBindings,
  signingKeyFor,
  untrustedPath,
};
