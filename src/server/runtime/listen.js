/**
 * The listeners of a runtime: each host path binds its port here and records its address in the runtime network.
 * @module src/server/runtime/listen.js
 * @namespace RuntimeListen
 */
'use strict';

import { actionInitLog, loggerFactory } from '../ops/logger.js';

const logger = loggerFactory(import.meta);

/**
 * The addresses this process listens on, by host and path.
 * @constant {Object<string, Object<string, object>>}
 * @memberof RuntimeListen
 */
const RUNTIME_NETWORK = {};

/**
 * Logs the public address and the local address of each host path.
 * @returns {void}
 * @memberof RuntimeListen
 */
const logRuntimeRouter = () => {
  const displayLog = {};
  for (const host of Object.keys(RUNTIME_NETWORK))
    for (const path of Object.keys(RUNTIME_NETWORK[host]))
      displayLog[RUNTIME_NETWORK[host][path].publicHost] = RUNTIME_NETWORK[host][path].local;
  logger.info('Runtime network', displayLog);
};

/**
 * A server whose `listen` runs a function, then calls the listen callback. It holds the process for one month at most.
 * @param {Function} [logic] - Runs when the server listens.
 * @returns {{listen: Function}}
 * @memberof RuntimeListen
 */
const listenServerFactory = (logic = async () => {}) => ({
  listen: async (...args) => {
    const msDelta = 1000;
    const msMax = 30 * 24 * 60 * 60 * 1000;
    let msCount = 0;
    setInterval(() => {
      msCount += msDelta;
      if (msCount >= msMax) {
        const message = 'Listen server factory timeout';
        logger.error(message);
        throw new Error(message);
      }
    }, msDelta);
    return (logic ? await logic(...args) : undefined, args[1]());
  },
});

/**
 * Binds a server to the port of a host path and records the address. The port `:` keeps the process alive only.
 * @param {{listen: Function}} server - The server.
 * @param {number|string} port - The port, or `:`.
 * @param {{host: string, path: string, client: string, runtime: string, meta: object, apis?: string[]}} metadata
 * @returns {Promise<boolean>} True when the server listens.
 * @memberof RuntimeListen
 */
const listenPortController = async (server, port, metadata) =>
  new Promise((resolve) => {
    try {
      if (port === ':') {
        server.listen(port, actionInitLog);
        return resolve(true);
      }
      const { host, path, client, runtime, meta } = metadata;
      const missing = Object.entries({ port, host, path, client, runtime, meta })
        .filter(([, value]) => value === undefined)
        .map(([key]) => key);
      if (missing.length > 0) throw new Error('Listen port controller requires values: ' + missing.join(', '));
      server.listen(port, () => {
        RUNTIME_NETWORK[host] ??= {};
        RUNTIME_NETWORK[host][path] = {
          meta,
          client,
          runtime,
          port,
          publicHost:
            port === 80
              ? `http://${host}${path}`
              : port === 443
                ? `https://${host}${path}`
                : `http://${host}:${port}${path}`,
          local: `http://localhost:${port}${path}`,
          apis: metadata.apis,
        };
        return resolve(true);
      });
    } catch (error) {
      logger.error(error, { metadata, port, stack: error.stack });
      resolve(false);
    }
  });

/**
 * The local port each host path listens on, in the order the runtime assigns
 * them: one per host path, one more for its peer server. Single-replica paths take none.
 * @param {object} confServer - Server conf, host → path → entry.
 * @param {number} [firstPort=PORT + 1] - Port of the first host path.
 * @returns {Object<string,number>} `${host}${path}` → port; a peer server is `${host}${peerPath}`.
 * @memberof RuntimeListen
 */
const hostPortsFactory = (confServer, firstPort = parseInt(process.env.PORT) + 1) => {
  const ports = {};
  let currentPort = firstPort;
  for (const host of Object.keys(confServer)) {
    for (const path of Object.keys(confServer[host])) {
      if (confServer[host][path].singleReplica) continue;
      ports[`${host}${path}`] = currentPort++;
      if (confServer[host][path].peer) ports[`${host}${path === '/' ? '/peer' : `${path}/peer`}`] = currentPort++;
    }
  }
  return ports;
};

export { RUNTIME_NETWORK, hostPortsFactory, listenPortController, listenServerFactory, logRuntimeRouter };
