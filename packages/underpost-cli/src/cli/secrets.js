/**
 * Secrets module for managing the secrets of the application.
 * @module packages/underpost-cli/src/cli/secrets.js
 * @namespace UnderpostSecret
 */

import { shellArgumentFactory } from '@underpostnet/runtime/process';
import { runCommandSync, shellExec, writeHostFile } from '../server/runtime/process.js';
import { installHostBinary } from '../server/ops/host-tooling.js';
import fs from 'fs-extra';
import os from 'os';
import nodePath from 'node:path';
import dotenv from 'dotenv';
import Underpost from '../index.js';
import { SSH_CRON_JOBS, cronSshSecretNameFactory } from '../server/ops/cron-secrets.js';
import { domainContextFactory, parseDomainList } from './domains.js';
import { assertDeployIds, readDeployRoutes, selectDeployIds } from '../server/network/router.js';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { activeExecutionProfile } from '../server/build/execution.js';
import {
  SCOPE_ENTITLEMENTS,
  entitledEnvText,
  scopeCatalogKeys,
  scopeValuesFactory,
  workloadEnvText,
} from '../server/runtime/config-scope.js';
import { loadConfInstances, ociEnvContentFactory } from '@underpostnet/runtime/config';
import { renderEnv } from '@underpostnet/runtime/state';
import { configItems, secretConfigPatterns } from '../server/runtime/config-guard.js';
import { safeRunGit } from '@underpostnet/runtime/git';
import { loadDeployCatalog } from '@underpostnet/runtime/catalog';
import { load as yamlLoad } from 'js-yaml';
import { assertRoleCapability } from '@underpostnet/runtime/edge';
import { ENVIRONMENTS, environmentOf } from './namespace.js';
import { UNDERPOST_CONFIG_SECRET } from './host.js';
import { generateSecurePassword } from '../server/runtime/conf.js';

const logger = loggerFactory(import.meta);

const SOPS_SECRETS_DIR = './engine-private/secrets';
const SOPS_MANIFEST_EXT = '.enc.yaml';
const SOPS_MANIFEST_PATH_REGEX = `.*${SOPS_MANIFEST_EXT.replace(/\./g, '\\.')}$`;
const SOPS_STAGE_DIR = './engine-private/secrets/.stage';
const SOPS_ARCHIVE_DIR = `${SOPS_SECRETS_DIR}/.archive`;
// The scopes of the store besides the environments: the Secrets of a resource every environment shares,
// and the credentials Underpost distributes outside the cluster.
const SHARED_SCOPE = 'shared';
const EXTERNAL_SCOPE = 'external';
// The sources whose Secrets come from the encrypted store.
const STORED_SOURCES = ['sops', 'shared'];
const SOPS_ENCRYPTED_REGEX = '^(data|stringData)$';
const SOPS_VERSION = 'v3.10.2';
const AGE_VERSION = 'v1.2.1';

// GitHub Actions secrets this domain distributes to a deploy's repositories. `GIT_AUTH_TOKEN` has an
// optional mirror in the external scope of the store: GitHub holds the credential, and no cluster object
// reads the mirror.
const GIT_AUTH_TOKEN_KEY = 'GIT_AUTH_TOKEN';
const GIT_AUTH_TOKEN_SECRET = 'git-auth-token';
const GIT_AUTH_TOKEN_MIRROR = `${SOPS_SECRETS_DIR}/${EXTERNAL_SCOPE}/github/${GIT_AUTH_TOKEN_SECRET}${SOPS_MANIFEST_EXT}`;
const ACTIONS_SECRET_STAGE_DIR = '/dev/shm/underpost-actions-secret';
// Where the writes go: the account type, its owner, and the credential `gh` runs under.
const GITHUB_TARGET_ENV = Object.freeze({
  type: 'GITHUB_TARGET_TYPE',
  user: 'GITHUB_USERNAME',
  org: 'GITHUB_ORG_NAME',
  token: 'GITHUB_SECRET_TOKEN',
});
const GITHUB_TARGET_TYPES = ['user', 'org'];
const GITHUB_SECRET_LEVELS = ['repo', 'org'];

// The template lineage is not a deploy, so it carries no conf id and resolves to its own
// repositories, with the one of the npm packages, rather than through the `engine-<conf-id>` naming.
const TEMPLATE_ALIAS = 'template';
const TEMPLATE_REPOS = ['pwa-microservices-template', 'pwa-microservices-template-ghpkg', 'underpost', 'engine'];
// Plaintext staging lives on tmpfs and is created at its final mode rather than created and then
// chmod'ed: between the `mkdir`/`open` and the `chmod` the entry exists at the process umask
// (0755 / 0644), and that window is enough for any local user to read a credential. The mode
// argument is only masked by umask, never widened, so it is safe under any umask.
const STAGE_DIR_MODE = 0o700;
const STAGE_FILE_MODE = 0o600;

const stageDirSync = (path) => {
  fs.mkdirSync(path, { recursive: true, mode: STAGE_DIR_MODE });
  // A directory left behind by an interrupted run keeps whatever mode it had, so tighten it —
  // guarded, because `mkdirSync` is a no-op for a path that already exists and the guard is what
  // keeps this from throwing where the filesystem is not the real one.
  if (fs.existsSync(path)) fs.chmodSync(path, STAGE_DIR_MODE);
  return path;
};

const writeStageFileSync = (path, value) => {
  fs.writeFileSync(path, value, { mode: STAGE_FILE_MODE });
  return path;
};

/** `<resource>/<id>`: the reference of a catalog Secret. */
const referenceOf = ({ resource, id }) => `${resource}/${id}`;

/** The path of a manifest relative to the store, without its extension: `<scope>/<owner>/<id>`. */
const labelOf = (path) => nodePath.relative(SOPS_SECRETS_DIR, path).slice(0, -SOPS_MANIFEST_EXT.length);

/** The directories of a path that are not dot-prefixed, sorted. */
const directories = (path) =>
  fs.existsSync(path)
    ? fs
        .readdirSync(path)
        .filter((entry) => !entry.startsWith('.') && fs.statSync(`${path}/${entry}`).isDirectory())
        .sort()
    : [];

/** The encrypted manifests directly inside a directory, sorted. */
const manifestFiles = (path) =>
  fs.existsSync(path)
    ? fs
        .readdirSync(path)
        .filter((entry) => entry.endsWith(SOPS_MANIFEST_EXT))
        .sort()
    : [];

/**
 * A plaintext Secret manifest: no namespace, the placement supplies it at apply time. A one-line value is a
 * single-quoted YAML scalar with doubled internal quotes; a multi-line value is base64 under `data`, which YAML
 * never folds.
 */
const secretManifest = (name, data, type = 'Opaque') => {
  const entries = Object.entries(data).map(([key, value]) => [key, `${value}`]);
  const multiline = entries.filter(([, value]) => value.includes('\n'));
  const inline = entries.filter(([, value]) => !value.includes('\n'));
  return [
    'apiVersion: v1',
    'kind: Secret',
    'metadata:',
    `  name: ${name}`,
    '  labels:',
    '    app.kubernetes.io/managed-by: underpost',
    `type: ${type}`,
    ...(multiline.length
      ? ['data:', ...multiline.map(([key, value]) => `  ${key}: ${Buffer.from(value, 'utf8').toString('base64')}`)]
      : []),
    ...(inline.length
      ? ['stringData:', ...inline.map(([key, value]) => `  ${key}: '${value.replace(/'/g, "''")}'`)]
      : []),
    '',
  ].join('\n');
};

/** The pod spec of an object that runs pods: a Pod itself, a CronJob template, a ControllerRevision, or a template. */
const podSpecOf = (item) =>
  item.kind === 'Pod'
    ? item.spec
    : item.kind === 'CronJob'
      ? item.spec?.jobTemplate?.spec?.template?.spec
      : item.kind === 'ControllerRevision'
        ? item.data?.spec?.template?.spec
        : item.spec?.template?.spec;

/** The kinds the consumer inventory reads: every native object that embeds a pod spec, and the live pods. */
const POD_SPEC_KINDS = Object.freeze([
  'deployments',
  'statefulsets',
  'daemonsets',
  'replicasets',
  'replicationcontrollers',
  'jobs',
  'cronjobs',
  'pods',
  'controllerrevisions',
]);

/**
 * The objects that read a Secret, by name: through `envFrom`, an `env` reference or a volume (projected included),
 * in any container, init container or ephemeral container. Controller revisions count: a rollback restores them.
 * Names and paths only.
 * @param {object[]} items - Objects of {@link POD_SPEC_KINDS} as the Kubernetes API returns them.
 * @param {string} [name] - The Secret.
 * @returns {Array<{kind: string, namespace: string, name: string, via: string[]}>}
 */
const secretConsumers = (items, name = UNDERPOST_CONFIG_SECRET) =>
  items.flatMap((item) => {
    const pod = podSpecOf(item);
    const containers = [
      ...(pod?.initContainers ?? []),
      ...(pod?.containers ?? []),
      ...(pod?.ephemeralContainers ?? []),
    ];
    const via = [
      ...containers.flatMap((container) => [
        ...(container.envFrom ?? [])
          .filter(({ secretRef }) => secretRef?.name === name)
          .map(() => `${container.name}:envFrom`),
        ...(container.env ?? [])
          .filter(({ valueFrom }) => valueFrom?.secretKeyRef?.name === name)
          .map(({ name: variable }) => `${container.name}:env:${variable}`),
      ]),
      ...(pod?.volumes ?? [])
        .filter(
          ({ secret, projected }) =>
            secret?.secretName === name ||
            (projected?.sources ?? []).some(({ secret: source }) => source?.name === name),
        )
        .map(({ name: volume }) => `volume:${volume}`),
    ];
    return via.length
      ? [{ kind: item.kind, namespace: item.metadata?.namespace ?? '', name: item.metadata?.name ?? '', via }]
      : [];
  });

/**
 * The subjects that may read Secrets through the API, cluster-wide and per namespace: each binding whose role grants
 * `get`, `list` or `watch` on `secrets`. Subjects, bindings and verbs only.
 * @param {{roles: object[], bindings: object[]}} params - Roles and ClusterRoles; RoleBindings and ClusterRoleBindings.
 * @returns {Array<{subject: string, binding: string, scope: string, verbs: string[]}>}
 */
const secretReaders = ({ roles, bindings }) => {
  const reading = (role) =>
    [
      ...new Set(
        (role?.rules ?? [])
          .filter(
            ({ resources = [], apiGroups = [''] }) =>
              (resources.includes('secrets') || resources.includes('*')) &&
              (apiGroups.includes('') || apiGroups.includes('*')),
          )
          .flatMap(({ verbs = [] }) => (verbs.includes('*') ? ['get', 'list', 'watch'] : verbs))
          .filter((verb) => ['get', 'list', 'watch'].includes(verb)),
      ),
    ].sort();
  const roleOf = (namespace, { kind, name }) =>
    roles.find(
      (role) =>
        role.metadata?.name === name &&
        role.kind === kind &&
        (kind === 'ClusterRole' || role.metadata?.namespace === namespace),
    );
  return bindings.flatMap((binding) => {
    const namespace = binding.metadata?.namespace ?? '';
    const verbs = reading(roleOf(namespace, binding.roleRef ?? {}));
    if (!verbs.length) return [];
    return (binding.subjects ?? []).map((subject) => ({
      subject: `${subject.kind}/${subject.namespace ? `${subject.namespace}/` : ''}${subject.name}`,
      binding: `${binding.kind}/${namespace ? `${namespace}/` : ''}${binding.metadata?.name ?? ''}`,
      scope: binding.kind === 'ClusterRoleBinding' ? 'cluster' : namespace,
      verbs,
    }));
  });
};

/** Refuses a change to the Secrets of the production cluster on a node whose role does not administer them. */
const assertSecretAdministration = (environment, operation) => {
  const role = Underpost.wireguard.localRole();
  if (role && environment === 'production')
    assertRoleCapability({ role, capability: 'cluster-secret-administration', operation });
};

// Origin credentials for the workload secret system, the first link in
// `origin secret -> SOPS/Age -> Kubernetes Secret -> workload`. They live in the deploy
// secret area alongside the other deploy-scoped material (SSH keys, node and route lists).
const DEPLOY_SECRET_DIR = './engine-private/deploy';
const LEGACY_SEED_DIR = './engine-private';
// A data key maps either to a whole file, or to `{ file, json }` when the credential is one
// field of a structured origin — the IPFS peer private key lives inside the identity document
// next to the peer id, which is public and belongs in a ConfigMap rather than a Secret.
const ORIGIN_SEED_FILES = {
  'mariadb-secret': { username: 'mariadb-username', password: 'mariadb-password' },
  'mysql-secret': { username: 'mysql-username', password: 'mysql-password' },
  'postgres-secret': { password: 'postgresql-password' },
  'mongodb-secret': { username: 'mongodb-username', password: 'mongodb-password' },
  // Shared replica-set auth keyfile, mounted as a volume rather than injected as env.
  'mongodb-keyfile': { 'mongodb-keyfile': 'mongodb-keyfile' },
  'ipfs-cluster-secret': {
    'cluster-secret': 'ipfs-cluster-secret',
    'bootstrap-peer-priv-key': { file: 'ipfs-cluster-identity.json', json: 'private_key' },
  },
};

/** Normalizes a registry entry to `{ file, json }`. */
const seedDescriptor = (entry) => (typeof entry === 'string' ? { file: entry, json: '' } : { json: '', ...entry });

/**
 * Resolves an origin seed file, preferring the deploy secret area and falling back to the
 * pre-move location.
 *
 * The fallback is what keeps `setup` idempotent on a host onboarded before the move: without
 * it the existing credential would look absent and a second one would be generated, encrypted
 * and applied over the password the running data tier is already using.
 * @param {string} fileName - Seed file basename.
 * @returns {string} Path to read the origin credential from.
 * @memberof UnderpostSecret
 */
const originSeedPath = (fileName) => {
  const current = `${DEPLOY_SECRET_DIR}/${fileName}`;
  if (fs.existsSync(current)) return current;
  const legacy = `${LEGACY_SEED_DIR}/${fileName}`;
  return fs.existsSync(legacy) ? legacy : current;
};
const SECRET_ENV_KEYS = {
  'grafana-admin': {
    'admin-user': 'GF_SECURITY_ADMIN_USER',
    'admin-password': 'GF_SECURITY_ADMIN_PASSWORD',
  },
  // The login key of the binding of each CronJob that sends executor requests: the host configuration of root holds
  // it, no repository does.
  ...Object.fromEntries(
    SSH_CRON_JOBS.map((job) => [
      cronSshSecretNameFactory(job),
      { id_rsa: `UNDERPOST_CRON_${job.toUpperCase()}_SSH_KEY` },
    ]),
  ),
};

/**
 * Secrets whose key set is a configuration scope rather than a fixed list.
 *
 * The cron workloads receive their whole runtime environment this way, so the Secret has to say
 * *which* environment rather than enumerate it: a hand-written list drifts from the jobs that read
 * it, and every key it gains is a key nobody reviewed. {@link scopeValuesFactory} answers it from
 * {@link ConfigScope.CONFIG_OWNERSHIP}, which is where widening a workload's access is a visible
 * edit. Everything outside the scope — the provisioning credentials, the registry identities, the
 * deployments' own databases — is not in the projection and cannot be.
 * @memberof UnderpostSecret
 */
const SECRET_ENV_SCOPES = Object.freeze({ 'underpost-cron-env': 'cron' });

// Shell/runtime-critical and Kubernetes-injected env keys that must never be persisted as
// application secrets nor injected into a pod via `envFrom`. An injected PATH (or HOME, etc.)
// overrides the container image's own and breaks coreutils/sudo resolution inside the pod
// ("rm: command not found"). Single source of truth for both container-env capture and the
// `underpost-config` secret built from an env file.
const RESERVED_ENV_KEYS = new Set([
  'HOME',
  'HOSTNAME',
  'PATH',
  'TERM',
  'SHLVL',
  'PWD',
  '_',
  'LANG',
  'LANGUAGE',
  'LC_ALL',
  'container',
  'SHELL',
  'USER',
  'LOGNAME',
  'MAIL',
  'OLDPWD',
  'LESSOPEN',
  'LESSCLOSE',
  'LS_COLORS',
  'DISPLAY',
  'COLORTERM',
  'EDITOR',
  'VISUAL',
  'TERM_PROGRAM',
  'TERM_PROGRAM_VERSION',
  'SSH_AUTH_SOCK',
  'SSH_CLIENT',
  'SSH_CONNECTION',
  'SSH_TTY',
  'XDG_SESSION_ID',
  'XDG_RUNTIME_DIR',
  'XDG_DATA_DIRS',
  'XDG_CONFIG_DIRS',
  'DBUS_SESSION_BUS_ADDRESS',
  'GPG_AGENT_INFO',
  'WINDOWID',
  'DESKTOP_SESSION',
  'SESSION_MANAGER',
  'XAUTHORITY',
  'WAYLAND_DISPLAY',
  'which_declare',
]);
const RESERVED_ENV_KEY_PREFIXES = ['KUBERNETES_', 'npm_', 'NODE_'];
// `NODE_` covers the image's own NODE_VERSION/NODE_OPTIONS, but NODE_ENV is the deployment
// environment itself: the value `underpost-config` exists to carry onto the node, and the one
// `loadConf` reads to pick conf.*.json and .env.<env>. Stripping it made every deploy fall back
// to `development` regardless of the requested environment.
const PRESERVED_ENV_KEYS = new Set(['NODE_ENV']);
const isReservedEnvKey = (key) =>
  !PRESERVED_ENV_KEYS.has(key) &&
  (RESERVED_ENV_KEYS.has(key) || RESERVED_ENV_KEY_PREFIXES.some((prefix) => key.startsWith(prefix)));

// The Secrets `setup` onboards when no list is passed: the self-hosted data tier.
const SOPS_SETUP_DEFAULT_SECRETS = [
  'postgresql/credentials',
  'mariadb/credentials',
  'mongodb/credentials',
  'mongodb/keyfile',
];

/**
 * Produces a value for a Secret data key that has no origin seed file and no `--args` override.
 * Key-aware because the data tier does not want one shape of secret: a replica-set keyfile is a
 * long base64 blob, a username is an identifier, and everything else is a password.
 * @param {string} key - Secret data key (e.g. 'password', 'username', 'mongodb-keyfile').
 * @returns {string} Generated value.
 * @memberof UnderpostSecret
 */
const generateSeedValue = (key) => {
  if (key === 'username' || key === 'admin-user') return 'admin';
  // MongoDB keyfile: 6-1024 base64 characters shared by every replica-set member, on one line so it
  // round-trips identically through YAML.
  if (key === 'mongodb-keyfile')
    return shellExec(`openssl rand -base64 756`, { stdout: true, silent: true, disableLog: true }).replace(
      /\r?\n/g,
      '',
    );
  return generateSecurePassword(24);
};

/**
 * Whether a value carries the shape of a GitHub personal access, OAuth, app or refresh token.
 * Advisory only: GitHub has changed token formats before, so an unrecognized shape warns rather
 * than blocks a rotation the operator has already decided on.
 * @param {string} token - Candidate token.
 * @returns {boolean} True when the value matches a known GitHub token prefix and length.
 * @memberof UnderpostSecret
 */
/**
 * Whether fd 0 carries piped or redirected data, as opposed to a terminal or `/dev/null`.
 * @returns {boolean} True when stdin can be read to EOF without blocking on a user.
 * @memberof UnderpostSecret
 */
const stdinIsRedirected = () => {
  try {
    const stat = fs.fstatSync(0);
    return stat.isFIFO() || stat.isFile();
  } catch {
    return false;
  }
};

const looksLikeGitHubToken = (token) => /^(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})$/.test(token);

// Per-key rules on top of the generic write. A token is checked for shape; any other value is
// opaque and taken as given.
const ACTIONS_SECRET_POLICIES = Object.freeze({
  [GIT_AUTH_TOKEN_KEY]: {
    validate(value) {
      if (/\s/.test(value))
        throw new Error(`[secret] the replacement ${GIT_AUTH_TOKEN_KEY} contains whitespace; it is not a token`);
      if (!looksLikeGitHubToken(value))
        logger.warn(
          `The replacement ${GIT_AUTH_TOKEN_KEY} does not match a known GitHub token shape ` +
            `(ghp_…, gho_…, github_pat_…). Continuing — GitHub token formats have changed before.`,
        );
    },
  },
});

/**
 * @class UnderpostSecret
 * @description Manages the secrets of the application.
 * @memberof UnderpostSecret
 */
class UnderpostSecret {
  static API = {
    // ── canonical domain actions ──────────────────────────────────────────────────────────
    // The seven verbs every domain implements, taking the same normalized context. Everything
    // below them in this file is implementation the CLI no longer reaches directly: tooling
    // install and key generation are automated inside `setup`, and the per-secret operations
    // are addressed through `--args` rather than through flags of their own.

    /**
     * Onboards the encrypted store of an environment: installs the SOPS and Age binaries, generates the
     * key and creation rules, encrypts the Secrets of `--args names=<resource>/<id>|...` from their origin
     * seeds, declares their resources `sops` (`shared` with `--args shared`) in conf.cluster.json, then
     * validates and applies them. `--args store=legacy` instead moves the namespace-keyed store into the
     * environment ({@link UnderpostSecret.migrateLegacyStore}); `--args workload=<deploy-id>` seals the environment
     * of a workload ({@link UnderpostSecret.sealWorkload}).
     *
     * Every step is idempotent, and it never regenerates a credential that already exists.
     * @param {object} context - Normalized domain context.
     * @returns {*} The onboarding report.
     * @memberof UnderpostSecret
     */
    setup(context = {}) {
      context = domainContextFactory(context);
      if (context.args.store === 'legacy')
        return Underpost.secret.migrateLegacyStore({ environment: context.env, dryRun: context.dryRun });
      if (context.args.workload)
        return Underpost.secret.sealWorkload({
          deployId: `${context.args.workload}`,
          env: context.env,
          dryRun: context.dryRun,
          force: context.force,
        });
      return Underpost.secret.setupStore(`${context.args.names ?? ''}`, {
        environment: context.env,
        shared: context.args.shared === true || `${context.args.shared}` === 'true',
        dryRun: context.dryRun,
        force: context.force,
        args: Object.entries(context.args)
          .filter(([key]) => !['names', 'shared'].includes(key))
          .map(([key, value]) => `${key}=${value}`),
      });
    },

    /**
     * Runs one local command with the decrypted values of the Secrets of `--args names=<resource>/<id>|...`
     * in its environment, as `<NAME>_<KEY>`: `--args "names=mongodb/credentials,run=npm run dev"`. The
     * values reach that process only; no store, file or log holds them.
     * @param {object} context - Normalized domain context.
     * @returns {{loaded: Array<string>, keys: number, command: string}} What was loaded, and for which command.
     * @memberof UnderpostSecret
     */
    load(context = {}) {
      context = domainContextFactory(context);
      const secrets = parseDomainList(context.args.names).map((reference) => Underpost.secret.reference(reference));
      const command = `${context.args.run ?? ''}`.trim();
      if (!secrets.length || !command)
        throw new Error('[secret] load requires --args "names=<resource>/<id>,run=<command>"');
      const values = {};
      for (const secret of secrets)
        for (const [key, value] of Object.entries(Underpost.secret.readData(secret, context.env)))
          values[`${secret.name}_${key}`.replace(/-/g, '_').toUpperCase()] = value;
      const report = { loaded: secrets.map(referenceOf), keys: Object.keys(values).length, command };
      if (context.dryRun) {
        logger.info('[dry-run] secret load would run the command with the values', report);
        return report;
      }
      shellExec(command, { env: { ...process.env, ...values } });
      return report;
    },

    /**
     * Encrypts a plaintext Secret manifest into the store of an environment and shreds the source:
     * `--args path=<plaintext.yaml>,name=<resource>/<id>`. The manifest names no namespace.
     * @param {object} context - Normalized domain context.
     * @returns {string} The path of the encrypted manifest.
     * @memberof UnderpostSecret
     */
    publish(context = {}) {
      context = domainContextFactory(context);
      const path = `${context.args.path ?? ''}`.trim();
      if (!path || !context.args.name)
        throw new Error('[secret] publish requires --args path=<plaintext-manifest>,name=<resource>/<id>');
      const secret = Underpost.secret.reference(context.args.name);
      return Underpost.secret.encrypt(path, Underpost.secret.manifestPath(secret, context.env), {
        name: secret.name,
        force: context.force,
      });
    },

    /**
     * Applies the stored Secrets of an environment, each into the namespace where the environment places its
     * resource. Plaintext exists only in an anonymous pipe. `--args names=<resource>/<id>|...` narrows the set.
     * @param {object} context - Normalized domain context.
     * @returns {number} The count of applied Secrets.
     * @memberof UnderpostSecret
     */
    apply(context = {}) {
      context = domainContextFactory(context);
      const names = parseDomainList(context.args.names);
      return Underpost.secret.applyStore({
        environment: context.env,
        secrets: names.length ? names.map((reference) => Underpost.secret.reference(reference)) : undefined,
        dryRun: context.dryRun,
      });
    },

    /**
     * Read-only report of the store of an environment: tooling, key, creation rules, and for each Secret of
     * the catalog its source, namespace, manifest, recipients, decryptability and live state.
     * `--args keys=mongo` narrows by substring.
     * @param {object} context - Normalized domain context.
     * @returns {Object[]} The rows of the Secrets.
     * @memberof UnderpostSecret
     */
    status(context = {}) {
      context = domainContextFactory(context);
      if (context.args.audit === 'cluster') {
        const report = Underpost.secret.clusterAudit({
          namespace: Underpost.namespace.of('workloads', { environment: context.env }),
        });
        console.log(JSON.stringify(report, null, 2));
        return report;
      }
      return Underpost.secret.statusReport(`${context.args.keys ?? ''}`, { environment: context.env });
    },

    /**
     * Replaces the current projection: either the Age identity the store is sealed to, or the value of a
     * GitHub Actions credential.
     *
     * `--args secret=<NAME|NAME>` writes GitHub Actions secrets on every repository of a deploy, with
     * `GIT_AUTH_TOKEN` mirrored into the external scope of the store. Without it the recipient rotation
     * re-keys every stored manifest onto a new Age recipient: values are unchanged, so no workload restarts.
     * @param {object} context - Normalized domain context. Requires either `--args secret=<NAME|NAME>`
     *   (with `value=`, `source=host`, `deploy-id=`, `all=true`, `target=`, `owner=`, `level=`, `repos=`, `store=true`)
     *   or `--args recipient=age1...` (with `prune=true` to revoke previous recipients and `keep=` to retain
     *   named ones).
     * @returns {*} The rotation result.
     * @memberof UnderpostSecret
     */
    rotate(context = {}) {
      context = domainContextFactory(context);
      const keys = `${context.args.secret ?? ''}`.trim();
      if (keys)
        return Underpost.secret.rotateActionsSecrets({
          keys,
          env: context.env,
          dryRun: context.dryRun,
          value: context.args.value,
          source: context.args.source,
          deployId: context.args['deploy-id'] ?? context.args.deployId,
          all: context.args.all === true || context.args.all === 'true',
          target: context.args.target,
          owner: context.args.owner,
          level: context.args.level,
          repos: context.args.repos,
          store: context.args.store,
        });
      const recipient = `${context.args.recipient ?? ''}`.trim();
      if (!recipient)
        throw new Error(
          '[secret] rotate requires a target: --args recipient=<age-public-key> re-keys the store onto a new ' +
            'Age identity, and --args secret=<NAME|NAME> writes GitHub Actions secrets.',
        );
      return Underpost.secret.rotateRecipient(recipient, {
        dryRun: context.dryRun,
        force: context.force,
        pruneRecipients: context.args.prune === true || context.args.prune === 'true',
        keepRecipients: `${context.args.keep ?? ''}`,
      });
    },

    /**
     * Withdraws local plaintext traces of workload secrets. The Age private key is kept: the node needs it
     * to apply the store again. `--args names=<resource>/<id>|...` with `--force` also deletes those Secrets
     * from the cluster and archives their manifests; `--args delete=true` deletes the manifests instead.
     * @param {object} context - Normalized domain context.
     * @returns {{staged: number, purged: Array<string>, disposition: string}} What was withdrawn.
     * @memberof UnderpostSecret
     */
    clean(context = {}) {
      context = domainContextFactory(context);
      const purge = parseDomainList(context.args.names).map((reference) => Underpost.secret.reference(reference));
      if (purge.length > 0 && !context.force)
        throw new Error('[secret] clean --args names=<resource>/<id> removes cluster state; re-run with --force');
      const deleteManifest = context.args.delete === true || `${context.args.delete}` === 'true';
      const disposition = deleteManifest ? 'delete' : 'archive';
      const staged = fs.existsSync(SOPS_STAGE_DIR) ? fs.readdirSync(SOPS_STAGE_DIR).length : 0;
      const purged = purge.map(referenceOf);
      if (context.dryRun) {
        logger.info('[dry-run] secret clean would withdraw', { staged, purge: purged, disposition });
        return { staged, purged, disposition };
      }
      if (fs.existsSync(SOPS_STAGE_DIR)) fs.removeSync(SOPS_STAGE_DIR);
      for (const secret of purge) Underpost.secret.purge(secret, { environment: context.env, force: deleteManifest });
      logger.info('Workload secret traces withdrawn', { staged, purged, disposition });
      return { staged, purged, disposition };
    },

    /**
     * @method setupStore
     * @description Encrypts Secrets of the catalog into the store of an environment and declares their
     * resources as their source. A manifest lives at `engine-private/secrets/<scope>/<resource>/<id>.enc.yaml`,
     * where the scope is the environment or `shared`, names no namespace, and is safe to commit. The Age
     * private key stays at `~/.config/sops/age/keys.txt` (or `$SOPS_AGE_KEY_FILE`) and never leaves the host.
     *
     * Each data key comes from its origin seed file, else the host environment, else `--args key=value`,
     * else a generated value, so a run on a live cluster keeps the credentials it runs on. A resource is
     * declared only with all its Secrets stored, so its source never names a manifest the store lacks.
     * @param {string} names - References `<resource>/<id>`, separated by `|`; the data tier by default.
     * @param {object} [options]
     * @param {string} [options.environment='production']
     * @param {boolean} [options.shared] - Store them in the shared scope, and declare their resources `shared`.
     * @param {string[]} [options.args] - `key=value` values of data keys.
     * @param {boolean} [options.dryRun] - Encrypt and validate; change neither the configuration nor the cluster.
     * @param {boolean} [options.force] - Replace stored manifests.
     * @returns {{secrets:string[], declared:Object<string,string>}}
     * @memberof UnderpostSecret
     */
    setupStore(
      names = '',
      { environment = 'production', shared = false, args = [], dryRun = false, force = false } = {},
    ) {
      const secrets = (names ? parseDomainList(names) : SOPS_SETUP_DEFAULT_SECRETS).map((reference) =>
        Underpost.secret.reference(reference),
      );
      const scope = shared ? SHARED_SCOPE : environment;
      const pathOf = ({ resource, id }) => `${SOPS_SECRETS_DIR}/${scope}/${resource}/${id}${SOPS_MANIFEST_EXT}`;
      const resources = [...new Set(secrets.map(({ resource }) => resource))];
      const missing = Underpost.namespace
        .secrets()
        .filter(
          (secret) =>
            resources.includes(secret.resource) &&
            !secrets.some((own) => referenceOf(own) === referenceOf(secret)) &&
            !fs.existsSync(pathOf(secret)),
        );
      if (missing.length)
        throw new Error(
          `[secret] name ${missing.map(referenceOf).join(', ')} too: a resource takes all its Secrets from one source`,
        );
      const overrides = Object.fromEntries(
        args
          .map((pair) => [pair.slice(0, pair.indexOf('=')).trim(), pair.slice(pair.indexOf('=') + 1).trim()])
          .filter(([key]) => key),
      );
      logger.info('[secret setup]', { secrets: secrets.map(referenceOf), environment, scope, dryRun, force });

      Underpost.secret.installTooling();
      Underpost.secret.init();
      // The key path for non-interactive runs (systemd units, CronJobs, sudo): `sudo` resets HOME, so a guess
      // would surface later as an opaque decrypt failure.
      writeHostFile({
        target: '/etc/profile.d/underpost-sops.sh',
        content: `export SOPS_AGE_KEY_FILE="\${SOPS_AGE_KEY_FILE:-${Underpost.secret.keyFile()}}"\n`,
        mode: '0644',
      });

      const held = Underpost.secret.localRecipients();
      for (const secret of secrets) {
        const path = pathOf(secret);
        const stored = fs.existsSync(path);
        if (stored && !force) {
          if (Underpost.secret.decryptable(path, held))
            logger.info(`${labelOf(path)} is stored; kept (--force replaces it)`);
          else
            logger.warn(
              `${labelOf(path)} is sealed to an Age recipient this host does not hold; kept. Adopt the store's key, ` +
                're-key it from a host that holds one, or replace it from the origin seed files with --force.',
            );
          continue;
        }
        const sources = Underpost.secret.seedSources(secret.name);
        const envKeys = Underpost.secret.seedEnvKeys(secret.name);
        const envValues = Underpost.secret.seedEnvValues(secret.name, { env: environment });
        const mapped = [...new Set([...Object.keys(sources), ...Object.keys(envKeys)])];
        const data = {};
        for (const key of mapped.length ? mapped : ['password']) {
          if (sources[key] && fs.existsSync(sources[key])) data[key] = fs.readFileSync(sources[key], 'utf8').trim();
          else if (envValues[key] !== undefined) data[key] = envValues[key];
          else if (overrides[key] !== undefined) data[key] = overrides[key];
          else {
            data[key] = generateSeedValue(key);
            // A generated value replacing a stored one is a credential the running datastore does not know.
            if (stored)
              logger.warn(
                `${referenceOf(secret)}.${key} generated while replacing its manifest: the running datastore keeps ` +
                  `its old credential until this value reaches it; pass --args "${key}=<value>" to keep it.`,
              );
          }
        }
        Underpost.secret.seal({ path, name: secret.name, data, force: stored });
      }

      const selected = secrets.map((secret) => ({ ...secret, path: pathOf(secret) }));
      for (const { path, name } of selected) Underpost.secret.assertManifest(path, { name });
      Underpost.secret.list();
      const declared = Object.fromEntries(resources.map((resource) => [resource, shared ? 'shared' : 'sops']));
      if (dryRun) {
        Underpost.secret.applyStore({ environment, secrets: selected, dryRun: true });
        logger.info('--dry-run: encrypted and validated; the configuration and the cluster are unchanged', declared);
        return { secrets: secrets.map(referenceOf), declared: {} };
      }
      const backup = Underpost.namespace.declareSecretSources({ environment, sources: declared });
      logger.info('Declared secret sources', { environment, declared, backup });
      Underpost.secret.applyStore({ environment, secrets: selected });
      return { secrets: secrets.map(referenceOf), declared };
    },
    /**
     * @method statusReport
     * @description Reports the store of an environment: host tooling, the Age key and its recipients, the
     * creation rules, a namespace-keyed store that waits for `secret setup --args store=legacy`, then each
     * Secret of the catalog with its source, the namespace of its resource, its manifest, whether the local
     * key opens it and whether the cluster matches it, and the external manifests. Read-only: a drift check
     * decrypts only into `kubectl diff`, whose output is discarded.
     * @param {string} [filter] - Comma-separated substrings of references or names; empty reports every Secret.
     * @param {{environment?:string}} [options]
     * @returns {Object[]} One row per Secret.
     * @memberof UnderpostSecret
     */
    statusReport(filter = '', { environment = 'production' } = {}) {
      const sops = Underpost.secret;
      const terms = `${filter || ''}`
        .split(',')
        .map((term) => term.trim().toLowerCase())
        .filter(Boolean);
      const matches = (secret) =>
        !terms.length ||
        terms.some((term) => referenceOf(secret).includes(term) || secret.name.toLowerCase().includes(term));
      const mark = (ok) => (ok ? 'yes' : 'no');

      const version = (bin, flag) =>
        sops.hasBinary(bin)
          ? shellExec(`${bin} ${flag} 2>/dev/null | head -1`, { stdout: true, silent: true, disableLog: true }).trim()
          : '(not installed)';
      logger.info(
        '[secret status] Tooling\n' +
          `  sops        ${version('sops', '--version')}\n` +
          `  age         ${version('age', '--version')}\n` +
          `  age-keygen  ${sops.hasBinary('age-keygen') ? 'installed' : '(not installed)'}`,
      );

      // A key file may hold several identities: that is how a host joins a store it did not create.
      const keyFile = sops.keyFile();
      const keyExists = fs.existsSync(keyFile);
      const held = sops.localRecipients();
      const keyMode = keyExists ? (fs.statSync(keyFile).mode & 0o777).toString(8) : '';
      logger.info(
        '[secret status] Age key\n' +
          `  path        ${keyFile}\n` +
          `  present     ${mark(keyExists)}${keyExists ? `  (mode ${keyMode}${keyMode === '600' || keyMode === '400' ? '' : ' — INSECURE, run chmod 600'})` : ''}\n` +
          `  recipients  ${held.join(', ') || (keyExists ? '(none — unreadable key file)' : '(none)')}` +
          (keyExists ? '' : `\n  searched    ${sops.keyFileCandidates().join(', ')}`),
      );

      const confPath = `${SOPS_SECRETS_DIR}/.sops.yaml`;
      const ruleRecipients = sops.creationRecipients();
      logger.info(
        '[secret status] Creation rules\n' +
          `  config      ${confPath} ${fs.existsSync(confPath) ? '' : '(missing — run: underpost secret setup)'}\n` +
          `  recipients  ${ruleRecipients.length > 0 ? ruleRecipients.join(', ') : '(none)'}\n` +
          `  local key listed  ${mark(held.some((recipient) => ruleRecipients.includes(recipient)))}`,
      );

      const legacy = sops.legacyManifests();
      if (legacy.length)
        logger.warn(
          `[secret status] Namespace-keyed store: ${legacy.map(({ path }) => labelOf(path)).join(', ')}. ` +
            `Move it with node bin secret setup --env ${environment} --args store=legacy`,
        );

      const rows = Underpost.namespace
        .secrets()
        .filter(matches)
        .map((secret) => {
          const source = Underpost.namespace.secretSource({ resource: secret.resource, environment });
          const namespace = Underpost.namespace.of(secret.resource, { environment });
          const path = STORED_SOURCES.includes(source) ? sops.manifestPath(secret, environment) : '';
          const stored = Boolean(path) && fs.existsSync(path);
          const decryptable = stored && sops.decryptable(path, held);
          const live = Boolean(sops.liveData(secret.name, namespace));
          let sync = 'n/a';
          if (path && !stored) sync = 'MISSING MANIFEST';
          else if (stored && !decryptable) sync = 'no local key';
          else if (!live) sync = 'not applied';
          else if (stored) {
            // Drift is decided by the exit code; stdout would hold the decrypted values, so it is discarded.
            const result = shellExec(
              `bash -c 'set -o pipefail; SOPS_AGE_KEY_FILE="${keyFile}" sops --decrypt "${path}" ` +
                `| kubectl diff -f - -n "${namespace}" >/dev/null 2>&1'`,
              { silentOnError: true, disableLog: true, stdout: false },
            );
            sync = result.code === 0 ? 'in-sync' : result.code === 1 ? 'DRIFT' : 'error';
          }
          return {
            secret: referenceOf(secret),
            name: secret.name,
            source,
            namespace,
            manifest: stored ? labelOf(path) : '',
            decryptable,
            live,
            sync,
          };
        });
      logger.info(
        `[secret status] Secrets of ${environment}\n` +
          (rows.length
            ? rows
                .map(
                  (row) =>
                    `  ${row.secret.padEnd(26)} ${row.source.padEnd(9)} ${`${row.namespace}/${row.name}`.padEnd(40)} ` +
                    `manifest=${(row.manifest || '-').padEnd(34)} decryptable=${mark(row.decryptable).padEnd(4)} ${row.sync}`,
                )
                .join('\n')
            : `  no Secret matches ${terms.join(', ')}; known: ${Underpost.namespace.secrets().map(referenceOf).join(', ')}`),
      );
      const external = sops.manifests([EXTERNAL_SCOPE]);
      if (external.length)
        logger.info(
          '[secret status] External manifests (never applied to the cluster)\n' +
            external
              .map(({ path }) => `  ${labelOf(path).padEnd(34)} decryptable=${mark(sops.decryptable(path, held))}`)
              .join('\n'),
        );
      return rows;
    },
    /**
     * @method keyFileCandidates
     * @description Ordered paths the Age private key is looked for, matching what sops itself
     * resolves. Surfaced separately so a "key not found" error can name every location tried —
     * the identity-context trap is a key generated as an unprivileged user but read back under
     * `sudo`, where `os.homedir()` points at root's home instead.
     * @returns {Array<string>} Candidate paths, highest precedence first.
     * @memberof UnderpostSecret
     */
    keyFileCandidates() {
      const candidates = [];
      if (process.env.SOPS_AGE_KEY_FILE) candidates.push(process.env.SOPS_AGE_KEY_FILE);
      if (process.env.XDG_CONFIG_HOME) candidates.push(`${process.env.XDG_CONFIG_HOME}/sops/age/keys.txt`);
      candidates.push(`${os.homedir()}/.config/sops/age/keys.txt`);
      // Under `sudo`, the invoking user's key is the one the operator actually generated.
      // Offered as a diagnostic hint only — never resolved implicitly, since silently reading a
      // different user's private key would make the effective identity non-obvious.
      if (process.env.SUDO_USER) candidates.push(`/home/${process.env.SUDO_USER}/.config/sops/age/keys.txt`);
      return [...new Set(candidates)];
    },

    /**
     * @method keyFile
     * @description Resolves the Age private key path. Honors `SOPS_AGE_KEY_FILE` then
     * `XDG_CONFIG_HOME`, matching sops' own resolution so key location has a single source of
     * truth. Deliberately resolves a *path*, never key material — `SOPS_AGE_KEY` would expose the
     * private key in `/proc/<pid>/environ` and in any process listing.
     * @returns {string} Path to the Age private key file (may not exist yet).
     * @memberof UnderpostSecret
     */
    keyFile() {
      if (process.env.SOPS_AGE_KEY_FILE) return process.env.SOPS_AGE_KEY_FILE;
      if (process.env.XDG_CONFIG_HOME) return `${process.env.XDG_CONFIG_HOME}/sops/age/keys.txt`;
      return `${os.homedir()}/.config/sops/age/keys.txt`;
    },

    /**
     * @method assertKeyFile
     * @description Resolves the Age private key and refuses to proceed unless it exists and is
     * unreadable by group/other. A key at mode 0644 is a disclosed key, so this fails closed
     * rather than warning. When the resolved path is missing it names every candidate checked,
     * including the invoking user's home under `sudo`, so the identity mismatch is diagnosable
     * instead of presenting as a decrypt failure.
     * @returns {string} Verified key file path.
     * @memberof UnderpostSecret
     */
    assertKeyFile() {
      const keyFile = Underpost.secret.keyFile();
      if (!fs.existsSync(keyFile)) {
        const alternatives = Underpost.secret
          .keyFileCandidates()
          .filter((candidate) => candidate !== keyFile && fs.existsSync(candidate));
        throw new Error(
          `Age private key not found: ${keyFile} (running as uid ${process.getuid?.() ?? '?'})` +
            (alternatives.length
              ? `. A key does exist at ${alternatives.join(', ')} — re-run with ` +
                `SOPS_AGE_KEY_FILE=<path>, or copy it to ${keyFile}.`
              : `. Run: underpost secret setup`),
        );
      }
      const mode = fs.statSync(keyFile).mode & 0o777;
      if (mode & 0o077)
        throw new Error(
          `Age private key ${keyFile} is group/world accessible (mode ${mode.toString(8)}). ` +
            `Run: chmod 600 ${keyFile}`,
        );
      return keyFile;
    },

    /**
     * @method seedSources
     * @description Origin seed files a secret can be onboarded from, as `{ dataKey: path }`.
     * The mapping is the contract between the plaintext seeding in cluster init
     * (`--from-file=<key>=<path>`) and the keys a workload's `secretKeyRef` expects, so an
     * onboarded manifest carries exactly the keys the workload already reads.
     * @param {string} name - Secret name (e.g. 'postgres-secret').
     * @returns {Object<string, string>} Data key to seed file path; empty for unknown secrets.
     * @memberof UnderpostSecret
     */
    seedSources(name) {
      return Object.fromEntries(
        Object.entries(ORIGIN_SEED_FILES[name] || {}).map(([dataKey, entry]) => [
          dataKey,
          originSeedPath(seedDescriptor(entry).file),
        ]),
      );
    },

    /**
     * @method seedValues
     * @description Reads a secret's origin credentials as `{ dataKey: value }`, extracting the
     * named field where the origin is a structured document rather than a bare credential file.
     * Returns only the keys whose origin file is present, so callers can distinguish a partial
     * origin from an absent one.
     * @param {string} name - Managed secret name.
     * @returns {Object<string, string>} Data key to credential value.
     * @memberof UnderpostSecret
     */
    seedValues(name) {
      const values = {};
      for (const [dataKey, entry] of Object.entries(ORIGIN_SEED_FILES[name] || {})) {
        const { file, json } = seedDescriptor(entry);
        const path = originSeedPath(file);
        if (!fs.existsSync(path)) continue;
        const raw = fs.readFileSync(path, 'utf8');
        if (!json) {
          values[dataKey] = raw.trim();
          continue;
        }
        let parsed;
        try {
          parsed = JSON.parse(raw);
        } catch (error) {
          throw new Error(`[${name}] origin ${path} is not valid JSON: ${error.message}`);
        }
        if (parsed?.[json] === undefined) throw new Error(`[${name}] origin ${path} has no '${json}' field`);
        values[dataKey] = `${parsed[json]}`;
      }
      return values;
    },

    /**
     * Environment keys that seed a managed Secret: a fixed mapping, or every key the Secret's
     * configuration scope entitles it to.
     */
    seedEnvKeys(name) {
      const scope = SECRET_ENV_SCOPES[name];
      if (!scope) return { ...(SECRET_ENV_KEYS[name] || {}) };
      return Object.fromEntries(Object.keys(scopeValuesFactory(process.env, scope)).map((key) => [key, key]));
    },

    /** Resolves present environment-backed seed values without logging them. */
    seedEnvValues(name, options = {}) {
      if (name === 'grafana-admin') {
        const credentials = Underpost.host.grafanaAdmin({ ...options, required: false });
        return {
          ...(credentials.username ? { 'admin-user': credentials.username } : {}),
          ...(credentials.password ? { 'admin-password': credentials.password } : {}),
        };
      }
      // Every other env-mapped secret reads straight from the process environment, which on the
      // host already carries the global underpost `.env` (loaded with override in packages/underpost-cli/src/cli/index.js).
      return Object.entries(Underpost.secret.seedEnvKeys(name)).reduce((values, [dataKey, envKey]) => {
        const value = process.env[envKey];
        if (value !== undefined && `${value}`.length > 0) values[dataKey] = value;
        return values;
      }, {});
    },

    /**
     * @method applyFromOriginSeed
     * @description Projects a workload secret straight from its origin seed files into a
     * Kubernetes Secret, for a cluster whose credentials are not onboarded into the encrypted
     * store yet.
     *
     * The `seed` source of {@link UnderpostSecret.provide}. Paths come from
     * {@link UnderpostSecret.seedSources}, so callers never spell out a credential path of their own.
     *
     * Idempotent: `--dry-run=client | kubectl apply` converges on the seed contents.
     * @param {string} name - Managed secret name (e.g. 'postgres-secret').
     * @param {string} namespace - Target namespace.
     * @param {string} environment - The environment of the cluster.
     * @returns {boolean} True when the Secret was applied; false when no seed file is present.
     * @memberof UnderpostSecret
     */
    applyFromOriginSeed(name, namespace, environment) {
      assertSecretAdministration(environment, `the origin seed of ${name}`);
      const sources = Underpost.secret.seedSources(name);
      const envKeys = Underpost.secret.seedEnvKeys(name);
      const fileKeys = Object.keys(sources);
      if (fileKeys.length === 0 && Object.keys(envKeys).length === 0) {
        logger.warn('No origin seed registered for secret; nothing to project', { name });
        return false;
      }
      // Seed files first, then the environment — the same precedence `setup` applies, so a
      // credential that only ever lived in the host CLI's environment can still reach a workload
      // as a Kubernetes Secret instead of as a bind mount of the directory holding it.
      const values = { ...Underpost.secret.seedEnvValues(name), ...Underpost.secret.seedValues(name) };
      const dataKeys = [...new Set([...fileKeys, ...Object.keys(envKeys)])].filter((key) => values[key] !== undefined);
      if (dataKeys.length === 0) {
        logger.warn('No origin seed present for secret; nothing to project', { name, sources, envKeys });
        return false;
      }
      // A key backed only by a seed file is a contract: half a database credential is worse than
      // none, so a partial set of those still fails. A key with an environment fallback is
      // ambient — a host that has registered no SSH connection simply contributes nothing, and
      // the workload reports its own missing configuration rather than the apply refusing to run.
      // A scope-backed secret is ambient in whole: its key set is whatever the host environment
      // carries within the scope, so a key absent from this host is a host that does not set it,
      // never an incomplete credential. Only a fixed file mapping can be half-present.
      const missingRequired = SECRET_ENV_SCOPES[name]
        ? []
        : fileKeys.filter((key) => !(key in envKeys) && values[key] === undefined);
      if (missingRequired.length > 0)
        throw new Error(
          `[${name}] incomplete origin seed: ${missingRequired.map((key) => sources[key]).join(', ')} missing`,
        );
      const missingOptional = Object.keys(envKeys).filter((key) => values[key] === undefined);
      if (missingOptional.length > 0)
        logger.warn('Secret projected without environment-only keys this host does not set', {
          name,
          missing: missingOptional.map((key) => `$${envKeys[key]}`),
        });
      // Values are staged on tmpfs and projected with `--from-file` rather than passed as
      // `--from-literal`: a literal puts the credential in the command string, where it is
      // visible in the process table for the life of the call.
      const stageDir = `/dev/shm/underpost-origin-seed-${name}`;
      try {
        stageDirSync(stageDir);
        const fromFile = dataKeys
          .map((key) => `--from-file=${key}=${writeStageFileSync(`${stageDir}/${key}`, values[key])}`)
          .join(' ');
        // No `sudo`: the staged files are owned by this user at 0600, and elevating only to read
        // them would make the manifest generation run as root for no gain.
        shellExec(
          `kubectl create secret generic ${name} ${fromFile} --dry-run=client -o yaml | kubectl apply -f - -n ${namespace}`,
        );
      } finally {
        fs.removeSync(stageDir);
      }
      logger.info('Workload secret projected from origin seed', { name, namespace, keys: dataKeys });
      return true;
    },

    /**
     * @method reference
     * @description The catalog Secret a reference names.
     * @param {string} reference - `<resource>/<id>`, e.g. `mongodb/credentials`.
     * @returns {{resource:string, id:string, name:string}}
     * @memberof UnderpostSecret
     */
    reference(reference) {
      const secrets = Underpost.namespace.secrets();
      const found = secrets.find((secret) => referenceOf(secret) === `${reference}`.trim());
      if (!found)
        throw new Error(`[secret] ${reference} names no Secret of the catalog: ${secrets.map(referenceOf).join(', ')}`);
      return found;
    },

    /**
     * @method manifestPath
     * @description The encrypted manifest of a catalog Secret in an environment:
     * `<scope>/<resource>/<id>.enc.yaml`, where the scope is `shared` when the environment declares its resource
     * shared, else the environment. The namespace is never part of it.
     * @param {{resource:string, id:string}} secret
     * @param {string} environment
     * @returns {string}
     * @memberof UnderpostSecret
     */
    manifestPath({ resource, id }, environment) {
      const scope =
        Underpost.namespace.secretSource({ resource, environment }) === 'shared' ? SHARED_SCOPE : environment;
      return `${SOPS_SECRETS_DIR}/${scope}/${resource}/${id}${SOPS_MANIFEST_EXT}`;
    },

    /**
     * @method manifestMeta
     * @description Reads the unencrypted envelope of a stored manifest: `kind`, `metadata.name`,
     * `metadata.namespace`, and whether a `sops:` block is present. `encrypted_regex` leaves all
     * of this in plaintext by design, so the check needs no private key and can run before any
     * decrypt is attempted.
     * @param {string} manifestPath - Path to the `.enc.yaml` manifest.
     * @returns {{kind: string, name: string, namespace: string, encrypted: boolean}} Envelope facts.
     * @memberof UnderpostSecret
     */
    manifestMeta(manifestPath) {
      const content = fs.readFileSync(manifestPath, 'utf8');
      const field = (pattern) => (content.match(pattern) || [])[1] || '';
      return {
        kind: field(/^kind:\s*(\S+)/m),
        name: field(/^\s{2,}name:\s*(\S+)/m),
        namespace: field(/^\s{2,}namespace:\s*(\S+)/m),
        encrypted: /^sops:/m.test(content) && /ENC\[AES256_GCM/.test(content),
      };
    },

    /**
     * @method assertManifest
     * @description Fails closed on a manifest that exists but is not what the caller asked for.
     * Guards the silent-failure modes that a plain existence check misses: a plaintext file that was
     * never encrypted (credential disclosure in Git), a non-Secret resource, a name mismatch that would
     * leave the workload's `secretKeyRef` unresolvable, and a namespace, which only the placement names.
     * @param {string} manifestPath - Path to the `.enc.yaml` manifest.
     * @param {object} [expect={}] - Expected envelope.
     * @param {string} [expect.name] - Required `metadata.name`.
     * @memberof UnderpostSecret
     */
    assertManifest(manifestPath, expect = {}) {
      if (!fs.existsSync(manifestPath)) throw new Error(`Encrypted manifest not found: ${manifestPath}`);
      const meta = Underpost.secret.manifestMeta(manifestPath);
      if (!meta.encrypted)
        throw new Error(
          `${manifestPath} carries no sops metadata — it is not encrypted. Refusing to apply; ` +
            `treat any credential in it as disclosed and rotate it.`,
        );
      if (meta.kind && meta.kind !== 'Secret') throw new Error(`${manifestPath} is a ${meta.kind}, not a Secret`);
      if (expect.name && meta.name && meta.name !== expect.name)
        throw new Error(
          `${manifestPath} declares metadata.name "${meta.name}" but is stored as "${expect.name}". ` +
            `Applying it would leave secretKeyRef "${expect.name}" unresolved.`,
        );
      if (meta.namespace)
        throw new Error(
          `${manifestPath} names the namespace ${meta.namespace}: a stored Secret names none, and the placement ` +
            'supplies it at apply time',
        );
    },

    /**
     * @method localRecipients
     * @description Every Age recipient this host holds a private key for. A key file may carry
     * more than one identity — that is exactly how a host joins a store it did not create, by
     * appending the origin host's key alongside its own — so this returns all of them rather
     * than assuming one. Never throws: an absent or unreadable key file is a legitimate state
     * for a host that has not been onboarded yet, reported as an empty set.
     * @returns {Array<string>} The `age1…` recipients derived from the local key file.
     * @memberof UnderpostSecret
     */
    localRecipients() {
      const keyFile = Underpost.secret.keyFile();
      if (!fs.existsSync(keyFile)) return [];
      const output = shellExec(`age-keygen -y "${keyFile}"`, {
        stdout: true,
        silent: true,
        silentOnError: true,
        disableLog: true,
      });
      return [...new Set(`${output || ''}`.match(/age1[0-9a-z]+/g) || [])];
    },

    /**
     * @method recipient
     * @description Derives the primary Age public recipient from the private key — the one new
     * manifests are encrypted to. The reverse is not possible, so this is safe to log and to
     * commit into `.sops.yaml`.
     * @returns {string} The `age1…` public recipient.
     * @memberof UnderpostSecret
     */
    recipient() {
      const keyFile = Underpost.secret.keyFile();
      if (!fs.existsSync(keyFile)) throw new Error(`Age private key not found: ${keyFile}`);
      const recipients = Underpost.secret.localRecipients();
      if (recipients.length === 0)
        throw new Error(`No Age identity could be read from ${keyFile}. Run: underpost secret setup`);
      return recipients[0];
    },

    /**
     * @method decryptable
     * @description Reports whether the local key can open a stored manifest, by set-intersecting
     * the manifest's plaintext `sops:` recipients with the identities this host holds. Needs no
     * decrypt attempt and no private key material, so it is safe to call as a pre-flight on every
     * manifest before the first mutation.
     * @param {string} manifestPath - Path to the `.enc.yaml` manifest.
     * @param {Array<string>} [held] - Locally held recipients; resolved from the key file when omitted.
     * @returns {boolean} True when at least one recipient of the manifest is held locally.
     * @memberof UnderpostSecret
     */
    decryptable(manifestPath, held = Underpost.secret.localRecipients()) {
      if (held.length === 0) return false;
      return Underpost.secret.manifestRecipients(manifestPath).some((recipient) => held.includes(recipient));
    },

    /**
     * @method assertDecryptable
     * @description Fails closed, and legibly, on the store-adoption trap: a host that pulled an
     * encrypted store created elsewhere holds a key that is not among the manifests' recipients.
     * sops reports that as "no identity matched any of the recipients" from inside a decrypt
     * pipe, which names neither the manifest nor a way out; this raises first, listing every
     * unreadable manifest, the recipients it is sealed to, the identities this host actually
     * holds, and the three ways to resolve it.
     * @param {Array<string>} paths - The manifests to check.
     * @memberof UnderpostSecret
     */
    assertDecryptable(paths) {
      const held = Underpost.secret.localRecipients();
      const unreadable = paths.filter((path) => !Underpost.secret.decryptable(path, held));
      if (unreadable.length === 0) return;
      const local =
        held.length > 0 ? held.join(', ') : `(none — no readable Age identity at ${Underpost.secret.keyFile()})`;
      throw new Error(
        `${unreadable.length} encrypted manifest(s) are sealed to Age recipients this host does not hold, ` +
          `so they cannot be decrypted here:\n` +
          unreadable
            .map(
              (path) =>
                `  ${labelOf(path)} -> ${Underpost.secret.manifestRecipients(path).join(', ') || 'no age recipients'}`,
            )
            .join('\n') +
          `\n  this host holds: ${local}\n` +
          `Resolve with exactly one of:\n` +
          `  1. Install the key that already opens them — append the origin host's ` +
          `${Underpost.secret.keyFile()} to this host's own (one file may hold several identities), ` +
          `chmod 600 it, then re-run.\n` +
          `  2. Re-key the store from a host that still holds that key: ` +
          `underpost secret rotate --args recipient=<this host's recipient>, commit engine-private/secrets, ` +
          `pull here, then re-run.\n` +
          `  3. Re-onboard from this host's origin seed files, replacing the stored manifests: ` +
          `underpost secret setup --force. Valid only when those seed files carry the credentials the ` +
          `cluster already runs on — any regenerated value must also be applied to the running datastore.`,
      );
    },

    /**
     * @method init
     * @description Generates the Age keypair and the `.sops.yaml` creation rule when absent.
     * Idempotent, and never overwrites an existing key: regenerating would orphan every manifest
     * already encrypted to the previous recipient, with no way to recover them.
     * @memberof UnderpostSecret
     */
    init() {
      Underpost.secret.assertTooling(['age-keygen', 'sops']);
      const keyFile = Underpost.secret.keyFile();
      if (fs.existsSync(keyFile)) logger.info(`Age key already present; reusing ${keyFile}`);
      else {
        fs.ensureDirSync(keyFile.slice(0, keyFile.lastIndexOf('/')));
        shellExec(`umask 077 && age-keygen -o "${keyFile}"`);
      }
      fs.chmodSync(keyFile, 0o600);

      const recipient = Underpost.secret.recipient();
      const sopsConfPath = `${SOPS_SECRETS_DIR}/.sops.yaml`;
      if (fs.existsSync(sopsConfPath)) {
        logger.info(`Creation rules already present; leaving ${sopsConfPath} intact`);
        Underpost.secret.repairCreationRules();
        Underpost.secret.ensureCreationRecipient(recipient);
      } else {
        fs.outputFileSync(
          sopsConfPath,
          [
            'creation_rules:',
            `  - path_regex: ${SOPS_MANIFEST_PATH_REGEX}`,
            `    encrypted_regex: '${SOPS_ENCRYPTED_REGEX}'`,
            `    age: ${recipient}`,
            '',
          ].join('\n'),
          'utf8',
        );
        logger.info(`Created ${sopsConfPath}`);
      }
      logger.info(`Age recipient: ${recipient}`);
      logger.warn(`Back up ${keyFile} offline. Without it every encrypted manifest is unrecoverable.`);
    },

    /**
     * @method ensureCreationRecipient
     * @description Registers this host's recipient in an inherited `.sops.yaml` so anything it
     * encrypts from now on, it can also decrypt. Without this, a host that pulled a store created
     * elsewhere encrypts to the *other* host's recipient only, producing manifests it cannot read
     * back — a failure that surfaces later as an opaque decrypt error rather than at write time.
     *
     * Strictly additive: no existing recipient loses access, and existing manifests are left
     * untouched, since re-keying them requires a private key that can still decrypt (see
     * {@link rotate}). Left alone when the rule lists no `age:` recipients at all, which means a
     * deliberately non-Age rule rather than a store this host should join.
     * @param {string} recipient - This host's `age1…` public recipient.
     * @returns {boolean} True when the creation rule was rewritten.
     * @memberof UnderpostSecret
     */
    ensureCreationRecipient(recipient) {
      const confPath = `${SOPS_SECRETS_DIR}/.sops.yaml`;
      if (!fs.existsSync(confPath) || !recipient) return false;
      const current = Underpost.secret.creationRecipients();
      if (current.includes(recipient)) return false;
      if (current.length === 0) {
        logger.warn(
          `${confPath} declares no age recipients; leaving it untouched. Add ${recipient} manually if this ` +
            `host is meant to encrypt into this store.`,
        );
        return false;
      }
      Underpost.secret.writeCreationRecipients([...current, recipient]);
      logger.warn(
        `Registered this host's recipient in ${confPath} so manifests it encrypts stay readable here. ` +
          `Existing manifests are NOT re-keyed by this — run \`underpost secret rotate --args recipient=` +
          `${recipient}\` from a host that can still decrypt them, then commit ${SOPS_SECRETS_DIR}.`,
        { added: recipient, recipients: [...current, recipient] },
      );
      return true;
    },

    /**
     * @method repairCreationRules
     * @description Rewrites a `path_regex` that can never match, in place, preserving recipients
     * and every other setting. Configs written before the relative-path semantics were understood
     * carry an `engine-private/secrets/` prefix; because sops matches relative to the directory
     * holding `.sops.yaml`, that rule matches nothing and every encrypt fails with
     * "no matching creation rules found". Repairs only that known-broken form, so a deliberately
     * customized rule is left alone.
     * @returns {boolean} True when the file was rewritten.
     * @memberof UnderpostSecret
     */
    repairCreationRules() {
      const confPath = `${SOPS_SECRETS_DIR}/.sops.yaml`;
      if (!fs.existsSync(confPath)) return false;
      const lines = fs.readFileSync(confPath, 'utf8').split('\n');
      // The rule is the first key of a YAML list item, so the line carries a `- ` marker that
      // has to be preserved: `  - path_regex: …`.
      const brokenRule = /^(\s*(?:-\s*)?)path_regex:\s*.*engine-private\/secrets\//;
      const index = lines.findIndex((line) => brokenRule.test(line));
      if (index === -1) return false;
      const prefix = lines[index].match(brokenRule)[1];
      const previous = lines[index].trim();
      lines[index] = `${prefix}path_regex: ${SOPS_MANIFEST_PATH_REGEX}`;
      fs.writeFileSync(confPath, lines.join('\n'), 'utf8');
      logger.warn(
        `Repaired an unmatchable creation rule in ${confPath}: sops matches path_regex relative to ` +
          `that file's own directory, so the store prefix never matched.`,
        { from: previous, to: `path_regex: ${SOPS_MANIFEST_PATH_REGEX}` },
      );
      return true;
    },

    /**
     * @method encrypt
     * @description Encrypts a plaintext Secret manifest into the store and shreds the source. Recipients
     * resolve from the committed `.sops.yaml`, so a manifest cannot be encrypted to an unlisted key. The
     * output is staged and moved into place only after it validates: a bare `sops … > out` would truncate an
     * existing manifest before sops runs.
     * @param {string} plaintextPath - The plaintext Secret manifest, on tmpfs.
     * @param {string} outPath - Its place in the store ({@link UnderpostSecret.manifestPath}).
     * @param {{name:string, force?:boolean}} options - The Kubernetes name it must declare; `force` replaces a
     *   stored manifest.
     * @returns {string} The encrypted manifest.
     * @memberof UnderpostSecret
     */
    encrypt(plaintextPath, outPath, { name, force = false }) {
      Underpost.secret.assertTooling(['sops']);
      if (!plaintextPath || !fs.existsSync(plaintextPath))
        throw new Error(`Plaintext manifest not found: ${plaintextPath}`);
      const sopsConfPath = `${SOPS_SECRETS_DIR}/.sops.yaml`;
      if (!fs.existsSync(sopsConfPath))
        throw new Error(`Missing creation rules: ${sopsConfPath} (run: underpost secret setup)`);
      const sourceMeta = Underpost.secret.manifestMeta(plaintextPath);
      if (sourceMeta.encrypted)
        throw new Error(`${plaintextPath} already carries sops metadata: edit it in place with sops ${plaintextPath}`);
      if (sourceMeta.namespace)
        throw new Error(
          `${plaintextPath} names the namespace ${sourceMeta.namespace}: remove it, the placement supplies it`,
        );
      if (fs.existsSync(outPath) && !force)
        throw new Error(`${outPath} already exists. Edit it with \`sops ${outPath}\`, or pass --force to replace.`);
      fs.ensureDirSync(nodePath.dirname(outPath));

      const stagePath = `${outPath}.staged`;
      try {
        // `--filename-override` matches creation_rules against the destination, not the tmpfs source.
        shellExec(
          `sops --config "${sopsConfPath}" --filename-override "${outPath}" ` +
            `--encrypt "${plaintextPath}" > "${stagePath}"`,
        );
        Underpost.secret.assertManifest(stagePath, { name });
        // Sealing to a recipient held elsewhere is legitimate, but it is also the store-adoption trap.
        if (!Underpost.secret.decryptable(stagePath))
          logger.warn(
            `${outPath} is sealed to ${Underpost.secret.manifestRecipients(stagePath).join(', ')}, none of ` +
              `which this host holds a private key for. Add this host's recipient to ${sopsConfPath} and ` +
              're-encrypt if that is not intended.',
          );
        fs.moveSync(stagePath, outPath, { overwrite: true });
      } finally {
        fs.removeSync(stagePath);
      }
      shellExec(`shred -u "${plaintextPath}" 2>/dev/null || rm -f "${plaintextPath}"`, { silentOnError: true });
      logger.info(`Encrypted -> ${outPath}`);
      return outPath;
    },

    /**
     * @method seal
     * @description Encrypts a Secret into the store from its data. The plaintext manifest lives on tmpfs at
     * mode 600 until {@link UnderpostSecret.encrypt} shreds it, and names no namespace.
     * @param {{path:string, name:string, data:Object<string,string>, type?:string, force?:boolean}} params
     * @returns {string} The encrypted manifest.
     * @memberof UnderpostSecret
     */
    seal({ path, name, data, type, force = false }) {
      const stageDir = stageDirSync(`/dev/shm/underpost-seal-${process.pid}`);
      try {
        const plaintextPath = writeStageFileSync(`${stageDir}/${name}.yaml`, secretManifest(name, data, type));
        return Underpost.secret.encrypt(plaintextPath, path, { name, force });
      } finally {
        fs.removeSync(stageDir);
      }
    },

    /**
     * @method provide
     * @description Applies the Secrets of a resource into its namespace, from the source its environment
     * declares ({@link UnderpostNamespace.secretSource}): the encrypted manifests of the environment or of the
     * shared scope, the origin seed files, or nothing for an unmanaged resource. A missing or unreadable
     * manifest stops before any Secret changes; nothing falls back to the seed files.
     * @param {{resource:string, namespace?:string, options?:Object}} params - `namespace` defaults to the
     *   placement of the resource; `options` carry the environment (`env`, `dev`).
     * @returns {{source:string, namespace:string, secrets:string[]}}
     * @memberof UnderpostSecret
     */
    provide({ resource, namespace, options = {} }) {
      const environment = environmentOf({ options });
      const target = namespace ?? Underpost.namespace.of(resource, { options });
      const source = Underpost.namespace.secretSource({ resource, environment });
      const secrets = Underpost.namespace.secrets().filter((secret) => secret.resource === resource);
      if (source === 'unmanaged')
        logger.info(`The Secrets of ${resource} are unmanaged in ${environment}: the cluster keeps them as they are`);
      else if (source === 'seed')
        for (const { name } of secrets) Underpost.secret.applyFromOriginSeed(name, target, environment);
      else Underpost.secret.applyStore({ environment, secrets, namespace: target });
      return { source, namespace: target, secrets: secrets.map(({ name }) => name) };
    },

    /**
     * @method applyStore
     * @description Applies stored Secrets of an environment, each into the namespace of its resource:
     * validate-then-commit, so a manifest that fails leaves none of the others half-applied. The envelope,
     * the recipients and a server dry run of every manifest pass before the first change.
     * @param {object} params
     * @param {string} params.environment
     * @param {Array<{resource:string, id:string, name:string, path?:string}>} [params.secrets] - Every Secret
     *   whose resource the environment stores by default; `path` names a manifest before its declaration.
     * @param {string} [params.namespace] - One namespace for all; the placement of each resource by default.
     * @param {boolean} [params.dryRun] - A server dry run.
     * @returns {number} The count of Secrets.
     * @memberof UnderpostSecret
     */
    applyStore({ environment, secrets, namespace, dryRun = false }) {
      const selected = (
        secrets ??
        Underpost.namespace
          .secrets()
          .filter(({ resource }) =>
            STORED_SOURCES.includes(Underpost.namespace.secretSource({ resource, environment })),
          )
      ).map((secret) => ({
        ...secret,
        path: secret.path ?? Underpost.secret.manifestPath(secret, environment),
        namespace: namespace ?? Underpost.namespace.of(secret.resource, { environment }),
      }));
      if (!selected.length) {
        logger.info(`No resource of ${environment} takes its Secrets from the store`);
        return 0;
      }
      const missing = selected.filter(({ path }) => !fs.existsSync(path));
      if (missing.length)
        throw new Error(
          `[secret] the store of ${environment} lacks ${missing.map(({ path }) => labelOf(path)).join(', ')}, and ` +
            'no Secret changed. Onboard them with node bin secret setup ' +
            `--env ${environment} --args names=${missing.map(referenceOf).join('|')}`,
        );
      assertSecretAdministration(environment, 'secret apply');
      for (const { path, name } of selected) Underpost.secret.assertManifest(path, { name });
      Underpost.secret.assertDecryptable(selected.map(({ path }) => path));
      if (!dryRun)
        for (const { path, name, namespace: target } of selected)
          Underpost.secret.applyManifest(path, target, { dryRun: true, quiet: true, expectName: name });
      for (const { path, name, namespace: target } of selected)
        Underpost.secret.applyManifest(path, target, { dryRun, quiet: true, expectName: name });
      logger.info(`${dryRun ? 'Validated' : 'Applied'} ${selected.length} Secret(s) of ${environment}`, {
        secrets: selected.map(({ name, namespace: target }) => `${target}/${name}`),
      });
      return selected.length;
    },

    /**
     * @method applyManifest
     * @description Streams one encrypted manifest through `sops --decrypt` into `kubectl apply`.
     * Runs under an explicit `bash -c` with `pipefail`, which is load-bearing: without it a sops
     * failure yields an empty stream and `kubectl apply -f -` exits 0, silently applying nothing.
     * `disableLog` keeps the command (and therefore the key path) out of the log stream.
     * @param {string} manifestPath - Path to the `.enc.yaml` manifest.
     * @param {string} namespace - The namespace the placement names for its resource.
     * @param {object} [options={}] - Apply options.
     * @param {boolean} [options.dryRun=false] - Perform a server-side dry run instead of applying.
     * @param {string} [options.expectName] - Require this `metadata.name` in the manifest envelope.
     * @param {boolean} [options.quiet=false] - Suppress the per-manifest log line.
     * @memberof UnderpostSecret
     */
    applyManifest(manifestPath, namespace, options = {}) {
      // Envelope first: it needs no private key, so a malformed or unencrypted store is reported
      // as such even on a host whose key is missing or wrongly permissioned.
      Underpost.secret.assertManifest(manifestPath, { name: options.expectName });
      // Recipient set next: a manifest sealed to a key this host does not hold fails inside the
      // decrypt pipe with an error that names neither the file nor a remedy.
      Underpost.secret.assertDecryptable([manifestPath]);
      Underpost.secret.assertTooling(['sops']);
      const keyFile = Underpost.secret.assertKeyFile();
      const dryRun = options.dryRun ? ' --dry-run=server' : '';
      shellExec(
        `bash -c 'set -o pipefail; SOPS_AGE_KEY_FILE="${keyFile}" sops --decrypt "${manifestPath}" ` +
          `| kubectl apply -f -${dryRun} -n "${namespace}"'`,
        { disableLog: true },
      );
      if (!options.quiet) logger.info(`${options.dryRun ? 'Dry-run' : 'Applied'} ${manifestPath} -> ns/${namespace}`);
    },

    /**
     * @method readData
     * @description Decrypts the stored data of a catalog Secret in an environment into memory.
     * @param {{resource:string, id:string, name:string}} secret
     * @param {string} environment
     * @returns {Object<string,string>}
     * @memberof UnderpostSecret
     */
    readData(secret, environment) {
      const path = Underpost.secret.manifestPath(secret, environment);
      Underpost.secret.assertManifest(path, { name: secret.name });
      Underpost.secret.assertDecryptable([path]);
      return Underpost.secret.decryptData(path);
    },

    /**
     * @method decryptData
     * @description Decrypts the data of one encrypted manifest into memory, never onto a disk or a log.
     * @param {string} path
     * @param {object} [options]
     * @param {string} [options.input] - The encrypted manifest itself, read from stdin instead of `path`.
     * @returns {Object<string,string>}
     * @memberof UnderpostSecret
     */
    decryptData(path, { input } = {}) {
      Underpost.secret.assertTooling(['sops']);
      const keyFile = Underpost.secret.assertKeyFile();
      const secret = JSON.parse(
        input === undefined
          ? shellExec(`bash -c 'SOPS_AGE_KEY_FILE="${keyFile}" sops --decrypt --output-type json "${path}"'`, {
              stdout: true,
              silent: true,
              disableLog: true,
            })
          : runCommandSync('sops', ['decrypt', '--input-type', 'yaml', '--output-type', 'json'], {
              input,
              env: { ...process.env, SOPS_AGE_KEY_FILE: keyFile },
              disableLog: true,
            }).stdout,
      );
      const data = Object.fromEntries(
        Object.entries(secret.data || {}).map(([key, value]) => [
          key,
          Buffer.from(`${value}`, 'base64').toString('utf8'),
        ]),
      );
      return { ...data, ...(secret.stringData || {}) };
    },

    /**
     * @method workloadConsumers
     * @description The consumers of the sealed environment of a deploy, each with its own per-deploy Secret of the
     * namespace catalog: the engine workload (its `.env.<env>` files and replicas, mounted as files), each custom
     * instance (its `instances/<id>/env/<env>.env`, read through `envFrom`) and the data-release Jobs (the
     * data-release scope of the engine environment and its `.oci` overlay, read through `envFrom`).
     * @param {{deployId: string, env: string, root?: string}} params
     * @returns {Array<{consumer: string, kind: string, runtime?: string, secret: object, patterns: RegExp[]}>}
     * @memberof UnderpostSecret
     */
    workloadConsumers({ deployId, env, root = './engine-private' }) {
      const literal = (text) => `${text}`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const instances = fs.existsSync(nodePath.join(root, 'conf', deployId, 'conf.instances.json'))
        ? loadConfInstances(deployId)
        : [];
      return [
        {
          consumer: deployId,
          kind: 'workload',
          secret: Underpost.namespace.deploySecret({ deployId, environment: env }),
          patterns: secretConfigPatterns(deployId, env),
        },
        ...instances.map(({ id, runtime }) => ({
          consumer: id,
          kind: 'instance',
          runtime,
          secret: Underpost.namespace.deploySecret({ deployId: `${deployId}-${id}`, environment: env }),
          patterns: [new RegExp(`^conf/${literal(deployId)}/instances/${literal(id)}/env/${literal(env)}\\.env$`)],
        })),
        {
          consumer: 'data-release',
          kind: 'release',
          secret: Underpost.namespace.deploySecret({ deployId, environment: env, resource: 'releases' }),
          patterns: [new RegExp(`^conf/${literal(deployId)}/\\.env\\.${literal(env)}(\\.oci)?$`)],
        },
      ];
    },

    /**
     * @method workloadConsumer
     * @description One consumer of {@link UnderpostSecret.workloadConsumers}: the engine workload by default.
     * @param {{deployId: string, env: string, consumer?: string, root?: string}} params
     * @returns {object}
     * @memberof UnderpostSecret
     */
    workloadConsumer({ deployId, env, consumer = deployId, root = './engine-private' }) {
      const found = Underpost.secret
        .workloadConsumers({ deployId, env, root })
        .find((entry) => entry.consumer === consumer);
      if (!found) throw new Error(`[secret] ${deployId} ${env} has no consumer ${consumer}`);
      return found;
    },

    /**
     * @method workloadSealPlan
     * @description What {@link UnderpostSecret.sealWorkload} seals for each consumer of a workload: its report (names
     * only) and the classified environment files it would seal.
     * @param {{deployId: string, env?: string, root?: string}} params
     * @returns {Promise<Array<{entry: object, report: object, data: Object<string, string>}>>}
     * @memberof UnderpostSecret
     */
    async workloadSealPlan({ deployId, env = 'production', root = './engine-private' }) {
      const capabilities = (await loadDeployCatalog(deployId)).capabilities ?? {};
      const environment = capabilities.environment ?? {};
      const known = [
        ...(environment.keys ?? []),
        ...(capabilities.database?.keys ?? []),
        ...Object.values(environment.instances ?? {}).flat(),
      ];
      const classifier = ({ kind, runtime }) => {
        if (kind === 'workload') return (text) => workloadEnvText(text, { catalogKeys: environment.keys ?? [] });
        const entitled =
          kind === 'instance'
            ? (environment.instances?.[runtime] ?? [])
            : [...SCOPE_ENTITLEMENTS['data-release'], ...scopeCatalogKeys('data-release', capabilities)];
        return entitled.length ? (text) => entitledEnvText(text, { entitled, known }) : null;
      };
      const directories = [
        `conf/${deployId}`,
        ...Underpost.secret.replicaDirectories(deployId, root),
        ...(fs.existsSync(nodePath.join(root, 'conf', deployId, 'instances'))
          ? fs
              .readdirSync(nodePath.join(root, 'conf', deployId, 'instances'))
              .map((id) => `conf/${deployId}/instances/${id}/env`)
          : []),
      ];
      const tree = directories
        .filter((directory) => fs.existsSync(nodePath.join(root, directory)))
        .flatMap((directory) => fs.readdirSync(nodePath.join(root, directory)).map((name) => `${directory}/${name}`));
      return Underpost.secret.workloadConsumers({ deployId, env, root }).map((entry) => {
        const files = tree.filter((path) => entry.patterns.some((pattern) => pattern.test(path))).sort();
        const classify = classifier(entry);
        const report = {
          consumer: entry.consumer,
          kind: entry.kind,
          reference: referenceOf(entry.secret),
          path: Underpost.secret.manifestPath(entry.secret, env),
          files,
          kept: {},
          dropped: {},
          unclassified: {},
          endpoints: [],
          problems: [],
        };
        if (!files.length) report.problems.push(`no .env of ${env}`);
        if (!classify) report.problems.push(`the catalog lists no keys for runtime ${entry.runtime}`);
        const data = {};
        for (const path of classify ? files : []) {
          const classified = classify(fs.readFileSync(nodePath.join(root, path), 'utf8'));
          data[configItems([path])[0].key] = classified.text;
          for (const [name, keys] of Object.entries(classified))
            if (name !== 'text' && keys.length) report[name][path] = keys;
        }
        // The endpoint layer of `app apply`, per environment directory: its last file (the overlay) takes the names
        // of the Services in the namespaces where they run.
        const sealedDirectories = [...new Set((classify ? files : []).map((path) => nodePath.posix.dirname(path)))];
        for (const directory of sealedDirectories) {
          const keys = files
            .filter((path) => nodePath.posix.dirname(path) === directory)
            .map((path) => configItems([path])[0].key);
          const layer = Underpost.namespace.endpointLayer({
            values: Object.assign({}, ...keys.map((key) => dotenv.parse(data[key]))),
            environment: env,
            options: {},
          });
          if (!layer.changes.length) continue;
          data[keys.at(-1)] = ociEnvContentFactory(data[keys.at(-1)], renderEnv(layer.values));
          report.endpoints.push(...layer.changes.map((change) => ({ directory, ...change })));
        }
        if (Object.keys(report.unclassified).length) report.problems.push('unclassified keys');
        return { entry, report, data };
      });
    },

    /**
     * @method sealWorkload
     * @description Seals the environment of every consumer of a workload into the store
     * ({@link UnderpostSecret.workloadConsumers}). Each key is classified: the engine keeps the keys
     * {@link workloadEnvText} keeps; an instance and the data-release Jobs keep exactly the keys they are entitled to
     * (the instance runtime list of the catalog, the data-release scope). A host-only key is dropped, and an
     * unclassified key, an instance without its environment file or a runtime the catalog lists no keys for refuses the
     * seal. The plaintext reaches tmpfs only; each entry is the per-deploy Secret of its consumer,
     * `<env>/<resource>/<id>.enc.yaml`. Commit them to engine-private to make them a version a deploy references.
     * @param {object} params
     * @param {string} params.deployId
     * @param {string} [params.env='production']
     * @param {boolean} [params.dryRun] - Report the files and the key classes; seal nothing.
     * @param {boolean} [params.force] - Replace sealed environments.
     * @param {string} [params.root='./engine-private']
     * @returns {Promise<{deployId: string, env: string, dryRun: boolean, consumers: object[]}>} Names only.
     * @memberof UnderpostSecret
     */
    async sealWorkload({ deployId, env = 'production', dryRun = false, force = false, root = './engine-private' }) {
      const consumers = await Underpost.secret.workloadSealPlan({ deployId, env, root });
      const result = { deployId, env, dryRun, consumers: consumers.map(({ report }) => report) };
      if (dryRun) {
        logger.info('[dry-run] secret setup would seal the workload environments', result);
        return result;
      }
      const refused = consumers.filter(({ report }) => report.problems.length);
      if (refused.length)
        throw new Error(
          `[secret] ${deployId} cannot be sealed: ${refused
            .map(
              ({ report }) =>
                `${report.consumer}: ${report.problems.join(', ')}${Object.entries(report.unclassified)
                  .map(([path, keys]) => ` (${path}: ${keys.join(', ')})`)
                  .join('')}`,
            )
            .join('; ')}. Classify each key in CONFIG_OWNERSHIP or in the environment capability of its catalog`,
        );
      for (const { entry, report, data } of consumers)
        Underpost.secret.seal({ path: report.path, name: entry.secret.name, data, force });
      logger.info('Workload environments sealed: commit them to engine-private', result);
      return result;
    },

    /**
     * @method replicaDirectories
     * @description The replica directories of a deploy in a configuration tree: `replica/<deploy-id>-<suffix>`.
     * @param {string} deployId
     * @param {string} [root='./engine-private']
     * @returns {string[]}
     * @memberof UnderpostSecret
     */
    replicaDirectories(deployId, root = './engine-private') {
      const directory = nodePath.join(root, 'replica');
      if (!fs.existsSync(directory)) return [];
      return fs
        .readdirSync(directory)
        .filter((name) => name.startsWith(`${deployId}-`))
        .map((name) => `replica/${name}`);
    },

    /**
     * @method workloadRevision
     * @description The version of the sealed environment of a workload at a commit of engine-private: the Git blob
     * id of its encrypted manifest, and the blob id of the `.sops.yaml` recipient policy at that commit. Both derive
     * from committed bytes, never from a value.
     * @param {object} params
     * @param {string} params.deployId
     * @param {string} params.env
     * @param {string} params.commit - A full commit of engine-private.
     * @param {string} [params.consumer] - A consumer of {@link UnderpostSecret.workloadConsumers}; the engine by default.
     * @param {string} [params.root='./engine-private']
     * @returns {{store: string, consumer: string, reference: string, name: string, path: string, commit: string,
     *   revision: string, recipients: {path: string, revision: string}}}
     * @memberof UnderpostSecret
     */
    workloadRevision({ deployId, env, commit, consumer = deployId, root = './engine-private' }) {
      if (!/^[0-9a-f]{40}$/.test(`${commit}`))
        throw new Error(`[secret] ${commit} is not a full engine-private commit`);
      const { secret } = Underpost.secret.workloadConsumer({ deployId, env, consumer, root });
      const relative = (path) => nodePath.relative(root, path).split(nodePath.sep).join('/');
      const blob = (path) => {
        const { code, stdout } = safeRunGit(root, ['rev-parse', '--verify', '-q', `${commit}:${path}`], {
          allowFailure: true,
        });
        return code === 0 && /^[0-9a-f]{40}$/.test(stdout.trim()) ? stdout.trim() : '';
      };
      const path = relative(Underpost.secret.manifestPath(secret, env));
      const revision = blob(path);
      if (!revision)
        throw new Error(
          `[secret] engine-private ${commit.slice(0, 12)} holds no sealed environment of ${consumer} ${env} (${path}): ` +
            `run node bin secret setup --env ${env} --args workload=${deployId}, then commit engine-private`,
        );
      const policy = relative(`${SOPS_SECRETS_DIR}/.sops.yaml`);
      const recipients = blob(policy);
      if (!recipients) throw new Error(`[secret] engine-private ${commit.slice(0, 12)} holds no ${policy}`);
      return {
        store: 'sops',
        consumer,
        reference: referenceOf(secret),
        name: secret.name,
        path,
        commit,
        revision,
        recipients: { path: policy, revision: recipients },
      };
    },

    /**
     * @method readWorkload
     * @description Decrypts one version of the sealed environment of a workload into memory, for the deployment
     * process that creates its immutable Secret. The ciphertext is read from the Git object, never the working tree.
     * It refuses a version that is not encrypted, names another Secret, is not sealed to every recipient of the
     * policy of its commit, or carries a key outside the environment files of the workload.
     * @param {{deployId: string, env: string, version: {consumer?: string, revision: string,
     *   recipients: {revision: string}}, root?: string}} params
     * @returns {Object<string,string>} Data key to file text.
     * @memberof UnderpostSecret
     */
    readWorkload({ deployId, env, version, root = './engine-private' }) {
      const { secret, patterns } = Underpost.secret.workloadConsumer({
        deployId,
        env,
        consumer: version.consumer ?? deployId,
        root,
      });
      const label = `${referenceOf(secret)}@${version.revision.slice(0, 12)}`;
      const { stdout: input } = safeRunGit(root, ['cat-file', 'blob', version.revision]);
      if (!/^sops:/m.test(input) || !/ENC\[AES256_GCM/.test(input))
        throw new Error(`[secret] the sealed environment ${label} is not encrypted`);
      const name = (input.match(/^\s{2,}name:\s*(\S+)/m) || [])[1];
      if (name !== secret.name) throw new Error(`[secret] ${label} names ${name}, not ${secret.name}`);
      const policy = safeRunGit(root, ['cat-file', 'blob', version.recipients.revision]).stdout;
      const sealed = Underpost.secret.manifestRecipients('', input);
      const missing = Underpost.secret.creationRecipients(policy).filter((recipient) => !sealed.includes(recipient));
      if (missing.length)
        throw new Error(
          `[secret] ${label} is not sealed to ${missing.length} recipients of the policy of its commit: ` +
            `seal it again (node bin secret setup --env ${env} --args workload=${deployId} --force), then commit`,
        );
      const data = Underpost.secret.decryptData('', { input });
      const allowed = new Set(
        Object.keys(data)
          .map((key) => key.replaceAll('__', '/'))
          .filter((path) => patterns.some((pattern) => pattern.test(path)))
          .map((path) => configItems([path])[0].key),
      );
      const foreign = Object.keys(data).filter((key) => !allowed.has(key));
      if (foreign.length)
        throw new Error(
          `[secret] ${referenceOf(secret)} carries keys outside its environment files: ${foreign.join(', ')}`,
        );
      return data;
    },

    /**
     * @method clusterAudit
     * @description Read-only evidence for the Secret gate, run on a control-plane node: the encryption providers the
     * kube-apiserver applies to Secrets, whether the stored Secrets of a namespace are encrypted in etcd, which service
     * accounts of the namespace may read Secrets, the audit log flags, every object that still reads the host Secret
     * `underpost-config` — live pods and controller revisions included ({@link secretConsumers}) — and every subject
     * a binding lets read Secrets ({@link secretReaders}). It reports provider types, counts, object and subject names
     * and verdicts; never a key, a Secret or an etcd value.
     * @param {object} params
     * @param {string} params.namespace - The workload namespace.
     * @param {string} [params.manifest] - The kube-apiserver static pod manifest.
     * @param {number} [params.sample=20] - How many Secrets of the namespace are read from etcd, by prefix only.
     * @param {(command: string, args: string[]) => {code: number, stdout: string}} [params.run]
     * @returns {{namespace: string, apiserver: object, encryption: object, etcd: object[], rbac: object[],
     *   consumers: object[]|null, secretReaders: object[]|null, verdicts: string[]}}
     * @memberof UnderpostSecret
     */
    clusterAudit({
      namespace,
      manifest = '/etc/kubernetes/manifests/kube-apiserver.yaml',
      sample = 20,
      run = (command, args) => runCommandSync(command, args, { silentOnError: true, disableLog: true }),
    }) {
      const report = { namespace, apiserver: {}, encryption: {}, etcd: [], rbac: [], verdicts: [] };
      if (!fs.existsSync(manifest)) {
        report.verdicts.push(
          `no kube-apiserver manifest at ${manifest}: run the audit as root on each control-plane node`,
        );
        return report;
      }
      const flags = fs.readFileSync(manifest, 'utf8').match(/--[a-z0-9-]+(=[^\s"']*)?/g) ?? [];
      const flag = (name) => {
        const found = flags.find((entry) => entry === `--${name}` || entry.startsWith(`--${name}=`));
        return found === undefined ? null : found.split('=').slice(1).join('=') || 'true';
      };
      const config = flag('encryption-provider-config');
      report.apiserver = {
        manifest,
        encryptionProviderConfig: config ?? '',
        automaticReload: flag('encryption-provider-config-automatic-reload') ?? 'false',
        auditPolicyFile: flag('audit-policy-file') ?? '',
        auditLogPath: flag('audit-log-path') ?? '',
      };
      if (!config)
        report.verdicts.push('no --encryption-provider-config: the identity provider stores Secrets unencrypted');
      else if (!fs.existsSync(config)) report.verdicts.push(`${config} is not readable on this node`);
      else {
        const document = yamlLoad(fs.readFileSync(config, 'utf8')) ?? {};
        const rule = (document.resources ?? []).find((entry) =>
          (entry.resources ?? []).some((resource) => ['secrets', '*.', '*.*'].includes(resource)),
        );
        const providers = (rule?.providers ?? []).map((provider) => Object.keys(provider)[0]);
        report.encryption = { kind: document.kind ?? '', providers, first: providers[0] ?? 'none' };
        if (!providers.length || providers[0] === 'identity')
          report.verdicts.push(
            `the first provider for Secrets is ${providers[0] ?? 'none'}: new Secrets are written unencrypted`,
          );
        if (providers[0] === 'kms') {
          const kms = rule.providers[0].kms ?? {};
          const socket = `${kms.endpoint ?? ''}`.replace(/^unix:\/\//, '');
          report.encryption.kms = {
            apiVersion: kms.apiVersion ?? 'v1',
            name: kms.name ?? '',
            endpoint: socket ? fs.existsSync(socket) : false,
          };
          if (!report.encryption.kms.endpoint) report.verdicts.push('the KMS plugin socket is absent on this node');
        }
      }
      if (!report.apiserver.auditLogPath)
        report.verdicts.push('no --audit-log-path: Secret reads and writes are not audited');
      const pods =
        `${run('kubectl', ['get', 'pods', '-n', 'kube-system', '-l', 'component=etcd', '-o', 'jsonpath={.items[*].metadata.name}']).stdout}`
          .split(/\s+/)
          .filter(Boolean);
      const etcdctl = (pod, args) =>
        run('kubectl', [
          'exec',
          '-n',
          'kube-system',
          pod,
          '--',
          'etcdctl',
          '--endpoints=https://127.0.0.1:2379',
          '--cacert=/etc/kubernetes/pki/etcd/ca.crt',
          '--cert=/etc/kubernetes/pki/etcd/healthcheck-client.crt',
          '--key=/etc/kubernetes/pki/etcd/healthcheck-client.key',
          ...args,
        ]);
      for (const pod of pods) {
        const keys = `${etcdctl(pod, ['get', '--prefix', '--keys-only', `/registry/secrets/${namespace}/`]).stdout}`
          .split('\n')
          .filter(Boolean);
        const providers = {};
        for (const key of keys.slice(0, sample)) {
          // Only the envelope prefix is read from the value; the value itself never leaves this function.
          const value = `${etcdctl(pod, ['get', key, '--print-value-only']).stdout}`;
          const provider = value.startsWith('k8s:enc:') ? value.split(':')[2] : 'identity';
          providers[provider] = (providers[provider] ?? 0) + 1;
        }
        report.etcd.push({ pod, secrets: keys.length, sampled: Math.min(keys.length, sample), providers });
        if (providers.identity)
          report.verdicts.push(
            `${providers.identity} sampled Secrets of ${namespace} are stored unencrypted in ${pod}`,
          );
      }
      if (!pods.length)
        report.verdicts.push('no etcd pod answered: check the stored Secrets on the etcd members by hand');
      const accounts =
        `${run('kubectl', ['get', 'serviceaccounts', '-n', namespace, '-o', 'jsonpath={.items[*].metadata.name}']).stdout}`
          .split(/\s+/)
          .filter(Boolean);
      for (const account of accounts) {
        const can = (verb) =>
          `${run('kubectl', ['auth', 'can-i', verb, 'secrets', '-n', namespace, `--as=system:serviceaccount:${namespace}:${account}`]).stdout}`.trim() ===
          'yes';
        const row = { serviceAccount: account, get: can('get'), list: can('list'), create: can('create') };
        report.rbac.push(row);
        if (row.get || row.list || row.create)
          report.verdicts.push(
            `${namespace}/${account} may ${['get', 'list', 'create'].filter((verb) => row[verb]).join(', ')} Secrets`,
          );
      }
      const workloads = run('kubectl', ['get', POD_SPEC_KINDS.join(','), '-A', '-o', 'json']);
      report.consumers =
        workloads.code === 0 ? secretConsumers(JSON.parse(workloads.stdout || '{}').items ?? []) : null;
      if (!report.consumers) report.verdicts.push('the workloads were not readable: no consumer inventory');
      else if (report.consumers.length)
        report.verdicts.push(
          `${report.consumers.length} workloads read ${UNDERPOST_CONFIG_SECRET}: it stays until none does`,
        );
      const rbac = run('kubectl', ['get', 'roles,clusterroles,rolebindings,clusterrolebindings', '-A', '-o', 'json']);
      const objects = rbac.code === 0 ? (JSON.parse(rbac.stdout || '{}').items ?? []) : null;
      report.secretReaders = objects
        ? secretReaders({
            roles: objects.filter(({ kind }) => ['Role', 'ClusterRole'].includes(kind)),
            bindings: objects.filter(({ kind }) => ['RoleBinding', 'ClusterRoleBinding'].includes(kind)),
          })
        : null;
      if (!report.secretReaders) report.verdicts.push('the RBAC objects were not readable: no Secret reader inventory');
      else
        for (const { subject, binding, scope } of report.secretReaders.filter(
          ({ scope: where }) => where === 'cluster',
        ))
          report.verdicts.push(`${subject} may read Secrets in every namespace through ${binding} (${scope})`);
      report.verdicts.push(
        'operator: confirm the backup, rotation and recovery of the encryption key and of etcd snapshots',
      );
      return report;
    },

    /**
     * @method liveData
     * @description The data of a live Secret, decoded in memory: what its consumers read.
     * @param {string} name
     * @param {string} namespace
     * @returns {{data:Object<string,string>, resourceVersion:string}|null} Null when it does not exist.
     * @memberof UnderpostSecret
     */
    liveData(name, namespace) {
      const source = shellExec(`kubectl get secret ${name} -n ${namespace} --ignore-not-found -o json`, {
        stdout: true,
        silent: true,
        silentOnError: true,
        disableLog: true,
      });
      if (!`${source || ''}`.trim()) return null;
      const secret = JSON.parse(source);
      return {
        data: Object.fromEntries(
          Object.entries(secret.data || {}).map(([key, value]) => [
            key,
            Buffer.from(`${value}`, 'base64').toString('utf8'),
          ]),
        ),
        resourceVersion: `${secret.metadata?.resourceVersion || ''}`,
      };
    },

    /**
     * @method list
     * @description Lists the encrypted manifests with their Age recipients. Reads only the plaintext `sops:`
     * block, so it needs no private key.
     * @memberof UnderpostSecret
     */
    list() {
      const manifests = Underpost.secret.manifests();
      if (manifests.length === 0) return logger.warn(`No encrypted manifests under ${SOPS_SECRETS_DIR}`);
      for (const { path } of manifests)
        console.log(
          `${labelOf(path)}${SOPS_MANIFEST_EXT}  ->  ${Underpost.secret.manifestRecipients(path).join(', ') || 'no age recipients'}`,
        );
    },

    /**
     * @method manifestRecipients
     * @description Extracts the Age recipients an encrypted manifest is sealed to, from its
     * plaintext `sops:` metadata block. Requires no private key.
     * @param {string} manifestPath - Path to the `.enc.yaml` manifest.
     * @param {string} [content] - The manifest text, when it is not read from the path.
     * @returns {Array<string>} Recipients that can decrypt the manifest.
     * @memberof UnderpostSecret
     */
    manifestRecipients(manifestPath, content = fs.readFileSync(manifestPath, 'utf8')) {
      return [...content.matchAll(/recipient:\s*(age1\S+)/g)].map((match) => match[1]);
    },

    /**
     * @method rotate
     * @description Re-keys every encrypted manifest onto a new Age recipient after key
     * compromise or scheduled rotation. Secret *values* are untouched: `sops updatekeys` only
     * re-wraps each file's data key, so no workload restart is needed. Requires a private key
     * that can still decrypt, so rotation must run before the outgoing key is destroyed.
     *
     * Additive by default (the outgoing recipient keeps working, which is what a scheduled
     * rotation wants). `options.pruneRecipients` makes the new recipient the only one, which is
     * what a compromise wants — and which also revokes every *other* operator and CI/CD key in
     * the rule, so it additionally requires `options.force` after showing exactly what is lost.
     * @param {string} recipient - Incoming `age1…` public recipient.
     * @param {object} [options={}] - Rotation options.
     * @param {boolean} [options.pruneRecipients=false] - Drop all existing recipients.
     * @param {Array<string>|string} [options.keepRecipients] - Recipients to retain while pruning
     *   (e.g. the CI/CD key), as an array or comma-separated list.
     * @param {boolean} [options.force=false] - Confirm an irreversible prune.
     * @param {boolean} [options.dryRun=false] - Report the plan without rewriting anything.
     * @returns {{recipients: Array<string>, revoked: Array<string>, rekeyed: number}} Outcome.
     * @memberof UnderpostSecret
     */
    rotateRecipient(recipient, options = {}) {
      if (!recipient) throw new Error('Rotation requires --args recipient=<age-public-key>');
      if (!/^age1[0-9a-z]{20,}$/.test(recipient))
        throw new Error(`Not a valid Age public recipient: ${recipient} (expected age1…)`);

      Underpost.secret.assertTooling(['sops']);
      const keyFile = Underpost.secret.assertKeyFile();

      const confPath = `${SOPS_SECRETS_DIR}/.sops.yaml`;
      if (!fs.existsSync(confPath))
        throw new Error(`Missing creation rules: ${confPath} (run: underpost secret setup)`);

      // `--args` itself splits on commas, so a multi-recipient keep list cannot use one. Pipe,
      // semicolon and whitespace all separate here, and a comma still works for a direct caller.
      const keep = (
        Array.isArray(options.keepRecipients)
          ? options.keepRecipients
          : `${options.keepRecipients || ''}`.split(/[,|;\s]+/)
      )
        .map((value) => value.trim())
        .filter(Boolean);
      const current = Underpost.secret.creationRecipients();
      const next = options.pruneRecipients ? [...new Set([recipient, ...keep])] : [...new Set([...current, recipient])];
      const revoked = current.filter((existing) => !next.includes(existing));
      const manifests = Underpost.secret.manifests();
      // `updatekeys` re-wraps each data key, which means decrypting it first. A host that cannot
      // read the store cannot rotate it, dry run included — reporting a plan that can never run
      // is what sends an operator down the wrong remedy.
      Underpost.secret.assertDecryptable(manifests.map(({ path }) => path));

      if (options.dryRun) {
        logger.info('Rotation plan (dry run)', { from: current, to: next, revoked, manifests: manifests.length });
        if (revoked.length)
          logger.warn(
            `${revoked.length} recipient(s) would permanently lose access. Confirm none is a CI/CD or ` +
              `co-operator key before re-running with --force.`,
            { revoked },
          );
        return { recipients: next, revoked, rekeyed: 0 };
      }

      // A prune revokes every recipient not explicitly retained — including CI/CD keys the
      // operator may not have in mind. Irreversible for anyone holding only a revoked key, so it
      // is gated behind an explicit confirmation that has to be made after seeing the list.
      if (revoked.length && !options.force)
        throw new Error(
          `Refusing to revoke ${revoked.length} recipient(s) without --force: ${revoked.join(', ')}. ` +
            `Review with --dry-run, retain any CI/CD key via --keep-recipients <age1…>, then re-run with --force.`,
        );

      Underpost.secret.writeCreationRecipients(next);
      for (const manifest of manifests) {
        // `updatekeys` decrypts the data key with a held private key and re-wraps it for the
        // recipients now in `.sops.yaml`. disableLog keeps the key path out of the log stream.
        shellExec(
          `bash -c 'set -o pipefail; SOPS_AGE_KEY_FILE="${keyFile}" ` +
            `sops --config "${confPath}" updatekeys --yes "${manifest.path}"'`,
          { disableLog: true, silent: true },
        );
        // updatekeys is a no-op when it decides nothing changed, and its exit code does not
        // distinguish that from a successful re-key. Confirm against the file itself, so a
        // rotation can never be reported as done while a manifest stays on the old recipient.
        const sealed = Underpost.secret.manifestRecipients(manifest.path);
        if (!sealed.includes(recipient))
          throw new Error(
            `${manifest.path} is still sealed to ${sealed.join(', ') || 'no recipients'} after updatekeys; ` +
              `expected ${recipient}. Rotation aborted with the store partially re-keyed — re-run once resolved.`,
          );
        logger.info(`Re-keyed ${labelOf(manifest.path)}`);
      }

      logger.info(`Rotated ${manifests.length} manifest(s)`, { recipients: next, revoked });
      if (revoked.length)
        logger.warn(
          `Revoked ${revoked.length} recipient(s); those keys can no longer decrypt any manifest. ` +
            `Every host applying these secrets now needs a private key for one of: ${next.join(', ')}.`,
          { revoked },
        );
      return { recipients: next, revoked, rekeyed: manifests.length };
    },

    /**
     * @method githubTargetFactory
     * @description Resolves where GitHub Actions secrets are written: the account type, the
     * owner every derived repository name resolves under, the level the writes land at, and the
     * credential `gh` runs under.
     *
     * `GITHUB_TARGET_TYPE` selects `user` or `org`, and the owner follows it: `GITHUB_USERNAME`
     * (after the owner of `ENGINE_SRC_REPO`, so a node keeps addressing the fleet it was
     * provisioned from) or `GITHUB_ORG_NAME`. An explicit `owner` overrides both.
     * `GITHUB_SECRET_TOKEN` is the PAT the writes authenticate with — `repo` scope, plus
     * `admin:org` for organization secrets; unset, `gh` uses the account `gh auth login` stored.
     *
     * `level` is where a value lands. `repo` writes each repository's own secret and works for
     * both account types. `org` writes one organization secret visible to the resolved
     * repositories; it needs an organization, and a free organization cannot share it with its
     * private repositories.
     * @param {object} [options={}] - Resolution options.
     * @param {string} [options.target] - `user` or `org`; `GITHUB_TARGET_TYPE` otherwise.
     * @param {string} [options.owner] - Explicit owner.
     * @param {string} [options.level] - `repo` or `org`; `repo` otherwise.
     * @returns {{type: string, owner: string, level: string, token: string}} The target.
     * @memberof UnderpostSecret
     */
    githubTargetFactory(options = {}) {
      const read = (key) => `${process.env[key] ?? ''}`.trim();
      const type = (`${options.target ?? ''}`.trim() || read(GITHUB_TARGET_ENV.type) || 'user').toLowerCase();
      if (!GITHUB_TARGET_TYPES.includes(type))
        throw new Error(`[secret] unknown GitHub target type '${type}'; expected ${GITHUB_TARGET_TYPES.join(' or ')}`);
      const level = (`${options.level ?? ''}`.trim() || 'repo').toLowerCase();
      if (!GITHUB_SECRET_LEVELS.includes(level))
        throw new Error(`[secret] unknown secret level '${level}'; expected ${GITHUB_SECRET_LEVELS.join(' or ')}`);
      if (level === 'org' && type !== 'org')
        throw new Error(`[secret] an organization secret needs ${GITHUB_TARGET_ENV.type}=org or --args target=org`);
      const envSource = read('ENGINE_SRC_REPO');
      const owner =
        `${options.owner ?? ''}`.trim() ||
        (type === 'org'
          ? read(GITHUB_TARGET_ENV.org)
          : (envSource.includes('/') ? envSource.split('/')[0] : '') || read(GITHUB_TARGET_ENV.user) || 'underpostnet');
      if (!owner)
        throw new Error(
          `[secret] ${GITHUB_TARGET_ENV.type}=org needs ${GITHUB_TARGET_ENV.org}, or --args owner=<organization>`,
        );
      return { type, owner, level, token: read(GITHUB_TARGET_ENV.token) };
    },

    /**
     * @method ghEnvFactory
     * @description The environment `gh` runs under. `GITHUB_SECRET_TOKEN` travels as `GH_TOKEN`,
     * so the writes authenticate as the credential chosen for them rather than as whatever token
     * the shell exports.
     * @param {{token?: string}} [target={}] - Resolved target.
     * @returns {NodeJS.ProcessEnv} Child environment.
     * @memberof UnderpostSecret
     */
    ghEnvFactory(target = {}) {
      return target.token ? { ...process.env, GH_TOKEN: target.token } : process.env;
    },

    /**
     * @method actionsSecretTargets
     * @description Resolves every GitHub repository that carries a deploy's Actions secrets:
     * the private configuration repository its conf lives in, and the engine source
     * repositories it deploys from — production and test, which are one deploy under two names.
     *
     * Naming is delegated to {@link UnderpostRepository} rather than re-derived here, so a
     * rotation targets exactly the repositories `run pull` and `deploy/lib/host.sh` resolve for
     * the same deploy. Any reference naming it works — `dd-cyberia`, `engine-cyberia`,
     * `engine-cyberia-private`, `engine-cyberia-config-private` or a clone URL — because they all reduce to
     * the one conf id.
     *
     * Each deploy contributes its private conf repository, its production and test engine sources,
     * its `engine-ghpkg-<conf-id>` package mirror, and every `metadata.repository` its
     * `conf.instances.json` declares — an instance is a separate product with its own workflows
     * reading the same secrets. Derived names that do not exist are dropped by the reachability
     * probe, so no separate existence check is needed here.
     *
     * Every name resolves under the owner {@link githubTargetFactory} chose. Under an
     * organization target a declared slug — an instance repository, `ENGINE_SRC_REPO` — is
     * re-owned too: the organization mirrors carry the same repository names, and a write that
     * followed the declared owner would land on the account being migrated away from.
     *
     * `all` covers every deploy of `engine-private/deploy/dd.routes`. `template` is a name of its own,
     * usable alone or in a list: the template lineage carries no conf id, so it resolves to
     * the repositories of `TEMPLATE_REPOS`. The union is deduplicated: deploys share repositories, and one listed
     * twice would be written twice.
     *
     * `repos` alone names the exact targets: nothing is derived beside it. With a deploy id or `all`, it adds to them.
     * @param {object} [options={}] - Resolution options.
     * @param {string} [options.deployId] - Deploy id, any repository reference naming it, a list
     *   separated by `|`, `;` or whitespace, or `template` for the template lineage. Falls back to
     *   `ENGINE_SRC_REPO`, then the monorepo pair, when `repos` names no target.
     * @param {boolean} [options.all] - Every deploy of `engine-private/deploy/dd.routes`.
     * @param {string} [options.owner] - GitHub owner; see {@link githubTargetFactory}.
     * @param {string} [options.target] - Account type; see {@link githubTargetFactory}.
     * @param {string} [options.repos] - Targets separated by `|`, `;` or whitespace — `--args` itself splits on
     *   commas, so a list there cannot use one. Taken as written.
     * @returns {Array<string>} Deduplicated `owner/repo` slugs, private configuration first.
     * @throws {Error} On an unknown deploy, or `all` with a deploy id.
     * @memberof UnderpostSecret
     */
    actionsSecretTargets(options = {}) {
      const { type, owner } = Underpost.secret.githubTargetFactory(options);
      const listed = `${options.repos ?? ''}`.split(/[,|;\s]+/).filter(Boolean);
      // `|`, `;` or whitespace separate a list, because `--args` has already claimed the comma.
      const named = `${options.deployId ?? ''}`.split(/[,|;\s]+/).filter(Boolean);
      const exact = listed.length > 0 && named.length === 0 && !options.all;
      const envSource = exact ? '' : `${process.env.ENGINE_SRC_REPO ?? ''}`.trim();
      const references = options.all
        ? selectDeployIds({ deployList: named.join(','), all: true })
        : named.length > 0
          ? named
          : [envSource].filter(Boolean);
      assertDeployIds(
        named
          .filter((reference) => reference !== TEMPLATE_ALIAS)
          .map(Underpost.repo.confIdFactory)
          .filter(Boolean)
          .map((confId) => `dd-${confId}`),
      );
      if (options.all && readDeployRoutes().length === 0)
        logger.warn(
          `No deploy ids in ./engine-private/deploy/dd.routes: the rotation covers ${references.join(', ')} only. ` +
            `Check out engine-private, or name the deploys with --args "deploy-id=dd-one|dd-two".`,
        );
      const reowned = (slug) => (type === 'org' && slug ? `${owner}/${slug.split('/').pop()}` : slug);
      const candidates = [];
      // Unioned and deduplicated: deploys share repositories (every one of them pairs with the
      // same engine-private when ENGINE_SRC_PRIVATE_REPO names it), and a repository listed twice
      // would be written twice.
      for (const reference of references.length > 0 || exact ? references : ['']) {
        if (reference === TEMPLATE_ALIAS) {
          candidates.push(...TEMPLATE_REPOS.map((repo) => `${owner}/${repo}`));
          continue;
        }
        const confId = Underpost.repo.confIdFactory(reference);
        const source = `${owner}/${Underpost.repo.engineSourceRepoFactory(confId)}`;
        const ghpkg = Underpost.repo.ghpkgRepoFactory(confId);
        candidates.push(
          // Paired off the source rather than named on its own, so the conf repository and the
          // engine it configures can never be resolved apart.
          Underpost.repo.enginePairFactory({ engine: source, account: owner }).enginePrivate,
          source,
          `${owner}/${Underpost.repo.engineSourceRepoFactory(confId, 'private')}`,
          // The ghpkg mirror and the instance repositories run their own workflows against the
          // same secrets, so a rotation that skipped them would leave half the deploy behind.
          ...(ghpkg ? [`${owner}/${ghpkg}`] : []),
          ...(confId ? Underpost.repo.instanceRepos(`dd-${confId}`).map(reowned) : []),
        );
      }
      candidates.push(
        exact ? '' : reowned(`${process.env.ENGINE_SRC_PRIVATE_REPO ?? ''}`.trim()),
        reowned(envSource),
        ...listed,
      );
      const targets = [];
      for (const candidate of candidates.filter(Boolean)) {
        let slug;
        try {
          slug = Underpost.repo.repoSlugFactory(candidate);
        } catch (error) {
          // One malformed extra target must not take down the rotation of the resolvable ones.
          logger.warn(`Ignoring unresolvable rotation target: ${candidate}`, { error: error.message });
          continue;
        }
        if (!targets.includes(slug)) targets.push(slug);
      }
      return targets;
    },

    /**
     * @method plannedSecretSource
     * @description Names the source a key's value would come from, without reading, prompting
     * for or consuming anything. Pure, so `--dry-run` can report the plan truthfully.
     *
     * Sources, in order: `--args value=`, piped stdin, the key's own environment variable, the
     * host configuration (`engine-private/deploy/scopes/*.env.<env>`), then a no-echo terminal
     * prompt. `source=host` pins the host configuration, so automation cannot take a stale
     * export by mistake.
     * @param {string} key - Secret name.
     * @param {object} [options={}] - Rotation options.
     * @param {string} [options.value] - Value supplied through `--args value=`.
     * @param {string} [options.source] - `host` to read the host configuration only.
     * @param {Object<string, string>} [hostValues={}] - The host configuration.
     * @returns {string} Human-readable source name.
     * @memberof UnderpostSecret
     */
    plannedSecretSource(key, options = {}, hostValues = {}) {
      const hostValue = `${hostValues[key] ?? ''}`.trim();
      if (options.source === 'host')
        return hostValue ? 'host configuration' : '(unavailable: not in the host configuration)';
      if (`${options.value ?? ''}`.trim()) return '--args value';
      if (stdinIsRedirected()) return 'piped stdin';
      if (`${process.env[key] ?? ''}`.trim()) return `${key} environment`;
      if (hostValue) return 'host configuration';
      return process.stdin.isTTY ? 'interactive prompt' : '(unavailable: no value, nothing piped, no terminal)';
    },

    /**
     * @method probeActionsSecretTargets
     * @description Splits resolved targets into those the `gh` credential can actually reach
     * and those it cannot, without writing anything.
     *
     * A deploy does not necessarily own every repository its naming implies — a test source repo
     * often does not exist — so this is what keeps a fleet fan-out from aborting on the first
     * absent one, and what lets `--dry-run` report the real target set rather than the derived one.
     * @param {Array<string>} targets - `owner/repo` slugs.
     * @param {{token?: string}} [target={}] - Resolved target, for the credential.
     * @returns {{reachable: Array<string>, unreachable: Array<string>}} The split.
     * @memberof UnderpostSecret
     */
    probeActionsSecretTargets(targets = [], target = {}) {
      const reachable = [];
      const unreachable = [];
      for (const repo of targets) {
        const view = shellExec(`gh repo view "${repo}" --json nameWithOwner,viewerPermission`, {
          stdout: true,
          silent: true,
          silentOnError: true,
          disableLog: true,
          env: Underpost.secret.ghEnvFactory(target),
        });
        if (`${view}`.trim()) reachable.push(repo);
        else {
          unreachable.push(repo);
          logger.warn(`${repo} does not resolve with the current gh credential; skipping.`);
        }
      }
      return { reachable, unreachable };
    },

    /**
     * @method stageActionsSecret
     * @description Materializes one value onto tmpfs at mode 600 — the single source the GitHub
     * write and, for `GIT_AUTH_TOKEN`, the manifest write read from.
     *
     * The value never travels as a command argument: `gh secret set` takes it on stdin and the
     * manifest is built by Node, so it reaches neither the process table nor the command log. An
     * interactive prompt writes straight into the staged file for the same reason — captured
     * stdout is logged, a file is not.
     *
     * Sources are the ones {@link plannedSecretSource} names, in that order. Piping is the one
     * that keeps a value out of both the process table and the shell history; the host
     * configuration is the one automation reads, because it is the durable record.
     * @param {string} stagePath - tmpfs path to write the value to.
     * @param {string} key - Secret name.
     * @param {object} [options={}] - Value sources; see {@link plannedSecretSource}.
     * @param {Object<string, string>} [hostValues={}] - The host configuration.
     * @returns {{value: string, source: string}} The staged value and where it came from.
     * @memberof UnderpostSecret
     */
    stageActionsSecret(stagePath, key, options = {}, hostValues = {}) {
      // `GITHUB_TOKEN` is deliberately not a source: it is the credential `gh` authenticates
      // *with*, which during a rotation is the outgoing token. Reading it here would re-set the
      // value being replaced and report a rotation that never happened.
      const provided = `${options.value ?? ''}`.trim();
      const inherited = `${process.env[key] ?? ''}`.trim();
      const hostValue = `${hostValues[key] ?? ''}`.trim();
      let source;
      if (options.source === 'host') {
        if (!hostValue)
          throw new Error(
            `[secret] ${key} is not in the host configuration (${Underpost.host.sourceLabel(options.env)})`,
          );
        writeStageFileSync(stagePath, hostValue);
        source = 'host configuration';
      } else if (provided) {
        writeStageFileSync(stagePath, provided);
        source = '--args value';
      } else if (stdinIsRedirected()) {
        // Ahead of the environment: a pipe is what the operator chose for this run, while the
        // environment may be an inherited export still holding the outgoing value.
        writeStageFileSync(stagePath, fs.readFileSync(0, 'utf8'));
        source = 'piped stdin';
      } else if (inherited) {
        writeStageFileSync(stagePath, inherited);
        source = `${key} environment`;
      } else if (hostValue) {
        writeStageFileSync(stagePath, hostValue);
        source = 'host configuration';
      } else {
        if (!process.stdin.isTTY)
          throw new Error(
            `[secret] rotate needs a value for ${key}: pipe it in ` +
              `(printf %s "$VALUE" | node bin secret rotate …), pass --args value=<value>, export ${key}, ` +
              `declare it in the host configuration with --args source=host, or run this from a terminal to be prompted.`,
          );
        // Created empty first so the file exists at mode 600 before anything is read into it.
        writeStageFileSync(stagePath, '');
        shellExec(
          `bash -c 'set -o pipefail; umask 077; read -rsp "New ${key}: " value </dev/tty; ` +
            `echo >/dev/tty; printf %s "$value" > "${stagePath}"'`,
          { disableLog: true },
        );
        source = 'interactive prompt';
      }

      const raw = fs.readFileSync(stagePath, 'utf8');
      const value = raw.replace(/\r?\n$/, '');
      if (!value) throw new Error(`[secret] the value for ${key} is empty`);
      if (value !== raw) writeStageFileSync(stagePath, value);
      ACTIONS_SECRET_POLICIES[key]?.validate?.(value);
      return { value, source };
    },

    /**
     * @method writeActionsSecret
     * @description Writes one staged value to GitHub. At the `repo` level every repository gets
     * its own secret. At the `org` level the organization's repositories share one organization
     * secret whose visibility is exactly that set, and a repository under another owner still
     * gets its own — an instance declared outside the organization is not left behind.
     *
     * The value arrives on stdin from the staged file, never as an argument, and the command is
     * kept out of the log.
     * @param {object} params - Write parameters.
     * @param {string} params.key - Secret name.
     * @param {string} params.stagePath - tmpfs file holding the value.
     * @param {{owner: string, level: string, token?: string}} params.target - Resolved target.
     * @param {Array<string>} params.repos - Reachable `owner/repo` slugs.
     * @returns {{written: Array<string>, failed: Array<string>}} Repositories covered and not.
     * @memberof UnderpostSecret
     */
    writeActionsSecret({ key, stagePath, target, repos }) {
      const env = Underpost.secret.ghEnvFactory(target);
      const written = [];
      const failed = [];
      const write = (scope, covered) => {
        try {
          shellExec(`bash -c 'set -o pipefail; gh secret set ${key} ${scope} < "${stagePath}"'`, {
            silent: true,
            disableLog: true,
            env,
          });
          written.push(...covered);
          logger.info(`${key} set on ${covered.join(', ')}`);
        } catch (error) {
          failed.push(...covered);
          logger.error(`${key} could not be set on ${covered.join(', ')}`, { error: error.message });
        }
      };
      const shared = target.level === 'org' ? repos.filter((slug) => slug.split('/')[0] === target.owner) : [];
      if (shared.length > 0)
        write(
          `--org "${target.owner}" --visibility selected --repos "${shared.map((slug) => slug.split('/')[1]).join(',')}"`,
          shared,
        );
      for (const repo of repos.filter((slug) => !shared.includes(slug))) write(`--repo "${repo}"`, [repo]);
      return { written, failed };
    },

    /**
     * @method writeGitAuthTokenManifest
     * @description Mirrors the token in the external scope of the store, replacing the stored manifest. The
     * data key keeps the `GIT_AUTH_TOKEN` spelling.
     * @param {string} token - The token to store.
     * @returns {string} The encrypted manifest.
     * @memberof UnderpostSecret
     */
    writeGitAuthTokenManifest(token) {
      return Underpost.secret.seal({
        path: GIT_AUTH_TOKEN_MIRROR,
        name: GIT_AUTH_TOKEN_SECRET,
        data: { [GIT_AUTH_TOKEN_KEY]: token },
        force: true,
      });
    },

    /**
     * @method rotateActionsSecrets
     * @description Writes one or more GitHub Actions secrets to every repository a deploy
     * authenticates with, under a user account or an organization, and records `GIT_AUTH_TOKEN`
     * in the encrypted store when it is mirrored there.
     *
     * GitHub is written first and the store second, because a credential is only real once
     * GitHub holds it: a store that leads GitHub records a value no workflow can use, while a
     * GitHub that leads the store converges on the next run. Every write is idempotent, so a run
     * that failed part way is re-runnable with the same values.
     *
     * A target that does not resolve is reported and skipped rather than aborting the rotation —
     * a deploy does not necessarily own every repository its naming implies, and a missing test
     * source repo must not leave the private conf repo un-rotated. A target that resolves but
     * fails to write is collected and raised at the end, after the repositories that did succeed
     * are on record.
     *
     * Usage:
     *   node bin secret rotate --args "secret=GIT_AUTH_TOKEN,value=<new>,deploy-id=dd-cyberia"
     *   node bin secret rotate --args "secret=GIT_AUTH_TOKEN,all=true" --dry-run   # whole fleet
     *   node bin secret rotate --args "secret=SOCKET_CLI_API_TOKEN|SOCKET_CLI_ORG_SLUG|NPM_TOKEN,source=host,all=true"
     *   node bin secret rotate --args "secret=NPM_TOKEN,source=host,target=org,level=org,deploy-id=template"
     *   node bin secret rotate --args "secret=GIT_AUTH_TOKEN,store=true"
     * @param {object} [options={}] - Rotation options.
     * @param {string} [options.keys] - Secret names, separated by `|`, `;` or whitespace.
     * @param {string} [options.value] - The value, for a single key. When omitted: piped stdin,
     *   then the key's environment variable, then the host configuration, then a no-echo prompt.
     * @param {string} [options.source] - `host` reads the host configuration only.
     * @param {string} [options.env='production'] - Environment the host configuration is read for.
     * @param {string} [options.deployId] - Deploy id, a list separated by `|`, `;` or whitespace,
     *   or `template`.
     * @param {boolean} [options.all] - Every deploy of `engine-private/deploy/dd.routes`.
     * @param {string} [options.target] - `user` or `org`; see {@link githubTargetFactory}.
     * @param {string} [options.owner] - GitHub owner for the resolved repository names.
     * @param {string} [options.level] - `repo` or `org`; see {@link githubTargetFactory}.
     * @param {string} [options.repos] - `owner/repo` targets, separated by `|`, `;` or space: the exact targets when no
     *   deploy is named, else added to them.
     * @param {boolean} [options.store=false] - Mirror `GIT_AUTH_TOKEN` into the external scope of the store
     *   even when no mirror exists yet. An existing mirror is always updated; it is never applied to a cluster.
     * @param {boolean} [options.dryRun=false] - Report the plan without contacting GitHub,
     *   prompting, or writing anything.
     * @returns {{target: object, keys: Array<string>, targets: Array<string>,
     *   written: Object<string, Array<string>>, unreachable: Array<string>,
     *   failed: Object<string, Array<string>>, sources: Object<string, string>, manifest: string,
     *   store: boolean}} Outcome.
     * @memberof UnderpostSecret
     */
    rotateActionsSecrets(options = {}) {
      const keys = [...new Set(parseDomainList(options.keys).map((key) => key.toUpperCase()))];
      if (keys.length === 0) throw new Error('[secret] rotate needs at least one secret name in --args secret=');
      const invalid = keys.filter((key) => !/^(?!GITHUB_)[A-Z_][A-Z0-9_]*$/.test(key));
      if (invalid.length > 0)
        throw new Error(
          `[secret] ${invalid.join(', ')} cannot name a GitHub Actions secret: letters, digits and underscores ` +
            `only, and the GITHUB_ prefix is reserved by GitHub.`,
        );
      const target = Underpost.secret.githubTargetFactory(options);
      const targets = Underpost.secret.actionsSecretTargets(options);
      if (targets.length === 0)
        throw new Error(
          `[secret] no repository resolved for ${keys.join(', ')}. Name the deploy with ` +
            `--args deploy-id=<id>, or the repositories with --args "repos=owner/repo|owner/other".`,
        );
      if (keys.length > 1 && (`${options.value ?? ''}`.trim() || stdinIsRedirected()))
        throw new Error(
          `[secret] --args value= and piped stdin carry one value; with ${keys.length} keys read the ` +
            `environment or the host configuration (--args source=host).`,
        );
      const hostValues = Underpost.host.read(options.env || 'production');
      const mirrorsToken = keys.includes(GIT_AUTH_TOKEN_KEY);
      const stored = mirrorsToken && fs.existsSync(GIT_AUTH_TOKEN_MIRROR);
      const store = mirrorsToken && (stored || options.store === true || `${options.store}` === 'true');
      const ghReady = Underpost.secret.hasBinary('gh');
      const ghEnv = Underpost.secret.ghEnvFactory(target);
      // Advisory, not a gate: `gh auth status` also exits non-zero for a logged-in account whose
      // token merely lacks an optional scope. Reachability of the targets is the real
      // precondition, so this is captured to explain a failure rather than to cause one.
      const ghAuth = ghReady
        ? shellExec(`gh auth status 2>&1`, { silent: true, silentOnError: true, disableLog: true, env: ghEnv })
        : null;
      const ghAuthenticated = ghAuth?.code === 0;
      const ghAuthOutput = `${ghAuth?.stdout ?? ''}`.trim() || '(no output)';
      // gh prefers GH_TOKEN/GITHUB_TOKEN over the account `gh auth login` stored, and this engine's
      // own host store exports GITHUB_TOKEN — so a stale one silently shadows a working login and
      // every probe fails against a credential the operator never chose. An explicit
      // GITHUB_SECRET_TOKEN is that choice, so nothing shadows it.
      const shadowing = target.token
        ? []
        : ['GH_TOKEN', 'GITHUB_TOKEN'].filter((key) => `${process.env[key] ?? ''}`.trim());
      const sources = Object.fromEntries(
        keys.map((key) => [key, Underpost.secret.plannedSecretSource(key, options, hostValues)]),
      );
      // Rendered as lines rather than keyed by secret name: the log redactor blanks any field
      // whose name carries "token", which would hide the very labels the operator reads.
      const lines = (byKey) => keys.map((key) => `${key} <- ${[].concat(byKey[key] ?? []).join(', ')}`);
      const where = {
        type: target.type,
        owner: target.owner,
        level: target.level,
        via: target.token ? GITHUB_TARGET_ENV.token : 'gh auth login',
      };

      if (options.dryRun) {
        // Probing is a read, so the plan reports the targets that actually exist rather than the
        // ones the naming derived. Nothing is prompted for or written.
        const probed = ghReady ? Underpost.secret.probeActionsSecretTargets(targets, target) : null;
        logger.info(`[dry-run] Actions secret rotation plan`, {
          keys,
          target: where,
          targets,
          wouldWrite: probed ? probed.reachable : '(not probed)',
          unreachable: probed ? probed.unreachable : '(not probed)',
          from: lines(sources),
          gh: ghReady ? (ghAuthenticated ? 'authenticated' : 'not authenticated') : 'missing',
          manifest: store ? GIT_AUTH_TOKEN_MIRROR : '(store untouched)',
          storedManifest: stored,
        });
        if (!ghReady) logger.warn('gh is not on PATH; this plan cannot run until the GitHub CLI is installed.');
        else if (!ghAuthenticated)
          logger.warn('gh is not authenticated, so no target could be probed. Run `gh auth login`.');
        return {
          target,
          keys,
          targets,
          written: {},
          unreachable: probed ? probed.unreachable : [],
          failed: {},
          sources,
          manifest: '',
          store,
        };
      }

      if (!ghReady)
        throw new Error(
          `gh not found in PATH. Install the GitHub CLI (https://cli.github.com), then authenticate it with ` +
            `\`gh auth login\` or set ${GITHUB_TARGET_ENV.token} before rotating ${keys.join(', ')}.`,
        );
      if (!ghAuthenticated)
        logger.warn(`\`gh auth status\` exited non-zero; continuing if the targets are reachable.`, {
          status: ghAuthOutput,
        });

      // Probed before any value is staged: nothing can be written to an unreachable set, and
      // prompting for a credential that has nowhere to go wastes the operator's paste.
      const probed = Underpost.secret.probeActionsSecretTargets(targets, target);
      if (probed.reachable.length === 0)
        throw new Error(
          `None of the ${targets.length} target(s) is reachable with the current gh credential, so ` +
            `${keys.join(', ')} was not rotated and nothing was written. Writing an Actions secret ` +
            `needs the \`repo\` scope and admin on each repository` +
            `${target.level === 'org' ? ', and \`admin:org\` for an organization secret' : ''}.\n` +
            `Targets: ${targets.join(', ')}\n` +
            (shadowing.length
              ? `${shadowing.join(' and ')} is set here, and gh uses it in preference to the account ` +
                `\`gh auth login\` stored. If gh calls it invalid below, run \`unset ` +
                `${shadowing.join(' ')}\`, or set ${GITHUB_TARGET_ENV.token}, and try again.\n`
              : '') +
            `\`gh auth status\` reports:\n${ghAuthOutput}`,
        );

      stageDirSync(ACTIONS_SECRET_STAGE_DIR);
      const written = {};
      const failed = {};
      const unreachable = probed.unreachable;
      let manifest = '';
      try {
        for (const key of keys) {
          const stagePath = `${ACTIONS_SECRET_STAGE_DIR}/${key}`;
          const staged = Underpost.secret.stageActionsSecret(stagePath, key, options, hostValues);
          sources[key] = staged.source;
          logger.info(`Rotating ${key}`, { targets: probed.reachable, target: where, from: staged.source });
          const outcome = Underpost.secret.writeActionsSecret({ key, stagePath, target, repos: probed.reachable });
          written[key] = outcome.written;
          failed[key] = outcome.failed;

          if (key === GIT_AUTH_TOKEN_KEY && outcome.written.length > 0) {
            if (store) manifest = Underpost.secret.writeGitAuthTokenManifest(staged.value);
            else
              logger.info(
                `No ${labelOf(GIT_AUTH_TOKEN_MIRROR)} mirror; the store was left untouched. ` +
                  'Pass --args store=true to mirror this token into it.',
              );
          }
        }
      } finally {
        shellExec(`shred -u "${ACTIONS_SECRET_STAGE_DIR}"/* 2>/dev/null || rm -f "${ACTIONS_SECRET_STAGE_DIR}"/*`, {
          silentOnError: true,
          silent: true,
          disableLog: true,
        });
        fs.removeSync(ACTIONS_SECRET_STAGE_DIR);
      }

      const report = { target, keys, targets, written, unreachable, failed, sources, manifest, store };
      const unwritten = keys.filter((key) => written[key].length === 0);
      if (unwritten.length > 0)
        throw new Error(
          `${unwritten.join(', ')} could not be written to any of the ${probed.reachable.length} reachable ` +
            `target(s): ${probed.reachable.join(', ')}.` +
            (mirrorsToken
              ? ` The encrypted store was left untouched, so it still records the credential GitHub is running on.`
              : ''),
        );
      const split = keys.filter((key) => failed[key].length > 0);
      if (split.length > 0)
        throw new Error(
          split
            .map((key) => `${key} was rotated on ${written[key].join(', ')} but failed on ${failed[key].join(', ')}.`)
            .join(' ') +
            ` Those repositories still hold the previous value, so the fleet is split across two credentials. ` +
            `Re-run once resolved: every target is written again, so the fleet converges on one value either way.`,
        );
      logger.info(`Actions secret rotation complete`, {
        target: where,
        targets,
        written: lines(written),
        unreachable,
        manifest,
        store,
        from: lines(sources),
      });
      return report;
    },

    /**
     * @method purge
     * @description Removes one Secret: deletes it from the namespace of its resource and takes its manifest
     * out of the store of the environment, archived under `.archive/` unless `force` deletes it. A resource
     * the environment still stores stops at its next {@link UnderpostSecret.provide} until the manifest
     * returns or the resource takes another source; the purge reports it.
     * @param {{resource:string, id:string, name:string}} secret
     * @param {{environment?:string, force?:boolean, dryRun?:boolean}} [options]
     * @returns {{deleted:boolean, archived:string}}
     * @memberof UnderpostSecret
     */
    purge(secret, { environment = 'production', force = false, dryRun = false } = {}) {
      const namespace = Underpost.namespace.of(secret.resource, { environment });
      const path = Underpost.secret.manifestPath(secret, environment);
      const source = Underpost.namespace.secretSource({ resource: secret.resource, environment });
      if (dryRun) {
        logger.info('Purge plan (dry run)', {
          secret: `${namespace}/${secret.name}`,
          manifest: fs.existsSync(path) ? labelOf(path) : 'absent',
          disposition: force ? 'delete' : 'archive',
          source,
        });
        return { deleted: false, archived: '' };
      }
      assertSecretAdministration(environment, 'secret clean');
      shellExec(`kubectl delete secret ${secret.name} -n ${namespace} --ignore-not-found`);
      let archived = '';
      if (!fs.existsSync(path)) logger.warn(`No encrypted manifest to remove at ${path}`);
      else if (force) {
        fs.removeSync(path);
        logger.warn(`Deleted ${path}`);
      } else {
        archived = `${SOPS_ARCHIVE_DIR}/${labelOf(path)}.${new Date().toISOString().replace(/[:.]/g, '-')}${SOPS_MANIFEST_EXT}`;
        fs.moveSync(path, archived);
        logger.info(`Archived ${path} -> ${archived}`);
      }
      if (STORED_SOURCES.includes(source))
        logger.warn(
          `${environment} takes the Secrets of ${secret.resource} from the store: the next install stops until ` +
            `${referenceOf(secret)} is stored again, or conf.cluster.json gives ${secret.resource} another source`,
        );
      return { deleted: true, archived };
    },

    /**
     * @method manifests
     * @description The encrypted manifests of the store, `<scope>/<owner>/<id>.enc.yaml`, in every scope or in
     * the ones named. A scope is an environment, `shared` or `external`; dot-prefixed entries (`.archive`,
     * `.stage`, `.sops.yaml`) are none.
     * @param {Array<string>} [scopes]
     * @returns {Array<{scope:string, owner:string, id:string, path:string}>}
     * @memberof UnderpostSecret
     */
    manifests(scopes = [...ENVIRONMENTS, SHARED_SCOPE, EXTERNAL_SCOPE]) {
      return scopes.flatMap((scope) =>
        directories(`${SOPS_SECRETS_DIR}/${scope}`).flatMap((owner) =>
          manifestFiles(`${SOPS_SECRETS_DIR}/${scope}/${owner}`).map((file) => ({
            scope,
            owner,
            id: file.slice(0, -SOPS_MANIFEST_EXT.length),
            path: `${SOPS_SECRETS_DIR}/${scope}/${owner}/${file}`,
          })),
        ),
      );
    },

    /**
     * @method legacyManifests
     * @description The manifests of the namespace-keyed store, `<namespace>/<name>.enc.yaml`: every directory of
     * the store that is not a scope.
     * @returns {Array<{namespace:string, name:string, path:string}>}
     * @memberof UnderpostSecret
     */
    legacyManifests() {
      const scopes = [...ENVIRONMENTS, SHARED_SCOPE, EXTERNAL_SCOPE];
      return directories(SOPS_SECRETS_DIR)
        .filter((namespace) => !scopes.includes(namespace))
        .flatMap((namespace) =>
          manifestFiles(`${SOPS_SECRETS_DIR}/${namespace}`).map((file) => ({
            namespace,
            name: file.slice(0, -SOPS_MANIFEST_EXT.length),
            path: `${SOPS_SECRETS_DIR}/${namespace}/${file}`,
          })),
        );
    },

    /**
     * @method migrateLegacyStore
     * @description Moves the namespace-keyed store into the store of an environment. Each manifest is
     * decrypted by sops into memory, written without its namespace to `<environment>/<resource>/<id>.enc.yaml`
     * through {@link UnderpostSecret.seal}, re-encrypted to the creation rule's recipients, and verified: the
     * new manifest validates, this host opens it, and it holds the same data. Only then are the originals
     * archived under `.archive/legacy/`, and each resource whose Secrets are all stored is declared `sops`.
     * A name the catalog does not know, or one Secret in two namespaces, stops it before it writes. A verified
     * destination is kept, so a second run only finishes what the first left.
     * @param {{environment:string, dryRun?:boolean}} params
     * @returns {{moved:string[], kept:string[], declared:Object<string,string>, archived:string[]}}
     * @memberof UnderpostSecret
     */
    migrateLegacyStore({ environment, dryRun = false }) {
      const catalog = Underpost.namespace.secrets();
      const legacy = Underpost.secret.legacyManifests().map((manifest) => ({
        ...manifest,
        secret: catalog.find(({ name }) => name === manifest.name),
      }));
      const unknown = legacy.filter(({ secret }) => !secret).map(({ path }) => labelOf(path));
      const repeated = legacy
        .filter(({ name }, index) => legacy.findIndex((other) => other.name === name) !== index)
        .map(({ name }) => name);
      if (unknown.length || repeated.length)
        throw new Error(
          '[secret] the legacy store cannot move: ' +
            [
              ...(unknown.length ? [`${unknown.join(', ')} names no Secret of the catalog`] : []),
              ...(repeated.length ? [`${[...new Set(repeated)].join(', ')} is stored in more than one namespace`] : []),
            ].join('; ') +
            '. Resolve it by hand; nothing was written.',
        );
      const steps = legacy.map(({ path, secret }) => {
        const to = `${SOPS_SECRETS_DIR}/${environment}/${secret.resource}/${secret.id}${SOPS_MANIFEST_EXT}`;
        return { from: path, to, secret, kept: fs.existsSync(to) };
      });
      const plan = steps.map(({ from, to, kept }) => `${labelOf(from)} -> ${labelOf(to)}${kept ? ' (stored)' : ''}`);
      logger.info(`[secret setup] legacy store of ${environment}`, { steps: plan });
      const result = { moved: [], kept: [], declared: {}, archived: [] };
      if (dryRun || !steps.length) return result;

      Underpost.secret.assertDecryptable(steps.map(({ from }) => from));
      for (const { from, to, secret, kept } of steps) {
        const data = Underpost.secret.decryptData(from);
        if (!kept) Underpost.secret.seal({ path: to, name: secret.name, data });
        Underpost.secret.assertManifest(to, { name: secret.name });
        Underpost.secret.assertDecryptable([to]);
        const stored = Underpost.secret.decryptData(to);
        if (JSON.stringify(Object.entries(stored).sort()) !== JSON.stringify(Object.entries(data).sort()))
          throw new Error(`[secret] ${labelOf(to)} does not hold the data of ${labelOf(from)}; ${labelOf(from)} stays`);
        result[kept ? 'kept' : 'moved'].push(labelOf(to));
      }
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      for (const { from } of steps) {
        const archived = `${SOPS_ARCHIVE_DIR}/legacy/${labelOf(from)}.${stamp}${SOPS_MANIFEST_EXT}`;
        fs.moveSync(from, archived);
        result.archived.push(archived);
      }
      const resources = [...new Set(steps.map(({ secret }) => secret.resource))];
      result.declared = Object.fromEntries(
        resources
          .filter((resource) =>
            catalog
              .filter((secret) => secret.resource === resource)
              .every(({ id }) =>
                fs.existsSync(`${SOPS_SECRETS_DIR}/${environment}/${resource}/${id}${SOPS_MANIFEST_EXT}`),
              ),
          )
          .map((resource) => [resource, 'sops']),
      );
      const partial = resources.filter((resource) => !result.declared[resource]);
      if (Object.keys(result.declared).length)
        logger.info('Declared secret sources', {
          environment,
          declared: result.declared,
          backup: Underpost.namespace.declareSecretSources({ environment, sources: result.declared }),
        });
      if (partial.length)
        logger.warn(`${partial.join(', ')} keep their source: the store does not hold all their Secrets`);
      logger.info(`[secret setup] legacy store of ${environment} moved`, result);
      return result;
    },

    /**
     * @method creationRecipients
     * @description Reads the Age recipients from the committed `.sops.yaml` creation rule,
     * accepting both the single-line (`age: k1,k2`) and folded (`age: >-`) forms sops permits.
     * @param {string} [text] - A `.sops.yaml` text, e.g. read from a commit; the store's file otherwise.
     * @returns {Array<string>} Recipients currently configured for encryption.
     * @memberof UnderpostSecret
     */
    creationRecipients(text) {
      const confPath = `${SOPS_SECRETS_DIR}/.sops.yaml`;
      if (text === undefined && !fs.existsSync(confPath)) return [];
      const lines = (text ?? fs.readFileSync(confPath, 'utf8')).split('\n');
      const index = lines.findIndex((line) => /^\s*age:/.test(line));
      if (index === -1) return [];
      const indent = lines[index].match(/^\s*/)[0].length;
      const chunk = [lines[index].replace(/^\s*age:\s*>?-?\s*/, '')];
      for (let i = index + 1; i < lines.length; i++) {
        if (!lines[i].trim()) break;
        if (lines[i].match(/^\s*/)[0].length <= indent) break;
        chunk.push(lines[i].trim());
      }
      return chunk
        .join(',')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean);
    },

    /**
     * @method writeCreationRecipients
     * @description Rewrites the `age:` recipients of the `.sops.yaml` creation rule in place,
     * collapsing any folded form to a single canonical line. Line-scoped on purpose: a YAML
     * round-trip would strip the comments operators keep in this file.
     * @param {Array<string>} recipients - Recipients to encrypt to from now on.
     * @memberof UnderpostSecret
     */
    writeCreationRecipients(recipients) {
      const confPath = `${SOPS_SECRETS_DIR}/.sops.yaml`;
      if (!fs.existsSync(confPath))
        throw new Error(`Missing creation rules: ${confPath} (run: underpost secret setup)`);
      const lines = fs.readFileSync(confPath, 'utf8').split('\n');
      const index = lines.findIndex((line) => /^\s*age:/.test(line));
      if (index === -1) throw new Error(`No 'age:' recipients entry in ${confPath}`);
      const indent = lines[index].match(/^\s*/)[0];
      let end = index + 1;
      while (end < lines.length && lines[end].trim() && lines[end].match(/^\s*/)[0].length > indent.length) end++;
      lines.splice(index, end - index, `${indent}age: ${recipients.join(',')}`);
      fs.writeFileSync(confPath, lines.join('\n'), 'utf8');
    },

    /**
     * @method hasBinary
     * @description Reports whether a binary resolves on PATH. Single probe reused by
     * {@link assertTooling} and {@link installTooling} so both agree on what "installed" means.
     * @param {string} bin - Binary name.
     * @returns {boolean} True when the binary is on PATH.
     * @memberof UnderpostSecret
     */
    hasBinary(bin) {
      return (
        shellExec(`command -v ${bin} >/dev/null 2>&1 && echo exists || echo missing`, {
          stdout: true,
          silent: true,
          disableLog: true,
        }).trim() === 'exists'
      );
    },

    /**
     * @method assertTooling
     * @description Fails fast with an actionable message when a required binary is missing,
     * rather than surfacing an opaque shell exit code mid-apply.
     * @param {Array<string>} bins - Binaries that must resolve on PATH.
     * @memberof UnderpostSecret
     */
    assertTooling(bins) {
      for (const bin of bins)
        if (!Underpost.secret.hasBinary(bin))
          throw new Error(`${bin} not found in PATH (install via: underpost secret --install-tools)`);
    },

    /**
     * @method installTooling
     * @description Installs the `sops` and `age` host binaries from their pinned upstream static
     * builds. Idempotent: an already-resolvable binary is left untouched, so this is safe to
     * re-run and safe to call from both the secrets CLI and cluster host initialization.
     * Verifies both binaries resolve before returning, so a partial install fails loudly here
     * rather than mid-decrypt.
     * @returns {{sops: boolean, age: boolean}} Which binaries this run actually installed.
     * @memberof UnderpostSecret
     */
    installTooling() {
      const archData = Underpost.baremetal.getHostArch();
      logger.info('Installing SOPS and Age host tooling...', { ...archData, SOPS_VERSION, AGE_VERSION });
      const installed = { sops: false, age: false };

      // Each binary is downloaded into a private scratch directory, then installed for every user.
      const install = (binaries, download) => {
        const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-tooling-'));
        try {
          download(scratch);
          for (const [source, name] of binaries) installHostBinary(nodePath.join(scratch, source), name);
        } finally {
          fs.removeSync(scratch);
        }
      };

      if (Underpost.secret.hasBinary('sops')) logger.info('SOPS is already installed; skipping.');
      else {
        install([['sops', 'sops']], (scratch) =>
          shellExec(
            `curl -fsSL -o ${shellArgumentFactory(nodePath.join(scratch, 'sops'))} https://github.com/getsops/sops/releases/download/${SOPS_VERSION}/sops-${SOPS_VERSION}.linux.${archData.alias}`,
          ),
        );
        installed.sops = true;
      }

      if (Underpost.secret.hasBinary('age-keygen')) logger.info('Age is already installed; skipping.');
      else {
        install(
          [
            ['age/age', 'age'],
            ['age/age-keygen', 'age-keygen'],
          ],
          (scratch) =>
            shellExec(
              `curl -fsSL https://github.com/FiloSottile/age/releases/download/${AGE_VERSION}/age-${AGE_VERSION}-linux-${archData.alias}.tar.gz | tar -xzf - -C ${shellArgumentFactory(scratch)}`,
            ),
        );
        installed.age = true;
      }

      Underpost.secret.assertTooling(['sops', 'age', 'age-keygen']);
      logger.info('SOPS and Age tooling ready.', { installedThisRun: installed });
      return installed;
    },
  };
}

export default UnderpostSecret;
