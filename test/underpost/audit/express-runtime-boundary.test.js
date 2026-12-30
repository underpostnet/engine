import { expect } from 'chai';
import fs from 'fs-extra';
import nodePath from 'node:path';
import { NON_LITERAL_IMPORT, importMetafileFactory, importReachFactory } from '../../../packages/underpost-cli/src/server/build/package.js';
import expressCatalog from '../../../src/runtime/express/catalog-express.js';
import { loadProductCatalogs } from '@underpostnet/runtime/catalog';

const ROOT = fs.realpathSync(nodePath.resolve(import.meta.dirname, '../../..'));
const glob = (pattern) => fs.globSync(pattern, { cwd: ROOT }).sort();

/** The entry point of the Express runtime, its runtime module, and the shim the deploy manifests start. */
const RUNTIME_ENTRIES = ['src/runtime/express/server.js', 'src/runtime/express/express.js', 'src/server.js'];

/** What the runtime loads by name from a deploy configuration. */
const LOADED_BY_NAME = [
  'src/api/*/*.router.js',
  'src/api/*/*.model.js',
  'src/api/*/*.shell.js',
  'src/ws/*/*.ws.server.js',
  'src/grpc/*/grpc-server.js',
  'src/projects/*/*.extension.js',
];

/** Each module of the runtime that computes an import: the platform catalog, and the products that run on it. */
const COMPUTED_IMPORTS = {
  ...expressCatalog.computedImports,
  ...Object.assign(
    {},
    ...(await loadProductCatalogs(ROOT))
      .filter(({ runtime }) => (runtime || 'express') === 'express')
      .map(({ computedImports }) => computedImports),
  ),
};

/** Core, the Builder, the runtime package by path, and the other product runtimes. */
const FORBIDDEN = /^(?:bin\/|src\/index\.js$|src\/cli\/|src\/server\/|packages\/|src\/projects\/static\/)/;

/** An API whose name starts with a product id belongs to that product. */
const PRODUCTS = fs.readdirSync(nodePath.join(ROOT, 'src/projects'));
const platformApi = (file) => !PRODUCTS.some((product) => nodePath.basename(file).startsWith(`${product}-`));

const reachOf = async (entries) => {
  const { inputs } = await importMetafileFactory({ root: ROOT, entryPoints: entries });
  const { files, parents } = importReachFactory(inputs, entries, { dynamic: true });
  const chain = (file) => {
    const steps = [];
    for (let step = file; step; step = parents.get(step)) steps.unshift(step);
    return steps.join(' -> ');
  };
  return { files: [...files].sort(), chain };
};

describe('Express runtime boundary', () => {
  it('reaches no Core, Builder, runtime package path or other product runtime', async () => {
    const { files, chain } = await reachOf([...RUNTIME_ENTRIES, ...LOADED_BY_NAME.flatMap(glob)]);
    expect(files.filter((file) => FORBIDDEN.test(file)).map(chain)).to.deep.equal([]);
  }, 120000);

  it('reaches no product module from the platform APIs', async () => {
    const entries = [
      ...RUNTIME_ENTRIES,
      ...glob('src/api/*/*.router.js').filter(platformApi),
      ...glob('src/ws/*/*.ws.server.js'),
    ];
    const { files, chain } = await reachOf(entries);
    expect(files.filter((file) => file.startsWith('src/projects/')).map(chain)).to.deep.equal([]);
  }, 120000);

  it('declares each computed import of the runtime and what it loads', async () => {
    const { files } = await reachOf([...RUNTIME_ENTRIES, ...LOADED_BY_NAME.flatMap(glob)]);
    const computed = new RegExp(NON_LITERAL_IMPORT.source);
    expect(
      files.filter((file) => computed.test(fs.readFileSync(nodePath.join(ROOT, file), 'utf8'))),
    ).to.deep.equal(Object.keys(COMPUTED_IMPORTS).sort());
  }, 120000);
});
