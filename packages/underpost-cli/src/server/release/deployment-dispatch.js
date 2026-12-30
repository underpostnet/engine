/**
 * The dispatch of the CD workflow of one deployment target. It resolves the target from the configuration and the
 * catalog, reads the workflow the repository carries, checks that the workflow takes the dispatch, then sends one
 * request. It pushes, publishes and builds nothing.
 * @module packages/underpost-cli/src/server/release/deployment-dispatch.js
 * @namespace DeploymentDispatch
 */

import { dispatchWorkflow, repositoryFile, repositoryMetadata } from '../github/github-client.js';
import { assertWorkflowTakes, deploymentTargetFactory } from './deployment-target.js';

/**
 * The plan of one dispatch: the target, the repository and the branch that carry its workflow. It reads GitHub and
 * changes nothing.
 * @param {object} params
 * @param {string} params.deployId - The runtime deployment.
 * @param {string} [params.branch] - The branch channel of the private sources the plan pins.
 * @param {string} [params.owner] - The GitHub owner of the repositories.
 * @param {string} [params.root='.'] - The checkout.
 * @returns {Promise<{target: object, repository: string, ref: string}>}
 * @throws {Error} When the target is not configured, or the workflow of the repository does not take the dispatch.
 * @memberof DeploymentDispatch
 */
const dispatchPlan = async ({ deployId, branch, owner, root = '.' }) => {
  // The target resolves from local files before any read of GitHub.
  const target = await deploymentTargetFactory({ deployId, branch, owner, root });
  const repository = target.cdRepository;
  const { defaultBranch: ref } = await repositoryMetadata(repository);
  assertWorkflowTakes({
    target,
    repository,
    ref,
    source: await repositoryFile({ repository, path: target.cdWorkflowPath, ref }),
  });
  return { target, repository, ref };
};

/**
 * Dispatches the CD workflow of one deployment.
 * @param {object} input - The parameters of {@link dispatchPlan}.
 * @param {boolean} [input.dryRun=false] - Make the plan and send nothing.
 * @returns {Promise<{dryRun: boolean, repository: string, ref: string, target: object, run?: object}>}
 * @memberof DeploymentDispatch
 */
const dispatchDeployment = async ({ dryRun = false, ...input }) => {
  const { target, repository, ref } = await dispatchPlan(input);
  if (dryRun) return { dryRun: true, repository, ref, target };
  const run = await dispatchWorkflow({ repository, workflow: target.cdWorkflow, ref, inputs: target.inputs });
  return { dryRun: false, repository, ref: run.ref, target, run };
};

/**
 * The report lines of a dispatch result.
 * @param {object} result - A result of {@link dispatchDeployment}.
 * @returns {string[]}
 * @memberof DeploymentDispatch
 */
const dispatchReport = ({ dryRun, repository, ref, target, run }) => [
  `CD            the private release plan of ${target.deployId} from ${target.branch}`,
  `Dispatch      ${target.cdWorkflow} of ${repository} on ${ref}${run ? `  ${run.url}` : ''}`,
  `Inputs        ${Object.entries(target.inputs)
    .map(([name, value]) => `${name}=${value}`)
    .join(' ')}`,
  dryRun
    ? 'Dry run: nothing was dispatched.'
    : 'The plan waits for the approval of the operator. Nothing builds or deploys before it.',
];

export { dispatchDeployment, dispatchPlan, dispatchReport };
