/**
 * The workspace contract of Core: the modules Core reads from a workspace, by an explicit root, when an operation
 * needs them. Core imports none of them statically and ships none of them. The root is the one a caller names, else
 * the working directory (Core enters the workspace before a command), else the workspace that holds the CLI. A
 * workspace without the module refuses the operation that needs it, with its name.
 * @module packages/underpost-cli/src/server/runtime/workspace-contract.js
 * @namespace WorkspaceContract
 */

import { createRequire } from 'node:module';
import nodePath from 'node:path';
import { pathToFileURL } from 'node:url';
import { CLI_ROOT, discoverWorkspaceRoot } from './environment.js';

const requireModule = createRequire(import.meta.url);

/**
 * The workspace modules Core reads: the configuration, the product catalog, the documentation anchors and the
 * providers, grouped by domain (`<domain>/<module>`).
 * @constant {Object<string, {path: string, about: string}>}
 * @memberof WorkspaceContract
 */
const WORKSPACE_MODULES = Object.freeze({
  config: { path: 'underpost.config.js', about: 'the default application configuration' },
  cluster: {
    path: 'underpost.cluster.config.js',
    about: 'the cluster configuration: users, events, WireGuard, cron and placement profiles',
  },
  catalog: {
    path: 'src/projects/underpost/catalog-underpost.js',
    about: 'the Underpost product catalog: the template and the engine graph',
  },
  'docs/anchors': {
    path: 'src/client/components/core/CommonJs.js',
    about: 'the heading anchors the documentation renders with',
  },
  'data/provider': { path: 'src/db/database-provider.js', about: 'the data services provider' },
  'data/operations': { path: 'src/db/data-operations.js', about: 'the data operations of the data services provider' },
  'data/mongoose': {
    path: 'src/db/mongo/mongoose-db.js',
    about: 'the MongoDB connection of the data services provider',
  },
  'data/file-refs': { path: 'src/api/file/file.ref.js', about: 'the file references of the document APIs' },
  'notifications/mailer': { path: 'src/mailer/mailer-provider.js', about: 'the notifications provider' },
  'runtime/public-routes': {
    path: 'src/runtime/express/network/public-routes.js',
    about: 'the public routes an Express host path can render',
  },
  'notifications/interceptor': {
    path: 'src/mailer/mailer-interceptor.js',
    about: 'the mail interceptor of the notifications provider',
  },
});

/** The workspace that holds the CLI, found once, before a caller changes the working directory. */
const CLI_WORKSPACE = discoverWorkspaceRoot(CLI_ROOT);

/** The files a workspace module may be in, in the order of {@link WorkspaceContract}. */
const candidatesOf = (name, root) => {
  const entry = WORKSPACE_MODULES[name];
  if (!entry)
    throw new Error(`Unknown workspace module "${name}": one of ${Object.keys(WORKSPACE_MODULES).join(', ')}`);
  const roots = root ? [root] : [...new Set([process.cwd(), CLI_WORKSPACE].filter(Boolean))];
  return { entry, roots, files: roots.map((dir) => nodePath.resolve(dir, entry.path)) };
};

const isMissing = (error, file) =>
  ['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'].includes(error?.code) &&
  `${error.message}`.includes(nodePath.basename(file));

const missingModule = (name, { entry, roots }) =>
  Object.assign(
    new Error(
      `${entry.about} is not in the workspace (${roots.join(', ')}): it needs ${entry.path}. ` +
        'Run the command inside a workspace or pass --project-dir <path>.',
    ),
    { expected: true, workspaceModule: name },
  );

/**
 * Loads a workspace module.
 * @param {string} name - A key of {@link WORKSPACE_MODULES}.
 * @param {{root?: string}} [options] - The workspace root.
 * @returns {Promise<object>} Its namespace.
 * @throws {Error} When no candidate root holds it.
 * @memberof WorkspaceContract
 */
const loadWorkspaceModule = async (name, { root } = {}) => {
  const candidates = candidatesOf(name, root);
  for (const file of candidates.files)
    try {
      return await import(pathToFileURL(file).href);
    } catch (error) {
      if (!isMissing(error, file)) throw error;
    }
  throw missingModule(name, candidates);
};

/**
 * Loads a workspace module for a caller that cannot await. The module must not await at its top level.
 * @param {string} name - A key of {@link WORKSPACE_MODULES}.
 * @param {{root?: string}} [options] - The workspace root.
 * @returns {object} Its namespace.
 * @throws {Error} When no candidate root holds it.
 * @memberof WorkspaceContract
 */
const requireWorkspaceModule = (name, { root } = {}) => {
  const candidates = candidatesOf(name, root);
  for (const file of candidates.files)
    try {
      return requireModule(file);
    } catch (error) {
      if (!isMissing(error, file)) throw error;
    }
  throw missingModule(name, candidates);
};

export { WORKSPACE_MODULES, loadWorkspaceModule, requireWorkspaceModule };
