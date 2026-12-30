import { expect } from 'chai';
import esbuild from 'esbuild';
import fs from 'fs-extra';
import nodePath from 'node:path';
import { loadProductCatalogs } from '@underpostnet/runtime/catalog';
import { importEdgeInventoryFactory } from '../../../packages/underpost-cli/src/server/release/import-edges.js';

const ROOT = nodePath.resolve(import.meta.dirname, '../../..');

/** The source of a module without its comments: a type in a comment is no import. */
const codeOf = (file) =>
  esbuild.transformSync(fs.readFileSync(nodePath.join(ROOT, file), 'utf8'), {
    loader: 'js',
    format: 'esm',
    legalComments: 'none',
    minifyWhitespace: true,
    target: 'esnext',
  }).code;

const filesOf = (pattern) => fs.globSync(pattern, { cwd: ROOT }).sort();

/** The Core modules that name products by design: the test projects of this checkout and its documentation views. */
const PRODUCT_TABLES = [
  'packages/underpost-cli/src/server/build/docs.js',
  'packages/underpost-cli/src/server/build/testing.js',
];

const CORE_SOURCES = 'packages/{underpost-cli,underpost-runtime,pwa-builder}/{bin,src}/**/*.js';

describe('the boundary between Cyberia and Core', () => {
  let catalogs;
  let inventory;
  beforeAll(async () => {
    catalogs = await loadProductCatalogs(ROOT);
    inventory = await importEdgeInventoryFactory({ root: ROOT, catalogs });
  }, 120000);

  it('finds no forbidden edge: no product imports a private Core module or another product, and no workspace imports a product, the application or the engine', () => {
    const forbidden = inventory.edges
      .filter((edge) => edge.forbidden)
      .map(({ fromFile, resolvedFile }) => `${fromFile} -> ${resolvedFile}`);
    expect(forbidden).to.deep.equal([]);
  });

  it('Core, Runtime and Builder name no product in their code', () => {
    const offenders = filesOf(CORE_SOURCES)
      .filter((file) => !PRODUCT_TABLES.includes(file))
      .filter((file) => /cyberia/i.test(codeOf(file)));
    expect(offenders).to.deep.equal([]);
  });

  it.skipIf(!fs.existsSync(nodePath.join(ROOT, 'src/projects/cyberia')))(
    'the Cyberia package exposes the cyberia command only',
    async () => {
      const catalog = catalogs.find(({ deployId }) => deployId === 'dd-cyberia');
      expect(catalog.packageBin).to.deep.equal({ cyberia: 'bin/index.js' });
    },
  );
});
