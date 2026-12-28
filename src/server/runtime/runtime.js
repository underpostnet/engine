/**
 * The runtime orchestrator: it reads the deploy configuration and builds the runtime of each host path through the
 * runtime module its configuration names (the platform `nodejs`, or a runtime a product catalog declares).
 * @module src/server/runtime/runtime.js
 * @namespace Runtime
 */

import { loggerFactory } from '../ops/logger.js';
import { newInstance } from '../../client/components/core/CommonJs.js';
import { getInstanceContext, readConfJson } from './conf-reader.js';
import { hostPortsFactory, listenPortController, listenServerFactory, logRuntimeRouter } from './listen.js';
import { loadRuntimeModule } from './runtime-module.js';
import { clearAwaitDeploy } from './runtime-status.js';

const logger = loggerFactory(import.meta);

/**
 * Reads the server configuration and builds each host path with its runtime module, then starts each product service
 * once.
 *
 * @memberof Runtime
 * @returns {Promise<void>}
 * @function buildRuntime
 */
const buildRuntime = async () => {
  const deployId = process.env.DEPLOY_ID;

  const initPort = parseInt(process.env.PORT) + 1;
  let currentPort = initPort;

  // Load Configuration — resolve env: secret references at actual server runtime
  const confServer = readConfJson(deployId, 'server', { resolve: true, loadReplicas: true });
  const confSSR = readConfJson(deployId, 'ssr');
  const confClient = readConfJson(deployId, 'client');
  // The local port of every host path, in the order this loop assigns them.
  const ports = hostPortsFactory(confServer, initPort);
  // A runtime module loads when a path runs it. Each product service starts once, after every path is built.
  const services = new Set();

  // Iterate through hosts and paths
  for (const host of Object.keys(confServer)) {
    let singleReplicaOffsetPortCount = 0;
    const rootHostPath = `/public/${host}`;
    for (const path of Object.keys(confServer[host])) {
      confServer[host][path].port = newInstance(currentPort);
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

          const ExpressService = await loadRuntimeModule(runtime, { deployId });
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
            const product = await loadRuntimeModule(runtime, { deployId });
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

export { buildRuntime };
