/**
 * The proof that a Kind reset removes exactly one named cluster: the host has the cluster, the current context is its
 * `kind-<name>` context, and that context reaches the API server Kind gives for it. No proof, no reset.
 * @module packages/underpost-cli/src/server/cluster/kind-target.js
 * @namespace KindTarget
 */

import { shellArgumentFactory } from '@underpostnet/runtime/process';
import { DOCKER_PRIVILEGE } from '../ops/host-tooling.js';
import { shellExec } from '../runtime/process.js';

/** The Kind cluster a command acts on when it names none: the one `cluster` creates. */
const KIND_DEFAULT_CLUSTER = 'kind';

const KIND_CLUSTER_NAME = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

/**
 * The Kind cluster a context names: `kind-<name>` gives `<name>`.
 * @param {string} context
 * @returns {string} '' for a context of another distribution.
 * @memberof KindTarget
 */
const kindClusterOf = (context = '') => (`${context}`.startsWith('kind-') ? `${context}`.slice('kind-'.length) : '');

/**
 * The nodes of a Kind cluster: names of Docker containers.
 * @param {string} [clusterName]
 * @returns {string[]}
 * @memberof KindTarget
 */
const kindNodesOf = (clusterName = KIND_DEFAULT_CLUSTER) =>
  shellExec(`kind get nodes --name ${shellArgumentFactory(clusterName)}`, {
    stdout: true,
    silent: true,
    silentOnError: true,
    privileged: DOCKER_PRIVILEGE,
  })
    .split('\n')
    .map((node) => node.trim())
    .filter(Boolean);

/**
 * Why a Kind reset of one cluster is refused; '' when the reset removes that cluster and no other.
 * @param {object} observed
 * @param {string} observed.clusterName - The cluster the operator names.
 * @param {string[]} observed.clusters - The Kind clusters of the host.
 * @param {string} observed.context - The current context.
 * @param {string} observed.server - The API server of the current context.
 * @param {string} observed.kindServer - The API server Kind gives for the named cluster.
 * @returns {string}
 * @memberof KindTarget
 */
const kindResetRefusal = ({ clusterName = '', clusters = [], context = '', server = '', kindServer = '' }) => {
  if (!KIND_CLUSTER_NAME.test(clusterName)) return `"${clusterName}" is not a Kind cluster name`;
  if (!clusters.includes(clusterName))
    return `This host has no Kind cluster ${clusterName}: it has ${clusters.join(', ') || 'none'}`;
  if (context !== `kind-${clusterName}`)
    return `The current context is ${context || 'none'}, not kind-${clusterName}: nothing proves the target`;
  if (!server || server !== kindServer)
    return (
      `The context kind-${clusterName} reaches ${server || 'no API server'}, and Kind gives ` +
      `${kindServer || 'none'} for ${clusterName}: nothing proves the target`
    );
  return '';
};

export { KIND_CLUSTER_NAME, KIND_DEFAULT_CLUSTER, kindClusterOf, kindNodesOf, kindResetRefusal };
