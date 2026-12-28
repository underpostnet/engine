import { expect } from 'chai';
import fs from 'fs-extra';
import nodePath from 'node:path';
import os from 'node:os';
import { importEdgeInventoryFactory } from '../../../packages/underpost-cli/src/server/release/import-edges.js';

/** A checkout of two products that are not Cyberia, with each kind of edge the policy names. */
const FILES = {
  'packages/underpost-cli/package.json': { name: 'underpost', exports: { './server/x': './src/server/x.js' } },
  'packages/underpost-cli/src/server/x.js': `import '../../../../src/projects/shop/hook.js';\nexport const x = 1;\n`,
  'packages/underpost-runtime/package.json': { name: '@underpostnet/runtime', exports: { './process': './src/process.js' } },
  'packages/underpost-runtime/src/process.js': `import 'underpost/server/x';\nexport const run = 1;\n`,
  'packages/pwa-builder/package.json': { name: '@underpostnet/pwa-builder', exports: {} },
  'src/projects/shop/hook.js': `export default 1;\n`,
  'src/projects/shop/cli.js': [
    `import { run } from '@underpostnet/runtime/process';`,
    `import { x } from 'underpost/server/x';`,
    `import '@underpostnet/runtime/private';`,
    `import '../../api/shop-order/order.js';`,
    `import '../../api/user/user.js';`,
    `import '../forum/board.js';`,
    `const name = 'a';`,
    `await import(\`./\${name}.js\`);`,
    `export default [run, x];`,
  ].join('\n'),
  'src/api/shop-order/order.js': `export default 1;\n`,
  'src/api/user/user.js': `export default 1;\n`,
  'src/projects/forum/board.js': `export default 1;\n`,
  'test/shop/unit/cli.test.js': `import 'underpost/server/x';\n`,
};

describe('the import edge inventory', () => {
  let root;
  let inventory;
  const edgeOf = (fromFile, resolvedFile) =>
    inventory.edges.find((edge) => edge.fromFile === fromFile && edge.resolvedFile === resolvedFile);

  beforeAll(async () => {
    root = fs.realpathSync(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'import-edges-')));
    for (const [file, body] of Object.entries(FILES))
      fs.outputFileSync(nodePath.join(root, file), typeof body === 'string' ? body : JSON.stringify(body));
    const catalogs = [
      { deployId: 'dd-shop', packageName: 'shop', templatePaths: ['/test/shop'] },
      { deployId: 'dd-forum', packageName: 'forum', templatePaths: [] },
    ];
    inventory = await importEdgeInventoryFactory({ root, catalogs });
  });
  afterAll(() => fs.removeSync(root));

  it('finds a private Core import and an unexported subpath, and allows an exported Runtime subpath', () => {
    expect(edgeOf('src/projects/shop/cli.js', 'packages/underpost-cli/src/server/x.js')).to.include({
      direction: 'shop-to-core',
      classification: 'private-core-import',
      forbidden: true,
      specifier: 'underpost/server/x',
    });
    expect(edgeOf('src/projects/shop/cli.js', 'packages/underpost-runtime/src/process.js')).to.include({
      direction: 'shop-to-runtime',
      classification: 'public-package-import',
      forbidden: false,
    });
    const unexported = inventory.edges.find((edge) => edge.specifier === '@underpostnet/runtime/private');
    expect(unexported).to.include({ classification: 'private-subpath', forbidden: true });
  });

  it('refuses Core importing a product, Runtime importing Core and a product importing another product', () => {
    expect(edgeOf('packages/underpost-cli/src/server/x.js', 'src/projects/shop/hook.js')).to.include({
      direction: 'core-to-shop',
      forbidden: true,
    });
    expect(edgeOf('packages/underpost-runtime/src/process.js', 'packages/underpost-cli/src/server/x.js')).to.include({
      direction: 'runtime-to-core',
      forbidden: true,
    });
    expect(edgeOf('src/projects/shop/cli.js', 'src/projects/forum/board.js')).to.include({
      direction: 'shop-to-forum',
      classification: 'product-to-product',
      forbidden: true,
    });
  });

  it('gives the API of a product to the product, an application module to the application, and a test its phase', () => {
    expect(edgeOf('src/projects/shop/cli.js', 'src/api/shop-order/order.js')).to.equal(undefined);
    expect(edgeOf('src/projects/shop/cli.js', 'src/api/user/user.js')).to.include({
      direction: 'shop-to-application',
      classification: 'application-module',
      forbidden: false,
    });
    expect(edgeOf('test/shop/unit/cli.test.js', 'packages/underpost-cli/src/server/x.js')).to.include({
      phase: 'test',
      classification: 'test-import',
      forbidden: false,
    });
  });

  it('lists a computed import with its owner, and counts each direction apart', () => {
    expect(inventory.computed).to.deep.include({
      file: 'src/projects/shop/cli.js',
      owner: 'shop',
      role: 'shop',
      phase: 'runtime',
      declared: '',
    });
    expect(inventory.totals['shop-to-core']).to.include({ edges: 2, forbidden: 1 });
    expect(inventory.transitive.shop).to.include({ underpost: 1, 'underpost-runtime': 1, application: 1 });
  });
});
