'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import { load } from 'js-yaml';
import { globSync } from 'node:fs';
import { unslicedTree } from '../../support/tree.js';
import {
  DEPLOY_OPERATIONS,
  deploymentTargetOf,
  workflowDeployIds,
} from '../../../packages/underpost-cli/src/server/release/deployment-target.js';

const workflows = globSync('.github/workflows/*.yml').map((file) => ({
  file,
  name: file.split('/').pop(),
  source: fs.readFileSync(file, 'utf8'),
  document: load(fs.readFileSync(file, 'utf8')),
}));
const workflow = (name) => workflows.find((entry) => entry.name === name);
// The engine CIs and CDs, and the pull request validation, ship only in the engine repository.
const inEngine = it.skipIf(!unslicedTree);
const triggers = ({ document }) => Object.keys(document.on ?? {});
const jobsOf = ({ document }) => Object.entries(document.jobs ?? {});
const stepIndex = (job, pattern) => job.steps.findIndex((step) => pattern.test(step.run ?? ''));
const writes = (permissions) =>
  typeof permissions === 'string' ? permissions.includes('write') : Object.values(permissions ?? {}).includes('write');

/**
 * The deployments the CD workflows of this checkout take, each one with the declaration of its catalog. The catalog
 * names the workflow: a file that takes a deployment of another workflow fails here.
 */
const deploymentTargets = async () => {
  const targets = [];
  for (const { name, source } of workflows.filter((entry) => entry.name.endsWith('.cd.yml')))
    for (const deployId of workflowDeployIds(source)) {
      const target = await deploymentTargetOf(deployId);
      expect(target.cdWorkflow, `${name} takes ${deployId}`).to.equal(name);
      targets.push({ ...target, workflow: name });
    }
  return targets;
};

describe('the publication pipeline', () => {
  const npmpkg = workflow('npmpkg.ci.yml');
  const publish = npmpkg.document.jobs['pwa-microservices-template'];
  const gate = npmpkg.document.jobs['merged-pull-request'];

  it('starts on a push to master and on dispatch, never on a pull request', () => {
    expect(triggers(npmpkg)).to.deep.equal(['push', 'workflow_dispatch']);
    expect(npmpkg.document.on.push.branches).to.deep.equal(['master']);
    expect(Object.keys(npmpkg.document.on.workflow_dispatch.inputs)).to.deep.equal([
      'change_summary',
      'deploy_id',
      'deploy_conf_id',
      'deploy_operation',
    ]);
    expect(npmpkg.document.on.workflow_dispatch.inputs.deploy_operation).to.deep.include({
      type: 'choice',
      default: 'deploy',
      options: Object.keys(DEPLOY_OPERATIONS),
    });
  });

  it('publishes a push that a merged pull request brought, whatever its commit message says', () => {
    expect(gate.if).to.include("github.event_name == 'push'");
    expect(gate.steps[0].run).to.include('repos/$REPOSITORY/commits/$SHA/pulls');
    expect(gate.steps[0].run).to.include('.merged_at != null and .base.ref == $ENV.DEFAULT_BRANCH');
    expect(gate.permissions).to.deep.equal({ contents: 'read', 'pull-requests': 'read' });
    expect(publish.needs).to.equal('merged-pull-request');
    expect(publish.if).to.include("github.event_name == 'workflow_dispatch'");
    expect(publish.if).to.include("needs.merged-pull-request.outputs.merged == 'true'");
    expect(publish.if).to.include('!cancelled()');
    for (const { file, document } of workflows)
      for (const [id, job] of Object.entries(document.jobs ?? {}))
        expect(`${job.if ?? ''}`, `${file}#${id}`).to.not.include('head_commit.message');
  });

  it('builds and pushes the template before it dispatches the engine CIs, in one job', () => {
    const build = stepIndex(publish, /npm run build:template/);
    const push = stepIndex(publish, /bin push \. underpostnet\/pwa-microservices-template/);
    const dispatch = stepIndex(publish, /github dispatch underpostnet\/engine "\$\{ENGINE\}\.ci\.yml"/);
    expect(build).to.be.greaterThan(-1);
    expect(build).to.equal(push);
    expect(dispatch).to.be.greaterThan(push);
    // A failed step ends the job: no engine CI starts after a failed template publication.
    expect(publish.steps.slice(0, dispatch + 1).every((step) => !step['continue-on-error'])).to.equal(true);
  });

  it('summarizes the commits a push brought, and forwards a dispatched summary unchanged', () => {
    const resolve = publish.steps.find(({ name }) => name === 'Resolve the change summary');
    expect(resolve.env).to.deep.equal({
      CHANGE_SUMMARY: '${{ github.event.inputs.change_summary }}',
      PUSH_BEFORE: '${{ github.event.before }}',
    });
    expect(resolve.run).to.include('release --change-summary --since "$PUSH_BEFORE"');
    const checkout = publish.steps.find(({ uses }) => uses?.startsWith('actions/checkout@'));
    expect(checkout.with).to.deep.include({ 'fetch-depth': 0 });
  });

  it('validates the deploy inputs before it builds anything', () => {
    const [validate] = publish.steps;
    expect(validate.name).to.equal('Validate the dispatch inputs');
    expect(validate.env).to.deep.equal({
      DEPLOY_ID: '${{ github.event.inputs.deploy_id }}',
      DEPLOY_CONF_ID: '${{ github.event.inputs.deploy_conf_id }}',
      DEPLOY_OPERATION: '${{ github.event.inputs.deploy_operation }}',
    });
    expect(validate.run).to.include('case "$DEPLOY_ID:$DEPLOY_CONF_ID" in');
    expect(validate.run).to.include("'' | deploy | sync-and-deploy | init) ;;");
    expect(validate.run.match(/exit 1/g)).to.have.length(2);
  });

  it('gives the CD request to the engine CI of the configuration only, unchanged', () => {
    const dispatch = publish.steps.find(({ run }) =>
      /github dispatch underpostnet\/engine "\$\{ENGINE\}\.ci\.yml"/.test(run),
    );
    expect(dispatch.env).to.deep.include({
      DEPLOY_ID: '${{ github.event.inputs.deploy_id }}',
      DEPLOY_CONF_ID: '${{ github.event.inputs.deploy_conf_id }}',
      DEPLOY_OPERATION: '${{ github.event.inputs.deploy_operation }}',
    });
    expect(dispatch.run).to.include('TARGET=""\n');
    expect(dispatch.run).to.match(/if \[ "\$ENGINE" = "\$DEPLOY_CONF_ID" \]; then\s+TARGET="\$DEPLOY_ID"\s+fi/);
    expect(dispatch.run).to.include('--input deploy_id="$TARGET" --input deploy_operation="$DEPLOY_OPERATION"');
  });

  inEngine('accepts in the root pipeline the targets the CD workflows take, and no other', async () => {
    const [, pattern] = publish.steps[0].run.match(/case "\$DEPLOY_ID:\$DEPLOY_CONF_ID" in\s+([^)]+)\) ;;/);
    const accepted = pattern.split('|').map((pair) => pair.trim());
    expect(accepted).to.deep.equal([
      "':'",
      ...(await deploymentTargets()).map(({ deployId, deployConfId }) => `${deployId}:${deployConfId}`),
    ]);
  });

  it('writes a multi-line value to GITHUB_ENV under a random delimiter only', () => {
    for (const { file, document } of workflows)
      for (const [id, job] of Object.entries(document.jobs ?? {}))
        for (const { run = '' } of job.steps ?? [])
          for (const [, delimiter] of run.matchAll(/<<\s*([^\s"'>]+)/g))
            expect(delimiter, `${file}#${id}`).to.match(/^\$\w+$/);
  });

  inEngine('keeps every downstream engine CI and CD, and the release CD, on an explicit dispatch', async () => {
    const targets = await deploymentTargets();
    const downstream = workflows.filter(({ name }) =>
      /^(engine-[\w-]+\.c[id]|cyberia-[\w-]+\.cd|release\.cd)\.yml$/.test(name),
    );
    expect(downstream.length).to.be.greaterThan(10);
    for (const entry of downstream)
      expect(
        triggers(entry).filter((trigger) => !['workflow_dispatch', 'workflow_call'].includes(trigger)),
        entry.file,
      ).to.deep.equal([]);
    for (const name of ['engine-core', 'engine-cyberia', 'engine-static', 'engine-prototype', 'engine-test']) {
      const { document } = workflow(`${name}.ci.yml`);
      expect(Object.keys(document.on.workflow_dispatch.inputs), name).to.deep.equal([
        'change_summary',
        'deploy_id',
        'deploy_operation',
      ]);
      // No CD is the default: only a dispatch that names the deployment requests one.
      expect(document.on.workflow_dispatch.inputs.deploy_id.default, name).to.equal('');
      const [job] = Object.values(document.jobs);
      const [target] = targets.filter(({ deployConfId }) => deployConfId === name);
      expect(job.steps[0].name, name).to.equal('Validate the dispatch inputs');
      expect(job.steps[0].run, name).to.include(`[ "$DEPLOY_ID" != "${target.deployId}" ]`);
      const run = job.steps.map((step) => step.run ?? '').join('\n');
      expect(run, name).to.include(`if [ -n "$DEPLOY_ID" ]; then`);
      const dispatch = run.indexOf(`bin github dispatch underpostnet/engine ${name}.cd.yml`);
      expect(dispatch, name).to.be.greaterThan(run.indexOf('bin push .'));
      expect(run.slice(dispatch).replace(/\s*\\\n\s*/g, ' '), name).to.include(
        `--input deploy_id="$DEPLOY_ID" --input deploy_conf_id=${name} --input deploy_operation="$DEPLOY_OPERATION"`,
      );
    }
  });

  inEngine('routes each operation of an engine CD to its own job, behind the target validation', async () => {
    const targets = await deploymentTargets();
    expect(targets.map(({ deployId, deployConfId }) => `${deployId}:${deployConfId}`)).to.deep.equal([
      'dd-core:engine-core',
      'dd-cyberia:engine-cyberia',
      'dd-prototype:engine-prototype',
      'dd-static:engine-static',
      'dd-test:engine-test',
    ]);
    for (const { deployId, deployConfId, workflow: name, operations } of targets) {
      const { document } = workflow(name);
      const { inputs } = document.on.workflow_dispatch;
      for (const input of ['deploy_id', 'deploy_conf_id', 'deploy_operation'])
        expect(inputs[input], `${name} ${input}`).to.deep.include({ required: true, type: 'choice' });
      expect(operations, name).to.deep.equal(Object.keys(DEPLOY_OPERATIONS));
      const { target, ...jobs } = document.jobs;
      const [validate] = target.steps;
      expect(target.steps, name).to.have.length(1);
      expect(validate.run, name).to.include(
        `[ "$DEPLOY_ID" != "${deployId}" ] || [ "$DEPLOY_CONF_ID" != "${deployConfId}" ]`,
      );
      expect(validate.run, name).to.include('deploy | sync-and-deploy | init) ;;');
      // One request job carries the validated operation to the executor of the host.
      expect(Object.keys(jobs), name).to.deep.equal(['deploy']);
      expect(jobs.deploy.needs, name).to.equal('target');
      expect(jobs.deploy.permissions, name).to.deep.equal({ contents: 'read' });
    }
  });

  inEngine('selects no engine operation from a job, sync or deploy_type input', () => {
    for (const { file, name, source } of workflows)
      if (/^(engine-[\w-]+\.c[id]|npmpkg\.ci)\.yml$/.test(name))
        expect(source, file).to.not.match(/inputs\.(job|sync|deploy_type)\b|--input (job|sync|deploy_type)=/);
  });

  inEngine('generates the engine-core and engine-static workflows from those of engine-test', () => {
    for (const id of ['core', 'static'])
      for (const kind of ['ci', 'cd'])
        expect(workflow(`engine-${id}.${kind}.yml`).source, `${id}.${kind}`).to.equal(
          workflow(`engine-test.${kind}.yml`).source.replace(/\btest\b/g, id),
        );
  });
});

describe('workflow security', () => {
  it('declares the permissions of every job, and grants pull request events no write', () => {
    for (const entry of workflows) {
      const { file, document } = entry;
      for (const [id, job] of jobsOf(entry))
        expect(job.permissions ?? document.permissions, `${file}#${id}`).to.not.equal(undefined);
      if (!triggers(entry).some((trigger) => trigger.startsWith('pull_request'))) continue;
      expect(writes(document.permissions), file).to.equal(false);
      for (const [id, job] of jobsOf(entry)) expect(writes(job.permissions), `${file}#${id}`).to.equal(false);
    }
  });

  it('never runs pull_request_target', () => {
    for (const entry of workflows) expect(triggers(entry), entry.file).to.not.include('pull_request_target');
  });

  it('gives the code of a pull request no secret but the read-only job token', () => {
    for (const entry of workflows.filter((candidate) => triggers(candidate).includes('pull_request'))) {
      const secrets = [...entry.source.matchAll(/secrets\.(\w+)/g)].map(([, name]) => name);
      expect([...new Set(secrets)], entry.file).to.satisfy((names) => names.every((name) => name === 'GITHUB_TOKEN'));
    }
  });

  it('pins every action to a full commit SHA, with the release it is', () => {
    for (const { file, source } of workflows)
      for (const [line] of source.matchAll(/^\s*-?\s*uses:.*$/gm))
        expect(line.trim(), file).to.match(/uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
  });

  it('never deploys from a publication: a deployment is its own request', () => {
    const publishers = workflows.filter(({ source }) => /\bnpm publish\b/.test(source));
    expect(publishers.length).to.be.greaterThan(0);
    for (const { file, source } of publishers)
      expect(source, file).to.not.match(/(github dispatch|uses:)[^\n]*\.cd\.yml/);
  });

  it('trusts the checkout path in Git, never every directory', () => {
    for (const { file, source } of workflows) {
      expect(source, file).to.not.match(/safe\.directory\s+['"]?\*/);
      for (const [line] of source.matchAll(/^.*safe\.directory.*$/gm))
        expect(line.trim(), file).to.equal('run: git config --global --add safe.directory "$GITHUB_WORKSPACE"');
    }
  });

  it('installs a checkout from its committed lockfile', () => {
    for (const { file, document } of workflows)
      for (const [id, job] of Object.entries(document.jobs ?? {}))
        for (const { run } of job.steps ?? []) expect(run?.trim(), `${file}#${id}`).to.not.equal('npm install');
  });

  it('never expands a pull request title or body, or a dispatch input, inside a run script', () => {
    const untrusted = /\$\{\{[^}]*(github\.event\.(inputs|pull_request|issue|head_commit)\.|github\.head_ref)[^}]*\}\}/;
    for (const { file, document } of workflows)
      for (const [id, job] of Object.entries(document.jobs ?? {}))
        for (const { run } of job.steps ?? []) if (run) expect(untrusted.test(run), `${file}#${id}`).to.equal(false);
  });

  inEngine('validates a pull request without publishing or deploying anything', () => {
    const validation = workflow('pull-request.ci.yml');
    expect(triggers(validation)).to.deep.equal(['pull_request']);
    expect(validation.document.permissions).to.deep.equal({});
    const { protocol } = validation.document.jobs;
    expect(protocol.permissions).to.deep.equal({ contents: 'read' });
    const checkout = protocol.steps.find(({ uses }) => uses?.startsWith('actions/checkout@'));
    expect(checkout.with['persist-credentials']).to.equal(false);
    const runs = protocol.steps.map(({ run }) => run ?? '').join('\n');
    expect(runs).to.include('node bin github pr-check --branch="$PR_BRANCH" --title="$PR_TITLE" --body="$PR_BODY"');
    expect(runs).to.not.match(/\b(push|dispatch|publish|deploy)\b/);
  });

  inEngine('installs and loads the native packages on Node 26 with a read-only token', () => {
    const lane = workflow('pull-request.ci.yml').document.jobs['node-26'];
    expect(lane.permissions).to.deep.equal({ contents: 'read' });
    expect(lane.steps.find(({ uses }) => uses?.startsWith('actions/setup-node@')).with['node-version']).to.equal(
      '26.x',
    );
    expect(lane.steps.find(({ uses }) => uses?.startsWith('actions/checkout@')).with['persist-credentials']).to.equal(
      false,
    );
    const runs = lane.steps.map(({ run }) => run ?? '');
    expect(runs).to.include('npm ci');
    expect(runs.join('\n')).to.include("import('sharp')");
    expect(runs.join('\n')).to.not.match(/\b(push|dispatch|publish|deploy)\b|secrets\./);
  });

  inEngine('runs the suites of an engine pull request in one job', () => {
    // A push to the branch of a pull request starts each workflow whose push names no branch and no tag.
    const startsOnTheBranch = ({ document: { on } }) =>
      Array.isArray(on)
        ? on.includes('push')
        : 'pull_request' in on || ('push' in on && !on.push?.branches && !on.push?.tags);
    const runsInTheEngine = ({ if: guard = '' }) => !guard || guard.includes("'underpostnet/engine'");
    const suites = workflows
      .filter(startsOnTheBranch)
      .flatMap((entry) => jobsOf(entry).map(([id, job]) => ({ id: `${entry.name}#${id}`, job })))
      .filter(({ job }) => runsInTheEngine(job) && stepIndex(job, /\bbin test\b/) >= 0);
    expect(suites.map(({ id }) => id)).to.deep.equal(['coverall.ci.yml#test']);
  });
});

describe('the deployment workflows and their host scripts', () => {
  const SCRIPTS = { deploy: 'deploy', 'sync-and-deploy': 'sync-deploy', init: 'init' };
  const instanceCds = ['cyberia-client.cd.yml', 'cyberia-server.cd.yml'];
  /** The script an operation of a deployment runs: the one its product owns, else the generic one. */
  const scriptOf = (deployId, operation) => {
    const own = `deploy/${deployId}/${SCRIPTS[operation]}.sh`;
    return fs.existsSync(own) ? own : `deploy/lib/generic/${SCRIPTS[operation]}.sh`;
  };

  inEngine(
    'sends each operation of a target as one deploy-target request, which the host runs through its entry point',
    async () => {
      const targets = await deploymentTargets();
      expect(targets.length).to.be.greaterThan(0);
      for (const { deployId, workflow: name, operations } of targets) {
        const { document } = workflow(name);
        expect(operations, name).to.deep.equal(Object.keys(DEPLOY_OPERATIONS));
        const steps = JSON.stringify(document.jobs.deploy.steps);
        expect(steps, name).to.include('--action deploy-target');
        expect(steps, name).to.include(`deployId: \\"${deployId}\\"`);
        expect(steps, name).to.not.include('appleboy/ssh-action');
        for (const operation of operations)
          expect(fs.existsSync(scriptOf(deployId, operation)), `${deployId} ${operation}`).to.equal(true);
      }
    },
  );

  inEngine('checks the state of the target before each host script changes it', async () => {
    for (const { deployId } of await deploymentTargets()) {
      const read = (operation) => fs.readFileSync(scriptOf(deployId, operation), 'utf8');
      // A script that names its start takes `sync` by default: the release group of the workload names another one.
      const sync = read('sync-and-deploy');
      expect(sync, deployId).to.match(/^\s+require_deploy_state (--sync|"--\$DEPLOY_START")$/m);
      if (sync.includes('DEPLOY_START')) expect(sync, deployId).to.include('DEPLOY_START="${DEPLOY_START:-sync}"');
      expect(read('init'), deployId).to.match(/^\s+require_deploy_state --init$/m);
      // The deploy runner reads the state of its target itself, and reconciles the one deployment the dispatch names.
      expect(read('deploy'), deployId).to.include(
        'node bin run deploy --deployment $DEPLOYMENT_ID --deploy-id $DEPLOY_ID --env $DEPLOY_ENV',
      );
      // The fleet sync owns the control-plane checkout: no deployment replaces it.
      for (const operation of ['sync-and-deploy', 'init'])
        expect(read(operation), `${deployId} ${operation}`).not.to.include('node bin run pull');
    }
    expect(fs.readFileSync('deploy/lib/host.sh', 'utf8')).to.include(
      'node bin run deploy-state --deploy-id $DEPLOY_ID --env ${DEPLOY_ENV:-production}${1:+ $1}',
    );
  });

  inEngine('keeps the instance CDs out of the deployment targets: ssh-deploy never dispatches them', async () => {
    const declared = new Set((await deploymentTargets()).map(({ workflow: name }) => name));
    for (const name of instanceCds) {
      expect(workflow(name), name).to.not.equal(undefined);
      expect(declared.has(name), name).to.equal(false);
      expect(workflow(name).document.on.workflow_dispatch.inputs, name).to.not.have.property('deploy_id');
    }
  });

  inEngine('sends each instance CD as one deploy-instance request of its one instance family', async () => {
    const { instanceTargetsOf } =
      await import('../../../packages/underpost-cli/src/server/release/deployment-target.js');
    const scripts = Object.fromEntries(
      instanceTargetsOf('dd-cyberia').map(({ instanceId, script }) => [instanceId, script]),
    );
    for (const [name, instanceId] of [
      ['cyberia-client.cd.yml', 'mmo-client'],
      ['cyberia-server.cd.yml', 'mmo-server'],
    ]) {
      const { document, source } = workflow(name);
      expect(document.on.workflow_dispatch.inputs.release_id, name).to.include({ required: true, type: 'string' });
      expect(document.permissions, name).to.deep.equal({});
      expect(document.jobs.deploy.permissions, name).to.deep.equal({ contents: 'read' });
      expect(source, name).to.include('--action deploy-instance');
      expect(source, name).to.include(`instanceId: "${instanceId}"`);
      expect(source, name).to.include('SSH_KNOWN_HOSTS');
      expect(source, name).to.not.match(/appleboy|sudo|bash \/home\//);
      // The instance families are private configuration: a public checkout holds none.
      if (Object.keys(scripts).length)
        expect(scripts[instanceId], instanceId).to.equal(`deploy/${name.replace('.cd.yml', '')}/deploy.sh`);
    }
  });

  inEngine('keeps the release CD off every host: it starts the image build of the engine only', () => {
    const { document, source } = workflow('release.cd.yml');
    expect(Object.keys(document.jobs)).to.deep.equal(['images']);
    expect(document.jobs.images.permissions).to.deep.equal({ actions: 'write' });
    expect(source).to.include('gh workflow run docker-image.ci.yml');
    expect(source).to.not.match(/ssh|SSH_|appleboy|sudo|secrets\./);
    expect(fs.existsSync('deploy/release')).to.equal(false);
  });

  inEngine('sets no pod count by default: an unset count keeps the count of the colour that serves', () => {
    const counted = workflows.filter(({ document }) => document.on?.workflow_dispatch?.inputs?.replicas);
    expect(counted.map(({ name }) => name).sort()).to.deep.equal([
      'cyberia-client.cd.yml',
      'cyberia-server.cd.yml',
      'engine-cyberia.cd.yml',
    ]);
    for (const { name, source, document } of counted) {
      const input = document.on.workflow_dispatch.inputs.replicas;
      expect(input.default, name).to.equal('live');
      expect(input.options[0], name).to.equal('live');
      expect(source, name).to.match(
        /(export )?REPLICAS(=|: )\$\{\{ github\.event\.inputs\.replicas != 'live' && github\.event\.inputs\.replicas \|\| '' \}\}/,
      );
    }
  });
});
