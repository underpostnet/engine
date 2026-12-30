/**
 * The boot server of a commissioning session: it serves the staged boot files of a plan over HTTP to GET and HEAD,
 * takes the status a machine posts to `/<node>/<plan>/status`, and logs each request when it starts, ends or breaks.
 * HTTP is transport only: the machine verifies each file, and no stage reads a status.
 * @module packages/underpost-cli/src/server/provisioning/boot-server.js
 * @namespace BootServer
 */

import fs from 'node:fs';
import http from 'node:http';
import nodePath from 'node:path';
import { pipeline } from 'node:stream';
import { loggerFactory, loggerMiddleware } from '@underpostnet/runtime/logging';
import { listenInThread, startServerThread, threadData } from '../runtime/server-thread.js';

const NAME = 'boot server';

const MAX_STATUS_LENGTH = 4096;

const logger = loggerFactory(import.meta, 'debug');

/** The regular file under `base` that a request names, with its size, or null. */
const requestedFile = (base, url) => {
  try {
    const path = decodeURIComponent(new URL(url, 'http://boot').pathname);
    const file = nodePath.join(base, nodePath.normalize(path));
    const stat = file.startsWith(`${base}/`) ? fs.statSync(file) : null;
    return stat?.isFile() ? { file, size: stat.size } : null;
  } catch {
    return null;
  }
};

/** The staged plan `<node>/<plan>` whose status a request posts, or null. */
const statusPlanOf = (base, { method, url }) => {
  const [, plan = ''] = /^\/([A-Za-z0-9-]+\/[A-Za-z0-9-]+)\/status$/.exec(url) ?? [];
  return method === 'POST' && plan && fs.existsSync(nodePath.join(base, plan)) ? plan : null;
};

/** One printable line of a field that a machine posts. */
const lineOf = (value) =>
  `${value ?? ''}`
    .replace(/[^\x20-\x7e]+/g, ' ')
    .trim()
    .slice(0, 500);

/** Logs the status a machine posts: `{stage, detail}`. The sender is not authenticated. */
const takeStatus = (plan, request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk) => {
    body += chunk;
    if (body.length > MAX_STATUS_LENGTH) request.destroy();
  });
  request.on('end', () => {
    try {
      const status = JSON.parse(body);
      const stage = lineOf(status.stage);
      logger[stage === 'failed' ? 'error' : 'info'](`${plan} reports ${stage}: ${lineOf(status.detail)}`);
      response.writeHead(204).end();
    } catch {
      response.writeHead(400).end();
    }
  });
};

/** Answers the requests for the files under `root`. The middleware logs an answer that ends; this logs the others. */
const bootRequestHandler = (root) => {
  const base = nodePath.resolve(root);
  const logged = loggerMiddleware(import.meta, 'debug', () => false);
  return (request, response) =>
    logged(request, response, () => {
      const { method, socket, url } = request;
      const plan = statusPlanOf(base, request);
      if (plan) return takeStatus(plan, request, response);
      const found = ['GET', 'HEAD'].includes(method) ? requestedFile(base, url) : null;
      if (!found) return response.writeHead(404).end();
      const name = `${socket.remoteAddress} ${method} ${url}`;
      const before = socket.bytesWritten;
      logger.debug(`${name} starts: ${found.size} bytes`);
      response.once('close', () => {
        if (!response.writableFinished)
          logger.warn(`${name} broke after ${socket.bytesWritten - before} of ${found.size} bytes`);
      });
      response.setHeader('content-length', found.size);
      response.setHeader('content-type', 'application/octet-stream');
      if (method === 'HEAD') return response.end();
      pipeline(fs.createReadStream(found.file), response, () => {});
    });
};

/**
 * Starts the boot server in its own thread: a synchronous command of the session does not stop a download.
 * @param {{root: string, host: string, port: number}} params - `root`: the directory it serves; `port`: 0 picks one.
 * @returns {Promise<{port: number, close: () => Promise<void>}>}
 * @memberof BootServer
 */
const startBootServer = (data) => startServerThread({ module: import.meta.url, name: NAME, data });

export { startBootServer };

const served = threadData(NAME);
if (served) listenInThread(http.createServer(bootRequestHandler(served.root)), served);
