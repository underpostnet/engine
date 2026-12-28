/**
 * The stop of deployment colours: their Deployments and Services, never their routes. A stop of a deployment or of an
 * instance family takes the rollout lock of the deployment, then plans and deletes with its record. A stop of literal
 * Deployment names names no target: it takes no lock.
 * @module packages/underpost-cli/src/server/rollout/workload-stop.js
 * @namespace WorkloadStop
 */

import { loggerFactory } from '@underpostnet/runtime/logging';
import { colourServiceName } from '@underpostnet/runtime/service-dns';
import { shellExec } from '../runtime/process.js';
import { loadConfInstances, selectConfInstances, stopPlanFactory } from '../runtime/conf.js';
import { rolloutLockName, withRolloutOperation } from './operation.js';
import { unreservedSnapshot } from './scope.js';
import Underpost from '../../index.js';

const logger = loggerFactory(import.meta);

/**
 * Stops the colours a plan selects. With no `traffic`, the plan selects the colour that does not serve. A stop of the
 * serving colour is warned about: its routes stay published with no backend. `dryRun` prints the plan only.
 * @param {object} params
 * @param {string[]} [params.names] - Literal Deployment names; they replace every other selection.
 * @param {string} [params.deployId]
 * @param {string} [params.instanceId]
 * @param {string} [params.traffic] - The colour to stop.
 * @param {string} params.env
 * @param {string} params.namespace
 * @param {string} [params.hosts] - The host that reads the live colour of a deployment with no host of its own.
 * @param {object} params.options - The scope options of the routing provider.
 * @param {boolean} [params.dryRun]
 * @returns {Promise<{planned: string[], stopped: string[], absent: string[], serving: string[], dryRun: boolean,
 *   operationId?: string}>}
 * @memberof WorkloadStop
 */
const stopWorkloads = async ({
  names = [],
  deployId = '',
  instanceId = '',
  traffic = '',
  env,
  namespace,
  hosts = '',
  options,
  dryRun = false,
}) => {
  if (dryRun)
    return {
      ...stopPlan({ names, deployId, instanceId, traffic, env, namespace, hosts, options }),
      stopped: [],
      absent: [],
      ...unreservedSnapshot(),
      dryRun: true,
    };
  if (names.length) return deleteWorkloads(stopPlan({ names, env, namespace, options }), namespace, null);
  return withRolloutOperation(
    {
      runner: 'stop',
      deployId: instanceId ? `${deployId}-${instanceId}` : deployId,
      env,
      plan: { runner: 'stop', deployId, instanceId, traffic, env },
      scopes: [rolloutLockName(deployId, env)],
    },
    async (operation) => {
      const plan = stopPlan({ deployId, instanceId, traffic, env, namespace, hosts, options });
      operation.plan({ runner: 'stop', ...plan });
      const result = await deleteWorkloads(plan, namespace, operation);
      return { ...result, operationId: operation.operationId, summary: { runner: 'stop', stopped: result.stopped } };
    },
  );
};

/** The Deployments a stop selects, and the ones of them that serve. It reads the routes and changes nothing. */
const stopPlan = ({
  names = [],
  deployId = '',
  instanceId = '',
  traffic = '',
  env,
  namespace,
  hosts = '',
  options,
}) => {
  const gatewayApi = Underpost.ingress.provider({ environment: env, options }) === 'gateway-api';
  // The plan and the serving check read the same live colour once.
  const liveTraffic = {};
  const liveTrafficOf = (target) => {
    if (liveTraffic[target.id] === undefined)
      liveTraffic[target.id] =
        Underpost.deploy.getCurrentTraffic(target.id, { hostTest: target.host || hosts, namespace, env, gatewayApi }) ||
        '';
    return liveTraffic[target.id];
  };
  const { deployments, error } = stopPlanFactory({
    path: names.join(','),
    deployId,
    instanceId,
    traffic,
    env,
    instancesFor: (id) => selectConfInstances(loadConfInstances(deployId), id),
    liveTrafficOf,
  });
  if (error) throw Object.assign(new Error(error), { expected: true });
  const planned = deployments.map((target) => target.deployment);
  const serving = deployments
    .filter((target) => target.kind !== 'literal' && target.colour === liveTrafficOf(target))
    .map((target) => target.deployment);
  return {
    planned,
    serving,
    services: deployments.map((target) =>
      // An orphan Service outlives its Deployment and resolves to no endpoints: it goes too.
      target.colour ? colourServiceName(target.id, env, target.colour) : `${target.deployment}-service`,
    ),
  };
};

/** Deletes the Deployments and Services of a stop plan, as one stage of its operation when it has one. */
const deleteWorkloads = async ({ planned, serving, services }, namespace, operation) => {
  const deployedNames = Underpost.kubectl.get('', 'deployment', namespace).map((entry) => entry.NAME);
  const stopped = planned.filter((name) => deployedNames.includes(name));
  const remove = async () =>
    planned.forEach((deployment, index) => {
      shellExec(`kubectl delete deployment ${deployment} -n ${namespace} --ignore-not-found`);
      shellExec(`kubectl delete svc ${services[index]} -n ${namespace} --ignore-not-found`);
    });
  if (operation) await operation.stage('delete', remove);
  else await remove();
  if (serving.length > 0)
    logger.warn('Stopped the serving colour; those routes stay published and now have no backend', {
      deployments: serving,
    });
  const absent = planned.filter((name) => !stopped.includes(name));
  logger.info('Stop complete', { namespace, stopped, absent });
  return { planned, stopped, absent, serving, dryRun: false };
};

export { stopWorkloads };
