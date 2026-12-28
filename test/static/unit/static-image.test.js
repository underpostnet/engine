'use strict';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import { catalogDeclarationProblems } from '@underpostnet/runtime/catalog';
import { INTERNAL_METRICS_PATH } from '@underpostnet/runtime/status';
import {
  dependencyPolicyOf,
  dependencyPolicyProblems,
  lockfileProblems,
} from '../../../packages/underpost-cli/src/server/release/dependency-policy.js';
import Underpost from '../../../packages/underpost-cli/src/index.js';
import {
  planDeployment,
  transitionDeployment,
} from '../../../packages/underpost-cli/src/server/release/deployment-descriptor.js';
import { buildInputProblems } from '../../../packages/underpost-cli/src/server/release/image-build.js';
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

describe('the pods of a static deployment', () => {
  const digest = `sha256:${'a'.repeat(64)}`;

  afterEach(() => vi.unstubAllEnvs());

  /** A `kubectl` on the PATH that answers one pod with the volumes of a test. */
  const pods = (volumes) => {
    const items = [
      {
        metadata: { name: 'pod-a', uid: 'uid-a' },
        spec: { nodeName: 'worker-a', volumes },
        status: { containerStatuses: [{ name: 'app', image: 'app', imageID: `localhost/static@${digest}` }] },
      },
    ];
    fs.writeJsonSync(nodePath.join(root, 'pods.json'), { items });
    fs.outputFileSync(nodePath.join(root, 'bin/kubectl'), `#!/bin/sh\nexec cat ${root}/pods.json\n`, { mode: 0o755 });
  };

  it('match their deployment with no mounted configuration, and differ from it with one', async () => {
    vi.stubEnv('XDG_STATE_HOME', nodePath.join(root, 'state'));
    vi.stubEnv('PATH', `${nodePath.join(root, 'bin')}:${process.env.PATH}`);
    let descriptor = planDeployment({
      deployId: 'dd-static',
      env: 'production',
      channel: 'private',
      cluster: { namespace: 'default', nodes: ['worker-a'] },
    });
    const image = { reference: `localhost/static@${digest}`, digest, nodes: [] };
    const configuration = { configMap: { name: 'conf-1' }, secret: { name: 'env-1' } };
    for (const [state, sections] of [
      ['resolved', {}],
      ['built', { artifacts: { image } }],
      ['distributed', {}],
      ['configured', { configuration }],
      ['applied', {}],
    ])
      descriptor = transitionDeployment(descriptor, state, sections);
    const verify = () => Underpost.deployment.verify(descriptor.deploymentId, { colour: 'green', dryRun: true });
    pods([]);
    expect(await verify()).toMatchObject({ ok: true, problems: [] });
    pods([{ name: 'configuration', projected: { sources: [{ configMap: { name: 'conf-1' } }] } }]);
    await expect(verify()).rejects.toThrow('pod-a mounts conf-1 and no Secret');
  });
});

describe('the static image', () => {
  it('has a valid catalog that serves its routes from the image', () => {
    expect(catalogDeclarationProblems(catalog)).toEqual([]);
    expect(catalog.capabilities.build.routes).toBe('image');
  });

  it('passes the dependency stage of a release with the policy of its catalog', () => {
    const policy = dependencyPolicyOf(catalog);
    expect(dependencyPolicyProblems(policy)).toEqual([]);
    expect(buildInputProblems({ text: image('Dockerfile'), profile: 'connected', policy })).toEqual([]);
    const json = (name) => fs.readJsonSync(new URL(`../../../${name}`, import.meta.url));
    expect(
      lockfileProblems({ manifest: json('package.json'), lock: json('package-lock.json'), policy }).problems,
    ).toEqual([]);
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

  it('serves a client from the public tree of a workload, and the browser asks again for each file', () => {
    expect(routeServer({ offset: 5, host: 'pwa.test', path: '/', client: 'shop' })).toContain(
      '\t\timport client /home/dd/engine/public/pwa.test/\n',
    );
    expect(image('Caddyfile')).toMatch(
      /^\(client\) \{\n\timport site \{args\[0\]\}\n\theader Cache-Control "public, max-age=0"\n\}$/m,
    );
  });

  it('builds the clients in a stage of their own: the image holds no Node and no Express', () => {
    const stages = image('Dockerfile')
      .split(/^FROM /m)
      .slice(1);
    expect(stages.map((stage) => stage.split('\n')[0])).toEqual([
      'node:24.15.0-alpine AS sites',
      'node:24.15.0-alpine AS clients',
      'caddy:2.11.9-alpine',
    ]);
    expect(stages[1]).toMatch(/npm ci --omit=dev --ignore-scripts/);
    expect(stages[2].match(/^COPY .*--from=clients.*$/gm)).toEqual([
      'COPY --from=clients /build/engine/public/ /home/dd/engine/public/',
    ]);
    expect(stages[2]).not.toMatch(/\b(node|npm|express)\b/);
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
    expect(internal).toContain(`\thandle ${INTERNAL_METRICS_PATH} {\n\t\tmetrics\n`);
    expect(image('Caddyfile').replace(internal, '')).not.toMatch(/\/metrics/);
  });

  it('requests no certificate, listens on no privileged port and clones nothing', () => {
    expect(image('Caddyfile')).toMatch(/^\tauto_https off$/m);
    expect(image('Caddyfile')).not.toMatch(/\b(tls|acme_ca|email)\b|:(80|443)\b/);
    expect(image('Dockerfile')).toMatch(/^USER 65534:65534$/m);
    expect(image('Dockerfile')).not.toMatch(/\b(git clone|curl|wget)\b/);
  });
});
