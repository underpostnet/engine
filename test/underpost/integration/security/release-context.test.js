// The execution context of a private release with real Git, real SSH signatures and a real `npm ci`: the context is
// installed in the release directory, sealed by a receipt, and runs the operation of the plan. `systemd-run` is the one
// stand-in: the host runs the command of the unit with the environment and the bind mounts of its arguments.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import childProcess from 'node:child_process';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { runCommand } from '@underpostnet/runtime/process';
import {
  INSTALL_SCRIPT,
  installedProblems,
  prepareContexts,
  preparedContextProblems,
  runHostOperation,
} from '../../../../packages/underpost-cli/src/server/release/context-preparation.js';
import { releaseContextsFactory } from '../../../../packages/underpost-cli/src/server/release/release-context.js';
import {
  privateReleasePlanFactory,
  releaseDirectory,
  releaseIdFactory,
  signReleaseFile,
} from '../../../../packages/underpost-cli/src/server/release/private-release-manifest.js';
import { savePlan, sha256File } from '../../../../packages/underpost-cli/src/server/release/private-release.js';
import {
  releaseProgress,
  resumeStep,
} from '../../../../packages/underpost-cli/src/server/release/release-operation.js';
import { reclaimableParts } from '../../../../packages/underpost-cli/src/server/release/release-retention.js';
import { startEgressProxy } from '../../../../packages/underpost-cli/src/server/release/egress-proxy.js';
import { dependencyPolicyOf } from '../../../../packages/underpost-cli/src/server/release/dependency-policy.js';
import { installToolchainOf } from '../../../../packages/underpost-cli/src/server/build/evidence.js';
import { RESOURCES, buildNodeOf } from '../../support/release-plan.js';

const POLICY = dependencyPolicyOf({
  capabilities: { build: { endpoints: [{ host: 'registry.npmjs.org', category: 'npm-registry' }] } },
});
const CATALOG = {
  runtime: 'express',
  packageName: 'product',
  packageBin: { product: 'bin/index.js' },
  capabilities: {
    commands: { check: 'product.local' },
    hostOperations: {
      'check-domains': {
        command: ['check'],
        component: 'engine',
        values: ['PORT', 'ABSENT'],
        presence: ['SERVICE_KEY'],
      },
    },
  },
};
const MANIFEST = {
  name: 'product',
  version: '1.0.0',
  workspaces: ['packages/kit'],
  dependencies: { '@x/kit': '1.0.0' },
};
const LOCKFILE = {
  name: 'product',
  version: '1.0.0',
  lockfileVersion: 3,
  requires: true,
  packages: {
    '': MANIFEST,
    'node_modules/@x/kit': { resolved: 'packages/kit', link: true },
    'packages/kit': { name: '@x/kit', version: '1.0.0' },
  },
};
const PRODUCT = [
  "import { kit } from '@x/kit';",
  "if (!process.argv.includes('--help')) process.stdout.write(JSON.stringify({ kit, argv: process.argv.slice(2), env: process.env }));",
  '',
].join('\n');
const UNIT_ROOT = '/run/underpost-context';

describe('the execution context of a private release', () => {
  const saved = {};
  const units = [];
  let root;
  let key;
  let allowedSigners;
  let failure;

  const git = (cwd, ...args) => childProcess.execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();

  /** A source of the plan: one commit of `files`. */
  const sourceOf = (repository, files) => {
    const work = nodePath.join(root, 'work', repository);
    fs.mkdirpSync(work);
    git(work, 'init', '-q', '-b', 'main');
    for (const [path, content] of Object.entries(files)) fs.outputFileSync(nodePath.join(work, path), content);
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', 'source');
    return {
      ...{ repository: `fixture/${repository}`, commit: git(work, 'rev-parse', 'HEAD') },
      tree: git(work, 'rev-parse', 'HEAD^{tree}'),
    };
  };

  /** The argument that systemd gives to the program of a unit: `$$` is a dollar sign, `${NAME}` a variable of the unit. */
  const expanded = (text, env) =>
    text.replace(/\$(?:\$|\{([^}]*)\})/g, (match, name) => (match === '$$' ? '$' : (env[name] ?? '')));

  /** Runs the command of a `systemd-run` line with its environment and bind mounts alone; every other program runs. */
  const run = async (command, args, options = {}) => {
    if (command !== 'systemd-run') return runCommand(command, args, options);
    const start = args.indexOf('/bin/bash');
    const flags = args.slice(0, start);
    const property = (name) =>
      flags.find((flag) => flag.startsWith(`--property=${name}=`))?.slice(`--property=${name}=`.length) ?? '';
    const binds = `${property('BindReadOnlyPaths')} ${property('BindPaths')}`
      .split(' ')
      .filter(Boolean)
      .map((bind) => bind.split(':'));
    const seen = (text) => binds.reduce((value, [host, unit]) => value.replaceAll(unit, host), text);
    const env = Object.fromEntries(
      flags
        .filter((flag) => flag.startsWith('--setenv='))
        .map((flag) => flag.slice('--setenv='.length))
        .map((pair) => [pair.slice(0, pair.indexOf('=')), seen(pair.slice(pair.indexOf('=') + 1))]),
    );
    const unit = { flags, property, env, output: '' };
    units.push(unit);
    if (failure && options.outputFile) {
      fs.appendFileSync(options.outputFile, failure);
      return { code: 1, stdout: '', stderr: '' };
    }
    const given = args.slice(start + 1).map((arg) => seen(expanded(arg, env)));
    const result = await runCommand('/bin/bash', given, {
      ...options,
      inherit: false,
      env: { ...env, HOME: nodePath.join(root, 'home') },
    });
    unit.output = result.stdout;
    return result;
  };

  /** An approved, acquired release of the product; `catalog` declares its host operations. */
  const releaseOf = ({ deployId = 'dd-x', catalog = CATALOG } = {}) => {
    const name = `engine-${deployId.slice(3)}`;
    const sources = {
      controlPlane: { ...sourceOf(`engine-control-private`, { 'a.txt': deployId }), transport: 'git', lineage: null },
      shared: sourceOf('engine-private', { 'b.txt': deployId }),
      workload: sourceOf(`${name}-private`, {
        'package.json': JSON.stringify({ ...MANIFEST, type: 'module' }),
        'package-lock.json': JSON.stringify(LOCKFILE),
        '.env.production': 'SERVICE_KEY=tracked\n',
        'bin/product.js': PRODUCT,
        'packages/kit/package.json': JSON.stringify({ name: '@x/kit', version: '1.0.0', main: 'index.js' }),
        'packages/kit/index.js': "export const kit = 'installed';\n",
      }),
      workloadConfig: sourceOf(`${name}-config-private`, {
        [`conf/${deployId}/package.json`]: JSON.stringify({ name: 'engine', type: 'module' }),
        [`conf/${deployId}/conf.server.json`]: '{}',
      }),
      products: [],
    };
    const workload = nodePath.join(root, 'work', `${name}-private`);
    const toolchain = installToolchainOf();
    const components = [{ component: 'engine', repository: 'x/engine', source: 'workload', resources: RESOURCES }];
    const plan = privateReleasePlanFactory({
      ...{ releaseId: releaseIdFactory(), deployId, actor: 'operator', controlHost: 'control', sources, components },
      dependencies: {
        ...{ profile: 'connected', policy: POLICY, toolchain },
        lockfiles: [
          { path: 'workload/package-lock.json', sha256: sha256File(nodePath.join(workload, 'package-lock.json')) },
        ],
      },
      target: { namespace: 'apps', nodes: ['control'] },
      previousGroup: '',
      visibility: [{ repository: 'fixture/engine-control-private', visibility: 'private' }],
      buildNode: buildNodeOf('control'),
      executionContexts: releaseContextsFactory({
        ...{ deployId, catalog, components, sources, policy: POLICY, toolchain, node: 'control' },
        installation: {
          manifest: fs.readFileSync(nodePath.join(workload, 'package.json'), 'utf8'),
          lockfile: fs.readFileSync(nodePath.join(workload, 'package-lock.json'), 'utf8'),
        },
      }).map((context) => ({ ...context, resources: { ...context.resources, diskBytes: 64 * 1024 ** 2 } })),
    });
    signReleaseFile({ file: savePlan({ plan }).plan, key });
    const directory = releaseDirectory(deployId, plan.releaseId);
    for (const [section, { repository }] of Object.entries(sources).filter(([, { repository }]) => repository))
      git(
        ...[root, 'clone', '-q', '--bare', nodePath.join(root, 'work', repository.split('/')[1])],
        nodePath.join(directory, 'sources', `${section}.git`),
      );
    fs.writeJsonSync(nodePath.join(directory, 'acquired.json'), {});
    fs.removeSync(nodePath.join(root, 'work'));
    return { plan, directory, context: plan.executionContexts[0] };
  };
  const prepare = ({ plan }, node = 'control') =>
    prepareContexts({ releaseId: plan.releaseId, allowedSigners, node, run });

  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'release-context-'));
    for (const name of ['GIT_CONFIG_GLOBAL', 'XDG_STATE_HOME']) saved[name] = process.env[name];
    process.env.GIT_CONFIG_GLOBAL = nodePath.join(root, 'gitconfig');
    fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, '[user]\n\tname = fixture\n\temail = fixture@example.invalid\n');
    process.env.XDG_STATE_HOME = nodePath.join(root, 'state');
    fs.mkdirpSync(nodePath.join(root, 'home'));
    key = nodePath.join(root, 'operator');
    childProcess.execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'operator', '-f', key]);
    allowedSigners = nodePath.join(root, 'allowed_signers');
    fs.writeFileSync(
      allowedSigners,
      `operator namespaces="underpost-release" ${fs.readFileSync(`${key}.pub`, 'utf8').trim()}\n`,
    );
    units.length = 0;
    failure = '';
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(saved))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    fs.removeSync(root);
  });

  it('installs the locked tree in its own directory, seals it with a receipt, and prepares it once', async () => {
    const release = releaseOf();
    const { plan, directory, context } = release;
    expect(releaseProgress(directory)['prepare-context']).toBe(false);
    expect(await prepare(release)).toEqual([{ contextId: 'dd-x-host', result: 'prepared' }]);
    const at = nodePath.join(directory, 'contexts/dd-x-host');
    expect(fs.readdirSync(nodePath.dirname(at))).toEqual(['dd-x-host']);
    expect(fs.readdirSync(at).sort()).toEqual(['install.log', 'receipt.json', 'runtime', 'tree']);
    expect(fs.realpathSync(nodePath.join(at, 'tree/node_modules/@x/kit'))).toBe(
      fs.realpathSync(nodePath.join(at, 'tree/packages/kit')),
    );
    expect(fs.existsSync(nodePath.join(at, 'tree/.env.production'))).toBe(false);
    expect(fs.existsSync(nodePath.join(at, 'tree/engine-private/conf/dd-x/conf.server.json'))).toBe(true);
    const receipt = fs.readJsonSync(nodePath.join(at, 'receipt.json'));
    expect(receipt).toMatchObject({ releaseId: plan.releaseId, planDigest: plan.digest, context });
    expect(receipt.install).toMatchObject({ exitCode: 0, log: expect.stringMatching(/^[0-9a-f]{64}$/) });
    for (const time of [receipt.startedAt, receipt.endedAt]) expect(time).toMatch(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
    expect(preparedContextProblems({ plan, context, directory, node: 'control' })).toEqual([]);
    expect(releaseProgress(directory)['prepare-context']).toBe(true);
    expect(reclaimableParts(directory)).toEqual(
      expect.arrayContaining(['contexts/dd-x-host/tree', 'contexts/dd-x-host/runtime']),
    );
    const count = units.length;
    expect(await prepare(release)).toEqual([{ contextId: 'dd-x-host', result: 'ready' }]);
    expect(units).toHaveLength(count);
  }, 60_000);

  it('keeps the way out open while npm runs, and returns the exit code of npm', async () => {
    const socket = nodePath.join(root, 'egress.sock');
    const log = nodePath.join(root, 'egress.jsonl');
    // Asks the proxy, through the forwarder, for a host that the policy lacks, after the shell started its last step.
    const npm = nodePath.join(root, 'npm.mjs');
    fs.writeFileSync(
      npm,
      [
        "import http from 'node:http';",
        'await new Promise((resolve) => setTimeout(resolve, 200));',
        "const request = http.request({ port: process.env.PORT, method: 'CONNECT', path: 'mirror.test:443' });",
        "request.on('connect', ({ statusCode }) => process.exit(statusCode === 403 ? Number(process.env.CODE) : 9));",
        "request.on('error', () => process.exit(8)).end();",
      ].join('\n'),
    );
    const forwarder = nodePath.resolve('packages/underpost-cli/src/server/release/egress-forwarder.js');
    const proxy = await startEgressProxy({ policy: POLICY, log, path: socket });
    try {
      for (const code of [0, 7])
        expect(
          (
            await runCommand(
              '/bin/bash',
              ['-c', INSTALL_SCRIPT, 'context-install', root, forwarder, '43128', socket, npm],
              { env: { PATH: process.env.PATH, PORT: '43128', CODE: `${code}` }, silentOnError: true },
            )
          ).code,
        ).toBe(code);
    } finally {
      await proxy.close();
    }
    expect(fs.readFileSync(log, 'utf8')).toMatch(/"host":"mirror.test","port":443,"allowed":false/);
  }, 30_000);

  it('gives package code no key, no kubeconfig, no socket, no variable of the host and no way out but the proxy', async () => {
    process.env.GITHUB_TOKEN = 'host-token';
    try {
      const release = releaseOf();
      await prepare(release);
      const [install, probe] = units;
      for (const unit of [install, probe]) {
        const { property } = unit;
        for (const name of ['DynamicUser', 'ProtectHome', 'PrivateDevices', 'PrivateNetwork', 'RestrictNamespaces'])
          expect(property(name), name).toBe('yes');
        expect(property('CapabilityBoundingSet')).toBe('');
        expect(property('InaccessiblePaths').split(' ')).toEqual(
          expect.arrayContaining([
            ...['-/root', '-/etc/kubernetes/admin.conf', '-/etc/underpost', '-/run/underpost'],
            ...['-/run/containerd/containerd.sock', '-/var/run/crio/crio.sock', '-/var/run/docker.sock'],
          ]),
        );
        for (const name of ['MemoryMax', 'CPUQuota', 'TasksMax', 'RuntimeMaxSec'])
          expect(parseInt(property(name), 10), name).toBeGreaterThan(0);
        expect(unit.flags.join(' ')).not.toMatch(/host-token|SSH_AUTH_SOCK|KUBECONFIG|GITHUB_TOKEN/);
      }
      expect(Object.keys(install.env).sort()).toEqual(
        ['CI', 'HOME', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'PATH', 'http_proxy', 'https_proxy', 'no_proxy'].sort(),
      );
      expect(install.property('BindPaths')).toMatch(new RegExp(`/install:${UNIT_ROOT}/install$`));
      expect(probe.property('BindPaths')).toBe('');
      expect(Object.keys(probe.env).sort()).toEqual(['CI', 'DEFAULT_DEPLOY_ID', 'HOME', 'NODE_ENV', 'PATH']);
    } finally {
      delete process.env.GITHUB_TOKEN;
    }
  }, 60_000);

  it('runs an operation of the plan with the declared values, and a secret only as set', async () => {
    const release = releaseOf();
    const { plan, directory } = release;
    const operation = (name, node = 'control') =>
      runHostOperation({
        ...{ plan, directory, name, node, run },
        values: { PORT: '4000', SERVICE_KEY: 'the-secret', DB_PASSWORD: 'other-secret' },
      });
    await expect(operation('check-domains')).rejects.toThrow(
      'context dd-x-host on control is not prepared: run private-release prepare-context',
    );
    await prepare(release);
    await operation('check-domains');
    const { env, output, flags } = units.at(-1);
    expect(JSON.parse(output)).toMatchObject({ kit: 'installed', argv: ['check'], env: { PORT: '4000' } });
    expect(env).toMatchObject({ NODE_ENV: 'production', DEFAULT_DEPLOY_ID: 'dd-x', PORT: '4000', SERVICE_KEY: 'set' });
    expect(env).not.toHaveProperty('ABSENT');
    expect(flags.join(' ')).not.toMatch(/the-secret|other-secret/);
    await expect(operation('drop-data')).rejects.toThrow(/has no host operation drop-data/);
    await expect(operation('check-domains', 'worker')).rejects.toThrow(/dd-x-host on control: this is node worker/);
  }, 60_000);

  it('refuses a context whose tree, runtime, receipt or plan changed, and prepares it again', async () => {
    const release = releaseOf();
    const { plan, directory, context } = release;
    await prepare(release);
    const at = nodePath.join(directory, 'contexts/dd-x-host');
    const problems = (changed = context, of = plan) =>
      preparedContextProblems({ plan: of, context: changed, directory, node: 'control' });
    const prefix = 'context dd-x-host on control: ';
    expect(problems({ ...context, source: { ...context.source, tree: 'f'.repeat(40) } })).toEqual([
      `${prefix}source differs from the plan`,
    ]);
    expect(problems(context, { ...plan, digest: 'f'.repeat(64) })).toEqual([`${prefix}it is of another plan`]);
    fs.appendFileSync(nodePath.join(at, 'tree/packages/kit/index.js'), '// changed\n');
    fs.chmodSync(nodePath.join(at, 'tree'), 0o777);
    expect(problems()).toEqual([
      `${prefix}another account can change ${at}/tree`,
      `${prefix}its tree changed after the install`,
    ]);
    expect(await prepare(release)).toEqual([{ contextId: 'dd-x-host', result: 'prepared' }]);
    expect(problems()).toEqual([]);
    const receipt = fs.readJsonSync(nodePath.join(at, 'receipt.json'));
    fs.writeJsonSync(nodePath.join(at, 'receipt.json'), { ...receipt, startedAt: 'earlier' });
    expect(problems()).toEqual([`${prefix}its receipt does not match its digest`]);
  }, 60_000);

  it('stops the release on a failed install, with its node, dependency and reason, and no other release', async () => {
    const release = releaseOf();
    const { plan, directory, context } = release;
    failure =
      'npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/pngjs\nnpm error A complete log\n';
    await expect(prepare(release)).rejects.toThrow(
      'context dd-x-host on control is not prepared: npm ci exited with 1: npm error code E404 | ' +
        'npm error 404 Not Found - GET https://registry.npmjs.org/pngjs',
    );
    expect(fs.readdirSync(nodePath.join(directory, 'contexts'))).toEqual(['dd-x-host.failed.log']);
    expect(preparedContextProblems({ plan, context, directory, node: 'control' })).toEqual([
      'context dd-x-host on control is not prepared: run private-release prepare-context',
    ]);
    expect(resumeStep({ progress: releaseProgress(directory), operations: [], groups: [] })).toMatchObject({
      outcome: 'pending',
      stages: ['prepare-context', 'dependencies', 'build', 'transfer', 'verify'],
    });
    const count = units.length;
    const plain = releaseOf({ deployId: 'dd-core', catalog: { runtime: 'express', capabilities: {} } });
    expect(plain.plan.executionContexts).toEqual([]);
    expect(await prepare(plain)).toEqual([]);
    expect(units).toHaveLength(count);
    expect(fs.existsSync(nodePath.join(plain.directory, 'contexts'))).toBe(false);
    expect(releaseProgress(plain.directory)['prepare-context']).toBe(true);
  }, 60_000);

  it('keeps the trees of two products apart', async () => {
    const [first, second] = [releaseOf(), releaseOf({ deployId: 'dd-y' })];
    await prepare(first);
    await prepare(second);
    const inode = ({ directory, context }) =>
      fs.statSync(nodePath.join(directory, 'contexts', context.contextId, 'tree/node_modules')).ino;
    expect(second.context.contextId).toBe('dd-y-host');
    expect(inode(first)).not.toBe(inode(second));
  }, 60_000);
});

describe('the packages of an installed tree', () => {
  it('are the locked ones: each required package is there, at its version and integrity', () => {
    const lock = {
      packages: {
        'node_modules/a': { version: '1.0.0', integrity: 'sha512-a' },
        'node_modules/b': { version: '1.0.0', integrity: 'sha512-b' },
        'node_modules/dev': { version: '1.0.0', dev: true },
        'node_modules/other-platform': { version: '1.0.0', optional: true },
      },
    };
    const { 'node_modules/a': a, 'node_modules/b': b } = lock.packages;
    expect(installedProblems({ lock, installed: { packages: { 'node_modules/a': a, 'node_modules/b': b } } })).toEqual(
      [],
    );
    expect(
      installedProblems({
        lock,
        installed: { packages: { 'node_modules/a': { ...a, integrity: 'sha512-x' }, 'node_modules/c': a } },
      }),
    ).toEqual([
      'node_modules/b is not installed',
      'node_modules/a is not the locked package',
      'node_modules/c is not the locked package',
    ]);
  });
});
