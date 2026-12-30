'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import nodePath from 'node:path';
import catalog from '../../../src/projects/lampp/catalog-lampp.js';
import {
  importMetafileFactory,
  importReachFactory,
  productDependencyPlanFactory,
} from '../../../packages/underpost-cli/src/server/build/package.js';
import { runtimeRegistryFactory } from '@underpostnet/runtime/launcher';

const ROOT = fs.realpathSync(nodePath.resolve(import.meta.dirname, '../../..'));

/** The LAMP graph holds its own modules only: the platform reaches it as the `@underpostnet/runtime` package. */
const FORBIDDEN = [/^(?!src\/projects\/lampp\/)/];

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

  it('reaches no engine module outside its product directory: no Core, Builder or other product', () => {
    const forbidden = [...reach.files].filter((file) => FORBIDDEN.some((pattern) => pattern.test(file)));
    expect(forbidden).to.deep.equal([]);
  });

  it('loads only its own packages and the runtime package: no Core, Workbox, Express, Mongoose or Builder', () => {
    expect(Object.keys(reach.packages).sort()).to.deep.equal(['@underpostnet/runtime', 'dotenv', 'fs-extra']);
  });

  it('has a complete plan: every package declared, every computed import resolved', async () => {
    const plan = await productDependencyPlanFactory({
      deployId: 'dd-lampp',
      catalog: { ...catalog, packageDependencies: {} },
      root: ROOT,
    });
    expect(plan).to.deep.include({ complete: true, undeclared: [] });
    expect(plan.unresolved).to.deep.equal({ runtimes: [], computedImports: [] });
    expect(plan.counts).to.deep.include({ packages: 3, direct: 3 });
  }, 60000);
});
