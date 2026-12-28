// The releases of a network-root node on their three hosts: the authority sends a signed release, the NFS target
// checks and exports it, and the boot service boots it. A stopped or refused step leaves the active release of the
// node. Boundaries: ssh-keygen signs and verifies, tar carries a tree, python3 digests it, unzip opens a firmware
// archive. The mounts, the NFS service, firewalld, MAAS and the SSH connection are stubs.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { runCommandSync } from '../../../../packages/underpost-runtime/src/process.js';
import {
  commission,
  commissioningStatusOf,
  nfsRootPreflight,
  prepareEeprom,
  restoreRootfs,
  runRemoteRootfs,
  settleRootfs,
} from '../../../../packages/underpost-cli/src/cli/commissioning.js';
import { EXECUTOR_ACTIONS } from '../../../../packages/underpost-cli/src/server/auth/executor-actions.js';
import { createCommissioningPlan } from '../../../../packages/underpost-cli/src/server/provisioning/commissioning-authority.js';
import { commissionSession } from '../../../../packages/underpost-cli/src/server/provisioning/commissioning-controller.js';
import { fileDigest } from '../../../../packages/underpost-cli/src/server/provisioning/commissioning-medium.js';
import {
  PLAN_FILES,
  commissioningPathsOf,
  commissioningRoot,
  readCommissioningPlan,
} from '../../../../packages/underpost-cli/src/server/provisioning/commissioning-plan.js';
import { readCommissioningRecord } from '../../../../packages/underpost-cli/src/server/provisioning/commissioning-record.js';
import { provisioningSpecOf } from '../../../../packages/underpost-cli/src/server/provisioning/node-provisioning-spec.js';
import {
  bootDigestsOf,
  bootSession,
  followBootRequests,
} from '../../../../packages/underpost-cli/src/server/provisioning/nfs-root-boot.js';
import {
  awaitMount,
  nfsRootSession,
  setupNfsServer,
  targetStatus,
} from '../../../../packages/underpost-cli/src/server/provisioning/nfs-root-storage.js';
import {
  BOOT_ARTIFACTS,
  NFS_SERVER_DROP_IN,
  TREE_DIGEST_SCRIPT,
  nfsRootCmdlineOf,
  nfsRootPathsOf,
  nodeGrubConfigOf,
  rootfsBuildPathsOf,
  rootfsManifestOf,
} from '../../../../packages/underpost-cli/src/server/provisioning/nfs-root.js';
import { canonicalJson } from '../../../../packages/underpost-cli/src/server/runtime/canonical-json.js';
import { acquireHostLock, hostLockName } from '../../../../packages/underpost-cli/src/server/runtime/host-lock.js';
import {
  DEPLOYMENT,
  NETWORK,
  NFS_ROOT_PROFILE,
  NFS_ROOT_PROVISIONING,
  NFS_TARGET_POLICY,
  PROFILES,
  nfsRootBuildOf,
  nfsRootDocuments,
  policyOf,
  storagesOf,
} from '../../support/provisioning-fixtures.js';

const NODE = 'node-w';
const MAC = '00:00:5e:00:53:01';
const ADDRESS = '192.0.2.50';
const [FIRST, SECOND, THIRD, FOURTH] = ['1', '2', '3', '4'].map((day) => `rf-2026121${day}T120000Z-abcdef`);
const SESSION = [
  'planned',
  'rootfs-built',
  'rootfs-verified',
  'nfs-exported',
  'tftp-published',
  'eeprom-config-prepared',
  'maas-discovered',
  'management-address-observed',
  'nfs-root-mounted',
];

const NODES = [
  { nodeName: 'node-p', host: '192.0.2.10', capabilities: ['baremetal-provisioning'] },
  { nodeName: 'node-n', host: '192.0.2.30', capabilities: ['nfs-root-storage'] },
];
const nodes = () => NODES;

let scratch;
let authority;
let world;

const path = (...parts) => nodePath.join(scratch, ...parts);
const read = (file) => fs.readFileSync(file, 'utf8');
const write = (file, text, mode = 0o644) => {
  fs.mkdirSync(nodePath.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode });
};
const python = (script, ...args) =>
  childProcess.execFileSync('python3', ['-I', '-c', script, ...args], { encoding: 'utf8' });

/** The files of a directory tree, by relative path. */
const filesOf = (root) =>
  fs.existsSync(root)
    ? fs
        .readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => nodePath.join(entry.parentPath, entry.name))
    : [];

/** The NFS target: persistent storage under the scratch directory, and the answers of its services. */
const targetHost = () => {
  const host = {
    mount: '/dev/sdb1',
    unit: '/run/systemd/generator/srv-nfs\\x2droot.mount',
    held: path('mnt'),
    freeBytes: 100 * 1024 ** 3,
    addresses: ['192.0.2.30'],
    inactive: [],
    firewalld: false,
    connections: [],
    commands: [],
    fails: () => false,
    exports: path('etc/exports'),
    exportsDirectory: path('etc/exports.d'),
    dropIn: path('etc/nfs.conf.d/underpost-nfs-root.conf'),
    rmtab: path('rmtab'),
    statfs: () => ({ bavail: host.freeBytes / 4096, bsize: 4096, ffree: 1e6 }),
    realpath: (file) => {
      if (file === NFS_TARGET_POLICY.device) return '/dev/sdb1';
      if (file.startsWith('/dev/')) return file;
      return fs.realpathSync(file);
    },
  };
  const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
  const no = { code: 1, stdout: '', stderr: 'the fixture refuses' };
  const answers = {
    findmnt: (args) => (args.includes('--target') ? ok(host.held) : host.mount ? ok(host.mount) : no),
    systemctl: ([verb, ...args]) => {
      if (verb === 'show') return ok(host.unit);
      if (verb !== 'is-active') return ok();
      if (args.at(-1) === 'firewalld') return host.firewalld ? ok() : no;
      return host.inactive.includes(args.at(-1)) ? no : ok();
    },
    ip: () => ok(JSON.stringify([{ addr_info: host.addresses.map((local) => ({ local })) }])),
    ss: () => ok(host.connections.map((peer) => `0 0 192.0.2.30:2049 ${peer}`).join('\n')),
    exportfs: ([flag]) => {
      const lines = filesOf(host.exportsDirectory).map(read).join('');
      if (flag === '-s') return ok(lines.replaceAll(' ', '  '));
      const absent = lines.match(/^\S+/gm).find((directory) => !fs.existsSync(directory));
      const stderr = `exportfs: Failed to stat ${absent}: No such file or directory`;
      return absent ? { code: 1, stdout: '', stderr } : ok();
    },
    'firewall-cmd': (args) => (args.at(-1).startsWith('--query') ? no : ok()),
    // The runtime image of a node keeps its size and takes no block of this host.
    fallocate: ([, bytes, file]) => {
      fs.closeSync(fs.openSync(file, 'w'));
      fs.truncateSync(file, Number(bytes));
      return ok();
    },
    'mkfs.xfs': () => ok(),
  };
  host.run = (command, args, options) => {
    host.commands.push([command, ...args].join(' '));
    if (host.fails(command, args)) return no;
    return answers[command]?.(args) ?? runCommandSync(command, args, options);
  };
  return host;
};

/** The boot service: the TFTP root and the arm64 boot loaders of a MAAS rack controller. */
const bootHost = () => {
  const host = {
    tftpRoot: path('tftp'),
    loaders: path('loaders'),
    dhcp: { config: path('etc/underpost/boot-dhcp.conf'), unit: path('etc/systemd/boot-dhcp.service') },
    firewalld: false,
    dnsmasq: true,
    commands: [],
    addresses: ['192.0.2.10'],
    tftp: 'UNCONN 0 0 0.0.0.0:69 0.0.0.0:*',
  };
  host.run = (command, args, options) => {
    if (command === 'ss') return { code: 0, stdout: host.tftp, stderr: '' };
    if (command === 'ip') {
      const links = [
        {
          ifname: 'lan0',
          addr_info: host.addresses.map((local) => ({ local, ...(host.lease ? { dynamic: true } : {}) })),
        },
      ];
      return { code: 0, stdout: JSON.stringify(links), stderr: '' };
    }
    if (command === 'dnsmasq') return { code: host.dnsmasq ? 0 : 127, stdout: '', stderr: '' };
    if (!['systemctl', 'firewall-cmd'].includes(command)) return runCommandSync(command, args, options);
    host.commands.push([command, ...args].join(' '));
    const refused =
      command === 'systemctl' ? args[0] === 'is-active' && !host.firewalld : args.at(-1).startsWith('--query');
    return { code: refused ? 1 : 0, stdout: '', stderr: '' };
  };
  fs.mkdirSync(host.tftpRoot);
  for (const file of ['bootaa64.efi', 'grubaa64.efi']) write(nodePath.join(host.loaders, 'arm64', file), 'efi');
  return host;
};

const roots = {
  authority: () => path('authority-state'),
  'node-n': () => path('target-state'),
  'node-p': () => path('boot-state'),
};
const exportRoot = () => path('mnt/exports');
const pathsOf = (releaseId) => nfsRootPathsOf({ exportRoot: exportRoot(), nodeId: NODE, releaseId });
const releasesOf = () => JSON.parse(read(pathsOf().index));
const stateOf = (file) => nodePath.join(pathsOf().state, file);
const ownerOf = () => JSON.parse(read(pathsOf().owner));
const dispatcher = () => read(path('tftp/grub/grub.cfg'));
const exported = () =>
  read(path('etc/exports.d/underpost-node-w.exports'))
    .trim()
    .split('\n')
    .map((line) => nodePath.basename(line.split(' ')[0]))
    .filter((name) => name !== 'state');

/** Starts the node: it takes the GRUB entry of its MAC, then mounts the NFS root of the entry. */
const startNode = () => {
  const entry = new RegExp(`"${MAC}" \\]; then configfile (\\S+);`).exec(dispatcher())[1];
  const directory = path('tftp', nodePath.dirname(entry));
  for (const file of ['vmlinuz-efi', 'initrd.img', '../RPI_EFI.fd'])
    expect(fs.existsSync(nodePath.join(directory, file)), file).toBe(true);
  const [, server, root] = /nfsroot=([0-9.]+):([^,]+),/.exec(read(path('tftp', entry)));
  expect(server).toBe('192.0.2.30');
  expect(read(path('etc/exports.d/underpost-node-w.exports'))).toContain(`${root} ${ADDRESS}(rw,`);
  expect(fs.existsSync(nodePath.join(root, 'etc/os-release'))).toBe(true);
  world.target.connections = [`${ADDRESS}:801`];
  write(world.target.rmtab, `${ADDRESS}:${root}:0x00000001\n`);
  // The first boot makes the identity of the node in its state; each later boot finds it there.
  for (const [file, text] of [
    ['etc/ssh/ssh_host_ed25519_key.pub', 'ssh-ed25519 AAAAhost node-w'],
    ['etc/wireguard/wg0.pub', 'wireguard-key-of-node-w'],
  ])
    if (!fs.existsSync(stateOf(file))) write(stateOf(file), `${text} ${world.boots}\n`);
  world.boots += 1;
  return nodePath.basename(root);
};
/** Stops the node: mountd keeps its rmtab line, and its connection goes. */
const stopNode = () => (world.target.connections = []);

/** The network of a LAN whose router is the DHCP server. */
const externalNetwork = () => {
  const { dynamicRange, ...network } = DEPLOYMENT.network;
  return { ...network, dhcpAuthority: 'external' };
};

/**
 * The spec of the fixture node with its storage under the scratch directory. `external`: the DHCP server of the LAN is no
 * MAAS, and the EEPROM of the node holds its address.
 */
const specOf = ({ external = false } = {}) => {
  const mountPoint = path('mnt');
  const storages = storagesOf({ ...NFS_TARGET_POLICY, exportRoot: exportRoot(), mountPoint });
  const documents = nfsRootDocuments({
    deployment: {
      ...DEPLOYMENT,
      ...(external ? { network: externalNetwork() } : {}),
      nfsTargets: { 'node-n': storages },
    },
    provisioning: {
      ...NFS_ROOT_PROVISIONING,
      ...(external ? { boot: { ...NFS_ROOT_PROVISIONING.boot, networkMode: 'static' } } : {}),
      rootfs: { storage: { ...NFS_ROOT_PROVISIONING.rootfs.storage, mountPoint } },
    },
  });
  return provisioningSpecOf({
    ...documents,
    policy: policyOf({ nodeId: NODE, authorityKey: authority.publicKey }),
  });
};

/**
 * Pins a firmware version in the profile of the boot service: its archive is in the cache, and only `RPI_EFI.fd` differs
 * between two versions.
 */
const pinFirmware = (version) => {
  const profile = PROFILES[NFS_ROOT_PROFILE];
  const archive = path('firmware.zip');
  python(
    'import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], "w") as z:\n' +
      '  [z.writestr(n, sys.argv[2] if n == "RPI_EFI.fd" else n) for n in sys.argv[3:]]',
    archive,
    version,
    ...profile.boot.files,
  );
  const sha256 = fileDigest(archive);
  const cache = nodePath.join(roots['node-p'](), 'firmware');
  fs.mkdirSync(cache, { recursive: true });
  fs.renameSync(archive, nodePath.join(cache, `${sha256}.zip`));
  const firmware = { url: `https://example.org/${version}.zip`, sha256 };
  world.boot.profiles = () => ({ [NFS_ROOT_PROFILE]: { ...profile, boot: { ...profile.boot, firmware } } });
  return firmware;
};

/** A signed plan of a release that the authority built; `change` edits the manifest before the signature. */
const planOf = (releaseId, { change = (manifest) => manifest, rebuild = true, spec = specOf() } = {}) => {
  const { tree, archive, boot } = rootfsBuildPathsOf({ root: roots.authority(), nodeId: NODE, releaseId });
  if (rebuild) {
    write(nodePath.join(tree, 'etc/os-release'), `ID=rocky\nRELEASE=${releaseId}\n`);
    write(nodePath.join(tree, 'usr/bin/tool'), '#!/bin/sh\n', 0o755);
    fs.symlinkSync('tool', nodePath.join(tree, 'usr/bin/link'));
    fs.mkdirSync(nodePath.join(tree, 'root'), { mode: 0o700 });
    write(nodePath.join(tree, 'boot', BOOT_ARTIFACTS.kernel), `kernel ${releaseId}`);
    write(nodePath.join(tree, 'boot', BOOT_ARTIFACTS.initrd), `initrd ${releaseId}`);
    const { address, exportRoot: root } = spec.rootfs.storage;
    const { release } = nfsRootPathsOf({ exportRoot: root, nodeId: NODE, releaseId });
    const cmdline = nfsRootCmdlineOf({
      server: address,
      exportPath: release,
      interfaceName: 'eth0',
      hostname: NODE,
      network: spec.network,
    });
    const server = spec.boot.service.address;
    const grub = nodeGrubConfigOf({ server, nodeId: NODE, releaseId, menuentry: 'Rocky', cmdline });
    write(nodePath.join(tree, 'boot', BOOT_ARTIFACTS.grub), grub);
    childProcess.execFileSync('tar', ['-c', '-z', '--numeric-owner', '--sort=name', '-f', archive, '-C', tree, '.']);
    for (const file of Object.values(BOOT_ARTIFACTS))
      write(nodePath.join(boot, file), read(nodePath.join(tree, 'boot', file)));
  }
  const sizes = Object.fromEntries(
    Object.entries(BOOT_ARTIFACTS).map(([name, file]) => [name, fs.statSync(nodePath.join(boot, file)).size]),
  );
  const manifest = rootfsManifestOf(
    nfsRootBuildOf(spec, {
      releaseId,
      boot: { ...bootDigestsOf(boot), sizes, kernelVersion: '5.14.0-1.el9.aarch64' },
      tree: JSON.parse(python(TREE_DIGEST_SCRIPT, tree)),
      ...(fs.existsSync(archive) ? { archive: { sha256: fileDigest(archive), size: fs.statSync(archive).size } } : {}),
    }),
  );
  const made = createCommissioningPlan({
    spec,
    artifacts: { rootfs: canonicalJson(change(manifest)) },
    controller: { nodeId: 'node-p' },
    network: NETWORK,
    authority: '192.0.2.20',
    signingKey: authority.key,
    root: roots.authority(),
  });
  const { token } = commissioningPathsOf({ root: roots.authority(), nodeId: NODE, planId: made.planId });
  const { plan } = readCommissioningPlan({ directory: made.directory, authorityKey: authority.publicKey });
  return { ...made, plan, spec, releaseId, archive, token: read(token).trim() };
};

const recordOf = ({ directory, plan, digest }) =>
  readCommissioningRecord(nodePath.join(directory, PLAN_FILES.record), { ...plan, digest });
const passed = (record) => record.entries.filter(({ result }) => result === 'passed').map(({ stage }) => stage);

/** The executor of each host, behind the argument contract of its action. */
const request = async ({ node, action = 'commission', stage, nodeId = '', planId = '', body = '', ...options }) => {
  const { stream, signal, quiet, ...rest } = options;
  const args = { stage, nodeId, planId, ...rest };
  delete args.scratch;
  expect(EXECUTOR_ACTIONS[action].args(args), stage).toEqual([]);
  world.requests.push(`${stage}@${node.nodeName}`);
  if (world.down === node.nodeName) throw new Error(`${node.nodeName} does not answer`);
  if (stage === 'boot-requests') return world.follow({ args, stream, signal });
  const files = [body].flat().filter(Boolean);
  const bytes = Buffer.concat(files.map((file) => fs.readFileSync(file)));
  const params = {
    args,
    body: [world.transit(stage, bytes)],
    authorityKey: authority.publicKey,
    root: roots[node.nodeName](),
    self: node.nodeName,
  };
  if (stage === 'network') return { problems: world.reserved ? [] : ['MAAS holds no reservation of 192.0.2.50'] };
  if (stage === 'discover') return { macAddress: MAC, address: ADDRESS, source: 'maas' };
  if (stage === 'mounted') {
    if (!world.powered) return { waiting: 'start node-w' };
    startNode();
  }
  if (action === 'nfs-root') return nfsRootSession({ ...params, host: world.target });
  return stage.startsWith('boot-') ? bootSession({ ...params, host: world.boot }) : commissionSession(params);
};

const session = (made) =>
  runRemoteRootfs({
    directory: made.directory,
    plan: made.plan,
    digest: made.digest,
    eeprom: (params) => prepareEeprom({ ...params, directory: path('artifacts') }),
    token: made.token,
    authorityKey: authority.publicKey,
    root: roots.authority(),
    scratch: fs.mkdtempSync(path('session-')),
    nodes,
    request,
  });
const statusOf = ({ directory }) =>
  commissioningStatusOf({ directory, authorityKey: authority.publicKey, nodes, request });
const settle = ({ plan }) => settleRootfs({ plan, scratch, nodes, request });
const restore = (releaseId) => restoreRootfs({ nodeId: NODE, config: specOf(), releaseId, scratch, nodes, request });
/** Brings a release from its build to its `ready` outcome. */
const release = async (releaseId) => {
  stopNode();
  const made = planOf(releaseId);
  expect(passed(await session(made))).toEqual(SESSION);
  await settle(made);
  return made;
};

beforeEach(() => {
  scratch = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-nfs-root-')));
  const key = path('authority');
  childProcess.execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'fixture', '-f', key]);
  authority = { key, publicKey: read(`${key}.pub`).trim().split(' ').slice(0, 2).join(' ') };
  fs.mkdirSync(path('mnt'));
  world = {
    requests: [],
    boots: 0,
    powered: true,
    reserved: true,
    down: '',
    transit: (stage, bytes) => bytes,
    follow: ({ signal }) =>
      new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
    target: targetHost(),
    boot: bootHost(),
  };
  pinFirmware('v1');
  setupNfsServer({ host: world.target });
  world.target.commands.length = 0;
});
afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }));

describe('the session of a network-root node', () => {
  it('stores, exports and boots a signed release, and records the host of each stage', async () => {
    const made = planOf(FIRST);
    const record = await session(made);
    expect(passed(record)).toEqual(SESSION);
    const evidence = (stage) => record.entries.find((entry) => entry.stage === stage).evidence;
    const release = pathsOf(FIRST).release;
    expect(evidence('rootfs-verified')).toMatchObject({ target: 'node-n', releaseId: FIRST, path: release });
    expect(evidence('nfs-exported')).toMatchObject({
      target: 'node-n',
      client: ADDRESS,
      exports: [release, pathsOf().state],
    });
    expect(evidence('nfs-exported').state).toMatchObject({ phase: 'new', created: true });
    expect(evidence('eeprom-config-prepared')).toMatchObject({
      board: 'rpi4-model-b',
      tftp: { address: '192.0.2.10', prefix: 'underpost/node-w/' },
      plan: { planId: made.planId, digest: made.digest },
    });
    expect(read(path('artifacts/node-w/eeprom-bootstrap/eeprom-boot.conf'))).toContain('TFTP_IP=192.0.2.10\n');
    expect(evidence('tftp-published')).toMatchObject({ service: 'node-p', server: '192.0.2.10', releaseId: FIRST });
    expect(evidence('nfs-root-mounted')).toMatchObject({ target: 'node-n', server: '192.0.2.30', path: release });
    expect(world.requests).toEqual([
      'plan@node-n',
      'receive@node-n',
      'network@node-p',
      'export@node-n',
      'receive@node-p',
      'boot-publish@node-p',
      'boot-requests@node-p',
      'discover@node-p',
      'boot-activate@node-p',
      'boot-requests@node-p',
      'mounted@node-n',
    ]);
    expect(read(path('etc/exports.d/underpost-node-w.exports'))).toBe(
      [release, pathsOf().state]
        .map((directory) => `${directory} ${ADDRESS}(rw,sync,no_root_squash,no_subtree_check)\n`)
        .join(''),
    );
    expect(releasesOf()).toMatchObject({ pending: FIRST, active: '', previous: '' });
    const token = nodePath.join(release, 'etc/underpost/commissioning/boot_token');
    expect(read(token).trim()).toBe(made.token);
    expect(fs.statSync(token).mode & 0o777).toBe(0o600);
    expect(read(nodePath.join(release, 'root/.ssh/authorized_keys'))).toMatch(/^restrict,from="192\.0\.2\.20",/);
    expect(fs.existsSync(made.archive)).toBe(false);
    expect(fs.readdirSync(path('authority-state', 'leases'))).toEqual([]);

    world.requests.length = 0;
    expect(await session(made)).toEqual(record);
    expect(world.requests).toEqual([]);
  });

  it('shows the boot requests of the node while it waits, and goes on when the boot service shows none', async () => {
    const shown = [];
    const print = (text) => shown.push(`${text}`);
    const spies = ['stdout', 'stderr'].map((name) => vi.spyOn(process[name], 'write').mockImplementation(print));
    const followed = [];
    const { follow } = world;
    world.follow = ({ args, stream, signal }) => {
      followed.push({ args, signal });
      if (followed.length > 1) throw new Error('stage is not known');
      stream('stdout', '[boot] grubaa64.efi requested by 192.0.2.50\n');
      return follow({ signal });
    };
    const record = await session(planOf(FIRST)).finally(() => spies.forEach((spy) => spy.mockRestore()));
    expect(passed(record)).toEqual(SESSION);
    expect(followed.map(({ args }) => [args.macAddresses, args.address])).toEqual([
      [[MAC], ADDRESS],
      [[MAC], ADDRESS],
    ]);
    expect(followed.every(({ signal }) => signal.aborted)).toBe(true);
    expect(shown.filter((text) => text.startsWith('[boot]'))).toEqual([
      '[boot] grubaa64.efi requested by 192.0.2.50\n',
      '[boot] node-p shows no requests: stage is not known\n',
    ]);
  });

  it('follows the TFTP and DHCP requests of one node in the journal, each one once, until its signal', async () => {
    const log = (message) => JSON.stringify({ level: 'info', message, name: 'tftp' });
    const journal = [
      log('underpost/node-w/config.txt requested by 192.0.2.50'),
      log('underpost/node-w/config.txt requested by 192.0.2.50'),
      `3469589582 DHCPOFFER(eno1) 192.0.2.50 ${MAC}`,
    ];
    write(path('journal'), `${journal.join('\n')}\n`);
    const follow = `printf '%s\\n' "$@" > '${path('arguments')}'; cat '${path('journal')}'; exec sleep 60`;
    write(path('bin/journalctl'), `#!/bin/bash\n${follow}\n`, 0o755);
    vi.stubEnv('PATH', `${path('bin')}:${process.env.PATH}`);
    try {
      const stop = new AbortController();
      const lines = [];
      const show = (name, text) => {
        lines.push(text);
        if (lines.length === 2) stop.abort();
      };
      const node = { address: ADDRESS, macAddresses: [MAC], write: show };
      expect(await followBootRequests({ ...node, signal: stop.signal })).toEqual({});
      expect(lines).toEqual([
        '[boot] underpost/node-w/config.txt requested by 192.0.2.50\n',
        `[boot] DHCPOFFER(eno1) 192.0.2.50 ${MAC}\n`,
      ]);
      const args = read(path('arguments')).trim().split('\n');
      expect(args.slice(0, 3)).toEqual(['--follow', '--lines=0', '--output=cat']);
      const grep = new RegExp(args.at(-1).replace(/^--grep=/, ''));
      expect(grep.test('config.txt requested by 192.0.2.50", "name"')).toBe(true);
      for (const other of ['config.txt requested by 192.0.2.5"', 'config.txt requested by 192.0.2.501"'])
        expect(grep.test(other)).toBe(false);
      write(path('bin/journalctl'), '#!/bin/bash\necho no journal >&2\nexit 4\n', 0o755);
      await expect(followBootRequests({ ...node, signal: new AbortController().signal })).rejects.toThrow(/no journal/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('answers the DHCP of the UEFI of its node only, and restarts the service for a change only', async () => {
    const { boot } = world;
    boot.firewalld = true;
    const record = await session(planOf(FIRST, { spec: specOf({ external: true }) }));
    const { evidence } = record.entries.find(({ stage }) => stage === 'tftp-published');
    expect(evidence.dhcp).toEqual({ service: 'underpost-boot-dhcp.service', nodes: [NODE], changed: true });
    const config = read(boot.dhcp.config).split('\n');
    expect(config).toEqual(
      expect.arrayContaining([
        'interface=lan0',
        'dhcp-ignore=tag:!known',
        `dhcp-host=${MAC},set:${NODE},${ADDRESS}`,
        `dhcp-boot=tag:${NODE},bootaa64.efi,,192.0.2.10`,
      ]),
    );
    expect(read(boot.dhcp.unit)).toContain(`ExecStart=/usr/sbin/dnsmasq --conf-file=${boot.dhcp.config}\n`);
    const did = (text) => boot.commands.filter((command) => command.includes(text));
    expect(did('source address="0.0.0.0/32" port port="67"').some((command) => command.includes('--add'))).toBe(true);
    expect(did('restart')).toHaveLength(1);
    expect(did('systemctl start')).toHaveLength(1);
  });

  it('makes the DHCP answer again when a stopped session continues at the mount', async () => {
    const made = planOf(FIRST, { spec: specOf({ external: true }) });
    world.powered = false;
    expect(passed(await session(made)).at(-1)).toBe('management-address-observed');
    fs.rmSync(world.boot.dhcp.config);
    world.requests.length = 0;
    world.powered = true;
    expect(passed(await session(made))).toEqual(SESSION);
    expect(world.requests).toEqual(['boot-activate@node-p', 'boot-requests@node-p', 'mounted@node-n']);
    expect(read(world.boot.dhcp.config)).toContain(`dhcp-host=${MAC},`);
  });

  it('brings a signed release to the firmware that the profile pins now, when its session continues', async () => {
    const made = planOf(FIRST);
    world.powered = false;
    await session(made);
    expect(read(path('tftp/underpost/node-w/RPI_EFI.fd'))).toBe('v1');
    pinFirmware('v2');
    world.powered = true;
    expect(passed(await session(made))).toEqual(SESSION);
    expect(read(path('tftp/underpost/node-w/RPI_EFI.fd'))).toBe('v2');
  });

  it('stops before it activates a release when its package does not know the profile of the node', async () => {
    world.boot.profiles = () => ({});
    await expect(session(planOf(FIRST))).rejects.toThrow(/has no network-root profile rocky9-arm64-\S+: update it/);
    expect(fs.existsSync(path('tftp/grub/grub.cfg'))).toBe(false);
  });

  it('stops before it activates a release when the host cannot answer DHCP', async () => {
    world.boot.dnsmasq = false;
    await expect(session(planOf(FIRST, { spec: specOf({ external: true }) }))).rejects.toThrow(
      'this host has no dnsmasq',
    );
    expect(fs.existsSync(path('tftp/grub/grub.cfg'))).toBe(false);
  });

  it('boots the node again with the authority gone, and leaves no private key and no token record on a host', async () => {
    const made = planOf(FIRST);
    const record = await session(made);
    await settle(made);
    expect(JSON.stringify(record)).not.toContain(made.token);
    const secrets = [
      read(authority.key),
      read(commissioningPathsOf({ root: roots.authority(), nodeId: NODE, planId: made.planId }).key),
    ];
    fs.rmSync(roots.authority(), { recursive: true });
    fs.rmSync(authority.key);
    stopNode();
    expect(startNode()).toBe(FIRST);
    const files = ['target-state', 'boot-state', 'tftp', 'mnt'].flatMap((name) => filesOf(path(name)));
    for (const file of files.filter((name) => name !== stateOf('runtime.img')))
      for (const secret of secrets) expect(fs.readFileSync(file).includes(secret), file).toBe(false);
  });

  it('fails a transfer that stops, keeps no part of it, and takes the release in the next run', async () => {
    const made = planOf(FIRST);
    world.transit = (stage, bytes) => (stage === 'receive' ? bytes.subarray(0, bytes.length / 2) : bytes);
    await expect(session(made)).rejects.toThrow(/rootfs-verified: .*the archive of rf-\S+ is \d+ bytes, not \d+/);
    const status = await statusOf(made);
    expect(status).toMatchObject({ state: 'failed', next: 'rootfs-verified', owner: 'nfs-target' });
    expect(status).toMatchObject({ request: 'nfs-root receive', retrySafe: true });
    expect(status.command).toBe('node bin baremetal node-w --commission');
    expect(fs.readdirSync(pathsOf().releases)).toEqual([]);
    expect(fs.existsSync(made.archive)).toBe(true);
    world.transit = (stage, bytes) => bytes;
    expect(passed(await session(made))).toEqual(SESSION);
  });

  it('refuses another archive, a tree that is not the one of the manifest, and boot files of another release', async () => {
    const tampered = planOf(FIRST);
    world.transit = (stage, bytes) =>
      stage === 'receive' ? Buffer.concat([Buffer.from('x'), bytes.subarray(1)]) : bytes;
    await expect(session(tampered)).rejects.toThrow(/the archive of rf-\S+ has sha256/);
    world.transit = (stage, bytes) => bytes;

    const tree = { digest: '0'.repeat(64), entries: 1, bytes: 1 };
    const forged = planOf(SECOND, { change: (manifest) => ({ ...manifest, tree }) });
    await expect(session(forged)).rejects.toThrow(/build a new release/);
    expect(fs.readdirSync(pathsOf().releases)).toEqual([]);
    expect(fs.existsSync(path('etc/exports.d'))).toBe(false);

    const made = planOf(THIRD);
    world.transit = (stage, bytes) => (stage === 'boot-publish' ? Buffer.alloc(bytes.length) : bytes);
    await expect(session(made)).rejects.toThrow(/tftp-published: vmlinuz-efi of rf-\S+ has sha256|tftp-published: /);
    expect(fs.existsSync(path('tftp/grub/grub.cfg'))).toBe(false);
    expect(recordOf(made).state).toBe('failed');
  });

  it.each([
    ['node-n', 'rootfs-verified', 'nfs-target', []],
    ['node-p', 'nfs-exported', 'nfs-target', ['plan@node-n', 'receive@node-n']],
  ])('fails while %s does not answer, and continues from %s', async (down, stage, owner, sent) => {
    const made = planOf(FIRST);
    world.down = down;
    await expect(session(made)).rejects.toThrow(new RegExp(`${stage}: ${down} does not answer`));
    const { state, next, owner: held } = await statusOf(made);
    expect({ state, next, held }).toEqual({ state: 'failed', next: stage, held: owner });
    world.down = '';
    world.requests.length = 0;
    expect(passed(await session(made))).toEqual(SESSION);
    for (const done of sent) expect(world.requests).not.toContain(done);
  });

  it('fails while the boot service is gone after the export, and serves the last release until it is back', async () => {
    await release(FIRST);
    stopNode();
    const made = planOf(SECOND);
    world.transit = (stage, bytes) => {
      if (stage === 'boot-publish') throw new Error('the boot service stopped');
      return bytes;
    };
    await expect(session(made)).rejects.toThrow(/tftp-published: the boot service stopped/);
    expect(startNode()).toBe(FIRST);
    expect(exported()).toEqual([FIRST, SECOND]);
    stopNode();
    world.transit = (stage, bytes) => bytes;
    expect(passed(await session(made))).toEqual(SESSION);
    expect(startNode()).toBe(SECOND);
  });

  it('waits with no reservation and with no mount, then continues the same plan', async () => {
    const made = planOf(FIRST);
    world.reserved = false;
    const unreserved = await session(made);
    expect(unreserved).toMatchObject({ state: 'blocked' });
    expect(unreserved.entries.at(-1)).toMatchObject({
      stage: 'nfs-exported',
      reason: expect.stringMatching(/no reservation/),
    });
    expect(fs.existsSync(path('etc/exports.d'))).toBe(false);
    world.reserved = true;
    world.powered = false;
    expect((await session(made)).entries.at(-1)).toMatchObject({ stage: 'nfs-root-mounted', reason: 'start node-w' });
    world.powered = true;
    world.requests.length = 0;
    expect(passed(await session(made))).toEqual(SESSION);
    expect(world.requests).toEqual(['boot-activate@node-p', 'boot-requests@node-p', 'mounted@node-n']);
  });

  it('shows the hosts, the evidence and the live state of a plan, and a host that does not answer', async () => {
    const made = planOf(FIRST);
    await session(made);
    const status = await statusOf(made);
    expect(status).toMatchObject({ lastComplete: 'nfs-root-mounted', next: 'nfs-state-verified', owner: 'node' });
    expect(status.command).toBe('node bin baremetal node-w --enroll');
    expect(status.rootfs).toMatchObject({
      releaseId: FIRST,
      nfsTarget: { nodeId: 'node-n', address: '192.0.2.30' },
      bootService: { nodeId: 'node-p', address: '192.0.2.10' },
      evidence: { transfer: { target: 'node-n' }, boot: { service: 'node-p' }, mount: { releaseId: FIRST } },
      live: {
        nfsTarget: { pending: FIRST, mounted: { releases: [FIRST] }, problems: [] },
        bootService: { publication: { active: FIRST } },
      },
    });
    world.down = 'node-n';
    const { live } = (await statusOf(made)).rootfs;
    expect(live.nfsTarget).toEqual({ unreachable: 'node-n does not answer' });
    expect(live.bootService.publication.active).toBe(FIRST);
  });
});

describe('the NFS target', () => {
  const status = () =>
    targetStatus({
      storage: specOf().rootfs.storage,
      nodeId: NODE,
      address: ADDRESS,
      self: 'node-n',
      host: world.target,
    });

  it('is ready with its persistent mount, its NFS service and its address, and a status changes nothing', () => {
    expect(status()).toMatchObject({ nodeId: 'node-n', problems: [], pending: '', active: '', releases: {} });
    expect(filesOf(path('mnt'))).toEqual([]);
    expect(world.target.commands.filter((line) => /exportfs|enable|restart|--add/.test(line))).toEqual([]);
  });

  it.each([
    ['nothing is mounted', { mount: '' }, /nothing is mounted at \S+: prepare \/dev\/disk\/by-id/],
    ['another device is mounted', { mount: '/dev/sdc1' }, /holds \/dev\/sdc1, not/],
    ['no unit mounts it at boot', { unit: '' }, /no unit mounts/],
    ['the space is low', { freeBytes: 1024 ** 3 }, /bytes free, less than/],
    ['an NFS unit is stopped', { inactive: ['nfs-server.service'] }, /nfs-server\.service is not active/],
    [
      'the NFS server is absent',
      { fails: (command, [verb]) => command === 'systemctl' && verb === 'cat' },
      /not installed/,
    ],
    ['it holds another address', { addresses: ['192.0.2.31'] }, /does not hold its address 192\.0\.2\.30/],
  ])('refuses a release while %s, and writes nothing', async (_, change, refusal) => {
    const made = planOf(FIRST);
    Object.assign(world.target, change);
    expect(status().problems.join()).toMatch(refusal);
    await expect(session(made)).rejects.toThrow(refusal);
    expect(filesOf(path('mnt'))).toEqual([]);
    expect(fs.existsSync(path('etc/exports.d'))).toBe(false);
  });

  it('refuses an export root on the root file system, a shared export and another NFS configuration', () => {
    fs.mkdirSync(exportRoot());
    world.target.held = '/';
    expect(status().problems.join()).toMatch(/exports is on \/, not on/);
    world.target.held = path('mnt');
    write(world.target.exports, `${exportRoot()} 192.0.2.0/24(rw)\n`);
    expect(status().problems.join()).toMatch(/to more than one address, remove/);
    fs.rmSync(world.target.exports);
    fs.writeFileSync(world.target.dropIn, '[nfsd]\n');
    expect(status().problems.join()).toMatch(/is not the NFSv3 configuration/);
    expect(setupNfsServer({ host: world.target })).toEqual({ changed: true });
    expect(setupNfsServer({ host: world.target })).toEqual({ changed: false });
    expect(read(world.target.dropIn)).toBe(NFS_SERVER_DROP_IN.content);
    expect(world.target.commands.filter((line) => line.includes('restart'))).toHaveLength(1);
    expect(status().problems).toEqual([]);
  });

  it('fails an export or a firewall change that the host refuses, and completes it in the next run', async () => {
    const made = planOf(FIRST);
    world.target.firewalld = true;
    world.target.fails = (command, args) => command === 'firewall-cmd' && args.at(-1).startsWith('--add');
    await expect(session(made)).rejects.toThrow(/nfs-exported: .*firewall-cmd .* exited 1/);
    expect(fs.existsSync(path('etc/exports.d'))).toBe(false);
    world.target.fails = (command) => command === 'exportfs';
    await expect(session(made)).rejects.toThrow(/nfs-exported: .*exportfs -ra exited 1/);
    expect(releasesOf().pending).toBe('');
    world.target.fails = () => false;
    world.target.commands.length = 0;
    expect(passed(await session(made))).toEqual(SESSION);
    const rules = world.target.commands.filter((line) => line.startsWith('firewall-cmd') && line.includes('--add'));
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) expect(rule).toContain(`source address="${ADDRESS}/32"`);
  });

  it('opens TFTP of the boot service to the address of the node only', async () => {
    world.boot.firewalld = true;
    await session(planOf(FIRST));
    const rules = new Set(world.boot.commands.filter((line) => line.includes('--add')));
    expect(rules.size).toBe(2);
    for (const rule of rules) expect(rule).toContain(`source address="${ADDRESS}/32" port port="69" protocol="udp"`);
    expect(fs.existsSync(world.boot.dhcp.unit)).toBe(false);
  });

  it('makes the whole state of a node or none of it, with the space of its runtime data reserved', async () => {
    const made = planOf(FIRST);
    world.target.fails = (command) => command === 'mkfs.xfs';
    await expect(session(made)).rejects.toThrow(/nfs-exported: .*mkfs\.xfs .* exited 1/);
    expect(fs.existsSync(pathsOf().state)).toBe(false);
    expect(fs.existsSync(pathsOf().owner)).toBe(false);
    world.target.fails = () => false;
    world.target.freeBytes = 20 * 1024 ** 3;
    await expect(session(made)).rejects.toThrow(/state of node-w/);
    world.target.freeBytes = 100 * 1024 ** 3;
    expect(passed(await session(made))).toEqual(SESSION);
    expect(fs.statSync(stateOf('runtime.img')).size).toBe(made.spec.rootfs.storage.runtimeBytes);
    expect(fs.statSync(pathsOf().state).mode & 0o777).toBe(0o700);
  });

  it('refuses an identity with no record of its owner', async () => {
    write(stateOf('etc/ssh/ssh_host_ed25519_key'), 'a key');
    await expect(session(planOf(FIRST))).rejects.toThrow(/holds an identity and .*state\.json is absent/);
    expect(read(stateOf('etc/ssh/ssh_host_ed25519_key'))).toBe('a key');
  });

  it('reads the reason that a node gives when it cannot take its state', async () => {
    await release(FIRST);
    expect(status().stateFailure).toBe('');
    write(nodePath.join(pathsOf(FIRST).release, 'var/lib/underpost/state.failed'), 'STATE_IDENTITY_LOST: no key\n');
    expect(status().stateFailure).toBe('STATE_IDENTITY_LOST: no key');
  });

  it('refuses a boot service that does not hold the TFTP address of the plan or serves no TFTP', async () => {
    const made = planOf(FIRST);
    world.boot.addresses = ['192.0.2.11'];
    await expect(session(made)).rejects.toThrow(/does not hold the TFTP server address 192\.0\.2\.10/);
    world.boot.addresses = ['192.0.2.10'];
    world.boot.lease = true;
    await expect(session(made)).rejects.toThrow(/192\.0\.2\.10 is a DHCP lease: .* node bin ip --static-ipv4/);
    world.boot.lease = false;
    world.boot.tftp = '';
    await expect(session(made)).rejects.toThrow(/nothing answers TFTP on UDP port 69/);
  });

  it('takes a plan of the authority for itself only', async () => {
    const made = planOf(FIRST);
    const params = {
      args: { stage: 'receive', nodeId: NODE, planId: made.planId },
      body: [fs.readFileSync(made.archive)],
      authorityKey: authority.publicKey,
      host: world.target,
    };
    await expect(nfsRootSession({ ...params, root: roots.authority(), self: 'node-x' })).rejects.toThrow(
      /names the NFS target node-n, not node-x/,
    );
    const other = path('other');
    childProcess.execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', other]);
    const authorityKey = read(`${other}.pub`).trim().split(' ').slice(0, 2).join(' ');
    await expect(nfsRootSession({ ...params, authorityKey, root: roots.authority(), self: 'node-n' })).rejects.toThrow(
      /does not verify|No allowed signer/,
    );
    expect(filesOf(path('mnt'))).toEqual([]);
  });

  it('waits while the node runs the release, and refuses a release that another plan exported', async () => {
    const made = planOf(FIRST);
    world.powered = false;
    await session(made);
    startNode();
    const again = planOf(FIRST, {
      rebuild: false,
      change: () => JSON.parse(read(nodePath.join(made.directory, 'rootfs.json'))),
    });
    await expect(session(again)).rejects.toThrow(/was exported for plan cp-\S+: build a new release/);
    const token = path('token');
    write(token, made.token);
    const tokenSha256 = crypto.createHash('sha256').update(made.token).digest('hex');
    const node = NODES[1];
    const answer = await request({
      node,
      action: 'nfs-root',
      stage: 'export',
      nodeId: NODE,
      planId: made.planId,
      tokenSha256,
      body: token,
    });
    expect(answer.waiting).toMatch(/runs rf-\S+ now: power it off/);
  });

  it('runs one session at a time on a host, and names the process of the running one', async () => {
    const held = await acquireHostLock({ name: hostLockName('commission', commissioningRoot()) });
    try {
      await expect(commission('node-x')).rejects.toThrow(
        new RegExp(`one commissioning session at a time: process ${process.pid} holds it`),
      );
    } finally {
      held.release();
    }
  });

  it('keeps the exports of a node that runs at another address until it is off', async () => {
    await release(FIRST);
    const file = path('etc/exports.d/underpost-node-w.exports');
    write(file, read(file).replaceAll(ADDRESS, '192.0.2.77'));
    const before = read(file);
    world.target.connections = ['192.0.2.77:801'];
    const made = planOf(SECOND);
    world.powered = false;
    expect(passed(await session(made))).not.toContain('nfs-exported');
    expect(read(file)).toBe(before);
    stopNode();
    expect(passed(await session(made))).toContain('nfs-exported');
    expect(read(file)).not.toContain('192.0.2.77');
  });

  it('names the release a node mounts while it waits for the release of the plan', async () => {
    const made = planOf(FIRST);
    world.powered = false;
    await session(made);
    const { artifacts } = readCommissioningPlan({ directory: made.directory, authorityKey: authority.publicKey });
    const wait = () => awaitMount({ plan: made.plan, artifacts, self: 'node-n', limitMs: 0, host: world.target });
    expect((await wait()).waiting).toMatch(/mounts no release of node-n, not rf-/);
    startNode();
    expect((await wait()).evidence).toMatchObject({ releaseId: FIRST, connections: [`${ADDRESS}:801`] });
    stopNode();
    expect((await wait()).waiting).toMatch(/mounts no release/);
  });

  it('is checked with the boot service and its cluster membership before a build, each problem by its host', async () => {
    const preflight = (change = {}) =>
      nfsRootPreflight({
        spec: specOf(),
        session: ({ ...params }) => request({ nodeId: NODE, scratch, ...params }),
        nodes,
        cluster: { membership: async () => ({ ready: true, message: '' }) },
        controlPlane: 'node-c',
        clusterFingerprint: 'fp',
        kubernetesNodeName: 'node-n',
        ...change,
      });
    expect(await preflight()).toEqual([]);
    world.target.mount = '';
    fs.rmSync(path('loaders/arm64/grubaa64.efi'));
    const membership = async () => ({ ready: false, message: 'the kubelet stopped' });
    const problems = (await preflight({ cluster: { membership } })).join('\n');
    expect(problems).toMatch(/NFS target node-n: nothing is mounted/);
    expect(problems).toMatch(/boot service node-p: MAAS serves no grubaa64\.efi/);
    expect(problems).toMatch(/NFS target node-n is not Ready in the cluster: the kubelet stopped/);
    expect((await preflight({ kubernetesNodeName: '' })).join()).toMatch(/names no cluster/);
    expect(filesOf(path('mnt'))).toEqual([]);
  });
});

describe('an upgrade and a rollback of a network-root node', () => {
  it('keeps the active release until the new one is ready, then keeps it as the previous one', async () => {
    await release(FIRST);
    expect(releasesOf()).toMatchObject({ pending: '', active: FIRST, previous: '' });
    stopNode();
    world.powered = false;
    const made = planOf(SECOND);
    await session(made);
    expect(releasesOf()).toMatchObject({ pending: SECOND, active: FIRST });
    expect(exported()).toEqual([FIRST, SECOND]);
    world.powered = true;
    await session(made);
    expect(await settle(made)).toMatchObject({ active: SECOND, previous: FIRST, pending: '', removed: [] });
    expect(exported()).toEqual([SECOND]);
    expect(fs.existsSync(pathsOf(FIRST).release)).toBe(true);
    expect(await settle(made)).toMatchObject({ active: SECOND, previous: FIRST, removed: [] });
  });

  it('removes only a release that is not pending, active, previous or mounted', async () => {
    const first = await release(FIRST);
    await release(SECOND);
    const third = planOf(THIRD);
    stopNode();
    await session(third);
    // The node goes back to the first release before the outcome of the third one.
    write(world.target.rmtab, `${ADDRESS}:${pathsOf(FIRST).release}:0x00000001\n`);
    expect((await settle(third)).removed).toEqual([]);
    expect(exported()).toEqual([THIRD, FIRST]);
    expect((await settle(first)).active).toBe(THIRD);
    await release(FOURTH);
    expect(Object.keys(releasesOf().releases).sort()).toEqual([THIRD, FOURTH]);
    expect(fs.readdirSync(pathsOf().releases).sort()).toEqual([THIRD, `${THIRD}.json`, FOURTH, `${FOURTH}.json`]);
    const served = fs.readdirSync(path('tftp/underpost/node-w')).filter((name) => name.startsWith('rf-'));
    expect(served.sort()).toEqual([SECOND, THIRD, FOURTH]);
  });

  it('exports no release that is gone, which rmtab still names from an earlier boot', async () => {
    const made = planOf(SECOND);
    await session(made);
    const gone = `${ADDRESS}:${pathsOf(FIRST).release}:0x00000001\n`;
    write(world.target.rmtab, `${gone}${read(world.target.rmtab)}`);
    expect(await settle(made)).toMatchObject({ active: SECOND, pending: '' });
    expect(exported()).toEqual([SECOND]);
  });

  it('goes back to the previous release with no change to it, and exports the running one until a restart', async () => {
    await release(FIRST);
    await release(SECOND);
    const before = python(TREE_DIGEST_SCRIPT, pathsOf(FIRST).release);
    world.requests.length = 0;
    const { target, boot, mounted } = await restore(FIRST);
    expect(world.requests).toEqual(['status@node-n', 'restore@node-n', 'boot-activate@node-p']);
    expect(target).toMatchObject({ active: FIRST, previous: SECOND });
    expect(boot).toMatchObject({ service: 'node-p', active: FIRST });
    expect(mounted).toEqual([SECOND]);
    expect(exported()).toEqual([FIRST, SECOND]);
    expect(python(TREE_DIGEST_SCRIPT, pathsOf(FIRST).release)).toBe(before);
    stopNode();
    expect(startNode()).toBe(FIRST);
    expect((await restore(FIRST)).target).toMatchObject({ active: FIRST, previous: SECOND });
    expect(exported()).toEqual([FIRST]);
  });

  it('keeps the identity and the data of the node through an upgrade and a rollback', async () => {
    await release(FIRST);
    const owner = ownerOf();
    expect(owner).toMatchObject({ nodeId: NODE, layout: 1, phase: 'enrolled' });
    const key = read(stateOf('etc/ssh/ssh_host_ed25519_key.pub'));
    write(stateOf('etc/kubernetes/kubelet.conf'), 'membership');
    stopNode();
    const upgrade = planOf(SECOND);
    expect((await session(upgrade)).entries.find(({ stage }) => stage === 'nfs-exported').evidence.state).toMatchObject(
      {
        phase: 'enrolled',
        created: false,
      },
    );
    await settle(upgrade);
    await restore(FIRST);
    expect(ownerOf()).toEqual(owner);
    expect(read(stateOf('etc/ssh/ssh_host_ed25519_key.pub'))).toBe(key);
    expect(read(stateOf('etc/kubernetes/kubelet.conf'))).toBe('membership');
    expect(read(stateOf('etc/machine-id')).trim()).toBe(owner.machineId);
    expect(pathsOf().state.startsWith(`${pathsOf().releases}/`)).toBe(false);
  });

  it('refuses a rollback to a release that a newer state layout makes unsafe', async () => {
    await release(FIRST);
    await release(SECOND);
    fs.writeFileSync(pathsOf().owner, JSON.stringify({ ...ownerOf(), layout: 2 }));
    const active = dispatcher();
    await expect(restore(FIRST)).rejects.toThrow(
      /is unsafe on the state of node-w: a newer release changed it to layout 2/,
    );
    expect(dispatcher()).toBe(active);
    expect(releasesOf().active).toBe(SECOND);
  });

  it.each([
    ['its state is lost', () => fs.renameSync(pathsOf().state, path('kept')), /state of node-w is lost: restore/],
    ['its runtime data is lost', () => fs.rmSync(stateOf('runtime.img')), /runtime data of node-w is lost: restore/],
    [
      'its state is of another node',
      () => fs.writeFileSync(pathsOf().owner, JSON.stringify({ ...ownerOf(), nodeId: 'node-x' })),
      /is the state of node-x/,
    ],
  ])('makes no new identity while %s', async (_, change, refusal) => {
    await release(FIRST);
    stopNode();
    change();
    const held = () => filesOf(path('mnt')).filter((file) => !file.includes(SECOND) && !file.endsWith('releases.json'));
    const before = held();
    await expect(session(planOf(SECOND))).rejects.toThrow(refusal);
    expect(held()).toEqual(before);
    expect(exported()).toEqual([FIRST]);
  });

  it('keeps the pinned firmware in a rollback, and replaces only the files that differ', async () => {
    await release(FIRST);
    await release(SECOND);
    const firmware = pinFirmware('v2');
    const kept = path('tftp/underpost/node-w/start4.elf');
    const { ino } = fs.statSync(kept);
    expect((await restore(FIRST)).boot.firmware).toEqual({ ...firmware, changed: ['RPI_EFI.fd'] });
    expect(fs.statSync(kept).ino).toBe(ino);
    expect((await restore(FIRST)).boot.firmware).toEqual({ ...firmware, changed: [] });
    expect(read(path('tftp/underpost/node-w/RPI_EFI.fd'))).toBe('v2');
    fs.rmSync(kept);
    expect((await restore(FIRST)).boot.firmware.changed).toEqual(['start4.elf']);
  });

  it('refuses a release the target does not hold, and boot files that changed', async () => {
    await release(FIRST);
    await release(SECOND);
    await expect(restore(FOURTH)).rejects.toThrow(/node-n holds no release rf-\S+ of node-w: it holds rf-/);
    write(path('tftp/underpost/node-w', FIRST, 'initrd.img'), 'other');
    const active = dispatcher();
    await expect(restore(FIRST)).rejects.toThrow(/initrd\.img of rf-\S+ is not the file of its manifest/);
    expect(dispatcher()).toBe(active);
  });

  it.each([
    ['the dispatcher of the boot service', () => hostLockName('tftp-dispatcher', path('tftp')), 'boot-activate'],
    ['the exports of the NFS target', () => hostLockName('nfs-target', path('etc/exports.d')), 'restore'],
  ])('waits for another node that changes %s, and keeps the entry of that node', async (_, name, stage) => {
    await release(FIRST);
    await release(SECOND);
    stopNode();
    const publication = nodePath.join(roots['node-p'](), 'boot-publications');
    const other = { ...JSON.parse(read(nodePath.join(publication, `${NODE}.json`))), nodeId: 'node-x' };
    const held = await acquireHostLock({ name: name() });
    let done = false;
    const restored = restore(FIRST).then(() => (done = true));
    await expect.poll(() => world.requests.some((entry) => entry.startsWith(`${stage}@`))).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(done).toBe(false);
    write(nodePath.join(publication, 'node-x.json'), JSON.stringify({ ...other, macAddresses: ['00:00:5e:00:53:02'] }));
    held.release();
    await restored;
    expect(dispatcher()).toContain(`underpost/node-w/${FIRST}/`);
    expect(dispatcher()).toContain('00:00:5e:00:53:02');
  });

  it('keeps every other machine of the TFTP service on its MAAS configuration', async () => {
    await release(FIRST);
    const lines = dispatcher().trim().split('\n');
    expect(lines.filter((line) => line.startsWith('if '))).toHaveLength(1);
    expect(lines.slice(-2)).toEqual([
      'configfile /grub/grub.cfg-${net_default_mac}',
      'configfile /grub/grub.cfg-default-${grub_cpu}',
    ]);
  });
});
