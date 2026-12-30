/**
 * Generic deployment targets: a deploy id that runs the default lifecycle. Its host operations are the shared scripts
 * of `deploy/lib/generic`, which `deploy/target.sh` runs for any deploy id, so a generic target owns no script. Its
 * only file is its CD workflow, which one template gives. A product that owns its lifecycle declares its CD workflow
 * in its catalog (`capabilities.cdWorkflow`) and keeps its scripts in `deploy/<deploy-id>`.
 * @module packages/underpost-cli/src/server/release/generic-target.js
 * @namespace GenericTarget
 */

import fs from 'fs-extra';
import nodePath from 'node:path';
import { parseRepositoryName } from '@underpostnet/runtime/repository';
import { DEPLOY_ROUTES_PATH, parseDeployRoutes } from '../network/router.js';
import {
  WORKFLOW_DIRECTORY,
  configuredDeployIds,
  deploymentTargetOf,
  workflowContractDefects,
  workflowDeployIds,
} from './deployment-target.js';

/** The template of the CD workflow of a generic target. */
const GENERIC_WORKFLOW_TEMPLATE = 'deploy/lib/generic/cd-workflow.yml';

/** The host operations of every target: each one is `deploy/lib/generic/<operation>.sh` unless its product owns it. */
const GENERIC_OPERATIONS = Object.freeze(['deploy', 'init', 'package', 'release-group', 'state', 'sync-deploy']);

const refusal = (message) => Object.assign(new Error(message), { expected: true });

/** The GitHub account of the workload source repositories: the guard of each generated workflow names it. */
const GITHUB_OWNER = () => process.env.GITHUB_USERNAME || 'underpostnet';

/**
 * The text of the CD workflow of a generic target.
 * @param {object} params
 * @param {string} params.deployId - The runtime deployment.
 * @param {string} params.deployConfId - Its workload source repository, `engine-<id>`.
 * @param {string} params.template - The text of {@link GENERIC_WORKFLOW_TEMPLATE}.
 * @returns {string}
 * @throws {Error} When the conf id names no workload source repository.
 * @memberof GenericTarget
 */
const cdWorkflowFactory = ({ deployId, deployConfId, template, owner = GITHUB_OWNER() }) => {
  const source = parseRepositoryName(deployConfId);
  if (source.role !== 'workload-source') throw refusal(`${deployConfId} is not a workload source repository`);
  return template
    .replaceAll('__OWNER__', owner)
    .replaceAll('__NAME__', source.id)
    .replaceAll('__DEPLOY_ID__', deployId)
    .replaceAll('__CONF_ID__', deployConfId);
};

const templateOf = (root) => {
  const path = nodePath.join(root, GENERIC_WORKFLOW_TEMPLATE);
  return fs.existsSync(path) ? fs.readFileSync(path, 'utf8') : null;
};

/**
 * The members of the cluster: the deployments the route table names, in its order.
 * @param {string} [root='.'] - The checkout.
 * @returns {string[]} Empty when the checkout has no route table.
 * @memberof GenericTarget
 */
const routedDeployIds = (root = '.') => {
  const path = nodePath.join(root, DEPLOY_ROUTES_PATH);
  return fs.existsSync(path) ? parseDeployRoutes(fs.readFileSync(path, 'utf8')) : [];
};

/** The lifecycle scripts a checkout holds in the directory of a deploy id. */
const ownScripts = (root, deployId) =>
  GENERIC_OPERATIONS.map((operation) => `deploy/${deployId}/${operation}.sh`).filter((path) =>
    fs.existsSync(nodePath.join(root, path)),
  );

/**
 * Writes the CD workflow of a generic target: the output of the template for its deploy id. The generator owns the
 * file, so a workflow with other text is written again. The same call twice changes nothing.
 * @param {object} params
 * @param {string} params.deployId - The runtime deployment, `dd-<id>`.
 * @param {string} [params.root='.'] - The checkout.
 * @param {boolean} [params.dryRun=false] - Report the plan and write nothing.
 * @returns {Promise<Array<{path: string, action: 'create'|'update'|'unchanged'}>>}
 * @throws {Error} When the product of the deploy id owns its workflow or a lifecycle script, or the template is absent.
 * @memberof GenericTarget
 */
const scaffoldGenericTarget = async ({ deployId, root = '.', dryRun = false }) => {
  const target = await deploymentTargetOf(deployId, { root });
  if (!target.generic)
    throw refusal(`The catalog of ${deployId} owns ${target.cdWorkflowPath}: it is not a generic target`);
  const scripts = ownScripts(root, deployId);
  if (scripts.length)
    throw refusal(
      `${scripts.join(', ')}: a generic target runs the scripts of deploy/lib/generic. Move what the script adds to ` +
        `the catalog of ${deployId}, then remove it`,
    );
  const template = templateOf(root);
  if (template === null) throw refusal(`${GENERIC_WORKFLOW_TEMPLATE} is absent from ${root}`);
  const text = cdWorkflowFactory({ ...target, template });
  const file = nodePath.join(root, target.cdWorkflowPath);
  const action = !fs.existsSync(file) ? 'create' : fs.readFileSync(file, 'utf8') === text ? 'unchanged' : 'update';
  if (!dryRun && action !== 'unchanged') fs.outputFileSync(file, text, { mode: 0o644 });
  return [{ path: target.cdWorkflowPath, action }];
};

/**
 * The defects of the CD workflows of a checkout against the configuration and the catalogs. Each workflow that takes
 * a deployment is checked against the contract of that deployment; a generic one must equal the template output. Each
 * member of the cluster has its workflow, two deployments never share one, and a generic target owns no script.
 * @param {{root?: string}} [params]
 * @returns {Promise<string[]>} Empty when each workflow agrees with its declaration.
 * @memberof GenericTarget
 */
const workflowDefects = async ({ root = '.' } = {}) => {
  const template = templateOf(root);
  const directory = nodePath.join(root, WORKFLOW_DIRECTORY);
  const files = fs.existsSync(directory) ? fs.readdirSync(directory).filter((name) => name.endsWith('.cd.yml')) : [];
  const defects = [];
  const targets = new Map();
  const targetOf = async (deployId) => {
    if (!targets.has(deployId)) targets.set(deployId, await deploymentTargetOf(deployId, { root }));
    return targets.get(deployId);
  };

  for (const workflow of files.sort()) {
    const path = `${WORKFLOW_DIRECTORY}/${workflow}`;
    const source = fs.readFileSync(nodePath.join(root, path), 'utf8');
    const deployIds = workflowDeployIds(source);
    if (deployIds.length > 1)
      defects.push(`${workflow}: a CD workflow deploys one deployment, not ${deployIds.length}`);
    for (const deployId of deployIds) {
      const target = await targetOf(deployId);
      if (target.cdWorkflowPath !== path) {
        defects.push(`${workflow}: it takes ${deployId}, whose CD workflow is ${target.cdWorkflowPath}`);
        continue;
      }
      defects.push(...workflowContractDefects({ target, source }).map((defect) => `${workflow}: ${defect}`));
      if (!target.generic) continue;
      if (template === null) defects.push(`${workflow}: ${GENERIC_WORKFLOW_TEMPLATE} is absent`);
      else if (source !== cdWorkflowFactory({ ...target, template }))
        defects.push(
          `${workflow}: it is not the generic workflow of ${deployId}: run release --generic-target ${deployId}`,
        );
    }
  }

  // The configuration is private: a checkout without it checks the workflows it holds.
  const configured = configuredDeployIds(root);
  for (const deployId of routedDeployIds(root).filter((id) => configured.includes(id))) {
    const target = await targetOf(deployId);
    if (!fs.existsSync(nodePath.join(root, target.cdWorkflowPath)))
      defects.push(
        `${deployId}: ${target.cdWorkflowPath} is absent` +
          (target.generic ? `: run release --generic-target ${deployId}` : ': its catalog declares it'),
      );
  }
  const byPath = Object.groupBy([...targets.values()], ({ cdWorkflowPath }) => cdWorkflowPath);
  for (const [path, sharing] of Object.entries(byPath))
    if (sharing.length > 1)
      defects.push(`${path}: ${sharing.map(({ deployId }) => deployId).join(' and ')} resolve to one workflow`);
  for (const { deployId, generic } of targets.values())
    if (generic)
      for (const script of ownScripts(root, deployId))
        defects.push(`${script}: a generic target runs deploy/lib/generic; a product declares capabilities.cdWorkflow`);
  return defects;
};

export {
  GENERIC_OPERATIONS,
  GENERIC_WORKFLOW_TEMPLATE,
  cdWorkflowFactory,
  routedDeployIds,
  scaffoldGenericTarget,
  workflowDefects,
};
