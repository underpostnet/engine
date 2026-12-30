import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'fs-extra';
import os from 'os';
import nodePath from 'path';
import shell from 'shelljs';
import Underpost from '../../../packages/underpost-cli/src/index.js';
import UnderpostImage from '../../../packages/underpost-cli/src/cli/image.js';
import { STAGED_CLI_PACKAGE } from '../../../packages/underpost-runtime/src/release.js';
import { releaseDirectory } from '../../../packages/underpost-cli/src/server/release/private-release-manifest.js';

describe('image build', () => {
  afterEach(() => vi.restoreAllMocks());

  it('passes the context, tag and build args to podman as literal arguments', () => {
    const commands = [];
    vi.spyOn(shell, 'exec').mockImplementation((command) => {
      commands.push(command);
      return { code: 0, stdout: '', stderr: '', toString: () => '' };
    });
    UnderpostImage.API.build({ path: 'ctx dir', imageName: 'engine:v1', buildArgs: { CODES: 'a,$(id)' } });
    const build = commands.find((command) => command.includes('podman build'));
    expect(build).to.include(`cd 'ctx dir' && sudo podman build -f './Dockerfile' -t 'engine:v1'`);
    expect(build).to.include(`--build-arg 'CODES=a,$(id)'`);
    expect(build).not.to.include('--target');
  });

  it('stops at the build stage it names', () => {
    const commands = [];
    vi.spyOn(shell, 'exec').mockImplementation((command) => {
      commands.push(command);
      return { code: 0, stdout: '', stderr: '', toString: () => '' };
    });
    UnderpostImage.API.build({ path: 'ctx', imageName: 'engine-builder:v1', target: 'builder' });
    expect(commands.find((command) => command.includes('podman build'))).to.include(
      `-t 'engine-builder:v1' --target 'builder' --pull=never`,
    );
  });
});

describe('the base images of a release', () => {
  afterEach(() => vi.restoreAllMocks());

  it('pulls a fixed tag through the proxy with the runner it is given, tags the short name and returns the digest', () => {
    const calls = [];
    const run = (command, args, options = {}) => {
      calls.push({ argv: [command, ...args], env: options.env });
      const stdout =
        args[0] === 'image'
          ? JSON.stringify([
              {
                Id: 'f'.repeat(64),
                Os: 'linux',
                Architecture: 'amd64',
                RepoDigests: [`docker.io/rockylinux/rockylinux@sha256:${'d'.repeat(64)}`],
              },
            ])
          : '';
      return { code: 0, stdout, stderr: '' };
    };
    const proxy = { HTTPS_PROXY: 'http://127.0.0.1:3128' };
    expect(UnderpostImage.API.resolveBase({ image: 'rockylinux/rockylinux:9', env: proxy, run })).toEqual({
      image: 'rockylinux/rockylinux:9',
      qualified: 'docker.io/rockylinux/rockylinux:9',
      id: 'f'.repeat(64),
      repoDigest: `docker.io/rockylinux/rockylinux@sha256:${'d'.repeat(64)}`,
      platform: 'linux/amd64',
    });
    expect(calls[0]).toEqual({ argv: ['podman', 'pull', '--quiet', 'docker.io/rockylinux/rockylinux:9'], env: proxy });
    expect(calls.at(-1).argv).toEqual([
      'podman',
      'tag',
      'docker.io/rockylinux/rockylinux:9',
      'rockylinux/rockylinux:9',
    ]);
    for (const image of ['rockylinux/rockylinux', 'node:latest'])
      expect(() => UnderpostImage.API.resolveBase({ image, env: proxy, run }), image).toThrow(/names no fixed tag/);
    expect(calls).toHaveLength(3);
  });
});

describe('image build base images', () => {
  afterEach(() => vi.restoreAllMocks());

  const BASELINE = 'docker.io/rockylinux/rockylinux:9';

  /** Records the podman commands while podman holds the images in `held`. */
  const podman = (held) => {
    const commands = [];
    vi.spyOn(shell, 'exec').mockImplementation((command) => {
      commands.push(command);
      const missing = command.includes('image exists') && !held.some((image) => command.includes(`'${image}'`));
      return { code: missing ? 1 : 0, stdout: '', stderr: '', toString: () => '' };
    });
    const after = (verb) =>
      commands.filter((command) => command.includes(` ${verb} `)).map((command) => command.split(` ${verb} `)[1]);
    return { commands, pulls: () => after('pull'), tags: () => after('tag') };
  };

  /** Builds a context holding `dockerfile`; podman holds the images in `held`. */
  const build = (dockerfile, held = []) => {
    const path = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'image-base-'));
    fs.writeFileSync(nodePath.join(path, 'Dockerfile'), dockerfile);
    const recorded = podman(held);
    try {
      UnderpostImage.API.build({ path, imageName: 'engine:v1' });
    } finally {
      fs.removeSync(path);
    }
    return recorded;
  };

  it('pulls the baseline and the qualified base of every stage that is not held, before the build', () => {
    const { commands, pulls } = build(
      [
        'ARG BUILD_MODE=RELEASE',
        'FROM golang:1.25 AS builder',
        'FROM --platform=linux/amd64 emscripten/emsdk:5.0.6 AS tools',
        'FROM quay.io/org/base:1 AS runtime',
        'FROM builder AS final',
        'FROM scratch',
        'FROM source-${SOURCE} AS other',
      ].join('\n'),
    );
    expect(pulls()).toEqual([
      `'${BASELINE}'`,
      `'docker.io/library/golang:1.25'`,
      `'docker.io/emscripten/emsdk:5.0.6'`,
      `'quay.io/org/base:1'`,
    ]);
    const buildAt = commands.findIndex((command) => command.includes('podman build'));
    expect(commands.findLastIndex((command) => command.includes(' pull '))).toBeLessThan(buildAt);
  });

  it('pulls a base once when the Dockerfile names the baseline, and skips a held base', () => {
    const { pulls } = build('FROM golang:1.25\nFROM rockylinux/rockylinux:9 AS runtime', [
      'docker.io/library/golang:1.25',
    ]);
    expect(pulls()).toEqual([`'${BASELINE}'`]);
  });

  it('tags a pulled base under the short name the Dockerfile writes', () => {
    const { pulls, tags } = build('FROM rockylinux/rockylinux:9 AS runtime', [BASELINE]);
    expect(pulls()).toEqual([]);
    expect(tags()).toEqual([`'${BASELINE}' 'rockylinux/rockylinux:9'`]);
  });

  it('ensures only the baseline without a Dockerfile', () => {
    const { commands, pulls, tags } = podman(['rockylinux/rockylinux:9']);
    UnderpostImage.API.ensureBaseImages();
    expect(pulls()).toEqual([`'${BASELINE}'`]);
    expect(tags()).toEqual([]);
    expect(commands.some((command) => command.includes('podman build'))).toBe(false);
  });
});

describe('container release', () => {
  let checkout;

  afterEach(() => {
    vi.restoreAllMocks();
    if (checkout) fs.removeSync(checkout);
  });

  const REVISION = 'c'.repeat(40);
  const PEER_USER = 'git_super_admin';
  const BUILT = `localhost/cyberia-server:${REVISION}`;
  /** A private-channel checkout: a build context without the staged CLI package. */
  const checkoutFactory = () => (checkout = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'image-release-')));
  /**
   * Runs `release` against this host's runtime answering `runtime` and holding `digests`. `peers` maps a
   * workload node to its SSH peer (`host`) or its kind container, and to what its own runtime answers.
   * `npm pack` writes one archive; `stagedAtBuild` records whether the build context held it.
   */
  const release = ({ runtime, digests, peers = {}, buildCode = 0, ...options }) => {
    const commands = [];
    const stagedAtBuild = [];
    vi.spyOn(Underpost.event, 'kubernetesNodeTarget').mockImplementation((node) =>
      peers[node]
        ? {
            via: `${PEER_USER}@${peers[node].host}:22`,
            host: peers[node].host,
            port: 22,
            user: PEER_USER,
            keyPath: '/peer',
          }
        : { via: 'local' },
    );
    vi.spyOn(shell, 'exec').mockImplementation((command) => {
      commands.push(command);
      const destination = command.match(/--pack-destination '([^']+)'/)?.[1];
      if (destination) {
        const source = fs.mkdtempSync(nodePath.join(destination, 'source-'));
        fs.outputJsonSync(nodePath.join(source, 'package/package.json'), { name: 'underpost', version: '4.0.0' });
        const archive = nodePath.join(destination, 'underpost-4.0.0.tgz');
        execFileSync('tar', ['-czf', archive, '-C', source, 'package']);
      }
      const building = command.includes('podman build');
      if (building) stagedAtBuild.push(fs.existsSync(nodePath.join(options.path, STAGED_CLI_PACKAGE)));
      const [, peer] =
        Object.entries(peers).find(([node, { host }]) =>
          command.includes(host ? `@${host} ` : `docker exec -i '${node}'`),
        ) ?? [];
      const answer = peer ?? { runtime, digests };
      const stdout = command.includes('test -S')
        ? answer.runtime
        : command.includes('inspecti')
          ? JSON.stringify({ status: { repoDigests: answer.digests } })
          : '';
      const code = building ? buildCode : 0;
      return { code, stdout, stderr: '', toString: () => stdout };
    });
    const run = () =>
      UnderpostImage.API.release({ imageName: 'underpost/cyberia-server:v3.4.5', revision: REVISION, ...options });
    return { run, commands, stagedAtBuild };
  };

  it('pulls the latest image CI pushed and names it by digest', () => {
    const { run, commands } = release({ runtime: 'crio', digests: ['docker.io/underpost/cyberia-server@sha256:abc'] });
    expect(run()).toBe('docker.io/underpost/cyberia-server@sha256:abc');
    expect(commands.find((command) => command.includes(' pull '))).toContain(`'underpost/cyberia-server:latest'`);
    expect(commands.some((command) => command.includes('podman build'))).toBe(false);
  });

  it('builds the checkout on the host for the private channel, where CRI-O reads it without an import', () => {
    const { run, commands, stagedAtBuild } = release({
      runtime: 'crio',
      digests: ['localhost/cyberia-server@sha256:def'],
      path: checkoutFactory(),
    });
    expect(run()).toBe('localhost/cyberia-server@sha256:def');
    expect(commands.find((command) => command.includes('podman build'))).toContain(`-t 'cyberia-server:${REVISION}'`);
    expect(commands.some((command) => / ctr | podman save /.test(command))).toBe(false);
    expect(stagedAtBuild).toEqual([true]);
    expect(fs.existsSync(nodePath.join(checkout, STAGED_CLI_PACKAGE))).toBe(false);
  });

  it('passes the build arguments of a private build, and no build secret at all', () => {
    const previous = process.env.GITHUB_USERNAME;
    process.env.GITHUB_USERNAME = 'fixture-owner';
    try {
      const { run, commands } = release({
        runtime: 'crio',
        digests: ['localhost/cyberia-server@sha256:def'],
        path: checkoutFactory(),
        buildArgs: { WORKLOAD_COMMIT: REVISION },
        buildSecrets: { github_token: 'build-secret-value' },
      });
      run();
      const build = commands.find((command) => command.includes('podman build'));
      expect(build).toContain(`--build-arg 'WORKLOAD_COMMIT=${REVISION}'`);
      expect(build).not.toContain('--secret');
    } finally {
      if (previous === undefined) delete process.env.GITHUB_USERNAME;
      else process.env.GITHUB_USERNAME = previous;
    }
  });

  it('checks the local build before any other node gets it, and stops there on a throw', () => {
    const checked = [];
    const { run } = release({
      runtime: 'crio',
      digests: ['localhost/cyberia-server@sha256:def'],
      path: checkoutFactory(),
      check: (reference) => {
        checked.push(reference);
        throw new Error('not clean');
      },
    });
    expect(run).toThrow('not clean');
    expect(checked).toEqual([`localhost/cyberia-server:${REVISION}`]);
  });

  it('removes the staged CLI package when the checkout build fails', () => {
    const { run } = release({ runtime: 'crio', digests: [], path: checkoutFactory(), buildCode: 125 });
    expect(run).toThrow(/podman build/);
    expect(fs.existsSync(nodePath.join(checkout, STAGED_CLI_PACKAGE))).toBe(false);
  });

  it('imports the host build into containerd with its digests', () => {
    const { run, commands } = release({
      runtime: 'containerd',
      digests: ['localhost/cyberia-server@sha256:def'],
      path: checkoutFactory(),
    });
    run();
    expect(commands.find((command) => command.includes(' ctr '))).toContain('images import --digests');
  });

  describe('on workload nodes other than this host', () => {
    beforeEach(() => vi.spyOn(process, 'getuid').mockReturnValue(0));

    it('streams the build into a remote node over SSH and pins the digest that node resolves', () => {
      const { run, commands } = release({
        runtime: 'crio',
        digests: [],
        path: checkoutFactory(),
        nodes: ['worker'],
        sshKeyPath: '/deploy/key',
        peers: { worker: { host: '192.168.1.191', runtime: 'crio', digests: ['localhost/cyberia-server@sha256:arc'] } },
      });
      expect(run()).toBe('localhost/cyberia-server@sha256:arc');
      const ship = commands.find((command) => command.startsWith(`podman save '${BUILT}' | ssh `));
      expect(ship).toContain(`-i /deploy/key `);
      expect(ship).toContain(`${PEER_USER}@192.168.1.191 `);
      expect(ship).toMatch(/sudo -n sh -c .*podman load/);
      expect(commands.some((command) => / ctr |podman save -o /.test(command))).toBe(false);
    });

    it('pins the digest every node resolves, loading the archive on this host too', () => {
      const { run, commands } = release({
        runtime: 'crio',
        digests: ['localhost/cyberia-server@sha256:build', 'localhost/cyberia-server@sha256:arc'],
        path: checkoutFactory(),
        nodes: ['control', 'worker'],
        peers: { worker: { host: '192.168.1.191', runtime: 'crio', digests: ['localhost/cyberia-server@sha256:arc'] } },
      });
      expect(run()).toBe('localhost/cyberia-server@sha256:arc');
      expect(commands).toContain(`podman save '${BUILT}' | podman load`);
    });

    it('refuses a release whose nodes share no digest', () => {
      const { run, commands } = release({
        runtime: 'crio',
        digests: [],
        path: checkoutFactory(),
        nodes: ['a', 'b'],
        peers: {
          a: { host: '10.0.0.1', runtime: 'crio', digests: ['localhost/cyberia-server@sha256:one'] },
          b: { host: '10.0.0.2', runtime: 'containerd', digests: ['localhost/cyberia-server@sha256:two'] },
        },
      });
      expect(run).toThrow(`No digest of ${BUILT} resolves on every node: a, b`);
      expect(commands.find((command) => command.includes('@10.0.0.2 ') && command.includes('podman save'))).toMatch(
        /ctr -n k8s\.io images import --digests -/,
      );
    });

    it('streams the build into each kind node container', () => {
      const { run, commands } = release({
        runtime: 'crio',
        digests: [],
        path: checkoutFactory(),
        nodes: ['kind-worker'],
        kind: true,
        peers: { 'kind-worker': { digests: ['localhost/cyberia-server@sha256:kind'] } },
      });
      expect(run()).toBe('localhost/cyberia-server@sha256:kind');
      expect(commands).toContain(
        `podman save '${BUILT}' | docker exec -i 'kind-worker' sh -c 'ctr -n k8s.io images import --digests -'`,
      );
      expect(commands.some((command) => command.includes('kind load'))).toBe(false);
    });

    it('pulls the CI image inside a kind node for the public channel', () => {
      const { run, commands } = release({
        runtime: 'crio',
        digests: [],
        nodes: ['kind-worker'],
        kind: true,
        peers: { 'kind-worker': { digests: ['docker.io/underpost/cyberia-server@sha256:pub'] } },
      });
      expect(run()).toBe('docker.io/underpost/cyberia-server@sha256:pub');
      expect(commands.find((command) => command.includes(' pull '))).toMatch(/^docker exec -i 'kind-worker' sh -c /);
    });
  });

  it('resolves a tag to the digest the registry holds now', () => {
    const { commands } = release({ runtime: 'crio', digests: ['docker.io/underpost/engine-cyberia@sha256:fed'] });
    expect(UnderpostImage.API.digest({ reference: 'underpost/engine-cyberia:v3.5.0' })).toBe(
      'docker.io/underpost/engine-cyberia@sha256:fed',
    );
    expect(commands.find((command) => command.includes(' pull '))).toContain(`'underpost/engine-cyberia:v3.5.0'`);
    expect(UnderpostImage.API.digest({ reference: 'underpost/engine-cyberia@sha256:fed' })).toBe(
      'docker.io/underpost/engine-cyberia@sha256:fed',
    );
    expect(() => UnderpostImage.API.digest({ reference: '' })).toThrow(/needs an image reference/);
  });

  it('refuses a moving reference, and an image the runtime holds no digest for', () => {
    expect(() => release({ runtime: 'crio', digests: [] }).run()).toThrow(
      /No digest of underpost\/cyberia-server:latest resolves on every node/,
    );
    expect(() => UnderpostImage.API.release({ imageName: 'underpost/cyberia-server', revision: 'main' })).toThrow(
      /exact 40-character/,
    );
  });
});

describe('image node selection', () => {
  const PEER = { via: 'git_super_admin@192.168.1.191:22', host: '192.168.1.191', port: 22, user: 'git_super_admin' };
  const IMAGES = {
    images: [{ id: 'b56d78aee1b13f00', repoTags: ['docker.io/library/mongo:latest'], size: '1120000000' }],
  };
  let commands;

  beforeEach(() => vi.spyOn(console, 'log').mockImplementation(() => {}));
  afterEach(() => vi.restoreAllMocks());

  /**
   * `worker` is a peer whose CRI-O holds `remote`; this host runs containerd and holds `local`. `inspecti`
   * fails for an image a runtime does not hold, as crictl does.
   */
  const fleet = ({ remote = [], local = [] } = {}) => {
    commands = [];
    vi.spyOn(process, 'getuid').mockReturnValue(0);
    vi.spyOn(Underpost.event, 'kubernetesNodeTarget').mockImplementation((node) =>
      node === 'worker' ? { ...PEER, keyPath: '/peer' } : { via: 'local' },
    );
    vi.spyOn(shell, 'exec').mockImplementation((command) => {
      commands.push(command);
      const onPeer = command.includes(`@${PEER.host} `);
      const held = (onPeer ? remote : local).some((image) => command.includes(image));
      const missing = command.includes('inspecti') && !held;
      const stdout = command.includes('test -S')
        ? onPeer
          ? 'crio'
          : 'containerd'
        : command.includes(' images')
          ? JSON.stringify(IMAGES)
          : command.includes('inspecti') && held
            ? JSON.stringify({ status: { repoDigests: [] } })
            : command.includes(' ps -a')
              ? '{}'
              : '';
      return { code: missing ? 1 : 0, stdout, stderr: '', toString: () => stdout };
    });
  };
  const ranOnPeer = (fragment) =>
    commands.filter((command) => command.includes(`@${PEER.host} `) && command.includes(fragment));

  it('lists the images of each named node, reaching a peer through its node identity', async () => {
    fleet();
    const row = { image: 'docker.io/library/mongo', tag: 'latest', id: 'b56d78aee1b13', size: 1120000000 };
    expect(await UnderpostImage.API.list({ nodes: 'worker,control' })).toMatchObject([
      { node: 'worker', ...row },
      { node: 'control', ...row },
    ]);
    expect(ranOnPeer(' images')[0]).toContain('crio.sock');
  });

  it('acts on this host when no node is named, and on kind-worker with --kind', async () => {
    fleet();
    await UnderpostImage.API.list({});
    await UnderpostImage.API.list({ kind: true });
    expect(commands.filter((command) => command.includes(' images'))).toEqual([
      expect.stringMatching(/^env PATH=.* crictl --runtime-endpoint 'unix:\/\/\/run\/containerd\/containerd\.sock'/),
      expect.stringMatching(/^docker exec -i 'kind-worker' sh -c /),
    ]);
  });

  it('acts on the K3s of the selected VMs of a hypervisor, of each one with --k3s alone, and on this host elsewhere', async () => {
    fleet();
    vi.mocked(Underpost.event.kubernetesNodeTarget).mockRestore();
    const cwd = process.cwd();
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'image-hypervisor-'));
    const declare = (hypervisor) =>
      fs.outputJsonSync(nodePath.join(root, 'engine-private/deploy/conf.hypervisor.json'), {
        hypervisors: { [hypervisor]: { cluster: 'lab' } },
        machines: { 'vm-0': { hypervisor, role: 'server' }, 'vm-1': { hypervisor, role: 'agent' } },
      });
    process.chdir(root);
    try {
      declare(os.hostname());
      expect((await UnderpostImage.API.prune({ k3s: true, dryRun: true })).map(({ node }) => node)).toEqual([
        'vm-0',
        'vm-1',
      ]);
      const reads = commands.filter((command) => command.includes(' images'));
      expect(reads).toHaveLength(2);
      expect(reads[1]).toMatch(
        /^'env' 'PATH=[^']*\/snap\/bin' 'lxc' '--project' '[^']+' 'exec' 'vm-1' '--' 'sh' '-c' /,
      );
      expect(reads[1]).toContain('k3s/containerd/containerd.sock');
      expect((await UnderpostImage.API.list({ k3s: true, nodes: 'vm-0' })).map(({ node }) => node)).toEqual(['vm-0']);
      expect(() => Underpost.event.kubernetesNodeTarget('vm-0')).toThrow(`'vm-0' is a VM of ${os.hostname()}`);

      declare('another-host');
      commands.length = 0;
      await UnderpostImage.API.list({ k3s: true });
      expect(commands.filter((command) => command.includes('lxc'))).toEqual([]);
      vi.spyOn(Underpost.event, 'spokeTarget').mockReturnValue({
        ...PEER,
        user: 'root',
        principalId: 'service:fleet-sync',
      });
      const request = vi.spyOn(Underpost.ssh, 'runRequest').mockResolvedValue('[{"node":"vm-1","state":"inactive"}]');
      await UnderpostImage.API.list({ k3s: true, nodes: 'vm-1' });
      expect(request.mock.calls[0][0]).toMatchObject({
        host: PEER.host,
        args: { argv: ['image', '--ls', '--k3s', '--nodes', 'vm-1', '--json'] },
      });
    } finally {
      process.chdir(cwd);
      fs.removeSync(root);
    }
  });

  it('removes an image from each named node, with time for a large one', async () => {
    fleet();
    await UnderpostImage.API.rm({ imageName: 'mongo:latest', nodes: 'worker' });
    expect(ranOnPeer('rmi')[0]).toMatch(/--timeout 10m rmi .*mongo:latest/);
  });

  describe('a node whose service key takes signed requests only', () => {
    const service = () =>
      vi.spyOn(Underpost.event, 'kubernetesNodeTarget').mockReturnValue({
        host: PEER.host,
        user: 'root',
        keyPath: '/fleet',
        principalId: 'service:fleet-sync',
        via: `root@${PEER.host}:22`,
      });

    it('lists, prunes and removes there with the same operation, and opens no shell', async () => {
      fleet();
      service();
      const rows = [
        { node: 'its-own-name', image: 'a', id: '1', state: 'active', result: 'failed' },
        { node: 'its-own-name', image: 'b', id: '2', state: 'inactive', result: 'removed' },
      ];
      const request = vi.spyOn(Underpost.ssh, 'runRequest').mockResolvedValue(JSON.stringify(rows));
      expect(await UnderpostImage.API.list({ nodes: 'worker', inactive: true, k3s: true })).toMatchObject([
        { node: 'worker', id: '2' },
      ]);
      // A failed removal ends the request with exit 1: its rows are still the report.
      request.mockRejectedValueOnce(Object.assign(new Error('exit 1'), { stdout: JSON.stringify(rows) }));
      expect(await UnderpostImage.API.prune({ nodes: 'worker', includeLocal: true, dryRun: true })).toHaveLength(2);
      expect(process.exitCode).toBe(1);
      process.exitCode = 0;
      await UnderpostImage.API.rm({ imageName: 'b:1', nodes: 'worker' });
      expect(request.mock.calls.map(([{ args }]) => args.argv.join(' '))).toEqual([
        'image --ls --k3s --json',
        'image --prune --include-local --dry-run --json',
        'image --rm b:1',
      ]);
      for (const [call] of request.mock.calls)
        expect(call).toMatchObject({ action: 'cli', remote: true, host: PEER.host, user: 'root' });
      expect(ranOnPeer('')).toEqual([]);
    });

    it('refuses an operation that needs a shell, at once, and takes another key for it', () => {
      fleet();
      service();
      expect(() => UnderpostImage.API.digest({ reference: 'mongo:latest', nodes: 'worker' })).toThrow(
        /the key of worker takes signed requests only/,
      );
      expect(commands).toEqual([]);
      expect(() =>
        UnderpostImage.API.digest({ reference: 'mongo:latest', nodes: 'worker', sshKeyPath: '/mine' }),
      ).toThrow(/No digest of mongo:latest/);
    });
  });

  it('pulls a Docker Hub image only into the nodes that do not hold it', () => {
    fleet({ remote: ['mongo:latest'] });
    UnderpostImage.API.pullDockerHubImage({ dockerhubImage: 'mongo', nodes: 'worker,control' });
    const pulls = commands.filter((command) => command.includes(' pull '));
    expect(pulls).toHaveLength(1);
    expect(pulls[0]).not.toContain(PEER.host);
  });

  it('streams an image archive into the runtime of each named node', () => {
    fleet();
    const archive = nodePath.join(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'image-import-')), 'app.tar');
    fs.writeFileSync(archive, 'tar');
    try {
      UnderpostImage.API.importTar({ importTar: archive, nodes: 'worker' });
      UnderpostImage.API.importTar({ importTar: archive, kubeadm: true });
      UnderpostImage.API.importTar({ importTar: archive });
    } finally {
      fs.removeSync(nodePath.dirname(archive));
    }
    const loads = commands.filter((command) => command.startsWith(`cat '${archive}' | `));
    expect(loads).toHaveLength(2);
    expect(loads[0]).toMatch(new RegExp(`@${PEER.host} .*podman load`));
    expect(loads[1]).toBe(`cat '${archive}' | ctr -n k8s.io images import --digests -`);
  });
});

describe('images in use', () => {
  const DIGEST = `sha256:${'d'.repeat(64)}`;
  const DEFAULT_IMAGE = `docker.io/${Underpost.deploy.defaultImageFactory()}`;
  const id = (letter) => letter.repeat(64);
  const image = (letter, repoTags, fields = {}) => ({ id: id(letter), repoTags, size: '1980000000', ...fields });
  const container = (fields, pod = 'web-1') => ({
    labels: { 'io.kubernetes.pod.namespace': 'apps', 'io.kubernetes.pod.name': pod },
    ...fields,
  });
  let removed;

  /** A runtime with `images` and `containers`; `rmi` removes an image, or fails as `failing` says. */
  const runtime = ({ images, containers = [], failing = {}, onRemove = () => {} }) => {
    removed = [];
    vi.spyOn(process, 'getuid').mockReturnValue(0);
    vi.spyOn(shell, 'exec').mockImplementation((command) => {
      const target = command.match(/ rmi '([^']+)'/)?.[1];
      const error = target ? (failing[target] ?? '') : '';
      if (target && !error) removed.push(target);
      if (target) onRemove(target);
      const stdout = command.includes('test -S')
        ? 'crio'
        : command.includes(' images -o json')
          ? JSON.stringify({ images })
          : command.includes(' ps -a -o json')
            ? JSON.stringify({ containers })
            : '';
      return { code: error ? 1 : 0, stdout, stderr: error, toString: () => stdout };
    });
  };

  let printed;
  let stateRoot;
  const stateHome = process.env.XDG_STATE_HOME;
  beforeEach(() => {
    printed = [];
    stateRoot = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'image-prune-'));
    process.env.XDG_STATE_HOME = stateRoot;
    vi.spyOn(console, 'log').mockImplementation((text) => printed.push(text));
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = 0;
    if (stateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = stateHome;
    fs.removeSync(stateRoot);
  });

  it('finds the users of an image by its id, tag or digest, as CRI-O and containerd name it', async () => {
    runtime({
      images: [
        image('a', ['r/by-id:1']),
        { ...image('b', ['r/by-prefixed-id:1']), id: `sha256:${id('b')}` },
        image('c', ['r/by-tag:1', 'r/by-tag:2']),
        image('d', [], { repoDigests: [`r/by-digest@${DIGEST}`] }),
        image('e', ['registry.k8s.io/pause:3.10'], { pinned: true }),
        image('f', ['localhost:5000/r/unused:1']),
      ],
      containers: [
        container({ imageRef: id('a') }),
        container({ imageRef: id('a') }, 'web-2'),
        container({ image: { image: `sha256:${id('b')}` } }),
        container({ image: { image: 'r/by-tag:2' }, imageRef: 'unknown' }),
        container({ imageRef: `r/by-digest@${DIGEST}` }),
      ],
    });
    const rows = await UnderpostImage.API.list({ kubeadm: true });
    expect(rows.map(({ image, tag, state, pods }) => [image, tag, state, pods.join()])).toEqual([
      ['r/by-id', '1', 'active', 'apps/web-1,apps/web-2'],
      ['r/by-prefixed-id', '1', 'active', 'apps/web-1'],
      ['r/by-tag', '1', 'active', 'apps/web-1'],
      ['r/by-tag', '2', 'active', 'apps/web-1'],
      ['r/by-digest', '', 'active', 'apps/web-1'],
      ['registry.k8s.io/pause', '3.10', 'pinned', ''],
      ['localhost:5000/r/unused', '1', 'inactive', ''],
    ]);
    expect(rows[1].id).toBe('b'.repeat(13));
    await UnderpostImage.API.list({ inactive: true, field: 'id' });
    expect(printed.at(-1)).toBe('f'.repeat(13));
  });

  it('gives no state when a container uses an image that is not listed', async () => {
    runtime({ images: [image('a', ['r/a:1'])], containers: [container({ imageRef: id('z') })] });
    await expect(UnderpostImage.API.list({})).rejects.toThrow(/apps\/web-1 uses z+, which is not listed/);
    await expect(UnderpostImage.API.prune({})).rejects.toThrow(/not listed/);
    expect(removed).toEqual([]);
  });

  it('prunes each unused image once, and keeps the images in use, local and default ones', async () => {
    const images = [
      image('a', ['r/used:1']),
      image('b', ['r/old:1', 'r/old:2']),
      image('c', ['localhost/app:rel-1']),
      image('d', [DEFAULT_IMAGE]),
      image('e', ['r/pinned:1'], { pinned: true }),
    ];
    runtime({ images, containers: [container({ imageRef: id('a') })] });
    const resultOf = async (options) =>
      (await UnderpostImage.API.prune(options)).map(({ image, tag, result }) => `${image}:${tag} ${result}`);
    await expect(UnderpostImage.API.prune({ field: 'name' })).rejects.toThrow(/--field name: the fields are node/);
    expect(await resultOf({ dryRun: true })).toEqual([
      'r/old:1 removable',
      'r/old:2 removable',
      'localhost/app:rel-1 kept',
      `${DEFAULT_IMAGE} kept`,
    ]);
    expect(removed).toEqual([]);
    await resultOf({});
    expect(removed).toEqual(['b'.repeat(13)]);
    removed.length = 0;
    await resultOf({ includeLocal: true });
    expect(removed).toEqual(['b'.repeat(13), 'c'.repeat(13)]);
  });

  it('keeps the images of the releases its retention keeps, with --include-local, and every release with none', async () => {
    const release = (day) => `rel-202612${day}T000000000Z-abcdef`;
    const images = [
      image('a', [`localhost/server:${release(14)}`]),
      image('b', [`localhost/server:${release(13)}`]),
      image('c', [`localhost/server:${release(12)}`]),
      image('d', [`localhost/server:${release(11)}`]),
      image('e', [`localhost/client:${release(14)}`]),
      image('2', ['localhost/server:dev']),
    ];
    runtime({ images, containers: [container({ imageRef: id('b') })] });
    const outcome = (rows) => rows.map(({ image: name, tag, result, reason }) => [name, tag, result, reason]);
    const keepRelease = `${release(13)}=active,${release(12)}=rollback,${release(14)}=incoming`;
    expect(outcome(await UnderpostImage.API.prune({ includeLocal: true, dryRun: true, keepRelease }))).toEqual([
      ['localhost/server', release(14), 'kept', 'incoming release'],
      ['localhost/server', release(12), 'kept', 'rollback release'],
      ['localhost/server', release(11), 'removable', ''],
      ['localhost/client', release(14), 'kept', 'incoming release'],
      ['localhost/server', 'dev', 'removable', ''],
    ]);
    await UnderpostImage.API.prune({ includeLocal: true, keepRelease });
    expect(removed).toEqual(['d', '2'].map((letter) => letter.repeat(13)));

    // No release records on this host: every release stays.
    expect(outcome(await UnderpostImage.API.prune({ includeLocal: true, dryRun: true })).slice(0, 2)).toEqual([
      ['localhost/server', release(14), 'kept', 'release, no release records on this host'],
      ['localhost/server', release(12), 'kept', 'release, no release records on this host'],
    ]);
    // Its lifecycle store holds them, no group deploys them and no pod runs them: the newest is incoming.
    for (const day of [11, 12, 13, 14])
      fs.outputFileSync(nodePath.join(releaseDirectory('dd-test', release(day)), 'plan.json'), '{}');
    const kept = (rows) => outcome(rows).filter(([, , result]) => result === 'kept');
    expect(kept(await UnderpostImage.API.prune({ includeLocal: true, dryRun: true }))).toEqual([
      ['localhost/server', release(14), 'kept', 'incoming release'],
      ['localhost/client', release(14), 'kept', 'incoming release'],
    ]);
    expect(kept(await UnderpostImage.API.prune({ includeLocal: true, dryRun: true, activeOnly: true }))).toEqual([]);
  });

  it('goes on after a failed removal and exits 1, and keeps an image a container took meanwhile', async () => {
    const containers = [];
    runtime({
      images: [image('a', ['r/a:1']), image('b', ['r/b:1']), image('c', ['r/c:1'])],
      containers,
      failing: { ['a'.repeat(13)]: 'line\nDeadlineExceeded' },
      onRemove: () => containers.push(container({ imageRef: id('b') })),
    });
    expect((await UnderpostImage.API.prune({})).map(({ result, reason }) => [result, reason])).toEqual([
      ['failed', 'DeadlineExceeded'],
      ['kept', 'in use now'],
      ['removed', ''],
    ]);
    expect(process.exitCode).toBe(1);
  });

  it('lists the images the pod specifications name, one for each line', async () => {
    vi.spyOn(shell, 'exec').mockReturnValue({
      code: 0,
      stdout: 'apps/web-1\tnode-a\tr/init:1 r/web:1 r/web:1\napps/job-1\tnode-b\t r/job:1\n',
      stderr: '',
    });
    await UnderpostImage.API.list({ spec: true, field: 'node,image' });
    expect(printed).toEqual(['node-a\tr/init:1\nnode-a\tr/web:1\nnode-b\tr/job:1']);
  });
});
