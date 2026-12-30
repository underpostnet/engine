// The privilege boundary of the bare-metal commands: host changes run as root through the process boundary,
// the trees the commands own are written with the file system API, and clipboard instructions never run. The
// shell harness answers every command; the NFS and TFTP roots and the home are scratch paths.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs-extra';
import os from 'node:os';
import childProcess from 'node:child_process';
import nodePath from 'node:path';
import Underpost from '../../../packages/underpost-cli/src/index.js';
import UnderpostBaremetal from '../../../packages/underpost-cli/src/cli/baremetal.js';
import { ROCKY_BASELINE_PACKAGES } from '../../../packages/underpost-cli/src/server/provisioning/rocky-baseline.js';
import { CLI_ROOT } from '../../../packages/underpost-cli/src/server/runtime/environment.js';
import { pbcopy } from '../../../packages/underpost-cli/src/server/ops/clipboard.js';
import { provisioningSpecOf } from '../../../packages/underpost-cli/src/server/provisioning/node-provisioning-spec.js';
import { readWorkflowProfiles } from '../../../packages/underpost-cli/src/server/provisioning/baremetal-config.js';
import { canonicalJson } from '../../../packages/underpost-cli/src/server/runtime/canonical-json.js';
import { AUTHORITY_KEY, nfsRootDocuments } from '../support/provisioning-fixtures.js';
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
  readDeploymentConfig: () => ({
    profiles: ['rocky9-amd64-iso-ram', 'rocky9-arm64-chroot-nfs'],
    maas: { controller: 'node-p', bootstrapHttpServerPort: 8888 },
    network: {
      subnet: '192.0.2.0/24',
      gateway: '192.0.2.1',
      dnsServers: ['192.0.2.53'],
      reservations: { start: '192.0.2.50', end: '192.0.2.99' },
      dynamicRange: { start: '192.0.2.100', end: '192.0.2.199' },
      dhcpAuthority: 'maas',
      egress: 'lan-gateway',
      isolation: 'shared-lan',
    },
  }),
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
  vi.stubEnv('NFS_EXPORT_PATH', nodePath.join(scratch, 'nfs'));
  vi.stubEnv('TFTP_ROOT', nodePath.join(scratch, 'tftp'));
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
    expect(hostChanges()[0]).toBe(`bash '${CLI_ROOT}/scripts/maas-setup.sh'`);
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

const RELEASE = 'rf-20261218T120000Z-abcdef';
const nfsSpec = (change = {}) => provisioningSpecOf(nfsRootDocuments(change));
/** Writes the node document of the NFS root node in the scratch checkout. */
const writeNodeDocument = () =>
  fs.outputJsonSync(`${scratch}/engine-private/deploy/nodes/${NODE}.json`, {
    role: 'worker',
    hubHost: '198.51.100.1',
    peerId: 'peer-w',
    kubernetesNodeName: NODE,
    provisioning: nfsRootDocuments().node.provisioning,
  });
/** The MAAS answers of a management subnet with MAAS DHCP on and the reservation of the node. */
let maasAnswers;
const maasOf = ({ dhcp = true, reserved = true } = {}) => ({
  'version read': { version: '3.8.1' },
  'subnets read': [
    {
      id: 1,
      cidr: '192.0.2.0/24',
      gateway_ip: '192.0.2.1',
      vlan: { id: 5001, vid: 0, dhcp_on: dhcp, primary_rack: 'rack01', external_dhcp: null },
    },
  ],
  'reserved-ips read': reserved ? [{ id: 7, ip: '192.0.2.50', mac_address: '00:00:5e:00:53:01' }] : [],
  'ipranges read': [{ type: 'dynamic', start_ip: '192.0.2.100', end_ip: '192.0.2.199', subnet: { id: 1 } }],
  'subnet ip-addresses 1 with_username=false': [],
  'subnet unreserved-ip-ranges 1': [],
  'discoveries read': [],
});
beforeEach(() => {
  maasAnswers = maasOf();
});
const nodeTree = () => `${scratch}/nfs/nodes/node-w`;
const realSpawnSync = childProcess.spawnSync;

/** Answers the direct commands of a test by program; every other one runs. */
const directCommands = (answers) =>
  vi.spyOn(childProcess, 'spawnSync').mockImplementation((program, args = [], options) => {
    const answer = answers(program, args);
    if (!answer) return realSpawnSync(program, args, options);
    return { status: answer.code ?? 0, stdout: answer.stdout ?? '', stderr: '', error: undefined };
  });

/** The host of a build: the machine id of the node, the kernel of the release and the answers of its tools. */
const buildHost = (spec, routes = []) => {
  fs.outputFileSync(`${nodeTree()}/state-metadata/machine-id`, `${'8'.repeat(32)}\n`);
  fs.outputFileSync(`${nodeTree()}/rootfs/.staging-${RELEASE}/boot/underpost-kernel-version`, '5.14.0-1.el9.aarch64\n');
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
  return vi.spyOn(Underpost.baremetal, 'crossArchRunner').mockReturnValue();
};

describe('the NFS root', () => {
  it('builds a release in a staging tree as root, locks root, keeps no host key and publishes it last', () => {
    const spec = nfsSpec();
    const runner = buildHost(spec);
    const built = Underpost.baremetal.buildNfsRoot({ spec, releaseId: RELEASE, server: '192.0.2.10' });
    expect(built).toMatchObject({
      image: { digest: spec.rootfs.image.split('@')[1] },
      tree: { digest: '4'.repeat(64) },
      machineId: '8'.repeat(32),
    });
    expect(built.boot.kernelVersion).toBe('5.14.0-1.el9.aarch64');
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
      /mount --bind \/proc /,
      /umount -R '.*\/proc'$/,
      /^rm -rf -- '.*\/etc\/resolv\.conf'$/,
      /^install -D -m 0444 .* '.*\/etc\/machine-id'$/,
      /^sha256sum /,
      /^python3 -I -c /,
      /^mv -T -- '.*\/\.staging-rf-20261218T120000Z-abcdef' '.*\/rootfs\/rf-20261218T120000Z-abcdef'$/,
    ].map((pattern) => commands.findIndex((command) => pattern.test(command)));
    expect(
      order.every((index) => index >= 0),
      commands.join('\n'),
    ).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(commands.at(-1)).toMatch(/^mv -T /);
    expect(commands.filter((command) => command.includes('state-metadata'))).toEqual([]);
    const [{ root, architecture, steps }] = runner.mock.calls[0];
    expect(root).toBe(`${nodeTree()}/rootfs/.staging-${RELEASE}`);
    expect(architecture).toBe('arm64');
    expect(steps[0]).toBe('set -euo pipefail');
    const packages = /^dnf -y install --allowerasing (.+)$/.exec(
      steps.find((step) => step.startsWith('dnf -y install')),
    );
    expect(packages[1].split(' ')).toEqual(
      expect.arrayContaining([...ROCKY_BASELINE_PACKAGES, 'kernel', 'dracut-network', 'nfs-utils']),
    );
    expect(steps).toEqual(expect.arrayContaining(['passwd -l root', 'rm -f /etc/ssh/ssh_host_*']));
    expect([...harness.calls, ...steps].join('\n')).not.toMatch(/root:root|chpasswd|id_rsa|qemu-aarch64-static/);
  });

  it('refuses an image of another digest or architecture before it creates a container', () => {
    const spec = nfsSpec();
    buildHost(spec, [{ match: 'image inspect', stdout: JSON.stringify([{ Architecture: 'amd64', RepoDigests: [] }]) }]);
    expect(() => Underpost.baremetal.buildNfsRoot({ spec, releaseId: RELEASE, server: '192.0.2.10' })).toThrow(
      /the pulled image is not the arm64 image quay\.io\/rockylinux\/rockylinux@sha256:[0-9a-f]{64}/,
    );
    expect(harness.ran('podman create')).toBe(false);
  });

  it('removes the container and publishes nothing when the export fails', () => {
    const spec = nfsSpec();
    buildHost(spec, [{ match: 'podman export', code: 1, stderr: 'export failed' }]);
    expect(() => Underpost.baremetal.buildNfsRoot({ spec, releaseId: RELEASE, server: '192.0.2.10' })).toThrow();
    expect(harness.ran(`podman rm --ignore underpost-rootfs-${RELEASE}`)).toBe(true);
    expect(harness.ran('mount ')).toBe(false);
    expect(harness.ran('mv -T')).toBe(false);
  });

  it('never replaces a release, and changes nothing without an absolute NFS export root', () => {
    const spec = nfsSpec();
    buildHost(spec);
    fs.ensureDirSync(`${nodeTree()}/rootfs/${RELEASE}`);
    expect(() => Underpost.baremetal.buildNfsRoot({ spec, releaseId: RELEASE, server: '192.0.2.10' })).toThrow(
      `release ${RELEASE} of node-w exists`,
    );
    vi.stubEnv('NFS_EXPORT_PATH', '');
    expect(() => Underpost.baremetal.buildNfsRoot({ spec, releaseId: RELEASE, server: '192.0.2.10' })).toThrow(
      /NFS_EXPORT_PATH must name an absolute directory/,
    );
    expect(hostChanges()).toEqual([]);
  });

  it('copies the chroot command of the newest release with a manifest to the clipboard and runs nothing', async () => {
    const cwd = process.cwd();
    process.chdir(scratch);
    try {
      writeNodeDocument();
      for (const releaseId of ['rf-20261201T000000Z-aaaaaa', RELEASE, 'rf-20261230T000000Z-cccccc'])
        fs.ensureDirSync(`${nodeTree()}/rootfs/${releaseId}`);
      for (const releaseId of ['rf-20261201T000000Z-aaaaaa', RELEASE])
        fs.outputFileSync(`${nodeTree()}/rootfs/${releaseId}.json`, '{}');
      harness = shellHarness();
      await baremetal({ nfsSh: true });
      expect(pbcopy).toHaveBeenCalledWith(`sudo chroot ${nodeTree()}/rootfs/${RELEASE} /bin/bash`);
      expect(harness.ran('chroot')).toBe(false);
      expect(hostChanges()).toEqual([]);
    } finally {
      process.chdir(cwd);
    }
  });
});

describe('the publication of an NFS root', () => {
  const BOOT = { kernel: '1'.repeat(64), initrd: '2'.repeat(64), grub: '3'.repeat(64) };
  const LOADERS = '/var/snap/maas/common/maas/image-storage/bootloaders/uefi/arm64';
  const NFS_CONF = '/etc/nfs.conf.d/underpost-nfs-root.conf';

  /** A plan of the node, its signed manifest beside its release, and the host files the publication reads. */
  const publication = ({ exports = '', loaders = true, connected = false, firewall = false } = {}) => {
    const documents = nfsRootDocuments();
    const resolved = structuredClone(documents.resolved);
    resolved.config.rootfs.firmware = null;
    const spec = provisioningSpecOf({ ...documents, resolved });
    vi.spyOn(Underpost.baremetal, 'maasCliExec').mockImplementation((command) => maasAnswers[command]);
    const manifest = { nodeId: 'node-w', releaseId: RELEASE, boot: BOOT };
    fs.outputFileSync(`${nodeTree()}/rootfs/${RELEASE}.json`, canonicalJson(manifest));
    const directory = `${scratch}/plan`;
    fs.outputFileSync(`${directory}/plan.json`, '{}');
    const tftpNode = `${scratch}/tftp/underpost/node-w`;
    fs.outputFileSync(`${tftpNode}/macs`, '');
    const virtual = {
      '/etc/exports': exports,
      [`${LOADERS}/bootaa64.efi`]: loaders ? 'efi' : null,
      [`${LOADERS}/grubaa64.efi`]: loaders ? 'efi' : null,
      [NFS_CONF]: null,
    };
    const exists = fs.existsSync;
    const read = fs.readFileSync;
    const list = fs.readdirSync;
    vi.spyOn(fs, 'existsSync').mockImplementation((file) =>
      file === '/etc/exports.d' ? false : file in virtual ? virtual[file] !== null : exists(file),
    );
    vi.spyOn(fs, 'readFileSync').mockImplementation((file, ...rest) => {
      if (!(file in virtual)) return read(file, ...rest);
      if (virtual[file] === null) throw Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' });
      return virtual[file];
    });
    vi.spyOn(fs, 'readdirSync').mockImplementation((dir, ...rest) =>
      dir === '/etc/exports.d' ? [] : list(dir, ...rest),
    );
    directCommands((program, args) => {
      if (program === 'ss') return { stdout: connected ? 'ESTAB 0 0 192.0.2.10:2049 192.0.2.50:801\n' : '' };
      if (program === 'systemctl') return { code: firewall ? 0 : 3 };
      if (program === 'bash' && args.includes('key-line'))
        return { stdout: `restrict,from="192.0.2.20" ${AUTHORITY_KEY} underpost:commissioning\n` };
      return null;
    });
    const digests = Object.entries({ kernel: 'vmlinuz-efi', initrd: 'initrd.img', grub: 'grub.cfg' })
      .map(([name, file]) => `${BOOT[name]}  ${tftpNode}/${file}`)
      .join('\n');
    harness = shellHarness([{ match: /^sha256sum /, stdout: `${digests}\n` }]);
    const plan = {
      planId: 'cp-1',
      nodeId: 'node-w',
      spec,
      network: { address: '192.0.2.50' },
      controller: { address: '192.0.2.10' },
    };
    return () => Underpost.baremetal.publishNfsRoot({ directory, plan, digest: 'd'.repeat(64), manifest, token: 't' });
  };

  it.each([
    [{ connected: true }, /192\.0\.2\.50 holds an NFS root now: power off node-w/],
    [{ loaders: false }, /MAAS serves no bootaa64\.efi, grubaa64\.efi: sync the arm64 UEFI boot loaders/],
    [{ sharedExport: true }, /remove the shared exports of .*: \/etc\/exports: .*\*\(rw,no_root_squash\)/],
  ])('waits and changes nothing on a host with %j', ({ sharedExport, ...host }, waiting) => {
    const exports = sharedExport ? `${scratch}/nfs *(rw,no_root_squash)\n` : '';
    expect(publication({ ...host, exports })().waiting).toMatch(waiting);
    expect(hostChanges()).toEqual([]);
  });

  it('serves the release to the one management address of the node and activates its manifest last', () => {
    const { evidence } = publication()();
    const commands = hostChanges();
    const order = [
      /^install -D -m 0644 .* '.*\/etc\/underpost\/commissioning\/plan\.json'$/,
      /^install -D -m 0600 .* '.*\/etc\/underpost\/commissioning\/boot_token'$/,
      /^install -D -m 0600 .* '.*\/root\/\.ssh\/authorized_keys'$/,
      /^install -D -m 0644 -o root -g root '.*\/boot\/vmlinuz-efi' '.*\/tftp\/underpost\/node-w\/vmlinuz-efi'$/,
      /^sha256sum /,
      /^install -D -m 0644 .* '.*\/tftp\/grub\/grub\.cfg'$/,
      /^install -D -m 0644 .* '\/etc\/nfs\.conf\.d\/underpost-nfs-root\.conf'$/,
      /^systemctl enable --now rpcbind nfs-server$/,
      /^systemctl restart nfs-server$/,
      /^install -D -m 0644 .* '\/etc\/exports\.d\/underpost-node-w\.exports'$/,
      /^exportfs -ra$/,
      /^install -D -m 0644 -o root -g root '.*\/rf-20261218T120000Z-abcdef\.json' '.*\/node-w\/manifest\.json'$/,
    ].map((pattern) => commands.findIndex((command) => pattern.test(command)));
    expect(
      order.every((index) => index >= 0),
      commands.join('\n'),
    ).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(commands.at(-1)).toMatch(/manifest\.json\.sig'$/);
    expect(harness.ran('firewall-cmd')).toBe(false);
    expect(evidence).toMatchObject({ releaseId: RELEASE, boot: BOOT, firewall: 'firewalld is not active' });
    expect(evidence.export).toMatch(/^\S+\/rootfs\/rf-20261218T120000Z-abcdef 192\.0\.2\.50\(/);
  });

  it('opens the NFS ports to the address of the node only, when firewalld is active', () => {
    publication({ firewall: true })();
    const rules = hostChanges().filter((command) => command.startsWith('firewall-cmd'));
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) expect(rule).toMatch(/source address="192\.0\.2\.50\/32"/);
    expect(rules.some((rule) => rule.startsWith('firewall-cmd --permanent --query-rich-rule='))).toBe(true);
  });

  it.each([
    [{ reserved: false }, /gets no export of 192\.0\.2\.50: MAAS holds no reservation .* run --maas-reconcile first/],
    [{ dhcp: false }, /gets no export of 192\.0\.2\.50: MAAS DHCP is off/],
  ])('refuses a publication when MAAS has %j, and changes nothing', (state, refusal) => {
    const publish = publication();
    maasAnswers = maasOf(state);
    expect(publish).toThrow(refusal);
    expect(hostChanges()).toEqual([]);
  });

  it('refuses a manifest beside the release that is not the signed one of the plan', () => {
    const publish = publication();
    fs.outputFileSync(`${nodeTree()}/rootfs/${RELEASE}.json`, '{"releaseId":"other"}');
    expect(publish).toThrow(/is not the signed manifest of the plan/);
    expect(hostChanges()).toEqual([]);
  });
});

describe('the two Rocky workflow profiles', () => {
  it('keeps one generic iso-ram profile and one chroot-container NFS root profile, with no legacy field', () => {
    const profiles = readWorkflowProfiles();
    expect(Object.keys(profiles).sort()).toEqual(['rocky9-amd64-iso-ram', 'rocky9-arm64-chroot-nfs']);
    expect(profiles['rocky9-amd64-iso-ram']).toMatchObject({ type: 'iso-ram', architecture: 'amd64' });
    expect(profiles['rocky9-arm64-chroot-nfs']).toMatchObject({ type: 'chroot-container', architecture: 'arm64' });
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
