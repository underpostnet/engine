/**
 * The egress proxy of a connected build: the one way out of the build network. It tunnels HTTPS (`CONNECT` to port
 * 443) and forwards plain HTTP reads (`GET`, `HEAD`) to the hosts of the dependency policy only, and refuses every
 * other host, port and method. Each request is one line of its log: the time, method, host, port and decision. It
 * serves in a worker thread, so a synchronous child of the caller does not block it.
 * @module packages/underpost-cli/src/server/release/egress-proxy.js
 * @namespace EgressProxy
 */

import fs from 'fs-extra';
import http from 'node:http';
import net from 'node:net';
import { listenInThread, startServerThread, threadData } from '../runtime/server-thread.js';
import { endpointAllowed } from './dependency-policy.js';

const NAME = 'egress proxy';

/** Serves the proxy in this worker thread. */
const serveEgressProxy = async ({ policy, log, host, port, path }) => {
  const record = (entry) => fs.appendFileSync(log, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
  const sockets = new Set();
  const server = http.createServer((request, response) => {
    let target;
    try {
      target = new URL(request.url);
    } catch {
      target = null;
    }
    const read = ['GET', 'HEAD'].includes(request.method);
    const allowed = !!target && target.protocol === 'http:' && read && endpointAllowed(policy, target.hostname);
    record({ method: request.method, host: target?.hostname ?? '', port: Number(target?.port || 80), allowed });
    if (!allowed) {
      response.writeHead(403).end('refused by the dependency policy\n');
      return;
    }
    const upstream = http.request(
      target,
      { method: request.method, headers: { ...request.headers, host: target.host } },
      (answer) => {
        response.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(response);
      },
    );
    upstream.on('error', () => response.writeHead(502).end());
    upstream.end();
  });
  server.on('connect', (request, client, head) => {
    const [name, portText = '443'] = `${request.url}`.split(':');
    const allowed = portText === '443' && endpointAllowed(policy, name);
    record({ method: 'CONNECT', host: name, port: Number(portText), allowed });
    if (!allowed) {
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    const upstream = net.connect(443, name, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    for (const socket of [upstream, client]) {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    }
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
  });
  await listenInThread(server, { host, port, path, sockets });
};

/**
 * Starts the egress proxy of a build.
 * @param {object} params
 * @param {object} params.policy - The dependency policy.
 * @param {string} params.log - The JSON-lines log it appends to.
 * @param {string} [params.host] - The address it listens on.
 * @param {number} [params.port] - 0 picks a free port.
 * @param {string} [params.path] - A Unix socket it listens on instead of an address: the end of a rootless build network.
 * @returns {Promise<{url: string, port: number, path: string, close: () => Promise<void>}>}
 * @memberof EgressProxy
 */
const startEgressProxy = async ({ policy, log, host = '127.0.0.1', port = 0, path = '' }) => {
  const data = { policy, log, host, port, path };
  const { port: bound, close } = await startServerThread({ module: import.meta.url, name: NAME, data });
  return { url: path ? '' : `http://${host}:${bound}`, port: bound, path, close };
};

/**
 * The environment that sends every HTTP client of a build through the proxy: both spellings, for curl, dnf, npm and
 * Go. As build arguments these are never kept in the image history.
 * @param {string} url - The proxy URL.
 * @returns {Object<string, string>}
 * @memberof EgressProxy
 */
const proxyEnvironment = (url) => ({
  HTTP_PROXY: url,
  HTTPS_PROXY: url,
  http_proxy: url,
  https_proxy: url,
  NO_PROXY: '',
  no_proxy: '',
});

/**
 * The hosts that the egress proxy refused, from its log.
 * @param {string} log - The JSON-lines log of {@link startEgressProxy}.
 * @returns {string[]} Sorted, each host once.
 * @memberof EgressProxy
 */
const refusedHosts = (log) => {
  const lines = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
  const refused = lines.map((line) => JSON.parse(line)).filter(({ allowed }) => !allowed);
  return [...new Set(refused.map(({ host }) => host))].sort();
};

export { proxyEnvironment, refusedHosts, startEgressProxy };

const served = threadData(NAME);
if (served) serveEgressProxy(served);
