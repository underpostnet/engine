'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import nodePath from 'node:path';
import {
  LIFECYCLE_STAGES,
  assertLifecycleScope,
  assertPlanFresh,
  executeLifecyclePlan,
  lifecyclePlanFactory,
  lifecycleRuns,
  manifestDiffFactory,
  readLifecyclePlan,
  saveLifecyclePlan,
  validationDeployGate,
} from '../../../src/server/release/lifecycle.js';

const REVISION = 'a'.repeat(40);

const inputsFactory = (overrides = {}) => ({
  engine: { repository: 'underpostnet/engine', revision: REVISION, branch: 'master', changes: [] },
  privateConf: { revision: 'b'.repeat(40) },
  deploys: [
    {
      deployId: 'dd-lampp',
      runtime: 'lampp',
      buildTargets: ['runtime-image'],
      engineSource: { public: 'underpostnet/engine-lampp', private: 'underpostnet/engine-test-lampp' },
      plan: { complete: true, counts: { direct: 6 }, undeclared: [], unresolved: {}, dependencies: { winston: '^3' } },
      image: { directory: 'src/projects/lampp/image', lock: 'c'.repeat(64), lockMatchesPlan: true },
      manifest: { path: 'engine-private/conf/dd-lampp/package.json', diff: manifestDiffFactory({ winston: '^3' }, {}) },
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
      repository: 'underpostnet/engine-test-lampp',
      builtFrom: REVISION,
    });
    expect(plan.blocked).to.deep.equal([]);
  });

  it('lists publication and production deployment as gated stages only', () => {
    expect(LIFECYCLE_STAGES.filter(({ runs }) => runs === 'gated').map(({ id }) => id)).to.deep.equal([
      'publish',
      'production-deploy',
    ]);
    expect(
      LIFECYCLE_STAGES.filter(({ kind }) => kind === 'remote-write').every(({ runs }) => runs === 'gated'),
    ).to.equal(true);
  });

  it('blocks a plan with an incomplete dependency plan or a stale image lockfile', () => {
    const inputs = inputsFactory();
    inputs.deploys[0].plan.complete = false;
    inputs.deploys[0].image.lockMatchesPlan = false;
    expect(lifecyclePlanFactory({ inputs, channel: 'public', environment: 'development' }).blocked).to.deep.equal([
      'dd-lampp: the dependency plan is not complete',
      'dd-lampp: the image lockfile does not match the plan (run underpost package --lock)',
    ]);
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

    it('runs the local stages into a promoted run directory and stops what a failed stage feeds', async () => {
      const run = await executeLifecyclePlan({ plan, root: process.cwd() });
      expect(run.state).to.equal('incomplete');
      expect(run.stages.template).to.deep.include({ state: 'failed' });
      expect(run.stages.images).to.deep.include({ state: 'skipped' });
      expect(run.stages['release-manifest'].state).to.equal('done');
      expect(fs.existsSync(nodePath.join(run.directory, 'release-manifest.json'))).to.equal(true);
      expect(fs.existsSync(`${run.directory}.staging`)).to.equal(false);
      expect(fs.statSync(nodePath.join(run.directory, 'run.json')).mode & 0o777).to.equal(0o600);
      expect(lifecycleRuns(plan.planId).map(({ runId }) => runId)).to.deep.equal([run.runId]);
    });

    it('checks a validation deployment: environment, clean source, built image and target', () => {
      const runs = [
        {
          runId: 'run-1',
          stages: {
            'release-manifest': { state: 'done', sha256: 'e'.repeat(64) },
            images: { state: 'done', images: { 'dd-lampp': { tag: 'localhost/dd-lampp:x', digest: 'sha256:1' } } },
          },
        },
      ];
      const withDeploy = { ...plan, deploys: [{ deployId: 'dd-lampp' }] };
      const gate = (overrides) =>
        validationDeployGate({
          plan: withDeploy,
          runs,
          deployId: 'dd-lampp',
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
      expect(() => gate({ target: '' })).to.throw(/UNDERPOST_VALIDATION_CONTEXT/);
      expect(gate()).to.deep.include({
        deployId: 'dd-lampp',
        channel: 'private',
        environment: 'validation',
        image: { tag: 'localhost/dd-lampp:x', digest: 'sha256:1' },
        target: 'kind-validation',
      });
    });
  });
});
