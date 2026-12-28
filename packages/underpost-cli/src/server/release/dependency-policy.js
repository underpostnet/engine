/**
 * The dependency policy of a private release: the public endpoints its dependency reads may reach, by category, and
 * the pinned downloads of its build. The product catalog declares both (`capabilities.build.endpoints`, `artifacts`);
 * a plan records the policy with its revision. A dependency read is a read: no endpoint of the policy takes a write,
 * and no build step receives a credential.
 * @module packages/underpost-cli/src/server/release/dependency-policy.js
 * @namespace DependencyPolicy
 */

import crypto from 'node:crypto';
import { DEPENDENCY_CATEGORIES } from '@underpostnet/runtime/catalog';
import { canonicalJson } from '../runtime/canonical-json.js';

/** The build profiles: `connected` reads the policy endpoints through the egress proxy; `offline` reads nothing. */
const BUILD_PROFILES = Object.freeze(['connected', 'offline']);

/** The revision of a policy: the digest of its endpoints and pinned downloads. */
const revisionOf = ({ endpoints, artifacts }) =>
  crypto.createHash('sha256').update(canonicalJson({ endpoints, artifacts })).digest('hex');

const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

/**
 * The dependency policy of a workload from its catalog: its endpoints and its pinned downloads, with a revision.
 * @param {{capabilities?: {build?: {endpoints?: Array<{host: string, category: string}>}}, artifacts?: object}} catalog
 * @returns {{endpoints: Array<{host: string, category: string}>, artifacts: Object<string, object>, revision: string}}
 * @memberof DependencyPolicy
 */
const dependencyPolicyOf = (catalog) => {
  const endpoints = [...(catalog.capabilities?.build?.endpoints ?? [])]
    .map(({ host, category }) => ({ host: `${host}`.toLowerCase(), category }))
    .sort((a, b) => a.host.localeCompare(b.host));
  const artifacts = catalog.artifacts?.files ?? {};
  return { endpoints, artifacts, revision: revisionOf({ endpoints, artifacts }) };
};

/**
 * What makes a dependency policy invalid: no endpoint, an unknown category, a malformed host, a pinned download
 * without its URL, version or SHA-256, or a download from a host outside the policy.
 * @param {object} policy
 * @returns {string[]}
 * @memberof DependencyPolicy
 */
const dependencyPolicyProblems = (policy) => {
  const problems = [];
  if (!policy?.endpoints?.length) problems.push('the dependency policy names no endpoint');
  for (const { host, category } of policy?.endpoints ?? []) {
    if (!HOST.test(host)) problems.push(`${host} is no host name`);
    if (!DEPENDENCY_CATEGORIES.includes(category)) problems.push(`${host}: category ${category} is unknown`);
  }
  for (const [id, { url, version, sha256 } = {}] of Object.entries(policy?.artifacts ?? {})) {
    if (!version || !/^[0-9a-f]{64}$/.test(`${sha256}`)) problems.push(`artifact ${id} has no version and sha256`);
    let host = '';
    try {
      host = new URL(url).hostname;
    } catch {
      problems.push(`artifact ${id} has no URL`);
      continue;
    }
    if (!endpointAllowed(policy, host)) problems.push(`artifact ${id} downloads from ${host}, outside the policy`);
  }
  if (policy && policy.revision !== revisionOf(policy))
    problems.push('the dependency policy does not match its revision');
  return problems;
};

/**
 * Whether the policy lets a read reach a host.
 * @param {{endpoints: Array<{host: string}>}} policy
 * @param {string} host
 * @returns {boolean}
 * @memberof DependencyPolicy
 */
const endpointAllowed = (policy, host) =>
  (policy?.endpoints ?? []).some((endpoint) => endpoint.host === `${host}`.toLowerCase().replace(/\.$/, ''));

/**
 * Whether the policy lets a build install npm packages: it names an npm registry.
 * @param {{endpoints: Array<{category: string}>}} policy
 * @returns {boolean}
 * @memberof DependencyPolicy
 */
const npmAllowed = (policy) => (policy?.endpoints ?? []).some(({ category }) => category === 'npm-registry');

/**
 * The pinned Node distribution of a platform: `node-linux-<x64|arm64>` of the policy artifacts. A policy that pins none
 * for any platform builds no Node workload.
 * @param {object} policy
 * @param {string} [arch] - `x64` or `arm64`; this host by default.
 * @returns {{version: string, sha256: string, url: string}|null}
 * @memberof DependencyPolicy
 */
const nodeDistributionOf = (policy, arch = process.arch) => {
  const artifacts = policy?.artifacts ?? {};
  if (!Object.keys(artifacts).some((id) => id.startsWith('node-linux-'))) return null;
  const pin = artifacts[`node-linux-${arch}`];
  if (!pin) throw new Error(`The dependency policy pins no Node distribution for linux-${arch}`);
  return pin;
};

/**
 * What makes an npm lockfile unusable for `npm ci`: no lockfile v2/v3, a root entry whose dependencies differ from
 * the manifest, a package without integrity, or a package resolved from a host outside the policy. A policy with no
 * npm registry installs no package ({@link npmAllowed}), so it does not limit the hosts of a lockfile.
 * @param {{manifest: object, lock: object, policy: object}} params
 * @returns {{problems: string[], packages: number, registries: string[]}}
 * @memberof DependencyPolicy
 */
const lockfileProblems = ({ manifest, lock, policy }) => {
  const problems = [];
  if (!lock || ![2, 3].includes(lock.lockfileVersion))
    return { problems: ['the lockfile is not lockfileVersion 2 or 3'], packages: 0, registries: [] };
  const root = lock.packages?.[''] ?? {};
  for (const field of ['dependencies', 'optionalDependencies', 'devDependencies', 'peerDependencies']) {
    const want = Object.entries(manifest?.[field] ?? {}).sort(([a], [b]) => a.localeCompare(b));
    const have = Object.entries(root[field] ?? {}).sort(([a], [b]) => a.localeCompare(b));
    if (JSON.stringify(want) !== JSON.stringify(have)) problems.push(`the lockfile ${field} differ from the manifest`);
  }
  const registries = new Set();
  let packages = 0;
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    if (!path || entry.link || !entry.resolved) continue;
    packages += 1;
    if (entry.resolved.startsWith('file:')) continue;
    let host = '';
    try {
      host = new URL(entry.resolved).hostname;
    } catch {
      problems.push(`${path} resolves from no URL`);
      continue;
    }
    registries.add(host);
    if (!entry.integrity) problems.push(`${path} has no integrity`);
  }
  for (const host of npmAllowed(policy) ? registries : [])
    if (!endpointAllowed(policy, host)) problems.push(`packages resolve from ${host}, outside the policy`);
  return { problems: [...new Set(problems)], packages, registries: [...registries].sort() };
};

export {
  BUILD_PROFILES,
  dependencyPolicyOf,
  dependencyPolicyProblems,
  endpointAllowed,
  lockfileProblems,
  nodeDistributionOf,
  npmAllowed,
};
