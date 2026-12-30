/**
 * The project input of a standalone Builder: the configuration files of an application, read from an explicit
 * directory. A host gives its own project capability instead: replicas, sub-configurations and deploy environments
 * are host concepts.
 * @module @underpostnet/pwa-builder/project
 * @namespace BuilderProject
 */

import fs from 'fs-extra';
import nodePath from 'node:path';

const readJson = (file, what) => {
  if (!fs.existsSync(file)) throw new Error(`[pwa-builder] ${file} is missing: ${what}`);
  return fs.readJsonSync(file);
};

/**
 * The project capability over a configuration directory.
 * @param {object} [options]
 * @param {string} [options.root=process.cwd()] - The application root.
 * @param {string} [options.conf] - The directory of `conf.client.json`, `conf.server.json`, `conf.ssr.json` and the
 *   optional `conf.instances.json`, from the root; `engine-private/conf/<deploy-id>` otherwise.
 * @returns {{readConf: Function, readInstances: Function, loadHook: Function, localAddress: Function,
 *   serverConf: Function, appEnv: Function}}
 * @memberof BuilderProject
 */
const projectDirectoryFactory = ({ root, conf } = {}) => {
  const folder = (deployId) =>
    nodePath.resolve(root ?? process.cwd(), conf ?? nodePath.join('engine-private/conf', `${deployId ?? ''}`));
  return Object.freeze({
    readConf: (deployId, kind) =>
      readJson(nodePath.join(folder(deployId), `conf.${kind}.json`), `the ${kind} configuration of ${deployId}`),
    readInstances: (deployId) => {
      const file = nodePath.join(folder(deployId), 'conf.instances.json');
      return fs.existsSync(file) ? fs.readJsonSync(file) : [];
    },
    loadHook: async () => null,
    localAddress: () => '',
    serverConf: (path) => readJson(path, 'a server configuration'),
    appEnv: () => ({}),
  });
};

export { projectDirectoryFactory };
