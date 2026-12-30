// The privilege boundary of the bare-metal commands: host changes run as root through the process boundary,
// the trees the commands own are written with the file system API, and clipboard instructions never run. The
// shell harness answers every command; the commissioning root and the home are scratch paths.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs-extra';
import os from 'node:os';
import childProcess from 'node:child_process';
import nodePath from 'node:path';
import Underpost from '../../../packages/underpost-cli/src/index.js';
import UnderpostBaremetal from '../../../packages/underpost-cli/src/cli/baremetal.js';
import { discoverPlanMachine } from '../../../packages/underpost-cli/src/cli/commissioning.js';
import { ROCKY_BASELINE_PACKAGES } from '../../../packages/underpost-cli/src/server/provisioning/rocky-baseline.js';
import { CLI_ROOT } from '../../../packages/underpost-cli/src/server/runtime/environment.js';
import { pbcopy } from '../../../packages/underpost-cli/src/server/ops/clipboard.js';
import { provisioningSpecOf } from '../../../packages/underpost-cli/src/server/provisioning/node-provisioning-spec.js';
import { readWorkflowProfiles } from '../../../packages/underpost-cli/src/server/provisioning/baremetal-config.js';
import { commissioningRoot } from '../../../packages/underpost-cli/src/server/provisioning/commissioning-plan.js';
import { rootfsBuildPathsOf } from '../../../packages/underpost-cli/src/server/provisioning/nfs-root.js';
import {
  DEPLOYMENT,
  NFS_ROOT_PROFILE,
  NFS_RELEASE as RELEASE,
  nfsRootDocuments,
} from '../support/provisioning-fixtures.js';
import { privilegedCommand, shellHarness } from '../../support/shell-harness.js';
import { authorizeTestProcess } from '../support/authorized-process.js';

authorizeTestProcess();

vi.mock('../../../packages/underpost-cli/src/server/ops/clipboard.js', () => ({
  pbcopy: vi.fn(),
  CLIPBOARD_TOOLS: [],
}));
// The deployment policy is the fixture one, not a private conf.baremetal.json of the checkout.
vi.mock('../../../packages/underpost-cli/src/server/provisioning/baremetal-config.js', async (importOriginal) => ({
  ...(await importOriginal()),
  readDeploymentConfig: () => DEPLOYMENT,
}));

const NODE = 'node-w';
const elevated = (call) => /^'?sudo'? /.test(call);

let harness;
let scratch;
let home;
/** The host changes of a run: the commands that ran as root. */
const hostChanges = () => harness.calls.filter(elevated).map(privilegedCommand);

beforeEach(() => {
  scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-baremetal-'));
  home = nodePath.join(scratch, 'home');
  fs.outputFileSync(nodePath.join(home, '.ssh', 'id_rsa.pub'), 'ssh-ed25519 AAAA operator@host\n');
  vi.stubEnv('CI', 'true');
  vi.stubEnv('MAAS_ADMIN_USERNAME', 'admin');
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  vi.spyOn(Underpost.wireguard, 'localRole').mockReturnValue('');
  vi.spyOn(Underpost.baremetal, 'getHostArch').mockReturnValue({ alias: 'amd64', name: 'x86_64' });
});
afterEach(() => {
  harness?.restore();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.removeSync(scratch);
});

const baremetal = (options) => Underpost.baremetal.callback(NODE, { dev: true, ...options });
/** A MAAS operation: it takes no node. */
const maas = (options) => Underpost.baremetal.callback(undefined, { dev: true, ...options });

describe('the MAAS control server', () => {
  it('installs as root and needs no SSH key', async () => {
    fs.removeSync(nodePath.join(home, '.ssh'));
    harness = shellHarness();
    await maas({ controlServerInstall: true });
    expect(hostChanges().slice(0, 4)).toEqual([
      "dnf -y install 'epel-release'",
      "dnf -y install 'snapd'",
      "systemctl enable --now 'snapd.socket'",
      `bash '${CLI_ROOT}/scripts/maas-setup.sh'`,
    ]);
    expect(harness.calls.filter((call) => !elevated(call) && call.includes('maas-setup'))).toEqual([]);
  });

  it('keeps the exit code of a failed setup', async () => {
    harness = shellHarness([{ match: 'maas-setup.sh', code: 3, stderr: 'maas init failed' }]);
    await expect(maas({ controlServerInstall: true })).rejects.toMatchObject({ code: 3 });
  });

  it('uninstalls the snap and the system data as root, and the snap data of the user as the user', async () => {
    fs.outputFileSync(nodePath.join(home, 'snap', 'maas', 'current', '.maascli.db'), '');
    harness = shellHarness();
    await maas({ controlServerUninstall: true });
    expect(hostChanges()).toEqual([
      'snap stop maas.pebble',
      'snap stop maas',
      'snap remove maas --purge',
      "rm -rf -- '/var/snap/maas'",
      "rm -rf -- '/etc/maas'",
      "rm -rf -- '/var/lib/maas'",
      "rm -rf -- '/var/log/maas'",
    ]);
    expect(fs.existsSync(nodePath.join(home, 'snap', 'maas'))).toBe(false);
  });

  it('restarts and stops the snap as root, with no nested sudo in a root process', async () => {
    harness = shellHarness();
    await maas({ controlServerRestart: true });
    await maas({ controlServerStop: true });
    expect(hostChanges()).toEqual(['snap restart maas', 'snap stop maas']);
    harness.restore();

    harness = shellHarness([], { uid: 0 });
    await maas({ controlServerRestart: true });
    expect(harness.calls.filter((call) => call.includes('snap'))).toEqual(['snap restart maas']);
    expect(harness.ran('sudo')).toBe(false);
  });

  it('delegates a database operation to the MAAS database provider', async () => {
    harness = shellHarness();
    const database = vi.spyOn(Underpost.baremetal, 'maasDatabase').mockReturnValue({ status: {} });
    await maas({ controlServerDbStatus: true });
    expect(database).toHaveBeenCalledWith('controlServerDbStatus', expect.objectContaining({ dev: true }));
    expect(hostChanges()).toEqual([]);
  });

  it('lists the boot resources and machines, and changes nothing else', async () => {
    harness = shellHarness([
      { match: 'boot-resources read', stdout: '[]' },
      { match: 'machines read', stdout: '[]' },
    ]);
    vi.spyOn(console, 'table').mockImplementation(() => undefined);
    await Underpost.baremetal.callback(undefined, { dev: true, ls: true });
    expect(hostChanges()).toEqual(['maas admin boot-resources read', 'maas admin machines read']);
    expect(harness.calls.filter((call) => call.includes('wget'))).toEqual([]);
  });

  it('runs the MAAS CLI with the profile of root', () => {
    harness = shellHarness([{ match: 'machines read', stdout: '[]' }]);
    expect(Underpost.baremetal.maasCliExec('machines read')).toEqual([]);
    expect(hostChanges()).toEqual(['maas admin machines read']);
  });
});

const nfsSpec = (change = {}) => provisioningSpecOf(nfsRootDocuments(change));
/** Writes the documents of the NFS root node, its boot service and its NFS target in the scratch checkout. */
const writeNodeDocument = () => {
  const { node, topology } = nfsRootDocuments();
  const hubHost = '198.51.100.1';
  const [hub] = Object.values(topology);
  const serving = { 'node-p': ['control', '192.0.2.10'], 'node-n': ['worker', '192.0.2.30'] };
  const peers = Object.entries(serving).map(([id, [, managementHost]], index) => ({
    id,
    address: `10.0.0.${index + 2}`,
    managementHost,
  }));
  fs.outputJsonSync(`${scratch}/engine-private/deploy/conf.wireguard.json`, {
    [hubHost]: { ...hub, address: '10.0.0.1', cidr: '10.0.0.0/24', peers: [...hub.peers, ...peers] },
  });
  fs.outputJsonSync(`${scratch}/engine-private/deploy/nodes/${NODE}.json`, node);
  const capabilities = { 'node-p': ['baremetal-provisioning'], 'node-n': ['nfs-root-storage'] };
  for (const [id, [role]] of Object.entries(serving))
    fs.outputJsonSync(`${scratch}/engine-private/deploy/nodes/${id}.json`, {
      role,
      hubHost,
      peerId: id,
      kubernetesNodeName: id,
      capabilities: capabilities[id],
    });
};
const buildPaths = (releaseId = RELEASE) => rootfsBuildPathsOf({ root: commissioningRoot(), nodeId: NODE, releaseId });
afterEach(() => fs.removeSync(buildPaths().base));
const realSpawnSync = childProcess.spawnSync;

/** Answers the direct commands of a test by program; every other one runs. */
const directCommands = (answers) =>
  vi.spyOn(childProcess, 'spawnSync').mockImplementation((program, args = [], options) => {
    const answer = answers(program, args);
    if (!answer) return realSpawnSync(program, args, options);
    return { status: answer.code ?? 0, stdout: answer.stdout ?? '', stderr: '', error: undefined };
  });

/** The host of a build: the files its commands make, and the answers of its tools. */
const buildHost = (spec, routes = []) => {
  const { tree, archive, boot } = buildPaths();
  fs.outputFileSync(`${tree}/boot/underpost-kernel-version`, '5.14.0-1.el9.aarch64\n');
  fs.outputFileSync(archive, 'archive');
  for (const file of ['vmlinuz-efi', 'initrd.img', 'underpost-grub.cfg']) fs.outputFileSync(`${boot}/${file}`, file);
  const [reference, digest] = spec.rootfs.image.split('@');
  directCommands((program, args) =>
    program === 'bash' && args.includes('gpg-fingerprint') ? { stdout: `${spec.os.gpgKey.fingerprint}\n` } : null,
  );
  harness = shellHarness([
    ...routes,
    {
      match: 'image inspect',
      stdout: JSON.stringify([{ Architecture: 'arm64', RepoDigests: [`${reference.split(':')[0]}@${digest}`] }]),
    },
    { match: /^python3 -I -c /, stdout: JSON.stringify({ digest: '4'.repeat(64), entries: 120, bytes: 4096 }) },
  ]);
  return vi.spyOn(Underpost.baremetal, 'crossArchRunner').mockResolvedValue();
};

describe('the NFS root', () => {
  it('builds a release as root in a tree no host exports, locks root, keeps no host key and archives it last', async () => {
    const spec = nfsSpec();
    let grub = '';
    const grubWrite = (command) => {
      const source = /'([^']+)' '[^']+\/boot\/underpost-grub\.cfg'$/.exec(command)?.[1];
      if (source) grub = fs.readFileSync(source, 'utf8');
      return false;
    };
    const runner = buildHost(spec, [{ match: grubWrite }]);
    const built = await Underpost.baremetal.buildNfsRoot({ spec, releaseId: RELEASE });
    expect(built).toMatchObject({
      image: { digest: spec.rootfs.image.split('@')[1] },
      tree: { digest: '4'.repeat(64) },
      archive: { size: 'archive'.length, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
      machineId: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
    expect(built.boot).toMatchObject({
      kernelVersion: '5.14.0-1.el9.aarch64',
      sizes: { kernel: 'vmlinuz-efi'.length, initrd: 'initrd.img'.length, grub: 'underpost-grub.cfg'.length },
      kernel: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(Object.keys(built.artifacts)).toEqual(['system', 'state', 'commission']);
    const unprivileged = harness.calls.filter((call) => !elevated(call));
    expect(unprivileged.filter((call) => /^(podman|mount|umount|chroot|rm|install|mv|tar)\s/.test(call))).toEqual([]);
    const commands = hostChanges();
    const order = [
      /^podman pull --arch=arm64 'quay\.io\/rockylinux\/rockylinux:9\.9@sha256:[0-9a-f]{64}'$/,
      /^podman image inspect /,
      /^podman create --arch=arm64 --name underpost-rootfs-rf-20261218T120000Z-abcdef /,
      /^set -o pipefail; podman export underpost-rootfs-\S+ \| tar -x --numeric-owner -C /,
      /^podman rm --ignore underpost-rootfs-/,
      /^install -D -m 0644 .* '.*\/etc\/yum\.repos\.d\/underpost-rocky\.repo'$/,
      /^install -D -m 0700 .* '.*\/usr\/local\/libexec\/underpost\/system'$/,
      /^install -D -m 0644 .* '.*\/etc\/systemd\/system\/underpost-state\.service'$/,
      /^install -D -m 0644 -o root -g root '\/etc\/resolv\.conf' /,
      /^rm -rf -- '.*\/etc\/resolv\.conf'$/,
      /^install -D -m 0444 .* '.*\/etc\/machine-id'$/,
      /^python3 -I -c /,
      /^tar -c -z --numeric-owner --sort=name -f '.*\/rootfs\.tar\.gz' -C '.*\/tree' \.$/,
      /^cp '.*\/tree\/boot\/vmlinuz-efi' '.*\/boot'$/,
    ].map((pattern) => commands.findIndex((command) => pattern.test(command)));
    expect(
      order.every((index) => index >= 0),
      commands.join('\n'),
    ).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(commands.at(-1)).toMatch(/^chown -R \d+:\d+ /);
    expect(commands.join('\n')).not.toMatch(/exportfs|\/etc\/exports|tftp|firewall-cmd|mount --|umount/);
    const [{ root, architecture, steps }] = runner.mock.calls[0];
    expect(root).toBe(buildPaths().tree);
    expect(architecture).toBe('arm64');
    expect(steps[0]).toBe('set -euo pipefail');
    const packages = /^dnf -y install --allowerasing (.+)$/.exec(
      steps.find((step) => step.startsWith('dnf -y install')),
    );
    expect(packages[1].split(' ')).toEqual(
      expect.arrayContaining([...ROCKY_BASELINE_PACKAGES, 'kernel', 'dracut-network', 'nfs-utils']),
    );
    expect(steps).toEqual(expect.arrayContaining(['passwd -l root', 'rm -f /etc/ssh/ssh_host_*']));
    expect(grub).toContain('set root=(tftp,192.0.2.10)');
    expect(grub).toContain(`nfsroot=192.0.2.30:/srv/nfs-root/exports/nodes/node-w/rootfs/${RELEASE},`);
    expect([...harness.calls, ...steps].join('\n')).not.toMatch(/root:root|chpasswd|id_rsa|qemu-aarch64-static/);
  });

  it('gives each console login its password in the chroot, and shows no hash in a command or a step', async () => {
    const written = {};
    const keep = (command) => {
      const [, mode, source, name] =
        /-m (\d+) .*'([^']+)' '[^']+\/run\/underpost-logins\/([a-z]+)'$/.exec(command) ?? [];
      if (source) written[name] = { mode, text: fs.readFileSync(source, 'utf8') };
      return false;
    };
    const spec = nfsSpec();
    const runner = buildHost(spec, [{ match: keep }]);
    const logins = [
      { user: 'underpost-operator', hash: '$6$salt$operator' },
      { user: 'visitor', hash: '$6$salt$visitor' },
    ];
    await Underpost.baremetal.buildNfsRoot({ spec, releaseId: RELEASE, logins });
    const text = 'underpost-operator:$6$salt$operator\nvisitor:$6$salt$visitor\n';
    expect(written.logins).toEqual({ mode: '0600', text });
    const [{ steps }] = runner.mock.calls[0];
    expect([...harness.calls, ...steps].join('\n')).not.toContain('$6$');
    const at = (part) => steps.findIndex((step) => step.includes(part));
    expect(at('underpost/system')).toBeLessThan(at('set_logins /'));
    expect(at('set_logins /')).toBeLessThan(at('rm -rf /run/underpost-logins'));
    expect(steps[at('getty@tty1.service')]).toMatch(/^systemctl enable /);

    const chroot = `${scratch}/chroot-tools`;
    fs.outputFileSync(`${chroot}/chroot`, `#!/bin/bash\n[ "$2" = id ] && [ "$3" = visitor ] && exit 1\necho "$*"\n`);
    fs.chmodSync(`${chroot}/chroot`, 0o755);
    for (const [name, { text: content }] of Object.entries(written))
      fs.outputFileSync(`${chroot}/files/${name}`, content);
    const step = steps[at('set_logins /')].replace('/run/underpost-logins', `${chroot}/files`);
    const env = { ...process.env, PATH: `${chroot}:${process.env.PATH}` };
    expect(childProcess.execFileSync('bash', ['-c', step], { encoding: 'utf8', env }).trim().split('\n')).toEqual([
      '/ usermod -p $6$salt$operator underpost-operator',
      '/ useradd -m visitor',
      '/ usermod -p $6$salt$visitor visitor',
    ]);
  });

  it('refuses an image of another digest or architecture before it creates a container', async () => {
    const spec = nfsSpec();
    buildHost(spec, [{ match: 'image inspect', stdout: JSON.stringify([{ Architecture: 'amd64', RepoDigests: [] }]) }]);
    await expect(Underpost.baremetal.buildNfsRoot({ spec, releaseId: RELEASE })).rejects.toThrow(
      /the pulled image is not the arm64 image quay\.io\/rockylinux\/rockylinux@sha256:[0-9a-f]{64}/,
    );
    expect(harness.ran('podman create')).toBe(false);
  });

  it('removes the container and archives nothing when the export of the image fails', async () => {
    const spec = nfsSpec();
    buildHost(spec, [{ match: 'podman export', code: 1, stderr: 'export failed' }]);
    await expect(Underpost.baremetal.buildNfsRoot({ spec, releaseId: RELEASE })).rejects.toThrow();
    expect(harness.ran(`podman rm --ignore underpost-rootfs-${RELEASE}`)).toBe(true);
    expect(harness.ran('mount --')).toBe(false);
    expect(harness.ran('tar -c')).toBe(false);
  });

  it('removes no build that holds a mount of this host', async () => {
    const spec = nfsSpec();
    const { tree, base } = buildPaths();
    const findmnt = { match: 'findmnt -rn', stdout: `/\n${tree}/proc\n${tree}/dev\n/dev\n` };
    buildHost(spec, [findmnt]);
    await expect(Underpost.baremetal.buildNfsRoot({ spec, releaseId: RELEASE })).rejects.toThrow(
      /a release build holds .*dev/,
    );
    expect(hostChanges()).toEqual([]);
    harness.restore();
    buildHost(spec);
    await Underpost.baremetal.buildNfsRoot({ spec, releaseId: RELEASE });
    expect(hostChanges()[0]).toBe(`rm -rf -- '${base}'`);
  });

  it('mounts the system file systems for the chroot in a mount namespace of its own', async () => {
    harness = shellHarness();
    const architecture = Underpost.baremetal.getHostArch().alias;
    await Underpost.baremetal.crossArchRunner({ root: '/build/tree', architecture, steps: ['true'] });
    const [script, ...others] = harness.calls.map(privilegedCommand);
    expect(others).toEqual([]);
    const lines = script.split('\n');
    expect(lines[0]).toBe("unshare --mount --propagation private /bin/bash <<'NAMESPACE'");
    expect(lines.slice(2, 6)).toEqual([
      "mount --bind /proc '/build/tree/proc'",
      "mount --bind /sys '/build/tree/sys'",
      "mount --rbind /dev '/build/tree/dev'",
      "exec chroot '/build/tree' /bin/bash <<'EOF'",
    ]);
  });

  it('logs each step as it is, and expands nothing of it before it runs', () => {
    const steps = ['set -euo pipefail', `KVER=$(echo made >&2; echo 5.14); [ -n "$KVER" ]`, `printf '%s' "$KVER"`];
    const { status, stdout, stderr } = realSpawnSync('bash', ['--norc'], {
      input: Underpost.baremetal.stepsRender(steps),
      encoding: 'utf8',
    });
    expect({ status, stderr }).toEqual({ status: 0, stderr: 'made\n' });
    const lines = stdout.split('\n');
    steps.forEach((step, index) => expect(lines[index]).toContain(`| ${index + 1}/3 - ${step}`));
    expect(lines.at(-1)).toBe('5.14');
  });

  it('registers the QEMU handler of an architecture one time, so no build loses it to another one', async () => {
    const root = `${scratch}/binfmt`;
    const handler = (flags) => `enabled\ninterpreter /usr/bin/qemu-aarch64-static\nflags: ${flags}\noffset 0\n`;
    fs.outputFileSync(`${root}/register`, '');
    fs.outputFileSync(`${root}/qemu-aarch64`, handler('OC'));
    harness = shellHarness([
      {
        match: (command) => {
          if (command.includes('qemu-user-static')) fs.outputFileSync(`${root}/qemu-aarch64`, handler('F'));
          return false;
        },
      },
    ]);
    await Promise.all([1, 2, 3].map(() => Underpost.baremetal.mountBinfmtMisc('arm64', root)));
    expect(harness.calls.filter((command) => command.includes('qemu-user-static'))).toHaveLength(1);
  });

  it('copies the chroot command of the last build to the clipboard and runs nothing', async () => {
    const cwd = process.cwd();
    process.chdir(scratch);
    try {
      writeNodeDocument();
      for (const releaseId of ['rf-20261201T000000Z-aaaaaa', RELEASE]) fs.ensureDirSync(buildPaths(releaseId).tree);
      harness = shellHarness();
      await baremetal({ nfsSh: true });
      expect(pbcopy).toHaveBeenCalledWith(`sudo chroot ${buildPaths().tree} /bin/bash`);
      expect(harness.ran('chroot')).toBe(false);
      expect(hostChanges()).toEqual([]);
    } finally {
      process.chdir(cwd);
    }
  });

  it('sets up the NFS service only on a node with the capability of an NFS target', async () => {
    harness = shellHarness();
    await expect(maas({ nfsTargetSetup: true })).rejects.toThrow(/nfs-root-storage/);
    expect(hostChanges()).toEqual([]);
  });
});

describe('the two Rocky workflow profiles', () => {
  it('keeps generic iso-ram profiles and one chroot-container NFS root profile, with no legacy field', () => {
    const profiles = readWorkflowProfiles();
    expect(profiles['rocky9-amd64-iso-ram']).toMatchObject({ type: 'iso-ram', architecture: 'amd64' });
    expect(profiles[NFS_ROOT_PROFILE]).toMatchObject({ type: 'chroot-container', architecture: 'arm64' });
    for (const [id, profile] of Object.entries(profiles))
      for (const field of ['osIdLike', 'isoUrl', 'maas', 'debootstrap', 'infraSetup', 'chronyc', 'keyboard'])
        expect(profile, id).not.toHaveProperty(field);
    expect(fs.existsSync(nodePath.join(CLI_ROOT, 'baremetal/commission-workflows.json'))).toBe(false);
    expect(Object.keys(Underpost.system.factory)).toEqual(['rocky']);
  });

  it('refuses an iPXE ISO for an NFS root, an operation with no node or no node document, and a bad system id', async () => {
    harness = shellHarness();
    const cwd = process.cwd();
    process.chdir(scratch);
    try {
      writeNodeDocument();
      await expect(baremetal({ ipxeBuildIso: '.' })).rejects.toThrow(/boots its NFS root over TFTP/);
      await expect(Underpost.baremetal.callback('node-x', { maasReconcile: true })).rejects.toThrow(
        /holds no document of node-x: write it with wireguard --peer-add --build-conf --provisioning-workflow, with no --dry-run/,
      );
    } finally {
      process.chdir(cwd);
    }
    await expect(Underpost.baremetal.callback(undefined, { nfsBuild: true })).rejects.toThrow(
      /name a node of engine-private\/deploy\/nodes/,
    );
    await expect(Underpost.baremetal.callback(undefined, { maasReconcile: true })).rejects.toThrow(/names a node/);
    await expect(Underpost.baremetal.callback(undefined, { apply: true })).rejects.toThrow(/--network-normalize/);
    await expect(maas({ removeMachines: 'all' })).rejects.toThrow(/takes MAAS system ids/);
    await expect(Underpost.baremetal.callback(undefined, { logs: 'cloud-init' })).rejects.toThrow(
      /--logs takes dhcp, dhcp-lease, dhcp-lan/,
    );
    expect(hostChanges()).toEqual([]);
  });

  it('takes the machine of a plan at its management address only, and waits while another system runs on it', async () => {
    const mac = 'aa:bb:cc:00:00:01';
    const other = { mac_address: mac.toUpperCase(), ip: '192.0.2.97' };
    harness = shellHarness([
      { match: 'discoveries read', stdout: JSON.stringify([other]) },
      { match: 'machines read', stdout: '[]' },
    ]);
    const discover = (timeoutMs) =>
      Underpost.baremetal.discoverMachine({ macAddresses: [mac], address: '192.0.2.10', timeoutMs, intervalMs: 5 });
    await expect(discover(20)).rejects.toThrow(
      /did not observe the machine at 192\.0\.2\.10 .*; it observed it at 192\.0\.2\.97$/,
    );
    harness.route({
      match: 'discoveries read',
      stdout: JSON.stringify([other, { mac_address: mac, ip: '192.0.2.10' }]),
    });
    expect(await discover(1000)).toEqual({
      macAddress: mac,
      address: '192.0.2.10',
      source: 'maas-discovery',
      maas: null,
    });
  });

  it('keeps the discovery that MAAS holds for an NFS root, and takes none of before for an install', async () => {
    const mac = 'aa:bb:cc:00:00:01';
    harness = shellHarness([
      { match: 'discoveries read', stdout: JSON.stringify([{ mac_address: mac, ip: '192.0.2.10' }]) },
      { match: 'machines read', stdout: '[]' },
    ]);
    const plan = { spec: { hardware: { macAddresses: [mac] } }, network: { address: '192.0.2.10' } };
    const clears = () => hostChanges().filter((command) => command.includes('clear-by-mac-and-ip'));
    const found = { macAddress: mac, address: '192.0.2.10' };
    expect(await discoverPlanMachine({ plan: { ...plan, workflowType: 'chroot-container' } })).toMatchObject(found);
    expect(clears()).toEqual([]);
    expect(await discoverPlanMachine({ plan: { ...plan, workflowType: 'iso-ram' } })).toMatchObject(found);
    expect(clears()).toHaveLength(1);
  });

  it('clears the MAAS discoveries of the MAC addresses of a plan only', () => {
    harness = shellHarness([
      {
        match: 'discoveries read',
        stdout: JSON.stringify([
          { mac_address: 'AA:BB:CC:00:00:01', ip: '192.0.2.10' },
          { mac_address: 'aa:bb:cc:00:00:02', ip: '192.0.2.11' },
        ]),
      },
    ]);
    expect(Underpost.baremetal.clearDiscoveries({ macAddresses: ['aa:bb:cc:00:00:01'] })).toEqual([
      { mac: 'aa:bb:cc:00:00:01', ip: '192.0.2.10' },
    ]);
    expect(hostChanges()).toEqual([
      'maas admin discoveries read',
      'maas admin discoveries clear-by-mac-and-ip mac=aa:bb:cc:00:00:01 ip=192.0.2.10',
    ]);
  });
});
