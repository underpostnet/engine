/**
 * The traffic promotion of a deployment: it routes one deployment, or every routed one, to the colour the caller names.
 * It never selects a colour, so the same command twice routes once. Each target is one transaction: the promotion
 * takes the rollout lock of the target, then reads it, plans, routes and verifies. A target that stops after a change
 * returns to the colour it served when that colour still serves. A promotion of several targets runs them in the
 * order of their ids and stops at the first one that fails: the targets before it stay promoted.
 * @module packages/underpost-cli/src/server/rollout/traffic-promotion.js
 * @namespace TrafficPromotion
 */

import { loggerFactory } from '@underpostnet/runtime/logging';
import { colourServiceName } from '@underpostnet/runtime/service-dns';
import { readDeployRoutes } from '../network/router.js';
import { descriptorOfColour, readDescriptor } from '../release/deployment-descriptor.js';
import { assertDeployState, observeDeployState } from './deploy-state.js';
import { withRolloutOperation } from './operation.js';
import { assertDeployment, helperOptionsFactory, refusal, unreservedSnapshot } from './scope.js';
import Underpost from '../../index.js';

const logger = loggerFactory(import.meta);

/**
 * The targets of a promotion input, in the order of their ids: each deployment and its environment. A descriptor
 * names its own target. It reads no cluster.
 * @param {object} input - A result of `promoteInputFactory`.
 * @returns {Array<{deployId: string, env: string}>}
 * @memberof TrafficPromotion
 */
const promotionTargets = (input) => {
  if (input.mode === 'deployment') {
    const { deploymentId, deployId, env, component } = readDescriptor(input.deployment);
    if (component?.kind === 'instance')
      throw refusal(`Deployment ${deploymentId} deploys an instance family: promote it with instance-promote`);
    if ((input.deployId && input.deployId !== deployId) || (input.env && input.env !== env))
      throw refusal(
        `Deployment ${deploymentId} is ${deployId} ${env}, not ${input.deployId || deployId} ${input.env || env}`,
      );
    return [{ deployId, env }];
  }
  const deployIds = input.mode === 'all' ? readDeployRoutes() : [input.deployId];
  if (!deployIds.length) throw refusal('The route table names no deployment: --all has no target');
  return [...new Set(deployIds)].sort().map((deployId) => ({ deployId: assertDeployment(deployId), env: input.env }));
};

/**
 * The colour a promotion routes a target to, and the deployments it reads: `deployment` deployed the colour,
 * `ownDeployment` is the open deployment the promotion belongs to. A rollback returns to the previous colour of its
 * descriptor.
 * @param {{deployId: string, env: string}} target
 * @param {object} input
 * @returns {{traffic: string, deployment: string, ownDeployment: string}}
 */
const colourOf = ({ deployId, env }, input) => {
  if (input.mode !== 'deployment') {
    const deployment = descriptorOfColour(deployId, env, input.traffic)?.deploymentId ?? '';
    return { traffic: input.traffic, deployment, ownDeployment: deployment };
  }
  const descriptor = readDescriptor(input.deployment);
  const side = input.rollback ? 'previous' : 'candidate';
  const traffic = descriptor.rollout?.colour?.[side];
  if (!traffic) throw refusal(`Deployment ${descriptor.deploymentId} names no ${side} colour`);
  return {
    traffic,
    deployment: input.rollback ? (descriptor.previous?.deploymentId ?? '') : descriptor.deploymentId,
    ownDeployment: descriptor.deploymentId,
  };
};

/**
 * Reads one target and names what the promotion does to it: `switch`, or `none` when it already serves the colour.
 * It changes nothing.
 * @param {{deployId: string, env: string}} target
 * @param {object} input
 * @param {{ownLock?: boolean}} [options] - The caller holds the rollout lock of the target.
 * @returns {Promise<object>} The plan of the target.
 * @throws {Error} When the state takes no promotion, or the colour is not ready, or its pods differ from its deployment.
 * @memberof TrafficPromotion
 */
const promotionPlanOf = async (target, input, { ownLock = false } = {}) => {
  const { deployId, env } = target;
  const { traffic, deployment, ownDeployment } = colourOf(target, input);
  const options = helperOptionsFactory(input.scope, env, deployId);
  const state = assertDeployState(observeDeployState({ deployId, env, options, ownDeployment, ownLock }), 'promote', {
    recover: input.recover,
  });
  const { namespace } = state;
  const serves = state.state === 'initialized' && state.servingTraffic === traffic;
  const colour = state.colours[traffic];
  if (!serves && (colour.deployment !== 'ready' || colour.serviceEndpoints < 1))
    throw refusal(
      `${deployId} ${env} takes no traffic on ${traffic}: its Deployment is ${colour.deployment} with ` +
        `${colour.serviceEndpoints} ready endpoints`,
    );
  // A production route moves only to pods that a deployment descriptor proves.
  if (!serves && env === 'production' && !deployment)
    throw refusal(`No deployment of ${deployId} production deployed ${traffic}: nothing proves what it runs`);
  if (deployment) await Underpost.deployment.verify(deployment, { colour: traffic, dryRun: true });
  return {
    deployId,
    env,
    namespace,
    from: state.servingTraffic,
    to: traffic,
    action: serves ? 'none' : 'switch',
    replicas: colour.replicas,
    deployment,
    observed: { state: state.state, colours: state.colours },
  };
};

/** Routes one target to a colour, with the manifests of the deployment that deployed it. */
const routeTo = ({ deployId, env, namespace }, traffic, { replicas, deployment, input }) =>
  Underpost.deploy.switchTraffic(deployId, env, traffic, replicas, namespace, {
    ...helperOptionsFactory(input.scope, env, deployId),
    deployment,
  });

/**
 * Returns a target to the colour it served, when that colour still serves.
 * @returns {Promise<'rolled-back'|'recovery-required'>}
 */
const compensate = async (operation, plan, input) => {
  const { deployId, env, namespace, from } = plan;
  if (
    !from ||
    !Underpost.deploy.serviceHasReadyEndpoints({ service: colourServiceName(deployId, env, from), namespace })
  )
    return 'recovery-required';
  try {
    await operation.stage('compensate', async () =>
      routeTo(plan, from, {
        replicas: plan.observed.colours[from].replicas,
        deployment: descriptorOfColour(deployId, env, from)?.deploymentId ?? '',
        input,
      }),
    );
    return 'rolled-back';
  } catch (error) {
    logger.error(`${deployId} ${env} did not return to ${from}`, error.message);
    return 'recovery-required';
  }
};

/**
 * Promotes one target under its rollout lock: the plan, the route and the verification.
 * @param {{deployId: string, env: string}} target
 * @param {object} input
 * @returns {Promise<object>} The plan with its `result` and the id of its operation.
 */
const promoteTarget = (target, input) =>
  withRolloutOperation(
    { runner: 'promote', ...target, plan: { runner: 'promote', ...target }, recover: input.recover },
    async (operation) => {
      const plan = await promotionPlanOf(target, input, { ownLock: true });
      const { deployId, env, from, to, action, replicas, deployment } = plan;
      const summary = { runner: 'promote', deployId, env, from, to, action, replicas, deployment };
      operation.plan(summary);
      const ended = (result) => ({ ...plan, operationId: operation.operationId, result, summary });
      if (action === 'none') return ended('already-serving');
      try {
        await operation.stage('route', async () => routeTo(plan, to, { replicas, deployment, input }));
        await operation.stage(
          'verify',
          async () => {
            const live = Underpost.deploy.getCurrentTraffic(deployId, helperOptionsFactory(input.scope, env, deployId));
            if (live !== to) throw new Error(`${deployId} ${env} routes ${live || 'no colour'}, not ${to}`);
          },
          { mutates: false },
        );
      } catch (error) {
        if (operation.changed()) error.operationState = await compensate(operation, plan, input);
        throw error;
      }
      return ended('promoted');
    },
  );

/** The result of a target whose operation stopped. */
const stoppedResult = ({ operation } = {}) =>
  ({ 'failed-before-change': 'not-started' })[operation?.state] ?? operation?.state ?? 'not-started';

/**
 * Promotes the targets of an input, one transaction for each target. `dryRun` reads each target with no lock and
 * changes nothing: its plan reserves nothing.
 * @param {object} input - A result of `promoteInputFactory`.
 * @returns {Promise<{runner: 'promote', dryRun: boolean, targets: object[]}>} Each target with its `result`:
 *   `promoted`, `already-serving`, `planned`, `not-started`, `rolled-back` or `recovery-required`.
 * @throws {Error} When a target stops; `error.targets` holds the result of each.
 * @memberof TrafficPromotion
 */
const promoteTraffic = async (input) => {
  const targets = promotionTargets(input);
  if (input.dryRun) {
    const plans = [];
    for (const target of targets) plans.push(await promotionPlanOf(target, input));
    return {
      runner: 'promote',
      dryRun: true,
      ...unreservedSnapshot(),
      targets: plans.map((plan) => ({ ...plan, result: plan.action === 'none' ? 'already-serving' : 'planned' })),
    };
  }
  const results = [];
  for (const [index, target] of targets.entries())
    try {
      const { summary, ...result } = await promoteTarget(target, input);
      results.push(result);
    } catch (error) {
      results.push({ ...target, operationId: error.operation?.operationId ?? '', result: stoppedResult(error) });
      for (const rest of targets.slice(index + 1)) results.push({ ...rest, result: 'not-started' });
      throw Object.assign(error, { targets: results });
    }
  return { runner: 'promote', dryRun: false, targets: results };
};

export { promoteTraffic, promotionPlanOf, promotionTargets };
