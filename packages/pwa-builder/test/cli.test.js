'use strict';

import { expect } from 'chai';
import fs from 'fs-extra';
import nodePath from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/pwa-builder.js', import.meta.url));
const PACKAGE = fs.readJsonSync(new URL('../package.json', import.meta.url));

/** An application with the contract modules, one client and one view: its route contract is a stub of the runtime. */
const APPLICATION = {
  'package.json': JSON.stringify({ name: 'fixture-app', version: '1.2.3', type: 'module' }),
  'src/client/components/core/BuildManifest.js': `
export const BUILD_MANIFEST_ELEMENT_ID = 'build-manifest';
export const BUILD_MANIFEST_FILE = 'build.manifest';
export const BUILD_MANIFEST_REL = 'https://example.com/rel/build-manifest';
export const BUILD_MANIFEST_SCHEMA = 1;
export const assertBuildManifest = (value) => Object.freeze(value);
`,
  'src/client/components/core/CommonJs.js': `
export const documentationHref = (path) => path;
export const getCapVariableName = (id) => id.charAt(0).toUpperCase() + id.slice(1);
`,
  'node_modules/@underpostnet/runtime/package.json': JSON.stringify({
    name: '@underpostnet/runtime',
    version: '0.0.0',
    type: 'module',
    exports: { './routes': './routes.js' },
  }),
  'node_modules/@underpostnet/runtime/routes.js': `
import fs from 'node:fs';
import nodePath from 'node:path';
export const API_BASE_PATH = 'api/v1';
export const apiPathOf = (path = '/') => \`\${path === '/' ? '' : path}/\${API_BASE_PATH}\`;
export const instanceOriginsFactory = () => ({});
export const publicClientIdFactory = (client, conf = {}) => conf.publicRef || client;
export const statusPageBuildSegment = (status) => \`status-pages/\${status}/index.html\`;
export const statusPageRoutesFactory = () => [];
export const viewShipsBundle = (view, root) => fs.existsSync(nodePath.join(root, 'src/client', \`\${view.client}.index.js\`));
`,
  'src/client/ssr/RootDocument.js': `
SSRComponent = ({ title, ssrHeadComponents, ssrBodyComponents, buildManifestHead }) =>
  html\`<!DOCTYPE html><html><head><title>\${title}</title>\${buildManifestHead}\${ssrHeadComponents}</head><body>\${ssrBodyComponents}</body></html>\`;
`,
  'src/client/ssr/body/Home.js': 'SSRComponent = () => html`<main>home</main>`;\n',
  'engine-private/conf/dd-app/conf.client.json': JSON.stringify({
    app: { metadata: { title: 'Fixture' }, views: [{ path: '/', title: 'Home', client: 'App' }] },
  }),
  'engine-private/conf/dd-app/conf.server.json': JSON.stringify({ 'app.example': { '/': { client: 'app' } } }),
  'engine-private/conf/dd-app/conf.ssr.json': '{}',
};

const builder = (args, cwd) =>
  spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });

describe('pwa-builder command line', () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'pwa-builder-cli-'));
    for (const [file, text] of Object.entries(APPLICATION)) fs.outputFileSync(nodePath.join(root, file), text);
  });
  afterEach(() => fs.removeSync(root));

  it('prints its version and help', () => {
    expect(builder(['--version'], root).stdout.trim()).to.equal(PACKAGE.version);
    const help = builder(['--help'], root);
    expect(help.status).to.equal(0);
    expect(help.stdout).to.match(/build .*\n.*static .*\n.*bundle /);
    expect(builder(['build', '--help'], root).stdout).to.include('--conf <value>');
    expect(builder(['deploy'], root).status).to.equal(2);
  });

  it('builds an application with no Underpost module, from its own configuration', () => {
    const { status, stderr } = builder(['build', 'dd-app'], root);
    expect(status, stderr).to.equal(0);
    const site = nodePath.join(root, 'public/app.example');
    const html = fs.readFileSync(nodePath.join(site, 'index.html'), 'utf8');
    const manifest = fs.readJsonSync(nodePath.join(site, 'build.manifest'));
    expect(html).to.include('<title>Fixture</title>');
    expect(manifest).to.include({ application: 'app', version: '1.2.3' });
    expect(manifest).to.not.have.property('documentation');
    expect(fs.readFileSync(nodePath.join(site, 'robots.txt'), 'utf8')).to.include('Disallow: /api/v1/');
  });

  it('names the capability an option needs and a standalone Builder lacks', () => {
    const zip = builder(['build', 'dd-app', '--build-zip'], root);
    expect(zip.status).to.equal(1);
    expect(zip.stderr).to.match(/build needs "archive" \(--build-zip/);
    const docs = builder(['build', 'dd-app', '--docs', 'build'], root);
    expect(docs.stderr).to.match(/build needs "documentation".*"publication".*"tasks"/);
    const push = builder(['bundle', 'push', 'dd-app'], root);
    expect(push.status).to.equal(1);
    expect(push.stderr).to.match(/bundle-push needs "archive".*"transport"/);
    expect(builder(['bundle', 'pull', 'dd-app'], root).stderr).to.match(/bundle-pull needs "archive".*"transport"/);
  });

  it('writes the local bundle of the built clients: deterministic, verified, and refused before a build', async () => {
    const unbuilt = builder(['bundle', 'dd-app'], root);
    expect(unbuilt.status).to.equal(1);
    expect(unbuilt.stderr).to.include('public/app.example is not built: run pwa-builder build dd-app');
    expect(builder(['build', 'dd-app'], root).status).to.equal(0);
    const first = builder(['bundle', 'dd-app'], root);
    expect(first.status, first.stderr).to.equal(0);
    const directory = nodePath.join(root, 'build/bundles/dd-app');
    const archive = fs.readFileSync(nodePath.join(directory, 'bundle.tar.gz'));
    const manifest = fs.readJsonSync(nodePath.join(directory, 'manifest.json'));
    expect(manifest).to.include({ schema: 1, deployId: 'dd-app' });
    expect(manifest.routes).to.deep.equal([{ host: 'app.example', path: '/', tree: 'public/app.example' }]);
    expect(manifest.files.map(({ path }) => path)).to.include('public/app.example/index.html');
    expect(first.stdout).to.include(manifest.archive.sha256);
    expect(builder(['bundle', 'dd-app'], root).status).to.equal(0);
    expect(fs.readFileSync(nodePath.join(directory, 'bundle.tar.gz')).equals(archive)).to.equal(true);
    const { verifyLocalBundle } = await import('@underpostnet/pwa-builder/local-bundle');
    expect(verifyLocalBundle(directory).problems).to.deep.equal([]);
    fs.writeFileSync(nodePath.join(directory, 'bundle.tar.gz'), Buffer.concat([archive, Buffer.from([0])]));
    expect(verifyLocalBundle(directory).problems[0]).to.include('digest mismatch');
  });

  it('serves a preview of a directory, and nothing outside it', async () => {
    const { loadApplicationContract } = await import('@underpostnet/pwa-builder/host');
    const { serveStaticPreview } = await import('@underpostnet/pwa-builder/static');
    await loadApplicationContract(root);
    fs.outputFileSync(nodePath.join(root, 'site/index.html'), '<p>preview</p>');
    fs.outputFileSync(nodePath.join(root, 'site/build.manifest'), '{}');
    const server = await serveStaticPreview({ root: nodePath.join(root, 'site'), port: 0 });
    const origin = `http://127.0.0.1:${server.address().port}`;
    try {
      const page = await fetch(`${origin}/`);
      expect(await page.text()).to.equal('<p>preview</p>');
      expect(page.headers.get('cache-control')).to.equal('no-cache');
      expect((await fetch(`${origin}/build.manifest`)).headers.get('content-type')).to.include('application/json');
      expect((await fetch(`${origin}/..%2Fpackage.json`)).status).to.equal(403);
      expect((await fetch(`${origin}/missing.js`)).status).to.equal(404);
    } finally {
      server.close();
    }
  });

  it('generates a static page with the build manifest of its site', () => {
    const { status, stderr } = builder(
      ['static', '--page', './src/client/ssr/body/Home.js', '--output-path', './out/index.html', '--title', 'Page'],
      root,
    );
    expect(status, stderr).to.equal(0);
    expect(fs.readFileSync(nodePath.join(root, 'out/index.html'), 'utf8')).to.include('<main>home</main>');
    expect(fs.readJsonSync(nodePath.join(root, 'out/build.manifest'))).to.include({ application: 'Home' });
  });
});
