/**
 * The software of a Kubernetes host: package repositories, packages, services, configuration files and
 * pinned release binaries, with the cluster runtimes that use each tool. A change of the host runs as root
 * through the privilege boundary; a download, a checksum and a version check run as the invoking user.
 *
 * @module packages/underpost-cli/src/server/ops/host-tooling.js
 * @namespace HostTooling
 */

import { createHash } from 'node:crypto';
import fs from 'fs-extra';
import nodePath from 'node:path';
import os from 'node:os';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { installHostFile, linkHostPath, removeHostPath, shellExec, writeHostFile } from '../runtime/process.js';
import { shellArgumentFactory } from '@underpostnet/runtime/process';
import { rockyHostPackages } from '../provisioning/rocky-baseline.js';

const logger = loggerFactory(import.meta);

/** The Kubernetes minor release of the Kubernetes and CRI-O package repositories when no version is pinned. */
const KUBERNETES_MINOR = 'v1.33';

/** A Kubernetes minor release: `v<major>.<minor>`. */
const MINOR_RELEASE = /^v1\.[0-9]{1,2}$/;

/**
 * @constant DOCKER_PRIVILEGE
 * @description The `privileged` reason of a command that reaches the Docker daemon, which runs as root. Membership
 * of the `docker` group grants the same access, so it is no alternative.
 * @memberof HostTooling
 */
const DOCKER_PRIVILEGE = 'reaches the rootful Docker daemon';

/** Where a release binary is installed. */
const BINARY_DIRECTORY = '/usr/local/bin';

/** Where a release binary is linked: the secure_path of `sudo` does not hold {@link BINARY_DIRECTORY}. */
const BINARY_LINK_DIRECTORY = '/bin';

/** A yum repository that pkgs.k8s.io and the CRI-O project serve: its file, its content and its excludes. */
const yumRepository = ({ id, name, baseurl, exclude = '' }) => ({
  path: `/etc/yum.repos.d/${id}.repo`,
  baseurl,
  exclude,
  content: [
    `[${id}]`,
    `name=${name}`,
    `baseurl=${baseurl}`,
    'enabled=1',
    'gpgcheck=1',
    `gpgkey=${baseurl}repodata/repomd.xml.key`,
    ...(exclude ? [`exclude=${exclude}`] : []),
    '',
  ].join('\n'),
});

/**
 * The Kubernetes and CRI-O repositories of one Kubernetes minor release.
 * @param {string} minor - `v<major>.<minor>`, such as `v1.33`.
 * @returns {{kubernetes: object, 'cri-o': object}}
 * @memberof HostTooling
 */
const kubernetesRepositoriesOf = (minor) => {
  if (!MINOR_RELEASE.test(`${minor}`)) throw new Error(`[host-tooling] ${minor} is no Kubernetes minor release`);
  return {
    kubernetes: yumRepository({
      id: 'kubernetes',
      name: 'Kubernetes',
      baseurl: `https://pkgs.k8s.io/core:/stable:/${minor}/rpm/`,
      exclude: 'kubelet kubeadm kubectl cri-tools kubernetes-cni',
    }),
    'cri-o': yumRepository({
      id: 'cri-o',
      name: 'CRI-O',
      baseurl: `https://download.opensuse.org/repositories/isv:/cri-o:/stable:/${minor}/rpm/`,
      exclude: 'cri-o',
    }),
  };
};

/**
 * @constant HOST_REPOSITORIES
 * @description Each package repository: its file, and its content or the URL that serves it. `exclude` names
 * the packages only an install that disables the excludes of the repository receives.
 * @memberof HostTooling
 */
const HOST_REPOSITORIES = Object.freeze({
  docker: { path: '/etc/yum.repos.d/docker-ce.repo', url: 'https://download.docker.com/linux/rhel/docker-ce.repo' },
  ...kubernetesRepositoriesOf(KUBERNETES_MINOR),
  'nvidia-container-toolkit': {
    path: '/etc/yum.repos.d/nvidia-container-toolkit.repo',
    url: 'https://nvidia.github.io/libnvidia-container/stable/rpm/nvidia-container-toolkit.repo',
  },
});

const NVIDIA_CONTAINER_TOOLKIT_VERSION = '1.17.8-1';

/** What the iPXE build compiles with, besides its compiler. */
const IPXE_BUILD_PACKAGES = ['git', 'make', 'binutils-devel', 'xz-devel', 'perl'];

/**
 * @constant HOST_TOOLS
 * @description Each tool of a host, in install order: the cluster runtimes that use it, its repositories,
 * packages, services and files, or its pinned release binary. A release is checked against its SHA-256
 * pin before it is installed, and `version` is what the installed binary reports. A `repositoryPackage` adds the
 * repository that serves the packages; a removal of the tool keeps it.
 * @memberof HostTooling
 */
const HOST_TOOLS = Object.freeze({
  docker: {
    runtimes: ['kind', 'kubeadm'],
    repositories: ['docker'],
    packages: ['docker-ce', 'docker-ce-cli', 'containerd.io', 'docker-buildx-plugin', 'docker-compose-plugin'],
    services: ['docker', 'containerd'],
  },
  podman: { runtimes: ['kind', 'kubeadm', 'k3s'], packages: ['podman'] },
  crio: {
    runtimes: ['kubeadm'],
    repositories: ['cri-o', 'kubernetes'],
    packages: ['cri-o', 'cri-tools'],
    services: ['crio'],
    files: {
      '/etc/crio/crio.conf.d/20-underpost.conf': '[crio.runtime]\ncgroup_manager = "systemd"\n',
      '/etc/crictl.yaml': [
        'runtime-endpoint: unix:///var/run/crio/crio.sock',
        'image-endpoint: unix:///var/run/crio/crio.sock',
        'timeout: 10',
        'debug: false',
        '',
      ].join('\n'),
    },
  },
  kind: {
    runtimes: ['kind'],
    release: {
      version: 'v0.29.0',
      url: (arch) => `https://kind.sigs.k8s.io/dl/v0.29.0/kind-linux-${arch}`,
      sha256: {
        amd64: 'c72eda46430f065fb45c5f70e7c957cc9209402ef309294821978677c8fb3284',
        arm64: '03d45095dbd9cc1689f179a3e5e5da24b77c2d1b257d7645abf1b4174bebcf2a',
      },
      versionArgs: ['version'],
    },
  },
  kubernetes: {
    runtimes: ['kind', 'kubeadm'],
    repositories: ['kubernetes'],
    packages: ['kubelet', 'kubeadm', 'kubectl'],
    services: ['kubelet'],
  },
  helm: {
    runtimes: ['kind', 'kubeadm', 'k3s'],
    release: {
      version: 'v3.21.2',
      url: (arch) => `https://get.helm.sh/helm-v3.21.2-linux-${arch}.tar.gz`,
      sha256: {
        amd64: '0a745198de24545d0055cd8414bc8d2ba10363ef5f5d38369ea1b399671cc083',
        arm64: 'bbd559fc0547f1d96ccbc68fe4f1cb98f01808f36538139e669369066b781267',
      },
      member: (arch) => `linux-${arch}/helm`,
      versionArgs: ['version', '--short'],
    },
  },
  // MAAS and LXD are snaps: only their hosts install it.
  snapd: { runtimes: [], repositoryPackage: 'epel-release', packages: ['snapd'], services: ['snapd.socket'] },
  'nvidia-container-toolkit': {
    runtimes: [],
    repositories: ['nvidia-container-toolkit'],
    packages: [
      'nvidia-container-toolkit',
      'nvidia-container-toolkit-base',
      'libnvidia-container-tools',
      'libnvidia-container1',
    ].map((name) => `${name}-${NVIDIA_CONTAINER_TOOLKIT_VERSION}`),
  },
  'nfs-server': { runtimes: [], packages: ['nfs-utils'] },
  'nfs-root-build': {
    runtimes: [],
    packages: ['iptables-legacy', `kernel-modules-extra-${os.release()}`],
  },
  'ipxe-build': { runtimes: [], packages: [...IPXE_BUILD_PACKAGES, 'gcc'] },
  'ipxe-cross-build': { runtimes: [], packages: [...IPXE_BUILD_PACKAGES, 'gcc-aarch64-linux-gnu'] },
});

/**
 * The tools a host of a cluster runtime installs.
 * @param {string} [runtime] - 'kind', 'kubeadm' or 'k3s'; every runtime when empty.
 * @returns {string[]} Tool names, in install order.
 * @memberof HostTooling
 */
const hostToolsFor = (runtime = '') =>
  Object.keys(HOST_TOOLS).filter((name) =>
    runtime ? HOST_TOOLS[name].runtimes.includes(runtime) : HOST_TOOLS[name].runtimes.length > 0,
  );

const quoted = (values) => values.map(shellArgumentFactory).join(' ');

/**
 * Runs `systemctl` on this host, as root through the privilege boundary.
 * @param {string} action - The verb and its flags, such as `enable --now`.
 * @param {string} [unit] - The unit; none for `daemon-reload`.
 * @param {object} [options] - Other {@link shellExec} options.
 * @memberof HostTooling
 */
const controlHostService = (action, unit = '', options = {}) =>
  shellExec(`systemctl ${action}${unit ? ` ${shellArgumentFactory(unit)}` : ''}`, {
    ...options,
    privileged: unit ? `controls the ${unit} service of the host` : `runs systemctl ${action} on the host`,
  });

/**
 * Whether this host has a unit file for a unit. A name without a type is a service.
 * @param {string} unit
 * @returns {boolean}
 * @memberof HostTooling
 */
const hostServiceExists = (unit) =>
  shellExec(
    `systemctl list-unit-files --quiet ${shellArgumentFactory(/\.[a-z]+$/.test(unit) ? unit : `${unit}.service`)}`,
    {
      silent: true,
      silentOnError: true,
      disableLog: true,
    },
  ).code === 0;

/**
 * Inserts an iptables rule at the head of a chain, unless the chain holds it. A host without iptables keeps
 * going with a warning; a failed insertion fails.
 * @param {string} chain - Such as `INPUT` or `FORWARD`.
 * @param {string[]} rule - The rule specification, one argument per element.
 * @returns {boolean} True when the rule was inserted.
 * @memberof HostTooling
 */
const ensureIptablesRule = (chain, rule) => {
  if (shellExec('command -v iptables', { silent: true, silentOnError: true, disableLog: true }).code !== 0) {
    logger.warn(`iptables is not installed; the ${chain} rule is not set.`, { rule: rule.join(' ') });
    return false;
  }
  const privileged = `sets an iptables ${chain} rule of the host`;
  const present = shellExec(`iptables -C ${quoted([chain, ...rule])}`, {
    silent: true,
    silentOnError: true,
    privileged,
  });
  if (present.code === 0) return false;
  shellExec(`iptables -I ${quoted([chain, '1', ...rule])}`, { privileged });
  return true;
};

/**
 * Updates the base packages of a Rocky Linux host with `packages/underpost-cli/scripts/rocky-setup.sh`: the packages
 * of {@link rockyHostPackages}.
 * @param {{underpostRoot: string, dev?: boolean}} options - `dev` adds the Development Tools group.
 * @memberof HostTooling
 */
const updateHostPackages = ({ underpostRoot, dev = false }) =>
  shellExec(
    [
      'bash',
      shellArgumentFactory(nodePath.join(underpostRoot, 'scripts/rocky-setup.sh')),
      ...(dev ? ['--install-dev'] : []),
      '--',
      ...rockyHostPackages().map(shellArgumentFactory),
    ].join(' '),
    { privileged: 'updates the base packages of the host' },
  );

/**
 * Installs a binary for every user of the host, in {@link BINARY_DIRECTORY} and linked from
 * {@link BINARY_LINK_DIRECTORY}.
 * @param {string} source - The binary.
 * @param {string} name - Its command name.
 * @memberof HostTooling
 */
const installHostBinary = (source, name) => {
  const target = nodePath.join(BINARY_DIRECTORY, name);
  installHostFile({ source, target, mode: '0755' });
  linkHostPath(target, nodePath.join(BINARY_LINK_DIRECTORY, name), {
    reason: `links ${name} for every user of the host`,
  });
};

/** What the installed binary of a release reports, or '' when it is missing. */
const reportedVersion = (name, release) =>
  shellExec(quoted([nodePath.join(BINARY_DIRECTORY, name), ...release.versionArgs]), {
    stdout: true,
    silent: true,
    silentOnError: true,
    disableLog: true,
  }).trim();

/**
 * Installs the pinned release binary of a tool, unless the installed one already reports its version.
 * @throws {Error} When the download does not match its pin, or the installed binary does not report its version.
 */
const installRelease = (name, { release }, arch) => {
  if (reportedVersion(name, release).includes(release.version))
    return logger.info(`${name} ${release.version} is installed.`);
  if (!release.sha256[arch]) throw new Error(`${name} ${release.version} has no SHA-256 pin for ${arch}`);
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), `underpost-${name}-`));
  try {
    const download = nodePath.join(scratch, 'download');
    shellExec(`curl -fsSL --retry 3 -o ${quoted([download, release.url(arch)])}`);
    // A dry run elides the download, and the install with it.
    if (!fs.existsSync(download)) return;
    const digest = createHash('sha256').update(fs.readFileSync(download)).digest('hex');
    if (digest !== release.sha256[arch])
      throw new Error(`${release.url(arch)} has SHA-256 ${digest}, and the pin is ${release.sha256[arch]}`);
    if (release.member) shellExec(`tar -xzf ${quoted([download, '-C', scratch])}`);
    installHostBinary(release.member ? nodePath.join(scratch, release.member(arch)) : download, name);
  } finally {
    fs.removeSync(scratch);
  }
  const reported = reportedVersion(name, release);
  if (!reported.includes(release.version))
    throw new Error(`${name} is installed, and it reports '${reported}' instead of ${release.version}`);
  logger.info(`${name} ${release.version} installed.`, { reported });
};

/** The packages whose version a node pins to the cluster it joins. */
const PINNED_PACKAGES = Object.freeze({
  kubernetesVersion: ['kubelet', 'kubeadm', 'kubectl'],
  crioVersion: ['cri-o'],
});

/** The minor release of a `1.<minor>.<patch>` version. */
const minorOf = (version) => `v${version}`.split('.').slice(0, 2).join('.');

/**
 * The exact package versions of `--kubernetes-version` and `--crio-version`, by package name. Both pins are of one
 * minor release: the Kubernetes and CRI-O repositories of that release serve them.
 * @param {{kubernetesVersion?: string, crioVersion?: string}} versions
 * @returns {Object<string, string>}
 * @memberof HostTooling
 */
const packagePinsOf = (versions = {}) => {
  const pins = {};
  for (const [option, names] of Object.entries(PINNED_PACKAGES)) {
    const version = `${versions[option] ?? ''}`.trim();
    if (!version) continue;
    if (!/^1\.[0-9]{1,2}\.[0-9]{1,3}$/.test(version))
      throw new Error(`[host-tooling] ${option} ${version} is no 1.<minor>.<patch> release`);
    for (const name of names) pins[name] = version;
  }
  const minors = [...new Set(Object.values(pins).map(minorOf))];
  if (minors.length > 1) throw new Error(`[host-tooling] the pins are of ${minors.join(' and ')}, not of one minor`);
  return pins;
};

/** The Kubernetes minor release of the pins, or {@link KUBERNETES_MINOR} without one. */
const pinnedMinorOf = (pins = {}) => {
  const pinned = pins.kubelet ?? pins['cri-o'];
  return pinned ? minorOf(pinned) : KUBERNETES_MINOR;
};

/**
 * Installs one tool of {@link HOST_TOOLS}. Each step is idempotent, and a failed step fails the install.
 * @param {string} name - Tool name.
 * @param {{arch?: string, pins?: Object<string, string>}} [options] - The `amd64` or `arm64` alias of the host
 *   architecture, for a tool with a release binary, and the version of each pinned package ({@link packagePinsOf}).
 * @memberof HostTooling
 */
const installHostTool = (name, { arch = '', pins = {} } = {}) => {
  const tool = HOST_TOOLS[name];
  if (!tool) throw new Error(`Unknown host tool: ${name}`);
  logger.info(`Installing ${name}...`);
  const repositories = { ...HOST_REPOSITORIES, ...kubernetesRepositoriesOf(pinnedMinorOf(pins)) };
  for (const id of tool.repositories ?? []) {
    const repository = repositories[id];
    writeHostFile({
      target: repository.path,
      content:
        repository.content ??
        shellExec(`curl -fsSL ${shellArgumentFactory(repository.url)}`, { stdout: true, silent: true }),
    });
  }
  if (tool.repositoryPackage)
    shellExec(`dnf -y install ${quoted([tool.repositoryPackage])}`, {
      privileged: `adds the package repository of ${name}`,
    });
  if (tool.packages) {
    const unexcluded = (tool.repositories ?? []).filter((id) => repositories[id].exclude);
    const packages = tool.packages.map((name) => (pins[name] ? `${name}-${pins[name]}` : name));
    shellExec(`dnf -y install ${quoted([...unexcluded.map((id) => `--disableexcludes=${id}`), ...packages])}`, {
      privileged: `installs the ${name} packages`,
    });
  }
  for (const [target, content] of Object.entries(tool.files ?? {})) writeHostFile({ target, content });
  if (tool.release) installRelease(name, tool, arch);
  for (const unit of tool.services ?? []) controlHostService('enable --now', unit);
};

/**
 * Removes one tool of {@link HOST_TOOLS}: its services, packages, files, repositories and release binary.
 * An absent part is skipped, so a removal reruns safely.
 * @param {string} name - Tool name.
 * @memberof HostTooling
 */
const uninstallHostTool = (name) => {
  const tool = HOST_TOOLS[name];
  if (!tool) throw new Error(`Unknown host tool: ${name}`);
  logger.info(`Removing ${name}...`);
  for (const unit of tool.services ?? []) if (hostServiceExists(unit)) controlHostService('disable --now', unit);
  if (tool.packages)
    shellExec(`dnf -y remove ${quoted(tool.packages)}`, { privileged: `removes the ${name} packages` });
  const reason = `removes the ${name} configuration of the host`;
  for (const target of Object.keys(tool.files ?? {})) removeHostPath(target, { reason });
  for (const id of tool.repositories ?? []) removeHostPath(HOST_REPOSITORIES[id].path, { reason });
  if (tool.release)
    for (const directory of [BINARY_LINK_DIRECTORY, BINARY_DIRECTORY])
      removeHostPath(nodePath.join(directory, name), { reason: `removes the ${name} binary` });
};

/** The timezone of a host when neither the caller nor the host store names one. */
const DEFAULT_TIMEZONE = 'America/New_York';

/**
 * Sets the timezone of this host: the one given, else `TIME_ZONE` of the host store or the environment.
 * @param {{timezone?: string, store?: {get: Function}}} [params]
 * @returns {string} The timezone set.
 * @memberof HostTooling
 */
const setHostTimezone = ({ timezone = '', store } = {}) => {
  const zone =
    timezone || store?.get('TIME_ZONE', undefined, { disableLog: true }) || process.env.TIME_ZONE || DEFAULT_TIMEZONE;
  if (!/^[A-Za-z0-9_+-]+(\/[A-Za-z0-9_+-]+)*$/.test(zone)) throw new Error(`Not a timezone: ${zone}`);
  shellExec(`timedatectl set-timezone ${shellArgumentFactory(zone)}`, { privileged: 'sets the timezone of the host' });
  return zone;
};

export {
  controlHostService,
  DEFAULT_TIMEZONE,
  DOCKER_PRIVILEGE,
  ensureIptablesRule,
  HOST_REPOSITORIES,
  HOST_TOOLS,
  hostServiceExists,
  hostToolsFor,
  installHostBinary,
  installHostTool,
  KUBERNETES_MINOR,
  kubernetesRepositoriesOf,
  packagePinsOf,
  setHostTimezone,
  uninstallHostTool,
  updateHostPackages,
};
