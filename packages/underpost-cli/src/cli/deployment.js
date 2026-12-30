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
import {
  currentBranch,
  fetchRevision,
  gitOutput,
  githubSlug,
  remoteUrl,
  remoteUrlFactory,
  repositoryIdentityFactory,
  safeRunGit,
} from '@underpostnet/runtime/git';
import { assertSourceChannel } from '@underpostnet/runtime/release';
import crypto from 'node:crypto';
import { loadConfInstances } from '@underpostnet/runtime/config';
import { loadDeployCatalog } from '@underpostnet/runtime/catalog';
import { runCommandSync } from '../server/runtime/process.js';
import { selectConfInstances } from '../server/runtime/conf.js';
import { assertPrivateDestination, assertPrivateRepository } from '../server/github/repository-catalog.js';
import { canonicalJson } from '../server/runtime/canonical-json.js';
import { OPERATION_ID } from '../server/rollout/operation.js';
import { rolloutDeclaration, servesFromImage } from '../server/rollout/scope.js';
import { assertNoOpenOperation } from '../server/release/release-operation.js';
import { toolchainOf } from '../server/build/evidence.js';
import { checkoutSnapshot, collectLifecycleInputs, lifecycleRoot } from '../server/release/lifecycle.js';
import {
  materializeConfiguration,
  materializeInstanceConfiguration,
  podIdentityProblems,
} from '../server/release/workload-config.js';
import { projectionTrailers, readProjection } from '../server/release/projection-publisher.js';
import {
  allowedSignersOf as releaseAllowedSigners,
  confirmReleaseImage,
  findReleaseDirectory,
  generatedControlPlane,
  hostCheckoutProblems,
  missingTransfers,
  readManifest,
  releaseGroupOf,
  releaseRepositories,
  releaseScopeOf,
  sourceGitDir,
} from '../server/release/private-release.js';
import { sourceRemoteProblems } from '../server/release/source-policy.js';
import { resolveRouteRepositories, routeConfOf, routeContext } from '../server/release/route-repositories.js';
import {
  CONFIGURATION_SOURCE,
  contextSourcesOf,
  imageInventory,
  inspectBuiltImage,
  recordImageEvidence,
  stageBuildContext,
} from '../server/release/image-build.js';
import { liveReferences, prunePlan } from '../server/release/prune-plan.js';
import {
  DESCRIPTOR_COMPONENTS,
  RELEASE_STEPS,
  appendRestorePoint,
  attachComponent,
  beginStep,
  closeGroup,
  componentPins,
  endStep,
  groupProblems,
  groupRecoveryOf,
  groupState,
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
  workloadOf,
} from '../server/release/deployment-descriptor.js';
import { acquireHostLock } from '../server/runtime/host-lock.js';
import { authContext, releaseSigners } from './auth.js';
import { sendImageRequest } from './private-release.js';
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
 * The release group a subject names: a group id, or the newest group of a deploy id.
 * @param {string} subject
 * @param {{env?: string}} [options]
 * @returns {object}
 */
const groupOf = (subject, { env } = {}) => {
  const group = /^grp-/.test(`${subject}`) ? readGroup(subject) : releaseGroups(subject, env || 'production')[0];
  if (!group) throw new Error(`No release group of ${subject}`);
  return group;
};

/** The deployment a subject names: by its id, or the newest one of a deploy id or of one of its instance families. */
const descriptorOf = (subject, { env, instance } = {}) => {
  if (/^dep-/.test(`${subject}`)) return readDescriptor(subject);
  const target = instance ? `${subject}-${instance}` : subject;
  const [newest] = deploymentDescriptors(target, env || 'production');
  if (!newest) throw new Error(`No deployment of ${target}`);
  return newest;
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

/** The allowed signers of release signatures: the signers the verified policy of this host names. */
const allowedSignersOf = () => releaseAllowedSigners();

/**
 * The release a deployment deploys, read from its signed manifest: refused unless the manifest verifies, belongs to the
 * workload in production, has the digest the deployment names, and the policy accepts its signers.
 * @param {{releaseId: string, digest?: string}} release
 * @param {string} deployId - The workload.
 * @returns {{manifest: object, plan: object, directory: string}}
 */
const releaseOf = (release, deployId) => {
  const context = authContext();
  const read = readManifest({ releaseId: release.releaseId, allowedSigners: allowedSignersOf() });
  if (read.manifest.deployId !== deployId)
    throw new Error(`${release.releaseId} releases ${read.manifest.deployId}, not ${deployId}`);
  if (release.digest && read.manifest.digest !== release.digest)
    throw new Error(`${release.releaseId} does not match the digest ${release.digest}`);
  releaseSigners({ context, operation: 'private-release.deploy', read });
  return read;
};

/**
 * The sources of a deployment of a signed private release: the identities its manifest pins. Refuses a control host
 * whose control plane or shared configuration differs from the release, or reads any remote outside it.
 * @param {object} descriptor
 * @returns {object}
 */
const releaseSourcesOf = (descriptor) => {
  const { manifest, plan, directory } = releaseOf(descriptor.release, workloadOf(descriptor));
  const problems = hostCheckoutProblems({ plan, engineRoot: process.cwd(), directory });
  if (problems.length) throw new Error(`The control host differs from ${manifest.releaseId}: ${problems.join('; ')}`);
  const { controlPlane, shared, workload, workloadConfig, products } = manifest.sources;
  const common = { controlPlane, shared, release: descriptor.release, toolchain: toolchainOf() };
  if (descriptor.component?.kind !== 'instance') return { ...common, workload, workloadConfig, products };
  const name = descriptor.component.repository.split('/')[1];
  const product = products.find((entry) => entry.name === name);
  if (!product) throw new Error(`${manifest.releaseId} pins no ${name}`);
  return {
    ...common,
    product: {
      name,
      repository: product.repository,
      revision: product.commit,
      tree: product.tree,
      lockedBy: product.lockedBy,
    },
  };
};

/**
 * The site repositories and the routes of an image that serves its routes, from the server configuration at an
 * engine-private commit. Refuses a repository that is not private.
 * @param {string} deployId
 * @param {string} commit
 * @returns {Promise<{sites?: object[], routes?: object[]}>} Empty for any other image.
 */
const routeSourcesOf = async (deployId, commit) => {
  const { build } = (await loadDeployCatalog(deployId)).capabilities ?? {};
  if (build?.routes !== 'image') return {};
  const conf = routeConfOf(
    (name) => safeRunGit('./engine-private', ['show', `${commit}:conf/${deployId}/${name}`]).stdout,
  );
  return resolveRouteRepositories(conf, { describe: (slug) => assertPrivateRepository({ slug }) });
};

/**
 * The published configuration of a deployment that no release pins: the head of its configuration repository. Its image
 * and its pods read this one commit. Refuses a repository that is not private, and a projection of another
 * engine-private commit.
 * @param {{deployId: string, shared: {commit: string}}} params
 * @returns {Promise<{repository: string, commit: string}>}
 */
const configurationSourceOf = async ({ deployId, shared }) => {
  const repository = `${process.env.GITHUB_USERNAME}/${Underpost.repo.configRepoFactory(deployId)}`;
  await assertPrivateDestination({ slug: repository, role: 'workload-config' });
  const { commit, source } = readProjection({ repository, role: 'workload-config' });
  const expected = `engine-private@${shared.commit}`;
  if (source !== expected)
    throw new Error(
      `${repository}@${commit.slice(0, 12)} was published from ${source || 'no recorded source'}, ` +
        `not from ${expected}: run the --conf publication of ${deployId} from that engine-private commit`,
    );
  return { repository, commit };
};

/**
 * The source provenance of a deployment: the private control-plane source that runs the deploy and the engine commit
 * it projects, the workload source projection the private channel serves, the engine-private commit and its published
 * configuration, the digest of the installed deploy manifest, the locked product sources, the workspace packages and
 * the toolchain. A deployment of
 * a signed release takes its sources from the manifest. Refuses a control plane that reads any remote but its private
 * source, or has any other change, and a workload source generated from another engine commit than the control plane
 * projects: both trailers are lineage, checked against each other.
 * @param {{deployId: string, channel: string}} descriptor
 * @returns {Promise<object>}
 */
const sourcesOf = async (descriptor) => {
  if (descriptor.release) return releaseSourcesOf(descriptor);
  const { channel } = descriptor;
  const deployId = workloadOf(descriptor);
  if (channel !== 'private') throw new Error('A production deployment builds from the private channel');
  const { controlPlane } = releaseRepositories({ deployId, owner: repositoryIdentityFactory().owner });
  const remotes = sourceRemoteProblems({
    checkouts: [{ name: 'control plane', dir: process.cwd() }],
    repositories: [controlPlane],
  });
  if (remotes.length)
    throw new Error(
      `The control plane checkout reads ${remotes.map(({ url, class: cls }) => `${url || 'no remote'} (${cls})`).join(', ')}: ` +
        `it runs the private control-plane source ${controlPlane} only`,
    );
  const inputs = await collectLifecycleInputs({ root: process.cwd(), deployIds: [deployId] });
  const foreign = inputs.engine.changes.filter(({ path }) => !generatedControlPlane(path));
  if (foreign.length)
    throw new Error(
      `The engine checkout has ${foreign.length} changes the node does not write itself ` +
        `(${foreign
          .slice(0, 10)
          .map(({ path }) => path)
          .join(', ')}): a production deployment builds committed source only`,
    );
  if (!inputs.privateConf.revision) throw new Error('engine-private is not a checkout: no shared configuration commit');
  const lineage = projectionTrailers(gitOutput(['log', '-1', '--format=%B', 'HEAD'], { cwd: process.cwd() })).source;
  const projected = /^engine@([0-9a-f]{40})$/.exec(lineage)?.[1] ?? '';
  if (!projected)
    throw new Error(`${controlPlane}@${inputs.engine.revision.slice(0, 12)} records no Underpost-Source engine commit`);
  const controlPlaneSection = {
    repository: controlPlane,
    commit: inputs.engine.revision,
    branch: inputs.engine.branch,
    lineage: { repository: 'engine', commit: projected },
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
  if (workload.generator !== projected)
    throw new Error(
      `${workload.repository}@${workload.commit.slice(0, 12)} was generated from engine ${workload.generator.slice(0, 12)}, ` +
        `but the control plane projects engine ${projected.slice(0, 12)}: publish both from one engine commit ` +
        `(node bin/build ${deployId} --channel private --source-sync)`,
    );
  return {
    controlPlane: controlPlaneSection,
    workload,
    workloadConfig: await configurationSourceOf({ deployId, shared }),
    shared,
    products: inputs.sources.map(({ name, repository, revision, lockedBy, lock }) => ({
      name,
      repository,
      revision,
      ...(lockedBy ? { lockedBy } : {}),
      ...(lock ? { lock } : {}),
    })),
    ...(await routeSourcesOf(deployId, shared.commit)),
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
  if (options.bundle) {
    if (policyOf(descriptor) === 'immutable')
      throw new Error(`The image of ${descriptor.deployId} holds its client: record no bundle`);
    artifacts.bundle = { reference: options.bundle };
  }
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

/** Makes sure the namespaces of a deployment exist in the cluster that runs it. */
const ensureNamespaces = async ({ env, deployId }, resources) => {
  for (const resource of resources) await Underpost.namespace.ensure({ resource, options: { env, deployId } });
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
    if (!options.dryRun) await ensureNamespaces(descriptor, ['workloads']);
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
  // A release acquired its configuration repository: the deploy reads that copy and no remote.
  const release = descriptor.release ? releaseOf(descriptor.release, workloadOf(descriptor)) : null;
  const { repository, commit } = descriptor.sources.workloadConfig;
  if (!options.dryRun) await ensureNamespaces(descriptor, ['workloads', 'releases']);
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-config-'));
  try {
    const configuration = materializeConfiguration({
      deployId,
      env,
      namespace: descriptor.cluster.namespace,
      config: {
        repository,
        url: release ? sourceGitDir(release.directory, 'workloadConfig') : remoteUrlFactory(repository),
        commit,
      },
      engine: { root: './engine-private', commit: descriptor.sources.shared.commit },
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
 * arguments. A workload builds with the Dockerfile and the context sources of its catalog `build` capability
 * ({@link ImageBuild.contextSourcesOf}) beside its workload source; an image that serves its routes also takes their
 * repositories and the route list. An instance builds its product repository with the Dockerfile at its root.
 * @param {object} descriptor - A resolved deployment.
 * @returns {Promise<{repository: string, revision: string, sources: object[], files?: object, dockerfile: string,
 *   buildArgs: object}>}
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
  const carried = contextSourcesOf(build).map((name) => {
    if (name === CONFIGURATION_SOURCE)
      return { at: name, ...sources[name], url: remoteUrlFactory(sources[name].repository) };
    const product = sources.products.find((entry) => entry.name === name);
    if (!/^[0-9a-f]{40}$/.test(`${product?.revision ?? ''}`)) throw new Error(`${name} has no exact revision`);
    return {
      at: name,
      repository: Underpost.repo.sourceRepoFactory(product.repository, descriptor.channel),
      commit: product.revision,
      checkout: nodePath.resolve(name),
    };
  });
  const served = sources.routes
    ? routeContext({ ...sources, reach: ({ repository }) => ({ url: remoteUrlFactory(repository) }) })
    : { sources: [], files: {} };
  return {
    strategy: build.strategy,
    repository: build.image,
    revision: sources.workload.commit,
    files: served.files,
    sources: [
      {
        at: 'engine',
        repository: sources.workload.repository,
        commit: sources.workload.commit,
        url: remoteUrlFactory(sources.workload.repository),
      },
      ...carried,
      ...served.sources,
    ],
    dockerfile: build.dockerfile,
    buildArgs: {
      UNDERPOST_VERSION: Underpost.version,
      WORKLOAD_REPOSITORY: sources.workload.repository,
      WORKLOAD_COMMIT: sources.workload.commit,
      WORKLOAD_DEPLOY_ID: descriptor.deployId,
    },
  };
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
 * Puts the image of a signed private release on the nodes of a deployment: the release built it offline and
 * transferred it; each node of the deployment confirms that digest with its import receipt, and this records it.
 * Nothing is built.
 * @param {object} descriptor - A resolved deployment of a release.
 * @returns {Promise<object>} The image section of the descriptor.
 */
const distributeRelease = async (descriptor) => {
  const { deploymentId } = descriptor;
  const { manifest, plan, directory } = releaseOf(descriptor.release, workloadOf(descriptor));
  const component = groupComponentOf(descriptor);
  const image = manifest.images[component];
  if (!image) throw new Error(`${manifest.releaseId} holds no ${component} image`);
  const nodes = descriptor.cluster.nodes;
  const outside = nodes.filter((node) => !manifest.target.nodes.includes(node));
  if (!nodes.length || outside.length)
    throw new Error(
      `${deploymentId} runs on ${outside.join(', ') || 'no node'}, outside the nodes of ${manifest.releaseId}`,
    );
  const missing = missingTransfers({ manifest, directory }).filter((pair) => {
    const [of, node] = pair.split('/');
    return of === component && nodes.includes(node);
  });
  if (missing.length)
    throw new Error(`${manifest.releaseId} did not reach ${missing.join(', ')}: run private-release transfer first`);
  await withDeploymentLock(descriptor, async () =>
    beginOperation(readDescriptor(deploymentId), 'distribute', {
      image: image.repository,
      digest: image.digest,
      nodes,
    }),
  );
  const held = await confirmReleaseImage({
    manifest,
    directory,
    component,
    nodes,
    approvalDigest: plan.digest,
    sendImage: sendImageRequest,
  });
  const record = {
    strategy: 'private-release',
    reference: image.reference,
    digest: image.digest,
    platform: image.platform,
    sbom: image.sbom,
    provenance: image.provenance,
    release: descriptor.release,
  };
  await withDeploymentLock(descriptor, async () => {
    const built = transitionDeployment(readDescriptor(deploymentId), 'built', {
      artifacts: { ...descriptor.artifacts, image: record },
    });
    transitionDeployment(built, 'distributed', {
      artifacts: {
        ...built.artifacts,
        image: { ...record, nodes: held },
      },
    });
  });
  logger.info('Deployment image of the release on its nodes', { deploymentId, image: image.reference, nodes });
  console.log(image.reference);
  return record;
};

/**
 * Builds the image of a resolved deployment from a staged context and distributes it: see
 * {@link UnderpostDeployment.API.build}.
 */
const buildDeployment = async (deploymentId, options = {}) => {
  const descriptor = readDescriptor(deploymentId);
  if (descriptor.state !== 'resolved')
    throw new Error(`Deployment ${deploymentId} is ${descriptor.state}: it builds once, from resolved`);
  if (descriptor.release) return distributeRelease(descriptor);
  const plan = await imagePlanOf(descriptor);
  if (plan.strategy === 'prebuilt') return distributePrebuilt(descriptor, plan, options);
  fs.mkdirpSync(nodePath.join(lifecycleRoot(), 'builds'));
  const work = fs.mkdtempSync(nodePath.join(lifecycleRoot(), 'builds', `${deploymentId}-`));
  try {
    const staged = await stageBuildContext({
      sources: plan.sources,
      dockerfile: plan.dockerfile,
      files: plan.files,
      work,
      scanConfig: nodePath.join(process.cwd(), '.gitleaks.toml'),
    });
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
      path: staged.context,
      buildArgs: plan.buildArgs,
      details: true,
      nodes: descriptor.cluster.nodes.join(','),
      sshKeyPath: options.sshKeyPath,
      check: (reference) => {
        inspection = inspectBuiltImage({ reference, work });
      },
    });
    const digest = imageDigestOf(released.digest);
    const evidence = recordImageEvidence({
      repository: plan.repository,
      digest,
      inventory: imageInventory({ repository: plan.repository, digest, inspection, staged }),
      materials: staged.materials,
      lockfiles: staged.lockfiles,
      externalParameters: {
        image: plan.repository,
        revision: plan.revision,
        dockerfile: plan.dockerfile || 'Dockerfile',
        buildArgs: plan.buildArgs,
      },
      controlPlane: descriptor.sources.controlPlane,
      metadata: {
        invocationId: `${deploymentId}/${crypto.randomUUID()}`,
        startedOn,
        finishedOn: new Date().toISOString(),
      },
      version: Underpost.version,
    });
    const image = {
      reference: released.digest,
      digest,
      revision: plan.revision,
      sources: staged.materials.map(({ at, repository, commit, tree }) => ({ at, repository, commit, tree })),
      ...evidence,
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
      const named = options.release ? { releaseId: options.release } : (group?.release ?? null);
      if (named && policy !== 'immutable') throw new Error('A private release deploys to production only');
      const manifest = named ? releaseOf(named, deployId).manifest : null;
      const release = manifest ? { releaseId: named.releaseId, digest: manifest.digest } : null;
      if (group?.release && release?.digest !== group.release.digest)
        throw new Error(`Release group ${group.groupId} deploys ${group.release.releaseId}, not ${release?.releaseId}`);
      const requested = parseList(options.nodes);
      if (manifest && requested.length)
        throw new Error(`${named.releaseId} names its workload nodes: --nodes and --release exclude each other`);
      const nodes = manifest
        ? manifest.target.workloadNodes
        : Underpost.namespace.schedule({ resource: 'workloads', environment: env, deployId, nodes: requested }).nodes;
      if (manifest && !nodes?.length)
        throw new Error(`The plan of ${named.releaseId} names no workload node: make a new plan`);
      const descriptor = await withDeploymentLock({ deployId: target, env }, async () =>
        planDeployment({
          deployId: target,
          env,
          channel: policy === 'immutable' || options.channel ? assertSourceChannel(options.channel || 'private') : '',
          instances: component.instances ?? parseList(options.instances),
          namespace: Underpost.namespace.of('workloads', { options: { env, deployId } }),
          nodes,
          controlHost: os.hostname(),
          actor: process.env.SUDO_USER || os.userInfo().username,
          component,
          group: group?.groupId ?? '',
          replicas: options.replicas ? Number(options.replicas) : null,
          replicasFrom: options.replicasFrom ?? (options.replicas ? '--replicas' : ''),
          operationId: options.operationId ?? '',
          release,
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
        release: descriptor.release?.releaseId ?? 'none',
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
     * @param {string} subject - A deployment id, or a deploy id for its newest deployment: a request to a node names
     *   the deploy id, which resolves on a host that does not hold the deployment.
     * @param {object} [options] - `env` and `instance` select the newest deployment of a deploy id.
     * @returns {Promise<object>} The descriptor.
     * @memberof UnderpostDeployment
     */
    async record(subject, options = {}) {
      const descriptor = descriptorOf(subject, options);
      return withDeploymentLock(descriptor, () => recordDeployment(descriptor.deploymentId, options));
    },

    /**
     * Materializes the configuration of a deployment. An immutable one takes the configuration repository and the
     * sealed environment at the commits the deployment resolved. An ephemeral one records the image and the
     * start of its pods with the host configuration. `--dry-run` resolves and checks; it creates nothing.
     * @param {string} deploymentId
     * @param {{dryRun?: boolean, image?: string, instances?: Object<string, string>,
     *   command?: string, skipFullBuild?: boolean, pullBundle?: boolean}} [options]
     * @returns {Promise<object>} The descriptor, or the configuration section with `--dry-run`.
     * @memberof UnderpostDeployment
     */
    async configure(deploymentId, options = {}) {
      return withDeploymentLock(readDescriptor(deploymentId), () => configureDeployment(deploymentId, options));
    },

    /**
     * Verifies the pods of a colour against a deployment: each container runs the image digest of the descriptor,
     * each pod mounts its ConfigMap and Secret, or neither when its image serves the workload. Moves the deployment to
     * `--state` (`ready` by default); `--dry-run` only reports, so an older deployment's restarted pods are checked
     * without changing its record.
     * @param {string} deploymentId
     * @param {{colour?: string, state?: string, dryRun?: boolean}} [options]
     * @returns {Promise<object>} The verification, or the descriptor.
     * @memberof UnderpostDeployment
     */
    async verify(deploymentId, options = {}) {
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
      const { build } = await rolloutDeclaration(descriptor.deployId);
      const result = verifyPods(descriptor, pods, { imageEntry: servesFromImage(build) });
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
     * Prints a descriptor: by deployment id, or the newest of a deploy id or of its instance family.
     * @param {string} subject
     * @param {{env?: string, instance?: string, field?: string}} [options]
     * @returns {object}
     * @memberof UnderpostDeployment
     */
    show(subject, options = {}) {
      const descriptor = descriptorOf(subject, options);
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
     * @param {string} subject - A deployment id, or a deploy id for its newest deployment.
     * @param {{observe?: Function, env?: string, instance?: string}} [options] - `observe`: reads the cluster; kubectl
     *   otherwise. `instance`: the instance family of the deploy id.
     * @returns {Promise<object>} The recovery.
     * @memberof UnderpostDeployment
     */
    async recover(subject, { observe = observeCluster, ...options } = {}) {
      const { deploymentId, ...target } = descriptorOf(subject, options);
      return withDeploymentLock(target, async () => {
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
     * Plans a release group of a deploy id and prints its id on the last line. Refuses while another is open, and while
     * a host of the deploy cannot get its certificate. A group of a release carries the images of its manifest and the
     * step components of its release group.
     * @param {string} deployId
     * @param {{env?: string, release?: string, engineFirst?: boolean, skipContentRelease?: boolean}} [options] -
     *   `engineFirst`: no colour serves, so the engine rolls out before its content candidate. `skipContentRelease`:
     *   the runtime keeps the content release that serves, with its live changes.
     * @returns {Promise<object>} The group.
     * @memberof UnderpostDeployment
     */
    async groupPlan(deployId, options = {}) {
      const env = options.env || 'production';
      if (options.release && env !== 'production') throw new Error('A private release deploys to production only');
      if (options.release && !OPERATION_ID.test(`${options.operation ?? ''}`))
        throw new Error('group-plan --release needs --operation <the supervised deploy operation>');
      const manifest = options.release ? releaseOf({ releaseId: options.release }, deployId).manifest : null;
      const release = manifest
        ? { releaseId: options.release, digest: manifest.digest, operationId: options.operation }
        : null;
      const scope = manifest ? releaseScopeOf(Object.keys(manifest.images), await releaseGroupOf(deployId)) : undefined;
      await Underpost.tls.assertAddresses({
        deployId,
        environment: env,
        namespace: Underpost.namespace.of('workloads', { options: { env, deployId } }),
      });
      const group = await withGroupLock({ deployId, env }, async () =>
        planGroup({
          deployId,
          env,
          actor: process.env.SUDO_USER || os.userInfo().username,
          controlHost: os.hostname(),
          release,
          scope,
          engineFirst: options.engineFirst === true,
          skipContentRelease: options.skipContentRelease === true,
        }),
      );
      logger.info('Release group planned', {
        groupId: group.groupId,
        scope: group.scope,
        previous: group.previous || 'none',
      });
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
     * Records the restore point of a group: the backup of its deploy that restores the data, and who verified it.
     * Refuses a backup that is not available or did not pass its last verification.
     * @param {string} groupId
     * @param {{reference: string, verifiedBy: string}} options
     * @returns {Promise<object>} The group.
     * @memberof UnderpostDeployment
     */
    async groupRestorePoint(groupId, options = {}) {
      if (!options.reference || !options.verifiedBy)
        throw new Error('group-restore-point needs --reference <backup> and --verified-by <operator>');
      const head = readGroup(groupId);
      if (!(await Underpost.db.restorePointOf(head.deployId, options.reference)))
        throw new Error(
          `${options.reference} is no available backup of ${head.deployId} that passed its verification: run ` +
            `db ${head.deployId} --kubeadm --export, then --verify --restore-test, and name the backup of ` +
            '--list --restore-point',
        );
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
      const group = groupOf(subject, options);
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
     * promoted component can return to its previous verified deployment, `recovery-required` otherwise. `--state` with
     * `--error` closes a group that waits for an operator ({@link closeGroup}).
     * @param {string} subject - A group id, or a deploy id for its newest group.
     * @param {{env?: string, state?: string, error?: string}} [options]
     * @returns {Promise<object>} The recovery.
     * @memberof UnderpostDeployment
     */
    async groupRecover(subject, options = {}) {
      const head = groupOf(subject, options);
      const { groupId } = head;
      return withGroupLock(head, async () => {
        const group = readGroup(groupId);
        // A deploy operation that still runs owns its group: only its own script closes it.
        const owner = group.release?.operationId;
        if (owner && owner !== process.env.RELEASE_OPERATION)
          assertNoOpenOperation(findReleaseDirectory(group.release.releaseId), group.release.releaseId);
        if (options.state) {
          closeGroup(group, options.state, { error: options.error });
          logger.info('Release group closed', { groupId, from: groupState(group), state: options.state });
          return { action: 'record', state: options.state };
        }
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
