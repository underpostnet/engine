/**
 * The renderers of the dynamic public routes of a host, loaded on demand for the routes it declares
 * (`public-routes.js`).
 *
 * @module src/runtime/express/network/public-route-renderers.js
 * @namespace PublicRouteRenderers
 */

import { PUBLIC_ROUTE_RENDERER_NAMES, publicRouteErrorsOf } from './public-routes.js';

/** The lazy loader of each route renderer. */
const RENDERER_LOADERS = Object.freeze({
  entry: async () => (await import('./entry-metadata.js')).entryShellRendererFactory,
  objectLayer: async () => (await import('./object-layer-metadata.js')).objectLayerShellRendererFactory,
});

const unloadable = PUBLIC_ROUTE_RENDERER_NAMES.filter((name) => !RENDERER_LOADERS[name]);
if (unloadable.length) throw new Error(`public routes without a renderer: ${unloadable.join(', ')}`);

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
  for (const name of hostConf.publicRoutes ?? []) renderers[name] = (await RENDERER_LOADERS[name]())(hostConf);
  return renderers;
};

export { publicRouteRenderersFactory };
