/**
 * The node-specific NFS root of a `chroot-container` workflow. Each node has its own tree under the NFS export root,
 * named by its node id: versioned releases, the signed manifest of each release and of the active one, and the
 * metadata that outlives a release. A release is built in staging and renamed into place once; nothing here changes
 * or removes a published release. The secrets of the node and the state that must outlive a release live on its
 * local state volume ({@link STATE_VOLUME}), never on NFS.
 * @module packages/underpost-cli/src/server/provisioning/nfs-root.js
 * @namespace NfsRoot
 */

import crypto from 'node:crypto';
import nodePath from 'node:path';
import { canonicalJson } from '../runtime/canonical-json.js';

const ROOTFS_MANIFEST_KIND = 'underpost-rootfs-manifest';
const ROOTFS_MANIFEST_SCHEMA = 1;
const RELEASE_ID = /^rf-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;

/**
 * The local state volume of an NFS-root node. The operator formats it with its label; the node never formats a disk.
 * `paths`: the directories of the NFS root that the node binds from the volume, so they outlive a release and never
 * reach the NFS export. The SSH host keys and the machine id live there too.
 */
const STATE_VOLUME = Object.freeze({
  label: 'underpost-state',
  fsType: 'xfs',
  mountPoint: '/var/lib/underpost/state',
  minBytes: 16 * 1024 ** 3,
  paths: Object.freeze(['etc/wireguard', 'etc/kubernetes', 'var/lib/kubelet', 'var/lib/containers']),
});

/** The NFSv3 mount options of an NFS root. */
const NFS_ROOT_MOUNT_OPTIONS = Object.freeze([
  'tcp',
  'nfsvers=3',
  'nolock',
  'port=2049',
  'hard',
  'intr',
  'rsize=32768',
  'wsize=32768',
  'acregmin=0',
  'acregmax=0',
  'acdirmin=0',
  'acdirmax=0',
  'noac',
]);

/** The options of the export of one release: one client address, writable, root of the node is root. */
const NFS_EXPORT_OPTIONS = Object.freeze(['rw', 'sync', 'no_root_squash', 'no_subtree_check']);

/** The ports an NFSv3 root mounts through: the port mapper, nfsd and the fixed port of mountd. */
const NFS_ROOT_PORTS = Object.freeze([
  ['111', 'tcp'],
  ['111', 'udp'],
  ['2049', 'tcp'],
  ['20048', 'tcp'],
  ['20048', 'udp'],
]);

/** The nfs.conf drop-in of the NFS server: NFSv3 on, and mountd on its fixed port of {@link NFS_ROOT_PORTS}. */
const NFS_SERVER_DROP_IN = Object.freeze({
  file: '/etc/nfs.conf.d/underpost-nfs-root.conf',
  content: '[nfsd]\nvers3=y\n\n[mountd]\nport=20048\n',
});

/** The units that start only on the mounted state volume, and the drop-in that orders each one after it. */
const STATE_CONSUMERS = Object.freeze(['sshd.service', 'wg-quick@.service', 'crio.service', 'kubelet.service']);
const STATE_DROP_IN = '[Unit]\nRequires=underpost-state.service\nAfter=underpost-state.service\n';

/** The unit of the state volume script. */
const STATE_UNIT = [
  '[Unit]',
  'Description=Underpost local state volume',
  '[Service]',
  'Type=oneshot',
  'RemainAfterExit=yes',
  'ExecStart=/usr/local/libexec/underpost/state',
  '[Install]',
  'WantedBy=multi-user.target',
  '',
].join('\n');

/** The TFTP directory of the boot files of each NFS-root node, under the TFTP root. */
const TFTP_NODES_DIRECTORY = 'underpost';

/** The boot files of a release, under its `/boot`, and their names in the TFTP directory of the node. */
const BOOT_ARTIFACTS = Object.freeze({ kernel: 'vmlinuz-efi', initrd: 'initrd.img', grub: 'underpost-grub.cfg' });

/**
 * The NFS export root of this host: `NFS_EXPORT_PATH`.
 * @returns {string}
 * @throws {Error} When NFS_EXPORT_PATH names no absolute directory.
 * @memberof NfsRoot
 */
const nfsExportRoot = () => {
  const root = `${process.env.NFS_EXPORT_PATH ?? ''}`;
  if (!nodePath.isAbsolute(root)) throw new Error(`NFS_EXPORT_PATH must name an absolute directory, not '${root}'`);
  return root;
};

/** The `/etc/exports.d` file of the export of a node. */
const exportsFileOf = (nodeId) => `/etc/exports.d/underpost-${nodeId}.exports`;

/**
 * The files of one node under the NFS export root. `release` and `manifest` need a release id.
 * @param {{exportRoot: string, nodeId: string, releaseId?: string}} params
 * @returns {{base: string, releases: string, release: string, manifest: string, active: string, metadata: string}}
 * @memberof NfsRoot
 */
const nfsRootPathsOf = ({ exportRoot, nodeId, releaseId = '' }) => {
  const base = nodePath.join(exportRoot, 'nodes', nodeId);
  const releases = nodePath.join(base, 'rootfs');
  return {
    base,
    releases,
    release: releaseId ? nodePath.join(releases, releaseId) : '',
    manifest: releaseId ? nodePath.join(releases, `${releaseId}.json`) : '',
    active: nodePath.join(base, 'manifest.json'),
    metadata: nodePath.join(base, 'state-metadata'),
  };
};

/**
 * A new release id: its UTC time to the second and 6 random hex digits.
 * @param {Date} [now]
 * @param {Buffer} [random]
 * @returns {string}
 * @memberof NfsRoot
 */
const releaseIdOf = (now = new Date(), random = crypto.randomBytes(3)) =>
  `rf-${now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.[0-9]+Z$/, 'Z')}-${random.toString('hex')}`;

/**
 * The newest release of the names of a releases directory that has a manifest; empty when none has.
 * @param {string[]} names
 * @returns {string}
 * @memberof NfsRoot
 */
const latestReleaseOf = (names) =>
  names
    .filter((name) => name.endsWith('.json') && RELEASE_ID.test(name.slice(0, -'.json'.length)))
    .map((name) => name.slice(0, -'.json'.length))
    .sort()
    .at(-1) ?? '';

/**
 * The kernel command line of an NFS root: the MAAS-reserved management address as a static address of the boot
 * interface, the NFSv3 root of the release, and SELinux off, since NFSv3 carries no labels. The firmware boot takes
 * the DHCP of MAAS; the kernel takes none.
 * @param {{server: string, exportPath: string, interfaceName: string, hostname: string, network: {address: string,
 *   netmask: string, gateway: string, dnsServers: string[]}}} params
 * @returns {string}
 * @memberof NfsRoot
 */
const nfsRootCmdlineOf = ({ server, exportPath, interfaceName, hostname, network }) =>
  [
    `ip=${network.address}::${network.gateway}:${network.netmask}:${hostname}:${interfaceName}:none`,
    ...network.dnsServers.map((dns) => `nameserver=${dns}`),
    'root=/dev/nfs',
    'rootfstype=nfs',
    `nfsroot=${server}:${exportPath},${NFS_ROOT_MOUNT_OPTIONS.join(',')}`,
    'rw',
    'rootwait',
    'ipv6.disable=1',
    'fixrtc',
    // The kernel names the first interface eth0 only with the classic names.
    ...(interfaceName === 'eth0' ? ['net.ifnames=0', 'biosdevname=0'] : []),
    'rd.neednet=1',
    'rd.timeout=180',
    'selinux=0',
  ].join(' ');

/**
 * The GRUB configuration of one node: its kernel and initrd in its TFTP directory, with the command line of its
 * release.
 * @param {{server: string, nodeId: string, menuentry: string, cmdline: string}} params
 * @returns {string}
 * @memberof NfsRoot
 */
const nodeGrubConfigOf = ({ server, nodeId, menuentry, cmdline }) => {
  const directory = `/${TFTP_NODES_DIRECTORY}/${nodeId}`;
  return [
    'set default="0"',
    'set timeout=5',
    'insmod gzio',
    'insmod tftp',
    `set root=(tftp,${server})`,
    `menuentry '${`${menuentry}`.replace(/'/g, '')} (${nodeId})' {`,
    `  linux ${directory}/${BOOT_ARTIFACTS.kernel} ${cmdline}`,
    `  initrd ${directory}/${BOOT_ARTIFACTS.initrd}`,
    '  boot',
    '}',
    '',
  ].join('\n');
};

/**
 * The `grub/grub.cfg` of the TFTP root: each published NFS-root node by its MAC addresses boots its own
 * configuration, and every other machine continues with the MAAS configuration of its MAC address.
 * @param {Array<{nodeId: string, macAddresses: string[]}>} nodes
 * @returns {string}
 * @memberof NfsRoot
 */
const grubDispatcherOf = (nodes) =>
  [
    '# Written by Underpost: an NFS-root node boots its own configuration; every other machine boots the MAAS one.',
    ...[...nodes]
      .sort((a, b) => a.nodeId.localeCompare(b.nodeId))
      .flatMap(({ nodeId, macAddresses }) =>
        macAddresses.map(
          (mac) =>
            `if [ "\${net_default_mac}" = "${mac}" ]; then configfile /${TFTP_NODES_DIRECTORY}/${nodeId}/grub.cfg; fi`,
        ),
      ),
    'configfile /grub/grub.cfg-${net_default_mac}',
    'configfile /grub/grub.cfg-default-${grub_cpu}',
    '',
  ].join('\n');

/**
 * The export line of one release to the management address of its node.
 * @param {{path: string, address: string}} params
 * @returns {string}
 * @memberof NfsRoot
 */
const exportLineOf = ({ path, address }) => `${path} ${address}(${NFS_EXPORT_OPTIONS.join(',')})\n`;

/**
 * The export lines that give a path under the NFS export root to more than one address: a network, a wildcard or a
 * host name. Each NFS root is exported to the one management address of its node.
 * @param {string} text - The text of an exports file.
 * @param {string} exportRoot
 * @returns {string[]}
 * @memberof NfsRoot
 */
const sharedExportsOf = (text, exportRoot) =>
  `${text}`
    .split('\n')
    .map((line) => line.replace(/#.*/, '').trim())
    .filter((line) => {
      const [path, ...clients] = line.split(/\s+/);
      if (!path || !(path === exportRoot || path.startsWith(`${exportRoot}/`))) return false;
      return clients.some((client) => !/^([0-9]{1,3}\.){3}[0-9]{1,3}(\/32)?(\(|$)/.test(client));
    });

/**
 * The firewalld rich rules that open the ports of {@link NFS_ROOT_PORTS} to one management address only.
 * @param {string} address
 * @returns {string[]}
 * @memberof NfsRoot
 */
const nfsFirewallRulesOf = (address) =>
  NFS_ROOT_PORTS.map(
    ([port, protocol]) =>
      `rule family="ipv4" source address="${address}/32" port port="${port}" protocol="${protocol}" accept`,
  );

/**
 * The network boot configuration of the bootloader EEPROM of a Raspberry Pi: SD card, then network, with the
 * firmware files from one TFTP server and prefix. MAAS DHCP gives the address.
 * @param {{server: string, tftpPrefix: string}} params
 * @returns {string}
 * @memberof NfsRoot
 */
const eepromBootConfOf = ({ server, tftpPrefix }) =>
  [
    '[all]',
    'BOOT_UART=0',
    'WAKE_ON_GPIO=1',
    'POWER_OFF_ON_HALT=0',
    'ENABLE_SELF_UPDATE=1',
    'NET_INSTALL_ENABLED=1',
    'DHCP_TIMEOUT=45000',
    'DHCP_REQ_TIMEOUT=4000',
    'TFTP_FILE_TIMEOUT=30000',
    'BOOT_ORDER=0x21',
    `TFTP_IP=${server}`,
    'TFTP_PREFIX=1',
    `TFTP_PREFIX_STR=${tftpPrefix}/`,
    '',
  ].join('\n');

/**
 * The Python script that digests a tree: each entry in path order with its type, mode, owner, size and the SHA-256
 * of a file or the target of a link. It prints `{"digest", "entries", "bytes"}`. Run it with `python3 -I -c`.
 */
const TREE_DIGEST_SCRIPT = `
import hashlib, json, os, stat, sys
root = sys.argv[1]
lines, size = [], 0
for directory, names, files in os.walk(root):
    names.sort()
    for name in sorted(names + files):
        path = os.path.join(directory, name)
        info = os.lstat(path)
        mode = info.st_mode
        if stat.S_ISREG(mode):
            digest = hashlib.sha256()
            with open(path, "rb") as source:
                while chunk := source.read(1 << 20):
                    digest.update(chunk)
            detail, size = digest.hexdigest(), size + info.st_size
        elif stat.S_ISLNK(mode):
            detail = os.readlink(path)
        else:
            detail = ""
        lines.append(f"{os.path.relpath(path, root)}\\0{stat.S_IFMT(mode):o}\\0{stat.S_IMODE(mode):o}\\0{info.st_uid}\\0{info.st_gid}\\0{info.st_size if stat.S_ISREG(mode) else 0}\\0{detail}")
print(json.dumps({"digest": hashlib.sha256("\\n".join(lines).encode()).hexdigest(), "entries": len(lines), "bytes": size}))
`;

/**
 * The manifest of one release, which the authority signs.
 * @param {{spec: object, releaseId: string, server: string, image: {digest: string}, boot: object, tree: object,
 *   artifacts: object, machineId: string, builtAt: string}} params - `server`: the address the release boots and
 *   mounts its root from; `image.digest`: the digest the container store resolved; `boot`:
 *   the kernel version and the SHA-256 of each file of {@link BOOT_ARTIFACTS}; `tree`: the output of
 *   {@link TREE_DIGEST_SCRIPT}; `artifacts`: the SHA-256 of each script of the plan the release holds.
 * @returns {object}
 * @memberof NfsRoot
 */
const rootfsManifestOf = ({ spec, releaseId, server, image, boot, tree, artifacts, machineId, builtAt }) => ({
  kind: ROOTFS_MANIFEST_KIND,
  schemaVersion: ROOTFS_MANIFEST_SCHEMA,
  releaseId,
  nodeId: spec.identity.nodeId,
  workflowId: spec.workflow.id,
  architecture: spec.hardware.architecture,
  trustProfile: spec.workflow.trustProfile,
  server,
  os: { release: spec.os.release, repositories: spec.os.repositories, gpgKey: spec.os.gpgKey.fingerprint },
  image: { reference: spec.rootfs.image, digest: image.digest },
  baseline: spec.provenance.baseline,
  sources: { engine: spec.sources.engine.commit, enginePrivate: spec.sources.enginePrivate.commit },
  machineId,
  boot,
  tree,
  artifacts,
  builtAt,
});

/**
 * Why a manifest is not a release of the node of a spec; empty when it is.
 * @param {object} manifest
 * @param {object} spec - The spec of the plan.
 * @returns {string[]}
 * @memberof NfsRoot
 */
const rootfsManifestProblems = (manifest, spec) => {
  if (manifest?.kind !== ROOTFS_MANIFEST_KIND || manifest.schemaVersion !== ROOTFS_MANIFEST_SCHEMA)
    return [`not a ${ROOTFS_MANIFEST_KIND} ${ROOTFS_MANIFEST_SCHEMA}`];
  const problems = [];
  const need = (condition, problem) => condition || problems.push(problem);
  need(RELEASE_ID.test(`${manifest.releaseId}`), `release id '${manifest.releaseId}' is malformed`);
  need(manifest.nodeId === spec.identity.nodeId, `the release is of node ${manifest.nodeId}`);
  need(manifest.workflowId === spec.workflow.id, `the release is of workflow ${manifest.workflowId}`);
  need(manifest.architecture === spec.hardware.architecture, `the release is ${manifest.architecture}`);
  need(manifest.trustProfile === spec.workflow.trustProfile, `the release has trust profile ${manifest.trustProfile}`);
  need(/^([0-9]{1,3}\.){3}[0-9]{1,3}$/.test(`${manifest.server}`), 'the release names no IPv4 server');
  need(
    manifest.os?.release === spec.os.release && manifest.os?.gpgKey === spec.os.gpgKey.fingerprint,
    'the release has another Rocky release or release key',
  );
  const pinned = `${spec.rootfs?.image}`.split('@')[1];
  need(
    manifest.image?.reference === spec.rootfs?.image && manifest.image?.digest === pinned,
    `the release is of image ${manifest.image?.digest}, not ${pinned}`,
  );
  need(manifest.baseline === spec.provenance.baseline, 'the release has another Rocky baseline');
  need(
    COMMIT.test(`${manifest.sources?.engine}`) && COMMIT.test(`${manifest.sources?.enginePrivate}`),
    'the release names no source pair',
  );
  need(/^[0-9a-f]{32}$/.test(`${manifest.machineId}`), 'the release has no machine id');
  for (const name of Object.keys(BOOT_ARTIFACTS))
    need(DIGEST.test(`${manifest.boot?.[name]}`), `the release binds no ${BOOT_ARTIFACTS[name]}`);
  need(Boolean(manifest.boot?.kernelVersion), 'the release names no kernel version');
  need(DIGEST.test(`${manifest.tree?.digest}`) && manifest.tree?.entries > 0, 'the release has no tree digest');
  for (const [name, digest] of Object.entries(manifest.artifacts ?? {}))
    need(DIGEST.test(`${digest}`), `the release binds no ${name}`);
  return problems;
};

/**
 * Why a release on disk is not the release of its manifest; empty when it is. A booted release changes, so only a
 * release no node booted yet passes.
 * @param {object} manifest
 * @param {{tree: object, boot: object}} observed - The tree and boot digests read from the release.
 * @returns {string[]}
 * @memberof NfsRoot
 */
const releaseProblems = (manifest, observed) => {
  const problems = [];
  if (observed.tree?.digest !== manifest.tree.digest || observed.tree?.entries !== manifest.tree.entries)
    problems.push(`the tree of ${manifest.releaseId} is not the tree of its manifest: build a new release`);
  for (const name of Object.keys(BOOT_ARTIFACTS))
    if (observed.boot?.[name] !== manifest.boot[name])
      problems.push(`${BOOT_ARTIFACTS[name]} of ${manifest.releaseId} is not the file of its manifest`);
  return problems;
};

/**
 * The digest of a manifest: the SHA-256 of its canonical JSON, which is the text of its file.
 * @param {object} manifest
 * @returns {string}
 * @memberof NfsRoot
 */
const rootfsManifestDigest = (manifest) => crypto.createHash('sha256').update(canonicalJson(manifest)).digest('hex');

export {
  BOOT_ARTIFACTS,
  NFS_EXPORT_OPTIONS,
  NFS_ROOT_MOUNT_OPTIONS,
  NFS_ROOT_PORTS,
  NFS_SERVER_DROP_IN,
  STATE_CONSUMERS,
  STATE_DROP_IN,
  STATE_UNIT,
  STATE_VOLUME,
  TFTP_NODES_DIRECTORY,
  TREE_DIGEST_SCRIPT,
  eepromBootConfOf,
  exportLineOf,
  exportsFileOf,
  grubDispatcherOf,
  latestReleaseOf,
  nfsExportRoot,
  nfsFirewallRulesOf,
  nfsRootCmdlineOf,
  nfsRootPathsOf,
  nodeGrubConfigOf,
  releaseIdOf,
  releaseProblems,
  rootfsManifestDigest,
  rootfsManifestOf,
  rootfsManifestProblems,
  sharedExportsOf,
};
