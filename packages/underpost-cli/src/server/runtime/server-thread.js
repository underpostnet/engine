/**
 * An HTTP server in a worker thread, so a synchronous command of the caller does not stop its answers. The module of
 * the server starts its own thread: it reads {@link threadData} when it loads, and serves when the data is there.
 * @module packages/underpost-cli/src/server/runtime/server-thread.js
 * @namespace ServerThread
 */

import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { loggerFactory } from '@underpostnet/runtime/logging';

const logger = loggerFactory(import.meta);

/**
 * Starts the thread of a server and waits until it listens.
 * @param {object} params
 * @param {string} params.module - The `import.meta.url` of the module that serves.
 * @param {string} params.name - Names the server in messages, and its data in the thread.
 * @param {object} params.data - What the server needs; the thread gets a copy.
 * @returns {Promise<{port: number, close: () => Promise<void>}>} `port`: 0 for a Unix socket.
 * @throws {Error} When the server cannot listen.
 * @memberof ServerThread
 */
const startServerThread = async ({ module, name, data }) => {
  const worker = new Worker(new URL(module), { workerData: { [name]: data } });
  const exited = new Promise((resolve) => worker.once('exit', resolve));
  const { port } = await new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
    exited.then((code) => reject(new Error(`the ${name} stopped (${code})`)));
  });
  let closing = false;
  worker.on('error', (error) => logger.error(`the ${name} failed`, { error: error.message }));
  exited.then((code) => closing || logger.error(`the ${name} stopped (${code})`));
  return {
    port,
    close: async () => {
      closing = true;
      worker.postMessage('close');
      await exited;
    },
  };
};

/**
 * The data this thread serves, or null in every other thread.
 * @param {string} name - The name {@link startServerThread} got.
 * @returns {object|null}
 * @memberof ServerThread
 */
const threadData = (name) => (isMainThread ? null : (workerData?.[name] ?? null));

/**
 * Listens in the thread, reports the port to the caller, and stops with every open connection when the caller closes.
 * @param {import('node:http').Server} server
 * @param {{host?: string, port?: number, path?: string, sockets?: Set<import('node:net').Socket>}} params - `path`: a
 *   Unix socket instead of an address; `sockets`: other sockets of the server that a stop must close.
 * @returns {Promise<void>}
 * @memberof ServerThread
 */
const listenInThread = async (server, { host, port = 0, path = '', sockets = new Set() }) => {
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    if (path) server.listen(path, resolve);
    else server.listen(port, host, resolve);
  });
  parentPort.postMessage({ port: path ? 0 : server.address().port });
  parentPort.once('message', () => {
    for (const socket of sockets) socket.destroy();
    server.close(() => parentPort.close());
  });
};

export { listenInThread, startServerThread, threadData };
