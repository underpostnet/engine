/**
 * The renderers of the dynamic public routes of a host, loaded on demand for the routes it declares
 * (`public-routes.js`).
 *
 * @module src/runtime/express/network/public-route-renderers.js
 * @namespace PublicRouteRenderers
 */

import { publicRouteErrorsOf, publicRouteModuleOf } from './public-routes.js';

/** The renderer factory of a route: the platform renders `entry`, the API of a route renders any other one. */
const loadRendererFactory = async (name) => {
  if (name === 'entry') return (await import('./entry-metadata.js')).entryShellRendererFactory;
  const file = publicRouteModuleOf(name);
  const { shellRendererFactory } = await import(new URL(`../../../../${file}`, import.meta.url).href);
  if (typeof shellRendererFactory !== 'function') throw new Error(`${file} exports no shellRendererFactory(hostConf)`);
  return shellRendererFactory;
};

/**
 * The renderer of each public route a host declares, loaded on demand.
 * @param {import('./public-routes.js').PublicRouteHost} hostConf
 * @returns {Promise<Object<string, (req: import('express').Request, shellHtml: string, param: string) => Promise<string>>>}
 *   `PublicRoutes` name → renderer.
 * @throws {Error} On a declaration the host cannot serve.
 * @memberof PublicRouteRenderers
 */
const publicRouteRenderersFactory = async (hostConf) => {
  const errors = publicRouteErrorsOf(hostConf);
  if (errors.length) throw new Error(`${hostConf.host}${hostConf.path}: ${errors.join('; ')}`);
  const renderers = {};
  for (const name of hostConf.publicRoutes ?? []) renderers[name] = (await loadRendererFactory(name))(hostConf);
  return renderers;
};

export { publicRouteRenderersFactory };
