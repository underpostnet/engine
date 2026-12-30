'use strict';

import { expect } from 'chai';
import crypto from 'node:crypto';
import fs from 'fs-extra';
import nodePath from 'node:path';
import os from 'node:os';
import { runCommand } from '@underpostnet/runtime/process';
import { alive } from '../../support/process.js';
import {
  LIFECYCLE_STAGES,
  applyValidationDeployment,
  lifecycleLayersFactory,
  reconstructRun,
  runStageGraph,
  runStateOf,
  lifecycleDeployments,
  rollbackTarget,
  assertLifecycleScope,
  assertPlanFresh,
  executeLifecyclePlan,
  lifecyclePlanFactory,
  lifecycleRuns,
  manifestDiffFactory,
  readLifecyclePlan,
  saveLifecyclePlan,
  validationDeployGate,
} from '../../../packages/underpost-cli/src/server/release/lifecycle.js';

const REVISION = 'a'.repeat(40);

/** The error a promise rejects with. */
const rejection = async (promise) => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('the promise did not reject');
};

const inputsFactory = (overrides = {}) => ({
  engine: { repository: 'underpostnet/engine', revision: REVISION, branch: 'master', changes: [] },
  privateConf: { revision: 'b'.repeat(40) },
  deploys: [
    {
      deployId: 'dd-static',
      runtime: 'static',
      buildTargets: ['runtime-image'],
      engineSource: { public: 'underpostnet/engine-static', private: 'underpostnet/engine-static-private' },
      plan: { complete: true, counts: { direct: 6 }, undeclared: [], unresolved: {}, dependencies: { winston: '^3' } },
      image: {
        name: 'underpost-static',
        directory: 'src/projects/static/image',
        dockerfile: 'src/projects/static/image/Dockerfile',
        lock: 'c'.repeat(64),
        lockMatchesPlan: true,
      },
      manifest: {
        path: 'engine-private/conf/dd-static/package.json',
        diff: manifestDiffFactory({ winston: '^3' }, {}),
      },
      releaseRepositories: [],
    },
  ],
  sources: [
    { name: 'cyberia-server', repository: 'underpostnet/cyberia-server', revision: REVISION, deployId: 'dd-x' },
  ],
  packages: [
    {
      id: 'underpost',
      name: 'underpost',
      path: 'packages/underpost-cli',
      repository: 'underpostnet/underpost',
      version: '',
    },
  ],
  ...overrides,
});

describe('template-deploy lifecycle', () => {
  it('keeps the channel apart from the environment', () => {
    expect(() => assertLifecycleScope({ channel: 'private', environment: 'production' })).to.throw(
      /private-channel release is a production release/,
    );
    expect(() => assertLifecycleScope({ channel: 'public', environment: 'production', operation: 'deploy' })).to.throw(
      /validation only/,
    );
    expect(() => assertLifecycleScope({ channel: 'staging', environment: 'validation' })).to.throw(/source channel/);
    expect(() => assertLifecycleScope({ channel: 'public', environment: 'qa' })).to.throw(/unknown environment/);
    expect(() => assertLifecycleScope({ channel: 'public' })).to.throw(/--environment/);
    expect(assertLifecycleScope({ channel: 'public', environment: 'production' })).to.deep.equal({
      channel: 'public',
      environment: 'production',
    });
  });

  it('names one plan for one set of inputs, and resolves every repository through the channel', () => {
    const plan = lifecyclePlanFactory({ inputs: inputsFactory(), channel: 'private', environment: 'validation' });
    const again = lifecyclePlanFactory({ inputs: inputsFactory(), channel: 'private', environment: 'validation' });
    expect(plan.planId)
      .to.equal(again.planId)
      .and.match(/^plan-[0-9a-f]{16}$/);
    expect(
      lifecyclePlanFactory({ inputs: inputsFactory(), channel: 'public', environment: 'validation' }).planId,
    ).to.not.equal(plan.planId);
    expect(plan.sources[0].channelRepository).to.equal('underpostnet/cyberia-server-private');
    expect(plan.packages[0]).to.deep.include({ channelRepository: 'underpostnet/underpost-private', workspace: false });
    expect(plan.deploys[0].engineSource).to.deep.equal({
      repository: 'underpostnet/engine-static-private',
      builtFrom: REVISION,
    });
    expect(plan.blocked).to.deep.equal([]);
  });

  it('lists publication and production deployment as gated stages only, one layer each', () => {
    expect(
      LIFECYCLE_STAGES.filter(({ runs }) => runs === 'gated').map(({ id, layer }) => `${layer}:${id}`),
    ).to.deep.equal(['packages:publish-packages', 'images:publish-images', 'deployments:production-deploy']);
    expect(
      LIFECYCLE_STAGES.filter(({ kind }) => kind === 'remote-write').every(({ runs }) => runs === 'gated'),
    ).to.equal(true);
    // A package publication never feeds a deployment: production deploys a published image digest.
    expect(LIFECYCLE_STAGES.find(({ id }) => id === 'production-deploy').needs).to.deep.equal(['publish-images']);
  });

  it('validates the three layers in the plan: what blocks the local stages and what a gated stage still needs', () => {
    const inputs = inputsFactory({
      packages: [{ id: 'pwa-builder', name: '@underpostnet/pwa-builder', version: '0.1.0', contract: ['no license'] }],
      publication: { root: [] },
    });
    inputs.engine.changes = [{ status: ' M', path: 'src/x.js', sha256: 'd'.repeat(64) }];
    const layers = lifecycleLayersFactory(inputs, { environment: 'development' });
    expect(layers.packages.blocked).to.deep.equal(['@underpostnet/pwa-builder: no license']);
    expect(layers.packages.gated.join('\n'))
      .to.match(/no package channel/)
      .and.match(/exact source commit/);
    expect(layers.images).to.deep.include({ blocked: [] });
    expect(layers.images.gated.join('\n')).to.match(/no image registry/);
    expect(layers.deployments.gated.join('\n'))
      .to.match(/validation; this plan is for development/)
      .and.match(/production deployment is a separate request/);
    const configured = lifecycleLayersFactory(
      {
        ...inputsFactory(),
        channel: {
          packages: { configured: true, registry: 'https://npm.example.test/', visibility: 'private' },
          images: 'registry.example.test',
        },
      },
      { environment: 'validation' },
    );
    expect(configured.packages.gated).to.deep.equal([]);
    expect(configured.images.gated).to.deep.equal([]);
    expect(
      lifecyclePlanFactory({
        inputs: { ...inputs, engine: { ...inputs.engine, changes: [] } },
        channel: 'public',
        environment: 'validation',
      }).blocked,
    ).to.deep.equal(['@underpostnet/pwa-builder: no license']);
  });

  it('blocks a plan with an incomplete dependency plan or a stale image lockfile', () => {
    const inputs = inputsFactory();
    inputs.deploys[0].plan.complete = false;
    inputs.deploys[0].image.lockMatchesPlan = false;
    expect(lifecyclePlanFactory({ inputs, channel: 'public', environment: 'development' }).blocked).to.deep.equal([
      'dd-static: the dependency plan is not complete',
      'dd-static: the image lockfile does not match the plan (run underpost package --lock)',
    ]);
    inputs.deploys[0].image.lock = '';
    expect(lifecyclePlanFactory({ inputs, channel: 'public', environment: 'development' }).blocked).to.include(
      'dd-static: no image lockfile (run underpost package dd-static --lock)',
    );
  });

  it('refuses a plan whose inputs changed', () => {
    const plan = lifecyclePlanFactory({ inputs: inputsFactory(), channel: 'public', environment: 'validation' });
    expect(() => assertPlanFresh(plan, inputsFactory())).to.not.throw();
    const changed = inputsFactory();
    changed.engine.changes = [{ status: ' M', path: 'src/x.js', sha256: 'd'.repeat(64) }];
    expect(() => assertPlanFresh(plan, changed)).to.throw(/stale/);
  });

  describe('execution and the validation gate', () => {
    let plan;
    let scratch;
    let root;
    const saved = process.env.XDG_STATE_HOME;

    // The records go to a state root of the test; the workspace has a manifest and no template catalog.
    beforeAll(() => {
      scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-lifecycle-'));
      process.env.XDG_STATE_HOME = nodePath.join(scratch, 'state');
      root = nodePath.join(scratch, 'workspace');
      fs.outputJsonSync(nodePath.join(root, 'package.json'), { name: 'workspace', version: '0.0.0' });
    });
    afterAll(() => {
      if (saved === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = saved;
      fs.removeSync(scratch);
    });

    beforeEach(() => {
      plan = lifecyclePlanFactory({
        inputs: inputsFactory({ deploys: [], packages: [] }),
        channel: 'private',
        environment: 'validation',
      });
      plan.planId = `plan-${Date.now().toString(16).padStart(16, '0').slice(-16)}`;
      saveLifecyclePlan(plan);
    });

    it('stores a plan once under its id', () => {
      expect(readLifecyclePlan(plan.planId).fingerprint).to.equal(plan.fingerprint);
      expect(() => readLifecyclePlan('plan-../../x')).to.throw(/invalid plan id/);
    });

    // The secret scan of a test run: the test workspace holds no secret.
    const scan = async () => ({ tool: 'test-scan', findings: 0 });

    it('runs the local stages into a promoted run directory and stops what a failed stage feeds', async () => {
      const run = await executeLifecyclePlan({ plan, root, scan, actor: 'operator' });
      expect(run.state).to.equal('incomplete');
      expect(run.stages.template).to.deep.include({ state: 'failed', attempt: 1, actor: 'operator' });
      expect(run.stages.images).to.deep.include({
        state: 'skipped',
        requested: false,
        reason: 'not requested: no --build-images',
      });
      // No release manifest of a run without a template: a partial manifest is never written.
      expect(run.stages.checks).to.deep.include({ state: 'skipped', reason: 'needs template' });
      expect(run.stages['release-manifest']).to.deep.include({ state: 'skipped', reason: 'needs checks' });
      expect(fs.existsSync(nodePath.join(run.directory, 'release-manifest.json'))).to.equal(false);
      expect(run.stages.config).to.deep.include({ state: 'succeeded', exit: { code: 0 }, inputs: plan.fingerprint });
      expect(fs.existsSync(`${run.directory}.staging`)).to.equal(false);
      expect(fs.statSync(nodePath.join(run.directory, 'run.json')).mode & 0o777).to.equal(0o600);
      expect(fs.readJsonSync(nodePath.join(run.directory, 'run.json')).toolchain.node).to.equal(process.version);
      expect(lifecycleRuns(plan.planId).map(({ runId }) => runId)).to.deep.equal([run.runId]);
    });

    it('cancels the stages that have not started, and a resume runs only what did not succeed', async () => {
      const abort = new AbortController();
      abort.abort('SIGTERM');
      const cancelled = await executeLifecyclePlan({ plan, root, scan, signal: abort.signal });
      expect(cancelled.state).to.equal('cancelled');
      expect(cancelled.stages.config).to.deep.equal({ state: 'cancelled', attempt: 0, reason: 'stopped by SIGTERM' });
      const resumed = await executeLifecyclePlan({ plan, root, scan, resume: cancelled.runId });
      expect(resumed.runId).to.equal(cancelled.runId);
      expect(resumed.stages.config.state).to.equal('succeeded');
      const again = await executeLifecyclePlan({ plan, root, scan, resume: cancelled.runId });
      const events = fs
        .readFileSync(nodePath.join(again.directory, 'events.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      // The second resume keeps the configuration that succeeded and runs the failed template again.
      expect(events.filter(({ stage, state }) => stage === 'config' && state === 'running')).to.have.length(1);
      expect(events.filter(({ stage, state }) => stage === 'template' && state === 'running')).to.have.length(2);
      expect(again.stages.template.attempt).to.equal(2);
      // The append-only event log rebuilds the stage states of the run record.
      const record = fs.readJsonSync(nodePath.join(again.directory, 'run.json'));
      expect(reconstructRun(events)).to.deep.equal(
        Object.fromEntries(Object.entries(record.stages).map(([id, { state, attempt }]) => [id, { state, attempt }])),
      );
      expect(lifecycleRuns(plan.planId).map(({ runId }) => runId)).to.deep.equal([cancelled.runId]);
    });

    it('stops the active child process and its descendants on a signal, and records the termination', async () => {
      const directory = fs.mkdtempSync(nodePath.join(scratch, 'graph-'));
      const pids = nodePath.join(directory, 'pids');
      const abort = new AbortController();
      const started = setInterval(() => {
        if (fs.existsSync(pids) && fs.readFileSync(pids, 'utf8').trim().split('\n').length === 2) {
          clearInterval(started);
          abort.abort('SIGTERM');
        }
      }, 20);
      const result = await runStageGraph({
        graph: [
          { id: 'build', kind: 'image-build', needs: [] },
          { id: 'after', kind: 'local-write', needs: ['build'] },
        ],
        actions: {
          // A shell and its background child: the child is a descendant, not the process the stage started.
          build: ({ signal }) =>
            runCommand('sh', ['-c', `echo $$ > ${pids}; sleep 30 & echo $! >> ${pids}; wait`], {
              signal,
              processGroup: true,
              disableLog: true,
            }),
          after: async () => ({}),
        },
        directory,
        signal: abort.signal,
      });
      clearInterval(started);
      expect(result.state).to.equal('cancelled');
      expect(result.stages.build).to.deep.include({
        state: 'cancelled',
        termination: { reason: 'aborted by SIGTERM', group: 'ended' },
      });
      expect(result.stages.after).to.deep.include({ state: 'cancelled', reason: 'stopped by SIGTERM' });
      const [shell, child] = fs.readFileSync(pids, 'utf8').trim().split('\n').map(Number);
      expect([alive(shell), alive(child)]).to.deep.equal([false, false]);
    });

    it('settles an external stage that stopped while it ran by a query, never by a blind retry', async () => {
      const graph = [{ id: 'publish', kind: 'remote-write', needs: [] }];
      const attempts = [];
      const actions = {
        publish: async ({ attempt }) => {
          attempts.push(attempt);
          return { version: '1.0.0' };
        },
      };
      const previous = { publish: { state: 'running', attempt: 1 } };
      const directory = () => fs.mkdtempSync(nodePath.join(scratch, 'graph-'));
      const unsettled = await runStageGraph({ graph, actions, previous, directory: directory() });
      expect(unsettled.state).to.equal('uncertain');
      expect(unsettled.stages.publish).to.deep.include({ state: 'uncertain', attempt: 1 });
      const present = await runStageGraph({
        graph,
        actions,
        previous,
        reconcilers: { publish: async () => ({ version: '1.0.0', integrity: 'sha512-x' }) },
        directory: directory(),
      });
      expect(present.stages.publish).to.deep.include({ state: 'succeeded', integrity: 'sha512-x', attempt: 1 });
      const absent = await runStageGraph({
        graph,
        actions,
        previous,
        reconcilers: { publish: async () => null },
        directory: directory(),
      });
      expect(absent.stages.publish).to.deep.include({ state: 'succeeded', attempt: 2 });
      // Only the query that found no result let the action run.
      expect(attempts).to.deep.equal([2]);
    });

    it('reuses a stage only when its inputs, its artifacts and the stages it reads verify', async () => {
      const directory = fs.mkdtempSync(nodePath.join(scratch, 'graph-'));
      const digest = (text) => crypto.createHash('sha256').update(text).digest('hex');
      const runs = { pack: 0, image: 0 };
      const graph = [
        { id: 'pack', kind: 'local-write', needs: [] },
        { id: 'image', kind: 'image-build', needs: ['pack'] },
      ];
      const actions = {
        pack: async () => {
          runs.pack += 1;
          fs.writeFileSync(nodePath.join(directory, 'a.tgz'), 'a');
          return { artifacts: [{ path: 'a.tgz', sha256: digest('a') }] };
        },
        image: async () => {
          runs.image += 1;
          return {};
        },
      };
      const step = (previous, inputs = { pack: 'i1', image: 'i1' }, notRequested = {}) =>
        runStageGraph({ graph, actions, inputs, previous, notRequested, directory });
      const first = await step({}, undefined, { image: 'not requested' });
      expect(first.state).to.equal('partial');
      const second = await step(first.stages);
      expect(second.state).to.equal('succeeded');
      expect(runs).to.deep.equal({ pack: 1, image: 1 });
      expect((await step(second.stages)).state).to.equal('succeeded');
      expect(runs).to.deep.equal({ pack: 1, image: 1 });
      fs.writeFileSync(nodePath.join(directory, 'a.tgz'), 'changed');
      const third = await step(second.stages);
      // A changed artifact runs its stage again, and the stage that needs it.
      expect(runs).to.deep.equal({ pack: 2, image: 2 });
      await step(third.stages, { pack: 'i2', image: 'i1' });
      expect(runs).to.deep.equal({ pack: 3, image: 3 });
      expect(runStateOf({ a: { state: 'succeeded' }, b: { state: 'failed' } })).to.equal('incomplete');
      expect(runStateOf({ a: { state: 'skipped', reason: 'needs b' } })).to.equal('incomplete');
    });

    it('records each validation deployment and rolls a digest that is not ready back to the previous ready one', async () => {
      const applied = [];
      const record = (digest, runId) => ({
        deployId: 'dd-rollback',
        runId,
        environment: 'validation',
        image: { tag: `localhost/dd-rollback:${runId}`, digest },
      });
      const first = await applyValidationDeployment({
        record: record('sha256:a', 'run-1'),
        apply: async (image) => applied.push(image.digest),
        readiness: async () => true,
        actor: 'operator',
      });
      expect(first).to.include({ readiness: 'ready', previousDigest: '' });
      const answers = [false, true];
      const second = await applyValidationDeployment({
        record: record('sha256:b', 'run-2'),
        apply: async (image) => applied.push(image.digest),
        readiness: async () => answers.shift(),
        actor: 'operator',
      });
      expect(second).to.deep.include({
        readiness: 'not-ready',
        previousDigest: 'sha256:a',
        rollback: { to: 'sha256:a', readiness: 'ready' },
      });
      expect(applied).to.deep.equal(['sha256:a', 'sha256:b', 'sha256:a']);
      expect(lifecycleDeployments('dd-rollback').map(({ image }) => image.digest)).to.deep.equal([
        'sha256:b',
        'sha256:a',
      ]);
      expect(rollbackTarget('dd-rollback').image.digest).to.equal('sha256:a');
      // The key of a ready deployment is not applied again.
      const repeated = await applyValidationDeployment({
        record: record('sha256:a', 'run-1'),
        apply: async (image) => applied.push(image.digest),
        readiness: async () => true,
        actor: 'operator',
      });
      expect(repeated).to.include({ repeated: true, state: 'succeeded' });
      expect(applied).to.have.length(3);
    });

    it('keeps an interrupted apply uncertain until a query of the target settles it', async () => {
      const record = { deployId: 'dd-uncertain', runId: 'run-1', image: { tag: 't', digest: 'sha256:c' } };
      const lost = applyValidationDeployment({
        record,
        apply: async () => {
          throw new Error('the connection to the target was lost');
        },
        readiness: async () => true,
        actor: 'operator',
      });
      expect((await rejection(lost)).message).to.match(/connection to the target was lost/);
      expect(lifecycleDeployments('dd-uncertain')[0]).to.include({ state: 'running' });
      const next = { ...record, runId: 'run-2', image: { tag: 't2', digest: 'sha256:d' } };
      const apply = async () => {};
      const refused = applyValidationDeployment({
        record: next,
        apply,
        readiness: async () => true,
        actor: 'operator',
      });
      expect((await rejection(refused)).message).to.match(/uncertain: query the target/);
      const entry = await applyValidationDeployment({
        record: next,
        apply,
        readiness: async () => true,
        current: async () => 'sha256:c',
        actor: 'operator',
      });
      expect(entry).to.include({ state: 'succeeded', previousDigest: 'sha256:c' });
      expect(lifecycleDeployments('dd-uncertain').map(({ state }) => state)).to.deep.equal(['succeeded', 'reconciled']);
    });

    it('checks a validation deployment: environment, clean source, built image and target', () => {
      const runs = [
        {
          runId: 'run-1',
          state: 'succeeded',
          stages: {
            'release-manifest': { state: 'succeeded', sha256: 'e'.repeat(64), complete: true },
            images: {
              state: 'succeeded',
              images: { 'dd-static': { tag: 'localhost/dd-static:x', digest: 'sha256:1' } },
            },
          },
        },
      ];
      const withDeploy = { ...plan, deploys: [{ deployId: 'dd-static' }] };
      const gate = (overrides) =>
        validationDeployGate({
          plan: withDeploy,
          runs,
          deployId: 'dd-static',
          environment: 'validation',
          target: 'kind-validation',
          ...overrides,
        });
      expect(() => gate({ environment: 'production' })).to.throw(/production is a separate request/);
      expect(() => gate({ plan: { ...withDeploy, source: { ...plan.source, uncommitted: 2 } } })).to.throw(
        /uncommitted/,
      );
      expect(() => gate({ deployId: 'dd-core' })).to.throw(/does not name dd-core/);
      expect(() => gate({ runs: [] })).to.throw(/--build-images/);
      const partial = [
        { ...runs[0], state: 'partial', stages: { ...runs[0].stages, 'release-manifest': { complete: false } } },
      ];
      expect(() => gate({ runs: partial })).to.throw(/complete release manifest/);
      expect(() => gate({ target: '' })).to.throw(/UNDERPOST_VALIDATION_CONTEXT/);
      expect(gate()).to.deep.include({
        deployId: 'dd-static',
        channel: 'private',
        environment: 'validation',
        image: { tag: 'localhost/dd-static:x', digest: 'sha256:1' },
        releaseManifest: 'e'.repeat(64),
        target: 'kind-validation',
      });
    });
  });
});
