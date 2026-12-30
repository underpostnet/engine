/**
 * The URL routes a deploy serves. Core routes the edge to them, a product runtime serves them, and an application
 * build writes its documents where they say: the API and socket paths, the metrics path, the public tree of a client,
 * its status pages and the documents an edge route intercepts.
 * @module @underpostnet/runtime/routes
 */
'use strict';

import fs from 'fs-extra';
import nodePath from 'node:path';

/**
 * The version of the API contract. A breaking change of the contract changes it.
 * @constant {string}
 */
const DOMAIN_API_VERSION = 'v1';

/**
 * The path of the API contract below a host path: `api/v1`.
 * @constant {string}
 */
const API_BASE_PATH = `api/${DOMAIN_API_VERSION}`;

/**
 * The environment variable that sets the origin of a domain API: `OBJECT_LAYER_API_ORIGIN` for `object-layer`.
 * @param {string} domain
 * @returns {string}
 */
const domainOriginVariable = (domain) => `${String(domain).toUpperCase().replaceAll('-', '_')}_API_ORIGIN`;

/**
 * The path a host path serves its APIs under.
 * @param {string} [path='/'] - Host path.
 * @returns {string} `/api/v1`, or `/<path>/api/v1`.
 */
const apiPathOf = (path = '/') => `${path === '/' ? '' : path}/${API_BASE_PATH}`;

/**
 * The path a host path serves its Socket.IO transport under.
 * @param {string} [path='/'] - Host path.
 * @returns {string} `/socket.io/`, or `/<path>/socket.io/`.
 */
const socketPathOf = (path = '/') => (path !== '/' ? `${path}/socket.io/` : '/socket.io/');

/** A view whose route path is a bare status code (`/404`, `/500`, `/503`). */
const STATUS_PAGE_VIEW_PATH = /^\/([1-5]\d{2})$/;

/** The flags that mark a view as the default document of a condition an edge route intercepts. */
const INTERCEPT_VIEW_FLAGS = ['maintenanceDefault', 'offlineDefault'];

/**
 * Whether a view ships a client bundle: `<root>/src/client/<Client>.index.js` exists. A view without one is a static
 * document: no script and no service worker.
 * @param {{client: string}} view - A view of `conf.client.json`.
 * @param {string} root - The application root.
 * @returns {boolean}
 */
const viewShipsBundle = (view, root) => fs.existsSync(nodePath.join(root, 'src/client', `${view.client}.index.js`));

/**
 * The public tree a client builds from: `src/client/public/<id>`, by its `publicRef`, else its own id.
 * @param {string} client - The client id of `conf.client.json`.
 * @param {object} [clientConf] - Its configuration.
 * @returns {string}
 */
const publicClientIdFactory = (client, clientConf = {}) => clientConf.publicRef || client;

/**
 * Every public tree the clients of a deploy read: the one each client builds from and the one it completes it from
 * (`publicCopyNonExistingFiles`), once each.
 * @param {object} [confClient] - A parsed `conf.client.json`.
 * @returns {string[]} Public tree ids, under `src/client/public/`.
 */
const clientPublicTreesFactory = (confClient = {}) => [
  ...new Set(
    Object.entries(confClient).flatMap(([client, clientConf]) =>
      [publicClientIdFactory(client, clientConf), clientConf.publicCopyNonExistingFiles].filter(Boolean),
    ),
  ),
];

/**
 * Where a status page is built inside the client bundle, relative to the served root of the client. The edge serves a
 * status page; the runtime has no route of its own for it.
 * @param {string|number} status - HTTP status code.
 * @returns {string}
 */
const statusPageBuildSegment = (status) => `status-pages/${status}/index.html`;

/** The route prefix of a client proxy sub-path. */
const prefixOf = (proxyPath) => (!proxyPath || proxyPath === '/' ? '' : proxyPath.replace(/\/$/, ''));

/**
 * The public origin of each custom instance runtime of a deploy: `https://<host>`, or in development
 * `http://localhost:<fromDebugPort>`. The variants of an instance share its origin and differ by path.
 * @param {Array<object>} instances - The entries of `conf.instances.json`.
 * @param {boolean} development
 * @returns {Object<string, string>} Runtime → origin.
 * @throws {Error} When two instances of one runtime answer on two origins.
 */
const instanceOriginsFactory = (instances, development) => {
  const origins = {};
  for (const { runtime, host, fromDebugPort } of instances) {
    if (!runtime) continue;
    const origin = development ? `http://localhost:${fromDebugPort}` : `https://${host}`;
    if (origins[runtime] && origins[runtime] !== origin)
      throw new Error(`instanceOriginsFactory: ${runtime} answers on ${origins[runtime]} and ${origin}`);
    origins[runtime] = origin;
  }
  return origins;
};

/**
 * The status page views and the URLs they build to: `<path>/index.html` inside the served bundle.
 * @param {object} [params]
 * @param {Array<object>} [params.views] - SSR view entries from `conf.ssr.json`.
 * @param {string} [params.proxyPath] - The client's proxy sub-path (`/`, `/peer`, ...).
 * @returns {Array<{status: string, routePath: string, indexUrl: string, title: string, client: string}>}
 *   One entry per status view, in declaration order.
 */
const statusPageRoutesFactory = ({ views = [], proxyPath = '/' } = {}) => {
  const prefix = prefixOf(proxyPath);
  return (Array.isArray(views) ? views : [])
    .map((view) => ({ view, status: STATUS_PAGE_VIEW_PATH.exec(view?.path || '')?.[1] }))
    .filter(({ status }) => status !== undefined)
    .map(({ view, status }) => ({
      status,
      routePath: `${prefix}${view.path}`,
      indexUrl: `${prefix}${view.path}/index.html`,
      title: view.title,
      client: view.client,
    }));
};

/**
 * The views an edge route intercepts and serves statically: the maintenance and offline documents. They carry no
 * request-time logic, so the workload never sees them.
 * @param {object} [params]
 * @param {Array<object>} [params.views] - SSR view entries from `conf.ssr.json`.
 * @param {string} [params.proxyPath] - The client's proxy sub-path (`/`, `/peer`, ...).
 * @returns {Array<{context: string, routePath: string, indexUrl: string, title: string, client: string}>}
 *   One entry per intercepted view, in declaration order.
 */
const staticContextRoutesFactory = ({ views = [], proxyPath = '/' } = {}) => {
  const prefix = prefixOf(proxyPath);
  return (Array.isArray(views) ? views : [])
    .filter(
      (view) =>
        view?.path &&
        !STATUS_PAGE_VIEW_PATH.test(view.path) &&
        INTERCEPT_VIEW_FLAGS.some((flag) => view[flag] === true),
    )
    .map((view) => ({
      context: view.path.replace(/^\/+|\/+$/g, ''),
      routePath: `${prefix}${view.path}`,
      indexUrl: `${prefix}${view.path}/index.html`,
      title: view.title,
      client: view.client,
    }));
};

export {
  API_BASE_PATH,
  DOMAIN_API_VERSION,
  apiPathOf,
  clientPublicTreesFactory,
  domainOriginVariable,
  instanceOriginsFactory,
  publicClientIdFactory,
  socketPathOf,
  staticContextRoutesFactory,
  statusPageBuildSegment,
  statusPageRoutesFactory,
  viewShipsBundle,
};
