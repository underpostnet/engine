'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import { load } from 'js-yaml';
import { globSync } from 'node:fs';
import { unslicedTree } from '../../support/tree.js';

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

describe('the publication pipeline', () => {
  const npmpkg = workflow('npmpkg.ci.yml');
  const publish = npmpkg.document.jobs['pwa-microservices-template'];
  const gate = npmpkg.document.jobs['merged-pull-request'];

  it('starts on a push to master and on dispatch, never on a pull request', () => {
    expect(triggers(npmpkg)).to.deep.equal(['push', 'workflow_dispatch']);
    expect(npmpkg.document.on.push.branches).to.deep.equal(['master']);
    expect(Object.keys(npmpkg.document.on.workflow_dispatch.inputs)).to.deep.equal([
      'change_summary',
      'deploy_conf_id',
      'deploy_type',
    ]);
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
      DEPLOY_CONF_ID: '${{ github.event.inputs.deploy_conf_id }}',
      DEPLOY_TYPE: '${{ github.event.inputs.deploy_type }}',
    });
    expect(validate.run).to.include('^engine-[a-z0-9]+(-[a-z0-9]+)*$');
    expect(validate.run).to.include("'' | sync-and-deploy | init) ;;");
  });

  it('writes a multi-line value to GITHUB_ENV under a random delimiter only', () => {
    for (const { file, document } of workflows)
      for (const [id, job] of Object.entries(document.jobs ?? {}))
        for (const { run = '' } of job.steps ?? [])
          for (const [, delimiter] of run.matchAll(/<<\s*([^\s"'>]+)/g))
            expect(delimiter, `${file}#${id}`).to.match(/^\$\w+$/);
  });

  inEngine('keeps every downstream engine CI and CD, and the release CD, on an explicit dispatch', () => {
    const downstream = workflows.filter(({ name }) =>
      /^(engine-[\w-]+\.c[id]|cyberia-[\w-]+\.cd|release\.cd)\.yml$/.test(name),
    );
    expect(downstream.length).to.be.greaterThan(10);
    for (const entry of downstream)
      expect(
        triggers(entry).filter((trigger) => !['workflow_dispatch', 'workflow_call'].includes(trigger)),
        entry.file,
      ).to.deep.equal([]);
    for (const name of ['engine-core', 'engine-cyberia', 'engine-lampp', 'engine-prototype', 'engine-test']) {
      const { document } = workflow(`${name}.ci.yml`);
      expect(Object.keys(document.on.workflow_dispatch.inputs), name).to.deep.equal([
        'sync',
        'change_summary',
        'deploy_type',
      ]);
      const run = Object.values(document.jobs)[0]
        .steps.map((step) => step.run ?? '')
        .join('\n');
      expect(run, name).to.include(`if [ "$SHOULD_CD" = "true" ]; then`);
      expect(run.indexOf(`bin github dispatch underpostnet/engine ${name}.cd.yml`), name).to.be.greaterThan(
        run.indexOf('bin push .'),
      );
    }
  });

  inEngine('generates the engine-core and engine-lampp workflows from those of engine-test', () => {
    for (const id of ['core', 'lampp'])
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

  it('installs and loads the native packages on Node 26 with a read-only token', () => {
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
