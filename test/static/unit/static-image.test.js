'use strict';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { catalogDeclarationProblems } from '@underpostnet/runtime/catalog';
import catalog from '../../../src/projects/static/catalog-static.js';
import { routeServer, routeServerName, syncSites } from '../../../src/projects/static/image/sync-sites.js';

const image = (name) => fs.readFileSync(new URL(`../../../src/projects/static/image/${name}`, import.meta.url), 'utf8');

let root;
beforeEach(() => {
  root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'static-image-'));
});
afterEach(() => fs.removeSync(root));

/** Prepares the sites of a build context, and gives the directory of its output. */
const prepared = (routes, files) => {
  const from = nodePath.join(root, 'sites');
  fs.outputJsonSync(nodePath.join(from, 'routes.json'), routes);
  for (const [path, text] of Object.entries(files)) fs.outputFileSync(nodePath.join(from, path), text);
  const out = nodePath.join(root, 'out');
  syncSites({ from, out });
  return out;
};

describe('the static image', () => {
  it('has a valid catalog', () => {
    expect(catalogDeclarationProblems(catalog)).toEqual([]);
  });

  it('writes one server for each route: files, a fallback, a path and a redirect', () => {
    expect(routeServer({ offset: 1, host: 'www.site.test', path: '/', site: 'site-a' })).toBe(
      '# www.site.test/\n:{$ROUTE_PORT_1} {\n\thandle /* {\n\t\timport site /srv/sites/site-a\n\t}\n}\n',
    );
    expect(
      routeServer({ offset: 2, host: 'app.test', path: '/', site: 'site-b', directory: 'dist', fallback: 'app.html' }),
    ).toContain('\t\timport site /srv/sites/site-b/dist\n\t\timport fallback app.html\n');
    expect(routeServer({ offset: 3, host: 'app.test', path: '/docs', site: 'site-b' })).toContain(
      '\t\tredir /docs /docs/ 308\n\t\thandle_path /docs/* {\n\t\t\timport site /srv/sites/site-b\n\t\t}\n',
    );
    expect(routeServer({ offset: 4, host: 'site.test', path: '/', redirect: 'https://www.site.test' })).toContain(
      '\t\tredir https://www.site.test{uri} 301\n',
    );
  });

  it('keeps the served files only: no hidden entry but .well-known, and no file outside the served directory', () => {
    const out = prepared([{ offset: 1, host: 'a.test', path: '/', site: 'site-a', directory: 'dist' }], {
      'site-a/README.md': 'source',
      'site-a/dist/index.html': 'home',
      'site-a/dist/.htaccess': 'hidden',
      'site-a/dist/.well-known/security.txt': 'contact',
    });
    expect(fs.readdirSync(nodePath.join(out, 'sites/site-a'))).toEqual(['dist']);
    expect(fs.readdirSync(nodePath.join(out, 'sites/site-a/dist')).sort()).toEqual(['.well-known', 'index.html']);
  });

  it('refuses a route whose directory or fallback file is missing', () => {
    const route = { offset: 1, host: 'a.test', path: '/', site: 'site-a' };
    const files = { 'site-a/index.html': 'home' };
    expect(() => prepared([{ ...route, directory: 'dist' }], files)).toThrow('a.test/: site-a/dist does not exist');
    expect(() => prepared([{ ...route, fallback: 'app.html' }], files)).toThrow(
      'a.test/: site-a/app.html does not exist',
    );
  });

  it('labels the metrics with the host and path of each route, and serves them on the internal port only', () => {
    expect(routeServerName({ offset: 1, host: 'www.site.test', path: '/' })).toBe(
      'servers :{$ROUTE_PORT_1} {\n\tname www.site.test\n}\n',
    );
    expect(routeServerName({ offset: 2, host: 'app.test', path: '/docs' })).toContain('\tname app.test/docs\n');
    const [, internal] = image('Caddyfile').match(/^:\{\$UNDERPOST_INTERNAL_PORT\} \{\n([\s\S]*?)^\}$/m);
    expect(internal).toContain('\thandle /metrics {\n\t\tmetrics\n');
    expect(image('Caddyfile').replace(internal, '')).not.toMatch(/\/metrics/);
  });

  it('requests no certificate, listens on no privileged port and clones nothing', () => {
    expect(image('Caddyfile')).toMatch(/^\tauto_https off$/m);
    expect(image('Caddyfile')).not.toMatch(/\b(tls|acme_ca|email)\b|:(80|443)\b/);
    expect(image('Dockerfile')).toMatch(/^USER 65534:65534$/m);
    expect(image('Dockerfile')).not.toMatch(/\b(git clone|curl|wget)\b/);
  });
});
