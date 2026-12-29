'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import { load } from 'js-yaml';
import { spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { loadProductCatalogs } from '@underpostnet/runtime/catalog';
import { runPublishStep } from '../../support/npm-publication.js';
import { unslicedTree } from '../../support/tree.js';
import {
  deploymentTargetOf,
  workflowContractDefects,
  workflowDeployIds,
} from '../../../packages/underpost-cli/src/server/release/deployment-target.js';

const workflows = globSync('.github/workflows/*.yml').map((file) => ({
  file,
  name: file.split('/').pop(),
  source: fs.readFileSync(file, 'utf8'),
  document: load(fs.readFileSync(file, 'utf8')),
}));
const workflow = (name) => workflows.find((entry) => entry.name === name);
// The public chain, the CDs and the pull request validation ship only in the engine repository.
const inEngine = it.skipIf(!unslicedTree);
const describeInEngine = describe.skipIf(!unslicedTree);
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

describeInEngine('the public chain', () => {
  const jobs = (name) => workflow(name)?.document.jobs ?? {};
  const npmpkg = workflow('npmpkg.ci.yml');
  const {
    'merged-pull-request': gate,
    'pwa-microservices-template': template,
    'template-package': templatePackage,
    packages: npmPackages,
    engines,
  } = jobs('npmpkg.ci.yml');
  const engine = jobs('engine.ci.yml');
  const packages = jobs('ghpkg.ci.yml');
  const packagesRepository = jobs('packages.ci.yml');

  it('starts on a push to master and on dispatch, never on a pull request', () => {
    expect(triggers(npmpkg)).to.deep.equal(['push', 'workflow_dispatch']);
    expect(npmpkg.document.on.push.branches).to.deep.equal(['master']);
    expect(Object.keys(npmpkg.document.on.workflow_dispatch.inputs)).to.deep.equal([
      'change_summary',
      'deploy_id',
      'release_branch',
    ]);
  });

  it('publishes a push that a merged pull request brought, whatever its commit message says', () => {
    expect(gate.if).to.include("github.event_name == 'push'");
    expect(gate.steps[0].run).to.include('repos/$REPOSITORY/commits/$SHA/pulls');
    expect(gate.steps[0].run).to.include('.merged_at != null and .base.ref == $ENV.DEFAULT_BRANCH');
    expect(gate.permissions).to.deep.equal({ contents: 'read', 'pull-requests': 'read' });
    expect(template.needs).to.equal('merged-pull-request');
    expect(template.if).to.include("github.event_name == 'workflow_dispatch'");
    expect(template.if).to.include("needs.merged-pull-request.outputs.merged == 'true'");
    expect(template.if).to.include('!cancelled()');
    for (const { file, document } of workflows)
      for (const [id, job] of Object.entries(document.jobs ?? {}))
        expect(`${job.if ?? ''}`, `${file}#${id}`).to.not.include('head_commit.message');
  });

  it('runs each link only after the success of the one before it', () => {
    for (const job of [templatePackage, npmPackages, engines]) {
      expect(job.needs).to.equal('pwa-microservices-template');
      expect(job.if).to.equal("${{ !cancelled() && needs.pwa-microservices-template.result == 'success' }}");
    }
    expect(engines.uses).to.equal('./.github/workflows/engine.ci.yml');
    expect(templatePackage.uses).to.equal('./.github/workflows/ghpkg.ci.yml');
    expect(npmPackages.uses).to.equal('./.github/workflows/packages.ci.yml');
    expect(packagesRepository.build.needs).to.equal('configuration');
    expect(packagesRepository.mirror).to.deep.include({
      needs: 'build',
      uses: './.github/workflows/mirror-to-org.yml',
      with: { repos: 'underpost' },
    });
    expect(engine.build.needs).to.equal('configuration');
    expect(engine.package).to.deep.include({ needs: 'build', uses: './.github/workflows/ghpkg.ci.yml' });
    expect(packages.publish.needs).to.equal('configuration');
    expect(packages.mirror.needs).to.deep.equal(['configuration', 'publish']);
    expect(packages.mirror.uses).to.equal('./.github/workflows/mirror-to-org.yml');
    for (const { file, document } of workflows)
      for (const [id, job] of Object.entries(document.jobs ?? {}))
        for (const step of job.steps ?? []) expect(step['continue-on-error'], `${file}#${id}`).to.equal(undefined);
  });

  it('pushes a public tree only after every suite of that tree passes', () => {
    for (const [job, tree] of [
      [template, 'template'],
      [engine.build, 'engine repository'],
    ]) {
      const names = job.steps.map(({ name }) => name);
      const gated = [`Build the ${tree}`, 'Install the MongoDB server', `Test the ${tree}`, `Push the ${tree}`];
      const first = names.indexOf(gated[0]);
      expect(names.slice(first, first + gated.length)).to.deep.equal(gated);
      const [build, , test, push] = job.steps.slice(first, first + gated.length);
      expect(
        job.steps.filter(({ run = '' }) => /bin push\b|git push/.test(run)),
        tree,
      ).to.deep.equal([push]);
      expect(push.if).to.equal(`steps.${build.id}.outputs.changed == 'true'`);
      expect(build.run).to.match(/(git commit|bin cmt) [^\n]+\n\s+echo "changed=true" >> "\$GITHUB_OUTPUT"/);
      // The gate runs with no token and no condition, and names no suite: the runner takes the ones the tree carries.
      expect(Object.keys(test), tree).to.deep.equal(['name', 'run']);
      expect(test.run.trim().split('\n').at(-1)).to.equal('node packages/underpost-cli/bin test --no-coverage');
    }
  });

  it('pushes the packages repository only after its suites and an install of its tarballs pass', () => {
    const { steps } = packagesRepository.build;
    const [build, test, push] = steps.slice(-3);
    expect([build, test, push].map(({ name }) => name)).to.deep.equal([
      'Build the packages repository',
      'Test the packages repository',
      'Push the packages repository',
    ]);
    expect(steps.filter(({ run = '' }) => /bin push\b|git push/.test(run))).to.deep.equal([push]);
    expect(push.if).to.equal(`steps.${build.id}.outputs.changed == 'true'`);
    expect(build.run).to.include('node bin package --export underpost --out ../underpost');
    expect(Object.keys(test)).to.deep.equal(['name', 'run']);
    const commands = ['npm ci', 'npm test', 'npm pack --workspaces', 'npm install --prefix . ./*.tgz'];
    const positions = commands.map((command) => test.run.indexOf(command));
    expect(positions).to.deep.equal([...positions].sort((a, b) => a - b));
    expect(positions).to.not.include(-1);
  });

  it('stops at the first gate command that fails, and tests a clone of the commit to push', () => {
    const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-gate-'));
    try {
      const tree = nodePath.join(scratch, 'pwa-microservices-template');
      const git = (...args) => spawnSync('git', args, { cwd: tree, encoding: 'utf8' }).status;
      for (const directory of [tree, nodePath.join(scratch, 'engine'), nodePath.join(scratch, 'bin')])
        fs.mkdirSync(directory);
      fs.writeFileSync(nodePath.join(tree, 'committed'), '');
      const identity = ['-c', 'user.name=gate', '-c', 'user.email=gate@example.test', '-c', 'commit.gpgsign=false'];
      expect([git('init', '-q'), git('add', '.'), git(...identity, 'commit', '-qm', 'gate')]).to.deep.equal([0, 0, 0]);
      fs.writeFileSync(nodePath.join(tree, 'untracked'), '');
      for (const command of ['npm', 'node'])
        fs.writeFileSync(
          nodePath.join(scratch, 'bin', command),
          `#!/bin/sh\necho "${command} $* $(echo *)" >> "$CALLS"\n[ "$FAILING" != ${command} ]\n`,
          { mode: 0o755 },
        );
      const run = (script, failing) => {
        const calls = nodePath.join(scratch, 'calls');
        for (const path of [calls, ...['template-gate', 'engine-gate'].map((name) => nodePath.join(scratch, name))])
          fs.removeSync(path);
        const { status } = spawnSync('bash', ['-c', script], {
          cwd: nodePath.join(scratch, 'engine'),
          // Bash reads ~/.bashrc when stdin is a socket, and it can reorder PATH.
          stdio: 'ignore',
          env: { PATH: `${nodePath.join(scratch, 'bin')}:${process.env.PATH}`, CALLS: calls, FAILING: failing },
        });
        return { status, calls: fs.readFileSync(calls, 'utf8').trim().split('\n') };
      };
      const install = 'npm ci committed';
      const suites = 'node packages/underpost-cli/bin test --no-coverage committed';
      for (const { run: script } of [
        template.steps.find(({ name }) => name === 'Test the template'),
        engine.build.steps.find(({ name }) => name === 'Test the engine repository'),
      ]) {
        expect(run(script, '')).to.deep.equal({ status: 0, calls: [install, suites] });
        expect(run(script, 'npm')).to.deep.equal({ status: 1, calls: [install] });
        expect(run(script, 'node')).to.deep.equal({ status: 1, calls: [install, suites] });
      }
    } finally {
      fs.removeSync(scratch);
    }
  });

  it('runs a platform command of a product repository through Core: its root binary can be the one of the product', async () => {
    const own = (await loadProductCatalogs('.')).flatMap(({ templatePaths }) =>
      templatePaths.filter((path) => path.startsWith('/.github/workflows/')).map((path) => path.split('/').pop()),
    );
    const checksOutTheEngine = ({ steps = [] }) =>
      steps.some((step) => step.with?.repository === 'underpostnet/engine');
    for (const name of [...own, 'pwa-microservices-template-test.ci.yml'])
      for (const [id, job] of jobsOf(workflow(name)))
        if (!checksOutTheEngine(job))
          for (const { run = '' } of job.steps ?? []) expect(run, `${name}#${id}`).to.not.match(/\bnode bin [a-z]/);
    const product = engine.build.steps.find(({ run }) => run?.includes(' new --default-conf ')).run;
    expect(product).to.include('node packages/underpost-cli/bin new --default-conf --deploy-id "$DEPLOY_ID"');
    const { scripts } = fs.readJsonSync('package.json');
    for (const [name, script] of Object.entries(scripts)) expect(script, name).to.not.match(/\bnode bin [a-z]/);
  });

  it('skips a repository that does not exist: its creation adds it to the chain', () => {
    for (const { configuration, build, publish } of [engine, packages]) {
      expect(configuration.steps.map(({ run }) => run).join('\n')).to.match(/gh api "repos\/[^"]+" --silent/);
      expect((build ?? publish).if).to.equal("needs.configuration.outputs.configured == 'true'");
    }
  });

  it('takes the engines from the CD workflows of the checkout, and no list of them from a workflow', async () => {
    const list = template.steps.find(({ name }) => name === 'List the engines and check the CD request');
    expect(list.run).to.include('.github/workflows/engine-*.cd.yml');
    expect(template.steps.indexOf(list)).to.be.lessThan(stepIndex(template, /npm ci/));
    expect(engines.strategy).to.deep.equal({
      'fail-fast': false,
      matrix: { engine: '${{ fromJSON(needs.pwa-microservices-template.outputs.engines) }}' },
    });
    const run = (DEPLOY_ID) => {
      const file = nodePath.join(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-chain-')), 'env');
      fs.writeFileSync(file, '');
      const result = spawnSync('bash', ['-c', list.run], {
        encoding: 'utf8',
        env: { PATH: process.env.PATH, DEPLOY_ID, GITHUB_ENV: file },
      });
      const env = fs.readFileSync(file, 'utf8');
      fs.removeSync(nodePath.dirname(file));
      return { status: result.status, stdout: result.stdout, env };
    };
    const ids = (await deploymentTargets()).map(({ deployConfId }) => deployConfId);
    expect(run('')).to.deep.include({ status: 0, env: `ENGINES=${JSON.stringify(ids)}\n` });
    expect(run('dd-core').status).to.equal(0);
    for (const deployId of ['core', 'engine-core', 'dd-none', '-v', 'dd-core dd-test'])
      expect(run(deployId), deployId).to.deep.include({ status: 1, env: '' });
  });

  it('summarizes the commits a push brought, and forwards one summary to every link', () => {
    const resolve = template.steps.find(({ name }) => name === 'Resolve the change summary');
    expect(resolve.env).to.deep.equal({
      CHANGE_SUMMARY: '${{ inputs.change_summary }}',
      PUSH_BEFORE: '${{ github.event.before }}',
    });
    expect(resolve.run).to.include('release --change-summary --since "$PUSH_BEFORE"');
    const checkout = template.steps.find(({ uses }) => uses?.startsWith('actions/checkout@'));
    expect(checkout.with).to.deep.include({ 'fetch-depth': 0 });
    for (const job of [templatePackage, engines])
      expect(job.with.change_summary).to.equal('${{ needs.pwa-microservices-template.outputs.change_summary }}');
  });

  it('requests a CD only for the engine the dispatch names, in the repository of that engine', () => {
    for (const name of ['npmpkg.ci.yml', 'engine.ci.yml'])
      expect(workflow(name).document.on.workflow_dispatch.inputs.deploy_id, name).to.include({
        required: false,
        default: '',
      });
    expect(engine.cd.needs).to.deep.equal(['configuration', 'build']);
    expect(engine.cd.if).to.equal(
      "inputs.deploy_id != '' && inputs.deploy_id == format('dd-{0}', needs.configuration.outputs.id)",
    );
    const [request] = engine.cd.steps;
    expect(request.run).to.include('gh workflow run "$ENGINE.cd.yml" --repo "$GITHUB_REPOSITORY_OWNER/$ENGINE"');
    expect(request.run).to.include('-f deploy_id="$DEPLOY_ID" -f release_branch="$RELEASE_BRANCH"');
  });

  it('reads only the configuration of its engine, and masks each private value before a build', () => {
    const read = stepIndex(engine.build, /--sparse "conf\/\$DEPLOY_ID"/);
    expect(read).to.be.greaterThan(-1);
    expect(engine.build.steps[read].run).to.include('::add-mask::');
    expect(read).to.be.lessThan(stepIndex(engine.build, /node bin\/build/));
  });

  it('passes a reusable workflow the secrets it names, never every secret', () => {
    for (const { file, source } of workflows) expect(source, file).to.not.include('secrets: inherit');
  });

  it('writes a multi-line value to GITHUB_ENV under a random delimiter only', () => {
    for (const { file, document } of workflows)
      for (const [id, job] of Object.entries(document.jobs ?? {}))
        for (const { run = '' } of job.steps ?? [])
          for (const [, delimiter] of run.matchAll(/(?<!<)<<(?!<)\s*([^\s"'>]+)/g))
            expect(delimiter, `${file}#${id}`).to.match(/^\$\w+$/);
  });
});

describeInEngine('the public CD', () => {
  const cds = workflows.filter(({ name }) => /^engine-[\w-]+\.cd\.yml$/.test(name));

  it('has one workflow for each routed engine, and each one satisfies the contract of its target', async () => {
    const targets = await deploymentTargets();
    expect(targets.map(({ deployId, deployConfId }) => `${deployId}:${deployConfId}`)).to.deep.equal([
      'dd-core:engine-core',
      'dd-cyberia:engine-cyberia',
      'dd-prototype:engine-prototype',
      'dd-static:engine-static',
      'dd-test:engine-test',
    ]);
    expect(targets.map(({ workflow: name }) => name)).to.deep.equal(cds.map(({ name }) => name).sort());
    for (const target of targets)
      expect(
        workflowContractDefects({ target, source: workflow(target.workflow).source }),
        target.workflow,
      ).to.deep.equal([]);
  });

  it('starts on an explicit dispatch only, like the release images', () => {
    for (const entry of [...cds, workflow('release.cd.yml')])
      expect(
        triggers(entry).filter((trigger) => !['workflow_dispatch', 'workflow_call'].includes(trigger)),
        entry.file,
      ).to.deep.equal([]);
  });

  it('asks for the plan of a private release, and holds no other way to the host', () => {
    for (const { name, source, document } of cds) {
      expect(Object.keys(document.jobs), name).to.deep.equal(['plan']);
      const run = document.jobs.plan.steps.at(-1).run;
      expect(run, name).to.include('node packages/underpost-cli/bin/request.js');
      expect(source, name).to.not.match(/appleboy|\bssh -|sudo|--action|continue-on-error/);
    }
  });

  it('masks the connection before any other step, and prints no output of the host', () => {
    for (const { name, source, document } of cds) {
      const [mask, ...steps] = document.jobs.plan.steps;
      expect(Object.keys(mask.env).sort(), name).to.deep.equal(['SSH_HOST', 'SSH_KNOWN_HOSTS', 'SSH_USERNAME']);
      const { stdout, status } = spawnSync('bash', ['-c', mask.run], {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          SSH_HOST: '192.0.2.10',
          SSH_USERNAME: 'deployer',
          SSH_KNOWN_HOSTS: '[192.0.2.10]:2222 ssh-ed25519 AAAAfixture\nhub.example.test ssh-ed25519 AAAA%fixture',
        },
      });
      expect(status, name).to.equal(0);
      expect(stdout.trim().split('\n'), name).to.deep.equal([
        '::add-mask::192.0.2.10',
        '::add-mask::deployer',
        '::add-mask::[192.0.2.10]:2222',
        '::add-mask::ssh-ed25519',
        '::add-mask::AAAAfixture',
        '::add-mask::hub.example.test',
        '::add-mask::ssh-ed25519',
        '::add-mask::AAAA%25fixture',
      ]);
      const run = steps.at(-1).run;
      expect(run, name).to.include('trap \'rm -f "$RUNNER_TEMP/key" "$RUNNER_TEMP/known_hosts"\' EXIT');
      expect(source, name).to.not.match(/RUN_QUIET_DEBUG|set -x|ACTIONS_STEP_DEBUG/);
    }
  });
});

describeInEngine('the publication of the npm packages', () => {
  const { document } = workflow('publish.ci.yml') ?? { document: { jobs: {} } };
  const { npm, 'github-packages': githubPackages, mirror } = document.jobs;
  const script = (job, name) => job.steps.find((step) => step.name === name).run;
  const directories = ['underpost-runtime', 'pwa-builder', 'underpost-cli'].map((name) => `packages/${name}`);

  /** Runs a publish step as `repository` does. */
  const publishAs = (repository, run = script(npm, 'Publish to npm'), options = {}) =>
    runPublishStep({
      run,
      repository,
      directories,
      env: {
        SCOPED_PACKAGES: document.env.SCOPED_PACKAGES.replaceAll(
          '${{ github.repository_owner }}',
          repository.split('/')[0],
        ),
      },
      ...options,
    });
  const publication = (repository, flags) => (name, directory) =>
    `name=${name} repository.url=git+https://github.com/${repository}.git ./packages/${directory}${flags}`;
  const onNpm = (repository) => publication(repository, ' --provenance --access public');

  it('runs in the source and its organization mirror only, on a version tag, after the suites', () => {
    expect(npm.if).to.equal(
      "github.repository == 'underpostnet/underpost' || github.repository == 'underpost/underpost'",
    );
    expect(document.on).to.deep.equal({ push: { tags: ['v*'] } });
    expect(npm.permissions).to.deep.equal({ contents: 'read', 'id-token': 'write' });
    expect(stepIndex(npm, /^npm test/)).to.be.lessThan(stepIndex(npm, /npm publish/));
  });

  it('publishes each name once: the scope of the owner, and `underpost` from the source', () => {
    const source = onNpm('underpostnet/underpost');
    expect(publishAs('underpostnet/underpost')).to.deep.equal({
      status: 0,
      calls: [
        source('@underpostnet/runtime', 'underpost-runtime'),
        source('@underpostnet/pwa-builder', 'pwa-builder'),
        source('@underpostnet/underpost', 'underpost-cli'),
        source('underpost', 'underpost-cli'),
      ],
    });
    const copy = onNpm('underpost/underpost');
    expect(publishAs('underpost/underpost')).to.deep.equal({
      status: 0,
      calls: [
        copy('@underpost/runtime', 'underpost-runtime'),
        copy('@underpost/pwa-builder', 'pwa-builder'),
        copy('@underpost/underpost', 'underpost-cli'),
      ],
    });
  });

  it('continues a run that stopped, and publishes nothing when a version is of another commit or tag', () => {
    const run = script(npm, 'Publish to npm');
    const published = { '@underpost/runtime': 'sha', '@underpost/pwa-builder': 'sha' };
    const copy = onNpm('underpost/underpost');
    expect(publishAs('underpost/underpost', run, { registry: published })).to.deep.equal({
      status: 0,
      calls: [copy('@underpost/underpost', 'underpost-cli')],
    });
    const complete = { ...published, '@underpost/underpost': 'sha' };
    expect(publishAs('underpost/underpost', run, { registry: complete })).to.deep.equal({ status: 0, calls: [] });
    const refused = { status: 1, calls: [] };
    expect(publishAs('underpostnet/underpost', run, { registry: { underpost: 'other' } })).to.deep.equal(refused);
    expect(publishAs('underpostnet/underpost', run, { tag: 'v1.2.4' })).to.deep.equal(refused);
  });

  it('writes the scoped names to GitHub Packages after npm', () => {
    expect(githubPackages.needs).to.equal('npm');
    const run = script(githubPackages, 'Publish to GitHub Packages');
    const packages = publication('underpostnet/underpost', '');
    expect(publishAs('underpostnet/underpost', run, { registry: { '@underpostnet/runtime': 'other' } })).to.deep.equal({
      status: 0,
      calls: [
        packages('@underpostnet/pwa-builder', 'pwa-builder'),
        packages('@underpostnet/underpost', 'underpost-cli'),
      ],
    });
  });

  it('starts the organization mirror after the publication of the source', () => {
    for (const [name, repository] of [
      ['publish.ci.yml', 'underpostnet/underpost'],
      ['publish.cyberia.ci.yml', 'underpostnet/engine-ghpkg-cyberia'],
    ]) {
      const job = workflow(name).document.jobs.mirror;
      expect(job, name).to.include({ needs: 'npm', if: `github.repository == '${repository}'` });
      expect(job.steps[0].run, name).to.include('gh workflow run mirror-to-org.yml --repo underpostnet/engine');
    }
    const { inputs } = workflow('mirror-to-org.yml').document.on.workflow_dispatch;
    expect(mirror.steps[0].run).to.include('"repos=${GITHUB_REPOSITORY#*/}"');
    expect(inputs).to.have.property('repos');
  });

  it('is the one publisher of each package: the template is private and has no publish workflow', async () => {
    const { TEMPLATE_RESTORE_PATHS } = await import('../../../src/projects/underpost/catalog-underpost.js');
    expect(TEMPLATE_RESTORE_PATHS.filter((path) => /publish/.test(path))).to.deep.equal([]);
    const publishers = workflows.filter(({ source }) => /^\s*(run: )?npm publish\b/m.test(source));
    expect(publishers.map(({ name }) => name).sort()).to.deep.equal(['publish.ci.yml', 'publish.cyberia.ci.yml']);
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

  it('pins every action to a full commit SHA, with the release it is, or calls a workflow of this repository', () => {
    for (const { file, source } of workflows)
      for (const [line] of source.matchAll(/^\s*-?\s*uses:.*$/gm))
        if (!/uses: \.\/\.github\/workflows\/[\w.-]+\.yml$/.test(line))
          expect(line.trim(), file).to.match(/uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
  });

  it('never deploys from a publication: a deployment is its own request', () => {
    const publishers = workflows.filter(({ source }) => /\bnpm publish\b/.test(source));
    // The template publishes no package.
    if (unslicedTree) expect(publishers).to.not.have.lengthOf(0);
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
    const untrusted =
      /\$\{\{[^}]*(\binputs\.|github\.event\.(inputs|pull_request|issue|head_commit)\.|github\.head_ref)[^}]*\}\}/;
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

describeInEngine('the images of Docker Hub', () => {
  const PUBLISHED = {
    'docker-image.ci.yml': 'underpost/underpost-engine',
    'docker-image.static.ci.yml': 'underpost/static',
    'docker-image.cyberia-client.ci.yml': 'underpost/cyberia-client',
    'docker-image.cyberia-client.dev.ci.yml': 'underpost/cyberia-client-dev',
    'docker-image.cyberia-server.ci.yml': 'underpost/cyberia-server',
    'docker-image.cyberia-server.dev.ci.yml': 'underpost/cyberia-server-dev',
    'docker-image.engine-cyberia.ci.yml': 'underpost/engine-cyberia',
    'docker-image.engine-cyberia.dev.ci.yml': 'underpost/engine-cyberia-dev',
  };

  it('are the eight of the catalog: each one has one workflow, which only a dispatch starts', () => {
    const publishers = workflows.filter(({ source }) => source.includes('docker/login-action@'));
    expect(publishers.map(({ name }) => name).sort()).to.deep.equal(Object.keys(PUBLISHED).sort());
    for (const entry of publishers) {
      expect(triggers(entry), entry.name).to.deep.equal(['workflow_dispatch']);
      const names = entry.source.match(/\bunderpost\/[a-z-]+(?=[:\s])/g);
      expect([...new Set(names)], entry.name).to.deep.equal([PUBLISHED[entry.name]]);
      expect(entry.document.jobs['build-and-push'].permissions, entry.name).to.deep.equal({ contents: 'read' });
    }
  });

  it('build with the release CD, which reaches no host', () => {
    const { document, source } = workflow('release.cd.yml');
    expect(Object.keys(document.jobs)).to.deep.equal(['images']);
    expect(document.jobs.images.permissions).to.deep.equal({ actions: 'write' });
    for (const name of ['docker-image.ci.yml', 'docker-image.static.ci.yml']) expect(source).to.include(name);
    expect(source).to.not.match(/ssh|SSH_|appleboy|sudo|secrets\./);
  });
});

describeInEngine('the host scripts of a deployment', () => {
  /** The script that delivers a deployment: the one its product owns, else the generic one. */
  const scriptOf = (deployId, name) => {
    const own = `deploy/${deployId}/${name}.sh`;
    return fs.existsSync(own) ? own : `deploy/lib/generic/${name}.sh`;
  };

  it('check the state of the target before they change it', async () => {
    for (const { deployId } of await deploymentTargets()) {
      const read = (name) => fs.readFileSync(scriptOf(deployId, name), 'utf8');
      // A script that names its start takes `sync` by default: the release group of the workload names another one.
      const sync = read('sync-deploy');
      expect(sync, deployId).to.match(/^\s+require_deploy_state (--sync|"--\$DEPLOY_START")$/m);
      if (sync.includes('DEPLOY_START')) expect(sync, deployId).to.include('DEPLOY_START="${DEPLOY_START:-sync}"');
      expect(read('init'), deployId).to.match(/^\s+require_deploy_state --init$/m);
      // The deploy runner reads the state of its target itself, and reconciles the one deployment the request names.
      expect(read('deploy'), deployId).to.include(
        'node bin run deploy --deployment $DEPLOYMENT_ID --deploy-id $DEPLOY_ID --env $DEPLOY_ENV',
      );
      // The fleet sync owns the control-plane checkout: no deployment replaces it.
      for (const name of ['sync-deploy', 'init'])
        expect(read(name), `${deployId} ${name}`).not.to.include('node bin run pull');
    }
    expect(fs.readFileSync('deploy/lib/host.sh', 'utf8')).to.include(
      'node bin run deploy-state --deploy-id $DEPLOY_ID --env ${DEPLOY_ENV:-production}${1:+ $1}',
    );
  });
});
