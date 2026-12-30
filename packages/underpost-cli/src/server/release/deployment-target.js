/**
 * Deployment targets: the runtime deployments a CD workflow delivers, and the operation it runs. The configuration
 * names the deployments, and the catalog of each deployment names its CD workflow. A CD workflow file is a generated
 * projection of that declaration: it is checked against the contract, and no target is read from it. Static and
 * read-only: it reads local files, never GitHub.
 * @module packages/underpost-cli/src/server/release/deployment-target.js
 * @namespace DeploymentTarget
 */

import fs from 'fs-extra';
import nodePath from 'node:path';
import { load as yamlLoad } from 'js-yaml';
import { loadDeployCatalog } from '@underpostnet/runtime/catalog';
import { engineSourceRepoFactory, parseRepositoryName } from '@underpostnet/runtime/repository';
import { DEPLOY_ID_PATTERN } from '../network/router.js';

/**
 * The deployment operations, with what each one does to a target.
 * @constant {Object<string, string>}
 * @memberof DeploymentTarget
 */
const DEPLOY_OPERATIONS = Object.freeze({
  deploy:
    'Reconciles one verified deployment of an initialized target with its descriptor. It builds nothing, pulls no ' +
    'source and changes no route.',
  'sync-and-deploy': 'Pins the approved source and configuration, reconciles them on the target, then deploys.',
  init: 'Initializes a target that has no deployment. It refuses a target that has one.',
});

/** The directory of the workflows, and the dispatch inputs that carry a target. */
const WORKFLOW_DIRECTORY = '.github/workflows';
const TARGET_INPUTS = Object.freeze({
  deployId: 'deploy_id',
  deployConfId: 'deploy_conf_id',
  operation: 'deploy_operation',
  deployment: 'deployment_id',
});

/** The secrets a CD workflow reads: the SSH access of its host. */
const CD_SECRETS = Object.freeze(['SSH_HOST', 'SSH_USERNAME', 'SSH_PRIV_KEY', 'SSH_PORT', 'SSH_KNOWN_HOSTS']);

/** The job token scopes a CD workflow may declare: none, or a read of its own repository for the request client. */
const CD_TOKEN_SCOPES = Object.freeze(['{}', '{"contents":"read"}']);

const refusal = (message) => Object.assign(new Error(message), { expected: true });

/**
 * The deployment operation the operation flags select: `deploy` without a flag.
 * @param {{sync?: boolean, init?: boolean}} [flags]
 * @returns {string} A key of {@link DEPLOY_OPERATIONS}.
 * @throws {Error} When both flags are set.
 * @memberof DeploymentTarget
 */
const deployOperationFactory = ({ sync = false, init = false } = {}) => {
  if (sync && init) throw refusal('--sync and --init each select one operation: give one of them');
  return sync ? 'sync-and-deploy' : init ? 'init' : 'deploy';
};

/**
 * The deployments the configuration of a checkout holds: each one has a `conf.server.json`.
 * @param {string} [root='.'] - The checkout.
 * @returns {string[]} Sorted deploy ids; empty when the checkout has no private configuration.
 * @memberof DeploymentTarget
 */
const configuredDeployIds = (root = '.') => {
  const confRoot = nodePath.join(root, 'engine-private/conf');
  if (!fs.existsSync(confRoot)) return [];
  return fs
    .readdirSync(confRoot)
    .filter((deployId) => fs.existsSync(nodePath.join(confRoot, deployId, 'conf.server.json')))
    .sort();
};

/**
 * The CD declaration of one deployment, from its catalog: the workflow its product owns, else the generic workflow of
 * its workload source repository. It reads no workflow file.
 * @param {string} deployId
 * @param {{root?: string}} [options]
 * @returns {Promise<{deployId: string, deployConfId: string, cdWorkflow: string, cdWorkflowPath: string,
 *   generic: boolean, operations: string[]}>}
 * @throws {Error} When the id is not `dd-<id>`.
 * @memberof DeploymentTarget
 */
const deploymentTargetOf = async (deployId, { root = '.' } = {}) => {
  if (!DEPLOY_ID_PATTERN.test(`${deployId ?? ''}`)) throw refusal(`"${deployId ?? ''}" is not a deploy id dd-<id>`);
  const owned = (await loadDeployCatalog(deployId, { root })).capabilities?.cdWorkflow;
  const cdWorkflowPath = owned ?? `${WORKFLOW_DIRECTORY}/${engineSourceRepoFactory(deployId)}.cd.yml`;
  const cdWorkflow = nodePath.posix.basename(cdWorkflowPath);
  return {
    deployId,
    deployConfId: cdWorkflow.slice(0, -'.cd.yml'.length),
    cdWorkflow,
    cdWorkflowPath,
    generic: !owned,
    operations: Object.keys(DEPLOY_OPERATIONS),
  };
};

/** The options of a `choice` dispatch input; empty for another input type. */
const choiceOptions = (input) =>
  input?.type === 'choice' && Array.isArray(input.options) ? input.options.map((option) => `${option}`) : [];

/**
 * The deploy ids a workflow text takes as its `deploy_id` input. It names what a file claims to deploy, so that the
 * claim is checked: it is never the list of the targets.
 * @param {string} source - The text of a workflow.
 * @returns {string[]} Empty for a workflow that takes no deployment.
 * @memberof DeploymentTarget
 */
const workflowDeployIds = (source) =>
  choiceOptions(yamlLoad(source)?.on?.workflow_dispatch?.inputs?.[TARGET_INPUTS.deployId]);

/**
 * The defects of one CD workflow against the contract of its target: the manual dispatch, the typed inputs, the
 * repository guard of each job, the token permissions, the secrets it reads and the pin of each action.
 * @param {object} params
 * @param {object} params.target - A result of {@link deploymentTargetOf}.
 * @param {string} params.source - The text of the workflow.
 * @returns {string[]} Empty when the workflow keeps the contract.
 * @memberof DeploymentTarget
 */
const workflowContractDefects = ({ target, source }) => {
  const workflow = yamlLoad(source);
  const inputs = workflow?.on?.workflow_dispatch?.inputs;
  if (!inputs) return ['it takes no manual dispatch'];
  const expected = {
    [TARGET_INPUTS.deployId]: [target.deployId],
    [TARGET_INPUTS.deployConfId]: [target.deployConfId],
    [TARGET_INPUTS.operation]: target.operations,
  };
  const defects = Object.entries(expected).flatMap(([name, options]) => {
    if (!Object.hasOwn(inputs, name)) return [`it has no input ${name}`];
    const declared = choiceOptions(inputs[name]);
    if (inputs[name].required !== true) return [`${name} is not a required choice`];
    return declared.join() === options.join() ? [] : [`${name} takes ${declared.join(', ') || 'no choice'}`];
  });
  const deployment = inputs[TARGET_INPUTS.deployment];
  if (!deployment) defects.push(`it has no input ${TARGET_INPUTS.deployment}`);
  else if (deployment.type !== 'string' || deployment.required === true)
    defects.push(`${TARGET_INPUTS.deployment} is not an optional string: only a deploy names one`);
  const scopes = Object.values(workflow.jobs ?? {}).map((job) => job?.permissions);
  if (workflow.permissions === undefined) defects.push('it declares no permissions: the default token can write');
  if (
    (workflow.permissions !== undefined && JSON.stringify(workflow.permissions) !== '{}') ||
    scopes.some((scope) => scope !== undefined && !CD_TOKEN_SCOPES.includes(JSON.stringify(scope)))
  )
    defects.push(
      'it grants its job token more than a read of its repository: the jobs reach the host with their own secrets',
    );
  const guard = new RegExp(`github\\.repository == '[^'/]+/${target.deployConfId}'`);
  for (const [name, job] of Object.entries(workflow.jobs ?? {}))
    if (!guard.test(`${job?.if ?? ''}`))
      defects.push(`job ${name} runs in any repository: guard it with github.repository == '<owner>/${target.deployConfId}'`);
  const secrets = [...new Set([...source.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map(([, name]) => name))];
  for (const name of secrets.filter((secret) => !CD_SECRETS.includes(secret)))
    defects.push(`it reads the secret ${name}: a CD workflow reads ${CD_SECRETS.join(', ')}`);
  for (const [, action] of source.matchAll(/^\s*(?:-\s+)?uses:\s*(\S+)/gm))
    if (!action.startsWith('./') && !/@[0-9a-f]{40}$/.test(action))
      defects.push(`it runs ${action}: an action is pinned by its commit`);
  return defects;
};

/**
 * The target of one deploy id for one operation, from the configuration and the catalog. No name follows from another
 * name here: the catalog declares the workflow, and the repository naming module checks its configuration.
 * @param {object} params
 * @param {string} params.deployId - The runtime deployment.
 * @param {string} [params.operation='deploy'] - A key of {@link DEPLOY_OPERATIONS}.
 * @param {string} [params.deployment] - The verified deployment a `deploy` reconciles.
 * @param {string} params.owner - The GitHub owner of the repositories.
 * @param {string} [params.root='.'] - The checkout.
 * @returns {Promise<Readonly<{deployId: string, deployConfId: string, operation: string, supportedOperations: string[],
 *   sourceRepository: string, cdRepository: string, cdWorkflow: string, cdWorkflowPath: string, generic: boolean,
 *   inputs: Object<string, string>}>>} `cdRepository` is the workload source repository, which carries the generated
 *   copy of the CD workflow: the only repository a CD dispatch reaches.
 * @throws {Error} When the configuration holds no such deployment, or its workflow is absent or breaks the contract.
 * @memberof DeploymentTarget
 */
const deploymentTargetFactory = async ({ deployId, operation = 'deploy', deployment = '', owner, root = '.' }) => {
  if (!Object.hasOwn(DEPLOY_OPERATIONS, operation))
    throw refusal(`Unknown deployment operation "${operation}": one of ${Object.keys(DEPLOY_OPERATIONS).join(', ')}`);
  if (!owner) throw refusal('The GitHub owner of the deployment repositories is not set (GITHUB_USERNAME)');
  const configured = configuredDeployIds(root);
  if (!configured.includes(deployId))
    throw refusal(
      `Unknown deployment "${deployId ?? ''}": the configuration of this checkout holds ` +
        `${configured.join(', ') || 'no deployment'}`,
    );
  const target = await deploymentTargetOf(deployId, { root });
  const { deployConfId, cdWorkflow, cdWorkflowPath, generic, operations } = target;
  const source = parseRepositoryName(deployConfId);
  if (source.role !== 'workload-source')
    throw refusal(`${deployId} declares ${cdWorkflowPath}: ${deployConfId} is not a workload source repository`);
  const file = nodePath.join(root, cdWorkflowPath);
  if (!fs.existsSync(file))
    throw refusal(
      `${deployId} has no CD workflow ${cdWorkflowPath} in this checkout. ` +
        (generic
          ? `Run "release --generic-target ${deployId}", then publish ${deployConfId}.`
          : `Its catalog declares it: add the workflow, then publish ${deployConfId}.`),
    );
  const defects = workflowContractDefects({ target, source: fs.readFileSync(file, 'utf8') });
  if (defects.length) throw refusal(`${cdWorkflowPath} breaks the contract of ${deployId}: ${defects.join('; ')}`);
  const sourceRepository = `${owner}/${source.name}`;
  return Object.freeze({
    deployId,
    deployConfId,
    operation,
    supportedOperations: Object.freeze([...operations]),
    sourceRepository,
    cdRepository: sourceRepository,
    cdWorkflow,
    cdWorkflowPath,
    generic,
    inputs: Object.freeze({
      [TARGET_INPUTS.deployId]: deployId,
      [TARGET_INPUTS.deployConfId]: deployConfId,
      [TARGET_INPUTS.operation]: operation,
      [TARGET_INPUTS.deployment]: deployment,
    }),
  });
};

/** A runtime name of an instance family: the directory of its deploy script under `deploy/`. */
const RUNTIME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * The instance families one deployment configures (`conf.instances.json`), each with the deploy script of its runtime:
 * `deploy/<runtime>/deploy.sh`, which must declare that deployment and that instance id. A family whose script is
 * absent or declares another target has no script.
 * @param {string} deployId
 * @param {{root?: string}} [options]
 * @returns {Array<{deployId: string, instanceId: string, runtime: string, repository: string, host: string,
 *   path: string, variants: string[], script: string}>} Empty when the deployment configures no instance.
 * @memberof DeploymentTarget
 */
const instanceTargetsOf = (deployId, { root = '.' } = {}) => {
  const file = nodePath.join(root, 'engine-private/conf', deployId, 'conf.instances.json');
  if (!fs.existsSync(file)) return [];
  return fs.readJsonSync(file).map(({ id, runtime = '', metadata = {}, host = '', path = '/', multiInstance }) => {
    const script = RUNTIME.test(runtime) ? `deploy/${runtime}/deploy.sh` : '';
    const text =
      script && fs.existsSync(nodePath.join(root, script)) ? fs.readFileSync(nodePath.join(root, script), 'utf8') : '';
    const declares = (name, value) => text.split('\n').includes(`${name}=${value}`);
    return {
      deployId,
      instanceId: id,
      runtime,
      repository: metadata.repository ?? '',
      host,
      path,
      variants: multiInstance?.variants ?? [],
      script: declares('DEPLOY_ID', deployId) && declares('INSTANCE_ID', id) ? script : '',
    };
  });
};

/**
 * Refuses a dispatch that the workflow of a repository does not take: each input of the target is a declared input,
 * and its value is an option of a `choice` input. A repository that carries an earlier copy of the workflow is
 * refused before the request.
 * @param {object} params
 * @param {object} params.target - A result of {@link deploymentTargetFactory}.
 * @param {string} params.repository - The repository the dispatch goes to.
 * @param {string} params.ref - The branch that holds the workflow.
 * @param {string|null} params.source - The text of the workflow on that branch; null when the branch has none.
 * @returns {void}
 * @throws {Error} When the workflow is absent, takes no manual dispatch, or does not take an input or its value.
 * @memberof DeploymentTarget
 */
const assertWorkflowTakes = ({ target, repository, ref, source }) => {
  const where = `${target.cdWorkflow} of ${repository} on ${ref}`;
  const publish = `Publish ${target.deployConfId} so that the repository carries the current workflow, then dispatch again.`;
  if (source === null) throw refusal(`${repository} has no ${target.cdWorkflow} on ${ref}. ${publish}`);
  const declared = yamlLoad(source)?.on?.workflow_dispatch?.inputs;
  if (!declared) throw refusal(`${where} takes no manual dispatch. ${publish}`);
  const defects = Object.entries(target.inputs).flatMap(([name, value]) => {
    if (!Object.hasOwn(declared, name)) return [`it has no input ${name}`];
    const options = choiceOptions(declared[name]);
    return options.length && !options.includes(value) ? [`${name} takes ${options.join(', ')}, not ${value}`] : [];
  });
  if (defects.length) throw refusal(`${where} does not take this dispatch: ${defects.join('; ')}. ${publish}`);
};

export {
  CD_SECRETS,
  DEPLOY_OPERATIONS,
  TARGET_INPUTS,
  WORKFLOW_DIRECTORY,
  assertWorkflowTakes,
  configuredDeployIds,
  deployOperationFactory,
  deploymentTargetFactory,
  deploymentTargetOf,
  instanceTargetsOf,
  workflowContractDefects,
  workflowDeployIds,
};
