/**
 * Prepares, checks and runs the execution contexts of a private release on their node. A context lives in the release
 * directory: the product tree with its own dependencies, a copy of the Node runtime, and a receipt. Package code runs
 * only in a transient unit ({@link sandboxArgs}): a dynamic user with no capability, no home, no key, no kubeconfig and
 * no container socket. The install writes to one directory and reaches the hosts of the dependency policy alone; an
 * operation writes nothing and reaches nothing. No context changes the Core environment of the node.
 * @module packages/underpost-cli/src/server/release/context-preparation.js
 * @namespace ContextPreparation
 */

import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { contentDigest } from '@underpostnet/runtime/storage';
import { requireFreeSpace } from '../auth/request-body.js';
import { installToolchainOf } from '../build/evidence.js';
import { systemdRunArgsFactory } from '../ops/systemd.js';
import { canonicalJson } from '../runtime/canonical-json.js';
import { runCommand } from '../runtime/process.js';
import { proxyEnvironment, refusedHosts, startEgressProxy } from './egress-proxy.js';
import { materializeSource } from './image-build.js';
import { documentDigest, writeOnce } from './private-release-manifest.js';
import { readPlan, sha256File, sourceGitDir } from './private-release.js';
import { treeBytes } from './release-retention.js';
import { PROTECTED_PATHS } from './rootless-builder.js';

const logger = loggerFactory(import.meta);

/** The receipt format. */
const CONTEXT_RECEIPT_SCHEMA = 1;

/** Where a unit sees the parts of its context. */
const UNIT_ROOT = '/run/underpost-context';

/** The loopback port of the egress forwarder in the network namespace of an install. */
const FORWARDER_PORT = 3128;

/** The free space of the node that an install leaves. */
const DISK_RESERVE = 1024 ** 3;

/** The account data a unit hides besides {@link PROTECTED_PATHS}: the trust and the open requests of the node. */
const HIDDEN_PATHS = Object.freeze([...PROTECTED_PATHS.read, '/etc/underpost', '/run/underpost']);

/**
 * Installs the dependencies in `$1` through the forwarder `$2` on port `$3` of the proxy socket `$4`, with npm `$5`. The
 * forwarder stops when the shell does, so npm is never the last command: Bash replaces itself with that one.
 */
const INSTALL_SCRIPT = [
  'set -euo pipefail',
  'umask 022',
  'cd "$1"',
  'coproc FORWARDER { exec node "$2" "$3" "$4"; }',
  'read -r _ <&"${FORWARDER[0]}"',
  'node "$5" ci --omit=dev --ignore-scripts --engine-strict --no-audit --no-fund',
  'exit 0',
].join('\n');

/** Runs the arguments with Node in the tree `$1`. */
const RUN_SCRIPT = 'cd "$1"; shift; exec node "$@"';

/** The files of a context in its release directory; `root` moves from the staging name when the context is complete. */
const contextPaths = (directory, contextId, root = nodePath.join(directory, 'contexts', contextId)) => ({
  root,
  tree: nodePath.join(root, 'tree'),
  node: nodePath.join(root, 'runtime/bin/node'),
  receipt: nodePath.join(root, 'receipt.json'),
  log: nodePath.join(root, 'install.log'),
  egress: nodePath.join(root, 'egress.jsonl'),
});

/**
 * The arguments of `systemd-run` for one command of a context.
 * @param {{context: object, unit: string, command: string[], readOnly: Object<string, string>,
 *   writable?: Object<string, string>, environment?: Object<string, string>, boundTo?: string}} params - `readOnly` and
 *   `writable`: host path by its name under {@link UNIT_ROOT}; `boundTo`: the unit whose stop also stops this one.
 * @returns {string[]}
 * @memberof ContextPreparation
 */
const sandboxArgs = ({ context, unit, command, readOnly, writable = {}, environment = {}, boundTo = '' }) => {
  const { memoryBytes, cpus, timeoutMs } = context.resources;
  const binds = (paths) =>
    Object.entries(paths)
      .map(([name, path]) => `${path}:${UNIT_ROOT}/${name}`)
      .join(' ');
  return systemdRunArgsFactory({
    command,
    unit,
    pipe: true,
    properties: {
      DynamicUser: 'yes',
      ProtectHome: 'yes',
      ProtectProc: 'invisible',
      InaccessiblePaths: HIDDEN_PATHS.map((path) => `-${path}`).join(' '),
      PrivateDevices: 'yes',
      PrivateNetwork: 'yes',
      CapabilityBoundingSet: '',
      ProtectKernelTunables: 'yes',
      ProtectKernelModules: 'yes',
      ProtectKernelLogs: 'yes',
      ProtectControlGroups: 'yes',
      RestrictNamespaces: 'yes',
      LockPersonality: 'yes',
      RestrictAddressFamilies: 'AF_UNIX AF_INET AF_INET6 AF_NETLINK',
      MemoryMax: memoryBytes,
      MemorySwapMax: 0,
      CPUQuota: `${cpus * 100}%`,
      TasksMax: 256,
      RuntimeMaxSec: Math.ceil(timeoutMs / 1000),
      BindReadOnlyPaths: binds(readOnly),
      ...(Object.keys(writable).length ? { BindPaths: binds(writable) } : {}),
      ...(boundTo ? { BindsTo: boundTo, After: boundTo } : {}),
    },
    environment: { HOME: '/tmp', PATH: `${UNIT_ROOT}/runtime/bin:/usr/bin:/bin`, CI: 'true', ...environment },
  });
};

/** The packages an npm install recorded that differ from the lockfile it installed. */
const installedProblems = ({ lock, installed }) => {
  const packagesOf = ({ packages = {} }) =>
    Object.entries(packages).filter(([path]) => path.startsWith('node_modules/'));
  const found = Object.fromEntries(packagesOf(installed));
  const wanted = Object.fromEntries(packagesOf(lock));
  return [
    ...Object.entries(wanted)
      .filter(([path, { dev, devOptional, optional }]) => !dev && !devOptional && !optional && !found[path])
      .map(([path]) => `${path} is not installed`),
    ...Object.entries(found)
      .filter(([path, { version, integrity }]) => {
        const entry = wanted[path];
        return !entry || entry.version !== version || entry.integrity !== integrity;
      })
      .map(([path]) => `${path} is not the locked package`),
  ];
};

/** Why an install failed: the errors npm printed, else its last line, and the hosts that the policy lacks. */
const installFailure = (paths) => {
  const lines = fs.existsSync(paths.log) ? fs.readFileSync(paths.log, 'utf8').trim().split('\n') : [];
  const errors = lines.filter((line) => /^npm error \S/.test(line) && !/A complete log/.test(line));
  const refused = refusedHosts(paths.egress);
  return [
    (errors.length ? errors.slice(0, 4) : lines.slice(-1)).join(' | ') || 'it printed nothing',
    ...(refused.length ? [`the egress proxy refused ${refused.join(', ')}`] : []),
  ].join('; ');
};

/** The npm entry point on the PATH of this host, with symbolic links resolved. */
const npmEntry = async (run) =>
  (await run('bash', ['-c', 'readlink -f "$(command -v npm)"'], { disableLog: true })).stdout.trim();

/** Gives a tree a unit wrote to the account of this process, and takes the write access of every other account. */
const sealTree = async (tree, run) => {
  await run('chown', ['-R', '-h', `${process.getuid()}:${process.getgid()}`, tree], { disableLog: true });
  await run('chmod', ['-R', 'u+rwX,go+rX,go-w,ug-s', tree], { disableLog: true });
};

/** Runs one Node command line in the tree of a context: read-only, with no network and only the environment it gets. */
const runInContext = ({ context, paths, unit, argv, environment = {}, boundTo, run, options = {} }) =>
  run(
    'systemd-run',
    sandboxArgs({
      context,
      unit,
      boundTo,
      command: ['/bin/bash', '-c', RUN_SCRIPT, 'context-run', `${UNIT_ROOT}/tree`, ...argv],
      readOnly: { tree: paths.tree, runtime: nodePath.dirname(nodePath.dirname(paths.node)) },
      environment: { NODE_ENV: 'production', DEFAULT_DEPLOY_ID: context.product, ...environment },
    }),
    { disableLog: true, silentOnError: true, ...options },
  );

/**
 * Installs the locked dependencies of a staged context tree in its own unit, then moves them into the tree. The unit
 * sees the package manifests alone, and its one way out is the egress proxy of this process.
 */
const installDependencies = async ({ context, policy, paths, unit, boundTo, run }) => {
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-context-'));
  const install = nodePath.join(paths.root, 'install');
  const input = nodePath.join(scratch, 'input');
  const socket = nodePath.join(input, 'egress.sock');
  const { workspaces = [] } = fs.readJsonSync(nodePath.join(paths.tree, 'package.json'));
  fs.mkdirpSync(input);
  fs.copySync(fileURLToPath(new URL('./egress-forwarder.js', import.meta.url)), nodePath.join(input, 'forwarder.mjs'));
  fs.copySync(nodePath.resolve(await npmEntry(run), '../..'), nodePath.join(input, 'npm'));
  for (const name of ['package.json', 'package-lock.json', ...workspaces.map((path) => `${path}/package.json`)])
    fs.copySync(nodePath.join(paths.tree, name), nodePath.join(install, name));
  // The dynamic user of the unit has no fixed id: the root-only parent keeps this directory from every other account.
  await run('chmod', ['-R', 'a+rwX', install], { disableLog: true });
  await run('chmod', ['-R', 'a+rX', input], { disableLog: true });
  const proxy = await startEgressProxy({ policy, log: paths.egress, path: socket });
  try {
    fs.chmodSync(socket, 0o666);
    const { code } = await run(
      'systemd-run',
      sandboxArgs({
        context,
        unit,
        boundTo,
        command: [
          ...['/bin/bash', '-c', INSTALL_SCRIPT, 'context-install'],
          ...[`${UNIT_ROOT}/install`, `${UNIT_ROOT}/input/forwarder.mjs`, `${FORWARDER_PORT}`],
          ...[`${UNIT_ROOT}/input/egress.sock`, `${UNIT_ROOT}/input/npm/bin/npm-cli.js`],
        ],
        readOnly: { input, runtime: nodePath.dirname(nodePath.dirname(paths.node)) },
        writable: { install },
        environment: proxyEnvironment(`http://127.0.0.1:${FORWARDER_PORT}`),
      }),
      { disableLog: true, silentOnError: true, outputFile: paths.log },
    );
    if (code !== 0) throw new Error(`npm ci exited with ${code}: ${installFailure(paths)}`);
  } finally {
    await proxy.close();
    fs.removeSync(scratch);
  }
  await sealTree(install, run);
  const installed = fs.readJsonSync(nodePath.join(install, 'node_modules/.package-lock.json'));
  const problems = installedProblems({
    lock: fs.readJsonSync(nodePath.join(paths.tree, 'package-lock.json')),
    installed,
  });
  if (problems.length) throw new Error(`the installed tree differs from its lockfile: ${problems.join('; ')}`);
  for (const directory of ['.', ...workspaces]) {
    const modules = nodePath.join(directory, 'node_modules');
    if (fs.existsSync(nodePath.join(install, modules)))
      fs.renameSync(nodePath.join(install, modules), nodePath.join(paths.tree, modules));
  }
  fs.removeSync(install);
  return { packages: Object.keys(installed.packages ?? {}).length };
};

/** Fills the tree of a context: the workload source with the manifest pair of the plan, and the deploy configuration. */
const fillTree = ({ plan, context, directory, paths }) => {
  const { workload, workloadConfig } = plan.sources;
  materializeSource({ ...workload, checkout: sourceGitDir(directory, 'workload'), target: paths.tree });
  for (const [name, digest] of [
    ['package.json', context.manifest],
    ['package-lock.json', context.lockfile],
  ])
    if (sha256File(nodePath.join(paths.tree, name)) !== digest)
      throw new Error(`${name} is not the file the plan binds`);
  const configuration = nodePath.join(paths.root, 'configuration');
  materializeSource({
    ...workloadConfig,
    checkout: sourceGitDir(directory, 'workloadConfig'),
    target: configuration,
  });
  fs.copySync(
    nodePath.join(configuration, context.configuration.path),
    nodePath.join(paths.tree, 'engine-private', context.configuration.path),
  );
  fs.removeSync(configuration);
};

/**
 * What keeps a context from running, each problem with its context and node: no receipt, a receipt of another plan or
 * definition, an install that failed, a tree or runtime that changed, or one that another account can change.
 * @param {{plan: object, context: object, directory: string, node: string}} params - `node`: the node that asks.
 * @returns {string[]} Empty when the context is ready.
 * @memberof ContextPreparation
 */
const preparedContextProblems = ({ plan, context, directory, node }) => {
  const at = `context ${context.contextId} on ${context.node}`;
  if (node !== context.node) return [`${at}: this is node ${node}`];
  const paths = contextPaths(directory, context.contextId);
  if (!fs.existsSync(paths.receipt)) return [`${at} is not prepared: run private-release prepare-context`];
  if (!fs.existsSync(paths.tree) || !fs.existsSync(paths.node)) return [`${at}: its files are gone`];
  const receipt = fs.readJsonSync(paths.receipt);
  const problems = [];
  if (receipt.digest !== documentDigest(receipt)) problems.push('its receipt does not match its digest');
  if (receipt.releaseId !== plan.releaseId || receipt.planDigest !== plan.digest)
    problems.push('it is of another plan');
  for (const field of Object.keys(context))
    if (canonicalJson(receipt.context?.[field] ?? null) !== canonicalJson(context[field]))
      problems.push(`${field} differs from the plan`);
  if (receipt.install?.exitCode !== 0) problems.push('its install did not succeed');
  for (const path of [paths.root, paths.tree, paths.node, paths.receipt]) {
    const { uid, mode } = fs.statSync(path);
    if (uid !== process.getuid() || mode & 0o022) problems.push(`another account can change ${path}`);
  }
  if (sha256File(paths.node) !== receipt.runtime) problems.push('its Node runtime changed after the install');
  if (contentDigest(paths.tree) !== receipt.tree) problems.push('its tree changed after the install');
  return problems.map((problem) => `${at}: ${problem}`);
};

/** Prepares one context in a staging directory, checks it there, then activates it by rename. */
const prepareContext = async ({ plan, context, directory, boundTo, run }) => {
  const active = contextPaths(directory, context.contextId);
  const staged = contextPaths(directory, context.contextId, `${active.root}.partial`);
  const unit = `underpost-context-${plan.releaseId}-${context.contextId}`;
  const startedAt = new Date().toISOString();
  for (const path of [staged.root, `${active.root}.failed.log`]) fs.removeSync(path);
  fs.mkdirpSync(staged.root, { mode: 0o700 });
  try {
    const { node, npm, platform } = installToolchainOf();
    if (canonicalJson({ node, npm, platform }) !== canonicalJson(context.toolchain))
      throw new Error(`this node runs Node ${node}, npm ${npm}, ${platform}, not the toolchain of the plan`);
    requireFreeSpace({
      dir: staged.root,
      bytes: context.resources.diskBytes,
      reserve: DISK_RESERVE,
      label: 'the execution context',
    });
    fillTree({ plan, context, directory, paths: staged });
    fs.mkdirpSync(nodePath.dirname(staged.node));
    fs.copyFileSync(process.execPath, staged.node, fs.constants.COPYFILE_FICLONE);
    await sealTree(nodePath.join(staged.root, 'runtime'), run);
    const { policy } = plan.dependencies;
    const { packages } = await installDependencies({ context, policy, paths: staged, unit, boundTo, run });
    await sealTree(staged.tree, run);
    const size = treeBytes(staged.tree);
    if (size > context.resources.diskBytes)
      throw new Error(`its tree holds ${size} bytes, over the limit of ${context.resources.diskBytes}`);
    const probe = await runInContext({
      ...{ context, paths: staged, unit: `${unit}-probe`, boundTo, run },
      argv: [context.operations[0].argv[0], '--help'],
    });
    if (probe.code !== 0)
      throw new Error(`the product CLI does not start: ${`${probe.stderr}`.trim().split('\n').slice(-3).join(' | ')}`);
    const receipt = {
      schemaVersion: CONTEXT_RECEIPT_SCHEMA,
      releaseId: plan.releaseId,
      planDigest: plan.digest,
      context,
      startedAt,
      endedAt: new Date().toISOString(),
      install: { exitCode: 0, packages, log: sha256File(staged.log) },
      runtime: sha256File(staged.node),
      tree: contentDigest(staged.tree),
    };
    writeOnce(staged.receipt, `${JSON.stringify({ ...receipt, digest: documentDigest(receipt) }, null, 2)}\n`);
    fs.removeSync(active.root);
    fs.renameSync(staged.root, active.root);
  } catch (error) {
    if (fs.existsSync(staged.log)) fs.moveSync(staged.log, `${active.root}.failed.log`);
    fs.removeSync(staged.root);
    throw new Error(`context ${context.contextId} on ${context.node} is not prepared: ${error.message}`, {
      cause: error,
    });
  }
};

/**
 * Prepares every execution context of an approved, acquired release on this node. A context that is ready stays as it
 * is; a release without one installs nothing.
 * @param {{releaseId: string, allowedSigners: string, node: string, boundTo?: string, run?: Function}} params -
 *   `boundTo`: the unit of the release operation that prepares them.
 * @returns {Promise<Array<{contextId: string, result: string}>>} `result`: prepared or ready.
 * @memberof ContextPreparation
 */
const prepareContexts = async ({ releaseId, allowedSigners, node, boundTo = '', run = runCommand }) => {
  const { plan, directory } = readPlan({ releaseId, allowedSigners });
  const contexts = plan.executionContexts ?? [];
  if (contexts.length && !fs.existsSync(nodePath.join(directory, 'acquired.json')))
    throw new Error(`Acquire the sources of ${releaseId} first`);
  const results = [];
  for (const context of contexts) {
    const { contextId } = context;
    if (node !== context.node) throw new Error(`context ${contextId} runs on ${context.node}, not on ${node}`);
    const ready = !preparedContextProblems({ plan, context, directory, node }).length;
    if (!ready) await prepareContext({ plan, context, directory, boundTo, run });
    results.push({ contextId, result: ready ? 'ready' : 'prepared' });
    logger.info('Execution context', { releaseId, contextId, node, result: results.at(-1).result });
  }
  return results;
};

/**
 * Runs one host operation of a release in its context. The operation gets the values its catalog names, and `set` in
 * the place of each secret it only checks for.
 * @param {{plan: object, directory: string, name: string, node: string, values: Object<string, string>,
 *   run?: Function}} params - `values`: the environment of the deploy.
 * @throws {Error} When the plan has no such operation, its context is not ready, or the operation fails.
 * @memberof ContextPreparation
 */
const runHostOperation = async ({ plan, directory, name, node, values, run = runCommand }) => {
  const context = (plan.executionContexts ?? []).find(({ operations }) =>
    operations.some((operation) => operation.name === name),
  );
  if (!context) throw new Error(`The plan of ${plan.releaseId} has no host operation ${name}`);
  const problems = preparedContextProblems({ plan, context, directory, node });
  if (problems.length) throw new Error(problems.join('; '));
  const operation = context.operations.find((declared) => declared.name === name);
  const given = (keys, valueOf) =>
    Object.fromEntries(keys.filter((key) => values[key]).map((key) => [key, valueOf(key)]));
  const { code } = await runInContext({
    context,
    paths: contextPaths(directory, context.contextId),
    unit: `underpost-context-${plan.releaseId}-${name}`,
    argv: operation.argv,
    environment: { ...given(operation.values, (key) => values[key]), ...given(operation.presence, () => 'set') },
    run,
    options: { inherit: true },
  });
  if (code !== 0) throw new Error(`${name} failed in context ${context.contextId} on ${node} (exit ${code})`);
};

export {
  INSTALL_SCRIPT,
  contextPaths,
  installedProblems,
  prepareContexts,
  preparedContextProblems,
  runHostOperation,
  sandboxArgs,
};
