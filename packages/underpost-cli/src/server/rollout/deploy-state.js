/**
 * The state of a deployment target and the state each operation starts from. One policy for the runners and the host
 * scripts: `observeDeployState` reads the cluster and the lifecycle store, `deployStateFactory` names the state and
 * `assertDeployState` refuses an operation the state does not take. It changes nothing.
 * @module packages/underpost-cli/src/server/rollout/deploy-state.js
 * @namespace DeployState
 */

import { COLOURS } from './runner-input.js';
import { colourServiceName } from '@underpostnet/runtime/service-dns';
import { shellExec } from '../runtime/process.js';
import { OPEN_STATES, deploymentDescriptors } from '../release/deployment-descriptor.js';
import { hostLockHolders } from '../runtime/host-lock.js';
import { openOperationRecords, rolloutLockName } from './operation.js';
import Underpost from '../../index.js';

const refusal = (message) => Object.assign(new Error(message), { expected: true });

/**
 * The states of a deployment target. `unknown` and `inconsistent` are never `uninitialized`: a target that gives no
 * answer, or whose objects disagree, starts no first deployment.
 * @constant {Readonly<string[]>}
 * @memberof DeployState
 */
const DEPLOY_STATES = Object.freeze(['uninitialized', 'initialized', 'transitioning', 'inconsistent', 'unknown']);

/**
 * The state each operation starts from. With `recover`, an operation also starts from `inconsistent`.
 * @constant {Readonly<Object<string, string>>}
 * @memberof DeployState
 */
const OPERATION_STATES = Object.freeze({
  init: 'uninitialized',
  deploy: 'initialized',
  'sync-and-deploy': 'initialized',
  promote: 'initialized',
  'instance-rollout': 'initialized',
  'instance-promote': 'initialized',
});

/**
 * Names the state of a target from what was observed. It reads nothing.
 * @param {object} observed
 * @param {string} observed.deployId
 * @param {string} observed.env
 * @param {string} observed.namespace
 * @param {string} [observed.unreadable] - Why the cluster gave no answer; '' when it gave one.
 * @param {string} [observed.servingTraffic] - The colour the traffic Service selects.
 * @param {Object<string, {deployment: string, replicas: number|null, serviceEndpoints: number}>} [observed.colours] -
 *   Each colour: `deployment` is `absent`, `ready`, `progressing` or `stalled`.
 * @param {{deploymentId: string, state: string}|null} [observed.descriptor] - The newest descriptor.
 * @param {string} [observed.ownDeployment] - The deployment the caller runs; it is not a blocker.
 * @param {Array<{operationId: string, runner: string, state: string}>} [observed.operations] - Records with no end.
 * @param {Array<{pid: number, command: string}>} [observed.holders] - The live holders of the rollout lock.
 * @returns {Readonly<object>} `{deployId, env, namespace, state, servingTraffic, colours, descriptor, blockers}`.
 * @memberof DeployState
 */
const deployStateFactory = ({
  deployId,
  env,
  namespace,
  unreadable = '',
  servingTraffic = '',
  colours = {},
  descriptor = null,
  ownDeployment = '',
  operations = [],
  holders = [],
}) => {
  const blockers = [];
  const colour = (name) => colours[name] ?? { deployment: 'absent', replicas: null, serviceEndpoints: 0 };
  let state;
  if (unreadable) {
    state = 'unknown';
    blockers.push(`the cluster gives no answer: ${unreadable}`);
  } else if (holders.length) {
    state = 'transitioning';
    for (const { pid, command } of holders) blockers.push(`process ${pid} runs an operation: ${command}`);
  } else if (operations.length) {
    state = 'inconsistent';
    for (const { operationId, runner, state: ended, deployId: owner = deployId } of operations)
      blockers.push(
        `operation ${operationId} of ${runner}${owner === deployId ? '' : ` ${owner}`} stopped as ${ended}`,
      );
  } else if (descriptor && OPEN_STATES.includes(descriptor.state) && descriptor.deploymentId !== ownDeployment) {
    state = 'transitioning';
    blockers.push(`deployment ${descriptor.deploymentId} is ${descriptor.state}`);
  } else if (!servingTraffic) {
    const deployed = COLOURS.filter((name) => colour(name).deployment !== 'absent');
    state = deployed.length ? 'inconsistent' : 'uninitialized';
    if (deployed.length) blockers.push(`${deployed.join(' and ')} has a Deployment and no colour is routed`);
  } else if (colour(servingTraffic).deployment === 'absent' || colour(servingTraffic).serviceEndpoints < 1) {
    state = 'inconsistent';
    blockers.push(
      `the routed colour ${servingTraffic} serves nothing: its Deployment is ${colour(servingTraffic).deployment} ` +
        `with ${colour(servingTraffic).serviceEndpoints} ready endpoints`,
    );
  } else state = 'initialized';
  return Object.freeze({
    deployId,
    env,
    namespace,
    state,
    servingTraffic: servingTraffic || '',
    colours: Object.freeze(Object.fromEntries(COLOURS.map((name) => [name, Object.freeze({ ...colour(name) })]))),
    descriptor: descriptor ? Object.freeze({ deploymentId: descriptor.deploymentId, state: descriptor.state }) : null,
    blockers: Object.freeze(blockers),
  });
};

/**
 * Refuses an operation that the state of its target does not take.
 * @param {object} state - A result of {@link deployStateFactory}.
 * @param {string} operation - A key of {@link OPERATION_STATES}.
 * @param {{recover?: boolean}} [options] - `recover`: the operation also starts from `inconsistent`, and restores it.
 * @returns {object} The state.
 * @throws {Error} On an unknown operation, or a state the operation does not start from.
 * @memberof DeployState
 */
const assertDeployState = (state, operation, { recover = false } = {}) => {
  if (!Object.hasOwn(OPERATION_STATES, operation))
    throw refusal(`Unknown operation "${operation}": one of ${Object.keys(OPERATION_STATES).join(', ')}`);
  const target = `${state.deployId} ${state.env}`;
  const blockers = state.blockers.join('; ');
  if (state.state === 'unknown')
    throw refusal(`The state of ${target} is unknown: ${blockers}. ${operation} needs it.`);
  if (state.state === 'transitioning')
    throw refusal(`${target} is in an operation: ${blockers}. ${operation} starts after its end.`);
  if (recover && operation === 'init') throw refusal('init recovers nothing: it starts a first deployment only');
  if (recover && state.state === 'inconsistent') return state;
  if (state.state === 'inconsistent')
    throw refusal(
      `${target} is inconsistent: ${blockers}. Examine the target, then run the operation that restores it with ` +
        '--recover.',
    );
  if (state.state === OPERATION_STATES[operation]) return state;
  if (state.state === 'initialized')
    throw refusal(
      `${target} routes ${state.servingTraffic}: init starts a first deployment only and resets nothing. ` +
        'Use deploy or sync-and-deploy.',
    );
  throw refusal(
    `${target} routes no deployment: ${operation} starts no first deployment. Make sure that this is the first ` +
      'deployment, then use init.',
  );
};

/** Why the cluster gave no answer for a namespace; '' when it gave one. An absent namespace is an answer. */
const unreadableReason = (namespace) => {
  const probe = shellExec(`kubectl get namespace ${namespace} -o name`, {
    silent: true,
    silentOnError: true,
    disableLog: true,
  });
  if (!probe || probe.code === 0 || /NotFound/.test(`${probe.stderr}`)) return '';
  return `${probe.stderr || `kubectl exit ${probe.code}`}`.trim().split('\n')[0];
};

/**
 * Reads the state of one target: the routed colour, the Deployment and the ready endpoints of each colour, the newest
 * descriptor, the operation records with no end and the holders of the rollout lock.
 * @param {object} params
 * @param {string} params.deployId
 * @param {string} params.env
 * @param {object} [params.options] - The namespace and routing options of the caller.
 * @param {string} [params.hostTest] - The host that carries the colour of an instance.
 * @param {string} [params.ownDeployment] - The deployment the caller runs.
 * @param {boolean} [params.ownLock] - The caller holds the rollout lock.
 * @param {string[]} [params.families] - The rollout targets of its instance families: a stopped one blocks it too.
 * @returns {Readonly<object>} A result of {@link deployStateFactory}.
 * @memberof DeployState
 */
const observeDeployState = ({
  deployId,
  env,
  options = {},
  hostTest = '',
  ownDeployment = '',
  ownLock = false,
  families = [],
}) => {
  const namespace = Underpost.namespace.of('workloads', { environment: env, options: { ...options, deployId } });
  const identity = { deployId, env, namespace };
  const unreadable = unreadableReason(namespace);
  if (unreadable) return deployStateFactory({ ...identity, unreadable });
  const servingTraffic =
    Underpost.deploy.getCurrentTraffic(deployId, {
      ...options,
      namespace: options.namespace,
      env,
      hostTest,
      gatewayApi: Underpost.ingress.provider({ environment: env, options }) === 'gateway-api',
    }) || '';
  const colours = Object.fromEntries(
    COLOURS.map((colour) => {
      const deployment = `${deployId}-${env}-${colour}`;
      const replicas = Underpost.deploy.deploymentReplicas({ deployment, namespace });
      return [
        colour,
        {
          deployment: replicas === null ? 'absent' : Underpost.deploy.deploymentRollout({ deployment, namespace }),
          replicas,
          serviceEndpoints: Underpost.deploy.serviceReadyEndpoints({
            service: colourServiceName(deployId, env, colour),
            namespace,
          }),
        },
      ];
    }),
  );
  return deployStateFactory({
    ...identity,
    servingTraffic,
    colours,
    descriptor: deploymentDescriptors(deployId, env)[0] ?? null,
    ownDeployment,
    operations: [deployId, ...families].flatMap((target) => openOperationRecords(target, env)),
    holders: ownLock ? [] : hostLockHolders(rolloutLockName(deployId, env)),
  });
};

export { DEPLOY_STATES, OPERATION_STATES, assertDeployState, deployStateFactory, observeDeployState, unreadableReason };
