/**
 * The NFS target of a network-root node: the host-level NFS service, the releases of the node and its persistent state.
 * It runs on the target, as root, through the typed `nfs-root` executor action. A signed plan names each release. The
 * target checks the plan, the archive and the tree on its own, and makes a release visible with one rename. It
 * exports a release and the state to the one management address of their node.
 *
 * `releases.json` of a node names its verified releases and three of them: `pending` is exported and waits for the
 * commissioning outcome, `active` is the release of the last `ready` outcome, and `previous` is the one before it.
 * Nothing removes one of the three, or a release that the node mounts.
 *
 * `state.json` of a node says whose its state is, outside the export. The target makes the state once, for the first
 * signed plan of the node, in the phase `new`: the node then makes its identity. The outcome `ready` records the public
 * identity in the phase `enrolled`. After it, a missing key is a loss to repair and never a reason to make another one.
 * @module packages/underpost-cli/src/server/provisioning/nfs-root-storage.js
 * @namespace NfsRootStorage
 */

import fs from 'node:fs';
import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from '../runtime/canonical-json.js';
import { hostLockName, withHostLock } from '../runtime/host-lock.js';
import { readBody, receiveParts, requireFreeSpace } from '../auth/request-body.js';
import { PLAN_FILES, commissioningPathsOf, readCommissioningPlan } from './commissioning-plan.js';
import { receivePlanBody } from './commissioning-controller.js';
import { writeDurableJson } from './commissioning-record.js';
import { bootDigestsOf, openFirewall } from './nfs-root-boot.js';
import {
  NFS_ROOT_PORTS,
  NFS_SERVER_DROP_IN,
  NODE_STATE,
  STATE_FAILURE_FILE,
  TREE_DIGEST_SCRIPT,
  exportLineOf,
  exportsFileOf,
  isReleaseId,
  nfsRootPathsOf,
  releaseProblems,
  rootfsManifestDigest,
  sharedExportsOf,
} from './nfs-root.js';
import {
  NFS_HOST,
  prepareStorage,
  quiet,
  readText,
  realPath,
  required,
  storageInventory,
  storageProblems,
} from './nfs-storage-device.js';

/** The units of the NFS service, which systemd runs on the host. */
const NFS_UNITS = Object.freeze(['rpcbind.service', 'nfs-server.service']);

/** The longest time the archive of a release may take to arrive. */
const TRANSFER_DEADLINE_MS = 2 * 60 * 60 * 1000;

/** How long a target waits for its node to mount a release, and the time between two reads. */
const MOUNT_LIMIT_MS = 30 * 60 * 1000;
const MOUNT_POLL_MS = 5 * 1000;

const COMMISSION_LIBRARY = nodePath.resolve(
  nodePath.dirname(fileURLToPath(import.meta.url)),
  '../../../scripts/rocky-commission-lib.sh',
);

const refusal = (message) => Object.assign(new Error(`[nfs-root] ${message}`), { expected: true, code: 3 });

const answers = (host, command, args) => host.run(command, args, quiet).code === 0;

/** The release state of a node on its target. */
const releaseStateOf = (paths) =>
  fs.existsSync(paths.index)
    ? JSON.parse(fs.readFileSync(paths.index, 'utf8'))
    : { pending: '', active: '', previous: '', releases: {} };

/** Why the NFS service of a host cannot serve a root file system; empty when it can. */
const serviceProblems = ({ exportRoot }, host) => {
  if (!answers(host, 'systemctl', ['cat', '--', ...NFS_UNITS]))
    return ['the NFS server is not installed: the fleet sync of this node installs it for its capability'];
  const problems = NFS_UNITS.filter((unit) => !answers(host, 'systemctl', ['is-active', '--quiet', unit])).map(
    (unit) => `${unit} is not active`,
  );
  if (readText(host.dropIn) !== NFS_SERVER_DROP_IN.content)
    problems.push(`${host.dropIn} is not the NFSv3 configuration: sync this node`);
  const files = [
    host.exports,
    ...(fs.existsSync(host.exportsDirectory)
      ? fs.readdirSync(host.exportsDirectory).map((name) => nodePath.join(host.exportsDirectory, name))
      : []),
  ];
  for (const file of files)
    for (const line of sharedExportsOf(readText(file), exportRoot))
      problems.push(`${file} gives ${exportRoot} to more than one address, remove: ${line}`);
  return problems;
};

/** The peers of the established NFS connections from one address. */
const connectionsFrom = (address, host) =>
  `${host.run('ss', ['-Htn', 'state', 'established', 'sport', '=', ':2049', 'and', 'dst', address], quiet).stdout ?? ''}`
    .split('\n')
    .map((line) => line.trim().split(/\s+/).at(-1))
    .filter(Boolean);

/**
 * The releases a node mounts now: those `rmtab` of mountd names for its address, while the node holds a connection.
 * `rmtab` keeps the lines of a node that lost power, so a release in it can be one that an earlier boot mounted. One
 * that is gone does not count: `exportfs` refuses an absent directory.
 */
const mountedReleases = ({ paths, address, host }) => {
  const connections = connectionsFrom(address, host);
  const releases = connections.length
    ? readText(host.rmtab)
        .split('\n')
        .map((line) => line.split(':'))
        .filter(([client, path]) => client === address && nodePath.dirname(`${path}`) === paths.releases)
        .map(([, path]) => nodePath.basename(path))
        .filter((name) => isReleaseId(name) && fs.existsSync(nodePath.join(paths.releases, name)))
    : [];
  return { connections, releases: [...new Set(releases)] };
};

/**
 * The state of this target for one node: its problems, its free space, the state of the NFS service, the releases of
 * the node, its persistent state, and why the node could not attach that state (`stateFailure`). It changes nothing.
 * @param {{storage: object, nodeId: string, address: string, self: string, host?: NfsHost}} params - `storage`: the
 *   storage policy with the management `address` of this target; `address`: the management address of the node.
 * @returns {object}
 * @memberof NfsRootStorage
 */
const targetStatus = ({ storage, nodeId, address, self, host = NFS_HOST }) => {
  const problems = [...storageProblems(storage, host), ...serviceProblems(storage, host)];
  const held = JSON.parse(`${host.run('ip', ['-j', '-4', 'addr', 'show'], quiet).stdout || '[]'}`)
    .flatMap(({ addr_info: info = [] }) => info)
    .map(({ local }) => local);
  if (!held.includes(storage.address)) problems.push(`this host does not hold its address ${storage.address}`);
  let freeBytes = 0;
  if (!problems.length) {
    const { bavail, bsize } = host.statfs(storage.mountPoint);
    freeBytes = bavail * bsize;
    if (freeBytes < storage.minFreeBytes)
      problems.push(`${storage.mountPoint} has ${freeBytes} bytes free, less than ${storage.minFreeBytes}`);
  }
  const paths = nfsRootPathsOf({ exportRoot: storage.exportRoot, nodeId });
  const releases = releaseStateOf(paths);
  const booted = [releases.pending, releases.active].filter(Boolean);
  return {
    nodeId: self,
    problems,
    freeBytes,
    firewalld: answers(host, 'systemctl', ['is-active', '--quiet', 'firewalld']),
    exports: readText(nodePath.join(host.exportsDirectory, nodePath.basename(exportsFileOf(nodeId)))).trim(),
    mounted: mountedReleases({ paths, address, host }),
    staging: fs.existsSync(paths.releases)
      ? fs.readdirSync(paths.releases).filter((name) => name.startsWith('.staging-'))
      : [],
    state: { path: paths.state, held: fs.existsSync(paths.state), owner: stateOwnerOf(paths) },
    stateFailure:
      booted
        .map((releaseId) => readNodeFile({ root: nodePath.join(paths.releases, releaseId), file: STATE_FAILURE_FILE }))
        .find(Boolean) ?? '',
    ...releases,
  };
};

/**
 * Removes each release of a node that `state` does not name and the node does not mount, and each stopped transfer.
 * @returns {string[]} The removed names.
 */
const pruneReleases = ({ paths, address, state, host }) => {
  if (!fs.existsSync(paths.releases)) return [];
  const { releases: mounted } = mountedReleases({ paths, address, host });
  const kept = new Set([state.pending, state.active, state.previous, ...mounted]);
  const removed = [];
  for (const name of fs.readdirSync(paths.releases)) {
    const releaseId = name.replace(/^\.staging-/, '').replace(/\.(json|tar\.gz)$/, '');
    if (!isReleaseId(releaseId) || (kept.has(releaseId) && !name.startsWith('.staging-'))) continue;
    fs.rmSync(nodePath.join(paths.releases, name), { recursive: true, force: true });
    if (!kept.has(releaseId)) delete state.releases[releaseId];
    removed.push(name);
  }
  if (removed.length) writeDurableJson(paths.index, state);
  return removed;
};

/** Writes a new file of a tree that a node owns while it runs: no link of the node is followed. */
const writeNodeFile = ({ root, file, content, mode }) => {
  const target = nodePath.join(root, file);
  fs.mkdirSync(nodePath.dirname(target), { recursive: true, mode: 0o700 });
  if (realPath(nodePath.dirname(target)) !== nodePath.dirname(target))
    throw refusal(`${nodePath.dirname(file)} of ${root} is a link`);
  fs.rmSync(target, { force: true });
  fs.writeFileSync(target, content, { flag: 'wx', mode });
};

/** The text of a small file of a tree that a node owns; empty when it is absent, a link or no file. */
const readNodeFile = ({ root, file }) => {
  const target = nodePath.join(root, file);
  if (realPath(target) !== target || !fs.lstatSync(target).isFile() || fs.statSync(target).size > 4096) return '';
  return fs.readFileSync(target, 'utf8').trim();
};

/** The owner record of the state of a node; null when the node has no state here. */
const stateOwnerOf = (paths) => (fs.existsSync(paths.owner) ? JSON.parse(readText(paths.owner)) : null);

/** Records the owner of a state: the record of this target last, so a stopped write is written again. */
const writeOwner = ({ paths, owner }) => {
  writeNodeFile({ root: paths.state, file: 'owner.json', content: canonicalJson(owner), mode: 0o444 });
  writeDurableJson(paths.owner, owner);
};

/**
 * Why a release cannot run on the state of its node here; empty when it can.
 * @param {{paths: object, owner: object|null, manifest: object}} params
 * @returns {string[]}
 */
const stateProblems = ({ paths, owner, manifest }) => {
  const { nodeId, machineId, stateLayout, releaseId } = manifest;
  if (!owner) return [`${paths.state} is no recorded state of ${nodeId}`];
  const problems = [];
  if (owner.nodeId !== nodeId || owner.machineId !== machineId)
    problems.push(`${paths.state} is the state of ${owner.nodeId} with machine id ${owner.machineId}`);
  if (!fs.existsSync(paths.state))
    problems.push(
      `the state of ${nodeId} is lost: restore ${paths.state} from a backup; a new one is another identity`,
    );
  else if (!fs.existsSync(nodePath.join(paths.state, NODE_STATE.runtimeImage)))
    problems.push(
      `the runtime data of ${nodeId} is lost: restore ${NODE_STATE.runtimeImage} of ${paths.state} from a backup`,
    );
  if (owner.layout > stateLayout)
    problems.push(
      `${releaseId} is unsafe on the state of ${nodeId}: a newer release changed it to layout ${owner.layout}, and ` +
        `this release needs layout ${stateLayout}`,
    );
  else if (owner.layout !== stateLayout)
    problems.push(`the state of ${nodeId} has layout ${owner.layout}, and ${releaseId} needs ${stateLayout}`);
  return problems;
};

/**
 * The state of the node of a signed plan: made here one time, in the phase `new`, else checked. It is made beside its
 * place and appears with one rename. A stopped run leaves no state, or one that no node used yet.
 * @returns {{path: string, phase: string, created: boolean}}
 */
const ensureState = ({ plan, manifest, storage, paths, host, now }) => {
  const held = stateOwnerOf(paths);
  if (held) {
    const problems = stateProblems({ paths, owner: held, manifest });
    if (problems.length) throw refusal(problems.join('; '));
    return { path: paths.state, phase: held.phase, created: false };
  }
  const { nodeId, machineId, stateLayout: layout } = manifest;
  if (fs.existsSync(paths.state) && fs.readdirSync(nodePath.join(paths.state, 'etc/ssh')).length)
    throw refusal(`${paths.state} holds an identity and ${paths.owner} is absent: restore the record of ${nodeId}`);
  const owner = { nodeId, machineId, layout, phase: 'new', planId: plan.planId, createdAt: now.toISOString() };
  if (!fs.existsSync(paths.state)) {
    requireFreeSpace({
      dir: storage.mountPoint,
      bytes: storage.runtimeBytes,
      reserve: storage.minFreeBytes,
      label: `the state of ${nodeId}`,
      statfs: host.statfs,
    });
    const staging = nodePath.join(paths.base, '.state-staging');
    fs.rmSync(staging, { recursive: true, force: true });
    fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
    for (const path of ['etc/ssh', ...NODE_STATE.identityPaths])
      fs.mkdirSync(nodePath.join(staging, path), { recursive: true, mode: 0o700 });
    fs.writeFileSync(nodePath.join(staging, 'etc/machine-id'), `${machineId}\n`, { mode: 0o444 });
    // The whole image has its blocks: a full target never stops a node in the middle of a write.
    const image = nodePath.join(staging, NODE_STATE.runtimeImage);
    required(host, 'fallocate', ['-l', `${storage.runtimeBytes}`, image]);
    fs.chmodSync(image, 0o600);
    required(host, `mkfs.${NODE_STATE.runtimeFsType}`, ['-q', '-K', image]);
    fs.renameSync(staging, paths.state);
  }
  writeOwner({ paths, owner });
  return { path: paths.state, phase: owner.phase, created: true };
};

/** Records the public identity of a node that is ready: from now on its state must hold these keys. */
const enrollState = ({ paths, nodeId, now }) => {
  const owner = stateOwnerOf(paths);
  if (!owner || owner.phase !== 'new') return owner;
  const identity = {
    sshHostKey: readNodeFile({ root: paths.state, file: 'etc/ssh/ssh_host_ed25519_key.pub' }),
    wireguardPublicKey: readNodeFile({ root: paths.state, file: 'etc/wireguard/wg0.pub' }),
  };
  for (const [name, value] of Object.entries(identity))
    if (!value) throw refusal(`the state of ${nodeId} holds no ${name}: the node keeps its identity in another place`);
  const enrolled = { ...owner, phase: 'enrolled', identity, enrolledAt: now.toISOString() };
  writeOwner({ paths, owner: enrolled });
  return enrolled;
};

/** The tree and boot digests of a release directory, read from disk. */
const observeRelease = (directory, host) => ({
  tree: JSON.parse(required(host, 'python3', ['-I', '-c', TREE_DIGEST_SCRIPT, directory])),
  boot: bootDigestsOf(nodePath.join(directory, 'boot')),
});

/** The manifest, paths, storage policy and release state of a signed plan on this target. */
const releaseOf = ({ plan, artifacts, self }) => {
  const manifest = JSON.parse(artifacts.rootfs);
  const { storage } = plan.spec.rootfs;
  if (storage.nodeId !== self) throw refusal(`the plan names the NFS target ${storage.nodeId}, not ${self}`);
  const { releaseId } = manifest;
  const paths = nfsRootPathsOf({ exportRoot: storage.exportRoot, nodeId: plan.nodeId, releaseId });
  return { manifest, storage, releaseId, paths, address: plan.network.address, state: releaseStateOf(paths) };
};

/** Refuses a target that cannot hold or serve a release. */
const requireTarget = ({ plan, storage, address, self, host }) => {
  const { problems } = targetStatus({ storage, nodeId: plan.nodeId, address, self, host });
  if (problems.length) throw refusal(`${self} is not ready for an NFS root: ${problems.join('; ')}`);
};

/**
 * Takes the archive of the release of a plan from the request body. The archive must be the one of the signed
 * manifest, and its tree must have the digests of the manifest before one rename makes it a release. A stopped
 * transfer leaves a staging name only, which the next one removes. A verified release is never written again.
 * @param {{plan: object, artifacts: object, body: AsyncIterable<Buffer>, self: string, now?: Date, deadlineMs?: number, host?: NfsHost}} params
 * @returns {Promise<object>} The evidence.
 * @memberof NfsRootStorage
 */
const receiveRelease = async ({
  plan,
  artifacts,
  body,
  self,
  now = new Date(),
  deadlineMs = TRANSFER_DEADLINE_MS,
  host = NFS_HOST,
}) => {
  const { manifest, storage, releaseId, paths, address, state } = releaseOf({ plan, artifacts, self });
  const manifestDigest = rootfsManifestDigest(manifest);
  const { archive } = manifest;
  const evidence = (entry) => ({
    target: self,
    releaseId,
    path: paths.release,
    archive,
    tree: manifest.tree,
    boot: manifest.boot,
    ...entry,
  });
  const verified = state.releases[releaseId];
  if (verified) {
    if (verified.manifestDigest !== manifestDigest || readText(paths.manifest) !== canonicalJson(manifest))
      throw refusal(`${releaseId} is verified here with another manifest: build a new release`);
    // An export writes the files of its plan into the tree, and a booted release changes.
    if (verified.exportedAt && verified.planId !== plan.planId)
      throw refusal(`${releaseId} was exported for plan ${verified.planId}: build a new release`);
    verified.planId = plan.planId;
    writeDurableJson(paths.index, state);
    return { ...evidence(verified), result: 'unchanged' };
  }
  requireTarget({ plan, storage, address, self, host });
  // A release directory with no state is the rename of a run that stopped before it wrote the state.
  pruneReleases({ paths, address, state, host });
  requireFreeSpace({
    dir: storage.mountPoint,
    bytes: archive.size + manifest.tree.bytes + (stateOwnerOf(paths) ? 0 : storage.runtimeBytes),
    reserve: storage.minFreeBytes,
    label: releaseId,
    statfs: host.statfs,
  });
  const archiveFile = `${paths.staging}.tar.gz`;
  fs.mkdirSync(paths.staging, { recursive: true, mode: 0o755 });
  try {
    await receiveParts({
      body,
      parts: [{ file: archiveFile, size: archive.size, sha256: archive.sha256, label: `the archive of ${releaseId}` }],
      deadlineMs,
    });
    required(host, 'tar', ['-x', '-z', '-p', '--numeric-owner', '-f', archiveFile, '-C', paths.staging]);
    const problems = releaseProblems(manifest, observeRelease(paths.staging, host));
    if (problems.length) throw refusal(problems.join('; '));
    fs.writeFileSync(paths.manifest, canonicalJson(manifest), { mode: 0o644 });
    fs.renameSync(paths.staging, paths.release);
    state.releases[releaseId] = { planId: plan.planId, manifestDigest, verifiedAt: now.toISOString() };
    writeDurableJson(paths.index, state);
  } finally {
    fs.rmSync(archiveFile, { force: true });
    fs.rmSync(paths.staging, { recursive: true, force: true });
  }
  return { ...evidence(state.releases[releaseId]), result: 'received' };
};

/** Exports releases of a node and its state to its one address, and proves that the kernel exports them. */
const applyExports = ({ nodeId, paths, address, releases, host }) => {
  const wanted = [...releases.map((releaseId) => nodePath.join(paths.releases, releaseId)), paths.state];
  const file = nodePath.join(host.exportsDirectory, nodePath.basename(exportsFileOf(nodeId)));
  const staged = nodePath.join(host.exportsDirectory, `.${nodePath.basename(file)}.tmp`);
  fs.mkdirSync(host.exportsDirectory, { recursive: true });
  fs.writeFileSync(staged, wanted.map((path) => exportLineOf({ path, address })).join(''), { mode: 0o644 });
  fs.renameSync(staged, file);
  required(host, 'exportfs', ['-ra']);
  const listed = required(host, 'exportfs', ['-s'])
    .split('\n')
    .map((line) => line.trim().split(/\s+/));
  const missing = wanted.filter(
    (path) => !listed.some(([held, client]) => held === path && `${client}`.startsWith(`${address}(`)),
  );
  if (missing.length) throw refusal(`the NFS server does not export ${missing.join(', ')} to ${address}`);
  return wanted;
};

/** The address that the exports of a node name and that still holds an NFS connection, when it is not `address`. */
const formerAddressOf = ({ nodeId, address, host }) =>
  readText(nodePath.join(host.exportsDirectory, nodePath.basename(exportsFileOf(nodeId))))
    .split('\n')
    .map((line) => /^\S+ ([0-9.]+)\(/.exec(line)?.[1])
    .find((client) => client && client !== address && connectionsFrom(client, host).length) ?? '';

/** The releases to export: the named ones, and each one that the node still mounts. */
const exportedWith = ({ paths, address, host, releases }) => [
  ...new Set([...releases.filter(Boolean), ...mountedReleases({ paths, address, host }).releases]),
];

/**
 * Exports the verified release of a plan and the state of its node to the management address of the node, with the
 * commissioning files the node reads at its first boot. The active release stays exported. It waits while the node runs
 * this same release, or runs at another address: the exports of that address go.
 * @param {{plan: object, digest: string, artifacts: object, planFile: string, token: string, self: string,
 *   now?: Date, host?: NfsHost}} params - `token`: the session token of the plan; the node removes it.
 * @returns {{evidence?: object, waiting?: string}}
 * @memberof NfsRootStorage
 */
const exportRelease = ({ plan, digest, artifacts, planFile, token, self, now = new Date(), host = NFS_HOST }) => {
  const { manifest, storage, releaseId, paths, address, state } = releaseOf({ plan, artifacts, self });
  if (!state.releases[releaseId]) throw refusal(`${self} holds no verified release ${releaseId} of ${plan.nodeId}`);
  if (mountedReleases({ paths, address, host }).releases.includes(releaseId))
    return { waiting: `${plan.nodeId} runs ${releaseId} now: power it off, then run --commission again` };
  const former = formerAddressOf({ nodeId: plan.nodeId, address, host });
  if (former)
    return {
      waiting: `${plan.nodeId} runs at ${former}, not at ${address}: power it off, then run --commission again`,
    };
  requireTarget({ plan, storage, address, self, host });
  const nodeState = ensureState({ plan, manifest, storage, paths, host, now });
  state.releases[releaseId].exportedAt ??= now.toISOString();
  writeDurableJson(paths.index, state);
  const keyLine = required(host, 'bash', [
    '-c',
    'source "$1" && commissioning_key_line "$2"',
    'key-line',
    COMMISSION_LIBRARY,
    planFile,
  ]);
  if (!keyLine) throw refusal('the plan gives no commissioning key line');
  const { release } = paths;
  const directory = 'etc/underpost/commissioning';
  writeNodeFile({ root: release, file: `${directory}/plan.json`, content: fs.readFileSync(planFile), mode: 0o644 });
  writeNodeFile({ root: release, file: `${directory}/plan.digest`, content: `${digest}\n`, mode: 0o644 });
  writeNodeFile({ root: release, file: `${directory}/boot_token`, content: `${token}\n`, mode: 0o600 });
  writeNodeFile({ root: release, file: 'root/.ssh/authorized_keys', content: `${keyLine}\n`, mode: 0o600 });
  const firewall = openFirewall({ address, ports: NFS_ROOT_PORTS, run: host.run });
  const releases = exportedWith({ paths, address, host, releases: [state.active, releaseId] });
  const exported = applyExports({ nodeId: plan.nodeId, paths, address, releases, host });
  state.pending = releaseId === state.active ? '' : releaseId;
  writeDurableJson(paths.index, state);
  return {
    evidence: { target: self, releaseId, client: address, exports: exported, state: nodeState, firewall, plan: digest },
  };
};

/**
 * Waits until the node of a plan mounts its release from this target.
 * @param {{plan: object, artifacts: object, self: string, limitMs?: number, pollMs?: number, host?: NfsHost,
 *   sleep?: Function}} params
 * @returns {Promise<{evidence?: object, waiting?: string}>}
 * @memberof NfsRootStorage
 */
const awaitMount = async ({
  plan,
  artifacts,
  self,
  limitMs = MOUNT_LIMIT_MS,
  pollMs = MOUNT_POLL_MS,
  host = NFS_HOST,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) => {
  const { storage, releaseId, paths, address } = releaseOf({ plan, artifacts, self });
  const deadline = Date.now() + limitMs;
  for (;;) {
    const { connections, releases } = mountedReleases({ paths, address, host });
    if (releases.includes(releaseId))
      return {
        evidence: {
          target: self,
          server: storage.address,
          client: address,
          releaseId,
          path: paths.release,
          connections,
        },
      };
    if (Date.now() >= deadline)
      return {
        waiting:
          `${address} mounts ${releases.join(', ') || 'no release'} of ${self}, not ${releaseId}: start or restart ` +
          `${plan.nodeId}, then run --commission again`,
      };
    await sleep(pollMs);
  }
};

/** A release state with `releaseId` active, and the last active release as the previous one. */
const activeStateOf = (state, releaseId) => ({
  pending: '',
  active: releaseId,
  previous: state.active && state.active !== releaseId ? state.active : state.previous,
  releases: state.releases,
});

/**
 * Makes the pending release of a plan the active one after the outcome `ready`: the last active release stays as the
 * previous one, and each other release goes. A release that is not pending changes nothing, so an old plan never
 * replaces a newer release. The state of a new node becomes `enrolled` first.
 * @param {{plan: object, artifacts: object, self: string, now?: Date, host?: NfsHost}} params
 * @returns {object} The release state.
 * @memberof NfsRootStorage
 */
const settleRelease = ({ plan, artifacts, self, now = new Date(), host = NFS_HOST }) => {
  const { releaseId, paths, address, state } = releaseOf({ plan, artifacts, self });
  if ([state.pending, state.active].includes(releaseId)) enrollState({ paths, nodeId: plan.nodeId, now });
  if (state.pending !== releaseId) return { target: self, ...state, removed: [] };
  const next = activeStateOf(state, releaseId);
  const releases = exportedWith({ paths, address, host, releases: [releaseId] });
  applyExports({ nodeId: plan.nodeId, paths, address, releases, host });
  writeDurableJson(paths.index, next);
  const removed = pruneReleases({ paths, address, state: next, host });
  return { target: self, ...next, removed };
};

/**
 * Makes a retained release the active one again. It changes no file of the release and nothing of the state, and it
 * refuses a release that cannot read the state. The release that the node runs stays exported until the node starts
 * again.
 * @param {{plan: object, artifacts: object, self: string, host?: NfsHost}} params - `plan`: the signed plan that
 *   brought the release here.
 * @returns {object} The release state.
 * @memberof NfsRootStorage
 */
const restoreRelease = ({ plan, artifacts, self, host = NFS_HOST }) => {
  const { manifest, storage, releaseId, paths, address, state } = releaseOf({ plan, artifacts, self });
  if (state.releases[releaseId]?.manifestDigest !== rootfsManifestDigest(manifest))
    throw refusal(`${self} holds no verified release ${releaseId} of ${plan.nodeId}`);
  const unsafe = stateProblems({ paths, owner: stateOwnerOf(paths), manifest });
  if (unsafe.length) throw refusal(unsafe.join('; '));
  requireTarget({ plan, storage, address, self, host });
  const firewall = openFirewall({ address, ports: NFS_ROOT_PORTS, run: host.run });
  const releases = exportedWith({ paths, address, host, releases: [releaseId] });
  const exported = applyExports({ nodeId: plan.nodeId, paths, address, releases, host });
  const next = activeStateOf(state, releaseId);
  writeDurableJson(paths.index, next);
  return { target: self, ...next, exports: exported, firewall };
};

/**
 * Installs the NFSv3 configuration of the NFS service and starts it at boot. It exports nothing.
 * @param {{host?: NfsHost}} [params]
 * @returns {{changed: boolean}}
 * @memberof NfsRootStorage
 */
const setupNfsServer = ({ host = NFS_HOST } = {}) => {
  const changed = readText(host.dropIn) !== NFS_SERVER_DROP_IN.content;
  if (changed) {
    fs.mkdirSync(nodePath.dirname(host.dropIn), { recursive: true });
    fs.writeFileSync(host.dropIn, NFS_SERVER_DROP_IN.content, { mode: 0o644 });
  }
  required(host, 'systemctl', ['enable', '--now', ...NFS_UNITS]);
  if (changed) required(host, 'systemctl', ['restart', 'nfs-server.service']);
  return { changed };
};

/** The session token of an `export` request: the body holds it, and the signed arguments hold its SHA-256 only. */
const readToken = async ({ body, sha256 }) => {
  const token = `${await readBody({ body, sha256, limit: 128, label: 'the session token' })}`;
  if (!/^[0-9a-f]{64}$/.test(token)) throw refusal('the body holds no session token');
  return token;
};

/** The stages that change the files all nodes of a target share: `/etc/fstab` and the exports of the kernel. */
const SHARED_STAGES = Object.freeze(['storage-prepare', 'storage-format', 'export', 'settle', 'restore']);

/**
 * One request of the `nfs-root` executor action on the NFS target. A stage of {@link SHARED_STAGES} waits for the one of
 * another node; each other stage runs beside it.
 * @param {object} params - Those of {@link targetStage}.
 * @returns {Promise<object>} The answer.
 * @memberof NfsRootStorage
 */
const nfsRootSession = async (params) => {
  const { args, self, host = NFS_HOST } = params;
  if (!SHARED_STAGES.includes(args.stage)) return targetStage(params);
  return withHostLock(
    { name: hostLockName('nfs-target', host.exportsDirectory), label: `the shared files of the NFS target ${self}` },
    () => targetStage(params),
  );
};

/**
 * One stage on the NFS target. The storage stages and `status` take the storage
 * policy from the request, because they come before a plan. Each other stage takes it from a plan the authority signed.
 * @param {{args: object, body?: AsyncIterable<Buffer>, root: string, authorityKey: string, self: string,
 *   host?: NfsHost}} params - `root`: the commissioning root of this host; `self`: its node id.
 * @returns {Promise<object>} The answer.
 * @memberof NfsRootStorage
 */
const targetStage = async ({ args, body = [], root, authorityKey, self, host = NFS_HOST }) => {
  const { stage, nodeId, planId, storage, serial } = args;
  const { run } = host;
  if (stage === 'storage-inspect') return { target: self, ...storageInventory({ host }) };
  if (stage === 'storage-prepare') return { target: self, ...prepareStorage({ storage, host }) };
  if (stage === 'storage-format') return { target: self, ...prepareStorage({ storage, serial, host }) };
  if (stage === 'status') return targetStatus({ storage, nodeId, address: args.address, self, host });
  if (stage === 'plan') return receivePlanBody({ body, root, nodeId, planId, authorityKey, run });
  const directory = commissioningPathsOf({ root, nodeId, planId }).plan;
  // A plan ends its one-time credentials with its lifetime; a verified release stays valid after it.
  const now = ['settle', 'restore'].includes(stage) ? new Date(0) : new Date();
  const signed = { ...readCommissioningPlan({ directory, authorityKey, now, run }), self, host };
  if (stage === 'receive') return receiveRelease({ ...signed, body });
  if (stage === 'export') {
    const token = await readToken({ body, sha256: args.tokenSha256 });
    return exportRelease({ ...signed, planFile: nodePath.join(directory, PLAN_FILES.plan), token });
  }
  if (stage === 'mounted') return awaitMount(signed);
  return stage === 'settle' ? settleRelease(signed) : restoreRelease(signed);
};

export {
  NFS_UNITS,
  awaitMount,
  exportRelease,
  nfsRootSession,
  receiveRelease,
  restoreRelease,
  settleRelease,
  setupNfsServer,
  targetStatus,
};
