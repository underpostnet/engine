import { expect } from 'chai';
import fs from 'fs-extra';
import path from 'node:path';
import os from 'node:os';
import { dependencyInventoryFactory, startupImportGraphFactory } from '../../../packages/underpost-cli/src/server/build/package.js';

/**
 * The Node packages only the client build loads. A CLI command that builds no client must not load
 * them: `--help`, `--version` and every infrastructure command start without them.
 */
const CLIENT_BUILD_PACKAGES = ['esbuild', 'favicons', 'html-minifier-terser', 'marked', 'sitemap'];

/**
 * The packages of the application runtime: the HTTP server, its middleware, its realtime transport and its
 * clients. The CLI loads none of them at startup; a command that needs one loads it when it runs.
 */
const APPLICATION_RUNTIME_PACKAGES = [
  '@grpc/grpc-js',
  'canonicalize',
  'compression',
  'cookie-parser',
  'cors',
  'ethers',
  'express',
  'helmet',
  'iovalkey',
  'jsonwebtoken',
  'nodemailer',
  'peer',
  'prom-client',
  'socket.io',
  'swagger-ui-express',
  'validator',
];

/** The isomorphic client modules the CLI shares with the browser: plain functions, no package. */
const SHARED_CLIENT_MODULES = ['src/client/components/core/CommonJs.js'];

describe('CLI core boundary', () => {
  it('walks the static imports only, from the entry points', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'underpost-startup-graph-'));
    try {
      fs.outputJsonSync(path.join(root, 'package.json'), {});
      fs.outputFileSync(path.join(root, 'bin/index.js'), "import '../src/cli.js';\n");
      fs.outputFileSync(
        path.join(root, 'src/cli.js'),
        "import fs from 'fs-extra';\nexport const build = () => import('./build.js');\n",
      );
      fs.outputFileSync(path.join(root, 'src/build.js'), "import esbuild from 'esbuild';\nimport './cli.js';\n");
      expect(await startupImportGraphFactory({ root, entryPoints: ['bin/index.js'] })).to.deep.equal({
        files: ['bin/index.js', 'src/cli.js'],
        packages: { 'fs-extra': ['src/cli.js'] },
      });
    } finally {
      fs.removeSync(root);
    }
  });

  it('records the evidence of the package ownership of every dependency', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'underpost-dependency-inventory-'));
    try {
      const write = (file, text) => fs.outputFileSync(path.join(root, file), text);
      write('packages/underpost-cli/bin/index.js', "import '../src/cli.js';\nimport '../src/index.js';\n");
      write('packages/underpost-cli/src/index.js', "import './cli/db.js';\nimport './cli/fs.js';\nexport default {};\n");
      write('packages/underpost-cli/src/cli/db.js', "import mongoose from 'mongoose';\nimport Underpost from '../index.js';\n");
      write('packages/underpost-cli/src/cli/fs.js', "export const store = () => import('cloudinary');\n");
      write(
        'packages/underpost-cli/src/cli.js',
        "import fs from 'fs-extra';\nexport const build = () => import('@underpostnet/pwa-builder/build');\n",
      );
      write('packages/pwa-builder/src/build.js', "import esbuild from 'esbuild';\n");
      write('src/runtime/express/server.js', "import mongoose from 'mongoose';\n");
      write('src/client/Default.index.js', "import Sortable from 'sortablejs';\n");
      write(
        'underpost.config.js',
        "export default { dists: ['./node_modules/@fullcalendar', './node_modules/dexie/dist'], skip: ['**/node_modules/**'] };\n",
      );
      const inventory = await dependencyInventoryFactory({
        root,
        catalogs: [{ packageDependencies: { sharp: '^0.35.0' } }],
        packageJson: {
          dependencies: {
            '@underpostnet/pwa-builder': '0.1.0',
            'fs-extra': '^11',
            esbuild: '^0.28',
            mongoose: '^9',
            dexie: '^4',
            '@fullcalendar/rrule': '^7',
          },
          devDependencies: { vitest: '5.1.1' },
        },
      });
      const byName = Object.fromEntries(inventory.packages.map((entry) => [entry.name, entry]));
      expect(Object.keys(byName)).to.have.members([
        '@underpostnet/pwa-builder',
        '@fullcalendar/rrule',
        'dexie',
        'esbuild',
        'fs-extra',
        'mongoose',
        'cloudinary',
        'sharp',
        'sortablejs',
        'vitest',
      ]);
      expect(byName['fs-extra']).to.deep.include({
        declared: 'dependencies',
        groups: ['cli-startup', 'cli-command'],
        domains: [],
        importers: ['packages/underpost-cli/src/cli.js'],
        startupChain: ['packages/underpost-cli/bin/index.js', 'packages/underpost-cli/src/cli.js'],
      });
      // The CLI loads the Builder by its package name; the Builder entry points own esbuild.
      expect(byName['@underpostnet/pwa-builder']).to.deep.include({ groups: ['cli-command'], startupChain: [] });
      expect(byName.esbuild).to.deep.include({ groups: ['client-build'], startupChain: [] });
      expect(byName.mongoose).to.deep.include({
        groups: ['cli-startup', 'cli-command', 'app-runtime'],
        domains: ['db'],
        startupChain: [
          'packages/underpost-cli/bin/index.js',
          'packages/underpost-cli/src/index.js',
          'packages/underpost-cli/src/cli/db.js',
        ],
      });
      expect(byName.cloudinary).to.deep.include({ declared: 'none', groups: ['cli-command'], domains: ['fs'] });
      expect(byName.sortablejs).to.deep.include({ declared: 'none', groups: ['browser'] });
      expect(byName['@fullcalendar/rrule'].dists).to.deep.equal(['underpost.config.js']);
      expect(byName.dexie).to.deep.include({ groups: [], dists: ['underpost.config.js'] });
      expect(byName.sharp).to.deep.include({ declared: 'catalog', groups: [] });
      expect(inventory.groups).to.include({ 'cli-startup': 5, 'cli-command': 5, 'client-build': 1 });
    } finally {
      fs.removeSync(root);
    }
  });

  it('starts the CLI without the client build, its packages or the browser sources', async () => {
    const graph = await startupImportGraphFactory({ entryPoints: ['packages/underpost-cli/bin/index.js'] });
    expect(graph.files.filter((file) => file.startsWith('packages/pwa-builder/'))).to.deep.equal([]);
    expect(
      graph.files.filter((file) => file.startsWith('src/client/') && !SHARED_CLIENT_MODULES.includes(file)),
    ).to.deep.equal([]);
    expect(Object.keys(graph.packages).filter((name) => CLIENT_BUILD_PACKAGES.includes(name))).to.deep.equal([]);
    expect(Object.keys(graph.packages).filter((name) => name.startsWith('workbox-'))).to.deep.equal([]);
    expect(Object.keys(graph.packages).filter((name) => APPLICATION_RUNTIME_PACKAGES.includes(name))).to.deep.equal([]);
    expect(graph.packages).to.have.property('commander');
  });
});
