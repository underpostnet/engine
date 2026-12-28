/**
 * Graphify domain: the code graph of a checkout.
 *
 * {@link module:packages/underpost-cli/src/server/release/graphify.js} owns the Graphify integration and the freshness
 * stamp; this domain is the operator surface over it: the engine graph, which the catalog of the workspace declares
 * (`ENGINE_GRAPH`), or the graph directory that `--out` names.
 * @module packages/underpost-cli/src/cli/graphify.js
 * @namespace UnderpostGraphify
 */

import nodePath from 'node:path';
import { requireWorkspaceModule } from '../server/runtime/workspace-contract.js';
import { checkGraph, writeGraph } from '../server/release/graphify.js';
import { loggerFactory, routeLogsToStderr } from '@underpostnet/runtime/logging';

const logger = loggerFactory(import.meta);

/**
 * @class UnderpostGraphify
 * @description Builds and checks the code graph of a checkout.
 * @memberof UnderpostGraphify
 */
class UnderpostGraphify {
  static API = {
    /**
     * @method graph
     * @description The graph of a command: `--out` names its directory, else `ENGINE_GRAPH` of the workspace catalog.
     * @param {{out?: string}} [options]
     * @returns {{out: string, files?: string[]}}
     * @memberof UnderpostGraphify
     */
    graph(options = {}) {
      return options.out ? { out: options.out } : requireWorkspaceModule('catalog').ENGINE_GRAPH;
    },
    /**
     * @method build
     * @description Builds the code graph of a checkout, code only, and stamps it. A fresh graph
     * stays as it is, and needs no Graphify.
     * @param {object} [params]
     * @param {string} [params.root] - The checkout.
     * @param {string} [params.out] - The graph directory; `ENGINE_GRAPH` of the workspace catalog by default.
     * @returns {{built:boolean, version:string, seconds?:number, nodes?:number, links?:number}}
     * @memberof UnderpostGraphify
     */
    build({ root = process.cwd(), out } = {}) {
      const graph = UnderpostGraphify.API.graph({ out });
      const result = writeGraph({ root, ...graph });
      logger.info(`Code graph ${nodePath.join(root, graph.out)}`, result);
      return result;
    },
    /**
     * @method check
     * @description Checks the code graph of a checkout against its sources, without Graphify and
     * without a write.
     * @param {object} [params]
     * @param {string} [params.root] - The checkout.
     * @param {string} [params.out] - The graph directory; `ENGINE_GRAPH` of the workspace catalog by default.
     * @param {string} [params.revision] - A commit; the work tree when absent.
     * @returns {{fresh:true}|{fresh:false, reason:string}}
     * @memberof UnderpostGraphify
     */
    check({ root = process.cwd(), out, revision } = {}) {
      return checkGraph({ root, ...UnderpostGraphify.API.graph({ out }), revision });
    },
    /**
     * @method callback
     * @description `underpost graphify [path]` entrypoint. Without `--check` it builds the graph. With `--json`,
     * stdout carries only the result document, and a stale graph is a result, not a failure.
     * @param {string} [root] - The checkout; the working directory by default.
     * @param {object} [options]
     * @param {string} [options.out] - The graph directory.
     * @param {boolean} [options.check] - Check the graph; fail when it is stale.
     * @param {string} [options.revision] - Check the graph that this commit holds.
     * @param {boolean} [options.json] - Print the result as one JSON document.
     * @returns {object} The build or check result.
     * @throws {Error} When the graph is stale without `--json`, or Graphify is missing or fails.
     * @memberof UnderpostGraphify
     */
    callback(root, options = {}) {
      const dir = nodePath.resolve(root ?? '.');
      if (options.json) routeLogsToStderr();
      const result =
        options.check || options.revision
          ? UnderpostGraphify.API.check({ root: dir, out: options.out, revision: options.revision })
          : UnderpostGraphify.API.build({ root: dir, out: options.out });
      if (options.json) {
        console.log(JSON.stringify(result));
        return result;
      }
      if (!options.check && !options.revision) return result;
      const location = nodePath.join(dir, UnderpostGraphify.API.graph(options).out);
      if (!result.fresh) throw new Error(`The code graph ${location} ${result.reason}: run underpost graphify`);
      logger.info(`Code graph ${location} is fresh`, { revision: options.revision });
      return result;
    },
  };
}

export default UnderpostGraphify;
