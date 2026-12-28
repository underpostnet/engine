// The routes of an instance with a `redirect`: its workload answers its service paths and each WebSocket upgrade, and
// the edge redirects every other request, with the Gateway API and with Contour.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadAll } from 'js-yaml';
import Underpost from '../../../packages/underpost-cli/src/index.js';
import {
  instanceHttpRouteRulesFactory,
  instanceProxyRoutesFactory,
} from '../../../packages/underpost-cli/src/server/runtime/conf.js';

const DEPLOY_ID = 'dd-fixture';
const ENV = 'production';
const OPTIONS = { env: ENV, namespacePlatform: 'platform', namespaceWorkloads: 'workloads' };
const UPGRADE = { name: 'Upgrade', value: 'websocket' };

const game = {
  id: 'game',
  host: 'game.fixture.test',
  path: '/',
  fromPort: 8081,
  redirect: 'https://www.fixture.test',
  servicePaths: ['/api'],
  customStatusPages: [{ status: '404', hostPath: './public/404/index.html' }],
};
const forest = { ...game, id: 'game-forest', path: '/FOREST' };
const web = { id: 'web', host: 'web.fixture.test', path: '/', fromPort: 8081 };

const routing = { deployId: DEPLOY_ID, env: ENV, trafficById: {} };
const httpRouteRules = (instances) =>
  loadAll(
    Underpost.ingress.httpRouteYamlFactory({
      host: game.host,
      options: OPTIONS,
      rules: instanceHttpRouteRulesFactory({ ...routing, instances, options: OPTIONS }),
    }),
  ).filter(Boolean)[0].spec.rules;
const proxyRoutes = (instances) =>
  loadAll(`routes:\n${instanceProxyRoutesFactory({ ...routing, instances })}`)[0].routes;

beforeEach(() => {
  vi.spyOn(Underpost.ingress, 'gatewayApiConfigFactory').mockReturnValue({ http3: false, altSvc: '' });
});
afterEach(() => vi.restoreAllMocks());

describe('the routes of an instance with a redirect', () => {
  it('sends the service paths and the upgrades of each path to its workload, and redirects the rest', () => {
    const rules = httpRouteRules([game, forest]);
    expect(rules).toHaveLength(4);
    for (const [offset, { id, path }] of [forest, game].entries()) {
      const [workload, redirect] = rules.slice(offset * 2);
      const prefix = path === '/' ? '' : path;
      expect(workload.matches).toEqual([
        { path: { type: 'PathPrefix', value: `${prefix}/api` } },
        { path: { type: 'PathPrefix', value: path }, headers: [{ type: 'Exact', ...UPGRADE }] },
      ]);
      expect(workload.filters).toBeUndefined();
      expect(workload.backendRefs).toEqual([
        {
          name: Underpost.deploy.trafficServiceNameFactory({ deployId: `${DEPLOY_ID}-${id}`, env: ENV }),
          port: 8081,
          weight: 100,
        },
      ]);
      expect(redirect).toEqual({
        matches: [{ path: { type: 'PathPrefix', value: path } }],
        filters: [
          {
            type: 'RequestRedirect',
            requestRedirect: {
              scheme: 'https',
              hostname: 'www.fixture.test',
              path: { type: 'ReplaceFullPath', replaceFullPath: '/' },
              statusCode: 301,
            },
          },
        ],
      });
    }
  });

  it('routes the same requests with Contour', () => {
    const [api, upgrade, redirect, ...others] = proxyRoutes([game]);
    expect(others).toEqual([]);
    expect(api.conditions).toEqual([{ prefix: '/api' }]);
    expect(upgrade.conditions).toEqual([{ prefix: '/' }, { header: { name: UPGRADE.name, exact: UPGRADE.value } }]);
    for (const route of [api, upgrade]) {
      expect(route.enableWebsockets).toBe(true);
      expect(route.services).toHaveLength(1);
    }
    expect(redirect).toEqual({
      conditions: [{ prefix: '/' }],
      requestRedirectPolicy: { scheme: 'https', hostname: 'www.fixture.test', path: '/', statusCode: 301 },
    });
  });

  it('keeps the port and the path of the redirect URL', () => {
    const redirect = 'http://landing.test:8080/welcome';
    const [, rule] = httpRouteRules([{ ...game, redirect }]);
    expect(rule.filters[0].requestRedirect).toMatchObject({
      scheme: 'http',
      hostname: 'landing.test',
      port: 8080,
      path: { replaceFullPath: '/welcome' },
    });
    expect(proxyRoutes([{ ...game, redirect }]).at(-1).requestRedirectPolicy).toMatchObject({
      hostname: 'landing.test',
      port: 8080,
      path: '/welcome',
    });
  });

  it('gives an instance without a redirect one rule for every request', () => {
    expect(httpRouteRules([web])).toHaveLength(1);
    expect(proxyRoutes([web])).toHaveLength(1);
  });
});
