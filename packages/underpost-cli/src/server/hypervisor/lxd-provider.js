/**
 * The LXD provider: the host, the VM network and the VMs of a hypervisor, and the scripts that run in a guest. Each
 * step reads the live state first, so it repeats safely. The VMs, their images, volumes and profile are in the LXD
 * project of the topology, and no step changes another project. No step changes the resources of a VM that exists.
 * @module packages/underpost-cli/src/server/hypervisor/lxd-provider.js
 * @namespace LxdProvider
 */

import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import nodePath from 'node:path';
import os from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { shellArgumentFactory } from '@underpostnet/runtime/process';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { DIAGNOSTICS } from '../auth/executor-actions.js';
import { controlHostService, installHostTool } from '../ops/host-tooling.js';
import { cidrContains } from '../provisioning/management-address.js';
import { LXD_API_PORT, VM_PROJECT } from './hypervisor-profile.js';
import { CLI_ROOT } from '../runtime/environment.js';
import { runCommand, shellExec, writeHostFile } from '../runtime/process.js';
import { sizeText, watched } from '../runtime/progress.js';

const logger = loggerFactory(import.meta);

const ADMIN_PROFILE = 'admin-profile';
const BRIDGE_NETWORK = 'lxdbr0';

/** The storage pool that the admin profile names. */
const STORAGE_POOL = 'local';

/** The LXD project of the bridge, which the VMs of all projects share. */
const HOST_PROJECT = 'default';

/** Where snapd links the commands of its snaps. A Rocky host has no /snap. */
const SNAP_PATHS = Object.freeze(['/var/lib/snapd/snap/bin', '/snap/bin']);

/** The key of an instance that names the hypervisor whose topology plan made it. */
const OWNER_KEY = 'user.underpost.hypervisor';

/** Where the LXD snap writes the files of an image while it downloads it. */
const IMAGE_STORE = '/var/snap/lxd/common/lxd/images';

/** The unit and the packet rules of the VM network of a hypervisor. */
const VM_NETWORK_UNIT = 'underpost-vm-network.service';
const VM_NETWORK_UNIT_PATH = `/etc/systemd/system/${VM_NETWORK_UNIT}`;
const VM_NETWORK_RULES_PATH = '/etc/underpost/vm-network.nft';

/** Who reads this host through the LXD API: the name of its identity and of its group, and the rights of that group. */
const LXD_READERS = Object.freeze({
  maas: {
    description: 'MAAS reads this host',
    permissions: [{ entity_type: 'server', url: '/1.0', entitlement: 'viewer' }],
  },
  prometheus: {
    description: 'Prometheus reads the metrics of the VMs',
    // LXD refuses a right on a project that the group cannot view. `can_view` shows no instance of the project.
    permissions: ['can_view', 'can_view_metrics'].map((entitlement) => ({
      entity_type: 'project',
      url: `/1.0/projects/${VM_PROJECT}`,
      entitlement,
    })),
  },
});

/** The rights of a group in one order: LXD returns them in any order. */
const sortedRights = (permissions) => permissions.toSorted((a, b) => a.entitlement.localeCompare(b.entitlement));

/** The type of a TLS identity that has the rights of its groups. */
const GROUP_IDENTITY = 'Client certificate';

/** The networks of a LAN, a tunnel or a host. A download comes from another network. */
const PRIVATE_NETWORKS = Object.freeze(['10.0.0.0/8', '127.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16']);

const MINUTE = 60 * 1000;
/** The limit of a command that reads or changes the LXD daemon. */
const COMMAND_LIMIT_MS = 5 * MINUTE;
/** The limit of a guest script, which installs packages, and of an image download. */
const GUEST_LIMIT_MS = 45 * MINUTE;
const IMAGE_LIMIT_MS = 90 * MINUTE;
/** The limit of the first boot of a VM until its agent answers. */
const AGENT_LIMIT_MS = 5 * MINUTE;
/** The time between two lines of an image download. */
const DOWNLOAD_STATUS_MS = 15 * 1000;

const refusal = (message) => Object.assign(new Error(`[lxd] ${message}`), { expected: true });

/** The environment of an LXD command: the PATH of a root request holds no snap directory. */
const snapEnvironment = () => ({ ...process.env, PATH: [process.env.PATH, ...SNAP_PATHS].join(':') });

/** The path of a command of the LXD snap. */
const snapCommand = (name) =>
  SNAP_PATHS.map((directory) => nodePath.join(directory, name)).find((file) => fs.existsSync(file)) ??
  nodePath.join(SNAP_PATHS.at(-1), name);

/**
 * Runs `lxc` in a project, the one of the topology by default and the current one for ''. Its standard input is closed:
 * `lxc` reads its configuration from an open one.
 */
const lxc = (args, { project = VM_PROJECT, ...options } = {}) =>
  runCommand('lxc', [...(project ? ['--project', project] : []), ...args], {
    env: snapEnvironment(),
    timeoutMs: COMMAND_LIMIT_MS,
    silent: true,
    ...options,
  });

/**
 * A root command in a VM of the topology, for a caller that cannot await.
 * @param {string} vm
 * @param {string[]} argv
 * @returns {{argv: string[], env: object}}
 * @memberof LxdProvider
 */
const machineCommand = (vm, argv) => ({
  argv: ['lxc', '--project', VM_PROJECT, 'exec', vm, '--', ...argv],
  env: snapEnvironment(),
});

const lxcJson = async (args, options) =>
  JSON.parse((await lxc([...args, '--format', 'json'], options)).stdout.trim() || '[]') ?? [];

/** One request to the API of LXD. `lxc query` refuses a project option. */
const lxdApi = async (method, path, data) => {
  const body = data ? ['--data', JSON.stringify(data)] : [];
  const { stdout } = await lxc(['query', '--request', method, ...body, path], { project: '' });
  return JSON.parse(stdout.trim() || '[]') ?? [];
};

/**
 * Runs a script of this package as root in a VM. A secret goes through `input`, never through `args`. The standard error
 * of a script is its log, which is copied as it arrives; its standard output is its answer.
 * @param {{vm: string, script: string, args?: string[], env?: Record<string, string>, input?: string,
 *   project?: string}} params - `project`: see {@link lxc}.
 * @returns {Promise<string>} Its standard output.
 * @memberof LxdProvider
 */
const guestScript = async ({ vm, script, args = [], env = {}, input = '', project }) => {
  const text = fs.readFileSync(nodePath.join(CLI_ROOT, 'scripts', script), 'utf8');
  const variables = Object.entries(env).flatMap(([name, value]) => ['--env', `${name}=${value}`]);
  const { stdout } = await lxc(['exec', vm, ...variables, '--', 'bash', '-c', text, script, ...args], {
    project,
    input,
    timeoutMs: GUEST_LIMIT_MS,
    onOutput: (stream, chunk) => stream === 'stderr' && process.stderr.write(chunk),
    // The text of the script is no part of an error.
    disableLog: true,
  }).catch((error) => {
    throw refusal(
      `${script} ${args[0] ?? ''} failed in ${vm}: ${`${error.stderr || `exit ${error.code}`}`.trim().slice(-600)}`,
    );
  });
  return stdout;
};

/** The hardware of a VM, as the `hardware` diagnostic prints it. */
const guestHardware = async (vm) =>
  (await lxc(['exec', vm, '--', 'bash', '-c', DIAGNOSTICS.hardware], { disableLog: true })).stdout;

/** The JSON that a guest script prints on its last line. */
const guestAnswer = async (params) => JSON.parse((await guestScript(params)).trim().split('\n').at(-1));

/** Runs the one K3s setup in a VM. */
const guestK3s = (params) => guestScript({ script: 'k3s-node-setup.sh', ...params });

/** The role, release, service and cluster of K3s in a VM. */
const k3sStatus = (vm) => guestAnswer({ vm, script: 'k3s-node-setup.sh', args: ['status'] });

/** The join token of 15 minutes that a server VM makes for one agent. */
const issueToken = async ({ server, agent, project }) =>
  (await guestK3s({ vm: server, args: ['token', `--agent=${agent}`], project })).trim().split('\n').at(-1);

const UNITS = Object.freeze({ '': 1, MB: 1e6, GB: 1e9, MiB: 2 ** 20, GiB: 2 ** 30 });
const bytesOf = (size) => {
  const [, number, unit] = /^(\d+)\s*([A-Za-z]*)$/.exec(`${size ?? ''}`) ?? [];
  return number && UNITS[unit] ? Number(number) * UNITS[unit] : 0;
};

/** What the topology compares of one LXD instance. */
const instanceOf = ({ name, status, config = {}, expanded_config = {}, expanded_devices = {}, state }) => ({
  name,
  status,
  owner: config[OWNER_KEY] ?? '',
  uuid: config['volatile.uuid'] ?? '',
  macAddress: expanded_devices.eth0?.hwaddr ?? config['volatile.eth0.hwaddr'] ?? '',
  image: config['volatile.base_image'] ?? '',
  cpus: Number(expanded_config['limits.cpu']) || 0,
  memoryMiB: Math.floor(bytesOf(expanded_config['limits.memory']) / 2 ** 20),
  diskGiB: Math.floor(bytesOf(expanded_devices.root?.size) / 2 ** 30),
  diskUsedGiB: Math.floor((state?.disk?.root?.usage ?? 0) / 2 ** 30),
});

/** The VMs of the topology project. */
const virtualMachines = async () =>
  (await lxcJson(['list'])).filter(({ type }) => type === 'virtual-machine').map(instanceOf);

const findProject = async (project) =>
  (await lxcJson(['project', 'list'], { project: HOST_PROJECT })).find(({ name }) => name === project);

const hasPool = async () =>
  (await lxcJson(['storage', 'list'], { project: HOST_PROJECT })).find(({ name }) => name === STORAGE_POOL);

/** The custom volumes of the topology project that no instance uses. The root disk of a VM is no custom volume. */
const unusedVolumes = async () =>
  (await lxcJson(['storage', 'volume', 'list', STORAGE_POOL]))
    .filter(({ type, used_by: users }) => type === 'custom' && !users?.length)
    .map(({ name }) => name);

/** The digests of the images of the topology project. */
const heldImages = async () => (await lxcJson(['image', 'list'])).map(({ fingerprint }) => fingerprint);

/** The VMs, the images and the leftover volumes of the topology project, and the instances of each other project. */
const lxdState = async () => {
  const all = await lxcJson(['list', '--all-projects'], { project: '' });
  const held = await findProject(VM_PROJECT);
  return {
    instances: all.filter(({ type, project }) => type === 'virtual-machine' && project === VM_PROJECT).map(instanceOf),
    images: held ? await heldImages() : [],
    volumes: held && (await hasPool()) ? await unusedVolumes() : [],
    others: all
      .filter(({ project }) => project !== VM_PROJECT)
      .map((instance) => ({ instance: instanceOf(instance), project: instance.project }))
      .map(({ instance: { name, status, memoryMiB }, project }) => ({ project, name, status, memoryMiB })),
  };
};

/** The version of the LXD snap; '' when this host has none. */
const lxdVersion = async () => {
  const { stdout } = await runCommand('snap', ['list'], { silent: true, silentOnError: true }).catch(() => ({
    stdout: '',
  }));
  const row = stdout.split('\n').find((line) => /^lxd\s/.test(line));
  return row ? row.split(/\s+/)[1] : '';
};

/**
 * The network link of the default route.
 * @param {{routes?: string, devices?: string}} [params] - `routes`: the IPv4 route table of the kernel; `devices`: the
 *   directory of the network interfaces.
 * @returns {{name: string, gateway: string, mbit: number, usbMbit: number}} `mbit`: the speed of the cable; `usbMbit`:
 *   the one of the USB connection of the adapter. 0 for an unknown speed, and for an adapter with no USB.
 * @memberof LxdProvider
 */
const networkLink = ({ routes = '/proc/net/route', devices = '/sys/class/net' } = {}) => {
  const [name = '', , gateway = ''] =
    fs
      .readFileSync(routes, 'utf8')
      .split('\n')
      .map((line) => line.split('\t'))
      .find((fields) => fields[1] === '00000000' && fields[7] === '00000000') ?? [];
  const speedOf = (...path) => {
    try {
      return Math.max(0, Math.floor(Number(fs.readFileSync(nodePath.join(...path, 'speed'), 'utf8'))) || 0);
    } catch {
      return 0;
    }
  };
  const device = nodePath.join(devices, name, 'device');
  return {
    name,
    gateway: (gateway.match(/../g) ?? [])
      .reverse()
      .map((octet) => parseInt(octet, 16))
      .join('.'),
    mbit: speedOf(devices, name),
    usbMbit: name && fs.existsSync(device) ? speedOf(fs.realpathSync(device), '..') : 0,
  };
};

/**
 * What a hypervisor has: its release, its capacity, its network link, its LXD version and its VMs. It changes nothing.
 * @returns {Promise<{release: string, kvm: boolean, kubeadm: boolean, cpus: number, memoryMiB: number,
 *   diskFreeGiB: number, link: object, lxd: string, instances: object[], images: string[], volumes: string[],
 *   others: object[]}>} `link`: {@link networkLink}; `others`: the instances of each other LXD project.
 * @memberof LxdProvider
 */
const hostState = async () => {
  const release = fs.readFileSync('/etc/os-release', 'utf8');
  const field = (name) => new RegExp(`^${name}="?([^"\n]*)`, 'm').exec(release)?.[1] ?? '';
  const { bavail, bsize } = fs.statfsSync('/var/lib');
  const lxd = await lxdVersion();
  return {
    release: `${field('ID')} ${field('VERSION_ID')}`,
    kvm: fs.existsSync('/dev/kvm'),
    kubeadm: fs.existsSync('/etc/kubernetes/kubelet.conf'),
    cpus: os.cpus().length,
    memoryMiB: Math.floor(os.totalmem() / 2 ** 20),
    diskFreeGiB: Math.floor((bavail * bsize) / 2 ** 30),
    link: networkLink(),
    lxd,
    ...(lxd ? await lxdState() : { instances: [], images: [], volumes: [], others: [] }),
  };
};

/**
 * Installs snapd and the LXD snap. A host that has the snap keeps it, and downloads nothing.
 * @returns {Promise<void>}
 * @memberof LxdProvider
 */
const installLxd = async () => {
  if (await lxdVersion()) return logger.info('LXD snap is already installed; skipping.');
  installHostTool('snapd');
  shellExec('snap wait system seed.loaded', { privileged: 'waits for the first setup of snapd' });
  shellExec('snap install lxd', { privileged: 'installs the LXD snap' });
};

/** Keeps the host awake: a closed lid never suspends it, and its VMs and its link stay up. */
const keepAwake = () =>
  shellExec('systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target', {
    privileged: 'keeps a hypervisor awake',
  });

/**
 * Installs and starts the LXD daemon, and makes the project of the topology. The project has its own images, volumes and
 * profiles, and shares the networks of the default project. The download limit is active before the first download.
 * @param {{network: object}} params - `network`: `vmNetworkOf` of the topology.
 * @returns {Promise<{version: string, project: string}>}
 * @memberof LxdProvider
 */
const ensureDaemon = async ({ network }) => {
  keepAwake();
  await ensureNetworkUnit(network);
  await installLxd();
  await runCommand(snapCommand('lxd'), ['waitready', '--timeout=120'], {
    silent: true,
    timeoutMs: COMMAND_LIMIT_MS,
    privileged: 'waits for the LXD daemon of the host',
  });
  if (!(await findProject(VM_PROJECT))) await lxc(['project', 'create', VM_PROJECT], { project: HOST_PROJECT });
  return { version: await lxdVersion(), project: VM_PROJECT };
};

/**
 * Makes the storage pool of the VMs when the host has none of that name, and drops the images of earlier plans from the
 * topology project. A pool that exists stays as it is, and a VM does not need its image after its creation.
 * @param {{image: {fingerprint: string}}} params - `image`: the image of the plan, which stays.
 * @returns {Promise<{pool: string, driver: string, created: boolean, droppedImages: string[]}>}
 * @memberof LxdProvider
 */
const ensureStorage = async ({ image }) => {
  const held = await hasPool();
  // The kernel of Rocky Linux has no ZFS module: the files of the pool are on the file system of the host.
  if (!held) await lxc(['storage', 'create', STORAGE_POOL, 'dir'], { project: HOST_PROJECT });
  const droppedImages = (await heldImages()).filter((fingerprint) => fingerprint !== image.fingerprint);
  for (const fingerprint of droppedImages) await lxc(['image', 'delete', fingerprint]);
  return { pool: STORAGE_POOL, driver: held?.driver ?? 'dir', created: !held, droppedImages };
};

/** Loads the admin profile, whose VMs never start with the host. It needs the pool and the bridge that it names. */
const ensureProfile = async () => {
  const profiles = await lxcJson(['profile', 'list']);
  if (!profiles.some(({ name }) => name === ADMIN_PROFILE)) await lxc(['profile', 'create', ADMIN_PROFILE]);
  await lxc(['profile', 'edit', ADMIN_PROFILE], {
    input: fs.readFileSync(nodePath.join(CLI_ROOT, 'manifests', 'lxd', 'lxd-admin-profile.yaml'), 'utf8'),
  });
};

/**
 * The settings of the VM bridge. LXD serves no DHCP and no DNS on it, so it does not collide with the services of a
 * MAAS host. Their order matters on a bridge that exists: no DNS port opens before the subnet.
 * @param {{gateway: string, nat: boolean}} params - `gateway`: the address of the bridge with its prefix.
 * @returns {Record<string, string>}
 * @memberof LxdProvider
 */
const bridgeSettingsOf = ({ gateway, nat }) => ({
  'ipv4.dhcp': 'false',
  'dns.mode': 'none',
  'raw.dnsmasq': 'port=0',
  'ipv6.address': 'none',
  'ipv4.address': gateway,
  'ipv4.nat': `${nat}`,
  'ipv4.firewall': 'true',
});

/** Adds an entry to a zone of firewalld, the default zone for ''. A host without firewalld keeps going. */
const ensureZoneEntry = ({ zone, kind, value }) => {
  const where = zone ? `the ${zone} firewalld zone` : 'the default firewalld zone';
  if (shellExec('command -v firewall-cmd', { silent: true, silentOnError: true, disableLog: true }).code !== 0) {
    logger.warn(`firewall-cmd is not installed; ${value} is not in ${where}.`);
    return;
  }
  const privileged = `adds ${value} to ${where}`;
  const change = (verb) =>
    `firewall-cmd --permanent ${zone ? `--zone=${zone} ` : ''}--${verb}-${kind}=${shellArgumentFactory(value)}`;
  if (shellExec(change('query'), { silent: true, silentOnError: true, privileged }).code === 0) return;
  shellExec(change('add'), { privileged });
  shellExec('firewall-cmd --reload', { privileged });
};

/** Puts an interface or a source network in the trusted zone of firewalld. */
const ensureTrusted = (kind, value) => ensureZoneEntry({ zone: 'trusted', kind, value });

/** Takes the VM subnets that no route names out of the trusted zone. */
const dropTrustedSubnets = ({ supernet, routes }) => {
  const privileged = 'reads and trims the VM subnets of the trusted firewalld zone';
  const listed = shellExec('firewall-cmd --permanent --zone=trusted --list-sources', {
    silent: true,
    silentOnError: true,
    privileged,
  });
  const stale = `${listed.code === 0 ? listed.stdout : ''}`
    .split(/\s+/)
    .filter(
      (source) => cidrContains(supernet, source.split('/')[0]) && !routes.some(({ subnet }) => subnet === source),
    );
  for (const source of stale)
    shellExec(`firewall-cmd --permanent --zone=trusted --remove-source=${shellArgumentFactory(source)}`, {
      privileged,
    });
  if (stale.length) shellExec('firewall-cmd --reload', { privileged });
};

/**
 * The packet rules and the unit that hold the VM network over a restart of the host: a route to each other VM subnet,
 * the address translation of what leaves the VM network, and the limit of the internet downloads of the host with its
 * VMs. Traffic between VM subnets keeps its addresses. The limit drops TCP packets above its rate, so each sender slows
 * down; the LAN and the UDP packets of the tunnels have no limit.
 * @param {{subnet: string, supernet: string, downloadLimitMbit: number,
 *   routes: Array<{subnet: string, via: string}>}} network
 * @returns {{rules: string, unit: string}}
 * @memberof LxdProvider
 */
const vmNetworkFilesOf = ({ subnet, supernet, downloadLimitMbit, routes }) => ({
  rules: `# Generated by underpost. Do not edit by hand.
table inet underpost_vm
delete table inet underpost_vm
table inet underpost_vm {
  chain postrouting {
    type nat hook postrouting priority srcnat; policy accept;
    ip saddr ${subnet} ip daddr != ${supernet} masquerade
  }
  chain download {
    type filter hook prerouting priority filter; policy accept;
    ip saddr { ${PRIVATE_NETWORKS.join(', ')} } accept
    ip6 saddr != 2000::/3 accept
    meta l4proto tcp limit rate over ${downloadLimitMbit * 125000} bytes/second burst ${downloadLimitMbit * 125000} bytes drop
  }
}
`,
  unit: `# Generated by underpost. Do not edit by hand.
[Unit]
Description=Routes, address translation and download limit of the LXD VM network
Wants=network-online.target
After=network-online.target firewalld.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f ${VM_NETWORK_RULES_PATH}
${routes.map(({ subnet: remote, via }) => `ExecStart=/usr/sbin/ip route replace ${remote} via ${via}\nExecStop=-/usr/sbin/ip route del ${remote} via ${via}\n`).join('')}ExecStop=-/usr/sbin/nft delete table inet underpost_vm

[Install]
WantedBy=multi-user.target
`,
});

/** Brings the files and the unit of {@link vmNetworkFilesOf} to a network. It needs no LXD. */
const ensureNetworkUnit = async (network) => {
  const { rules, unit } = vmNetworkFilesOf(network);
  const current = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
  const changed = current(VM_NETWORK_UNIT_PATH) !== unit || current(VM_NETWORK_RULES_PATH) !== rules;
  if (changed) {
    // The stop runs the unit that is loaded now: it removes the routes that the new one does not have.
    if (current(VM_NETWORK_UNIT_PATH)) controlHostService('stop', VM_NETWORK_UNIT);
    writeHostFile({ target: VM_NETWORK_RULES_PATH, content: rules });
    writeHostFile({ target: VM_NETWORK_UNIT_PATH, content: unit });
    controlHostService('daemon-reload');
  }
  controlHostService('enable --now', VM_NETWORK_UNIT);
  // A new start of the network connection drops the routes of the unit.
  for (const { subnet: remote, via } of network.routes) {
    const { stdout } = await runCommand('ip', ['-4', 'route', 'show', remote], { silent: true, disableLog: true });
    if (!stdout.includes(`via ${via} `)) controlHostService('restart', VM_NETWORK_UNIT);
  }
  return changed;
};

/**
 * Brings the bridge, the routes, the packet rules and the firewall zone of the VM network to its declaration.
 * @param {object} network - `vmNetworkOf` of the topology.
 * @returns {Promise<{bridge: string, subnet: string, routes: object[], changed: boolean}>}
 * @memberof LxdProvider
 */
const ensureNetwork = async (network) => {
  const { subnet, gateway, routes } = network;
  const settings = bridgeSettingsOf({ gateway: `${gateway}/${subnet.split('/')[1]}`, nat: false });
  const shared = { project: HOST_PROJECT };
  const held = (await lxcJson(['network', 'list'], shared)).find(({ name }) => name === BRIDGE_NETWORK);
  if (held) {
    for (const [key, value] of Object.entries(settings))
      if (held.config?.[key] !== value) await lxc(['network', 'set', BRIDGE_NETWORK, `${key}=${value}`], shared);
  } else
    await lxc(
      ['network', 'create', BRIDGE_NETWORK, ...Object.entries(settings).map(([key, value]) => `${key}=${value}`)],
      shared,
    );
  ensureTrusted('interface', BRIDGE_NETWORK);
  for (const { subnet: remote } of routes) ensureTrusted('source', remote);
  dropTrustedSubnets(network);
  return { bridge: BRIDGE_NETWORK, subnet, routes, changed: await ensureNetworkUnit(network) };
};

/**
 * Lets one of {@link LXD_READERS} read this host: MAAS shows the VMs, and Prometheus gets their metrics. Neither can
 * start, stop or delete a VM. An identity of the reader with other rights or another certificate is replaced. The
 * firewall opens the API for the address of the reader.
 * @param {{reader: string, certificate: string, source: string, address: string}} params - `reader`: a name of
 *   {@link LXD_READERS}; `certificate`: its PEM client certificate; `source`: its address; `address`: the management
 *   address of this host.
 * @returns {Promise<{project: string, endpoint: string, authority: string}>} `authority`: the PEM certificate of the
 *   API.
 * @memberof LxdProvider
 */
const ensureReader = async ({ reader, certificate, source, address }) => {
  const group = LXD_READERS[reader];
  const held = (await lxdApi('GET', '/1.0/auth/groups?recursion=1')).find(({ name }) => name === reader);
  if (!held) await lxdApi('POST', '/1.0/auth/groups', { name: reader, ...group });
  else if (!isDeepStrictEqual(sortedRights(held.permissions), sortedRights(group.permissions)))
    await lxdApi('PUT', `/1.0/auth/groups/${reader}`, group);

  const digest = new X509Certificate(certificate).fingerprint256.replaceAll(':', '').toLowerCase();
  const isReader = ({ id, type, groups }) =>
    id === digest && type === GROUP_IDENTITY && isDeepStrictEqual(groups, [reader]);
  const identities = (await lxdApi('GET', '/1.0/auth/identities/tls?recursion=1')).filter(
    ({ id, name }) => id === digest || name === reader,
  );
  // LXD deletes an identity with no groups through its certificate only.
  for (const { id, type } of identities.filter((identity) => !isReader(identity)))
    await lxdApi('DELETE', `${type === GROUP_IDENTITY ? '/1.0/auth/identities/tls' : '/1.0/certificates'}/${id}`);
  if (!identities.some(isReader))
    await lxdApi('POST', '/1.0/auth/identities/tls', { name: reader, certificate, groups: [reader] });

  const shared = { project: HOST_PROJECT };
  const endpoint = `${address}:${LXD_API_PORT}`;
  const { stdout } = await lxc(['config', 'get', 'core.https_address'], shared);
  if (stdout.trim() !== endpoint) await lxc(['config', 'set', `core.https_address=${endpoint}`], shared);
  ensureZoneEntry({
    zone: '',
    kind: 'rich-rule',
    value: `rule family="ipv4" source address="${source}" port port="${LXD_API_PORT}" protocol="tcp" accept`,
  });
  const { environment } = await lxdApi('GET', '/1.0');
  return { project: VM_PROJECT, endpoint, authority: environment.certificate };
};

/** Waits until the agent of a VM answers. */
const waitForAgent = async (vm, { limitMs = AGENT_LIMIT_MS, pollMs = 3000 } = {}) => {
  const started = Date.now();
  while ((await lxc(['exec', vm, '--', 'true'], { silentOnError: true })).code !== 0) {
    if (Date.now() - started >= limitMs) throw refusal(`the agent of ${vm} does not answer after ${limitMs / 1000} s`);
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
};

/**
 * The bytes of an image that LXD holds in its store, complete or not. `lxc` shows its progress in a terminal only.
 * @param {string} fingerprint
 * @param {string} [store]
 * @returns {number} 0 when the store holds no file of the image.
 * @memberof LxdProvider
 */
const storedImageBytes = (fingerprint, store = IMAGE_STORE) =>
  (fs.existsSync(store) ? fs.readdirSync(store) : [])
    .filter((name) => name.startsWith(fingerprint))
    .reduce((sum, name) => sum + (fs.statSync(nodePath.join(store, name), { throwIfNoEntry: false })?.size ?? 0), 0);

/** Downloads the image of a plan, and shows what arrived while it runs. */
const downloadImage = ({ serial, fingerprint }) => {
  let held = 0;
  const show = () => {
    const bytes = storedImageBytes(fingerprint);
    const rate = (Math.max(bytes - held, 0) * 1000) / DOWNLOAD_STATUS_MS;
    held = bytes;
    logger.info(`[lxd] image ${serial}: ${sizeText(bytes)} received, ${sizeText(rate)}/s`);
  };
  logger.info(`[lxd] downloads the VM image ${serial}`);
  const copy = lxc(['image', 'copy', `images:${fingerprint}`, 'local:', '--vm'], { timeoutMs: IMAGE_LIMIT_MS });
  return watched(copy, show, DOWNLOAD_STATUS_MS).catch((error) => {
    const reason = `${error.stderr || error.message}`.trim().slice(-300);
    throw refusal(
      /not find|not (be )?found/i.test(reason)
        ? `the image ${serial} of the plan is not available: ${reason}. The image server keeps the images of some days: ` +
            'make a new plan with --topology-plan'
        : `the download of the image ${serial} stopped: ${reason}. Check the link and the DNS of this host, then run the ` +
            'same command again',
    );
  });
};

/**
 * Makes a VM of a plan when it does not exist, starts it when it is stopped and waits for its agent. A VM of that name
 * which no plan of this host made is refused.
 * @param {{machine: object, image: {fingerprint: string}, owner: string}} params - `owner`: the node id of this host.
 * @returns {Promise<{id: string, uuid: string, image: string, created: boolean}>}
 * @memberof LxdProvider
 */
const ensureMachine = async ({ machine, image, owner }) => {
  const { id, cpus, memoryMiB, diskGiB } = machine;
  const find = async () => (await virtualMachines()).find(({ name }) => name === id);
  const held = await find();
  if (held && held.owner !== owner)
    throw refusal(`a VM ${id} exists that no topology plan of ${owner} made: remove or rename it first`);
  if (!held) {
    if (!(await heldImages()).includes(image.fingerprint)) await downloadImage(image);
    await lxc([
      'init',
      image.fingerprint,
      id,
      '--vm',
      '--profile',
      ADMIN_PROFILE,
      ...[`limits.cpu=${cpus}`, `limits.memory=${memoryMiB}MiB`, `${OWNER_KEY}=${owner}`].flatMap((value) => [
        '-c',
        value,
      ]),
      '-d',
      `root,size=${diskGiB}GiB`,
    ]);
  }
  if ((held?.status ?? 'Stopped') !== 'Running') await lxc(['start', id]);
  await waitForAgent(id);
  const { uuid, image: base } = await find();
  return { id, uuid, image: base, created: !held };
};

/**
 * Deletes a VM that a topology plan of this host made, with its disk. A VM that is gone already is no error.
 * @param {{vm: string, owner: string}} params - `owner`: the node id of this host.
 * @returns {Promise<{id: string, removed: boolean}>}
 * @memberof LxdProvider
 */
const removeMachine = async ({ vm, owner }) => {
  const held = (await virtualMachines()).find(({ name }) => name === vm);
  if (!held) return { id: vm, removed: false };
  if (held.owner !== owner) throw refusal(`no topology plan of ${owner} made the VM ${vm}: it stays`);
  await lxc(['delete', vm, '--force']);
  return { id: vm, removed: true };
};

/** Deletes a custom volume of the topology project that no instance uses. */
const removeVolume = async (volume) => {
  const removed = (await unusedVolumes()).includes(volume);
  if (removed) await lxc(['storage', 'volume', 'delete', STORAGE_POOL, volume]);
  return { volume, removed };
};

/** Runs the OS setup of a VM: its name, its static address, its disk and its packages. */
const setupMachine = async ({ machine: { id, address }, network }) => {
  await guestScript({
    vm: id,
    script: 'lxd-vm-setup.sh',
    env: {
      LXD_NODE_NAME: id,
      LXD_FALLBACK_IPV4_CIDR: `${address}/${network.subnet.split('/')[1]}`,
      LXD_FALLBACK_GATEWAY: network.gateway,
      LXD_FALLBACK_DNS: network.dns.join(' '),
    },
  });
  const { stdout } = await lxc(['exec', id, '--', 'ip', '-4', '-o', 'addr', 'show', 'scope', 'global']);
  if (!stdout.includes(` ${address}/`)) throw refusal(`${id} does not hold its address ${address}`);
  return { id, address };
};

/** The kubeconfig of the administrator of a K3s cluster, from its server VM. */
const clusterAccess = async (server) => JSON.parse(await guestK3s({ vm: server, args: ['access'] }));

/** The identity that a VM made for itself. */
const machineIdentity = async (vm) => ({
  id: vm,
  ...(await guestAnswer({ vm, script: 'lxd-vm-identity.sh', args: ['identity'] })),
});

/** Puts a wg-quick configuration in place in a VM and waits for the handshake with the hub. */
const ensureTunnel = async ({ vm, configuration }) => ({
  id: vm,
  ...(await guestAnswer({ vm, script: 'lxd-vm-identity.sh', args: ['tunnel'], input: configuration })),
});

/** The nodes of a K3s cluster, as its server VM reports them. */
const clusterMembers = async (server) => {
  const { stdout } = await lxc(['exec', server, '--', 'k3s', 'kubectl', 'get', 'nodes', '-o', 'json']);
  return JSON.parse(stdout).items.map(({ metadata, status }) => ({
    name: metadata.name,
    ready: status.conditions.some(({ type, status: value }) => type === 'Ready' && value === 'True'),
    address: status.addresses.find(({ type }) => type === 'InternalIP')?.address ?? '',
    version: status.nodeInfo.kubeletVersion,
  }));
};

/** Takes a node out of a cluster with its node password, so that a new VM can join with that name. */
const forgetMember = ({ server, agent }) =>
  lxc(['exec', server, '--', 'k3s', 'kubectl', 'delete', 'node', agent, '--ignore-not-found']);

/** Gives an agent its role label: the API refuses the label from the agent itself. */
const labelAgent = ({ server, agent, project }) =>
  lxc(
    [
      ...['exec', server, '--', 'k3s', 'kubectl', 'label', 'node', agent],
      ...['node-role.kubernetes.io/worker=worker', '--overwrite'],
    ],
    { project },
  );

export {
  ADMIN_PROFILE,
  BRIDGE_NETWORK,
  bridgeSettingsOf,
  clusterAccess,
  clusterMembers,
  ensureDaemon,
  ensureMachine,
  ensureNetwork,
  ensureProfile,
  ensureReader,
  ensureStorage,
  ensureTrusted,
  ensureTunnel,
  forgetMember,
  guestHardware,
  guestK3s,
  guestScript,
  hostState,
  installLxd,
  issueToken,
  k3sStatus,
  labelAgent,
  machineCommand,
  machineIdentity,
  networkLink,
  removeMachine,
  removeVolume,
  setupMachine,
  snapCommand,
  snapEnvironment,
  storedImageBytes,
  vmNetworkFilesOf,
};
