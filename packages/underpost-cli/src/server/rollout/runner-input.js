/**
 * The input contract of a deployment runner: the options it accepts, each with its type, parsed into one immutable
 * object before the runner does any I/O. A runner with a contract takes a positional path only of the type it declares,
 * and no other option. Its caller gives only the options it means: a default of another runner is an option outside
 * the contract. A value the orchestration computes is never an option: a use case takes it in its context. The CLI
 * adapter and the use cases that start another use case read the same contract.
 * @module packages/underpost-cli/src/server/rollout/runner-input.js
 * @namespace RunnerInput
 */

import { deployOperationFactory } from '../release/deployment-target.js';
import { ENVIRONMENTS } from '../runtime/environment.js';

const refusal = (message) => Object.assign(new Error(message), { expected: true });

/** The Kubernetes distribution of the target cluster: at most one. */
const CLUSTER_OPTIONS = Object.freeze({ kind: 'boolean', kubeadm: 'boolean', k3s: 'boolean' });

/** The route options the manifests of a deployment take. */
const ROUTING_OPTIONS = Object.freeze({
  timeoutResponse: 'string',
  timeoutIdle: 'string',
  retryCount: 'string',
  retryPerTryTimeout: 'string',
  gatewayClass: 'string',
  disableHttp3: 'boolean',
  quicPort: 'string',
});

/** A plan with no change, and a result as one JSON document. */
const REPORT_OPTIONS = Object.freeze({ dryRun: 'boolean', json: 'boolean' });

/** The options every cluster runner takes. */
const CLUSTER_RUNNER_OPTIONS = Object.freeze({ ...CLUSTER_OPTIONS, ...ROUTING_OPTIONS, ...REPORT_OPTIONS });

const NO_DEV = 'name the environment with --env development, not --dev';

/**
 * The input of each runner, by option name: `boolean`, `switch` (a flag that keeps `false`), `string`, `count` (a
 * whole number from 1), `whole` (a whole number from 0), `list` (comma-separated values), `id` (one deployment or
 * instance id), `ids`, `environment`, `environments`, `colour`, `deployment` (a descriptor id) or `revision` (a full
 * commit id). `path` is the type of the positional path; a runner with none refuses one. `namespaces` adds
 * `--namespace` and each `--namespace-<resource>`. `refuses` gives the reason for an option the runner does not take.
 * `requires` names the options a call with no positional path gives.
 * @constant {Object<string, {usage: string, path?: string, options: Object<string, string>, namespaces?: boolean,
 *   refuses?: Object<string, string>, requires?: string[]}>}
 * @memberof RunnerInput
 */
const RUNNER_INPUTS = Object.freeze({
  'template-deploy': {
    usage: 'request a CD with --cd --deploy-id <id> [--sync|--init]',
    options: {
      dryRun: 'boolean',
      force: 'boolean',
      json: 'boolean',
      pr: 'boolean',
      issue: 'string',
      keepIssueOpen: 'boolean',
      cd: 'boolean',
      deployId: 'string',
      sync: 'boolean',
      init: 'boolean',
      buildBundle: 'boolean',
      fromNCommit: 'count',
      plan: 'boolean',
      execute: 'boolean',
      deployPlan: 'boolean',
      planId: 'string',
      channel: 'string',
      env: 'string',
      allConfigs: 'boolean',
      buildImages: 'boolean',
      resume: 'string',
      rollback: 'boolean',
      apply: 'boolean',
    },
  },
  'ssh-deploy': {
    usage: 'name the target with --deploy-id <id> [--sync|--init], or --deploy-id <id> --deployment <id>',
    options: {
      deployId: 'string',
      deployment: 'deployment',
      sync: 'boolean',
      init: 'boolean',
      dryRun: 'boolean',
    },
    refuses: {
      cd: 'ssh-deploy dispatches the CD only: it takes no --cd',
    },
  },
  'deploy-state': {
    usage: 'name the target with --deploy-id <id> --env <environment> [--sync|--init]',
    options: {
      deployId: 'id',
      env: 'environment',
      sync: 'boolean',
      init: 'boolean',
      recover: 'boolean',
      json: 'boolean',
    },
    namespaces: true,
    refuses: { dev: NO_DEV },
  },
  promote: {
    usage:
      'promote --deploy-id <id> --env <environment> --traffic <blue|green>, promote --all --env <environment> ' +
      '--traffic <blue|green>, or promote --deployment <id> [--rollback]',
    options: {
      deployId: 'id',
      all: 'boolean',
      env: 'environment',
      traffic: 'colour',
      deployment: 'deployment',
      rollback: 'boolean',
      recover: 'boolean',
      imagePullPolicy: 'string',
      ...CLUSTER_RUNNER_OPTIONS,
    },
    namespaces: true,
    refuses: {
      dev: NO_DEV,
      replicas: 'promote changes no replica count: it takes no --replicas',
    },
  },
  'instance-promote': {
    usage:
      'instance-promote --deploy-id <id> --instance-id <id> --env <environment> --traffic <blue|green>, or ' +
      'instance-promote --deployment <id> [--rollback]',
    options: {
      deployId: 'id',
      instanceId: 'id',
      instanceOnly: 'boolean',
      env: 'environment',
      traffic: 'colour',
      deployment: 'deployment',
      rollback: 'boolean',
      recover: 'boolean',
      ...CLUSTER_RUNNER_OPTIONS,
    },
    namespaces: true,
    refuses: { dev: NO_DEV },
  },
  sync: {
    usage: 'sync --deploy-id <id> --env <environment> [--init] [--deployment <id>] [--render-only]',
    options: {
      deployId: 'id',
      env: 'environment',
      deployment: 'deployment',
      init: 'boolean',
      renderOnly: 'boolean',
      recover: 'boolean',
      replicas: 'count',
      image: 'string',
      nodeName: 'string',
      cmd: 'string',
      cmdCronJobs: 'string',
      deployIdCronJobs: 'string',
      timezone: 'string',
      gitClean: 'boolean',
      skipFullBuild: 'boolean',
      pullBundle: 'boolean',
      imagePullPolicy: 'string',
      sshKeyPath: 'string',
      ...CLUSTER_RUNNER_OPTIONS,
    },
    namespaces: true,
    refuses: {
      dev: NO_DEV,
      build: 'sync renders the manifests and changes nothing with --render-only, not --build',
      versions: 'sync deploys the colour that is not routed: it takes no --versions',
      traffic: 'sync deploys the colour that is not routed: it takes no --traffic',
    },
  },
  instance: {
    usage: 'instance --deploy-id <id> --instance-id <id> --env <environment> [--deployment <id>]',
    options: {
      deployId: 'id',
      instanceId: 'id',
      instanceOnly: 'boolean',
      env: 'environment',
      deployment: 'deployment',
      expose: 'boolean',
      etcHosts: 'boolean',
      recover: 'boolean',
      replicas: 'count',
      traffic: 'colour',
      imageName: 'string',
      sourceRevision: 'revision',
      buildPath: 'string',
      nodeName: 'string',
      gitClean: 'boolean',
      imagePullPolicy: 'string',
      sshKeyPath: 'string',
      requestsMemory: 'string',
      requestsCpu: 'string',
      limitsMemory: 'string',
      limitsCpu: 'string',
      resourceTemplateId: 'string',
      ...CLUSTER_RUNNER_OPTIONS,
    },
    namespaces: true,
    refuses: { dev: NO_DEV, image: 'instance names a built image with --image-name, not --image' },
  },
  deploy: {
    usage: 'deploy --deployment <id> [--restart] [--dry-run]',
    options: {
      deployment: 'deployment',
      deployId: 'id',
      env: 'environment',
      restart: 'boolean',
      ...CLUSTER_RUNNER_OPTIONS,
    },
    namespaces: true,
    refuses: {
      dev: NO_DEV,
      replicas: 'deploy runs the pod count of its deployment: it takes no --replicas',
      image: 'deploy runs the image of its deployment: it takes no --image',
      cmd: 'deploy runs the pod command of its deployment: it takes no --cmd',
      traffic: 'deploy changes no route: promote --deployment <id> routes a deployment',
    },
  },
  stop: {
    usage: 'stop --deploy-id <id> --env <environment> [--instance-id <id>] [--traffic <colour>], or stop <names>',
    path: 'list',
    requires: ['deployId', 'env'],
    options: {
      deployId: 'id',
      instanceId: 'id',
      env: 'environment',
      traffic: 'colour',
      hosts: 'string',
      dryRun: 'boolean',
      json: 'boolean',
    },
    namespaces: true,
    refuses: { dev: NO_DEV },
  },
  'instance-build-manifest': {
    usage: 'instance-build-manifest --deploy-id <id> --instance-id <id> --env <environment> [--replicas <n>] [--build]',
    requires: ['deployId', 'instanceId', 'env'],
    options: {
      deployId: 'id',
      instanceId: 'id',
      instanceOnly: 'boolean',
      env: 'environment',
      traffic: 'colour',
      replicas: 'count',
      build: 'boolean',
      reset: 'boolean',
      nodeName: 'string',
      imagePullPolicy: 'string',
      requestsMemory: 'string',
      requestsCpu: 'string',
      limitsMemory: 'string',
      limitsCpu: 'string',
      resourceTemplateId: 'string',
      ...CLUSTER_OPTIONS,
      ...ROUTING_OPTIONS,
      json: 'boolean',
    },
    namespaces: true,
    refuses: { dev: NO_DEV },
  },
  pull: {
    usage: 'pull [<engine-repository>] [--repo-engine-private <repository>] [--branch <branch>] [--dry-run]',
    path: 'string',
    options: { repoEnginePrivate: 'string', branch: 'string', dryRun: 'boolean', json: 'boolean' },
  },
  cluster: {
    usage:
      'cluster --env <environment> [--deploy-id <ids>] [--instance-id <ids>] [--reset --confirm-reset <token>] ' +
      '[--resume <operation-id>] [--dry-run]',
    requires: ['env'],
    options: {
      env: 'environment',
      deployId: 'list',
      instanceId: 'list',
      reset: 'boolean',
      confirmReset: 'string',
      allowProductionReset: 'boolean',
      resume: 'string',
      ...CLUSTER_RUNNER_OPTIONS,
    },
    namespaces: true,
    refuses: {
      dev: NO_DEV,
      runtimeImage:
        'the catalog of each deployment declares the datastores of the cluster: cluster takes no --runtime-image',
      replicas: 'cluster starts the pods the rollout profile of each deployment declares: it takes no --replicas',
    },
  },
  'get-traffic': {
    usage: 'get-traffic [<hosts>] --env <environments> [--deploy-id <ids>] [--json] [--no-probe]',
    path: 'list',
    options: {
      env: 'environments',
      deployId: 'ids',
      json: 'boolean',
      probe: 'switch',
      probeConcurrency: 'count',
      probeTimeout: 'count',
      maxProbes: 'whole',
      probeBudget: 'whole',
    },
    namespaces: true,
    refuses: { dev: 'name the environments with --env development or --env development,production, not --dev' },
  },
  expose: {
    usage: 'expose <name-fragments> [--expose-container-ports <ports>] [--expose-host-ports <ports>] [--local-proxy]',
    path: 'list',
    options: {
      deployId: 'id',
      env: 'environment',
      exposeContainerPorts: 'string',
      exposeHostPorts: 'string',
      localProxy: 'boolean',
      tls: 'boolean',
    },
    namespaces: true,
    refuses: { dev: NO_DEV },
  },
  'deploy-job': {
    usage: 'deploy-job [<script>] [--pod-name <name>] [--image-name <image>] [--args <lines>] [--dry-run]',
    path: 'string',
    options: {
      podName: 'id',
      args: 'list',
      cmd: 'list',
      imageName: 'string',
      containerName: 'string',
      runtimeClassName: 'string',
      volumeMountPath: 'string',
      volumeHostPath: 'string',
      volumeType: 'string',
      claimName: 'string',
      tty: 'boolean',
      stdin: 'boolean',
      restartPolicy: 'string',
      kindType: 'string',
      imagePullPolicy: 'string',
      hostNetwork: 'boolean',
      apiVersion: 'string',
      hostAliases: 'string',
      labels: 'string',
      monitorStatus: 'string',
      monitorStatusKindType: 'string',
      monitorStatusDeltaMs: 'count',
      monitorStatusMaxAttempts: 'count',
      logs: 'boolean',
      dryRun: 'boolean',
    },
    namespaces: true,
  },
});

/** The flag that selects each mode of `template-deploy`, and the options the mode accepts. */
const TEMPLATE_DEPLOY_MODES = Object.freeze({
  plan: { flag: '--plan', options: ['plan', 'channel', 'env', 'allConfigs', 'deployId', 'json'] },
  execute: { flag: '--execute', options: ['execute', 'planId', 'buildImages', 'resume', 'json'] },
  'deploy-plan': {
    flag: '--deploy-plan',
    options: ['deployPlan', 'planId', 'deployId', 'env', 'rollback', 'apply', 'json'],
  },
  'pull-request': { flag: '--pr', options: ['pr', 'issue', 'keepIssueOpen', 'force', 'dryRun'] },
  publish: { flag: '', options: ['force', 'dryRun', 'fromNCommit', 'cd', 'deployId', 'sync', 'init', 'buildBundle'] },
});

/** The options that take a stored plan mode. */
const LIFECYCLE_OPTIONS = Object.freeze([
  'channel',
  'env',
  'planId',
  'allConfigs',
  'buildImages',
  'resume',
  'rollback',
  'apply',
  'json',
]);

/** The lifecycle mode each flag of a stored plan selects. */
const LIFECYCLE_FLAGS = Object.freeze({ plan: 'plan', execute: 'execute', deployPlan: 'deploy-plan' });

/** The command-line flag of an option; a negated flag for a `false` outside a contract. */
const flagOf = (name, value) =>
  `--${value === false ? 'no-' : ''}${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;

/** The colours of a blue/green deployment. */
const COLOURS = Object.freeze(['blue', 'green']);

const parsers = {
  boolean: (value, flag) => {
    if (typeof value !== 'boolean') throw refusal(`${flag} is a flag: it takes no value`);
    return value;
  },
  string: (value, flag) => {
    if (typeof value !== 'string' || !value.trim()) throw refusal(`${flag} takes a value`);
    return value.trim();
  },
  count: (value, flag) => {
    const number = typeof value === 'number' ? value : /^\d+$/.test(`${value}`) ? Number(value) : NaN;
    if (!Number.isSafeInteger(number) || number < 1) throw refusal(`${flag} takes a whole number from 1: ${value}`);
    return number;
  },
  id: (value, flag) => {
    const id = parsers.string(value, flag);
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id)) throw refusal(`${flag} takes one id, with no list and no path: ${id}`);
    return id;
  },
  environment: (value, flag) => {
    const environment = parsers.string(value, flag);
    if (!ENVIRONMENTS.includes(environment)) throw refusal(`${flag} takes ${ENVIRONMENTS.join(', ')}: ${environment}`);
    return environment;
  },
  colour: (value, flag) => {
    const colour = parsers.string(value, flag);
    if (!COLOURS.includes(colour)) throw refusal(`${flag} takes ${COLOURS.join(' or ')}: ${colour}`);
    return colour;
  },
  deployment: (value, flag) => {
    const deployment = parsers.string(value, flag);
    if (!/^dep-\d{8}T\d{9}Z-[0-9a-f]{6}$/.test(deployment))
      throw refusal(`${flag} takes a deployment id: ${deployment}`);
    return deployment;
  },
  switch: (value, flag) => {
    if (typeof value !== 'boolean') throw refusal(`${flag} is a flag: it takes no value`);
    return value;
  },
  whole: (value, flag) => {
    const number = typeof value === 'number' ? value : /^\d+$/.test(`${value}`) ? Number(value) : NaN;
    if (!Number.isSafeInteger(number) || number < 0) throw refusal(`${flag} takes a whole number from 0: ${value}`);
    return number;
  },
  list: (value, flag) => {
    const items = parsers
      .string(value, flag)
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);
    if (!items.length) throw refusal(`${flag} takes a comma-separated list`);
    return Object.freeze(items);
  },
  ids: (value, flag) => Object.freeze(parsers.list(value, flag).map((id) => parsers.id(id, flag))),
  environments: (value, flag) =>
    Object.freeze([...new Set(parsers.list(value, flag).map((environment) => parsers.environment(environment, flag)))]),
  revision: (value, flag) => {
    const revision = parsers.string(value, flag);
    if (!/^[0-9a-f]{40}$/.test(revision)) throw refusal(`${flag} takes a full commit id, never a branch: ${revision}`);
    return revision;
  },
};

/** Whether an option names a namespace: `--namespace` or `--namespace-<resource>`. */
const isNamespaceOption = (name) => /^namespace([A-Z][A-Za-z]*)?$/.test(name);

/**
 * The type of an option of a runner.
 * @param {string} runner - A key of {@link RUNNER_INPUTS}.
 * @param {string} name - The option name.
 * @returns {string} '' for an option outside the contract.
 * @memberof RunnerInput
 */
const optionTypeOf = (runner, name) => {
  const { options, namespaces = false } = RUNNER_INPUTS[runner];
  return Object.hasOwn(options, name) ? options[name] : namespaces && isNamespaceOption(name) ? 'string' : '';
};

/**
 * The options a caller gives a runner with a contract, each parsed to its type. `undefined` and `null` give no option;
 * a flag that is `false` is a flag not given.
 * @param {string} runner - A key of {@link RUNNER_INPUTS}.
 * @param {object} params
 * @param {string} [params.path] - The positional path, parsed to `path` when the contract types one.
 * @param {object} [params.options] - The options of the caller.
 * @returns {Object<string, boolean|string|number>} Only the options that are given.
 * @throws {Error} For a positional path, an option outside the contract, or a value of the wrong type.
 * @memberof RunnerInput
 */
const givenOptions = (runner, { path, options } = {}) => {
  const { usage, path: pathType, refuses = {} } = RUNNER_INPUTS[runner];
  const given = {};
  if (path !== undefined && path !== null && path !== '') {
    if (!pathType) throw refusal(`${runner} takes no positional path ("${path}"): ${usage}`);
    given.path = parsers[pathType](path, 'the positional path');
  }
  for (const [name, value] of Object.entries(options ?? {})) {
    if (value === undefined || value === null) continue;
    const type = optionTypeOf(runner, name);
    if (!type) throw refusal(refuses[name] ?? `${runner} takes no ${flagOf(name, value)}`);
    const parsed = parsers[type](value, flagOf(name));
    if (parsed !== false || type === 'switch') given[name] = parsed;
  }
  const runtimes = Object.keys(CLUSTER_OPTIONS).filter((name) => given[name]);
  if (runtimes.length > 1) throw refusal(`${runtimes.map((name) => flagOf(name)).join(' and ')}: name one cluster`);
  return given;
};

/**
 * The input of `ssh-deploy`: one deployment target and one operation. A `deploy` names the verified deployment it
 * reconciles.
 * @param {{path?: string, options?: object}} params
 * @returns {Readonly<{deployId: string, deployment: string, operation: string, dryRun: boolean}>}
 * @memberof RunnerInput
 */
const sshDeployInputFactory = (params) => {
  const given = givenOptions('ssh-deploy', params);
  const operation = deployOperationFactory(given);
  if (!given.deployId) throw refusal('ssh-deploy takes --deploy-id <id>');
  if (operation === 'deploy' && !given.deployment)
    throw refusal('ssh-deploy of a deploy reconciles one verified deployment: give --deployment <id>');
  if (operation !== 'deploy' && given.deployment)
    throw refusal(`--deployment names the deployment a deploy reconciles: ${operation} makes its own`);
  return Object.freeze({
    deployId: given.deployId,
    deployment: given.deployment ?? '',
    operation,
    dryRun: given.dryRun === true,
  });
};

/** The options that are the decisions of each cluster runner. Every other option is its scope. */
const OWN_OPTIONS = Object.freeze({
  'deploy-state': ['deployId', 'env', 'sync', 'init', 'recover', 'json'],
  promote: ['deployId', 'all', 'env', 'traffic', 'deployment', 'rollback', 'recover', 'dryRun', 'json'],
  'instance-promote': [
    'deployId',
    'instanceId',
    'instanceOnly',
    'env',
    'traffic',
    'deployment',
    'rollback',
    'recover',
    'dryRun',
    'json',
  ],
  sync: ['deployId', 'env', 'deployment', 'init', 'renderOnly', 'recover', 'replicas', 'dryRun', 'json'],
  deploy: ['deployment', 'deployId', 'env', 'restart', 'dryRun', 'json'],
  instance: [
    'deployId',
    'instanceId',
    'instanceOnly',
    'env',
    'deployment',
    'expose',
    'recover',
    'replicas',
    'traffic',
    'dryRun',
    'json',
  ],
});

/** The scope of a cluster runner: the cluster, the namespaces, the routes and the pod options the caller gives. */
const scopeOf = (runner, given) =>
  Object.freeze(Object.fromEntries(Object.entries(given).filter(([name]) => !OWN_OPTIONS[runner].includes(name))));

/**
 * The options of one runner that are in the scope of another: what a use case gives the contract of the next one. An
 * empty value is an option not given.
 * @param {string} runner - A key of {@link OWN_OPTIONS}.
 * @param {object} [options] - The options of the caller.
 * @returns {object}
 * @memberof RunnerInput
 */
const scopeOptions = (runner, options = {}) =>
  Object.fromEntries(
    Object.entries(options).filter(
      ([name, value]) =>
        value !== '' &&
        value !== 0 &&
        !OWN_OPTIONS[runner].includes(name) &&
        (Object.hasOwn(RUNNER_INPUTS[runner].options, name) || isNamespaceOption(name)),
    ),
  );

/** Refuses each named option that is given, with one reason. */
const refuseWith = (given, names, reason) => {
  const refused = names.filter((name) => Object.hasOwn(given, name));
  if (refused.length) throw refusal(`${refused.map((name) => flagOf(name)).join(', ')}: ${reason}`);
};

/**
 * The input of `deploy-state`: one deployment in one environment, and the operation to check its state for.
 * @param {{path?: string, options?: object}} params
 * @returns {Readonly<{deployId: string, env: string, operation: string, recover: boolean, json: boolean, scope: object}>}
 * @memberof RunnerInput
 */
const deployStateInputFactory = (params) => {
  const given = givenOptions('deploy-state', params);
  const operation = deployOperationFactory(given);
  if (!given.deployId || !given.env) throw refusal(`deploy-state: ${RUNNER_INPUTS['deploy-state'].usage}`);
  if (given.recover && operation === 'init') throw refusal('--recover and --init exclude each other');
  return Object.freeze({
    deployId: given.deployId,
    env: given.env,
    operation,
    recover: given.recover === true,
    json: given.json === true,
    scope: scopeOf('deploy-state', given),
  });
};

/** The traffic target of a promotion: a deployment descriptor, or a colour the caller names. */
const trafficTargetOf = (runner, given) => {
  const { usage } = RUNNER_INPUTS[runner];
  if (given.deployment) {
    refuseWith(given, ['traffic'], 'the deployment names the colour: --traffic and --deployment exclude each other');
    return 'deployment';
  }
  refuseWith(given, ['rollback'], 'a rollback returns to the previous colour of a deployment: it takes --deployment');
  if (!given.env) throw refusal(`${runner} takes --env <environment>: ${usage}`);
  if (!given.traffic) throw refusal(`${runner} takes --traffic <blue|green>: it never selects a colour. ${usage}`);
  return 'colour';
};

/**
 * The input of `promote`: one deployment or every routed one, and the colour to route to. `mode` is `deployment`
 * (the descriptor names the target, the environment and the colour), `all` or `one`.
 * @param {{path?: string, options?: object}} params
 * @returns {Readonly<object>}
 * @memberof RunnerInput
 */
const promoteInputFactory = (params) => {
  const given = givenOptions('promote', params);
  const target = trafficTargetOf('promote', given);
  if (given.all) {
    refuseWith(given, ['deployId', 'deployment'], '--all names every routed deployment: give one of them');
    refuseWith(given, ['recover'], 'a recovery restores one deployment: it takes --deploy-id or --deployment');
  } else if (target === 'colour' && !given.deployId)
    throw refusal(`promote takes --deploy-id <id> or --all: ${RUNNER_INPUTS.promote.usage}`);
  return Object.freeze({
    mode: target === 'deployment' ? 'deployment' : given.all ? 'all' : 'one',
    deployId: given.deployId ?? '',
    env: given.env ?? '',
    traffic: given.traffic ?? '',
    deployment: given.deployment ?? '',
    rollback: given.rollback === true,
    recover: given.recover === true,
    dryRun: given.dryRun === true,
    json: given.json === true,
    scope: scopeOf('promote', given),
  });
};

/**
 * The input of `instance-promote`: one instance family, or one instance with `instanceOnly`, and the colour to route
 * to. `mode` is `deployment` or `colour`.
 * @param {{path?: string, options?: object}} params
 * @returns {Readonly<object>}
 * @memberof RunnerInput
 */
const instancePromoteInputFactory = (params) => {
  const given = givenOptions('instance-promote', params);
  const mode = trafficTargetOf('instance-promote', given);
  if (mode === 'colour' && (!given.deployId || !given.instanceId))
    throw refusal(
      `instance-promote takes --deploy-id <id> and --instance-id <id>: ${RUNNER_INPUTS['instance-promote'].usage}`,
    );
  if (given.instanceOnly && !given.instanceId) throw refusal('--instance-only takes --instance-id <id>');
  return Object.freeze({
    mode,
    deployId: given.deployId ?? '',
    instanceId: given.instanceId ?? '',
    instanceOnly: given.instanceOnly === true,
    env: given.env ?? '',
    traffic: given.traffic ?? '',
    deployment: given.deployment ?? '',
    rollback: given.rollback === true,
    recover: given.recover === true,
    dryRun: given.dryRun === true,
    json: given.json === true,
    scope: scopeOf('instance-promote', given),
  });
};

/** The options the manifest render of `sync` reads: `--render-only` takes no other. */
const SYNC_RENDER_OPTIONS = Object.freeze([
  'deployId',
  'env',
  'deployment',
  'renderOnly',
  'replicas',
  'image',
  'nodeName',
  'cmd',
  'imagePullPolicy',
  'skipFullBuild',
  'pullBundle',
  'json',
  ...Object.keys(CLUSTER_OPTIONS),
  ...Object.keys(ROUTING_OPTIONS),
]);

/**
 * The input of `sync`: one deployment in one environment. `mode` is `render` (local manifests only) or `rollout`;
 * `operation` is `init` (the first deployment of a target) or `sync-and-deploy`. A production deployment runs from
 * its descriptor, which names the image and the pod command: a production rollout with no `--deployment` makes its
 * descriptor from the catalog first.
 * @param {{path?: string, options?: object}} params
 * @returns {Readonly<object>}
 * @memberof RunnerInput
 */
const syncInputFactory = (params) => {
  const given = givenOptions('sync', params);
  const { usage } = RUNNER_INPUTS.sync;
  if (!given.deployId) throw refusal(`sync takes --deploy-id <id>: ${usage}`);
  if (!given.env && !given.deployment) throw refusal(`sync takes --env <environment>: ${usage}`);
  if (given.deployment) refuseWith(given, ['image', 'cmd'], 'the deployment names the image and the pod command');
  else if (given.env === 'production')
    refuseWith(given, ['image', 'cmd'], 'a production sync runs the image and command of the deployment it makes');
  if (given.renderOnly) {
    const refused = Object.keys(given).filter(
      (name) => !SYNC_RENDER_OPTIONS.includes(name) && !isNamespaceOption(name),
    );
    if (refused.length)
      throw refusal(`${refused.map((name) => flagOf(name)).join(', ')}: --render-only changes no host and no cluster`);
  }
  if (given.init) refuseWith(given, ['recover'], 'init starts a first deployment only: it recovers nothing');
  return Object.freeze({
    mode: given.renderOnly ? 'render' : 'rollout',
    operation: given.init ? 'init' : 'sync-and-deploy',
    deployId: given.deployId,
    env: given.env ?? '',
    deployment: given.deployment ?? '',
    recover: given.recover === true,
    replicas: given.replicas ?? null,
    dryRun: given.dryRun === true,
    json: given.json === true,
    scope: scopeOf('sync', given),
  });
};

/**
 * The input of `deploy`: the verified deployment it reconciles. `deployId` and `env` only check that the deployment is
 * the one the caller means.
 * @param {{path?: string, options?: object}} params
 * @returns {Readonly<{deployment: string, deployId: string, env: string, restart: boolean, dryRun: boolean,
 *   json: boolean, scope: object}>}
 * @memberof RunnerInput
 */
const deployInputFactory = (params) => {
  const given = givenOptions('deploy', params);
  if (!given.deployment) throw refusal(`deploy reconciles one verified deployment: ${RUNNER_INPUTS.deploy.usage}`);
  return Object.freeze({
    deployment: given.deployment,
    deployId: given.deployId ?? '',
    env: given.env ?? '',
    restart: given.restart === true,
    dryRun: given.dryRun === true,
    json: given.json === true,
    scope: scopeOf('deploy', given),
  });
};

/** The options of `instance --expose`: it reads the hosts of the instances and changes nothing. */
const INSTANCE_EXPOSE_OPTIONS = Object.freeze([
  'deployId',
  'instanceId',
  'instanceOnly',
  'env',
  'expose',
  'etcHosts',
  'json',
  ...Object.keys(CLUSTER_OPTIONS),
]);

/**
 * The input of `instance`: one instance family of a deployment, or one instance with `instanceOnly`. `mode` is
 * `expose` (the hosts only) or `rollout`. `image` names the one source of the image: `deployment`, `name` (a built
 * image), `revision` (the image released for a commit) or `declared` (the image the instance declares).
 * @param {{path?: string, options?: object}} params
 * @returns {Readonly<object>}
 * @memberof RunnerInput
 */
const instanceInputFactory = (params) => {
  const given = givenOptions('instance', params);
  const { usage } = RUNNER_INPUTS.instance;
  if (!given.deployId || !given.instanceId)
    throw refusal(`instance takes --deploy-id <id> and --instance-id <id>: ${usage}`);
  if (!given.env && !given.deployment) throw refusal(`instance takes --env <environment>: ${usage}`);
  if (given.expose) {
    const refused = Object.keys(given).filter(
      (name) => !INSTANCE_EXPOSE_OPTIONS.includes(name) && !isNamespaceOption(name),
    );
    if (refused.length) throw refusal(`${refused.map((name) => flagOf(name)).join(', ')}: --expose deploys nothing`);
  } else if (given.env === 'production' && !given.deployment)
    throw refusal(
      `A production instance deploys from its deployment: pass --deployment <id> for ${given.deployId}/${given.instanceId}`,
    );
  if (given.deployment)
    refuseWith(
      given,
      ['imageName', 'sourceRevision', 'buildPath', 'traffic'],
      'the deployment names the image and the colours',
    );
  if (given.imageName)
    refuseWith(given, ['sourceRevision', 'buildPath'], 'give one image source: --image-name or --source-revision');
  if (given.buildPath && !given.sourceRevision) throw refusal('--build-path takes --source-revision <commit>');
  return Object.freeze({
    mode: given.expose ? 'expose' : 'rollout',
    deployId: given.deployId,
    instanceId: given.instanceId,
    instanceOnly: given.instanceOnly === true,
    env: given.env ?? '',
    deployment: given.deployment ?? '',
    recover: given.recover === true,
    replicas: given.replicas ?? null,
    traffic: given.traffic ?? '',
    image: given.deployment ? 'deployment' : given.imageName ? 'name' : given.sourceRevision ? 'revision' : 'declared',
    dryRun: given.dryRun === true,
    json: given.json === true,
    scope: scopeOf('instance', given),
  });
};

/**
 * The input of `template-deploy`: its mode, and the options of that mode. `publish` runs the build pipeline, with a
 * CD of one deployment after it only when `cd` is set.
 * @param {{path?: string, options?: object}} params
 * @returns {Readonly<object>} `mode` is a key of {@link TEMPLATE_DEPLOY_MODES}; `operation` is set with `cd`.
 * @memberof RunnerInput
 */
const templateDeployInputFactory = (params) => {
  const given = givenOptions('template-deploy', params);
  const has = (name) => Object.hasOwn(given, name);
  const lifecycle = Object.keys(LIFECYCLE_FLAGS).filter(has);
  if (lifecycle.length > 1) throw refusal(`${lifecycle.map(flagOf).join(' and ')}: give one lifecycle mode`);
  const mode = lifecycle.length ? LIFECYCLE_FLAGS[lifecycle[0]] : given.pr ? 'pull-request' : 'publish';
  const operation = deployOperationFactory(given);

  if (mode === 'publish') {
    if (has('issue') || has('keepIssueOpen')) throw refusal('--issue and --keep-issue-open take --pr');
    if (LIFECYCLE_OPTIONS.some(has))
      throw refusal(`${LIFECYCLE_OPTIONS.map(flagOf).join(', ')} take --plan, --execute or --deploy-plan`);
    if (given.cd && !has('deployId')) throw refusal('--cd takes --deploy-id <id>');
    if (given.cd && operation === 'deploy')
      throw refusal(
        '--cd publishes the source, then releases it: give --sync or --init. A deploy of a verified deployment ' +
          'publishes nothing: ssh-deploy --deploy-id <id> --deployment <id>',
      );
    if (!given.cd && has('deployId')) throw refusal('--deploy-id takes --cd: template-deploy runs no CD without it');
    for (const name of ['sync', 'init', 'buildBundle'])
      if (has(name) && !given.cd) throw refusal(`${flagOf(name)} takes --cd --deploy-id <id>`);
  }
  const { flag, options: accepted } = TEMPLATE_DEPLOY_MODES[mode];
  const refused = Object.keys(given).filter((name) => !accepted.includes(name));
  if (refused.length) throw refusal(`template-deploy ${flag} takes no ${refused.map(flagOf).join(', ')}`);
  return Object.freeze({
    ...given,
    mode,
    ...(mode === 'publish' && given.cd ? { operation } : {}),
  });
};

/**
 * The input of `get-traffic`: it names its environments, as its authorization scope does.
 * @param {{path?: string, options?: object}} params
 * @returns {object}
 * @memberof RunnerInput
 */
const trafficInputFactory = (params) => {
  const given = givenOptions('get-traffic', params);
  if (!given.env) throw refusal(`get-traffic: ${RUNNER_INPUTS['get-traffic'].usage}`);
  return given;
};

/** The factory of each runner whose options depend on each other. */
const INPUT_FACTORIES = Object.freeze({
  'deploy-state': deployStateInputFactory,
  'get-traffic': trafficInputFactory,
  sync: syncInputFactory,
  deploy: deployInputFactory,
  promote: promoteInputFactory,
  instance: instanceInputFactory,
  'instance-promote': instancePromoteInputFactory,
  'ssh-deploy': sshDeployInputFactory,
  'template-deploy': templateDeployInputFactory,
});

/**
 * The checked input of a runner: the result of its factory, else its given options with each one it requires. It
 * reads no file and no cluster.
 * @param {string} runner
 * @param {{path?: string, options?: object}} params
 * @returns {object}
 * @throws {Error} For an unknown runner, an option outside the contract, a wrong value or a missing option.
 * @memberof RunnerInput
 */
const runnerInputFactory = (runner, params) => {
  if (!Object.hasOwn(RUNNER_INPUTS, runner))
    throw refusal(`Runner not found: ${runner}. Runners: ${Object.keys(RUNNER_INPUTS).join(', ')}`);
  if (INPUT_FACTORIES[runner]) return INPUT_FACTORIES[runner](params);
  const given = givenOptions(runner, params);
  const { requires = [], usage } = RUNNER_INPUTS[runner];
  if (!given.path && requires.some((name) => !Object.hasOwn(given, name))) throw refusal(`${runner}: ${usage}`);
  return given;
};

export {
  COLOURS,
  RUNNER_INPUTS,
  TEMPLATE_DEPLOY_MODES,
  deployInputFactory,
  deployStateInputFactory,
  givenOptions,
  instanceInputFactory,
  instancePromoteInputFactory,
  optionTypeOf,
  promoteInputFactory,
  runnerInputFactory,
  scopeOptions,
  sshDeployInputFactory,
  syncInputFactory,
  templateDeployInputFactory,
};
