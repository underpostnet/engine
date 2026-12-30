/**
 * Provides utilities for building, loading, and managing server configurations,
 * deployment contexts, and service configurations (API, Client, WS).
 * @module packages/underpost-cli/src/server/runtime/conf.js
 * @namespace ServerConfBuilder
 */

import fs from 'fs-extra';
import dotenv from 'dotenv';
import * as dir from 'path';
import { loadProductHook } from '@underpostnet/runtime/catalog';
import net from 'net';
import crypto from 'crypto';
import os from 'node:os';
import { loggerFactory } from '@underpostnet/runtime/logging';
import {
  DEFAULT_DEPLOY_ID,
  buildReplicaId,
  configRejectionFactory,
  deployEnvContentFactory,
  getCapVariableName,
  getConfFilePath,
  getConfFolder,
  getInstanceContext,
  instanceEnvFilePath,
  instanceProjectPathFactory,
  loadConfInstances,
  loadConfServerJson,
  loadReplicas,
  normalizeInstanceTopology,
  ociEnvContentFactory,
  readConfInstances,
  readConfJson,
  resolveConfSecrets,
  sortInstancesByPath,
} from '@underpostnet/runtime/config';
import {
  isOciRuntime,
  clearAwaitDeploy,
  getRuntimeStatus,
  isAwaitingDeploy,
  latchAwaitDeploy,
  RUNTIME_STATUS,
} from '@underpostnet/runtime/status';
import { renderEnv, writeEnv } from '@underpostnet/runtime/state';
import { workspaceRootFactory } from './environment.js';
import { shellArgumentFactory } from '@underpostnet/runtime/process';
import { shellExec } from './process.js';
import {
  cloneRepository,
  commitChanges,
  gitOutput,
  headRevision,
  pushRepository,
  remoteUrl,
  runGit,
} from '@underpostnet/runtime/git';
import { publishProjection } from '../release/projection-publisher.js';
import { configTreeProblems, credentialPaths } from './config-guard.js';
import { gitleaksScan } from '../release/lifecycle.js';
import { configTreeAt } from '../release/workload-config.js';
import { commitMessageFactory } from '../release/commit-message.js';
import { statusPageAssetPathFactory } from '../network/underpost-gateway.js';
import { COVERAGE_BUNDLE_DIRECTORY } from '../build/coverage.js';
import { readDeployRoutes } from '../network/router.js';
import { devProxyHostFactory, isTlsDevProxy } from '@underpostnet/runtime/http';
import { loadWorkspaceModule, requireWorkspaceModule } from './workspace-contract.js';
import Underpost from '../../index.js';
import { setTimeout as delay } from 'node:timers/promises';

const logger = loggerFactory(import.meta);

/**
 * Basename of the serialized `underpost.config.js` manifest a source tree carries.
 * @constant {string}
 * @memberof ServerConfBuilder
 */
const CONF_MANIFEST_BASENAME = 'underpost.config';

/**
 * @method confManifestPath
 * @description Path of the conf manifest a tree carries: the engine default, or the one
 * `underpost new --default-conf --deploy-id <id>` writes for a deploy id beside it.
 * @param {string} [deployId=''] - A concrete deploy id, or empty for the engine default.
 * @returns {string} Manifest path, relative to a source tree root.
 * @memberof ServerConfBuilder
 */
const confManifestPath = (deployId = '') => `./${CONF_MANIFEST_BASENAME}${deployId ? `.${deployId}` : ''}.js`;

/**
 * @class Config
 * @description Manages the configuration of the server.
 * This class provides a set of static methods to automate various
 * infrastructure operations, including NFS management, control server setup,
 * and system provisioning for different architectures.
 * @memberof ServerConfBuilder
 */
const Config = {
  /**
   * @method default
   * @description The default configuration of the workspace (`underpost.config.js`).
   * @memberof ServerConfBuilder
   */
  get default() {
    return requireWorkspaceModule('config').default;
  },
  /**
   * @method build
   * @description Builds the configuration of the server.
   * @param {string} [deployContext='dd-default'] - The deploy context.
   * @param {string} [deployList=''] - The deploy list.
   * @param {string} [subConf=''] - The sub configuration.
   * @memberof ServerConfBuilder
   */
  build: async function (deployContext = DEFAULT_DEPLOY_ID, deployList, subConf) {
    if (process.argv[2] && typeof process.argv[2] === 'string' && process.argv[2].startsWith('dd-'))
      deployContext = process.argv[2];
    else if (deployContext !== 'proxy' && process.env.DEPLOY_ID && process.env.DEPLOY_ID.startsWith('dd-'))
      deployContext = process.env.DEPLOY_ID;
    if (!subConf && process.argv[3] && typeof process.argv[3] === 'string') subConf = process.argv[3];

    latchAwaitDeploy();
    if (deployContext.startsWith('dd-')) loadConf(deployContext, subConf);
    if (deployContext === 'proxy') await Config.buildProxy(deployList, subConf);
  },
  /**
   * @method deployIdFactory
   * @description Creates a new deploy ID.
   * @param {string} [deployId='dd-default']
   * @param {object} [options={ subConf: '' }] - The options.
   * @memberof ServerConfBuilder
   */
  deployIdFactory: function (deployId = DEFAULT_DEPLOY_ID, options = { subConf: '' }) {
    if (!deployId.startsWith('dd-')) deployId = `dd-${deployId}`;

    logger.info('Build deployId', deployId);

    const folder = `./engine-private/conf/${deployId}`;

    if (!fs.existsSync(folder)) fs.mkdirSync(folder, { recursive: true });

    const sharedEnvTemplate = fs.existsSync('./.env.example')
      ? fs.readFileSync('./.env.example', 'utf8')
      : fs.existsSync('./.env.production')
        ? fs.readFileSync('./.env.production', 'utf8')
        : '';

    const envTemplates = {
      production: fs.existsSync('./.env.production') ? fs.readFileSync('./.env.production', 'utf8') : sharedEnvTemplate,
      development: fs.existsSync('./.env.development')
        ? fs.readFileSync('./.env.development', 'utf8')
        : sharedEnvTemplate
          ? sharedEnvTemplate.replace('NODE_ENV=production', 'NODE_ENV=development').replace('PORT=3000', 'PORT=4000')
          : '',
      test: fs.existsSync('./.env.test')
        ? fs.readFileSync('./.env.test', 'utf8')
        : sharedEnvTemplate
          ? sharedEnvTemplate.replace('NODE_ENV=production', 'NODE_ENV=test').replace('PORT=3000', 'PORT=5000')
          : '',
    };

    for (const [envName, envTemplate] of Object.entries(envTemplates)) {
      if (!envTemplate) continue;
      fs.writeFileSync(`${folder}/.env.${envName}`, envTemplate.replaceAll('dd-default', deployId), 'utf8');
    }

    fs.writeFileSync(
      `${folder}/package.json`,
      fs.readFileSync('./package.json', 'utf8').replaceAll('dd-default', deployId),
      'utf8',
    );

    // Write default conf JSON files if they don't exist
    for (const confType of Object.keys(this.default)) {
      const confPath = `${folder}/conf.${confType}.json`;
      if (!fs.existsSync(confPath)) fs.writeFileSync(confPath, JSON.stringify(this.default[confType], null, 4), 'utf8');
    }

    if (options.subConf) {
      logger.info('Creating sub conf', {
        deployId: deployId,
        subConf: options.subConf,
      });
      fs.copySync(
        `./engine-private/conf/${deployId}/conf.server.json`,
        `./engine-private/conf/${deployId}/conf.server.dev.${options.subConf}.json`,
      );
    }

    return { deployIdFolder: folder, deployId };
  },
  /**
   * @method buildProxyByDeployId
   * @description Builds the proxy by deploy ID.
   * @param {string} [deployId='dd-default'] - The deploy ID.
   * @param {string} [subConf=''] - The sub configuration.
   * @memberof ServerConfBuilder
   */
  buildProxyByDeployId: function (deployId = 'dd-default', subConf = '') {
    let confPath = fs.existsSync(`./engine-private/replica/${deployId}/conf.server.json`)
      ? `./engine-private/replica/${deployId}/conf.server.json`
      : `./engine-private/conf/${deployId}/conf.server.json`;

    if (
      process.env.NODE_ENV === 'development' &&
      subConf &&
      fs.existsSync(`./engine-private/conf/${deployId}/conf.server.dev.${subConf}.json`)
    )
      confPath = `./engine-private/conf/${deployId}/conf.server.dev.${subConf}.json`;

    const serverConf = loadConfServerJson(confPath);

    for (const host of Object.keys(loadReplicas(deployId, serverConf)))
      this.default.server[host] = {
        ...this.default.server[host],
        ...serverConf[host],
      };
  },
  /**
   * @method buildProxy
   * @description Builds the proxy.
   * @param {string} [deployList='dd-default'] - The deploy list.
   * @param {string} [subConf=''] - The sub configuration.
   * @memberof ServerConfBuilder
   */
  buildProxy: async function (deployList = 'dd-default', subConf = '') {
    if (!deployList) deployList = process.argv[3];
    if (!subConf) subConf = process.argv[4];
    this.default.server = {};
    for (const deployId of deployList.split(',')) {
      this.buildProxyByDeployId(deployId, subConf);
      if (fs.existsSync(`./engine-private/replica`)) {
        const singleReplicas = await fs.readdir(`./engine-private/replica`);
        for (let replica of singleReplicas) {
          if (replica.startsWith(deployId)) this.buildProxyByDeployId(replica, subConf);
        }
      }
    }
  },
};

/**
 * @method loadConf
 * @description Loads the configuration of the server.
 * @param {string} [deployId='dd-default'] - The deploy ID.
 * @param {string} [subConf=''] - The sub configuration.
 * @memberof ServerConfBuilder
 */

/**
 * The environments a deployment's configuration actually carries.
 *
 * Read from the tree rather than assumed, because which environments exist is a property of the
 * checkout: a workstation carries every one a developer runs, and a workload carries none at all —
 * its environment is injected. A name is the segment after `.env.` and nothing further, so an
 * overlay (`.env.production.oci`) and a sub-configuration (`.env.development.api`) are the
 * variants of an environment, never environments of their own.
 * @param {string} deployId - Deployment id.
 * @returns {string[]} Environment names present, sorted.
 * @memberof ServerConfBuilder
 */
const deployEnvNamesFactory = (deployId) => {
  const folder = getConfFolder(deployId);
  if (!fs.existsSync(folder)) return [];
  return fs
    .readdirSync(folder)
    .map((entry) => `${entry}`.match(/^\.env\.([^.]+)$/)?.[1])
    .filter(Boolean)
    .sort();
};

/**
 * The Kubernetes placement of the cluster: host configuration, which a deployment never carries.
 * @constant {string}
 * @memberof ServerConfBuilder
 */
const CLUSTER_CONF_PATH = './engine-private/deploy/conf.cluster.json';

/**
 * The live captures of each cluster environment: private cluster state, never in a deployment.
 * @constant {string}
 * @memberof ServerConfBuilder
 */
const CLUSTER_CAPTURES_PATH = './engine-private/deploy/captures';

/**
 * The namespace migration plans and their step history: private cluster state, never in a deployment.
 * @constant {string}
 * @memberof ServerConfBuilder
 */
const CLUSTER_MIGRATIONS_PATH = './engine-private/deploy/migrations';

/**
 * @method cleanDeployEnvFiles
 * @description Removes the working-tree env files {@link loadConf} materializes.
 * Single source of the file list, shared with the app domain's `clean` action.
 * @returns {Array<string>} The paths that were present and removed.
 * @memberof ServerConfBuilder
 */
const cleanDeployEnvFiles = () => {
  const targets = ['./.env', './.env.production', './.env.development', './.env.test'];
  const present = targets.filter((target) => fs.existsSync(target));
  for (const target of present) fs.removeSync(target);
  return present;
};

const loadConf = (deployId = DEFAULT_DEPLOY_ID, subConf) => {
  if (deployId === 'current') {
    console.log(process.env.DEPLOY_ID);
    return;
  }
  if (deployId === 'clean') {
    cleanDeployEnvFiles();
    return;
  }
  const folder = getConfFolder(deployId);

  if (!fs.existsSync(folder)) Config.deployIdFactory(deployId);

  if (subConf) process.env.DEPLOY_SUB_CONF = subConf;

  for (const typeConf of Object.keys(Config.default)) {
    const confPath = `${folder}/conf.${typeConf}.json`;
    let srcConf;
    if (fs.existsSync(confPath)) srcConf = fs.readFileSync(confPath, 'utf8');
    else {
      Config.default[typeConf] = structuredClone(Config.default[typeConf]);
      continue;
    }
    // Same precedence as getConfFilePath, so loadConf and every later read agree on which file
    // is in effect: a sub-conf named here was named by the caller, so it is not gated on the
    // ambient environment.
    if (typeConf === 'server' && subConf) {
      const devConfPath = getConfFilePath(deployId, typeConf, subConf);
      if (fs.existsSync(devConfPath)) srcConf = fs.readFileSync(devConfPath, 'utf8');
    }
    let parsed = JSON.parse(srcConf);
    if (typeConf === 'server') parsed = loadReplicas(deployId, parsed);
    Config.default[typeConf] = parsed;
  }
  // Each materialized copy carries its own OCI overlay, so a container that later switches
  // NODE_ENV still reads container values rather than the host endpoints of the base file.
  const available = deployEnvNamesFactory(deployId);
  for (const name of available)
    fs.writeFileSync(`./.env.${name}`, deployEnvContentFactory(deployId, name).content, 'utf8');

  const envName = process.env.NODE_ENV || 'development';
  // A tree with no environment of its own is a workload: its configuration is injected, and
  // materializing is neither possible nor wanted. A tree that carries environments but not this
  // one is a mistake worth naming — falling through would run the deployment against whichever
  // environment happened to be loaded.
  if (available.length > 0) {
    if (!available.includes(envName))
      throw new Error(
        configRejectionFactory({
          domain: 'app',
          deployId,
          env: envName,
          key: 'NODE_ENV',
          reason: `no environment source; ${getConfFolder(deployId)} carries ${available.join(', ')}`,
        }),
      );
    const resolved = deployEnvContentFactory(deployId, envName, subConf);
    // In a container, the projected Secret carries the endpoint layer: its endpoint values win over the files.
    const projected = isOciRuntime()
      ? Object.fromEntries(
          Underpost.namespace
            .endpointKeys()
            .filter((key) => resolved.values[key] && process.env[key])
            .map((key) => [key, process.env[key]]),
        )
      : {};
    fs.writeFileSync(`./.env`, ociEnvContentFactory(resolved.content, renderEnv(projected)), 'utf8');
    process.env = { ...process.env, ...resolved.values, ...projected, NODE_ENV: envName };
  } else process.env.NODE_ENV = envName;
  const originPackageJson = JSON.parse(fs.readFileSync(`./package.json`, 'utf8'));
  const packageJson = JSON.parse(fs.readFileSync(`${folder}/package.json`, 'utf8'));
  originPackageJson.scripts.start = packageJson.scripts.start;
  packageJson.scripts = originPackageJson.scripts;
  // `bin` is engine identity, not deploy identity: it is what `npm link` publishes as the
  // global `underpost` command. Deploy manifests do not carry one, so without this the
  // checkout would stop being linkable the moment its environment was loaded.
  if (originPackageJson.bin) packageJson.bin = originPackageJson.bin;
  fs.writeFileSync(`./package.json`, JSON.stringify(packageJson, null, 4), 'utf8');
  return { folder, deployId };
};

/**
 * @method buildApiSrc
 * @description Builds the API source code.
 * @param {object} toOptions - The options for the target configuration.
 * @param {object} fromOptions - The options for the source configuration.
 * @param {object} [fromDefaultOptions={ apiId: 'default' }] - The default options for the source configuration.
 * @memberof ServerConfBuilder
 */
const buildApiSrc = async ({ toOptions, fromOptions }, fromDefaultOptions = { apiId: 'default' }) => {
  if (!fromOptions.apiId) fromOptions.apiId = fromDefaultOptions.apiId;

  const toClientVariableName = getCapVariableName(toOptions.apiId);
  const fromClientVariableName = getCapVariableName(fromOptions.apiId);

  const formattedSrc = (src) =>
    src.replaceAll(fromClientVariableName, toClientVariableName).replaceAll(fromOptions.apiId, toOptions.apiId);

  const apiToFolder = `./src/api/${toOptions.apiId}`;
  const apiFromFolder = `./src/api/${fromOptions.apiId}`;

  const isMergeConf = fs.existsSync(apiToFolder);
  if (!isMergeConf) fs.mkdirSync(apiToFolder, { recursive: true });

  for (const srcApiType of ['model', 'controller', 'service', 'router']) {
    fs.writeFileSync(
      `${apiToFolder}/${toOptions.apiId}.${srcApiType}.js`,
      formattedSrc(fs.readFileSync(`${apiFromFolder}/${fromOptions.apiId}.${srcApiType}.js`, 'utf8')),
      'utf8',
    );
  }

  const clientServicePath = (apiId, variableName) => `./src/client/services/${apiId}/${variableName}Service.js`;
  const fromClientService = clientServicePath(fromOptions.apiId, fromClientVariableName);
  fs.mkdirSync(`./src/client/services/${toOptions.apiId}`, { recursive: true });
  if (fs.existsSync(fromClientService))
    fs.writeFileSync(
      clientServicePath(toOptions.apiId, toClientVariableName),
      formattedSrc(fs.readFileSync(fromClientService, 'utf8')),
      'utf8',
    );
};

/**
 * @method addApiConf
 * @description Registers an API on every route that serves APIs: a route with a non-empty `apis`
 * list and no redirect. A route that lists the API already is left as it is.
 * @param {object} confServer - Server configuration, edited in place.
 * @param {object} options
 * @param {string} options.apiId - API id.
 * @param {string} [options.host] - Limits the registration to the routes of one hostname.
 * @returns {{added: string[], present: string[]}} The `<host><path>` routes that got the API, and those that had it.
 * @memberof ServerConfBuilder
 */
const addApiConf = (confServer, { apiId, host = '' }) => {
  const result = { added: [], present: [] };
  for (const [routeHost, routes] of Object.entries(confServer)) {
    if (host && routeHost !== host) continue;
    for (const [path, route] of Object.entries(routes)) {
      if (!Array.isArray(route.apis) || route.apis.length === 0 || route.redirect) continue;
      if (route.apis.includes(apiId)) result.present.push(`${routeHost}${path}`);
      else {
        route.apis.push(apiId);
        result.added.push(`${routeHost}${path}`);
      }
    }
  }
  return result;
};

/**
 * @method addWsConf
 * @description Binds a WebSocket server to routes of one hostname.
 * @param {object} confServer - Server configuration, edited in place.
 * @param {object} options
 * @param {string} options.wsId - WebSocket server id.
 * @param {string} options.host - Route hostname.
 * @param {string[]} options.paths - Route paths.
 * @returns {Array<{route: string, previous: (string|undefined)}>} The routes bound, with the server each one had.
 * @throws {Error} When a route does not exist.
 * @memberof ServerConfBuilder
 */
const addWsConf = (confServer, { wsId, host, paths }) => {
  const bound = [];
  for (const path of paths) {
    const route = confServer[host]?.[path];
    if (!route) throw new Error(`Route not found: ${host}${path}`);
    if (route.ws === wsId) continue;
    bound.push({ route: `${host}${path}`, previous: route.ws });
    route.ws = wsId;
  }
  return bound;
};

/**
 * @method buildWsSrc
 * @description Builds the WebSocket source code.
 * @param {object} toOptions - The options for the target configuration.
 * @param {object} fromOptions - The options for the source configuration.
 * @param {object} [fromDefaultOptions={ wsId: 'default' }] - The default options for the source configuration.
 * @memberof ServerConfBuilder
 */
const buildWsSrc = async ({ toOptions, fromOptions }, fromDefaultOptions = { wsId: 'default' }) => {
  if (!fromOptions.wsId) fromOptions.wsId = fromDefaultOptions.wsId;

  const toClientVariableName = getCapVariableName(toOptions.wsId);
  const fromClientVariableName = getCapVariableName(fromOptions.wsId);

  const confFromFolder = `./src/ws/${fromOptions.wsId}`;
  const confToFolder = `./src/ws/${toOptions.wsId}`;

  const formattedSrc = (src) =>
    src.replaceAll(fromClientVariableName, toClientVariableName).replaceAll(fromOptions.wsId, toOptions.wsId);

  fs.mkdirSync(confToFolder, { recursive: true });
  const files = await fs.readdir(confFromFolder, { recursive: true });
  for (const relativePath of files) {
    const fromFilePath = dir.resolve(`${confFromFolder}/${relativePath}`);
    const toFilePath = dir.resolve(`${confToFolder}/${relativePath}`);

    if (fs.lstatSync(fromFilePath).isDirectory() && !fs.existsSync(formattedSrc(toFilePath)))
      fs.mkdirSync(formattedSrc(toFilePath), { recursive: true });

    if (fs.lstatSync(fromFilePath).isFile() && !fs.existsSync(formattedSrc(toFilePath))) {
      fs.writeFileSync(formattedSrc(toFilePath), formattedSrc(fs.readFileSync(fromFilePath, 'utf8')), 'utf8');
    }
  }
};

/**
 * @method getDataDeploy
 * @description Gets the data deploy.
 * @param {object} options - The options.
 * @param {boolean} [options.buildSingleReplica=false] - The build single replica.
 * @param {string} [options.deployId] - The deploy ID.
 * @param {boolean} [options.disableSyncEnvPort=false] - The disable sync env port.
 * @returns {object} - The data deploy.
 * @memberof ServerConfBuilder
 */
const getDataDeploy = async (
  options = {
    buildSingleReplica: false,
    disableSyncEnvPort: false,
  },
) => {
  let dataDeploy = readDeployRoutes().map((deployId) => ({ deployId }));

  if (options && options.buildSingleReplica && fs.existsSync(`./engine-private/replica`))
    fs.removeSync(`./engine-private/replica`);

  let buildDataDeploy = [];
  for (const deployObj of dataDeploy) {
    const isReplicaDeploy = fs.existsSync(`./engine-private/replica/${deployObj.deployId}`);
    const serverConf = loadReplicas(
      deployObj.deployId,
      loadConfServerJson(`./engine-private/conf/${deployObj.deployId}/conf.server.json`),
    );
    let replicaDataDeploy = [];
    for (const host of Object.keys(serverConf))
      for (const path of Object.keys(serverConf[host])) {
        if (!isReplicaDeploy && serverConf[host][path].replicas && serverConf[host][path].singleReplica) {
          if (options && options.buildSingleReplica)
            await Underpost.client.callback(deployObj.deployId, '', host, path, {
              singleReplica: true,
            });
          replicaDataDeploy = replicaDataDeploy.concat(
            serverConf[host][path].replicas.map((r) => {
              return {
                deployId: buildReplicaId({ deployId: deployObj.deployId, replica: r }),
                replicaHost: host,
              };
            }),
          );
        }
      }
    buildDataDeploy.push(deployObj);
    if (replicaDataDeploy.length > 0) buildDataDeploy = buildDataDeploy.concat(replicaDataDeploy);
  }

  if (!options.disableSyncEnvPort && options.buildSingleReplica)
    await Underpost.client.callback(undefined, '', '', '', { syncEnvPort: true });

  logger.info('Deployments configured', buildDataDeploy);

  return buildDataDeploy;
};

/**
 * @method validateTemplatePath
 * @description Validates the template path.
 * @param {string} absolutePath - The absolute path.
 * @returns {boolean} - The validation result.
 * @memberof ServerConfBuilder
 */
const validateTemplatePath = (absolutePath = '') => {
  const host = 'default.net';
  const path = '/';
  const client = 'default';
  const ssr = 'Default';
  const underpostConfig = Config.default;
  const confServer = underpostConfig.server[host][path];
  const confClient = underpostConfig.client[client];
  const confSsr = underpostConfig.ssr[ssr];
  const clients = underpostConfig.client.default.services;

  if (
    absolutePath.match('src/api/') &&
    !absolutePath.match('src/api/types.js') &&
    !confServer.apis.find((p) => absolutePath.match(`src/api/${p}/`))
  ) {
    return false;
  }
  if (absolutePath.match(`${CONF_MANIFEST_BASENAME}.dd-`) && absolutePath.match('.js')) return false;
  if (
    absolutePath.match('src/client/services/') &&
    !clients.find((p) => absolutePath.match(`src/client/services/${p}/`))
  ) {
    return false;
  }
  if (absolutePath.match('src/client/public/') && !clients.find((p) => absolutePath.match(`src/client/public/${p}/`))) {
    return false;
  }
  if (
    absolutePath.match('src/client/components/') &&
    !Object.keys(confClient.components).find((p) => absolutePath.match(`src/client/components/${p}/`))
  ) {
    return false;
  }
  if (absolutePath.match('src/client/sw/') && !absolutePath.match('src/client/sw/CoreServiceWorker.js')) {
    return false;
  }
  if (
    absolutePath.match('src/client/ssr/body') &&
    !confSsr.body.find((p) => absolutePath.match(`src/client/ssr/body/${p}.js`))
  ) {
    return false;
  }
  if (
    absolutePath.match('src/client/ssr/head') &&
    !confSsr.head.find((p) => absolutePath.match(`src/client/ssr/head/${p}.js`))
  ) {
    return false;
  }
  if (
    absolutePath.match('src/client/ssr/mailer') &&
    !Object.keys(confSsr.mailer).find((p) => absolutePath.match(`src/client/ssr/mailer/${confSsr.mailer[p]}.js`))
  ) {
    return false;
  }
  if (
    absolutePath.match('src/client/ssr/views') &&
    !(confSsr.views || []).find((p) => absolutePath.match(`src/client/ssr/views/${p.client}.js`))
  ) {
    return false;
  }
  if (
    absolutePath.match('/client') &&
    absolutePath.match('.index.js') &&
    !absolutePath.match('/offline') &&
    !clients.find((p) => absolutePath.match(`src/client/${`${p.charAt(0).toUpperCase()}${p.slice(1)}`}.index.js`))
  ) {
    return false;
  }
  if (absolutePath.match('src/ws/') && !clients.find((p) => absolutePath.match(`src/ws/${p}/`))) {
    return false;
  }
  return true;
};

/**
 * @method awaitDeployMonitor
 * @description Waits for the deploy monitor.
 * @param {boolean} [isFinal=false] - If true, logs when the final (non-replica) deployment completes.
 * @param {number} [deltaMs=1000] - The delta ms.
 * @param {boolean} [callback=false] - The callback.
 * @returns {Promise<boolean>} - `false` if `container-status=error` was detected, `true` on clean completion.
 * @memberof ServerConfBuilder
 */
const awaitDeployMonitor = async (isFinal = false, deltaMs = 1000, callback = false) => {
  if (!callback) latchAwaitDeploy();
  if (isFinal) logger.info('Final deployment running (no replica)');
  await delay(deltaMs);
  if (getRuntimeStatus() === RUNTIME_STATUS.ERROR) return false;
  if (isAwaitingDeploy()) return await awaitDeployMonitor(false, deltaMs, true);
  return true;
};

/**
 * @method getPathsSSR
 * @description Gets the paths SSR.
 * @param {object} conf - The conf.
 * @returns {Array} - The paths SSR.
 * @memberof ServerConfBuilder
 */
const getPathsSSR = (conf) => {
  const paths = ['src/client/ssr/RootDocument.js'];
  for (const o of conf.head) paths.push(`src/client/ssr/head/${o}.js`);
  for (const o of conf.body) paths.push(`src/client/ssr/body/${o}.js`);
  for (const o of Object.values(conf.mailer ?? {})) paths.push(`src/client/ssr/mailer/${o}.js`);
  for (const o of conf.views || []) paths.push(`src/client/ssr/views/${o.client}.js`);
  return paths;
};

/**
 * @method resolveReplicaCount
 * @description Normalizes a CLI `--replicas` value to a positive integer, falling back to the
 * caller's default when unset or invalid. Deliberately does not clamp upward: a floor would
 * silently override an explicit, lower request, which is what made `--replicas 2` deploy three
 * MongoDB members. Single source of truth so every statefulset reads the flag the same way.
 * @param {string|number} input - Raw `--replicas` value.
 * @param {number} [fallback=1] - Count to use when input is absent or not a positive integer.
 * @returns {number} Effective replica count.
 * @memberof ServerConfBuilder
 */
const resolveReplicaCount = (input, fallback = 1) => {
  const parsed = Number.parseInt(input, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

/**
 * @method generateSecurePassword
 * @description Generates a cryptographically secure password satisfying every validatePassword
 * constraint (lowercase, uppercase, digit, special character). Backed by `crypto.randomBytes`,
 * never `Math.random`, because these values become long-lived service credentials.
 * @param {number} [length=16] - Password length; values below 8 are raised to 8.
 * @returns {string} The generated password.
 * @memberof ServerConfBuilder
 */
const generateSecurePassword = (length = 16) => {
  const size = Math.max(8, length);
  const lower = 'abcdefghijklmnopqrstuvwxyz';
  const upper = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const digits = '0123456789';
  const special = '@#$%^&*()_+';
  const all = lower + upper + digits + special;
  const buf = crypto.randomBytes(size + 4);
  // Guarantee at least one character from each required class
  const chars = [
    lower[buf[0] % lower.length],
    upper[buf[1] % upper.length],
    digits[buf[2] % digits.length],
    special[buf[3] % special.length],
  ];
  for (let i = 4; i < size; i++) chars.push(all[buf[i] % all.length]);
  // Fisher-Yates shuffle using an independent random buffer
  const shuf = crypto.randomBytes(size);
  for (let i = chars.length - 1; i > 0; i--) {
    const j = shuf[i % shuf.length] % (i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
};

/**
 * @method buildApiConf
 * @description Builds the API configuration.
 * @param {object} options - The options.
 * @param {string} options.deployId - The deploy ID.
 * @param {string} options.subConf - The sub configuration.
 * @param {string} options.host - The host.
 * @param {string} options.path - The path.
 * @param {string} options.origin - The origin.
 * @returns {Promise<string|undefined>} The derived sub-conf id (`<subConf>-dev-api`), or
 *   undefined when no client origin was given and nothing was derived.
 * @memberof ServerConfBuilder
 */
const buildApiConf = async (options = { deployId: '', subConf: '', host: '', path: '', origin: '' }) => {
  let { deployId, subConf, host, path, origin } = options;
  // The client origin is what selects this mode, so it is resolved before
  // anything else: `src/api.js` also runs without any of these positionals.
  if (process.argv[6])
    origin = `${process.env.NODE_ENV === 'production' ? 'https' : 'http'}://${process.argv[6].trim()}`;
  if (!origin) return undefined;
  if (!deployId) deployId = process.argv[2]?.trim();
  if (!subConf) subConf = process.argv[3]?.trim();
  if (process.argv[4]) host = process.argv[4].trim();
  if (process.argv[5]) path = process.argv[5].trim();
  if (!deployId || !subConf || !host || !path) {
    logger.warn('Skipping api conf; a client origin needs deploy-id, sub-conf, host and path', {
      deployId,
      subConf,
      host,
      path,
      origin,
    });
    return undefined;
  }
  const confServer = JSON.parse(
    fs.readFileSync(`./engine-private/conf/${deployId}/conf.server.dev.${subConf}.json`, 'utf8'),
  );
  const envObj = dotenv.parse(
    fs.readFileSync(`./engine-private/conf/${deployId}/.env.${process.env.NODE_ENV}`, 'utf8'),
  );
  if (!confServer[host]?.[path])
    throw new Error(`No ${host}${path} instance in conf.server.dev.${subConf}.json for ${deployId}`);
  confServer[host][path].origins = [origin];
  logger.info('Build api conf', { host, path, origin });
  const devApiSubConf = `${subConf}-dev-api`;
  writeEnv(`./engine-private/conf/${deployId}/.env.${process.env.NODE_ENV}.${devApiSubConf}`, envObj);
  fs.writeFileSync(
    `./engine-private/conf/${deployId}/conf.server.dev.${devApiSubConf}.json`,
    JSON.stringify(confServer, null, 4),
    'utf8',
  );
  return devApiSubConf;
};

/**
 * @method buildClientStaticConf
 * @description Builds the client static configuration.
 * @param {object} options - The options.
 * @param {string} options.deployId - The deploy ID.
 * @param {string} options.subConf - The sub configuration.
 * @param {string} options.apiBaseHost - The API base host.
 * @param {string} options.host - The host.
 * @param {string} options.path - The path.
 * @param {boolean} options.devProxy - The dev proxy flag.
 * @returns {void}
 * @memberof ServerConfBuilder
 */
const buildClientStaticConf = async (
  options = { deployId: '', subConf: '', apiBaseHost: '', host: '', path: '', devProxy: false },
) => {
  let { deployId, subConf, host, path, devProxy } = options;
  if (!deployId) deployId = process.argv[2].trim();
  if (!subConf) subConf = process.argv[3].trim();
  if (!host) host = process.argv[4].trim();
  if (!path) path = process.argv[5].trim();
  // The API server derives these two files, and it derives them only when it is
  // given the client origin. Their absence means that step has not run, which is
  // a setup order to state rather than an ENOENT to decode.
  const confPath = `./engine-private/conf/${deployId}/conf.server.dev.${subConf}-dev-api.json`;
  const envPath = `./engine-private/conf/${deployId}/.env.${process.env.NODE_ENV}.${subConf}-dev-api`;
  for (const source of [confPath, envPath])
    if (!fs.existsSync(source))
      throw new Error(
        `Missing ${source}. Start the API server first, with the client origin as its last argument: ` +
          `npm run dev:api ${deployId} ${subConf} ${host} ${path} <client-host:port>`,
      );
  const confServer = JSON.parse(fs.readFileSync(confPath, 'utf8'));
  const envObj = dotenv.parse(fs.readFileSync(envPath, 'utf8'));
  envObj.PORT = parseInt(envObj.PORT);
  const apiBaseHost = devProxy
    ? devProxyHostFactory({ host, tls: isTlsDevProxy() })
    : options?.apiBaseHost
      ? options.apiBaseHost
      : `localhost:${envObj.PORT + 1}`;
  const hostConf = confServer[host][path];
  hostConf.apiBaseHost = apiBaseHost;
  hostConf.apiBaseProxyPath = path;
  // The client host mounts no API, so a route rendered from this host's own API serves the plain shell.
  if (hostConf.publicRoutes)
    hostConf.publicRoutes = requireWorkspaceModule('runtime/public-routes').servablePublicRoutesOf({
      host,
      path,
      ...hostConf,
    });
  logger.warn('Build client static conf', { host, path, apiBaseHost, publicRoutes: hostConf.publicRoutes });
  envObj.PORT = parseInt(confServer[host][path].origins[0].split(':')[2]) - 1;
  writeEnv(`./engine-private/conf/${deployId}/.env.${process.env.NODE_ENV}.${subConf}-dev-client`, envObj);
  fs.writeFileSync(
    `./engine-private/conf/${deployId}/conf.server.dev.${subConf}-dev-client.json`,
    JSON.stringify(confServer, null, 4),
    'utf8',
  );
};

/**
 * @method getTlsHosts
 * @description Gets the TLS hosts.
 * @param {object} confServer - The server configuration.
 * @returns {Array} - The TLS hosts.
 * @memberof ServerConfBuilder
 */
const getTlsHosts = (confServer) =>
  Array.from(new Set(Object.keys(confServer).map((h) => new URL('https://' + h).hostname)));

/**
 * @method loadInstanceTopology
 * @description Returns normalized variants describing the deploy's instance
 * topology, or `null` when the deploy is single-instance. The root path is the
 * default variant; no separate default code is declared.
 * @param {string} deployId - Deployment identifier (e.g. `dd-cyberia`).
 * @returns {?{variants: Array<object>}} The topology, or `null`.
 * @memberof ServerConfBuilder
 */
const loadInstanceTopology = (deployId) => {
  for (const entry of readConfInstances(deployId)) {
    const mi = entry.multiInstance;
    if (mi && Array.isArray(mi.variants) && mi.variants.length > 0)
      return normalizeInstanceTopology(mi, `${deployId}/${entry.id}`);
  }
  return null;
};

/**
 * @method dispatchBuildInstanceEnv
 * @description Applies an optional deploy-specific env builder to a canonical
 * env object. Generic topology code never knows project env key names; callers
 * register builders by deploy id. The runner-owned container id is applied last.
 * @param {object} options - Dispatch context.
 * @param {string} options.deployId - Deployment id used to select a builder.
 * @param {object} options.instance - Expanded instance descriptor.
 * @param {string} options.environment - development or production.
 * @param {Object<string,string>} options.baseEnv - Parsed canonical env file.
 * @param {string} options.containerDeployId - Runner-derived deployment id.
 * @param {Object<string,Function>} [options.builders] - Deploy id to env builder registry.
 * @returns {Object<string,string>} Complete materialized env object.
 * @memberof ServerConfBuilder
 */
const dispatchBuildInstanceEnv = ({
  deployId,
  instance,
  environment,
  baseEnv = {},
  containerDeployId,
  builders = {},
}) => {
  const builder = builders[deployId];
  const env = builder ? builder({ deployId, instance, environment, env: { ...baseEnv } }) : { ...baseEnv };
  if (!env || typeof env !== 'object' || Array.isArray(env))
    throw new TypeError(`dispatchBuildInstanceEnv: builder for "${deployId}" must return an env object`);
  return { ...env, CONTAINER_DEPLOY_ID: containerDeployId };
};

/**
 * Loads the optional `instanceEnv` hook of the product of a deploy. Without one the canonical env is copied
 * unchanged.
 * @param {string} deployId - Deployment id in `dd-<project>` form.
 * @returns {Promise<Function|null>} Project env builder, when provided.
 * @memberof ServerConfBuilder
 */
const loadProjectInstanceEnvBuilder = (deployId) => loadProductHook(deployId, 'instanceEnv');

/**
 * @method selectConfInstances
 * @description Filters expanded instances for a deploy target. Targeting a
 * template id (`mmo-server`) selects the whole instance family; targeting a
 * concrete id (`mmo-server-forest`) selects just that one.
 * @param {Array<object>} instances - Expanded entries from {@link loadConfInstances}.
 * @param {string} id - Target instance id or template id.
 * @returns {Array<object>} Matching entries.
 * @memberof ServerConfBuilder
 */
const selectConfInstances = (instances, id) =>
  instances.filter((instance) => instance.id === id || instance.templateId === id);

/**
 * @method undeclaredInstanceBuildsFactory
 * @description The builds of a template family that the topology no longer declares: each
 * `<id>-<env>` manifest directory of the project and each private instance build of a world
 * `<family>-<variant>` that no instance has.
 * @param {object} params
 * @param {string} params.family - The template id.
 * @param {Array<object>} params.instances - The expanded instances of the deploy.
 * @param {string} params.env - `development` | `production`.
 * @param {string} params.deploymentsPath - `<project>/manifests/deployments`.
 * @param {string} params.buildsPath - `engine-private/conf/<deploy-id>/instances`.
 * @returns {string[]} The paths to remove.
 * @memberof ServerConfBuilder
 */
const undeclaredInstanceBuildsFactory = ({ family, instances, env, deploymentsPath, buildsPath }) => {
  const declared = new Set(instances.map((instance) => instance.id));
  const undeclared = (name) => name.startsWith(`${family}-`) && !declared.has(name);
  const entries = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []);
  return [
    ...entries(deploymentsPath)
      .filter((entry) => entry.endsWith(`-${env}`) && undeclared(entry.slice(0, -`-${env}`.length)))
      .map((entry) => `${deploymentsPath}/${entry}`),
    ...entries(buildsPath)
      .filter(undeclared)
      .map((entry) => `${buildsPath}/${entry}`),
  ];
};

/**
 * @method resolveEnvScoped
 * @description Resolves a conf value that may be declared either shared or
 * env-scoped. An instance block is written as `{ ...spec }` when both
 * environments share it and as `{ development: {...}, production: {...} }` when
 * they do not; both shapes reach the manifest factories, which expect the
 * resolved one.
 * @param {object|undefined} value - Shared or env-scoped block.
 * @param {string} env - `development` | `production`.
 * @returns {object|undefined} The block for `env`, or the value unchanged when it is shared.
 * @memberof ServerConfBuilder
 */
const resolveEnvScoped = (value, env) => (value && (value.development || value.production) ? value[env] : value);

/**
 * @method instancePortFactory
 * @description The port an instance is reached on for an environment.
 * Development prefers the instance's debug port when it declares one, so a
 * local runtime can expose a debugger without the production port moving.
 * @param {object} instance - Expanded instance entry.
 * @param {string} env - `development` | `production`.
 * @param {boolean} [container] - Resolve the container-side port (`toPort`) instead of the proxied one (`fromPort`).
 * @returns {number|undefined} The effective port.
 * @memberof ServerConfBuilder
 */
const instancePortFactory = ({ instance, env, container = false }) => {
  const [port, debugPort] = container
    ? [instance.toPort, instance.toDebugPort]
    : [instance.fromPort, instance.fromDebugPort];
  return env === 'development' && debugPort ? debugPort : port;
};

/**
 * @method deployHostsFactory
 * @description Every hostname a deploy terminates: the ones its `conf.server.json`
 * serves directly, plus the ones its `conf.instances.json` instances serve.
 *
 * Both sets reach the browser through the one Gateway the deploy owns, so both
 * have to appear in its listener's certificate list and in the `/etc/hosts` pass
 * — an instance host missing from either is unreachable even though its workload
 * and route are correct.
 *
 * Every declared hostname is returned, not just the ones being deployed right
 * now: the Gateway is per deploy, not per run, and a certificate reference it
 * carries for a hostname the environment never provisioned is unresolvable —
 * which costs the listener, and with it every other hostname on it.
 * @param {string} deployId - Deployment identifier.
 * @returns {Array<string>} Unique hostnames, deploy hosts first.
 * @memberof ServerConfBuilder
 */
const deployHostsFactory = (deployId) => {
  const confServerPath = `./engine-private/conf/${deployId}/conf.server.json`;
  const serverHosts = fs.existsSync(confServerPath) ? Object.keys(loadConfServerJson(confServerPath)) : [];
  const instanceHosts = loadConfInstances(deployId).map((instance) => instance.host);
  return [...new Set([...serverHosts, ...instanceHosts].filter(Boolean))];
};

/**
 * @method instanceStatusPageDeployIdFactory
 * @description Status page documents are identical across a family's variants,
 * so the resources holding them are named after the template instance and
 * shared by every variant route.
 * @param {string} deployId - Parent deployment identifier.
 * @param {object} instance - Expanded instance entry.
 * @returns {string} Family-scoped deploy id owning the status page resources.
 * @memberof ServerConfBuilder
 */
const instanceStatusPageDeployIdFactory = (deployId, instance) => `${deployId}-${instance.templateId || instance.id}`;

/**
 * @method instanceStatusPageEntriesFactory
 * @description Resolves every `customStatusPages` entry an instance declares
 * into the document to copy and the place under the static root to copy it to.
 *
 * Single source of truth for the two sides that must agree exactly: the
 * destination comes from the same {@link UnderpostGateway.statusPageAssetPathFactory}
 * the HTTPRoute rewrites to, so a variant's page lands where that variant's rule
 * points — `/FOREST/404` at `<host>/FOREST/status-pages/404/index.html`, and the
 * default variant at `<host>/root/status-pages/404/index.html`.
 * @param {Array<object>} instances - Expanded instance entries.
 * @param {string} [projectPath] - Project root override; omit to derive one per instance.
 * @returns {Array<{host: string, path: string, status: string, assetPath: string, sourcePath: string}>}
 *   One entry per declared page, skipping entries missing a status or a source.
 * @memberof ServerConfBuilder
 */
const instanceStatusPageEntriesFactory = ({ instances = [], projectPath }) =>
  instances.flatMap((instance) =>
    (instance.customStatusPages || [])
      .filter((page) => page?.status && page?.hostPath)
      .map((page) => ({
        host: instance.host,
        path: instance.path,
        status: `${page.status}`,
        assetPath: statusPageAssetPathFactory({ host: instance.host, path: instance.path, status: page.status })
          .assetPath,
        sourcePath: dir.normalize(`${projectPath || instanceProjectPathFactory(instance)}/${page.hostPath}`),
      })),
  );

/**
 * @method nextTrafficFactory
 * @description The colour a promote routes to next.
 *
 * The single definition of the blue/green flip. An explicit request wins; with no
 * colour live yet the canonical first colour is `blue`.
 * @param {string} [liveTraffic] - Colour currently routed, or empty when none is.
 * @param {string} [requestedTraffic] - Explicitly requested colour, if any.
 * @returns {string} `blue` or `green`.
 * @memberof ServerConfBuilder
 */
const nextTrafficFactory = (liveTraffic = '', requestedTraffic = '') =>
  requestedTraffic === 'blue' || requestedTraffic === 'green'
    ? requestedTraffic
    : liveTraffic === 'blue'
      ? 'green'
      : 'blue';

/**
 * @method schedulableNodeFactory
 * @description Narrows a chosen node name to one the cluster actually has.
 *
 * Node defaults are guessed from the environment when no cluster flag is given —
 * `development` implies a kind cluster and therefore `kind-worker`. That guess is
 * wrong on a `--dev` kubeadm cluster, and for a `hostNetwork` listener pinned by
 * `nodeSelector` it is fatal rather than merely suboptimal: nothing schedules,
 * and the name persists in the live object so every later run inherits it.
 *
 * A control-plane node is the last resort, not the first: on a multi-node cluster
 * the public listener belongs on a worker. With no node list to check against the
 * caller's choice is returned untouched — an unreadable cluster is not evidence
 * the name is wrong.
 * @param {Array<object>} [nodes] - Rows from `kubectl get nodes` (NAME, STATUS, ROLES).
 * @param {string} [node] - The chosen node name.
 * @returns {{node: string, corrected: boolean}} The name to use, and whether it had to change.
 * @memberof ServerConfBuilder
 */
const schedulableNodeFactory = ({ nodes = [], node = '' }) => {
  const named = nodes.filter((entry) => entry?.NAME);
  if (named.length === 0) return { node, corrected: false };
  if (node && named.some((entry) => entry.NAME === node)) return { node, corrected: false };
  // STATUS can be a comma-joined list (e.g. "Ready,SchedulingDisabled").
  const ready = named.filter((entry) => `${entry.STATUS || ''}`.split(',').includes('Ready'));
  const pool = ready.length > 0 ? ready : named;
  const worker = pool.find((entry) => !`${entry.ROLES || ''}`.includes('control-plane'));
  return { node: (worker || pool[0]).NAME, corrected: true };
};

/**
 * @method stopPlanFactory
 * @description Resolves which colour-suffixed Deployments a stop should remove.
 *
 * Four ways to name them, in precedence order:
 *
 * 1. A literal comma path names the Deployments outright and every flag is
 *    ignored — the caller already knows the exact object, so nothing is derived
 *    and nothing else can be caught by accident.
 * 2. `deployId` alone selects that deploy's PWA workload and no custom instance.
 * 3. `deployId` with `instanceId` selects only those custom instances, never the
 *    PWA workload; a template id expands to its whole variant family, since each
 *    variant is its own Deployment. An id that matches no instance is refused.
 * 4. `instanceId` without `deployId` is refused: an instance id is only unique
 *    inside a deploy, so acting on it alone would be a guess.
 *
 * Colour selection is separate: `traffic` names the colours explicitly (a comma
 * list, so `blue,green` stops both), and without it each target resolves to the
 * blue/green partner of whatever it is currently serving — the colour that is by
 * definition not carrying traffic.
 * @param {string} [path] - Literal comma-separated Deployment names.
 * @param {string} [deployId] - Deploy id whose workload or instances are targeted.
 * @param {string} [instanceId] - Comma-separated instance or template ids.
 * @param {string} [traffic] - Comma-separated colours; empty means the inactive one.
 * @param {string} [env] - `development` | `production`.
 * @param {Function} [instancesFor] - `(instanceId) => Array<object>` expanded instances.
 * @param {Function} [liveTrafficOf] - `(target) => 'blue' | 'green' | '' | null`.
 * @returns {{deployments: Array<object>, error: string|null}} The plan, or why there isn't one.
 * @memberof ServerConfBuilder
 */
const stopPlanFactory = ({
  path = '',
  deployId = '',
  instanceId = '',
  traffic = '',
  env = '',
  instancesFor = () => [],
  liveTrafficOf = () => '',
}) => {
  const list = (value) =>
    `${value || ''}`
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);

  const literal = list(path);
  if (literal.length > 0)
    return {
      deployments: literal.map((deployment) => ({ deployment, kind: 'literal', id: deployment, host: '', colour: '' })),
      error: null,
    };

  const instanceIds = list(instanceId);
  if (!deployId)
    return {
      deployments: [],
      error:
        instanceIds.length > 0
          ? '--instance-id requires --deploy-id: an instance id is only unique inside a deploy'
          : 'nothing to stop: pass a literal deployment path, or --deploy-id',
    };

  const requestedRaw = list(traffic);
  const requested = requestedRaw.filter((colour) => colour === 'blue' || colour === 'green');
  if (requestedRaw.length > 0 && requested.length === 0)
    return { deployments: [], error: `--traffic accepts blue and/or green, got: ${requestedRaw.join(',')}` };

  const targets = [];
  if (instanceIds.length === 0) targets.push({ id: deployId, host: '', kind: 'pwa' });
  const unknown = [];
  for (const id of instanceIds) {
    const instances = instancesFor(id);
    if (instances.length === 0) unknown.push(id);
    for (const instance of instances)
      targets.push({ id: `${deployId}-${instance.id}`, host: instance.host || '', kind: 'instance' });
  }
  if (unknown.length > 0)
    return { deployments: [], error: `--instance-id matches no instance of ${deployId}: ${unknown.join(',')}` };

  const deployments = [];
  const seen = new Set();
  for (const target of targets)
    for (const colour of requested.length > 0 ? requested : [nextTrafficFactory(liveTrafficOf(target))]) {
      const deployment = `${target.id}-${env}-${colour}`;
      if (seen.has(deployment)) continue;
      seen.add(deployment);
      deployments.push({ ...target, colour, deployment });
    }
  return { deployments, error: null };
};

/**
 * @method trafficFromRoutingInfoFactory
 * @description Reads a deployment's live colour out of the routing text that
 * carries it.
 *
 * Legacy stacks name the backend Service `<deployId>-<env>-<colour>-service`;
 * the stable traffic Service names the same value in `spec.selector.app` without
 * the `-service` suffix. The colour therefore reads the same way during and
 * after migration. Kept pure and separate
 * from the read so one host's routing text can be matched against several
 * deployments and environments without fetching it again.
 *
 * With `env` given the match is anchored on the full `<deployId>-<env>-` prefix:
 * essential on a shared multi-instance host, where one object holds several
 * variants' routes on possibly different colours, and where an unanchored match
 * would return a sibling's answer. `dd-cyberia-mmo-server` never matches
 * `dd-cyberia-mmo-server-forest` this way.
 * @param {string} [info] - Routing text (route object YAML and/or Nginx block).
 * @param {string} deployId - Deployment identifier the colour is wanted for.
 * @param {string} [env] - `development` | `production`; omitted falls back to a whole-text match.
 * @returns {string|null} `blue`, `green`, or null when the text names neither.
 * @memberof ServerConfBuilder
 */
const trafficFromRoutingInfoFactory = ({ info = '', deployId = '', env = '' }) => {
  if (!`${info}`.trim()) return null;
  if (env) {
    const escaped = `${deployId}`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = `${info}`.match(new RegExp(`${escaped}-${env}-(blue|green)(?:-service)?(?:\\s|$)`));
    return match ? match[1] : null;
  }
  return `${info}`.match('blue') ? 'blue' : `${info}`.match('green') ? 'green' : null;
};

/**
 * @method trafficProbePathsFactory
 * @description The literal paths a conf.server.json route should be probed on,
 * matching the `replicas`/`singleReplica` convention `loadReplicas` expands for
 * a real build (see push-bundle/pull-bundle): a `singleReplica` route is never
 * itself served, so probing its canonical path always reads as unrouted; a
 * plain `replicas` route serves the canonical path in addition to each replica.
 * Read-only by design — a traffic report must not mutate conf.server.json as a
 * side effect of being read, unlike `loadReplicas`.
 * @param {object} [routeConf] - `confServer[host][path]` entry.
 * @param {string} routePath - The canonical path key.
 * @returns {Array<string>} Paths to probe for this route.
 * @memberof ServerConfBuilder
 */
const trafficProbePathsFactory = (routeConf = {}, routePath) => {
  const replicas = Array.isArray(routeConf.replicas) ? routeConf.replicas : [];
  if (replicas.length === 0) return [routePath];
  return routeConf.singleReplica ? replicas : [routePath, ...replicas];
};

/**
 * @method deployTrafficEntriesFactory
 * @description Every routable deployment a deploy id owns, of both kinds.
 *
 * The two kinds are named differently in the cluster and resolved from different
 * conf files, which is exactly why a colour report has to build them together:
 * the PWA workload is one Deployment per deploy id serving whatever hosts its
 * `conf.server.json` declares, while each expanded custom instance is its own
 * Deployment behind one host sub-path.
 * @param {string} deployId - Deployment identifier.
 * @param {string} env - `development` | `production`.
 * @returns {Array<{kind: string, deployId: string, id: string, host: string, path: string, deployment: string}>} One entry per routable deployment.
 * @memberof ServerConfBuilder
 */
const deployTrafficEntriesFactory = ({ deployId, env }) => {
  const entries = [];
  const confServerPath = `./engine-private/conf/${deployId}/conf.server.json`;
  if (fs.existsSync(confServerPath)) {
    const confServer = loadConfServerJson(confServerPath);
    for (const host of Object.keys(confServer))
      entries.push({
        kind: 'pwa',
        deployId,
        id: deployId,
        host,
        path:
          Object.keys(confServer[host])
            .flatMap((routePath) => trafficProbePathsFactory(confServer[host][routePath], routePath))
            .join(' ') || '/',
        deployment: `${deployId}-${env}`,
      });
  }
  for (const instance of loadConfInstances(deployId))
    entries.push({
      kind: 'instance',
      deployId,
      id: `${deployId}-${instance.id}`,
      host: instance.host,
      path: instance.path || '/',
      deployment: `${deployId}-${instance.id}-${env}`,
    });
  return entries;
};

/**
 * @method hostIngressFactsFactory
 * @description What the cluster's routing objects say about each hostname: which
 * kind describes it, whether it is served over TLS, and whether HTTP/3 is on.
 *
 * None of the three can be read from the route object alone. The kind is which
 * object exists; TLS lives on the Gateway's listener (an HTTPRoute never carries
 * it) or on an HTTPProxy's `virtualhost.tls`; and HTTP/3 is a `ClientTrafficPolicy`
 * targeting that Gateway. So the answer is a correlation across four kinds, done
 * once for the whole cluster rather than per row.
 *
 * A hostname described by both kinds is a leftover from switching stacks; the
 * HTTPRoute wins, matching the precedence the shared ingress routes it with.
 * @param {Array<object>} [httpRoutes] - HTTPRoute items.
 * @param {Array<object>} [httpProxies] - HTTPProxy items.
 * @param {Array<object>} [gateways] - Gateway items.
 * @param {Array<object>} [clientTrafficPolicies] - ClientTrafficPolicy items.
 * @returns {Object<string,{route: string, tls: boolean, http3: boolean}>} Facts by hostname.
 * @memberof ServerConfBuilder
 */
const hostIngressFactsFactory = ({
  httpRoutes = [],
  httpProxies = [],
  gateways = [],
  clientTrafficPolicies = [],
} = {}) => {
  const tlsGateways = new Set(
    gateways
      .filter((gateway) =>
        (gateway?.spec?.listeners || []).some((listener) => `${listener?.protocol}`.toUpperCase() === 'HTTPS'),
      )
      .map((gateway) => gateway?.metadata?.name)
      .filter(Boolean),
  );
  // QUIC only exists where TLS does, so a policy naming a Gateway with no HTTPS
  // listener describes nothing — the same reason the policy is emitted scoped to
  // the HTTPS section in the first place.
  const http3Gateways = new Set(
    clientTrafficPolicies
      .filter((policy) => policy?.spec?.http3 !== undefined)
      .flatMap((policy) => [...(policy?.spec?.targetRefs || []), policy?.spec?.targetRef].filter(Boolean))
      .map((ref) => ref?.name)
      .filter((name) => name && tlsGateways.has(name)),
  );

  const facts = {};
  for (const proxy of httpProxies) {
    const host = proxy?.spec?.virtualhost?.fqdn;
    if (!host) continue;
    facts[host] = { route: 'HTTPProxy', tls: !!proxy?.spec?.virtualhost?.tls, http3: false };
  }
  for (const route of httpRoutes) {
    const parents = (route?.spec?.parentRefs || []).map((ref) => ref?.name).filter(Boolean);
    const tls = parents.some((name) => tlsGateways.has(name));
    const http3 = parents.some((name) => http3Gateways.has(name));
    for (const host of route?.spec?.hostnames || []) if (host) facts[host] = { route: 'HTTPRoute', tls, http3 };
  }
  return facts;
};

/**
 * @method curlStatusChainFactory
 * @description Extracts the response chain emitted by `curl -L -v -i -s`.
 * Verbose response lines are authoritative because `-i` can duplicate the same
 * headers on stdout. A write-out marker supplies the final code when curl did
 * not emit a verbose response (and `000` when no HTTP response was received).
 * CONNECT tunnel acknowledgements are transport setup, not host responses, and
 * are deliberately excluded from the displayed chain.
 * @param {string} [raw] - Combined curl stdout/stderr.
 * @returns {Array<string>} Ordered three-digit response codes.
 * @memberof ServerConfBuilder
 */
const curlStatusChainFactory = (raw = '') => {
  const text = `${raw || ''}`;
  const verbose = [...text.matchAll(/^< HTTP\/\S+\s+([0-9]{3})(?![^\n]*Connection established)/gim)].map(
    (match) => match[1],
  );
  const headers = [...text.matchAll(/^HTTP\/\S+\s+([0-9]{3})(?![^\n]*Connection established)/gim)].map(
    (match) => match[1],
  );
  const chain = verbose.length > 0 ? verbose : headers;
  const finalCode = /UNDERPOST_CURL_FINAL=([0-9]{3})/.exec(text)?.[1] || '';
  if (finalCode && finalCode !== '000' && chain[chain.length - 1] !== finalCode) chain.push(finalCode);
  if (chain.length === 0) chain.push(finalCode || '000');
  return chain;
};

/**
 * @method publicProbeArgsFactory
 * @description The curl arguments of one public probe. The traffic report and the ingress event
 * share them, so both agree on what "reachable" means.
 *
 * `-L` follows the real redirect chain, `-v` supplies one response line per hop,
 * `-i` keeps full response headers available, and `-s` removes only the progress
 * meter. The body is discarded so a report stays bounded even when a host
 * returns a large application page.
 * @param {string} url - Absolute URL to probe.
 * @param {object} [options]
 * @param {number} [options.maxTimeSeconds=12] - Limit of the whole probe, redirects included.
 * @returns {string[]} curl arguments.
 * @memberof ServerConfBuilder
 */
const publicProbeArgsFactory = (url, { maxTimeSeconds = 12 } = {}) => [
  '-L',
  '-v',
  '-i',
  '-s',
  '--connect-timeout',
  '3',
  '--max-time',
  `${maxTimeSeconds}`,
  '--max-redirs',
  '10',
  '-o',
  '/dev/null',
  '-w',
  '\nUNDERPOST_CURL_FINAL=%{http_code}\n',
  url,
];

/**
 * @method publicIngressProbeFactory
 * @description Probes one public URL and blocks until it answers.
 * @param {string} url - Absolute URL to probe.
 * @returns {Array<string>} Ordered response codes; `['000']` when nothing answered.
 * @memberof ServerConfBuilder
 */
const publicIngressProbeFactory = (url) => {
  if (!url) return ['000'];
  return curlStatusChainFactory(
    shellExec(`curl ${publicProbeArgsFactory(url).map(shellArgumentFactory).join(' ')} 2>&1 || true`, {
      stdout: true,
      silent: true,
      silentOnError: true,
      disableLog: true,
    }),
  );
};

/**
 * @method publicIngressUrlsFactory
 * @description Every public URL a deploy list publishes, from the same conf the
 * traffic report reads.
 * @param {string[]} [deployList] - Deploy ids.
 * @param {string} [env='production'] - Environment whose routes are published.
 * @returns {Array<{host: string, path: string, url: string}>} Distinct routable URLs.
 * @memberof ServerConfBuilder
 */
const publicIngressUrlsFactory = (deployList = [], env = 'production') => {
  const urls = new Map();
  for (const deployId of deployList)
    for (const entry of deployTrafficEntriesFactory({ deployId, env }))
      for (const routePath of `${entry.path || '/'}`.split(' ').filter(Boolean)) {
        const path = routePath.startsWith('/') ? routePath : `/${routePath}`;
        try {
          const url = new URL(path, `https://${entry.host}`).href;
          if (!urls.has(url)) urls.set(url, { host: entry.host, path, url });
        } catch {
          /* a host the conf cannot turn into a URL is not routable */
        }
      }
  return [...urls.values()];
};

/**
 * @method trafficTableRowsFactory
 * @description Resolves the live colour of each routable deployment, optionally
 * narrowed to a set of hosts.
 *
 * Cluster lookups are injected so the shaping stays a pure resolution over the
 * conf. An entry whose colour cannot be read is reported with an empty colour
 * rather than dropped — "no route published" is the answer, not an absence.
 * @param {Array<object>} [entries] - Entries from {@link ServerConfBuilder.deployTrafficEntriesFactory}.
 * @param {Array<string>} [hosts] - Hosts to report on; empty reports every host.
 * @param {Function} liveTrafficOf - `(entry) => 'blue' | 'green' | '' | null`.
 * @param {Function} servesTraffic - `(entry, colour) => boolean`.
 * @returns {Array<object>} Entries with `traffic` and `serving` resolved.
 * @memberof ServerConfBuilder
 */
const trafficTableRowsFactory = ({
  entries = [],
  hosts = [],
  liveTrafficOf = () => '',
  servesTraffic = () => false,
}) => {
  const wanted = new Set(hosts.filter(Boolean));
  return entries
    .filter((entry) => wanted.size === 0 || wanted.has(entry.host))
    .map((entry) => {
      const traffic = liveTrafficOf(entry) || '';
      return {
        ...entry,
        traffic,
        serving: isTrafficServingFactory({
          liveTraffic: traffic,
          hasReadyEndpoints: (colour) => servesTraffic(entry, colour),
        }),
      };
    });
};

/**
 * @method hostRenderInstancesFactory
 * @description The instances a shared host's routing must be rendered from.
 *
 * A host's Nginx server block and its HTTPRoute are single objects shared by
 * every variant on that host, so both are rewritten whole on every promote.
 * Rendering them from the declared set alone therefore deletes the routes of any
 * variant that is still deployed but no longer declared — silently taking down a
 * workload this deploy was never asked to touch.
 *
 * Each variant sub-path is its own deployment, so a variant loses its route only
 * once its workload is actually gone. `preserved` carries the descriptors last
 * published for this host; a declared entry always wins, since it is the current
 * truth for that id.
 * @param {Array<object>} [declared] - Instances the conf declares for this host.
 * @param {Array<object>} [preserved] - Instances last published for this host.
 * @param {Function} [isDeployed] - `(instance) => boolean`, true while its workload exists.
 * @returns {Array<object>} Declared entries, plus still-deployed preserved ones.
 * @memberof ServerConfBuilder
 */
const hostRenderInstancesFactory = ({ declared = [], preserved = [], isDeployed = () => false }) => {
  const declaredIds = new Set(declared.map((instance) => instance.id));
  return [
    ...declared,
    ...preserved.filter((instance) => instance?.id && !declaredIds.has(instance.id) && isDeployed(instance)),
  ];
};

/**
 * @method isTrafficServingFactory
 * @description Whether a routed colour is actually carrying traffic.
 *
 * The one gate every no-backend fallback checkpoint is conditional on, shared by
 * `run sync` and `run instance`. A colour is serving only when it is both routed
 * and still has a ready endpoint: a route can name a colour whose workload is
 * long gone, and taking a host offline to prove a fallback is only acceptable
 * when nothing is serving it.
 * @param {string} [liveTraffic] - Colour currently routed, or empty when none is.
 * @param {Function} hasReadyEndpoints - `(colour) => boolean`.
 * @returns {boolean} True when that colour is routed and reachable.
 * @memberof ServerConfBuilder
 */
const isTrafficServingFactory = ({ liveTraffic = '', hasReadyEndpoints = () => false }) =>
  !!liveTraffic && hasReadyEndpoints(liveTraffic);

/**
 * @method instanceTrafficPlanFactory
 * @description Resolves, for each instance, the colour routed now and the colour
 * to route next, and which instances are actually serving on the live one.
 *
 * `serving` is the precondition for the no-backend fallback checkpoint, which
 * routes the edge at a colour that has no Deployment yet. That is correct on a
 * first bring-up and an outage on a re-deploy, and a routed colour is only real
 * traffic when it still has a ready endpoint — a route alone can name a colour
 * whose workload is long gone.
 *
 * Cluster lookups are injected so this stays a pure resolution over the conf.
 * @param {Array<object>} [instances] - Expanded instance entries.
 * @param {string} [requestedTraffic] - Explicitly requested colour, if any.
 * @param {Function} liveTrafficOf - `(instance) => 'blue' | 'green' | '' | null`.
 * @param {Function} servesTraffic - `(instance, colour) => boolean`, true when that colour has a ready endpoint.
 * @returns {{liveTrafficById: Object<string,string>, targetTrafficById: Object<string,string>, serving: Array<object>}} The plan.
 * @memberof ServerConfBuilder
 */
const instanceTrafficPlanFactory = ({
  instances = [],
  requestedTraffic = '',
  liveTrafficOf = () => '',
  servesTraffic = () => false,
}) => {
  const liveTrafficById = {};
  const targetTrafficById = {};
  const serving = [];
  for (const instance of instances) {
    const liveTraffic = liveTrafficOf(instance) || '';
    liveTrafficById[instance.id] = liveTraffic;
    targetTrafficById[instance.id] = nextTrafficFactory(liveTraffic, requestedTraffic);
    if (isTrafficServingFactory({ liveTraffic, hasReadyEndpoints: (colour) => servesTraffic(instance, colour) }))
      serving.push(instance);
  }
  return { liveTrafficById, targetTrafficById, serving };
};

/**
 * @method instanceInterceptStatusesFactory
 * @description The statuses the gateway intercepts for one instance, and the
 * context directory each is answered from.
 *
 * Driven entirely by what the instance declares: every `customStatusPages` entry
 * answers its own status, and those declarations are also what upstream-failure
 * codes fall back to — a variant whose workload is gone should show the same page
 * as one that has no such route, because to the client they are the same thing.
 * @param {object} instance - Expanded instance entry.
 * @returns {Object<string,string>} Status code → context directory under the instance sub-path.
 * @memberof ServerConfBuilder
 */
const instanceInterceptStatusesFactory = (instance) => {
  const statuses = {};
  for (const page of instance?.customStatusPages || []) {
    if (!page?.status || !page?.hostPath) continue;
    const context = `status-pages/${page.status}`;
    statuses[page.status] = context;
    // Custom instances do not have the PWA's `maintenanceDefault` SSR view.
    // Their declared status document is therefore also the only useful answer
    // while the binary is absent or still becoming Ready. Nginx preserves the
    // original 502/503/504 code while substituting this document, so clients
    // can distinguish an unavailable runtime from the instance's own 404.
    for (const failureStatus of [502, 503, 504]) if (!statuses[failureStatus]) statuses[failureStatus] = context;
  }
  return statuses;
};

/**
 * @method instanceWorkloadMatchesFactory
 * @description The requests of a `redirect` instance that its workload answers: its `servicePaths` and every WebSocket
 * upgrade. The edge answers all its other requests with the redirect.
 * @param {object} instance - Expanded instance entry with a `redirect`.
 * @returns {Array<{type: string, path: string, headers?: Array<{name: string, value: string}>}>}
 * @memberof ServerConfBuilder
 */
const instanceWorkloadMatchesFactory = ({ path = '/', servicePaths = [] }) => [
  ...servicePaths.map((servicePath) => ({ type: 'PathPrefix', path: `${path === '/' ? '' : path}${servicePath}` })),
  { type: 'PathPrefix', path, headers: [{ name: 'Upgrade', value: 'websocket' }] },
];

/**
 * @method instanceBackendFactory
 * @description The backend of an instance in a route rule: its stable traffic Service, its port and its path rewrite.
 * @param {{deployId: string, instance: object, env: string}} params
 * @returns {{serviceId: string, port: number, pathRewritePolicy?: Array<object>}}
 * @memberof ServerConfBuilder
 */
const instanceBackendFactory = ({ deployId, instance, env }) => ({
  port: instancePortFactory({ instance, env }),
  serviceId: Underpost.deploy.trafficServiceNameFactory({ deployId: `${deployId}-${instance.id}`, env }),
  pathRewritePolicy: instance.pathRewritePolicy,
});

/**
 * @method instanceProxyRoutesFactory
 * @description Renders the Contour HTTPProxy route block for every instance
 * sharing a host.
 * @param {string} deployId - Parent deployment identifier.
 * @param {Array<object>} instances - Expanded instance entries bound to one host.
 * @param {string} env - `development` | `production`.
 * @param {Object<string,string>} trafficById - Instance id → traffic colour.
 * @returns {string} Concatenated route YAML.
 * @memberof ServerConfBuilder
 */
const instanceProxyRoutesFactory = ({ deployId, instances, env, trafficById }) =>
  sortInstancesByPath(instances)
    .flatMap((instance) => {
      const { path, redirect } = instance;
      const workload = instanceBackendFactory({ deployId, instance, env });
      if (!redirect) return Underpost.deploy.deploymentYamlServiceFactory({ path, ...workload });
      return [
        ...instanceWorkloadMatchesFactory(instance).map((match) =>
          Underpost.deploy.deploymentYamlServiceFactory({ path: match.path, headers: match.headers, ...workload }),
        ),
        Underpost.deploy.deploymentYamlRedirectFactory({ path, redirect }),
      ];
    })
    .join('');

/**
 * @method instanceHttpRouteRulesFactory
 * @description Renders the Gateway API rules for every instance sharing a host:
 * the workload rule for each instance sub-path, plus the edge-served status page
 * rules declared by that instance's `customStatusPages`. An instance with a
 * `redirect` shows no page: its workload takes {@link instanceWorkloadMatchesFactory},
 * and the edge redirects the rest.
 *
 * Variant paths are preserved by default, so the selected runtime receives the
 * same URL that the client requested. An explicit generic `pathRewritePolicy`
 * is still passed through for unrelated workloads that define one directly.
 * @param {string} deployId - Parent deployment identifier.
 * @param {Array<object>} instances - Expanded instance entries bound to one host.
 * @param {string} env - `development` | `production`.
 * @param {Object<string,string>} trafficById - Instance id → traffic colour.
 * @param {object} [options] - Runner options (namespace, gateway/QUIC settings).
 * @param {Array<string>} [servedStatuses] - Statuses whose document reached the static tree; undefined means all declared.
 * @returns {string} Concatenated rule YAML.
 * @memberof ServerConfBuilder
 */
const instanceHttpRouteRulesFactory = ({ deployId, instances, env, trafficById, options, servedStatuses }) => {
  const { http3, altSvc } = Underpost.ingress.gatewayApiConfigFactory(options, env);
  const sorted = sortInstancesByPath(instances);
  // The `/` status fallback is only emitted when no workload claims the root
  // path: two rules matching `/` would leave gateway precedence ambiguous.
  const rootClaimed = sorted.some((instance) => (instance.path || '/') === '/');
  let rules = '';
  for (const [i, instance] of sorted.entries()) {
    const workload = instanceBackendFactory({ deployId, instance, env });
    if (instance.redirect) {
      rules += Underpost.ingress.httpRouteRuleFactory({
        matches: instanceWorkloadMatchesFactory(instance),
        ...workload,
        altSvc: http3 ? altSvc : undefined,
      });
      rules += Underpost.ingress.httpRouteRuleFactory({ path: instance.path, redirect: instance.redirect });
      continue;
    }
    rules += Underpost.ingress.statusPageRouteRulesFactory({
      deployId: instanceStatusPageDeployIdFactory(deployId, instance),
      host: instance.host,
      basePath: instance.path,
      statusPages: instance.customStatusPages,
      altSvc: http3 ? altSvc : undefined,
      catchAll: !rootClaimed && i === sorted.length - 1,
      servedStatuses,
      options: { ...options, env },
    });
    // An instance that declares a status page is reached through the shared
    // gateway, which proxies to its workload and intercepts the errors. One that
    // declares none is routed straight there, so the extra hop only exists where
    // it buys something. Any explicit generic `pathRewritePolicy` moves to the
    // gateway with the workload route.
    const intercepted = Object.keys(instanceInterceptStatusesFactory(instance)).length > 0;
    rules += Underpost.ingress.httpRouteRuleFactory({
      path: instance.path,
      ...(intercepted ? Underpost.ingress.gatewayBackendFactory({ ...options, env }) : workload),
      altSvc: http3 ? altSvc : undefined,
    });
  }
  return rules;
};

/**
 * @method clusterTypeFactory
 * @description The cluster runtime a set of options selects, as the string every
 * command line and volume context spells it.
 * @param {object} [options] - Options carrying the cluster flags.
 * @param {string} [defaultType] - Type when no flag is set; `kind` everywhere except workflows that never provision one.
 * @returns {string} `k3s` | `kubeadm` | `kind`.
 * @memberof ServerConfBuilder
 */
const clusterTypeFactory = (options = {}, defaultType = 'kind') =>
  options.k3s ? 'k3s' : options.kubeadm ? 'kubeadm' : defaultType;

/**
 * A row returned by {@link UnderpostKubectl.get}. Column names come from
 * `kubectl get -o wide`; Services expose their port column as `PORT(S)`.
 *
 * @typedef {Object<string, string|undefined>} ExposeKubernetesResource
 * @property {string} NAME - Kubernetes resource name.
 */

/**
 * @method exposeTcpPortsFactory
 * @description Extracts TCP Service ports from a parsed
 * `kubectl get svc -o wide` row. NodePort suffixes are ignored, so
 * `8080:32080/TCP` resolves to Service port `8080`.
 * @param {ExposeKubernetesResource} resource - Parsed Kubernetes resource row.
 * @returns {number[]} Positive TCP Service ports in the order reported by kubectl.
 * @memberof ServerConfBuilder
 */
const exposeTcpPortsFactory = (resource) =>
  `${resource?.['PORT(S)'] || ''}`
    .split(',')
    .filter((port) => port.includes('/TCP'))
    .map((port) => parseInt(port.split(':')[0]))
    .filter((port) => Number.isInteger(port) && port > 0);

/**
 * @method exposePathPartsFactory
 * @description Parses a comma-separated expose runner path into safe literal
 * Kubernetes name fragments. These are literal fragments, not regular
 * expressions or shell input.
 * @param {string} [path=''] - Comma-separated Service or Pod name fragments.
 * @returns {string[]} Trimmed, non-empty literal resource-name fragments.
 * @throws {Error} When no fragment is supplied or a fragment contains
 * characters outside `[a-zA-Z0-9._-]`.
 * @memberof ServerConfBuilder
 */
const exposePathPartsFactory = (path = '') => {
  const parts = `${path}`
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) throw new Error('Expose requires a Service or Pod name in path');
  if (parts.some((part) => !/^[a-zA-Z0-9._-]+$/.test(part)))
    throw new Error(`Invalid Kubernetes resource name match: ${path}`);
  return parts;
};

/**
 * @method exposePartialMatchesFactory
 * @description Selects every resource whose `NAME` contains any requested
 * literal path fragment. Results follow path-fragment order, with an exact name
 * before partial names in each group, then lexical name order. The input array
 * is not mutated.
 * @param {ExposeKubernetesResource[]} resources - Parsed Kubernetes resource rows.
 * @param {string[]} pathParts - Literal name fragments from {@link exposePathPartsFactory}.
 * @returns {ExposeKubernetesResource[]} Matching resource rows in deterministic order.
 * @memberof ServerConfBuilder
 */
const exposePartialMatchesFactory = (resources, pathParts) =>
  resources
    .filter(({ NAME }) => pathParts.some((part) => `${NAME || ''}`.includes(part)))
    .sort((a, b) => {
      const pathIndexA = pathParts.findIndex((part) => `${a.NAME || ''}`.includes(part));
      const pathIndexB = pathParts.findIndex((part) => `${b.NAME || ''}`.includes(part));
      const exactA = a.NAME === pathParts[pathIndexA] ? 0 : 1;
      const exactB = b.NAME === pathParts[pathIndexB] ? 0 : 1;
      return pathIndexA - pathIndexB || exactA - exactB || `${a.NAME}`.localeCompare(`${b.NAME}`);
    });

/**
 * @method exposePortListFactory
 * @description Parses and validates a comma-separated CLI port list.
 * @param {string|number} [value=''] - Comma-separated port values.
 * @param {string} [optionName='ports'] - Option name used in validation errors.
 * @returns {number[]} Ordered TCP ports, preserving their CLI indices.
 * @throws {Error} When an item is empty, non-integer, or outside `1..65535`.
 * @memberof ServerConfBuilder
 */
const exposePortListFactory = (value = '', optionName = 'ports') => {
  if (value === '' || value === undefined || value === null) return [];
  const values = `${value}`.split(',').map((port) => port.trim());
  if (values.some((port) => port === '')) throw new Error(`Invalid ${optionName}: ${value}`);
  const ports = values.map(Number);
  if (ports.some((port) => !Number.isInteger(port) || port < 1 || port > 65535))
    throw new Error(`Invalid ${optionName}: ${value}`);
  return ports;
};

/**
 * A validated Kubernetes port-forward mapping.
 *
 * @typedef {Object} ExposePortMapping
 * @property {string} kindType - Kubernetes resource kind (`svc` or `pod`).
 * @property {string} name - Kubernetes resource name.
 * @property {number} localPort - Host-side listening port.
 * @property {number} remotePort - Service or container-side destination port.
 */

/**
 * @method exposePortPlanFactory
 * @description Builds a complete, collision-free port-forward plan. With more
 * than one matched resource, container and host port lists map by resource
 * index. With one resource, list items map pairwise to multiple ports.
 * @param {object} options - Port planning options.
 * @param {ExposeKubernetesResource[]} options.resources - Ordered matched resources.
 * @param {string} options.kindType - Kubernetes resource kind (`svc` or `pod`).
 * @param {number[]} [options.containerPorts=[]] - Explicit destination ports.
 * @param {number[]} [options.hostPorts=[]] - Explicit host listening ports.
 * @param {function(ExposeKubernetesResource): number[]} [options.portsOf=exposeTcpPortsFactory] - Declared-port resolver.
 * @returns {ExposePortMapping[]} Complete port-forward mappings.
 * @throws {Error} When list cardinality cannot map by resource/port index, no
 * destination port exists, an explicit host port repeats, or an automatic port
 * cannot fit inside `1..65535`.
 * @memberof ServerConfBuilder
 */
const exposePortPlanFactory = ({
  resources,
  kindType,
  containerPorts = [],
  hostPorts = [],
  portsOf = exposeTcpPortsFactory,
}) => {
  const resourceCount = resources.length;
  const multipleResources = resourceCount > 1;
  if (multipleResources && containerPorts.length > 0 && containerPorts.length !== resourceCount)
    throw new Error(`--expose-container-ports requires ${resourceCount} ports for ${resourceCount} resources`);
  if (multipleResources && hostPorts.length > 0 && hostPorts.length !== resourceCount)
    throw new Error(`--expose-host-ports requires ${resourceCount} ports for ${resourceCount} resources`);

  const portGroups = resources.map((resource, resourceIndex) => {
    const declaredPorts = [...new Set(portsOf(resource))];
    let remotePorts = [];
    if (containerPorts.length > 0) {
      remotePorts = multipleResources ? [containerPorts[resourceIndex]] : [...containerPorts];
    } else if (hostPorts.length > 0 && !multipleResources) {
      remotePorts = hostPorts.map((hp) => (declaredPorts.includes(hp) ? hp : null)).filter(Boolean);
      if (remotePorts.length !== hostPorts.length) {
        remotePorts = declaredPorts.slice(0, hostPorts.length);
      }
    } else {
      remotePorts = declaredPorts;
    }
    if (remotePorts.length === 0)
      throw new Error(`No declared TCP port for ${kindType}/${resource.NAME}; pass --expose-container-ports <ports>`);
    const localPorts = hostPorts.length ? (multipleResources ? [hostPorts[resourceIndex]] : [...hostPorts]) : [];
    if (localPorts.length > 0 && localPorts.length !== remotePorts.length)
      throw new Error(
        `Host/container port counts differ for ${kindType}/${resource.NAME}: ${localPorts.length}/${remotePorts.length}`,
      );
    return { resource, remotePorts, localPorts };
  });

  const plan = [];
  const usedLocalPorts = new Set();
  for (const { resource, remotePorts, localPorts } of portGroups)
    for (const [portIndex, remotePort] of remotePorts.entries()) {
      const explicitLocalPort = localPorts[portIndex];
      let localPort = explicitLocalPort || remotePort;
      if (explicitLocalPort && usedLocalPorts.has(localPort))
        throw new Error(`Duplicate --expose-host-ports value: ${localPort}`);
      while (!explicitLocalPort && usedLocalPorts.has(localPort)) localPort++;
      if (localPort > 65535) throw new Error(`No valid host port remains for ${kindType}/${resource.NAME}`);
      usedLocalPorts.add(localPort);
      plan.push({ kindType, name: resource.NAME, localPort, remotePort });
    }
  return plan;
};
/**
 * @method clusterContextFactory
 * @description The inverse of {@link ServerConfBuilder.clusterTypeFactory}: a
 * cluster type as the option flags a runner reads.
 *
 * A workflow resolves its cluster type once and passes it to spawned commands as
 * `--${clusterType}`. A runner invoked in-process gets no such string — it sees
 * the raw options, where every consumer independently defaults to kind: the
 * image pull (`docker exec kind-worker`), the node resolution behind hostPath
 * `nodeAffinity`, and the volume cluster context. This carries the choice across
 * that boundary.
 * @param {string} clusterType - `kubeadm` | `k3s` | `kind`.
 * @returns {{kind: boolean, kubeadm: boolean, k3s: boolean}} Mutually exclusive context flags.
 * @memberof ServerConfBuilder
 */
const clusterContextFactory = (clusterType) => ({
  kind: clusterType === 'kind',
  kubeadm: clusterType === 'kubeadm',
  k3s: clusterType === 'k3s',
});

/**
 * @method waitForPort
 * @description Polls a TCP port until it reaches the wanted state.
 *
 * Single source of truth for every "is it listening yet" wait: a port-forward
 * coming up locally, a freshly provisioned node's sshd, and the closed edge that
 * proves a reboot actually started. The probe is a native connect rather than a
 * shelled-out one, so it needs neither a shell nor `timeout` on the host and
 * reports the same result on every platform.
 * @param {number} port - Port to probe.
 * @param {string} [host] - Host to probe.
 * @param {boolean} [open] - Wanted state: true waits for the port to accept, false waits for it to refuse.
 * @param {number} [timeoutMs] - Maximum wait window.
 * @param {number} [intervalMs] - Delay between attempts.
 * @param {number} [connectTimeoutMs] - Per-attempt connect timeout.
 * @returns {Promise<boolean>} True once the wanted state is observed, false on timeout.
 * @memberof ServerConfBuilder
 */
const waitForPort = async ({
  port,
  host = '127.0.0.1',
  open = true,
  timeoutMs = 60 * 1000,
  intervalMs = 2000,
  connectTimeoutMs = 5000,
}) => {
  const probe = () =>
    new Promise((resolve) => {
      const socket = new net.Socket();
      const done = (reachable) => {
        socket.destroy();
        resolve(reachable);
      };
      socket.setTimeout(connectTimeoutMs);
      socket.once('connect', () => done(true));
      socket.once('timeout', () => done(false));
      socket.once('error', () => done(false));
      socket.connect(port, host);
    });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await probe()) === open) return true;
    await delay(intervalMs);
  }
  logger.warn(`Port ${host}:${port} was not ${open ? 'reachable' : 'closed'} within timeout`, { timeoutMs });
  return false;
};

/**
 * Publishes the runtime configuration of a deploy to its configuration repository: an explicit operator write, never
 * a deploy step. The branch tip becomes exactly the allowlisted projection of engine-private at its HEAD (the
 * `conf.*.json` and `package.json` of the deploy and its replicas); every other path, credential files included, leaves
 * it. A credential in the projection refuses it ({@link publishProjection}).
 *
 * @method publishWorkloadConfig
 * @param {string} deployId - A deploy id (e.g. `dd-cyberia`).
 * @param {object} [options]
 * @param {boolean} [options.dryRun] - Stage and scan the projection and report it; push nothing.
 * @param {string} [options.expectHead] - The remote head of the reviewed dry run, or `empty`.
 * @param {string} [options.branch] - The branch channel; `main` otherwise.
 * @param {string} [options.owner] - The GitHub owner of the configuration repository.
 * @param {Function} [options.metadata] - Reads the live repository metadata.
 * @param {string} [options.token] - The GitHub credential of the publication; the ambient one otherwise.
 * @returns {Promise<object>} The receipt.
 * @memberof ServerConfBuilder
 */
const publishWorkloadConfig = async (
  deployId,
  { dryRun = false, expectHead, branch, owner = process.env.GITHUB_USERNAME, metadata, token } = {},
) => {
  const name = Underpost.repo.configRepoFactory(deployId);
  if (name === 'engine-private') throw new Error(`engine-private is not the configuration repository of ${deployId}`);
  const commit = headRevision('./engine-private');
  const files = configTreeAt({ checkout: './engine-private', commit, deployId });
  if (!files.some(({ path }) => path === `conf/${deployId}/conf.server.json`))
    throw new Error(`engine-private ${commit.slice(0, 12)} holds no conf/${deployId}/conf.server.json`);
  return publishProjection({
    repository: `${owner}/${name}`,
    role: 'workload-config',
    source: { repository: 'engine-private', commit },
    files,
    check: async ({ tree, paths }) => ({
      problems: configTreeProblems({
        files: paths.map((path) => ({ path, content: fs.readFileSync(`${tree}/${path}`, 'utf8') })),
        deployId,
      }),
    }),
    subject: commitMessageFactory({ type: 'ci', scope: 'engine-core-conf', description: `Update ${deployId} conf` }),
    branch,
    dryRun,
    expectHead,
    metadata,
    token,
  });
};

/**
 * Stages every change of a checkout and, when there is one, commits it and pushes it to a repository.
 * @method publishCheckout
 * @param {object} params
 * @param {string} params.path - The checkout.
 * @param {string} params.repository - `owner/repo` the commit is pushed to.
 * @param {string} params.message - The commit message.
 * @returns {boolean} Whether there was a change to publish.
 * @memberof ServerConfBuilder
 */
const publishCheckout = ({ path, repository, message }) => {
  runGit(['add', '-A', '.'], { cwd: path });
  if (!gitOutput(['status', '--porcelain'], { cwd: path })) {
    logger.info('No changes to publish', { repository });
    return false;
  }
  commitChanges({ path, message });
  pushRepository({ path, repository });
  return true;
};

/**
 * The place of an engine path in a deploy's source repo, which sits beside the engine and
 * holds each source at the same path.
 * @method deploySourceRepoPath
 * @param {string} repoName - Source repo (e.g. `engine-prototype-private`).
 * @param {string} sourcePath - Engine path (e.g. `src/client/components/healthcare`).
 * @returns {string}
 * @memberof ServerConfBuilder
 */
const deploySourceRepoPath = (repoName, sourcePath) => `../${repoName}/${sourcePath}`;

/**
 * Mirrors a deploy's catalog sources from the engine working tree to its source repo. The
 * engine ignores every one of these paths, so an edit made there never reaches a diff; the
 * source repo is where it is reviewed and committed. Each path the engine holds is replaced
 * wholesale there (removed, then copied) so the source repo's `git status` reads as exactly
 * the engine tree's state, deletions included. The engine copies stay in place: this is a
 * copy, not a move. A path the engine tree does not hold is left untouched in the source repo.
 *
 * @method syncDeployIdSourcesBack
 * @param {string} repoName - Source repo (e.g. `engine-prototype-private`).
 * @param {string[]} [sourcePaths=[]] - Catalog `sourcePaths`.
 * @returns {string[]} The source repo paths that were mirrored.
 * @memberof ServerConfBuilder
 */
const syncDeployIdSourcesBack = (repoName, sourcePaths = []) => {
  const mirrored = [];
  for (const sourcePath of sourcePaths) {
    if (!fs.existsSync(sourcePath)) continue;
    const repoPath = deploySourceRepoPath(repoName, sourcePath);
    fs.removeSync(repoPath);
    fs.copySync(sourcePath, repoPath);
    mirrored.push(repoPath);
  }
  return mirrored;
};

/**
 * Brings a deploy's catalog sources into line ahead of the build copy step. The engine
 * working tree is the working copy and the source repo its git view, so a path the engine
 * already holds is mirrored out to the repo ({@link syncDeployIdSourcesBack}) and only a
 * path the engine lacks is copied in. Nothing is moved: the repo's working tree keeps every
 * file, so a build never leaves it reading as wholesale deletions, and an engine-side edit is
 * never overwritten by the repo's copy. Safe to rerun: each step is guarded by `existsSync`.
 *
 * @method syncDeployIdSources
 * @param {string} repoName - Source repo (e.g. `engine-prototype-private`).
 * @param {string[]} [sourcePaths=[]] - Catalog `sourcePaths`.
 * @returns {boolean} `true` when any sources were declared, else `false`.
 * @memberof ServerConfBuilder
 */
const syncDeployIdSources = (repoName, sourcePaths = []) => {
  if (!sourcePaths.length) return false;
  for (const dir of ['src/api', 'src/client/components', 'src/client/public', 'src/client/services'])
    fs.mkdirSync(dir, { recursive: true });
  syncDeployIdSourcesBack(repoName, sourcePaths);
  for (const sourcePath of sourcePaths) {
    const repoPath = deploySourceRepoPath(repoName, sourcePath);
    if (!fs.existsSync(sourcePath) && fs.existsSync(repoPath)) fs.copySync(repoPath, sourcePath);
  }
  return true;
};

const TEMPLATE_REPOSITORY_NAME = 'pwa-microservices-template';

/**
 * @method gitOriginRepositoryName
 * @description Repository name a checkout's `origin` points at, without the `.git`
 * suffix, or `null` when the path is not a work tree or declares no origin.
 * @param {string} repoPath - Local repository path.
 * @returns {string|null}
 * @memberof ServerConfBuilder
 */
const gitOriginRepositoryName = (repoPath) => {
  if (!fs.existsSync(`${repoPath}/.git`)) return null;
  const name = remoteUrl(repoPath).split('/').pop();
  return name ? name.replace(/\.git$/, '') : null;
};

/**
 * @method ensureTemplateCheckout
 * @description Guarantees `toPath` is a checkout of the template repository, cloning it
 * when it is missing or belongs to another repository.
 *
 * Publishing steps swap the checkout's `.git` for a product repository's history, so an
 * assembly that trusted whatever `.git` it found would read another product's identity
 * back into the base template `package.json`.
 *
 * @param {object} params
 * @param {string} params.toPath - Template checkout path.
 * @param {string} [params.githubUsername] - Owner of the template repository.
 * @param {boolean} [params.noClone=false] - Fail instead of cloning a missing/foreign checkout.
 * @returns {boolean} `true` when the checkout was restored.
 * @memberof ServerConfBuilder
 */
const ensureTemplateCheckout = ({ toPath, githubUsername, noClone = false }) => {
  const owner = githubUsername || 'underpostnet';
  const repository = `${owner}/${TEMPLATE_REPOSITORY_NAME}`;
  if (gitOriginRepositoryName(toPath) === TEMPLATE_REPOSITORY_NAME) return false;
  if (noClone) throw new Error(`buildTemplate: ${toPath} is not a ${repository} checkout (--no-clone)`);
  logger.warn('Restoring template checkout', { toPath, repository });
  // The clone takes the place of the checkout only once it is complete; a failed one leaves it as it is.
  cloneRepository({ repository, destination: dir.resolve(toPath), replace: true });
  return true;
};

/**
 * @method pruneTemplateWorkTree
 * @description Empties the template checkout of everything a build reconstructs, so a
 * source renamed or deleted in the engine — or a client bundle belonging to another
 * deploy id — cannot survive from a previous run into the assembled output.
 * @param {string} toPath - Template checkout path.
 * @param {string[]} preservedEntries - Top level entries to keep (git history, installed modules).
 * @returns {void}
 * @memberof ServerConfBuilder
 */
const pruneTemplateWorkTree = (toPath, preservedEntries = []) => {
  for (const entry of fs.readdirSync(toPath)) {
    if (preservedEntries.includes(entry)) continue;
    fs.removeSync(`${toPath}/${entry}`);
  }
};

/**
 * Marker in the engine `.gitignore` where the engine-only prototype rules start.
 * @constant {string}
 * @memberof ServerConfBuilder
 */
const GITIGNORE_PROTOTYPE_BOUNDARY = '# Ignore ERP / CRM custom prototypes src';

/**
 * The `.gitignore` a generated repository carries: the engine rules before the prototype
 * boundary. Without it, `git add .` after an install commits `node_modules`.
 * @method templateGitignoreFactory
 * @param {string} [source='.gitignore'] - Engine `.gitignore` path.
 * @returns {string} File content.
 * @memberof ServerConfBuilder
 */
const templateGitignoreFactory = (source = '.gitignore') =>
  fs.readFileSync(source, 'utf8').split(GITIGNORE_PROTOTYPE_BOUNDARY)[0];

/**
 * Rebuilds the standalone `pwa-microservices-template` from scratch out of the current
 * engine source tree.
 *
 * Clones the template repo next to the engine when the checkout is missing or belongs to
 * another repository, empties it so the result cannot inherit anything from a previous run,
 * then syncs every engine-tracked file the template is allowed to carry
 * ({@link validateTemplatePath}), drops the engine-only paths and every product's `templatePaths`, restores the template's
 * own CI workflows + guest services, and rewrites `package.json` / `package-lock.json` / `README`
 * so the result is a standalone, installable project. Throws on failure; callers own exit codes.
 *
 * Product catalogs are read dynamically ({@link module:packages/underpost-cli/src/server/build/catalog.js} `loadProductCatalogs`),
 * so this stays decoupled from — and survives removal of — any product module.
 *
 * @method buildTemplate
 * @param {object} [options]
 * @param {string} [options.srcPath='./'] - Engine source root to sync from.
 * @param {string} [options.toPath='../pwa-microservices-template'] - Template output path.
 * @param {boolean} [options.noClone=false] - Fail instead of cloning when the checkout is missing or foreign.
 * @returns {Promise<void>}
 * @memberof ServerConfBuilder
 */
const buildTemplate = async ({ srcPath = './', toPath = '../pwa-microservices-template', noClone = false } = {}) => {
  const walk = (await import('ignore-walk')).default;
  const { TEMPLATE_RESTORE_PATHS, TEMPLATE_PRESERVED_ENTRIES, TEMPLATE_KEYWORDS, TEMPLATE_DESCRIPTION, ENGINE_GRAPH } =
    await loadWorkspaceModule('catalog', { root: srcPath });
  const { loadProductCatalogs } = await import('@underpostnet/runtime/catalog');
  const githubUsername = process.env.GITHUB_USERNAME;

  logger.info('Build template', { srcPath, toPath });

  const sourceFiles = (
    await new Promise((resolve) =>
      walk({ path: srcPath, ignoreFiles: [`.gitignore`], includeEmpty: false, follow: false }, (...args) =>
        resolve(args[1]),
      ),
    )
  ).filter((p) => !p.startsWith('.git'));

  ensureTemplateCheckout({ toPath, githubUsername, noClone });
  shellExec(`cd ${toPath} && git config core.filemode false`);
  pruneTemplateWorkTree(toPath, TEMPLATE_PRESERVED_ENTRIES);

  for (const copyPath of sourceFiles) {
    if (copyPath === 'NaN') continue;
    const absolutePath = `${srcPath}/${copyPath}`;
    if (!validateTemplatePath(absolutePath)) continue;

    const folder = dir.dirname(`${toPath}/${copyPath}`);
    if (!fs.existsSync(folder)) fs.mkdirSync(folder, { recursive: true });

    logger.info('build', `${toPath}/${copyPath}`);
    fs.copyFileSync(absolutePath, `${toPath}/${copyPath}`);
  }

  fs.copySync(`./src/client/public/default`, `${toPath}/src/client/public/default`);
  // The walker filter above drops every `.git*` entry, `.gitignore` included.
  fs.writeFileSync(`${toPath}/.gitignore`, templateGitignoreFactory(`${srcPath}/.gitignore`), 'utf8');

  // Preserve the template's own README + package.json identity before merging engine metadata.
  for (const checkoutPath of ['README.md', 'package.json']) shellExec(`cd ${toPath} && git checkout ${checkoutPath}`);

  // Drop every path a product owns, then the engine-only workflows, deploy tree and code graph.
  for (const productPath of (await loadProductCatalogs(workspaceRootFactory())).flatMap((catalog) => catalog.templatePaths))
    fs.removeSync(`${toPath}${productPath}`);
  for (const path of ['.github', 'deploy', ENGINE_GRAPH.out]) fs.removeSync(`${toPath}/${path}`);
  const deploymentManifests = `${toPath}/manifests/deployment`;
  if (fs.existsSync(deploymentManifests))
    for (const name of fs.readdirSync(deploymentManifests).filter((entry) => entry.startsWith('dd-')))
      fs.removeSync(`${deploymentManifests}/${name}`);

  fs.mkdirSync(`${toPath}/.github/workflows`, { recursive: true });
  for (const restorePath of TEMPLATE_RESTORE_PATHS)
    fs.copySync(restorePath, `${toPath}/${restorePath}`, { overwrite: true });

  // ── package.json: take engine deps/scripts/version under the template identity. ──
  const originPackageJson = JSON.parse(fs.readFileSync('./package.json', 'utf8'));
  const templatePackageJson = JSON.parse(fs.readFileSync(`${toPath}/package.json`, 'utf8'));
  const templateName = TEMPLATE_REPOSITORY_NAME;

  templatePackageJson.dependencies = originPackageJson.dependencies;
  templatePackageJson.devDependencies = originPackageJson.devDependencies;
  templatePackageJson.version = originPackageJson.version;
  templatePackageJson.scripts = originPackageJson.scripts;
  templatePackageJson.overrides = originPackageJson.overrides;
  templatePackageJson.workspaces = originPackageJson.workspaces;
  templatePackageJson.name = templateName;
  // The npm packages of the platform are the ones of underpostnet/underpost.
  templatePackageJson.private = true;
  templatePackageJson.description = TEMPLATE_DESCRIPTION;
  templatePackageJson.keywords = TEMPLATE_KEYWORDS;
  delete templatePackageJson.scripts['build:template'];
  fs.writeFileSync(`${toPath}/package.json`, JSON.stringify(templatePackageJson, null, 4), 'utf8');

  // ── package-lock.json: mirror engine packages, with the template name/version on the root entry. ──
  const originPackageLockJson = JSON.parse(fs.readFileSync('./package-lock.json', 'utf8'));
  const templatePackageLockJson = JSON.parse(fs.readFileSync(`${toPath}/package-lock.json`, 'utf8'));
  const originBasePackageLock = structuredClone(templatePackageLockJson.packages['']);
  templatePackageLockJson.name = templateName;
  templatePackageLockJson.version = originPackageLockJson.version;
  templatePackageLockJson.packages = originPackageLockJson.packages;
  templatePackageLockJson.packages[''].name = templateName;
  templatePackageLockJson.packages[''].version = originPackageLockJson.version;
  templatePackageLockJson.packages[''].hasInstallScript = originBasePackageLock.hasInstallScript;
  templatePackageLockJson.packages[''].license = originBasePackageLock.license;
  fs.writeFileSync(`${toPath}/package-lock.json`, JSON.stringify(templatePackageLockJson, null, 4), 'utf8');

  fs.writeFileSync(
    `${toPath}/README.md`,
    fs
      .readFileSync('./README.md', 'utf8')
      .replace('<!-- template-title -->', '#### Base template for pwa/api-rest projects.'),
    'utf8',
  );
};

const updatePrivateTemplateRepo = async () => {
  const templatePath = '/home/dd/pwa-microservices-template';
  const parentPath = dir.dirname(templatePath);
  fs.removeSync(templatePath);
  shellExec('npm run build:template', { cwd: '/home/dd/engine' });
  const repository = 'underpostnet/pwa-microservices-template-private';
  const gitDir = `${parentPath}/pwa-microservices-template-private.git`;
  cloneRepository({ repository, destination: gitDir, bare: true, replace: true });
  fs.removeSync(`${templatePath}/.git`);
  fs.moveSync(gitDir, `${templatePath}/.git`);
  shellExec(
    ['npm install --omit=dev --ignore-scripts', 'git init', ...Underpost.repo.gitIdentityCommands()].join(' && '),
    {
      cwd: templatePath,
    },
  );
  publishCheckout({ path: templatePath, repository, message: 'Update template' });
};

/**
 * @method updatePrivateEngineSourceRepo
 * @description Publishes the assembled template of a deploy id to its private source channel
 * `engine-<idPart>-private`, the source the private image is built from. The branch tip becomes exactly the
 * projection, whatever the repository held before; credential paths or a gitleaks finding refuse it
 * ({@link publishProjection}). The commit records the engine commit that generated it.
 *
 * Assumes the deploy id template has already been assembled at the template path
 * (`node bin/build <deployId> --channel private --source-sync` assembles it first).
 * @param {string} deployId - Concrete deploy id (e.g. `dd-core`).
 * @param {object} [options]
 * @param {boolean} [options.dryRun] - Stage and scan the projection and report it; push nothing.
 * @param {string} [options.expectHead] - The remote head of the reviewed dry run, or `empty`.
 * @param {string} [options.branch] - The branch channel; `main` otherwise.
 * @param {Function} [options.metadata] - Reads the live repository metadata.
 * @param {Function} [options.scan] - The secret scan of a directory; gitleaks otherwise.
 * @param {string} [options.templatePath] - The assembled template.
 * @param {string} [options.token] - The GitHub credential of the publication; the ambient one otherwise.
 * @returns {Promise<object>} The receipt.
 * @memberof ServerConfBuilder
 */
const updatePrivateEngineSourceRepo = async (
  deployId,
  {
    dryRun = false,
    expectHead,
    branch,
    metadata,
    scan = gitleaksScan,
    templatePath = '/home/dd/pwa-microservices-template',
    token,
  } = {},
) => {
  if (!fs.existsSync(templatePath))
    throw new Error(`updatePrivateEngineSourceRepo: assemble the template first (node bin/build ${deployId})`);
  const owner = process.env.GITHUB_USERNAME || 'underpostnet';
  return publishProjection({
    repository: `${owner}/${Underpost.repo.engineSourceRepoFactory(deployId, 'private')}`,
    role: 'private-source-channel',
    source: { repository: 'engine', commit: gitOutput(['rev-parse', 'HEAD'], { cwd: process.cwd() }) },
    directory: templatePath,
    force: [COVERAGE_BUNDLE_DIRECTORY],
    check: async ({ tree, paths }) => {
      const report = dir.join(fs.mkdtempSync(dir.join(os.tmpdir(), 'underpost-scan-')), 'gitleaks.json');
      try {
        const scanned = await scan(tree, { report });
        return {
          scan: scanned,
          problems: [
            ...credentialPaths(paths).map((path) => ({ path, class: 'secret', rule: 'credential-path' })),
            ...(scanned.findings ? [{ path: '(tree)', class: 'source', rule: `${scanned.findings} gitleaks findings` }] : []),
          ],
        };
      } finally {
        fs.removeSync(dir.dirname(report));
      }
    },
    subject: `Update ${Underpost.repo.engineSourceRepoFactory(deployId, 'private')}`,
    branch,
    dryRun,
    expectHead,
    metadata,
    token,
  });
};

/**
 * @function clusterInstancesFactory
 * @description Binds the instance ids requested by the `cluster` runner to the
 * deploys that actually declare them.
 *
 * An instance belongs to a deploy through that deploy's own
 * `conf.instances.json` — nothing else relates the two — so the same id under a
 * different deploy is a different workload, and an id no deploy declares is a
 * typo rather than a silent no-op. A deploy without the file simply has no
 * instances.
 *
 * Ids are returned as requested, not expanded: `run instance` owns variant
 * expansion, so a template id (`mmo-server`) is handed over whole and deploys
 * its whole family. Hosts *are* expanded, because they are needed before any
 * instance runs — `/etc/hosts` is written in one pass for every host the
 * gateway will serve.
 * @param {Array<string>} deployList - Deploy ids being brought up.
 * @param {string} [instanceList] - Comma-separated instance/template ids, as `--instance-id` takes them.
 * @returns {{ byDeployId: Object<string,{ids: Array<string>, hosts: Array<string>}>, unmatched: Array<string> }}
 *   Per-deploy selection, and the requested ids no deploy declares.
 */
const clusterInstancesFactory = (deployList = [], instanceList = '') => {
  const requested = `${instanceList || ''}`
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  const byDeployId = Object.fromEntries(
    deployList.map((deployId) => {
      if (requested.length === 0) return [deployId, { ids: [], hosts: [] }];
      const confInstances = loadConfInstances(deployId);
      const matched = requested
        .map((id) => ({ id, instances: selectConfInstances(confInstances, id) }))
        .filter((entry) => entry.instances.length > 0);
      return [
        deployId,
        {
          ids: matched.map((entry) => entry.id),
          hosts: [...new Set(matched.flatMap((entry) => entry.instances.map((instance) => instance.host)))],
        },
      ];
    }),
  );
  return {
    byDeployId,
    unmatched: requested.filter((id) => !deployList.some((deployId) => byDeployId[deployId].ids.includes(id))),
  };
};

export {
  cleanDeployEnvFiles,
  deployEnvNamesFactory,
  instanceEnvFilePath,
  Config,
  loadConf,
  loadConfInstances,
  dispatchBuildInstanceEnv,
  loadProjectInstanceEnvBuilder,
  loadInstanceTopology,
  readConfInstances,
  selectConfInstances,
  undeclaredInstanceBuildsFactory,
  buildApiSrc,
  addApiConf,
  addWsConf,
  buildWsSrc,
  getDataDeploy,
  validateTemplatePath,
  getPathsSSR,
  generateSecurePassword,
  resolveReplicaCount,
  awaitDeployMonitor,
  buildApiConf,
  buildClientStaticConf,
  getTlsHosts,
  CLUSTER_CAPTURES_PATH,
  CLUSTER_CONF_PATH,
  CLUSTER_MIGRATIONS_PATH,
  CONF_MANIFEST_BASENAME,
  confManifestPath,
  clusterContextFactory,
  clusterTypeFactory,
  exposeTcpPortsFactory,
  exposePathPartsFactory,
  exposePartialMatchesFactory,
  exposePortListFactory,
  exposePortPlanFactory,
  deployHostsFactory,
  clusterInstancesFactory,
  instanceHttpRouteRulesFactory,
  instanceInterceptStatusesFactory,
  instancePortFactory,
  instanceProxyRoutesFactory,
  instanceStatusPageDeployIdFactory,
  instanceStatusPageEntriesFactory,
  deployTrafficEntriesFactory,
  publicProbeArgsFactory,
  trafficProbePathsFactory,
  hostIngressFactsFactory,
  curlStatusChainFactory,
  publicIngressProbeFactory,
  publicIngressUrlsFactory,
  hostRenderInstancesFactory,
  instanceTrafficPlanFactory,
  isTrafficServingFactory,
  nextTrafficFactory,
  schedulableNodeFactory,
  stopPlanFactory,
  trafficFromRoutingInfoFactory,
  trafficTableRowsFactory,
  resolveEnvScoped,
  sortInstancesByPath,
  waitForPort,
  publishWorkloadConfig,
  deploySourceRepoPath,
  syncDeployIdSources,
  syncDeployIdSourcesBack,
  gitOriginRepositoryName,
  ensureTemplateCheckout,
  pruneTemplateWorkTree,
  templateGitignoreFactory,
  buildTemplate,
  updatePrivateTemplateRepo,
  updatePrivateEngineSourceRepo,
};
