/**
 * The deployment descriptor: one record per deployment of every environment in the lifecycle store, beside the
 * validation deployment records. It names every input and output of the deployment (sources, configuration, Secret
 * version, image, bundle, content release, colours, pods) and its state. Each transition is written atomically before
 * the next irreversible stage, so an interrupted deployment is resumed or rolled back from the record, never guessed.
 * It holds references only: no secret value, no unkeyed digest of one.
 *
 * One schema and one state table serve every environment; the artifact policy sets what the record proves. An
 * `immutable` deployment (production) runs an image by digest and an immutable ConfigMap and Secret. An `ephemeral`
 * deployment (development, test) records the exact source and configuration digests it started from, and the image
 * its pods start from; its configuration is the mutable host configuration, so it is never a production identity.
 * @module packages/underpost-cli/src/server/release/deployment-descriptor.js
 * @namespace DeploymentDescriptor
 */

import crypto from 'node:crypto';
import fs from 'fs-extra';
import nodePath from 'node:path';
import { redactSensitiveText } from '@underpostnet/runtime/logging';
import { writeStorageFile } from '@underpostnet/runtime/storage';
import { canonicalJson } from '../runtime/canonical-json.js';
import { lifecycleRoot } from './lifecycle.js';

/** The descriptor format this module writes. */
const DESCRIPTOR_SCHEMA = 2;

/** The descriptor formats this module reads: a format 1 record is an `immutable` production deployment. */
const READABLE_SCHEMAS = Object.freeze([1, DESCRIPTOR_SCHEMA]);

/**
 * The artifact policy of a deployment, by environment: what its record proves.
 * @constant {Readonly<Object<string, string>>}
 * @memberof DeploymentDescriptor
 */
const ARTIFACT_POLICIES = Object.freeze({
  immutable: 'An image by OCI digest, an immutable ConfigMap and Secret, and clean committed sources.',
  ephemeral:
    'The exact source commits with the digest of each uncommitted change, the configuration digest, and the image ' +
    'its pods start from. Never a production identity.',
});

/**
 * The artifact policy of an environment: `immutable` in production, `ephemeral` in any other.
 * @param {string} env
 * @returns {'immutable'|'ephemeral'}
 * @memberof DeploymentDescriptor
 */
const artifactPolicyOf = (env) => (env === 'production' ? 'immutable' : 'ephemeral');

/** The artifact policy of a descriptor: a record with none is a format 1 production deployment. */
const policyOf = (descriptor) => descriptor.artifactPolicy ?? 'immutable';

/**
 * The states of a deployment and the states each may move to. Each failure state names the last kind of change that
 * did not happen: `failed-before-host-change` (no image reached a node), `failed-before-kubernetes-change` (images on
 * nodes, no Kubernetes object), `failed-before-promotion` (immutable objects, no traffic). `recovery-required` holds
 * a deployment whose observed state does not say what happened: only an operator moves it on. `verified`,
 * `rolled-back` and the failure states are final; a `rollback-failed` deployment may start its rollback again. Only an
 * `ephemeral` deployment moves from `resolved` to `configured`: it builds no image.
 * @constant {Readonly<Object<string, string[]>>}
 * @memberof DeploymentDescriptor
 */
const DEPLOYMENT_TRANSITIONS = Object.freeze({
  planned: ['resolved', 'failed-before-host-change', 'recovery-required'],
  resolved: [
    'built',
    'configured',
    'failed-before-host-change',
    'failed-before-kubernetes-change',
    'recovery-required',
  ],
  built: ['distributed', 'failed-before-host-change', 'failed-before-kubernetes-change', 'recovery-required'],
  distributed: ['configured', 'failed-before-kubernetes-change', 'failed-before-promotion', 'recovery-required'],
  configured: ['applied', 'failed-before-promotion', 'recovery-required'],
  applied: ['ready', 'failed-before-promotion', 'rollback-started', 'recovery-required'],
  ready: ['promoted', 'failed-before-promotion', 'rollback-started', 'recovery-required'],
  promoted: ['verified', 'rollback-started', 'recovery-required'],
  verified: [],
  'failed-before-host-change': [],
  'failed-before-kubernetes-change': [],
  'failed-before-promotion': [],
  'rollback-started': ['rolled-back', 'rollback-failed', 'recovery-required'],
  'rolled-back': [],
  'rollback-failed': ['rollback-started', 'recovery-required'],
  'recovery-required': [
    'rollback-started',
    'failed-before-promotion',
    'failed-before-kubernetes-change',
    'failed-before-host-change',
  ],
});

/** The side effects a deployment records an intent for before it starts them, and the state that completes each. */
const OPERATION_KINDS = Object.freeze({ distribute: 'distributed', configure: 'configured' });

/** Whether a state closes an open operation: its completing state, or a state that ends or suspends the run. */
const closesOperation = (operation, state) =>
  OPERATION_KINDS[operation.kind] === state ||
  !DEPLOYMENT_TRANSITIONS[state].length ||
  ['rollback-started', 'recovery-required'].includes(state);

/** The states of a deployment. */
const DEPLOYMENT_STATES = Object.freeze(Object.keys(DEPLOYMENT_TRANSITIONS));

/** The states in which a deployment still owns its deploy id: no second one may start. */
const OPEN_STATES = Object.freeze(DEPLOYMENT_STATES.filter((state) => DEPLOYMENT_TRANSITIONS[state].length));

const DEPLOYMENT_ID = /^dep-\d{8}T\d{9}Z-[0-9a-f]{6}$/;

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

/** The id of a new deployment: its creation time to the millisecond, and a random suffix. */
const deploymentIdFactory = (now = new Date()) =>
  `dep-${now.toISOString().replace(/[-:.]/g, '')}-${crypto.randomBytes(3).toString('hex')}`;

/** The descriptor directory of a deploy id in an environment. */
const descriptorDirectory = (deployId, env) => nodePath.join(lifecycleRoot(), 'deployments', deployId, env);

/** The digest of a descriptor: its canonical JSON without the digest itself. */
const descriptorDigest = (descriptor) => {
  const { digest, ...content } = descriptor;
  return sha256(canonicalJson(content));
};

/**
 * Writes a descriptor atomically with its digest.
 * @param {object} descriptor
 * @returns {object} The descriptor as written.
 * @memberof DeploymentDescriptor
 */
const saveDescriptor = (descriptor) => {
  const written = { ...descriptor, updatedAt: new Date().toISOString() };
  written.digest = descriptorDigest(written);
  writeStorageFile(
    nodePath.join(descriptorDirectory(written.deployId, written.env), `${written.deploymentId}.json`),
    `${JSON.stringify(written, null, 2)}\n`,
  );
  return written;
};

/**
 * Reads a descriptor and refuses one whose digest does not match its content.
 * @param {string} path
 * @returns {object}
 */
const readDescriptorFile = (path) => {
  const descriptor = fs.readJsonSync(path);
  if (!READABLE_SCHEMAS.includes(descriptor.schema))
    throw new Error(`${path} has descriptor schema ${descriptor.schema}, not one of ${READABLE_SCHEMAS.join(', ')}`);
  if (descriptor.digest !== descriptorDigest(descriptor)) throw new Error(`${path} does not match its digest`);
  return descriptor;
};

/**
 * The descriptors of a deploy id in an environment, newest first.
 * @param {string} deployId
 * @param {string} env
 * @returns {object[]}
 * @memberof DeploymentDescriptor
 */
const deploymentDescriptors = (deployId, env) => {
  const directory = descriptorDirectory(deployId, env);
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory)
    .filter((name) => name.endsWith('.json') && DEPLOYMENT_ID.test(name.slice(0, -'.json'.length)))
    .map((name) => readDescriptorFile(nodePath.join(directory, name)))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.deploymentId.localeCompare(a.deploymentId));
};

/**
 * Reads one descriptor by its id, whatever its deploy id and environment.
 * @param {string} deploymentId
 * @returns {object}
 * @memberof DeploymentDescriptor
 */
const readDescriptor = (deploymentId) => {
  if (!DEPLOYMENT_ID.test(`${deploymentId}`)) throw new Error(`Invalid deployment id "${deploymentId}"`);
  const root = nodePath.join(lifecycleRoot(), 'deployments');
  if (fs.existsSync(root))
    for (const deployId of fs.readdirSync(root)) {
      const directory = nodePath.join(root, deployId);
      if (!fs.statSync(directory).isDirectory()) continue;
      for (const env of fs.readdirSync(directory)) {
        const path = nodePath.join(directory, env, `${deploymentId}.json`);
        if (fs.existsSync(path)) return readDescriptorFile(path);
      }
    }
  throw new Error(`No deployment ${deploymentId} in the lifecycle store`);
};

/**
 * The deployment a rollback of a deploy id returns to: its newest verified descriptor.
 * @param {string} deployId
 * @param {string} env
 * @param {string} [except] - A deployment that is not its own rollback target.
 * @returns {?object}
 * @memberof DeploymentDescriptor
 */
const knownGoodDescriptor = (deployId, env, except = '') =>
  deploymentDescriptors(deployId, env).find(
    ({ deploymentId, state }) => deploymentId !== except && state === 'verified',
  ) ?? null;

/**
 * The deployment that deployed a colour of a deploy id: its newest descriptor whose candidate colour is that colour.
 * The pods of the colour run its image and read its configuration.
 * @param {string} deployId
 * @param {string} env
 * @param {string} colour
 * @returns {?object}
 * @memberof DeploymentDescriptor
 */
const descriptorOfColour = (deployId, env, colour) =>
  deploymentDescriptors(deployId, env).find(({ rollout }) => rollout?.colour?.candidate === colour) ?? null;

/**
 * Plans a deployment: a `planned` descriptor with its intent and its rollback target. Refuses while another
 * deployment of the deploy id is open.
 * @param {object} params
 * @param {string} params.deployId
 * @param {string} params.env
 * @param {string} params.channel
 * @param {string[]} [params.instances]
 * @param {string} [params.namespace]
 * @param {string[]} [params.nodes]
 * @param {string} [params.controlHost]
 * @param {string} [params.actor]
 * @param {object} [params.component] - What the deployment deploys: the workload, or one instance family of it
 *   (`{kind: 'instance', workload, family, runtime, repository, instances}`).
 * @param {string} [params.group] - The release group it belongs to.
 * @param {number|null} [params.replicas] - The pods its rollout resolved; a later rollout of it keeps the count.
 * @param {string} [params.replicasFrom] - The source of that count.
 * @param {string} [params.operationId] - The rollout operation that plans it.
 * @param {{releaseId: string, digest: string}|null} [params.release] - The signed private release it deploys: its
 *   sources and image come from that manifest.
 * @returns {object} The saved descriptor.
 * @memberof DeploymentDescriptor
 */
const planDeployment = ({
  deployId,
  env,
  channel,
  instances = [],
  namespace = '',
  nodes = [],
  controlHost = '',
  actor = '',
  component = { kind: 'workload' },
  group = '',
  replicas = null,
  replicasFrom = '',
  operationId = '',
  release = null,
}) => {
  const open = deploymentDescriptors(deployId, env).find(({ state }) => OPEN_STATES.includes(state));
  if (open)
    throw new Error(
      `Deployment ${open.deploymentId} of ${deployId} ${env} is ${open.state}: finish or roll it back before a new one`,
    );
  const now = new Date();
  const previous = knownGoodDescriptor(deployId, env);
  return saveDescriptor({
    schema: DESCRIPTOR_SCHEMA,
    deploymentId: deploymentIdFactory(now),
    deployId,
    env,
    artifactPolicy: artifactPolicyOf(env),
    operationId,
    channel,
    component,
    group,
    release,
    instances,
    operation: 'deploy',
    actor,
    cluster: { namespace, nodes, controlHost },
    createdAt: now.toISOString(),
    completedAt: '',
    previous: previous
      ? { deploymentId: previous.deploymentId, image: previous.artifacts?.image?.reference ?? '' }
      : null,
    state: 'planned',
    transitions: [{ state: 'planned', at: now.toISOString() }],
    sources: null,
    configuration: null,
    artifacts: { image: null, bundle: null, content: null },
    rollout: { colour: null, pods: [], readiness: null, replicas, replicasFrom },
    rollback: null,
    operations: [],
    errors: [],
  });
};

/**
 * Moves a descriptor to a state and merges sections into it. Refuses a transition the state table does not allow.
 * @param {object} descriptor
 * @param {string} state
 * @param {object} [sections] - Top-level sections to replace or extend (`sources`, `artifacts`, ...).
 * @param {object} [options]
 * @param {string} [options.error] - Recorded redacted.
 * @returns {object} The saved descriptor.
 * @memberof DeploymentDescriptor
 */
const transitionDeployment = (descriptor, state, sections = {}, { error = '' } = {}) => {
  if (!DEPLOYMENT_STATES.includes(state)) throw new Error(`Unknown deployment state "${state}"`);
  if (state !== descriptor.state && !DEPLOYMENT_TRANSITIONS[descriptor.state].includes(state))
    throw new Error(`Deployment ${descriptor.deploymentId} cannot move from ${descriptor.state} to ${state}`);
  if (descriptor.state === 'resolved' && state === 'configured' && policyOf(descriptor) !== 'ephemeral')
    throw new Error(
      `Deployment ${descriptor.deploymentId} is immutable: it is built and distributed before configured`,
    );
  const at = new Date().toISOString();
  const next = { ...descriptor, ...sections };
  if (state !== descriptor.state) {
    next.transitions = [...descriptor.transitions, { state, at }];
    next.operations = (next.operations ?? []).map((operation) =>
      operation.endedAt || !closesOperation(operation, state)
        ? operation
        : { ...operation, endedAt: at, result: { state } },
    );
  }
  next.state = state;
  if (error) next.errors = [...descriptor.errors, { state, at, message: redactSensitiveText(error).slice(0, 500) }];
  if (!DEPLOYMENT_TRANSITIONS[state].length || state === 'rollback-failed') next.completedAt = at;
  return saveDescriptor(next);
};

/**
 * The operation a deployment started and did not finish: its intent is recorded, its result is not.
 * @param {object} descriptor
 * @returns {object|null}
 * @memberof DeploymentDescriptor
 */
const openOperation = (descriptor) => (descriptor.operations ?? []).find(({ endedAt }) => !endedAt) ?? null;

/**
 * Records the intent of a side effect before it starts: its kind and what it will change. One operation is open at a
 * time; its completing state, or a state that ends or suspends the run, records its result.
 * @param {object} descriptor
 * @param {string} kind - One of {@link OPERATION_KINDS}.
 * @param {object} [intent] - What it changes, by name only.
 * @returns {object} The descriptor as written.
 * @memberof DeploymentDescriptor
 */
const beginOperation = (descriptor, kind, intent = {}) => {
  if (!Object.hasOwn(OPERATION_KINDS, kind)) throw new Error(`Unknown deployment operation "${kind}"`);
  if (!OPEN_STATES.includes(descriptor.state))
    throw new Error(`Deployment ${descriptor.deploymentId} is ${descriptor.state}: it starts no operation`);
  const open = openOperation(descriptor);
  if (open) throw new Error(`Deployment ${descriptor.deploymentId} has the ${open.kind} operation open`);
  return saveDescriptor({
    ...descriptor,
    operations: [
      ...(descriptor.operations ?? []),
      { kind, intent, startedAt: new Date().toISOString(), endedAt: '', result: null },
    ],
  });
};

const recoveryRequired = (reason) => ({ action: 'record', state: 'recovery-required', reason });

/**
 * How an open deployment whose run stopped is closed, from its record and the observed cluster: never from the record
 * alone once a side effect may have happened. A run that changed no host, or no Kubernetes object, or served nothing,
 * is recorded failed. From `applied` on, the previous descriptor is restored as a whole when the observed serving
 * colour is the candidate or the previous one and a previous verified deployment exists. Any other observation, or
 * none, is `recovery-required`: the cluster is left as it is and an operator decides.
 * @param {object} descriptor
 * @param {{servingColour: string, candidatePods: number, objects: boolean[]}|null} observed - `null` when the cluster
 *   was not readable.
 * @returns {{action: 'none'|'record'|'rollback', state?: string, reason?: string, rollback?: object}}
 * @memberof DeploymentDescriptor
 */
const recoveryOf = (descriptor, observed) => {
  const { state } = descriptor;
  if (!OPEN_STATES.includes(state)) return { action: 'none', state };
  if (state === 'recovery-required') return { action: 'none', state, reason: 'an operator records what happened' };
  const open = openOperation(descriptor);
  if (['planned', 'resolved', 'built'].includes(state) && open?.kind !== 'distribute')
    return { action: 'record', state: 'failed-before-host-change' };
  if (['resolved', 'built'].includes(state) || (state === 'distributed' && open?.kind !== 'configure'))
    return { action: 'record', state: 'failed-before-kubernetes-change' };
  if (!observed) return recoveryRequired('the cluster state is not readable');
  if (state === 'distributed')
    return {
      action: 'record',
      state: observed.objects.some(Boolean) ? 'failed-before-promotion' : 'failed-before-kubernetes-change',
    };
  if (state === 'configured')
    return observed.candidatePods
      ? recoveryRequired('candidate pods run without an applied record')
      : { action: 'record', state: 'failed-before-promotion' };
  const { candidate = '', previous = '' } = descriptor.rollout?.colour ?? {};
  if (!observed.servingColour) return recoveryRequired('no colour serves');
  if (![candidate, previous].filter(Boolean).includes(observed.servingColour))
    return recoveryRequired(
      `the serving colour ${observed.servingColour} is neither the candidate nor the previous one`,
    );
  if (!previous || !descriptor.previous?.deploymentId)
    return recoveryRequired('no previous verified deployment to restore');
  const content = descriptor.rollout?.content ?? null;
  return {
    action: 'rollback',
    state: 'rollback-started',
    rollback: {
      previousDeployment: descriptor.previous.deploymentId,
      previousColour: previous,
      candidateColour: candidate,
      servingColour: observed.servingColour,
      releaseState: content ? 'promoting' : 'switched',
      contentRelease: descriptor.artifacts?.content?.release ?? '',
      previousRelease: content?.previous ?? '',
      image: descriptor.artifacts?.image?.reference ?? '',
    },
  };
};

/** The digest an image identity names: `<name>@sha256:<hex>` or `sha256:<hex>`. */
const imageDigestOf = (identity) => /(?:^|@)(sha256:[0-9a-f]{64})$/.exec(`${identity ?? ''}`.trim())?.[1] ?? '';

/**
 * Compares the pods of an `ephemeral` deployment with its record: each container runs the image reference the record
 * names for the workload, or for one instance. It records the digest each container resolved, so the record names
 * what ran.
 * @param {object} descriptor
 * @param {Array<object>} pods
 * @param {string} [instance] - The instance id of an instance family.
 * @returns {{ok: boolean, pods: object[], problems: string[]}}
 */
const verifyEphemeralPods = (descriptor, pods, instance = '') => {
  const image = descriptor.artifacts?.image ?? {};
  const expected = (instance ? image.instances?.[instance] : image.reference) ?? '';
  const problems = [];
  if (!expected) problems.push('the descriptor names no image');
  if (!pods.length) problems.push('no pod runs the colour');
  const rows = pods.map((pod) => {
    const name = pod.metadata?.name ?? '';
    const containers = (pod.status?.containerStatuses ?? []).map(({ name: container, image, imageID }) => ({
      container,
      image,
      digest: imageDigestOf(imageID),
    }));
    if (!containers.length) problems.push(`${name}: no container status`);
    const declared = (pod.spec?.containers ?? []).map(({ image }) => image);
    for (const image of declared) if (image !== expected) problems.push(`${name} runs ${image}, not ${expected}`);
    return { name, uid: pod.metadata?.uid ?? '', node: pod.spec?.nodeName ?? '', containers };
  });
  return { ok: problems.length === 0, pods: rows, problems };
};

/** The volume prefix Kubernetes gives the API token and CA of the ServiceAccount it adds to a pod. */
const API_ACCESS_VOLUME = 'kube-api-access-';

/**
 * Compares the pods of a colour with the descriptor: each container runs the image digest the descriptor names
 * (the digest recorded for its node when there is one), and each pod mounts exactly the ConfigMap and the Secret of
 * the descriptor. A pod its image serves mounts neither. A rollout status alone proves none of this.
 * @param {object} descriptor
 * @param {Array<object>} pods - Pod objects as the Kubernetes API returns them.
 * @param {{imageEntry?: boolean}} [workload] - `imageEntry`: the image serves the workload itself.
 * @returns {{ok: boolean, pods: object[], problems: string[]}}
 * @memberof DeploymentDescriptor
 */
const verifyPods = (descriptor, pods, { imageEntry = false } = {}) => {
  if (policyOf(descriptor) === 'ephemeral') return verifyEphemeralPods(descriptor, pods);
  const expected = imageDigestOf(descriptor.artifacts?.image?.digest);
  const nodeDigests = Object.fromEntries(
    (descriptor.artifacts?.image?.nodes ?? []).map(({ node, digest }) => [node, imageDigestOf(digest)]),
  );
  const configMap = imageEntry ? '' : descriptor.configuration?.configMap?.name;
  const secret = imageEntry ? '' : descriptor.configuration?.secret?.name;
  const problems = [];
  if (!expected) problems.push('the descriptor names no image digest');
  if (!imageEntry && (!configMap || !secret)) problems.push('the descriptor names no configuration');
  if (!pods.length) problems.push('no pod runs the colour');
  const rows = pods.map((pod) => {
    const name = pod.metadata?.name ?? '';
    const node = pod.spec?.nodeName ?? '';
    const want = nodeDigests[node] || expected;
    const containers = (pod.status?.containerStatuses ?? []).map(({ name: container, image, imageID }) => ({
      container,
      image,
      digest: imageDigestOf(imageID),
    }));
    const sources = (pod.spec?.volumes ?? [])
      .filter((volume) => !`${volume.name}`.startsWith(API_ACCESS_VOLUME))
      .flatMap((volume) => volume.projected?.sources ?? []);
    const mounted = {
      configMap: sources.map((source) => source.configMap?.name).filter(Boolean),
      secret: sources.map((source) => source.secret?.name).filter(Boolean),
    };
    if (!containers.length) problems.push(`${name}: no container status`);
    for (const { container, digest } of containers)
      if (digest !== want) problems.push(`${name}/${container} runs ${digest || 'no digest'}, not ${want}`);
    if (mounted.configMap.join() !== `${configMap}` || mounted.secret.join() !== `${secret}`)
      problems.push(
        `${name} mounts ${mounted.configMap.join() || 'no ConfigMap'} and ${mounted.secret.join() || 'no Secret'}`,
      );
    return { name, uid: pod.metadata?.uid ?? '', node, containers, mounted };
  });
  return { ok: problems.length === 0, pods: rows, problems };
};

/**
 * The workload a deployment belongs to: itself, or the workload of its instance family.
 * @param {object} descriptor
 * @returns {string} The deploy id.
 * @memberof DeploymentDescriptor
 */
const workloadOf = (descriptor) => descriptor.component?.workload ?? descriptor.deployId;

/**
 * Compares the pods of one instance colour with its deployment: each container runs the image digest of the descriptor,
 * reads its environment only through the immutable Secret of its instance, and nothing reads `underpost-config`.
 * @param {object} descriptor - An instance deployment.
 * @param {string} instance - The instance id.
 * @param {Array<object>} pods
 * @returns {{ok: boolean, pods: object[], problems: string[]}}
 * @memberof DeploymentDescriptor
 */
const verifyInstancePods = (descriptor, instance, pods) => {
  if (policyOf(descriptor) === 'ephemeral') return verifyEphemeralPods(descriptor, pods, instance);
  const expected = imageDigestOf(descriptor.artifacts?.image?.digest);
  const nodeDigests = Object.fromEntries(
    (descriptor.artifacts?.image?.nodes ?? []).map(({ node, digest }) => [node, imageDigestOf(digest)]),
  );
  const secret = descriptor.configuration?.secrets?.[instance]?.name;
  const problems = [];
  if (!expected) problems.push('the descriptor names no image digest');
  if (!secret) problems.push(`the descriptor names no Secret of ${instance}`);
  if (!pods.length) problems.push(`no pod runs ${instance}`);
  const rows = pods.map((pod) => {
    const name = pod.metadata?.name ?? '';
    const node = pod.spec?.nodeName ?? '';
    const want = nodeDigests[node] || expected;
    const containers = (pod.status?.containerStatuses ?? []).map(({ name: container, imageID }) => ({
      container,
      digest: imageDigestOf(imageID),
    }));
    const specs = [...(pod.spec?.initContainers ?? []), ...(pod.spec?.containers ?? [])];
    const secrets = [
      ...specs.flatMap((container) => (container.envFrom ?? []).map(({ secretRef }) => secretRef?.name)),
      ...specs.flatMap((container) => (container.env ?? []).map(({ valueFrom }) => valueFrom?.secretKeyRef?.name)),
      ...(pod.spec?.volumes ?? []).flatMap((volume) => [
        volume.secret?.secretName,
        ...(volume.projected?.sources ?? []).map((source) => source.secret?.name),
      ]),
    ].filter(Boolean);
    if (!containers.length) problems.push(`${name}: no container status`);
    for (const { container, digest } of containers)
      if (digest !== want) problems.push(`${name}/${container} runs ${digest || 'no digest'}, not ${want}`);
    if ([...new Set(secrets)].join() !== `${secret}`)
      problems.push(`${name} reads ${secrets.join(', ') || 'no Secret'}`);
    return { name, uid: pod.metadata?.uid ?? '', node, containers, secrets };
  });
  return { ok: problems.length === 0, pods: rows, problems };
};

export {
  ARTIFACT_POLICIES,
  DEPLOYMENT_STATES,
  DEPLOYMENT_TRANSITIONS,
  DESCRIPTOR_SCHEMA,
  OPEN_STATES,
  READABLE_SCHEMAS,
  artifactPolicyOf,
  OPERATION_KINDS,
  beginOperation,
  deploymentDescriptors,
  deploymentIdFactory,
  descriptorDigest,
  descriptorOfColour,
  imageDigestOf,
  knownGoodDescriptor,
  openOperation,
  planDeployment,
  policyOf,
  readDescriptor,
  recoveryOf,
  saveDescriptor,
  transitionDeployment,
  verifyInstancePods,
  verifyPods,
  workloadOf,
};
