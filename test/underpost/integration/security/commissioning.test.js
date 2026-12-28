// A commissioning writes a disk only under a signed plan, and only the one disk that the selector of the plan selects
// on a machine of the plan; it passes each stage only with what the machine answers. Boundaries: ssh-keygen signs
// and verifies; bash runs the installer library against a fake sysfs; tar carries a plan to the controller node;
// openssl signs the iPXE boot files; xorriso reads and writes ISO images. SSH to a machine is a stub that answers
// like the ephemeral environment and like the installed node.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { provisioningSpecOf } from '../../../../packages/underpost-cli/src/server/provisioning/node-provisioning-spec.js';
import {
  COMMISSIONING_NAMESPACE,
  PLAN_ARTIFACTS,
  PLAN_FILES,
  bootProofOf,
  commissioningPathsOf,
  commissioningPlanOf,
  commissioningSignerLine,
  readCommissioningPlan,
  writeCommissioningPlan,
} from '../../../../packages/underpost-cli/src/server/provisioning/commissioning-plan.js';
import {
  newCommissioningRecord,
  passStage,
  readCommissioningRecord,
  writeCommissioningRecord,
} from '../../../../packages/underpost-cli/src/server/provisioning/commissioning-record.js';
import {
  acquireLease,
  markLeaseInstalling,
  releaseLease,
} from '../../../../packages/underpost-cli/src/server/provisioning/commissioning-lease.js';
import {
  assignWorkerRole,
  issueJoinToken,
  joinFileText,
  leaveCluster,
  membershipOf,
  readJoinSecret,
  removeMember,
  revokeJoinToken,
} from '../../../../packages/underpost-cli/src/server/provisioning/cluster-membership.js';
import {
  commissionSession,
  receivePlan,
  receivedPlanOf,
  runControllerStages,
} from '../../../../packages/underpost-cli/src/server/provisioning/commissioning-controller.js';
import {
  createCommissioningPlan,
  enrollStream,
  sealedLogins,
  runAuthorityStages,
  withdrawMember,
} from '../../../../packages/underpost-cli/src/server/provisioning/commissioning-authority.js';
import { kickstartLibrary } from '../../../../packages/underpost-cli/src/cli/kickstart.js';
import {
  clusterOperationsOf,
  sendPlan,
  consoleLoginsOf,
  putInService,
  newPasswordHash,
  syncControllerRecord,
} from '../../../../packages/underpost-cli/src/cli/commissioning.js';
import { startBootServer } from '../../../../packages/underpost-cli/src/server/provisioning/boot-server.js';
import {
  BOOT_FILES,
  IPXE_SOURCE,
  MEDIUM_LABEL,
  bootSignatureProblems,
  bootSignerOf,
  buildCommissioningMedium,
  buildIpxeBoot,
  buildIpxeIso,
  fileDigest,
  stageIpxeBoot,
  verifyBootIsoChecksum,
} from '../../../../packages/underpost-cli/src/server/provisioning/commissioning-medium.js';
import {
  DISK,
  NETWORK,
  NFS_RELEASE,
  nfsRootBuildOf,
  nfsRootDocuments,
  policyOf,
  provisioningDocuments,
} from '../../support/provisioning-fixtures.js';
import {
  NODE_STATE,
  stateConfigOf,
  machineIdOf,
  rootfsManifestOf,
} from '../../../../packages/underpost-cli/src/server/provisioning/nfs-root.js';
import { canonicalJson } from '../../../../packages/underpost-cli/src/server/runtime/canonical-json.js';

const ROOT = nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), '../../../..');
const LIBRARY = nodePath.join(ROOT, 'packages/underpost-cli/scripts/rocky-commission-lib.sh');
const HOST_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBP0DRpLWm2nN68tPLKv7fYg3u0aemqYbdneyCcv6HRB';
const HOST_FINGERPRINT = `SHA256:${'Q'.repeat(43)}`;
const EPHEMERAL_KEY = 'ssh-ed25519 AAAAephemeral';
const WIREGUARD_KEY = `${'W'.repeat(42)}A=`;
const MAC = '00:00:5e:00:53:01';
const TOKEN_OF_ENROLLMENT = {
  tokenId: 'abcdef',
  token: 'abcdef.0123456789abcdef',
  caHash: `sha256:${'c'.repeat(64)}`,
  certificateKey: '',
};

let scratch;
let authority;
let controllerKey;

/** The `space` answer of a node with room for its first pair and its packages. */
const SPACE = { free: 8 * 1024 ** 3, engine: { free: 30 * 1024 ** 3, inodes: 1e7 } };

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

const keygen = (file) => {
  childProcess.execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'fixture', '-f', file]);
  return fs.readFileSync(`${file}.pub`, 'utf8').trim().split(' ').slice(0, 2).join(' ');
};

const artifactsOf = () => ({
  kickstart: '# fixture kickstart\n',
  library: kickstartLibrary(),
  system: '#!/bin/bash\ntrue\n',
  commission: '#!/bin/bash\ntrue\n',
  console: 'fixture sealed logins\n',
});

const specFor = (change = {}) => {
  const documents = provisioningDocuments(change);
  return provisioningSpecOf({
    ...documents,
    policy: policyOf({ nodeId: documents.nodeId, authorityKey: authority.publicKey }),
  });
};

/** A signed plan directory of a spec, with its record at `planned`. */
const signedPlan = ({ spec = specFor(), now = new Date(), artifacts = artifactsOf() } = {}) => {
  const commissioning = keygen(nodePath.join(scratch, `commissioning-${crypto.randomUUID()}`));
  const plan = commissioningPlanOf({
    spec,
    controller: {
      nodeId: 'node-p',
      address: '192.0.2.10',
      bootUrl: `http://192.0.2.10:8888/${spec.identity.nodeId}`,
      publicKey: controllerKey.publicKey,
    },
    network: NETWORK,
    authority: '192.0.2.20',
    commissioningKey: commissioning,
    artifacts,
    now,
  });
  const directory = nodePath.join(scratch, plan.planId);
  const { digest } = writeCommissioningPlan({ directory, plan, artifacts, key: authority.key });
  const record = passStage(
    newCommissioningRecord({ ...plan, digest }),
    'planned',
    { specDigest: plan.specDigest },
    { actor: 'authority' },
  );
  writeCommissioningRecord(nodePath.join(directory, PLAN_FILES.record), record);
  return { directory, plan, digest };
};

const recordOf = ({ directory, plan, digest }) =>
  readCommissioningRecord(nodePath.join(directory, PLAN_FILES.record), { ...plan, digest });

beforeEach(() => {
  scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-commissioning-'));
  const key = nodePath.join(scratch, 'authority');
  authority = { key, publicKey: keygen(key) };
  const controller = nodePath.join(scratch, 'controller');
  const publicKey = keygen(controller);
  controllerKey = {
    file: controller,
    publicKey,
    fingerprint: childProcess
      .execFileSync('ssh-keygen', ['-l', '-E', 'sha256', '-f', `${controller}.pub`], { encoding: 'utf8' })
      .split(' ')[1],
  };
});

afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }));

describe('the signed commissioning plan', () => {
  it('reads a plan the authority signed, and refuses an edit, another artifact, another signer or an expired plan', () => {
    const { directory, digest } = signedPlan();
    expect(readCommissioningPlan({ directory, authorityKey: authority.publicKey }).digest).toBe(digest);

    const other = keygen(nodePath.join(scratch, 'other'));
    expect(() => readCommissioningPlan({ directory, authorityKey: other })).toThrow(
      /does not verify|No allowed signer/,
    );

    fs.appendFileSync(nodePath.join(directory, PLAN_ARTIFACTS.library), 'wipefs -a /dev/sda\n');
    expect(() => readCommissioningPlan({ directory, authorityKey: authority.publicKey })).toThrow(/lib\.sh is not/);

    const later = new Date(Date.now() + 2 * 24 * 3600 * 1000);
    expect(() =>
      readCommissioningPlan({ directory: signedPlan().directory, authorityKey: authority.publicKey, now: later }),
    ).toThrow(/expired/);
  });

  it('refuses other console logins than the plan binds, and a plan signed in the policy namespace', () => {
    const unbound = signedPlan();
    fs.writeFileSync(nodePath.join(unbound.directory, PLAN_ARTIFACTS.console), 'ops:$6$salt$hash\n');
    expect(() => readCommissioningPlan({ directory: unbound.directory, authorityKey: authority.publicKey })).toThrow(
      /console is not the file of the plan/,
    );

    const { directory } = signedPlan();
    const file = nodePath.join(directory, PLAN_FILES.plan);
    fs.rmSync(`${file}.sig`);
    childProcess.execFileSync('ssh-keygen', [
      '-q',
      '-Y',
      'sign',
      '-n',
      'underpost-identity-policy',
      '-f',
      authority.key,
      file,
    ]);
    expect(() => readCommissioningPlan({ directory, authorityKey: authority.publicKey })).toThrow(
      /does not verify|No allowed signer/,
    );
    expect(commissioningSignerLine(authority.publicKey)).toBe(
      `authority namespaces="${COMMISSIONING_NAMESPACE}" ${authority.publicKey}`,
    );
  });
});

/** The selection of the ephemeral environment of a one-disk machine. */
const SELECTED = {
  status: 'selected',
  policy: 'primary-internal-v1',
  device: DISK,
  path: '/dev/nvme0n1',
  reason: 'the unique eligible internal disk',
  candidates: [],
};

/** An ephemeral environment that answers the controller key: inventory with the disk selection, install, evidence. */
const ephemeral = ({
  plan,
  digest,
  kernelOptions = ['root=UUID=f ro'],
  installFails = false,
  selection = SELECTED,
}) => {
  const calls = [];
  const answer = (value) => ({ code: 0, stdout: `${JSON.stringify(value)}\n`, stderr: '' });
  return {
    calls,
    ssh: ({ command }) => {
      calls.push(command);
      if (command === 'inventory')
        return answer({
          macAddresses: [MAC],
          machine: { serial: '', vendor: '', model: '' },
          interfaces: [{ name: 'enp1s0', macAddress: MAC, wireless: false, carrier: true }],
          selection,
          plan: { planDigest: digest, artifacts: plan.artifacts },
        });
      if (command === `install ${selection.device}`) return answer({ started: true });
      if (command === 'progress')
        return answer(installFails ? { stage: 'failed', detail: 'dnf exited 1' } : { stage: 'installed' });
      if (command === 'evidence')
        return answer({
          planDigest: digest,
          proof: 'a'.repeat(64),
          disk: { device: selection.path, byId: selection.device },
          firmware: 'uefi',
          os: { id: 'rocky', versionId: plan.spec.os.release },
          releaseKey: plan.spec.os.gpgKey.fingerprint,
          hostKeys: [HOST_KEY],
          layout: {
            partitions: [
              { name: 'EFI System', fstype: 'vfat' },
              { name: 'boot', fstype: 'xfs' },
              { name: 'root', fstype: 'xfs' },
            ],
          },
          bootloader: { entry: '0004', installed: true },
          kernelOptions,
        });
      if (command === 'reboot') return answer({ rebooting: true });
      return { code: 3, stdout: '', stderr: `unknown request ${command}` };
    },
  };
};

const controller = ({ directory, machine, scanned = HOST_FINGERPRINT, address = '192.0.2.50', ...change }) =>
  runControllerStages({
    directory,
    authorityKey: authority.publicKey,
    controllerKey,
    discover: async (macAddresses) => {
      machine.calls.push('discover');
      return { macAddress: macAddresses[0], address, source: 'maas-discovery', maas: null };
    },
    leaseRoot: nodePath.join(scratch, 'controller-state'),
    ssh: machine.ssh,
    scan: () => ({ key: EPHEMERAL_KEY, fingerprint: scanned }),
    pollMs: 1,
    ...change,
  });

const passed = (record) => record.entries.filter(({ result }) => result === 'passed').map(({ stage }) => stage);

describe('the console logins of a node', () => {
  const spec = {
    identity: { nodeId: 'node-w' },
    system: { keyboard: 'latam' },
    auth: {
      bindings: [
        { principalId: 'user:operator', unixUsername: 'underpost-operator', privilege: 'break-glass' },
        { principalId: 'service:event-dispatcher', unixUsername: 'underpost-event', privilege: 'executor' },
      ],
    },
  };
  const password = vi.fn(() => '$6$typed$hash');
  const read = (lines, ...consoleUsers) => {
    const file = nodePath.join(scratch, 'console-account');
    fs.writeFileSync(file, `${lines}\n`);
    password.mockClear();
    return consoleLoginsOf({ file, spec, consoleUsers, password });
  };
  const VISITOR = { user: 'visitor', hash: '$6$salt$hash' };

  it('asks the password of the administrator, and takes the one of another user from the file', () => {
    expect(read('visitor:$6$salt$hash')).toEqual([{ user: 'underpost-operator', hash: '$6$typed$hash' }, VISITOR]);
    expect(password).toHaveBeenCalledExactlyOnceWith({
      user: 'underpost-operator',
      nodeId: 'node-w',
      keyboard: 'latam',
    });
  });

  it('asks nothing when the file holds the administrator too', () => {
    const lines = 'visitor:$6$salt$hash\nunderpost-operator:$6$salt$admin';
    expect(read(lines, 'visitor')).toEqual([{ user: 'underpost-operator', hash: '$6$salt$admin' }, VISITOR]);
    expect(password).not.toHaveBeenCalled();
  });

  it('refuses root, clear text, a service account and another user than the console accounts of the policy', () => {
    for (const line of ['root:$6$salt$hash', 'visitor:clear text', ''])
      expect(() => read(line)).toThrow(/no <user>:<SHA-512 crypt hash>/);
    expect(() => read('underpost-event:$6$salt$hash')).toThrow(/a service account of the policy on node-w/);
    expect(() => read('visitor:$6$salt$hash', 'admin', 'guest')).toThrow(/declares admin, guest on node-w/);
  });
});

describe('the password of an administrator', () => {
  // Runs a command on a terminal of its own, types one line at each prompt and prints the output of the command.
  const TERMINAL = `
import os, pty, sys
read, write = os.pipe()
child, terminal = pty.fork()
if child == 0:
    os.dup2(write, 1)
    os.execvp(sys.argv[2], sys.argv[2:])
os.close(write)
shown = b""
for line in sys.argv[1].split(","):
    while not shown.endswith(b": "):
        shown += os.read(terminal, 1)
    sys.stderr.write(shown.decode())
    os.write(terminal, line.encode() + b"\\n")
    shown = b""
output = os.read(read, 4096)
sys.stdout.write(output.decode())
sys.exit(os.waitstatus_to_exitcode(os.waitpid(child, 0)[1]))`;
  let prompts;
  const typed = (...lines) =>
    newPasswordHash({
      user: 'underpost-operator',
      nodeId: 'node-w',
      keyboard: 'latam',
      run: (command, args) => {
        const result = childProcess.spawnSync('python3', ['-c', TERMINAL, lines.join(','), command, ...args], {
          encoding: 'utf8',
        });
        prompts = result.stderr;
        return { code: result.status, stdout: result.stdout };
      },
    });

  it('takes two equal passwords of 12 characters from the terminal, and gives their hash only', () => {
    const password = 'fixture password';
    const hash = typed('short', 'short', password, 'another password', password, password);
    const salt = /^\$6\$([^$]+)\$/.exec(hash)[1];
    expect(prompts).toContain("New password of underpost-operator on node-w, on its 'latam' keyboard");
    expect(
      childProcess.execFileSync('openssl', ['passwd', '-6', '-salt', salt, '-stdin'], {
        input: `${password}\n`,
        encoding: 'utf8',
      }),
    ).toBe(`${hash}\n`);
    expect(() => typed('a', 'a', 'b', 'b', 'c', 'c')).toThrow(/no password of underpost-operator on node-w/);
  });
});

describe('the controller stages', () => {
  it('installs the one selected disk under the signed storage policy, with no approval step, and reboots', async () => {
    const signed = signedPlan();
    const machine = ephemeral(signed);
    const record = await controller({ directory: signed.directory, machine });
    expect(record.state).toBe('in-progress');
    expect(passed(record)).toEqual([
      'planned',
      'maas-discovered',
      'management-address-observed',
      'underpost-installer-booted',
      'installer-ssh-authenticated',
      'disk-selected',
      'install-approved',
      'installing',
      'installed',
    ]);
    expect(machine.calls).toEqual([
      'discover',
      'inventory',
      'inventory',
      `install ${DISK}`,
      'progress',
      'progress',
      'evidence',
      'reboot',
    ]);
    const evidence = (stage) => record.entries.find((entry) => entry.stage === stage).evidence;
    expect(evidence('underpost-installer-booted')).toMatchObject({
      fingerprint: HOST_FINGERPRINT,
      trust: 'first-answer',
    });
    expect(evidence('management-address-observed')).toMatchObject({
      address: '192.0.2.50',
      subnet: NETWORK.subnet,
      reservation: NETWORK.reservation,
      source: 'maas-discovery',
    });
    expect(evidence('install-approved')).toEqual({
      policy: 'primary-internal-v1',
      action: 'wipe-and-install',
      device: DISK,
      planDigest: signed.digest,
    });
    expect(fs.readdirSync(nodePath.join(scratch, 'controller-state', 'leases'))).toEqual([]);
  });

  it('fails before any SSH request when MAAS observed another address than the reservation', async () => {
    const signed = signedPlan();
    const machine = ephemeral(signed);
    await expect(controller({ directory: signed.directory, machine, address: '192.0.2.120' })).rejects.toThrow(
      /management-address-observed: MAAS observed 192\.0\.2\.120, not the reserved 192\.0\.2\.50/,
    );
    expect(machine.calls).toEqual(['discover']);
  });

  it('observes the machine again after a run that met another system on it, and continues the same plan', async () => {
    const signed = signedPlan();
    const machine = ephemeral(signed);
    await expect(controller({ directory: signed.directory, machine, address: '192.0.2.120' })).rejects.toThrow();
    expect(passed(recordOf(signed))).toEqual(['planned', 'maas-discovered']);
    const record = await controller({ directory: signed.directory, machine });
    expect(passed(record).at(-1)).toBe('installed');
    expect(record.entries.findLast(({ stage }) => stage === 'management-address-observed').evidence).toMatchObject({
      address: '192.0.2.50',
    });
  });

  it('waits for the SSH service of a machine that still loads the installer, and changes no record until it answers', async () => {
    const signed = signedPlan();
    const machine = ephemeral(signed);
    const waits = [];
    const silent = { scan: async () => null, bootTimeoutMs: 20, waiting: (reason) => waits.push(reason) };
    await expect(controller({ directory: signed.directory, machine, ...silent })).rejects.toThrow(
      /192\.0\.2\.50:22 answered no SSH host key .* run again/,
    );
    expect(waits).toEqual([expect.stringMatching(/waits for SSH at 192\.0\.2\.50:22/)]);
    expect(recordOf(signed).state).toBe('in-progress');
    let scans = 0;
    const scan = async () => (++scans < 4 ? null : { key: EPHEMERAL_KEY, fingerprint: HOST_FINGERPRINT });
    const record = await controller({ directory: signed.directory, machine, scan });
    expect(scans).toBe(4);
    expect(passed(record).at(-1)).toBe('installed');
  });

  it('counts the limit of the SSH wait from the last byte of the boot files', async () => {
    const signed = signedPlan();
    const machine = ephemeral(signed);
    const answersAt = Date.now() + 100;
    const scan = async () => (Date.now() < answersAt ? null : { key: EPHEMERAL_KEY, fingerprint: HOST_FINGERPRINT });
    const slow = { scan, bootTimeoutMs: 30, pollMs: 5 };
    await expect(controller({ directory: signed.directory, machine, ...slow })).rejects.toThrow(/run again/);
    const servedAt = () => Date.now();
    const record = await controller({ directory: signed.directory, machine, ...slow, servedAt });
    expect(passed(record).at(-1)).toBe('installed');
  });

  it('fails before any disk write when the selection is ambiguous or names no disk', async () => {
    for (const selection of [
      { ...SELECTED, status: 'ambiguous', device: '', reason: '2 NVMe disks are equally plausible' },
      { ...SELECTED, status: 'none', device: '', reason: 'no internal disk is eligible' },
    ]) {
      const signed = signedPlan();
      const machine = ephemeral({ ...signed, selection });
      await expect(controller({ directory: signed.directory, machine })).rejects.toThrow(
        new RegExp(`disk-selected: the disk selection is ${selection.status}`),
      );
      expect(machine.calls.some((call) => call.startsWith('install'))).toBe(false);
      expect(recordOf(signed).state).toBe('failed');
      fs.rmSync(nodePath.join(scratch, 'controller-state'), { recursive: true, force: true });
    }
  });

  it('pins the host key of the first answer, and fails a later run on another key before any request', async () => {
    const signed = signedPlan();
    const ambiguous = ephemeral({ ...signed, selection: { ...SELECTED, status: 'ambiguous', device: '' } });
    await expect(controller({ directory: signed.directory, machine: ambiguous })).rejects.toThrow(/disk-selected/);
    const next = ephemeral(signed);
    await expect(
      controller({ directory: signed.directory, machine: next, scanned: `SHA256:${'Z'.repeat(43)}` }),
    ).rejects.toThrow(/not the pinned key/);
    expect(next.calls).toEqual([]);
  });

  it('refuses a second plan for a machine while a run of the first plan lives', async () => {
    const first = signedPlan();
    acquireLease({
      root: nodePath.join(scratch, 'controller-state'),
      machine: MAC,
      planId: first.plan.planId,
      expiresAt: first.plan.expiresAt,
      owner: { host: os.hostname(), user: 'root', pid: process.ppid },
    });
    const second = signedPlan();
    const machine = ephemeral(second);
    await expect(controller({ directory: second.directory, machine })).rejects.toThrow(/holds 00:00:5e:00:53:01/);
    expect(machine.calls).toEqual(['discover']);
  });

  it('refuses a boot that runs another library before it reads the disk selection', async () => {
    const signed = signedPlan();
    const machine = ephemeral(signed);
    const tampered = {
      ...machine,
      ssh: (request) => {
        const result = machine.ssh(request);
        if (request.command !== 'inventory') return result;
        const inventory = JSON.parse(result.stdout);
        inventory.plan.artifacts.library = 'f'.repeat(64);
        return { ...result, stdout: `${JSON.stringify(inventory)}\n` };
      },
    };
    await expect(controller({ directory: signed.directory, machine: tampered })).rejects.toThrow(/another library/);
    expect(machine.calls).toEqual(['discover', 'inventory']);
  });

  it('needs recovery when the boot entry takes installer arguments or the install fails, and frees the machine for a new plan', async () => {
    for (const change of [
      { kernelOptions: ['root=UUID=f ro selinux=0 inst.ks=http://x/ks.cfg'] },
      { installFails: true },
    ]) {
      const signed = signedPlan();
      const stub = ephemeral({ ...signed, ...change });
      await expect(controller({ directory: signed.directory, machine: stub })).rejects.toThrow(/installed:/);
      expect(stub.calls).not.toContain('reboot');
      expect(recordOf(signed).state).toBe('recovery-required');
      expect(fs.readdirSync(nodePath.join(scratch, 'controller-state', 'leases'))).toEqual([]);
    }
  });
});

describe('the authority stages', () => {
  /** A plan the authority made, with the controller stages of its record passed. */
  const installed = ({ role = 'workstation', groups = {}, proof = '', withoutCluster = false } = {}) => {
    const documents = provisioningDocuments();
    const nodeId = role === 'workstation' ? 'node-s' : 'node-w';
    const node = { ...documents.node, role, kubernetesNodeName: nodeId };
    const spec = specFor({ nodeId, node, groups, withoutCluster });
    const made = createCommissioningPlan({
      spec,
      artifacts: artifactsOf(),
      controller: {
        nodeId: 'node-p',
        address: '192.0.2.10',
        bootUrl: `http://192.0.2.10:8888/${nodeId}`,
        publicKey: controllerKey.publicKey,
      },
      network: NETWORK,
      authority: '192.0.2.20',
      signingKey: authority.key,
      root: nodePath.join(scratch, 'state'),
    });
    const token = nodePath.join(nodePath.dirname(made.directory), 'boot_token');
    expect(fs.statSync(token).mode & 0o777).toBe(0o600);
    const file = nodePath.join(made.directory, PLAN_FILES.record);
    const actor = { actor: 'controller' };
    let record = readCommissioningRecord(file, {
      planId: made.planId,
      nodeId,
      digest: made.digest,
      workflowType: 'iso-ram',
    });
    record = passStage(record, 'maas-discovered', { ok: true }, actor);
    record = passStage(record, 'management-address-observed', { address: '192.0.2.50' }, actor);
    record = passStage(record, 'underpost-installer-booted', { hostKey: EPHEMERAL_KEY }, actor);
    record = passStage(record, 'installer-ssh-authenticated', { ok: true }, actor);
    record = passStage(record, 'disk-selected', { device: DISK }, actor);
    record = passStage(record, 'install-approved', { device: DISK }, actor);
    record = passStage(record, 'installing', { started: true }, actor);
    const shown =
      proof ||
      bootProofOf({
        token: fs.readFileSync(token, 'utf8').trim(),
        planDigest: made.digest,
        ephemeralHostKey: EPHEMERAL_KEY,
        hostKeys: [HOST_KEY],
      });
    record = passStage(record, 'installed', { hostKeys: [HOST_KEY], proof: shown }, actor);
    writeCommissioningRecord(file, record);
    return { ...made, spec, nodeId, token };
  };

  const installedNode = ({ spec, planId, digest, nodeId, keyStillLogsIn = false }) => {
    let enrolled = false;
    return {
      ssh: ({ command }) => {
        if (enrolled && !keyStillLogsIn) return { code: 255, stdout: '', stderr: 'Permission denied' };
        if (command === 'space') return { code: 0, stdout: `${JSON.stringify(SPACE)}\n`, stderr: '' };
        if (command !== 'status') return { code: 3, stdout: '', stderr: 'unknown' };
        const status = {
          planId,
          planDigest: digest,
          hostname: nodeId,
          os: { id: 'rocky', versionId: spec.os.release },
          selinux: 'Enforcing',
          firewalld: 'active',
          sshd: {
            port: '22',
            permitrootlogin: 'forced-commands-only',
            passwordauthentication: 'no',
            kbdinteractiveauthentication: 'no',
            allowtcpforwarding: 'no',
          },
          addresses: [`${spec.network.address}/24`],
          hostKeys: [HOST_KEY],
          node: 'v24.11.0',
          runtime: {
            architecture: 'x86_64',
            cpus: 4,
            memoryBytes: 8 * 1024 ** 3,
            swapBytes: 0,
            cgroup: 'cgroup2fs',
            rootFsType: 'xfs',
          },
        };
        return { code: 0, stdout: `${JSON.stringify(status)}\n`, stderr: '' };
      },
      stream: async () => {
        enrolled = true;
        const answer = {
          enrolled: true,
          engine: spec.sources.engine.commit,
          enginePrivate: spec.sources.enginePrivate.commit,
          wireguard: { publicKey: WIREGUARD_KEY },
        };
        return { code: 0, stdout: `${JSON.stringify(answer)}\n`, stderr: '' };
      },
    };
  };

  const bundles = async () => {
    const files = ['engine', 'enginePrivate'].map((name) => {
      const file = nodePath.join(scratch, `${name}.bundle`);
      fs.writeFileSync(file, name);
      return file;
    });
    const bundle = (file) => ({ size: fs.statSync(file).size, sha256: 'e'.repeat(64) });
    return {
      args: { engine: { bundle: bundle(files[0]) }, enginePrivate: { bundle: bundle(files[1]) } },
      files,
      cleanup() {},
    };
  };

  const executorOf = (made) => async () => ({
    nodeId: made.nodeId,
    policy: { state: 'verified', digest: made.spec.auth.policy.digest },
    checkouts: { engine: made.spec.sources.engine.commit, enginePrivate: made.spec.sources.enginePrivate.commit },
    catalog: 'c'.repeat(64),
    wireguard: {
      publicKey: WIREGUARD_KEY,
      addresses: [`${made.spec.wireguard.address}/24`],
      peers: [{ publicKey: made.spec.wireguard.hubPublicKey, allowedIps: ['10.0.0.0/24'] }],
      latestHandshake: new Date().toISOString(),
    },
  });

  /** A clock that only a wait moves, from the present on. */
  const clock = () => {
    const start = Date.now();
    let waited = 0;
    return {
      now: () => new Date(start + waited),
      sleep: async (ms) => {
        waited += ms;
      },
    };
  };

  const stages = (made, node, change = {}) =>
    runAuthorityStages({
      directory: made.directory,
      authorityKey: authority.publicKey,
      signingKey: authority.key,
      commissioningKey: made.key,
      bootTokenFile: made.token,
      pinHostKeys: () => {},
      executorStatus: executorOf(made),
      bundles,
      peerWireguardKey: WIREGUARD_KEY,
      route: () => ({ device: 'eth0', source: '192.0.2.20' }),
      ssh: node.ssh,
      stream: node.stream,
      ...clock(),
      ...change,
    });

  it('enrolls a workstation to ready, records no cluster membership, and signs the report', async () => {
    const made = installed();
    const node = installedNode(made);
    const pinned = [];
    const { record, waiting } = await stages(made, node, { pinHostKeys: (keys) => pinned.push(...keys) });
    expect(waiting).toBe('');
    expect(record.state).toBe('ready');
    expect(pinned).toEqual([HOST_KEY]);
    expect(fs.existsSync(made.key)).toBe(false);
    expect(fs.existsSync(made.token)).toBe(false);
    const cluster = record.entries.find(({ stage }) => stage === 'cluster-reconciled');
    expect(cluster).toMatchObject({
      result: 'not-applicable',
      reason: 'a workstation requests no Kubernetes membership',
    });
    const report = nodePath.join(made.directory, PLAN_FILES.report);
    const signers = nodePath.join(scratch, 'allowed_signers');
    fs.writeFileSync(signers, `${commissioningSignerLine(authority.publicKey)}\n`);
    childProcess.execFileSync(
      'ssh-keygen',
      ['-Y', 'verify', '-f', signers, '-I', 'authority', '-n', COMMISSIONING_NAMESPACE, '-s', `${report}.sig`],
      { input: fs.readFileSync(report), stdio: ['pipe', 'pipe', 'pipe'] },
    );
    expect(JSON.parse(fs.readFileSync(report, 'utf8'))).toMatchObject({
      nodeId: 'node-s',
      recordDigest: record.entries.at(-1).digest,
      disk: DISK,
    });
  });

  it('shows the steps of the node while it enrolls, and keeps its answer for the caller', async () => {
    const shown = [];
    let sshArgs;
    const result = await enrollStream({
      nodeId: 'node-s',
      target: { host: '192.0.2.10', port: 22 },
      keyPath: '/keys/one',
      knownHosts: '/keys/known_hosts',
      request: { bundles: {} },
      files: {},
      write: (name, text) => shown.push([name, text]),
      run: async (command, args, { onOutput }) => {
        sshArgs = args;
        onOutput('stderr', 'underpost: installs the npm packages\n');
        onOutput('stdout', '{"enrolled":true}\n');
        return { code: 0, stdout: '{"enrolled":true}\n', stderr: '' };
      },
    });
    expect(shown).toEqual([['stderr', 'underpost: installs the npm packages\n']]);
    expect(result.stdout).toBe('{"enrolled":true}\n');
    expect(sshArgs).toEqual(expect.arrayContaining(['ServerAliveInterval=15', 'root@192.0.2.10', 'enroll']));
  });

  it('fails on a route from another source address, and when the commissioning key still logs in', async () => {
    const routed = installed();
    await expect(
      stages(routed, installedNode(routed), { route: () => ({ device: 'wg0', source: '10.0.0.4' }) }),
    ).rejects.toThrow(/from 10\.0\.0\.4, not 192\.0\.2\.20/);

    const made = installed();
    await expect(stages(made, installedNode({ ...made, keyStillLogsIn: true }))).rejects.toThrow(
      /commissioning key still logs in/,
    );
  });

  it('refuses a session token that is missing or used, before it reaches the node', async () => {
    const made = installed();
    fs.rmSync(made.token);
    const node = installedNode(made);
    await expect(stages(made, node)).rejects.toThrow(/session token of .* is missing or used/);
    expect(
      recordOf({
        directory: made.directory,
        plan: { planId: made.planId, nodeId: made.nodeId, workflowType: 'iso-ram' },
        digest: made.digest,
      }).state,
    ).toBe('in-progress');
  });

  it('reports an OS and network test as ready-without-cluster, with no token issued', async () => {
    const made = installed({
      role: 'worker',
      groups: { control: ['node-c'], workers: ['node-w'] },
      withoutCluster: true,
    });
    const markInService = vi.fn();
    const { record } = await stages(made, installedNode(made), { cluster: null, markInService });
    expect(record.state).toBe('ready');
    // An OS and network test leaves the node in commissioning.
    expect(markInService).not.toHaveBeenCalled();
    expect(record.entries.find(({ stage }) => stage === 'cluster-reconciled')).toMatchObject({
      result: 'not-applicable',
      reason: 'an OS and network test: the operator left out the Kubernetes membership',
    });
    const report = JSON.parse(fs.readFileSync(nodePath.join(made.directory, PLAN_FILES.report), 'utf8'));
    expect(report.outcome).toBe('ready-without-cluster');
  });

  it('fails the first boot of an install that no boot medium of this plan proves, and keeps the token', async () => {
    const made = installed({ proof: 'b'.repeat(64) });
    await expect(stages(made, installedNode(made))).rejects.toThrow(/no proof of the boot medium of this plan/);
    expect(fs.existsSync(made.token)).toBe(true);
  });

  it('blocks the tunnel until the topology holds the key the node made, and writes it once the hub change is approved', async () => {
    const made = installed();
    const result = await stages(made, installedNode(made), { peerWireguardKey: '' });
    expect(result.waiting).toMatch(/needs key .* --approve-hub-change/);
    expect(result.record.state).toBe('blocked');
    const registered = [];
    const approved = await stages(made, installedNode(made), {
      peerWireguardKey: '',
      registerPeer: (key) => registered.push(key),
    });
    expect(registered).toEqual([WIREGUARD_KEY]);
    expect(approved.waiting).toMatch(/holds key .* now: commit and push engine-private, sync the hub/);
    expect(approved.waiting).toContain("--cmd 'wireguard --wireguard-setup --wireguard-start'");
  });

  it('blocks the tunnel that has no fresh handshake with the hub', async () => {
    const made = installed();
    const executorStatus = async () => {
      const status = await executorOf(made)();
      return { ...status, wireguard: { ...status.wireguard, latestHandshake: null } };
    };
    const { record, waiting } = await stages(made, installedNode(made), { executorStatus });
    expect(waiting).toBe('the tunnel has no handshake in the last 180 seconds');
    expect(record.entries.at(-1).stage).toBe('network-enrolled');
  });

  const WORKER = { role: 'worker', groups: { control: ['node-c'], workers: ['node-w'] } };
  const FACTS = {
    endpoint: '192.168.1.85:6443',
    kubeProxyEndpoint: '192.168.1.85:6443',
    certificateNames: ['kubernetes', 'localhost.localdomain', '192.168.1.85'],
    versions: { apiServer: 'v1.33.12', clusterConfiguration: 'v1.33.12', packages: { 'cri-o': '1.33.12' } },
  };
  const TOKEN = {
    tokenId: 'abcdef',
    token: 'abcdef.0123456789abcdef',
    expiresAt: 'later',
    caHash: `sha256:${'c'.repeat(64)}`,
    certificateKey: '',
  };

  /** Typed cluster operations of a control plane at 192.168.1.85 that records each call. */
  const clusterOf = ({
    facts = FACTS,
    joinFails = false,
    joins = true,
    startsAfter = 0,
    member = false,
    calls = [],
  } = {}) => {
    let starts = startsAfter;
    return {
      calls,
      managementHostOf: () => '192.168.1.85',
      membership: async ({ via, clusterFingerprint }) => {
        calls.push(`membership@${via}:${clusterFingerprint}`);
        const ready = member && starts-- <= 0;
        return {
          present: member,
          ready,
          readySince: ready ? '2026-12-23T21:54:00Z' : '',
          message: member && !ready ? 'the network plugin is not ready' : '',
          controlPlane: false,
          internalIp: member ? '192.0.2.50' : '',
          kubeletVersion: 'v1.33.12',
          containerRuntimeVersion: 'cri-o://1.33.12',
          cluster: facts,
        };
      },
      issue: async ({ via }) => {
        calls.push(`issue@${via}`);
        return TOKEN;
      },
      prepare: async ({ nodeId, kubernetesVersion, crioVersion }) =>
        calls.push(`prepare ${nodeId} ${kubernetesVersion} ${crioVersion}`),
      join: async (join) => {
        calls.push(join);
        if (joinFails) throw new Error('kubeadm join exited 1');
        member = joins;
      },
      revoke: async ({ via, tokenId }) => calls.push(`revoke ${tokenId}@${via}`),
      remove: async ({ via, nodeName }) => {
        calls.push(`remove ${nodeName}@${via}`);
        const removed = member;
        member = false;
        return { nodeName, removed };
      },
      leave: async ({ nodeId, topology }) => calls.push(`leave ${nodeId} ${topology}`),
    };
  };
  const issuesOf = ({ calls }) => calls.filter((call) => call === 'issue@node-c').length;

  it('joins a worker at the cluster endpoint with pinned versions, revokes the token and keeps it out of the record', async () => {
    const made = installed(WORKER);
    const cluster = clusterOf();
    let inService = 0;
    const markInService = () => (inService += 1);
    const { record } = await stages(made, installedNode(made), { cluster, markInService });
    expect(record.state).toBe('ready');
    expect(inService).toBe(1);
    const fingerprint = made.spec.cluster.fingerprint;
    expect(cluster.calls).toEqual([
      `membership@node-c:${fingerprint}`,
      'prepare node-w 1.33.12 1.33.12',
      'issue@node-c',
      {
        nodeId: 'node-w',
        operation: 'join-worker',
        topology: 'baremetal-kubeadm',
        nodeName: 'node-w',
        endpoint: '192.168.1.85:6443',
        kubernetesVersion: '1.33.12',
        crioVersion: '1.33.12',
        token: TOKEN,
      },
      'revoke abcdef@node-c',
      `membership@node-c:${fingerprint}`,
      `membership@node-c:${fingerprint}`,
    ]);
    const text = fs.readFileSync(nodePath.join(made.directory, PLAN_FILES.record), 'utf8');
    expect(text).not.toContain(TOKEN.token);
    const evidence = record.entries.find(({ stage }) => stage === 'cluster-reconciled').evidence;
    expect(evidence).toMatchObject({
      topology: 'baremetal-kubeadm',
      fingerprint,
      pins: { kubernetes: '1.33.12', crio: '1.33.12' },
      token: { tokenId: 'abcdef', expiresAt: 'later', revoked: true },
    });
    expect(record.entries.at(-1).evidence.readySince).toBe('2026-12-23T21:54:00Z');
  });

  it('checks a ready node again after its plan expired, signs a lost report again and repeats no stage', async () => {
    const made = installed(WORKER);
    const cluster = clusterOf();
    const markInService = vi.fn();
    const { record } = await stages(made, installedNode(made), { cluster, markInService });
    const report = nodePath.join(made.directory, PLAN_FILES.report);
    const signed = fs.readFileSync(report, 'utf8');
    const later = { cluster, markInService, now: () => new Date(Date.now() + 30 * 24 * 3600 * 1000) };
    const executorStatus = async () => {
      const status = await executorOf(made)();
      status.wireguard.latestHandshake = later.now().toISOString();
      return status;
    };
    const again = await stages(made, installedNode(made), { ...later, executorStatus });
    expect(again).toMatchObject({ waiting: '', record: { entries: { length: record.entries.length } } });
    expect(fs.readFileSync(report, 'utf8')).toBe(signed);
    fs.rmSync(`${report}.sig`);
    await stages(made, installedNode(made), { ...later, executorStatus });
    expect(fs.existsSync(`${report}.sig`)).toBe(true);
    expect(markInService).toHaveBeenCalledTimes(3);
    expect(issuesOf(cluster)).toBe(1);
  });

  it('refuses an expired plan while the node has no identity', async () => {
    const made = installed(WORKER);
    const now = () => new Date(Date.now() + 30 * 24 * 3600 * 1000);
    await expect(stages(made, installedNode(made), { cluster: clusterOf(), now })).rejects.toThrow(/expired/);
  });

  it('issues no token for a node that joined in a run that stopped', async () => {
    const made = installed(WORKER);
    const cluster = clusterOf({ member: true, startsAfter: 1 });
    expect((await stages(made, installedNode(made), { cluster })).record.state).toBe('ready');
    expect(issuesOf(cluster)).toBe(0);
  });

  it('joins a node that the cluster lost again, from the same plan', async () => {
    const made = installed(WORKER);
    await stages(made, installedNode(made), { cluster: clusterOf() });
    const cluster = clusterOf();
    const { record } = await stages(made, installedNode(made), { cluster });
    expect(record.state).toBe('ready');
    expect(record.entries.slice(-3).map(({ stage, result }) => `${stage} ${result}`)).toEqual([
      'cluster-reconciled withdrawn',
      'cluster-reconciled passed',
      'ready passed',
    ]);
    expect(issuesOf(cluster)).toBe(1);
    const report = JSON.parse(fs.readFileSync(nodePath.join(made.directory, PLAN_FILES.report), 'utf8'));
    expect(report.recordDigest).toBe(record.entries.at(-1).digest);
  });

  it('takes a worker out of the cluster before it resets the node, and the same plan joins it again', async () => {
    const made = installed(WORKER);
    const cluster = clusterOf();
    const report = nodePath.join(made.directory, PLAN_FILES.report);
    const withdraw = () =>
      withdrawMember({
        directory: made.directory,
        authorityKey: authority.publicKey,
        cluster,
        markCommissioning: () => cluster.calls.push('document'),
      });
    await expect(withdraw()).rejects.toThrow(/did not join yet/);
    await stages(made, installedNode(made), { cluster });
    cluster.calls.length = 0;
    const { record, removed } = await withdraw();
    expect(removed).toBe(true);
    expect(cluster.calls).toEqual(['remove node-w@node-c', 'document', 'leave node-w baremetal-kubeadm']);
    expect(record.state).toBe('in-progress');
    expect(fs.existsSync(report) || fs.existsSync(`${report}.sig`)).toBe(false);
    // A second run resets the node again and adds nothing to the record.
    expect(await withdraw()).toMatchObject({ removed: false, record: { entries: { length: record.entries.length } } });

    expect((await stages(made, installedNode(made), { cluster })).record.state).toBe('ready');
    expect(issuesOf(cluster)).toBe(1);
    expect(fs.existsSync(report)).toBe(true);
  });

  it('keeps the record and the node document when the control plane refuses the removal', async () => {
    const made = installed(WORKER);
    const cluster = clusterOf();
    await stages(made, installedNode(made), { cluster });
    const markCommissioning = vi.fn();
    const refusing = {
      ...cluster,
      remove: async () => {
        throw new Error('node-w stays in the cluster, it has 1 workloads: pod default/web');
      },
    };
    await expect(
      withdrawMember({
        directory: made.directory,
        authorityKey: authority.publicKey,
        cluster: refusing,
        markCommissioning,
      }),
    ).rejects.toThrow(/stays in the cluster/);
    expect(markCommissioning).not.toHaveBeenCalled();
    expect(cluster.calls.some((call) => `${call}`.startsWith('leave'))).toBe(false);
    expect(fs.existsSync(nodePath.join(made.directory, PLAN_FILES.report))).toBe(true);
  });

  it('blocks a join at a loopback cluster endpoint before any token exists', async () => {
    const made = installed(WORKER);
    const loopback = {
      ...FACTS,
      endpoint: 'localhost.localdomain:6443',
      kubeProxyEndpoint: 'localhost.localdomain:6443',
    };
    const cluster = clusterOf({ facts: loopback });
    const result = await stages(made, installedNode(made), { cluster });
    expect(result.record.state).toBe('blocked');
    expect(result.waiting).toMatch(/localhost\.localdomain:6443 is a loopback name/);
    expect(cluster.calls.filter((call) => typeof call !== 'string' || call.startsWith('issue'))).toEqual([]);
  });

  it('revokes the token when the join fails, and fails when the node is no ready member', async () => {
    const made = installed(WORKER);
    const failing = clusterOf({ joinFails: true });
    await expect(stages(made, installedNode(made), { cluster: failing })).rejects.toThrow(/kubeadm join exited 1/);
    expect(failing.calls).toContain('revoke abcdef@node-c');

    const next = installed(WORKER);
    await expect(stages(next, installedNode(next), { cluster: clusterOf({ joins: false }) })).rejects.toThrow(
      /node-w is no member of the cluster/,
    );
  });

  it('makes one more token when the first one expired before the node joined, and no third one', async () => {
    const start = Date.now();
    /** Each join takes `minutes` of the 15 minutes of its token, and fails `failures` times. */
    const enrolling = async ({ minutes, failures }) => {
      const made = installed(WORKER);
      const cluster = clusterOf();
      let clock = start;
      let failed = 0;
      const { issue, join } = cluster;
      const lines = [];
      const result = await stages(made, installedNode(made), {
        now: () => new Date(clock),
        progress: (line) => lines.push(line),
        cluster: {
          ...cluster,
          issue: async (params) => ({
            ...(await issue(params)),
            expiresAt: new Date(clock + 15 * 60 * 1000).toISOString(),
          }),
          join: async (params) => {
            clock += minutes * 60 * 1000;
            failed += 1;
            if (failed <= failures) throw new Error('kubeadm join exited 1');
            // The handshake of the node is as old as the test.
            clock = start;
            return join(params);
          },
        },
      }).catch((error) => ({ error }));
      return { ...result, lines, issued: issuesOf(cluster), revoked: cluster.calls.filter((c) => /^revoke/.test(c)) };
    };
    const late = await enrolling({ minutes: 16, failures: 1 });
    expect(late.record.state).toBe('ready');
    expect(late).toMatchObject({ issued: 2, revoked: { length: 2 } });
    expect(late.lines).toContain('the join token expired before the node joined: joins again with a new one');
    const never = await enrolling({ minutes: 16, failures: 5 });
    expect(never.error.message).toMatch(/kubeadm join exited 1/);
    expect(never).toMatchObject({ issued: 2, revoked: { length: 2 } });
    // A join that fails with a valid token is no expired token.
    const broken = await enrolling({ minutes: 1, failures: 1 });
    expect(broken.error.message).toMatch(/kubeadm join exited 1/);
    expect(broken).toMatchObject({ issued: 1, revoked: { length: 1 } });
  });

  it('makes no token when the preparation of the node fails', async () => {
    const made = installed(WORKER);
    const cluster = clusterOf();
    const prepare = async () => {
      throw new Error('the preparation of node-w failed: no package');
    };
    await expect(stages(made, installedNode(made), { cluster: { ...cluster, prepare } })).rejects.toThrow(/no package/);
    expect(issuesOf(cluster)).toBe(0);
  });

  it('takes the evidence of a node that enrolled in a run that lost its answer', async () => {
    const made = installed(WORKER);
    const node = installedNode(made);
    const stream = async (params) => {
      await node.stream(params);
      return { code: 255, stdout: '', stderr: 'Connection closed' };
    };
    await expect(stages(made, { ...node, stream }, { cluster: clusterOf() })).rejects.toThrow(/enroll of node-w/);
    const again = vi.fn();
    const { record } = await stages(made, { ...node, stream: again }, { cluster: clusterOf() });
    expect(record.state).toBe('ready');
    expect(again).not.toHaveBeenCalled();
    const enrolled = record.entries.find(({ stage }) => stage === 'identity-enrolled').evidence;
    expect(enrolled).toMatchObject({ wireguardPublicKey: WIREGUARD_KEY, commissioningKeyRefused: true });
  });

  it('sends no pair to a node whose engine directory has no room for a second package tree', async () => {
    for (const engine of [
      { free: 1024 ** 3, inodes: 1e7 },
      { free: 30 * 1024 ** 3, inodes: 1000 },
    ]) {
      const made = installed(WORKER);
      const node = installedNode(made);
      const stream = vi.fn();
      const ssh = (params) =>
        params.command === 'space'
          ? { code: 0, stdout: JSON.stringify({ ...SPACE, engine }), stderr: '' }
          : node.ssh(params);
      await expect(stages(made, { ssh, stream }, { cluster: clusterOf() })).rejects.toThrow(
        /the engine directory of node-w has \d+ bytes and \d+ inodes free/,
      );
      expect(stream).not.toHaveBeenCalled();
    }
    const made = installed(WORKER);
    const node = installedNode(made);
    const ssh = (params) =>
      params.command === 'space' ? { code: 0, stdout: '{"free":9e9}', stderr: '' } : node.ssh(params);
    await expect(stages(made, { ssh, stream: vi.fn() }, { cluster: clusterOf() })).rejects.toThrow(
      /the system of node-w is older than this checkout/,
    );
  });

  it('waits for a new member until its network pods run', async () => {
    const made = installed(WORKER);
    const cluster = clusterOf({ startsAfter: 8 });
    const lines = [];
    const progress = (line) => lines.push(line);
    const { record } = await stages(made, installedNode(made), { cluster, progress });
    expect(record.state).toBe('ready');
    expect(lines).toEqual([
      expect.stringMatching(/^installs Kubernetes 1\.33\.12 and CRI-O 1\.33\.12, then joins the cluster/),
      'waits (0 s): node-w is not Ready: the network plugin is not ready',
      'waits (30 s): node-w is not Ready: the network plugin is not ready',
    ]);
    expect(issuesOf(cluster)).toBe(1);
  });

  it('is ready at the first read with nothing missing, and blocks on the reason that stays', async () => {
    /** The handshake is stale from the third status on: two come before the stage `ready`. */
    const statusOf = (made, staleReads) => {
      let reads = 0;
      return async () => {
        const status = await executorOf(made)();
        reads += 1;
        if (reads > 3 && reads <= 3 + staleReads) status.wireguard.latestHandshake = null;
        return status;
      };
    };
    const brief = installed(WORKER);
    const lines = [];
    const passed = await stages(brief, installedNode(brief), {
      cluster: clusterOf(),
      executorStatus: statusOf(brief, 2),
      progress: (line) => lines.push(line),
    });
    expect(passed.record.state).toBe('ready');
    expect(lines.slice(1)).toEqual(['waits (0 s): the tunnel has no handshake in the last 180 seconds']);

    const made = installed(WORKER);
    const result = await stages(made, installedNode(made), {
      cluster: clusterOf(),
      executorStatus: statusOf(made, Infinity),
    });
    expect(result.record.state).toBe('blocked');
    expect(result.waiting).toBe('the tunnel has no handshake in the last 180 seconds');
    expect(fs.existsSync(nodePath.join(made.directory, PLAN_FILES.report))).toBe(false);
  });

  describe('an NFS root', () => {
    /** A plan of the NFS root of a workstation, signed with its manifest, whose node mounted its release. */
    const mounted = ({ sshHostKeys = [], role = 'workstation', groups = {} } = {}) => {
      const documents = nfsRootDocuments();
      const nodeId = role === 'workstation' ? 'node-s' : 'node-w';
      const node = { ...documents.node, role, kubernetesNodeName: nodeId, sshHostKeys };
      const spec = provisioningSpecOf({
        ...nfsRootDocuments({ nodeId, node, groups }),
        policy: policyOf({ nodeId, authorityKey: authority.publicKey }),
      });
      const manifest = rootfsManifestOf(nfsRootBuildOf(spec));
      const made = createCommissioningPlan({
        spec,
        artifacts: { rootfs: canonicalJson(manifest) },
        controller: { nodeId: 'node-p' },
        network: NETWORK,
        authority: '192.0.2.20',
        signingKey: authority.key,
        root: nodePath.join(scratch, 'state'),
      });
      const file = nodePath.join(made.directory, PLAN_FILES.record);
      const plan = { planId: made.planId, nodeId, workflowType: 'chroot-container' };
      let record = readCommissioningRecord(file, { ...plan, digest: made.digest });
      for (const [stage, evidence] of [
        ['rootfs-verified', { target: 'node-n' }],
        ['nfs-exported', { target: 'node-n' }],
        ['tftp-published', { service: 'node-p' }],
        ['eeprom-config-prepared', { board: 'rpi4-model-b' }],
        ['maas-discovered', { macAddress: MAC }],
        ['management-address-observed', { address: '192.0.2.50' }],
        ['nfs-root-mounted', { target: 'node-n', releaseId: NFS_RELEASE }],
      ])
        record = passStage(record, stage, evidence, { actor: 'authority' });
      writeCommissioningRecord(file, record);
      const token = nodePath.join(nodePath.dirname(made.directory), 'boot_token');
      return { ...made, spec, manifest, nodeId, token };
    };

    const STATE_MOUNTS = Object.fromEntries([
      ...NODE_STATE.identityPaths.map((path) => [path, 'nfs']),
      ...NODE_STATE.runtimePaths.map((path) => [path, NODE_STATE.runtimeFsType]),
    ]);

    /** The NFS-root node: its status over the commissioning key, with its persistent state and the boot proof. */
    const bootedNode = (made, change = {}) => {
      let enrolled = false;
      const status = () => ({
        planId: made.planId,
        planDigest: made.digest,
        hostname: made.nodeId,
        os: { id: 'rocky', versionId: made.spec.os.release },
        selinux: 'Disabled',
        firewalld: 'active',
        sshd: {
          port: '22',
          permitrootlogin: 'forced-commands-only',
          passwordauthentication: 'no',
          kbdinteractiveauthentication: 'no',
          allowtcpforwarding: 'no',
        },
        addresses: ['192.0.2.50/24'],
        hostKeys: [HOST_KEY],
        node: 'v24.11.0',
        machineId: machineIdOf(made.nodeId),
        runtime: {
          architecture: 'aarch64',
          model: 'Raspberry Pi 4 Model B Rev 1.4',
          cpus: 4,
          memoryBytes: 4 * 1024 ** 3,
          swapBytes: 0,
          cgroup: 'cgroup2fs',
          rootFsType: 'nfs',
        },
        state: {
          source: `${stateConfigOf(made.spec).server}:${stateConfigOf(made.spec).path}`,
          nodeId: made.nodeId,
          layout: NODE_STATE.layout,
          mounts: STATE_MOUNTS,
          hostKeyInState: true,
        },
        bootProof: fs.existsSync(made.token)
          ? bootProofOf({
              token: fs.readFileSync(made.token, 'utf8').trim(),
              planDigest: made.digest,
              ephemeralHostKey: '',
              hostKeys: [HOST_KEY],
            })
          : '',
        ...change,
      });
      return {
        ssh: ({ command }) => {
          if (enrolled) return { code: 255, stdout: '', stderr: 'Permission denied' };
          if (command === 'space') return { code: 0, stdout: `${JSON.stringify(SPACE)}\n`, stderr: '' };
          return { code: 0, stdout: `${JSON.stringify(status())}\n`, stderr: '' };
        },
        stream: async () => {
          enrolled = true;
          const answer = {
            enrolled: true,
            engine: made.spec.sources.engine.commit,
            enginePrivate: made.spec.sources.enginePrivate.commit,
            wireguard: { publicKey: WIREGUARD_KEY },
          };
          return { code: 0, stdout: `${JSON.stringify(answer)}\n`, stderr: '' };
        },
      };
    };

    const scanned = () => ({ key: HOST_KEY, fingerprint: HOST_FINGERPRINT });

    it('enrolls the node from its persistent state and its boot token to ready, and pins its host key', async () => {
      const made = mounted();
      const node = bootedNode(made);
      const pinned = [];
      const { record, waiting } = await stages(made, node, {
        scan: scanned,
        pinHostKeys: (keys) => pinned.push(...keys),
      });
      expect(waiting).toBe('');
      expect(record.state).toBe('ready');
      expect(pinned).toEqual([HOST_KEY]);
      expect(fs.existsSync(made.token)).toBe(false);
      const evidence = (stage) => record.entries.find((entry) => entry.stage === stage).evidence;
      expect(evidence('nfs-state-verified')).toMatchObject({ hostKeys: [HOST_KEY], fingerprint: HOST_FINGERPRINT });
      expect(evidence('node-bootstrap-authenticated')).toMatchObject({ proof: 'nfs-root-token' });
      const report = JSON.parse(fs.readFileSync(nodePath.join(made.directory, PLAN_FILES.report), 'utf8'));
      expect(report).toMatchObject({ workflowType: 'chroot-container', rootfs: NFS_RELEASE });
    });

    it('blocks with no host key, and fails a host key the node does not pin, runtime data on NFS or a wrong proof', async () => {
      const blocked = mounted();
      const none = await stages(blocked, bootedNode(blocked), {
        scan: () => null,
        stateFailure: async () => 'STATE_UNREACHABLE: no export',
      });
      expect(none.waiting).toMatch(/answers no SSH host key: STATE_UNREACHABLE: no export/);

      const pinned = mounted({ sshHostKeys: ['ssh-ed25519 AAAAother'] });
      await expect(stages(pinned, bootedNode(pinned), { scan: scanned })).rejects.toThrow(
        /which the node document does not pin/,
      );

      const onNfs = mounted();
      const node = bootedNode(onNfs);
      const state = JSON.parse(node.ssh({ command: 'status' }).stdout).state;
      const nfsState = bootedNode(onNfs, {
        state: { ...state, mounts: { ...STATE_MOUNTS, 'var/lib/kubelet': 'nfs' } },
      });
      await expect(stages(onNfs, nfsState, { scan: scanned })).rejects.toThrow(/var\/lib\/kubelet is on nfs/);

      const forged = mounted();
      await expect(
        stages(forged, bootedNode(forged, { bootProof: 'f'.repeat(64) }), { scan: scanned }),
      ).rejects.toThrow(/proves no boot token of this plan/);
      expect(fs.existsSync(forged.token)).toBe(true);
    });

    it('refuses a node of another model before it reaches the cluster', async () => {
      const made = mounted(WORKER);
      const cluster = clusterOf();
      const { runtime } = JSON.parse(bootedNode(made).ssh({ command: 'status' }).stdout);
      const node = bootedNode(made, { runtime: { ...runtime, model: 'Raspberry Pi 5 Model B Rev 1.0' } });
      await expect(stages(made, node, { scan: scanned, cluster })).rejects.toThrow(
        /is a Raspberry Pi 5 Model B Rev 1\.0, not a Raspberry Pi 4 Model B/,
      );
      expect(issuesOf(cluster)).toBe(0);
    });

    it('joins a worker that the cluster has already with its new root, and waits until it is ready', async () => {
      const made = mounted(WORKER);
      // The member is known from its last release, and is not ready before the new root joins.
      const cluster = clusterOf({ member: true, startsAfter: 1 });
      const markInService = vi.fn();
      const { record } = await stages(made, bootedNode(made), { scan: scanned, cluster, markInService });
      expect(record.state).toBe('ready');
      expect(issuesOf(cluster)).toBe(1);
      expect(markInService).toHaveBeenCalledTimes(1);
    });
  });
});

describe('the cluster operations of the enrollment', () => {
  it('sends the token in the body only, with its digest, the cluster endpoint and the pins in the arguments', async () => {
    const { plan } = signedPlan();
    const sent = [];
    const bodies = [];
    const send = async (params) => {
      sent.push(params);
      if (params.body)
        bodies.push({ text: fs.readFileSync(params.body, 'utf8'), mode: fs.statSync(params.body).mode & 0o777 });
      return { ok: true, stdout: `${JSON.stringify({ ok: params.action })}\n`, stderr: '' };
    };
    const operations = clusterOperationsOf({
      plan,
      scratch,
      send,
      nodes: () => [{ nodeName: 'node-c', host: '192.168.1.85' }],
      connect: ({ nodeId }) => ({ host: nodeId }),
      confirmed: (nodeId, work) => {
        sent.push({ action: 'confirm', connection: { host: nodeId } });
        return work();
      },
    });
    expect(operations.managementHostOf('node-c')).toBe('192.168.1.85');
    expect(() => operations.managementHostOf('node-x')).toThrow(/names no managementHost/);
    const fingerprint = plan.spec.cluster.fingerprint;
    const member = { via: 'node-c', nodeName: 'node-w', clusterFingerprint: fingerprint };
    await operations.membership(member);
    await operations.prepare({
      nodeId: 'node-w',
      topology: 'baremetal-kubeadm',
      nodeName: 'node-w',
      kubernetesVersion: '1.33.12',
      crioVersion: '1.33.12',
    });
    await operations.issue({ ...member, controlPlane: false });
    await operations.join({
      nodeId: 'node-w',
      operation: 'join-worker',
      topology: 'baremetal-kubeadm',
      nodeName: 'node-w',
      endpoint: '192.168.1.85:6443',
      kubernetesVersion: '1.33.12',
      crioVersion: '1.33.12',
      token: TOKEN_OF_ENROLLMENT,
    });
    await operations.revoke({ ...member, controlPlane: false, tokenId: 'abcdef' });
    await operations.assignRole(member);
    expect(sent.map(({ action, connection }) => `${action}@${connection.host}`)).toEqual([
      'cluster-member@node-c',
      'confirm@node-w',
      'cluster-join@node-w',
      'confirm@node-c',
      'cluster-token@node-c',
      'confirm@node-w',
      'cluster-join@node-w',
      'confirm@node-c',
      'cluster-token@node-c',
      'confirm@node-c',
      'cluster-token@node-c',
    ]);
    expect(sent.at(-1).args).toEqual({
      stage: 'role',
      nodeName: 'node-w',
      clusterFingerprint: fingerprint,
      controlPlane: false,
      tokenId: '',
    });
    await operations.remove(member);
    expect(sent.at(-1).args).toMatchObject({ stage: 'remove', nodeName: 'node-w', controlPlane: false });
    await operations.leave({ nodeId: 'node-w', nodeName: 'node-w', topology: 'baremetal-kubeadm' });
    expect(sent.at(-2)).toEqual({ action: 'confirm', connection: { host: 'node-w' } });
    expect(sent.at(-1).args).toEqual({
      operation: 'leave-worker',
      topology: 'baremetal-kubeadm',
      nodeName: 'node-w',
    });
    expect(sent.at(-1).body).toBeUndefined();
    const [preparation, join] = sent.filter(({ action }) => action === 'cluster-join');
    expect(preparation.body).toBeUndefined();
    expect(preparation.args).toEqual({
      operation: 'prepare-member',
      topology: 'baremetal-kubeadm',
      nodeName: 'node-w',
      kubernetesVersion: '1.33.12',
      crioVersion: '1.33.12',
    });
    expect(join.args).toEqual({
      operation: 'join-worker',
      topology: 'baremetal-kubeadm',
      nodeName: 'node-w',
      endpoint: '192.168.1.85:6443',
      caHash: TOKEN_OF_ENROLLMENT.caHash,
      tokenId: 'abcdef',
      advertiseAddress: '',
      secretSha256: sha256(bodies[0].text),
      kubernetesVersion: '1.33.12',
      crioVersion: '1.33.12',
    });
    expect(JSON.stringify(join.args)).not.toContain(TOKEN_OF_ENROLLMENT.token);
    expect(bodies[0]).toEqual({
      text: JSON.stringify({ token: TOKEN_OF_ENROLLMENT.token, certificateKey: '' }),
      mode: 0o600,
    });
    expect(fs.existsSync(join.body)).toBe(false);
    expect(join.stream).toBe(true);
    expect(typeof join.expect).toBe('function');
    expect(() => join.expect({ nodeId: 'node-w', catalog: 'old' })).toThrow(/runs catalog old/);
  });
});

describe('a node that goes in service', () => {
  const specOf = (operation) => ({
    cluster: { operation, controlPlane: 'node-c', kubernetesNodeName: 'node-w', fingerprint: 'fp' },
  });

  const serviceOf = async (operation, assignRole = async () => {}, { principals = [], calls = [] } = {}) => {
    await putInService({
      nodeId: 'node-w',
      spec: specOf(operation),
      policy: { principals },
      cluster: {
        assignRole: async (member) => {
          calls.push(member);
          await assignRole();
        },
      },
      write: () => calls.push('document'),
    });
    return calls;
  };

  it('opens a worker for workloads on its control plane, then leaves commissioning in its document', async () => {
    expect(await serviceOf('join-worker')).toEqual([
      { via: 'node-c', nodeName: 'node-w', clusterFingerprint: 'fp' },
      'document',
    ]);
    for (const operation of ['join-control-plane', 'none']) expect(await serviceOf(operation)).toEqual(['document']);
  });

  it('stays in commissioning while the event dispatcher has no account on it', async () => {
    const accounts = [{ nodeId: 'node-c', unixUsername: 'underpost-event', grants: [] }];
    const calls = [];
    await expect(
      serviceOf('join-worker', undefined, { principals: [{ id: 'service:event-dispatcher', accounts }], calls }),
    ).rejects.toThrow(/cannot take it in service: service:event-dispatcher has no account on node-w/);
    expect(calls).toEqual([]);
  });

  it('stays in commissioning when the control plane does not open it for workloads', async () => {
    const refused = async () => {
      throw new Error('stage is not issue or revoke');
    };
    const calls = [];
    await expect(serviceOf('join-worker', refused, { calls })).rejects.toThrow(
      /did not open it for workloads: run --enroll again\. The reason: stage is not issue or revoke/,
    );
    expect(calls).not.toContain('document');
  });
});

describe('the installer library', () => {
  const GiB = 1024 ** 3;
  /** The sysfs device path of a whole disk on its bus, as the kernel names it. */
  const BUS_PATHS = {
    nvme: (name) => `devices/pci0000:00/0000:00:1d.0/0000:3a:00.0/nvme/nvme${/\d+/.exec(name)[0]}/${name}`,
    sata: (name) => `devices/pci0000:00/0000:00:17.0/ata1/host0/target0:0:0/0:0:0:0/block/${name}`,
    usb: (name) => `devices/pci0000:00/0000:00:14.0/usb2/2-1/2-1:1.0/host6/target6:0:0/6:0:0:0/block/${name}`,
    mmc: (name) => `devices/pci0000:00/0000:00:1c.0/mmc_host/mmc0/mmc0:0001/block/${name}`,
    virtio: (name) => `devices/pci0000:00/0000:00:04.0/virtio1/block/${name}`,
  };
  const NVME = { name: 'nvme0n1', bus: 'nvme', size: 512 * GiB, byId: [nodePath.basename(DISK)], serial: 'S0000000' };
  const SSD = { name: 'sda', bus: 'sata', size: 256 * GiB };
  const HDD = { name: 'sdb', bus: 'sata', size: 1024 * GiB, rotational: true };
  const EMMC = { name: 'mmcblk0', bus: 'mmc', size: 64 * GiB };
  const STICK = { name: 'sdc', bus: 'usb', size: 16 * GiB, removable: true };
  const EXTERNAL = { name: 'sdd', bus: 'usb', size: 2048 * GiB };

  /** A fake machine: whole disks on their buses in sysfs, /dev/disk/by-id links, mounts, swaps and one NIC. */
  const machineRoot = ({ disks = [NVME], mounts = '', swaps = '' } = {}) => {
    const root = fs.mkdtempSync(nodePath.join(scratch, 'machine-'));
    const write = (path, text) => {
      fs.mkdirSync(nodePath.dirname(nodePath.join(root, path)), { recursive: true });
      fs.writeFileSync(nodePath.join(root, path), `${text}\n`);
    };
    fs.mkdirSync(nodePath.join(root, 'sys/block'), { recursive: true });
    fs.mkdirSync(nodePath.join(root, 'dev/disk/by-id'), { recursive: true });
    for (const disk of disks) {
      const device = BUS_PATHS[disk.bus](disk.name);
      const base = `sys/${device}`;
      write(`${base}/size`, disk.size / 512);
      write(`${base}/removable`, disk.removable ? 1 : 0);
      write(`${base}/ro`, disk.readOnly ? 1 : 0);
      write(`${base}/queue/rotational`, disk.rotational ? 1 : 0);
      fs.mkdirSync(nodePath.join(root, base, 'holders'), { recursive: true });
      for (const holder of disk.holders ?? []) fs.mkdirSync(nodePath.join(root, base, 'holders', holder));
      if (disk.bus === 'nvme') write(`${base}/device/transport`, disk.transport ?? 'pcie');
      if (disk.bus === 'mmc') write(`${base}/device/type`, disk.card ?? 'MMC');
      if (disk.serial) write(`${base}/device/serial`, disk.serial);
      for (const part of disk.parts ?? []) {
        fs.mkdirSync(nodePath.join(root, base, part, 'holders'), { recursive: true });
        write(`dev/${part}`, '');
      }
      fs.symlinkSync(nodePath.join('..', device), nodePath.join(root, 'sys/block', disk.name));
      write(`dev/${disk.name}`, '');
      for (const id of disk.byId ?? [`${disk.bus}-Fixture_${disk.name}`])
        fs.symlinkSync(`../../${disk.name}`, nodePath.join(root, 'dev/disk/by-id', id));
    }
    write('sys/class/net/eth0/address', '00:00:5E:00:53:01');
    write('proc/mounts', mounts || 'tmpfs /run tmpfs rw 0 0');
    write('proc/swaps', `Filename Type Size Used Priority${swaps ? `\n${swaps}` : ''}`);
    write('proc/cmdline', `BOOT_IMAGE=vmlinuz underpost.plan=cp-1 underpost.token=${'a'.repeat(64)}`);
    fs.mkdirSync(nodePath.join(root, 'run'), { recursive: true });
    return root;
  };

  const envOf = (root, { directory = scratch, plan = { nodeId: 'node-w', workflowId: 'wf-rocky' } } = {}) => ({
    PATH: process.env.PATH,
    UNDERPOST_SYS: nodePath.join(root, 'sys'),
    UNDERPOST_DEV_ROOT: root,
    UNDERPOST_MOUNTS: nodePath.join(root, 'proc/mounts'),
    UNDERPOST_SWAPS: nodePath.join(root, 'proc/swaps'),
    UNDERPOST_CMDLINE: nodePath.join(root, 'proc/cmdline'),
    UNDERPOST_RUN: nodePath.join(root, 'run'),
    UNDERPOST_KICKSTART: nodePath.join(directory, PLAN_ARTIFACTS.kickstart),
    UNDERPOST_LIB: nodePath.join(directory, PLAN_ARTIFACTS.library),
    KS_LOG: nodePath.join(root, 'ks.log'),
    AUTHORITY_SIGNER: commissioningSignerLine(authority.publicKey),
    NODE_ID: plan.nodeId,
    WORKFLOW_ID: plan.workflowId,
  });

  // The commands a Rocky host has and the Anaconda image lacks.
  const absent = ['install', 'truncate', 'nproc'].map((name) => `${name}() { return 127; }`).join('\n');
  const bash = (script, env, input) =>
    childProcess.spawnSync('bash', ['-c', `${absent}\n. ${JSON.stringify(LIBRARY)}\n${script}`], {
      encoding: 'utf8',
      env,
      input,
    });

  const select = (disks, { override = '', ...machine } = {}) => {
    const result = bash(`select_disk ${JSON.stringify(override)}`, envOf(machineRoot({ disks, ...machine })));
    expect(result.status).toBe(0);
    return JSON.parse(result.stdout);
  };
  const excluded = (selection) =>
    Object.fromEntries(selection.candidates.map(({ name, excluded: reason }) => [name, reason]));

  it('selects the one internal disk of each bus, with no vendor, model or serial', () => {
    for (const disk of [{ ...NVME, serial: '' }, SSD, HDD, EMMC]) {
      const selection = select([disk]);
      expect(selection).toMatchObject({
        status: 'selected',
        policy: 'primary-internal-v1',
        path: `/dev/${disk.name}`,
        reason: 'the unique eligible internal disk',
      });
      expect(selection.device).toMatch(/^\/dev\/disk\/by-id\//);
    }
    expect(select([NVME]).device).toBe(DISK);
  });

  it('never selects the USB boot medium, an external USB disk, an SD card, a virtual disk or an eMMC boot area', () => {
    const selection = select([
      STICK,
      EXTERNAL,
      SSD,
      { name: 'mmcblk1', bus: 'mmc', size: 32 * GiB, card: 'SD' },
      { name: 'vda', bus: 'virtio', size: 64 * GiB },
      { name: 'mmcblk0boot0', bus: 'mmc', size: 4 * 1024 ** 2 },
    ]);
    expect(selection).toMatchObject({ status: 'selected', path: '/dev/sda' });
    expect(excluded(selection)).toEqual({
      mmcblk0boot0: 'an eMMC boot or RPMB area',
      mmcblk1: 'an SD card, not internal eMMC',
      sda: null,
      sdc: 'a USB disk',
      sdd: 'a USB disk',
      vda: 'a virtual block device',
    });
  });

  it('selects one eligible disk only: two eligible disks are ambiguous, whatever their bus or size', () => {
    const nameOf = ({ name, bus, size, byId = [`${bus}-Fixture_${name}`] }) =>
      `/dev/disk/by-id/${byId[0]}, ${size / GiB} GiB`;
    for (const disks of [
      [HDD, SSD],
      [NVME, HDD, EMMC],
      [NVME, { name: 'nvme1n1', bus: 'nvme', size: 1024 * GiB }],
    ]) {
      const selection = select(disks);
      expect(selection).toMatchObject({ status: 'ambiguous', device: '', path: '' });
      expect(selection.reason).toBe(
        `${disks.length} internal disks are eligible (${disks
          .toSorted((a, b) => (a.name < b.name ? -1 : 1))
          .map(nameOf)
          .join('; ')}): name one with baremetal <node-id> --configure --disk-by-id, then make a new plan`,
      );
    }
  });

  it('deactivates only volume groups with no open volume, so an old install cannot hold its disk', () => {
    const bin = fs.mkdtempSync(nodePath.join(scratch, 'bin-'));
    const calls = nodePath.join(bin, 'calls');
    fs.writeFileSync(nodePath.join(bin, 'lvs'), '#!/bin/sh\nprintf "  old:\\n  old:\\n  busy:open\\n  busy:\\n"\n', {
      mode: 0o755,
    });
    fs.writeFileSync(nodePath.join(bin, 'vgchange'), `#!/bin/sh\necho "$@" >> ${calls}\n`, { mode: 0o755 });
    const env = { ...envOf(machineRoot()), PATH: `${bin}:${process.env.PATH}` };
    expect(bash('lvm_idle_groups', env).stdout.trim()).toBe('old');
    expect(bash('release_lvm', env).status).toBe(0);
    expect(fs.readFileSync(calls, 'utf8')).toBe('-an old\n');
  });

  it('partitions a disk with no signature of an old install, whose volume is at the offset of the new root', () => {
    const disk = nodePath.join(scratch, 'disk.img');
    const old = nodePath.join(scratch, 'old.img');
    const env = { ...envOf(machineRoot()), PATH: `${process.env.PATH}:/usr/sbin:/sbin` };
    const run = (script) => {
      const { status, stdout, stderr } = bash(script, env);
      expect(status, stderr).toBe(0);
      return stdout;
    };
    const partitionsOf = () => JSON.parse(run(`sfdisk -J ${disk}`)).partitiontable.partitions;
    const signatureAt = (sector) => bash(`blkid -p -O ${sector * 512} ${disk}`, env).stdout;
    fs.writeFileSync(old, '');
    fs.truncateSync(old, 1024 ** 2);
    run(`mkswap ${old}`);
    for (const [firmware, name, type] of [
      ['uefi', 'EFI System', 'C12A7328-F81F-11D2-BA4B-00A0C93EC93B'],
      ['bios', 'BIOS boot', '21686148-6449-6E6F-744E-656564454649'],
    ]) {
      fs.rmSync(disk, { force: true });
      fs.writeFileSync(disk, '');
      fs.truncateSync(disk, 20 * GiB);
      run(`partition_disk ${disk} ${firmware}`);
      const { start } = partitionsOf()[2];
      run(`dd if=${old} of=${disk} bs=512 seek=${start} conv=notrunc`);
      expect(signatureAt(start)).toContain('TYPE="swap"');
      run(`partition_disk ${disk} ${firmware}`);
      const partitions = partitionsOf();
      expect(partitions.map((part) => part.name)).toEqual([name, 'boot', 'root']);
      expect([partitions[0].type, partitions[2].start]).toEqual([type, start]);
      expect(signatureAt(start)).toBe('');
    }
  });

  it('reports the last output of the step that failed', () => {
    const env = envOf(machineRoot());
    const reason = 'mkfs.xfs: cannot open /dev/sda3: Device or resource busy';
    fs.writeFileSync(env.KS_LOG, `${reason}\n`);
    bash('install_failed 7', env);
    expect(JSON.parse(fs.readFileSync(nodePath.join(env.UNDERPOST_RUN, 'progress.json'), 'utf8'))).toMatchObject({
      stage: 'failed',
      detail: `the installer stopped at line 7: ${reason}`,
    });
  });

  it('selects no read-only, small, held, mounted, swapping or remote disk', () => {
    const none = (disks, machine) => {
      const selection = select(disks, machine);
      expect(selection).toMatchObject({ status: 'none', device: '', reason: 'no internal disk is eligible' });
      return excluded(selection);
    };
    expect(none([{ ...SSD, readOnly: true }])).toEqual({ sda: 'read-only' });
    expect(none([{ ...SSD, size: 8 * GiB }]).sda).toMatch(/^smaller than/);
    expect(none([{ ...SSD, holders: ['dm-0'] }])).toEqual({ sda: 'held by dm-0' });
    const parts = { ...SSD, parts: ['sda1'] };
    expect(none([parts], { mounts: '/dev/sda1 /mnt xfs rw 0 0' })).toEqual({ sda: 'in use: sda1 is mounted at /mnt' });
    expect(none([parts], { swaps: '/dev/sda1 partition 8388604 0 -2' })).toEqual({
      sda: 'in use: sda1 is an active swap',
    });
    expect(none([{ ...NVME, transport: 'tcp' }])).toEqual({ nvme0n1: 'an NVMe disk over tcp' });
    expect(none([STICK])).toEqual({ sdc: 'a USB disk' });
  });

  it('takes the disk the node document names in place of the rank, never an excluded one', () => {
    expect(select([NVME, HDD], { override: '/dev/disk/by-id/sata-Fixture_sdb' })).toMatchObject({
      status: 'selected',
      path: '/dev/sdb',
      reason: 'the disk the node document names',
    });
    expect(select([NVME, STICK], { override: '/dev/disk/by-id/usb-Fixture_sdc' })).toMatchObject({
      status: 'rejected',
      reason: '/dev/disk/by-id/usb-Fixture_sdc is a USB disk',
    });
    expect(select([NVME], { override: '/dev/disk/by-id/ata-Gone' }).status).toBe('rejected');
  });

  it('approves the plan of this boot on this machine, and refuses another library, kickstart or signer', () => {
    const { directory, plan } = signedPlan();
    const env = envOf(machineRoot(), { directory, plan });
    expect(bash(`plan_problems ${JSON.stringify(directory)}`, env).stdout.trim()).toBe('');
    const forged = nodePath.join(scratch, 'forged-lib.sh');
    fs.writeFileSync(forged, `${kickstartLibrary()}wipefs -a /dev/sda\n`);
    expect(bash(`plan_problems ${JSON.stringify(directory)}`, { ...env, UNDERPOST_LIB: forged }).stdout).toMatch(
      /the library of this boot is not the library of the plan/,
    );
    expect(bash(`plan_problems ${JSON.stringify(directory)}`, { ...env, UNDERPOST_KICKSTART: forged }).stdout).toMatch(
      /the kickstart of this boot/,
    );
    const other = keygen(nodePath.join(scratch, 'other'));
    expect(
      bash(`plan_problems ${JSON.stringify(directory)}`, { ...env, AUTHORITY_SIGNER: commissioningSignerLine(other) })
        .stdout,
    ).toMatch(/did not sign the plan/);
    const foreign = { ...env, UNDERPOST_SYS: nodePath.join(machineRoot({ disks: [] }), 'sys') };
    fs.writeFileSync(nodePath.join(foreign.UNDERPOST_SYS, 'class/net/eth0/address'), '00:00:5e:00:53:99\n');
    expect(bash(`plan_problems ${JSON.stringify(directory)}`, foreign).stdout).toMatch(
      /no MAC address of this machine is a MAC address of the plan: 00:00:5e:00:53:99/,
    );
  });

  it('authorizes the write of the selected disk only, and refuses it once the selection changed', () => {
    const { directory, plan } = signedPlan();
    const root = machineRoot();
    const env = envOf(root, { directory, plan });
    const problems = (device) => bash(`write_problems ${JSON.stringify(directory)} ${JSON.stringify(device)}`, env);
    expect(problems(DISK).stdout.trim()).toBe('');
    expect(problems('/dev/nvme0n1').stdout).toMatch(/is no \/dev\/disk\/by-id\/ name/);
    expect(problems('/dev/disk/by-id/ata-Other').stdout).toMatch(
      /the selected disk is .* now, not \/dev\/disk\/by-id\/ata-Other/,
    );
    fs.writeFileSync(nodePath.join(root, 'sys/block/nvme0n1/ro'), '1\n');
    expect(problems(DISK).stdout).toMatch(/the disk selection is none/);
  });

  it('starts no install before the plan of the boot is verified, nor on a disk the selection does not name', () => {
    const { directory, plan } = signedPlan();
    const root = machineRoot();
    const env = envOf(root, { directory, plan });
    expect(bash(`start_install ${JSON.stringify(DISK)}`, env).stderr).toMatch(/the plan of this boot is not verified/);
    const planDir = nodePath.join(root, 'run', 'plan');
    fs.mkdirSync(planDir, { recursive: true });
    for (const name of [
      PLAN_FILES.plan,
      PLAN_FILES.signature,
      PLAN_ARTIFACTS.system,
      PLAN_ARTIFACTS.commission,
      PLAN_ARTIFACTS.console,
    ])
      fs.copyFileSync(nodePath.join(directory, name), nodePath.join(planDir, name));
    fs.writeFileSync(nodePath.join(planDir, 'plan.verified'), '');
    const other = bash('start_install /dev/disk/by-id/ata-Other', env);
    expect(other.status).not.toBe(0);
    expect(other.stderr).toMatch(/not \/dev\/disk\/by-id\/ata-Other/);
    expect(fs.existsSync(nodePath.join(root, 'run', 'install.started'))).toBe(false);
    const inventory = JSON.parse(bash('inventory_json', env).stdout);
    expect(inventory).toMatchObject({
      macAddresses: ['00:00:5e:00:53:01'],
      machine: { vendor: '', model: '', serial: '' },
      selection: { status: 'selected', device: DISK },
    });
    expect(bash('boot_arg underpost.token', env).stdout.trim()).toBe('a'.repeat(64));
    expect(bash('boot_arg underpost.stage2', env).status).not.toBe(0);
    // The progress is `installing` when the request ends: the controller reads it at once.
    const started = bash(`setsid() { :; }\nstart_install ${JSON.stringify(DISK)}\nephemeral_main progress`, env);
    expect(
      started.stdout
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    ).toEqual([
      { started: true },
      { stage: 'installing', detail: `starting the install on ${DISK}`, at: expect.any(String) },
    ]);
  });

  it('reports the package dnf works on while it runs, and the time of a silent command', () => {
    const root = machineRoot();
    const env = { ...envOf(root), UNDERPOST_REPORT_SECONDS: '1' };
    const run = (output, step) =>
      bash(`progress() { echo "$1 $2"; }\n{ ${output}; } | report_output ${JSON.stringify(step)}`, env).stdout;
    const dnf = [
      "echo '(12/423): kernel-core-5.14.0-1.el9.x86_64.rpm   9.0 MB/s |  20 MB     00:02'",
      'sleep 1.2',
      "echo '  Installing       : bash-5.1.8-9.el9.x86_64                        57/423 '",
      'sleep 1.2',
    ];
    const reported = run(dnf.join('; '), 'signed packages');
    expect(reported).toMatch(/^installing signed packages: downloaded 12 of 423, kernel-core-\S+ \(\d s\)$/m);
    expect(reported).toMatch(
      /^installing signed packages: installing 57 of 423, bash-5\.1\.8-9\.el9\.x86_64 \(\d s\)$/m,
    );
    expect(run('sleep 1.2', 'initramfs')).toMatch(/^installing initramfs \(\d s\)$/m);
    expect(fs.readFileSync(env.KS_LOG, 'utf8')).toMatch(/kernel-core[\s\S]*Installing {7}: bash/);
  });

  it('opens the console logins with the token of the medium only, and gives a new user no privilege', () => {
    const run = nodePath.join(scratch, 'logins');
    fs.mkdirSync(run);
    const token = 'ab'.repeat(32);
    const logins = [
      { user: 'underpost-operator', hash: '$6$salt$admin' },
      { user: 'visitor', hash: '$6$salt$visitor' },
    ];
    const sealed = sealedLogins({ logins, token });
    expect(sealed).not.toMatch(/operator|visitor/);
    fs.writeFileSync(nodePath.join(run, 'console'), sealed);
    // The command of install_main, on a target that holds the administrator only.
    const [open] = /openssl enc -d [\s\S]*?set_logins "\$TARGET"/.exec(fs.readFileSync(LIBRARY, 'utf8'));
    const install = (key) => {
      fs.writeFileSync(nodePath.join(run, 'boot_token'), `${key}\n`);
      const target = 'chroot() { shift; case "$*" in "id visitor") return 1 ;; id*) ;; *) echo "$*" ;; esac; }';
      const paths = `UNDERPOST_RUN=${run} PLAN_DIR=${run} TARGET=/target`;
      return bash(`set -o pipefail\n${target}\n${paths}\n${open}`, envOf(machineRoot()));
    };
    expect(install(token)).toMatchObject({
      status: 0,
      stdout: 'usermod -p $6$salt$admin underpost-operator\nuseradd -m visitor\nusermod -p $6$salt$visitor visitor\n',
    });
    expect(install('cd'.repeat(32)).status).not.toBe(0);
  });

  it('names only the firmware entries of the wiped partitions', () => {
    const wiped = '1b5c1e1a-0000-4000-8000-000000000001';
    const listing = [
      `Boot0001* Windows Boot Manager\tHD(1,GPT,9a7c0000-0000-4000-8000-00000000000a,0x800,0x32000)/File(\\EFI\\Microsoft)`,
      `Boot0003* Rocky Linux\tHD(1,GPT,${wiped.toUpperCase()},0x800,0x12c000)/File(\\EFI\\rocky\\shimx64.efi)`,
      'Boot0004* UEFI PXE IPv4\tPciRoot(0x0)/Pci(0x1c,0x0)/MAC(000000000000,0)',
    ].join('\n');
    const result = bash(`boot_entries_of ${JSON.stringify(wiped)}`, { PATH: process.env.PATH }, listing);
    expect(result.stdout.trim()).toBe('0003');
  });
});

describe('the commissioning lease', () => {
  const lease = (change = {}) => ({
    root: scratch,
    machine: MAC,
    planId: 'cp-1',
    expiresAt: new Date(Date.now() + 3600 * 1000).toISOString(),
    owner: { host: 'controller', user: 'root', pid: 100 },
    alive: () => false,
    ...change,
  });

  it('resumes the lease of an interrupted run of the same plan, and refuses a live run of it', () => {
    expect(acquireLease(lease()).resumed).toBe(false);
    expect(acquireLease(lease({ owner: { host: 'controller', user: 'root', pid: 200 } })).resumed).toBe(true);
    expect(() =>
      acquireLease(lease({ owner: { host: 'controller', user: 'root', pid: 300 }, alive: () => true })),
    ).toThrow(/runs plan cp-1/);
  });

  it('gives a machine to another plan when the first run ended before its install, never during a run', () => {
    acquireLease(lease());
    const next = { planId: 'cp-2', owner: { host: 'controller', user: 'root', pid: 200 } };
    expect(() => acquireLease(lease({ ...next, alive: () => true }))).toThrow(/plan cp-1 holds/);
    expect(() => acquireLease(lease({ ...next, owner: { ...next.owner, host: 'other' } }))).toThrow(/plan cp-1 holds/);
    expect(acquireLease(lease(next)).replaced).toBe('cp-1');
  });

  it('refuses another plan once the install began, until the lease expires or its plan releases it', () => {
    acquireLease(lease());
    markLeaseInstalling({ root: scratch, machine: MAC });
    expect(acquireLease(lease()).installing).toBe(true);
    expect(() => acquireLease(lease({ planId: 'cp-2' }))).toThrow(/plan cp-1 holds/);
    expect(releaseLease({ root: scratch, machine: MAC, planId: 'cp-2' })).toBe(false);
    expect(releaseLease({ root: scratch, machine: MAC, planId: 'cp-1' })).toBe(true);
    expect(acquireLease(lease({ planId: 'cp-2', expiresAt: new Date(Date.now() - 1000).toISOString() })).planId).toBe(
      'cp-2',
    );
    expect(acquireLease(lease({ planId: 'cp-3' })).replaced).toBe('cp-2');
  });
});

describe('the cluster membership of the executor', () => {
  const ca = () => {
    const key = nodePath.join(scratch, 'ca.key');
    const cert = nodePath.join(scratch, 'ca.crt');
    childProcess.execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-keyout',
        key,
        '-out',
        cert,
        '-days',
        '1',
        '-subj',
        '/CN=kubernetes',
      ],
      { stdio: 'ignore' },
    );
    const der = childProcess.execSync(
      `openssl x509 -in ${JSON.stringify(cert)} -pubkey -noout | openssl pkey -pubin -outform der`,
    );
    return { cert, hash: `sha256:${sha256(der)}` };
  };

  const FINGERPRINT = '16e54db1-0000-4000-8000-000000000001';

  /** A certificate with subject alternative names, as kubeadm writes apiserver.crt. */
  const serverCertificate = () => {
    const key = nodePath.join(scratch, 'apiserver.key');
    const cert = nodePath.join(scratch, 'apiserver.crt');
    childProcess.execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-keyout',
        key,
        '-out',
        cert,
        '-days',
        '1',
        '-subj',
        '/CN=kube-apiserver',
        '-addext',
        'subjectAltName=DNS:kubernetes,DNS:localhost.localdomain,IP:10.96.0.1,IP:192.168.1.85',
      ],
      { stdio: 'ignore' },
    );
    return cert;
  };

  /** The kubectl, kubeadm and rpm of a kubeadm control plane of cluster FINGERPRINT. */
  const controlPlane =
    ({ uid = FINGERPRINT, calls = [], node = null } = {}) =>
    (command, args) => {
      calls.push(
        `${command} ${args
          .filter((arg) => !arg.startsWith('/etc/'))
          .slice(0, 4)
          .join(' ')}`,
      );
      const ok = (stdout) => ({ code: 0, stdout, stderr: '' });
      const text = args.join(' ');
      if (command === 'kubectl' && text.includes('namespace kube-system')) return ok(uid);
      if (command === 'kubectl' && text.includes('kubeadm-config'))
        return ok('controlPlaneEndpoint: 192.168.1.85:6443\nkubernetesVersion: v1.33.12\n');
      if (command === 'kubectl' && text.includes('cluster-info'))
        return ok('clusters:\n- cluster:\n    server: https://192.168.1.85:6443\n');
      if (command === 'kubectl' && text.includes('kube-proxy')) return ok('    server: https://192.168.1.85:6443\n');
      if (command === 'kubectl' && text.includes('version'))
        return ok(JSON.stringify({ serverVersion: { gitVersion: 'v1.33.12' } }));
      if (command === 'kubectl' && text.includes('get node'))
        return node
          ? ok(JSON.stringify(node))
          : { code: 1, stdout: '', stderr: 'Error from server (NotFound): nodes "node-w" not found' };
      if (command === 'rpm') return ok('kubeadm 1.33.12\nkubelet 1.33.12\ncri-o 1.33.12\n');
      if (command === 'kubeadm' && args[1] === 'create') return ok('abcdef.0123456789abcdef\n');
      if (command === 'kubeadm' && args[0] === 'init')
        return ok(`[upload-certs] Using certificate key:\n${'b'.repeat(64)}\n`);
      return ok('');
    };

  it('issues a 15-minute token of the cluster of the plan with the CA pin kubeadm computes, and revokes it', () => {
    const { cert, hash } = ca();
    const calls = [];
    const run = controlPlane({ calls });
    const readFile = (file, encoding) => fs.readFileSync(cert, encoding);
    const now = new Date('2026-12-17T12:00:00Z');
    const token = issueJoinToken({
      nodeName: 'node-w',
      clusterFingerprint: FINGERPRINT,
      controlPlane: true,
      run,
      readFile,
      now,
    });
    expect(token).toEqual({
      tokenId: 'abcdef',
      token: 'abcdef.0123456789abcdef',
      expiresAt: '2026-12-17T12:15:00.000Z',
      caHash: hash,
      certificateKey: 'b'.repeat(64),
    });
    expect(revokeJoinToken({ tokenId: 'abcdef', clusterFingerprint: FINGERPRINT, controlPlane: true, run })).toEqual({
      tokenId: 'abcdef',
      revoked: true,
    });
    expect(calls).toEqual([
      'kubectl --kubeconfig get namespace kube-system',
      'kubeadm token create --ttl 15m0s',
      'kubeadm init phase upload-certs --upload-certs',
      'kubectl --kubeconfig get namespace kube-system',
      'kubeadm token delete abcdef',
      'kubectl --kubeconfig -n kube-system delete',
    ]);
  });

  it('gives a worker its role on the cluster of the plan only', () => {
    const calls = [];
    const member = { nodeName: 'node-w', clusterFingerprint: FINGERPRINT };
    const run = (command, args) => {
      calls.push(args.slice(2).join(' '));
      return controlPlane()(command, args);
    };
    expect(assignWorkerRole({ ...member, run })).toEqual({ nodeName: 'node-w', role: 'worker' });
    expect(calls).toContain('label node node-w --overwrite node-role.kubernetes.io/worker=worker');
    expect(calls.join()).not.toMatch(/taint/);
    calls.length = 0;
    expect(() => assignWorkerRole({ ...member, clusterFingerprint: 'another', run })).toThrow(/not another/);
    expect(calls).toHaveLength(1);
  });

  it('keeps workloads off a worker from its token to its role, also when the cluster has it already', () => {
    const { cert } = ca();
    const readFile = (file, encoding) => fs.readFileSync(cert, encoding);
    const member = { nodeName: 'node-w', clusterFingerprint: FINGERPRINT };
    const taintsOf = (node, work) => {
      const calls = [];
      const run = (command, args) => {
        if (args.includes('taint')) calls.push(args.slice(2).join(' '));
        return controlPlane({ node })(command, args);
      };
      work(run);
      return calls;
    };
    const issue = (run) => issueJoinToken({ ...member, controlPlane: false, run, readFile });
    const taint = 'underpost.net/commissioning:NoSchedule';
    expect(taintsOf(null, issue)).toEqual([]);
    expect(taintsOf({ spec: {} }, issue)).toEqual([`taint node node-w --overwrite ${taint}`]);
    const other = { key: 'example.org/other', effect: 'NoSchedule' };
    const commissioning = { key: 'underpost.net/commissioning', effect: 'NoSchedule' };
    const assign = (run) => assignWorkerRole({ ...member, run });
    expect(taintsOf({ spec: { taints: [other] } }, assign)).toEqual([]);
    expect(taintsOf({ spec: { taints: [other, commissioning] } }, assign)).toEqual([`taint node node-w ${taint}-`]);
  });

  describe('the removal of a worker', () => {
    const owned = (namespace, name, kind) => ({
      metadata: { namespace, name, ...(kind ? { ownerReferences: [{ controller: true, kind, name }] } : {}) },
      spec: { nodeName: 'node-w', volumes: [] },
      status: { phase: 'Running' },
    });
    const NODE = { metadata: { name: 'node-w', labels: { 'kubernetes.io/hostname': 'node-w' } }, spec: {} };
    const CONTROL = { metadata: { name: 'node-c', labels: { 'kubernetes.io/hostname': 'node-c' } }, spec: {} };
    const SYSTEM = [owned('calico-system', 'calico-typha', 'ReplicaSet'), owned('kube-system', 'proxy', 'DaemonSet')];
    const volumeOn = (name, host) => ({
      metadata: { name },
      spec: {
        claimRef: { namespace: 'default', name: `${name}-claim` },
        ...(host
          ? {
              nodeAffinity: {
                required: {
                  nodeSelectorTerms: [
                    { matchExpressions: [{ key: 'kubernetes.io/hostname', operator: 'In', values: [host] }] },
                  ],
                },
              },
            }
          : {}),
      },
    });

    /** Removes node-w and gives the changes that reached the cluster. */
    const removal = ({ node = NODE, pods = SYSTEM, volumes = [] } = {}) => {
      const changes = [];
      const items = (list) => ({ code: 0, stdout: JSON.stringify({ items: list }), stderr: '' });
      const run = (command, args) => {
        const text = args.slice(2).join(' ');
        if (text.startsWith('get nodes')) return items([CONTROL, node]);
        if (text.startsWith('get pods')) return items(pods);
        if (text.startsWith('get pv')) return items(volumes);
        if (/^(cordon|uncordon|drain|delete)/.test(text)) changes.push(text.split(' --')[0]);
        return controlPlane({ node })(command, args);
      };
      const remove = () =>
        removeMember({
          nodeName: 'node-w',
          clusterFingerprint: FINGERPRINT,
          systemNamespaces: ['kube-system', 'calico-system'],
          run,
        });
      return { changes, remove };
    };

    it('drains the pods of the cluster itself, then deletes the node; an absent node is removed already', () => {
      const { changes, remove } = removal({ volumes: [volumeOn('far', 'node-c'), volumeOn('shared', '')] });
      expect(remove()).toEqual({ nodeName: 'node-w', removed: true });
      expect(changes).toEqual(['cordon node-w', 'drain node-w', 'delete node node-w']);
      const absent = removal({ node: null });
      expect(absent.remove()).toEqual({ nodeName: 'node-w', removed: false });
      expect(absent.changes).toEqual([]);
    });

    it('evicts nothing from a node with a workload, and gives back the scheduling state it found', () => {
      const pod = removal({ pods: [...SYSTEM, owned('default', 'web', 'ReplicaSet')] });
      expect(pod.remove).toThrow(/stays in the cluster, it has 1 workloads: pod default\/web/);
      expect(pod.changes).toEqual(['cordon node-w', 'uncordon node-w']);
      const bare = removal({ pods: [owned('kube-system', 'by-hand')] });
      expect(bare.remove).toThrow(/pod kube-system\/by-hand/);
      const volume = removal({ volumes: [volumeOn('data', 'node-w')] });
      expect(volume.remove).toThrow(/volume data/);
      const cordoned = removal({
        node: { ...NODE, spec: { unschedulable: true } },
        volumes: [volumeOn('data', 'node-w')],
      });
      expect(cordoned.remove).toThrow(/volume data/);
      expect(cordoned.changes).toEqual(['cordon node-w']);
    });

    it('refuses a control plane on both sides', async () => {
      const labels = { ...NODE.metadata.labels, 'node-role.kubernetes.io/control-plane': '' };
      const { changes, remove } = removal({ node: { ...NODE, metadata: { name: 'node-w', labels } } });
      expect(remove).toThrow(/only a worker is removed/);
      expect(changes).toEqual([]);
      const reset = vi.fn();
      await expect(leaveCluster({ reset, exists: () => true })).rejects.toThrow(/only a worker leaves/);
      expect(reset).not.toHaveBeenCalled();
      await leaveCluster({ reset, exists: () => false });
      expect(reset).toHaveBeenCalledTimes(1);
    });
  });

  it('refuses a control plane of another cluster before it issues a token', () => {
    const calls = [];
    const run = controlPlane({ uid: '00000000-0000-4000-8000-000000000000', calls });
    expect(() =>
      issueJoinToken({ nodeName: 'node-w', clusterFingerprint: FINGERPRINT, controlPlane: false, run }),
    ).toThrow(/of cluster 00000000-.*, not 16e54db1/);
    expect(calls.some((call) => call.startsWith('kubeadm'))).toBe(false);
  });

  it('reads a membership with the endpoint, certificate names and versions of the cluster', () => {
    const cert = serverCertificate();
    const readFile = (file, encoding) => fs.readFileSync(cert, encoding);
    const node = {
      metadata: { labels: {} },
      status: {
        conditions: [{ type: 'Ready', status: 'True', lastTransitionTime: '2026-12-17T12:00:00Z' }],
        addresses: [
          { type: 'InternalIP', address: '192.0.2.50' },
          { type: 'Hostname', address: 'node-w' },
        ],
        nodeInfo: { kubeletVersion: 'v1.33.12', containerRuntimeVersion: 'cri-o://1.33.12', architecture: 'arm64' },
      },
    };
    const member = membershipOf({
      nodeName: 'node-w',
      clusterFingerprint: FINGERPRINT,
      run: controlPlane({ node }),
      readFile,
    });
    expect(member).toEqual({
      present: true,
      ready: true,
      readySince: '2026-12-17T12:00:00Z',
      message: '',
      controlPlane: false,
      kubeletVersion: 'v1.33.12',
      containerRuntimeVersion: 'cri-o://1.33.12',
      internalIp: '192.0.2.50',
      architecture: 'arm64',
      cluster: {
        endpoint: '192.168.1.85:6443',
        kubeProxyEndpoint: '192.168.1.85:6443',
        controlPlaneEndpoint: '192.168.1.85:6443',
        certificateNames: ['kubernetes', 'localhost.localdomain', '10.96.0.1', '192.168.1.85'],
        versions: {
          apiServer: 'v1.33.12',
          clusterConfiguration: 'v1.33.12',
          packages: { kubeadm: '1.33.12', kubelet: '1.33.12', 'cri-o': '1.33.12' },
        },
      },
    });
    const absent = membershipOf({ nodeName: 'node-w', clusterFingerprint: FINGERPRINT, run: controlPlane(), readFile });
    expect(absent).toMatchObject({ present: false, ready: false, cluster: { endpoint: '192.168.1.85:6443' } });
  });

  it('takes the join secret only with the digest of the request, and writes a join file without a command', async () => {
    const secret = JSON.stringify({ token: 'abcdef.0123456789abcdef', certificateKey: 'b'.repeat(64) });
    const body = [Buffer.from(secret)];
    await expect(readJoinSecret({ body, sha256: 'f'.repeat(64) })).rejects.toThrow(
      /not the join secret of the request/,
    );
    await expect(readJoinSecret({ body: [Buffer.alloc(2048)], sha256: sha256(Buffer.alloc(2048)) })).rejects.toThrow(
      /longer than 1024 bytes/,
    );
    const read = await readJoinSecret({ body, sha256: sha256(secret) });
    const text = joinFileText(
      {
        operation: 'join-control-plane',
        endpoint: '192.168.1.85:6443',
        kubernetesVersion: '1.33.12',
        crioVersion: '1.33.12',
        caHash: `sha256:${'c'.repeat(64)}`,
        nodeName: 'node-w',
        advertiseAddress: '10.0.0.9',
      },
      read,
    );
    expect(text.split('\n').map((line) => line.split('=')[0])).toEqual([
      'ENDPOINT',
      'TOKEN',
      'CA_HASH',
      'NODE_NAME',
      'KUBERNETES_VERSION',
      'CRIO_VERSION',
      'CERTIFICATE_KEY',
      'ADVERTISE_ADDRESS',
      '',
    ]);
    expect(text).not.toMatch(/kubeadm/);
    const worker = joinFileText(
      {
        operation: 'join-worker',
        endpoint: '192.168.1.85:6443',
        kubernetesVersion: '1.33.12',
        crioVersion: '1.33.12',
        caHash: `sha256:${'c'.repeat(64)}`,
        nodeName: 'node-w',
      },
      { token: 'abcdef.0123456789abcdef' },
    );
    expect(worker.trim().split('\n').at(-1)).toBe('TAINT=underpost.net/commissioning:NoSchedule');
    expect(worker).not.toMatch(/CERTIFICATE_KEY|ADVERTISE_ADDRESS/);
    const versions = { kubernetesVersion: '1.33.12', crioVersion: '1.33.12' };
    expect(joinFileText({ operation: 'prepare-member', nodeName: 'node-w', ...versions }, null)).toBe(
      'KUBERNETES_VERSION=1.33.12\nCRIO_VERSION=1.33.12\n',
    );
  });
});

const MEDIUM_TOOLS = ['/usr/bin/xorriso', '/usr/bin/gpg'].every((tool) => fs.existsSync(tool));

describe.skipIf(!MEDIUM_TOOLS)('the commissioning medium', () => {
  const homes = [];

  // Each key directory starts its own gpg-agent: stop them.
  afterEach(() => {
    for (const home of homes.splice(0)) childProcess.spawnSync('gpgconf', ['--homedir', home, '--kill', 'all']);
  });

  /** A release key, a CHECKSUM it signs and a boot ISO the CHECKSUM names, served from local files. */
  const release = ({ listedDigest, signer = 'release' } = {}) => {
    const keys = fs.mkdtempSync(nodePath.join(scratch, 'k-'));
    homes.push(keys);
    const gpg = (args, input) =>
      childProcess.execFileSync(
        'gpg',
        ['--batch', '--no-tty', '--homedir', keys, '--pinentry-mode', 'loopback', '--passphrase', '', ...args],
        { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] },
      );
    for (const name of ['release', 'other'])
      gpg(['--quick-gen-key', `${name} <${name}@example.test>`, 'ed25519', 'sign', '1d']);
    const fingerprintOf = (name) =>
      /^fpr:{9}([0-9A-F]{40}):/m.exec(gpg(['--with-colons', '--fingerprint', `${name}@example.test`]))[1];
    const served = nodePath.join(scratch, 'served');
    fs.rmSync(served, { recursive: true, force: true });
    fs.mkdirSync(served, { recursive: true });
    const iso = nodePath.join(served, 'Rocky-9.9-x86_64-boot.iso');
    const root = nodePath.join(scratch, 'boot-root');
    fs.mkdirSync(nodePath.join(root, 'EFI/BOOT'), { recursive: true });
    fs.mkdirSync(nodePath.join(root, 'images/pxeboot'), { recursive: true });
    fs.writeFileSync(nodePath.join(root, 'images/pxeboot/vmlinuz'), 'kernel\n');
    fs.writeFileSync(nodePath.join(root, 'images/pxeboot/initrd.img'), 'initramfs\n');
    fs.writeFileSync(nodePath.join(root, 'images/install.img'), 'installer image\n');
    fs.writeFileSync(
      nodePath.join(root, 'EFI/BOOT/grub.cfg'),
      'menuentry "Install" {\n  linuxefi /images/pxeboot/vmlinuz inst.stage2=hd:LABEL=Rocky-9-9-x86_64-dvd quiet\n}\n',
    );
    childProcess.execFileSync('xorriso', ['-as', 'mkisofs', '-quiet', '-V', 'Rocky-9-9-x86_64-dvd', '-o', iso, root], {
      stdio: 'ignore',
    });
    const digest = fileDigest(iso);
    fs.writeFileSync(
      nodePath.join(served, 'CHECKSUM'),
      `# Rocky-9.9-x86_64-boot.iso: 1 bytes\nSHA256 (Rocky-9.9-x86_64-boot.iso) = ${listedDigest ?? digest}\n`,
    );
    gpg([
      '--local-user',
      `${signer}@example.test`,
      '--armor',
      '--detach-sign',
      '--output',
      nodePath.join(served, 'CHECKSUM.asc'),
      nodePath.join(served, 'CHECKSUM'),
    ]);
    fs.writeFileSync(
      nodePath.join(served, 'RPM-GPG-KEY'),
      gpg(['--armor', '--export', 'release@example.test', 'other@example.test']),
    );
    const os = {
      bootIso: { url: 'https://mirror.test/9.9/isos/x86_64/Rocky-9.9-x86_64-boot.iso', sha256: digest },
      gpgKey: { url: 'https://mirror.test/RPM-GPG-KEY', fingerprint: fingerprintOf('release') },
    };
    const fetch = ({ url, file }) => {
      fs.copyFileSync(nodePath.join(served, url.split('/').pop()), file);
      return file;
    };
    return { os, fetch, iso, root };
  };

  const workDir = () => fs.mkdtempSync(nodePath.join(scratch, 'work-'));

  it('takes a CHECKSUM the release key signed with the digest of the plan', () => {
    const { os, fetch } = release();
    expect(verifyBootIsoChecksum({ os, workDir: workDir(), fetch })).toMatchObject({
      checksum: 'https://mirror.test/9.9/isos/x86_64/CHECKSUM',
      signature: 'https://mirror.test/9.9/isos/x86_64/CHECKSUM.asc',
      signer: os.gpgKey.fingerprint,
    });
  });

  it('refuses a CHECKSUM of another signer, another digest, or a tampered CHECKSUM', () => {
    const other = release({ signer: 'other' });
    expect(() => verifyBootIsoChecksum({ os: other.os, workDir: workDir(), fetch: other.fetch })).toThrow(
      /signed by [0-9A-F]{40}, not by the release key/,
    );
    const wrong = release({ listedDigest: 'f'.repeat(64) });
    expect(() => verifyBootIsoChecksum({ os: wrong.os, workDir: workDir(), fetch: wrong.fetch })).toThrow(
      /gives Rocky-9\.9-x86_64-boot\.iso another SHA-256 than the plan/,
    );
    fs.appendFileSync(nodePath.join(scratch, 'served', 'CHECKSUM'), 'SHA256 (x.iso) = 0\n');
    expect(() => verifyBootIsoChecksum({ os: wrong.os, workDir: workDir(), fetch: wrong.fetch })).toThrow(
      /is no valid signature/,
    );
  });

  it('builds a medium whose volume id, plan files and UEFI entries boot the kickstart, and refuses one that does not', () => {
    const { os, fetch, iso } = release();
    const { directory, plan } = signedPlan({ spec: { ...specFor(), os: { ...specFor().os, ...os } } });
    /** A mkksiso that remasters with xorriso as lorax does, or drops the kickstart argument. */
    const mkksiso =
      ({ dropKickstart = false } = {}) =>
      (command, args, options) => {
        if (command !== 'mkksiso') return childProcess.spawnSync(command, args, { encoding: 'utf8', ...options });
        if (args[0] === '--help')
          return { code: 0, stdout: 'usage: mkksiso [--ks KICKSTART] [-a ADD_PATHS] [-c CMDLINE]', stderr: '' };
        const [, kickstart, , add, , cmdline, , volid, input, output] = args;
        const root = fs.mkdtempSync(nodePath.join(scratch, 'remaster-'));
        childProcess.execFileSync('xorriso', ['-osirrox', 'on', '-indev', input, '-extract', '/', root], {
          stdio: 'ignore',
        });
        childProcess.execFileSync('chmod', ['-R', 'u+w', root]);
        const grub = fs
          .readFileSync(nodePath.join(root, 'EFI/BOOT/grub.cfg'), 'utf8')
          .replaceAll('Rocky-9-9-x86_64-dvd', volid);
        fs.writeFileSync(
          nodePath.join(root, 'EFI/BOOT/grub.cfg'),
          dropKickstart ? grub : grub.replace(' quiet', ` quiet inst.ks=hd:LABEL=${volid}:/ks.cfg ${cmdline}`),
        );
        fs.copyFileSync(kickstart, nodePath.join(root, 'ks.cfg'));
        fs.cpSync(add, nodePath.join(root, 'underpost'), { recursive: true });
        const efi = nodePath.join(scratch, 'efiboot.img');
        childProcess.execFileSync('truncate', ['-s', '1M', efi]);
        fs.mkdirSync(nodePath.join(root, 'images'), { recursive: true });
        fs.copyFileSync(efi, nodePath.join(root, 'images/efiboot.img'));
        const built = childProcess.spawnSync(
          'xorriso',
          [
            '-as',
            'mkisofs',
            '-quiet',
            '-V',
            volid,
            '-o',
            output,
            '-eltorito-alt-boot',
            '-e',
            'images/efiboot.img',
            '-no-emul-boot',
            '-append_partition',
            '2',
            '0xef',
            efi,
            root,
          ],
          { encoding: 'utf8' },
        );
        return { code: built.status, stdout: built.stdout, stderr: built.stderr };
      };
    const run = (command, args, options) => {
      const result = mkksiso()(command, args, options);
      return 'code' in result ? result : { code: result.status, stdout: result.stdout, stderr: result.stderr };
    };
    const output = nodePath.join(scratch, 'medium.iso');
    const token = 'c'.repeat(64);
    const medium = buildCommissioningMedium({ directory, plan, bootIsoFile: iso, token, output, run, fetch });
    expect(fs.statSync(output).mode & 0o777).toBe(0o600);
    expect(medium).toMatchObject({
      file: output,
      sha256: fileDigest(output),
      label: MEDIUM_LABEL,
      planId: plan.planId,
      bootIso: { sha256: os.bootIso.sha256, signer: os.gpgKey.fingerprint },
    });

    const broken = (command, args, options) => {
      const result = mkksiso({ dropKickstart: true })(command, args, options);
      return 'code' in result ? result : { code: result.status, stdout: result.stdout, stderr: result.stderr };
    };
    const refused = nodePath.join(scratch, 'refused.iso');
    expect(() =>
      buildCommissioningMedium({ directory, plan, bootIsoFile: iso, token, output: refused, run: broken, fetch }),
    ).toThrow(/a UEFI boot entry of the medium does not boot inst\.ks=hd:LABEL=UNDERPOST-COMMISSIONING:\/ks\.cfg/);
    expect(fs.existsSync(refused)).toBe(false);
  });

  /** The tools of the host with a git that holds the pinned iPXE source. */
  const ipxeRun =
    ({ commit = IPXE_SOURCE.commit } = {}) =>
    (command, args, options = {}) => {
      if (command === 'git') {
        if (args[0] === 'clone') {
          fs.mkdirSync(nodePath.join(args.at(-1), '.git'), { recursive: true });
          fs.mkdirSync(nodePath.join(args.at(-1), 'src/config/local'), { recursive: true });
        }
        return { code: 0, stdout: args.includes('rev-parse') ? `${commit}\n` : '', stderr: '' };
      }
      const result = childProcess.spawnSync(command, args, { encoding: 'utf8', input: options.input });
      return { code: result.status, stdout: result.stdout, stderr: result.stderr };
    };

  /** A make of the iPXE source: it writes an ISO with imgverify, the trusted root and the script. */
  const ipxeBuild =
    ({ trusted = true, fails = false, memoryBytes = 1024 ** 3 } = {}, seen = {}) =>
    async ({ args, cwd }) => {
      seen.args = args({ threads: 6, memoryBytes });
      const value = (name) => seen.args.find((arg) => arg.startsWith(`${name}=`)).slice(name.length + 1);
      seen.certificate = nodePath.join(scratch, 'trusted.crt');
      fs.copyFileSync(value('TRUST'), seen.certificate);
      const raw = new crypto.X509Certificate(fs.readFileSync(seen.certificate)).raw;
      const root = trusted ? crypto.createHash('sha256').update(raw).digest() : Buffer.alloc(32);
      const target = nodePath.join(cwd, nodePath.dirname(seen.args[1]));
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(
        nodePath.join(target, 'ipxe.iso'),
        Buffer.concat([Buffer.from('imgverify\n'), root, fs.readFileSync(value('EMBED'))]),
      );
      if (fails) throw new Error('the build stopped');
    };

  const signerOf = (name) => {
    const directory = nodePath.join(scratch, name);
    fs.mkdirSync(directory, { mode: 0o700 });
    return bootSignerOf({ directory });
  };

  it('signs files that verify against the one-time certificate of their signer only, unchanged', () => {
    const signer = signerOf('trust');
    expect(signer.keyId).toMatch(/^[0-9a-f]{64}$/);
    expect(fs.statSync(nodePath.join(scratch, 'trust', 'boot-signing.key')).mode & 0o777).toBe(0o600);
    const file = nodePath.join(scratch, 'vmlinuz');
    fs.writeFileSync(file, 'kernel\n');
    signer.sign(file, `${file}.sig`);
    expect(bootSignatureProblems({ file, signature: `${file}.sig`, certificate: signer.certificate })).toEqual([]);
    const other = signerOf('other-trust');
    expect(other.keyId).not.toBe(signer.keyId);
    expect(bootSignatureProblems({ file, signature: `${file}.sig`, certificate: other.certificate })).toHaveLength(1);
    fs.appendFileSync(file, 'x');
    expect(bootSignatureProblems({ file, signature: `${file}.sig`, certificate: signer.certificate })).toHaveLength(1);
  });

  it('builds the iPXE boot of a plan from the verified boot ISO, and stages exactly those images on the controller', async () => {
    const { os, fetch, iso, root } = release();
    const { directory, plan } = signedPlan({ spec: { ...specFor(), os: { ...specFor().os, ...os } } });
    const token = 'd'.repeat(64);
    const output = nodePath.join(scratch, 'ipxe.iso');
    const seen = {};
    const steps = [];
    vi.stubEnv('TMPDIR', fs.mkdtempSync(nodePath.join(scratch, 'bulk-')));
    const boot = await buildIpxeBoot({
      directory,
      plan,
      bootIsoFile: iso,
      token,
      sourceDir: nodePath.join(scratch, 'ipxe'),
      output,
      logPath: nodePath.join(scratch, 'ipxe-build.log'),
      log: (step) => steps.push(step),
      run: ipxeRun(),
      build: ipxeBuild({}, seen),
      fetch,
    });
    // The boot key and the boot images go with the scratch directory.
    expect(fs.readdirSync(process.env.TMPDIR)).toEqual([]);
    vi.unstubAllEnvs();
    expect(steps).toHaveLength(3);
    expect(seen.args[0]).toBe('-j6');
    expect(boot).toMatchObject({
      file: output,
      sha256: fileDigest(output),
      planId: plan.planId,
      keyId: crypto
        .createHash('sha256')
        .update(new crypto.X509Certificate(fs.readFileSync(seen.certificate)).raw)
        .digest('hex'),
      ipxe: IPXE_SOURCE,
      images: { 'install.img': fileDigest(nodePath.join(root, 'images/install.img')) },
      bootIso: { signer: os.gpgKey.fingerprint },
    });
    expect(fs.statSync(output).mode & 0o777).toBe(0o600);
    const script = fs.readFileSync(output, 'utf8');
    expect(script).toContain(`underpost.token=${token}`);
    expect(script).toContain(`underpost.stage2=${boot.images['install.img']}`);
    expect(script).toContain(`kernel --name vmlinuz ${plan.controller.bootUrl}/${plan.planId}/vmlinuz`);
    expect(fs.readdirSync(nodePath.join(directory, 'boot')).sort()).toEqual([...BOOT_FILES].sort());
    const signed = {
      'ks.cfg': nodePath.join(directory, PLAN_ARTIFACTS.kickstart),
      'stage2-check.sh': nodePath.join(directory, 'boot/stage2-check.sh'),
    };
    for (const [name, file] of Object.entries(signed))
      expect(
        bootSignatureProblems({
          file,
          signature: nodePath.join(directory, `boot/${name}.sig`),
          certificate: seen.certificate,
        }),
      ).toEqual([]);

    const httpRoot = nodePath.join(scratch, 'http');
    const staged = stageIpxeBoot({ directory, plan, bootIsoFile: iso, httpRoot });
    expect(staged).toBe(nodePath.join(httpRoot, plan.nodeId, plan.planId));
    for (const name of ['vmlinuz', 'initrd.img'])
      expect(
        bootSignatureProblems({
          file: nodePath.join(staged, name),
          signature: nodePath.join(staged, `${name}.sig`),
          certificate: seen.certificate,
        }),
      ).toEqual([]);
    expect(fileDigest(nodePath.join(staged, 'stage2/images/install.img'))).toBe(boot.images['install.img']);
    for (const name of ['plan.json', 'plan.json.sig', 'ks.cfg', 'ks.cfg.sig', 'stage2-check.sh', 'system.sh'])
      expect(fs.existsSync(nodePath.join(staged, name))).toBe(true);
    expect(() => stageIpxeBoot({ directory, plan, bootIsoFile: output, httpRoot })).toThrow(/is not the boot ISO/);
  });

  it('refuses an iPXE source at another commit, an ISO without the boot certificate and a build that stops', async () => {
    const { os, fetch, iso } = release();
    const spec = { ...specFor(), os: { ...specFor().os, ...os } };
    const refused = async ({ run = ipxeRun(), build }) => {
      const { directory, plan } = signedPlan({ spec });
      const output = nodePath.join(scratch, `${plan.planId}.iso`);
      const sourceDir = nodePath.join(scratch, `ipxe-${plan.planId}`);
      const logPath = nodePath.join(scratch, 'ipxe-build.log');
      const token = 'd'.repeat(64);
      const params = { directory, plan, bootIsoFile: iso, token, sourceDir, output, logPath, run, build, fetch };
      const error = await buildIpxeBoot(params).then(
        () => null,
        (failure) => failure,
      );
      expect(fs.existsSync(nodePath.join(directory, 'boot'))).toBe(false);
      expect(fs.existsSync(output)).toBe(false);
      return { message: error?.message, objects: fs.existsSync(nodePath.join(sourceDir, 'src/bin-x86_64-efi')) };
    };
    const seen = {};
    expect((await refused({ run: ipxeRun({ commit: 'f'.repeat(40) }), build: ipxeBuild() })).message).toMatch(
      /is not at iPXE/,
    );
    expect((await refused({ build: ipxeBuild({ trusted: false }) })).message).toMatch(/does not trust/);
    // The next build starts clean: a stopped compiler can leave a truncated object.
    const stopped = await refused({ build: ipxeBuild({ fails: true, memoryBytes: 256 * 1024 ** 2 }, seen) });
    expect(stopped).toEqual({ message: 'the build stopped', objects: false });
    expect(seen.args[0]).toBe('-j2');
  });
});

describe('the iPXE ISO of a machine architecture', () => {
  const build = async ({ architecture, hostArchitecture, compiler = true }) => {
    const sourceDir = nodePath.join(scratch, 'ipxe');
    fs.mkdirSync(nodePath.join(sourceDir, '.git'), { recursive: true });
    fs.mkdirSync(nodePath.join(sourceDir, 'src/config/local'), { recursive: true });
    const { directory } = bootSignerIn('trust');
    const certificate = nodePath.join(directory, 'boot-signing.crt');
    const script = nodePath.join(scratch, 'script.ipxe');
    fs.writeFileSync(script, '#!ipxe\n');
    const commands = [];
    let made = [];
    const iso = await buildIpxeIso({
      sourceDir,
      script,
      certificate,
      logPath: nodePath.join(scratch, 'ipxe.log'),
      architecture,
      hostArchitecture,
      run: (command, args) => {
        commands.push(command);
        if (command.endsWith('gcc')) return { code: compiler ? 0 : 127, stdout: '', stderr: '' };
        return { code: 0, stdout: args.includes('rev-parse') ? `${IPXE_SOURCE.commit}\n` : '', stderr: '' };
      },
      build: async ({ args, cwd }) => {
        made = args({ threads: 2, memoryBytes: 1024 ** 3 });
        const file = nodePath.join(cwd, made[1]);
        fs.mkdirSync(nodePath.dirname(file), { recursive: true });
        const raw = new crypto.X509Certificate(fs.readFileSync(certificate)).raw;
        const root = crypto.createHash('sha256').update(raw).digest();
        fs.writeFileSync(file, Buffer.concat([Buffer.from('imgverify\n'), root, fs.readFileSync(script)]));
      },
    });
    return { iso, made, commands };
  };
  const bootSignerIn = (name) => {
    const directory = nodePath.join(scratch, name);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    bootSignerOf({ directory });
    return { directory };
  };

  it.each([
    ['x86_64', 'x86_64', 'bin-x86_64-efi/ipxe.iso', undefined],
    ['aarch64', 'x86_64', 'bin-arm64-efi/ipxe.iso', 'CROSS_COMPILE=aarch64-linux-gnu-'],
    ['aarch64', 'aarch64', 'bin-arm64-efi/ipxe.iso', undefined],
  ])('builds the %s image on a %s host', async (architecture, hostArchitecture, target, cross) => {
    const { iso, made } = await build({ architecture, hostArchitecture });
    expect(iso.endsWith(target)).toBe(true);
    expect(made[1]).toBe(target);
    expect(made.find((arg) => arg.startsWith('CROSS_COMPILE='))).toBe(cross);
  });

  it('stops before the source when the cross compiler is absent, and names its package', async () => {
    await expect(build({ architecture: 'aarch64', hostArchitecture: 'x86_64', compiler: false })).rejects.toThrow(
      /aarch64-linux-gnu-gcc is missing .* dnf -y install gcc-aarch64-linux-gnu/,
    );
  });
});

describe('the plan transfer to the controller node', () => {
  /** The `commission` executor action of a controller node with its own commissioning root. */
  const sessionOf =
    (root, authorityKey = authority.publicKey) =>
    ({ stage, nodeId = '', planId = '', body = '' }) =>
      commissionSession({
        args: { stage, nodeId, planId },
        body: body ? fs.createReadStream(body) : [],
        root,
        authorityKey,
      });
  const tarOf = (directory, names) => {
    const archive = nodePath.join(fs.mkdtempSync(nodePath.join(scratch, 'tar-')), 'plan.tar');
    childProcess.execFileSync('tar', ['-c', '-f', archive, '-C', directory, ...names]);
    return archive;
  };

  it('sends a signed plan with its record and boot files, and keeps the controller record when the plan comes again', async () => {
    const signed = signedPlan();
    fs.mkdirSync(nodePath.join(signed.directory, 'boot'));
    fs.writeFileSync(nodePath.join(signed.directory, 'boot/boot.json'), '{}\n');
    const root = nodePath.join(scratch, 'controller-root');
    const session = sessionOf(root);
    const receipt = await sendPlan({ ...signed, scratch: fs.mkdtempSync(nodePath.join(scratch, 's-')), session });
    const held = commissioningPathsOf({ root, nodeId: signed.plan.nodeId, planId: signed.plan.planId }).plan;
    expect(receipt).toEqual({ received: true, directory: held, planId: signed.plan.planId, digest: signed.digest });
    expect(fs.readFileSync(nodePath.join(held, 'boot/boot.json'), 'utf8')).toBe('{}\n');
    expect(receivedPlanOf({ root, nodeId: signed.plan.nodeId, authorityKey: authority.publicKey })).toBe(held);
    const file = nodePath.join(held, PLAN_FILES.record);
    const record = readCommissioningRecord(file, { ...signed.plan, digest: signed.digest });
    writeCommissioningRecord(file, passStage(record, 'maas-discovered', { ok: true }, { actor: 'controller' }));
    const again = await sendPlan({ ...signed, scratch: fs.mkdtempSync(nodePath.join(scratch, 's-')), session });
    expect(again.received).toBe(false);
    const answer = await session({ stage: 'record', nodeId: signed.plan.nodeId, planId: signed.plan.planId });
    expect(answer.record.entries.map(({ stage }) => stage)).toEqual(['planned', 'maas-discovered']);
    expect((await session({ stage: 'controller-key' })).publicKey).toMatch(/^ssh-ed25519 /);
  });

  it('refuses an archive with another file or a link, a plan of another id, and a plan another key signed', async () => {
    const signed = signedPlan();
    const root = nodePath.join(scratch, 'controller-root');
    const names = [
      PLAN_FILES.plan,
      PLAN_FILES.signature,
      PLAN_FILES.record,
      'ks.cfg',
      'lib.sh',
      'system.sh',
      'commission.sh',
      'console',
    ];
    const take = (archive, change = {}) =>
      receivePlan({
        root,
        archive,
        nodeId: signed.plan.nodeId,
        planId: signed.plan.planId,
        authorityKey: authority.publicKey,
        ...change,
      });
    fs.writeFileSync(nodePath.join(signed.directory, 'extra.sh'), 'wipefs -a /dev/sda\n');
    expect(() => take(tarOf(signed.directory, [...names, 'extra.sh']))).toThrow(/holds extra\.sh/);
    const linked = fs.mkdtempSync(nodePath.join(scratch, 'linked-'));
    for (const name of names) fs.copyFileSync(nodePath.join(signed.directory, name), nodePath.join(linked, name));
    fs.rmSync(nodePath.join(linked, 'system.sh'));
    fs.symlinkSync('/etc/passwd', nodePath.join(linked, 'system.sh'));
    expect(() => take(tarOf(linked, names))).toThrow(/holds system\.sh/);
    expect(() => take(tarOf(signed.directory, names), { planId: 'cp-20261217T000000000Z-000000' })).toThrow(
      /not cp-20261217T000000000Z-000000/,
    );
    const other = keygen(nodePath.join(scratch, 'other'));
    expect(() => take(tarOf(signed.directory, names), { authorityKey: other })).toThrow(
      /does not verify|No allowed signer/,
    );
    expect(fs.existsSync(nodePath.join(root, signed.plan.nodeId))).toBe(false);
  });

  it('takes the controller record into the authority only when it continues the record held there', async () => {
    const signed = signedPlan();
    const actor = { actor: 'controller' };
    const remote = passStage(recordOf(signed), 'maas-discovered', { ok: true }, actor);
    const sync = (record) =>
      syncControllerRecord({
        ...signed,
        scratch: fs.mkdtempSync(nodePath.join(scratch, 'sync-')),
        session: async () => ({ record }),
      });
    const forked = passStage(recordOf(signed), 'maas-discovered', { other: true }, actor);
    expect((await sync(remote)).entries).toHaveLength(2);
    expect(recordOf(signed).entries).toHaveLength(2);
    const local = passStage(recordOf(signed), 'management-address-observed', { ok: true }, actor);
    writeCommissioningRecord(nodePath.join(signed.directory, PLAN_FILES.record), local);
    await expect(sync(passStage(forked, 'management-address-observed', { ok: true }, actor))).rejects.toThrow(
      /does not continue the record here/,
    );
  });
});

describe('the boot server of the controller', () => {
  const files = () => {
    const root = fs.mkdtempSync(nodePath.join(scratch, 'boot-'));
    fs.mkdirSync(nodePath.join(root, 'node-w/cp-1/stage2/images'), { recursive: true });
    fs.writeFileSync(nodePath.join(root, 'node-w/cp-1/vmlinuz'), 'kernel');
    fs.writeFileSync(nodePath.join(root, 'node-w/cp-1/stage2/images/install.img'), Buffer.alloc(32 * 1024 * 1024, 7));
    fs.writeFileSync(nodePath.join(scratch, 'outside'), 'secret');
    return root;
  };

  it('serves regular files under its root only, to GET and HEAD', async () => {
    const server = await startBootServer({ root: files(), host: '127.0.0.1', port: 0 });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const get = async (path, method = 'GET') => {
        const response = await fetch(`${base}${path}`, { method });
        return { status: response.status, text: await response.text() };
      };
      expect(await get('/node-w/cp-1/vmlinuz')).toEqual({ status: 200, text: 'kernel' });
      expect((await get('/node-w/cp-1/vmlinuz', 'HEAD')).status).toBe(200);
      expect((await get('/node-w/cp-1/vmlinuz', 'POST')).status).toBe(404);
      for (const path of ['/node-w/cp-1/stage2', '/../outside', '/%2e%2e/outside', '/%'])
        expect((await get(path)).status, path).toBe(404);
    } finally {
      await server.close();
    }
  });

  it('serves a file while a synchronous command blocks the session, and refuses a port that is in use', async () => {
    const server = await startBootServer({ root: files(), host: '127.0.0.1', port: 0 });
    try {
      const url = `http://127.0.0.1:${server.port}/node-w/cp-1/stage2/images/install.img`;
      const size = childProcess.execFileSync(
        'curl',
        ['-fsS', '--max-time', '20', '-o', '/dev/null', '-w', '%{size_download}', url],
        { encoding: 'utf8' },
      );
      expect(size).toBe(`${32 * 1024 * 1024}`);
      await expect(startBootServer({ root: scratch, host: '127.0.0.1', port: server.port })).rejects.toThrow(
        /EADDRINUSE/,
      );
    } finally {
      await server.close();
    }
  });

  it('logs each request: its start, its progress, its end and a download that stops or breaks', async () => {
    const module = nodePath.join(ROOT, 'packages/underpost-cli/src/server/provisioning/boot-server.js');
    const script = `
      import net from 'node:net';
      import { startBootServer } from ${JSON.stringify(module)};
      const server = await startBootServer({ root: process.argv[2], host: '127.0.0.1', port: 0, progressMs: 50 });
      console.log('before', server.servedAt());
      const at = 'http://127.0.0.1:' + server.port + '/node-w/cp-1/';
      await (await fetch(at + 'vmlinuz')).text();
      await (await fetch(at + 'absent')).text();
      const post = (path, body) => fetch(at + path, { method: 'POST', body }).then(({ status }) => status);
      const answers = [
        await post('status', JSON.stringify({ stage: 'failed', detail: 'no\\nselected\\u001b[2J disk' })),
        await post('status', '{'),
        await post('../cp-2/status', '{"stage":"failed"}'),
        await post('status', 'x'.repeat(5000)).catch(() => 'closed'),
      ];
      console.log('answers', answers.join(' '));
      await new Promise((resolve) => {
        const socket = net.connect(server.port, '127.0.0.1', () =>
          socket.write('GET /node-w/cp-1/stage2/images/install.img HTTP/1.1\\r\\nHost: a\\r\\n\\r\\n'));
        socket.once('data', () => {
          socket.pause();
          setTimeout(() => socket.destroy(), 400);
        });
        socket.once('close', resolve);
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      console.log('after', Date.now() - server.servedAt() < 5000);
      await server.close();`;
    const file = nodePath.join(scratch, 'boot-log.mjs');
    fs.writeFileSync(file, script);
    const output = childProcess.execFileSync(process.execPath, [file, files()], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, FORCE_COLOR: '0' },
    });
    expect(output).toMatch(/127\.0\.0\.1 GET \/node-w\/cp-1\/vmlinuz starts: 6 bytes/);
    expect(output).toMatch(/127\.0\.0\.1 GET 127\.0\.0\.1:\d+\/node-w\/cp-1\/vmlinuz 200 6 - [\d.]+ ms/);
    expect(output).toMatch(/\/node-w\/cp-1\/absent 404/);
    expect(output).toContain('answers 204 400 404 closed');
    expect(output).toMatch(/node-w\/cp-1 reports failed: no selected \[2J disk/);
    expect(output).toMatch(/install\.img: \d+ % \(\d+ of 34 MB\), [\d.]+ MB\/s, about \d+ min left/);
    expect(output).toMatch(/install\.img takes no bytes: \d+ of 33554432/);
    expect(output).toMatch(/before 0\n[^]*after true/);
    expect(output).toMatch(/install\.img broke after \d+ of 33554432 bytes/);
  });
});

describe('the kickstart on the Anaconda image', () => {
  const kickstart = () =>
    fs.readFileSync(nodePath.join(ROOT, 'packages/underpost-cli/scripts/rocky-kickstart.sh'), 'utf8');

  it('uses no command and no PAM helper that the image lacks', () => {
    const generated = fs.readFileSync(nodePath.join(ROOT, 'packages/underpost-cli/src/cli/kickstart.js'), 'utf8');
    for (const source of [kickstart(), fs.readFileSync(LIBRARY, 'utf8'), generated])
      expect(source).not.toMatch(/(^|[^-\w])install -/m);
    expect(kickstart()).toMatch(/^UsePAM no$/m);
  });
});

describe('the status a commissioning boot sends', () => {
  const HOOK = nodePath.join(ROOT, 'packages/underpost-cli/scripts/rocky-stage2-check.sh');
  // The commands of the boot ISO initramfs that the hook can use: it holds no sha256sum.
  const INITRAMFS_COMMANDS = ['cat', 'curl', 'python3'];
  let posted;
  let server;
  let base;

  beforeEach(async () => {
    posted = [];
    server = http.createServer((request, response) => {
      let body = '';
      request.on('data', (chunk) => (body += chunk));
      request.on('end', () => {
        posted.push({ url: request.url, ...JSON.parse(body) });
        response.writeHead(204).end();
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}/node-w`;
  });
  afterEach(() => server.close());

  // Bash reads ~/.bashrc when its input is a socket of Node.
  const bash = (script, env) =>
    promisify(childProcess.execFile)('/bin/bash', ['--norc', '-c', script], { env }).then(
      ({ stdout }) => ({ code: 0, stdout }),
      ({ code, stdout }) => ({ code, stdout }),
    );

  it('checks the installer image with the commands of the initramfs, and stops the boot on another image', async () => {
    const image = nodePath.join(scratch, 'install.img');
    fs.writeFileSync(image, 'installer');
    fs.mkdirSync(nodePath.join(scratch, 'block/loop0/loop'), { recursive: true });
    fs.writeFileSync(nodePath.join(scratch, 'block/loop0/loop/backing_file'), `${image}\n`);
    const bin = nodePath.join(scratch, 'bin');
    fs.mkdirSync(bin);
    for (const name of INITRAMFS_COMMANDS) {
      const file = childProcess.execFileSync('bash', ['-c', `command -v ${name}`], { encoding: 'utf8' }).trim();
      fs.symlinkSync(fs.realpathSync(file), nodePath.join(bin, name));
    }
    const boot = (digest) => {
      const cmdline = nodePath.join(scratch, 'cmdline');
      fs.writeFileSync(cmdline, `inst.text inst.stage2=${base}/cp-1/stage2 underpost.stage2=${digest}\n`);
      const hook = fs
        .readFileSync(HOOK, 'utf8')
        .replace('/proc/cmdline', cmdline)
        .replace('/sys/block', nodePath.join(scratch, 'block'));
      return bash(`die() { echo "die: $*"; exit 1; }\n${hook}`, { PATH: bin });
    };
    expect(await boot(sha256('installer'))).toEqual({ code: 0, stdout: '' });
    const refused = await boot('f'.repeat(64));
    expect(refused).toMatchObject({ code: 1, stdout: expect.stringMatching(/die: .* has the SHA-256 f{64}/) });
    expect(posted.map(({ url, stage }) => [url, stage])).toEqual([
      ['/node-w/cp-1/status', 'installer-image-verified'],
      ['/node-w/cp-1/status', 'failed'],
    ]);
  });

  it('sends each progress of the installer of an iPXE boot, and none of a boot from the medium', async () => {
    const cmdline = nodePath.join(scratch, 'cmdline');
    const env = {
      ...process.env,
      UNDERPOST_CMDLINE: cmdline,
      PLAN_BASE_URL: base,
      UNDERPOST_RUN: scratch,
      KS_LOG: `${scratch}/log`,
    };
    const progress = (args) => {
      fs.writeFileSync(cmdline, args);
      return bash(`. ${JSON.stringify(LIBRARY)}\nprogress bootstrap-ready "sshd on port 22"`, env);
    };
    expect((await progress('inst.text\n')).code).toBe(0);
    expect(posted).toEqual([]);
    expect((await progress('inst.text underpost.plan=cp-1\n')).code).toBe(0);
    expect(posted).toEqual([
      { url: '/node-w/cp-1/status', stage: 'bootstrap-ready', detail: 'sshd on port 22', at: expect.any(String) },
    ]);
    server.close();
    server.closeAllConnections();
    expect((await progress('inst.text underpost.plan=cp-1\n')).code).toBe(0);
  });
});
