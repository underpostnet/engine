/**
 * Express middleware and controller/router helpers for engine APIs.
 *
 * @module src/runtime/express/network/middlewares.js
 * @namespace Middlewares
 */

import fs from 'fs-extra';
import nodePath from 'path';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { PublicRoutes, parsePublicRoute } from '../../../client/components/core/CommonJs.js';
import { BUILD_MANIFEST_FILE } from '../../../client/components/core/BuildManifest.js';
import { ENVELOPE_RESPONSES, LIST_PARAMETERS, documented } from '../domain/api-document.js';

const logger = loggerFactory(import.meta);

/**
 * Serves the PWA shell for dynamic public routes (`/u/:username`, `/entry/:stableSlug`,
 * `/content/:stableSlug`, `/object-layer/:cid`), whose resources have no file on disk: the
 * namespace view's own build (`<ns>/index.html`), since the shell loads its bundle relative to that
 * directory. The client router resolves the parameter. A malformed parameter, or an app that
 * declares no view for the namespace, falls through to the 404 terminator. The parameter never
 * reaches the filesystem.
 *
 * A route with a renderer serves its shell with the resource's own metadata in its head
 * (the host declares it in `publicRoutes`, see `public-routes.js`): the initial HTML then already
 * describes the resource to crawlers and preview services. What that head says can depend on who
 * asks (a private entry is described to its owner only), so the response varies on the
 * authorization header.
 * @method publicRouteFallbackFactory
 * @param {{ root: string, path?: string, renderers?: Object<string, Function> }} config - Static
 *   root, the instance's proxy sub-path, and the renderer of each `PublicRoutes` name the instance
 *   resolves itself.
 * @returns {import('express').RequestHandler}
 * @memberof Middlewares
 */
const publicRouteFallbackFactory = ({ root, path = '/', renderers = {} }) => {
  const prefix = path === '/' ? '' : path;
  return async (req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const route = parsePublicRoute(req.path, `${prefix}/`);
    if (!route) return next();
    const shell = nodePath.resolve(root, `.${prefix}`, route.namespace, 'index.html');
    if (!fs.existsSync(shell)) return next();
    const render = renderers[route.name];
    if (!render) return res.sendFile(shell);
    try {
      const html = await render(req, await fs.readFile(shell, 'utf8'), route.params[PublicRoutes[route.name].param]);
      setRevalidateHeaders(req, res);
      return res.type('html').send(html);
    } catch (error) {
      return next(error);
    }
  };
};

/**
 * The HTTP cache policy of a response that changes: the browser keeps it and revalidates it on
 * every use against its ETag; what an authorized requester sees is theirs alone. A service that
 * set its own policy keeps it.
 * @method setRevalidateHeaders
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {void}
 * @memberof Middlewares
 */
const setRevalidateHeaders = (req, res) => {
  if (res.get('Cache-Control')) return;
  res.set('Cache-Control', `${req.headers.authorization ? 'private' : 'public'}, no-cache`);
  res.vary('Authorization');
};

/**
 * The public-read CORS policy: reflect the request origin (or allow any)
 * and mark the resource embeddable cross-origin.
 * @method setCrossOriginHeaders
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @returns {void}
 * @memberof Middlewares
 */
const setCrossOriginHeaders = (req, res) => {
  if (req && req.headers && req.headers.origin) res.set('Access-Control-Allow-Origin', req.headers.origin);
  else res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
};

/**
 * Express middleware form of {@link setCrossOriginHeaders}.
 * @method crossOriginMiddleware
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {import('express').NextFunction} next
 * @returns {void}
 * @memberof Middlewares
 */
const crossOriginMiddleware = (req, res, next) => {
  setCrossOriginHeaders(req, res);
  next();
};

/**
 * Shallow request copy with `page`/`limit` parsed to integers.
 * `path` and `params` are copied explicitly because spreading an Express
 * request drops prototype getters.
 * @method withParsedPagination
 * @param {import('express').Request} req
 * @returns {import('express').Request} Request-like object with parsed pagination.
 * @memberof Middlewares
 */
const withParsedPagination = (req) => {
  const { page, limit } = req.query;
  return {
    ...req,
    path: req.path,
    params: req.params,
    query: { ...req.query, page: parseInt(page), limit: parseInt(limit) },
  };
};

/**
 * Sends the standard success response envelope.
 * @method sendSuccess
 * @param {import('express').Response} res
 * @param {*} data - Response payload.
 * @returns {import('express').Response} JSON response.
 * @memberof Middlewares
 */
const sendSuccess = (res, data) => res.status(200).json({ status: 'success', data });

/**
 * Sends the standard error response envelope.
 * @method sendError
 * @param {import('express').Response} res
 * @param {Error} error - Error to expose.
 * @param {number} [status=400] - HTTP status code.
 * @returns {import('express').Response} JSON response.
 * @memberof Middlewares
 */
const sendError = (res, error, status = 400) => res.status(status).json({ status: 'error', message: error.message });

/**
 * `express.json` verify hook: keeps the bytes of a JSON body on the request, so an API that reads
 * a body as sent can parse it itself.
 * @method keepRawBody
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {Buffer} body
 * @memberof Middlewares
 */
const keepRawBody = (req, res, body) => {
  req.rawBody = body;
};

/** A file name that carries a content digest: the bytes at its URL never change. */
const CONTENT_DIGEST_NAME = /\.[0-9a-f]{16,}\./;

/**
 * `express.static` header hook: an asset is readable cross-origin. A file named by its content
 * digest is cached for a year. The build manifest is JSON, which its file extension does not say,
 * and its stable URL revalidates on every use.
 * @method staticFileHeaders
 * @param {import('express').Response} res
 * @param {string} filePath - The served file.
 * @returns {void}
 * @memberof Middlewares
 */
const staticFileHeaders = (res, filePath) => {
  if (filePath.includes('/assets/')) {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Cross-Origin-Resource-Policy', 'cross-origin');
  }
  if (CONTENT_DIGEST_NAME.test(nodePath.basename(filePath)))
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
  if (nodePath.basename(filePath) === BUILD_MANIFEST_FILE) {
    res.set('Content-Type', 'application/json; charset=utf-8');
    res.set('Cache-Control', 'no-cache');
  }
};

/**
 * The routes that set the response headers SSR views declare, such as a document never cached:
 * one `[path, middleware]` pair per view with `headers`, under the proxy path of the application.
 * @method ssrViewHeaderRoutes
 * @param {Array<{path: string, headers?: Object<string, string>}>} views - The SSR views of the client.
 * @param {string} path - The proxy path of the application.
 * @returns {Array<[string, import('express').RequestHandler]>}
 * @memberof Middlewares
 */
const ssrViewHeaderRoutes = (views, path) =>
  views
    .filter((view) => view.headers)
    .map((view) => [
      `${path === '/' ? '' : path}${view.path}`,
      (req, res, next) => {
        res.set(view.headers);
        next();
      },
    ]);

/**
 * Binary response with cross-origin and content headers. With an `etag`, a client that already
 * holds that entity gets `304` and no body.
 * @method sendBlob
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {{ buffer: Buffer, mimetype: string, filename: string, disposition?: 'inline'|'attachment', etag?: string }} blob
 * @returns {import('express').Response} Completed binary response.
 * @memberof Middlewares
 */
const sendBlob = (req, res, { buffer, mimetype, filename, disposition = 'inline', etag }) => {
  setCrossOriginHeaders(req, res);
  if (etag) {
    res.setHeader('ETag', `"${etag}"`);
    if (req.fresh) return res.status(304).end();
  }
  res.setHeader('Content-Type', mimetype);
  res.setHeader('Content-Length', buffer.length);
  res.setHeader('Content-Disposition', `${disposition}; filename="${filename}"`);
  return res.status(200).end(buffer);
};

/**
 * Wraps a controller body with error logging and the error response envelope. An error marked
 * `expected` is a domain outcome the request meets, not a fault: it logs one line without a stack.
 * @method controllerHandler
 * @param {(req, res, options) => Promise<any>} fn
 * @param {{ errorStatus?: number }} [config] - Status used when the error carries no `status` of its own.
 * @returns {Function} Async Express-compatible controller handler.
 * @memberof Middlewares
 */
const controllerHandler =
  (fn, { errorStatus = 400 } = {}) =>
  async (req, res, options) => {
    try {
      return await fn(req, res, options);
    } catch (error) {
      if (error.expected) logger.warn(`${error.status ?? errorStatus} ${error.message}`);
      else logger.error(error, error.stack);
      return sendError(res, error, error.status ?? errorStatus);
    }
  };

/**
 * Builds a controller method that answers the PNG a service draws, or 204 when it draws nothing.
 * @method pictureHandler
 * @param {(req, res, options) => Promise<Buffer|null>} draw
 * @param {(req) => string} filename
 * @returns {Function} Async Express-compatible controller handler.
 * @memberof Middlewares
 */
const pictureHandler = (draw, filename) =>
  controllerHandler(
    async (req, res, options) => {
      const buffer = await draw(req, res, options);
      if (!buffer) {
        setCrossOriginHeaders(req, res);
        return res.status(204).end();
      }
      return sendBlob(req, res, { buffer, mimetype: 'image/png', filename: filename(req) });
    },
    { errorStatus: 404 },
  );

/**
 * Builds a controller method that delegates to a service method and wraps the
 * result in the success envelope.
 * @method serviceHandler
 * @param {(req, res, options) => Promise<any>} serviceFn
 * @param {{ errorStatus?: number, crossOrigin?: boolean, pagination?: boolean }} [config]
 * @returns {Function} Async Express-compatible controller handler.
 * @memberof Middlewares
 */
const serviceHandler = (serviceFn, { errorStatus = 400, crossOrigin = false, pagination = false } = {}) =>
  controllerHandler(
    async (req, res, options) => {
      if (crossOrigin) setCrossOriginHeaders(req, res);
      const result = await serviceFn(pagination ? withParsedPagination(req) : req, res, options);
      if (req.method === 'GET' || req.method === 'HEAD') setRevalidateHeaders(req, res);
      return sendSuccess(res, result);
    },
    { errorStatus },
  );

/**
 * Builds a standard CRUD controller class (static post/get/put/delete) from a
 * service exposing the same methods. `get` parses pagination.
 * @method buildCrudController
 * @param {{ post, get, put, delete }} service
 * @param {Object<string, Function>} [extend] - Extra or overriding static handlers.
 * @returns {Function} CRUD controller class.
 * @memberof Middlewares
 */
const buildCrudController = (service, extend = {}) => {
  /**
   * Generated controller namespace containing static CRUD handlers.
   * @class CrudController
   * @memberof Middlewares
   */
  class CrudController {
    /** @static @memberof Middlewares */
    static post = serviceHandler(service.post);
    /**
     * Reads are public and cross-origin by default: the browser client is served from its own
     * origin and every list/read it issues is a plain GET against this API. Without the header
     * the response arrives with status 200 and is then discarded by the same-origin policy,
     * which reads as a silent feature failure rather than a transport error.
     * @static @memberof Middlewares
     */
    static get = serviceHandler(service.get, { pagination: true, crossOrigin: true });
    /** @static @memberof Middlewares */
    static put = serviceHandler(service.put);
    /** @static @memberof Middlewares */
    static delete = serviceHandler(service.delete);
  }
  Object.assign(CrudController, extend);
  return CrudController;
};

/** The documentation of each standard CRUD route, by method and path. */
const CRUD_DOCUMENTS = Object.freeze({
  'post /:id': {
    summary: 'Create a record',
    description: 'The id selects the variant of the create the API defines.',
  },
  'post /': { summary: 'Create a record' },
  'get /:id': { summary: 'Read a record', description: 'The id names the record.' },
  'get /': { summary: 'List records', description: 'One page of the records.', parameters: LIST_PARAMETERS },
  'put /:id': { summary: 'Update a record', description: 'The id names the record.' },
  'put /': { summary: 'Update records', description: 'The API defines which records the body selects.' },
  'delete /:id': { summary: 'Delete a record', description: 'The id names the record.' },
  'delete /': { summary: 'Delete every record' },
});

/**
 * Registers the standard CRUD routes with the standard guard policy:
 * public reads, moderator-guarded writes, admin-guarded collection delete.
 * Custom routes must be registered before calling this (generic `/:id` routes
 * capture everything).
 * @method registerCrudRoutes
 * @param {import('express').Router} router
 * @param {{ post, get, put, delete }} Controller
 * @param {import('../../../api/types.js').ApiRouterContext} context - Needs the `auth` service for a default guard.
 * @param {{ readGuards?: import('../../../api/types.js').ApiMiddleware[], writeGuards?: import('../../../api/types.js').ApiMiddleware[],
 *   deleteAllGuards?: import('../../../api/types.js').ApiMiddleware[] }} [config]
 *   Pass empty arrays for unguarded endpoints (e.g. player-written progress)
 *   or explicit guard chains (e.g. admin-only reads).
 * @returns {import('express').Router}
 * @memberof Middlewares
 */
const registerCrudRoutes = (router, Controller, context, { readGuards = [], writeGuards, deleteAllGuards } = {}) => {
  const write = writeGuards ?? context.services.auth.requireModerator;
  const deleteAll = deleteAllGuards ?? context.services.auth.requireAdmin;
  const routes = [
    ['post', '/:id', write],
    ['post', '/', write],
    ['get', '/:id', readGuards],
    ['get', '/', readGuards],
    ['put', '/:id', write],
    ['put', '/', write],
    ['delete', '/:id', write],
    ['delete', '/', deleteAll],
  ];
  for (const [method, path, guards] of routes)
    router[method](
      path,
      ...guards,
      documented(async (req, res) => await Controller[method](req, res, context), {
        ...CRUD_DOCUMENTS[`${method} ${path}`],
        responses: ENVELOPE_RESPONSES,
      }),
    );
  return router;
};

/**
 * The terminal handlers of a host path: an unmatched request and an unhandled error answer with a bare status. The
 * edge serves the status page of that status; `/<path>/home` is an alias of the host path.
 * @param {{path?: string}} [params] - The host path.
 * @returns {{error500: import('express').ErrorRequestHandler, error400: import('express').RequestHandler}}
 */
const terminalHandlersFactory = ({ path = '/' } = {}) => ({
  error500: (err, req, res, next) => {
    logger.error(err, err.stack);
    return res.sendStatus(500);
  },
  error400: (req, res, next) => {
    const homeRedirectPath = `${path === '/' ? '' : path}/home`;
    if (req.url.startsWith(homeRedirectPath)) {
      const redirectUrl = req.url.replace('/home', '');
      return res.redirect(redirectUrl.startsWith('/') ? redirectUrl : `/${redirectUrl}`);
    }
    return res.sendStatus(404);
  },
});

export {
  terminalHandlersFactory,
  setRevalidateHeaders,
  setCrossOriginHeaders,
  crossOriginMiddleware,
  withParsedPagination,
  sendSuccess,
  sendError,
  keepRawBody,
  staticFileHeaders,
  ssrViewHeaderRoutes,
  sendBlob,
  controllerHandler,
  pictureHandler,
  serviceHandler,
  buildCrudController,
  registerCrudRoutes,
  publicRouteFallbackFactory,
};
