/**
 * The declaration of the dynamic public routes of a host: the route names, what a host must hold to render each one,
 * and the check of a declaration.
 *
 * A host declares the routes whose shell it renders with the resource's own metadata in
 * `publicRoutes` of its `conf.server.json` entry, by `PublicRoutes` name. A host that declares none serves every
 * public route as the plain shell. The runtime loads the renderers (`public-route-renderers.js`).
 *
 * The platform renders `entry`. The API that owns another route renders it: `src/api/<api>/<api>.shell.js`, where
 * `<api>` is the namespace of the route, exports `shellRendererFactory(hostConf)`.
 *
 * @module src/runtime/express/network/public-routes.js
 * @namespace PublicRoutes
 */

import fs from 'node:fs';
import { PublicRoutes } from '../../../client/components/core/CommonJs.js';

/**
 * @typedef {Object} PublicRouteHost
 * @property {string} host
 * @property {string} path
 * @property {string[]} [publicRoutes] - `PublicRoutes` names the host renders.
 * @property {string[]} [apis] - The APIs the host mounts.
 * @property {Object<string,string>} [consumes] - The APIs the host consumes, api → owning domain.
 * @property {Object} [db] - The host database.
 * @property {string} [apiBaseHost] - The host that serves the API, when it is not this one.
 * @property {Object} [metadata] - The `metadata` block of the host client.
 */

/**
 * The module of the API that renders a public route.
 * @param {string} name - `PublicRoutes` name.
 * @returns {string} Its path from the application root; empty when this tree ships none.
 * @memberof PublicRoutes
 */
const publicRouteModuleOf = (name) => {
  if (!Object.hasOwn(PublicRoutes, name)) return '';
  const { namespace } = PublicRoutes[name];
  const file = `src/api/${namespace}/${namespace}.shell.js`;
  return fs.existsSync(new URL(`../../../../${file}`, import.meta.url)) ? file : '';
};

/** What a host lacks to render a route; null for a route this tree renders nowhere. */
const missingFor = (name, { apis = [], db, apiBaseHost } = {}) => {
  // The entry is resolved from the document API of this host, so the host owns it.
  if (name === 'entry')
    return !apiBaseHost && !!db && apis.includes('document')
      ? []
      : ['a database, the "document" API and no apiBaseHost'];
  return publicRouteModuleOf(name) ? [] : null;
};

/** The route names a host of this tree can declare in `publicRoutes`. */
const PUBLIC_ROUTE_RENDERER_NAMES = Object.freeze(Object.keys(PublicRoutes).filter((name) => missingFor(name)));

/**
 * The errors of the `publicRoutes` declaration of a host.
 * @param {PublicRouteHost} hostConf
 * @returns {string[]}
 * @memberof PublicRoutes
 */
const publicRouteErrorsOf = (hostConf = {}) => {
  const { publicRoutes = [] } = hostConf;
  if (!Array.isArray(publicRoutes)) return ['"publicRoutes" is not an array'];
  const errors = [];
  for (const name of new Set(publicRoutes)) {
    const missing = missingFor(name, hostConf);
    if (!missing) {
      errors.push(`unknown public route "${name}", expected one of ${PUBLIC_ROUTE_RENDERER_NAMES.join(', ')}`);
      continue;
    }
    for (const need of missing) errors.push(`public route "${name}" needs ${need}`);
  }
  if (new Set(publicRoutes).size !== publicRoutes.length) errors.push('"publicRoutes" repeats a route');
  return errors;
};

/**
 * The declared public routes a host can render; the others fall back to the plain shell.
 * @param {PublicRouteHost} hostConf
 * @returns {string[]}
 * @memberof PublicRoutes
 */
const servablePublicRoutesOf = (hostConf = {}) =>
  (hostConf.publicRoutes ?? []).filter((name) => missingFor(name, hostConf)?.length === 0);

export { PUBLIC_ROUTE_RENDERER_NAMES, publicRouteErrorsOf, publicRouteModuleOf, servablePublicRoutesOf };
