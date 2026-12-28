'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import nodePath from 'node:path';
import catalog from '../../../src/projects/lampp/catalog-lampp.js';
import {
  importMetafileFactory,
  importReachFactory,
  productDependencyPlanFactory,
} from '../../../src/server/build/package.js';
import { runtimeRegistryFactory } from '../../../src/server/runtime/runtime-module.js';

const ROOT = fs.realpathSync(nodePath.resolve(import.meta.dirname, '../../..'));

/** What the LAMP product never loads: the Core CLI, the Builder, another product, and the Workbox packages. */
const FORBIDDEN = [
  /^src\/index\.js$/,
  /^src\/cli\//,
  /^bin\//,
  /^packages\/pwa-builder\//,
  /^src\/projects\/(?!lampp\/)/,
];

// The real resolved graph, dynamic imports followed, from the catalog entry point and every runtime it declares.
describe('LAMP product runtime boundary', () => {
  let reach;
  let entries;

  beforeAll(async () => {
    const registry = await runtimeRegistryFactory(ROOT);
    const runtimes = [...registry.values()]
      .filter(({ owner }) => owner === 'dd-lampp')
      .map(({ module }) => nodePath.relative(ROOT, module));
    entries = [...catalog.entryPoints, ...runtimes];
    const { inputs, entries: resolved } = await importMetafileFactory({ root: ROOT, entryPoints: entries });
    reach = importReachFactory(inputs, resolved, { dynamic: true });
  }, 60000);

  it('declares its own entry point and runtimes, all inside the product directory', () => {
    expect(entries).to.deep.equal([
      'src/projects/lampp/runtime/server.js',
      'src/projects/lampp/runtime/lampp.js',
      'src/projects/lampp/runtime/wp.js',
    ]);
  });

  it('reaches no Core CLI, Builder or other product module', () => {
    const forbidden = [...reach.files].filter((file) => FORBIDDEN.some((pattern) => pattern.test(file)));
    expect(forbidden).to.deep.equal([]);
  });

  it('loads only its own packages: no Workbox, Express, Mongoose or Builder package', () => {
    expect(Object.keys(reach.packages).sort()).to.deep.equal([
      'colors',
      'dotenv',
      'fs-extra',
      'json-colorizer',
      'shelljs',
      'winston',
    ]);
  });

  it('has a complete plan: every package declared, every computed import resolved', async () => {
    const plan = await productDependencyPlanFactory({
      deployId: 'dd-lampp',
      catalog: { ...catalog, packageDependencies: {} },
      root: ROOT,
    });
    expect(plan).to.deep.include({ complete: true, undeclared: [] });
    expect(plan.unresolved).to.deep.equal({ runtimes: [], computedImports: [] });
    expect(plan.counts).to.deep.include({ packages: 6, direct: 6 });
  }, 60000);
});
