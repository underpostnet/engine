'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import nodePath from 'node:path';
import os from 'node:os';
import {
  imageManifestMatchesPlan,
  imageTargetFactory,
  productDependencyPlanFactory,
  productImageManifestFactory,
} from '../../../packages/underpost-cli/src/server/build/package.js';

// A fixture package: each role of the plan reaches one package.
describe('product dependency plan', () => {
  let root;
  const write = (path, content) => fs.outputFileSync(nodePath.join(root, path), content);
  const catalog = {
    entryPoints: ['src/server.js'],
    dynamicImports: ['declared'],
    packageDependencies: { declared: '^1.0.0' },
    systemTools: [{ name: 'mysql', role: 'runtime' }],
    buildTargets: ['runtime-image'],
    nodeVersion: '24.x',
  };

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-plan-')));
    write(
      'package.json',
      JSON.stringify({
        dependencies: {
          eager: '^1.0.0',
          lazy: '^1.0.0',
          api: '^1.0.0',
          dist: '^1.0.0',
          bundled: '^1.0.0',
          served: '^1.0.0',
          unused: '^1.0.0',
        },
      }),
    );
    write('src/server.js', "import eager from 'eager';\nexport const load = () => import('lazy');\nimport('stray');\n");
    write('src/api/items/items.router.js', "import api from 'api';\nexport default api;\n");
    write('src/projects/shop/catalog-shop.js', "export default { schemaVersion: 1, displayName: 'Shop', runtimes: { shopd: 'runtime/shopd.js' } };\n");
    write('src/projects/shop/runtime/shopd.js', "import served from 'served';\nexport default served;\n");
    write('src/client/Shop.index.js', "import bundled from 'bundled';\nexport default bundled;\n");
    write(
      'engine-private/conf/dd-shop/conf.server.json',
      JSON.stringify({ 'shop.test': { '/': { runtime: 'shopd', apis: ['items'] } } }),
    );
    write(
      'engine-private/conf/dd-shop/conf.client.json',
      JSON.stringify({ shop: { dists: [{ folder: './node_modules/dist/build' }] } }),
    );
  });

  afterEach(() => fs.removeSync(root));

  const plan = () =>
    productDependencyPlanFactory({ deployId: 'dd-shop', catalog, root, confRoot: 'engine-private/conf' });

  it('declares exactly what the target loads, each package with its roles and importers', async () => {
    const result = await plan();
    expect(result.entryPoints).to.deep.equal([
      'src/server.js',
      'src/projects/shop/runtime/shopd.js',
      'src/api/items/items.router.js',
    ]);
    expect(Object.fromEntries(result.packages.map(({ name, roles }) => [name, roles.join(',')]))).to.deep.equal({
      api: 'runtime',
      bundled: 'client-build',
      declared: 'declared-dynamic',
      dist: 'client-dist',
      eager: 'runtime',
      lazy: 'lazy',
      served: 'runtime',
      stray: 'lazy',
    });
    expect(result.dependencies).to.deep.equal({
      api: '^1.0.0',
      bundled: '^1.0.0',
      declared: '^1.0.0',
      dist: '^1.0.0',
      eager: '^1.0.0',
      lazy: '^1.0.0',
      served: '^1.0.0',
    });
    expect(result.undeclared).to.deep.equal(['stray']);
    // A package has one or more roles: the role counts overlap, the package counts do not.
    expect(result.counts).to.deep.include({ packages: 8, direct: 7, excluded: 1, undeclared: 1 });
    expect(result.counts.roles).to.deep.equal({
      runtime: 3,
      lazy: 2,
      'client-build': 1,
      'client-dist': 1,
      'declared-dynamic': 1,
    });
    expect(result.excluded).to.deep.equal([{ name: 'unused', reason: 'no entry point of dd-shop reaches it' }]);
    expect(result).to.deep.include({ schemaVersion: 2, complete: false });
    expect(result.unresolved).to.deep.equal({ runtimes: [], computedImports: [] });
    expect(result.sources.confServer).to.deep.include({ path: 'engine-private/conf/dd-shop/conf.server.json' });
    expect(result.sources.confServer.sha256).to.match(/^[0-9a-f]{64}$/);
    expect(result.packages.find(({ name }) => name === 'api').importers).to.deep.equal([
      'src/api/items/items.router.js',
    ]);
    expect(result).to.deep.include({
      systemTools: catalog.systemTools,
      buildTargets: ['runtime-image'],
      nodeVersion: '24.x',
    });
  });

  it('reports a configured runtime no catalog declares, and a computed import the catalog does not name', async () => {
    write(
      'engine-private/conf/dd-shop/conf.server.json',
      JSON.stringify({ 'shop.test': { '/': { runtime: 'mailer' } } }),
    );
    write('src/server.js', 'export const load = (name) => import(name);\n');
    const result = await plan();
    expect(result.unresolved).to.deep.equal({ runtimes: ['mailer'], computedImports: ['src/server.js'] });
    expect(result.complete).to.equal(false);
  });

  it('builds nothing for a target without clients', async () => {
    fs.removeSync(nodePath.join(root, 'engine-private/conf/dd-shop/conf.client.json'));
    const roles = (await plan()).packages.flatMap(({ roles }) => roles);
    expect(roles).to.not.include('client-build').and.not.include('client-dist');
  });

  it('sorts the image manifest as npm sorts the lockfile, and matches the vendored workspace closure only', () => {
    const plan = { deployId: 'dd-shop', runtimeDependencies: { underpost: '^4.5.0', eager: '^1.0.0' } };
    const vendored = {
      underpost: 'file:vendor/underpost-4.5.0.tgz',
      '@underpostnet/runtime': 'file:vendor/underpostnet-runtime-0.1.0.tgz',
    };
    const manifest = productImageManifestFactory({ plan, vendored });
    expect(Object.keys(manifest.dependencies)).to.deep.equal(['@underpostnet/runtime', 'eager', 'underpost']);
    expect(imageManifestMatchesPlan(manifest, plan)).to.equal(true);
    expect(imageManifestMatchesPlan({ dependencies: { ...manifest.dependencies, extra: '^1.0.0' } }, plan)).to.equal(
      false,
    );
    expect(imageManifestMatchesPlan({ dependencies: { ...manifest.dependencies, eager: '^2.0.0' } }, plan)).to.equal(
      false,
    );
    const { eager, ...missing } = manifest.dependencies;
    expect(eager).to.equal('^1.0.0');
    expect(imageManifestMatchesPlan({ dependencies: missing }, plan)).to.equal(false);
  });

  it('names the image of a deploy from its catalog: the product directory, else the runtime target', () => {
    const express = {
      runtime: 'express',
      image: {
        name: '<deploy-id>',
        directory: 'src/runtime/express/image/<deploy-id>',
        dockerfile: 'src/runtime/express/Dockerfile',
      },
    };
    expect(imageTargetFactory('dd-plain', express, root)).to.deep.equal({
      name: 'dd-plain',
      directory: 'src/runtime/express/image/dd-plain',
      dockerfile: 'src/runtime/express/Dockerfile',
    });
    write('src/projects/shop/catalog-shop.js', "export default { schemaVersion: 1, displayName: 'Shop' };\n");
    expect(imageTargetFactory('dd-shop', express, root)).to.deep.include({
      name: 'dd-shop',
      directory: 'src/projects/shop/image',
      dockerfile: 'src/runtime/express/Dockerfile',
    });
    write('src/projects/shop/image/Dockerfile', 'FROM scratch\n');
    expect(imageTargetFactory('dd-shop', express, root).dockerfile).to.equal('src/projects/shop/image/Dockerfile');
  });
});
