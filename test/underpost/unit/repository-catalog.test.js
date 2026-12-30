'use strict';

import { expect } from 'chai';
import { execFileSync } from 'node:child_process';
import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import {
  catalogProblems,
  publicCreationPlan,
  reconcileRepositories,
  repositoryReferences,
} from '../../../packages/underpost-cli/src/server/github/repository-catalog.js';

const record = (fields) => ({
  owner: 'acme',
  visibility: 'private',
  product: null,
  workloadId: null,
  channel: null,
  canonicalSource: null,
  mirrorOf: null,
  creationPolicy: 'existing',
  pushPolicy: 'operator',
  packagePublicationPolicy: 'none',
  deployConsumers: ['a deploy'],
  status: 'active',
  ...fields,
});

/** A valid catalog: the engine, one workload in the middle of its renames, a projection and its mirror. */
const catalogFactory = () => ({
  schemaVersion: 2,
  owners: ['acme', 'acme-org'],
  repositories: [
    record({ name: 'engine', visibility: 'public', role: 'canonical-monorepo', pushPolicy: 'canonical' }),
    record({ name: 'engine-private', role: 'workload-config' }),
    record({
      name: 'engine-shop',
      visibility: 'public',
      role: 'workload-source',
      workloadId: 'dd-shop',
      channel: 'public',
      canonicalSource: 'acme/engine',
      pushPolicy: 'ci-build',
    }),
    record({
      name: 'engine-shop-private',
      role: 'private-source-channel',
      workloadId: 'dd-shop',
      channel: 'private',
      canonicalSource: 'acme/engine',
      creationPolicy: 'rename',
      renamedFrom: 'acme/engine-test-shop',
      pushPolicy: 'operator-approved',
      status: 'rename-pending',
    }),
    record({
      name: 'engine-shop-config-private',
      role: 'workload-config',
      workloadId: 'dd-shop',
      creationPolicy: 'rename',
      renamedFrom: 'acme/engine-shop-private',
      status: 'rename-pending',
    }),
    record({
      name: 'underpost',
      visibility: 'public',
      role: 'product-projection',
      channel: 'public',
      canonicalSource: 'acme/engine',
      creationPolicy: 'automation',
      pushPolicy: 'projection',
      packagePublicationPolicy: 'canonical-publisher',
      publishes: ['underpost'],
      status: 'planned',
    }),
    record({
      owner: 'acme-org',
      name: 'underpost',
      visibility: 'public',
      role: 'organization-mirror',
      channel: 'public',
      canonicalSource: 'acme/underpost',
      mirrorOf: 'acme/underpost',
      creationPolicy: 'automation',
      pushPolicy: 'mirror-sync',
      packagePublicationPolicy: 'canonical-publisher',
      publishes: ['@acme-org/underpost'],
      status: 'planned',
    }),
    record({ name: 'underpost-private', role: 'private-source-channel', channel: 'private', creationPolicy: 'manual' }),
  ],
  nonRepositoryReferences: [{ name: 'acme-org/engine-image', kind: 'docker-image' }],
  historical: ['acme/engine-shop-cron-backups'],
  unmanaged: ['acme/side-project'],
});

const listing = (owner, names, overrides = {}) => ({
  owner,
  ownerType: owner === 'acme' ? 'user' : 'organization',
  credential: { login: 'acme', source: 'env' },
  listed: { public: 0, private: names.length, internal: 0 },
  reported: { public: 0, private: names.length },
  pages: 1,
  complete: true,
  observedAt: '2026-12-05T00:00:00.000Z',
  repositories: names.map((name) => ({
    repository: `${owner}/${name}`,
    name,
    visibility: 'private',
    archived: false,
    defaultBranch: 'main',
    ...overrides[name],
  })),
});

describe('desired repository catalog', () => {
  it('accepts a catalog whose names, roles and policies agree', () => {
    expect(catalogProblems(catalogFactory())).to.deep.equal([]);
  });

  it('refuses a name of another role, a private automation, a mirror off its scope and a second publisher', () => {
    const catalog = catalogFactory();
    const [, shared, source, , config, projection, mirror, privateSource] = catalog.repositories;
    shared.extra = true;
    source.workloadId = 'dd-other';
    config.role = 'private-source-channel';
    privateSource.creationPolicy = 'automation';
    mirror.publishes = ['underpost'];
    Object.assign(source, { owner: 'acme-org', packagePublicationPolicy: 'canonical-publisher', publishes: ['shop'] });
    projection.publishes = ['underpost'];
    catalog.unmanaged.push('acme/engine');
    expect(catalogProblems(catalog)).to.include.members([
      'acme/engine-private: has an unknown field extra',
      'acme-org/engine-shop: workloadId is dd-other, its name gives dd-shop',
      'acme/engine-shop-config-private: its name is a workload-config name, not private-source-channel',
      'acme/underpost-private: only a public repository may be created by automation',
      'acme-org/underpost: a mirror publishes the scope @acme-org only',
      'acme-org/engine-shop: only a repository of acme or a mirror publishes packages',
      'underpost: one canonical publisher, not acme/underpost and acme-org/underpost',
      'acme/engine: is both managed and historical or unmanaged',
    ]);
  });

  it('refuses a credential anywhere in the catalog', () => {
    const catalog = catalogFactory();
    catalog.repositories[0].notes = 'clone https://user:secret@github.com/acme/engine';
    expect(catalogProblems(catalog)).to.include('the catalog holds a credential or a credential-bearing URL');
  });
});

describe('repository reconciliation', () => {
  const observed = () => [
    listing('acme', ['engine', 'engine-private', 'engine-shop', 'engine-shop-private', 'engine-test-shop', 'stray'], {
      'engine-shop': { visibility: 'public' },
      engine: { visibility: 'public' },
    }),
    listing('acme-org', []),
  ];

  it('orders the renames: the configuration first, the private source once its name is free', () => {
    const report = reconcileRepositories({ catalog: catalogFactory(), observed: observed() });
    expect(report.renames).to.deep.equal([
      { from: 'acme/engine-test-shop', to: 'acme/engine-shop-private', state: 'blocked' },
      { from: 'acme/engine-shop-private', to: 'acme/engine-shop-config-private', state: 'pending' },
    ]);
    expect(report.collisions).to.deep.equal([
      {
        repository: 'acme/engine-shop-private',
        heldBy: 'acme/engine-shop-config-private',
        waitingFor: 'acme/engine-test-shop',
      },
    ]);
    const afterStepA = observed();
    afterStepA[0].repositories = afterStepA[0].repositories.map((entry) =>
      entry.name === 'engine-shop-private'
        ? { ...entry, name: 'engine-shop-config-private', repository: 'acme/engine-shop-config-private' }
        : entry,
    );
    expect(
      reconcileRepositories({ catalog: catalogFactory(), observed: afterStepA }).renames.map(({ state }) => state),
    ).to.deep.equal(['pending', 'done']);
  });

  it('reports what is missing, unexpected or of another visibility, and lists every private repository by kind', () => {
    const catalog = catalogFactory();
    catalog.repositories[1].visibility = 'public';
    const report = reconcileRepositories({ catalog, observed: observed() });
    expect(report.missing).to.deep.equal(['acme/underpost-private']);
    expect(report.unexpected).to.deep.equal(['acme/stray']);
    expect(report.visibility).to.deep.equal([
      { repository: 'acme/engine-private', desired: 'public', observed: 'private' },
    ]);
    expect(report.privateRepositories.map(({ repository, kind }) => `${repository}:${kind}`)).to.deep.equal([
      'acme/engine-shop-private:rename-destination',
      'acme/engine-shop-config-private:rename-destination',
      'acme/underpost-private:missing',
    ]);
    expect(report.historical).to.deep.equal([
      { repository: 'acme/engine-shop-cron-backups', observed: false, archived: false },
    ]);
    expect(report.problems).to.equal(3);
  });

  it('plans a public repository only when allowlisted and absent, and a mirror only after its source', () => {
    const catalog = catalogFactory();
    expect(publicCreationPlan({ catalog, observed: observed() }).map(({ repository }) => repository)).to.deep.equal([
      'acme/underpost',
    ]);
    const withSource = observed();
    withSource[0].repositories.push({ repository: 'acme/underpost', name: 'underpost', visibility: 'public' });
    expect(publicCreationPlan({ catalog, observed: withSource }).map(({ repository }) => repository)).to.deep.equal([
      'acme-org/underpost',
    ]);
  });

  it('reports an unregistered reference, a guard of an absent repository and a publisher with policy none', () => {
    const references = [
      { file: 'a.js', line: 1, repository: 'acme-org/engine-image', guard: false },
      { file: 'b.js', line: 2, repository: 'acme/ghost', guard: false },
      { file: '.github/workflows/ci.yml', line: 3, repository: 'acme/underpost', guard: true },
      { file: '.github/workflows/publish.yml', line: 4, repository: 'acme/engine-shop', guard: true, publishing: true },
    ];
    const report = reconcileRepositories({ catalog: catalogFactory(), observed: observed(), references });
    expect(report.references).to.deep.equal([{ file: 'b.js', line: 2, repository: 'acme/ghost' }]);
    expect(report.workflowGuards).to.deep.equal([
      { file: '.github/workflows/ci.yml', line: 3, repository: 'acme/underpost', state: 'absent' },
    ]);
    expect(report.publication).to.deep.equal([
      { file: '.github/workflows/publish.yml', line: 4, repository: 'acme/engine-shop' },
    ]);
  });
});

describe('repository references of a checkout', () => {
  let root;
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'underpost-references-')));
    const write = (file, text) => fs.outputFileSync(path.join(root, file), text);
    write(
      '.github/workflows/publish.yml',
      "if: github.repository == 'underpostnet/engine-cyberia'\nrun: npm publish\n",
    );
    write(
      'README.md',
      [
        'See https://github.com/underpostnet/engine/blob/master/README.md and git@github.com:underpost/mirror.git.',
        'Install @underpostnet/runtime, import underpost/server/conf, run underpost/cyberia-server:v4.5.0.',
        'Clone underpostnet/engine-<id>-private or underpostnet/pwa-microservices-template.git.',
      ].join('\n'),
    );
    write('test/fixture.test.js', "const repository = 'underpostnet/fixture';\n");
    write('src/client/public/docs/underpost/adr/0001-x.md', 'underpostnet/retired\n');
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '-A'], { cwd: root });
  });
  afterEach(() => fs.removeSync(root));

  it('finds GitHub slugs and guards, and skips scopes, paths, image tags, placeholders, tests and ADRs', () => {
    expect(repositoryReferences(root)).to.deep.equal([
      {
        file: '.github/workflows/publish.yml',
        line: 1,
        repository: 'underpostnet/engine-cyberia',
        guard: true,
        publishing: true,
      },
      { file: 'README.md', line: 1, repository: 'underpostnet/engine', guard: false },
      { file: 'README.md', line: 1, repository: 'underpost/mirror', guard: false },
      { file: 'README.md', line: 3, repository: 'underpostnet/pwa-microservices-template', guard: false },
    ]);
  });
});
