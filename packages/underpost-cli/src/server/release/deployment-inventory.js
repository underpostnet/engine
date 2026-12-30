/**
 * The deployment and CD inventory of a checkout. It starts from the routes of `engine-private/deploy/dd.routes` and
 * the deployments of `dd.cron`, and adds the configuration of each deployment, its instance families and each workflow
 * file. Each entry names the executor action, the operations and the grant scope that a CD request of it needs. Every
 * value comes from those sources. It reads no policy: the policy names the binding that holds a grant.
 * @module packages/underpost-cli/src/server/release/deployment-inventory.js
 * @namespace DeploymentInventory
 */

import fs from 'fs-extra';
import nodePath from 'node:path';
import { load as yamlLoad } from 'js-yaml';
import { headRevision } from '@underpostnet/runtime/git';
import { commandLineOptions, commandOperation, loadDeployCatalog } from '@underpostnet/runtime/catalog';
import {
  CONTROL_PLANE_SOURCE_NAME,
  channelRepository,
  engineSourceRepoFactory,
} from '@underpostnet/runtime/repository';
import { EXECUTOR_ACTIONS } from '../auth/executor-actions.js';
import { credentialFiles } from '../git/source-bundle.js';
import { CLASSES, OPERATIONS, ROUTES } from '../auth/operation-registry.js';
import {
  CD_SECRETS,
  WORKFLOW_DIRECTORY,
  deploymentTargetOf,
  instanceTargetsOf,
  workflowDeployIds,
} from './deployment-target.js';

/** The schema of the inventory document. */
const INVENTORY_SCHEMA = 1;

/** The deploy-target operations a CD workflow dispatches, as the executor names them: each is the script it runs. */
const TARGET_REQUESTS = Object.freeze({ deploy: 'deploy', 'sync-and-deploy': 'sync-deploy', init: 'init' });

/** The roles a grant set prefers, in order: the deploy role, then the read role. */
const ROLE_PREFERENCE = Object.freeze(['workload-operator', 'cluster-viewer']);

/** What each executor action verifies after it deploys, and how it goes back. */
const ACTION_EVIDENCE = Object.freeze({
  'deploy-target': {
    healthChecks: [
      'run deploy-state: the state of the target before a sync or an init changes it',
      'the rollout monitor: each pod of the candidate colour is Ready before the route moves',
    ],
    rollback: 'blue-green: the live colour serves until the promotion; deploy the previous verified deployment',
  },
  'deploy-instance': {
    healthChecks: [
      'the candidate colour of the instance family is Ready before its promotion',
      'the instance health URL answers after the promotion; the descriptor records verified',
    ],
    rollback: 'automatic: a failure after the promotion runs run instance-promote --rollback --recover',
  },
});

/** The value of a field that has no meaning for an entry, with the reason. */
const notApplicable = (reason) => `not-applicable: ${reason}`;

/** The deploy ids one list file of `engine-private/deploy` names, in its order. */
const listedDeployIds = (root, name) => {
  const file = nodePath.join(root, 'engine-private/deploy', name);
  return fs.existsSync(file)
    ? fs
        .readFileSync(file, 'utf8')
        .split(/[\s,]+/)
        .filter(Boolean)
    : [];
};

/** The host and path of each route of a deployment, from its `conf.server.json`. */
const routesOf = (root, deployId) => {
  const file = nodePath.join(root, 'engine-private/conf', deployId, 'conf.server.json');
  if (!fs.existsSync(file)) return null;
  return Object.entries(fs.readJsonSync(file)).flatMap(([host, paths]) =>
    Object.keys(paths ?? {}).map((path) => `${host}${path}`),
  );
};

/** The first node of the control group of production: the node whose executor takes a CD request. */
const executorNodeOf = (root) => {
  const file = nodePath.join(root, 'engine-private/deploy/conf.cluster.json');
  if (!fs.existsSync(file)) return '';
  return fs.readJsonSync(file).environments?.production?.nodes?.groups?.control?.[0] ?? '';
};

/**
 * The service principal and the Unix account of the CD workflows of one GitHub repository: one key per repository,
 * one binding per key.
 * @param {string} githubRepository - `owner/name`.
 * @returns {{principalId: string, unixUsername: string}}
 * @memberof DeploymentInventory
 */
const cdIdentityOf = (githubRepository) => {
  const name = githubRepository.split('/').pop();
  return { principalId: `service:cd-${name}`, unixUsername: `cd-${name}`.slice(0, 32) };
};

/** The operations and the merged scope of a set of executor requests. */
const requestContract = (action, requests) => {
  const operations = requests.flatMap((args) => EXECUTOR_ACTIONS[action].operations(args));
  const grantScopes = {};
  for (const { scope } of operations)
    for (const [dimension, values] of Object.entries(scope))
      grantScopes[dimension] = [...new Set([...(grantScopes[dimension] ?? []), ...values])].sort();
  return { operationIds: [...new Set(operations.map(({ operation }) => operation))].sort(), grantScopes };
};

/** The ids an entry of the catalog names: one operation, or the candidates of a choice. */
const idsOf = (entry) => (typeof entry === 'function' ? entry.ids : entry ? [entry] : []);

/** An engine CLI call of a deploy script: `node bin <command> [<verb>]`, or `release_cli "$<root>" <command> [<verb>]`. */
const ENGINE_CALL = /(?:node bin|release_cli[ \t]+"\$[A-Za-z_]+")[ \t]+(?!\/)([a-z][a-z-]*)(?:[ \t]+([a-z][a-z-]*))?/g;

/** A shell word that hands the arguments of a function on: `$*`, `"$@"` or `$(printf '%q ' "$@")`. */
const FORWARD = /^(\$\*|\$@|\$\(printf)/;

/** A function that gives its own arguments to a Release Job: the product command words after `--`. */
const RELEASE_JOB_FORWARD = /\bsource-release job\b.*\s--\s+"\$@"/;

/** The words of a shell command line, without quotes. */
const tokensOf = (line) => line.replace(/["']/g, '').trim().split(/\s+/).filter(Boolean);

/**
 * The product CLI calls of shell text: each `node bin/<cli> ...` line and each call of a wrapper function. A wrapper
 * hands its arguments on to the CLI after its fixed words (`prefix`); a call of it starts at the first word that
 * continues a command of the catalog.
 * @param {string} text
 * @param {{bins: string[], commands: Object<string, string>, wrappers: Map<string, string[]>}} product
 * @returns {Array<{command: string, operation?: string, forward?: string[], problem?: string}>}
 */
const productCallsOf = (text, { bins, commands, wrappers }) => {
  const paths = Object.keys(commands).map((declaration) => declaration.split(/ (?=--)/)[0].split(' '));
  const opens = (words) => paths.some((path) => words.every((word, index) => path[index] === word));
  const callOf = (cli, prefix, tokens, direct) => {
    let start = -1;
    for (let index = 0; index < tokens.length && start < 0; index++) {
      if (FORWARD.test(tokens[index])) return { command: `${cli} ${prefix.join(' ')}`.trim(), forward: prefix };
      if (opens([...prefix, tokens[index]])) start = index;
      else if (direct) break;
    }
    if (start < 0) return { command: `${cli} ${tokens.join(' ')}`.trim(), problem: 'names no command of the catalog' };
    const words = [...prefix];
    let index = start;
    for (; index < tokens.length && !tokens[index].startsWith('--') && !tokens[index].includes('$'); index++)
      words.push(tokens[index]);
    const command = `${cli} ${words.join(' ')}`;
    const operation = commandOperation(commands, words, commandLineOptions(tokens.slice(index)));
    if (operation) return { command, operation };
    if (FORWARD.test(tokens[index] ?? '')) return { command, forward: words };
    return { command, problem: tokens[index]?.includes('$') ? 'names its command at run time' : 'names no command' };
  };
  const calls = [];
  const lines = text.replace(/^\s*#.*$/gm, '');
  for (const [, name, rest] of lines.matchAll(/node bin\/([a-z][a-z0-9-]*)(?:\.js)?(?=[\s"'])([^\n;&|)]*)/g))
    calls.push(
      bins.includes(name)
        ? callOf(`node bin/${name}`, [], tokensOf(rest), true)
        : { command: `node bin/${name}`, problem: `bin/${name} is no CLI of this deployment` },
    );
  for (const [wrapper, prefix] of wrappers)
    for (const [, rest] of lines.matchAll(new RegExp(`(?:^|[\\s;&|(])${wrapper}(?=\\s)([^\\n;&|)]*)`, 'g')))
      calls.push(callOf(`node bin/${bins[0]}`, prefix, tokensOf(rest), false));
  return calls;
};

/**
 * The operations of the CLI calls a deploy script reaches: the shell functions it calls, through the libraries it
 * sources, and each engine call (`ENGINE_CALL`) with literal words in it. A call whose verb is a variable names no
 * operation here. Each product CLI call resolves through the `commands` capability of the catalog; a call that names
 * its command at run time, or a command the catalog does not declare, is a problem.
 * @param {string} root
 * @param {string} script - The script path, from the root.
 * @param {object} [catalog] - The catalog of the deployment: `packageBin` and `capabilities.commands`.
 * @returns {{operationIds: string[], productCommands: Array<{command: string, operation: string|null,
 *   problem?: string}>}}
 * @memberof DeploymentInventory
 */
const scriptOperations = (root, script, catalog = {}) => {
  const functions = new Map();
  const tops = [];
  const read = (file, seen = new Set()) => {
    if (seen.has(file) || !fs.existsSync(file)) return;
    seen.add(file);
    const text = fs.readFileSync(file, 'utf8');
    for (const [, sourced] of text.matchAll(/^\s*source\s+"\$(?:SCRIPT_DIR|LIB_DIR)\/([^"]+)"/gm))
      read(nodePath.join(nodePath.dirname(file), sourced), seen);
    for (const [, name, body] of text.matchAll(/^([a-z_][a-z0-9_]*)\(\)\s*\{\n([\s\S]*?)\n\}$/gm))
      functions.set(name, body);
    tops.push(text.replace(/^[a-z_][a-z0-9_]*\(\)\s*\{\n[\s\S]*?\n\}$/gm, ''));
  };
  read(nodePath.join(root, script));
  const top = tops.at(-1) ?? '';
  const reached = [top];
  const called = new Set();
  for (let index = 0; index < reached.length; index++)
    for (const word of reached[index].match(/[a-z_][a-z0-9_]*/g) ?? [])
      if (functions.has(word) && !called.has(word)) {
        called.add(word);
        reached.push(functions.get(word));
      }
  const text = reached.join('\n').replace(/\\\n\s*/g, ' ');
  const operationIds = new Set();
  for (const [, command, verb] of text.matchAll(ENGINE_CALL)) {
    const key = ROUTES[`${command} ${verb}`] ? `${command} ${verb}` : command;
    const route = ROUTES[key];
    if (!route) continue;
    const ids = route.verbs ? (key === command ? idsOf(route.verbs[verb]) : []) : idsOf(route.otherwise);
    for (const id of ids) operationIds.add(id);
  }
  const product = {
    bins: Object.keys(catalog.packageBin ?? {}),
    commands: catalog.capabilities?.commands ?? {},
    wrappers: new Map(),
  };
  const bodies = [...called].map((name) => [name, functions.get(name).replace(/\\\n\s*/g, ' ')]);
  for (let grown = true; grown;) {
    grown = false;
    for (const [name, body] of bodies)
      if (!product.wrappers.has(name)) {
        const forward = RELEASE_JOB_FORWARD.test(body)
          ? { forward: [] }
          : productCallsOf(body, product).find((call) => call.forward);
        if (forward) {
          product.wrappers.set(name, forward.forward);
          grown = true;
        }
      }
  }
  const productCommands = new Map();
  for (const [name, body] of [['', top.replace(/\\\n\s*/g, ' ')], ...bodies])
    for (const call of productCallsOf(body, product)) {
      if (call.forward && product.wrappers.has(name)) continue;
      const entry = call.operation
        ? { command: call.command, operation: call.operation }
        : { command: call.command, operation: null, problem: call.problem ?? 'names its command at run time' };
      productCommands.set(`${entry.command} ${entry.operation}`, entry);
    }
  return { operationIds: [...operationIds].sort(), productCommands: [...productCommands.values()] };
};

/** The product CLI calls of several scripts, each once. */
const uniqueCommands = (calls) => [
  ...new Map(calls.map((call) => [`${call.command} ${call.operation}`, call])).values(),
];

/** The operations the resolved product CLI calls run. */
const operationsOfCommands = (calls) => calls.map(({ operation }) => operation).filter(Boolean);

/**
 * The grants a CD binding needs for its request and for the CLI calls of its scripts: the fewest roles that grant
 * every protected or read operation, each with the scope of the target in the dimensions its operations check.
 * @param {string[]} operationIds
 * @param {{deployIds: string[], environments: string[], instanceIds?: string[], nodeIds: string[]}} target
 * @returns {Array<{role: string, scope: object, operations: string[]}>}
 * @memberof DeploymentInventory
 */
const grantsOf = (operationIds, target) => {
  const gated = [...new Set(operationIds)]
    .sort()
    .filter((id) => [CLASSES.PROTECTED, CLASSES.READ].includes(OPERATIONS[id]?.class));
  const chosen = new Map();
  for (const id of gated) {
    const { roles } = OPERATIONS[id];
    if (!roles.length) continue;
    const role =
      roles.find((candidate) => chosen.has(candidate)) ??
      ROLE_PREFERENCE.find((candidate) => roles.includes(candidate)) ??
      roles[0];
    chosen.set(role, [...(chosen.get(role) ?? []), id]);
  }
  return [...chosen].map(([role, operations]) => {
    const dimensions = new Set(operations.flatMap((id) => OPERATIONS[id].scopes));
    return {
      role,
      scope: Object.fromEntries([...dimensions].sort().map((dimension) => [dimension, target[dimension] ?? []])),
      operations,
    };
  });
};

/**
 * One workflow file, classified by what it does: it takes a deployment, sends a deploy-instance request, reaches no
 * host (`workflow-only`) or validates (`ci`).
 */
const workflowOf = (root, file) => {
  const source = fs.readFileSync(nodePath.join(root, WORKFLOW_DIRECTORY, file), 'utf8');
  const document = yamlLoad(source) ?? {};
  const deployIds = workflowDeployIds(source);
  const instance = /--action deploy-instance/.test(source)
    ? {
        deployId: /deployId: "([^"]+)"/.exec(source)?.[1] ?? '',
        instanceId: /instanceId: "([^"]+)"/.exec(source)?.[1] ?? '',
      }
    : null;
  const steps = Object.values(document.jobs ?? {}).flatMap((job) => job?.steps ?? []);
  const jobPermissions = Object.values(document.jobs ?? {}).map((job) => job?.permissions);
  const readsHostSecrets = CD_SECRETS.some((name) => source.includes(`secrets.${name}`));
  // A runner may use sudo for itself; a step that holds host secrets reaches the host only through the executor.
  const remoteShell = steps.some(({ run = '' }) => /(^|[\s;&|(])(sudo|ssh|scp)\s/m.test(run));
  const kind = deployIds.length
    ? 'deployment-target'
    : instance
      ? 'instance-target'
      : file.endsWith('.cd.yml')
        ? 'workflow-only'
        : 'ci';
  return {
    workflowFile: `${WORKFLOW_DIRECTORY}/${file}`,
    kind,
    triggers: Object.keys(document.on ?? {}).sort(),
    guardRepositories: [...new Set([...source.matchAll(/github\.repository == '([^']+)'/g)].map(([, slug]) => slug))],
    deployIds,
    instance,
    readsHostSecrets,
    sendsRequest: source.includes('packages/underpost-cli/bin/request.js'),
    tokenPermissions: { workflow: document.permissions ?? null, jobs: jobPermissions.filter(Boolean) },
    legacyShell: steps.some(({ uses = '' }) => /ssh/i.test(uses)) || (readsHostSecrets && remoteShell),
  };
};

/**
 * The inventory of a checkout: one entry for each routed or cron deployment and each instance family, and the class of
 * each workflow file.
 * @param {{root?: string, owner?: string}} [options] - `owner`: the GitHub account of the repositories.
 * @returns {Promise<{schema: number, sources: object, entries: object[], workflows: object[], credentials: object[]}>}
 *   `credentials`: each tracked file of engine-private that holds a GitHub credential.
 * @memberof DeploymentInventory
 */
const deploymentInventory = async ({ root = '.', owner = process.env.GITHUB_USERNAME || 'underpostnet' } = {}) => {
  const routes = listedDeployIds(root, 'dd.routes');
  const cron = listedDeployIds(root, 'dd.cron');
  const directory = nodePath.join(root, WORKFLOW_DIRECTORY);
  const workflows = (fs.existsSync(directory) ? fs.readdirSync(directory) : [])
    .filter((file) => /\.ya?ml$/.test(file))
    .sort()
    .map((file) => workflowOf(root, file));
  const executorNode = executorNodeOf(root);
  const configurationRepository = `${owner}/engine-private`;
  const runtimeRepository = `${owner}/${CONTROL_PLANE_SOURCE_NAME}`;
  const entries = [];

  for (const deployId of [...new Set([...routes, ...cron])]) {
    const routed = routes.includes(deployId);
    const catalog = await loadDeployCatalog(deployId, { root });
    const target = await deploymentTargetOf(deployId, { root });
    const workflow = workflows.find(({ workflowFile }) => workflowFile === target.cdWorkflowPath) ?? null;
    const githubRepository = workflow?.guardRepositories[0] ?? `${owner}/${target.deployConfId}`;
    const requests = Object.values(TARGET_REQUESTS).map((operation) => ({
      deployId,
      operation,
      environment: 'production',
    }));
    const contract = requestContract('deploy-target', requests);
    const cdWorkflow = routed && workflow;
    const scripts = Object.values(TARGET_REQUESTS).map((operation) =>
      fs.existsSync(nodePath.join(root, 'deploy', deployId, `${operation}.sh`))
        ? `deploy/${deployId}/${operation}.sh`
        : `deploy/lib/generic/${operation}.sh`,
    );
    const closure = scripts.map((script) => scriptOperations(root, script, catalog));
    const productCommands = uniqueCommands(closure.flatMap(({ productCommands }) => productCommands));
    const scriptOperationIds = [
      ...new Set([...closure.flatMap(({ operationIds }) => operationIds), ...operationsOfCommands(productCommands)]),
    ].sort();
    const scope = { deployIds: [deployId], environments: ['production'], nodeIds: [executorNode] };
    entries.push({
      routeId: routed ? deployId : notApplicable(`${deployId} is a cron deployment: it serves no route`),
      deployId,
      instanceId: notApplicable('the deployment as a whole'),
      routeStatus: routed ? 'active' : 'non-routed',
      routes: routesOf(root, deployId),
      product: catalog.displayName || catalog.packageName || deployId,
      sourceRepository: {
        public: `${owner}/${engineSourceRepoFactory(deployId)}`,
        private: `${owner}/${engineSourceRepoFactory(deployId, 'private')}`,
      },
      configurationRepository: `${configurationRepository}:conf/${deployId}`,
      runtimeRepository,
      environment: 'production',
      githubRepository: cdWorkflow ? githubRepository : notApplicable('no CD workflow deploys it'),
      workflowFile: cdWorkflow
        ? workflow.workflowFile
        : notApplicable('the fleet sync converges it: cron --setup-start --apply, as service:fleet-sync'),
      workflowTriggers: cdWorkflow ? workflow.triggers : [],
      workflowIdentity: cdWorkflow ? cdIdentityOf(githubRepository) : notApplicable('no CD workflow'),
      executorAction: cdWorkflow ? 'deploy-target' : 'cli',
      executorNode,
      executorScripts: cdWorkflow ? scripts : [],
      operationIds: cdWorkflow ? contract.operationIds : ['cron.apply'],
      grantScopes: cdWorkflow ? contract.grantScopes : { deployIds: [deployId] },
      scriptOperationIds: cdWorkflow ? scriptOperationIds : [],
      productCommands: cdWorkflow ? productCommands : [],
      grants: cdWorkflow
        ? grantsOf([...contract.operationIds, ...scriptOperationIds], scope)
        : notApplicable('service:fleet-sync holds cron.apply through its fleet-sync-operator grant'),
      ...(cdWorkflow
        ? ACTION_EVIDENCE['deploy-target']
        : {
            healthChecks: ['cron --setup-start --apply'],
            rollback: 'the fleet sync of the previous deployment set',
          }),
    });

    for (const instance of instanceTargetsOf(deployId, { root })) {
      const sender = workflows.find(
        (candidate) =>
          candidate.instance?.deployId === deployId && candidate.instance?.instanceId === instance.instanceId,
      );
      const repository = sender?.guardRepositories[0] ?? notApplicable('no workflow sends its request');
      const instanceContract = requestContract('deploy-instance', [
        { deployId, instanceId: instance.instanceId, environment: 'production' },
      ]);
      const instanceClosure = instance.script
        ? scriptOperations(root, instance.script, catalog)
        : { operationIds: [], productCommands: [] };
      const instanceOperationIds = [
        ...new Set([...instanceClosure.operationIds, ...operationsOfCommands(instanceClosure.productCommands)]),
      ].sort();
      entries.push({
        routeId: deployId,
        deployId,
        instanceId: instance.instanceId,
        routeStatus: routed ? 'active' : 'non-routed',
        routes: instance.variants.length
          ? instance.variants.map((variant) => `${instance.host}${variant}`)
          : [`${instance.host}${instance.path}`],
        product: instance.runtime,
        sourceRepository: instance.repository
          ? { public: instance.repository, private: channelRepository(instance.repository, 'private') }
          : notApplicable('the instance names no source repository'),
        configurationRepository: `${configurationRepository}:conf/${deployId}/conf.instances.json`,
        runtimeRepository,
        environment: 'production',
        githubRepository: repository,
        workflowFile: sender?.workflowFile ?? notApplicable('no workflow sends its request'),
        workflowTriggers: sender?.triggers ?? [],
        workflowIdentity: sender ? cdIdentityOf(repository) : notApplicable('no CD workflow'),
        executorAction: 'deploy-instance',
        executorNode,
        executorScript: instance.script || notApplicable('no deploy script declares this instance'),
        operationIds: instanceContract.operationIds,
        grantScopes: instanceContract.grantScopes,
        scriptOperationIds: instanceOperationIds,
        productCommands: instanceClosure.productCommands,
        grants: grantsOf([...instanceContract.operationIds, ...instanceOperationIds], {
          deployIds: [deployId],
          environments: ['production'],
          instanceIds: [instance.instanceId],
          nodeIds: [executorNode],
        }),
        ...ACTION_EVIDENCE['deploy-instance'],
      });
    }
  }

  return {
    schema: INVENTORY_SCHEMA,
    revisions: { engine: headRevision(root), engine_private: headRevision(nodePath.join(root, 'engine-private')) },
    sources: {
      routes: 'engine-private/deploy/dd.routes',
      cron: 'engine-private/deploy/dd.cron',
      deployments: 'engine-private/conf/<deploy-id>/conf.server.json',
      instances: 'engine-private/conf/<deploy-id>/conf.instances.json',
      catalogs: 'the catalog of each deployment (cdWorkflow)',
      workflows: WORKFLOW_DIRECTORY,
      executorActions: 'packages/underpost-cli/src/server/auth/executor-actions.js',
      operations: 'packages/underpost-cli/src/server/auth/operation-registry.js',
    },
    entries,
    workflows,
    // Every node holds engine-private: a GitHub credential in it reaches the worker and the hub too.
    credentials: fs.existsSync(nodePath.join(root, 'engine-private', '.git'))
      ? credentialFiles({ dir: nodePath.join(root, 'engine-private') }).map((path) => ({
          path: `engine-private/${path}`,
          finding: 'a GitHub credential that every node receives',
        }))
      : [],
  };
};

/** Whether a `permissions` value of a workflow grants a write scope to the job token. */
const writesWith = (permissions) =>
  permissions === 'write-all' ||
  (typeof permissions === 'object' && Object.values(permissions ?? {}).some((value) => value === 'write'));

/**
 * The completeness defects of an inventory: each one names the entry or the workflow that breaks an invariant.
 * @param {Awaited<ReturnType<typeof deploymentInventory>>} inventory
 * @returns {string[]} Empty when the inventory is complete.
 * @memberof DeploymentInventory
 */
const inventoryDefects = ({ entries, workflows }) => {
  const defects = [];
  const deployments = entries.filter(({ instanceId }) => `${instanceId}`.startsWith('not-applicable'));
  const instances = entries.filter(({ instanceId }) => !`${instanceId}`.startsWith('not-applicable'));
  for (const entry of deployments) {
    if (entry.routes === null) defects.push(`${entry.deployId}: no engine-private/conf/${entry.deployId}`);
    if (entry.routeStatus === 'active' && `${entry.workflowFile}`.startsWith('not-applicable'))
      defects.push(`${entry.deployId}: a routed deployment has no CD workflow`);
  }
  for (const entry of instances) {
    if (`${entry.executorScript}`.startsWith('not-applicable'))
      defects.push(`${entry.deployId}/${entry.instanceId}: no deploy script declares the instance`);
    if (`${entry.workflowFile}`.startsWith('not-applicable'))
      defects.push(`${entry.deployId}/${entry.instanceId}: no CD workflow sends its deploy-instance request`);
  }
  for (const entry of entries) {
    const target = instances.includes(entry) ? `${entry.deployId}/${entry.instanceId}` : entry.deployId;
    for (const { command, operation, problem } of entry.productCommands ?? [])
      if (!operation) defects.push(`${target}: ${command} ${problem}`);
      else if (!OPERATIONS[operation])
        defects.push(`${target}: ${command} names ${operation}, no operation of the catalog`);
  }
  const identities = new Map();
  for (const entry of entries.filter(({ workflowIdentity }) => typeof workflowIdentity === 'object')) {
    const scopes = identities.get(entry.workflowIdentity.principalId) ?? new Set();
    scopes.add(`${entry.deployId}/${entry.instanceId}`);
    identities.set(entry.workflowIdentity.principalId, scopes);
  }
  for (const [principalId, targets] of identities)
    if (targets.size > 1) defects.push(`${principalId}: one CD identity deploys ${[...targets].join(', ')}`);
  const inventoried = new Set(entries.map(({ workflowFile }) => workflowFile));
  for (const workflow of workflows) {
    const name = workflow.workflowFile;
    if (workflow.legacyShell) defects.push(`${name}: it reaches a host over a raw SSH action, ssh or sudo`);
    if ((workflow.readsHostSecrets || workflow.sendsRequest) && !inventoried.has(name))
      defects.push(`${name}: it reaches a host but deploys no inventoried target`);
    if (workflow.readsHostSecrets && !workflow.sendsRequest)
      defects.push(`${name}: it reads host secrets but sends no executor request`);
    if ((workflow.readsHostSecrets || workflow.sendsRequest) && workflow.guardRepositories.length !== 1)
      defects.push(`${name}: a CD that reaches a host runs in exactly one repository`);
    if (workflow.kind === 'workflow-only' && !workflow.guardRepositories.length)
      defects.push(`${name}: a CD runs only in the repositories its guard names`);
    if (workflow.readsHostSecrets || workflow.sendsRequest) {
      const { workflow: declared, jobs } = workflow.tokenPermissions;
      if (declared === null || writesWith(declared) || jobs.some(writesWith))
        defects.push(`${name}: the job token of a CD that reaches a host declares read access at most`);
      if (workflow.triggers.some((trigger) => trigger.startsWith('pull_request')))
        defects.push(`${name}: a pull request never runs a CD that reaches a host`);
    }
  }
  return defects;
};

export { INVENTORY_SCHEMA, cdIdentityOf, deploymentInventory, inventoryDefects, scriptOperations };
