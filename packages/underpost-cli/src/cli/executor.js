/**
 * The root-owned executor of a node: the forced command of every service key and the one sudo rule of a service
 * account. It reads one request on stdin. `status` answers who the caller is on this node. Every other action needs a
 * request assertion signed by the login key of the caller's binding (`request-assertion.js`): the executor checks the
 * assertion, the signature and that the request id is new, decides each operation of the action for that binding,
 * records the decision, and runs the action with fixed programs and argument vectors. No shell reads the request.
 * The CLI processes it starts act as the binding of the request, inside its scope, through a delegation that ends with
 * the request.
 * @module packages/underpost-cli/src/cli/executor.js
 * @namespace UnderpostExecutor
 */

import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { headRevision, remoteUrlFactory, runGit } from '@underpostnet/runtime/git';
import { routeLogsToStderr } from '@underpostnet/runtime/logging';
import { runCommand, runCommandSync } from '../server/runtime/process.js';
import { EXECUTOR_SEARCH_PATH, authPaths } from '../server/auth/auth-paths.js';
import {
  DELEGATION_TTL_MS,
  appendDecision,
  confirmPolicyState,
  policyStateReason,
  readAuthPolicy,
  readTrustAnchor,
  recordRequest,
  verifyRequestSignature,
  writeDelegation,
  writeSystemFile,
} from '../server/auth/auth-store.js';
import { AUTH_PROTOCOL, bindingOf, credentialById } from '../server/auth/policy.js';
import { OPERATIONS, catalogDigest } from '../server/auth/operation-registry.js';
import { bindingReasons, decide, hostFreshness } from '../server/auth/authorization.js';
import { assertionReasons } from '../server/auth/request-assertion.js';
import { CONFIRMATION_ENV, confirmationReasons } from '../server/auth/confirmation.js';
import {
  DIAGNOSTICS,
  EGRESS_STATES,
  EXECUTOR_ACTIONS,
  privateReleaseArgv,
  probePath,
  releaseDeployArgv,
  releaseOperationArgv,
} from '../server/auth/executor-actions.js';
import { instanceTargetsOf } from '../server/release/deployment-target.js';
import { receiveImage } from '../server/release/image-import.js';
import {
  CORE_INSTALL_SCRIPT,
  activateCoreEnvironment,
  sealCoreEnvironment,
  stageCoreEnvironment,
} from '../server/release/core-environment.js';
import { readBody } from '../server/auth/request-body.js';
import { acquireHostLock, hostLockName, withHostLock } from '../server/runtime/host-lock.js';
import { fetchFromBundle, receiveSourceBundles } from '../server/git/source-bundle.js';
import { readEdgeContext, readNodeIdentity } from './wireguard.js';
import { UNDERPOST_EDGE } from '@underpostnet/runtime/edge';
import {
  assignWorkerRole,
  issueJoinToken,
  leaveCluster,
  membershipOf,
  removeMember,
  revokeJoinToken,
  runMembershipOperation,
} from '../server/provisioning/cluster-membership.js';
import { lifecycleAction } from '../server/cluster/lifecycle-node.js';

const refusal = (message, code = 3) => Object.assign(new Error(`[executor] ${message}`), { expected: true, code });

/** The text of an error that is no refusal: its stack, then the last output of the command that failed. */
const failureText = (error) =>
  [`[executor] ${error.stack || error}`, `${error.stderr ?? ''}`.trim().slice(-300)].filter(Boolean).join('\n');

/** The longest request line the executor reads. */
const REQUEST_LIMIT = 1024 * 1024;

/** Where the Underpost systemd units of a node live; the status names them. */
const SYSTEMD_UNITS = '/etc/systemd/system';

/**
 * The caller of the executor: the account that `sudo` names (`SUDO_UID`, which sudo sets), else the account of this
 * process (root through a forced command).
 * @param {{env?: object, run?: Function}} [params]
 * @returns {{uid: number, account: string}}
 * @memberof UnderpostExecutor
 */
const callerOf = ({ env = process.env, run = runCommandSync } = {}) => {
  const own = process.getuid();
  if (own !== 0 || !/^\d+$/.test(`${env.SUDO_UID ?? ''}`)) return { uid: own, account: os.userInfo().username };
  const uid = Number(env.SUDO_UID);
  const entry = `${run('getent', ['passwd', `${uid}`], { disableLog: true, silentOnError: true, input: '' }).stdout ?? ''}`;
  const account = entry.split(':')[0];
  if (!account) throw refusal(`uid ${uid} has no account`);
  return { uid, account };
};

/** The one request line on stdin. */
const readRequest = (input) => {
  const line = `${input ?? ''}`.split('\n')[0];
  if (!line || line.length > REQUEST_LIMIT) throw refusal('the request is no line of at most 1 MiB');
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    throw refusal('the request is no JSON');
  }
  if (!request || typeof request !== 'object' || !Object.hasOwn(EXECUTOR_ACTIONS, request.action))
    throw refusal(`action ${request?.action} is not one of ${Object.keys(EXECUTOR_ACTIONS).join(', ')}`);
  return request;
};

/** The environment of a program the executor starts: fixed values and the delegation of the request. */
const childEnv = (requestId) => ({
  PATH: `${nodePath.dirname(process.execPath)}:${EXECUTOR_SEARCH_PATH}`,
  HOME: os.userInfo().homedir,
  LANG: 'C.UTF-8',
  ...(requestId ? { UNDERPOST_AUTH_REQUEST: requestId } : {}),
});

/** The most bytes the stdin of a CLI invocation takes. */
const STDIN_LIMIT = 4 * 1024;

/**
 * Starts a program with an argument vector through the process boundary; its output is the output of the request, and
 * `input` is its stdin.
 */
const startProgram = async ({ command, args, cwd, env, input }) => {
  try {
    await runCommand(command, args, { cwd, env, input, inherit: true, disableLog: true });
  } catch (error) {
    throw refusal(`${command} ${args[0] ?? ''} failed: ${error.message}`, 1);
  }
};

/**
 * The WireGuard key, latest handshake, addresses and peers of this node; empty fields when its tunnel is down. The key of
 * a tunnel that is down is the one of its key file.
 */
const wireguardOf = (run = runCommandSync) => {
  const publicKeyFile = (name) => {
    const file = nodePath.join(UNDERPOST_EDGE.wireguardDir, `${name}.pub`);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '';
  };
  let name = UNDERPOST_EDGE.interfaceName;
  try {
    name = readEdgeContext().interfaceName || name;
  } catch {
    name = UNDERPOST_EDGE.interfaceName;
  }
  const read = (args) => {
    try {
      return `${run('wg', ['show', name, ...args], { disableLog: true, silentOnError: true }).stdout ?? ''}`.trim();
    } catch {
      return '';
    }
  };
  const latest = Math.max(
    0,
    ...read(['latest-handshakes'])
      .split('\n')
      .map((line) => Number(line.split(/\s+/)[1]) || 0),
  );
  let addresses = [];
  try {
    const shown = run('ip', ['-j', '-4', 'addr', 'show', 'dev', name], { disableLog: true, silentOnError: true });
    addresses = JSON.parse(`${shown.stdout || '[]'}`).flatMap(({ addr_info = [] }) =>
      addr_info.map(({ local, prefixlen }) => `${local}/${prefixlen}`),
    );
  } catch {
    addresses = [];
  }
  return {
    interface: name,
    publicKey: read(['public-key']) || publicKeyFile(name) || null,
    latestHandshake: latest ? new Date(latest * 1000).toISOString() : null,
    addresses,
    peers: read(['allowed-ips'])
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [publicKey, ...allowedIps] = line.split(/\s+/);
        return { publicKey, allowedIps: allowedIps.filter((ip) => ip !== '(none)') };
      }),
  };
};

/** The status of this node for a caller. */
const statusOf = ({ verified, identity, caller, binding, engineRoot, paths }) => {
  const credential = binding ? credentialById(verified.policy, binding.credentialId) : null;
  const checkouts = {
    engine: headRevision(engineRoot) || null,
    enginePrivate: headRevision(nodePath.join(engineRoot, 'engine-private')) || null,
  };
  return {
    protocol: AUTH_PROTOCOL,
    nodeId: identity.nodeName,
    nodeRole: identity.role,
    account: caller.account,
    uid: caller.uid,
    binding: binding
      ? {
          principalId: binding.principalId,
          credentialId: binding.credentialId,
          fingerprint: credential?.fingerprint ?? '',
          privilege: binding.privilege,
        }
      : null,
    policy: { state: verified.state, revision: verified.policy?.revision ?? null, digest: verified.digest || null },
    applied: verified.applied
      ? {
          revision: verified.applied.revision,
          checkedAt: verified.applied.checkedAt,
          confirmedAt: verified.applied.confirmedAt ?? null,
        }
      : null,
    catalog: catalogDigest(),
    units: fs.existsSync(SYSTEMD_UNITS)
      ? fs
          .readdirSync(SYSTEMD_UNITS)
          .filter((name) => /^underpost-.*\.service$/.test(name))
          .sort()
      : [],
    checkouts,
    environment: environmentOf({ paths, checkouts }),
    wireguard: wireguardOf(),
    time: new Date().toISOString(),
  };
};

/** Points the origin of a checkout at its repository, with no credential: the pair arrives in bundles. */
const pointOrigin = ({ dir, repository }) => {
  const url = remoteUrlFactory(repository);
  if (runGit(['remote', 'set-url', 'origin', url], { cwd: dir, allowFailure: true }).code !== 0)
    runGit(['remote', 'add', 'origin', url], { cwd: dir });
};

/** Points a checkout at one commit of its branch and drops untracked files. */
const activateCheckout = ({ dir, branch, commit }) => {
  runGit(['checkout', '--quiet', '--force', '-B', branch, commit], { cwd: dir });
  runGit(['branch', '--quiet', `--set-upstream-to=origin/${branch}`], { cwd: dir, allowFailure: true });
  runGit(['clean', '--quiet', '-f', '-d'], { cwd: dir });
  if (headRevision(dir) !== commit) throw refusal(`${dir} does not stand at ${commit}`, 1);
};

/** The deployment set this node activated last: its pair and its Core environment; null when it recorded none. */
const activeSetOf = (paths) => (fs.existsSync(paths.deploymentSet) ? fs.readJsonSync(paths.deploymentSet) : null);

/** The digest of the Core environment this node runs; null when its checkouts left the pair of that environment. */
const environmentOf = ({ paths, checkouts }) => {
  const environment = activeSetOf(paths)?.environment;
  return environment?.engine === checkouts.engine && environment?.enginePrivate === checkouts.enginePrivate
    ? environment.digest
    : null;
};

/** Checks a staged Core environment with its own code: the CLI loads, and the pair holds the catalog and the policy. */
const checkStagedPair = ({ root, args }) => {
  const run = (argv, input = '') =>
    runCommandSync(process.execPath, argv, { cwd: root, env: childEnv(), input, disableLog: true }).stdout;
  run(['bin', '--version']);
  const status = JSON.parse(run(['packages/underpost-cli/bin/exec.js'], '{"action":"status","args":{}}\n'));
  if (status.catalog !== args.catalog)
    throw refusal(`commit ${args.engine.commit} has catalog ${status.catalog}, not ${args.catalog}`, 1);
  if (status.policy.state !== 'verified' || status.policy.digest !== args.policy.digest)
    throw refusal(`commit ${args.enginePrivate.commit} holds no verified policy revision ${args.policy.revision}`, 1);
};

/**
 * Brings this node to one pinned pair from the Git bundles of the request body: it receives and checks both bundles
 * and fetches both commits, stages the Core environment of the pair, installs and checks it there, and only then
 * activates it ({@link activateCoreEnvironment}). Until then the active pair and its dependencies do not change; a
 * failed activation restores them. Then it applies the policy. No GitHub read and no credential is needed, and no
 * product dependency is installed.
 */
const deploymentSet = async ({ args, body, requestId, engineRoot, paths, start, receive = receiveSourceBundles }) => {
  const checkouts = [
    { name: 'enginePrivate', dir: nodePath.join(engineRoot, 'engine-private'), ...args.enginePrivate },
    { name: 'engine', dir: engineRoot, ...args.engine },
  ];
  const lock = await acquireHostLock({ name: hostLockName('deployment-set', engineRoot) });
  if (!lock) throw refusal('another deployment set runs on this node', 1);
  try {
    let received = null;
    try {
      received = await receive({ args, body, requestId });
      for (const checkout of checkouts) {
        pointOrigin(checkout);
        fetchFromBundle({ ...checkout, basis: checkout.bundle.basis, bundle: received.files[checkout.name] });
      }
    } finally {
      if (received) fs.removeSync(received.dir);
    }
    const commits = { engine: args.engine.commit, enginePrivate: args.enginePrivate.commit };
    const previous = Object.fromEntries(checkouts.map(({ name, dir }) => [name, headRevision(dir)]));
    const stage = await stageCoreEnvironment({
      engineRoot,
      commits,
      install: (root) =>
        start({
          command: 'bash',
          args: [nodePath.join(engineRoot, CORE_INSTALL_SCRIPT), engineRoot, root],
          cwd: root,
          env: childEnv(),
        }),
    });
    try {
      checkStagedPair({ root: stage.root, args });
      const { catalog, policy } = args;
      const environment = sealCoreEnvironment({ stage, commits, catalog, policy, env: childEnv() });
      activateCoreEnvironment({
        engineRoot,
        stage,
        switchSources: () => checkouts.forEach(activateCheckout),
        restoreSources: () =>
          checkouts
            .filter(({ name }) => previous[name])
            .forEach((checkout) => activateCheckout({ ...checkout, commit: previous[checkout.name] })),
      });
      writeSystemFile(
        paths.deploymentSet,
        `${JSON.stringify({ at: new Date().toISOString(), previous, target: args, environment }, null, 2)}\n`,
      );
    } finally {
      stage.discard();
    }
    await start({ command: process.execPath, args: ['bin', 'auth', 'reconcile'], cwd: engineRoot, env: childEnv() });
  } finally {
    lock.release();
  }
};

/** The deploy script of one configured instance family of a deployment. */
const instanceScriptOf = ({ engineRoot, deployId, instanceId }) => {
  const target = instanceTargetsOf(deployId, { root: engineRoot }).find((entry) => entry.instanceId === instanceId);
  if (!target?.script) throw refusal(`${deployId} configures no instance ${instanceId} with a deploy script`, 1);
  return target.script;
};

/**
 * Runs the executor for one request.
 * @param {{input: string, body?: AsyncIterable<Buffer>, engineRoot?: string, env?: object, run?: Function,
 *   start?: Function, importImage?: Function, receiveBundles?: Function, now?: Date,
 *   write?: {stdout: Function, stderr: Function, output?: import('node:stream').Writable}}} params - `body`: the bytes
 *   after the request line; `commission`, `image-import`, `release-build` and `deployment-set` read them. `output`: the
 *   binary stream of a `release-build` fetch, stdout by default.
 * @returns {Promise<number>} The exit code: 0 done, 3 refused or denied, 1 failed.
 * @memberof UnderpostExecutor
 */
const runExecutor = async ({
  input,
  body = [],
  engineRoot = process.cwd(),
  env = process.env,
  run = runCommandSync,
  start = startProgram,
  importImage = receiveImage,
  receiveBundles = receiveSourceBundles,
  now = new Date(),
  write = { stdout: (text) => process.stdout.write(text), stderr: (text) => process.stderr.write(text) },
}) => {
  const paths = authPaths({ engineRoot });
  let journal = null;
  try {
    const caller = callerOf({ env, run });
    const request = readRequest(input);
    const verified = readAuthPolicy({ paths, run });
    const identity = readNodeIdentity();
    if (!identity.nodeName) throw refusal('this machine has no node document');
    const binding =
      verified.state === 'verified'
        ? bindingOf(verified.policy, { nodeId: identity.nodeName, unixUsername: caller.account })
        : null;
    if (request.action === 'status') {
      write.stdout(`${JSON.stringify(statusOf({ verified, identity, caller, binding, engineRoot, paths }))}\n`);
      return 0;
    }
    if (verified.state !== 'verified') throw refusal(policyStateReason(verified));
    if (!binding) throw refusal(`${caller.account} on ${identity.nodeName} has no binding`);
    const inactive = bindingReasons(verified, binding, now);
    if (inactive.length) throw refusal(inactive.join('; '));
    if (!(binding.actions ?? []).includes(request.action))
      throw refusal(`${binding.principalId} may not request ${request.action} on ${identity.nodeName}`);
    const contract = EXECUTOR_ACTIONS[request.action];
    const args = request.args ?? {};
    const argProblems = contract.args(args);
    if (argProblems.length) throw refusal(`the arguments are invalid: ${argProblems.join('; ')}`);
    const credential = credentialById(verified.policy, binding.credentialId);
    const { assertion } = request;
    const reasons = assertionReasons(assertion, {
      expected: {
        protocol: AUTH_PROTOCOL,
        nodeId: identity.nodeName,
        unixUsername: caller.account,
        uid: caller.uid,
        principalId: binding.principalId,
        credentialId: binding.credentialId,
        fingerprint: credential.fingerprint,
        policy: { digest: verified.digest },
        catalog: catalogDigest(),
      },
      action: request.action,
      args,
      operations: contract.operations(args, { nodeId: identity.nodeName }),
      now,
    });
    if (reasons.length) throw refusal(`the request is refused: ${reasons.join('; ')}`);
    verifyRequestSignature({ assertion, signature: request.signature, publicKey: credential.publicKey, run });
    recordRequest({ paths, requestId: assertion.requestId, now });

    const actor = { kind: 'account', principalId: binding.principalId, binding, reasons: [] };
    const freshness = hostFreshness(verified);
    const decideAll = (confirmed) =>
      assertion.operations.map(({ operation, scope = {} }) => ({
        ...decide({
          operation,
          scope,
          unclassified: OPERATIONS[operation] ? undefined : `operation ${operation} is not in the catalog`,
          actor,
          executor: { nodeRole: identity.role, capabilities: identity.capabilities },
          freshness,
          now,
          confirmed,
        }),
        scope,
      }));
    let decisions = decideAll([]);
    const needed = decisions.filter(({ confirmation }) => confirmation);
    if (needed.length && args.confirmation) {
      // The CLI process this request starts checks the command line of the confirmation and uses it once.
      const reasons = confirmationReasons({
        confirmation: args.confirmation,
        expected: {
          principalId: binding.principalId,
          nodeId: identity.nodeName,
          policy: { digest: verified.digest },
          catalog: catalogDigest(),
          operations: needed.map(({ operation, scope }) => ({ operation, scope })),
        },
        trustAnchor: readTrustAnchor(paths),
        now,
        run,
      });
      decisions = reasons.length
        ? decisions.map((decision) =>
            decision.confirmation ? { ...decision, reasons: [...decision.reasons, ...reasons] } : decision,
          )
        : decideAll(needed.map(({ operation }) => operation));
    }
    journal = {
      requestId: assertion.requestId,
      action: request.action,
      actor: { kind: 'account', principal: binding.principalId },
      credential: { id: credential.id, fingerprint: credential.fingerprint },
      executor: { uid: process.getuid(), caller: caller.account, node: identity.nodeName, role: identity.role },
      policy: { revision: verified.policy.revision, digest: verified.digest },
      catalog: catalogDigest(),
    };
    for (const decision of decisions)
      appendDecision(
        paths,
        {
          at: now.toISOString(),
          ...journal,
          operation: decision.operation,
          class: decision.class,
          decision: decision.decision,
          reasons: decision.reasons,
          scope: decision.scope,
        },
        { run },
      );
    const denied = decisions.filter(({ decision }) => decision === 'deny');
    if (denied.length) {
      write.stderr(`${JSON.stringify({ authorization: 'denied', request: assertion.requestId, denied })}\n`);
      return 3;
    }

    if (request.action === 'confirm') {
      write.stdout(`${JSON.stringify(confirmPolicyState({ verified, policy: args.policy, now }))}\n`);
    } else if (['commission', 'nfs-root', 'hypervisor'].includes(request.action)) {
      if (request.action === 'hypervisor') {
        // The caller reads the log of a stage from stderr while it runs: stdout has the answer only.
        routeLogsToStderr();
        // A stage completes when its caller is gone: a stop in a package install can break a VM.
        for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
      }
      // The commissioning modules load on demand.
      const { hostStage } = await import('./commissioning.js');
      const answer = await hostStage({
        action: request.action,
        args,
        body,
        authorityKey: verified.policy.authority.credential.publicKey,
        self: identity.nodeName,
        run,
      });
      write.stdout(`${JSON.stringify(answer)}\n`);
    } else if (request.action === 'image-import') {
      const receipt = await importImage({ args, body, requestId: assertion.requestId, nodeId: identity.nodeName });
      write.stdout(`${JSON.stringify(receipt)}\n`);
    } else if (request.action === 'release-build') {
      const { releaseBuildRequest } = await import('./private-release.js');
      const answer = await releaseBuildRequest({ args, body, verified, node: identity.nodeName, output: write.output });
      if (answer) write.stdout(`${JSON.stringify(answer)}\n`);
    } else if (request.action === 'diagnose') {
      await start({ command: 'sh', args: ['-c', DIAGNOSTICS[args.name]], cwd: '/', env: childEnv() });
    } else if (request.action === 'probe') {
      await start({
        command: 'kubectl',
        args: ['get', '--raw', probePath(args)],
        cwd: '/',
        env: childEnv(),
      });
    } else if (request.action === 'cluster-token') {
      const { nodeName, clusterFingerprint, controlPlane, tokenId } = args;
      const systemNamespaces = async () => {
        const { NAMESPACE_RESOURCES } = await import('./namespace.js');
        return Object.values(NAMESPACE_RESOURCES).flatMap(({ role, fixed }) => (role === 'system' ? [fixed] : []));
      };
      const answer = await {
        issue: () => issueJoinToken({ nodeName, clusterFingerprint, controlPlane, run, now }),
        revoke: () => revokeJoinToken({ tokenId, clusterFingerprint, controlPlane, run }),
        role: () => assignWorkerRole({ nodeName, clusterFingerprint, run }),
        remove: async () =>
          removeMember({ nodeName, clusterFingerprint, systemNamespaces: await systemNamespaces(), run }),
      }[args.stage]();
      write.stdout(`${JSON.stringify(answer)}\n`);
    } else if (request.action === 'cluster-member') {
      const { nodeName, clusterFingerprint } = args;
      write.stdout(`${JSON.stringify(membershipOf({ nodeName, clusterFingerprint, run }))}\n`);
    } else if (request.action === 'cluster-lifecycle') {
      const authorityKey = verified.policy.authority.credential.publicKey;
      write.stdout(`${JSON.stringify(await lifecycleAction({ args, body, identity, authorityKey, run }))}\n`);
    } else if (request.action === 'deployment-set') {
      await deploymentSet({
        args,
        body,
        requestId: assertion.requestId,
        engineRoot,
        paths,
        start,
        receive: receiveBundles,
      });
    } else {
      const scope = {};
      for (const entry of assertion.operations)
        for (const [dimension, values] of Object.entries(entry.scope ?? {}))
          scope[dimension] = [...new Set([...(scope[dimension] ?? []), ...values])].sort();
      const end = writeDelegation({
        paths,
        delegation: {
          protocol: AUTH_PROTOCOL,
          requestId: assertion.requestId,
          principalId: binding.principalId,
          nodeId: identity.nodeName,
          unixUsername: binding.unixUsername,
          credentialId: binding.credentialId,
          policy: { revision: verified.policy.revision, digest: verified.digest },
          catalog: catalogDigest(),
          operations: assertion.operations.map(({ operation }) => operation),
          scope,
          issuedAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + DELEGATION_TTL_MS).toISOString(),
        },
      });
      try {
        if (request.action === 'cli') {
          const scratch = args.confirmation ? fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-confirm-')) : '';
          const confirmationFile = scratch ? nodePath.join(scratch, 'confirmation.json') : '';
          try {
            if (confirmationFile) fs.writeJsonSync(confirmationFile, args.confirmation, { mode: 0o600 });
            const { stdinSha256: sha256 } = args;
            const input = sha256
              ? `${await readBody({ body, sha256, limit: STDIN_LIMIT, label: 'the stdin' })}`
              : undefined;
            await start({
              command: process.execPath,
              args: ['bin', ...args.argv],
              cwd: engineRoot,
              input,
              env: {
                ...childEnv(assertion.requestId),
                ...(confirmationFile ? { [CONFIRMATION_ENV]: confirmationFile } : {}),
              },
            });
          } finally {
            if (scratch) fs.removeSync(scratch);
          }
        } else if (request.action === 'egress') {
          await start({
            command: process.execPath,
            args: ['bin', 'ip', EGRESS_STATES[args.state]],
            cwd: engineRoot,
            env: childEnv(assertion.requestId),
          });
        } else if (request.action === 'private-release') {
          // The approval reaches the CLI as a root-only file: no request text becomes a word of its own.
          const scratch =
            args.stage === 'approve' ? fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-approval-')) : '';
          const signatureFile = scratch ? nodePath.join(scratch, 'plan.json.sig') : '';
          try {
            if (signatureFile) fs.writeFileSync(signatureFile, args.signature, { mode: 0o600 });
            await start({
              command: process.execPath,
              args: ['bin', ...privateReleaseArgv(args, signatureFile)],
              cwd: engineRoot,
              env: childEnv(assertion.requestId),
            });
          } finally {
            if (scratch) fs.removeSync(scratch);
          }
        } else if (request.action === 'release-deploy') {
          await start({
            command: process.execPath,
            args: ['bin', ...releaseDeployArgv(args)],
            cwd: engineRoot,
            env: childEnv(assertion.requestId),
          });
        } else if (request.action === 'release-operation') {
          await start({
            command: process.execPath,
            args: ['bin', ...releaseOperationArgv(args)],
            cwd: engineRoot,
            env: childEnv(assertion.requestId),
          });
        } else if (request.action === 'cluster-join') {
          // A request whose connection ended can still install packages: the next one waits for it.
          await withHostLock(
            { name: hostLockName('cluster-join', engineRoot), label: 'the membership operation of this node' },
            async () => {
              if (args.operation === 'leave-worker') {
                const { default: UnderpostCluster } = await import('./cluster.js');
                await leaveCluster({ reset: () => UnderpostCluster.API.safeResetKubeadm() });
              } else
                await runMembershipOperation({ args, body, engineRoot, start, env: childEnv(assertion.requestId) });
            },
          );
        } else if (request.action === 'deploy-instance')
          await start({
            command: 'bash',
            args: [instanceScriptOf({ engineRoot, ...args })],
            cwd: engineRoot,
            env: {
              ...childEnv(assertion.requestId),
              DEPLOY_ENV: args.environment,
              RELEASE_ID: args.releaseId,
              RUN_QUIET_CI: 'github',
              ...(args.sourceChannel ? { DEPLOY_SOURCE_CHANNEL: args.sourceChannel } : {}),
              ...(args.replicas ? { REPLICAS: `${args.replicas}` } : {}),
            },
          });
        else
          await start({
            command: 'bash',
            args: ['deploy/target.sh', args.deployId, args.operation],
            cwd: engineRoot,
            env: {
              ...childEnv(assertion.requestId),
              DEPLOY_ENV: args.environment,
              DEPLOYMENT_ID: args.deploymentId,
              RUN_QUIET_CI: 'github',
              ...(args.sourceChannel ? { DEPLOY_SOURCE_CHANNEL: args.sourceChannel } : {}),
              ...(args.replicas ? { REPLICAS: `${args.replicas}` } : {}),
            },
          });
      } finally {
        end();
      }
    }
    appendDecision(paths, { at: new Date().toISOString(), ...journal, outcome: 'completed' }, { run });
    return 0;
  } catch (error) {
    if (journal) appendDecision(paths, { at: new Date().toISOString(), ...journal, outcome: 'failed' }, { run });
    write.stderr(`${error.expected ? error.message : failureText(error)}\n`);
    return error.expected ? (error.code ?? 3) : 1;
  }
};

export { callerOf, runExecutor };
