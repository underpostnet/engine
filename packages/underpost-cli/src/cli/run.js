/**
 * The `run` command: one runner per deployment lifecycle operation. Each runner parses its input with its contract
 * ({@link module:packages/underpost-cli/src/server/rollout/runner-input.js}), calls one use case and prints its result.
 * @module packages/underpost-cli/src/cli/run.js
 * @namespace UnderpostRun
 */

import { actionInitLog, loggerFactory } from '@underpostnet/runtime/logging';
import { cli, activeExecutionTarget } from '../server/build/execution.js';
import { dispatchDeployment, dispatchReport } from '../server/release/deployment-dispatch.js';
import { configuredDeployIds } from '../server/release/deployment-target.js';
import { deployTemplate } from '../server/release/template-deploy.js';
import { assertDeployState, observeDeployState } from '../server/rollout/deploy-state.js';
import { syncDeployment } from '../server/rollout/deploy-sync.js';
import { promoteInstances } from '../server/rollout/instance-promotion.js';
import { deployInstances } from '../server/rollout/instance-rollout.js';
import { buildInstanceImage, renderInstanceManifests } from '../server/rollout/instance-manifest.js';
import { redeployDeployment } from '../server/rollout/redeploy.js';
import {
  assertDeployment,
  declaredReplicas,
  helperOptionsFactory,
  instanceFamilyTargets,
} from '../server/rollout/scope.js';
import { promoteTraffic } from '../server/rollout/traffic-promotion.js';
import { stopWorkloads } from '../server/rollout/workload-stop.js';
import { bootstrapCluster } from '../server/cluster/bootstrap.js';
import { syncSourcePair } from '../server/git/source-pair.js';
import { runClusterJob } from '../server/ops/cluster-job.js';
import { forwardPorts, startPathProxy } from '../server/ops/port-forward.js';
import { TRAFFIC_PROBE_DEFAULTS, reportTraffic } from '../server/ops/traffic-report.js';
import { clusterTypeFactory } from '../server/runtime/conf.js';
import {
  RUNNER_INPUTS,
  deployInputFactory,
  deployStateInputFactory,
  instanceInputFactory,
  instancePromoteInputFactory,
  promoteInputFactory,
  runnerInputFactory,
  sshDeployInputFactory,
  syncInputFactory,
  templateDeployInputFactory,
} from '../server/rollout/runner-input.js';
import Underpost from '../index.js';

const logger = loggerFactory(import.meta);

const refusal = (message) => Object.assign(new Error(message), { expected: true });

/**
 * The options of `argv` that occur more than once.
 * @param {string[]} argv - The arguments of the process.
 * @returns {string[]} Each repeated `--flag`, once.
 */
const repeatedFlags = (argv = []) => {
  const end = argv.indexOf('--');
  const flags = (end < 0 ? argv : argv.slice(0, end))
    .filter((token) => `${token}`.startsWith('--'))
    .map((token) => `${token}`.split('=')[0]);
  return [...new Set(flags.filter((flag, index) => flags.indexOf(flag) !== index))];
};

/** Prints the result of a runner: one JSON document on stdout with `--json`, else its lines. */
const reportResult = (input, result, lines) => {
  if (input.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else console.log(lines().join('\n'));
  return result;
};

/** The options of a given input that are not the named decisions of its runner. */
const scopeWithout = (given, names) =>
  Object.fromEntries(Object.entries(given).filter(([name]) => !['path', ...names].includes(name)));

/** The Kubernetes distribution an input names, or `kind`. */
const clusterOf = (given) => clusterTypeFactory(given);

/**
 * @class UnderpostRun
 * @description The runners of the deployment lifecycle. Each runner takes its contract input only.
 * @memberof UnderpostRun
 */
class UnderpostRun {
  /**
   * @static
   * @description The runners, by name.
   * @type {Object<string, (path: string, options: object) => Promise<*>>}
   * @memberof UnderpostRun
   */
  static RUNNERS = {
    /**
     * @method deploy-state
     * @description Reads the state of one deployment in one environment and checks that it takes an operation. A
     * stopped rollout of one of its instance families blocks it too. It changes nothing. The policy is
     * {@link module:packages/underpost-cli/src/server/rollout/deploy-state.js}.
     * @memberof UnderpostRun
     */
    'deploy-state': async (path = '', options = {}) => {
      const input = deployStateInputFactory({ path, options });
      const state = observeDeployState({
        deployId: assertDeployment(input.deployId),
        env: input.env,
        options: helperOptionsFactory(input.scope, input.env, input.deployId),
        families: instanceFamilyTargets(input.deployId),
      });
      let refused = '';
      try {
        assertDeployState(state, input.operation, { recover: input.recover });
      } catch (error) {
        if (!error.expected) throw error;
        refused = error.message;
      }
      reportResult(input, { ...state, operation: input.operation, permitted: !refused, refusal: refused }, () => [
        `${state.deployId} ${state.env}: ${state.state}${state.servingTraffic ? `, routes ${state.servingTraffic}` : ''}` +
          `${refused ? '' : `; ${input.operation} can run`}`,
      ]);
      if (refused) throw refusal(refused);
      return state;
    },

    /**
     * @method sync
     * @description Synchronizes one deployment in one environment: the host and the configuration, then the colour
     * that takes no traffic, its readiness and its promotion. The use case is
     * {@link module:packages/underpost-cli/src/server/rollout/deploy-sync.js}.
     * @memberof UnderpostRun
     */
    sync: async (path = '', options = {}) => {
      const input = syncInputFactory({ path, options });
      const result = await syncDeployment(input);
      return reportResult(input, result, () => [
        `sync ${result.deployId} ${result.env}: ${result.result}`,
        `Colour        ${result.live ? `${result.live} -> ` : ''}${result.deploys}, ${result.replicas} replicas`,
        ...(result.deployment ? [`Deployment    ${result.deployment}`] : []),
        ...(result.dryRun
          ? result.stages.map(({ name, skipped }) => `Stage         ${name}${skipped ? ` (skipped: ${skipped})` : ''}`)
          : []),
      ]);
    },

    /**
     * @method deploy
     * @description Reconciles the colour of one verified deployment with its descriptor. It builds nothing and
     * changes no route; `--restart` restarts a colour that already runs its deployment. The use case is
     * {@link module:packages/underpost-cli/src/server/rollout/redeploy.js}.
     * @memberof UnderpostRun
     */
    deploy: async (path = '', options = {}) => {
      const input = deployInputFactory({ path, options });
      const result = await redeployDeployment(input);
      return reportResult(input, result, () => [
        `deploy ${result.deployment} ${result.deployId} ${result.env}: ${result.result}`,
        `Colour        ${result.colour}${result.serves ? ' (serves)' : ''}, ${result.action}`,
        `Pods          ${result.replicas} (${result.replicasFrom})`,
        ...(result.dryRun ? ['Dry run: nothing was changed.'] : []),
      ]);
    },

    /**
     * @method promote
     * @description Routes a deployment to a colour, or to the colour of a deployment descriptor.
     * @memberof UnderpostRun
     */
    promote: async (path = '', options = {}) => {
      const input = promoteInputFactory({ path, options });
      const result = await promoteTraffic(input);
      return reportResult(input, result, () =>
        result.targets.map(
          (target) =>
            `promote ${target.deployId} ${target.env}: ${target.result} ${target.from || 'no colour'} -> ${target.to}`,
        ),
      );
    },

    /**
     * @method instance
     * @description Deploys the colour of a custom instance that takes no traffic, and routes it when it is ready.
     * @memberof UnderpostRun
     */
    instance: async (path = '', options = {}) => {
      const input = instanceInputFactory({ path, options });
      const result = await deployInstances(input);
      return reportResult(input, result, () => [
        `instance ${result.deployId}/${result.instanceId} ${result.env}: ${result.result}`,
        ...Object.entries(result.instances ?? {}).map(
          ([id, { host, path: route, live, deploys }]) =>
            `Deploy        ${id} ${host}${route} ${deploys}${live ? ` (${live} serves)` : ''}`,
        ),
        ...(result.instances ? [] : result.hosts.map((host) => `Host          ${host}`)),
      ]);
    },

    /**
     * @method instance-promote
     * @description Routes the instances of a host to their colours.
     * @memberof UnderpostRun
     */
    'instance-promote': async (path = '', options = {}) => {
      const input = instancePromoteInputFactory({ path, options });
      const result = await promoteInstances(input);
      return reportResult(input, result, () => [
        `instance-promote ${result.deployId}/${result.instanceId} ${result.env}: ${result.result}`,
        ...Object.entries(result.instances).map(
          ([id, { host, path: route, from, to, selected }]) =>
            `${selected ? 'Route' : 'Keep '}         ${id} ${host}${route} ${from || 'no colour'} -> ${to}`,
        ),
      ]);
    },

    /**
     * @method stop
     * @description Stops the colour of a deployment or an instance that takes no traffic, or the named colour, or the
     * literal Deployments of the positional path. Routes stay published.
     * @memberof UnderpostRun
     */
    stop: async (path = '', options = {}) => {
      const given = runnerInputFactory('stop', { path, options });
      const env = given.env || 'production';
      const result = await stopWorkloads({
        names: given.path ?? [],
        deployId: given.deployId,
        instanceId: given.instanceId,
        traffic: given.traffic,
        env,
        namespace: Underpost.namespace.of('workloads', { options: given }),
        hosts: given.hosts,
        options: scopeWithout(given, ['deployId', 'instanceId', 'traffic', 'hosts', 'dryRun', 'json']),
        dryRun: given.dryRun === true,
      });
      return reportResult(given, result, () => [
        `${result.dryRun ? 'Plan' : 'Stopped'}       ${(result.dryRun ? result.planned : result.stopped).join(', ') || 'nothing'}`,
        ...(result.serving.length ? [`Serving       ${result.serving.join(', ')} (routes keep no backend)`] : []),
        ...(result.dryRun ? ['Dry run: nothing was deleted.'] : []),
      ]);
    },

    /**
     * @method instance-build-manifest
     * @description Renders the manifests of a custom instance, or of every world of its family, into its project and
     * its private build. `--build` builds and loads the image of the project first. The render reads no cluster:
     * without `--replicas`, each manifest takes the pods the rollout profile of the deployment declares.
     * @memberof UnderpostRun
     */
    'instance-build-manifest': async (path = '', options = {}) => {
      const given = runnerInputFactory('instance-build-manifest', { path, options });
      const deployId = assertDeployment(given.deployId);
      const image = given.build
        ? buildInstanceImage({
            deployId,
            instanceId: given.instanceId,
            env: given.env,
            cluster: clusterOf(given),
            reset: given.reset === true,
          })
        : null;
      const result = await renderInstanceManifests({
        deployId,
        instanceId: given.instanceId,
        instanceOnly: given.instanceOnly === true,
        env: given.env,
        traffic: given.traffic || 'blue',
        replicas: given.replicas ?? (await declaredReplicas(deployId)),
        options: scopeWithout(given, ['deployId', 'instanceId', 'instanceOnly', 'env', 'traffic', 'replicas', 'build']),
      });
      return reportResult(given, { ...result, image }, () => [
        ...(image ? [`Image         ${image.image} (${image.cluster})`] : []),
        ...result.rendered.map(({ instanceId, path: dir }) => `Rendered      ${instanceId} ${dir}`),
        ...result.removed.map((dir) => `Removed       ${dir}`),
      ]);
    },

    /**
     * @method template-deploy
     * @description Publishes the default branch, publishes a development branch as a pull request, or runs a stored
     * plan mode of the release lifecycle. The use case is
     * {@link module:packages/underpost-cli/src/server/release/template-deploy.js}.
     * @memberof UnderpostRun
     */
    'template-deploy': async (path = '', options = {}) => deployTemplate(templateDeployInputFactory({ path, options })),

    /**
     * @method ssh-deploy
     * @description Dispatches the CD workflow of one deployment, which asks the control node for the plan of a private
     * release. It pushes, publishes and builds nothing. `--dry-run` prints the dispatch and sends nothing.
     * @memberof UnderpostRun
     */
    'ssh-deploy': async (path = '', options = {}) => {
      const input = sshDeployInputFactory({ path, options });
      if (!input.dryRun) actionInitLog();
      const result = await dispatchDeployment({ ...input, owner: process.env.GITHUB_USERNAME });
      console.log(dispatchReport(result).join('\n'));
      return result;
    },

    /**
     * @method pull
     * @description Brings the engine checkout of this node and its private checkout to the tip of their
     * repositories, then installs the engine. The positional path names the engine repository; the pair is derived
     * from it. `--branch` names the branch of both; the default branch of each otherwise. `--dry-run` reports what
     * each sync discards.
     * @memberof UnderpostRun
     */
    pull: async (path = '', options = {}) => {
      const given = runnerInputFactory('pull', { path, options });
      const { engine, enginePrivate } = Underpost.repo.enginePairFactory({
        engine: given.path ?? '',
        enginePrivate: given.repoEnginePrivate,
      });
      // In process: the global bin is linked at the checkout this replaces.
      const result = syncSourcePair({
        root: '/home/dd/engine',
        engine,
        enginePrivate,
        branch: given.branch,
        dryRun: given.dryRun === true,
      });
      return reportResult(given, result, () => [
        `Engine        ${engine}: ${result.engine.action} ${result.engine.revision}`,
        `Private       ${enginePrivate}: ${result.enginePrivate.action} ${result.enginePrivate.revision}`,
        result.installed ? 'Installed     npm install' : 'Dry run: nothing was replaced.',
      ]);
    },

    /**
     * @method cluster
     * @description Bootstraps the cluster of this host: the datastores the catalogs declare, the ingress stack, then
     * each deployment. It removes nothing. `--reset --confirm-reset <token>` removes the cluster runtime first and
     * runs no data operation. The use case is
     * {@link module:packages/underpost-cli/src/server/cluster/bootstrap.js}.
     * @memberof UnderpostRun
     */
    cluster: async (path = '', options = {}) => {
      const given = runnerInputFactory('cluster', { path, options });
      const deployList = (given.deployId ?? Underpost.namespace.deployments({ environment: given.env })).map(
        assertDeployment,
      );
      if (deployList.length === 0) throw refusal('cluster: no deployment in --deploy-id or the route table');
      const result = await bootstrapCluster({
        cli: cli('underpost', { local: true }),
        env: given.env,
        clusterType: clusterTypeFactory(given, 'kubeadm'),
        deployList,
        instanceIds: (given.instanceId ?? []).join(','),
        options: scopeWithout(given, [
          'env',
          'deployId',
          'instanceId',
          'reset',
          'confirmReset',
          'allowProductionReset',
          'resume',
          'dryRun',
          'json',
        ]),
        reset: given.reset === true,
        confirmReset: given.confirmReset,
        allowProduction: given.allowProductionReset === true,
        resume: given.resume,
        dryRun: given.dryRun === true,
      });
      return reportResult(given, result, () => [
        `cluster ${given.env}: ${result.plan.length} stages, plan ${result.planDigest}`,
        `Target        ${result.target.host} ${result.target.clusterType}, context ${result.target.context || 'none'}, ` +
          `cluster ${result.target.fingerprint || 'none'}`,
        `Namespaces    platform ${result.target.namespaces.platform}, workloads ${result.target.namespaces.workloads}`,
        ...result.plan.map(({ id, about, destructive, skip }) =>
          skip
            ? `Skip          ${id}: ${skip}`
            : `${result.skipped.includes(id) ? 'Done  ' : 'Stage '}        ${id}: ${about}${destructive ? ' (DESTRUCTIVE)' : ''}`,
        ),
        ...(result.reset
          ? [
              ...result.reset.removes.map((item) => `Removes       ${item}`),
              ...result.reset.keeps.map((item) => `Keeps         ${item}`),
              `Datastores    ${result.reset.datastores.join(', ')}`,
              `Data          ${result.reset.data}`,
              ...(result.reset.production ? [`Production    ${result.reset.production}`] : []),
              ...(result.dryRun ? [`Confirm       --confirm-reset ${result.reset.confirmReset}`] : []),
            ]
          : []),
        result.dryRun ? 'Dry run: nothing was changed.' : `Operation     ${result.operationId}`,
      ]);
    },

    /**
     * @method get-traffic
     * @description Reports the live colour of every routable deployment and probes its public URLs. Ctrl+C stops the
     * probes, prints what finished and exits 130. A cluster read that failed sets exit code 3.
     * @memberof UnderpostRun
     */
    'get-traffic': async (path = '', options = {}) => {
      const given = runnerInputFactory('get-traffic', { path, options });
      const controller = new AbortController();
      const cancel = () => controller.abort();
      process.once('SIGINT', cancel);
      let report;
      try {
        report = await reportTraffic({
          envs: given.env,
          hosts: given.path ?? [],
          deployList: given.deployId ?? configuredDeployIds(),
          namespace: Underpost.namespace.of('workloads', { options: given }),
          target: activeExecutionTarget(),
          json: given.json === true,
          probe: given.probe !== false,
          limits: {
            concurrency: given.probeConcurrency ?? TRAFFIC_PROBE_DEFAULTS.concurrency,
            timeoutSeconds: given.probeTimeout ?? TRAFFIC_PROBE_DEFAULTS.timeoutSeconds,
            maxProbes: given.maxProbes ?? 0,
            budgetSeconds: given.probeBudget ?? 0,
          },
          stableServiceOf: ({ deployId, env }) => Underpost.deploy.trafficServiceNameFactory({ deployId, env }),
          legacyRoutingTextOf: (host, routeObjectOf) =>
            Underpost.deploy.readHostRoutingInfo({
              host,
              options: given,
              routeObjectOf: (kind) => routeObjectOf(kind, host),
            }),
          signal: controller.signal,
        });
      } finally {
        process.removeListener('SIGINT', cancel);
      }
      reportResult(given, report, () => ['']);
      if (report.canceled) {
        process.stderr.write('get-traffic canceled: the report holds what finished before Ctrl+C.\n');
        process.exit(130);
      }
      if (report.inventory === 'partial') process.exitCode = 3;
      return report;
    },

    /**
     * @method expose
     * @description Forwards host ports to the Services that match the name fragments of the positional path, else to
     * the Pods that match. `--local-proxy` starts the development path proxy of `--deploy-id` in front of them.
     * @memberof UnderpostRun
     */
    expose: async (path = '', options = {}) => {
      const given = runnerInputFactory('expose', { path, options });
      if (!given.path) throw refusal(`expose: ${RUNNER_INPUTS.expose.usage}`);
      const plan = forwardPorts({
        fragments: given.path,
        namespace: Underpost.namespace.of('workloads', { options: given }),
        containerPorts: given.exposeContainerPorts,
        hostPorts: given.exposeHostPorts,
      });
      if (given.localProxy)
        startPathProxy({
          deployId: given.deployId || given.path[0],
          env: given.env || 'development',
          plan,
          tls: given.tls === true,
        });
      return plan;
    },

    /**
     * @method deploy-job
     * @description Replaces a one-off Pod or Job and waits for its status. The positional path is the script the
     * container runs, and the default volume path. `--dry-run` prints the manifest with its values redacted.
     * @memberof UnderpostRun
     */
    'deploy-job': async (path = '', options = {}) => {
      const given = runnerInputFactory('deploy-job', { path, options });
      const name = given.podName || 'deploy-job';
      return runClusterJob({
        name,
        namespace: Underpost.namespace.of('workloads', { options: given }),
        args: given.args ?? (given.path ? [given.path] : []),
        spec: {
          ...given,
          volumeMountPath: given.volumeMountPath || given.path || '',
          volumeHostPath: given.volumeHostPath || given.path || '',
        },
        monitor: {
          status: given.monitorStatus,
          kindType: given.monitorStatusKindType,
          deltaMs: given.monitorStatusDeltaMs,
          maxAttempts: given.monitorStatusMaxAttempts,
        },
        logs: given.logs === true,
        dryRun: given.dryRun === true,
      });
    },
  };

  static API = {
    /**
     * @method RUNNERS
     * @description The names of the runners.
     * @memberof UnderpostRun
     * @returns {string[]}
     */
    get RUNNERS() {
      return Object.keys(UnderpostRun.RUNNERS);
    },

    /**
     * @method callback
     * @description Runs one runner with the options the caller gives: an option at the default of this command is
     * not given. A refusal exits 3 with its message; any other error exits 1. With `--json`, stdout holds one document.
     * @param {string} runner - The name of the runner.
     * @param {string} path - The positional path.
     * @param {object} options - The options of the command.
     * @param {import('commander').Command} [command] - The command, whose raw arguments name each option given.
     * @memberof UnderpostRun
     * @returns {Promise<any>}
     */
    async callback(runner, path, options = {}, command) {
      // A JSON runner keeps stdout for its one document: the progress lines of its use case go to stderr.
      const print = console.log;
      if (options.json) console.log = console.error;
      try {
        if (!Object.hasOwn(UnderpostRun.RUNNERS, runner))
          throw refusal(`Runner not found: ${runner}. Runners: ${Object.keys(UnderpostRun.RUNNERS).join(', ')}`);
        const repeated = repeatedFlags(command?.parent?.rawArgs);
        if (repeated.length) throw refusal(`${runner} takes each option once: ${repeated.join(', ')}`);
        const given = Object.entries(options).filter(([name]) => command?.getOptionValueSource(name) !== 'default');
        return await UnderpostRun.RUNNERS[runner](path, Object.fromEntries(given));
      } catch (error) {
        if (error.expected) {
          logger.error(error.message);
          process.exit(3);
        }
        console.error(error);
        logger.error(error);
        process.exit(1);
      } finally {
        console.log = print;
      }
    },
  };
}

export { repeatedFlags };
export default UnderpostRun;
