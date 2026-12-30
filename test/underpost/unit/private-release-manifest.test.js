'use strict';

import { expect } from 'chai';
import {
  documentDigest,
  manifestProblems,
  planProblems,
  privateReleasePlanFactory,
  releaseIdFactory,
  sealManifest,
} from '../../../packages/underpost-cli/src/server/release/private-release-manifest.js';
import { dependencyPolicyOf } from '../../../packages/underpost-cli/src/server/release/dependency-policy.js';
import { RESOURCES, buildNodeOf } from '../support/release-plan.js';

const POLICY = dependencyPolicyOf({
  capabilities: { build: { endpoints: [{ host: 'registry.npmjs.org', category: 'npm-registry' }] } },
});

const commit = (c) => c.repeat(40);
const sha = (c) => c.repeat(64);
const source = (repository, c) => ({
  repository,
  commit: commit(c),
  tree: commit(String.fromCharCode(c.charCodeAt(0) + 1)),
});

const planOf = (overrides = {}) =>
  privateReleasePlanFactory({
    releaseId: releaseIdFactory(new Date('2026-12-07T12:00:00.000Z')),
    deployId: 'dd-cyberia',
    actor: 'operator',
    controlHost: 'control',
    sources: {
      controlPlane: {
        ...source('underpostnet/engine-control-private', 'a'),
        transport: 'git',
        lineage: { repository: 'underpostnet/engine', commit: commit('9') },
      },
      shared: source('underpostnet/engine-private', 'c'),
      workload: source('underpostnet/engine-cyberia-private', 'd'),
      workloadConfig: source('underpostnet/engine-cyberia-config-private', '4'),
      products: [{ name: 'cyberia-server', ...source('underpostnet/cyberia-server-private', '6') }],
    },
    dependencies: {
      profile: 'connected',
      policy: POLICY,
      toolchain: { node: 'v24.15.0' },
      lockfiles: [{ path: 'engine/package-lock.json', sha256: sha('f') }],
    },
    components: [
      { component: 'engine', repository: 'underpost/engine-cyberia', source: 'workload', resources: RESOURCES },
    ],
    target: { namespace: 'apps', nodes: ['worker-1'] },
    previousGroup: '',
    visibility: [{ repository: 'underpostnet/engine-control-private', visibility: 'private' }],
    buildNode: buildNodeOf('control'),
    executionContexts: [],
    now: new Date('2026-12-07T12:00:00.000Z'),
    ...overrides,
  });

const imageOf = (c = '1') => ({
  repository: 'underpost/engine-cyberia',
  digest: `sha256:${sha(c)}`,
  platform: 'linux/amd64',
  context: { sha256: sha('2') },
  archive: { sha256: sha('3'), size: 4096 },
  sbom: { sha256: sha('4') },
  provenance: { sha256: sha('5') },
});

describe('the private release manifest', () => {
  it('accepts a plan of exact private sources, by digest', () => {
    const plan = planOf();
    expect(plan.releaseId).to.match(/^rel-20261207T120000000Z-[0-9a-f]{6}$/);
    expect(planProblems(plan)).to.deep.equal([]);
    expect(plan.digest).to.equal(documentDigest(plan));
  });

  it('gives two source sets two plan digests', () => {
    const plan = planOf();
    const other = planOf({
      releaseId: plan.releaseId,
      sources: { ...plan.sources, workload: source('underpostnet/engine-cyberia-private', '7') },
    });
    expect(other.digest).to.not.equal(plan.digest);
  });

  it('refuses a tampered plan, a public source, a moving reference and an unpinned base image', () => {
    const plan = planOf();
    expect(planProblems({ ...plan, actor: 'someone' })).to.include('the plan does not match its digest');
    const pub = planOf({
      sources: { ...plan.sources, controlPlane: { ...source('underpostnet/engine', 'a'), transport: 'git' } },
    });
    expect(planProblems(pub).join()).to.match(/underpostnet\/engine is no private repository/);
    const branch = planOf({
      sources: {
        ...plan.sources,
        workload: { repository: 'underpostnet/engine-cyberia-private', commit: 'main', tree: '' },
      },
    });
    expect(planProblems(branch)).to.include.members(['workload: no exact commit', 'workload: no exact tree']);
    const profile = planOf({ dependencies: { ...plan.dependencies, profile: 'air-gapped' } });
    expect(planProblems(profile)).to.include('build profile air-gapped is not one of connected, offline');
    const policy = planOf({ dependencies: { ...plan.dependencies, policy: { ...POLICY, endpoints: [] } } });
    expect(planProblems(policy)).to.include.members([
      'the dependency policy names no endpoint',
      'the dependency policy does not match its revision',
    ]);
    const workloadAsControl = planOf({
      sources: { ...plan.sources, controlPlane: { ...plan.sources.workload, transport: 'git' } },
    });
    expect(planProblems(workloadAsControl).join()).to.match(/no control-plane source/);
    expect(planProblems(planOf({ visibility: [{ repository: 'x/y-private', visibility: 'public' }] }))).to.include(
      'x/y-private is public',
    );
  });

  it('names one eligible build node and the resources of each image; an earlier plan stays readable', () => {
    const plan = planOf();
    const { executionContexts, ...v2 } = plan;
    const { buildNode, ...v1 } = v2;
    for (const [schemaVersion, fields] of Object.entries({ 1: v1, 2: v2 })) {
      const earlier = { ...fields, schemaVersion: Number(schemaVersion) };
      expect(planProblems({ ...earlier, digest: documentDigest(earlier) })).to.deep.equal([]);
    }
    expect(planProblems({ ...plan, schemaVersion: 4 })).to.deep.equal(['schema 4 is unknown']);
    const problems = (overrides, components = plan.components) =>
      planProblems(planOf({ buildNode: buildNodeOf('control', overrides), components }));
    expect(problems({ requested: 'build-1' })).to.include('buildNode: build-1 was asked, not control');
    expect(problems({ candidates: [{ node: 'control', problems: ['no memory'] }] })).to.include(
      'buildNode: control is no eligible candidate of the plan',
    );
    expect(problems({ capability: 'release-execution', cache: 'shared' })).to.include.members([
      'buildNode: capability release-execution is unknown',
      'buildNode: cache shared is not verified-local',
    ]);
    expect(problems({}, [{ ...plan.components[0], resources: { ...RESOURCES, memoryBytes: 0 } }])).to.include(
      'engine: no resources.memoryBytes',
    );
    expect(planProblems(v1)).to.deep.equal(['no buildNode', 'no executionContexts']);
    expect(planProblems(planOf({ buildNode: null }))).to.include('buildNode: no selected node');
  });

  const buildOf = (plan, overrides = {}) => ({
    profile: plan.dependencies.profile,
    policy: plan.dependencies.policy.revision,
    network: 'underpost-release',
    egress: null,
    resolved: { releaseId: plan.releaseId, baseImages: [], lockfiles: [] },
    ...overrides,
  });

  it('seals a manifest that binds the plan, how it was built and every image', () => {
    const plan = planOf();
    const manifest = sealManifest({
      plan,
      images: { engine: imageOf() },
      build: buildOf(plan),
      now: new Date('2026-12-07T13:00:00Z'),
    });
    expect(manifest.planDigest).to.equal(plan.digest);
    expect(manifest.sources).to.deep.equal(plan.sources);
    expect(manifestProblems(manifest, plan)).to.deep.equal([]);
  });

  it('refuses a manifest with a changed source, another build, a missing image field or a changed digest', () => {
    const plan = planOf();
    const manifest = sealManifest({ plan, images: { engine: imageOf() }, build: buildOf(plan) });
    expect(() =>
      sealManifest({ plan, images: { engine: imageOf() }, build: buildOf(plan, { profile: 'offline' }) }),
    ).to.throw(/built in another profile/);
    expect(() => sealManifest({ plan, images: { engine: imageOf() }, build: buildOf(plan, { policy: 'x' }) })).to.throw(
      /another dependency policy/,
    );
    expect(() =>
      sealManifest({ plan, images: { engine: imageOf() }, build: buildOf(plan, { resolved: null }) }),
    ).to.throw(/no resolved dependencies/);
    expect(
      manifestProblems({ ...manifest, sources: { ...manifest.sources, shared: plan.sources.workload } }, plan),
    ).to.include.members(['sources differs from the plan', 'the manifest does not match its digest']);
    expect(manifestProblems({ ...manifest, images: { engine: { ...imageOf(), digest: 'latest' } } }, plan)).to.include(
      'engine: no image digest',
    );
    expect(() =>
      sealManifest({ plan, images: { engine: { ...imageOf(), sbom: null } }, build: buildOf(plan) }),
    ).to.throw(/no sbom sha256/);
    expect(() => sealManifest({ plan, images: {}, build: buildOf(plan) })).to.throw(/engine has no image/);
    const other = planOf({ releaseId: plan.releaseId, actor: 'another' });
    expect(manifestProblems(manifest, other)).to.include('the manifest names another plan');
  });
});
