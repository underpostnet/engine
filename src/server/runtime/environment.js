/**
 * Environment and global installation path resolution.
 * @module src/server/runtime/environment.js
 * @namespace ServerEnvironment
 */
'use strict';

import dotenv from 'dotenv';
import fs from 'fs-extra';
import { execFileSync } from 'node:child_process';
import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import { loggerFactory } from '../ops/logger.js';
import { identityFactory, storageRootsFactory } from './storage-roots.js';

const logger = loggerFactory(import.meta);

/**
 * Node directory backing every hostPath PersistentVolume the deploy flow
 * materializes (`<root>/<pv id>`), including the shared gateway's static tree.
 * Cluster bring-up gives it the shared container label, because the pods that
 * read these documents are unprivileged.
 * @constant {string}
 * @memberof ServerEnvironment
 */
const HOST_VOLUME_ROOT = '/home/dd/engine/volume';

/**
 * Root of the package that runs this process. Its scripts, manifests and templates resolve from
 * here, never from the working directory.
 * @constant {string}
 * @memberof ServerEnvironment
 */
const CLI_ROOT = nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), '../../..');

/**
 * Environment key that names the workspace root. A shell value is explicit; a value in the host
 * configuration store is the default of this machine.
 * @constant {string}
 * @memberof ServerEnvironment
 */
const WORKSPACE_ENV_KEY = 'UNDERPOST_PROJECT_DIR';

/**
 * Environment key that names the host configuration root: the directory of the host configuration store
 * (`.env`). `--config-dir` sets it for the command and every command it starts.
 * @constant {string}
 * @memberof ServerEnvironment
 */
const CONFIG_DIR_ENV_KEY = 'UNDERPOST_CONFIG_DIR';

const envFileCache = new Map();
let rootEnvPath;
let npmRootPath;

/**
 * Resolves the global npm module directory, once per process.
 * @returns {string}
 * @memberof ServerEnvironment
 */
const getNpmRootPath = () => {
  if (npmRootPath !== undefined) return npmRootPath;
  try {
    npmRootPath = execFileSync('npm', ['root', '-g'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    npmRootPath = '';
  }
  return npmRootPath;
};

/**
 * Resolves the global Underpost installation directory.
 * @returns {string} The directory, or an empty string when no global installation exists.
 * @memberof ServerEnvironment
 */
const getUnderpostRootPath = () => {
  const npmRoot = getNpmRootPath();
  return npmRoot && fs.existsSync(`${npmRoot}/underpost`) ? `${npmRoot}/underpost` : '';
};

/**
 * The source of a host configuration root that falls back to the user configuration root.
 * @constant {string}
 * @memberof ServerEnvironment
 */
const USER_CONFIG_SOURCE = 'user configuration root';

/**
 * The host configuration root and its source: UNDERPOST_CONFIG_DIR, else the global installation, else the user
 * configuration root.
 * @returns {{root: string, source: string}} Absolute directory.
 * @memberof ServerEnvironment
 */
const hostConfigRootFactory = () => {
  const named = `${process.env[CONFIG_DIR_ENV_KEY] ?? ''}`.trim();
  if (named) return { root: nodePath.resolve(named), source: CONFIG_DIR_ENV_KEY };
  const global = getUnderpostRootPath();
  return global
    ? { root: global, source: 'global installation' }
    : { root: storageRootsFactory().userConfigRoot, source: USER_CONFIG_SOURCE };
};

/**
 * The host configuration root: {@link hostConfigRootFactory} without its source.
 * @returns {string} Absolute directory.
 * @memberof ServerEnvironment
 */
const hostConfigRootPath = () => hostConfigRootFactory().root;

/**
 * The root of the scripts and manifests a command runs: the workspace with `--dev`, else this package.
 * @param {boolean} [dev] - Development context flag.
 * @returns {string}
 * @memberof ServerEnvironment
 */
const resourceRootFactory = (dev) => (dev === true ? '.' : CLI_ROOT);

/** The keys the CLI env file set in this process, the shell value each one replaced, and the files read. */
const fileEnv = { keys: new Set(), shell: {}, files: new Set() };

/**
 * Loads the CLI env file into `process.env`: the host configuration store, whose keys override
 * the shell, else `./.env`, whose keys do not. Records every key the file set. Each file loads once.
 * @method loadCliEnv
 * @returns {void}
 * @memberof ServerEnvironment
 */
const loadCliEnv = () => {
  const globalEnv = `${hostConfigRootPath()}/.env`;
  const override = fs.existsSync(globalEnv);
  const path = override ? globalEnv : nodePath.resolve('.env');
  if (fileEnv.files.has(path)) return;
  fileEnv.files.add(path);
  const shell = { ...process.env };
  const { parsed = {} } = dotenv.config({ path, override, quiet: true });
  for (const key of Object.keys(parsed)) {
    if (!override && key in shell) continue;
    fileEnv.keys.add(key);
    if (key in shell) fileEnv.shell[key] = shell[key];
  }
};

/**
 * Whether a directory is the root of an Underpost workspace: a package with private configuration
 * (`engine-private/`) or a conf manifest (`underpost.config.js`).
 * @param {string} dir - Absolute directory.
 * @returns {boolean}
 * @memberof ServerEnvironment
 */
const isWorkspaceRoot = (dir) =>
  fs.existsSync(nodePath.join(dir, 'package.json')) &&
  (fs.existsSync(nodePath.join(dir, 'engine-private')) || fs.existsSync(nodePath.join(dir, 'underpost.config.js')));

/**
 * The nearest workspace root at or above a directory.
 * @param {string} from - Directory the search starts from.
 * @returns {string} Absolute root; empty when no ancestor is a workspace.
 * @memberof ServerEnvironment
 */
const discoverWorkspaceRoot = (from) => {
  for (let dir = nodePath.resolve(from); ; dir = nodePath.dirname(dir)) {
    if (isWorkspaceRoot(dir)) return dir;
    if (nodePath.dirname(dir) === dir) return '';
  }
};

/**
 * Resolves the execution context of one command. The workspace root comes from the first source
 * that names one: `--project-dir`, UNDERPOST_PROJECT_DIR of the shell, the nearest workspace at or
 * above the caller's directory, UNDERPOST_PROJECT_DIR of the host configuration store. A named
 * root that is not a workspace is an expected error.
 * @method executionContextFactory
 * @param {object} [params]
 * @param {string} [params.projectDir] - `--project-dir` value.
 * @param {string} [params.cwd] - Caller's directory; explicit relative roots resolve from it.
 * @param {string} [params.shellValue] - UNDERPOST_PROJECT_DIR of the shell.
 * @param {string} [params.storeValue] - UNDERPOST_PROJECT_DIR of the host configuration store.
 * @returns {{cliRoot: string, callerCwd: string, workspaceRoot: string, workspaceSource: string, identity: object,
 *   hostConfigRoot: string, hostConfigSource: string, storageScope: object, userConfigRoot: string, stateRoot: string,
 *   logRoot: string, cacheRoot: string, dataRoot: string, tlsRoot: string, extensionRoot: string}}
 *   Absolute paths. The storage roots come from {@link StorageRoots.storageRootsFactory}; nothing creates them.
 * @memberof ServerEnvironment
 */
const executionContextFactory = ({
  projectDir = '',
  cwd = process.cwd(),
  shellValue = shellEnvFactory()[WORKSPACE_ENV_KEY],
  storeValue = readEnvFile(`${hostConfigRootPath()}/.env`)[WORKSPACE_ENV_KEY],
} = {}) => {
  const callerCwd = nodePath.resolve(cwd);
  const named = [
    ['--project-dir', projectDir],
    [`${WORKSPACE_ENV_KEY} of the shell`, shellValue],
  ].find(([, value]) => `${value ?? ''}`.trim());
  const discovered = named ? '' : discoverWorkspaceRoot(callerCwd);
  const [workspaceSource, value] =
    named ??
    (discovered
      ? ['discovery', discovered]
      : `${storeValue ?? ''}`.trim()
        ? [`${WORKSPACE_ENV_KEY} of the host configuration`, storeValue]
        : ['', '']);
  const workspaceRoot = value ? nodePath.resolve(callerCwd, `${value}`.trim()) : '';
  if (workspaceRoot && !isWorkspaceRoot(workspaceRoot))
    throw Object.assign(
      new Error(
        `${workspaceSource} names ${workspaceRoot}, which is not an Underpost workspace: ` +
          'it needs package.json and engine-private/ or underpost.config.js',
      ),
      { expected: true },
    );
  const { root: hostConfigRoot, source: hostConfigSource } = hostConfigRootFactory();
  return {
    cliRoot: CLI_ROOT,
    callerCwd,
    workspaceRoot,
    workspaceSource,
    identity: identityFactory(),
    hostConfigRoot,
    hostConfigSource,
    ...storageRootsFactory(),
  };
};

/**
 * Makes the workspace root the working directory of this process, once, before a command runs, and
 * loads its `./.env` when no host configuration store exists. Relative paths of the command then
 * resolve from the workspace root.
 * @method enterWorkspace
 * @param {{workspaceRoot: string, callerCwd: string}} context - {@link executionContextFactory} output.
 * @returns {void}
 * @memberof ServerEnvironment
 */
const enterWorkspace = ({ workspaceRoot, callerCwd }) => {
  if (!workspaceRoot || workspaceRoot === callerCwd) return;
  process.chdir(workspaceRoot);
  loadCliEnv();
};

/**
 * The diagnostic for a command that needs workspace files it cannot find.
 * @param {string} path - The missing workspace path, relative to the workspace root.
 * @returns {string}
 * @memberof ServerEnvironment
 */
const missingWorkspacePathMessage = (path) =>
  `${nodePath.resolve(path)} does not exist. Run the command inside the workspace, pass --project-dir <path>, ` +
  `or set the host default: underpost host set ${WORKSPACE_ENV_KEY} <path>`;

/**
 * An environment without what the CLI env file set: the values the shell gave.
 * @method shellEnvFactory
 * @param {Object<string, string>} [env=process.env] - Environment to start from.
 * @returns {Object<string, string>}
 * @memberof ServerEnvironment
 */
const shellEnvFactory = (env = process.env) => ({
  ...Object.fromEntries(Object.entries(env).filter(([key]) => !fileEnv.keys.has(key))),
  ...fileEnv.shell,
});

const readEnvFile = (path) => {
  if (envFileCache.has(path)) return envFileCache.get(path);
  let values = {};
  try {
    if (path && fs.existsSync(path)) values = dotenv.parse(fs.readFileSync(path, 'utf8'));
  } catch (error) {
    logger.warn('Ignoring unreadable env file', { target: path, message: error.message });
  }
  envFileCache.set(path, values);
  return values;
};

const environmentValueFactory = (key) => {
  const processValue = `${process.env[key] ?? ''}`.trim();
  if (processValue) return processValue;

  if (rootEnvPath === undefined) {
    rootEnvPath = `${hostConfigRootPath()}/.env`;
  }

  for (const path of ['./.env', rootEnvPath]) {
    const value = `${readEnvFile(path)[key] ?? ''}`.trim();
    if (value) return value;
  }
  return '';
};

/**
 * Single source of truth for resolving a deployment environment name from CLI options.
 * Explicit `--env` always wins; `--dev` is the development shorthand; otherwise the
 * caller's `fallback` decides. Deliberately does not read `process.env.NODE_ENV`, so a
 * developer shell that exports it cannot silently retarget a deploy — callers whose
 * contract is ambient (the client build) pass it in as `fallback` themselves.
 * @method deployEnvFactory
 * @param {object} [options] - CLI options carrying the environment selection.
 * @param {string} [options.env] - Explicit environment name.
 * @param {boolean} [options.dev] - Development context shorthand.
 * @param {string} [fallback='production'] - Value when no option selects an environment.
 * @returns {string} `development` | `production` | `test` | custom env name.
 * @memberof ServerEnvironment
 */
const deployEnvFactory = (options = {}, fallback = 'production') => {
  const explicit = `${options?.env ?? ''}`.trim();
  if (explicit) return explicit;
  if (options?.dev === true) return 'development';
  return fallback;
};

/**
 * Renders environment values as dotenv file contents.
 * @method renderEnv
 * @param {Object<string, *>} envObj - Environment values keyed by variable name.
 * @returns {string} Dotenv text, one `KEY=value` per line.
 * @memberof ServerEnvironment
 */
const renderEnv = (envObj) =>
  Object.keys(envObj)
    .map((key) => `${key}=${envObj[key]}`)
    .join('\n');

/**
 * Writes environment values as a dotenv file.
 * @method writeEnv
 * @param {string} envPath - Destination file path.
 * @param {Object<string, *>} envObj - Environment values keyed by variable name.
 * @returns {void}
 * @memberof ServerEnvironment
 */
const writeEnv = (envPath, envObj) => fs.writeFileSync(envPath, renderEnv(envObj), 'utf8');

/**
 * Whether this process runs inside an OCI container image, by Kubernetes service injection or
 * Docker's marker file.
 *
 * Lives in this module because it is an environment fact two unrelated concerns read: the
 * container runtime state store ({@link UnderpostState.isInsideContainer}, which re-exports it)
 * and the OCI env overlay {@link ServerConfBuilder.deployEnvContentFactory} resolves.
 * @method isOciRuntime
 * @returns {boolean} True when running inside a container.
 * @memberof ServerEnvironment
 */
const isOciRuntime = () => !!process.env.KUBERNETES_SERVICE_HOST || fs.existsSync('/.dockerenv');

export {
  CLI_ROOT,
  CONFIG_DIR_ENV_KEY,
  USER_CONFIG_SOURCE,
  WORKSPACE_ENV_KEY,
  deployEnvFactory,
  discoverWorkspaceRoot,
  enterWorkspace,
  environmentValueFactory,
  executionContextFactory,
  getNpmRootPath,
  getUnderpostRootPath,
  HOST_VOLUME_ROOT,
  hostConfigRootFactory,
  hostConfigRootPath,
  identityFactory,
  isOciRuntime,
  isWorkspaceRoot,
  loadCliEnv,
  missingWorkspacePathMessage,
  renderEnv,
  resourceRootFactory,
  shellEnvFactory,
  writeEnv,
};
