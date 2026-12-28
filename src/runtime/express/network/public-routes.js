/**
 * The declaration of the dynamic public routes of a host: the route names, what a host must hold to render each one,
 * and the check of a declaration.
 *
 * A host declares the routes whose shell it renders with the resource's own metadata in
 * `publicRoutes` of its `conf.server.json` entry, by `PublicRoutes` name. A host that declares none serves every
 * public route as the plain shell. The runtime loads the renderers (`public-route-renderers.js`).
 *
 * @module src/runtime/express/network/public-routes.js
 * @namespace PublicRoutes
 */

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

/** What a host must hold to render each route. */
const PUBLIC_ROUTE_REQUIREMENTS = Object.freeze({
  // The entry is resolved from the document API of this host, so the host owns it.
  entry: ({ apis = [], db, apiBaseHost }) =>
    !apiBaseHost && !!db && apis.includes('document') ? [] : ['a database, the "document" API and no apiBaseHost'],
  // The definition is resolved at its authority, so the host needs nothing of its own.
  objectLayer: () => [],
});

/** The route names a host can declare in `publicRoutes`. */
const PUBLIC_ROUTE_RENDERER_NAMES = Object.freeze(Object.keys(PUBLIC_ROUTE_REQUIREMENTS));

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
    if (!PUBLIC_ROUTE_REQUIREMENTS[name]) {
      errors.push(`unknown public route "${name}", expected one of ${PUBLIC_ROUTE_RENDERER_NAMES.join(', ')}`);
      continue;
    }
    for (const need of PUBLIC_ROUTE_REQUIREMENTS[name](hostConf)) errors.push(`public route "${name}" needs ${need}`);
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
  (hostConf.publicRoutes ?? []).filter((name) => PUBLIC_ROUTE_REQUIREMENTS[name]?.(hostConf).length === 0);

export { PUBLIC_ROUTE_RENDERER_NAMES, publicRouteErrorsOf, servablePublicRoutesOf };
