/**
 * The artifact channel of a release: the npm registry of the three packages, and the OCI registry of the images. Both
 * are explicit inputs; the source channel (`--channel`) and the environment never select them. npm sends an unscoped
 * name to its default registry only, so the package registry is the default registry of a channel install: it holds
 * `underpost` and `@underpostnet/*` and proxies every public package. No credential is written to a file: the npm user
 * configuration of a channel install names the environment variable that holds the token.
 * @module packages/underpost-cli/src/server/release/package-channel.js
 * @namespace PackageChannel
 */

import fs from 'fs-extra';
import nodePath from 'node:path';
import os from 'node:os';
import { runCommandSync } from '@underpostnet/runtime/process';

/** The variable that names the package registry URL. */
const PACKAGE_REGISTRY_ENV = 'UNDERPOST_PACKAGE_REGISTRY';

/** The variable that holds the read token of the package registry; npm reads it, nothing writes it. */
const PACKAGE_TOKEN_ENV = 'UNDERPOST_PACKAGE_REGISTRY_TOKEN';

/** The variable that names the OCI registry of the images; `localhost` (local container storage) otherwise. */
const IMAGE_REGISTRY_ENV = 'UNDERPOST_IMAGE_REGISTRY';

/** The variable that names the visibility of the packages on the package registry: `private` or `public`. */
const PACKAGE_VISIBILITY_ENV = 'UNDERPOST_PACKAGE_VISIBILITY';

/** The visibilities of a package registry. The source channel never sets one. */
const PACKAGE_VISIBILITIES = Object.freeze(['private', 'public']);

const refusal = (message) => Object.assign(new Error(`[package-channel] ${message}`), { expected: true });

/** A loopback host: plain HTTP is allowed there only. */
const LOOPBACK = /^(127\.\d+\.\d+\.\d+|localhost|\[::1\])$/;

/**
 * The artifact channel of an environment.
 * @param {object} [env] - The process environment.
 * @returns {{configured: boolean, registry: string, visibility: string, tokenEnv: string, imageRegistry: string}}
 * @throws {Error} On a registry URL that carries a credential, or that is plain HTTP off loopback, or a registry with
 *   no visibility.
 * @memberof PackageChannel
 */
const packageChannelFactory = (env = process.env) => {
  const value = `${env[PACKAGE_REGISTRY_ENV] ?? ''}`.trim();
  const imageRegistry = `${env[IMAGE_REGISTRY_ENV] ?? ''}`.trim() || 'localhost';
  if (!value) return { configured: false, registry: '', visibility: '', tokenEnv: PACKAGE_TOKEN_ENV, imageRegistry };
  let url;
  try {
    url = new URL(value);
  } catch {
    throw refusal(`${PACKAGE_REGISTRY_ENV} is not a URL`);
  }
  if (url.username || url.password || url.search) throw refusal(`${PACKAGE_REGISTRY_ENV} carries a credential`);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOOPBACK.test(url.hostname)))
    throw refusal(`${PACKAGE_REGISTRY_ENV} is plain HTTP off loopback: use https`);
  const visibility = `${env[PACKAGE_VISIBILITY_ENV] ?? ''}`.trim();
  if (!PACKAGE_VISIBILITIES.includes(visibility))
    throw refusal(`name the package visibility: ${PACKAGE_VISIBILITY_ENV}=${PACKAGE_VISIBILITIES.join('|')}`);
  return {
    configured: true,
    registry: `${url.origin}${url.pathname.replace(/\/?$/, '/')}`,
    visibility,
    tokenEnv: PACKAGE_TOKEN_ENV,
    imageRegistry,
  };
};

/**
 * The environment of an npm command on a channel: a user configuration in a scratch directory names the registry and
 * the token variable, so npm resolves every package through the channel and the token stays in the environment.
 * @param {object} params
 * @param {object} params.channel - {@link packageChannelFactory} output.
 * @param {string} params.scratch - A directory outside every build context.
 * @param {object} [params.env] - The process environment.
 * @returns {object} The environment of the npm child.
 * @throws {Error} When the channel is not configured.
 * @memberof PackageChannel
 */
const npmChannelEnvironment = ({ channel, scratch, env = process.env }) => {
  if (!channel.configured) throw refusal(`no package channel: set ${PACKAGE_REGISTRY_ENV} (ADR 0021)`);
  const { host, pathname } = new URL(channel.registry);
  const userconfig = nodePath.join(scratch, 'channel.npmrc');
  fs.writeFileSync(
    userconfig,
    `registry=${channel.registry}\n//${host}${pathname}:_authToken=\${${channel.tokenEnv}}\n`,
    {
      mode: 0o600,
    },
  );
  return {
    ...env,
    npm_config_userconfig: userconfig,
    npm_config_registry: channel.registry,
    // The scoped packages follow the default registry: no scope routes them elsewhere.
    'npm_config_@underpostnet:registry': channel.registry,
  };
};

/**
 * The problems of a lockfile for a channel: a `resolved` URL with a credential, and a registry host that is not the
 * channel (or the public registry when no channel is given). A `file:` resolution is a vendored tarball.
 * @param {object} lock - A `package-lock.json`.
 * @param {{registry?: string}} [channel]
 * @returns {string[]} One line per problem; empty when the lockfile is clean.
 * @memberof PackageChannel
 */
const lockfileChannelProblems = (lock, { registry = 'https://registry.npmjs.org/' } = {}) => {
  const expected = new URL(registry).host;
  const problems = [];
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    if (!path || !entry.resolved || entry.resolved.startsWith('file:')) continue;
    let url;
    try {
      url = new URL(entry.resolved);
    } catch {
      problems.push(`${path}: resolved is not a URL`);
      continue;
    }
    if (url.username || url.password || /_auth/i.test(url.search))
      problems.push(`${path}: resolved carries a credential`);
    if (url.host !== expected) problems.push(`${path}: resolved from ${url.host}, not ${expected}`);
  }
  return problems;
};

/**
 * Resolves the lockfile of a manifest with no install script, in a scratch directory outside every build context:
 * through the channel when one is given, from the public registry otherwise.
 * @param {object} params
 * @param {object} params.packageJson - The manifest.
 * @param {?object} [params.channel] - {@link packageChannelFactory} output; null for the public registry.
 * @param {object} [params.env] - The process environment.
 * @returns {{lock: object, text: string}} The lockfile and its bytes as npm wrote them.
 * @throws {Error} When the channel is not configured or refuses the token, or the lockfile is not clean for its registry.
 * @memberof PackageChannel
 */
const resolveLockfile = ({ packageJson, channel = null, env = process.env }) => {
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-channel-lock-'));
  try {
    fs.writeFileSync(nodePath.join(scratch, 'package.json'), `${JSON.stringify(packageJson, null, 2)}\n`);
    try {
      runCommandSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], {
        cwd: scratch,
        env: channel ? npmChannelEnvironment({ channel, scratch, env }) : env,
      });
    } catch (error) {
      if (channel && /\bE40[13]\b/.test(`${error.stderr ?? ''}`))
        throw refusal(`${channel.registry} refused the read: set ${channel.tokenEnv} to a read token`);
      throw error;
    }
    const text = fs.readFileSync(nodePath.join(scratch, 'package-lock.json'), 'utf8');
    const lock = JSON.parse(text);
    const problems = lockfileChannelProblems(lock, channel ?? {});
    if (problems.length > 0) throw refusal(`the lockfile of ${packageJson.name} is not clean: ${problems.join('; ')}`);
    return { lock, text };
  } finally {
    fs.removeSync(scratch);
  }
};

export {
  IMAGE_REGISTRY_ENV,
  PACKAGE_REGISTRY_ENV,
  PACKAGE_TOKEN_ENV,
  PACKAGE_VISIBILITIES,
  PACKAGE_VISIBILITY_ENV,
  lockfileChannelProblems,
  npmChannelEnvironment,
  packageChannelFactory,
  resolveLockfile,
};
