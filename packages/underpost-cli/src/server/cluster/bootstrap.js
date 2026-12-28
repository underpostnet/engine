/**
 * The bootstrap of a cluster on this host: the target and its prerequisites, the cluster runtime, the datastores, the
 * ingress stack, then the deployments and a last read of each one. The planner is pure; the coordinator runs the plan
 * under one operation record, so a stopped bootstrap resumes from its last stage. A bootstrap removes nothing. A reset
 * of the cluster runtime is a stage only when the operator asks for it and gives the token of the cluster it removes.
 * No stage drops, imports or restores a database.
 * @module packages/underpost-cli/src/server/cluster/bootstrap.js
 * @namespace ClusterBootstrap
 */

import crypto from 'node:crypto';
import nodePath from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { loadDeployCatalog } from '@underpostnet/runtime/catalog';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { colourServiceName } from '@underpostnet/runtime/service-dns';
import { activeExecutionTarget } from '../build/execution.js';
import { canonicalJson } from '../runtime/canonical-json.js';
import { checkoutSnapshot } from '../release/lifecycle.js';
import { kindClusterOf } from './kind-target.js';
import { liveClusterOf, shellExec } from '../runtime/process.js';
import { clusterInstancesFactory, deployHostsFactory } from '../runtime/conf.js';
import { UNDERPOST_GATEWAY } from '../network/underpost-gateway.js';
import { inspectGateway } from '../network/gateway-status.js';
import { clusterDatastoresFactory, clusterIpfsFactory, instanceImageFactory } from '../build/catalog.js';
import { observeDeployState } from '../rollout/deploy-state.js';
import { operationRecords, planDigest, withRolloutOperation } from '../rollout/operation.js';
import { syncDeployment } from '../rollout/deploy-sync.js';
import { deployInstances } from '../rollout/instance-rollout.js';
import { instanceInputFactory, scopeOptions, syncInputFactory } from '../rollout/runner-input.js';
import { declaredReplicas, helperOptionsFactory } from '../rollout/scope.js';
import Underpost from '../../index.js';

const logger = loggerFactory(import.meta);

const refusal = (message) => Object.assign(new Error(message), { expected: true });

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

/** The pause between two infrastructure stages, so the control plane settles. */
const SETTLE_MS = 5000;

/** The record target of every bootstrap of this host. */
const BOOTSTRAP_TARGET = 'cluster';

/** The stages that remove or make the identity of the cluster. */
const IDENTITY_STAGES = Object.freeze(['reset', 'control-plane']);

/** The commands the control plane of each distribution starts from. */
const PREREQUISITES = Object.freeze({
  kubeadm: ['kubectl', 'kubeadm', 'kubelet'],
  kind: ['kubectl', 'kind', 'docker'],
  k3s: ['curl'],
});

/**
 * What the reset of the cluster runtime removes and keeps, for each distribution. A reset runs no data operation.
 * @constant {Readonly<Object<string, {removes: string[], keeps: string[]}>>}
 * @memberof ClusterBootstrap
 */
const RESET_SCOPE = Object.freeze({
  kubeadm: {
    removes: [
      'the control plane and etcd of this host: every Kubernetes object',
      'the kubelet, CNI and kubeadm state of this host',
      'the kubeconfig directory of the account that runs the reset',
      'the unused images, containers and volumes of the container runtimes',
    ],
    keeps: ['the data of each hostPath PersistentVolume'],
  },
  kind: {
    removes: ['the one Kind cluster the context kind-<name> names, with the data its node containers hold'],
    keeps: [
      'every other Kind cluster of this host',
      'each kubeconfig file',
      'the container images and caches',
      'the host paths the node containers mount',
    ],
  },
  k3s: {
    removes: [
      'the K3s server of this host, its datastore and every Kubernetes object',
      'the local volumes K3s stores in its state directory',
      'the kubeconfig directory of the account that runs the reset',
      'the unused images, containers and volumes of the container runtimes',
    ],
    keeps: [],
  },
});

/**
 * The stages of a bootstrap, in order. A stage holds shell commands, or names an in-process step of the coordinator.
 * `mutates: false` marks a stage that only reads. `skip` gives the reason of a stage the target does not need. A
 * `destructive` stage removes a cluster: only a reset plans one, and no stage removes or replaces a database.
 * @param {object} params
 * @param {string} params.cli - The command of this checkout's CLI.
 * @param {string} params.env
 * @param {'kind'|'kubeadm'|'k3s'} params.clusterType
 * @param {string[]} params.deployList
 * @param {Object<string, {ids: string[]}>} params.instancesByDeployId
 * @param {{replicas: number}|null} params.ipfs
 * @param {string[]} params.datastores - The extra datastores the catalogs declare.
 * @param {boolean} params.gatewayApi - The routing provider is the Gateway API.
 * @param {string} params.platformNamespace
 * @param {string} [params.gatewayClass]
 * @param {string} [params.deployFlags] - The cluster, route and namespace flags of each deploy command.
 * @param {boolean} [params.reset] - Plans the reset of the cluster runtime.
 * @param {string} [params.kindCluster] - The one Kind cluster a Kind reset deletes.
 * @returns {Array<{id: string, about: string, commands: string[], step?: string, deployId?: string, mutates: boolean,
 *   skip?: string, destructive: boolean}>}
 * @memberof ClusterBootstrap
 */
const clusterBootstrapPlanFactory = ({
  cli,
  env,
  clusterType,
  deployList,
  instancesByDeployId,
  ipfs = null,
  datastores = [],
  gatewayApi,
  platformNamespace,
  gatewayClass = '',
  deployFlags = '',
  reset = false,
  kindCluster = '',
}) => {
  const dev = env === 'development' ? ' --dev' : '';
  const cluster = `${cli} cluster${dev} --${clusterType}`;
  const stages = [];
  const add = (id, about, commands, extra = {}) =>
    stages.push({ id, about, commands, mutates: true, destructive: false, ...extra });
  const instancesOf = (deployId) => instancesByDeployId[deployId]?.ids ?? [];
  add('target', 'reads the cluster this host reaches', [], { step: 'target', mutates: false });
  add('prerequisites', `checks the commands a ${clusterType} control plane starts from`, [], {
    step: 'prerequisites',
    mutates: false,
  });
  if (reset)
    add(
      'reset',
      clusterType === 'kind' ? `deletes the Kind cluster ${kindCluster}` : 'removes the cluster runtime of this host',
      [
        `${cli} cluster${dev} --reset --${clusterType}${clusterType === 'kind' ? ` --kind-cluster ${kindCluster}` : ''}`,
      ],
      { step: 'reset', destructive: true },
    );
  add('control-plane', 'starts the control plane', [cluster], { step: 'control-plane' });
  add('mongodb', 'starts MongoDB', [`${cluster} --pull-image --mongodb`]);
  if (ipfs) add('ipfs', 'starts IPFS', [`${cluster} --pull-image --ipfs --replicas ${ipfs.replicas}`]);
  for (const datastore of datastores) add(datastore, `starts ${datastore}`, [`${cluster} --pull-image --${datastore}`]);
  add('valkey', 'starts Valkey', [`${cluster} --pull-image --valkey`]);
  // One ingress stack only: Contour's hostPort 80/443 would take the traffic of the Gateway data plane.
  add(
    'ingress',
    gatewayApi ? 'starts the Gateway API data plane' : 'starts Contour',
    gatewayApi
      ? [
          `${cluster} --gateway-api${gatewayClass ? ` --gateway-class ${gatewayClass}` : ''}`,
          `kubectl rollout status deployment/${UNDERPOST_GATEWAY.name} -n ${platformNamespace} --timeout=5m`,
        ]
      : [`${cluster} --contour`],
  );
  if (env === 'production') add('cert-manager', 'starts cert-manager', [`${cluster} --cert-manager`]);
  // Each first deployment is its own operation: the sync use case takes the rollout lock of its target, makes its
  // descriptor, proves its fallback routes, then deploys, routes and reconciles its TLS.
  for (const deployId of deployList) {
    add(
      `first-deployment:${deployId}`,
      `makes the first deployment of ${deployId} under its rollout lock: its status pages, its workload, then its TLS`,
      [],
      // The scope is a part of the plan: a resume with another scope is another plan.
      { step: 'first-deployment', deployId, scope: deployFlags },
    );
    if (instancesOf(deployId).length)
      add(
        `instances:${deployId}`,
        `deploys the ${instancesOf(deployId).length} instances of ${deployId} after it`,
        [],
        env === 'production'
          ? { deployId, skip: 'a production instance deploys from the deployment of its release' }
          : { step: 'instances', deployId },
      );
  }
  if (gatewayApi) add('gateway-report', 'reports the data plane', [], { step: 'report', mutates: false });
  add('verify', 'reads the state of every deployment', [], { step: 'verify', mutates: false });
  return stages;
};

/**
 * The commands of {@link PREREQUISITES} that a host does not have.
 * @param {'kind'|'kubeadm'|'k3s'} clusterType
 * @param {(command: string) => boolean} has
 * @returns {string[]}
 * @memberof ClusterBootstrap
 */
const missingPrerequisites = (clusterType, has) => PREREQUISITES[clusterType].filter((command) => !has(command));

/**
 * The identity of the cluster a bootstrap changes: the host, the environment, the distribution, the context, the API
 * server, the UID of `kube-system` and the namespaces of the resources. A host with no cluster has no fingerprint.
 * @param {object} params
 * @param {string} params.env
 * @param {'kind'|'kubeadm'|'k3s'} params.clusterType
 * @param {{platform: string, workloads: string}} params.namespaces
 * @param {{context: string, server: string, fingerprint: string}} params.live - A result of `liveClusterOf`.
 * @param {string} [params.host]
 * @returns {Readonly<object>}
 * @memberof ClusterBootstrap
 */
const clusterIdentityFactory = ({ env, clusterType, namespaces, live, host = os.hostname() }) =>
  Object.freeze({
    host,
    env,
    clusterType,
    context: live.context || '',
    server: live.server || '',
    fingerprint: live.fingerprint || '',
    namespaces: Object.freeze({ ...namespaces }),
  });

/**
 * The confirmation token of a reset: the digest of the cluster identity and of the plan. Another cluster, another
 * environment or another plan gives another token.
 * @param {{identity: object, digest: string}} params
 * @returns {string}
 * @memberof ClusterBootstrap
 */
const resetTokenFactory = ({ identity, digest }) => `reset-${sha256(canonicalJson({ identity, digest })).slice(0, 16)}`;

/**
 * Checks the reset of a bootstrap. A reset takes the token of the cluster and plan it removes; a production reset
 * takes `allowProduction` too.
 * @param {object} params
 * @param {boolean} [params.reset]
 * @param {string} [params.confirmReset]
 * @param {boolean} [params.allowProduction]
 * @param {boolean} [params.dryRun]
 * @param {object} params.identity - A result of {@link clusterIdentityFactory}.
 * @param {string} params.digest - The digest of the plan.
 * @throws {Error} A refusal that names what the operator must give.
 * @memberof ClusterBootstrap
 */
const assertResetConfirmed = ({
  reset = false,
  confirmReset = '',
  allowProduction = false,
  dryRun = false,
  identity,
  digest,
}) => {
  if (confirmReset && !reset) throw refusal('--confirm-reset takes --reset');
  if (allowProduction && !reset) throw refusal('--allow-production-reset takes --reset');
  if (!reset || dryRun) return;
  if (identity.env === 'production' && !allowProduction)
    throw refusal(
      `A reset of the production cluster of ${identity.host} is refused. Give --allow-production-reset with the ` +
        'confirmation token only when the removal is intended.',
    );
  if (confirmReset !== resetTokenFactory({ identity, digest }))
    throw refusal(
      `--reset removes the cluster runtime of ${identity.host} (${identity.context || 'no context'}, cluster ` +
        `${identity.fingerprint || 'none'}). Run the same command with --dry-run: it prints what the reset removes ` +
        'and the token --confirm-reset takes.',
    );
};

/**
 * The sources a bootstrap runs from: the engine checkout, the private configuration and the catalog of each
 * deployment. A resume runs from the same snapshot.
 * @param {{root?: string, catalogs: Object<string, object>}} params
 * @returns {{engine: object, configuration: object, catalogs: string}}
 * @memberof ClusterBootstrap
 */
const sourceSnapshot = ({ root = '.', catalogs }) => ({
  engine: checkoutSnapshot(root),
  configuration: checkoutSnapshot(nodePath.join(root, 'engine-private')),
  catalogs: sha256(
    canonicalJson(
      Object.fromEntries(Object.entries(catalogs).map(([id, catalog]) => [id, catalog.capabilities ?? {}])),
    ),
  ),
});

/**
 * Why an earlier bootstrap does not resume on the cluster this host reaches now; '' when it does. The context and the
 * API server stay the same. The fingerprint is the one the last finished stage recorded, unless a stage that removes
 * or makes the cluster stopped: that stage runs again.
 * @param {object} earlier - The operation record.
 * @param {{context: string, server: string, fingerprint: string}} live
 * @returns {string}
 * @memberof ClusterBootstrap
 */
const resumeIdentityProblem = (earlier, live) => {
  const events = earlier.stages ?? [];
  const recorded = events.filter(({ event, output }) => event === 'done' && output?.cluster).at(-1)?.output.cluster;
  if (!recorded) return '';
  const stopped = IDENTITY_STAGES.some(
    (name) =>
      events.some((entry) => entry.name === name && entry.event === 'begin') &&
      !events.some((entry) => entry.name === name && entry.event === 'done'),
  );
  for (const key of stopped ? [] : ['context', 'server', 'fingerprint'])
    if ((recorded[key] || '') !== (live[key] || ''))
      return `its cluster ${key} was ${recorded[key] || 'none'}, and this host reaches ${live[key] || 'none'}`;
  return '';
};

/**
 * Runs a bootstrap of this host. `dryRun` returns the plan and changes nothing. `resume` names the operation of an
 * earlier run of the same plan, source and cluster: its finished stages do not run again.
 * @param {object} params
 * @param {string} params.cli - The command of this checkout's CLI.
 * @param {string} params.env
 * @param {'kind'|'kubeadm'|'k3s'} params.clusterType
 * @param {string[]} params.deployList
 * @param {string} [params.instanceIds] - Comma-separated instance ids.
 * @param {object} params.options - The scope: namespaces and routes.
 * @param {boolean} [params.reset]
 * @param {string} [params.confirmReset] - The token of {@link resetTokenFactory}.
 * @param {boolean} [params.allowProduction] - The second approval of a production reset.
 * @param {string} [params.resume] - An operation id.
 * @param {boolean} [params.dryRun]
 * @returns {Promise<{plan: object[], planDigest: string, target: object, reset: object|null, dryRun: boolean,
 *   operationId?: string, skipped: string[]}>}
 * @memberof ClusterBootstrap
 */
const bootstrapCluster = async ({
  cli,
  env,
  clusterType,
  deployList,
  instanceIds = '',
  options,
  reset = false,
  confirmReset = '',
  allowProduction = false,
  resume = '',
  dryRun = false,
}) => {
  if (confirmReset && !reset) throw refusal('--confirm-reset takes --reset');
  if (allowProduction && !reset) throw refusal('--allow-production-reset takes --reset');
  const catalogs = Object.fromEntries(
    await Promise.all(deployList.map(async (deployId) => [deployId, await loadDeployCatalog(deployId)])),
  );
  const gatewayApi = Underpost.ingress.provider({ environment: env, options }) === 'gateway-api';
  const { byDeployId: instancesByDeployId, unmatched } = clusterInstancesFactory(deployList, instanceIds);
  if (unmatched.length > 0)
    logger.warn('No deploy declares these instances; they are not deployed', { instances: unmatched, deployList });
  const namespaces = {
    platform: Underpost.namespace.of('platform', { options }),
    workloads: Underpost.namespace.of('workloads', { options }),
  };
  const ipfs = clusterIpfsFactory(Object.values(catalogs));
  const datastores = clusterDatastoresFactory(Object.values(catalogs));
  const readCluster = () => liveClusterOf(activeExecutionTarget() ?? {});
  const live = readCluster();
  // A Kind reset deletes the one cluster its context names: with no such context, nothing proves the target.
  const kindCluster = clusterType === 'kind' ? kindClusterOf(live.context) : '';
  if (reset && clusterType === 'kind' && !kindCluster)
    throw refusal(
      `A Kind reset deletes the one cluster its context names, and the context is ${live.context || 'none'}: ` +
        'select the context kind-<name> of the cluster to delete',
    );
  const plan = clusterBootstrapPlanFactory({
    cli,
    env,
    clusterType,
    deployList,
    instancesByDeployId,
    ipfs,
    datastores,
    gatewayApi,
    platformNamespace: namespaces.platform,
    gatewayClass: options.gatewayClass,
    deployFlags: `--${clusterType}${Underpost.deploy.gatewayApiFlagsFactory(options)}${Underpost.namespace.flags(options)}`,
    reset,
    kindCluster,
  });
  const digest = planDigest(plan);
  const identity = clusterIdentityFactory({ env, clusterType, namespaces, live });
  const resetReport = reset
    ? {
        ...RESET_SCOPE[clusterType],
        datastores: ['mongodb', ...(ipfs ? ['ipfs'] : []), ...datastores, 'valkey'],
        data:
          'The reset runs no data operation. Each datastore starts on the volumes the reset keeps. To replace a ' +
          `database with its backup, run "db <deploy-id> --import" as a separate operation: ${deployList.join(', ')}.`,
        confirmReset: resetTokenFactory({ identity, digest }),
        production: env === 'production' ? 'refused without --allow-production-reset' : '',
      }
    : null;
  if (dryRun) return { plan, planDigest: digest, target: identity, reset: resetReport, dryRun: true, skipped: [] };

  const snapshot = sourceSnapshot({ catalogs });
  let finished = new Set();
  if (resume) {
    const earlier = operationRecords(BOOTSTRAP_TARGET, env).find(({ operationId }) => operationId === resume);
    if (!earlier) throw refusal(`No bootstrap operation ${resume} for ${env}`);
    if (earlier.state === 'succeeded') throw refusal(`Operation ${resume} is complete: there is nothing to resume`);
    if (earlier.plan?.digest !== digest)
      throw refusal(`Operation ${resume} ran another plan: run the same flags, or start with no --resume`);
    if (canonicalJson(earlier.plan.snapshot ?? null) !== canonicalJson(snapshot))
      throw refusal(
        `The source, the configuration or a catalog changed after operation ${resume} started: restore them, or ` +
          'start with no --resume',
      );
    const drift = resumeIdentityProblem(earlier, identity);
    if (drift) throw refusal(`Operation ${resume} does not resume here: ${drift}`);
    finished = new Set(earlier.stages.filter(({ event }) => event === 'done').map(({ name }) => name));
  }
  // A reset that ended does not run again: only one that will run takes a confirmation.
  const resets = reset && !finished.has('reset');
  assertResetConfirmed({
    reset: resets,
    confirmReset: resets ? confirmReset : '',
    allowProduction: resets && allowProduction,
    identity,
    digest,
  });

  const hosts = [...new Set(deployList.flatMap((deployId) => deployHostsFactory(deployId)))];
  /** The options of a rollout use case of one deployment: the scope of this bootstrap, with its cluster. */
  const rolloutOptions = (runner, deployId) => ({
    ...scopeOptions(runner, { ...options, kind: false, kubeadm: false, k3s: false, etcHosts: false }),
    [clusterType]: true,
    deployId,
    env,
  });
  const instanceOptions = (runner, deployId, instanceId) => ({ ...rolloutOptions(runner, deployId), instanceId });
  const clusterOf = (live) => ({
    context: live.context || '',
    server: live.server || '',
    fingerprint: live.fingerprint || '',
  });
  const runCommands = async ({ commands }) => {
    for (const command of commands) shellExec(command);
    await delay(SETTLE_MS);
  };
  const steps = {
    target: async () => ({ cluster: clusterOf(readCluster()) }),
    prerequisites: async () => {
      const missing = missingPrerequisites(
        clusterType,
        (command) =>
          shellExec(`command -v ${command}`, { silent: true, silentOnError: true, disableLog: true }).code === 0,
      );
      if (missing.length)
        throw refusal(`A ${clusterType} control plane needs ${missing.join(', ')} on ${identity.host}: install it`);
    },
    reset: async (stage) => {
      // The cluster is read again at the removal: the token names the one the operator saw.
      const live = clusterOf(readCluster());
      const changed = ['context', 'server', 'fingerprint'].find((key) => live[key] !== identity[key]);
      if (changed)
        throw Object.assign(
          refusal(`The cluster ${changed} changed after the confirmation: nothing was removed. Plan the reset again.`),
          { operationState: 'failed-before-change' },
        );
      await runCommands(stage);
      return { cluster: clusterOf(readCluster()) };
    },
    'control-plane': async (stage) => {
      await runCommands(stage);
      return { cluster: clusterOf(readCluster()) };
    },
    // The first deployment is its own operation: it takes the rollout lock of its target and makes its descriptor.
    'first-deployment': async ({ deployId }) => {
      const { deployment, deploys, replicas } = await syncDeployment(
        syncInputFactory({ options: { ...rolloutOptions('sync', deployId), init: true } }),
      );
      return { deployment: { deployId, deployment: deployment ?? '', colour: deploys, replicas } };
    },
    // An instance reads the gRPC service of its parent at boot: it starts after the parent.
    instances: async ({ deployId }) => {
      const deployed = [];
      for (const instanceId of instancesByDeployId[deployId].ids) {
        const { deployment } = await deployInstances(
          instanceInputFactory({
            options: {
              ...instanceOptions('instance', deployId, instanceId),
              replicas: await declaredReplicas(deployId),
              imageName:
                instanceImageFactory(catalogs[deployId], {
                  environment: env,
                  instanceId,
                  version: Underpost.version,
                }) || undefined,
            },
          }),
        );
        deployed.push({ instanceId, deployment });
      }
      return { instances: deployed };
    },
    report: async () => {
      await inspectGateway({ options });
    },
    verify: async () => {
      const states = deployList.map((deployId) => {
        const read = () => observeDeployState({ deployId, env, options: helperOptionsFactory(options, env, deployId) });
        const first = read();
        const colour = first.servingTraffic;
        if (first.state !== 'inconsistent' || !colour || first.colours[colour].serviceEndpoints > 0) return first;
        // The endpoints of a routed colour follow its pods: the colour gets the time of one rollout.
        Underpost.deploy.awaitDeploymentReady({
          deployment: `${deployId}-${env}-${colour}`,
          namespace: first.namespace,
        });
        Underpost.deploy.awaitServiceEndpoints({
          service: colourServiceName(deployId, env, colour),
          namespace: first.namespace,
        });
        return read();
      });
      const unready = states.filter(({ state }) => state !== 'initialized');
      if (unready.length)
        throw new Error(
          `The bootstrap ended and ${unready
            .map(({ deployId, state, blockers }) => `${deployId} is ${state} (${blockers.join('; ')})`)
            .join(', ')}`,
        );
      return { deployments: states.map(({ deployId, servingTraffic }) => ({ deployId, serves: servingTraffic })) };
    },
  };

  let operationId = '';
  try {
    return await withRolloutOperation(
      {
        recover: Boolean(resume),
        runner: 'cluster',
        deployId: BOOTSTRAP_TARGET,
        env,
        plan: {
          stages: plan.map(({ id, destructive, skip }) => ({ id, destructive, ...(skip && { skip }) })),
          digest,
          target: identity,
          snapshot,
          actor: { user: process.env.SUDO_USER || os.userInfo().username, pid: process.pid },
          reset: resets ? { confirmed: confirmReset, allowProduction } : null,
          resumes: resume,
        },
        lockName: `cluster-bootstrap-${env}`,
      },
      async (operation) => {
        operationId = operation.operationId;
        const skipped = [];
        for (const stage of plan) {
          if (finished.has(stage.id) || stage.skip) {
            operation.skip(stage.id, stage.skip ?? `done in ${resume}`);
            skipped.push(stage.id);
            continue;
          }
          logger.info(`Bootstrap stage ${stage.id}: ${stage.about}`);
          await operation.stage(stage.id, async () => (steps[stage.step] ?? runCommands)(stage), {
            mutates: stage.mutates,
            outputOf: (output) => output ?? null,
          });
        }
        logger.info('Cluster bootstrap complete', { env, stack: gatewayApi ? 'gateway-api' : 'httpproxy', hosts });
        return {
          plan,
          planDigest: digest,
          target: identity,
          reset: resetReport,
          dryRun: false,
          operationId,
          skipped,
          summary: { runner: 'cluster', env, stages: plan.length, skipped: skipped.length },
        };
      },
    );
  } catch (error) {
    // The record keeps each finished stage: the same flags with --resume start at the stage that stopped.
    if (operationId && !error.expected) error.message = `${error.message}. Resume with --resume ${operationId}`;
    throw error;
  }
};

export {
  RESET_SCOPE,
  assertResetConfirmed,
  bootstrapCluster,
  clusterBootstrapPlanFactory,
  clusterIdentityFactory,
  missingPrerequisites,
  resetTokenFactory,
  resumeIdentityProblem,
  sourceSnapshot,
};
