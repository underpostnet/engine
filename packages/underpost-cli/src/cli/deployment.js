/**
 * The deployment descriptors of every environment: plan one, record its states, materialize its configuration, verify
 * its pods, show it and name its rollback target. Every operation reads or writes the lifecycle store; `configure` of
 * an immutable deployment also reads the configuration repository and creates immutable cluster objects. None writes
 * to GitHub.
 * @module packages/underpost-cli/src/cli/deployment.js
 * @namespace UnderpostDeployment
 */

import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { currentBranch, fetchRevision, githubSlug, remoteUrl, remoteUrlFactory } from '@underpostnet/runtime/git';
import { parseRepositoryName } from '@underpostnet/runtime/repository';
import { assertSourceChannel } from '@underpostnet/runtime/release';
import crypto from 'node:crypto';
import { loadConfInstances } from '@underpostnet/runtime/config';
import { loadDeployCatalog } from '@underpostnet/runtime/catalog';
import { runCommandSync } from '../server/runtime/process.js';
import { selectConfInstances } from '../server/runtime/conf.js';
import { assertPrivateDestination } from '../server/github/repository-catalog.js';
import {
  canonicalJson,
  checkoutSnapshot,
  collectLifecycleInputs,
  gitleaksScan,
  lifecycleRoot,
  toolchainOf,
} from '../server/release/lifecycle.js';
import {
  materializeConfiguration,
  materializeInstanceConfiguration,
  podIdentityProblems,
} from '../server/release/workload-config.js';
import { readProjection } from '../server/release/projection-publisher.js';
import {
  baseImagesOf,
  configProblems,
  contextProblems,
  dockerfileProblems,
  exportSbomPaths,
  imageLayers,
  layerProblems,
  lockfileDependencies,
  materializeSource,
  provenanceOf,
  sbomOf,
  storeImageEvidence,
} from '../server/release/image-build.js';
import { liveReferences, prunePlan } from '../server/release/prune-plan.js';
import {
  DESCRIPTOR_COMPONENTS,
  RELEASE_STEPS,
  appendRestorePoint,
  attachComponent,
  beginStep,
  componentPins,
  endStep,
  groupProblems,
  groupRecoveryOf,
  planGroup,
  readGroup,
  recordGroupState,
  releaseGroups,
} from '../server/release/release-group.js';
import {
  artifactPolicyOf,
  deploymentDescriptors,
  imageDigestOf,
  knownGoodDescriptor,
  planDeployment,
  beginOperation,
  openOperation,
  policyOf,
  readDescriptor,
  recoveryOf,
  transitionDeployment,
  verifyInstancePods,
  verifyPods,
} from '../server/release/deployment-descriptor.js';
import { acquireHostLock } from '../server/runtime/host-lock.js';
import Underpost from '../index.js';

const logger = loggerFactory(import.meta);

const parseList = (value) =>
  `${value ?? ''}`
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

/** `node=sha256:<hex>,...`: the image digest each workload node holds after the transfer. */
const parseNodeDigests = (value) =>
  parseList(value).map((entry) => {
    const [node, digest] = entry.split('=');
    if (!node || !imageDigestOf(digest)) throw new Error(`Invalid node digest "${entry}": use <node>=sha256:<hex>`);
    return { node, digest: imageDigestOf(digest) };
  });

const kubectl = (args) => runCommandSync('kubectl', args, { disableLog: true, silentOnError: true });

/**
 * What the cluster shows of a deployment, read-only: the colour its traffic Service routes to, the pods of its
 * candidate colour, and whether each object its open configure operation intended exists.
 * @param {object} descriptor
 * @param {Function} [run] - The kubectl runner.
 * @returns {{servingColour: string, candidatePods: number, objects: boolean[]}|null} `null` when a read fails.
 */
const observeCluster = (descriptor, run = kubectl) => {
  const namespace = descriptor.cluster?.namespace;
  const base = `${descriptor.deployId}-${descriptor.env}`;
  if (!namespace) return null;
  const traffic = run([
    'get',
    'service',
    `${base}-traffic-service`,
    '-n',
    namespace,
    '-o',
    'jsonpath={.spec.selector.app}',
  ]);
  if (traffic.code !== 0) return null;
  const candidate = descriptor.rollout?.colour?.candidate;
  const pods = candidate
    ? run(['get', 'pods', '-n', namespace, '-l', `app=${base}-${candidate}`, '-o', 'name'])
    : { code: 0, stdout: '' };
  if (pods.code !== 0) return null;
  const intended = openOperation(descriptor)?.intent?.objects ?? [];
  return {
    servingColour: `${traffic.stdout}`.trim().replace(`${base}-`, ''),
    candidatePods: `${pods.stdout}`.split('\n').filter(Boolean).length,
    objects: intended.map(
      ([kind, name, objectNamespace = namespace]) =>
        run(['get', kind, name, '-n', objectNamespace, '-o', 'name']).code === 0,
    ),
  };
};

/**
 * Runs one descriptor change of a deploy id under a host lock: two processes never write one deployment record.
 * @param {{deployId: string, env: string}} descriptor
 * @param {Function} change
 * @returns {Promise<*>}
 */
const withDeploymentLock = async ({ deployId, env }, change) => {
  const lock = await acquireHostLock({ name: `deployment-${deployId}-${env}`, timeoutMs: 30000 });
  if (!lock) throw new Error(`Another process changes a deployment of ${deployId} ${env}`);
  try {
    return await change();
  } finally {
    lock.release();
  }
};

/**
 * Runs one change of the release groups of a deploy id under a host lock.
 * @param {{deployId: string, env: string}} group
 * @param {Function} change
 * @returns {Promise<*>}
 */
const withGroupLock = async ({ deployId, env }, change) => {
  const lock = await acquireHostLock({ name: `release-group-${deployId}-${env}`, timeoutMs: 30000 });
  if (!lock) throw new Error(`Another process changes a release group of ${deployId} ${env}`);
  try {
    return await change();
  } finally {
    lock.release();
  }
};

/**
 * The instance family a deployment deploys: the template id, its runtime and release repository, and its variants. An
 * immutable deployment builds the release repository, so it names both.
 * @param {string} deployId - The workload.
 * @param {string} family - The template instance id.
 * @param {string} policy - The artifact policy of the deployment.
 * @param {string[]} [only] - The instances of the family the deployment deploys; all of them when empty.
 * @returns {{kind: 'instance', workload: string, family: string, runtime: string, repository: string,
 *   instances: string[]}}
 */
const instanceComponent = (deployId, family, policy, only = []) => {
  const instances = selectConfInstances(loadConfInstances(deployId), family).filter(
    ({ id }) => !only.length || only.includes(id),
  );
  if (!instances.length) throw new Error(`${deployId} declares no instance ${family}`);
  const [{ runtime = '', metadata }] = instances;
  if (policy === 'immutable' && (!runtime || !metadata?.repository))
    throw new Error(`${deployId}/${family} names no runtime and repository`);
  return {
    kind: 'instance',
    workload: deployId,
    family,
    runtime,
    repository: metadata?.repository ?? '',
    instances: instances.map(({ id }) => id),
  };
};

/** The release group component of a deployment: the engine, or the role of an instance runtime (`server`). */
const groupComponentOf = (descriptor) =>
  descriptor.component?.kind === 'instance' ? descriptor.component.runtime.replace(/^.*-/, '') : 'engine';

/** The workload a deployment belongs to: itself, or the workload of its instance family. */
const workloadOf = (descriptor) => descriptor.component?.workload ?? descriptor.deployId;

/** The engine files a deploy host rewrites itself: the dependency manifest of the deploy, installed by `prepare_host`. */
const DEPLOY_MANIFEST_PATHS = Object.freeze(['package.json', 'package-lock.json']);

/**
 * The source provenance of a deployment: the control-plane commit (the canonical engine checkout that runs the
 * deploy), the workload source projection the private channel serves and the engine commit that generated it, the
 * engine-private commit, the digest of the installed deploy manifest, the locked product sources, the workspace
 * packages and the toolchain. Refuses a control plane that is not the canonical engine or has any other change, and a
 * workload source generated from another engine commit.
 * @param {{deployId: string, channel: string}} descriptor
 * @returns {Promise<object>}
 */
const sourcesOf = async (descriptor) => {
  const { channel } = descriptor;
  const deployId = workloadOf(descriptor);
  if (channel !== 'private') throw new Error('A production deployment builds from the private channel');
  const controlPlane = githubSlug(remoteUrl(process.cwd()) ?? '');
  if (parseRepositoryName(controlPlane.split('/')[1] ?? '').role !== 'canonical-monorepo')
    throw new Error(
      `The control plane checkout is ${controlPlane || 'no GitHub checkout'}: it runs the canonical engine, never a workload source`,
    );
  const inputs = await collectLifecycleInputs({ root: process.cwd(), deployIds: [deployId] });
  const foreign = inputs.engine.changes.filter(({ path }) => !DEPLOY_MANIFEST_PATHS.includes(path));
  if (foreign.length)
    throw new Error(
      `The engine checkout has ${foreign.length} changes besides the deploy manifest ` +
        `(${foreign
          .slice(0, 10)
          .map(({ path }) => path)
          .join(', ')}): a production deployment builds committed source only`,
    );
  if (!inputs.privateConf.revision) throw new Error('engine-private is not a checkout: no shared configuration commit');
  const controlPlaneSection = {
    repository: controlPlane,
    commit: inputs.engine.revision,
    branch: inputs.engine.branch,
    manifest: inputs.engine.changes.map(({ path, sha256 }) => ({ path, sha256 })),
  };
  const shared = { repository: 'engine-private', commit: inputs.privateConf.revision };
  if (descriptor.component?.kind === 'instance') {
    const name = descriptor.component.repository.split('/')[1];
    const product = inputs.sources.find((source) => source.name === name && source.lockedBy);
    if (!/^[0-9a-f]{40}$/.test(`${product?.revision ?? ''}`))
      throw new Error(`${name} is no locked source of ${deployId}: its deployment lock pins no exact revision`);
    return {
      controlPlane: controlPlaneSection,
      shared,
      product: {
        name,
        repository: Underpost.repo.sourceRepoFactory(product.repository, channel),
        revision: product.revision,
        lockedBy: product.lockedBy,
      },
      toolchain: toolchainOf(),
    };
  }
  const workload = readProjection({
    repository: `${process.env.GITHUB_USERNAME}/${Underpost.repo.engineSourceRepoFactory(deployId, channel)}`,
    role: 'private-source-channel',
  });
  if (workload.generator !== inputs.engine.revision)
    throw new Error(
      `${workload.repository}@${workload.commit.slice(0, 12)} was generated from engine ${workload.generator.slice(0, 12)}, ` +
        `not from the control plane ${inputs.engine.revision.slice(0, 12)}: publish the projection of this commit ` +
        `(node bin/build ${deployId} --channel private --source-sync)`,
    );
  return {
    controlPlane: controlPlaneSection,
    workload,
    shared,
    products: inputs.sources.map(({ name, repository, revision, lockedBy, lock }) => ({
      name,
      repository,
      revision,
      ...(lockedBy ? { lockedBy } : {}),
      ...(lock ? { lock } : {}),
    })),
    packages: inputs.packages.map(({ name, version, manifestSha256 }) => ({ name, version, manifestSha256 })),
    imageLock: inputs.deploys[0]?.image?.lock ?? '',
    toolchain: toolchainOf(),
  };
};

/**
 * The source provenance of an `ephemeral` deployment: the commit, branch and change digest of the engine checkout and
 * of engine-private, the digest of the catalog capabilities and the toolchain. A change digest names the status, path,
 * size and time of each change: never a content.
 * @param {object} descriptor
 * @returns {Promise<object>}
 */
const ephemeralSourcesOf = async (descriptor) => {
  const engine = checkoutSnapshot(process.cwd());
  if (!engine.revision) throw new Error('The engine is no checkout: a deployment records the commit it runs');
  const shared = checkoutSnapshot(nodePath.join(process.cwd(), 'engine-private'));
  const capabilities = (await loadDeployCatalog(workloadOf(descriptor))).capabilities ?? {};
  return {
    controlPlane: {
      repository: githubSlug(remoteUrl(process.cwd()) ?? ''),
      commit: engine.revision,
      branch: currentBranch(process.cwd()),
      worktree: engine.changes,
    },
    shared: { repository: 'engine-private', commit: shared.revision, worktree: shared.changes },
    catalog: crypto.createHash('sha256').update(canonicalJson(capabilities)).digest('hex'),
    toolchain: toolchainOf(),
  };
};

/** Records one state of a deployment, or the intent of a side effect: see {@link UnderpostDeployment.API.record}. */
const recordDeployment = async (deploymentId, options) => {
  const descriptor = readDescriptor(deploymentId);
  if (options.intent) return beginOperation(descriptor, options.intent, {});
  const state = options.state || descriptor.state;
  const at = new Date().toISOString();
  const sections = {};
  if (state === 'resolved' && descriptor.state !== 'resolved')
    sections.sources = await (policyOf(descriptor) === 'ephemeral' ? ephemeralSourcesOf : sourcesOf)(descriptor);
  const artifacts = { ...descriptor.artifacts };
  if (options.image) {
    const digest = imageDigestOf(options.image);
    if (!digest) throw new Error(`--image ${options.image} names no digest`);
    artifacts.image = { reference: options.image, digest, nodes: parseNodeDigests(options.nodeDigests) };
  }
  if (options.bundle) artifacts.bundle = { reference: options.bundle };
  if (options.contentRelease) artifacts.content = { release: options.contentRelease };
  if (options.image || options.bundle || options.contentRelease) sections.artifacts = artifacts;
  if (options.colour || options.previousColour)
    sections.rollout = {
      ...descriptor.rollout,
      colour: {
        candidate: options.colour || descriptor.rollout?.colour?.candidate || '',
        previous: options.previousColour || descriptor.rollout?.colour?.previous || '',
      },
    };
  if (options.instanceColours)
    sections.rollout = { ...descriptor.rollout, ...sections.rollout, instances: options.instanceColours };
  if (options.previousContentRelease !== undefined)
    sections.rollout = {
      ...descriptor.rollout,
      ...sections.rollout,
      content: { previous: `${options.previousContentRelease}`, at },
    };
  if (state === 'rollback-started')
    sections.rollback = { target: descriptor.previous?.deploymentId ?? '', startedAt: at, result: '' };
  if (state === 'rolled-back' || state === 'rollback-failed')
    sections.rollback = { ...descriptor.rollback, result: state, endedAt: at };
  const saved = transitionDeployment(descriptor, state, sections, { error: options.error });
  logger.info('Deployment recorded', { deploymentId, state: saved.state });
  return saved;
};

/**
 * Records what an `ephemeral` deployment starts: the image of its pods (of each instance for an instance family), the
 * start command, and the host configuration at the engine-private commit it resolved. It creates nothing.
 * @param {object} descriptor - A resolved deployment.
 * @param {{image?: string, imageSource?: 'given'|'platform-default', instances?: Object<string, string>,
 *   command?: string, skipFullBuild?: boolean, pullBundle?: boolean}} options - `imageSource`: who named the image.
 * @returns {object} The descriptor.
 */
const configureEphemeral = (descriptor, options) => {
  const instance = descriptor.component?.kind === 'instance';
  if (instance ? !options.instances : !options.image)
    throw new Error(`Deployment ${descriptor.deploymentId} takes the image its pods start from`);
  const { shared } = descriptor.sources;
  return transitionDeployment(descriptor, 'configured', {
    configuration: { kind: 'host', source: `engine-private@${shared.commit}`, worktree: shared.worktree },
    artifacts: {
      ...descriptor.artifacts,
      image: {
        strategy: 'runtime-image',
        source: options.imageSource ?? 'given',
        ...(instance ? { instances: options.instances } : { reference: options.image }),
      },
    },
    workload: {
      command: options.command ?? '',
      skipFullBuild: options.skipFullBuild === true,
      pullBundle: options.pullBundle === true,
    },
  });
};

/** Materializes the configuration of a deployment: see {@link UnderpostDeployment.API.configure}. */
const configureDeployment = async (deploymentId, options) => {
  const descriptor = readDescriptor(deploymentId);
  const { deployId, env } = descriptor;
  if (!descriptor.sources?.shared?.commit) throw new Error(`Deployment ${deploymentId} is not resolved`);
  if (policyOf(descriptor) === 'ephemeral') {
    if (options.dryRun) return { image: options.image ?? '', instances: options.instances ?? {} };
    const saved = configureEphemeral(descriptor, options);
    logger.info('Deployment configured', { deploymentId, image: saved.artifacts.image });
    return saved;
  }
  if (descriptor.component?.kind === 'instance') {
    const configuration = materializeInstanceConfiguration({
      deployId: descriptor.component.workload,
      instances: descriptor.component.instances,
      env,
      namespace: descriptor.cluster.namespace,
      engine: { root: './engine-private', commit: descriptor.sources.shared.commit },
      secrets: Underpost.secret,
      dryRun: options.dryRun,
      intend: (intent) => beginOperation(readDescriptor(deploymentId), 'configure', intent),
    });
    const summary = { deploymentId, secrets: Object.values(configuration.secrets).map(({ name }) => name) };
    if (options.dryRun) {
      logger.info('[dry-run] deployment configure would create', summary);
      return configuration;
    }
    const saved = transitionDeployment(readDescriptor(deploymentId), 'configured', { configuration });
    logger.info('Deployment configured', summary);
    return saved;
  }
  const slug = `${process.env.GITHUB_USERNAME}/${Underpost.repo.configRepoFactory(deployId)}`;
  await assertPrivateDestination({ slug, role: 'workload-config' });
  const projection = options.configCommit
    ? { commit: options.configCommit, source: '' }
    : readProjection({ repository: slug, role: 'workload-config' });
  const shared = `engine-private@${descriptor.sources.shared.commit}`;
  if (!options.configCommit && projection.source !== shared)
    throw new Error(
      `${slug}@${projection.commit.slice(0, 12)} was published from ${projection.source || 'no recorded source'}, ` +
        `not from ${shared}: run the --conf publication of ${deployId} from that engine-private commit`,
    );
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-config-'));
  try {
    const configuration = materializeConfiguration({
      deployId,
      env,
      namespace: descriptor.cluster.namespace,
      config: { repository: slug, url: remoteUrlFactory(slug), commit: projection.commit },
      engine: { root: './engine-private', commit: descriptor.sources.shared.commit },
      bundle: descriptor.artifacts?.bundle?.reference ?? '',
      releaseNamespace: Underpost.namespace.of('releases', { options: { env, deployId } }),
      scratch: nodePath.join(scratch, 'config'),
      secrets: Underpost.secret,
      fetch: (directory, url, commit) => {
        fs.mkdirSync(directory, { mode: 0o700 });
        fetchRevision(directory, url, commit);
      },
      dryRun: options.dryRun,
      intend: (intent) => beginOperation(readDescriptor(deploymentId), 'configure', intent),
    });
    const summary = {
      deploymentId,
      configMap: configuration.configMap.name,
      secret: configuration.secret.name,
      releaseSecret: configuration.release.secret.name,
      source: configuration.source,
      digest: configuration.digest,
    };
    if (options.dryRun) {
      logger.info('[dry-run] deployment configure would create', summary);
      return configuration;
    }
    const saved = transitionDeployment(readDescriptor(deploymentId), 'configured', { configuration });
    logger.info('Deployment configured', summary);
    return saved;
  } finally {
    fs.removeSync(scratch);
  }
};

/**
 * The image a deployment builds: its repository, the exact sources of its staged context, its Dockerfile and its build
 * arguments. A workload builds with the Dockerfile and release repositories its catalog `build` capability names,
 * beside its workload source; an instance builds its product repository with the Dockerfile at its root.
 * @param {object} descriptor - A resolved deployment.
 * @returns {Promise<{repository: string, revision: string, sources: object[], dockerfile: string, buildArgs: object}>}
 */
const imagePlanOf = async (descriptor) => {
  const { sources } = descriptor;
  if (descriptor.component?.kind === 'instance') {
    const [instance] = selectConfInstances(
      loadConfInstances(descriptor.component.workload),
      descriptor.component.family,
    );
    const { product } = sources;
    return {
      repository: `${instance.image}`.replace(/[:@].*$/, ''),
      revision: product.revision,
      sources: [
        { at: '.', repository: product.repository, commit: product.revision, checkout: nodePath.resolve(product.name) },
      ],
      dockerfile: '',
      buildArgs: {},
    };
  }
  const build = (await loadDeployCatalog(descriptor.deployId)).capabilities?.build;
  if (!build) throw new Error(`The catalog of ${descriptor.deployId} declares no image build`);
  if (build.strategy === 'prebuilt') return { strategy: build.strategy, repository: build.image, digest: build.digest };
  const products = build.sources.map((name) => {
    const product = sources.products.find((entry) => entry.name === name);
    if (!/^[0-9a-f]{40}$/.test(`${product?.revision ?? ''}`)) throw new Error(`${name} has no exact revision`);
    return {
      at: name,
      repository: Underpost.repo.sourceRepoFactory(product.repository, descriptor.channel),
      commit: product.revision,
      checkout: nodePath.resolve(name),
    };
  });
  return {
    strategy: build.strategy,
    repository: build.image,
    revision: sources.workload.commit,
    sources: [
      {
        at: 'engine',
        repository: sources.workload.repository,
        commit: sources.workload.commit,
        url: remoteUrlFactory(sources.workload.repository),
      },
      ...products,
    ],
    dockerfile: build.dockerfile,
    buildArgs: {
      UNDERPOST_VERSION: Underpost.version,
      WORKLOAD_REPOSITORY: sources.workload.repository,
      WORKLOAD_COMMIT: sources.workload.commit,
    },
  };
};

/** The local digest of a base image, or '' when root Podman does not hold it. */
const baseImageDigest = (image) => {
  const { code, stdout } = runCommandSync('podman', ['image', 'inspect', '--format', '{{.Digest}}', image], {
    disableLog: true,
    silentOnError: true,
  });
  return code === 0 ? `${stdout}`.trim().replace(/^sha256:/, '') : '';
};

/**
 * Puts the prebuilt image of a deployment on its nodes by digest: each node pulls it, and the digest every node
 * resolves must be the one the catalog declares. Nothing is built.
 * @param {object} descriptor - A resolved deployment.
 * @param {{repository: string, digest: string}} plan
 * @param {{sshKeyPath?: string}} options
 * @returns {Promise<object>} The image section of the descriptor.
 */
const distributePrebuilt = async (descriptor, plan, options) => {
  const { deploymentId } = descriptor;
  const reference = `${plan.repository}@${plan.digest}`;
  const nodes = descriptor.cluster.nodes;
  await withDeploymentLock(descriptor, async () =>
    beginOperation(readDescriptor(deploymentId), 'distribute', { image: plan.repository, digest: plan.digest, nodes }),
  );
  const resolved = Underpost.image.digest({ reference, nodes: nodes.join(','), sshKeyPath: options.sshKeyPath });
  if (imageDigestOf(resolved) !== plan.digest)
    throw new Error(`The nodes resolve ${reference} to ${imageDigestOf(resolved) || 'no digest'}`);
  const image = {
    strategy: plan.strategy,
    reference,
    digest: plan.digest,
    nodes: nodes.map((node) => ({ node, digest: plan.digest })),
  };
  await withDeploymentLock(descriptor, async () => {
    const built = transitionDeployment(readDescriptor(deploymentId), 'built', {
      artifacts: { ...descriptor.artifacts, image },
    });
    transitionDeployment(built, 'distributed');
  });
  logger.info('Deployment image distributed by digest', { deploymentId, image: reference, nodes });
  console.log(reference);
  return image;
};

/**
 * Builds the image of a resolved deployment from a staged context and distributes it: see
 * {@link UnderpostDeployment.API.build}.
 */
const buildDeployment = async (deploymentId, options = {}) => {
  const descriptor = readDescriptor(deploymentId);
  if (descriptor.state !== 'resolved')
    throw new Error(`Deployment ${deploymentId} is ${descriptor.state}: it builds once, from resolved`);
  const plan = await imagePlanOf(descriptor);
  if (plan.strategy === 'prebuilt') return distributePrebuilt(descriptor, plan, options);
  fs.mkdirpSync(nodePath.join(lifecycleRoot(), 'builds'));
  const work = fs.mkdtempSync(nodePath.join(lifecycleRoot(), 'builds', `${deploymentId}-`));
  const context = nodePath.join(work, 'context');
  try {
    if (plan.sources[0].at !== '.') fs.mkdirpSync(context);
    const materials = plan.sources.map(({ at, ...source }) => ({
      at,
      ...materializeSource({ ...source, target: at === '.' ? context : nodePath.join(context, at) }),
    }));
    if (plan.dockerfile) fs.copyFileSync(plan.dockerfile, nodePath.join(context, 'Dockerfile'));
    const dockerfileText = fs.readFileSync(nodePath.join(context, 'Dockerfile'), 'utf8');
    const scan = await gitleaksScan(context, { report: nodePath.join(work, 'gitleaks.json') });
    const problems = [
      ...dockerfileProblems(dockerfileText).map((rule) => `Dockerfile: ${rule}`),
      ...contextProblems(context).map(({ path, rule, line }) => `${path}${line ? `:${line}` : ''}: ${rule}`),
      ...(scan.findings ? [`${scan.findings} gitleaks findings`] : []),
    ];
    if (problems.length)
      throw new Error(`The build context of ${deploymentId} is not clean: ${problems.slice(0, 20).join('; ')}`);
    const lockfiles = lockfileDependencies(context);
    await withDeploymentLock(descriptor, async () =>
      beginOperation(readDescriptor(deploymentId), 'distribute', {
        image: plan.repository,
        revision: plan.revision,
        nodes: descriptor.cluster.nodes,
      }),
    );
    const startedOn = new Date().toISOString();
    let inspection = null;
    const released = Underpost.image.release({
      imageName: plan.repository,
      revision: plan.revision,
      path: context,
      buildArgs: plan.buildArgs,
      details: true,
      nodes: descriptor.cluster.nodes.join(','),
      sshKeyPath: options.sshKeyPath,
      check: (reference) => {
        const inspect = JSON.parse(
          runCommandSync('podman', ['image', 'inspect', reference], { disableLog: true }).stdout,
        )[0];
        const layers = imageLayers({ reference, scratch: work });
        inspection = {
          layers: layers.length,
          problems: [
            ...configProblems(inspect).map(({ where, rule }) => `${where}: ${rule}`),
            ...layerProblems(layers).map(({ layer, path }) => `${layer.slice(0, 19)} ${path}: forbidden-path`),
          ],
          rootfs: exportSbomPaths({ reference, target: nodePath.join(work, 'rootfs') }),
        };
        if (inspection.problems.length)
          throw new Error(`The image ${reference} is not clean: ${inspection.problems.slice(0, 20).join('; ')}`);
      },
    });
    const finishedOn = new Date().toISOString();
    const digest = imageDigestOf(released.digest);
    const subject = { name: plan.repository, digest };
    const { controlPlane } = descriptor.sources;
    const evidence = storeImageEvidence({
      repository: plan.repository,
      digest,
      documents: {
        'sbom.cdx.json': sbomOf({ rootfs: inspection.rootfs, subject }),
        'scan.json': {
          subject,
          context: {
            problems: 0,
            gitleaks: scan,
            excluded: materials.flatMap(({ at, excluded }) => excluded.map((path) => `${at}/${path}`)),
          },
          image: { layers: inspection.layers, problems: 0 },
        },
      },
    });
    const baseImages = baseImagesOf(dockerfileText).map((image) => ({
      uri: `oci://${image}`,
      digest: { sha256: baseImageDigest(image) },
    }));
    const builder = {
      id: `https://underpost.net/builder/control-host/${os.hostname()}`,
      version: {
        underpost: Underpost.version,
        podman: `${runCommandSync('podman', ['--version'], { disableLog: true, silentOnError: true }).stdout}`.trim(),
      },
    };
    const provenance = storeImageEvidence({
      repository: plan.repository,
      digest,
      documents: {
        'provenance.intoto.json': provenanceOf({
          subject,
          externalParameters: {
            image: plan.repository,
            revision: plan.revision,
            dockerfile: plan.dockerfile || 'Dockerfile',
            buildArgs: plan.buildArgs,
          },
          dependencies: [
            ...materials.map(({ at, repository, commit, tree }) => ({
              name: at,
              uri: `git+https://github.com/${repository}@${commit}`,
              digest: { gitCommit: commit, gitTree: tree },
            })),
            {
              name: 'underpost-cli',
              uri: `git+https://github.com/${controlPlane.repository}@${controlPlane.commit}#packages/underpost-cli`,
              digest: { gitCommit: controlPlane.commit },
            },
            ...baseImages,
            ...lockfiles,
          ],
          builder,
          metadata: { invocationId: `${deploymentId}/${crypto.randomUUID()}`, startedOn, finishedOn },
          byproducts: Object.entries(evidence).map(([name, { sha256 }]) => ({ name, digest: { sha256 } })),
        }),
      },
    });
    const image = {
      reference: released.digest,
      digest,
      revision: plan.revision,
      sources: materials.map(({ at, repository, commit, tree }) => ({ at, repository, commit, tree })),
      baseImages,
      builder,
      sbom: { format: 'CycloneDX 1.5', ...evidence['sbom.cdx.json'] },
      scan: evidence['scan.json'],
      provenance: { format: 'in-toto v1, SLSA provenance v1', ...provenance['provenance.intoto.json'] },
    };
    await withDeploymentLock(descriptor, async () => {
      const built = transitionDeployment(readDescriptor(deploymentId), 'built', {
        artifacts: { ...descriptor.artifacts, image },
      });
      transitionDeployment(built, 'distributed', {
        artifacts: { ...built.artifacts, image: { ...image, nodes: released.nodes } },
      });
    });
    logger.info('Deployment image built and distributed', {
      deploymentId,
      image: image.reference,
      nodes: released.nodes,
    });
    console.log(image.reference);
    return image;
  } finally {
    fs.removeSync(work);
  }
};

/** The pods of one colour of a deployment, as the Kubernetes API returns them, without the terminating ones. */
const colourPods = (namespace, app) =>
  JSON.parse(
    runCommandSync('kubectl', ['get', 'pods', '-n', namespace, '-l', `app=${app}`, '-o', 'json'], {
      disableLog: true,
    }).stdout,
  ).items.filter((pod) => !pod.metadata?.deletionTimestamp);

/** The component descriptors of a release group, by component. */
const groupDescriptors = (group) =>
  Object.fromEntries(Object.entries(group.components).map(([component, id]) => [component, readDescriptor(id)]));

/**
 * The immutable objects of a workload and what references them, read-only: the immutable ConfigMaps and Secrets it
 * labels in its namespaces (metadata only, never data), the images the lifecycle store holds evidence of, its
 * descriptors and release groups, and every reference of the live objects of those namespaces.
 * @param {string} deployId
 * @param {string} env
 * @returns {{objects: object[], descriptors: object[], groups: object[], references: Set<string>}}
 */
const pruneInventory = (deployId, env) => {
  const namespaces = [
    ...new Set(
      ['workloads', 'releases'].map((resource) => Underpost.namespace.of(resource, { options: { env, deployId } })),
    ),
  ];
  const objects = [];
  const items = [];
  const read = (args) => {
    const { code, stdout } = kubectl(args);
    if (code !== 0) throw new Error(`kubectl ${args.slice(0, 3).join(' ')} failed: no plan from a partial read`);
    return stdout;
  };
  const columns = [
    'KIND:.kind',
    'NAME:.metadata.name',
    'UID:.metadata.uid',
    'CREATED:.metadata.creationTimestamp',
    'IMMUTABLE:.immutable',
    'OWNER:.metadata.labels.underpost\\.net/deploy-id',
  ].join(',');
  for (const namespace of namespaces) {
    for (const line of read([
      'get',
      'configmaps,secrets',
      '-n',
      namespace,
      '-l',
      'app.kubernetes.io/managed-by=underpost',
      '-o',
      `custom-columns=${columns}`,
      '--no-headers',
    ])
      .split('\n')
      .filter(Boolean)) {
      const [kind, name, uid, createdAt, immutable, owner] = line.trim().split(/\s+/);
      if (immutable === 'true' && (owner === deployId || `${owner}`.startsWith(`${deployId}-`)))
        objects.push({ kind: kind.toLowerCase(), name, namespace, uid, createdAt });
    }
    items.push(
      ...JSON.parse(
        read([
          'get',
          'pods,replicasets,controllerrevisions,jobs,cronjobs,deployments,statefulsets,daemonsets',
          '-n',
          namespace,
          '-o',
          'json',
        ]),
      ).items,
    );
  }
  const images = nodePath.join(lifecycleRoot(), 'images');
  for (const repository of fs.existsSync(images) ? fs.readdirSync(images) : [])
    for (const digest of fs.readdirSync(nodePath.join(images, repository)))
      objects.push({
        kind: 'image',
        name: `sha256:${digest}`,
        namespace: '',
        uid: repository,
        createdAt: fs.statSync(nodePath.join(images, repository, digest)).mtime.toISOString(),
      });
  const owned = (id) => id === deployId || id.startsWith(`${deployId}-`);
  const root = nodePath.join(lifecycleRoot(), 'deployments');
  const descriptors = (fs.existsSync(root) ? fs.readdirSync(root) : [])
    .filter(owned)
    .flatMap((id) => deploymentDescriptors(id, env));
  return { objects, descriptors, groups: releaseGroups(deployId, env), references: liveReferences(items) };
};

/** `key=value,...` into an object. */
const parsePairs = (value) =>
  Object.fromEntries(
    parseList(value).map((pair) => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]),
  );

/**
 * @class UnderpostDeployment
 * @description The deployment descriptor operations of the CLI.
 * @memberof UnderpostDeployment
 */
class UnderpostDeployment {
  static API = {
    /**
     * Plans a deployment and prints its id on the last line: of the workload, or with `--instance <family>` of one
     * instance family of it (`<deploy-id>-<family>`). `--group <id>` attaches it to a release group. A production
     * deployment is `immutable` and builds from a source channel; any other is `ephemeral`.
     * @param {string} deployId
     * @param {{env?: string, channel?: string, instances?: string, nodes?: string, instance?: string,
     *   group?: string, replicas?: number, replicasFrom?: string, operationId?: string}} [options] - `replicas`: the
     *   pods its rollout resolved, and `replicasFrom` the source of that count.
     * @returns {object} The descriptor.
     * @memberof UnderpostDeployment
     */
    async plan(deployId, options = {}) {
      const env = options.env || 'production';
      const policy = artifactPolicyOf(env);
      const component = options.instance
        ? instanceComponent(deployId, options.instance, policy, parseList(options.instances))
        : { kind: 'workload' };
      const target = options.instance ? `${deployId}-${options.instance}` : deployId;
      const group = options.group ? readGroup(options.group) : null;
      if (group && (group.deployId !== deployId || group.env !== env))
        throw new Error(`Release group ${group.groupId} belongs to ${group.deployId} ${group.env}`);
      const descriptor = await withDeploymentLock({ deployId: target, env }, async () =>
        planDeployment({
          deployId: target,
          env,
          channel: policy === 'immutable' || options.channel ? assertSourceChannel(options.channel || 'private') : '',
          instances: component.instances ?? parseList(options.instances),
          namespace: Underpost.namespace.of('workloads', { options: { env, deployId } }),
          nodes: parseList(options.nodes),
          controlHost: os.hostname(),
          actor: process.env.SUDO_USER || os.userInfo().username,
          component,
          group: group?.groupId ?? '',
          replicas: options.replicas ? Number(options.replicas) : null,
          replicasFrom: options.replicasFrom ?? (options.replicas ? '--replicas' : ''),
          operationId: options.operationId ?? '',
        }),
      );
      if (group)
        await withGroupLock(group, async () =>
          attachComponent(readGroup(group.groupId), {
            component: groupComponentOf(descriptor),
            deploymentId: descriptor.deploymentId,
          }),
        );
      logger.info('Deployment planned', {
        deploymentId: descriptor.deploymentId,
        previous: descriptor.previous?.deploymentId ?? 'none',
        group: descriptor.group || 'none',
      });
      console.log(descriptor.deploymentId);
      return descriptor;
    },

    /**
     * Builds the image of a resolved deployment and puts it on its nodes. The sources are written at their exact
     * commits into a staged context with no `.git`, no `.env*` and no credential; the Dockerfile may not clone, fetch
     * or mount a build secret; the context passes the credential scan and gitleaks; the build gets no credential. The
     * local image is checked before any other node gets it: its configuration, history and every layer. Its SBOM
     * (CycloneDX) and provenance (in-toto, SLSA v1, subject = its digest) are stored in the lifecycle store. Records the
     * `distribute` intent, then `built` and `distributed` with the digest of every node, and prints the reference.
     * @param {string} deploymentId
     * @param {{sshKeyPath?: string}} [options]
     * @returns {Promise<object>} The image section of the descriptor.
     * @memberof UnderpostDeployment
     */
    async build(deploymentId, options = {}) {
      return buildDeployment(deploymentId, options);
    },

    /**
     * Records a state of a deployment and what that state produced: `resolved` reads the source provenance,
     * `--image` with `--node-digests` the image and its transfer, `--bundle`, `--content-release`, `--colour` and
     * `--previous-colour` the rollout inputs, `--error` a redacted failure. `--intent <kind>` records the intent of a
     * side effect before it starts; the next state records its result.
     * @param {string} deploymentId
     * @param {object} [options]
     * @returns {Promise<object>} The descriptor.
     * @memberof UnderpostDeployment
     */
    async record(deploymentId, options = {}) {
      return withDeploymentLock(readDescriptor(deploymentId), () => recordDeployment(deploymentId, options));
    },

    /**
     * Materializes the configuration of a deployment. An immutable one takes the configuration repository at its
     * default head (or `--config-commit`), checked against the private `workload-config` role, and the sealed
     * environment at the engine-private commit the deployment resolved. An ephemeral one records the image and the
     * start of its pods with the host configuration. `--dry-run` resolves and checks; it creates nothing.
     * @param {string} deploymentId
     * @param {{configCommit?: string, dryRun?: boolean, image?: string, instances?: Object<string, string>,
     *   command?: string, skipFullBuild?: boolean, pullBundle?: boolean}} [options]
     * @returns {Promise<object>} The descriptor, or the configuration section with `--dry-run`.
     * @memberof UnderpostDeployment
     */
    async configure(deploymentId, options = {}) {
      return withDeploymentLock(readDescriptor(deploymentId), () => configureDeployment(deploymentId, options));
    },

    /**
     * Verifies the pods of a colour against a deployment: each container runs the image digest of the descriptor,
     * each pod mounts its ConfigMap and Secret. Moves the deployment to `--state` (`ready` by default); `--dry-run`
     * only reports, so an older deployment's restarted pods are checked without changing its record.
     * @param {string} deploymentId
     * @param {{colour?: string, state?: string, dryRun?: boolean}} [options]
     * @returns {object} The verification, or the descriptor.
     * @memberof UnderpostDeployment
     */
    verify(deploymentId, options = {}) {
      const descriptor = readDescriptor(deploymentId);
      if (descriptor.component?.kind === 'instance') {
        const results = descriptor.component.instances.map((instance) => {
          const colour = descriptor.rollout?.instances?.[instance]?.candidate;
          if (!colour) throw new Error(`Deployment ${deploymentId} names no colour of ${instance}`);
          const app = `${descriptor.component.workload}-${instance}-${descriptor.env}-${colour}`;
          return {
            instance,
            colour,
            ...verifyInstancePods(descriptor, instance, colourPods(descriptor.cluster.namespace, app)),
          };
        });
        const problems = results.flatMap(({ problems: found }) => found);
        logger.info(`Deployment ${problems.length ? 'pods differ' : 'pods match'}`, { deploymentId, problems });
        if (problems.length) {
          if (!options.dryRun) transitionDeployment(descriptor, descriptor.state, {}, { error: problems.join('; ') });
          throw new Error(`Pods of ${deploymentId} differ: ${problems.join('; ')}`);
        }
        if (options.dryRun) return results;
        return transitionDeployment(descriptor, options.state || 'ready', {
          rollout: {
            ...descriptor.rollout,
            pods: results.flatMap(({ pods }) => pods),
            verifiedAt: new Date().toISOString(),
          },
        });
      }
      const colour = options.colour || descriptor.rollout?.colour?.candidate;
      if (!colour) throw new Error(`Deployment ${deploymentId} names no colour: pass --colour`);
      const { stdout } = runCommandSync(
        'kubectl',
        [
          'get',
          'pods',
          '-n',
          descriptor.cluster.namespace,
          '-l',
          `app=${descriptor.deployId}-${descriptor.env}-${colour}`,
          '-o',
          'json',
        ],
        { disableLog: true },
      );
      const pods = JSON.parse(stdout).items.filter((pod) => !pod.metadata?.deletionTimestamp);
      const result = verifyPods(descriptor, pods);
      logger.info(`Deployment ${result.ok ? 'pods match' : 'pods differ'}`, { deploymentId, colour, ...result });
      if (options.dryRun) {
        if (!result.ok) throw new Error(`Pods of ${colour} differ from ${deploymentId}: ${result.problems.join('; ')}`);
        return result;
      }
      if (!result.ok) {
        transitionDeployment(descriptor, descriptor.state, {}, { error: result.problems.join('; ') });
        throw new Error(`Pods of ${colour} differ from ${deploymentId}: ${result.problems.join('; ')}`);
      }
      return transitionDeployment(descriptor, options.state || 'ready', {
        rollout: { ...descriptor.rollout, pods: result.pods, verifiedAt: new Date().toISOString() },
      });
    },

    /**
     * Prints a descriptor: by deployment id, or the newest of a deploy id.
     * @param {string} subject
     * @param {{env?: string}} [options]
     * @returns {object}
     * @memberof UnderpostDeployment
     */
    show(subject, options = {}) {
      const descriptor = /^dep-/.test(`${subject}`)
        ? readDescriptor(subject)
        : deploymentDescriptors(subject, options.env || 'production')[0];
      if (!descriptor) throw new Error(`No deployment of ${subject}`);
      if (!options.field) {
        console.log(JSON.stringify(descriptor, null, 2));
        return descriptor;
      }
      const value = `${options.field}`.split('.').reduce((node, key) => node?.[key], descriptor);
      if (value === undefined || value === null || typeof value === 'object')
        throw new Error(`Deployment ${descriptor.deploymentId} holds no value at ${options.field}`);
      console.log(`${value}`);
      return value;
    },

    /**
     * Prints the deployment a rollback of a deploy id returns to: its newest verified one.
     * @param {string} deployId
     * @param {{env?: string, except?: string}} [options]
     * @returns {object}
     * @memberof UnderpostDeployment
     */
    rollbackTarget(deployId, options = {}) {
      const target = knownGoodDescriptor(deployId, options.env || 'production', options.except);
      if (!target) throw new Error(`No verified deployment of ${deployId}`);
      console.log(target.deploymentId);
      return target;
    },

    /**
     * Commander action: `deployment <operation> <subject>`.
     * @param {string} operation
     * @param {string} subject
     * @param {object} [options]
     * @returns {Promise<object>}
     * @memberof UnderpostDeployment
     */
    /**
     * Closes an open deployment whose run stopped (a crash, a reboot, a killed shell) from its record and the observed
     * cluster ({@link recoveryOf}): the serving colour, the pods of the candidate colour and the objects an open
     * configure operation intended. A run that changed nothing it cannot see is recorded failed; one whose candidate
     * may serve is recorded `rollback-started` and its rollback inputs are printed as `KEY=value` lines for
     * `sync-deploy.sh` (RECOVER_DEPLOYMENT=<id>); anything else is recorded `recovery-required`. Safe to repeat.
     * @param {string} deploymentId
     * @param {{observe?: Function}} [options] - `observe`: reads the cluster; kubectl otherwise.
     * @returns {Promise<object>} The recovery.
     * @memberof UnderpostDeployment
     */
    async recover(deploymentId, { observe = observeCluster } = {}) {
      return withDeploymentLock(readDescriptor(deploymentId), async () => {
        const descriptor = readDescriptor(deploymentId);
        const recovery =
          descriptor.component?.kind === 'instance' && ['applied', 'ready', 'promoted'].includes(descriptor.state)
            ? {
                action: 'record',
                state: 'recovery-required',
                reason: 'an instance family recovers by an operator: read the traffic of each instance',
              }
            : recoveryOf(descriptor, observe(descriptor));
        if (recovery.action === 'none') {
          logger.info('Deployment needs no recovery here', { deploymentId, state: descriptor.state, ...recovery });
          return recovery;
        }
        transitionDeployment(
          descriptor,
          recovery.state,
          {},
          {
            error: `recovered from ${descriptor.state}${recovery.reason ? `: ${recovery.reason}` : ''}`,
          },
        );
        logger.info('Deployment recovered', { deploymentId, from: descriptor.state, to: recovery.state });
        if (recovery.state === 'recovery-required')
          throw new Error(`Deployment ${deploymentId} is recovery-required: ${recovery.reason}`);
        if (recovery.action === 'rollback') {
          const lines = {
            PREVIOUS_DEPLOYMENT: recovery.rollback.previousDeployment,
            PREVIOUS_COLOUR: recovery.rollback.previousColour,
            CANDIDATE_COLOUR: recovery.rollback.candidateColour,
            RELEASE_STATE: recovery.rollback.releaseState,
            CONTENT_RELEASE_ID: recovery.rollback.contentRelease,
            PREVIOUS_RELEASE: recovery.rollback.previousRelease,
            DEPLOY_IMAGE: recovery.rollback.image,
          };
          for (const [key, value] of Object.entries(lines)) {
            if (!/^[\w.:/@-]*$/.test(value)) throw new Error(`Deployment ${deploymentId} records an unsafe ${key}`);
            console.log(`${key}=${value}`);
          }
        }
        return recovery;
      });
    },

    /**
     * Checks a production pod before its engine starts, inside the pod: the mounted configuration, Secret version,
     * image source and credential absence against the pod annotations ({@link podIdentityProblems}). Prints names
     * only, and exits non-zero on a problem so the pod never becomes Ready.
     * @param {string} mount - The configuration mount.
     * @returns {string[]} The problems: none.
     * @memberof UnderpostDeployment
     */
    checkPod(mount) {
      const problems = podIdentityProblems({ mount });
      if (problems.length) {
        for (const problem of problems) logger.error(`pod check: ${problem}`);
        throw new Error(`The pod does not match its deployment: ${problems.length} problems`);
      }
      logger.info('The pod matches its deployment', { mount });
      return problems;
    },

    /**
     * Plans a release group of a deploy id and prints its id on the last line. Refuses while another is open.
     * @param {string} deployId
     * @param {{env?: string}} [options]
     * @returns {Promise<object>} The group.
     * @memberof UnderpostDeployment
     */
    async groupPlan(deployId, options = {}) {
      const env = options.env || 'production';
      const group = await withGroupLock({ deployId, env }, async () =>
        planGroup({
          deployId,
          env,
          actor: process.env.SUDO_USER || os.userInfo().username,
          controlHost: os.hostname(),
        }),
      );
      logger.info('Release group planned', { groupId: group.groupId, previous: group.previous || 'none' });
      console.log(group.groupId);
      return group;
    },

    /**
     * Records one step of a release group: `--begin` its intent (refused until the steps it depends on are done; an
     * irreversible step needs the restore point; a promotion step needs a clean {@link groupProblems} check), `--done`
     * its result (a component step pins the identities of its descriptor), or `--failed` with `--error`.
     * @param {string} groupId
     * @param {{step: string, begin?: boolean, done?: boolean, failed?: boolean, result?: string, error?: string}} options
     * @returns {Promise<object>} The group.
     * @memberof UnderpostDeployment
     */
    async groupStep(groupId, options = {}) {
      const { step } = options;
      if (!RELEASE_STEPS[step])
        throw new Error(`Unknown release step "${step}": use ${Object.keys(RELEASE_STEPS).join(', ')}`);
      if ([options.begin, options.done, options.failed].filter(Boolean).length !== 1)
        throw new Error('group-step takes one of --begin, --done and --failed');
      const head = readGroup(groupId);
      return withGroupLock(head, async () => {
        const group = readGroup(groupId);
        if (options.begin)
          return beginStep(group, step, {
            problems: RELEASE_STEPS[step].promotion ? groupProblems(group, groupDescriptors(group)) : [],
          });
        const { component } = RELEASE_STEPS[step];
        const pins =
          options.done && DESCRIPTOR_COMPONENTS.includes(component) && group.components[component]
            ? componentPins(component, readDescriptor(group.components[component]))
            : {};
        return endStep(group, step, {
          result: parsePairs(options.result),
          pins,
          failed: !!options.failed,
          error: options.error,
        });
      });
    },

    /**
     * Prints what stops a promotion of a release group ({@link groupProblems}) and throws when anything does.
     * @param {string} groupId
     * @returns {string[]} The problems: none.
     * @memberof UnderpostDeployment
     */
    groupCheck(groupId) {
      const group = readGroup(groupId);
      const problems = groupProblems(group, groupDescriptors(group));
      for (const problem of problems) logger.error(`release group: ${problem}`);
      if (problems.length)
        throw new Error(`Release group ${groupId} differs from its pins: ${problems.length} problems`);
      logger.info('Release group matches its pins', { groupId, components: group.components });
      return problems;
    },

    /**
     * Records the verified restore point an irreversible step needs: what restores the data, and who verified it.
     * @param {string} groupId
     * @param {{reference: string, verifiedBy: string}} options
     * @returns {Promise<object>} The group.
     * @memberof UnderpostDeployment
     */
    async groupRestorePoint(groupId, options = {}) {
      if (!options.reference || !options.verifiedBy)
        throw new Error('group-restore-point needs --reference <backup> and --verified-by <operator>');
      const head = readGroup(groupId);
      return withGroupLock(head, async () => {
        const group = readGroup(groupId);
        const restorePoint = {
          reference: options.reference,
          verifiedBy: options.verifiedBy,
          at: new Date().toISOString(),
        };
        return appendRestorePoint(group, restorePoint);
      });
    },

    /**
     * Prints a release group: by id, or the newest of a deploy id.
     * @param {string} subject
     * @param {{env?: string, field?: string}} [options]
     * @returns {object}
     * @memberof UnderpostDeployment
     */
    groupShow(subject, options = {}) {
      const group = /^grp-/.test(`${subject}`)
        ? readGroup(subject)
        : releaseGroups(subject, options.env || 'production')[0];
      if (!group) throw new Error(`No release group of ${subject}`);
      if (!options.field) {
        console.log(JSON.stringify(group, null, 2));
        return group;
      }
      const value = `${options.field}`.split('.').reduce((node, key) => node?.[key], group);
      if (value === undefined || value === null || typeof value === 'object')
        throw new Error(`Release group ${group.groupId} holds no value at ${options.field}`);
      console.log(`${value}`);
      return value;
    },

    /**
     * Closes an open release group whose run stopped, from its steps and its component descriptors
     * ({@link groupRecoveryOf}): failed when nothing irreversible or promoted happened, `rollback-started` when every
     * promoted component can return to its previous verified deployment, `recovery-required` otherwise.
     * @param {string} groupId
     * @returns {Promise<object>} The recovery.
     * @memberof UnderpostDeployment
     */
    async groupRecover(groupId) {
      const head = readGroup(groupId);
      return withGroupLock(head, async () => {
        const group = readGroup(groupId);
        const recovery = groupRecoveryOf(group, groupDescriptors(group));
        if (recovery.action === 'none') return recovery;
        recordGroupState(group, recovery.state, { error: recovery.reason ?? '' });
        logger.info('Release group recovered', { groupId, ...recovery });
        if (recovery.state === 'recovery-required')
          throw new Error(`Release group ${groupId} is recovery-required: ${recovery.reason}`);
        return recovery;
      });
    },

    /**
     * Prints the retention plan of the immutable objects of a workload ({@link prunePlan}): each ConfigMap, Secret and
     * image, protected with its reasons or eligible, and the plan digest on the last line. Read-only. Without
     * `--retention-days` nothing is eligible.
     * @param {string} deployId
     * @param {{env?: string, retentionDays?: string}} [options]
     * @returns {object} The plan.
     * @memberof UnderpostDeployment
     */
    prunePlan(deployId, options = {}) {
      const env = options.env || 'production';
      const plan = prunePlan({
        deployId,
        env,
        ...pruneInventory(deployId, env),
        retentionDays: options.retentionDays === undefined ? undefined : Number(options.retentionDays),
      });
      for (const { status, kind, name, namespace, reasons } of plan.entries)
        console.log(`${status} ${kind}/${name}${namespace ? ` -n ${namespace}` : ''} ${reasons.join(',')}`);
      console.log(plan.digest);
      return plan;
    },

    /**
     * Deletes the eligible ConfigMaps and Secrets of a retention plan: `--plan <digest>` names the plan an operator
     * approved; the plan is read again and the deletion refused when its digest differs. Images are reported, never
     * deleted here.
     * @param {string} deployId
     * @param {{env?: string, retentionDays?: string, plan: string}} options
     * @returns {string[]} The deleted objects.
     * @memberof UnderpostDeployment
     */
    pruneApply(deployId, options = {}) {
      if (!/^[0-9a-f]{64}$/.test(`${options.plan ?? ''}`)) throw new Error('prune-apply needs --plan <digest>');
      const plan = UnderpostDeployment.API.prunePlan(deployId, options);
      if (plan.digest !== options.plan)
        throw new Error(
          `The retention plan of ${deployId} changed since ${options.plan.slice(0, 12)}: review a new plan`,
        );
      const deleted = [];
      for (const { status, kind, name, namespace } of plan.entries) {
        if (status !== 'eligible' || kind === 'image') continue;
        const { code } = kubectl(['delete', kind, name, '-n', namespace, '--ignore-not-found']);
        if (code !== 0) throw new Error(`Could not delete ${kind}/${name}: ${deleted.length} deleted before it`);
        deleted.push(`${kind}/${name}`);
      }
      logger.info('Retention plan applied', { deployId, plan: plan.digest, deleted });
      return deleted;
    },

    async callback(operation, subject, options = {}) {
      const operations = {
        'prune-plan': UnderpostDeployment.API.prunePlan,
        'prune-apply': UnderpostDeployment.API.pruneApply,
        'check-pod': UnderpostDeployment.API.checkPod,
        plan: UnderpostDeployment.API.plan,
        build: UnderpostDeployment.API.build,
        'group-plan': UnderpostDeployment.API.groupPlan,
        'group-step': UnderpostDeployment.API.groupStep,
        'group-check': UnderpostDeployment.API.groupCheck,
        'group-restore-point': UnderpostDeployment.API.groupRestorePoint,
        'group-show': UnderpostDeployment.API.groupShow,
        'group-recover': UnderpostDeployment.API.groupRecover,
        record: UnderpostDeployment.API.record,
        recover: UnderpostDeployment.API.recover,
        configure: UnderpostDeployment.API.configure,
        verify: UnderpostDeployment.API.verify,
        show: UnderpostDeployment.API.show,
        'rollback-target': UnderpostDeployment.API.rollbackTarget,
      };
      if (!operations[operation])
        throw new Error(`Unknown deployment operation "${operation}": use ${Object.keys(operations).join(', ')}`);
      return operations[operation](subject, options);
    },
  };
}

export default UnderpostDeployment;
export { UnderpostDeployment };
