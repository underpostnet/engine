/**
 * The controller side of a commissioning. For an `iso-ram` plan: from the booted ephemeral environment to the
 * installed disk. It takes the reserved address of the machine MAAS discovered and reaches the ephemeral environment
 * over SSH with the controller key. The first answer of that address pins its host key; the install evidence carries the
 * proof of the boot medium, which the authority checks before it trusts the node. The one disk write is the install
 * of the disk the selector of the plan selected, under the storage policy the authority signed. For a
 * `chroot-container` plan: the release of the NFS root against its signed manifest, the boot files and the export of
 * the node, the MAAS discovery and the NFS mount from the management address. It passes each stage only with what it
 * read.
 * @module packages/underpost-cli/src/server/provisioning/commissioning-controller.js
 * @namespace CommissioningController
 */

import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { runCommand, runCommandSync } from '@underpostnet/runtime/process';
import { sshPublicKeyOf } from '../auth/policy.js';
import { PLAN_ARTIFACTS, PLAN_FILES, commissioningPathsOf, readCommissioningPlan } from './commissioning-plan.js';
import { cidrContains } from './management-address.js';
import { BOOT_DIRECTORY, BOOT_FILES } from './commissioning-medium.js';
import {
  blockStage,
  failStage,
  nextStage,
  passStage,
  readCommissioningRecord,
  recoveryStatus,
  stageEvidence,
  writeCommissioningRecord,
} from './commissioning-record.js';
import { acquireLease, markLeaseInstalling, releaseLease } from './commissioning-lease.js';
import { releaseProblems, rootfsManifestDigest } from './nfs-root.js';

/** The stages the controller passes for each workflow type, in order. */
const CONTROLLER_STAGES = Object.freeze({
  'iso-ram': Object.freeze([
    'maas-discovered',
    'management-address-observed',
    'underpost-installer-booted',
    'installer-ssh-authenticated',
    'disk-selected',
    'install-approved',
    'installing',
    'installed',
  ]),
  'chroot-container': Object.freeze([
    'rootfs-verified',
    'tftp-published',
    'maas-discovered',
    'management-address-observed',
    'nfs-root-mounted',
  ]),
});

const refusal = (message) => Object.assign(new Error(`[commissioning] ${message}`), { expected: true });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const DISK_BY_ID = /^\/dev\/disk\/by-id\/[A-Za-z0-9._:-]+$/;
const DIGEST = /^[0-9a-f]{64}$/;

/**
 * Why the inventory of the ephemeral environment is not the machine of the plan; empty when it is. A MAC address
 * names the machine, and the management interface must be wired. Vendor, model and serial are evidence only.
 * @param {object} inventory - The `inventory` answer of the ephemeral environment.
 * @param {object} spec - The spec of the plan.
 * @returns {string[]}
 * @memberof CommissioningController
 */
const inventoryProblems = (inventory, spec) => {
  const problems = [];
  const macs = (inventory?.macAddresses ?? []).map((mac) => `${mac}`.toLowerCase());
  if (!spec.hardware.macAddresses.some((mac) => macs.includes(mac)))
    problems.push(`no MAC address of the machine (${macs.join(', ') || 'none'}) is a MAC address of the plan`);
  const management = (inventory?.interfaces ?? []).find(({ macAddress }) => macAddress === spec.network.macAddress);
  if (!management)
    problems.push(`the machine has no interface ${spec.network.macAddress}, the management MAC of the plan`);
  else if (management.wireless)
    problems.push(
      `${management.name} (${spec.network.macAddress}) is a wireless interface: the plan needs a wired one`,
    );
  return problems;
};

/**
 * Why the disk selection of the ephemeral environment installs nothing; empty when it selected one disk under the
 * storage policy of the plan.
 * @param {object} selection - The `selection` of the inventory.
 * @param {object} spec - The spec of the plan.
 * @returns {string[]}
 * @memberof CommissioningController
 */
const selectionProblems = (selection, spec) => {
  if (selection?.policy !== spec.storage.policy)
    return [`the environment selects by ${selection?.policy || 'no policy'}, not ${spec.storage.policy}`];
  if (selection.status !== 'selected') return [`the disk selection is ${selection.status}: ${selection.reason}`];
  if (!DISK_BY_ID.test(`${selection.device}`)) return ['the selected disk has no /dev/disk/by-id/ name'];
  if (spec.storage.device && selection.device !== spec.storage.device)
    return [`the selected disk is ${selection.device}, not ${spec.storage.device} of the node document`];
  return [];
};

/** The evidence of the MAAS discovery of the machine of a plan. */
const discoveryEvidence = ({ machine, discovered, lease }) => ({
  macAddress: machine,
  address: discovered.address ?? '',
  source: discovered.source ?? '',
  maas: discovered.maas ?? null,
  lease,
});

/**
 * Why the address MAAS observed for the machine is not its management address; empty when it is. The node takes the
 * reserved address statically, so MAAS observes exactly that address for the MAC.
 * @param {object} network - The management network of the plan.
 * @param {string} address - The address MAAS observed.
 * @returns {string[]}
 * @memberof CommissioningController
 */
const addressProblems = (network, address) => {
  if (!cidrContains(network.subnet.cidr, address))
    return [`MAAS observed ${address || 'no address'}, which is outside ${network.subnet.cidr}`];
  if (address !== network.address)
    return [`MAAS observed ${address}, not the reserved ${network.address}: check the boot medium of the plan`];
  return [];
};

/** The evidence of the management address of the machine of a plan. */
const addressEvidence = ({ network, address, machine, source }) => ({
  address,
  macAddress: machine,
  subnet: network.subnet,
  vlan: network.vlan,
  reservation: network.reservation,
  source,
});

/** The largest plan archive a controller takes. */
const PLAN_ARCHIVE_MAX_BYTES = 16 * 1024 * 1024;

const quiet = { silentOnError: true, disableLog: true };

/**
 * The controller key of a commissioning root: one ed25519 key, made once. A plan names its public key, and the
 * ephemeral environment of the plan takes only it.
 * @param {{root: string, run?: Function}} params
 * @returns {{file: string, publicKey: string, fingerprint: string}}
 * @memberof CommissioningController
 */
const controllerKeyOf = ({ root, run = runCommandSync }) => {
  const file = nodePath.join(root, 'controller_ed25519');
  if (!fs.existsSync(file)) {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const made = run(
      'ssh-keygen',
      ['-q', '-t', 'ed25519', '-N', '', '-C', 'underpost:commissioning-controller', '-f', file],
      quiet,
    );
    if (made.code !== 0) throw refusal(`ssh-keygen made no controller key: ${`${made.stderr}`.trim()}`);
  }
  const publicKey = fs.readFileSync(`${file}.pub`, 'utf8').trim().split(/\s+/).slice(0, 2).join(' ');
  return { file, publicKey, fingerprint: sshPublicKeyOf(publicKey).fingerprint };
};

/**
 * Takes the signed plan directory of a tar archive into the commissioning root: regular files of a plan only, a plan
 * the authority signed for the named node and plan id, and its record at `planned`. A second copy of the same plan
 * keeps the record the controller holds.
 * @param {{root: string, archive: string, nodeId: string, planId: string, authorityKey: string, run?: Function}}
 *   params
 * @returns {{received: boolean, directory: string, planId: string, digest: string}}
 * @memberof CommissioningController
 */
const receivePlan = ({ root, archive, nodeId, planId, authorityKey, run = runCommandSync }) => {
  const allowed = new Set([
    PLAN_FILES.plan,
    PLAN_FILES.signature,
    PLAN_FILES.record,
    ...Object.values(PLAN_ARTIFACTS),
    ...BOOT_FILES.map((name) => `${BOOT_DIRECTORY}/${name}`),
  ]);
  const listing = run('tar', ['-t', '-v', '-f', archive], quiet);
  if (listing.code !== 0) throw refusal('the plan archive is no tar archive');
  const names = [];
  for (const line of `${listing.stdout}`.split('\n').filter(Boolean)) {
    const name = line.trim().split(/\s+/).slice(5).join(' ').replace(/^\.\//, '');
    if (line.startsWith('d') && name.replace(/\/$/, '') === BOOT_DIRECTORY) continue;
    if (!line.startsWith('-') || !allowed.has(name) || names.includes(name))
      throw refusal(`the plan archive holds ${name}, which a plan directory does not`);
    names.push(name);
  }
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const staging = fs.mkdtempSync(nodePath.join(root, '.receive-'));
  try {
    fs.mkdirSync(nodePath.join(staging, BOOT_DIRECTORY));
    const extracted = run(
      'tar',
      ['-x', '-f', archive, '-C', staging, '--no-same-owner', '--no-same-permissions', ...names],
      quiet,
    );
    if (extracted.code !== 0) throw refusal(`tar did not take the plan archive: ${`${extracted.stderr}`.trim()}`);
    const { plan, digest } = readCommissioningPlan({ directory: staging, authorityKey, run });
    if (plan.nodeId !== nodeId || plan.planId !== planId)
      throw refusal(`the archive holds plan ${plan.planId} of ${plan.nodeId}, not ${planId} of ${nodeId}`);
    const record = readCommissioningRecord(nodePath.join(staging, PLAN_FILES.record), { ...plan, digest });
    if (nextStage(record) !== CONTROLLER_STAGES[plan.workflowType][0])
      throw refusal('the archive holds no record at the first stage of the controller');
    const target = commissioningPathsOf({ root, nodeId, planId }).plan;
    if (fs.existsSync(target)) {
      if (readCommissioningPlan({ directory: target, authorityKey, run, now: new Date(0) }).digest !== digest)
        throw refusal(`another plan ${planId} is here`);
      return { received: false, directory: target, planId, digest };
    }
    fs.mkdirSync(nodePath.dirname(target), { recursive: true, mode: 0o700 });
    fs.renameSync(staging, target);
    return { received: true, directory: target, planId, digest };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
};

/**
 * The newest received plan of a node that a controller run can take: signed by the authority, valid now, and
 * neither ready nor in recovery.
 * @param {{root: string, nodeId: string, authorityKey: string, now?: Date, run?: Function}} params
 * @returns {string} The plan directory.
 * @memberof CommissioningController
 */
const receivedPlanOf = ({ root, nodeId, authorityKey, now = new Date(), run }) => {
  const usable = [];
  const base = nodePath.join(root, nodeId);
  for (const planId of fs.existsSync(base) && fs.statSync(base).isDirectory() ? fs.readdirSync(base) : []) {
    const directory = commissioningPathsOf({ root, nodeId, planId }).plan;
    if (!fs.existsSync(nodePath.join(directory, PLAN_FILES.plan))) continue;
    try {
      const { plan, digest } = readCommissioningPlan({ directory, authorityKey, now, ...(run ? { run } : {}) });
      const { state } = readCommissioningRecord(nodePath.join(directory, PLAN_FILES.record), { ...plan, digest });
      if (plan.nodeId === nodeId && !['ready', 'recovery-required'].includes(state)) usable.push({ planId, directory });
    } catch {
      // An expired or foreign plan is no plan of this run.
    }
  }
  const newest = usable.sort((a, b) => a.planId.localeCompare(b.planId)).at(-1);
  if (!newest)
    throw refusal(`no valid plan of ${nodeId} is here: the authority makes it with --ipxe-build-iso or --nfs-build`);
  return newest.directory;
};

/**
 * One request of the `commission` executor action on the controller node: its controller key, a plan archive of the
 * authority in the body, or the record of a received plan.
 * @param {{args: {stage: string, nodeId: string, planId: string}, body?: AsyncIterable<Buffer>, root: string,
 *   authorityKey: string, run?: Function}} params
 * @returns {Promise<object>} The answer.
 * @memberof CommissioningController
 */
const commissionSession = async ({ args, body = [], root, authorityKey, run = runCommandSync }) => {
  const { stage, nodeId, planId } = args;
  if (stage === 'controller-key') {
    const { publicKey, fingerprint } = controllerKeyOf({ root, run });
    return { publicKey, fingerprint };
  }
  if (stage === 'record') {
    const directory = commissioningPathsOf({ root, nodeId, planId }).plan;
    const { plan, digest } = readCommissioningPlan({ directory, authorityKey, run, now: new Date(0) });
    return { record: readCommissioningRecord(nodePath.join(directory, PLAN_FILES.record), { ...plan, digest }) };
  }
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-plan-'));
  try {
    const archive = nodePath.join(scratch, 'plan.tar');
    const handle = fs.openSync(archive, 'wx', 0o600);
    try {
      let size = 0;
      for await (const chunk of body) {
        size += chunk.length;
        if (size > PLAN_ARCHIVE_MAX_BYTES) throw refusal(`the plan archive exceeds ${PLAN_ARCHIVE_MAX_BYTES} bytes`);
        fs.writeSync(handle, chunk);
      }
    } finally {
      fs.closeSync(handle);
    }
    return receivePlan({ root, archive, nodeId, planId, authorityKey, run });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
};

/** The `ssh` of one key to root: key only, the pinned host keys only, no agent. */
const pinnedSsh = ({ host, port, keyPath, knownHosts, command, input, run = runCommandSync }) =>
  run(
    'ssh',
    [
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
      'ConnectTimeout=20',
      '-o',
      'LogLevel=ERROR',
      '-T',
      '-p',
      `${port}`,
      `root@${host}`,
      command,
    ],
    {
      input,
      env: { ...process.env, SSH_AUTH_SOCK: '' },
      silentOnError: true,
      disableLog: true,
      timeoutMs: 10 * 60 * 1000,
    },
  );

/** The ed25519 host key of a host and its fingerprint, from `ssh-keyscan`. */
const scanHostKey = async ({ host, port, run = runCommand }) => {
  const quiet = { silentOnError: true, disableLog: true };
  const scan = await run('ssh-keyscan', ['-T', '10', '-t', 'ed25519', '-p', `${port}`, host], quiet);
  const line = `${scan.stdout ?? ''}`.split('\n').find((entry) => / ssh-ed25519 /.test(entry));
  if (!line) return null;
  const key = line.split(' ').slice(1, 3).join(' ');
  const print = await run('ssh-keygen', ['-l', '-E', 'sha256', '-f', '-'], { ...quiet, input: `${key}\n` });
  return { key, fingerprint: /SHA256:[A-Za-z0-9+/]+/.exec(`${print.stdout}`)?.[0] ?? '' };
};

const parsed = (result, request) => {
  if (result.code !== 0) throw refusal(`${request} was refused: ${`${result.stderr}`.trim().slice(-500)}`);
  try {
    return JSON.parse(`${result.stdout}`.trim().split('\n').at(-1));
  } catch {
    throw refusal(`${request} answered no JSON`);
  }
};

/** Why the install evidence of the ephemeral environment does not show the install of the approved disk. */
const installedProblems = (evidence, { digest, spec, approved }) => {
  const problems = [];
  if (evidence.planDigest !== digest) problems.push('the evidence is of another plan');
  if (!DIGEST.test(`${evidence.proof}`)) problems.push('the evidence carries no proof of the boot medium');
  if (evidence.disk?.byId !== approved.device)
    problems.push(`the install wrote ${evidence.disk?.byId}, not ${approved.device}`);
  if (evidence.os?.id !== 'rocky' || evidence.os?.versionId !== spec.os.release)
    problems.push(`the disk holds ${evidence.os?.id} ${evidence.os?.versionId}, not rocky ${spec.os.release}`);
  if (evidence.releaseKey !== spec.os.gpgKey.fingerprint) problems.push('the packages are of another key');
  if (!evidence.hostKeys?.length) problems.push('the installed system has no SSH host key');
  const partitions = (evidence.layout?.partitions ?? []).map(({ name, fstype }) => `${name}:${fstype}`).join(' ');
  const expected = evidence.firmware === 'uefi' ? 'EFI System:vfat boot:xfs root:xfs' : 'BIOS boot: boot:xfs root:xfs';
  if (partitions !== expected) problems.push(`the disk layout is '${partitions}', not '${expected}'`);
  if (evidence.firmware === 'uefi' && !evidence.bootloader?.entry)
    problems.push('the firmware holds no boot entry of the install');
  if (evidence.firmware === 'bios' && evidence.bootloader?.installed !== true)
    problems.push('grub2-install did not install the BIOS boot code');
  const options = (evidence.kernelOptions ?? []).join(' ');
  if (!options) problems.push('the installed system has no boot entry');
  if (/(^|\s)(selinux=0|enforcing=0|inst\.\S+|rd\.shell)(\s|$)/.test(options))
    problems.push(`the boot entry takes installer arguments: ${options}`);
  return problems;
};

/**
 * Runs the controller stages of a plan from the stage its record waits for. A run continues a stopped one. A disk
 * selection that is not `selected` fails before any write.
 * @param {object} params
 * @param {string} params.directory - The plan directory.
 * @param {string} params.authorityKey - The public key of the trust anchor.
 * @param {{file: string, fingerprint: string}} params.controllerKey - The key of the controller.
 * @param {(macAddresses: string[]) => Promise<{macAddress: string, address: string, source: string}>}
 *   params.discover - The MAAS discovery of the machine. A run repeats it until the record holds the management
 *   address.
 * @param {string} params.leaseRoot - The directory of the machine leases.
 * @param {Function} [params.ssh] - {@link pinnedSsh}.
 * @param {Function} [params.scan] - {@link scanHostKey}.
 * @param {Function} [params.log]
 * @param {(reason: string) => void} [params.waiting] - Takes what the run waits for.
 * @param {Function} [params.now]
 * @param {number} [params.bootTimeoutMs] - How long the machine can take from its address to its SSH host key.
 * @param {number} [params.installTimeoutMs]
 * @param {number} [params.pollMs]
 * @returns {Promise<object>} The record.
 * @memberof CommissioningController
 */
const runControllerStages = async ({
  directory,
  authorityKey,
  controllerKey,
  discover,
  leaseRoot,
  ssh = pinnedSsh,
  scan = scanHostKey,
  log = () => {},
  waiting = () => {},
  now = () => new Date(),
  bootTimeoutMs = 30 * 60 * 1000,
  installTimeoutMs = 90 * 60 * 1000,
  pollMs = 15000,
}) => {
  const { plan, digest } = readCommissioningPlan({ directory, authorityKey, now: now() });
  const { spec } = plan;
  if (controllerKey.fingerprint !== plan.controller.fingerprint)
    throw refusal(
      `the plan names controller key ${plan.controller.fingerprint}; this controller holds ${controllerKey.fingerprint}`,
    );
  const stages = CONTROLLER_STAGES['iso-ram'];
  const file = nodePath.join(directory, PLAN_FILES.record);
  let record = readCommissioningRecord(file, { ...plan, digest });
  if (['ready', 'recovery-required'].includes(record.state))
    throw refusal(`the record of ${plan.planId} is ${record.state}: ${recoveryStatus(record).action}`);
  if (nextStage(record) === 'planned') throw refusal('the record holds no planned stage: the authority makes it');
  if (!stages.includes(nextStage(record))) return record;
  const discovered = stageEvidence(record, 'management-address-observed')
    ? stageEvidence(record, 'maas-discovered')
    : await discover(spec.hardware.macAddresses);
  const machine = `${discovered?.macAddress ?? ''}`.toLowerCase();
  const write = (next) => {
    record = next;
    writeCommissioningRecord(file, record);
  };
  const pass = (stage, evidence) => {
    write(passStage(record, stage, evidence, { actor: 'controller', now: now() }));
    log(stage, evidence);
  };
  const fail = (stage, reason) => {
    write(failStage(record, stage, reason, { actor: 'controller', now: now() }));
    releaseLease({ root: leaseRoot, machine, planId: plan.planId });
    return refusal(`${stage}: ${reason}`);
  };
  if (!spec.hardware.macAddresses.includes(machine))
    throw fail(nextStage(record), `the discovered machine ${machine || '(none)'} is not a machine of the plan`);
  const lease = acquireLease({ root: leaseRoot, machine, planId: plan.planId, expiresAt: plan.expiresAt, now: now() });
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-commission-'));
  const knownHosts = nodePath.join(scratch, 'known_hosts');
  let target = null;
  const request = (command, input) =>
    parsed(
      ssh({ host: target.host, port: target.port, keyPath: controllerKey.file, knownHosts, command, input }),
      command,
    );
  const progress = () => request('progress');
  try {
    while (stages.includes(nextStage(record))) {
      const stage = nextStage(record);
      if (!['maas-discovered', 'management-address-observed'].includes(stage) && !target) {
        const booted = stageEvidence(record, 'underpost-installer-booted');
        target = booted
          ? { host: booted.address, port: booted.port, fingerprint: booted.fingerprint }
          : {
              host: stageEvidence(record, 'management-address-observed').address,
              port: spec.ssh.port,
              fingerprint: '',
            };
        const at = `${target.host}:${target.port}`;
        const deadline = Date.now() + bootTimeoutMs;
        // The boot firmware holds the address minutes before the installer answers.
        let scanned = await scan({ host: target.host, port: target.port });
        if (!scanned) waiting(`waits for SSH at ${at}: the machine loads the installer from this session`);
        while (!scanned && Date.now() < deadline) {
          await sleep(pollMs);
          scanned = await scan({ host: target.host, port: target.port });
        }
        if (!scanned)
          throw refusal(
            `${at} answered no SSH host key in ${Math.round(bootTimeoutMs / 60000)} minutes: ` +
              'read the console of the machine, then run again',
          );
        // The first answer pins the host key; a later run takes only that key.
        if (target.fingerprint && scanned.fingerprint !== target.fingerprint)
          throw fail(stage, `${target.host} answers host key ${scanned.fingerprint}, not the pinned key`);
        target.fingerprint = scanned.fingerprint;
        target.hostKey = scanned.key;
        fs.writeFileSync(
          knownHosts,
          `${target.port === 22 ? target.host : `[${target.host}]:${target.port}`} ${scanned.key}\n`,
          { mode: 0o600 },
        );
      }
      if (stage === 'maas-discovered') {
        pass(stage, discoveryEvidence({ machine, discovered, lease }));
      } else if (stage === 'management-address-observed') {
        const address = `${discovered.address ?? ''}`;
        const problems = addressProblems(plan.network, address);
        if (problems.length) throw fail(stage, problems.join('; '));
        pass(stage, addressEvidence({ network: plan.network, address, machine, source: discovered.source ?? '' }));
      } else if (stage === 'underpost-installer-booted') {
        pass(stage, {
          address: target.host,
          port: target.port,
          hostKey: target.hostKey,
          fingerprint: target.fingerprint,
          trust: 'first-answer',
        });
      } else if (stage === 'installer-ssh-authenticated') {
        const inventory = request('inventory');
        const problems = inventoryProblems(inventory, spec);
        if (inventory.plan?.planDigest !== digest) problems.push('the boot holds another plan');
        for (const [name, bound] of Object.entries(plan.artifacts))
          if (inventory.plan?.artifacts?.[name] !== bound) problems.push(`the boot runs another ${name}`);
        if (problems.length) throw fail(stage, problems.join('; '));
        fs.writeFileSync(nodePath.join(directory, PLAN_FILES.inventory), `${JSON.stringify(inventory, null, 2)}\n`, {
          mode: 0o644,
        });
        pass(stage, {
          macAddresses: inventory.macAddresses,
          machine: inventory.machine,
          interfaces: inventory.interfaces,
          plan: inventory.plan,
        });
      } else if (stage === 'disk-selected') {
        const { selection } = request('inventory');
        const problems = selectionProblems(selection, spec);
        if (problems.length) throw fail(stage, problems.join('; '));
        pass(stage, selection);
      } else if (stage === 'install-approved') {
        // The signature of the plan is the approval: the workflow policy, never a per-run choice of a disk.
        const { device } = stageEvidence(record, 'disk-selected');
        pass(stage, { policy: spec.storage.policy, action: spec.storage.action, device, planDigest: digest });
      } else if (stage === 'installing') {
        markLeaseInstalling({ root: leaseRoot, machine });
        if (!request(`install ${stageEvidence(record, 'install-approved').device}`).started)
          throw fail(stage, 'the install did not start');
        pass(stage, { started: true, progress: progress() });
      } else {
        const deadline = Date.now() + installTimeoutMs;
        let state = progress();
        while (state.stage === 'installing' && Date.now() < deadline) {
          await sleep(pollMs);
          state = progress();
        }
        if (state.stage !== 'installed') throw fail(stage, `the install is ${state.stage}: ${state.detail ?? ''}`);
        const evidence = request('evidence');
        const approved = stageEvidence(record, 'install-approved');
        const problems = installedProblems(evidence, { digest, spec, approved });
        if (problems.length) throw fail(stage, problems.join('; '));
        pass(stage, evidence);
        request('reboot');
        releaseLease({ root: leaseRoot, machine, planId: plan.planId });
      }
    }
    return record;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
};

/**
 * Runs the controller stages of an NFS-root plan from the stage its record waits for, on the host that serves the
 * NFS root. It holds the lease of the machine for the whole run. A publication that would replace the release of a
 * running node waits; a release that differs from its signed manifest fails before any publication.
 * @param {object} params
 * @param {string} params.directory - The plan directory.
 * @param {string} params.authorityKey - The public key of the trust anchor.
 * @param {string} params.leaseRoot - The directory of the machine leases.
 * @param {{observe: Function, publish: Function, connections: Function}} params.host - The host operations:
 *   `observe(manifest)` reads the tree and boot digests of the release; `publish({plan, digest, manifest})` serves
 *   the release to the node and answers `{evidence}`, or `{waiting}` with the reason it cannot yet;
 *   `connections(address)` lists the NFS connections from an address.
 * @param {(macAddresses: string[]) => Promise<object>} params.discover - The MAAS discovery of the machine.
 * @param {Function} [params.log]
 * @param {Function} [params.now]
 * @param {number} [params.mountTimeoutMs]
 * @param {number} [params.pollMs]
 * @returns {Promise<object>} The record.
 * @memberof CommissioningController
 */
const runNfsRootControllerStages = async ({
  directory,
  authorityKey,
  leaseRoot,
  host,
  discover,
  log = () => {},
  now = () => new Date(),
  mountTimeoutMs = 30 * 60 * 1000,
  pollMs = 5000,
}) => {
  const { plan, digest, artifacts } = readCommissioningPlan({ directory, authorityKey, now: now() });
  if (plan.workflowType !== 'chroot-container') throw refusal(`${plan.planId} is no plan of an NFS root`);
  const { spec } = plan;
  const stages = CONTROLLER_STAGES[plan.workflowType];
  const manifest = JSON.parse(artifacts.rootfs);
  const file = nodePath.join(directory, PLAN_FILES.record);
  let record = readCommissioningRecord(file, { ...plan, digest });
  if (['ready', 'recovery-required'].includes(record.state))
    throw refusal(`the record of ${plan.planId} is ${record.state}: ${recoveryStatus(record).action}`);
  if (['planned', 'rootfs-built'].includes(nextStage(record)))
    throw refusal('the record holds no built release: the authority builds it with --nfs-build');
  if (!stages.includes(nextStage(record))) return record;
  const machine = spec.network.macAddress;
  const lease = acquireLease({ root: leaseRoot, machine, planId: plan.planId, expiresAt: plan.expiresAt, now: now() });
  const write = (next) => {
    record = next;
    writeCommissioningRecord(file, record);
  };
  const pass = (stage, evidence) => {
    write(passStage(record, stage, evidence, { actor: 'controller', now: now() }));
    log(stage, evidence);
  };
  const block = (stage, reason) => {
    write(blockStage(record, stage, reason, { actor: 'controller', now: now() }));
    return record;
  };
  const fail = (stage, reason) => {
    write(failStage(record, stage, reason, { actor: 'controller', now: now() }));
    releaseLease({ root: leaseRoot, machine, planId: plan.planId });
    return refusal(`${stage}: ${reason}`);
  };
  while (stages.includes(nextStage(record))) {
    const stage = nextStage(record);
    if (stage === 'rootfs-verified') {
      const observed = host.observe(manifest);
      const problems = releaseProblems(manifest, observed);
      if (problems.length) throw fail(stage, problems.join('; '));
      pass(stage, { releaseId: manifest.releaseId, manifestDigest: rootfsManifestDigest(manifest), ...observed });
    } else if (stage === 'tftp-published') {
      const published = host.publish({ plan, digest, manifest });
      if (published.waiting) return block(stage, published.waiting);
      pass(stage, published.evidence);
    } else if (stage === 'maas-discovered') {
      const discovered = await discover(spec.hardware.macAddresses);
      const found = `${discovered?.macAddress ?? ''}`.toLowerCase();
      if (!spec.hardware.macAddresses.includes(found))
        throw fail(stage, `the discovered machine ${found || '(none)'} is not a machine of the plan`);
      pass(stage, discoveryEvidence({ machine: found, discovered, lease }));
    } else if (stage === 'management-address-observed') {
      const discovered = stageEvidence(record, 'maas-discovered');
      const problems = addressProblems(plan.network, discovered.address);
      if (problems.length) throw fail(stage, problems.join('; '));
      pass(
        stage,
        addressEvidence({
          network: plan.network,
          address: discovered.address,
          machine: discovered.macAddress,
          source: discovered.source,
        }),
      );
    } else {
      const address = stageEvidence(record, 'management-address-observed').address;
      const deadline = now().getTime() + mountTimeoutMs;
      let connections = host.connections(address);
      while (!connections.length && now().getTime() < deadline) {
        await sleep(pollMs);
        connections = host.connections(address);
      }
      if (!connections.length)
        return block(stage, `${address} holds no NFS connection: power on ${plan.nodeId}, then run --commission again`);
      pass(stage, { address, releaseId: manifest.releaseId, connections });
      releaseLease({ root: leaseRoot, machine, planId: plan.planId });
    }
  }
  return record;
};

export {
  CONTROLLER_STAGES,
  PLAN_ARCHIVE_MAX_BYTES,
  addressProblems,
  commissionSession,
  controllerKeyOf,
  installedProblems,
  inventoryProblems,
  pinnedSsh,
  receivedPlanOf,
  receivePlan,
  runControllerStages,
  runNfsRootControllerStages,
  scanHostKey,
  selectionProblems,
};
