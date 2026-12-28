/**
 * The listeners of a runtime: each host path binds its port here and records its address in the runtime network.
 * @module @underpostnet/runtime/http
 */
'use strict';

import fs from 'fs-extra';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { actionInitLog, loggerFactory } from './logging.js';
import { deployBasePortFactory, readConfJson } from './config.js';

const logger = loggerFactory(import.meta);

/**
 * The addresses this process listens on, by host and path.
 * @constant {Object<string, Object<string, object>>}
 */
const RUNTIME_NETWORK = {};

/** The servers this process listens with: {@link closeRuntimeServers} closes them. */
const RUNTIME_SERVERS = new Set();

/**
 * Logs the public address and the local address of each host path.
 * @returns {void}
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
        if (typeof server.close === 'function') RUNTIME_SERVERS.add(server);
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
 * Stops each server of this process from accepting connections and waits for the open ones to end, for one grace
 * period at most.
 * @param {number} [graceMs=10000]
 * @returns {Promise<number>} The number of servers closed in the grace period.
 */
const closeRuntimeServers = (graceMs = 10000) =>
  new Promise((resolve) => {
    const servers = [...RUNTIME_SERVERS];
    RUNTIME_SERVERS.clear();
    let closed = 0;
    const done = () => resolve(closed);
    if (servers.length === 0) return done();
    setTimeout(done, graceMs).unref();
    for (const server of servers) {
      server.close(() => ++closed === servers.length && done());
      server.closeIdleConnections?.();
    }
  });

/**
 * The local port each host path listens on, in the order the runtime assigns
 * them: one per host path, one more for its peer server. Single-replica paths take none.
 * @param {object} confServer - Server conf, host → path → entry.
 * @param {number} [firstPort=PORT + 1] - Port of the first host path.
 * @returns {Object<string,number>} `${host}${path}` → port; a peer server is `${host}${peerPath}`.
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

/**
 * The address a host path answers on in development, `localhost:<port>`, from the same port map the proxy routes by.
 * @param {object} confServer - Server conf, host → path → entry.
 * @param {string} host
 * @param {string} [path='/']
 * @returns {string} Empty when the conf does not serve that host path.
 */
const localHostAddress = (confServer, host, path = '/') => {
  const port = hostPortsFactory(confServer)[`${host}${path}`];
  return port ? `localhost:${port}` : '';
};

/**
 * The status a failed proxy request answers with; an unreachable target is a gateway timeout.
 * @param {string} [code] - Error code.
 * @returns {number} HTTP status.
 */
const proxyErrorStatusFactory = (code = '') =>
  /HPE_INVALID/.test(code) ? 502 : ['ECONNRESET', 'ENOTFOUND', 'ECONNREFUSED', 'ETIMEDOUT'].includes(code) ? 504 : 500;

/**
 * Whether this process runs behind the development proxy: its arguments name `proxy`.
 * @returns {boolean}
 */
const isDevProxyContext = () => process.argv.includes('proxy');

/**
 * Whether the development proxy terminates TLS: outside production, with the `tls` argument.
 * @returns {boolean}
 */
const isTlsDevProxy = () => process.env.NODE_ENV !== 'production' && process.argv.includes('tls');

/**
 * The address of a host behind the development proxy: its port moves by `DEV_PROXY_PORT_OFFSET`.
 * @param {object} [options]
 * @param {string} [options.host='default.net'] - The host.
 * @param {boolean} [options.includeHttp=false] - Whether the address carries its scheme.
 * @param {number} [options.port] - The port; 443 with `tls`, else 80.
 * @param {boolean} [options.tls=false] - Whether the proxy terminates TLS.
 * @returns {string}
 */
const devProxyHostFactory = (options = { host: 'default.net', includeHttp: false, port: 80, tls: false }) => {
  const resolvedPort =
    (options.port ? options.port : options.tls ? 443 : 80) + parseInt(process.env.DEV_PROXY_PORT_OFFSET);
  const isDefaultPort = (options.tls && resolvedPort === 443) || (!options.tls && resolvedPort === 80);
  const protocol = options.includeHttp ? (options.tls ? 'https://' : 'http://') : '';
  const hostname = options.host ? options.host : 'localhost';
  return `${protocol}${hostname}${isDefaultPort ? '' : `:${resolvedPort}`}`;
};

/**
 * The origins a host accepts in development: each configured origin, the same host over plain HTTP through the
 * development proxy, and the local port that host answers on.
 * @param {object} confServer - Server conf, host → path → entry.
 * @param {string[]} [origins=[]] - The configured origins, `https://<host>`.
 * @returns {string[]}
 */
const developmentOrigins = (confServer, origins = []) => {
  const all = [...origins];
  for (const origin of origins) {
    const host = origin.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    all.push(devProxyHostFactory({ host, includeHttp: true }));
    const local = localHostAddress(confServer, host);
    if (local) all.push(`http://${local}`);
  }
  return [...new Set(all)];
};

/**
 * @method proxyTargetFactory
 * @description The target a router table assigns to a request; the first matching key wins.
 * A `host` key needs the same Host header, a `host/path` key also needs the URL to start with the
 * path, and a `/path` key needs only that.
 * @param {Object<string, string>} [router] - Router table, in priority order.
 * @param {{host?: string, url?: string}} [request] - Host header and request URL.
 * @returns {string|undefined} Target URL, or undefined when no key matches.
 */
const proxyTargetFactory = (router = {}, { host = '', url = '' } = {}) => {
  for (const [key, target] of Object.entries(router)) {
    const slash = key.indexOf('/');
    if (slash === -1 ? key === host : (slash === 0 || key.slice(0, slash) === host) && url.startsWith(key.slice(slash)))
      return target;
  }
  return undefined;
};

/**
 * @method deployHostPortsFactory
 * @description {@link hostPortsFactory} of a deployment in an environment: its server conf, from the
 * base port of its env file.
 * @param {string} deployId - Deployment id.
 * @param {string} env - Environment selector.
 * @returns {Object<string,number>} `${host}${path}` → port.
 */
const deployHostPortsFactory = (deployId, env) =>
  hostPortsFactory(readConfJson(deployId, 'server', { loadReplicas: true }), deployBasePortFactory(deployId, env) + 1);

/**
 * Creates and writes the /etc/hosts file for a deployment.
 * @method etcHostFactory
 * @param {Array<string>} hosts - List of hosts to be added to the hosts file.
 * @param {object} options - Options for the hosts file creation.
 * @param {boolean} options.append - Whether to append to the existing hosts file.
 * @param {string} [options.blockId] - Replace an idempotent owned block while preserving unrelated entries.
 * @param {string} [options.path=/etc/hosts] - Hosts file path; injectable for tests.
 * @returns {{renderHosts: string, changed: boolean}} Rendered content and whether the file changed.
 */
const etcHostFactory = (hosts = [], options = { append: false }) => {
  hosts = hosts.map((host) => {
    try {
      if (!host.startsWith('http')) host = `http://${host}`;
      const hostname = new URL(host).hostname;
      logger.info('Hostname extract valid', { host, hostname });
      return hostname;
    } catch (e) {
      logger.warn('No hostname extract valid', host);
      return host;
    }
  });
  const renderHosts = `127.0.0.1         ${[...new Set(hosts)].join(
    ' ',
  )} localhost localhost.localdomain localhost4 localhost4.localdomain4
::1         localhost localhost.localdomain localhost6 localhost6.localdomain6`;

  const hostsPath = options?.path || '/etc/hosts';
  if (options?.blockId) {
    if (!/^[A-Za-z0-9._-]+$/.test(options.blockId)) throw new Error(`Invalid /etc/hosts block id: ${options.blockId}`);
    const beginMarker = `# underpost hosts ${options.blockId}:begin`;
    const endMarker = `# underpost hosts ${options.blockId}:end`;
    const existing = fs.existsSync(hostsPath) ? fs.readFileSync(hostsPath, 'utf8') : '';
    const begin = existing.indexOf(beginMarker);
    const end = begin === -1 ? -1 : existing.indexOf(endMarker, begin);
    let outsideBlock = existing;
    if (begin !== -1)
      outsideBlock = `${existing.slice(0, begin)}${end === -1 ? '' : existing.slice(end + endMarker.length)}`;
    outsideBlock = outsideBlock.trimEnd();
    const updated = `${outsideBlock}${outsideBlock ? '\n' : ''}${beginMarker}\n${renderHosts}\n${endMarker}\n`;
    const changed = updated !== existing;
    if (changed) fs.writeFileSync(hostsPath, updated, 'utf8');
    return { renderHosts, changed };
  }

  if (options && options.append && fs.existsSync(hostsPath)) {
    fs.writeFileSync(
      hostsPath,
      fs.readFileSync(hostsPath, 'utf8') +
        `
${renderHosts}`,
      'utf8',
    );
  } else fs.writeFileSync(hostsPath, renderHosts, 'utf8');
  return { renderHosts, changed: true };
};

/**
 * Downloads a URL into a file, whole or not at all: an answer other than 2xx fails with its `status`.
 * @param {string} url
 * @param {string} file
 * @returns {Promise<string>} The file.
 */
const downloadToFile = async (url, file) => {
  const response = await fetch(url);
  if (!response.ok)
    throw Object.assign(new Error(`GET ${new URL(url).host} answered ${response.status}`), { status: response.status });
  const partial = `${file}.partial`;
  try {
    await pipeline(Readable.fromWeb(response.body), fs.createWriteStream(partial));
    fs.renameSync(partial, file);
  } catch (error) {
    fs.removeSync(partial);
    throw error;
  }
  return file;
};

export {
  RUNTIME_NETWORK,
  closeRuntimeServers,
  deployHostPortsFactory,
  downloadToFile,
  developmentOrigins,
  devProxyHostFactory,
  etcHostFactory,
  hostPortsFactory,
  isDevProxyContext,
  isTlsDevProxy,
  listenPortController,
  listenServerFactory,
  localHostAddress,
  logRuntimeRouter,
  proxyErrorStatusFactory,
  proxyTargetFactory,
};
