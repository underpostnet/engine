/**
 * What every rollout use case resolves first: that the deployment exists in the configuration, and the options the
 * cluster helpers read for one environment.
 * @module packages/underpost-cli/src/server/rollout/scope.js
 * @namespace RolloutScope
 */

import fs from 'fs-extra';
import { loadDeployCatalog } from '@underpostnet/runtime/catalog';
import { clusterTypeFactory, loadConfInstances, readConfInstances, selectConfInstances } from '../runtime/conf.js';
import { shellExec } from '../runtime/process.js';
import Underpost from '../../index.js';

const refusal = (message) => Object.assign(new Error(message), { expected: true });

/**
 * Refuses a deploy id the configuration does not hold.
 * @param {string} deployId
 * @returns {string} The deploy id.
 * @memberof RolloutScope
 */
const assertDeployment = (deployId) => {
  if (!fs.existsSync(`./engine-private/conf/${deployId}/conf.server.json`))
    throw refusal(
      `${deployId} is not a deployment of this configuration: engine-private/conf/${deployId} has no conf.server.json`,
    );
  return deployId;
};

/**
 * The rollout profile and the image build the catalog of a deployment declares.
 * @param {string} deployId
 * @returns {Promise<{profile: object, build: object|null}>} `profile` is empty when the catalog declares none.
 * @memberof RolloutScope
 */
const rolloutDeclaration = async (deployId) => {
  const { rollout = {}, build = null } = (await loadDeployCatalog(deployId)).capabilities ?? {};
  return { profile: rollout, build };
};

/**
 * Whether the image of a build serves the workload itself. Its pod holds no engine: Kubernetes readiness is its running
 * signal, and it starts only from an image a rollout names or builds.
 * @param {object|null} build - The `build` capability of a catalog.
 * @returns {boolean}
 * @memberof RolloutScope
 */
const servesFromImage = (build) => build?.routes === 'image';

/**
 * The pods of a rollout: the first source that names a count. A re-deployment keeps the pods of the colour that
 * serves; a first deployment takes the baseline of the profile. It reads nothing.
 * @param {object} sources
 * @param {number|null} [sources.explicit] - The count the caller names.
 * @param {object|null} [sources.descriptor] - The deployment the rollout runs.
 * @param {object} [sources.profile] - The rollout profile of the catalog.
 * @param {number|null} [sources.serving] - The pods of the colour that serves.
 * @param {boolean} [sources.first] - The rollout is a first deployment.
 * @returns {{replicas: number, source: string}|null} Null when no source names a count.
 * @memberof RolloutScope
 */
const replicasFactory = ({ explicit = null, descriptor = null, profile = {}, serving = null, first = false }) => {
  const found = [
    ['--replicas', explicit],
    ['deployment', descriptor?.rollout?.replicas],
    ['profile', profile.replicas],
    first ? ['profile-baseline', profile.baselineReplicas] : ['serving-colour', serving],
  ].find(([, count]) => Number.isSafeInteger(count) && count > 0);
  return found ? { replicas: found[1], source: found[0] } : null;
};

/**
 * The pods the catalog of a deployment declares for a manifest with no count: `replicas`, else the baseline.
 * @param {string} deployId
 * @returns {Promise<number>}
 * @throws {Error} When the catalog declares no rollout profile.
 * @memberof RolloutScope
 */
const declaredReplicas = async (deployId) => {
  const { profile } = await rolloutDeclaration(deployId);
  const declared = replicasFactory({ profile, first: true });
  if (!declared) throw refusal(`${deployId} takes --replicas <n>: its catalog declares no rollout profile`);
  return declared.replicas;
};

/**
 * The options the cluster helpers read: the scope of an input for one deployment in one environment, with its routing
 * provider.
 * @param {object} scope - The cluster, namespace and route options of an input.
 * @param {string} env
 * @param {string} deployId
 * @returns {object}
 * @memberof RolloutScope
 */
const helperOptionsFactory = (scope, env, deployId) => {
  const options = { ...scope, env, deployId, dev: env === 'development' };
  return { ...options, gatewayApi: Underpost.ingress.provider({ environment: env, options }) === 'gateway-api' };
};

/**
 * The instances an id selects in a deployment: the family of a template id, or the one instance with `instanceOnly`.
 * @param {object} params
 * @param {string} params.deployId
 * @param {string} params.instanceId
 * @param {boolean} [params.instanceOnly]
 * @returns {{declared: object[], selected: object[]}} Every instance the deployment declares, and the selected ones.
 * @throws {Error} When the deployment declares no such instance.
 * @memberof RolloutScope
 */
const selectedInstancesFactory = ({ deployId, instanceId, instanceOnly = false }) => {
  const declared = loadConfInstances(assertDeployment(deployId));
  const selected = instanceOnly
    ? declared.filter((instance) => instance.id === instanceId)
    : selectConfInstances(declared, instanceId);
  if (!selected.length) throw refusal(`${deployId} declares no instance ${instanceId}`);
  return { declared, selected };
};

/**
 * The rollout target of each instance family of a deployment: `<deploy-id>-<family>`. None without instances.
 * @param {string} deployId
 * @returns {string[]}
 * @memberof RolloutScope
 */
const instanceFamilyTargets = (deployId) => readConfInstances(deployId).map(({ id }) => `${deployId}-${id}`);

/**
 * Where the pods of a deployment run, and how this host reaches them: the cluster type of the scope, the workload
 * nodes of its deployment, else of the placement, and the key that replaces their peer key. Image releases, pulls and
 * volumes use it.
 * @param {object} options - A result of {@link helperOptionsFactory}.
 * @param {string} env
 * @param {{defaultType?: string, nodes?: string[]}} [target] - The cluster type when the scope names none, and the nodes
 *   of the deployment descriptor.
 * @returns {{clusterType: string, nodes: string[], kind: boolean, k3s: boolean, sshKeyPath: string}}
 * @memberof RolloutScope
 */
const workloadTargetFactory = (options, env, { defaultType = 'kind', nodes = [] } = {}) => {
  const clusterType = clusterTypeFactory(options, defaultType);
  const kind = clusterType === 'kind';
  const k3s = clusterType === 'k3s';
  return {
    clusterType,
    nodes: Underpost.deploy.resolveDeployNodes({
      node: options.nodeName,
      nodes,
      kind,
      kubeadm: !kind && !k3s,
      k3s,
      env,
    }),
    kind,
    k3s,
    sshKeyPath: options.sshKeyPath || '',
  };
};

/**
 * The label of a plan made with no lock: when it read the target, and that it reserves nothing. An execution reads
 * the target again under its lock and can find another state.
 * @param {Date} [now]
 * @returns {{observedAt: string, snapshotNotReserved: true, note: string}}
 * @memberof RolloutScope
 */
const unreservedSnapshot = (now = new Date()) => ({
  observedAt: now.toISOString(),
  snapshotNotReserved: true,
  note: 'A dry run holds no lock: another operation can change the target before an execution.',
});

/**
 * One field of a cluster object, read with no change; '' when the object is absent.
 * @param {string} object - `<kind> <name>`.
 * @param {string} namespace
 * @param {string} jsonPath
 * @returns {string}
 * @memberof RolloutScope
 */
const liveField = (object, namespace, jsonPath) =>
  `${
    shellExec(`kubectl get ${object} -n ${namespace} --ignore-not-found -o jsonpath='${jsonPath}'`, {
      stdout: true,
      silent: true,
      silentOnError: true,
      disableLog: true,
    }) || ''
  }`.trim();

// Server-side apply keys Service ports by port and protocol; client-side apply merges a TCP/UDP pair on one port.
const KUBECTL_SERVER_SIDE_APPLY = 'kubectl apply --server-side --force-conflicts';

/** The cluster flag of a child command: `--kubeadm` unless the scope names another cluster. */
const clusterFlagOf = (scope) => (scope.k3s ? ' --k3s' : scope.kind ? ' --kind' : ' --kubeadm');

export {
  KUBECTL_SERVER_SIDE_APPLY,
  assertDeployment,
  clusterFlagOf,
  declaredReplicas,
  helperOptionsFactory,
  instanceFamilyTargets,
  liveField,
  refusal,
  replicasFactory,
  rolloutDeclaration,
  selectedInstancesFactory,
  servesFromImage,
  unreservedSnapshot,
  workloadTargetFactory,
};
