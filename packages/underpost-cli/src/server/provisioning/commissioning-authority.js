/**
 * The authority side of a commissioning: the signed plan and the enrollment of the node. A plan directory holds
 * public data only; the one-time commissioning key stays beside it, in the state root of the authority. The
 * enrollment proves the route to the node, reaches it with that key, checks the proof of its boot and pins its host
 * keys: from the install evidence of an `iso-ram` node, from the persistent NFS state of a `chroot-container` node.
 * Then one pipeline for both types sends the source pair of the plan and passes each later stage only with what the
 * node and the control plane report through their executors. The authority signs the final report. Each run compares
 * the live node with the record and changes only what differs; a worker can leave its cluster and join it again.
 * @module packages/underpost-cli/src/server/provisioning/commissioning-authority.js
 * @namespace CommissioningAuthority
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { runCommand, runCommandSync } from '@underpostnet/runtime/process';
import { SSH_KEEP_ALIVE } from '../auth/request-client.js';
import { canonicalJson } from '../runtime/canonical-json.js';
import { withOutputStatus } from '../runtime/progress.js';
import { signReleaseFile } from '../release/private-release-manifest.js';
import {
  COMMISSIONING_NAMESPACE,
  PLAN_FILES,
  commissioningPlanDigest,
  bootProofOf,
  commissioningPathsOf,
  commissioningPlanOf,
  readCommissioningPlan,
  writeCommissioningPlan,
} from './commissioning-plan.js';
import {
  ENROLLMENT_STAGES,
  blockStage,
  commissioningReportOf,
  failStage,
  newCommissioningRecord,
  nextStage,
  passStage,
  readCommissioningRecord,
  skipStage,
  stageEvidence,
  withdrawStage,
  writeCommissioningRecord,
} from './commissioning-record.js';
import { provisioningSpecProblems } from './node-provisioning-spec.js';
import { pinnedSsh, scanHostKey } from './commissioning-controller.js';
import { NODE_STATE, machineIdOf, rootfsManifestDigest, stateConfigOf } from './nfs-root.js';
import { joinEndpointProblems, joinVersionsOf } from './cluster-membership.js';

/** How long a node can take to reach a state, the time between two reads, and between two lines of one reason. */
const CONVERGE_LIMIT_MS = 10 * 60 * 1000;
const CONVERGE_POLL_MS = 5 * 1000;
const CONVERGE_REPORT_MS = 30 * 1000;

/** The stages the authority passes for each workflow type, in order. */
const AUTHORITY_STAGES = Object.freeze({
  'iso-ram': Object.freeze(['first-boot-verified', ...ENROLLMENT_STAGES]),
  'chroot-container': Object.freeze(['nfs-state-verified', 'node-bootstrap-authenticated', ...ENROLLMENT_STAGES]),
});

/** The least CPUs and memory of a worker node. */
const WORKER_MINIMUM = Object.freeze({ cpus: 2, memoryBytes: 1700 * 1024 ** 2 });

/** The free bytes a node keeps beside the two bundles of its first pair, which it holds twice while it fetches. */
const BUNDLE_RESERVE = 1024 * 1024 * 1024;

/** What the engine checkout of a node needs to install beside a tree that it holds: free bytes and free inodes. */
const ENGINE_FREE = Object.freeze({ bytes: 4 * 1024 ** 3, inodes: 150_000 });

/** The bootstrap tokens one join can use: a token that expired in its join is replaced. */
const JOIN_TOKENS = 2;

/** The longest age of a WireGuard handshake that proves the tunnel of a node. */
const HANDSHAKE_MAX_AGE_MS = 180 * 1000;

const refusal = (message) => Object.assign(new Error(`[commissioning] ${message}`), { expected: true });

/**
 * Seals the console logins of a node with the session token, which only its boot medium holds: the plan directory
 * goes to the machine over HTTP. `install_main` of the installer library opens them.
 * @param {{logins: Array<{user: string, hash: string}>, token: string, run?: Function}} params - `hash`: a SHA-512
 *   crypt hash.
 * @returns {string}
 * @memberof CommissioningAuthority
 */
const sealedLogins = ({ logins, token, run = runCommandSync }) => {
  const sealed = run('openssl', ['enc', '-aes-256-cbc', '-pbkdf2', '-a', '-pass', 'env:UNDERPOST_SESSION_TOKEN'], {
    env: { ...process.env, UNDERPOST_SESSION_TOKEN: token },
    input: logins.map(({ user, hash }) => `${user}:${hash}\n`).join(''),
    silentOnError: true,
    disableLog: true,
  });
  if (sealed.code !== 0) throw refusal(`openssl did not seal the console logins: ${`${sealed.stderr}`.trim()}`);
  return `${sealed.stdout}`;
};

/**
 * Makes, signs and records a plan: a one-time commissioning key, the plan directory and its `planned` stage. The
 * plan of an NFS root records `rootfs-built` with the signed manifest of its release.
 * @param {{spec: object, artifacts: object, controller: {nodeId: string, address: string, bootUrl: string,
 *   publicKey: string}, network: object, authority: string, logins?: Array<{user: string, hash: string}>,
 *   signingKey: string, root: string, lifetimeMs?: number, now?: Date, run?: Function}} params -
 *   `artifacts`: the texts of the plan artifacts but `console`; `logins`: the console logins of an installed node,
 *   for {@link sealedLogins}; `root`: the commissioning directory of the state root; `signingKey`: the master key.
 * @returns {{planId: string, directory: string, key: string, digest: string}}
 * @memberof CommissioningAuthority
 */
const createCommissioningPlan = ({
  spec,
  artifacts: texts,
  logins = [],
  controller,
  network,
  authority,
  signingKey,
  root,
  lifetimeMs,
  now = new Date(),
  run = runCommandSync,
}) => {
  const problems = provisioningSpecProblems(spec);
  if (problems.length) throw refusal(`${spec.identity.nodeId} cannot be commissioned: ${problems.join('; ')}`);
  // The session token goes on the boot medium only: the install evidence proves the boot with it.
  const token = crypto.randomBytes(32).toString('hex');
  const artifacts = spec.rootfs ? texts : { ...texts, console: sealedLogins({ logins, token, run }) };
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const scratch = fs.mkdtempSync(nodePath.join(root, '.key-'));
  try {
    const scratchKey = nodePath.join(scratch, 'commissioning_ed25519');
    const made = run(
      'ssh-keygen',
      ['-q', '-t', 'ed25519', '-N', '', '-C', `underpost:commissioning:${spec.identity.nodeId}`, '-f', scratchKey],
      { silentOnError: true, disableLog: true },
    );
    if (made.code !== 0) throw refusal(`ssh-keygen made no commissioning key: ${`${made.stderr}`.trim()}`);
    const plan = commissioningPlanOf({
      spec,
      controller,
      network,
      authority,
      commissioningKey: fs.readFileSync(`${scratchKey}.pub`, 'utf8'),
      artifacts,
      ...(lifetimeMs ? { lifetimeMs } : {}),
      now,
    });
    const paths = commissioningPathsOf({ root, nodeId: plan.nodeId, planId: plan.planId });
    fs.mkdirSync(paths.base, { recursive: true, mode: 0o700 });
    const { digest } = writeCommissioningPlan({ directory: paths.plan, plan, artifacts, key: signingKey, run });
    fs.renameSync(scratchKey, paths.key);
    fs.renameSync(`${scratchKey}.pub`, `${paths.key}.pub`);
    fs.writeFileSync(paths.token, `${token}\n`, { flag: 'wx', mode: 0o600 });
    let record = passStage(
      newCommissioningRecord({ ...plan, digest }),
      'planned',
      {
        specDigest: plan.specDigest,
        provenance: spec.provenance,
        artifacts: plan.artifacts,
        workflowId: plan.workflowId,
        ...(plan.approval.storage ? { storage: plan.approval.storage } : { rootfs: plan.rootfs }),
        trustProfile: spec.workflow.trustProfile,
        expiresAt: plan.expiresAt,
      },
      { actor: 'authority', now },
    );
    if (plan.workflowType === 'chroot-container') {
      const manifest = JSON.parse(artifacts.rootfs);
      record = passStage(
        record,
        'rootfs-built',
        {
          releaseId: manifest.releaseId,
          manifestDigest: rootfsManifestDigest(manifest),
          image: manifest.image,
          boot: manifest.boot,
          tree: manifest.tree,
          builtAt: manifest.builtAt,
        },
        { actor: 'authority', now },
      );
    }
    writeCommissioningRecord(nodePath.join(paths.plan, PLAN_FILES.record), record);
    return { planId: plan.planId, directory: paths.plan, key: paths.key, digest };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
};

/** The pipe of `enroll`: tar reads the request and the bundles, ssh sends them; the positional arguments name both. */
const ENROLL_PIPE =
  'set -o pipefail; dir=$1; shift; tar -c -h --owner=0 --group=0 -C "$dir" enroll.json engine.bundle enginePrivate.bundle | ssh "$@"';

/**
 * Streams `enroll.json` and the bundles to the `enroll` request of a node, and shows the steps the node reports on
 * stderr. The answer comes on stdout.
 */
const enrollStream = async ({ nodeId, target, keyPath, knownHosts, request, files, run = runCommand, write, show }) => {
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-enroll-'));
  try {
    fs.writeFileSync(nodePath.join(scratch, 'enroll.json'), canonicalJson(request), { mode: 0o600 });
    for (const [name, file] of Object.entries(files)) fs.symlinkSync(file, nodePath.join(scratch, `${name}.bundle`));
    const ssh = [
      '-i',
      keyPath,
      '-o',
      'IdentitiesOnly=yes',
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      `UserKnownHostsFile=${knownHosts}`,
      '-o',
      'LogLevel=ERROR',
      ...SSH_KEEP_ALIVE,
      '-T',
      '-p',
      `${target.port}`,
      `root@${target.host}`,
      'enroll',
    ];
    return await withOutputStatus({
      label: `enroll on ${nodeId}`,
      write,
      show,
      work: (copy) =>
        run('bash', ['-c', ENROLL_PIPE, 'enroll', scratch, ...ssh], {
          env: { ...process.env, SSH_AUTH_SOCK: '' },
          silentOnError: true,
          disableLog: true,
          onOutput: (name, text) => name === 'stderr' && copy(name, text),
        }),
    });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
};

const parsed = (result, request) => {
  if (result.code !== 0) throw refusal(`${request} was refused: ${`${result.stderr}`.trim().slice(-500)}`);
  try {
    return JSON.parse(`${result.stdout}`.trim().split('\n').at(-1));
  } catch {
    throw refusal(`${request} answered no JSON`);
  }
};

/**
 * Why the runtime of a node cannot run a worker of the cluster; empty when it can.
 * @param {object} runtime - The `runtime` of the `status` answer.
 * @param {object} spec - The spec of the plan.
 * @returns {string[]}
 * @memberof CommissioningAuthority
 */
const runtimeProblems = (runtime, spec) => {
  const problems = [];
  const need = (condition, problem) => condition || problems.push(problem);
  need(
    runtime?.architecture === spec.os.architecture,
    `the node runs ${runtime?.architecture}, not ${spec.os.architecture}`,
  );
  need(
    !spec.hardware.model || `${runtime?.model}`.startsWith(spec.hardware.model),
    `the node is a ${runtime?.model || 'machine of no model'}, not a ${spec.hardware.model}`,
  );
  need(runtime?.cpus >= WORKER_MINIMUM.cpus, `the node has ${runtime?.cpus} CPUs, fewer than ${WORKER_MINIMUM.cpus}`);
  need(runtime?.memoryBytes >= WORKER_MINIMUM.memoryBytes, `the node has ${runtime?.memoryBytes} bytes of memory`);
  need(runtime?.swapBytes === 0, 'the node has swap: the kubelet runs with none');
  need(runtime?.cgroup === 'cgroup2fs', `the node mounts ${runtime?.cgroup} at /sys/fs/cgroup, not cgroup v2`);
  need(
    runtime?.rootFsType === (spec.rootfs ? 'nfs' : 'xfs'),
    `the root of the node is ${runtime?.rootFsType}, not ${spec.rootfs ? 'its NFS root' : 'its installed disk'}`,
  );
  return problems;
};

/**
 * Why the persistent state of an NFS-root node is not the one of its plan; empty when it is: the directory of this node
 * on its NFS target, with each identity path on NFS, each runtime path in the runtime image, and the SSH host key of the
 * node in it.
 * @param {object} status - The `status` answer of the commissioning key.
 * @param {object} spec - The spec of the plan.
 * @returns {string[]}
 * @memberof CommissioningAuthority
 */
const nfsStateProblems = (status, spec) => {
  const { state } = status;
  if (!state) return ['the node has no persistent state'];
  const expected = stateConfigOf(spec);
  const problems = [];
  const need = (condition, problem) => condition || problems.push(problem);
  const source = `${expected.server}:${expected.path}`;
  need(state.source === source, `the state is on ${state.source || 'nothing'}, not on ${source}`);
  need(state.nodeId === expected.nodeId, `the state is of ${state.nodeId}`);
  need(state.layout === expected.layout, `the state has layout ${state.layout}, not ${expected.layout}`);
  const mounted = (paths, type) => {
    for (const path of paths)
      need(state.mounts?.[path] === type, `/${path} is on ${state.mounts?.[path] || 'nothing'}, not on ${type}`);
  };
  mounted(NODE_STATE.identityPaths, 'nfs');
  mounted(NODE_STATE.runtimePaths, NODE_STATE.runtimeFsType);
  need(state.hostKeyInState === true, 'the SSH host key is not in the state');
  need(status.machineId === machineIdOf(expected.nodeId), `the machine id is ${status.machineId || 'absent'}`);
  return problems;
};

/**
 * Why the first-boot status of a node is not the system of its plan; empty when it is.
 * @param {object} status - The `status` answer of the commissioning key.
 * @param {{plan: object, digest: string, hostKeys: string[], address: string}} expected - `address`: the management
 *   address of the node.
 * @returns {string[]}
 * @memberof CommissioningAuthority
 */
const firstBootProblems = (status, { plan, digest, hostKeys, address }) => {
  const { spec } = plan;
  const problems = [];
  const need = (condition, problem) => condition || problems.push(problem);
  need(status.planDigest === digest && status.planId === plan.planId, 'the node holds another plan');
  need(status.hostname === spec.identity.hostname, `the hostname is ${status.hostname}`);
  need(
    status.os?.id === 'rocky' && `${status.os?.versionId}` === spec.os.release,
    `the node runs ${status.os?.id} ${status.os?.versionId}, not rocky ${spec.os.release}`,
  );
  const selinux = spec.system.selinux === 'enforcing' ? 'Enforcing' : 'Disabled';
  need(status.selinux === selinux, `SELinux is ${status.selinux || 'unknown'}, not ${selinux}`);
  need(status.firewalld === 'active', `firewalld is ${status.firewalld || 'unknown'}`);
  need(status.sshd?.passwordauthentication === 'no', 'sshd takes passwords');
  need(status.sshd?.kbdinteractiveauthentication === 'no', 'sshd takes keyboard-interactive logins');
  need(status.sshd?.allowtcpforwarding === 'no', 'sshd forwards TCP');
  need(status.sshd?.permitrootlogin === 'forced-commands-only', `root logs in with ${status.sshd?.permitrootlogin}`);
  need(`${status.sshd?.port}` === `${spec.ssh.port}`, `sshd listens on ${status.sshd?.port}`);
  const cidr = `${address}/${`${plan.network.subnet.cidr}`.split('/')[1]}`;
  need((status.addresses ?? []).includes(cidr), `the node has no management address ${cidr}`);
  need(canonicalJson([...(status.hostKeys ?? [])].sort()) === canonicalJson([...hostKeys].sort()), 'other host keys');
  need(`${status.node}`.startsWith(`v${spec.system.modules[0]?.split(':')[1]}.`), `Node.js is ${status.node}`);
  problems.push(...runtimeProblems(status.runtime, spec));
  return problems;
};

/**
 * The route of this host to an address, from `ip -j route get`: the device and the source address it sends from.
 * @param {string} address
 * @param {Function} [run]
 * @returns {{device: string, source: string}}
 * @memberof CommissioningAuthority
 */
const routeOf = (address, run = runCommandSync) => {
  const result = run('ip', ['-j', 'route', 'get', address], { silentOnError: true, disableLog: true });
  if (result.code !== 0) throw refusal(`this host has no route to ${address}`);
  const [route = {}] = JSON.parse(`${result.stdout || '[]'}`);
  return { device: route.dev ?? '', source: route.prefsrc ?? '' };
};

/** Why the tunnel of a node is not the tunnel of its spec; empty when it is. */
const tunnelProblems = (wireguard, { spec, nodeKey, peerKey, now }) => {
  const problems = [];
  if (!wireguard.publicKey || wireguard.publicKey !== nodeKey)
    problems.push(`the tunnel key of the node is ${wireguard.publicKey || 'none'}, not the key it made at enrollment`);
  if (peerKey !== nodeKey) problems.push(`peer ${spec.wireguard.peerId} of the topology holds another key`);
  if (!(wireguard.addresses ?? []).some((cidr) => cidr.split('/')[0] === spec.wireguard.address))
    problems.push(`the tunnel has no address ${spec.wireguard.address}`);
  const hub = (wireguard.peers ?? []).find(({ publicKey }) => publicKey === spec.wireguard.hubPublicKey);
  if (!hub?.allowedIps?.length) problems.push('the tunnel has no hub peer with allowed IPs');
  if (!(now.getTime() - Date.parse(wireguard.latestHandshake ?? '') <= HANDSHAKE_MAX_AGE_MS))
    problems.push('the tunnel has no handshake in the last 180 seconds');
  return problems;
};

/** Why a node is no ready member of its cluster; empty when it is. */
const memberProblems = ({ present, ready, message }, nodeName) => {
  if (!present) return [`${nodeName} is no member of the cluster`];
  return ready ? [] : [`${nodeName} is not Ready${message ? `: ${message}` : ''}`];
};

/**
 * Runs the authority stages of a plan from the stage its record waits for. A stage that waits for the operator records
 * `blocked` with its reason and stops; a stage that fails verification fails the record. A run of a ready record checks
 * the live node again and puts it in service again; a member that the cluster lost joins again.
 * @param {object} params
 * @param {string} params.directory - The plan directory, with the record of the controller.
 * @param {string} params.authorityKey - The public key of the authority.
 * @param {string} params.signingKey - The master key: it signs the final report.
 * @param {string} params.commissioningKey - The private key file of the one-time commissioning key.
 * @param {string} params.bootTokenFile - The session token of the boot; it goes once the proof holds.
 * @param {() => Promise<string>} [params.stateFailure] - Why an NFS-root node does not answer, from its NFS target.
 * @param {(hostKeys: string[]) => void} params.pinHostKeys - Writes the host keys into the node document.
 * @param {() => Promise<void>} [params.markInService] - Puts the node in service, at the outcome `ready`.
 * @param {() => Promise<object>} params.executorStatus - The status of the node through its executor, over its
 *   management address: the hub filter closes SSH over the tunnel to a workstation.
 * @param {() => Promise<{args: object, files: string[], cleanup: Function}>} params.bundles - The first pair.
 * @param {string} [params.peerWireguardKey] - The public key of the peer of the node in the topology.
 * @param {((publicKey: string) => Promise<void>|void)|null} [params.registerPeer] - Writes the key the node made to its peer in
 *   the topology, after the operator approved the hub change.
 * @param {() => {engine: string, enginePrivate: string, policyDigest: string}} [params.expectedPair] - Reads the pair
 *   of the fleet the node must hold; the pair of the plan by default.
 * @param {object} [params.cluster] - The typed cluster operations: `membership` (with the facts of the cluster),
 *   `issue`, `join`, `revoke`, and `managementHostOf` (the management address of a node).
 * @param {Function} [params.sleep] - Waits a number of milliseconds.
 * @param {Function} [params.route] - {@link routeOf}.
 * @param {Function} [params.ssh] - {@link pinnedSsh}.
 * @param {Function} [params.scan] - {@link scanHostKey}: the host key of an NFS-root node.
 * @param {Function} [params.stream] - {@link enrollStream}.
 * @param {Function} [params.log]
 * @param {(line: string) => void} [params.progress] - Takes a line when the reason of a wait changes.
 * @param {Function} [params.now]
 * @param {Function} [params.run] - Signs the report.
 * @returns {Promise<{record: object, waiting: string}>} `waiting`: why the next stage is blocked.
 * @memberof CommissioningAuthority
 */
const runAuthorityStages = async ({
  directory,
  authorityKey,
  signingKey,
  commissioningKey,
  bootTokenFile,
  stateFailure = async () => 'power on the node',
  pinHostKeys,
  markInService = async () => {},
  executorStatus,
  bundles,
  peerWireguardKey = '',
  registerPeer = null,
  expectedPair = null,
  cluster = null,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  route = routeOf,
  ssh = pinnedSsh,
  scan = scanHostKey,
  stream = enrollStream,
  log = () => {},
  progress = () => {},
  now = () => new Date(),
  run,
}) => {
  const { plan, digest } = readCommissioningPlan({ directory, authorityKey, now: new Date(0) });
  const { spec } = plan;
  const stages = AUTHORITY_STAGES[plan.workflowType];
  const file = nodePath.join(directory, PLAN_FILES.record);
  let record = readCommissioningRecord(file, { ...plan, digest });
  if (record.state === 'recovery-required') throw refusal(`the record of ${plan.planId} is ${record.state}`);
  // The lifetime of a plan ends its one-time credentials: an enrolled node has its own identity.
  if (!stageEvidence(record, 'identity-enrolled')) readCommissioningPlan({ directory, authorityKey, now: now() });
  if (record.state !== 'ready' && !stages.includes(nextStage(record)))
    throw refusal(`the record waits for ${nextStage(record)}: copy the record of the controller here first`);
  const actor = { actor: 'authority' };
  const write = (next) => {
    record = next;
    writeCommissioningRecord(file, record);
  };
  const pass = (stage, evidence) => {
    write(passStage(record, stage, evidence, { ...actor, now: now() }));
    log(stage, evidence);
  };
  const block = (stage, reason) => {
    write(blockStage(record, stage, reason, { ...actor, now: now() }));
    return { record, waiting: reason };
  };
  const fail = (stage, reason) => {
    write(failStage(record, stage, reason, { ...actor, now: now() }));
    return refusal(`${stage} failed: ${reason}`);
  };
  // The host keys of an install come from its evidence, those of an NFS root from its persistent state.
  let hostKeys =
    stageEvidence(record, plan.workflowType === 'iso-ram' ? 'installed' : 'nfs-state-verified')?.hostKeys ?? [];
  // A fixed address is in the plan; a dynamic one is the lease the controller recorded.
  const address = spec.network.address || stageEvidence(record, 'management-address-observed')?.address || '';
  const target = { host: address, port: spec.ssh.port };
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-enroll-'));
  const knownHosts = nodePath.join(scratch, 'known_hosts');
  const hostName = target.port === 22 ? target.host : `[${target.host}]:${target.port}`;
  const trust = (keys) =>
    fs.writeFileSync(knownHosts, keys.map((key) => `${hostName} ${key}\n`).join(''), { mode: 0o600 });
  trust(hostKeys);
  const request = (command) =>
    parsed(ssh({ ...target, keyPath: commissioningKey, knownHosts, command }), `${command} of ${plan.nodeId}`);
  // The one-time key takes the authority address only: the route must send from it.
  const routeFrom = (stage) => {
    const path = route(target.host);
    if (path.source !== plan.authority.address)
      throw fail(
        stage,
        `this host reaches ${target.host} from ${path.source || 'no address'}, not ${plan.authority.address}`,
      );
    return path;
  };
  const sessionToken = () => {
    if (!fs.existsSync(bootTokenFile))
      throw refusal(`the session token of ${plan.planId} is missing or used: make a new plan`);
    return fs.readFileSync(bootTokenFile, 'utf8').trim();
  };
  const sameProof = (shown, proof) =>
    `${shown}`.length === proof.length && crypto.timingSafeEqual(Buffer.from(`${shown}`), Buffer.from(proof));
  // The token is used once: the rename is the one consumption a second enrollment cannot repeat.
  const consumeToken = () => {
    const consumed = `${bootTokenFile}.consumed`;
    try {
      fs.renameSync(bootTokenFile, consumed);
    } catch {
      throw refusal(`the session token of ${plan.planId} was used by another enrollment`);
    }
    return consumed;
  };
  /** Reads what is missing until nothing is, or the limit ends the wait. */
  const converge = async (missingOf) => {
    const started = now().getTime();
    let shown = { text: '', at: started };
    for (;;) {
      const missing = await missingOf();
      const at = now().getTime();
      if (!missing.length || at - started >= CONVERGE_LIMIT_MS) return missing;
      const text = missing.join('; ');
      if (text !== shown.text || at - shown.at >= CONVERGE_REPORT_MS) {
        progress(`waits (${Math.round((at - started) / 1000)} s): ${text}`);
        shown = { text, at };
      }
      await sleep(CONVERGE_POLL_MS);
    }
  };
  const { controlPlane: via, kubernetesNodeName: nodeName, fingerprint: clusterFingerprint } = spec.cluster;
  const member = { via, nodeName, clusterFingerprint };
  const hasMembership = spec.cluster.operation !== 'none';
  /** What the node misses to be in service, with the evidence of the last read. */
  let service = {};
  const serviceProblems = async () => {
    const { wireguard = {} } = await executorStatus();
    const nodeKey = stageEvidence(record, 'identity-enrolled').wireguardPublicKey;
    const problems = tunnelProblems(wireguard, { spec, nodeKey, peerKey: peerWireguardKey, now: now() });
    const membership = hasMembership ? await cluster.membership(member) : null;
    if (membership) problems.push(...memberProblems(membership, nodeName));
    service = { handshake: wireguard.latestHandshake ?? '', readySince: membership?.readySince ?? '' };
    return problems;
  };
  /** Signs the final report of the record, once for each time the record is ready. */
  const signReport = (outcome) => {
    const reportFile = nodePath.join(directory, PLAN_FILES.report);
    const files = [reportFile, `${reportFile}.sig`];
    const { digest: recordDigest } = record.entries.at(-1);
    if (
      files.every((path) => fs.existsSync(path)) &&
      JSON.parse(fs.readFileSync(reportFile, 'utf8')).recordDigest === recordDigest
    )
      return;
    for (const path of files) fs.rmSync(path, { force: true });
    const report = commissioningReportOf(record, { now: now(), outcome });
    fs.writeFileSync(reportFile, canonicalJson(report), { flag: 'wx', mode: 0o644 });
    signReleaseFile({ file: reportFile, key: signingKey, namespace: COMMISSIONING_NAMESPACE, ...(run ? { run } : {}) });
    log('report', { digest: commissioningPlanDigest(report) });
  };
  /**
   * The answer of a node that enrolled in a run that lost it: the node removed the commissioning key, and its executor
   * answers with the key it made. Null when the node still takes the commissioning key.
   */
  const enrolledAnswer = async () => {
    if (ssh({ ...target, keyPath: commissioningKey, knownHosts, command: 'status' }).code === 0) return null;
    const status = await executorStatus().catch(() => null);
    if (status?.nodeId !== plan.nodeId || !status.wireguard?.publicKey) return null;
    progress('the node enrolled in an earlier run: its executor gives the evidence');
    return { ...status.checkouts, wireguard: { publicKey: status.wireguard.publicKey } };
  };
  /** Sends the source pair of the plan to the node, which enrolls with it. */
  const enrollNode = async () => {
    const { free, engine } = request('space');
    if (!engine)
      throw refusal(
        `the system of ${plan.nodeId} is older than this checkout: give it a new plan, with a new install or a new release`,
      );
    if (!(engine.free >= ENGINE_FREE.bytes && engine.inodes >= ENGINE_FREE.inodes))
      throw refusal(
        `the engine directory of ${plan.nodeId} has ${engine.free} bytes and ${engine.inodes} inodes free: it needs ` +
          `${ENGINE_FREE.bytes} and ${ENGINE_FREE.inodes}`,
      );
    const pair = await bundles();
    try {
      const need = pair.files.reduce((sum, path) => sum + fs.statSync(path).size, 0);
      if (!(free >= 2 * need + BUNDLE_RESERVE))
        throw refusal(`${plan.nodeId} has ${free} bytes free: its first pair needs ${2 * need + BUNDLE_RESERVE}`);
      const files = { engine: pair.files[0], enginePrivate: pair.files[1] };
      const bundle = (name) => ({ size: pair.args[name].bundle.size, sha256: pair.args[name].bundle.sha256 });
      return parsed(
        await stream({
          nodeId: plan.nodeId,
          target,
          keyPath: commissioningKey,
          knownHosts,
          request: { bundles: { engine: bundle('engine'), enginePrivate: bundle('enginePrivate') } },
          files,
        }),
        `enroll of ${plan.nodeId}`,
      );
    } finally {
      pair.cleanup();
    }
  };
  /**
   * Joins a prepared node with a new bootstrap token, which it revokes. A join whose token expired gets one more.
   * @returns {Promise<{tokenId: string, expiresAt: string}>} The token of the join, without its secret.
   */
  const joinWithToken = async (join) => {
    const controlPlane = join.operation === 'join-control-plane';
    for (let used = 1; ; used += 1) {
      const token = await cluster.issue({ ...member, controlPlane });
      try {
        await cluster.join({ ...join, token });
        return { tokenId: token.tokenId, expiresAt: token.expiresAt };
      } catch (error) {
        if (used === JOIN_TOKENS || !(now().getTime() >= Date.parse(token.expiresAt))) throw error;
        progress('the join token expired before the node joined: joins again with a new one');
      } finally {
        await cluster.revoke({ ...member, controlPlane, tokenId: token.tokenId });
      }
    }
  };
  try {
    if (hasMembership && stageEvidence(record, 'cluster-reconciled') && !(await cluster.membership(member)).present)
      write(
        withdrawStage(record, 'cluster-reconciled', `the cluster has no node ${nodeName}`, { ...actor, now: now() }),
      );
    if (record.state === 'ready') {
      const missing = await converge(serviceProblems);
      if (missing.length) return { record, waiting: missing.join('; ') };
    }
    while (stages.includes(nextStage(record))) {
      const stage = nextStage(record);
      if (stage === 'first-boot-verified') {
        if (!hostKeys.length) throw fail(stage, 'the installed stage names no host keys');
        const path = routeFrom(stage);
        const proof = bootProofOf({
          token: sessionToken(),
          planDigest: digest,
          ephemeralHostKey: stageEvidence(record, 'underpost-installer-booted')?.hostKey ?? '',
          hostKeys,
        });
        if (!sameProof(stageEvidence(record, 'installed')?.proof ?? '', proof))
          throw fail(stage, 'the install evidence carries no proof of the boot medium of this plan');
        const status = request('status');
        const problems = firstBootProblems(status, { plan, digest, hostKeys, address: target.host });
        if (problems.length) throw fail(stage, problems.join('; '));
        const consumed = consumeToken();
        pinHostKeys(hostKeys);
        pass(stage, { ...status, route: path, proof: 'boot-medium' });
        fs.rmSync(consumed, { force: true });
      } else if (stage === 'nfs-state-verified') {
        routeFrom(stage);
        const scanned = await scan({ host: target.host, port: target.port });
        if (!scanned)
          return block(stage, `${target.host}:${target.port} answers no SSH host key: ${await stateFailure()}`);
        // A pinned host key changes only by an explicit rotation of the node document.
        if (spec.ssh.hostKeys.length && !spec.ssh.hostKeys.includes(scanned.key))
          throw fail(
            stage,
            `${target.host} answers host key ${scanned.fingerprint}, which the node document does not pin`,
          );
        trust([scanned.key]);
        const status = request('status');
        const problems = nfsStateProblems(status, spec);
        if (!(status.hostKeys ?? []).includes(scanned.key))
          problems.push('the node reports another host key than it answers');
        if (problems.length) throw fail(stage, problems.join('; '));
        hostKeys = status.hostKeys;
        pass(stage, { state: status.state, machineId: status.machineId, hostKeys, fingerprint: scanned.fingerprint });
      } else if (stage === 'node-bootstrap-authenticated') {
        const path = routeFrom(stage);
        const status = request('status');
        const proof = bootProofOf({ token: sessionToken(), planDigest: digest, ephemeralHostKey: '', hostKeys });
        if (!sameProof(status.bootProof ?? '', proof))
          throw fail(stage, 'the node proves no boot token of this plan over its host keys');
        const problems = firstBootProblems(status, { plan, digest, hostKeys, address: target.host });
        if (problems.length) throw fail(stage, problems.join('; '));
        const consumed = consumeToken();
        pinHostKeys(hostKeys);
        pass(stage, { ...status, route: path, proof: 'nfs-root-token' });
        fs.rmSync(consumed, { force: true });
      } else if (stage === 'identity-enrolled') {
        const answer = (await enrolledAnswer()) ?? (await enrollNode());
        const problems = [];
        if (answer.engine !== spec.sources.engine.commit || answer.enginePrivate !== spec.sources.enginePrivate.commit)
          problems.push('the node holds another pair than the plan');
        if (!/^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw480]=$/.test(`${answer.wireguard?.publicKey}`))
          problems.push('the node made no WireGuard key');
        const status = await executorStatus();
        if (status.nodeId !== plan.nodeId) problems.push(`the executor answers for ${status.nodeId}`);
        if (status.policy?.state !== 'verified') problems.push(`the policy of the node is ${status.policy?.state}`);
        if (status.checkouts?.engine !== spec.sources.engine.commit) problems.push('the engine is not the plan pair');
        if (status.checkouts?.enginePrivate !== spec.sources.enginePrivate.commit)
          problems.push('engine-private is not the plan pair');
        if (ssh({ ...target, keyPath: commissioningKey, knownHosts, command: 'status' }).code === 0)
          problems.push('the commissioning key still logs in');
        if (problems.length) throw fail(stage, problems.join('; '));
        pass(stage, {
          nodeId: status.nodeId,
          binding: status.binding,
          policy: status.policy,
          checkouts: status.checkouts,
          catalog: status.catalog,
          wireguardPublicKey: answer.wireguard.publicKey,
          commissioningKeyRefused: true,
        });
        fs.rmSync(commissioningKey, { force: true });
      } else if (stage === 'network-enrolled') {
        const nodeKey = stageEvidence(record, 'identity-enrolled').wireguardPublicKey;
        if (peerWireguardKey !== nodeKey) {
          if (!registerPeer)
            return block(
              stage,
              `peer ${spec.wireguard.peerId} needs key ${nodeKey}: approve the hub change with --approve-hub-change`,
            );
          await registerPeer(nodeKey);
          return block(
            stage,
            `peer ${spec.wireguard.peerId} of conf.wireguard.json holds key ${nodeKey} now: commit and push ` +
              `engine-private, sync the hub ${spec.wireguard.hubHost} and ${plan.nodeId}, start the tunnel with ` +
              `node bin wireguard --nodes ${plan.nodeId} --cmd 'wireguard --wireguard-setup --wireguard-start', ` +
              'then run --enroll again',
          );
        }
        // The fresh handshake with the hub proves the tunnel.
        const status = await executorStatus();
        const problems = tunnelProblems(status.wireguard ?? {}, {
          spec,
          nodeKey,
          peerKey: peerWireguardKey,
          now: now(),
        });
        if (problems.length) return block(stage, problems.join('; '));
        pass(stage, { wireguard: status.wireguard, nodeId: status.nodeId });
      } else if (stage === 'sources-synced') {
        const pair = expectedPair?.() ?? {
          engine: spec.sources.engine.commit,
          enginePrivate: spec.sources.enginePrivate.commit,
          policyDigest: spec.auth.policy.digest,
        };
        const status = await executorStatus();
        if (
          status.checkouts?.engine !== pair.engine ||
          status.checkouts?.enginePrivate !== pair.enginePrivate ||
          status.policy?.digest !== pair.policyDigest
        )
          return block(
            stage,
            `${plan.nodeId} is not at the pair of the fleet: run node bin wireguard --sync --canary ${plan.nodeId}`,
          );
        pass(stage, { checkouts: status.checkouts, policy: status.policy, catalog: status.catalog });
      } else if (stage === 'cluster-reconciled') {
        const { operation, topology } = spec.cluster;
        if (!hasMembership) {
          write(
            skipStage(
              record,
              stage,
              spec.cluster.withoutCluster
                ? 'an OS and network test: the operator left out the Kubernetes membership'
                : `a ${spec.identity.role} requests no Kubernetes membership`,
              {
                ...actor,
                now: now(),
              },
            ),
          );
          continue;
        }
        if (!cluster) return block(stage, `the ${operation} of ${plan.nodeId} needs the typed cluster operations`);
        const controlPlane = operation === 'join-control-plane';
        let membership = await cluster.membership(member);
        // The endpoint, the certificate and the versions of the cluster are checked before a token exists.
        const facts = membership.cluster;
        const versions = joinVersionsOf(facts);
        const problems = [
          ...joinEndpointProblems(facts, { managementHost: cluster.managementHostOf(via) }),
          ...versions.problems,
        ];
        if (!membership.ready && problems.length) return block(stage, problems.join('; '));
        let token = null;
        // A new release of an NFS root holds no Kubernetes packages: the node joins with the state of its volume.
        if (!membership.present || (spec.rootfs && !membership.ready)) {
          const { kubernetesVersion, crioVersion } = versions;
          const host = { nodeId: plan.nodeId, topology, nodeName, kubernetesVersion, crioVersion };
          progress(
            `installs Kubernetes ${kubernetesVersion} and CRI-O ${crioVersion}, then joins the cluster: this takes ` +
              'some minutes',
          );
          // The slow part comes before the token exists.
          await cluster.prepare(host);
          token = await joinWithToken({ ...host, operation, endpoint: facts.endpoint });
        }
        const missing = await converge(async () => {
          membership = await cluster.membership(member);
          return memberProblems(membership, nodeName);
        });
        if (missing.length) throw fail(stage, missing.join('; '));
        if (membership.controlPlane !== controlPlane)
          throw fail(stage, `${nodeName} is no ${controlPlane ? 'control-plane' : 'worker'} node`);
        // The API endpoint is on the management network: the kubelet registers the management address.
        if (membership.internalIp !== target.host)
          throw fail(stage, `${nodeName} registers InternalIP ${membership.internalIp}, not ${target.host}`);
        const pinned = `v${versions.kubernetesVersion}`;
        if (
          membership.kubeletVersion !== pinned ||
          membership.containerRuntimeVersion !== `cri-o://${versions.crioVersion}`
        )
          throw fail(
            stage,
            `${nodeName} runs kubelet ${membership.kubeletVersion} and ${membership.containerRuntimeVersion}, ` +
              `not the pins ${pinned} and cri-o://${versions.crioVersion}`,
          );
        const { cluster: clusterFacts, ...node } = membership;
        pass(stage, {
          operation,
          topology,
          fingerprint: clusterFingerprint,
          via,
          membership: node,
          cluster: clusterFacts,
          pins: { kubernetes: versions.kubernetesVersion, crio: versions.crioVersion },
          token: token && { ...token, revoked: true },
        });
      } else {
        const missing = await converge(serviceProblems);
        if (missing.length) return block(stage, missing.join('; '));
        pass(stage, service);
      }
    }
    const { withoutCluster } = spec.cluster;
    signReport(withoutCluster ? 'ready-without-cluster' : 'ready');
    if (!withoutCluster) await markInService();
    return { record, waiting: '' };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
};

/**
 * Takes the worker of a plan out of its cluster, so that a run of the same plan joins it again. The control plane
 * removes the node first, and refuses one that runs a workload. A run that stopped continues.
 * @param {{directory: string, authorityKey: string, cluster: object, markCommissioning: () => void, now?: Function}}
 *   params - `cluster`: the typed operations `remove` and `leave`; `markCommissioning` takes the node out of service in
 *   its document.
 * @returns {Promise<{record: object, removed: boolean}>} `removed`: the cluster had the node.
 * @memberof CommissioningAuthority
 */
const withdrawMember = async ({ directory, authorityKey, cluster, markCommissioning, now = () => new Date() }) => {
  const { plan, digest } = readCommissioningPlan({ directory, authorityKey, now: new Date(0) });
  const { nodeId, spec } = plan;
  const { operation, topology, controlPlane: via, kubernetesNodeName: nodeName, fingerprint } = spec.cluster;
  if (operation !== 'join-worker') throw refusal(`${nodeId} is no worker of a cluster: only a worker leaves one`);
  const file = nodePath.join(directory, PLAN_FILES.record);
  const record = readCommissioningRecord(file, { ...plan, digest });
  if (!stageEvidence(record, 'sources-synced'))
    throw refusal(`the record of ${nodeId} waits for ${nextStage(record)}: the node did not join yet`);
  const { removed } = await cluster.remove({ via, nodeName, clusterFingerprint: fingerprint });
  markCommissioning();
  await cluster.leave({ nodeId, nodeName, topology });
  if (!stageEvidence(record, 'cluster-reconciled')) return { record, removed };
  const reason = `${nodeName} left the cluster with no workload`;
  const next = withdrawStage(record, 'cluster-reconciled', reason, { actor: 'authority', now: now() });
  writeCommissioningRecord(file, next);
  for (const name of [PLAN_FILES.report, `${PLAN_FILES.report}.sig`])
    fs.rmSync(nodePath.join(directory, name), { force: true });
  return { record: next, removed };
};

export {
  AUTHORITY_STAGES,
  BUNDLE_RESERVE,
  HANDSHAKE_MAX_AGE_MS,
  WORKER_MINIMUM,
  createCommissioningPlan,
  enrollStream,
  firstBootProblems,
  nfsStateProblems,
  routeOf,
  runAuthorityStages,
  runtimeProblems,
  sealedLogins,
  tunnelProblems,
  withdrawMember,
};
