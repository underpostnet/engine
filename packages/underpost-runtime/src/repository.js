/**
 * Repository naming: each GitHub repository of the platform has one role, and the name of an engine-family repository
 * follows from its role and a workload id. This module composes and parses those names; `engine_source_repo` in
 * `deploy/lib/host.sh` is its shell twin for a node that has no CLI yet. A name outside the engine family gives its
 * product and channel only: the repository catalog declares its role.
 * @module @underpostnet/runtime/repository
 */
'use strict';

import { refName } from './git.js';
import { assertSourceChannel } from './release.js';

/** The repository roles, with what each repository holds. Role, source channel, environment and visibility are independent. */
export const REPOSITORY_ROLES = Object.freeze({
  'canonical-monorepo': 'The engine: the canonical development source of the platform packages and the products.',
  'product-projection': 'A deterministic export of engine workspaces at one engine revision, with export.json.',
  'organization-mirror':
    'A one-way copy of a source repository under the organization. It publishes the scope of the organization only.',
  'private-source-channel': 'The private counterpart of a source repository: production deploys from it.',
  'workload-source': 'The public engine source of one PWA workload, assembled from the engine.',
  'workload-config': 'Private deploy configuration: the shared engine-private, or the configuration of one workload.',
  'package-projection': 'A GitHub Packages repository built from a workload source.',
  'deployment-product': 'A product repository with its own history: a service, its content or its deployment state.',
  'control-plane-source':
    'The private projection of the engine at one approved commit: the source a control host runs.',
});

/** The name of the private control-plane source. */
export const CONTROL_PLANE_SOURCE_NAME = 'engine-control-private';

/** The default branch a private publication writes, per role it publishes to. No other role takes a publication. */
export const PUBLICATION_BRANCHES = Object.freeze({
  'private-source-channel': 'main',
  'workload-config': 'main',
  'control-plane-source': 'main',
});

/**
 * The branch a private publication writes to, and a release reads from, a repository of a role: the branch channel the
 * operator names, else the default branch of the role.
 * @param {string} role
 * @param {string} [branch] - A branch channel, e.g. `--branch release-x`.
 * @returns {string}
 * @throws {Error} When the role takes no publication, or the branch name is invalid.
 */
export function publicationBranch(role, branch = '') {
  const catalogued = PUBLICATION_BRANCHES[role];
  if (!catalogued) throw new Error(`A ${role} repository takes no private publication`);
  return branch ? refName(branch) : catalogued;
}

/** The name of each engine-family role; `<id>` is a workload id. */
export const WORKLOAD_REPOSITORY_NAMES = Object.freeze({
  'workload-source': 'engine-<id>',
  'private-source-channel': 'engine-<id>-private',
  'workload-config': 'engine-<id>-config-private',
  'package-projection': 'engine-ghpkg-<id>',
});

/** The engine-family forms, in match order: a workload id never ends with a suffix of a later form. */
const ENGINE_FORMS = Object.freeze([
  { role: 'package-projection', pattern: /^engine-ghpkg-(.+)$/ },
  { role: 'workload-config', pattern: /^engine-(.+)-config-private$/ },
  { role: 'private-source-channel', pattern: /^engine-(.+)-private$/ },
  { role: 'workload-source', pattern: /^engine-(.+)$/ },
]);

/** Workload ids that would make the name of one role read as the name of another. */
const RESERVED_IDS = Object.freeze(['engine', 'private', 'config', 'ghpkg', 'control']);
const RESERVED_ID_PREFIXES = Object.freeze(['ghpkg-']);
const RESERVED_ID_SUFFIXES = Object.freeze(['-private', '-config']);

const ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * A workload id that names one repository per role, or an error.
 * @param {string} id - The id of a deploy id `dd-<id>`.
 * @returns {string}
 * @throws {Error} When the id is malformed or reserved.
 */
export function assertWorkloadId(id) {
  const value = `${id ?? ''}`;
  if (
    !ID_PATTERN.test(value) ||
    RESERVED_IDS.includes(value) ||
    RESERVED_ID_PREFIXES.some((prefix) => value.startsWith(prefix)) ||
    RESERVED_ID_SUFFIXES.some((suffix) => value.endsWith(suffix))
  )
    throw new Error(`Invalid workload id "${id}": it must name one repository per role`);
  return value;
}

const isWorkloadId = (id) => {
  try {
    assertWorkloadId(id);
    return true;
  } catch {
    return false;
  }
};

/** The repository name of a reference: an `owner/name` slug, a clone URL or a name; without `.git`. */
const nameOf = (reference) =>
  `${reference ?? ''}`
    .trim()
    .replace(/\/+$/, '')
    .split(/[/:]/)
    .pop()
    .replace(/\.git$/, '');

const assertProductName = (name) => {
  const product = `${name ?? ''}`;
  if (
    !ID_PATTERN.test(product) ||
    product.endsWith('-private') ||
    product === 'engine' ||
    product.startsWith('engine-')
  )
    throw new Error(`Invalid product name "${name}": give the public name of a product repository`);
  return product;
};

/**
 * The name of a repository of a role.
 * @param {object} params
 * @param {string} params.role - A key of {@link REPOSITORY_ROLES}.
 * @param {string} [params.id] - The workload id of an engine-family repository; empty for the engine itself.
 * @param {string} [params.name] - The public name of a product repository, for `private-source-channel`.
 * @returns {string} The repository name, without owner.
 * @throws {Error} When the role, id or name is invalid, or the role has no name pattern.
 */
export function repositoryName({ role, id = '', name = '' }) {
  if (!Object.hasOwn(REPOSITORY_ROLES, role)) throw new Error(`Unknown repository role "${role}"`);
  if (role === 'canonical-monorepo') return 'engine';
  if (role === 'control-plane-source') return CONTROL_PLANE_SOURCE_NAME;
  if (role === 'private-source-channel' && name) return `${assertProductName(name)}-private`;
  if (!Object.hasOwn(WORKLOAD_REPOSITORY_NAMES, role))
    throw new Error(`The ${role} role has no name pattern: the repository catalog names it`);
  if (!id) {
    if (role === 'workload-config') return 'engine-private';
    throw new Error(`The engine has no ${role} repository`);
  }
  return WORKLOAD_REPOSITORY_NAMES[role].replace('<id>', assertWorkloadId(id));
}

/**
 * The role and workload id of an engine-family name, or the product and channel of any other name. An engine-family
 * name matches the first form whose id is a valid workload id: `engine-test-private` is the private source of `test`.
 * @param {string} reference - An `owner/name` slug, a clone URL or a name.
 * @returns {{name: string, role?: string, id?: string, product?: string, channel?: string}}
 * @throws {Error} When the reference names no repository, or an engine-family name matches no form.
 */
export function parseRepositoryName(reference) {
  const name = nameOf(reference);
  if (!ID_PATTERN.test(name)) throw new Error(`"${reference}" names no repository`);
  if (name === 'engine') return { name, role: 'canonical-monorepo', id: '' };
  if (name === 'engine-private') return { name, role: 'workload-config', id: '' };
  if (name === CONTROL_PLANE_SOURCE_NAME) return { name, role: 'control-plane-source', id: '' };
  if (name.startsWith('engine-')) {
    for (const { role, pattern } of ENGINE_FORMS) {
      const id = name.match(pattern)?.[1];
      if (id && isWorkloadId(id)) return { name, role, id };
    }
    throw new Error(`"${reference}" matches no engine repository role`);
  }
  return name.endsWith('-private')
    ? { name, role: 'private-source-channel', product: name.slice(0, -'-private'.length), channel: 'private' }
    : { name, product: name, channel: 'public' };
}

/**
 * The workload id of a deploy id or repository reference: `dd-shop`, `engine-shop`, `engine-shop-private` and
 * `engine-shop-config-private` all name `shop`. The engine and `engine-private` name none. A bare word is an id.
 * @param {string} [reference]
 * @returns {string}
 */
export function confIdFactory(reference = '') {
  const name = nameOf(reference);
  if (!name) return '';
  if (name.startsWith('dd-')) return name.slice(3);
  if (name === 'engine' || name.startsWith('engine-')) return parseRepositoryName(name).id;
  return name.replace(/-private$/, '');
}

/**
 * The engine source repository of a reference on a source channel. The JS twin of `engine_source_repo`.
 * @param {string} [reference] - A deploy id or repository reference.
 * @param {string} [channel]
 * @returns {string} The repository name, without owner; `engine` for the engine itself.
 * @throws {Error} When the channel is unknown.
 */
export function engineSourceRepoFactory(reference = '', channel = 'public') {
  const role = assertSourceChannel(channel) === 'private' ? 'private-source-channel' : 'workload-source';
  const id = confIdFactory(reference);
  return id ? repositoryName({ role, id }) : 'engine';
}

/**
 * The private configuration repository of a reference: `engine-<id>-config-private`, or the shared `engine-private`.
 * @param {string} [reference] - A deploy id or repository reference.
 * @returns {string} The repository name, without owner.
 */
export function configRepoFactory(reference = '') {
  return repositoryName({ role: 'workload-config', id: confIdFactory(reference) });
}

/**
 * The repository a channel fetches a product repository from: itself, or its private counterpart. An engine-family
 * repository is refused: resolve it with {@link engineSourceRepoFactory}.
 * @param {string} repository - The public `owner/name` of a product repository.
 * @param {string} [channel]
 * @returns {string}
 * @throws {Error} When the channel is unknown, or the repository is no public product repository.
 */
export function channelRepository(repository, channel = 'public') {
  assertSourceChannel(channel);
  const slug = String(repository ?? '').trim();
  if (!/^[^/\s]+\/[^/\s]+$/.test(slug)) throw new Error(`Invalid repository "${repository}": give owner/name`);
  const parsed = parseRepositoryName(slug);
  if (parsed.channel === 'private')
    throw new Error(`"${repository}" is a private counterpart; give the public repository`);
  if (parsed.role)
    throw new Error(`"${repository}" is a ${parsed.role} repository: resolve an engine source with its source factory`);
  const owner = slug.split('/')[0];
  return channel === 'private'
    ? `${owner}/${repositoryName({ role: 'private-source-channel', name: parsed.product })}`
    : slug;
}
