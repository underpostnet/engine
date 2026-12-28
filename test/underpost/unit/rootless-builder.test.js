import { describe, it, expect, afterEach } from 'vitest';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'fs-extra';
import net from 'node:net';
import os from 'node:os';
import nodePath from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  BUILD_CAPABILITIES,
  BUILD_NETWORK,
  EGRESS_TABLE,
  PROTECTED_PATHS,
  asBuilderArgv,
  builderEgress,
  builderPaths,
  builderProblems,
  builderReport,
  builderRunFactory,
  buildCapacityOf,
  buildFitProblems,
  layerCacheBytes,
  releaseBuilderImage,
  rootlessBuildArgs,
  scopeLayerCache,
} from '../../../packages/underpost-cli/src/server/release/rootless-builder.js';
import { builderHostFactory } from '../support/builder-host.js';

const BUILDER = { account: 'underpost-builder', uid: 990, gid: 990, home: '/b/home', root: '/b' };
const FORWARDER = fileURLToPath(
  new URL('../../../packages/underpost-cli/src/server/release/egress-forwarder.js', import.meta.url),
);
const NAMESPACE = 'ns:/proc/4242/ns/net';

/** A report of a builder fit to build. */
const fitReport = (change = {}) => ({
  os: 'Linux 5.14.0',
  account: 'underpost-builder',
  uid: 990,
  home: '/b/home',
  groups: ['underpost-builder'],
  shell: '/sbin/nologin',
  subuid: [
    { name: 'admin', start: 100000, count: 65536 },
    { name: 'underpost-builder', start: 165536, count: 65536 },
  ],
  subgid: [{ name: 'underpost-builder', start: 165536, count: 65536 }],
  idMappers: ['newuidmap', 'newgidmap'],
  podman: {
    version: '5.8.5',
    rootless: true,
    graphRoot: '/b/home/storage',
    runRoot: '/run/user/990/containers',
    driver: 'overlay',
    backingFilesystem: 'xfs',
    mountProgram: '/usr/bin/fuse-overlayfs',
    networkBackend: 'netavark',
    cgroupVersion: 'v2',
  },
  node: 'v24.15.0',
  scanner: '8.30.1',
  controllers: ['cpu', 'memory', 'pids'],
  network: BUILD_NETWORK,
  egress: true,
  probes: {
    ipv4: 'blocked',
    ipv6: 'ENETUNREACH',
    dns: 'blocked',
    loopbackTcp: 'blocked',
    loopbackUdp: 'blocked',
    metadata: 'blocked',
  },
  reachable: [],
  areas: {
    root: { path: '/b', owner: '0', writable: false },
    input: { path: '/b/input', owner: '0', writable: false },
    cache: { path: '/b/cache', owner: '0', writable: false },
    output: { path: '/b/output', owner: '990', writable: true },
  },
  ...change,
});

describe('the rootless builder commands', () => {
  it('runs a command as the builder with a clean environment: the proxy passes, nothing else', () => {
    const argv = asBuilderArgv(BUILDER, ['podman', 'info'], {
      HTTPS_PROXY: 'http://127.0.0.1:3128',
      GITHUB_TOKEN: 'secret',
      HOME: '/root',
    });
    expect(argv).toEqual([
      '-u',
      'underpost-builder',
      '--',
      'env',
      '-i',
      'HOME=/b/home',
      'XDG_RUNTIME_DIR=/run/user/990',
      'PATH=/usr/local/bin:/usr/bin:/bin',
      'HTTPS_PROXY=http://127.0.0.1:3128',
      'podman',
      'info',
    ]);
  });

  it('sends every Podman command to the builder and every other command to the caller', () => {
    const calls = [];
    const run = builderRunFactory({
      builder: BUILDER,
      run: (command, args, options) => calls.push({ command, args, options }),
    });
    run('podman', ['image', 'inspect', 'x'], { disableLog: true, env: { GITHUB_TOKEN: 'secret' } });
    run('bash', ['-c', 'podman export "$1" | tar -x', 'export', 'c']);
    run('tar', ['-xOf', 'a.tar', 'index.json']);
    run('bash', ['-c', 'tar -xOf "$1" | tar -t', 'layer', 'a.tar']);
    expect(calls.map(({ command }) => command)).toEqual(['runuser', 'runuser', 'tar', 'bash']);
    expect(calls[0].args.slice(-4)).toEqual(['podman', 'image', 'inspect', 'x']);
    expect(calls[0].options).toEqual({ disableLog: true });
    expect(calls[0].args.join(' ')).not.toContain('secret');
  });

  it('runs Podman itself in the namespace of the egress, and every other command as the caller', () => {
    const calls = [];
    const run = builderRunFactory({
      builder: BUILDER,
      namespace: NAMESPACE,
      run: (command, args) => calls.push({ command, args }),
    });
    run('podman', ['pull', 'x'], { env: { HTTPS_PROXY: 'http://127.0.0.1:3128' } });
    run('tar', ['-tf', 'a.tar']);
    expect(calls[0].args).toContain('HTTPS_PROXY=http://127.0.0.1:3128');
    expect(calls[0].args.slice(-7)).toEqual([
      ...['podman', 'unshare', 'nsenter', '--net=/proc/4242/ns/net'],
      ...['podman', 'pull', 'x'],
    ]);
    expect(calls[1]).toEqual({ command: 'tar', args: ['-tf', 'a.tar'] });
  });

  it('builds with no pull, the capabilities of a package installation, no new privilege, the limits of the plan and no network but the build namespace', () => {
    const resources = { memoryBytes: 5 * 1024 ** 3, cpus: 1.5 };
    const args = rootlessBuildArgs({
      dockerfile: '/b/input/r/context/Dockerfile',
      tag: 'engine:r1',
      context: '/b/input/r/context',
      buildArgs: { A: '1', EMPTY: '' },
      resources,
    });
    expect(args.join(' ')).toBe(
      'build -f /b/input/r/context/Dockerfile -t engine:r1 --pull=never --network none --cap-drop all ' +
        '--cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add FOWNER --cap-add FSETID --cap-add SETFCAP --cap-add SETGID ' +
        `--cap-add SETUID --security-opt no-new-privileges --memory ${5 * 1024 ** 3} --cpu-period 100000 ` +
        '--cpu-quota 150000 --build-arg A=1 /b/input/r/context',
    );
    const base = { dockerfile: 'D', tag: 't', context: 'c', resources };
    const offline = rootlessBuildArgs({ ...base, dependencyCache: '/b/cache' });
    expect(offline.join(' ')).toContain('--security-opt label=disable --volume /b/cache:/opt/underpost-deps:ro');
    expect(rootlessBuildArgs({ ...base, network: NAMESPACE })).toContain(NAMESPACE);
    for (const network of ['host', 'bridge', 'slirp4netns', 'pasta', BUILD_NETWORK, 'ns:/run/netns/host'])
      expect(() => rootlessBuildArgs({ ...base, network }), network).toThrow(
        /builds on none or the namespace of its egress forwarder/,
      );
    for (const capability of ['SYS_ADMIN', 'NET_ADMIN', 'NET_RAW', 'SYS_PTRACE', 'MKNOD', 'SYS_CHROOT'])
      expect(BUILD_CAPABILITIES).not.toContain(capability);
  });

  it('removes the release image from the builder store and keeps its layers as the cache of the next build', () => {
    const calls = [];
    releaseBuilderImage({ reference: 'localhost/engine:r1', run: (command, args) => calls.push([command, ...args]) });
    expect(calls).toEqual([['podman', 'rmi', '--force', '--no-prune', 'localhost/engine:r1']]);
  });

  it('keeps the layer cache for one key, and prunes it for another key or a store short of space', () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'layer-cache-'));
    try {
      const calls = [];
      const run = (command, args) => calls.push([command, ...args].join(' '));
      let free = 100;
      const scope = (key) => scopeLayerCache({ key, root, freeBytes: () => free, needBytes: 50, run });
      const key = { platform: 'linux/amd64', policy: 'p1', profile: 'connected', podman: '5.6.0' };
      expect(scope(key).pruned).toBe('key');
      expect(scope(key).pruned).toBe('');
      free = 10;
      expect(scope(key).pruned).toBe('space');
      free = 100;
      expect(scope({ ...key, policy: 'p2' }).pruned).toBe('key');
      expect(calls).toEqual(Array(3).fill('podman image prune --force'));
      expect(fs.readJsonSync(nodePath.join(root, 'layer-cache.json'))).toMatchObject({ policy: 'p2' });
    } finally {
      fs.removeSync(root);
    }
  });

  it('starts a build only on its platform, with its CPUs, its memory above the reserve and its storage above the disk reserve', () => {
    const GB = 1024 ** 3;
    // A 100 GiB store with 20 GiB free and 6 GiB of layer cache: 15 GiB stays free for the kubelet.
    const capacity = buildCapacityOf({
      store: '/b/storage',
      capacity: { cpus: 4, availableMemoryBytes: 8 * GB, totalMemoryBytes: 16 * GB },
      statfs: () => ({ bavail: 20 * 1024 ** 2, bsize: 1024, blocks: 100 * 1024 ** 2 }),
      cacheBytes: 6 * GB,
    });
    expect(capacity).toMatchObject({
      cpus: 4,
      availableMemoryBytes: 8 * GB,
      freeBytes: 20 * GB,
      diskReserveBytes: 15 * GB,
      cacheBytes: 6 * GB,
    });
    expect(capacity.reserveBytes).toBeGreaterThan(0);
    const resources = { memoryBytes: 5 * GB, cpus: 2, diskBytes: 10 * GB };
    expect(buildFitProblems({ resources, platform: capacity.platform, capacity })).toEqual([]);
    expect(
      buildFitProblems({ resources, platform: capacity.platform, capacity: { ...capacity, cacheBytes: 0 } }),
    ).toEqual(['the builder store has 5120 MB above its 15360 MB reserve, the build needs 10240 MB']);
    const refused = buildFitProblems({
      resources: { memoryBytes: 8 * GB, cpus: 8, diskBytes: 30 * GB },
      platform: 'linux/riscv64',
      capacity,
    });
    expect(refused).toHaveLength(4);
    expect(refused[0]).toBe(`the node builds ${capacity.platform}, not linux/riscv64`);
    expect(refused[1]).toBe('the node has 4 CPUs, the build asks 8');
    expect(refused[2]).toMatch(/above its .* reserve, the build needs 8192 MB/);
    expect(refused[3]).toBe(
      'the builder store has 11264 MB above its 15360 MB reserve, 6144 MB of it in its layer cache, the build needs 30720 MB',
    );
  });

  it('counts the images no container uses as the layer cache, and nothing when Podman gives no count', () => {
    const answer = (stdout) => () => ({ code: 0, stdout, stderr: '' });
    const usage = JSON.stringify([
      { Type: 'Images', Total: 9, Active: 0, RawSize: 7000, RawReclaimable: 6000 },
      { Type: 'Containers', Total: 0, Active: 0, RawSize: 0, RawReclaimable: 0 },
    ]);
    expect(layerCacheBytes({ builder: BUILDER, run: answer(usage) })).toBe(6000);
    expect(layerCacheBytes({ builder: BUILDER, run: answer('') })).toBe(0);
    expect(layerCacheBytes({ builder: BUILDER, run: answer('[{"Type":"Images","RawReclaimable":-1}]') })).toBe(0);
  });
});

describe('the rootless builder host report', () => {
  it('reads the account, store, id mappers, egress rule and protected paths of the builder', () => {
    const report = builderReport({
      builder: BUILDER,
      engineRoot: '/home/dd/engine',
      run: builderHostFactory({
        builder: BUILDER,
        readable: ['/etc/kubernetes/admin.conf'],
        writable: ['/etc/underpost'],
        probe: (protocol, host, port) => (host === '127.0.0.1' && port === '22' ? 'ECONNREFUSED' : 'blocked'),
      }),
    });
    expect(report.podman).toMatchObject({ rootless: true, driver: 'overlay', mountProgram: '/usr/bin/fuse-overlayfs' });
    expect(report.idMappers).toEqual(['newuidmap', 'newgidmap']);
    expect(report.egress).toBe(true);
    expect(report.node).toBe('v24.15.0');
    expect(report.scanner).toBe('8.30.1');
    expect(report.reachable).toEqual(['/etc/kubernetes/admin.conf', '/etc/underpost']);
    expect(report.areas.output).toEqual({ path: '/b/output', owner: '990', writable: true });
    expect(report.areas.input).toEqual({ path: '/b/input', owner: '0', writable: false });
    expect(report.probes).toMatchObject({ ipv4: 'blocked', loopbackTcp: 'ECONNREFUSED' });
    expect(builderProblems(report)).toEqual([
      'the builder is not refused loopbackTcp tcp 127.0.0.1:22 (ECONNREFUSED)',
      'the builder reaches /etc/kubernetes/admin.conf, /etc/underpost',
    ]);
  });

  it('takes a drop or a reject rule of the builder as a refusal of all its IP traffic, and no rule of another account', () => {
    const egressOf = (rule) =>
      builderReport({
        builder: BUILDER,
        run: (command) =>
          command === 'nft'
            ? { code: 0, stdout: `table inet ${EGRESS_TABLE} {\n chain output {\n  ${rule}\n }\n}\n`, stderr: '' }
            : { code: 1, stdout: '', stderr: '' },
        readFile: () => '',
      }).egress;
    expect(egressOf('meta skuid "underpost-builder" reject with icmpx host-unreachable')).toBe(true);
    expect(egressOf('meta skuid 990 reject with icmpx host-unreachable')).toBe(true);
    expect(egressOf('meta skuid 990 drop')).toBe(true);
    expect(egressOf('meta skuid 9901 reject with icmpx host-unreachable')).toBe(false);
    expect(egressOf('meta skuid 990 accept')).toBe(false);
  });

  it('reads the executor and the trust anchor as fine and refuses only a write to them', () => {
    expect(PROTECTED_PATHS.write).toEqual(expect.arrayContaining(['/usr/local/libexec', '/etc/underpost']));
    expect(PROTECTED_PATHS.read).toEqual(expect.arrayContaining(['/root', '/etc/kubernetes/admin.conf']));
    expect(PROTECTED_PATHS.read).not.toContain('/usr/local/libexec');
  });

  it('accepts a fit builder and names each defect of an unfit one', () => {
    expect(builderProblems(fitReport())).toEqual([]);
    const cases = [
      [
        { uid: 0, areas: { ...fitReport().areas, output: { path: '/b/output', owner: '0', writable: true } } },
        'the builder is root',
      ],
      [{ groups: ['underpost-builder', 'wheel'] }, 'the builder is in wheel'],
      [{ shell: '/bin/bash' }, 'the builder has the login shell /bin/bash'],
      [{ subgid: [] }, '/etc/subgid has no one range of 65536 ids for underpost-builder'],
      [
        {
          subuid: [
            { name: 'admin', start: 100000, count: 100000 },
            { name: 'underpost-builder', start: 165536, count: 65536 },
          ],
        },
        'the /etc/subuid range of underpost-builder overlaps admin',
      ],
      [{ idMappers: ['newuidmap'] }, 'newgidmap is missing, or has no setuid bit or capability'],
      [{ podman: null }, 'podman info fails for the builder'],
      [{ podman: { ...fitReport().podman, rootless: false } }, 'podman is not rootless for the builder'],
      [{ podman: { ...fitReport().podman, driver: 'vfs' } }, 'the storage driver is vfs, not overlay'],
      [
        { podman: { ...fitReport().podman, graphRoot: '/var/lib/containers/storage' } },
        'the store /var/lib/containers/storage is outside the builder home',
      ],
      [{ node: '' }, 'node is not on the path of the builder'],
      [{ scanner: '' }, 'the host runs gitleaks (none), not 8.30.1: run private-release builder-setup'],
      [{ scanner: '8.0.0' }, 'the host runs gitleaks 8.0.0, not 8.30.1: run private-release builder-setup'],
      [{ controllers: ['memory', 'pids'] }, 'the cgroup controller cpu is not delegated'],
      [{ egress: false }, `no rule of the table inet ${EGRESS_TABLE} refuses all IP traffic of the builder`],
      [
        { probes: { ...fitReport().probes, ipv6: 'open' } },
        'the builder is not refused ipv6 tcp 2606:4700:4700::1111:443 (open)',
      ],
      [
        { probes: { ...fitReport().probes, dns: 'timeout' } },
        'the builder is not refused dns udp 1.1.1.1:53 (timeout)',
      ],
      [{ probes: undefined }, 'the report holds no egress probe'],
      [{ reachable: ['/root'] }, 'the builder reaches /root'],
      [
        { areas: { ...fitReport().areas, cache: { path: '/b/cache', owner: '0', writable: true } } },
        'the cache area /b/cache is not root-owned and read-only to the builder',
      ],
      [
        { areas: { ...fitReport().areas, output: { path: '/b/output', owner: '0', writable: true } } },
        "the output area /b/output is not the builder's",
      ],
    ];
    for (const [change, problem] of cases) expect(builderProblems(fitReport(change)), problem).toEqual([problem]);
  });
});

describe('the egress of a connected rootless build', () => {
  const roots = [];
  afterEach(() => {
    for (const root of roots.splice(0)) fs.removeSync(root);
  });

  /** A builder tree in a temporary directory, with the caller as the builder. */
  const setup = () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'rootless-egress-'));
    roots.push(root);
    const builder = { ...BUILDER, uid: process.getuid(), gid: process.getgid(), root };
    return { root, builder, log: nodePath.join(root, 'egress.jsonl') };
  };

  /** A forwarder stand-in: it listens at once, or stops with an error. */
  const forwarderOf = ({ fail = false } = {}) => {
    const spawned = [];
    const spawn = (command, args, options) => {
      const child = new EventEmitter();
      Object.assign(child, {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        exitCode: null,
        signalCode: null,
        pid: 0,
      });
      child.stdin.on('finish', () => {
        child.exitCode = 0;
        child.emit('exit', 0);
      });
      spawned.push({ command, args, options, child });
      setImmediate(() => {
        if (fail) {
          child.stderr.write('listen EADDRINUSE: address already in use 127.0.0.1:3128\n');
          child.exitCode = 1;
          setImmediate(() => child.emit('exit', 1));
        } else child.stdout.write('forwarding 4242\n');
      });
      return child;
    };
    return { spawn, spawned };
  };

  it('serves the proxy on a socket of the builder tree that only the builder group reaches, and closes it', async () => {
    const { builder, log, root } = setup();
    const { spawn, spawned } = forwarderOf();
    const egress = await builderEgress({ builder, policy: { endpoints: [{ host: 'localhost' }] }, log, spawn });
    const { socket, forwarder } = builderPaths(root);
    try {
      expect(egress).toMatchObject({
        network: BUILD_NETWORK,
        namespace: NAMESPACE,
        proxyUrl: 'http://127.0.0.1:3128',
      });
      expect(fs.readFileSync(forwarder, 'utf8')).toBe(fs.readFileSync(FORWARDER, 'utf8'));
      expect(fs.statSync(forwarder).mode & 0o777).toBe(0o644);
      expect(fs.statSync(socket).mode & 0o777).toBe(0o660);
      expect(spawned[0].command).toBe('runuser');
      const argv = spawned[0].args.slice(spawned[0].args.indexOf('podman'));
      expect(argv.slice(0, 6)).toEqual(['podman', 'unshare', 'unshare', '--net', 'sh', '-c']);
      expect(argv[6]).toContain('ip link set lo up && exec "$@"');
      expect(argv.slice(-4)).toEqual(['node', forwarder, '3128', socket]);
      const answer = await new Promise((resolve, reject) => {
        const client = net.connect(socket, () => client.end('GET http://example.invalid/ HTTP/1.1\r\nHost: x\r\n\r\n'));
        let text = '';
        client.on('data', (chunk) => (text += chunk));
        client.on('end', () => resolve(text));
        client.on('error', reject);
      });
      expect(answer).toMatch(/^HTTP\/1\.1 403/);
    } finally {
      await egress.close();
    }
    expect(spawned[0].child.stdin.writableEnded).toBe(true);
    for (const path of [socket, forwarder]) expect(fs.existsSync(path), path).toBe(false);
    expect(JSON.parse(fs.readFileSync(log, 'utf8'))).toMatchObject({ host: 'example.invalid', allowed: false });
  });

  it('stops the proxy and removes its socket when the forwarder does not listen', async () => {
    const { builder, log, root } = setup();
    await expect(builderEgress({ builder, policy: {}, log, spawn: forwarderOf({ fail: true }).spawn })).rejects.toThrow(
      /the egress forwarder stopped \(1\): listen EADDRINUSE/,
    );
    expect(fs.existsSync(builderPaths(root).socket)).toBe(false);
  });
});

describe('the egress forwarder program', () => {
  it('passes a connection on its port to the socket and stops when its input closes', async () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'egress-forwarder-'));
    const socket = nodePath.join(root, 'proxy.sock');
    const upstream = net.createServer((client) => client.end('through the socket')).listen(socket);
    const port = await new Promise((resolve) => {
      const probe = net.createServer().listen(0, '127.0.0.1', () => {
        const { port: free } = probe.address();
        probe.close(() => resolve(free));
      });
    });
    const child = childProcess.spawn(process.execPath, [FORWARDER, `${port}`, socket], { stdio: 'pipe' });
    try {
      await new Promise((resolve, reject) => {
        child.stdout.on('data', (chunk) => `${chunk}`.includes('forwarding') && resolve());
        child.on('exit', (code) => reject(new Error(`the forwarder stopped: ${code}`)));
      });
      const text = await new Promise((resolve, reject) => {
        const client = net.connect(port, '127.0.0.1');
        let read = '';
        client.on('data', (chunk) => (read += chunk));
        client.on('end', () => resolve(read));
        client.on('error', reject);
      });
      expect(text).toBe('through the socket');
      const exited = new Promise((resolve) => child.once('exit', resolve));
      child.stdin.end();
      expect(await exited).toBe(0);
    } finally {
      child.kill();
      upstream.close();
      fs.removeSync(root);
    }
  });
});
