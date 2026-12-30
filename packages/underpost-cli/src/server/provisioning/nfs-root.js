/**
 * The node-specific NFS root of a `chroot-container` workflow: its paths, its boot configuration, its manifest and
 * its persistent state. The node has no disk. Three hosts hold a part of it:
 * - the authority builds a release and signs its manifest ({@link rootfsBuildPathsOf});
 * - the NFS target of the node stores and exports the releases and the state ({@link nfsRootPathsOf});
 * - the boot service holds the boot files of each release under the TFTP root of MAAS ({@link TFTP_ROOT}).
 * The state of the node ({@link NODE_STATE}) is one directory beside the releases, so a new release or a rollback
 * changes no identity. What is special to a platform is in `boot-adapters.js`.
 * @module packages/underpost-cli/src/server/provisioning/nfs-root.js
 * @namespace NfsRoot
 */

import crypto from 'node:crypto';
import nodePath from 'node:path';
import { canonicalJson } from '../runtime/canonical-json.js';
import { NODE_ENGINE_ROOT } from '../runtime/environment.js';

const ROOTFS_MANIFEST_KIND = 'underpost-rootfs-manifest';
/** The format of a manifest. Schema 3: also the persistent state of the node and its layout. */
const ROOTFS_MANIFEST_SCHEMA = 3;
const RELEASE_ID = /^rf-[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;

/**
 * The persistent state of an NFS-root node, in its own directory on the NFS target.
 * - `layout`: the version of this layout. A release boots only on the layout it was built for.
 * - `identityPaths`: directories of plain files, bound from `etc` of the state.
 * - `runtimePaths`: directories of the XFS image `runtimeImage`, which the NFS target makes. Container storage needs an
 *   overlay upper directory, which NFSv3 cannot hold. The engine checkout, with the volumes of pods in it, and the npm
 *   cache hold many small files: the export writes each new file to its disk before it answers, the image does not. No
 *   kubeadm reset and no new release removes them.
 */
const NODE_STATE = Object.freeze({
  layout: 1,
  mountPoint: '/var/lib/underpost/state',
  identityPaths: Object.freeze(['etc/wireguard', 'etc/kubernetes']),
  runtimeImage: 'runtime.img',
  runtimeFsType: 'xfs',
  runtimeMountPoint: '/var/lib/underpost/runtime',
  runtimePaths: Object.freeze([
    'var/lib/kubelet',
    'var/lib/containers',
    'opt/local-path-provisioner',
    NODE_ENGINE_ROOT.slice(1),
    'root/.npm',
  ]),
});

/** The size of the runtime image of a node whose NFS target names no other one. */
const RUNTIME_IMAGE_BYTES = 32 * 1024 ** 3;

/** The file of a release where a node leaves why its state did not attach: the NFS target reads it. */
const STATE_FAILURE_FILE = 'var/lib/underpost/state.failed';

/** The NFSv3 mount options of an NFS root. One node mounts a release, so the client keeps its attribute cache. */
const NFS_ROOT_MOUNT_OPTIONS = Object.freeze([
  'tcp',
  'nfsvers=3',
  'nolock',
  'port=2049',
  'hard',
  'rsize=32768',
  'wsize=32768',
]);

/** The NFSv3 mount options of the persistent state: a write waits for a target that is away. */
const STATE_MOUNT_OPTIONS = Object.freeze([
  'tcp',
  'nfsvers=3',
  'nolock',
  'port=2049',
  'hard',
  'nosuid',
  'nodev',
  'retry=0',
]);

/** The options of the export of one directory: one client address, writable, root of the node is root. */
const NFS_EXPORT_OPTIONS = Object.freeze(['rw', 'sync', 'no_root_squash', 'no_subtree_check']);

/** The ports an NFSv3 root mounts through: the port mapper, nfsd and the fixed port of mountd. */
const NFS_ROOT_PORTS = Object.freeze([
  ['111', 'tcp'],
  ['111', 'udp'],
  ['2049', 'tcp'],
  ['20048', 'tcp'],
  ['20048', 'udp'],
]);

/** The port the firmware, GRUB and the kernel of a node load from. */
const TFTP_PORTS = Object.freeze([['69', 'udp']]);

/** The nfs.conf drop-in of the NFS server: NFSv3 on, and mountd on its fixed port of {@link NFS_ROOT_PORTS}. */
const NFS_SERVER_DROP_IN = Object.freeze({
  file: '/etc/nfs.conf.d/underpost-nfs-root.conf',
  content: '[nfsd]\nvers3=y\n\n[mountd]\nport=20048\n',
});

/** The units that start only on the attached state, and the drop-in that orders each one after it. */
const STATE_CONSUMERS = Object.freeze(['sshd.service', 'wg-quick@.service', 'crio.service', 'kubelet.service']);
const STATE_DROP_IN = '[Unit]\nRequires=underpost-state.service\nAfter=underpost-state.service\n';

/** The unit of the state script. The root is on NFS, so the network is up before systemd starts. */
const STATE_UNIT = [
  '[Unit]',
  'Description=Underpost persistent node state on NFS',
  '[Service]',
  'Type=oneshot',
  'RemainAfterExit=yes',
  'ExecStart=/usr/local/libexec/underpost/state',
  '[Install]',
  'WantedBy=multi-user.target',
  '',
].join('\n');

/** The TFTP root of the MAAS rack controller: MAAS is the one TFTP service of the network. */
const TFTP_ROOT = '/var/snap/maas/common/maas/tftp_root';

/** The TFTP directory of the boot files of each NFS-root node, under the TFTP root. */
const TFTP_NODES_DIRECTORY = 'underpost';

/** The TFTP directory of one node, relative to the TFTP root: its firmware, and one directory for each release. */
const tftpNodeDirectoryOf = (nodeId) => `${TFTP_NODES_DIRECTORY}/${nodeId}`;

/** The kernel modules the initramfs of each platform holds to mount an NFSv3 root. */
const NFS_KERNEL_MODULES = Object.freeze(['sunrpc', 'nfs', 'nfsv3']);

/** The boot files of a release, under its `/boot`, and their names in the TFTP directory of the release. */
const BOOT_ARTIFACTS = Object.freeze({ kernel: 'vmlinuz-efi', initrd: 'initrd.img', grub: 'underpost-grub.cfg' });
const TFTP_FILES = Object.freeze({ kernel: 'vmlinuz-efi', initrd: 'initrd.img', grub: 'grub.cfg' });

/** The `/etc/exports.d` file of the export of a node. */
const exportsFileOf = (nodeId) => `/etc/exports.d/underpost-${nodeId}.exports`;

/**
 * The files of one node under the export root of its NFS target. `release` and `manifest` need a release id; `index`
 * names the pending, active and previous release and each verified one. `state` is the persistent state of the node,
 * and `owner` says whose it is: the node cannot write it.
 * @param {{exportRoot: string, nodeId: string, releaseId?: string}} params
 * @returns {{base: string, releases: string, release: string, staging: string, manifest: string, index: string,
 *   state: string, owner: string}}
 * @memberof NfsRoot
 */
const nfsRootPathsOf = ({ exportRoot, nodeId, releaseId = '' }) => {
  const base = nodePath.join(exportRoot, 'nodes', nodeId);
  const releases = nodePath.join(base, 'rootfs');
  return {
    base,
    releases,
    release: releaseId ? nodePath.join(releases, releaseId) : '',
    staging: releaseId ? nodePath.join(releases, `.staging-${releaseId}`) : '',
    manifest: releaseId ? nodePath.join(releases, `${releaseId}.json`) : '',
    index: nodePath.join(base, 'releases.json'),
    state: nodePath.join(base, 'state'),
    owner: nodePath.join(base, 'state.json'),
  };
};

/**
 * The files of one release build of the authority, under its commissioning root. No host exports them: the build
 * keeps the tree for a diagnosis, and the archive until the NFS target verified it.
 * @param {{root: string, nodeId: string, releaseId?: string}} params
 * @returns {{base: string, build: string, tree: string, archive: string, boot: string, manifest: string}}
 * @memberof NfsRoot
 */
const rootfsBuildPathsOf = ({ root, nodeId, releaseId = '' }) => {
  const base = nodePath.join(root, 'nfs-root-builds', nodeId);
  const build = nodePath.join(base, releaseId);
  return {
    base,
    build,
    tree: nodePath.join(build, 'tree'),
    archive: nodePath.join(build, 'rootfs.tar.gz'),
    boot: nodePath.join(build, 'boot'),
    manifest: nodePath.join(build, 'manifest.json'),
  };
};

/**
 * The machine id of an NFS-root node: the same for each release of the node.
 * @param {string} nodeId
 * @returns {string}
 * @memberof NfsRoot
 */
const machineIdOf = (nodeId) =>
  crypto
    .createHash('sha256')
    .update(canonicalJson({ nodeId, root: 'nfs' }))
    .digest('hex')
    .slice(0, 32);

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

/** Whether a value is a release id: no other name is a release directory. */
const isReleaseId = (value) => RELEASE_ID.test(`${value}`);

/**
 * The newest release id of a list of names; empty when none is one.
 * @param {string[]} names
 * @returns {string}
 * @memberof NfsRoot
 */
const latestReleaseOf = (names) => names.filter(isReleaseId).sort().at(-1) ?? '';

/**
 * The kernel command line of an NFS root: the reserved management address as a static address of the boot interface, the
 * NFSv3 root of the release, and SELinux off, since NFSv3 carries no labels. The kernel takes no DHCP. `eth0` is the
 * classic name of a machine with one NIC; another name is given to the NIC of the management MAC.
 * @param {{server: string, exportPath: string, interfaceName: string, hostname: string, network: {address: string,
 *   macAddress: string, netmask: string, gateway: string, dnsServers: string[]}}} params - `server`: the address of the
 *   NFS target.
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
    ...(interfaceName === 'eth0'
      ? ['net.ifnames=0', 'biosdevname=0']
      : [`ifname=${interfaceName}:${network.macAddress}`]),
    'rd.neednet=1',
    'rd.timeout=180',
    'selinux=0',
  ].join(' ');

/**
 * The GRUB configuration of one release: its kernel and initrd in its TFTP directory, with its command line.
 * @param {{server: string, nodeId: string, releaseId: string, menuentry: string, cmdline: string}} params -
 *   `server`: the address of the boot service.
 * @returns {string}
 * @memberof NfsRoot
 */
const nodeGrubConfigOf = ({ server, nodeId, releaseId, menuentry, cmdline }) => {
  const directory = `/${tftpNodeDirectoryOf(nodeId)}/${releaseId}`;
  return [
    'set default="0"',
    'set timeout=5',
    'insmod gzio',
    'insmod tftp',
    `set root=(tftp,${server})`,
    `menuentry '${`${menuentry}`.replace(/'/g, '')} (${nodeId})' {`,
    `  linux ${directory}/${TFTP_FILES.kernel} ${cmdline}`,
    `  initrd ${directory}/${TFTP_FILES.initrd}`,
    '  boot',
    '}',
    '',
  ].join('\n');
};

/**
 * The `grub/grub.cfg` of the TFTP root: each published NFS-root node by its MAC addresses boots the release it
 * names, and every other machine continues with the MAAS configuration of its MAC address.
 * @param {Array<{nodeId: string, releaseId: string, macAddresses: string[]}>} nodes
 * @returns {string}
 * @memberof NfsRoot
 */
const grubDispatcherOf = (nodes) =>
  [
    '# Written by Underpost: an NFS-root node boots its active release; every other machine boots the MAAS one.',
    ...[...nodes]
      .sort((a, b) => a.nodeId.localeCompare(b.nodeId))
      .flatMap(({ nodeId, releaseId, macAddresses }) =>
        macAddresses.map(
          (mac) =>
            `if [ "\${net_default_mac}" = "${mac}" ]; then ` +
            `configfile /${tftpNodeDirectoryOf(nodeId)}/${releaseId}/${TFTP_FILES.grub}; fi`,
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
 * The firewalld rich rules that open ports to one source address only.
 * @param {string} address
 * @param {string[][]} ports - Each one a port and its protocol, such as {@link NFS_ROOT_PORTS} or {@link TFTP_PORTS}.
 * @returns {string[]}
 * @memberof NfsRoot
 */
const firewallRulesOf = (address, ports) =>
  ports.map(
    ([port, protocol]) =>
      `rule family="ipv4" source address="${address}/32" port port="${port}" protocol="${protocol}" accept`,
  );

/**
 * What the state script of a release needs: where the state is, whose it is, and what it binds.
 * @param {object} spec - The provisioning spec of a chroot-container node.
 * @returns {object} The content of `/etc/underpost/state.json`.
 * @memberof NfsRoot
 */
const stateConfigOf = (spec) => {
  const { nodeId } = spec.identity;
  const { address, exportRoot } = spec.rootfs.storage;
  return {
    nodeId,
    server: address,
    path: nfsRootPathsOf({ exportRoot, nodeId }).state,
    options: STATE_MOUNT_OPTIONS.join(','),
    ...NODE_STATE,
  };
};

/**
 * The build steps that stop a release whose initramfs lacks a kernel module of its boot path. A module can be part of
 * the kernel.
 * @param {string[]} modules
 * @returns {string[]}
 * @memberof NfsRoot
 */
const initramfsChecksOf = (modules) => [
  `HELD=$(lsinitrd /boot/${BOOT_ARTIFACTS.initrd}; cat "/lib/modules/$KVER/modules.builtin")`,
  `for MODULE in ${modules.join(' ')}; do ` +
    `grep -qE "/$MODULE\\.ko(\\.[a-z0-9]+)?$" <<< "$HELD" || ` +
    `{ echo "the initramfs holds no kernel module $MODULE" >&2; exit 1; }; done`,
];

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
 * What a release boots from: the boot service with its TFTP directory, and the NFS target with the path of the release
 * and the path of the persistent state.
 */
const releaseEndpointsOf = (spec, releaseId) => {
  const { service, tftpPrefix } = spec.boot;
  const { nodeId, address, exportRoot } = spec.rootfs.storage;
  const { release, state } = nfsRootPathsOf({ exportRoot, nodeId: spec.identity.nodeId, releaseId });
  return {
    boot: { nodeId: service.nodeId, address: service.address, prefix: tftpPrefix },
    nfs: { nodeId, address, path: release },
    state: { nodeId, address, path: state },
  };
};

/**
 * The manifest of one release, which the authority signs.
 * @param {{spec: object, releaseId: string, image: {digest: string}, boot: object, tree: object, archive: object,
 *   artifacts: object, machineId: string, builtAt: string}} params - `image.digest`: the digest the container store
 *   resolved; `boot`: the kernel version, and the SHA-256 and `sizes` of each file of {@link BOOT_ARTIFACTS};
 *   `tree`: the output of {@link TREE_DIGEST_SCRIPT}; `archive`: the SHA-256 and size of the transfer archive;
 *   `artifacts`: the SHA-256 of each script of the plan the release holds.
 * @returns {object}
 * @memberof NfsRoot
 */
const rootfsManifestOf = ({ spec, releaseId, image, boot, tree, archive, artifacts, machineId, builtAt }) => ({
  kind: ROOTFS_MANIFEST_KIND,
  schemaVersion: ROOTFS_MANIFEST_SCHEMA,
  releaseId,
  nodeId: spec.identity.nodeId,
  workflowId: spec.workflow.id,
  architecture: spec.hardware.architecture,
  trustProfile: spec.workflow.trustProfile,
  endpoints: releaseEndpointsOf(spec, releaseId),
  stateLayout: NODE_STATE.layout,
  os: { release: spec.os.release, repositories: spec.os.repositories, gpgKey: spec.os.gpgKey.fingerprint },
  image: { reference: spec.rootfs.image, digest: image.digest },
  baseline: spec.provenance.baseline,
  sources: { engine: spec.sources.engine.commit, enginePrivate: spec.sources.enginePrivate.commit },
  machineId,
  boot,
  tree,
  archive,
  artifacts,
  builtAt,
});

/**
 * Why a manifest is not a release of the node of a spec; empty when it is. A release boots from the endpoints it was
 * built for: another boot service or NFS target needs a new release.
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
  const size = (value) => Number.isSafeInteger(value) && value > 0;
  need(isReleaseId(manifest.releaseId), `release id '${manifest.releaseId}' is malformed`);
  need(manifest.nodeId === spec.identity.nodeId, `the release is of node ${manifest.nodeId}`);
  need(manifest.workflowId === spec.workflow.id, `the release is of workflow ${manifest.workflowId}`);
  need(manifest.architecture === spec.hardware.architecture, `the release is ${manifest.architecture}`);
  need(manifest.trustProfile === spec.workflow.trustProfile, `the release has trust profile ${manifest.trustProfile}`);
  const endpoints = releaseEndpointsOf(spec, manifest.releaseId);
  for (const [name, label] of Object.entries({ boot: 'boot service', nfs: 'NFS target', state: 'node state' }))
    need(
      canonicalJson(manifest.endpoints?.[name] ?? null) === canonicalJson(endpoints[name]),
      `the release has ${label} ${JSON.stringify(manifest.endpoints?.[name] ?? null)}, not ` +
        `${JSON.stringify(endpoints[name])}: build a new release`,
    );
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
  need(manifest.machineId === machineIdOf(spec.identity.nodeId), 'the release has another machine id than its node');
  need(
    manifest.stateLayout === NODE_STATE.layout,
    `the release has state layout ${manifest.stateLayout}, not ${NODE_STATE.layout}: build a new release`,
  );
  for (const name of Object.keys(BOOT_ARTIFACTS))
    need(
      DIGEST.test(`${manifest.boot?.[name]}`) && size(manifest.boot?.sizes?.[name]),
      `the release binds no ${BOOT_ARTIFACTS[name]}`,
    );
  need(Boolean(manifest.boot?.kernelVersion), 'the release names no kernel version');
  need(DIGEST.test(`${manifest.tree?.digest}`) && manifest.tree?.entries > 0, 'the release has no tree digest');
  need(DIGEST.test(`${manifest.archive?.sha256}`) && size(manifest.archive?.size), 'the release binds no archive');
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
  NFS_KERNEL_MODULES,
  NFS_ROOT_MOUNT_OPTIONS,
  NFS_ROOT_PORTS,
  NFS_SERVER_DROP_IN,
  NODE_STATE,
  RUNTIME_IMAGE_BYTES,
  STATE_CONSUMERS,
  STATE_DROP_IN,
  STATE_FAILURE_FILE,
  STATE_UNIT,
  TFTP_FILES,
  TFTP_PORTS,
  TFTP_ROOT,
  TREE_DIGEST_SCRIPT,
  exportLineOf,
  exportsFileOf,
  firewallRulesOf,
  grubDispatcherOf,
  initramfsChecksOf,
  isReleaseId,
  latestReleaseOf,
  machineIdOf,
  nfsRootCmdlineOf,
  nfsRootPathsOf,
  nodeGrubConfigOf,
  releaseIdOf,
  releaseProblems,
  rootfsBuildPathsOf,
  rootfsManifestDigest,
  rootfsManifestOf,
  rootfsManifestProblems,
  stateConfigOf,
  sharedExportsOf,
  tftpNodeDirectoryOf,
};
