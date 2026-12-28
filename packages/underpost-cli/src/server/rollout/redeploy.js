/**
 * The `deploy` operation: it reconciles the colour of one exact, verified deployment descriptor with that descriptor.
 * It builds nothing, makes no descriptor, reads no moving source and changes no route: `promote` routes. A colour that
 * already runs its deployment is left as it is, unless the caller asks for a restart, which changes the pod template
 * on purpose and waits for the readiness of the new pods. The image and the configuration the descriptor names must
 * still exist before the first change.
 * @module packages/underpost-cli/src/server/rollout/redeploy.js
 * @namespace Redeploy
 */

import { loggerFactory } from '@underpostnet/runtime/logging';
import { shellArgumentFactory } from '@underpostnet/runtime/process';
import { cli } from '../build/execution.js';
import { imageDigestOf, policyOf, readDescriptor } from '../release/deployment-descriptor.js';
import { shellExec } from '../runtime/process.js';
import { assertDeployState, observeDeployState } from './deploy-state.js';
import { rolloutLockName, withRolloutOperation } from './operation.js';
import {
  assertDeployment,
  clusterFlagOf,
  helperOptionsFactory,
  liveField,
  refusal,
  replicasFactory,
  rolloutDeclaration,
  servesFromImage,
  unreservedSnapshot,
} from './scope.js';
import Underpost from '../../index.js';

const logger = loggerFactory(import.meta);

/**
 * What a descriptor needs that the cluster no longer holds: its image identity, and the ConfigMap and the Secret of an
 * immutable deployment.
 * @param {object} descriptor
 * @param {string} namespace
 * @returns {string[]} Empty when everything exists.
 */
const missingArtifacts = (descriptor, namespace) => {
  const image = descriptor.artifacts?.image ?? {};
  if (policyOf(descriptor) === 'ephemeral') return image.reference ? [] : ['the image of its pods'];
  const missing = imageDigestOf(image.reference) ? [] : ['an image digest'];
  for (const [kind, object] of [
    ['configmap', descriptor.configuration?.configMap],
    ['secret', descriptor.configuration?.secret],
  ])
    if (!object?.name || liveField(`${kind} ${object.name}`, namespace, '{.metadata.uid}') !== object.uid)
      missing.push(`${kind} ${object?.name || '(none)'}`);
  return missing;
};

/**
 * Reads the target and names what `deploy` does to the colour of the deployment: `none` when it already runs the
 * deployment, `restart` when it does and the caller asks for one, `apply` when it does not. It changes nothing.
 * @param {object} input - A result of `deployInputFactory`.
 * @param {{ownLock?: boolean}} [context] - The caller holds the rollout lock of the target.
 * @returns {Promise<object>} The plan.
 * @throws {Error} When the deployment is not verified, belongs to another target, or names what no longer exists.
 * @memberof Redeploy
 */
const redeployPlan = async (input, { ownLock = false } = {}) => {
  const descriptor = readDescriptor(input.deployment);
  const { deploymentId, deployId, env, state: descriptorState } = descriptor;
  if (descriptor.component?.kind === 'instance')
    throw refusal(`Deployment ${deploymentId} deploys an instance family: deploy it with instance`);
  if ((input.deployId && input.deployId !== deployId) || (input.env && input.env !== env))
    throw refusal(
      `Deployment ${deploymentId} is ${deployId} ${env}, not ${input.deployId || deployId} ${input.env || env}`,
    );
  if (descriptorState !== 'verified')
    throw refusal(
      `Deployment ${deploymentId} is ${descriptorState}: deploy reconciles a verified deployment only. ` +
        (descriptorState === 'configured'
          ? `Run it with sync --deployment ${deploymentId}.`
          : 'Use sync to make a new deployment, or promote --deployment <id> to route a verified one.'),
    );
  assertDeployment(deployId);
  const colour = descriptor.rollout?.colour?.candidate;
  if (!colour) throw refusal(`Deployment ${deploymentId} names no colour`);
  const options = helperOptionsFactory(input.scope, env, deployId);
  const state = assertDeployState(observeDeployState({ deployId, env, options, ownLock }), 'deploy');
  const { namespace } = state;
  const counted = replicasFactory({
    descriptor,
    profile: (await rolloutDeclaration(deployId)).profile,
    serving: state.colours[colour].replicas,
  });
  if (!counted) throw refusal(`deploy ${deployId} ${env}: ${deploymentId} and its colour name no pod count`);
  const missing = missingArtifacts(descriptor, namespace);
  if (missing.length)
    throw refusal(
      `Deployment ${deploymentId} names what the cluster no longer holds: ${missing.join(', ')}. Nothing was ` +
        'changed. Use sync to make a new deployment.',
    );
  const workload = `${deployId}-${env}-${colour}`;
  const live = {
    image: liveField(`deployment ${workload}`, namespace, '{.spec.template.spec.containers[0].image}'),
    replicas: Number(liveField(`deployment ${workload}`, namespace, '{.spec.replicas}')) || 0,
    rollout: state.colours[colour].deployment,
  };
  const reconciled =
    live.image === descriptor.artifacts.image.reference &&
    live.replicas === counted.replicas &&
    live.rollout === 'ready';
  const action = !reconciled ? 'apply' : input.restart ? 'restart' : 'none';
  const summary = {
    runner: 'deploy',
    deployId,
    env,
    deployment: deploymentId,
    artifactPolicy: policyOf(descriptor),
    namespace,
    colour,
    serves: state.servingTraffic === colour,
    replicas: counted.replicas,
    replicasFrom: counted.source,
    action,
  };
  return { ...summary, options, live, summary };
};

/** The commands that apply the workload of a deployment's colour: the render keeps every route as it is. */
const applyCommands = ({ deployId, env, deployment, colour, replicas, options }) => {
  const underpost = cli('underpost', { local: true });
  const flags =
    `${clusterFlagOf(options)} --versions ${colour} --replicas ${replicas}` +
    ` --deployment ${shellArgumentFactory(deployment)}${Underpost.namespace.flags(options)}` +
    `${Underpost.deploy.timeoutFlagsFactory(options)}${Underpost.deploy.gatewayApiFlagsFactory(options)}`;
  const traffic = Underpost.deploy.getCurrentTraffic(deployId, { ...options, env }) || colour;
  return [
    `${underpost} deploy --build-manifest --info-router --traffic ${traffic}${flags} ${deployId} ${env}`,
    `${underpost} deploy --disable-update-proxy${flags} ${deployId} ${env}`,
  ];
};

/**
 * Reconciles the colour of a verified deployment. `dryRun` returns a plan that reserves nothing. Else it takes the
 * rollout lock of the deployment, then reads the target, plans and records the plan before the first change.
 * @param {object} input - A result of `deployInputFactory`.
 * @returns {Promise<object>} The plan with its `result`: `planned`, `already-reconciled`, `reconciled` or `restarted`.
 * @memberof Redeploy
 */
const redeployDeployment = async (input) => {
  if (input.dryRun) {
    const { summary } = await redeployPlan(input);
    return { ...summary, ...unreservedSnapshot(), dryRun: true, result: 'planned' };
  }
  const { deployId, env } = readDescriptor(input.deployment);
  return withRolloutOperation(
    {
      runner: 'deploy',
      deployId,
      env,
      plan: { runner: 'deploy', deployment: input.deployment, deployId, env },
      scopes: [rolloutLockName(deployId, env)],
    },
    async (operation) => {
      const plan = await redeployPlan(input, { ownLock: true });
      operation.plan(plan.summary);
      const ended = (result) => ({ ...plan.summary, dryRun: false, operationId: operation.operationId, result });
      if (plan.action === 'none') return { ...ended('already-reconciled'), summary: plan.summary };
      const { namespace, colour } = plan;
      const workload = `${deployId}-${env}-${colour}`;
      const ignorePods = Underpost.kubectl.get(workload, 'pods', namespace).map((pod) => pod.NAME);
      await operation.stage(plan.action, async () => {
        logger.info('Deploy', { deployment: plan.deployment, colour, action: plan.action });
        if (plan.action === 'restart') shellExec(`kubectl rollout restart deployment/${workload} -n ${namespace}`);
        else for (const command of applyCommands(plan)) shellExec(command);
      });
      await operation.stage(
        'ready',
        async () =>
          Underpost.monitor.monitorReadyRunner(deployId, env, colour, ignorePods, namespace, {
            readyGate: servesFromImage((await rolloutDeclaration(deployId)).build) ? 'kubernetes' : 'runtime',
          }),
        { mutates: false },
      );
      await operation.stage(
        'verify',
        async () => Underpost.deployment.verify(plan.deployment, { colour, dryRun: true }),
        { mutates: false },
      );
      return { ...ended(plan.action === 'restart' ? 'restarted' : 'reconciled'), summary: plan.summary };
    },
  );
};

export { redeployDeployment, redeployPlan };
