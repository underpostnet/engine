import { expect } from 'chai';
import fs from 'fs-extra';
import nodePath from 'node:path';
import os from 'node:os';
import {
  TRAFFIC_PROBE_DEFAULTS,
  TRAFFIC_READS,
  clusterReadErrorFactory,
  deploymentReadinessFactory,
  hostRouteStatesFactory,
  probeTrafficRows,
  readFailuresFactory,
  readTrafficInventory,
  readyServicesFactory,
  renderTrafficTables,
  runBounded,
  trafficCellsFactory,
} from '../../../packages/underpost-cli/src/server/ops/traffic-report.js';

const NAMESPACE = 'apps';
const stableServiceOf = ({ deployId, env }) => `${deployId}-${env}-service`;

/** A Deployment item with its READY counts. */
const deployment = (name, ready, desired) => ({
  metadata: { name, namespace: NAMESPACE },
  spec: { replicas: desired },
  status: { readyReplicas: ready },
});

/** The stable traffic Service of a deployment, selecting one colour. */
const trafficService = (deployId, env, colour) => ({
  metadata: { name: `${deployId}-${env}-service`, namespace: NAMESPACE },
  spec: { selector: { app: `${deployId}-${env}-${colour}` } },
});

/** An EndpointSlice of a Service, with one endpoint in the given readiness. */
const endpointSlice = (service, ready) => ({
  metadata: { labels: { 'kubernetes.io/service-name': service } },
  endpoints: [{ conditions: { ready } }],
});

/** An HTTPRoute of hosts on one Gateway, with the parent conditions the controller wrote. */
const httpRoute = (name, hostnames, conditions = { Accepted: 'True', ResolvedRefs: 'True' }) => ({
  kind: 'HTTPRoute',
  metadata: { name, namespace: NAMESPACE },
  spec: { hostnames, parentRefs: [{ name: 'gw' }] },
  status: {
    parents: [{ conditions: Object.entries(conditions).map(([type, status]) => ({ type, status })) }],
  },
});

const gateway = (programmed = 'True') => ({
  metadata: { name: 'gw', namespace: NAMESPACE },
  spec: { listeners: [{ name: 'https', protocol: 'HTTPS', port: 443 }] },
  status: { conditions: [{ type: 'Programmed', status: programmed }] },
});

/** A list reader that answers each read key from a table, and counts the calls. */
const listReader = (lists = {}, errors = {}) => {
  const calls = [];
  const listItems = async ({ key }) => {
    calls.push(key);
    return errors[key]
      ? { items: [], error: errors[key], message: `${key} ${errors[key]}` }
      : { items: lists[key] ?? [], error: '', message: '' };
  };
  return { calls, listItems };
};

describe('traffic report', () => {
  let cwd;
  let scratch;

  /** Writes the conf.server.json of a deploy id into the scratch workspace. */
  const confServer = (deployId, hosts) =>
    fs.outputJsonSync(
      nodePath.join(scratch, `engine-private/conf/${deployId}/conf.server.json`),
      Object.fromEntries(hosts.map((host) => [host, { '/': {} }])),
    );

  beforeEach(() => {
    cwd = process.cwd();
    scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-traffic-'));
    process.chdir(scratch);
  });

  afterEach(() => {
    process.chdir(cwd);
    fs.removeSync(scratch);
  });

  describe('cluster facts', () => {
    it('classifies why a kubectl read failed', () => {
      expect(clusterReadErrorFactory({ code: 0 })).to.equal('');
      const cases = {
        'error: the server doesn\'t have a resource type "httpproxy"': 'not-installed',
        'Error from server (Forbidden): httproutes is forbidden: User "x" cannot list': 'forbidden',
        'error: You must be logged in to the server (Unauthorized)': 'unauthorized',
        'Error in configuration: context was not found for specified context: kind': 'no-context',
        'Unable to connect to the server: dial tcp 10.0.0.1:6443: i/o timeout': 'timeout',
        'The connection to the server localhost:8080 was refused': 'unreachable',
        'error: unexpected end of stream': 'failed',
        'Unable to connect to the server: dial tcp: lookup api: no such host': 'unreachable',
      };
      for (const [stderr, error] of Object.entries(cases))
        expect(clusterReadErrorFactory({ code: 1, stderr }), stderr).to.equal(error);
      expect(clusterReadErrorFactory({ code: -1, reason: 'aborted' })).to.equal('canceled');
    });

    it('reads Deployment readiness as the READY column', () => {
      expect(deploymentReadinessFactory(deployment('a', 2, 2))).to.deep.equal({
        replicas: '2/2',
        exists: true,
        ready: true,
      });
      expect(deploymentReadinessFactory(deployment('a', 1, 2))).to.include({ replicas: '1/2', ready: false });
      expect(deploymentReadinessFactory(deployment('a', 0, 0))).to.include({ replicas: '0/0', ready: false });
      expect(deploymentReadinessFactory(undefined)).to.deep.equal({ replicas: '-', exists: false, ready: false });
    });

    it('takes a Service as serving when one of its endpoints is ready', () => {
      const ready = readyServicesFactory([
        endpointSlice('a', true),
        endpointSlice('b', false),
        endpointSlice('c', null),
        { metadata: { labels: { 'kubernetes.io/service-name': 'd' } }, endpoints: [] },
      ]);
      expect([...ready]).to.deep.equal(['a']);
    });

    it('states what the controllers say about each host route', () => {
      const states = hostRouteStatesFactory({
        httpRoutes: [
          httpRoute('ok', ['ok.test']),
          httpRoute('refused', ['refused.test'], { Accepted: 'False', ResolvedRefs: 'True' }),
          { ...httpRoute('new', ['new.test']), status: {} },
        ],
        httpProxies: [
          {
            metadata: { name: 'p', namespace: NAMESPACE },
            spec: { virtualhost: { fqdn: 'p.test' } },
            status: { currentStatus: 'invalid' },
          },
        ],
        gateways: [gateway()],
      });
      expect(states).to.deep.equal({
        'p.test': 'invalid',
        'ok.test': 'accepted',
        'refused.test': 'not-accepted',
        'new.test': 'pending',
      });
      expect(
        hostRouteStatesFactory({ httpRoutes: [httpRoute('ok', ['ok.test'])], gateways: [gateway('False')] }),
      ).to.deep.equal({ 'ok.test': 'not-programmed' });
    });
  });

  describe('inventory', () => {
    it('correlates colour, readiness, serving and route of each host from one read per kind', async () => {
      confServer('dd-a', ['a.test']);
      const { calls, listItems } = listReader({
        deployments: [deployment('dd-a-production-blue', 2, 2)],
        services: [trafficService('dd-a', 'production', 'blue')],
        endpointSlices: [endpointSlice('dd-a-production-service', true)],
        httpRoutes: [httpRoute('a.test', ['a.test'])],
        gateways: [gateway()],
      });
      const { rows, reads } = await readTrafficInventory({
        envs: ['production'],
        deployList: ['dd-a'],
        namespace: NAMESPACE,
        stableServiceOf,
        legacyRoutingTextOf: () => {
          throw new Error('a stable selector needs no legacy read');
        },
        listItems,
      });
      expect(calls).to.have.members(TRAFFIC_READS.map(({ key }) => key));
      expect(reads.deployments).to.deep.equal({ count: 1, error: '', message: '' });
      expect(rows).to.have.length(1);
      expect(rows[0]).to.deep.include({
        host: 'a.test',
        traffic: 'blue',
        serving: true,
        route: { kind: 'HTTPRoute', state: 'accepted', tls: true, http3: false },
      });
      expect(rows[0].current).to.deep.equal({
        deployment: 'dd-a-production-blue',
        traffic: 'blue',
        replicas: '2/2',
        exists: true,
        ready: true,
        serving: true,
      });
      expect(rows[0].opposite).to.include({ deployment: 'dd-a-production-green', exists: false });
      expect(rows[0].probes).to.deep.equal([{ path: '/', url: 'https://a.test/', state: 'pending', statuses: [] }]);
    });

    it('reads the legacy colour from the listed route object when no stable Service selects one', async () => {
      confServer('dd-a', ['a.test']);
      const { listItems } = listReader({
        httpRoutes: [
          {
            ...httpRoute('a.test', ['a.test']),
            spec: { hostnames: ['a.test'], rules: [{ backendRefs: [{ name: 'dd-a-production-green-service' }] }] },
          },
        ],
      });
      const seen = [];
      const { rows } = await readTrafficInventory({
        envs: ['production'],
        deployList: ['dd-a'],
        namespace: NAMESPACE,
        stableServiceOf,
        legacyRoutingTextOf: (host, routeObjectOf) => {
          seen.push(host);
          return routeObjectOf('HTTPRoute', host);
        },
        listItems,
      });
      expect(seen).to.deep.equal(['a.test']);
      expect(rows[0].traffic).to.equal('green');
      expect(rows[0].current).to.include({ deployment: 'dd-a-production-green', serving: false });
    });

    it('leaves the facts of a failed read unknown, never missing, and a missing CRD empty', async () => {
      confServer('dd-a', ['a.test']);
      const { listItems } = listReader(
        {},
        { deployments: 'forbidden', services: 'timeout', httpRoutes: 'forbidden', httpProxies: 'not-installed' },
      );
      const { rows, reads } = await readTrafficInventory({
        envs: ['production'],
        deployList: ['dd-a'],
        namespace: NAMESPACE,
        stableServiceOf,
        legacyRoutingTextOf: () => '',
        listItems,
      });
      expect(rows[0]).to.deep.include({ traffic: null, route: { kind: null, state: '', tls: null, http3: null } });
      expect(trafficCellsFactory(rows)[0].slice(4)).to.deep.equal([
        'unknown',
        'unknown',
        'unknown',
        'unknown',
        'unknown',
      ]);
      expect(readFailuresFactory(reads)).to.deep.equal([
        'deployments: forbidden (deployments forbidden)',
        'services: timeout (services timeout)',
        'httpRoutes: forbidden (httpRoutes forbidden)',
      ]);
    });

    it('keeps the cluster reads constant and probes each URL once for a large inventory', async () => {
      const hosts = Array.from({ length: 400 }, (_, index) => `h${index}.test`);
      for (let deploy = 0; deploy < 4; deploy++)
        confServer(`dd-${deploy}`, hosts.slice(deploy * 100, deploy * 100 + 100));
      confServer('dd-dup', hosts.slice(0, 50));
      const { calls, listItems } = listReader();
      const { rows } = await readTrafficInventory({
        envs: ['development', 'production'],
        deployList: ['dd-0', 'dd-1', 'dd-2', 'dd-3', 'dd-dup'],
        namespace: NAMESPACE,
        stableServiceOf,
        legacyRoutingTextOf: () => '',
        listItems,
      });
      expect(calls).to.have.length(TRAFFIC_READS.length);
      expect(rows).to.have.length(900);

      let inFlight = 0;
      let peak = 0;
      const probed = [];
      const summary = await probeTrafficRows(rows, {
        concurrency: 6,
        probe: async (url) => {
          probed.push(url);
          peak = Math.max(peak, ++inFlight);
          await new Promise((resolve) => setTimeout(resolve, 1));
          inFlight--;
          return { state: 'done', statuses: ['200'], ms: 1 };
        },
      });
      expect(summary).to.deep.equal({ total: 400, probed: 400, skipped: 0, canceled: false, overBudget: false });
      expect(new Set(probed).size).to.equal(400);
      expect(probed).to.have.length(400);
      expect(peak).to.equal(6);
      expect(rows.every((row) => row.probes.every((probe) => probe.state === 'done'))).to.equal(true);
    });
  });

  describe('probes', () => {
    const rowsOf = (urls) => urls.map((url) => ({ probes: [{ path: '/', url, state: 'pending', statuses: [] }] }));

    it('reports the URLs past --max-probes as skipped', async () => {
      const rows = rowsOf(['http://a/', 'http://b/', 'http://c/']);
      const summary = await probeTrafficRows(rows, {
        maxProbes: 2,
        probe: async () => ({ state: 'done', statuses: ['200'], ms: 1 }),
      });
      expect(summary).to.include({ total: 3, probed: 2, skipped: 1 });
      expect(rows.map((row) => row.probes[0].state)).to.deep.equal(['done', 'done', 'skipped']);
    });

    it('starts no probe after a cancel and keeps what finished', async () => {
      const controller = new AbortController();
      const rows = rowsOf(['http://a/', 'http://b/', 'http://c/', 'http://d/']);
      const events = [];
      const summary = await probeTrafficRows(rows, {
        concurrency: 1,
        signal: controller.signal,
        probe: async (url) => {
          if (url === 'http://b/') controller.abort();
          return { state: controller.signal.aborted ? 'canceled' : 'done', statuses: ['200'], ms: 1 };
        },
        onProbe: (url, result, done, total) => events.push(`${done}/${total} ${url} ${result.state}`),
      });
      expect(summary).to.include({ canceled: true, probed: 2 });
      expect(events).to.deep.equal(['1/4 http://a/ done', '2/4 http://b/ canceled']);
      expect(rows.map((row) => row.probes[0].state)).to.deep.equal(['done', 'canceled', 'canceled', 'canceled']);
    });

    it('probes at most the default concurrency at once, and stamps each observation', async () => {
      const rows = rowsOf(Array.from({ length: 40 }, (_, index) => `http://h${index}/`));
      let inFlight = 0;
      let peak = 0;
      await probeTrafficRows(rows, {
        probe: async () => {
          peak = Math.max(peak, ++inFlight);
          await new Promise((resolve) => setTimeout(resolve, 2));
          inFlight--;
          return { state: 'done', statuses: ['200'], at: '2026-12-01T00:00:00.000Z', ms: 2 };
        },
      });
      expect(TRAFFIC_PROBE_DEFAULTS.concurrency).to.equal(8);
      expect(peak).to.equal(TRAFFIC_PROBE_DEFAULTS.concurrency);
      expect(rows[0].probes[0]).to.include({ state: 'done', at: '2026-12-01T00:00:00.000Z' });
    });

    it('stops the probes the budget does not cover, as over-budget and not as a cancel', async () => {
      const rows = rowsOf(['http://a/', 'http://b/', 'http://c/']);
      const summary = await probeTrafficRows(rows, {
        concurrency: 1,
        budgetSeconds: 1,
        probe: (url, { signal }) =>
          new Promise((resolve) =>
            signal.addEventListener('abort', () => resolve({ state: 'canceled', statuses: [], ms: 1000 })),
          ),
      });
      expect(summary).to.include({ canceled: false, overBudget: true, probed: 1 });
      expect(rows.map((row) => row.probes[0].state)).to.deep.equal(['over-budget', 'over-budget', 'over-budget']);
    });

    it('bounds a worker pool and stops scheduling on abort', async () => {
      const controller = new AbortController();
      const started = [];
      await runBounded(
        [1, 2, 3, 4, 5],
        2,
        async (item) => {
          started.push(item);
          if (item === 2) controller.abort();
        },
        controller.signal,
      );
      expect(started).to.deep.equal([1, 2]);
      await runBounded([], 4, async () => {
        throw new Error('no item, no call');
      });
    });
  });

  it('renders one table per environment with the probe chain in the PATH cell', () => {
    const row = (env, host, probe) => ({
      env,
      host,
      kind: 'pwa',
      traffic: 'blue',
      route: { kind: 'HTTPRoute', state: 'not-accepted', tls: true, http3: false },
      probes: [{ path: '/', url: `https://${host}/`, ...probe }],
      current: { deployment: 'dd-a-production-blue', replicas: '1/1', exists: true, ready: true, serving: true },
      opposite: { deployment: 'dd-a-production-green', replicas: '-', exists: false, ready: false },
    });
    const rows = [
      row('development', 'dev.test', { state: 'timeout', statuses: ['000'] }),
      row('production', 'a.test', { state: 'done', statuses: ['301', '200'] }),
    ];
    expect(trafficCellsFactory([rows[1]])[0]).to.deep.equal([
      '1(1)',
      'a.test',
      '/ [301→200]',
      'pwa',
      'HTTPRoute(not-accepted)',
      'yes',
      'no',
      'dd-a-production-blue 1/1 ready serving',
      'dd-a-production-green - missing',
    ]);
    expect(trafficCellsFactory([rows[0]])[0][2]).to.equal('/ [timeout]');
    const plain = renderTrafficTables(rows, ['development', 'production']).replace(/\x1b\[[0-9;]*m/g, '');
    expect(plain.indexOf('[DEVELOPMENT]')).to.be.lessThan(plain.indexOf('[PRODUCTION]'));
    expect(plain).to.include('dev.test').and.to.include('a.test');
  });
});
