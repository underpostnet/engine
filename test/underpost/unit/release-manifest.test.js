'use strict';

import { expect } from 'chai';
import {
  RELEASE_MANIFEST_FIELDS,
  compatibilityChecks,
  releaseManifestFactory,
  releaseManifestProblems,
  satisfiesRange,
} from '../../../packages/underpost-cli/src/server/release/release-manifest.js';

const DIGEST = `sha256:${'f'.repeat(64)}`;

const planFactory = (identity = 'exact-commit') => ({
  planId: 'plan-0000000000000001',
  channel: 'private',
  environment: 'validation',
  registry: { packages: 'https://npm.example.test/', visibility: 'private', images: 'registry.example.test' },
  source: {
    canonical: { repository: 'underpostnet/engine', revision: 'a'.repeat(40) },
    identity,
    tree: 'b'.repeat(64),
  },
  packages: [{ name: 'underpost' }, { name: '@underpostnet/runtime' }, { name: '@underpostnet/pwa-builder' }],
  deploys: [{ deployId: 'dd-test' }],
});

const packagesFactory = (runtimeVersion = '0.1.0') => ({
  underpost: {
    version: '4.5.0',
    integrity: 'sha512-AAAA',
    dependencies: { '@underpostnet/runtime': '^0.1.0' },
    peerDependencies: { '@underpostnet/pwa-builder': '^0.1.0' },
  },
  '@underpostnet/runtime': { version: runtimeVersion, integrity: 'sha512-BBBB', dependencies: {} },
  '@underpostnet/pwa-builder': { version: '0.1.0', integrity: 'sha512-CCCC', dependencies: {} },
});

const TEMPLATE = Object.freeze({
  version: '1.0.0',
  projectSchema: 1,
  digest: DIGEST,
  runtime: '^0.1.0',
  builder: '^0.1.0',
  lockfile: { registry: 'https://npm.example.test/', sha256: 'd'.repeat(64) },
});

const manifestOf = (overrides = {}) =>
  releaseManifestFactory({
    plan: planFactory(),
    runId: 'run-1',
    packages: packagesFactory(),
    template: TEMPLATE,
    images: { 'dd-test': { name: 'dd-test', digest: DIGEST } },
    configuration: { 'dd-test': { sha256: 'c'.repeat(64) } },
    toolchain: { node: 'v24.15.0', npm: '11.0.0' },
    ...overrides,
  });

describe('release manifest', () => {
  it('satisfies exact, caret, tilde and lower-bound ranges, and fails closed on any other range', () => {
    expect(satisfiesRange('0.1.3', '^0.1.0')).to.equal(true);
    expect(satisfiesRange('0.2.0', '^0.1.0')).to.equal(false);
    expect(satisfiesRange('4.9.0', '^4.5.0')).to.equal(true);
    expect(satisfiesRange('5.0.0', '^4.5.0')).to.equal(false);
    expect(satisfiesRange('0.0.4', '^0.0.3')).to.equal(false);
    expect(satisfiesRange('1.2.9', '~1.2.0')).to.equal(true);
    expect(satisfiesRange('1.3.0', '~1.2.0')).to.equal(false);
    expect(satisfiesRange('9.0.0', '>=1.0.0')).to.equal(true);
    expect(satisfiesRange('1.0.0', '1.0.0')).to.equal(true);
    expect(satisfiesRange('1.0.1', '=1.0.0')).to.equal(false);
    for (const range of ['*', 'latest', '1.x', '^1.0.0 || ^2.0.0', 'file:../x', ''])
      expect(satisfiesRange('1.0.0', range), range).to.equal(false);
  });

  it('checks each dependency of a set member on another member, and the template ranges', () => {
    const checks = compatibilityChecks({
      packages: packagesFactory('0.2.0'),
      template: { runtime: '^0.1.0', builder: '^0.1.0' },
    });
    expect(checks.filter(({ ok }) => !ok).map(({ from, to }) => `${from}>${to}`)).to.deep.equal([
      'template>@underpostnet/runtime',
      'underpost>@underpostnet/runtime',
    ]);
  });

  it('is complete only with every package, the template, its lockfile and every image of an exact commit', () => {
    const manifest = manifestOf();
    expect(Object.keys(manifest)).to.have.members([...RELEASE_MANIFEST_FIELDS]);
    expect(manifest).to.deep.include({ complete: true, missing: [] });
    expect(manifest.registry).to.deep.equal(planFactory().registry);
    expect(releaseManifestProblems(manifest)).to.deep.equal([]);
    const partial = manifestOf({ images: {}, template: null });
    expect(partial).to.deep.include({ complete: false, missing: ['template', 'image dd-test'] });
    expect(releaseManifestProblems(partial)).to.deep.equal([]);
    const unlocked = manifestOf({ template: { ...TEMPLATE, lockfile: null } });
    expect(unlocked).to.deep.include({ complete: false, missing: ['template lockfile'] });
    expect(releaseManifestProblems(unlocked)).to.deep.equal([]);
    const dirty = releaseManifestFactory({ ...manifestArgs(), plan: planFactory('local-dirty') });
    expect(dirty.complete).to.equal(false);
    expect(dirty.missing[0]).to.equal('an exact source commit');
  });

  it('refuses a manifest with a missing field, a bad digest, a broken range or a false complete flag', () => {
    expect(releaseManifestProblems({})).to.include('no packages');
    const manifest = manifestOf();
    expect(releaseManifestProblems({ ...manifest, schemaVersion: 9 })).to.deep.equal(['schema 9 is unknown']);
    expect(releaseManifestProblems({ ...manifest, images: { 'dd-test': { digest: 'latest' } } })).to.deep.equal([
      'dd-test: no image digest',
    ]);
    expect(releaseManifestProblems({ ...manifest, packages: packagesFactory('1.0.0') })).to.include(
      'underpost needs @underpostnet/runtime ^0.1.0, set has 1.0.0',
    );
    expect(
      releaseManifestProblems({ ...manifest, template: { ...TEMPLATE, lockfile: { sha256: 'latest' } } }),
    ).to.deep.equal(['template: the lockfile has no sha256 digest']);
    expect(releaseManifestProblems({ ...manifest, missing: ['template'] })).to.deep.equal([
      'complete, with something missing',
    ]);
  });
});

/** The arguments of {@link manifestOf}, for a changed plan. */
function manifestArgs() {
  return {
    runId: 'run-1',
    packages: packagesFactory(),
    template: TEMPLATE,
    images: { 'dd-test': { name: 'dd-test', digest: DIGEST } },
    configuration: {},
    toolchain: { node: 'v24.15.0', npm: '11.0.0' },
  };
}
