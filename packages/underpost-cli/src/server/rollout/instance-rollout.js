/**
 * The rollout of the instances a deployment declares in `conf.instances.json`: it deploys the colour of each instance
 * that takes no traffic, waits for its readiness, then promotes the family. A production family runs the image and the
 * immutable Secret of its deployment descriptor and reads no host Secret; its promotion is a separate step. The rollout
 * takes the rollout lock of the deployment first, then reads the target and makes its one plan (instances, colours,
 * image source, replicas) before the first change. The lock of the deployment also serializes the routes of every
 * host its instances share.
 * @module packages/underpost-cli/src/server/rollout/instance-rollout.js
 * @namespace InstanceRollout
 */

import fs from 'fs-extra';
import { loadConfServerJson } from '@underpostnet/runtime/config';
import { etcHostFactory } from '@underpostnet/runtime/http';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { colourServiceName } from '@underpostnet/runtime/service-dns';
import { buildKindPorts } from '../network/router.js';
import {
  gatewayFallbackProbeRunner,
  instanceFallbackChecksFactory,
  placeInstanceStaticAssets,
} from '../network/underpost-gateway.js';
import { OPEN_STATES, readDescriptor } from '../release/deployment-descriptor.js';
import { closeDeployment } from './deploy-sync.js';
import { instancePodIdentity } from '../release/workload-config.js';
import {
  instanceEnvFilePath,
  instancePortFactory,
  instanceTrafficPlanFactory,
  resolveEnvScoped,
} from '../runtime/conf.js';
import { shellExec } from '../runtime/process.js';
import { unreadableReason } from './deploy-state.js';
import { promoteInstances } from './instance-promotion.js';
import { openOperationRecords, rolloutLockName, withRolloutOperation } from './operation.js';
import {
  KUBECTL_SERVER_SIDE_APPLY,
  helperOptionsFactory,
  refusal,
  selectedInstancesFactory,
  unreservedSnapshot,
  workloadTargetFactory,
} from './scope.js';
import Underpost from '../../index.js';

const logger = loggerFactory(import.meta);

/**
 * Reads the target and names what the rollout does: the instances, the colour each one deploys, the source of its
 * image and its pods. It changes nothing.
 * @param {object} input - A result of `instanceInputFactory`.
 * @param {{operation?: object}} [context] - `operation`: the operation the plan runs in; its own record is not a stop.
 * @returns {object} The plan.
 * @throws {Error} When the deployment does not deploy the family, a colour to deploy serves traffic, or an instance
 *   has no replica count.
 * @memberof InstanceRollout
 */
const instanceRolloutPlan = (input, context = {}) => {
  const { deployId, instanceId } = input;
  // A production instance runs the image and the immutable Secret of its deployment, and reads no host Secret.
  const descriptor = input.deployment ? readDescriptor(input.deployment) : null;
  const env = descriptor?.env ?? input.env;
  if (descriptor && input.env && input.env !== descriptor.env)
    throw refusal(`Deployment ${descriptor.deploymentId} is ${descriptor.env}, not ${input.env}`);
  if (descriptor && (descriptor.component?.workload !== deployId || descriptor.component?.family !== instanceId))
    throw refusal(`Deployment ${descriptor.deploymentId} does not deploy ${deployId}/${instanceId}`);
  if (!descriptor && env === 'production' && input.mode !== 'expose')
    throw refusal(
      `A production instance deploys from its deployment: pass --deployment <id> for ${deployId}/${instanceId}`,
    );
  const { selected: instances } = selectedInstancesFactory(input);
  const options = helperOptionsFactory(input.scope, env, deployId);
  const namespace = Underpost.namespace.of('workloads', { options });
  const identity = { deployId, instanceId, env, namespace, hosts: [...new Set(instances.map(({ host }) => host))] };
  if (input.mode === 'expose') return { ...identity, options, instances, summary: { runner: 'instance', ...identity } };

  if (descriptor && descriptor.state !== 'configured')
    throw refusal(
      `Deployment ${descriptor.deploymentId} is ${descriptor.state}: an instance rollout starts configured`,
    );
  if (descriptor && !descriptor.artifacts?.image?.reference)
    throw refusal(`Deployment ${descriptor.deploymentId} names no image: its build recorded none`);
  const unreadable = unreadableReason(namespace);
  if (unreadable)
    throw refusal(`The state of ${deployId} ${env} is unknown: the cluster gives no answer: ${unreadable}`);
  const family = `${deployId}-${instanceId}`;
  const stopped = openOperationRecords(family, env).filter(
    ({ operationId }) => operationId !== context.operation?.operationId,
  );
  if (stopped.length && !input.recover)
    throw refusal(
      `${deployId}/${instanceId} ${env} is inconsistent: ` +
        `${stopped.map(({ operationId, state }) => `operation ${operationId} stopped as ${state}`).join('; ')}. ` +
        'Examine its workloads and routes, then deploy it with --recover.',
    );

  const { liveTrafficById, targetTrafficById, serving } = instanceTrafficPlanFactory({
    instances,
    requestedTraffic: input.traffic,
    liveTrafficOf: (instance) =>
      Underpost.deploy.getCurrentTraffic(`${deployId}-${instance.id}`, {
        hostTest: instance.host,
        namespace,
        env,
        gatewayApi: options.gatewayApi,
      }),
    servesTraffic: (instance, colour) =>
      Underpost.deploy.serviceHasReadyEndpoints({
        service: colourServiceName(`${deployId}-${instance.id}`, env, colour),
        namespace,
      }),
  });
  // The rollout replaces the Deployment of the colour it deploys: that colour serves no traffic.
  const live = serving.filter((instance) => targetTrafficById[instance.id] === liveTrafficById[instance.id]);
  if (live.length)
    throw refusal(
      `${live.map((instance) => `${instance.id} serves ${liveTrafficById[instance.id]}`).join(', ')}: an instance ` +
        'rollout deploys the colour that takes no traffic',
    );

  // An instance keeps the pods of its colour that serves, unless the caller names a count.
  const replicasById = Object.fromEntries(
    instances.map((instance) => [
      instance.id,
      input.replicas ??
        (serving.includes(instance)
          ? Underpost.deploy.deploymentReplicas({
              deployment: `${deployId}-${instance.id}-${env}-${liveTrafficById[instance.id]}`,
              namespace,
            })
          : null),
    ]),
  );
  const uncounted = instances.filter((instance) => !replicasById[instance.id]);
  if (uncounted.length)
    throw refusal(
      `instance takes --replicas <n>: ${uncounted.map(({ id }) => id).join(', ')} of ${deployId} has no serving ` +
        'colour to take the count from',
    );

  const imageOf = (instance) => ({
    source: input.image,
    ...{
      deployment: () => ({ reference: descriptor.artifacts.image.reference }),
      name: () => ({ reference: options.imageName }),
      revision: () => ({ repository: instance.image, revision: options.sourceRevision }),
      declared: () => ({ reference: instance.image || Underpost.deploy.defaultImageFactory() }),
    }[input.image](),
  });
  return {
    ...identity,
    family,
    options,
    descriptor,
    instances,
    replicasById,
    liveTrafficById,
    targetTrafficById,
    serving,
    imageOf,
    summary: {
      runner: 'instance',
      ...identity,
      deployment: descriptor?.deploymentId ?? '',
      instances: Object.fromEntries(
        instances.map((instance) => [
          instance.id,
          {
            host: instance.host,
            path: instance.path,
            live: liveTrafficById[instance.id],
            deploys: targetTrafficById[instance.id],
            replicas: replicasById[instance.id],
            image: imageOf(instance),
            replaces: [
              `Deployment ${deployId}-${instance.id}-${env}-${targetTrafficById[instance.id]}`,
              `Service ${colourServiceName(`${deployId}-${instance.id}`, env, targetTrafficById[instance.id])}`,
            ],
          },
        ]),
      ),
    },
  };
};

/** The promotion of the family in the operation of this rollout: each instance to the colour it deployed. */
const promoteFamily = (plan, input, operation, checkpoint = '') =>
  promoteInstances(
    {
      mode: 'colour',
      deployId: plan.deployId,
      instanceId: plan.instanceId,
      instanceOnly: input.instanceOnly,
      env: plan.env,
      traffic: '',
      recover: input.recover,
      dryRun: false,
      scope: input.scope,
    },
    { targetTrafficById: plan.targetTrafficById, checkpoint, operation },
  );

/**
 * Makes the ephemeral deployment of an instance family under its operation: the descriptor of the selected instances,
 * its exact sources, and the image each instance starts from. None of these stages changes the target.
 * @param {object} plan - A result of {@link instanceRolloutPlan}.
 * @param {object} operation
 * @param {(instance: object) => string} imageReference - The image of an instance; an image on a node is a cache.
 * @returns {Promise<string>} The id of the deployment.
 */
const makeInstanceDeployment = async ({ deployId, instanceId, env, instances }, operation, imageReference) => {
  const record = { mutates: false };
  const { deploymentId } = await operation.stage(
    'plan',
    async () =>
      Underpost.deployment.plan(deployId, {
        env,
        instance: instanceId,
        instances: instances.map(({ id }) => id).join(','),
        operationId: operation.operationId,
      }),
    record,
  );
  await operation.stage(
    'resolve',
    async () => Underpost.deployment.record(deploymentId, { state: 'resolved' }),
    record,
  );
  await operation.stage(
    'configure',
    async () =>
      Underpost.deployment.configure(deploymentId, {
        instances: Object.fromEntries(instances.map((instance) => [instance.id, imageReference(instance)])),
      }),
    record,
  );
  return deploymentId;
};

/** The environment and the record key of an instance input, from the input and the identity of its descriptor. */
const instanceTargetOf = (input) => {
  const env = input.deployment ? readDescriptor(input.deployment).env : input.env;
  return { env, family: `${input.deployId}-${input.instanceId}` };
};

/**
 * Deploys the instances of an input. `mode: 'expose'` returns their hosts; `dryRun` returns a plan that reserves
 * nothing. Neither changes anything. Else the rollout takes the rollout lock of the deployment, then plans and runs
 * with its record.
 * @param {object} input - A result of `instanceInputFactory`.
 * @param {object} [context] - What the caller gives the use case; never an option of a command.
 * @param {object} [context.operation] - The operation of the caller.
 * @returns {Promise<object>} The summary of the plan with its `result`.
 * @memberof InstanceRollout
 */
const deployInstances = async (input, context = {}) => {
  if (input.mode === 'expose') {
    const plan = instanceRolloutPlan(input, context);
    if (plan.options.etcHosts) logger.info(etcHostFactory(plan.hosts).renderHosts);
    return { ...plan.summary, dryRun: false, result: 'exposed' };
  }
  if (input.dryRun)
    return { ...instanceRolloutPlan(input, context).summary, ...unreservedSnapshot(), dryRun: true, result: 'planned' };
  const { env, family } = instanceTargetOf(input);

  return withRolloutOperation(
    {
      runner: 'instance',
      deployId: family,
      env,
      plan: { runner: 'instance', deployId: input.deployId, instanceId: input.instanceId, env },
      scopes: [rolloutLockName(input.deployId, env)],
      recover: input.recover,
      held: context.operation,
    },
    async (operation) => {
      const plan = instanceRolloutPlan(input, { ...context, operation });
      if (!context.operation) operation.plan(plan.summary);
      const { deployId, instanceId, namespace, options, instances } = plan;
      const { descriptor, replicasById, liveTrafficById, targetTrafficById, serving } = plan;
      const workloadTarget = workloadTargetFactory(options, env, { nodes: descriptor?.cluster.nodes });
      const releasedImages = new Map();
      const imageReference = (instance) => {
        const image = plan.imageOf(instance);
        if (image.source !== 'revision') return image.reference;
        if (!releasedImages.has(image.repository))
          releasedImages.set(
            image.repository,
            Underpost.image.release({
              imageName: image.repository,
              revision: image.revision,
              path: options.buildPath,
              ...workloadTarget,
            }),
          );
        return releasedImages.get(image.repository);
      };
      // A family with no deployment records its own: an ephemeral one, since only production names a deployment.
      let made = '';
      let promoting = false;
      try {
        if (!descriptor) made = await makeInstanceDeployment(plan, operation, imageReference);
        const deploymentId = descriptor?.deploymentId || made;
        if (descriptor) operation.skip('configuration', 'the deployment mounts its own immutable Secret');
        else
          await operation.stage('configuration', async () => {
            const placement = Underpost.namespace.overrides(options);
            Underpost.host.apply({ env, ...placement });
            // Each instance env file reaches its pods as the `envFrom` Secret the Deployment names.
            for (const instance of instances)
              if (fs.existsSync(instanceEnvFilePath(deployId, instance.id, env)))
                await Underpost.app.apply({
                  env,
                  ...placement,
                  args: { 'deploy-id': deployId, 'instance-id': instance.id },
                });
          });

        await Underpost.deployment.record(deploymentId, {
          state: 'applied',
          instanceColours: Object.fromEntries(
            instances.map((instance) => [
              instance.id,
              {
                candidate: targetTrafficById[instance.id],
                previous: liveTrafficById[instance.id] || '',
                replicas: replicasById[instance.id],
              },
            ]),
          ),
        });

        let prePromoted = false;
        const fallbackChecks = instanceFallbackChecksFactory(instances);
        // The promotion points each intercepted status at these documents: they are in place before any route.
        if (options.gatewayApi && fallbackChecks.length > 0)
          await operation.stage('static-assets', async () =>
            placeInstanceStaticAssets({ instances, options, label: 'instance' }),
          );
        if (options.gatewayApi && fallbackChecks.length > 0 && serving.length === 0) {
          await operation.stage('fallback', async () => {
            // An earlier cycle can leave the colour to deploy Ready: without it the probe proves the fallback of a
            // selector with no endpoint. No instance of the family serves, so the colour carries no traffic.
            for (const instance of instances) {
              const colour = targetTrafficById[instance.id];
              const service = colourServiceName(`${deployId}-${instance.id}`, env, colour);
              shellExec(`kubectl delete service ${service} --namespace ${namespace} --ignore-not-found`);
              shellExec(
                `kubectl delete deployment ${deployId}-${instance.id}-${env}-${colour} --namespace ${namespace} --ignore-not-found`,
              );
            }
            // The routes and their fallback are published and proved before the first instance Deployment.
            await promoteFamily(plan, input, operation, 'no-backend');
            await gatewayFallbackProbeRunner({
              checks: fallbackChecks,
              options,
              label: 'instance',
            });
          });
          prePromoted = true;
        } else {
          operation.skip('fallback', serving.length ? 'a live colour serves' : 'no fallback document to prove');
          if (serving.length > 0)
            logger.info('[instance] Live colour serving; holding traffic until the target colour is Ready', {
              hosts: [...new Set(serving.map((instance) => instance.host))],
              live: serving.map((instance) => `${instance.id}:${liveTrafficById[instance.id]}`),
              target: serving.map((instance) => `${instance.id}:${targetTrafficById[instance.id]}`),
            });
        }

        for (const instance of instances)
          await operation.stage(`rollout ${instance.id}`, async () => {
            const { id, host, cmd, volumes = [], lifecycle, readinessProbe, livenessProbe } = instance;
            const instanceDeployId = `${deployId}-${id}`;
            const fromPort = instancePortFactory({ instance, env });
            const toPort = instancePortFactory({ instance, env, container: true });
            const image = imageReference(instance);
            if (image && !image.startsWith('localhost'))
              Underpost.image.pullDockerHubImage({ dockerhubImage: image, ...workloadTarget });

            const targetTraffic = targetTrafficById[id];
            const podId = `${instanceDeployId}-${env}-${targetTraffic}`;
            const ignorePods = Underpost.kubectl.get(podId, 'pods', namespace).map((pod) => pod.NAME);
            shellExec(
              `kubectl delete service ${colourServiceName(instanceDeployId, env, targetTraffic)} --namespace ${namespace} --ignore-not-found`,
            );
            shellExec(`kubectl delete deployment ${podId} --namespace ${namespace} --ignore-not-found`);
            for (const volume of volumes)
              if (volume.claimName)
                Underpost.deploy.deployVolume(volume, {
                  namespace,
                  deployId: instanceDeployId,
                  env,
                  version: targetTraffic,
                  nodeNames: workloadTarget.nodes,
                  clusterContext: workloadTarget.clusterType,
                  gitClean: options.gitClean || false,
                  sshKeyPath: workloadTarget.sshKeyPath,
                });
            // The gRPC Service of the deployment exists before the instance pod starts: its DNS name resolves at boot.
            const parentTraffic = Underpost.deploy.getCurrentTraffic(deployId, { namespace, env }) || 'blue';
            const grpcServicePath = Underpost.deploy.buildGrpcServiceManifest({
              deployId,
              env,
              confServer: loadConfServerJson(`./engine-private/conf/${deployId}/conf.server.json`),
              namespace,
              traffic: parentTraffic,
              host,
            });
            if (grpcServicePath) shellExec(`kubectl apply -f ${grpcServicePath} -n ${namespace}`);

            const resolvedCmd = cmd[env].map((command) =>
              command.replaceAll(
                '{{grpc-service-dns}}',
                Underpost.namespace.serviceFqdn({
                  service: Underpost.deploy.grpcServiceNameFactory({ deployId, env }),
                  namespace,
                  port: 50051,
                  options,
                }),
              ),
            );
            // An instance can name `imagePullPolicy` in its lifecycle block: it belongs to the container.
            const { lifecycle: lifecycleForManifest, imagePullPolicy: lifecycleImagePullPolicy } =
              Underpost.deploy.extractInstanceImagePullPolicy(resolveEnvScoped(lifecycle, env));

            const deploymentYaml = `---
${Underpost.deploy
  .deploymentYamlPartsFactory({
    deployId: instanceDeployId,
    env,
    suffix: targetTraffic,
    resources: Underpost.deploy.resourcesFactory(options),
    replicas: replicasById[id],
    image,
    namespace,
    volumes,
    cmd: resolvedCmd,
    lifecycle: lifecycleForManifest,
    readinessProbe: Underpost.deploy.requiredReadinessProbeFactory({
      probe: resolveEnvScoped(readinessProbe, env),
      port: toPort,
    }),
    livenessProbe: resolveEnvScoped(livenessProbe, env),
    containerPort: toPort,
    imagePullPolicy: options.imagePullPolicy || lifecycleImagePullPolicy,
    // The pod is pinned in the manifest of its only rollout: its volumes are on this node.
    scheduling: Underpost.namespace.podScheduling({
      resource: 'workloads',
      environment: env,
      node: options.nodeName,
      nodes: descriptor?.cluster.nodes,
    }),
    environment: descriptor
      ? {
          secret: descriptor.configuration.secrets[id].name,
          identity: instancePodIdentity(descriptor, id),
        }
      : undefined,
  })
  .replace('{{ports}}', buildKindPorts(fromPort, toPort))}
`;
            shellExec(
              `${KUBECTL_SERVER_SIDE_APPLY} -f - -n ${namespace} <<'EOF'
${deploymentYaml}
EOF
`,
              { disableLog: true },
            );
            // An instance runs a bare binary: Kubernetes readiness is its running signal.
            const { ready } = await Underpost.monitor.monitorReadyRunner(
              instanceDeployId,
              env,
              targetTraffic,
              ignorePods,
              namespace,
              { readyGate: 'kubernetes', statusTransport: 'exec' },
            );
            if (!ready) throw new Error(`${instanceDeployId} ${targetTraffic} did not become ready in time`);
          });

        await Underpost.deployment.verify(deploymentId, { state: 'ready' });
        // A rollout that proved its fallback already routes the colour it deployed. A production deployment stops at
        // `ready`: its promotion is a separate step (`instance-promote --deployment`).
        promoting = true;
        if (!prePromoted && !descriptor) await promoteFamily(plan, input, operation);
        if (made || prePromoted) await Underpost.deployment.record(deploymentId, { state: 'promoted' });
        if (made) await Underpost.deployment.record(deploymentId, { state: 'verified' });
        if (options.etcHosts) logger.info(etcHostFactory(plan.hosts).renderHosts);
        const result = descriptor && !prePromoted ? 'ready' : 'promoted';
        const summary = { ...plan.summary, deployment: deploymentId, result };
        return { ...summary, dryRun: false, summary };
      } catch (error) {
        if (made && OPEN_STATES.includes(await closeDeployment(made, { promoting, error })))
          error.operationState = 'recovery-required';
        throw error;
      }
    },
  );
};

export { deployInstances, instanceRolloutPlan };
