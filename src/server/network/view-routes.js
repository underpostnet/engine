/**
 * The routes of the static documents a client build writes: status pages and intercepted contexts.
 * The build writes each artifact at the URL this module resolves, and `deploy --build-manifest` routes
 * the same URL. Neither side hardcodes a path, and a deploy needs no client build to route them.
 * @module src/server/network/view-routes.js
 * @namespace ViewRoutes
 */

import fs from 'fs-extra';

/** A view whose route path is a bare status code (`/404`, `/500`, `/503`). */
const STATUS_PAGE_VIEW_PATH = /^\/([1-5]\d{2})$/;

/** The flags that mark a view as the default document of a condition a route intercepts. */
const INTERCEPT_VIEW_FLAGS = ['maintenanceDefault', 'offlineDefault'];

/**
 * Whether a view ships a client bundle: its `src/client/<Client>.index.js` exists. A view without
 * one is a static document: no script and no service worker.
 * @param {{client: string}} view - A view of `conf.client.json`.
 * @returns {boolean}
 * @memberof ViewRoutes
 */
const viewShipsBundle = (view) => fs.existsSync(`./src/client/${view.client}.index.js`);

/** The route prefix of a client proxy sub-path. */
const prefixOf = (proxyPath) => (!proxyPath || proxyPath === '/' ? '' : proxyPath.replace(/\/$/, ''));

/**
 * The status page views and the URLs they build to: `<path>/index.html` inside the served bundle.
 * @param {object} [params]
 * @param {Array<object>} [params.views] - SSR view entries from `conf.ssr.json`.
 * @param {string} [params.proxyPath] - The client's proxy sub-path (`/`, `/peer`, ...).
 * @returns {Array<{status: string, routePath: string, indexUrl: string, title: string, client: string}>}
 *   One entry per status view, in declaration order.
 * @memberof ViewRoutes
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
 * The views a gateway route intercepts and serves statically: the maintenance and offline documents.
 * They carry no request-time logic, so the workload never sees them.
 * @param {object} [params]
 * @param {Array<object>} [params.views] - SSR view entries from `conf.ssr.json`.
 * @param {string} [params.proxyPath] - The client's proxy sub-path (`/`, `/peer`, ...).
 * @returns {Array<{context: string, routePath: string, indexUrl: string, title: string, client: string}>}
 *   One entry per intercepted view, in declaration order.
 * @memberof ViewRoutes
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

export { staticContextRoutesFactory, statusPageRoutesFactory, viewShipsBundle };
