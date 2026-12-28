/**
 * The immutable configuration of one deployment: the runtime configuration of a workload at an exact commit as a
 * ConfigMap, its sealed environment at an exact version as a Secret, and the projected volume and pod command that
 * read both. Objects are created once and never updated; a new configuration is a new object, so a pod of an older
 * deployment keeps reading its own.
 * @module packages/underpost-cli/src/server/release/workload-config.js
 * @namespace WorkloadConfig
 */

import crypto from 'node:crypto';
import fs from 'fs-extra';
import dotenv from 'dotenv';
import { redactSensitiveText } from '@underpostnet/runtime/logging';
import { safeRunGit } from '@underpostnet/runtime/git';
import { runCommandSync } from '../runtime/process.js';
import {
  configDataKey,
  configItems,
  configPathClass,
  configProblemsSummary,
  configTreeProblems,
  generatedConfigPath,
} from '../runtime/config-guard.js';
import { workloadKeyClass } from '../runtime/config-scope.js';

/** The version of the canonical configuration format. */
const WORKLOAD_CONFIG_SCHEMA = 1;

/** Where a pod mounts its configuration, read-only. The pod command copies it into `engine-private`. */
const CONFIGURATION_MOUNT = '/home/dd/configuration';

/** The engine root of the runtime image. */
const IMAGE_ENGINE_ROOT = '/home/dd/engine';

/** The size a ConfigMap may hold, with room for its metadata. */
const CONFIG_MAP_MAX_BYTES = 1000 * 1000;

/** The identity files of the mount: the configuration manifest, the Secret version and the pod annotations. */
const IDENTITY_PATHS = Object.freeze({
  config: 'underpost/config.json',
  secret: 'underpost/secret.json',
  pod: 'underpost/pod-annotations',
});

/** The file of the image that names the workload source it is built from. */
const IMAGE_IDENTITY = '.underpost-image.json';

/** The environment a production pod never holds: repository, registry and SOPS credentials. */
const FORBIDDEN_POD_ENV = Object.freeze([
  'GITHUB_TOKEN',
  'GIT_AUTH_TOKEN',
  'GH_TOKEN',
  'NPM_TOKEN',
  'SOPS_AGE_KEY',
  'SOPS_AGE_KEY_FILE',
]);

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

/**
 * The runtime configuration of a deploy at one commit of a configuration checkout, read from Git objects, never
 * from the working tree. Each file is the bytes the commit stores.
 * @param {object} params
 * @param {string} params.checkout - A checkout of the configuration repository.
 * @param {string} params.commit - A full commit.
 * @param {string} params.deployId
 * @returns {Array<{path: string, content: string}>} Sorted by path.
 * @memberof WorkloadConfig
 */
const configTreeAt = ({ checkout, commit, deployId }) => {
  if (!/^[0-9a-f]{40}$/.test(`${commit}`)) throw new Error(`${commit} is not a full commit`);
  const listed = safeRunGit(checkout, [
    'ls-tree',
    '-r',
    '-z',
    '--name-only',
    commit,
    '--',
    `conf/${deployId}`,
    'replica',
  ])
    .stdout.split('\0')
    .filter(Boolean);
  return listed
    .filter((path) => configPathClass(path, deployId) === 'runtime')
    .sort()
    .map((path) => ({ path, content: safeRunGit(checkout, ['cat-file', 'blob', `${commit}:${path}`]).stdout }));
};

/**
 * The canonical form of a configuration: schema, sorted paths with their SHA-256 and size, and the digest of that
 * list. The digest describes non-secret content only.
 * @param {Array<{path: string, content: string}>} files
 * @returns {{schema: number, digest: string, files: Array<{path: string, sha256: string, bytes: number}>}}
 * @memberof WorkloadConfig
 */
const canonicalConfig = (files) => {
  const entries = [...files]
    .sort((a, b) => a.path.localeCompare(b.path))
    .map(({ path, content }) => ({ path, sha256: sha256(content), bytes: Buffer.byteLength(content) }));
  if (new Set(entries.map(({ path }) => path)).size !== entries.length) throw new Error('A configuration path repeats');
  const text = JSON.stringify({
    schema: WORKLOAD_CONFIG_SCHEMA,
    files: entries.map(({ path, sha256: hash }) => [path, hash]),
  });
  return { schema: WORKLOAD_CONFIG_SCHEMA, digest: sha256(text), text, files: entries };
};

/** The labels every configuration object of a deployment carries. */
const objectLabels = (deployId, env) => ({
  'app.kubernetes.io/managed-by': 'underpost',
  'underpost.net/deploy-id': deployId,
  'underpost.net/env': env,
});

/** The ConfigMap name of a configuration: the workload and the digest of its content. */
const configMapName = (deployId, env, digest) => `${deployId}-${env}-conf-${digest.slice(0, 16)}`;

/** The Secret name of a sealed environment version: the per-deploy Secret of its consumer and its opaque version. */
const secretName = (name, revision) => `${name}-${revision.slice(0, 16)}`;

/** The annotations that name a sealed environment version: never a value. */
const versionAnnotations = (version) => ({
  'underpost.net/secret-store': version.store,
  'underpost.net/secret-reference': version.reference,
  'underpost.net/secret-revision': version.revision,
  'underpost.net/secret-recipients': version.recipients.revision,
});

/**
 * The immutable ConfigMap of a configuration.
 * @param {object} params
 * @param {string} params.deployId
 * @param {string} params.env
 * @param {Array<{path: string, content: string}>} params.files
 * @param {{repository: string, commit: string}} params.source
 * @returns {{manifest: object, name: string, digest: string, files: object[], items: object[]}}
 * @memberof WorkloadConfig
 */
const configMapFactory = ({ deployId, env, files, source }) => {
  const config = canonicalConfig(files);
  const bytes = config.files.reduce((total, { bytes: size }) => total + size, 0);
  if (bytes > CONFIG_MAP_MAX_BYTES)
    throw new Error(`The configuration of ${deployId} holds ${bytes} bytes; a ConfigMap holds ${CONFIG_MAP_MAX_BYTES}`);
  const items = configItems([...files.map(({ path }) => path), IDENTITY_PATHS.config]);
  const content = Object.fromEntries([
    ...files.map(({ path, content: text }) => [path, text]),
    [IDENTITY_PATHS.config, config.text],
  ]);
  const name = configMapName(deployId, env, config.digest);
  return {
    name,
    digest: config.digest,
    files: config.files,
    items,
    manifest: {
      apiVersion: 'v1',
      kind: 'ConfigMap',
      metadata: {
        name,
        labels: objectLabels(deployId, env),
        annotations: {
          'underpost.net/config-schema': `${WORKLOAD_CONFIG_SCHEMA}`,
          'underpost.net/config-digest': config.digest,
          'underpost.net/config-source': `${source.repository}@${source.commit}`,
        },
      },
      immutable: true,
      data: Object.fromEntries(items.map(({ key, path }) => [key, content[path]])),
    },
  };
};

/**
 * The immutable Secret of one sealed environment version. The manifest holds values: it goes to the API on stdin
 * and nowhere else.
 * @param {object} params
 * @param {string} params.deployId
 * @param {string} params.env
 * @param {{store: string, reference: string, revision: string, recipients: {revision: string}}} params.version
 * @param {Object<string, string>} params.data - Data key to file text.
 * @returns {{manifest: object, name: string, items: object[]}}
 * @memberof WorkloadConfig
 */
const secretFactory = ({ deployId, env, version, data }) => {
  const identity = {
    store: version.store,
    reference: version.reference,
    revision: version.revision,
    recipients: version.recipients.revision,
  };
  data = { ...data, [configDataKey(IDENTITY_PATHS.secret)]: `${JSON.stringify(identity)}\n` };
  const items = Object.keys(data)
    .sort()
    .map((key) => ({ key, path: key.replaceAll('__', '/') }));
  const name = secretName(version.name, version.revision);
  return {
    name,
    items,
    manifest: {
      apiVersion: 'v1',
      kind: 'Secret',
      type: 'Opaque',
      metadata: { name, labels: objectLabels(deployId, env), annotations: versionAnnotations(version) },
      immutable: true,
      stringData: data,
    },
  };
};

/**
 * The immutable Secret a consumer reads through `envFrom`: one key per variable, merged from its environment files in
 * path order, so an overlay follows its base. The manifest holds values: it goes to the API on stdin and nowhere else.
 * @param {object} params
 * @param {string} params.owner - The deploy id its objects are labelled with: the workload, or `<id>-<instance>`.
 * @param {string} params.env
 * @param {{store: string, reference: string, name: string, revision: string, recipients: {revision: string}}}
 *   params.version
 * @param {Object<string, string>} params.data - Data key to file text.
 * @returns {{manifest: object, name: string, keys: string[]}} Key names besides the manifest.
 * @memberof WorkloadConfig
 */
const envSecretFactory = ({ owner, env, version, data }) => {
  const values = Object.assign(
    {},
    ...Object.keys(data)
      .sort()
      .map((key) => dotenv.parse(data[key])),
  );
  const keys = Object.keys(values).sort();
  const invalid = keys.filter((key) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key));
  if (invalid.length)
    throw new Error(`${version.reference} carries keys that are no variable name: ${invalid.join(', ')}`);
  if (!keys.length) throw new Error(`${version.reference} carries no variable`);
  const name = secretName(version.name, version.revision);
  return {
    name,
    keys,
    manifest: {
      apiVersion: 'v1',
      kind: 'Secret',
      type: 'Opaque',
      metadata: { name, labels: objectLabels(owner, env), annotations: versionAnnotations(version) },
      immutable: true,
      stringData: values,
    },
  };
};

/**
 * The descriptor section of one materialized Secret version: its object, store reference, revision and recipient
 * policy. Names only.
 * @param {{name: string, uid?: string, version: object, items?: object[], keys?: string[]}} params
 * @returns {object}
 * @memberof WorkloadConfig
 */
const secretSection = ({ name, uid = '', version, items, keys }) => ({
  name,
  uid,
  ...(items ? { items } : {}),
  ...(keys ? { keys } : {}),
  consumer: version.consumer,
  store: version.store,
  reference: version.reference,
  revision: version.revision,
  manifest: { path: version.path, commit: version.commit },
  recipients: version.recipients,
});

/**
 * Materializes the immutable `envFrom` Secret of one consumer from its sealed version at an engine-private commit.
 * @param {object} params
 * @param {string} params.deployId - The workload.
 * @param {string} params.owner - The deploy id its objects are labelled with.
 * @param {string} params.env
 * @param {string} params.namespace
 * @param {string} params.consumer - A consumer of the secret domain: an instance id or `data-release`.
 * @param {{root: string, commit: string}} params.engine - The engine-private checkout and commit.
 * @param {object} params.secrets - The secret domain: `workloadRevision` and `readWorkload`.
 * @param {boolean} [params.dryRun]
 * @param {Function} [params.run] - The kubectl runner.
 * @returns {{section: object, manifest: object, create: Function}} `create` makes the object and returns its section.
 * @memberof WorkloadConfig
 */
const consumerSecret = ({ deployId, owner, env, namespace, consumer, engine, secrets, run = kubectl }) => {
  const version = secrets.workloadRevision({ deployId, env, commit: engine.commit, consumer, root: engine.root });
  const secret = envSecretFactory({
    owner,
    env,
    version,
    data: secrets.readWorkload({ deployId, env, version, root: engine.root }),
  });
  return {
    name: secret.name,
    section: secretSection({ name: secret.name, version, keys: secret.keys }),
    create: () => {
      const { uid } = createImmutable({
        manifest: secret.manifest,
        namespace,
        annotation: 'underpost.net/secret-revision',
        run,
      });
      return secretSection({ name: secret.name, uid, version, keys: secret.keys });
    },
  };
};

/**
 * The projected volume of a deployment configuration: one read-only mount of the ConfigMap and the Secret.
 * @param {{configMap: {name: string, items: object[]}, secret: {name: string, items: object[]}}} configuration
 * @returns {{volume: object, mount: object}}
 * @memberof WorkloadConfig
 */
const configurationVolume = ({ configMap, secret }) => ({
  volume: {
    name: 'configuration',
    projected: {
      sources: [
        { configMap: { name: configMap.name, items: configMap.items } },
        { secret: { name: secret.name, items: secret.items } },
        { downwardAPI: { items: [{ path: IDENTITY_PATHS.pod, fieldRef: { fieldPath: 'metadata.annotations' } }] } },
      ],
    },
  },
  mount: { name: 'configuration', mountPath: CONFIGURATION_MOUNT, readOnly: true },
});

/**
 * The pod command of a deployment configuration: the mounted configuration becomes `engine-private`, then the
 * engine of the image starts with no source or configuration pull.
 * @param {object} params
 * @param {string} params.deployId
 * @param {string} params.env
 * @param {Array<{path: string}>} params.items - Every item of the volume.
 * @param {string} [params.bundle] - The client bundle the pod restores.
 * @param {string} [params.client] - `image`: the image holds the built client, so the pod builds and restores nothing.
 * @returns {string[]}
 * @memberof WorkloadConfig
 */
const configurationCommand = ({ deployId, env, items, bundle = '', client = '' }) => {
  const identityRoot = IDENTITY_PATHS.config.split('/')[0];
  const roots = [...new Set(items.map(({ path }) => path.split('/')[0]))]
    .filter((root) => root !== identityRoot)
    .sort();
  if (!roots.length || roots.some((root) => !/^[a-z]+$/.test(root)))
    throw new Error(`The configuration of ${deployId} has no valid top-level directory`);
  if (bundle && !/^[\w.-]+\/[\w.-]+@sha256:[0-9a-f]{64}$/.test(bundle))
    throw new Error(`Invalid client bundle ${bundle}`);
  return [
    `underpost deployment check-pod ${CONFIGURATION_MOUNT}`,
    `rm -rf ${IMAGE_ENGINE_ROOT}/engine-private`,
    `mkdir -p ${IMAGE_ENGINE_ROOT}/engine-private`,
    `cp -rL ${roots.map((root) => `${CONFIGURATION_MOUNT}/${root}`).join(' ')} ${IMAGE_ENGINE_ROOT}/engine-private/`,
    `cd ${IMAGE_ENGINE_ROOT}`,
    client === 'image'
      ? `underpost start ${deployId} ${env} --run`
      : `underpost start ${deployId} ${env} --build --run --skip-pull-repo-base --skip-pull-private-repo${bundle ? ` --bundle ${bundle}` : ''}`,
  ];
};

/**
 * The kubectl runner of a materialization: stdin carries the manifest, the output is names only.
 * @param {string[]} args
 * @param {string} [input]
 * @returns {{code: number, stdout: string, stderr: string}}
 */
const kubectl = (args, input) =>
  runCommandSync('kubectl', args, { input: input ?? '', silentOnError: true, disableLog: true });

/**
 * Creates an immutable object, or accepts the one of that name when its annotation matches: the name is derived from
 * the content, so the same name is the same object. `kubectl create` keeps the manifest out of the
 * `last-applied-configuration` annotation `apply` would write.
 * @param {object} params
 * @param {object} params.manifest
 * @param {string} params.namespace
 * @param {string} params.annotation - The annotation that identifies the content.
 * @param {(args: string[], input?: string) => {code: number, stdout: string, stderr: string}} [params.run]
 * @returns {{name: string, kind: string, created: boolean, uid: string}}
 * @memberof WorkloadConfig
 */
const createImmutable = ({ manifest, namespace, annotation, run = kubectl }) => {
  const kind = manifest.kind.toLowerCase();
  const { name } = manifest.metadata;
  const expected = manifest.metadata.annotations[annotation];
  const created = run(['create', '-f', '-', '-n', namespace, '-o', 'name'], JSON.stringify(manifest));
  if (created.code !== 0 && !/AlreadyExists/.test(created.stderr))
    throw new Error(
      `Could not create ${kind}/${name} in ${namespace}: ${redactSensitiveText(`${created.stderr}`.trim().split('\n')[0])}`,
    );
  const jsonpath = `{.metadata.uid}|{.immutable}|{.metadata.annotations.${annotation.replace(/\./g, '\\.')}}`;
  const live = run(['get', kind, name, '-n', namespace, '-o', `jsonpath=${jsonpath}`]);
  const [uid, immutable, value] = `${live.stdout}`.split('|');
  if (live.code !== 0 || immutable !== 'true' || value !== expected)
    throw new Error(`${kind}/${name} in ${namespace} is not the immutable object of ${annotation}=${expected}`);
  return { name, kind, created: created.code === 0, uid };
};

/**
 * Resolves and materializes the configuration of one deployment: the configuration repository at an exact commit,
 * fetched into a scratch directory with no remote; the sealed environment version at an engine-private commit; then
 * the immutable ConfigMap and Secret, and the immutable data-release Secret its Release Jobs read. Returns references
 * only.
 * @param {object} params
 * @param {string} params.deployId
 * @param {string} params.env
 * @param {string} params.namespace
 * @param {{repository: string, url: string, commit: string}} params.config - The configuration repository.
 * @param {{root: string, commit: string}} params.engine - The engine-private checkout and commit of the sealed
 *   environment.
 * @param {string} [params.bundle] - The client bundle reference the ConfigMap carries.
 * @param {string} [params.client] - `image` when the image holds the built client (`capabilities.build.client`).
 * @param {string} params.scratch - An empty private directory for the fetched commit.
 * @param {object} params.secrets - The secret domain (`Underpost.secret`): `workloadRevision` and `readWorkload`.
 * @param {(scratch: string, url: string, commit: string) => void} params.fetch - Fetches one commit into scratch.
 * @param {boolean} [params.dryRun] - Resolve, check and name everything; create nothing.
 * @param {string} [params.releaseNamespace] - Where the Release Jobs run: their data-release Secret is created there.
 * @param {(intent: {objects: string[][]}) => void} [params.intend] - Records the objects it creates, before it does.
 * @param {Function} [params.run] - The kubectl runner.
 * @returns {object} The configuration section of a deployment descriptor.
 * @memberof WorkloadConfig
 */
const materializeConfiguration = ({
  deployId,
  env,
  namespace,
  config,
  engine,
  bundle = '',
  client = '',
  scratch,
  secrets,
  fetch,
  dryRun = false,
  releaseNamespace = namespace,
  intend = () => {},
  run = kubectl,
}) => {
  const { commit } = config;
  if (!/^[0-9a-f]{40}$/.test(`${commit}`)) throw new Error(`${config.repository} names no exact commit`);
  if (bundle && client === 'image') throw new Error(`The image of ${deployId} holds its client: record no bundle`);
  fetch(scratch, config.url, commit);
  const files = configTreeAt({ checkout: scratch, commit, deployId });
  if (!files.some(({ path }) => path === `conf/${deployId}/conf.server.json`))
    throw new Error(`${config.repository}@${commit.slice(0, 12)} holds no conf/${deployId}/conf.server.json`);
  if (bundle)
    files.push({ path: generatedConfigPath(deployId), content: `${JSON.stringify({ reference: bundle })}\n` });
  const problems = configTreeProblems({ files, deployId, allow: ['runtime', 'generated'] });
  if (problems.length)
    throw new Error(
      `${config.repository}@${commit.slice(0, 12)} is not publishable: ${configProblemsSummary(problems)}`,
    );
  const configMap = configMapFactory({ deployId, env, files, source: { repository: config.repository, commit } });
  const version = secrets.workloadRevision({ deployId, env, commit: engine.commit, root: engine.root });
  const secret = secretFactory({
    deployId,
    env,
    version,
    data: secrets.readWorkload({ deployId, env, version, root: engine.root }),
  });
  const release = consumerSecret({
    deployId,
    owner: deployId,
    env,
    namespace: releaseNamespace,
    consumer: 'data-release',
    engine,
    secrets,
    run,
  });
  if (!dryRun)
    intend({
      objects: [
        ['secret', secret.name],
        ['configmap', configMap.name],
        ['secret', release.name, releaseNamespace],
      ],
    });
  const secretObject = dryRun
    ? null
    : createImmutable({ manifest: secret.manifest, namespace, annotation: 'underpost.net/secret-revision', run });
  const configObject = dryRun
    ? null
    : createImmutable({ manifest: configMap.manifest, namespace, annotation: 'underpost.net/config-digest', run });
  const releaseSection = dryRun ? release.section : release.create();
  return {
    schema: WORKLOAD_CONFIG_SCHEMA,
    namespace,
    mountPath: CONFIGURATION_MOUNT,
    source: { repository: config.repository, commit },
    shared: { repository: 'engine-private', commit: engine.commit },
    digest: configMap.digest,
    files: configMap.files,
    configMap: { name: configMap.name, uid: configObject?.uid ?? '', items: configMap.items },
    secret: secretSection({ name: secret.name, uid: secretObject?.uid ?? '', version, items: secret.items }),
    release: { namespace: releaseNamespace, secret: releaseSection },
    bundle,
    client,
    dryRun,
  };
};

/**
 * Resolves and materializes the configuration of one instance deployment: the immutable `envFrom` Secret of the sealed
 * environment version of each instance of its family, at the engine-private commit the deployment resolved. One intent
 * names every object before the first is created. Returns references only.
 * @param {object} params
 * @param {string} params.deployId - The workload the instances belong to.
 * @param {string[]} params.instances - The instance ids of the family.
 * @param {string} params.env
 * @param {string} params.namespace
 * @param {{root: string, commit: string}} params.engine
 * @param {object} params.secrets - The secret domain.
 * @param {boolean} [params.dryRun]
 * @param {(intent: {objects: string[][]}) => void} [params.intend]
 * @param {Function} [params.run]
 * @returns {object} The configuration section of the instance deployment descriptor.
 * @memberof WorkloadConfig
 */
const materializeInstanceConfiguration = ({
  deployId,
  instances,
  env,
  namespace,
  engine,
  secrets,
  dryRun = false,
  intend = () => {},
  run = kubectl,
}) => {
  const resolved = instances.map((instance) => [
    instance,
    consumerSecret({
      deployId,
      owner: `${deployId}-${instance}`,
      env,
      namespace,
      consumer: instance,
      engine,
      secrets,
      run,
    }),
  ]);
  if (!dryRun) intend({ objects: resolved.map(([, secret]) => ['secret', secret.name]) });
  return {
    schema: WORKLOAD_CONFIG_SCHEMA,
    namespace,
    shared: { repository: 'engine-private', commit: engine.commit },
    secrets: Object.fromEntries(
      resolved.map(([instance, secret]) => [instance, dryRun ? secret.section : secret.create()]),
    ),
    dryRun,
  };
};

/**
 * The annotations of a production pod that name what it must mount and run: its deployment, configuration digest,
 * Secret name and version, recipient policy and workload source commit. Non-secret, from the descriptor.
 * @param {object} descriptor
 * @returns {Object<string, string>}
 * @memberof WorkloadConfig
 */
const podIdentity = ({ deploymentId, configuration, sources }) => ({
  'underpost.net/deployment-id': deploymentId,
  'underpost.net/config-digest': configuration.digest,
  'underpost.net/secret-name': configuration.secret.name,
  'underpost.net/secret-revision': configuration.secret.revision,
  'underpost.net/secret-recipients': configuration.secret.recipients?.revision ?? '',
  'underpost.net/workload-commit': sources?.workload?.commit ?? '',
});

/**
 * The annotations of an instance pod: its deployment, the Secret name, version, recipient policy and keys of its
 * instance, and the product source commit its image is built from. Non-secret, from the descriptor.
 * @param {object} descriptor - An instance deployment.
 * @param {string} instance - The instance id.
 * @returns {Object<string, string>}
 * @memberof WorkloadConfig
 */
const instancePodIdentity = ({ deploymentId, configuration, sources }, instance) => {
  const secret = configuration.secrets[instance];
  return {
    'underpost.net/deployment-id': deploymentId,
    'underpost.net/component': 'instance',
    'underpost.net/secret-name': secret.name,
    'underpost.net/secret-revision': secret.revision,
    'underpost.net/secret-recipients': secret.recipients?.revision ?? '',
    'underpost.net/secret-keys': secret.keys.join(','),
    'underpost.net/source-commit': sources?.product?.revision ?? '',
  };
};

/**
 * The read-only volume of an instance pod: its own annotations, for the check that runs before its process.
 * @returns {{volume: object, mount: object}}
 * @memberof WorkloadConfig
 */
const instanceVolume = () => ({
  volume: {
    name: 'configuration',
    projected: {
      sources: [
        { downwardAPI: { items: [{ path: IDENTITY_PATHS.pod, fieldRef: { fieldPath: 'metadata.annotations' } }] } },
      ],
    },
  },
  mount: { name: 'configuration', mountPath: CONFIGURATION_MOUNT, readOnly: true },
});

/** The problems of an instance pod: its Secret keys, host-only keys, repository and SOPS credentials. */
const instancePodProblems = ({ expected, env, home }) => {
  const problems = [];
  const keys = expected('secret-keys').split(',').filter(Boolean);
  if (!expected('secret-name') || !expected('secret-revision') || !keys.length)
    problems.push('the pod annotations name no Secret version');
  for (const key of keys) if (env[key] === undefined) problems.push(`${key} is not set: the Secret is not mounted`);
  for (const key of Object.keys(env))
    if (workloadKeyClass(key) === 'dropped') problems.push(`the host-only key ${key} is set`);
  for (const key of FORBIDDEN_POD_ENV) if (env[key]) problems.push(`${key} is set`);
  for (const path of [`${home}/.git-credentials`, `${home}/.netrc`, `${home}/.config/git/credentials`])
    if (fs.existsSync(path)) problems.push(`${path} exists`);
  return problems;
};

/** The annotations of a Downward API file: one `key="value"` per line. */
const downwardAnnotations = (text) =>
  Object.fromEntries(
    `${text}`
      .split('\n')
      .map((line) => /^([^=]+)="((?:[^"\\]|\\.)*)"$/.exec(line))
      .filter(Boolean)
      .map(([, key, value]) => [key, value.replace(/\\(.)/g, '$1')]),
  );

/**
 * What a production pod finds wrong before it starts: a mounted configuration that is not the digest its annotations
 * name or whose files differ from it, a Secret of another version or policy, a host-only key in a mounted environment
 * file, an image built from another workload commit, and any repository or SOPS credential in its environment or home.
 * An instance pod (`underpost.net/component: instance`) instead checks that every key of its Secret version is set and
 * no host-only key is. Names only, never a value.
 * @param {object} [params]
 * @param {string} [params.mount]
 * @param {string} [params.root] - The engine root of the image.
 * @param {string} [params.home]
 * @param {Object<string, string>} [params.env]
 * @returns {string[]} Empty when the pod may start.
 * @memberof WorkloadConfig
 */
const podIdentityProblems = ({
  mount = CONFIGURATION_MOUNT,
  root = IMAGE_ENGINE_ROOT,
  home = '/home/dd',
  env = process.env,
} = {}) => {
  const at = (path) => `${mount}/${path}`;
  const read = (path) => (fs.existsSync(path) ? fs.readFileSync(path, 'utf8') : null);
  const annotations = downwardAnnotations(read(at(IDENTITY_PATHS.pod)) ?? '');
  const expected = (key) => annotations[`underpost.net/${key}`] ?? '';
  if (!expected('deployment-id')) return ['the pod annotations name no deployment'];
  if (expected('component') === 'instance') return instancePodProblems({ expected, env, home });
  const problems = [];
  const manifest = read(at(IDENTITY_PATHS.config));
  if (manifest === null || sha256(manifest) !== expected('config-digest'))
    problems.push('the mounted configuration is not the digest of the deployment');
  else
    for (const [path, hash] of JSON.parse(manifest).files)
      if (sha256(read(at(path)) ?? '') !== hash) problems.push(`${path} differs from the configuration digest`);
  let secret = {};
  try {
    secret = JSON.parse(read(at(IDENTITY_PATHS.secret)) ?? '{}');
  } catch {
    secret = {};
  }
  if (secret.revision !== expected('secret-revision') || secret.recipients !== expected('secret-recipients'))
    problems.push('the mounted Secret is not the version of the deployment');
  const envFiles = fs.existsSync(at('conf'))
    ? fs.readdirSync(at('conf'), { recursive: true }).filter((file) => /(^|\/)\.env\./.test(`${file}`))
    : [];
  for (const file of envFiles)
    for (const key of Object.keys(dotenv.parse(read(at(`conf/${file}`)) ?? '')))
      if (workloadKeyClass(key) === 'dropped') problems.push(`conf/${file} holds the host-only key ${key}`);
  let image = {};
  try {
    image = JSON.parse(read(`${root}/${IMAGE_IDENTITY}`) ?? '{}');
  } catch {
    image = {};
  }
  if (!image.commit || image.commit !== expected('workload-commit'))
    problems.push('the image is not built from the workload commit of the deployment');
  for (const key of FORBIDDEN_POD_ENV) if (env[key]) problems.push(`${key} is set`);
  for (const path of [`${root}/.git`, `${home}/.git-credentials`, `${home}/.netrc`, `${home}/.config/git/credentials`])
    if (fs.existsSync(path)) problems.push(`${path} exists`);
  return problems;
};

export {
  CONFIGURATION_MOUNT,
  IDENTITY_PATHS,
  IMAGE_IDENTITY,
  CONFIG_MAP_MAX_BYTES,
  WORKLOAD_CONFIG_SCHEMA,
  canonicalConfig,
  configMapFactory,
  configMapName,
  configTreeAt,
  configurationCommand,
  configurationVolume,
  createImmutable,
  envSecretFactory,
  instancePodIdentity,
  instanceVolume,
  materializeConfiguration,
  materializeInstanceConfiguration,
  podIdentity,
  podIdentityProblems,
  secretFactory,
  secretName,
};
