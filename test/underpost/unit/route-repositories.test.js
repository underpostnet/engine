'use strict';

import { describe, expect, it } from 'vitest';
import {
  ROUTES_FILE,
  resolveRouteRepositories,
  routeContext,
  routeRepositoriesOf,
} from '../../../packages/underpost-cli/src/server/release/route-repositories.js';

const COMMIT = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);

const server = {
  'www.site.test': { '/': { repository: { repo: 'acme/netlify_site' } } },
  'site.test': { '/': { redirect: 'https://www.site.test/' } },
  'app.test': {
    '/': { repository: { repo: 'acme/app', ref: COMMIT, path: 'dist/web', fallback: 'index.html' } },
    '/docs': { repository: { repo: 'acme/app', ref: COMMIT, path: 'docs' } },
  },
};

const refused = (repository) => () => routeRepositoriesOf({ 'www.site.test': { '/': { repository } } });

describe('the repositories a server configuration serves', () => {
  it('gives each repository once, and each route in the port order of the platform', () => {
    expect(routeRepositoriesOf(server)).toEqual({
      repositories: [
        { name: 'site-netlify-site', repository: 'acme/netlify_site' },
        { name: 'site-app', repository: 'acme/app', ref: COMMIT },
      ],
      routes: [
        { offset: 1, host: 'www.site.test', path: '/', site: 'site-netlify-site' },
        { offset: 2, host: 'site.test', path: '/', redirect: 'https://www.site.test' },
        { offset: 3, host: 'app.test', path: '/', site: 'site-app', directory: 'dist/web', fallback: 'index.html' },
        { offset: 4, host: 'app.test', path: '/docs', site: 'site-app', directory: 'docs' },
      ],
    });
  });

  it('refuses a route with no content or two, and names every problem at once', () => {
    expect(() =>
      routeRepositoriesOf({
        'a.test': { '/': {} },
        'b.test': { '/': { redirect: 'https://a.test', repository: { repo: 'acme/app' } } },
        'c.test': { '/': { redirect: 'https://a.test {\n}' } },
      }),
    ).toThrow(
      'a.test/: names one repository or one redirect; b.test/: names one repository or one redirect; ' +
        'c.test/: redirect is not an http(s) URL',
    );
  });

  it('refuses a value that leaves the repository or adds a server directive', () => {
    expect(refused('acme/app')).toThrow('repository is not { repo, ref?, path?, fallback? }');
    expect(refused({ repo: 'https://user:token@example.test/app' })).toThrow('repository.repo is not owner/name');
    expect(refused({ repo: 'acme/app', ref: '--upload-pack=x' })).toThrow('repository.ref is not a branch');
    expect(refused({ repo: 'acme/app', path: '../other' })).toThrow('repository.path is not a relative directory');
    expect(refused({ repo: 'acme/app', fallback: 'a.html }' })).toThrow('repository.fallback is not a relative file');
    expect(refused({ repo: 'acme/app', token: 'x' })).toThrow('repository.token is not one of');
  });

  it('refuses two repositories, or two refs of one, that give the same source', () => {
    const pair = (a, b) => () =>
      routeRepositoriesOf({ 'a.test': { '/': { repository: a } }, 'b.test': { '/': { repository: b } } });
    expect(pair({ repo: 'acme/my_app' }, { repo: 'acme/my-app' })).toThrow('give one source site-my-app');
    expect(pair({ repo: 'acme/app' }, { repo: 'acme/app', ref: 'next' })).toThrow('give one source site-app');
  });

  it('resolves the default branch, and keeps a pinned commit without a remote read', async () => {
    const heads = [];
    const { sites } = await resolveRouteRepositories(server, {
      describe: async () => ({ defaultBranch: 'trunk' }),
      head: (repository, ref) => {
        heads.push(`${repository} ${ref}`);
        return HEAD;
      },
    });
    expect(heads).toEqual(['acme/netlify_site trunk']);
    expect(sites).toEqual([
      { name: 'site-netlify-site', repository: 'acme/netlify_site', ref: 'trunk', commit: HEAD },
      { name: 'site-app', repository: 'acme/app', ref: COMMIT, commit: COMMIT },
    ]);
    await expect(
      resolveRouteRepositories(server, { describe: async () => ({ defaultBranch: 'main' }), head: () => '' }),
    ).rejects.toThrow('acme/netlify_site has no main branch');
  });

  it('stages each repository at its commit beside the route list', () => {
    const { routes } = routeRepositoriesOf(server);
    const sites = [{ name: 'site-app', repository: 'acme/app', commit: COMMIT }];
    const { sources, files } = routeContext({ sites, routes, reach: ({ name }) => ({ checkout: `/sources/${name}` }) });
    expect(sources).toEqual([
      { at: 'sites/site-app', repository: 'acme/app', commit: COMMIT, checkout: '/sources/site-app' },
    ]);
    expect(JSON.parse(files[ROUTES_FILE])).toEqual(routes);
  });
});
