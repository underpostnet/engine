/**
 * The traffic promotion of the instances of a deployment: it routes an instance family, or one instance, to the colour
 * the caller or a deployment descriptor names. It never selects a colour. Every host an instance shares is rendered
 * from all its instances, so a promotion keeps each sibling route. The promotion takes the rollout lock of the
 * deployment first: that one lock serializes the parent workload, every instance family and every host route they
 * share. Under it, the whole desired state is built and checked before the first change, and a promotion that stops
 * puts back the routes, the host blocks and the selectors it found.
 * @module packages/underpost-cli/src/server/rollout/instance-promotion.js
 * @namespace InstancePromotion
 */

import crypto from 'node:crypto';
import fs from 'fs-extra';
import nodePath from 'node:path';
import { loadConfServerJson } from '@underpostnet/runtime/config';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { colourServiceName } from '@underpostnet/runtime/service-dns';
import {
  hostRenderInstancesFactory,
  instanceHttpRouteRulesFactory,
  instanceInterceptStatusesFactory,
  instancePortFactory,
  instanceProxyRoutesFactory,
} from '../runtime/conf.js';
import {
  hostServerConfFactory,
  installGatewayConf,
  readHostInstanceRegistry,
  writeHostInstanceRegistry,
  writeHostServerConf,
} from '../network/underpost-gateway.js';
import { readDescriptor } from '../release/deployment-descriptor.js';
import { shellExec } from '../runtime/process.js';
import { unreadableReason } from './deploy-state.js';
import { openOperationRecords, rolloutLockName, withRolloutOperation } from './operation.js';
import { helperOptionsFactory, liveField, refusal, selectedInstancesFactory, unreservedSnapshot } from './scope.js';
import Underpost from '../../index.js';

const logger = loggerFactory(import.meta);

const digestOf = (text) => `sha256:${crypto.createHash('sha256').update(`${text}`).digest('hex')}`;

/** The key of the operation records of an instance family: the records of a family never block its deployment. */
const familyKey = (deployId, instanceId) => `${deployId}-${instanceId}`;

/**
 * The target of an instance promotion: the deployment, the environment, the selection and the colour of each instance.
 * A descriptor names them all; else the caller names one colour, or the use case that started this one names a colour
 * for each instance in its context.
 * @param {object} input - A result of `instancePromoteInputFactory`.
 * @param {{targetTrafficById?: Object<string, string>}} [context]
 * @returns {object}
 * @memberof InstancePromotion
 */
const instancePromotionTarget = (input, context = {}) => {
  if (input.mode !== 'deployment')
    return {
      deployId: input.deployId,
      env: input.env,
      instanceId: input.instanceId,
      instanceOnly: input.instanceOnly,
      trafficOf: (id) => context.targetTrafficById?.[id] ?? input.traffic,
      descriptor: null,
    };
  const descriptor = readDescriptor(input.deployment);
  const { deploymentId, env } = descriptor;
  if (descriptor.component?.kind !== 'instance')
    throw refusal(`Deployment ${deploymentId} deploys no instance family: promote it with promote`);
  const { workload: deployId, family } = descriptor.component;
  if ((input.deployId && input.deployId !== deployId) || (input.env && input.env !== env))
    throw refusal(
      `Deployment ${deploymentId} is ${deployId} ${env}, not ${input.deployId || deployId} ${input.env || env}`,
    );
  const side = input.rollback ? 'previous' : 'candidate';
  const colours = Object.entries(descriptor.rollout?.instances ?? {});
  if (!colours.length || colours.some(([, colour]) => !colour[side]))
    throw refusal(`Deployment ${deploymentId} names no ${side} colour of each instance`);
  const targetTrafficById = Object.fromEntries(colours.map(([instance, colour]) => [instance, colour[side]]));
  return {
    deployId,
    env,
    instanceId: input.instanceId || family,
    instanceOnly: input.instanceOnly,
    trafficOf: (id) => targetTrafficById[id],
    descriptor,
  };
};

/** Refuses a host render with an instance of another host, with no path or port, or with two instances on one path. */
const assertHostRender = (host, instances, env) => {
  for (const instance of instances) {
    if (instance.host !== host) throw refusal(`${instance.id} is on ${instance.host}, not on ${host}`);
    if (!`${instance.path ?? ''}`.startsWith('/')) throw refusal(`${instance.id} of ${host} has no route path`);
    if (!instancePortFactory({ instance, env })) throw refusal(`${instance.id} of ${host} has no ${env} port`);
  }
  const paths = instances.map((instance) => instance.path);
  const repeated = paths.filter((path, index) => paths.indexOf(path) !== index);
  if (repeated.length) throw refusal(`${host} has two instances on ${[...new Set(repeated)].join(', ')}`);
};

/**
 * Reads the target and builds the whole desired state: the colour of each instance of each host, and the server block
 * and the route object of each host. It changes nothing.
 * @param {object} target - A result of {@link instancePromotionTarget}.
 * @param {object} input
 * @param {{checkpoint?: string, operation?: object}} [context] - `checkpoint: 'no-backend'` publishes the routes of
 *   instances that have no workload yet. `operation`: the operation the plan runs in; its own record is not a stop.
 * @returns {object} The plan: `action` is `none` when every selected instance already serves its colour.
 * @memberof InstancePromotion
 */
const instancePromotionPlan = (target, input, context = {}) => {
  const { deployId, env, instanceId, instanceOnly, descriptor } = target;
  const { declared, selected } = selectedInstancesFactory({ deployId, instanceId, instanceOnly });
  const options = helperOptionsFactory(input.scope, env, deployId);
  const namespace = Underpost.namespace.of('workloads', { options });
  const unreadable = unreadableReason(namespace);
  if (unreadable)
    throw refusal(`The state of ${deployId} ${env} is unknown: the cluster gives no answer: ${unreadable}`);
  const family = familyKey(deployId, instanceId);
  const stopped = openOperationRecords(family, env).filter(
    ({ operationId }) => operationId !== context.operation?.operationId,
  );
  if (stopped.length && !input.recover)
    throw refusal(
      `${deployId}/${instanceId} ${env} is inconsistent: ` +
        `${stopped.map(({ operationId, state }) => `operation ${operationId} stopped as ${state}`).join('; ')}. ` +
        'Examine its routes, then promote it with --recover.',
    );

  // A route object is named after its host, so every instance of a host shares one. Each host is rendered from all
  // its instances: the selected ones take their target colour, the others keep the colour they serve. An instance
  // the configuration no longer declares keeps its route while its Deployment exists.
  const promotedIds = new Set(selected.map((instance) => instance.id));
  const hosts = [...new Set(selected.map((instance) => instance.host))];
  const gatewayConfDir = Underpost.deploy.gatewayConfDirFactory({ deployId, env });
  const deployedNames = Underpost.kubectl.get('', 'deployment', namespace).map((entry) => entry.NAME);
  const instancesByHost = Object.fromEntries(
    hosts.map((host) => [
      host,
      hostRenderInstancesFactory({
        declared: declared.filter((instance) => instance.host === host),
        preserved: readHostInstanceRegistry({ confDir: gatewayConfDir, host }),
        isDeployed: (instance) => deployedNames.some((name) => name.startsWith(`${deployId}-${instance.id}-${env}-`)),
      }),
    ]),
  );
  const affected = hosts.flatMap((host) => instancesByHost[host]);
  const trafficById = {};
  const currentTrafficById = {};
  for (const instance of affected) {
    const currentTraffic =
      Underpost.deploy.getCurrentTraffic(`${deployId}-${instance.id}`, {
        hostTest: instance.host,
        namespace,
        env,
        gatewayApi: options.gatewayApi,
      }) || '';
    currentTrafficById[instance.id] = currentTraffic;
    if (!promotedIds.has(instance.id)) {
      trafficById[instance.id] = currentTraffic || 'blue';
      continue;
    }
    const traffic = target.trafficOf(instance.id);
    if (!traffic)
      throw refusal(
        descriptor
          ? `Deployment ${descriptor.deploymentId} names no colour of ${instance.id}`
          : `${deployId}/${instance.id} has no colour to route to`,
      );
    trafficById[instance.id] = traffic;
  }
  const serves = (instance) =>
    currentTrafficById[instance.id] === trafficById[instance.id] &&
    Underpost.deploy.serviceHasReadyEndpoints({
      service: Underpost.deploy.trafficServiceNameFactory({ deployId: `${deployId}-${instance.id}`, env }),
      namespace,
    });

  // Instance routes attach to the Gateway of the deployment: a Gateway for each instance host contends with it for
  // the merged listener of each port.
  const gatewayName = Underpost.ingress.gatewayNameFactory({ deployId, env });
  const routeKind = options.gatewayApi ? 'httproute' : 'httpproxy';
  if (options.gatewayApi && !liveField(`gateway ${gatewayName}`, namespace, '{.metadata.name}'))
    throw refusal(`Gateway ${gatewayName} is absent: deploy ${deployId} ${env} before its instances`);
  const render = Object.fromEntries(
    hosts.map((host) => {
      const hostInstances = instancesByHost[host];
      assertHostRender(host, hostInstances, env);
      return [
        host,
        {
          instances: hostInstances,
          // Each variant of the host is one proxied sub-path of the shared gateway; the edge serves a redirect itself.
          serverConf: options.gatewayApi
            ? hostServerConfFactory({
                host,
                namespace,
                clusterDomain: Underpost.namespace.cluster({ options }).clusterDomain,
                routes: hostInstances
                  .filter(({ redirect }) => !redirect)
                  .map((instance) => ({
                    path: instance.path,
                    upstream: `${Underpost.deploy.trafficServiceNameFactory({
                      deployId: `${deployId}-${instance.id}`,
                      env,
                    })}:${instancePortFactory({ instance, env })}`,
                    statuses: instanceInterceptStatusesFactory(instance),
                    stripPrefix: Array.isArray(instance.pathRewritePolicy) && instance.pathRewritePolicy.length > 0,
                  })),
              })
            : '',
          route: options.gatewayApi
            ? Underpost.ingress.httpRouteYamlFactory({
                host,
                options,
                parentName: gatewayName,
                owner: gatewayName,
                rules: instanceHttpRouteRulesFactory({ deployId, instances: hostInstances, env, trafficById, options }),
              })
            : Underpost.ingress.baseProxyYamlFactory({ host, env, options }) +
              instanceProxyRoutesFactory({ deployId, instances: hostInstances, env, trafficById }),
        },
      ];
    }),
  );
  // A host is published when its server block, its registry and its route object are the ones of this plan.
  const published = (host) => {
    const { instances: hostInstances, serverConf, route } = render[host];
    const block = nodePath.join(gatewayConfDir, `${host}.conf`);
    const registered = readHostInstanceRegistry({ confDir: gatewayConfDir, host }).map(({ id }) => id);
    return (
      (fs.existsSync(block) ? fs.readFileSync(block, 'utf8') : '') === serverConf &&
      registered.join() === hostInstances.map(({ id }) => id).join() &&
      shellExec(`kubectl diff -f - -n ${namespace} <<'EOF'\n${route}\nEOF\n`, {
        silent: true,
        silentOnError: true,
        disableLog: true,
      })?.code === 0
    );
  };
  // A family is routed again when an operation of it stopped, or when a route differs, even to the colour it serves.
  const action = context.checkpoint
    ? 'publish'
    : !stopped.length && selected.every(serves) && hosts.every(published)
      ? 'none'
      : 'switch';
  return {
    deployId,
    env,
    instanceId,
    family,
    namespace,
    options,
    gatewayConfDir,
    selected,
    affected,
    hosts,
    render,
    trafficById,
    currentTrafficById,
    action,
    descriptor,
    summary: {
      runner: 'instance-promote',
      deployId,
      instanceId,
      env,
      namespace,
      action,
      deployment: descriptor?.deploymentId ?? '',
      instances: Object.fromEntries(
        affected.map((instance) => [
          instance.id,
          {
            host: instance.host,
            path: instance.path,
            selected: promotedIds.has(instance.id),
            from: currentTrafficById[instance.id],
            to: trafficById[instance.id],
          },
        ]),
      ),
      hosts: Object.fromEntries(
        hosts.map((host) => [
          host,
          {
            instances: render[host].instances.map((instance) => instance.id),
            serverBlock: digestOf(render[host].serverConf),
            route: digestOf(render[host].route),
            registry: digestOf(JSON.stringify(readHostInstanceRegistry({ confDir: gatewayConfDir, host }))),
            liveRoute: liveField(`${routeKind} ${host}`, namespace, '{.metadata.resourceVersion}'),
          },
        ]),
      ),
    },
  };
};

/** The route object of a host as the cluster holds it, without the fields the cluster writes; null when absent. */
const liveRouteOf = (kind, host, namespace) => {
  const text = `${
    shellExec(`kubectl get ${kind} ${host} -n ${namespace} --ignore-not-found -o json`, {
      stdout: true,
      silent: true,
      silentOnError: true,
      disableLog: true,
    }) || ''
  }`.trim();
  if (!text) return null;
  const { apiVersion, kind: objectKind, metadata, spec } = JSON.parse(text);
  const { name, labels, ownerReferences } = metadata;
  return { apiVersion, kind: objectKind, metadata: { name, namespace, labels, ownerReferences }, spec };
};

const applyRoute = (manifest, namespace) =>
  shellExec(
    `kubectl apply -f - -n ${namespace} <<'EOF'
${manifest}
EOF
`,
    { disableLog: true },
  );

const trafficService = (plan, instance, traffic) =>
  Underpost.deploy.applyTrafficService({
    deployId: `${plan.deployId}-${instance.id}`,
    env: plan.env,
    traffic,
    namespace: plan.namespace,
    fromPort: instancePortFactory({ instance, env: plan.env }),
    toPort: instancePortFactory({ instance, env: plan.env, container: true }),
  });

/** What the promotion replaces: the route object, the server block and the registry of each host. */
const snapshotOf = (plan) => {
  const kind = plan.options.gatewayApi ? 'httproute' : 'httpproxy';
  return Object.fromEntries(
    plan.hosts.map((host) => {
      const block = nodePath.join(plan.gatewayConfDir, `${host}.conf`);
      return [
        host,
        {
          route: liveRouteOf(kind, host, plan.namespace),
          serverConf: fs.existsSync(block) ? fs.readFileSync(block, 'utf8') : '',
          registry: readHostInstanceRegistry({ confDir: plan.gatewayConfDir, host }),
        },
      ];
    }),
  );
};

/** Whether the route object of a host is accepted: an HTTPRoute by its Gateway, an HTTPProxy as valid. */
const routeAccepted = (plan, host) => {
  const [kind, jsonPath, accepted] = plan.options.gatewayApi
    ? ['httproute', '{.status.parents[*].conditions[?(@.type=="Accepted")].status}', 'True']
    : ['httpproxy', '{.status.currentStatus}', 'valid'];
  for (let attempt = 0; attempt < 30; attempt++) {
    const status = liveField(`${kind} ${host}`, plan.namespace, jsonPath);
    if (status && status.split(/\s+/).every((value) => value === accepted)) return true;
    shellExec('sleep 2', { silent: true, disableLog: true });
  }
  return false;
};

/**
 * Puts back what a stopped promotion replaced: the server blocks, the route objects and the registry of each host, and
 * the selector of each selected instance that served a colour. A host that had no route keeps the new one.
 * @returns {Promise<'rolled-back'|'recovery-required'>}
 */
const restore = async (operation, plan, previous) => {
  try {
    await operation.stage('restore', async () => {
      for (const host of plan.hosts) {
        const { route, serverConf, registry } = previous[host];
        writeHostServerConf({ confDir: plan.gatewayConfDir, host, conf: serverConf });
        if (route) applyRoute(JSON.stringify(route), plan.namespace);
        writeHostInstanceRegistry({ confDir: plan.gatewayConfDir, host, instances: registry });
      }
      if (plan.options.gatewayApi)
        installGatewayConf({
          hostRoot: Underpost.deploy.underpostGatewayRootFactory(plan.options),
          confSourceDir: plan.gatewayConfDir,
          namespace: Underpost.namespace.of('platform', { options: plan.options }),
        });
      for (const instance of plan.selected)
        if (plan.currentTrafficById[instance.id]) trafficService(plan, instance, plan.currentTrafficById[instance.id]);
    });
    const refused = plan.hosts.filter((host) => previous[host].route && !routeAccepted(plan, host));
    if (refused.length) throw new Error(`the restored route of ${refused.join(', ')} is not accepted`);
    return 'rolled-back';
  } catch (error) {
    logger.error(`${plan.deployId}/${plan.instanceId} ${plan.env} did not return to its routes`, error.message);
    return 'recovery-required';
  }
};

/**
 * Promotes the instances of an input. `dryRun` returns a plan that reserves nothing and changes nothing. Else the
 * promotion takes the rollout lock of the deployment, then plans and runs with its record; a plan with no change
 * returns `already-serving`.
 * @param {object} input - A result of `instancePromoteInputFactory`.
 * @param {object} [context] - What the use case that starts this one gives it; never an option of a command.
 * @param {Object<string, string>} [context.targetTrafficById] - The colour of each instance.
 * @param {string} [context.checkpoint] - `no-backend`: publish the routes before any workload, with no readiness.
 * @param {object} [context.operation] - The operation of the caller.
 * @returns {Promise<object>} The summary of the plan with its `result`.
 * @memberof InstancePromotion
 */
const promoteInstances = async (input, context = {}) => {
  const target = instancePromotionTarget(input, context);
  if (input.dryRun) {
    const plan = instancePromotionPlan(target, input, context);
    return {
      ...plan.summary,
      ...unreservedSnapshot(),
      dryRun: true,
      result: plan.action === 'none' ? 'already-serving' : 'planned',
    };
  }
  const checkpoint = context.checkpoint === 'no-backend';

  return withRolloutOperation(
    {
      runner: 'instance-promote',
      deployId: familyKey(target.deployId, target.instanceId),
      env: target.env,
      plan: { runner: 'instance-promote', deployId: target.deployId, instanceId: target.instanceId, env: target.env },
      scopes: [rolloutLockName(target.deployId, target.env)],
      recover: input.recover,
      held: context.operation,
    },
    async (operation) => {
      const plan = instancePromotionPlan(target, input, { ...context, operation });
      if (!context.operation) operation.plan(plan.summary);
      const ended = (result) => ({ ...plan.summary, dryRun: false, result, summary: { ...plan.summary, result } });
      if (plan.action === 'none') return ended('already-serving');
      const { deployId, env, namespace, options, gatewayConfDir } = plan;
      const promoted = plan.selected;

      // Readiness is the gate of a promotion. The no-backend checkpoint proves the fallback of a selector with no
      // endpoint, before a workload exists.
      if (checkpoint) operation.skip('readiness', 'the no-backend checkpoint publishes routes before any workload');
      else
        await operation.stage(
          'readiness',
          async () => {
            for (const instance of promoted) {
              const colour = plan.trafficById[instance.id];
              const instanceDeployId = `${deployId}-${instance.id}`;
              if (
                !Underpost.deploy.awaitDeploymentReady({
                  deployment: `${instanceDeployId}-${env}-${colour}`,
                  namespace,
                }) ||
                !Underpost.deploy.awaitServiceEndpoints({
                  service: colourServiceName(instanceDeployId, env, colour),
                  namespace,
                })
              )
                throw new Error(`Refusing to promote ${instance.id} to unready colour ${colour}`);
            }
          },
          { mutates: false },
        );

      const previous = snapshotOf(plan);
      const bootstrapTrafficById = {};
      try {
        // One stable Service for each instance, on the colour that serves now. The routes and the fallback blocks
        // move to it with no change of traffic; the selectors move to their targets after every host converged.
        await operation.stage('services', async () => {
          for (const instance of plan.affected) {
            const currentTraffic = plan.currentTrafficById[instance.id];
            const currentReady =
              !!currentTraffic &&
              Underpost.deploy.serviceHasReadyEndpoints({
                service: colourServiceName(`${deployId}-${instance.id}`, env, currentTraffic),
                namespace,
              });
            bootstrapTrafficById[instance.id] = currentReady ? currentTraffic : plan.trafficById[instance.id];
            trafficService(plan, instance, bootstrapTrafficById[instance.id]);
          }
        });

        const platform = Underpost.namespace.of('platform', { options });
        for (const host of plan.hosts)
          await operation.stage(`route ${host}`, async () => {
            const { instances, serverConf, route } = plan.render[host];
            if (options.gatewayApi) {
              writeHostServerConf({ confDir: gatewayConfDir, host, conf: serverConf });
              // The route sends each intercepted path to the shared gateway: its host block loads first.
              installGatewayConf({
                hostRoot: Underpost.deploy.underpostGatewayRootFactory(options),
                confSourceDir: gatewayConfDir,
                namespace: platform,
              });
              // The Gateway and the policy of a host of its own contend for the merged listener.
              for (const name of [`Gateway ${host}`, `ClientTrafficPolicy ${host}-http3`])
                shellExec(`kubectl delete ${name} --namespace ${namespace} --ignore-not-found`, { silent: true });
            }
            // `apply` replaces the route object in one transition: the host always has a route.
            applyRoute(route, namespace);
            writeHostInstanceRegistry({ confDir: gatewayConfDir, host, instances });
          });

        // The shared front answers a host from the data plane that has its route: tell it the hosts of this one.
        await operation.stage('ingress', async () => {
          if (!Underpost.cluster.refreshUnderpostIngress({ namespace: platform, options })) return;
          Underpost.ingress.removeInactiveHostRoutes({ hosts: plan.hosts, gatewayApi: options.gatewayApi, namespace });
          Underpost.cluster.refreshUnderpostIngress({ namespace: platform, options });
        });

        if (checkpoint) operation.skip('selectors', 'no workload exists to select');
        else
          await operation.stage('selectors', async () => {
            for (const instance of promoted) {
              const colour = plan.trafficById[instance.id];
              if (colour !== bootstrapTrafficById[instance.id]) trafficService(plan, instance, colour);
              const service = Underpost.deploy.trafficServiceNameFactory({
                deployId: `${deployId}-${instance.id}`,
                env,
              });
              if (!Underpost.deploy.awaitServiceEndpoints({ service, namespace }))
                throw new Error(`Traffic Service ${service} never became ready on ${colour}`);
            }
          });
        // The gRPC Service of the deployment follows the colour the deployment serves.
        await operation.stage('grpc', async () => {
          const parentTraffic = Underpost.deploy.getCurrentTraffic(deployId, { namespace, env }) || 'blue';
          const grpcServicePath = Underpost.deploy.buildGrpcServiceManifest({
            deployId,
            env,
            confServer: loadConfServerJson(`./engine-private/conf/${deployId}/conf.server.json`),
            namespace,
            traffic: parentTraffic,
          });
          if (grpcServicePath) shellExec(`kubectl apply -f ${grpcServicePath} -n ${namespace}`);
        });

        await operation.stage(
          'verify',
          async () => {
            const refused = plan.hosts.filter((host) => !routeAccepted(plan, host));
            if (refused.length) throw new Error(`The route of ${refused.join(', ')} is not accepted`);
          },
          { mutates: false },
        );
      } catch (error) {
        throw Object.assign(error, { operationState: await restore(operation, plan, previous) });
      }

      const members = Object.keys(plan.descriptor?.rollout?.instances ?? {});
      if (plan.descriptor && !input.rollback && members.every((id) => promoted.some((instance) => instance.id === id)))
        await Underpost.deployment.record(plan.descriptor.deploymentId, { state: 'promoted' });
      return ended(checkpoint ? 'published' : 'promoted');
    },
  );
};

export { instancePromotionPlan, instancePromotionTarget, promoteInstances };
