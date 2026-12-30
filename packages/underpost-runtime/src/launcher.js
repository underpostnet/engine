/**
 * Launches the runtimes of an application. The platform owns `nodejs`; a product catalog declares the runtimes of its
 * product (`runtimes: { <id>: '<path in the product directory>' }`). The loader validates the id, keeps the module
 * inside its owner's directory, refuses a runtime of another product, and checks the runtime contract: a default export
 * with `createApp(context)`, and an optional `service` with `start()`. Every path resolves from an explicit
 * application root.
 * @module @underpost/runtime/launcher
 */

import fs from 'fs-extra';
import nodePath from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadProductCatalogs } from './catalog.js';
import { getInstanceContext, readConfJson } from './config.js';
import { hostPortsFactory, listenPortController, listenServerFactory, logRuntimeRouter } from './http.js';
import { loggerFactory } from './logging.js';
import { clearAwaitDeploy } from './status.js';

const logger = loggerFactory(import.meta);

/**
 * The runtimes the platform owns, by id, relative to the application root.
 * @constant {Object<string, string>}
 */
const PLATFORM_RUNTIMES = Object.freeze({ nodejs: 'src/runtime/express/express.js' });

/** A runtime id. */
const RUNTIME_ID = /^[a-z][a-z0-9-]*$/;

const runtimeError = (message) => Object.assign(new Error(`[runtime] ${message}`), { expected: true });

/**
 * The runtime registry of an application root: each runtime id with its module, its owner and the directory the module
 * must stay in.
 * @param {string} root - The application root.
 * @returns {Promise<Map<string, {owner: string, directory: string, module: string}>>} Absolute paths.
 * @throws {Error} On an invalid id, or one id that two owners declare.
 */
const runtimeRegistryFactory = async (root) => {
  if (!root) throw runtimeError('the registry needs the application root');
  const registry = new Map(
    Object.entries(PLATFORM_RUNTIMES).map(([id, path]) => [
      id,
      { owner: 'platform', directory: nodePath.join(root, 'src/runtime'), module: nodePath.join(root, path) },
    ]),
  );
  for (const { deployId, runtimes = {} } of await loadProductCatalogs(root)) {
    const directory = nodePath.join(root, 'src/projects', deployId.slice('dd-'.length));
    for (const [id, path] of Object.entries(runtimes)) {
      if (!RUNTIME_ID.test(id)) throw runtimeError(`${deployId} declares the invalid runtime id ${JSON.stringify(id)}`);
      if (registry.has(id)) throw runtimeError(`${deployId} and ${registry.get(id).owner} both declare runtime ${id}`);
      registry.set(id, { owner: deployId, directory, module: nodePath.resolve(directory, path) });
    }
  }
  return registry;
};

/**
 * The module of a runtime, after its checks: a known id, a module inside its owner's directory after every symbolic
 * link resolves, and an owner that is the platform or the deploy itself.
 * @param {string} runtime - Runtime id.
 * @param {object} [options]
 * @param {string} [options.deployId] - The deploy that starts it; a product runtime serves its own deploys only.
 * @param {string} options.root - The application root.
 * @returns {Promise<{owner: string, module: string, path: string}>} `path` is relative to the root.
 */
const resolveRuntimeModule = async (runtime, { deployId = '', root } = {}) => {
  if (!RUNTIME_ID.test(`${runtime ?? ''}`)) throw runtimeError(`invalid runtime id ${JSON.stringify(runtime)}`);
  const entry = (await runtimeRegistryFactory(root)).get(runtime);
  if (!entry) throw runtimeError(`no product catalog declares runtime ${runtime}`);
  if (entry.owner !== 'platform' && deployId && deployId !== entry.owner && !deployId.startsWith(`${entry.owner}-`))
    throw runtimeError(`runtime ${runtime} belongs to ${entry.owner}, not to ${deployId}`);
  if (!fs.existsSync(entry.module)) throw runtimeError(`runtime ${runtime}: ${entry.module} does not exist`);
  const directory = fs.realpathSync(entry.directory);
  const module = fs.realpathSync(entry.module);
  if (!module.startsWith(`${directory}${nodePath.sep}`))
    throw runtimeError(`runtime ${runtime}: ${entry.module} leaves ${entry.directory}`);
  return { owner: entry.owner, module, path: nodePath.relative(fs.realpathSync(root), module) };
};

/**
 * Loads a runtime and checks its contract.
 * @param {string} runtime - Runtime id.
 * @param {object} [options] - {@link resolveRuntimeModule} options.
 * @returns {Promise<{createApp: Function, service?: {start: Function}}>}
 */
const loadRuntimeModule = async (runtime, options = {}) => {
  const { module } = await resolveRuntimeModule(runtime, options);
  const loaded = (await import(pathToFileURL(module).href)).default;
  if (typeof loaded?.createApp !== 'function')
    throw runtimeError(`runtime ${runtime}: the default export of ${module} has no createApp`);
  if (loaded.service !== undefined && typeof loaded.service?.start !== 'function')
    throw runtimeError(`runtime ${runtime}: its service has no start`);
  return loaded;
};

/**
 * Reads the server configuration and builds each host path with its runtime module, then starts each product service
 * once.
 * @param {{root: string}} options - The application root.
 * @returns {Promise<void>}
 */
const buildRuntime = async ({ root } = {}) => {
  if (!root) throw runtimeError('buildRuntime needs the application root');
  const deployId = process.env.DEPLOY_ID;

  const initPort = parseInt(process.env.PORT) + 1;
  let currentPort = initPort;

  // Load Configuration — resolve env: secret references at actual server runtime
  const confServer = readConfJson(deployId, 'server', { resolve: true, loadReplicas: true, root });
  const confSSR = readConfJson(deployId, 'ssr', { root });
  const confClient = readConfJson(deployId, 'client', { root });
  // The local port of every host path, in the order this loop assigns them.
  const ports = hostPortsFactory(confServer, initPort);
  // A runtime module loads when a path runs it. Each product service starts once, after every path is built.
  const services = new Set();

  // Iterate through hosts and paths
  for (const host of Object.keys(confServer)) {
    let singleReplicaOffsetPortCount = 0;
    const rootHostPath = `/public/${host}`;
    for (const path of Object.keys(confServer[host])) {
      confServer[host][path].port = currentPort;
      const {
        runtime,
        port,
        client,
        apis,
        consumes,
        apiExtensions,
        publicRoutes,
        origins,
        directory,
        ws,
        mailer,
        db,
        redirect,
        peer,
        singleReplica,
        replicas,
        valkey,
        apiBaseHost,
        apiBaseProxyPath,
        useLocalSsl,
        grpc,
      } = confServer[host][path];

      // Calculate context data
      const { redirectTarget, singleReplicaOffsetPortSum } = await getInstanceContext({
        deployId,
        redirect,
        singleReplica,
        replicas,
        peer,
        root,
      });

      if (singleReplicaOffsetPortSum > 0) {
        singleReplicaOffsetPortCount += singleReplicaOffsetPortSum;
        continue;
      }

      const runningData = {
        host,
        path,
        runtime,
        client,
        meta: import.meta,
        apis,
      };

      switch (runtime) {
        case 'nodejs':
          logger.info('Build nodejs server runtime', `${host}${path}:${port}`);

          const ExpressService = await loadRuntimeModule(runtime, { deployId, root });
          const { portsUsed } = await ExpressService.createApp({
            host,
            path,
            port,
            client,
            apis,
            consumes,
            apiExtensions,
            publicRoutes,
            origins,
            directory,
            useLocalSsl,
            ws,
            mailer,
            db,
            redirect,
            peer,
            valkey,
            apiBaseHost,
            apiBaseProxyPath,
            grpc,
            redirectTarget,
            rootHostPath,
            confSSR,
            confServer,
            confClient,
            ports,
            metadata: confClient[client]?.metadata,
            docs: confClient[client]?.docs,
          });

          // Increment currentPort by any additional ports used by the service (e.g., PeerServer port)
          currentPort += portsUsed;
          break;

        default:
          if (!runtime) break;
          {
            const product = await loadRuntimeModule(runtime, { deployId, root });
            const { disabled } = await product.createApp({
              ...confServer[host][path],
              host,
              path,
              port,
              rootHostPath,
              redirectTarget,
              resetRouter: currentPort === initPort,
            });
            if (disabled) continue;
            if (product.service) services.add(product.service);
            await listenPortController(listenServerFactory(), port, runningData);
          }
          break;
      }
      currentPort++;
    }
    currentPort += singleReplicaOffsetPortCount;
  }

  for (const service of services) await service.start();
  // Container-scoped boot latch, not host configuration: this releases the runtime this
  // container just brought up, so it belongs to the same store as `container-status`.
  clearAwaitDeploy();
  logRuntimeRouter();
};

export { PLATFORM_RUNTIMES, buildRuntime, loadRuntimeModule, resolveRuntimeModule, runtimeRegistryFactory };
