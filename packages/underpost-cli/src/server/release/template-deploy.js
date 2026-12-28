/**
 * The `template-deploy` use case: the publication of the default branch, the pull request of a development branch,
 * and the stored plan modes of the release lifecycle.
 * @module packages/underpost-cli/src/server/release/template-deploy.js
 * @namespace TemplateDeploy
 */

import fs from 'fs-extra';
import os from 'node:os';
import { currentBranch, githubSlug, pushRepository, remoteUrl } from '@underpostnet/runtime/git';
import { shellExec } from '../runtime/process.js';
import { cli } from '../build/execution.js';
import { selectDeployIds } from '../network/router.js';
import { dispatchWorkflow, repositoryMetadata } from '../github/github-client.js';
import { publishPullRequest, rootRepository } from '../github/development-lifecycle.js';
import { changeSummaryFactory, serializeChangeSummary } from './change-summary.js';
import { deploymentTargetFactory } from './deployment-target.js';
import {
  assertLifecycleScope,
  assertPlanFresh,
  collectLifecycleInputs,
  configuredDeployIds,
  executeLifecyclePlan,
  lifecyclePlanFactory,
  lifecycleRuns,
  readLifecyclePlan,
  rollbackTarget,
  saveLifecyclePlan,
  validationDeployGate,
} from './lifecycle.js';
import Underpost from '../../index.js';

const refusal = (message) => Object.assign(new Error(message), { expected: true });

/**
 * Why a validation apply is refused: the deployment manifests start the engine image, not the product images, until
 * their generator switches (ADR 0020 decision 12).
 */
const VALIDATION_APPLY_GATE =
  'a validation apply needs deployment manifests that start the product image; they start the engine image until ' +
  'the manifest switch of ADR 0020 decision 12';

/** Scans the engine checkout with gitleaks and stops on a finding, before anything is published. */
const assertNoSecretLeaks = () => {
  shellExec(`npm run security:secrets`);
  const reportPath = './gitleaks-report.json';
  if (fs.existsSync(reportPath) && JSON.parse(fs.readFileSync(reportPath, 'utf8')).length > 0)
    throw refusal('Secrets detected in gitleaks-report.json: nothing is published');
};

/**
 * Runs one stored plan mode. `plan` reads every input and stores only the plan record, with the dry-run validation of
 * the package, image and deployment layers. `execute` runs the local stages of a stored, fresh plan. `deploy-plan`
 * checks a validation deployment of one deploy id and applies nothing.
 * @param {'plan'|'execute'|'deploy-plan'} mode
 * @param {object} options - The options of the mode, from the `template-deploy` contract.
 * @returns {Promise<object>} The plan, the run, or the deployment record.
 * @memberof TemplateDeploy
 */
const runLifecycleMode = async (mode, options = {}) => {
  const root = process.cwd();
  const print = (value, lines) => console.log(options.json ? JSON.stringify(value, null, 2) : lines().join('\n'));
  if (mode === 'plan') {
    const scope = assertLifecycleScope({ channel: options.channel, environment: options.env });
    if (!options.allConfigs && !options.deployId) throw refusal('--plan takes --all-configs or --deploy-id');
    const deployIds = options.allConfigs
      ? configuredDeployIds(root)
      : selectDeployIds({ deployList: options.deployId });
    const inputs = await collectLifecycleInputs({ root, deployIds });
    const plan = lifecyclePlanFactory({ inputs, ...scope, actor: os.userInfo().username });
    const record = saveLifecyclePlan(plan);
    const { canonical } = plan.source;
    print(plan, () => [
      `Plan ${plan.planId}  channel ${plan.channel}  environment ${plan.environment}`,
      `Source ${canonical.repository}@${canonical.revision} (${canonical.branch || 'detached'}, ${plan.source.identity}, ${plan.source.uncommitted} uncommitted)`,
      'Deploys:',
      ...plan.deploys.map(
        ({ deployId, runtime, plan: dependencies, image, manifest, engineSource }) =>
          `  ${deployId.padEnd(14)} ${runtime.padEnd(9)} plan ${dependencies.complete ? 'complete' : 'INCOMPLETE'}, ` +
          `${dependencies.counts.direct} direct; image ${image.name} ` +
          `${!image.lock ? 'NOT LOCKED' : image.lockMatchesPlan ? 'locked' : 'LOCK STALE'}; ` +
          `manifest +${manifest.diff.added.length} -${manifest.diff.removed.length}; source ${engineSource.repository}`,
      ),
      'Sources:',
      ...plan.sources.map(
        ({ name, channelRepository, revision }) => `  ${name.padEnd(18)} ${channelRepository}@${revision || '?'}`,
      ),
      'Packages:',
      ...plan.packages.map(
        ({ id, channelRepository, workspace, version }) =>
          `  ${id.padEnd(12)} ${channelRepository} ${workspace ? version : '(no workspace)'}`,
      ),
      `Registry: packages ${plan.registry.packages ? `${plan.registry.packages} (${plan.registry.visibility})` : '(none)'}; ` +
        `images ${plan.registry.images}`,
      'Stages:',
      ...plan.stages.map(
        ({ id, layer, kind, runs }) => `  ${id.padEnd(20)} ${layer.padEnd(12)} ${kind.padEnd(12)} ${runs}`,
      ),
      'Layers:',
      ...Object.entries(plan.layers).flatMap(([layer, { blocked, gated }]) => [
        `  ${layer}: ${blocked.length > 0 ? 'BLOCKED' : 'local stages ready'}`,
        ...blocked.map((reason) => `    blocked: ${reason}`),
        ...gated.map((reason) => `    gated: ${reason}`),
      ]),
      `Record ${record}`,
      'Nothing was written but the plan record. Nothing was pushed, published or deployed.',
    ]);
    return plan;
  }
  if (!options.planId) throw refusal(`--${mode} takes --plan-id`);
  const plan = readLifecyclePlan(options.planId);
  if (mode === 'execute') {
    assertPlanFresh(
      plan,
      await collectLifecycleInputs({ root, deployIds: plan.deploys.map(({ deployId }) => deployId) }),
    );
    // SIGINT and SIGTERM stop the stage that runs, its child processes and every later stage; the run stays resumable.
    const abort = new AbortController();
    const cancel = (signal) => abort.abort(signal);
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, cancel);
    let run;
    try {
      run = await executeLifecyclePlan({
        plan,
        root,
        buildImages: options.buildImages === true,
        resume: options.resume || '',
        signal: abort.signal,
        actor: os.userInfo().username,
      });
    } finally {
      for (const signal of ['SIGINT', 'SIGTERM']) process.removeListener(signal, cancel);
    }
    print(run, () => [
      `Run ${run.runId} of ${plan.planId}: ${run.state}`,
      ...Object.entries(run.stages).map(
        ([id, stage]) => `  ${id.padEnd(20)} ${stage.state}${stage.reason ? `: ${stage.reason}` : ''}`,
      ),
      ...(run.stages['release-manifest']?.missing?.length
        ? ['Not a release:', ...run.stages['release-manifest'].missing.map((item) => `  missing ${item}`)]
        : []),
      `Directory ${run.directory}`,
      'Nothing was pushed, published or deployed; engine-private/conf was not written.',
    ]);
    return run;
  }
  if (!options.deployId) throw refusal('--deploy-plan takes --deploy-id');
  if (options.rollback) {
    assertLifecycleScope({ channel: plan.channel, environment: options.env, operation: 'deploy' });
    const target = rollbackTarget(options.deployId);
    if (!target) throw refusal(`${options.deployId} has no earlier ready validation deployment`);
    if (options.apply) throw refusal(VALIDATION_APPLY_GATE);
    print(target, () => [
      `Rollback of ${options.deployId}: ${target.image.tag} (${target.image.digest}), deployed ${target.startedAt}`,
      'Checked only: nothing was applied.',
    ]);
    return target;
  }
  if (options.apply) throw refusal(VALIDATION_APPLY_GATE);
  const record = validationDeployGate({
    plan,
    runs: lifecycleRuns(plan.planId),
    deployId: options.deployId,
    environment: options.env,
    target: process.env.UNDERPOST_VALIDATION_CONTEXT || '',
  });
  print(record, () => [
    `Validation deployment of ${record.deployId}: ${record.image.tag} (${record.image.digest}) to ${record.target}`,
    'Checked only: nothing was applied.',
  ]);
  return record;
};

/**
 * Runs `template-deploy`. The publish mode fast-forwards and pushes the engine and its private configuration, then
 * dispatches the package workflow; `--cd` names the deployment its pipeline deploys. The pull request mode publishes
 * the development branch. Every other mode is a stored plan mode.
 * @param {object} input - The input of the `template-deploy` contract.
 * @returns {Promise<object>}
 * @memberof TemplateDeploy
 */
const deployTemplate = async (input) => {
  const baseCommand = cli('underpost', { local: true });
  const packageJson = JSON.parse(fs.readFileSync('./package.json', 'utf8'));
  if (packageJson.name !== 'underpost-engine')
    throw refusal(`Invalid package name: expected 'underpost-engine', but found '${packageJson.name}'`);

  if (input.mode === 'pull-request') {
    const result = await publishPullRequest({
      path: '.',
      issue: input.issue,
      keepIssueOpen: input.keepIssueOpen === true,
      force: input.force === true,
      dryRun: input.dryRun === true,
      preflight: assertNoSecretLeaks,
    });
    const pull = result.pullRequest;
    console.log(`Branch        ${result.branch} → ${result.base}  ${result.branchUrl}  (${result.push})`);
    console.log(
      `Issue         ${result.issue.keyword} ${result.issue.reference}  ${result.issue.url}  (${result.link})`,
    );
    console.log(`Pull request  ${pull.action}${pull.number ? ` #${pull.number}  ${pull.url}` : `: ${pull.title}`}`);
    if (result.project)
      console.log(
        `Project       ${result.project.owner}#${result.project.number}  ` +
          `${result.project.tracked ? result.project.status || 'tracked' : result.project.tracked === false ? 'not tracked' : 'unreadable'}`,
      );
    if (result.dryRun) console.log('Dry run: nothing was linked, pushed or written.');
    return result;
  }
  if (input.mode !== 'publish') return runLifecycleMode(input.mode, input);

  // The target resolves before any read of GitHub and any write.
  const target = input.cd
    ? await deploymentTargetFactory({
        deployId: input.deployId,
        operation: input.operation,
        owner: process.env.GITHUB_USERNAME,
      })
    : null;
  const repository = rootRepository('.');
  const { defaultBranch } = await repositoryMetadata(repository);
  const branch = currentBranch('.');
  if (branch !== defaultBranch)
    throw refusal(
      `template-deploy publishes ${defaultBranch}, and ${branch || 'a detached HEAD'} is checked out: ` +
        'publish a development branch with --pr --issue <number>',
    );
  const privateRepository = githubSlug(remoteUrl('./engine-private'));
  if (privateRepository) {
    const { visibility } = await repositoryMetadata(privateRepository);
    if (visibility !== 'private')
      throw refusal(
        `${privateRepository} is ${visibility}: private configuration is pushed to private repositories only`,
      );
  }
  const workflow = 'npmpkg.ci.yml';
  const cd = target
    ? `${target.deployId} ${target.operation}: ${target.deployConfId}.ci.yml dispatches ${target.cdWorkflow} after its build`
    : 'none: the pipeline builds and publishes only';

  if (input.dryRun) {
    for (const line of [
      `Mode          publish ${defaultBranch} of ${repository}`,
      'Scan          npm run security:secrets',
      'Fast-forward  the engine and engine-private',
      `Push          ${[privateRepository, repository].filter(Boolean).join(', ')}${input.force ? ' (force with lease)' : ''}`,
      ...(input.buildBundle ? [`Bundle        pwa bundle push --deploy-id ${target.deployId}`] : []),
      `Dispatch      ${workflow} of ${repository} on ${defaultBranch}`,
      ...(target
        ? [
            `Inputs        ${Object.entries(target.inputs)
              .map(([name, value]) => `${name}=${value}`)
              .join(' ')}`,
          ]
        : []),
      `CD            ${cd}`,
      'Dry run: nothing was scanned, pushed or dispatched.',
    ])
      console.log(line);
    return { mode: input.mode, dryRun: true, repository, branch: defaultBranch, workflow, target };
  }

  assertNoSecretLeaks();
  Underpost.repo.fastForwardEnginePair();
  shellExec(`${baseCommand} permissions share /home/dd/engine`);

  // The change summary of the last N commits (--from-n-commit, default 1), generated once and
  // carried unchanged to pwa-microservices-template and every engine-* repo.
  const summary = changeSummaryFactory({ count: input.fromNCommit });

  // --force replaces a remote branch only while it holds what this checkout last fetched.
  pushRepository({ path: './engine-private', forceWithLease: input.force === true });
  // The engine goes too, so workflow YAML changes reach GitHub before the dispatch.
  pushRepository({ path: '.', forceWithLease: input.force === true });

  // The remote container restores the client bundle this host builds and publishes.
  if (input.buildBundle) shellExec(`${baseCommand} pwa bundle push --deploy-id ${target.deployId}`);

  // A direct push to the default branch starts no publication: this dispatch does.
  let run;
  try {
    run = await dispatchWorkflow({
      repository,
      workflow,
      ref: defaultBranch,
      inputs: { change_summary: summary.entries.length ? serializeChangeSummary(summary) : '', ...target?.inputs },
    });
  } catch (error) {
    throw refusal(
      `The publication is complete: engine-private and ${repository} are pushed. The dispatch of ${workflow} ` +
        `failed: ${error.message}. Run the command again${input.buildBundle ? ' without --build-bundle' : ''}: ` +
        'an unchanged checkout pushes nothing.',
    );
  }
  console.log(`Dispatch      ${workflow} of ${repository} on ${run.ref}  ${run.url}`);
  console.log(`CD            ${cd}`);
  return { mode: input.mode, dryRun: false, repository, branch: defaultBranch, workflow, target, run };
};

export { VALIDATION_APPLY_GATE, assertNoSecretLeaks, deployTemplate, runLifecycleMode };
