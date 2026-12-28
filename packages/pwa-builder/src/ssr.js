/**
 * Module for managing server side rendering
 * @module @underpostnet/pwa-builder/ssr
 * @namespace ServerSideRendering
 */

import fs from 'fs-extra';
import vm from 'node:vm';

import { srcFormatted } from './client-formatted.js';
import { hostCapability } from './builder-host.js';

/**
 * Creates a server-side rendering component function from a given file path.
 * It reads the component file, formats it, and executes it in a sandboxed Node.js VM context to extract the component.
 * @param {string} [componentPath='./src/client/ssr/RootDocument.js'] - The path to the SSR component file.
 * @returns {Promise<Function>} A promise that resolves to the SSR component function.
 * @memberof ServerSideRendering
 */
const ssrFactory = async (componentPath = `./src/client/ssr/RootDocument.js`) => {
  const context = { SSRComponent: () => {}, npm_package_version: hostCapability('identity').version };
  vm.createContext(context);
  vm.runInContext(await srcFormatted(fs.readFileSync(componentPath, 'utf8')), context);
  return (...args) => {
    const markup = context.SSRComponent(...args);
    if (typeof markup !== 'string') throw new TypeError(`SSR component must return HTML: ${componentPath}`);
    return markup;
  };
};

export { ssrFactory };
