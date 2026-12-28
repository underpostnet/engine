/**
 * The module of a runtime that a server configuration names. The platform owns `nodejs`; a product catalog declares
 * the runtimes of its product (`runtimes: { <id>: '<path in the product directory>' }`). The loader validates the id,
 * keeps the module inside its owner's directory, refuses a runtime of another product, and checks the runtime
 * contract: a default export with `createApp(context)`, and an optional `service` with `start()`.
 * @module src/server/runtime/runtime-module.js
 * @namespace RuntimeModule
 */
'use strict';

import fs from 'fs-extra';
import nodePath from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadProductCatalogs } from '../build/catalog.js';
import { CLI_ROOT } from './environment.js';

/**
 * The runtimes the platform owns, by id, relative to the package root.
 * @constant {Object<string, string>}
 * @memberof RuntimeModule
 */
const PLATFORM_RUNTIMES = Object.freeze({ nodejs: 'src/runtime/express/express.js' });

/** A runtime id. */
const RUNTIME_ID = /^[a-z][a-z0-9-]*$/;

const runtimeError = (message) => Object.assign(new Error(`[runtime] ${message}`), { expected: true });

/**
 * The runtime registry of a package root: each runtime id with its module, its owner and the directory the module
 * must stay in.
 * @param {string} [root] - Package root.
 * @returns {Promise<Map<string, {owner: string, directory: string, module: string}>>} Absolute paths.
 * @throws {Error} On an invalid id, or one id that two owners declare.
 * @memberof RuntimeModule
 */
const runtimeRegistryFactory = async (root = CLI_ROOT) => {
  const registry = new Map(
    Object.entries(PLATFORM_RUNTIMES).map(([id, path]) => [
      id,
      { owner: 'platform', directory: nodePath.join(root, 'src/runtime'), module: nodePath.join(root, path) },
    ]),
  );
  for (const { deployId, runtimes = {} } of await loadProductCatalogs(root)) {
    const directory = nodePath.join(root, 'src/projects', deployId.slice('dd-'.length));
    for (const [id, path] of Object.entries(runtimes)) {
      if (!RUNTIME_ID.test(id)) throw runtimeError(`${deployId} declares the invalid runtime id ${JSON.stringify(id)}`);
      if (registry.has(id)) throw runtimeError(`${deployId} and ${registry.get(id).owner} both declare runtime ${id}`);
      registry.set(id, { owner: deployId, directory, module: nodePath.resolve(directory, path) });
    }
  }
  return registry;
};

/**
 * The module of a runtime, after its checks: a known id, a module inside its owner's directory after every symbolic
 * link resolves, and an owner that is the platform or the deploy itself.
 * @param {string} runtime - Runtime id.
 * @param {object} [options]
 * @param {string} [options.deployId] - The deploy that starts it; a product runtime serves its own deploys only.
 * @param {string} [options.root] - Package root.
 * @returns {Promise<{owner: string, module: string, path: string}>} `path` is relative to the root.
 * @memberof RuntimeModule
 */
const resolveRuntimeModule = async (runtime, { deployId = '', root = CLI_ROOT } = {}) => {
  if (!RUNTIME_ID.test(`${runtime ?? ''}`)) throw runtimeError(`invalid runtime id ${JSON.stringify(runtime)}`);
  const entry = (await runtimeRegistryFactory(root)).get(runtime);
  if (!entry) throw runtimeError(`no product catalog declares runtime ${runtime}`);
  if (entry.owner !== 'platform' && deployId && deployId !== entry.owner && !deployId.startsWith(`${entry.owner}-`))
    throw runtimeError(`runtime ${runtime} belongs to ${entry.owner}, not to ${deployId}`);
  if (!fs.existsSync(entry.module)) throw runtimeError(`runtime ${runtime}: ${entry.module} does not exist`);
  const directory = fs.realpathSync(entry.directory);
  const module = fs.realpathSync(entry.module);
  if (!module.startsWith(`${directory}${nodePath.sep}`))
    throw runtimeError(`runtime ${runtime}: ${entry.module} leaves ${entry.directory}`);
  return { owner: entry.owner, module, path: nodePath.relative(fs.realpathSync(root), module) };
};

/**
 * Loads a runtime and checks its contract.
 * @param {string} runtime - Runtime id.
 * @param {object} [options] - {@link resolveRuntimeModule} options.
 * @returns {Promise<{createApp: Function, service?: {start: Function}}>}
 * @memberof RuntimeModule
 */
const loadRuntimeModule = async (runtime, options = {}) => {
  const { module } = await resolveRuntimeModule(runtime, options);
  const loaded = (await import(pathToFileURL(module).href)).default;
  if (typeof loaded?.createApp !== 'function')
    throw runtimeError(`runtime ${runtime}: the default export of ${module} has no createApp`);
  if (loaded.service !== undefined && typeof loaded.service?.start !== 'function')
    throw runtimeError(`runtime ${runtime}: its service has no start`);
  return loaded;
};

export { PLATFORM_RUNTIMES, loadRuntimeModule, resolveRuntimeModule, runtimeRegistryFactory };
