/**
 * The synchronization of a deployment: it reconciles the host and the configuration of one deployment in one
 * environment, deploys the colour that takes no traffic, waits for its readiness and routes to it. `operation: 'init'`
 * starts the first deployment of a target; a sync starts none. The rollout takes the rollout lock of its target
 * first, then reads the state, plans and records the plan. Every rollout runs from a deployment descriptor: a rollout
 * that names none makes it under the same lock and records each of its states. A production descriptor is
 * `immutable` (a staged image by digest, an immutable configuration); any other is `ephemeral`. A rollout that names a
 * descriptor runs it only from `configured`. `mode: 'render'` writes the manifests and reaches no cluster.
 * @module packages/underpost-cli/src/server/rollout/deploy-sync.js
 * @namespace DeploySync
 */

import { loggerFactory } from '@underpostnet/runtime/logging';
import { shellArgumentFactory } from '@underpostnet/runtime/process';
import { colourServiceName } from '@underpostnet/runtime/service-dns';
import { cli, withExecutionProfile } from '../build/execution.js';
import {
  UNDERPOST_GATEWAY,
  assertStaticAssets,
  gatewayFallbackProbeRunner,
  gatewayStaticAssetExists,
  pwaFallbackChecksFactory,
} from '../network/underpost-gateway.js';
import { cronDeployIdResolve } from '../ops/cron.js';
import { setHostTimezone } from '../ops/host-tooling.js';
import { OPEN_STATES, artifactPolicyOf, policyOf, readDescriptor } from '../release/deployment-descriptor.js';
import { isTrafficServingFactory } from '../runtime/conf.js';
import { shellExec } from '../runtime/process.js';
import { assertDeployState, observeDeployState } from './deploy-state.js';
import { withRolloutOperation } from './operation.js';
import { COLOURS } from './runner-input.js';
import {
  assertDeployment,
  clusterFlagOf,
  helperOptionsFactory,
  refusal,
  replicasFactory,
  rolloutDeclaration,
  servesFromImage,
  unreservedSnapshot,
  workloadTargetFactory,
} from './scope.js';
import Underpost from '../../index.js';

const logger = loggerFactory(import.meta);

/** The stages of a rollout, in order. A stage the target does not need is skipped with its reason. */
const SYNC_STAGES = Object.freeze([
  'image',
  'timezone',
  'cron',
  'host-config',
  'app-config',
  'ssr',
  'manifest-render',
  'gateway',
  'fallback',
  'candidate-apply',
  'readiness',
  'promotion',
  'routing',
  'tls',
  'post-verify',
]);

/** The stages that make the deployment of a rollout that names none, in order, by artifact policy. */
const RELEASE_STAGES = Object.freeze({
  immutable: Object.freeze(['plan', 'resolve', 'build', 'configure']),
  ephemeral: Object.freeze(['plan', 'resolve', 'configure']),
});

/**
 * The `deploy` command of the checkout for one deployment in one environment. The use cases give it named values;
 * this is the one place that writes its positional form.
 * @param {{deployId: string, env: string, flags: string}} params
 * @returns {string}
 * @memberof DeploySync
 */
const deployCommand = ({ deployId, env, flags }) =>
  `${cli('underpost', { local: true })} deploy${flags} ${deployId} ${env}`;

/**
 * Reads the target and names what the rollout does: the colour it deploys, its pods, its image and each stage. It
 * changes nothing; `mode: 'render'` reaches no cluster.
 * @param {object} input - A result of `syncInputFactory`.
 * @param {{ownLock?: boolean, made?: boolean}} [context] - `ownLock`: the caller holds the rollout lock of the
 *   target. `made`: the rollout made the descriptor it names, so it runs it from any state it reached.
 * @returns {Promise<object>} The plan. `makes` is true when the rollout makes its deployment first.
 * @throws {Error} When the state takes no rollout, or the deployment does not deploy the target.
 * @memberof DeploySync
 */
const syncPlan = async (input, { ownLock = false, made = false } = {}) => {
  const deployId = assertDeployment(input.deployId);
  const descriptor = input.deployment ? readDescriptor(input.deployment) : null;
  if (descriptor?.component?.kind === 'instance')
    throw refusal(`Deployment ${descriptor.deploymentId} deploys an instance family: deploy it with instance`);
  if (descriptor && (descriptor.deployId !== deployId || (input.env && input.env !== descriptor.env)))
    throw refusal(
      `Deployment ${descriptor.deploymentId} is ${descriptor.deployId} ${descriptor.env}, not ${deployId} ` +
        `${input.env || descriptor.env}`,
    );
  const env = descriptor?.env ?? input.env;
  const operation = input.operation ?? 'sync-and-deploy';
  const policy = descriptor ? policyOf(descriptor) : artifactPolicyOf(env);
  const { profile, build } = await rolloutDeclaration(deployId);
  // A descriptor names the image and the start of its pods: the scope of the caller names neither.
  const { cmd, image: givenImage, ...scope } = input.scope;
  // A flag of the caller replaces the value the rollout profile declares.
  const options = helperOptionsFactory(
    {
      ...(profile.timeoutResponse ? { timeoutResponse: profile.timeoutResponse } : {}),
      ...(profile.cronJobs ? { deployIdCronJobs: profile.cronJobs } : {}),
      ...(descriptor ? {} : { cmd, image: givenImage ?? '' }),
      ...scope,
    },
    env,
    deployId,
  );
  const image = descriptor ? descriptor.artifacts?.image?.reference || '' : options.image || '';
  const identity = { deployId, env, deployment: descriptor?.deploymentId ?? '', image };
  const uncounted = (reason) => refusal(`sync takes --replicas <n>: ${deployId} ${env} ${reason}`);

  if (input.mode === 'render') {
    const counted = replicasFactory({ explicit: input.replicas, descriptor, profile, first: true });
    if (!counted) throw uncounted('declares no rollout profile, and a render reads no cluster');
    return {
      ...identity,
      options,
      descriptor,
      replicas: counted.replicas,
      targetTraffic: 'green',
      summary: { runner: 'sync', mode: 'render', ...identity, replicas: counted.replicas, deploys: 'green' },
    };
  }

  if (descriptor && !made && descriptor.state !== 'configured')
    throw refusal(
      `Deployment ${descriptor.deploymentId} is ${descriptor.state}: sync runs a deployment from configured. ` +
        (descriptor.state === 'verified'
          ? `Use deploy --deployment ${descriptor.deploymentId} to reconcile it, or promote to route it.`
          : 'Sync with no --deployment to make a new one.'),
    );
  const makes = !descriptor;
  if (makes && policy === 'immutable' && !build) throw refusal(`The catalog of ${deployId} declares no image build`);
  if (makes && policy === 'ephemeral' && servesFromImage(build) && !image)
    throw refusal(
      `${deployId} ${env} takes --image <reference>: build one from package ${deployId} --image-context <directory>`,
    );
  const state = assertDeployState(
    observeDeployState({
      deployId,
      env,
      options,
      ownDeployment: descriptor?.deploymentId ?? '',
      ownLock,
    }),
    operation,
    { recover: input.recover },
  );
  const { namespace, servingTraffic: liveTraffic } = state;
  // The routed colour is live traffic only while it has a ready endpoint.
  const serving = isTrafficServingFactory({
    liveTraffic,
    hasReadyEndpoints: (colour) => state.colours[colour].serviceEndpoints > 0,
  });
  const targetTraffic =
    descriptor?.rollout?.colour?.candidate ||
    (liveTraffic && COLOURS.find((colour) => colour !== liveTraffic)) ||
    'green';
  if (serving && targetTraffic === liveTraffic)
    throw refusal(`${deployId} ${env} serves ${liveTraffic}: a sync deploys the colour that takes no traffic`);
  const first = !liveTraffic;
  const counted = replicasFactory({
    explicit: input.replicas,
    descriptor,
    profile,
    serving: state.colours[liveTraffic]?.replicas ?? null,
    first,
  });
  if (!counted)
    throw uncounted(
      first ? 'routes no colour and its catalog declares no rollout profile' : `has no pod count on ${liveTraffic}`,
    );
  const { replicas } = counted;

  const immutable = policy === 'immutable';
  const platformImage = descriptor?.artifacts?.image?.source === 'platform-default';
  const skipped = {
    ...(!image || image.startsWith('localhost') || platformImage ? { image: 'the nodes build or hold the image' } : {}),
    ...(options.timezone === 'none' ? { timezone: '--timezone none' } : {}),
    ...(options.deployIdCronJobs === 'none' ? { cron: 'the rollout sets up no cron job' } : {}),
    ...(immutable
      ? {
          'host-config': 'the deployment mounts its own immutable configuration',
          'app-config': 'the deployment mounts its own immutable Secret',
        }
      : {}),
    ...(options.skipFullBuild ? { ssr: '--skip-full-build: the image or the bundle carries the views' } : {}),
    ...(options.gatewayApi ? {} : { gateway: 'the environment routes through Contour' }),
    ...(options.gatewayApi && !serving ? {} : { fallback: serving ? 'a live colour serves' : 'no shared gateway' }),
  };
  return {
    ...identity,
    namespace,
    options,
    descriptor,
    policy,
    makes,
    replicas,
    replicasFrom: counted.source,
    liveTraffic,
    targetTraffic,
    serving,
    skipped,
    summary: {
      runner: 'sync',
      mode: makes ? 'release' : 'rollout',
      operation,
      ...identity,
      artifactPolicy: policy,
      namespace,
      state: state.state,
      live: liveTraffic,
      deploys: targetTraffic,
      replicas,
      replicasFrom: counted.source,
      ...(makes && immutable ? { build: { strategy: build.strategy, image: build.image } } : {}),
      stages: [
        ...(makes ? RELEASE_STAGES[policy].map((name) => ({ name })) : []),
        ...SYNC_STAGES.map((name) => ({ name, ...(skipped[name] ? { skipped: skipped[name] } : {}) })),
      ],
    },
  };
};

/**
 * Makes the deployment of a rollout under its operation: the descriptor with its replica intent and its exact
 * sources, then the image on the nodes of an immutable one, or the image and start of the pods of an ephemeral one.
 * Each stage records its state in the descriptor, and none changes the target.
 * @param {object} plan - A {@link syncPlan} with `makes`.
 * @param {object} operation - The operation that holds the rollout lock.
 * @param {(deploymentId: string) => void} planned - Takes the id as soon as the descriptor exists.
 * @returns {Promise<string>} The id of the deployment.
 * @memberof DeploySync
 */
const makeDeployment = async ({ deployId, env, options, replicas, replicasFrom, policy }, operation, planned) => {
  const record = { mutates: false };
  const { deploymentId } = await operation.stage(
    'plan',
    async () =>
      Underpost.deployment.plan(deployId, {
        env,
        ...(policy === 'immutable' ? { channel: 'private' } : {}),
        replicas,
        replicasFrom,
        operationId: operation.operationId,
        ...(options.nodeName ? { nodes: options.nodeName } : {}),
      }),
    record,
  );
  planned(deploymentId);
  logger.info('[sync] Deployment planned', { deploymentId, artifactPolicy: policy });
  await operation.stage(
    'resolve',
    async () => Underpost.deployment.record(deploymentId, { state: 'resolved' }),
    record,
  );
  if (policy === 'ephemeral') {
    await operation.stage(
      'configure',
      async () =>
        Underpost.deployment.configure(deploymentId, {
          image: options.image || Underpost.deploy.defaultImageFactory(),
          imageSource: options.image ? 'given' : 'platform-default',
          command: options.cmd ?? '',
          skipFullBuild: options.skipFullBuild === true,
          pullBundle: options.pullBundle === true,
        }),
      record,
    );
    return deploymentId;
  }
  // An image on a node is a cache: it changes no state of the target.
  await operation.stage(
    'build',
    async () => Underpost.deployment.build(deploymentId, { sshKeyPath: options.sshKeyPath }),
    record,
  );
  return deploymentId;
};

/**
 * Ends the deployment of a rollout that stopped. Before the promotion, the record names the last change that did not
 * happen. After it, the cluster says what serves: the record becomes a rollback to start, or `recovery-required`.
 * @param {string} deploymentId
 * @param {{promoting: boolean, error: Error}} stop
 * @returns {Promise<string>} The state of the descriptor.
 * @memberof DeploySync
 */
const closeDeployment = async (deploymentId, { promoting, error }) => {
  const { state } = readDescriptor(deploymentId);
  if (!OPEN_STATES.includes(state)) return state;
  try {
    if (!promoting && ['applied', 'ready'].includes(state))
      await Underpost.deployment.record(deploymentId, { state: 'failed-before-promotion', error: error.message });
    else await Underpost.deployment.recover(deploymentId);
  } catch (closing) {
    logger.error(`[sync] Deployment ${deploymentId} stays open`, closing.message);
  }
  return readDescriptor(deploymentId).state;
};

/** The options every `deploy` command of one synchronization repeats. A descriptor names the image and the start. */
const deployFlagsFactory = ({ options, replicas, targetTraffic, descriptor }) => {
  const cmd = options.cmd ? ` --cmd ${shellArgumentFactory(options.cmd)}` : '';
  const shared =
    `${Underpost.namespace.flags(options)}${Underpost.deploy.timeoutFlagsFactory(options)}` +
    `${options.gitClean ? ' --git-clean' : ''}` +
    `${options.imagePullPolicy ? ` --image-pull-policy ${options.imagePullPolicy}` : ''}` +
    `${options.sshKeyPath ? ` --ssh-key-path ${options.sshKeyPath}` : ''}` +
    `${Underpost.deploy.gatewayApiFlagsFactory(options)}` +
    `${descriptor ? ` --deployment ${shellArgumentFactory(descriptor.deploymentId)}` : ''}`;
  return {
    cmd,
    shared,
    workload:
      `${clusterFlagOf(options)}${cmd} --replicas ${replicas}${options.nodeName ? ` --node ${options.nodeName}` : ''}` +
      ` --versions ${targetTraffic}`,
  };
};

/**
 * The manifests and the router table of the colour to deploy. An immutable deployment takes the ports of its committed
 * configuration, which its sealed environment holds; `--sync` assigns the ports of any other from the route table.
 */
const renderManifests = (plan) => {
  const { deployId, env, options, image, policy } = plan;
  const { workload, shared } = deployFlagsFactory(plan);
  shellExec(
    deployCommand({
      deployId,
      env,
      flags:
        `${workload} --build-manifest${policy === 'immutable' ? '' : ' --sync'} --info-router${image ? ` --image ${shellArgumentFactory(image)}` : ''}` +
        `${options.skipFullBuild ? ' --skip-full-build' : ''}${options.pullBundle ? ' --pull-bundle' : ''}${shared}`,
    }),
  );
};

/**
 * Runs the stages of a plan under its operation. `owned` names the deployment whose record this rollout advances:
 * `applied` before the candidate, `ready` when its pods match, `promoted`, then `verified`. The release that owns a
 * deployment of a release group records `verified`, after its content promotion.
 * @param {object} plan - A {@link syncPlan} that runs a descriptor.
 * @param {object} operation - The operation that holds the rollout lock.
 * @param {{owned: string, promoting: () => void}} context
 * @returns {Promise<object>} The summary with its `result`.
 * @memberof DeploySync
 */
const rollout = async (plan, operation, { owned, promoting }) => {
  const { deployId, env, options, descriptor, namespace, replicas, liveTraffic, targetTraffic, serving, skipped } =
    plan;
  const underpost = cli('underpost', { local: true });
  const dev = env === 'development' ? ' --dev' : '';
  const flags = deployFlagsFactory(plan);
  const readyGate = servesFromImage((await rolloutDeclaration(deployId)).build) ? 'kubernetes' : 'runtime';
  const stage = (name, body, stageOptions) =>
    skipped[name] ? operation.skip(name, skipped[name]) : operation.stage(name, body, stageOptions);
  const advance = async (state, sections = {}) =>
    owned ? Underpost.deployment.record(owned, { state, ...sections }) : null;

  // A pulled image is a cache of the nodes: it changes no state of the deployment.
  await stage(
    'image',
    async () =>
      Underpost.image.pullDockerHubImage({
        dockerhubImage: plan.image,
        ...workloadTargetFactory(options, env, { defaultType: 'kubeadm', nodes: descriptor?.cluster.nodes }),
      }),
    { mutates: false },
  );
  await stage('timezone', async () => setHostTimezone({ timezone: options.timezone, store: Underpost.host.store }));
  await stage('cron', async () => {
    // Without `--deploy-id-cron-jobs`, the cron deployment is the one `cron --setup-start` resolves.
    const cronDeployId = options.deployIdCronJobs || cronDeployIdResolve() || '';
    if (cronDeployId && !/^[a-zA-Z0-9._,-]+$/.test(cronDeployId))
      throw new Error(`Invalid cron deploy-id: ${cronDeployId}`);
    shellExec(
      `node bin cron${cronDeployId ? ` ${cronDeployId}` : ''}${dev}${clusterFlagOf(options)} --setup-start --apply` +
        `${options.cmdCronJobs ? ` --cmd ${shellArgumentFactory(options.cmdCronJobs)}` : ''}`,
    );
  });

  const ignorePods = Underpost.kubectl
    .get(`${deployId}-${env}-${targetTraffic}`, 'pods', namespace)
    .map((pod) => pod.NAME);

  // `underpost-config` names the environment the pod resolves at start: it follows this sync before any manifest.
  const placement = Underpost.namespace.overrides(options);
  await stage('host-config', async () => Underpost.host.apply({ env, ...placement }));
  await stage('app-config', async () => Underpost.app.apply({ env, ...placement, args: { 'deploy-id': deployId } }));
  // The SSR documents render for the environment of the target, never for the one of the calling shell.
  await stage('ssr', async () => shellExec(`${underpost} client ${deployId} --env ${env} --ssr`));
  await stage('manifest-render', async () => renderManifests(plan));

  const hostRoot = Underpost.deploy.underpostGatewayRootFactory(options);
  // This host renders no document, and the colour that serves holds none of a new host: the switch takes each one from
  // the target and checks it.
  const documentsFollow = !!skipped.ssr;
  await stage('gateway', async () => {
    shellExec(
      `kubectl rollout status deployment/${UNDERPOST_GATEWAY.name} -n ${Underpost.namespace.of('platform', { options })} --timeout=5m`,
    );
    // The colour that serves is the source of the documents; a target with none takes them from the checkout.
    const staticAssets = Underpost.deploy.syncStaticAssets(deployId, env, {
      ...options,
      versions: liveTraffic || targetTraffic,
    });
    if (!documentsFollow) assertStaticAssets({ records: staticAssets, hostRoot, label: 'sync' });
    if (serving)
      logger.info('[sync] Live colour serving; holding traffic until the target colour is Ready', {
        deployId,
        live: liveTraffic,
        target: targetTraffic,
      });
  });
  // A Gateway that another deployment left holds its hosts until this removes it: a rollout can take a new host.
  const reconciled = { apply: true, options: { ...placement, env, deployId } };
  const takeRouting = async () => {
    const { plan: steps, unchanged } = await Underpost.ingress.reconcile(reconciled);
    if (steps.length || unchanged.length)
      logger.info(`[sync] Routing of ${deployId}`, { removed: steps.map(({ object }) => object), unchanged });
  };
  await stage('fallback', async () => {
    // No colour serves. A stale Ready pod of the colour to deploy would answer the probe in place of the
    // fallback of a backend with no endpoint.
    shellExec(
      `kubectl delete service ${colourServiceName(deployId, env, targetTraffic)} -n ${namespace} --ignore-not-found`,
    );
    shellExec(`kubectl delete deployment ${deployId}-${env}-${targetTraffic} -n ${namespace} --ignore-not-found`);
    // The route of the colour is published while its Service is absent: the site paths return the maintenance
    // document before the Deployment is submitted.
    shellExec(deployCommand({ deployId, env, flags: `${flags.workload} --disable-update-deployment${flags.shared}` }));
    await takeRouting();
    await gatewayFallbackProbeRunner({
      checks: pwaFallbackChecksFactory(deployId).filter(
        ({ assetPath }) => !documentsFollow || gatewayStaticAssetExists({ hostRoot, assetPath }),
      ),
      options,
      label: 'sync',
    });
  });

  await stage('candidate-apply', async () => {
    await advance('applied', { colour: targetTraffic, previousColour: liveTraffic });
    shellExec(deployCommand({ deployId, env, flags: `${flags.workload} --disable-update-proxy${flags.shared}` }));
  });
  await stage(
    'readiness',
    async () => {
      await Underpost.monitor.monitorReadyRunner(deployId, env, targetTraffic, ignorePods, namespace, { readyGate });
      // A rollout status proves no image and no configuration: each pod is compared with the deployment.
      if (owned) await Underpost.deployment.verify(owned, { colour: targetTraffic });
    },
    { mutates: false },
  );
  await stage('promotion', async () => {
    promoting();
    Underpost.deploy.switchTraffic(deployId, env, targetTraffic, replicas, namespace, {
      ...options,
      deployment: descriptor?.deploymentId ?? '',
    });
    await advance('promoted');
  });
  await stage('routing', takeRouting);
  await stage('tls', async () => {
    const { unready, unchanged } = await Underpost.tls.reconcile(reconciled);
    if (unready.length || unchanged.length)
      logger.warn(`[sync] The TLS of ${deployId} is not in place`, { unready, unchanged });
  });
  await stage(
    'post-verify',
    async () => {
      const live = Underpost.deploy.getCurrentTraffic(deployId, { ...options, namespace });
      if (live !== targetTraffic)
        throw new Error(`${deployId} ${env} routes ${live || 'no colour'}, not ${targetTraffic}`);
      if (!descriptor?.group) await advance('verified');
    },
    { mutates: false },
  );
  return { ...plan.summary, dryRun: false, result: 'promoted' };
};

/** The colours a plan read, that the plan after the build must read again. */
const observedOf = ({ liveTraffic, targetTraffic }) => `${liveTraffic}>${targetTraffic}`;

/**
 * Rolls out the deployment of an input. `mode: 'render'` writes the manifests under a profile with no cluster access;
 * `dryRun` returns a plan that reserves nothing. Else the rollout takes the rollout lock of the target, then reads its
 * state, plans and records the plan before the first change. A rollout that builds an image reads the target again
 * after the build, and stops before the first change when the target is not the one it planned for.
 * @param {object} input - A result of `syncInputFactory`.
 * @returns {Promise<object>} The summary of the plan with its `result`.
 * @memberof DeploySync
 */
const syncDeployment = async (input) => {
  if (input.mode === 'render') {
    const plan = await syncPlan(input);
    await withExecutionProfile('HERMETIC_BUILD', async () => renderManifests(plan));
    return { ...plan.summary, dryRun: false, result: 'rendered' };
  }
  if (input.dryRun)
    return { ...(await syncPlan(input)).summary, ...unreservedSnapshot(), dryRun: true, result: 'planned' };
  const deployId = assertDeployment(input.deployId);
  const env = input.deployment ? readDescriptor(input.deployment).env : input.env;
  const intent = { runner: 'sync', operation: input.operation ?? 'sync-and-deploy', deployId, env };

  return withRolloutOperation(
    { runner: 'sync', deployId, env, plan: intent, recover: input.recover },
    async (operation) => {
      let plan = await syncPlan(input, { ownLock: true });
      operation.plan(plan.summary);
      let owned = plan.descriptor?.deploymentId ?? '';
      let promoting = false;
      try {
        if (plan.makes) {
          const deployment = await makeDeployment(plan, operation, (deploymentId) => (owned = deploymentId));
          const made = await syncPlan({ ...input, deployment }, { ownLock: true, made: true });
          if (observedOf(made) !== observedOf(plan))
            throw refusal(`${deployId} ${env} changed while its deployment was made: nothing was applied. Sync again.`);
          if (plan.policy === 'immutable')
            await operation.stage('configure', async () => Underpost.deployment.configure(deployment, {}));
          plan = {
            ...made,
            descriptor: readDescriptor(deployment),
            summary: { ...plan.summary, deployment, image: made.image },
          };
        }
        return await rollout(plan, operation, { owned, promoting: () => (promoting = true) });
      } catch (error) {
        if (owned) {
          const state = await closeDeployment(owned, { promoting, error });
          if (OPEN_STATES.includes(state)) error.operationState = 'recovery-required';
        }
        throw error;
      }
    },
  );
};

export { RELEASE_STAGES, SYNC_STAGES, closeDeployment, deployCommand, syncDeployment, syncPlan };
