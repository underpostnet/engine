/**
 * The configuration reader of a runtime: the deploy configuration files, their `env:` references, replicas and
 * instance context. It imports no CLI module.
 * @module @underpostnet/runtime/config
 */
'use strict';

import fs from 'fs-extra';
import dotenv from 'dotenv';
import { loggerFactory } from './logging.js';
import { isOciRuntime } from './status.js';
import { productCheckoutPath } from './release.js';

const logger = loggerFactory(import.meta);

/**
 * Prefix used in JSON configuration files to denote an environment variable reference.
 * Any string value in a config object that starts with this prefix will be resolved
 * to the corresponding `process.env` value at runtime.
 *
 * @constant {string}
 * @example
 * // In conf.server.json:
 * { "db": { "password": "env:MARIADB_PASSWORD" } }
 */
const ENV_REF_PREFIX = 'env:';

/**
 * Renders the rejection of a configuration source without the value that caused it.
 * @param {object} params
 * @param {string} params.domain - The domain that rejects it.
 * @param {string} [params.deployId] - The deploy the source belongs to.
 * @param {string} [params.env] - The environment.
 * @param {string} params.key - The rejected key.
 * @param {string} params.reason - Why the domain rejects it.
 * @returns {string} One diagnostic line, with no value.
 */
const configRejectionFactory = ({ domain, deployId = '', env = '', key, reason }) =>
  [
    'configuration source rejected:',
    `domain=${domain}`,
    deployId ? `deploy=${deployId}` : '',
    env ? `env=${env}` : '',
    `key=${key}`,
    `reason=${reason}`,
  ]
    .filter(Boolean)
    .join(' ');

/**
Expands the compact `multiInstance.variants` path list into the
 * descriptors used by deploy tooling. `/` is always the default and keeps the
 * template workload id. `/FOREST` produces code `FOREST`, slug `/forest`, and
 * path `/FOREST`. A missing root entry is prepended automatically.
 * @param {{variants?: Array<string>}} spec - Multi-instance specification.
 * @param {string} [context] - Configuration location used in validation errors.
 * @returns {{variants: Array<{code:string,slug:string,path:string,isDefault:boolean}>}}
 */
const normalizeInstanceTopology = (spec, context = 'multiInstance') => {
  const declaredPaths = spec?.variants;
  if (!Array.isArray(declaredPaths) || declaredPaths.length === 0) return { variants: [] };
  if (declaredPaths.some((path) => typeof path !== 'string'))
    throw new Error(`${context}: multiInstance.variants must contain only path strings`);
  if (new Set(declaredPaths).size !== declaredPaths.length)
    throw new Error(`${context}: multiInstance.variants contains a duplicate path`);
  const paths = ['/', ...declaredPaths.filter((path) => path !== '/')];

  const variants = paths.map((path) => {
    if (path !== '/' && !/^\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(path))
      throw new Error(`${context}: invalid instance variant path "${path}"`);
    const code = path.slice(1);
    return { code, slug: path === '/' ? '' : path.toLowerCase(), path, isDefault: path === '/' };
  });

  const seen = new Set();
  for (const variant of variants) {
    if (seen.has(variant.slug)) throw new Error(`${context}: duplicate instance variant "${variant.path}"`);
    seen.add(variant.slug);
  }
  return { variants };
};

/**
 * Default deploy ID used when no deploy ID is specified.
 * @constant {string}
 */
const DEFAULT_DEPLOY_ID = 'dd-default';

/**
 * The PascalCase name of a kebab-case id (`my-app` → `MyApp`): the name of its client files and its key in
 * `conf.ssr.json`.
 * @param {string} [value='default']
 * @returns {string}
 */
const getCapVariableName = (value = 'default') =>
  value
    .replaceAll('-', ' ')
    .toLowerCase()
    .split(' ')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join('');

/**
 * The private configuration directory of an application: `<root>/engine-private`. The root is the `root` argument,
 * else `UNDERPOST_APP_ROOT`, else the working directory.
 * @param {string} [root]
 * @returns {string}
 */
const privateRoot = (root) => `${root ?? (process.env.UNDERPOST_APP_ROOT || '.')}/engine-private`;

/**
 * The variable and the default value of an `env:` reference: the first colon after the prefix separates them.
 * @param {any} value
 * @returns {{key: string, defaultValue: string|undefined}|null} Null for a value that is no reference.
 */
const envReferenceOf = (value) => {
  if (typeof value !== 'string' || !value.startsWith(ENV_REF_PREFIX)) return null;
  const ref = value.slice(ENV_REF_PREFIX.length);
  const colon = ref.indexOf(':');
  return colon === -1
    ? { key: ref, defaultValue: undefined }
    : { key: ref.slice(0, colon), defaultValue: ref.slice(colon + 1) };
};

/**
 * The variables a configuration needs that an environment does not hold: each `env:` reference with no default value
 * whose variable is unset or empty. It reads no value out.
 * @param {any} obj - The configuration object (or value).
 * @param {Object<string, string>} [env=process.env] - The environment the configuration resolves against.
 * @returns {string[]} Variable names, sorted, each once.
 */
const missingConfSecrets = (obj, env = process.env) => {
  const missing = new Set();
  const walk = (value) => {
    const reference = envReferenceOf(value);
    if (reference) {
      if (reference.defaultValue === undefined && !env[reference.key]) missing.add(reference.key);
    } else if (value && typeof value === 'object') Object.values(value).forEach(walk);
  };
  walk(obj);
  return [...missing].sort();
};

/**
 * Recursively walks a configuration object and replaces every string value that
 * starts with {@link ENV_REF_PREFIX} (`"env:"`) with the corresponding
 * `process.env[VAR_NAME]` value.
 *
 * Non-string values and strings that do not start with the prefix are left untouched.
 *
 * Supports three reference formats:
 * - `"env:VAR_NAME"` — resolves to `process.env.VAR_NAME`, returns `''` if unset.
 * - `"env:VAR_NAME:default_value"` — resolves to `process.env.VAR_NAME`, falls back to `default_value` if unset.
 * - Type-coerced defaults:
 *   - `"env:VAR_NAME:int:465"` — resolved value is parsed as integer (`parseInt`), falls back to `465`.
 *   - `"env:VAR_NAME:bool:true"` — resolved value is coerced to boolean (`value !== 'false'`), falls back to `true`.
 *
 * @method resolveConfSecrets
 * @param {any} obj - The configuration object (or value) to resolve.
 * @returns {any} A **new** object with all `env:` references replaced by their runtime values.
 *
 * @example
 * // Given process.env.MARIADB_PASSWORD = 'supersecret'
 * resolveConfSecrets({ db: { password: 'env:MARIADB_PASSWORD' } });
 * // => { db: { password: 'supersecret' } }
 *
 * @example
 * // With default value fallback (env var not set)
 * resolveConfSecrets({ db: { provider: 'env:DB_PROVIDER:mongoose' } });
 * // => { db: { provider: 'mongoose' } }
 *
 * @example
 * // With int type coercion
 * resolveConfSecrets({ port: 'env:SMTP_PORT:int:465' });
 * // => { port: 465 }
 *
 * @example
 * // With bool type coercion
 * resolveConfSecrets({ secure: 'env:SMTP_SECURE:bool:true' });
 * // => { secure: true }
 */
const resolveConfSecrets = (obj) => {
  if (obj === null || obj === undefined) return obj;
  if (typeof obj === 'string') {
    const reference = envReferenceOf(obj);
    if (reference) {
      const { key: envKey, defaultValue } = reference;
      const envValue = process.env[envKey];

      let resolved;
      if (envValue !== undefined) {
        resolved = envValue;
      } else if (defaultValue !== undefined) {
        resolved = defaultValue;
      } else {
        logger.warn(`resolveConfSecrets: environment variable "${envKey}" is not set (referenced as "${obj}")`);
        return '';
      }

      // Type coercion via prefix in default value: int:N or bool:B
      // Also apply coercion when an env value is present and a typed default is declared
      if (defaultValue !== undefined) {
        if (defaultValue.startsWith('int:')) {
          return parseInt(resolved, 10) || parseInt(defaultValue.slice(4), 10) || 0;
        }
        if (defaultValue.startsWith('bool:')) {
          const boolDefault = defaultValue.slice(5);
          if (envValue !== undefined) return envValue !== 'false';
          return boolDefault !== 'false';
        }
      }

      return resolved;
    }
    return obj;
  }
  if (Array.isArray(obj)) return obj.map((item) => resolveConfSecrets(item));
  if (typeof obj === 'object') {
    const resolved = {};
    for (const [key, value] of Object.entries(obj)) {
      resolved[key] = resolveConfSecrets(value);
    }
    return resolved;
  }
  return obj;
};

/**
 * Returns the private configuration folder for a given deploy ID.
 * Checks for a replica folder first, then falls back to the standard conf folder.
 *
 * @method getConfFolder
 * @param {string} deployId - The deploy ID.
 * @returns {string} The path to the private configuration folder.
 *
 * @example
 * getConfFolder('dd-myapp');
 * // => './engine-private/conf/dd-myapp'  (or './engine-private/replica/dd-myapp' if it exists)
 */
const getConfFolder = (deployId, root) =>
  fs.existsSync(`${privateRoot(root)}/replica/${deployId}`)
    ? `${privateRoot(root)}/replica/${deployId}`
    : `${privateRoot(root)}/conf/${deployId}`;

/**
 * Resolves the full path to a specific configuration JSON file for a deploy ID.
 * For `server` configs it prefers the `dev.<subConf>` variant when one exists: always for a
 * sub-conf the caller named, and only in development for one inherited from `DEPLOY_SUB_CONF`.
 *
 * @method getConfFilePath
 * @param {string} deployId - The deploy ID.
 * @param {string} confType - The configuration type (e.g. 'server', 'client', 'cron', 'ssr').
 * @param {string} [subConf=''] - Optional sub-configuration identifier (used for dev server variants).
 * @returns {string} The resolved path to the configuration JSON file.
 *
 * @example
 * getConfFilePath('dd-myapp', 'server');
 * // => './engine-private/conf/dd-myapp/conf.server.json'
 *
 * @example
 * // With an explicitly named subConf, in any environment:
 * getConfFilePath('dd-myapp', 'server', 'local');
 * // => './engine-private/conf/dd-myapp/conf.server.dev.local.json' (if it exists)
 */
const getConfFilePath = (deployId, confType, subConf = '', root) => {
  const folder = getConfFolder(deployId, root);
  const explicit = `${subConf ?? ''}`.trim();
  // Without an explicit sub-conf, fall back to the env var loadConf() exported.
  const effectiveSubConf = explicit || process.env.DEPLOY_SUB_CONF || '';
  if (confType === 'server' && effectiveSubConf) {
    // An explicitly named sub-conf is a request, not a hint: honor it whatever the ambient
    // environment says. Only the env-var fallback stays gated on development, so a production
    // deploy that merely carries DEPLOY_SUB_CONF is unaffected.
    //
    // The gate used to apply to both, and every `underpost` invocation loads the host
    // configuration store with `override: true` — on a provisioned node that store carries
    // NODE_ENV=production, so the gate was false for every CLI call and a named sub-conf was
    // silently discarded in favour of the base conf.
    if (explicit || process.env.NODE_ENV === 'development') {
      const devConfPath = `${folder}/conf.${confType}.dev.${effectiveSubConf}.json`;
      if (fs.existsSync(devConfPath)) return devConfPath;
    }
  }
  return `${folder}/conf.${confType}.json`;
};

/**
 * Reads and parses a configuration JSON file for a given deploy ID and config type.
 * Optionally resolves `env:` secret references and/or applies replica expansion.
 *
 * @method readConfJson
 * @param {string} deployId - The deploy ID.
 * @param {string} confType - The configuration type (e.g. 'server', 'client', 'cron', 'ssr').
 * @param {object} [options={}] - Options.
 * @param {string} [options.subConf=''] - Sub-configuration identifier for dev variants.
 * @param {boolean} [options.resolve=false] - Whether to resolve `env:` references.
 * @param {boolean} [options.loadReplicas=false] - Whether to expand replica entries (server configs).
 * @returns {object} The parsed (and optionally resolved) configuration object.
 */
const readConfJson = (deployId, confType, options = {}) => {
  const filePath = getConfFilePath(deployId, confType, options.subConf || '', options.root);
  if (!fs.existsSync(filePath)) {
    throw new Error(`readConfJson: configuration file not found: ${filePath}`);
  }
  let parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (options.loadReplicas && confType === 'server') parsed = loadReplicas(deployId, parsed, options.root);
  if (options.resolve) parsed = resolveConfSecrets(parsed);
  return parsed;
};

/**
 * @method loadReplicas
 * @description Loads the replicas of the server.
 * @param {object} confServer - The server configuration.
 */
const loadReplicas = (deployId, confServer, root) => {
  const confServerOrigin = structuredClone(confServer);
  for (const host of Object.keys(confServer)) {
    for (const path of Object.keys(confServer[host])) {
      const { replicas, singleReplica } = confServer[host][path];
      if (replicas) {
        if (!singleReplica)
          for (const replicaPath of replicas) {
            {
              confServer[host][replicaPath] = structuredClone(confServer[host][path]);
              delete confServer[host][replicaPath].replicas;
            }
          }
        else {
          const orderReplica = confServerOrigin[host][path].replicas.sort();
          confServerOrigin[host][path].replicas = orderReplica;
          confServer[host][path].replicas = orderReplica;
        }
      }
    }
  }
  // The file changes only when the replica order changes: a formatting difference or a read-only mount needs no write.
  const serverPath = `${privateRoot(root)}/conf/${deployId}/conf.server${process.env.NODE_ENV === 'production' ? '' : '.dev'}.json`;
  if (
    fs.existsSync(serverPath) &&
    JSON.stringify(JSON.parse(fs.readFileSync(serverPath, 'utf8'))) !== JSON.stringify(confServerOrigin)
  )
    fs.writeFileSync(serverPath, JSON.stringify(confServerOrigin, null, 4), 'utf8');

  return confServer;
};

/**
 * @method buildReplicaId
 * @description Builds the replica ID.
 * @param {object} options - The options.
 * @param {string} options.deployId - The deploy ID.
 * @param {string} options.replica - The replica.
 * @returns {string} - The replica ID.
 */
const buildReplicaId = ({ deployId, replica }) => `${deployId}-${replica.slice(1)}`;

/**
 * @method getInstanceContext
 * @description Gets the instance context.
 * @param {object} options - The options.
 * @param {string} options.deployId - The deploy ID.
 * @param {boolean} options.singleReplica - The single replica.
 * @param {Array} options.replicas - The replicas.
 * @param {string} options.redirect - The redirect.
 * @param {boolean} [options.peer=false] - Whether peer is enabled on the parent singleReplica path (used for port offset estimation when replica conf is not yet built).
 * @returns {object} - The instance context.
 */
const getInstanceContext = async (options = { deployId, singleReplica, replicas, redirect: '', peer: false }) => {
  const { deployId, singleReplica, replicas, redirect, peer, root } = options;
  let singleReplicaOffsetPortSum = 0;

  if (singleReplica && replicas && replicas.length > 0) {
    for (const replica of replicas) {
      const replicaDeployId = buildReplicaId({ deployId, replica });
      const replicaConfPath = `${privateRoot(root)}/replica/${replicaDeployId}/conf.server.json`;
      if (!fs.existsSync(replicaConfPath)) {
        // Replica folder not built yet (e.g. dev mode without prior build);
        // estimate port offset: 1 per replica path + 1 extra if peer is enabled on the parent singleReplica config
        singleReplicaOffsetPortSum++;
        if (peer) singleReplicaOffsetPortSum++;
        continue;
      }
      const confReplicaServer = loadConfServerJson(replicaConfPath);
      for (const host of Object.keys(confReplicaServer)) {
        for (const path of Object.keys(confReplicaServer[host])) {
          singleReplicaOffsetPortSum++;
          if (confReplicaServer[host][path].peer) singleReplicaOffsetPortSum++;
        }
      }
    }
  }

  const redirectTarget = redirect
    ? redirect[redirect.length - 1] === '/'
      ? redirect.slice(0, -1)
      : redirect
    : undefined;

  return { redirectTarget, singleReplicaOffsetPortSum };
};

/**
 * Reads a `conf.server.json` file from disk, parses it, and resolves all `env:` secret
 * references using {@link resolveConfSecrets}.
 *
 * Reads and parses a `conf.server.json` file from disk. The `env:` secret
 * references are **preserved** by default so that build/deploy tooling never
 * accidentally strips them.  Callers that need the actual secret values
 * (e.g. database or mailer modules) should explicitly wrap the result with
 * {@link resolveConfSecrets}.
 *
 * @method loadConfServerJson
 * @param {string} jsonPath - Absolute or relative path to the `conf.server.json` file.
 * @param {object} [options] - Optional settings.
 * @param {boolean} [options.resolve=false] - When `true`, resolves `env:` references
 *   via {@link resolveConfSecrets} before returning.
 * @returns {object} The parsed server configuration object (secrets unresolved unless
 *   `options.resolve` is `true`).
 * @throws {Error} If the file does not exist or cannot be parsed.
 *
 * @example
 * // Structure-only read (env: strings preserved)
 * const confServer = loadConfServerJson(`./engine-private/conf/${deployId}/conf.server.json`);
 *
 * @example
 * // Resolved read (env: strings replaced with process.env values)
 * const confServer = loadConfServerJson(`./engine-private/conf/${deployId}/conf.server.json`, { resolve: true });
 */
const loadConfServerJson = (jsonPath, options) => {
  if (!fs.existsSync(jsonPath)) {
    throw new Error(`loadConfServerJson: configuration file not found: ${jsonPath}`);
  }
  const raw = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  return options && options.resolve === true ? resolveConfSecrets(raw) : raw;
};

/**
 * @method deepReplaceToken
 * @description Recursively replaces every occurrence of `from` with `to` in all
 * string leaves of a JSON-shaped value, returning a new structure.
 * @param {*} value - Any JSON-serialisable value.
 * @param {string} from - Token to replace.
 * @param {string} to - Replacement token.
 * @returns {*} A structurally identical value with the token replaced.
 */
const deepReplaceToken = (value, from, to) => {
  if (typeof value === 'string') return value.split(from).join(to);
  if (Array.isArray(value)) return value.map((entry) => deepReplaceToken(entry, from, to));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, deepReplaceToken(v, from, to)]));
  return value;
};

/**
 * @method readConfInstances
 * @description Reads `conf.instances.json` and returns the bare array of instance
 * entries. The canonical shape is a plain array; the historical `{ instances }`
 * object wrapper is still unwrapped for backward compatibility. Multi-instance is
 * declared per entry under `entry.multiInstance` (not deploy-wide).
 * @param {string} deployId - Deployment identifier (e.g. `dd-cyberia`).
 * @returns {Array<object>} Instance entries: none for a deploy with no `conf.instances.json`.
 */
const readConfInstances = (deployId) => {
  const file = `./engine-private/conf/${deployId}/conf.instances.json`;
  if (!fs.existsSync(file)) return [];
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  return Array.isArray(raw) ? raw : raw.instances || [];
};

/**
 * @method loadConfInstances
 * @description Loads `conf.instances.json` and expands every entry carrying a
 * `multiInstance` block into one concrete instance per declared variant.
 *
 * A template entry is never deployed as-is once variants exist: each variant
 * produces its own entry whose id, env file path, volume mount and
 * container-status strings are derived by replacing the template id token
 * throughout. The `/` variant keeps the template id verbatim, so pre-existing
 * deployments, PVCs and env directories survive multi-instance expansion.
 *
 * Nothing here is application-specific: variants preserve their public path
 * through the ingress and the runtime owns that base-path contract.
 * Project-specific env behavior is delegated through
 * {@link dispatchBuildInstanceEnv} rather than encoded in topology configuration.
 *
 * Every expanded entry carries normalized metadata consumed by deploy runners:
 * `instanceCode`, `instanceSlug`, `isDefaultInstance`, and `templateId`.
 *
 * @param {string} deployId - Deployment identifier (e.g. `dd-cyberia`).
 * @returns {Array<object>} Expanded instance entries.
 */
const loadConfInstances = (deployId) => {
  const expanded = [];
  for (const entry of readConfInstances(deployId)) {
    const spec = entry.multiInstance;
    if (!Array.isArray(spec?.variants) || spec.variants.length === 0) {
      expanded.push(entry.path ? entry : { ...entry, path: '/' });
      continue;
    }
    if (Object.hasOwn(spec, 'env'))
      throw new Error(
        `loadConfInstances: ${deployId}/${entry.id} uses removed multiInstance.env; ` +
          'move project-specific env logic to a dispatch env builder',
      );
    const topology = normalizeInstanceTopology(spec, `${deployId}/${entry.id}`);
    const variants = topology.variants;
    for (const variant of variants) {
      const id = variant.isDefault ? entry.id : `${entry.id}-${variant.slug.slice(1)}`;
      const instance = variant.isDefault ? JSON.parse(JSON.stringify(entry)) : deepReplaceToken(entry, entry.id, id);
      delete instance.multiInstance;
      instance.id = id;
      instance.path = variant.path;
      instance.instanceCode = variant.code;
      instance.instanceSlug = variant.slug;
      instance.isDefaultInstance = variant.isDefault;
      instance.templateId = entry.id;
      expanded.push(instance);
    }
  }
  return expanded;
};

/**
 * @method sortInstancesByPath
 * @description Orders instances longest sub-path first, so a specific instance
 * path (`/FOREST`) is never shadowed by the default instance's catch-all (`/`).
 * @param {Array<object>} instances - Expanded instance entries.
 * @returns {Array<object>} A new ordered array.
 */
const sortInstancesByPath = (instances) =>
  [...instances].sort((a, b) => (b.path || '/').length - (a.path || '/').length);

/**
 * Resolves a custom instance's env file for an environment.
 *
 * An instance's runtime environment is its own file, not a sub-configuration of the parent
 * deployment's: `instance-build-manifest` writes it, the instance container sources it at boot,
 * and {@link UnderpostApp} addresses it from the CLI through `--args instance-id=`. Single
 * source of that path, so the three can never disagree.
 * @param {string} deployId - Parent deployment id.
 * @param {string} instanceId - Instance id, as declared in `conf.instances.json`.
 * @param {string} [env='production'] - Environment selector.
 * @returns {string} Path to the instance env file.
 */
const instanceEnvFilePath = (deployId, instanceId, env = 'production') =>
  `${getConfFolder(deployId)}/instances/${instanceId}/env/${env || 'production'}.env`;

/**
 * @method deployEnvFilePath
 * @description Resolves a deployment's env file for an environment.
 *
 * A named sub-configuration selects `.env.<env>.<subConf>` when that file exists and degrades to
 * the plain `.env.<env>` when it does not. Single source of this precedence: the CLI materializes the working
 * tree from it and addresses it, so both agree on which file is in effect.
 * @param {string} deployId - Deployment id.
 * @param {string} [env='production'] - Environment selector.
 * @param {string} [subConf] - Sub-configuration name.
 * @returns {string} Path to the deployment env file.
 */
const deployEnvFilePath = (deployId, env = 'production', subConf = '') => {
  const base = `${getConfFolder(deployId)}/.env.${env || 'production'}`;
  const name = `${subConf ?? ''}`.trim();
  if (!name) return base;
  const scoped = `${base}.${name}`;
  return fs.existsSync(scoped) ? scoped : base;
};

/**
 * Suffix marking a deployment env file's OCI (container) runtime overlay.
 * @constant {string}
 */
const OCI_ENV_SUFFIX = '.oci';

/**
 * @method deployOciEnvFilePath
 * @description Resolves a deployment's OCI runtime env overlay for an environment.
 *
 * The overlay is per environment, not per sub-configuration: it carries the values that only
 * hold when the deployment runs as a container image (cluster-internal service names, in-cluster
 * database endpoints), which are the same whichever host sub-configuration is in effect.
 * @param {string} deployId - Deployment id.
 * @param {string} [env='production'] - Environment selector.
 * @returns {string} Path to the deployment's OCI env overlay.
 */
const deployOciEnvFilePath = (deployId, env = 'production') =>
  `${getConfFolder(deployId)}/.env.${env || 'production'}${OCI_ENV_SUFFIX}`;

/**
 * @method envLineKey
 * @description The variable name a dotenv line declares, or `''` for blanks and comments.
 * @param {string} line - One dotenv line.
 * @returns {string} Declared key, or `''`.
 */
const envLineKey = (line) => {
  const trimmed = `${line}`.trimStart();
  if (!trimmed || trimmed.startsWith('#')) return '';
  const assign = trimmed.indexOf('=');
  return assign === -1 ? '' : trimmed.slice(0, assign).trim();
};

/**
 * @method ociEnvContentFactory
 * @description Applies an OCI overlay onto base env contents.
 *
 * Textual rather than parse-and-render: base lines the overlay does not redeclare survive
 * verbatim — comments, ordering, and value quoting included — and the overlay is appended whole,
 * so an overridden key appears exactly once with the container value.
 * @param {string} baseContent - The deployment's `.env.<env>` contents.
 * @param {string} overlayContent - The matching `.env.<env>.oci` contents.
 * @returns {string} Overlay-applied env contents.
 */
const ociEnvContentFactory = (baseContent, overlayContent) => {
  const overlay = `${overlayContent ?? ''}`.trim();
  if (!overlay) return baseContent;
  const overridden = new Set(overlay.split('\n').map(envLineKey).filter(Boolean));
  const kept = `${baseContent ?? ''}`
    .split('\n')
    .filter((line) => {
      const key = envLineKey(line);
      return !key || !overridden.has(key);
    })
    .join('\n')
    .trimEnd();
  return `${kept}${kept ? '\n' : ''}${overlay}\n`;
};

/**
 * @method deployEnvContentFactory
 * @description Reads a deployment's env file for an environment, with its OCI overlay applied
 * when one exists and the caller is resolving for a container runtime.
 *
 * Single source of the overlay precedence: the CLI materializes the working tree and projects the cluster Secret
 * from it, so the file a container reads and the Secret injected into it carry the same values. Outside a container the base
 * file is returned untouched, which is what keeps a developer host on its local endpoints.
 * @param {string} deployId - Deployment id.
 * @param {string} [env='production'] - Environment selector.
 * @param {string} [subConf=''] - Sub-configuration name.
 * @param {object} [options] - Resolution options.
 * @param {boolean} [options.oci] - Force the overlay on or off; defaults to container detection.
 * @returns {{source: string, overlay: string|null, content: string, values: Object<string,string>}}
 *   The base file used, the overlay applied (or `null`), and the resulting contents and values.
 */
const deployEnvContentFactory = (deployId, env = 'production', subConf = '', options = {}) => {
  const source = deployEnvFilePath(deployId, env, subConf);
  const baseContent = fs.readFileSync(source, 'utf8');
  const overlayPath = deployOciEnvFilePath(deployId, env);
  const applyOverlay = (options.oci ?? isOciRuntime()) && fs.existsSync(overlayPath);
  if (!applyOverlay) return { source, overlay: null, content: baseContent, values: dotenv.parse(baseContent) };
  const content = ociEnvContentFactory(baseContent, fs.readFileSync(overlayPath, 'utf8'));
  return { source, overlay: overlayPath, content, values: dotenv.parse(content) };
};

/**
 * @method deployBasePortFactory
 * @description The base port of a deployment in an environment: the `PORT` of its env file.
 * `client --sync-env-port` sets it from the order of the route table. Each host path listens from
 * `PORT + 1` upward.
 * @param {string} deployId - Deployment id.
 * @param {string} env - Environment selector.
 * @returns {number} The base port.
 * @throws {Error} When the env file sets no port.
 */
const deployBasePortFactory = (deployId, env) => {
  const { source, values } = deployEnvContentFactory(deployId, env);
  const port = Number(values.PORT);
  if (!Number.isInteger(port) || port <= 0)
    throw new Error(`${source} sets no PORT: run underpost client --sync-env-port`);
  return port;
};

/**
 * @method instanceProjectPathFactory
 * @description Where an instance's own project sits in this checkout. A
 * `customStatusPages` entry declares `hostPath` relative to that project
 * (`./public/404/index.html`), not to the engine root, because the document is
 * built and versioned by the project the instance runs.
 *
 * The directory is the repository's own name — the same name `underpost clone`
 * checks it out under — falling back to the runtime and then the instance id. A control host that deploys a private
 * release reads it from the product checkouts of that release.
 * @param {object} instance - Expanded instance entry.
 * @returns {string} Project root, relative to the engine root unless a private release names its checkouts.
 */
const instanceProjectPathFactory = (instance) =>
  productCheckoutPath(`${instance?.metadata?.repository || instance?.runtime || instance?.id || ''}`.split('/').pop());

export {
  DEFAULT_DEPLOY_ID,
  ENV_REF_PREFIX,
  OCI_ENV_SUFFIX,
  buildReplicaId,
  configRejectionFactory,
  deepReplaceToken,
  deployBasePortFactory,
  deployEnvContentFactory,
  deployEnvFilePath,
  deployOciEnvFilePath,
  getCapVariableName,
  getConfFilePath,
  getConfFolder,
  getInstanceContext,
  instanceEnvFilePath,
  instanceProjectPathFactory,
  loadConfInstances,
  loadConfServerJson,
  loadReplicas,
  missingConfSecrets,
  normalizeInstanceTopology,
  ociEnvContentFactory,
  readConfInstances,
  readConfJson,
  resolveConfSecrets,
  sortInstancesByPath,
};
