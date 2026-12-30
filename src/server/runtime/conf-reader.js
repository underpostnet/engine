/**
 * The configuration reader of a runtime: the deploy configuration files, their `env:` references, replicas and
 * instance context. It imports no CLI module.
 * @module src/server/runtime/conf-reader.js
 * @namespace ServerConfBuilder
 */
'use strict';

import fs from 'fs-extra';
import { newInstance, orderAbc } from '../../client/components/core/CommonJs.js';
import { loggerFactory } from '../ops/logger.js';

const logger = loggerFactory(import.meta);

/**
 * Prefix used in JSON configuration files to denote an environment variable reference.
 * Any string value in a config object that starts with this prefix will be resolved
 * to the corresponding `process.env` value at runtime.
 *
 * @constant {string}
 * @memberof ServerConfBuilder
 * @example
 * // In conf.server.json:
 * { "db": { "password": "env:MARIADB_PASSWORD" } }
 */
const ENV_REF_PREFIX = 'env:';

/**
 * Default deploy ID used when no deploy ID is specified.
 * @constant {string}
 * @memberof ServerConfBuilder
 */
const DEFAULT_DEPLOY_ID = 'dd-default';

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
 * @memberof ServerConfBuilder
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
    if (obj.startsWith(ENV_REF_PREFIX)) {
      const ref = obj.slice(ENV_REF_PREFIX.length);
      // Support env:VAR_NAME:default_value syntax (first colon separates key from default)
      const colonIdx = ref.indexOf(':');
      const envKey = colonIdx !== -1 ? ref.slice(0, colonIdx) : ref;
      const defaultValue = colonIdx !== -1 ? ref.slice(colonIdx + 1) : undefined;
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
 * @memberof ServerConfBuilder
 *
 * @example
 * getConfFolder('dd-myapp');
 * // => './engine-private/conf/dd-myapp'  (or './engine-private/replica/dd-myapp' if it exists)
 */
const getConfFolder = (deployId) => {
  return fs.existsSync(`./engine-private/replica/${deployId}`)
    ? `./engine-private/replica/${deployId}`
    : `./engine-private/conf/${deployId}`;
};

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
 * @memberof ServerConfBuilder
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
const getConfFilePath = (deployId, confType, subConf = '') => {
  const folder = getConfFolder(deployId);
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
 * @memberof ServerConfBuilder
 */
const readConfJson = (deployId, confType, options = {}) => {
  const filePath = getConfFilePath(deployId, confType, options.subConf || '');
  if (!fs.existsSync(filePath)) {
    throw new Error(`readConfJson: configuration file not found: ${filePath}`);
  }
  let parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (options.loadReplicas && confType === 'server') parsed = loadReplicas(deployId, parsed);
  if (options.resolve) parsed = resolveConfSecrets(parsed);
  return parsed;
};

/**
 * @method loadReplicas
 * @description Loads the replicas of the server.
 * @param {object} confServer - The server configuration.
 * @memberof ServerConfBuilder
 */
const loadReplicas = (deployId, confServer) => {
  const confServerOrigin = newInstance(confServer);
  for (const host of Object.keys(confServer)) {
    for (const path of Object.keys(confServer[host])) {
      const { replicas, singleReplica } = confServer[host][path];
      if (replicas) {
        if (!singleReplica)
          for (const replicaPath of replicas) {
            {
              confServer[host][replicaPath] = newInstance(confServer[host][path]);
              delete confServer[host][replicaPath].replicas;
            }
          }
        else {
          const orderReplica = orderAbc(confServerOrigin[host][path].replicas);
          confServerOrigin[host][path].replicas = orderReplica;
          confServer[host][path].replicas = orderReplica;
        }
      }
    }
  }
  // The file changes only when the replica order changes: a formatting difference or a read-only mount needs no write.
  const serverPath = `./engine-private/conf/${deployId}/conf.server${process.env.NODE_ENV === 'production' ? '' : '.dev'}.json`;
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
 * @memberof ServerConfBuilder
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
 * @memberof ServerConfBuilder
 */
const getInstanceContext = async (options = { deployId, singleReplica, replicas, redirect: '', peer: false }) => {
  const { deployId, singleReplica, replicas, redirect, peer } = options;
  let singleReplicaOffsetPortSum = 0;

  if (singleReplica && replicas && replicas.length > 0) {
    for (const replica of replicas) {
      const replicaDeployId = buildReplicaId({ deployId, replica });
      const replicaConfPath = `./engine-private/replica/${replicaDeployId}/conf.server.json`;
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
 * @memberof ServerConfBuilder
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

export {
  DEFAULT_DEPLOY_ID,
  ENV_REF_PREFIX,
  buildReplicaId,
  getConfFilePath,
  getConfFolder,
  getInstanceContext,
  loadConfServerJson,
  loadReplicas,
  readConfJson,
  resolveConfSecrets,
};
