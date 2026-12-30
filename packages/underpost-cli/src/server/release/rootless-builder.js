/**
 * The rootless image builder of a private release on the control host: one Unix account with no privilege and its own
 * Podman store. Root runs each Podman command of a build as this account (`runuser`), with the capabilities of a package
 * installation only, `no-new-privileges`, resource limits and a loopback-only network namespace whose one exit is the
 * egress proxy of the release process. A build reaches no root store, socket, key or kubeconfig. The host report proves
 * this before each build.
 * @module packages/underpost-cli/src/server/release/rootless-builder.js
 * @namespace RootlessBuilder
 */

import { spawn as spawnProcess } from 'node:child_process';
import crypto from 'node:crypto';
import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'fs-extra';
import { runCommandSync } from '../runtime/process.js';
import { canonicalJson } from '../runtime/canonical-json.js';
import { hostCapacityFactory, megabytes, resourceBudgetFactory } from '../runtime/resource-governor.js';
import { startEgressProxy } from './egress-proxy.js';
import { nodePlatform } from './image-import.js';
import { SECRET_SCANNER, secretScannerVersion } from './secret-scanner.js';

/** The builder account. */
const BUILDER_ACCOUNT = 'underpost-builder';

/** The builder tree, `root:<builder group>` 0750: the builder reads it and changes only `home` and `output`. */
const BUILDER_ROOT = '/var/lib/underpost-builder';

/** The subordinate ids the builder needs: one full 16-bit range. */
const SUBORDINATE_IDS = 65536;

/** The CPU period of a build quota, in microseconds. */
const CPU_PERIOD = 100000;

/** The host lock of the builder: one image build at a time on a node. */
const BUILDER_LOCK = 'private-release-build';

/**
 * The capabilities of a build, in the user namespace of the builder: what `dnf`, `tar` and `useradd` need to write an
 * image as its root. They give no right on the host.
 */
const BUILD_CAPABILITIES = Object.freeze(['CHOWN', 'DAC_OVERRIDE', 'FOWNER', 'FSETID', 'SETFCAP', 'SETGID', 'SETUID']);

/** The name of the connected build network in the evidence: a network namespace with the loopback interface only. */
const BUILD_NETWORK = 'underpost-release';

/** The Podman network argument of that namespace: the one the egress forwarder holds. */
const BUILD_NAMESPACE = /^ns:\/proc\/\d+\/ns\/net$/;

/** The port of the egress forwarder in the build network namespace. */
const FORWARDER_PORT = 3128;

/** Starts the loopback interface of the new namespace, then the forwarder. */
const FORWARDER_PROGRAM = 'PATH="$PATH:/usr/sbin:/sbin" ip link set lo up && exec "$@"';

/** The time the egress forwarder has to listen. */
const FORWARDER_READY_MS = 15000;

/** Where a build reads the dependency cache. */
const DEPENDENCY_CACHE_MOUNT = '/opt/underpost-deps';

/** The host table whose rule drops every packet of the builder off the loopback. */
const EGRESS_TABLE = 'underpost_builder';

/**
 * The IP paths a builder must not open: the internet over IPv4 and IPv6, DNS, loopback services over TCP and UDP, and
 * the metadata endpoint. A build reaches its proxy through a Unix socket only.
 */
const EGRESS_PROBES = Object.freeze({
  ipv4: Object.freeze({ protocol: 'tcp', host: '1.1.1.1', port: 443 }),
  ipv6: Object.freeze({ protocol: 'tcp', host: '2606:4700:4700::1111', port: 443 }),
  dns: Object.freeze({ protocol: 'udp', host: '1.1.1.1', port: 53 }),
  loopbackTcp: Object.freeze({ protocol: 'tcp', host: '127.0.0.1', port: 22 }),
  loopbackUdp: Object.freeze({ protocol: 'udp', host: '127.0.0.1', port: 53 }),
  metadata: Object.freeze({ protocol: 'tcp', host: '169.254.169.254', port: 80 }),
});

/** A probe state that proves the builder cannot send: the host firewall refused it, or no route exists. */
const REFUSED_PROBE = /^(blocked|ENETUNREACH|EHOSTUNREACH|EADDRNOTAVAIL)$/;

/** The program of one probe, run as the builder: it prints `blocked` when the host firewall refuses the packet. */
const PROBE_PROGRAM = `const [protocol, host, port] = process.argv.slice(1);
const done = (state) => { process.stdout.write(state); process.exit(0); };
const refused = (error) => done(error.code === 'EPERM' ? 'blocked' : error.code || 'error');
setTimeout(() => done('timeout'), 4000);
if (protocol === 'tcp') {
  const socket = require('net').connect({ host, port: Number(port) });
  socket.on('connect', () => done('open'));
  socket.on('error', refused);
} else {
  const socket = require('dgram').createSocket(host.includes(':') ? 'udp6' : 'udp4');
  socket.send(Buffer.from([0]), Number(port), host, (error) => (error ? refused(error) : done('open')));
}`;

/** Whether the egress table refuses the IP traffic of the builder on every interface, loopback too: drop or reject. */
const refusesBuilder = (ruleset, { uid, account }) => {
  const who = `skuid (${uid}|"?${account}"?)`;
  const verdict = '(drop|reject)\\b';
  if (new RegExp(`${who} (counter )?${verdict}`).test(ruleset)) return true;
  return (
    new RegExp(`${who} oifname != "lo" .*${verdict}`).test(ruleset) &&
    new RegExp(`${who} oifname "lo" .*${verdict}`).test(ruleset)
  );
};

/** The groups that give a host privilege; the builder holds none. */
const PRIVILEGED_GROUPS = Object.freeze(['root', 'wheel', 'sudo', 'adm', 'docker', 'podman', 'libvirt', 'kvm', 'disk']);

/** What the builder must not reach: `read` it can neither read nor write (keys, kubeconfigs, root sockets), `write` it
 * can read but not change (the executor, the trust anchor, the cluster configuration). */
const PROTECTED_PATHS = Object.freeze({
  read: Object.freeze([
    '/root',
    '/etc/kubernetes/admin.conf',
    '/etc/kubernetes/super-admin.conf',
    '/etc/kubernetes/pki',
    '/run/podman/podman.sock',
    '/run/containerd/containerd.sock',
    '/var/run/crio/crio.sock',
    '/var/run/docker.sock',
  ]),
  write: Object.freeze(['/usr/local/libexec', '/etc/underpost', '/etc/kubernetes', '/etc/subuid', '/etc/subgid']),
});

/** The environment a builder command keeps: the proxy of a base image pull, never a credential. */
const KEPT_ENVIRONMENT = Object.freeze([
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
]);

/**
 * The areas of the builder tree.
 * @param {string} [root]
 * @returns {{root: string, home: string, input: string, cache: string, output: string, socket: string,
 *   forwarder: string}}
 * @memberof RootlessBuilder
 */
const builderPaths = (root = BUILDER_ROOT) => ({
  root,
  home: nodePath.join(root, 'home'),
  input: nodePath.join(root, 'input'),
  cache: nodePath.join(root, 'cache'),
  output: nodePath.join(root, 'output'),
  socket: nodePath.join(root, 'egress.sock'),
  forwarder: nodePath.join(root, 'egress-forwarder.mjs'),
});

/**
 * The account record of the builder.
 * @param {{account?: string, root?: string, run?: Function}} [params]
 * @returns {{account: string, uid: number, gid: number, home: string, root: string}}
 * @memberof RootlessBuilder
 */
const builderAccountOf = ({ account = BUILDER_ACCOUNT, root = BUILDER_ROOT, run = runCommandSync } = {}) => {
  const entry = `${run('getent', ['passwd', account], { disableLog: true, silentOnError: true }).stdout ?? ''}`.trim();
  const [, , uid, gid, , home] = entry.split(':');
  if (!entry || !/^\d+$/.test(`${uid}`)) throw new Error(`the builder account ${account} does not exist`);
  return { account, uid: Number(uid), gid: Number(gid), home, root };
};

/**
 * The argument vector of `runuser` that runs one command as the builder, with a clean environment.
 * @param {{account: string, uid: number, home: string}} builder
 * @param {string[]} argv - The command and its arguments.
 * @param {object} [env] - The environment of the caller; only the proxy variables pass.
 * @returns {string[]}
 * @memberof RootlessBuilder
 */
const asBuilderArgv = (builder, argv, env = {}) => [
  '-u',
  builder.account,
  '--',
  'env',
  '-i',
  `HOME=${builder.home}`,
  `XDG_RUNTIME_DIR=/run/user/${builder.uid}`,
  'PATH=/usr/local/bin:/usr/bin:/bin',
  ...KEPT_ENVIRONMENT.filter((name) => env[name]).map((name) => `${name}=${env[name]}`),
  ...argv,
];

/**
 * A `run` that executes every Podman command as the builder: `podman` itself, and a `bash -c` program that calls it.
 * Every other command runs as the caller. With the namespace of {@link builderEgress}, Podman itself runs there: the
 * host refuses all IP traffic of the builder, loopback too.
 * @param {{builder: object, namespace?: string, run?: Function}} params
 * @returns {Function}
 * @memberof RootlessBuilder
 */
const builderRunFactory =
  ({ builder, namespace = '', run = runCommandSync }) =>
  (command, args = [], options = {}) => {
    const podman = command === 'podman' || (command === 'bash' && args.some((arg) => /\bpodman\b/.test(`${arg}`)));
    if (!podman) return run(command, args, options);
    const { env, ...rest } = options;
    const inside = namespace ? ['podman', 'unshare', 'nsenter', `--net=${namespace.replace(/^ns:/, '')}`] : [];
    return run('runuser', asBuilderArgv(builder, [...inside, command, ...args], env ?? {}), rest);
  };

/**
 * The arguments of one rootless image build: no base image pull, {@link BUILD_CAPABILITIES} only, `no-new-privileges`,
 * the memory and CPU limits of the plan, and the network `none` or the namespace of {@link builderEgress}.
 * @param {{dockerfile: string, tag: string, context: string, resources: {memoryBytes: number, cpus: number},
 *   buildArgs?: object, network?: string, dependencyCache?: string}} params
 * @returns {string[]}
 * @memberof RootlessBuilder
 */
const rootlessBuildArgs = ({
  dockerfile,
  tag,
  context,
  buildArgs = {},
  network = 'none',
  dependencyCache = '',
  resources,
}) => {
  if (network !== 'none' && !BUILD_NAMESPACE.test(network))
    throw new Error(`a release builds on none or the namespace of its egress forwarder, not ${network}`);
  return [
    'build',
    '-f',
    dockerfile,
    '-t',
    tag,
    '--pull=never',
    '--network',
    network,
    '--cap-drop',
    'all',
    ...BUILD_CAPABILITIES.flatMap((capability) => ['--cap-add', capability]),
    '--security-opt',
    'no-new-privileges',
    '--memory',
    `${resources.memoryBytes}`,
    '--cpu-period',
    `${CPU_PERIOD}`,
    '--cpu-quota',
    `${Math.round(resources.cpus * CPU_PERIOD)}`,
    ...(dependencyCache
      ? ['--security-opt', 'label=disable', '--volume', `${dependencyCache}:${DEPENDENCY_CACHE_MOUNT}:ro`]
      : []),
    ...Object.entries(buildArgs)
      .filter(([, value]) => value !== undefined && value !== null && value !== '')
      .flatMap(([name, value]) => ['--build-arg', `${name}=${value}`]),
    context,
  ];
};

/** The kubelet removes images above 85% use of its filesystem and evicts pods below 15% free: a build leaves 15%. */
const DISK_RESERVE_SHARE = 0.15;

/**
 * What this node can give an image build now: its platform, CPUs, the memory available above the reserve of a build,
 * the free storage of the builder store, the reserve of that filesystem, and the layer cache a build can prune.
 * @param {{store: string, capacity?: object, statfs?: Function, cacheBytes?: number}} params - `store`: a path in
 *   the builder store; `cacheBytes`: {@link layerCacheBytes}.
 * @returns {{platform: string, cpus: number, availableMemoryBytes: number, reserveBytes: number, freeBytes: number,
 *   diskReserveBytes: number, cacheBytes: number}}
 * @memberof RootlessBuilder
 */
const buildCapacityOf = ({ store, capacity = hostCapacityFactory(), statfs = fs.statfsSync, cacheBytes = 0 }) => {
  const { bavail, bsize, blocks } = statfs(store);
  return {
    platform: nodePlatform(),
    cpus: capacity.cpus,
    availableMemoryBytes: capacity.availableMemoryBytes,
    reserveBytes: resourceBudgetFactory({ profile: 'build', capacity }).reserveBytes,
    freeBytes: bavail * bsize,
    diskReserveBytes: Math.ceil(blocks * bsize * DISK_RESERVE_SHARE),
    cacheBytes,
  };
};

/**
 * The bytes of the images of the builder store that no container uses: the layer cache a build prunes when the store
 * is short. It is 0 when Podman gives no count.
 * @param {{builder: object, run?: Function}} params
 * @returns {number}
 * @memberof RootlessBuilder
 */
const layerCacheBytes = ({ builder, run = runCommandSync }) => {
  try {
    const usage = JSON.parse(
      builderRunFactory({ builder, run })('podman', ['system', 'df', '--format', 'json'], {
        disableLog: true,
        silentOnError: true,
      }).stdout,
    );
    const bytes = usage.find?.(({ Type }) => Type === 'Images')?.RawReclaimable;
    return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : 0;
  } catch {
    return 0;
  }
};

/**
 * What keeps an image build from starting on a node: another platform, fewer CPUs than it asks, less memory above the
 * reserve than its container limit, or less storage above the reserve of its filesystem than it needs. The layer
 * cache counts as free: a build prunes it first when the store is short.
 * @param {{resources: {memoryBytes: number, cpus: number, diskBytes: number}, platform: string,
 *   capacity: object}} params - `capacity`: {@link buildCapacityOf}.
 * @returns {string[]}
 * @memberof RootlessBuilder
 */
const buildFitProblems = ({ resources, platform, capacity }) => {
  const problems = [];
  if (capacity.platform !== platform) problems.push(`the node builds ${capacity.platform}, not ${platform}`);
  if (capacity.cpus < resources.cpus)
    problems.push(`the node has ${capacity.cpus} CPUs, the build asks ${resources.cpus}`);
  const memory = capacity.availableMemoryBytes - capacity.reserveBytes;
  if (memory < resources.memoryBytes)
    problems.push(
      `the node has ${megabytes(Math.max(0, memory))} above its ${megabytes(capacity.reserveBytes)} reserve, ` +
        `the build needs ${megabytes(resources.memoryBytes)}`,
    );
  const cache = capacity.cacheBytes ?? 0;
  const disk = capacity.freeBytes + cache - capacity.diskReserveBytes;
  if (disk < resources.diskBytes)
    problems.push(
      `the builder store has ${megabytes(Math.max(0, disk))} above its ${megabytes(capacity.diskReserveBytes)} ` +
        `reserve${cache ? `, ${megabytes(cache)} of it in its layer cache` : ''}, ` +
        `the build needs ${megabytes(resources.diskBytes)}`,
    );
  return problems;
};

/** The first line of a command, or ''. */
const lineOf = (result) => `${result?.stdout ?? ''}`.trim().split('\n')[0] ?? '';

/**
 * The subordinate id ranges of every account in a file: `name:start:count` lines.
 * @param {string} text
 * @returns {Array<{name: string, start: number, count: number}>}
 * @memberof RootlessBuilder
 */
const subordinateRanges = (text) =>
  `${text ?? ''}`
    .split('\n')
    .map((line) => line.trim().split(':'))
    .filter(([name, start, count]) => name && /^\d+$/.test(`${start}`) && /^\d+$/.test(`${count}`))
    .map(([name, start, count]) => ({ name, start: Number(start), count: Number(count) }));

/**
 * The host report of the builder: what a build runs on, what it can reach and what it can change. Root collects it on
 * the control host.
 * @param {{builder: object, engineRoot?: string, run?: Function, readFile?: Function}} params - `engineRoot`: the
 *   control-plane checkout, which the builder must not change.
 * @returns {object}
 * @memberof RootlessBuilder
 */
const builderReport = ({ builder, engineRoot = process.cwd(), run = runCommandSync, readFile }) => {
  const quiet = { disableLog: true, silentOnError: true };
  const asBuilder = builderRunFactory({ builder, run });
  const read = readFile ?? ((path) => `${run('cat', [path], quiet).stdout ?? ''}`);
  const paths = builderPaths(builder.root);
  const info = (() => {
    try {
      return JSON.parse(asBuilder('podman', ['info', '--format', 'json'], quiet).stdout);
    } catch {
      return null;
    }
  })();
  const test = (flag, path) => run('runuser', ['-u', builder.account, '--', 'test', flag, path], quiet).code === 0;
  const owner = (path) => lineOf(run('stat', ['-c', '%u', path], quiet));
  const area = (path) => ({ path, owner: owner(path), writable: test('-w', path) });
  const controllers = read(
    `/sys/fs/cgroup/user.slice/user-${builder.uid}.slice/user@${builder.uid}.service/cgroup.controllers`,
  ).trim();
  const egress = `${run('nft', ['list', 'table', 'inet', EGRESS_TABLE], quiet).stdout ?? ''}`;
  return {
    os: lineOf(run('uname', ['-sr'], quiet)),
    account: builder.account,
    uid: builder.uid,
    home: builder.home,
    groups: lineOf(run('id', ['-nG', builder.account], quiet))
      .split(/\s+/)
      .filter(Boolean),
    shell: `${lineOf(run('getent', ['passwd', builder.account], quiet)).split(':')[6] ?? ''}`,
    subuid: subordinateRanges(read('/etc/subuid')),
    subgid: subordinateRanges(read('/etc/subgid')),
    idMappers: ['newuidmap', 'newgidmap'].filter(
      (tool, index) =>
        run('test', ['-u', `/usr/bin/${tool}`], quiet).code === 0 ||
        new RegExp(`cap_set${['uid', 'gid'][index]}[=+]ep`).test(
          `${run('getcap', [`/usr/bin/${tool}`], quiet).stdout}`,
        ),
    ),
    podman: info
      ? {
          version: info.version?.Version ?? '',
          rootless: info.host?.security?.rootless === true,
          graphRoot: info.store?.graphRoot ?? '',
          runRoot: info.store?.runRoot ?? '',
          driver: info.store?.graphDriverName ?? '',
          backingFilesystem: info.store?.graphStatus?.['Backing Filesystem'] ?? '',
          mountProgram: info.store?.graphOptions?.['overlay.mount_program']?.Executable ?? '',
          networkBackend: info.host?.networkBackend ?? '',
          cgroupVersion: info.host?.cgroupVersion ?? '',
        }
      : null,
    node: lineOf(run('runuser', asBuilderArgv(builder, ['node', '--version']), quiet)),
    scanner: secretScannerVersion(run),
    controllers: controllers.split(/\s+/).filter(Boolean),
    network: BUILD_NETWORK,
    egress: refusesBuilder(egress, builder),
    probes: Object.fromEntries(
      Object.entries(EGRESS_PROBES).map(([name, { protocol, host, port }]) => [
        name,
        lineOf(run('runuser', asBuilderArgv(builder, ['node', '-e', PROBE_PROGRAM, protocol, host, `${port}`]), quiet)),
      ]),
    ),
    reachable: [
      ...PROTECTED_PATHS.read.filter((path) => test('-r', path) || test('-w', path)),
      ...[...PROTECTED_PATHS.write, engineRoot].filter((path) => test('-w', path)),
    ],
    areas: {
      root: area(paths.root),
      input: area(paths.input),
      cache: area(paths.cache),
      output: area(paths.output),
    },
  };
};

/**
 * What makes a builder unfit to build a release: root, a privileged group, a login shell, a missing or shared id
 * range, a missing id mapper, a rootful or foreign store, no Node, no pinned secret scanner, missing resource controllers,
 * no host egress rule, an egress probe the host does not refuse, a reachable protected path, or a tree area of the
 * wrong owner or access.
 * @param {object} report - {@link builderReport}.
 * @returns {string[]}
 * @memberof RootlessBuilder
 */
const builderProblems = (report) => {
  const problems = [];
  if (report.uid === 0) problems.push('the builder is root');
  const privileged = report.groups.filter((group) => PRIVILEGED_GROUPS.includes(group));
  if (privileged.length) problems.push(`the builder is in ${privileged.join(', ')}`);
  if (!/\/(nologin|false)$/.test(report.shell))
    problems.push(`the builder has the login shell ${report.shell || '(none)'}`);
  for (const file of ['subuid', 'subgid']) {
    const own = report[file].filter(({ name }) => name === report.account || name === `${report.uid}`);
    if (own.length !== 1 || own[0].count < SUBORDINATE_IDS)
      problems.push(`/etc/${file} has no one range of ${SUBORDINATE_IDS} ids for ${report.account}`);
    else {
      const [range] = own;
      const shared = report[file].filter(
        (other) =>
          other !== range && other.start < range.start + range.count && range.start < other.start + other.count,
      );
      if (shared.length)
        problems.push(
          `the /etc/${file} range of ${report.account} overlaps ${shared.map(({ name }) => name).join(', ')}`,
        );
    }
  }
  for (const tool of ['newuidmap', 'newgidmap'])
    if (!report.idMappers.includes(tool)) problems.push(`${tool} is missing, or has no setuid bit or capability`);
  if (!report.podman) problems.push('podman info fails for the builder');
  else {
    if (!report.podman.rootless) problems.push('podman is not rootless for the builder');
    if (report.podman.driver !== 'overlay') problems.push(`the storage driver is ${report.podman.driver}, not overlay`);
    if (!report.podman.graphRoot.startsWith(`${report.home}/`))
      problems.push(`the store ${report.podman.graphRoot} is outside the builder home`);
  }
  if (!/^v\d+\./.test(report.node)) problems.push('node is not on the path of the builder');
  if (report.scanner !== SECRET_SCANNER.version)
    problems.push(
      `the host runs gitleaks ${report.scanner || '(none)'}, not ${SECRET_SCANNER.version}: run private-release builder-setup`,
    );
  for (const controller of ['memory', 'cpu', 'pids'])
    if (!report.controllers.includes(controller)) problems.push(`the cgroup controller ${controller} is not delegated`);
  if (!report.egress) problems.push(`no rule of the table inet ${EGRESS_TABLE} refuses all IP traffic of the builder`);
  for (const [name, state] of Object.entries(report.probes ?? {}))
    if (!REFUSED_PROBE.test(state)) {
      const { protocol, host, port } = EGRESS_PROBES[name];
      problems.push(`the builder is not refused ${name} ${protocol} ${host}:${port} (${state || 'no answer'})`);
    }
  if (!report.probes) problems.push('the report holds no egress probe');
  if (report.reachable.length) problems.push(`the builder reaches ${report.reachable.join(', ')}`);
  const { root, input, cache, output } = report.areas;
  for (const [name, { path, owner, writable }] of Object.entries({ root, input, cache }))
    if (owner !== '0' || writable)
      problems.push(`the ${name} area ${path} is not root-owned and read-only to the builder`);
  if (output.owner !== `${report.uid}` || !output.writable)
    problems.push(`the output area ${output.path} is not the builder's`);
  return problems;
};

/** The process id of the forwarder when it listens, or a rejection with its error. */
const forwarderReady = (child, timeoutMs) =>
  new Promise((resolve, reject) => {
    let output = '';
    let errors = '';
    const timer = setTimeout(
      () => reject(new Error(`the egress forwarder did not listen in ${timeoutMs} ms`)),
      timeoutMs,
    );
    child.stdout.on('data', (chunk) => {
      output += chunk;
      const [, pid] = /^forwarding (\d+)$/m.exec(output) ?? [];
      if (pid) {
        clearTimeout(timer);
        resolve(Number(pid));
      }
    });
    child.stderr.on('data', (chunk) => (errors += chunk));
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`the egress forwarder stopped (${code}): ${errors.trim().split('\n').pop() ?? ''}`));
    });
  });

/**
 * The egress of a connected rootless build: the egress proxy on a socket of the builder tree (in this process: the
 * policy and the log stay here), and the forwarder that the builder runs from the loopback of a new network namespace
 * to the socket. A build joins that namespace by its path: rootless Podman builds on no named network.
 * @param {{builder: object, policy: object, log: string, spawn?: Function, readyMs?: number}} params
 * @returns {Promise<{network: string, namespace: string, proxyUrl: string, close: () => Promise<void>}>}
 * @memberof RootlessBuilder
 */
const builderEgress = async ({ builder, policy, log, spawn = spawnProcess, readyMs = FORWARDER_READY_MS }) => {
  const { socket, forwarder } = builderPaths(builder.root);
  for (const path of [socket, forwarder]) fs.removeSync(path);
  fs.copyFileSync(fileURLToPath(new URL('./egress-forwarder.js', import.meta.url)), forwarder);
  fs.chmodSync(forwarder, 0o644);
  const proxy = await startEgressProxy({ policy, log, path: socket });
  const child = spawn(
    'runuser',
    asBuilderArgv(builder, [
      'podman',
      'unshare',
      'unshare',
      '--net',
      'sh',
      '-c',
      FORWARDER_PROGRAM,
      'egress-forwarder',
      'node',
      forwarder,
      `${FORWARDER_PORT}`,
      socket,
    ]),
    { stdio: ['pipe', 'pipe', 'pipe'], detached: true },
  );
  const stop = async () => {
    child.stdin.end();
    if (child.exitCode === null && child.signalCode === null)
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {
            // The group is gone.
          }
          resolve();
        }, 5000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    await proxy.close();
    for (const path of [socket, forwarder]) fs.removeSync(path);
  };
  let pid = 0;
  try {
    fs.chownSync(socket, process.getuid(), builder.gid);
    fs.chmodSync(socket, 0o660);
    pid = await forwarderReady(child, readyMs);
  } catch (error) {
    await stop();
    throw error;
  }
  return {
    network: BUILD_NETWORK,
    namespace: `ns:/proc/${pid}/ns/net`,
    proxyUrl: `http://127.0.0.1:${FORWARDER_PORT}`,
    close: stop,
  };
};

/**
 * Removes the release image from the builder store and keeps its parent layers: they are the layer cache of the next
 * build. The release keeps its OCI archives; every rollback reads those, never this store.
 * @param {{reference: string, run: Function}} params - `run` from {@link builderRunFactory}.
 * @memberof RootlessBuilder
 */
const releaseBuilderImage = ({ reference, run }) => {
  run('podman', ['rmi', '--force', '--no-prune', reference], { disableLog: true, silentOnError: true });
};

/**
 * Removes every layer of the builder store that no image holds: its layer cache. The base images of a release stay.
 * @param {Function} run - From {@link builderRunFactory}.
 * @memberof RootlessBuilder
 */
const pruneLayerCache = (run) =>
  run('podman', ['image', 'prune', '--force'], { disableLog: true, silentOnError: true });

/** The record of the layer cache of a builder, in its root: the key its layers were built under. */
const LAYER_CACHE_RECORD = 'layer-cache.json';

/**
 * Keeps the layer cache of the builder for one key. Another key, or less free store than the next image needs, first
 * removes every layer that no image holds; the base images of the release stay.
 * @param {{key: object, root: string, freeBytes: () => number, needBytes: number, run: Function,
 *   now?: Date}} params - `key`: what a cached layer depends on beyond its Dockerfile; `run` from
 *   {@link builderRunFactory}.
 * @returns {{key: string, pruned: ''|'key'|'space'}}
 * @memberof RootlessBuilder
 */
const scopeLayerCache = ({ key, root, freeBytes, needBytes, run, now = new Date() }) => {
  const digest = crypto.createHash('sha256').update(canonicalJson(key)).digest('hex');
  const file = nodePath.join(root, LAYER_CACHE_RECORD);
  const held = fs.existsSync(file) ? fs.readJsonSync(file, { throws: false })?.key : '';
  const pruned = held !== digest ? 'key' : freeBytes() < needBytes ? 'space' : '';
  if (pruned) pruneLayerCache(run);
  fs.writeFileSync(file, `${JSON.stringify({ key: digest, ...key, at: now.toISOString() }, null, 2)}\n`, {
    mode: 0o600,
  });
  return { key: digest, pruned };
};

export {
  BUILDER_ACCOUNT,
  BUILDER_LOCK,
  BUILDER_ROOT,
  BUILD_CAPABILITIES,
  BUILD_NETWORK,
  DEPENDENCY_CACHE_MOUNT,
  DISK_RESERVE_SHARE,
  EGRESS_PROBES,
  EGRESS_TABLE,
  FORWARDER_PORT,
  PROTECTED_PATHS,
  SUBORDINATE_IDS,
  asBuilderArgv,
  builderAccountOf,
  builderEgress,
  builderPaths,
  builderProblems,
  buildCapacityOf,
  buildFitProblems,
  builderReport,
  builderRunFactory,
  layerCacheBytes,
  pruneLayerCache,
  releaseBuilderImage,
  scopeLayerCache,
  rootlessBuildArgs,
  subordinateRanges,
};
