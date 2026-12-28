/**
 * The one package manifest of a Rocky host. Each list has one owner:
 * - {@link ROCKY_BASELINE_PACKAGES}: the base OS; the commissioning installer writes it.
 * - {@link ROCKY_HOST_TOOLS}: the operator tooling of a host; `scripts/rocky-setup.sh` adds it to the baseline.
 * - {@link ROCKY_NFS_ROOT_PACKAGES}: the network boot of an NFS root; `baremetal --nfs-build` adds it to the baseline.
 * - The Kubernetes host prerequisites: `cluster --init-host` owns them.
 * @module packages/underpost-cli/src/server/provisioning/rocky-baseline.js
 * @namespace RockyBaseline
 */

/** The packages of every Rocky node beside `@core`. */
const ROCKY_BASELINE_PACKAGES = Object.freeze([
  'openssh-server',
  'openssh-clients',
  'NetworkManager',
  'chrony',
  'firewalld',
  'policycoreutils',
  'policycoreutils-python-utils',
  'selinux-policy-targeted',
  'audit',
  'sudo',
  'git',
  'tar',
  'rsync',
  'curl',
  'wireguard-tools',
  'kbd',
  'glibc-langpack-en',
]);

/** The operator tooling of a Rocky host beside the baseline. */
const ROCKY_HOST_TOOLS = Object.freeze([
  'dnf-plugins-core',
  'epel-release',
  'vim',
  'nano',
  'bash-completion',
  'wget',
  'unzip',
  'zip',
  'gzip',
  'bzip2',
  'python3',
  'python3-pip',
  'which',
  'net-tools',
  'bind-utils',
  'tcpdump',
]);

/** The packages an NFS root boots with beside the baseline: the kernel, and an initramfs that mounts NFS. */
const ROCKY_NFS_ROOT_PACKAGES = Object.freeze([
  'kernel',
  'kernel-modules-core',
  'dracut',
  'dracut-network',
  'dracut-config-generic',
  'nfs-utils',
  'dhclient',
  'iputils',
  'systemd',
  'findutils',
  'file',
  'binutils',
  'tzdata',
]);

/** The Node.js major version of the CLI: a stream of the Rocky AppStream module, signed by the Rocky release key. */
const NODEJS_STREAM = '24';

/**
 * The packages and module streams of a node.
 * @returns {{packages: string[], modules: string[]}}
 * @memberof RockyBaseline
 */
const rockyPackages = () => ({ packages: [...ROCKY_BASELINE_PACKAGES], modules: [`nodejs:${NODEJS_STREAM}`] });

/**
 * The packages `scripts/rocky-setup.sh` installs on a host: the baseline and the host tooling.
 * @returns {string[]}
 * @memberof RockyBaseline
 */
const rockyHostPackages = () => [...new Set([...ROCKY_BASELINE_PACKAGES, ...ROCKY_HOST_TOOLS])];

/**
 * The packages `baremetal --nfs-build` installs in an NFS root: the baseline and the network boot.
 * @returns {string[]}
 * @memberof RockyBaseline
 */
const rockyNfsRootPackages = () => [...new Set([...ROCKY_BASELINE_PACKAGES, ...ROCKY_NFS_ROOT_PACKAGES])];

export {
  NODEJS_STREAM,
  ROCKY_BASELINE_PACKAGES,
  ROCKY_HOST_TOOLS,
  ROCKY_NFS_ROOT_PACKAGES,
  rockyHostPackages,
  rockyNfsRootPackages,
  rockyPackages,
};
