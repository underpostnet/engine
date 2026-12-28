/**
 * The traffic report: the live blue/green colour of every routable deployment, whether that colour
 * serves, how its host is routed, and whether its public URL answers.
 *
 * Two phases. The inventory reads the cluster in a fixed number of list calls and prints at once. The
 * public probes then run in a bounded pool, each URL once, and the report prints again when they end.
 * @module packages/underpost-cli/src/server/ops/traffic-report.js
 * @namespace TrafficReport
 */

import { dump as yamlDump } from 'js-yaml';
import { routingRecordsOf } from '../network/routing-records.js';
import { runCommand } from '../runtime/process.js';
import {
  curlStatusChainFactory,
  deployTrafficEntriesFactory,
  hostIngressFactsFactory,
  nextTrafficFactory,
  publicProbeArgsFactory,
  trafficFromRoutingInfoFactory,
  trafficTableRowsFactory,
} from '../runtime/conf.js';

/**
 * The defaults of the probe phase.
 * @constant {{concurrency: number, timeoutSeconds: number, readTimeoutSeconds: number}}
 * @memberof TrafficReport
 */
const TRAFFIC_PROBE_DEFAULTS = Object.freeze({ concurrency: 8, timeoutSeconds: 12, readTimeoutSeconds: 30 });

/**
 * The version of the JSON document `get-traffic --json` prints. A change that removes or renames a field
 * increments it.
 * @constant {number}
 * @memberof TrafficReport
 */
const TRAFFIC_REPORT_SCHEMA_VERSION = 1;

/** The label of the stable traffic Service of a deployment. */
const TRAFFIC_SERVICE_LABEL = 'underpost.net/traffic-service';

/**
 * The cluster reads of the inventory: one list call each, whatever the size of the inventory.
 * @constant {Array<{key: string, kind: string, scope: string, selector?: string}>}
 * @memberof TrafficReport
 */
const TRAFFIC_READS = Object.freeze([
  { key: 'deployments', kind: 'deployment', scope: 'namespace' },
  { key: 'endpointSlices', kind: 'endpointslice', scope: 'namespace' },
  { key: 'services', kind: 'service', scope: 'all', selector: `${TRAFFIC_SERVICE_LABEL}=true` },
  { key: 'httpRoutes', kind: 'httproute', scope: 'all' },
  { key: 'httpProxies', kind: 'httpproxy', scope: 'all' },
  { key: 'gateways', kind: 'gateway', scope: 'all' },
  { key: 'clientTrafficPolicies', kind: 'clienttrafficpolicy', scope: 'all' },
]);

/**
 * Why a cluster read failed, from the exit and the messages of kubectl. `not-installed` is a resource type
 * the cluster does not serve: a single-stack cluster has no objects of the other stack, which is not a fault.
 * @param {{code: number, stderr?: string, reason?: string}} result - The kubectl result.
 * @returns {string} Empty on success; else `not-installed`, `forbidden`, `unauthorized`, `no-context`,
 *   `timeout`, `unreachable`, `canceled` or `failed`.
 * @memberof TrafficReport
 */
const clusterReadErrorFactory = ({ code, stderr = '', reason = '' }) => {
  if (code === 0) return '';
  const text = `${stderr}\n${reason}`;
  if (/aborted/.test(reason)) return 'canceled';
  if (/doesn't have a resource type|no matches for kind|could not find the requested resource/i.test(text))
    return 'not-installed';
  if (/forbidden/i.test(text)) return 'forbidden';
  if (/unauthorized|must be logged in/i.test(text)) return 'unauthorized';
  if (
    /context was not found|context is not configured|no configuration has been provided|invalid configuration/i.test(
      text,
    )
  )
    return 'no-context';
  if (/timeout|deadline exceeded|timed out|stopped by SIGTERM/i.test(text)) return 'timeout';
  if (/unable to connect|connection refused|was refused|no such host|dial tcp|no route to host/i.test(text))
    return 'unreachable';
  return 'failed';
};

/**
 * Lists one kind with kubectl, without a shell, and never throws: a failure is a classified error.
 * @param {{kind: string, scope: string, selector?: string}} read - One of {@link TRAFFIC_READS}.
 * @param {object} params
 * @param {string} params.namespace - The namespace of a namespaced read.
 * @param {AbortSignal} [params.signal] - Stops the read.
 * @param {number} [params.timeoutSeconds] - Limit of the read.
 * @returns {Promise<{items: object[], error: string, message: string}>}
 * @memberof TrafficReport
 */
const listClusterItems = async ({ kind, scope, selector }, { namespace, signal, timeoutSeconds }) => {
  const args = [
    'get',
    kind,
    ...(scope === 'all' ? ['--all-namespaces'] : ['-n', namespace]),
    ...(selector ? ['-l', selector] : []),
    '-o',
    'json',
    `--request-timeout=${timeoutSeconds}s`,
  ];
  let result;
  try {
    result = await runCommand('kubectl', args, {
      signal,
      timeoutMs: (timeoutSeconds + 5) * 1000,
      silentOnError: true,
      disableLog: true,
    });
  } catch (error) {
    const message = `${error.stderr || error.message || ''}`.trim();
    return { items: [], error: clusterReadErrorFactory({ code: -1, reason: message }), message };
  }
  const error = clusterReadErrorFactory(result);
  if (error) return { items: [], error, message: `${result.stderr || ''}`.trim().split('\n').pop() };
  try {
    const parsed = JSON.parse(`${result.stdout || ''}`);
    if (Array.isArray(parsed?.items)) return { items: parsed.items, error: '', message: '' };
  } catch {
    /* classified below */
  }
  return { items: [], error: 'invalid-response', message: `kubectl get ${kind} returned no item list` };
};

/** Whether a READY value `<ready>/<desired>` has every desired replica ready, and at least one. */
const replicasReady = (replicas = '') => {
  const [ready, desired] = `${replicas}`.split('/').map(Number);
  return Number.isFinite(ready) && Number.isFinite(desired) && desired > 0 && ready === desired;
};

/**
 * The readiness of a Deployment object, as `kubectl get deployment` prints it in its READY column.
 * @param {object} [item] - A Deployment, or nothing when it does not exist.
 * @returns {{replicas: string, exists: boolean, ready: boolean}}
 * @memberof TrafficReport
 */
const deploymentReadinessFactory = (item) => {
  if (!item) return { replicas: '-', exists: false, ready: false };
  const replicas = `${item.status?.readyReplicas ?? 0}/${item.spec?.replicas ?? 0}`;
  return { replicas, exists: true, ready: replicasReady(replicas) };
};

/**
 * The Services with at least one ready endpoint, from the EndpointSlices of a namespace.
 * @param {object[]} [endpointSlices] - EndpointSlice items.
 * @returns {Set<string>} Service names.
 * @memberof TrafficReport
 */
const readyServicesFactory = (endpointSlices = []) =>
  new Set(
    endpointSlices
      .filter((slice) => (slice.endpoints ?? []).some((endpoint) => endpoint?.conditions?.ready === true))
      .map((slice) => slice.metadata?.labels?.['kubernetes.io/service-name'])
      .filter(Boolean),
  );

/**
 * What the controllers say about the routing of each host: `accepted`, `not-accepted`, `pending` or
 * `not-programmed` for an HTTPRoute; `valid` or `invalid` for an HTTPProxy.
 * @param {object} lists - The routing lists of the inventory.
 * @returns {Object<string, string>} State by hostname.
 * @memberof TrafficReport
 */
const hostRouteStatesFactory = ({ httpRoutes = [], httpProxies = [], gateways = [] }) => {
  const states = {};
  for (const proxy of routingRecordsOf('httpproxies.projectcontour.io', httpProxies))
    if (proxy.fqdn) states[proxy.fqdn] = proxy.status && proxy.status !== 'valid' ? 'invalid' : 'valid';
  const programmed = new Set(
    routingRecordsOf('gateways.gateway.networking.k8s.io', gateways)
      .filter((gateway) => gateway.conditions.Programmed?.status === 'True')
      .map((gateway) => `${gateway.namespace}/${gateway.name}`),
  );
  for (const route of routingRecordsOf('httproutes.gateway.networking.k8s.io', httpRoutes)) {
    const state = route.unresolved
      ? 'not-accepted'
      : !route.accepted
        ? 'pending'
        : route.parents.some((parent) => !programmed.has(parent))
          ? 'not-programmed'
          : 'accepted';
    for (const host of route.hostnames) states[host] = state;
  }
  return states;
};

/**
 * The deduplicated public URLs of the report rows: one probe each, whatever the rows that share it.
 * @param {object[]} rows - Report rows with their `paths` and `tls`.
 * @returns {string[]}
 * @memberof TrafficReport
 */
const probeUrlsFactory = (rows = []) => [
  ...new Set(rows.flatMap((row) => row.probes.map((probe) => probe.url).filter(Boolean))),
];

/**
 * Probes one public URL without blocking the event loop.
 * @param {string} url - Absolute URL.
 * @param {object} [params]
 * @param {AbortSignal} [params.signal] - Stops the probe.
 * @param {number} [params.timeoutSeconds] - Limit of the probe, redirects included.
 * @returns {Promise<{state: string, statuses: string[], at: string, ms: number, message?: string}>} `done`,
 *   `timeout`, `canceled` or `error`, with the start time of the observation.
 * @memberof TrafficReport
 */
const probePublicUrl = async (url, { signal, timeoutSeconds = TRAFFIC_PROBE_DEFAULTS.timeoutSeconds } = {}) => {
  const at = new Date().toISOString();
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  try {
    const { code, stdout, stderr } = await runCommand(
      'curl',
      publicProbeArgsFactory(url, { maxTimeSeconds: timeoutSeconds }),
      { signal, timeoutMs: (timeoutSeconds + 5) * 1000, silentOnError: true, disableLog: true },
    );
    // curl exits 28 when --max-time ends the transfer.
    return {
      state: code === 28 ? 'timeout' : 'done',
      statuses: curlStatusChainFactory(`${stderr}\n${stdout}`),
      at,
      ms: elapsed(),
    };
  } catch (error) {
    return { state: signal?.aborted ? 'canceled' : 'error', statuses: [], at, ms: elapsed(), message: error.message };
  }
};

/**
 * Runs a worker over items with at most `limit` at once. It starts no new item once the signal aborts.
 * @param {Array} items - Work items.
 * @param {number} limit - Concurrency limit.
 * @param {Function} worker - `(item) => Promise`.
 * @param {AbortSignal} [signal] - Stops the scheduling.
 * @returns {Promise<void>}
 * @memberof TrafficReport
 */
const runBounded = async (items, limit, worker, signal) => {
  let next = 0;
  const lane = async () => {
    while (next < items.length && !signal?.aborted) await worker(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane));
};

/**
 * Reads the inventory of a traffic report: rows of every routable deployment of the deploy list, each with
 * its live colour, the readiness of both colours, its route and the URLs it publishes.
 * @param {object} params
 * @param {string[]} params.envs - Environments to report.
 * @param {string[]} [params.hosts] - Hosts to report; empty reports every host.
 * @param {string[]} params.deployList - Deploy ids.
 * @param {string} params.namespace - The namespace of the workloads.
 * @param {Function} params.stableServiceOf - `({deployId, env}) => string`: the stable traffic Service name.
 * @param {Function} params.legacyRoutingTextOf - `(host, readRouteObject) => string`: the routing text of a host.
 * @param {Function} [params.listItems] - {@link listClusterItems} replacement.
 * @param {boolean} [params.probe=true] - Whether a probe phase follows: its probes start `pending`, else `not-probed`.
 * @param {AbortSignal} [params.signal]
 * @param {number} [params.readTimeoutSeconds]
 * @returns {Promise<{rows: object[], reads: Object<string, {count: number, error: string, message: string}>,
 *   lists: Object<string, object[]>}>} `lists`: the items of each read of {@link TRAFFIC_READS}.
 * @memberof TrafficReport
 */
const readTrafficInventory = async ({
  envs,
  hosts = [],
  deployList,
  namespace,
  stableServiceOf,
  legacyRoutingTextOf,
  listItems = listClusterItems,
  probe = true,
  signal,
  readTimeoutSeconds = TRAFFIC_PROBE_DEFAULTS.readTimeoutSeconds,
}) => {
  const results = await Promise.all(
    TRAFFIC_READS.map(async (read) => [
      read.key,
      await listItems(read, { namespace, signal, timeoutSeconds: readTimeoutSeconds }),
    ]),
  );
  const lists = Object.fromEntries(results.map(([key, { items }]) => [key, items]));
  const reads = Object.fromEntries(
    results.map(([key, { items, error, message }]) => [key, { count: items.length, error, message }]),
  );

  // A read that failed leaves its facts unknown (null), never absent.
  const unknown = (...keys) => keys.some((key) => reads[key].error && reads[key].error !== 'not-installed');
  const facts = hostIngressFactsFactory(lists);
  const routeStates = hostRouteStatesFactory(lists);
  const readyServices = readyServicesFactory(lists.endpointSlices);
  const deploymentByName = new Map(lists.deployments.map((item) => [item.metadata?.name, item]));
  const selectorOf = new Map(
    lists.services.map((service) => [
      `${service.metadata?.namespace}/${service.metadata?.name}`,
      service.spec?.selector?.app || '',
    ]),
  );
  // A route object of the workloads namespace, as `kubectl get <kind>/<host> -o yaml` prints it.
  const readRouteObject = (kind, host) => {
    const item = lists[kind === 'HTTPRoute' ? 'httpRoutes' : 'httpProxies'].find(
      (entry) => entry.metadata?.name === host && entry.metadata?.namespace === namespace,
    );
    return item ? yamlDump({ kind, ...item }) : '';
  };
  const legacyText = new Map();

  const liveTrafficOf = (entry, env) => {
    const service = stableServiceOf({ deployId: entry.id, env });
    const stable = trafficFromRoutingInfoFactory({
      info: selectorOf.get(`${namespace}/${service}`) || '',
      deployId: entry.id,
      env,
    });
    if (stable) return { colour: stable, service };
    if (!legacyText.has(entry.host)) legacyText.set(entry.host, legacyRoutingTextOf(entry.host, readRouteObject));
    const legacy = trafficFromRoutingInfoFactory({ info: legacyText.get(entry.host), deployId: entry.id, env });
    return { colour: legacy, service: legacy ? `${entry.deployment}-${legacy}-service` : '' };
  };

  const statusOf = (row, traffic) => {
    if (!traffic) return null;
    const deployment = `${row.deployment}-${traffic}`;
    if (unknown('deployments')) return { deployment, traffic, replicas: '?', exists: null, ready: null };
    return { deployment, traffic, ...deploymentReadinessFactory(deploymentByName.get(deployment)) };
  };

  const rows = envs.flatMap((env) =>
    trafficTableRowsFactory({
      entries: deployList
        .flatMap((deployId) => deployTrafficEntriesFactory({ deployId, env }))
        .map((entry) => ({
          ...entry,
          env,
        })),
      hosts,
      liveTrafficOf: (entry) => liveTrafficOf(entry, env).colour,
      servesTraffic: (entry) => readyServices.has(liveTrafficOf(entry, env).service),
    }).map((row) => {
      const hostFacts = facts[row.host] || {};
      const traffic = row.traffic || (unknown('services', 'httpRoutes', 'httpProxies') ? null : '');
      const routing = hostFacts.route || !unknown('httpRoutes', 'httpProxies');
      const current = statusOf(row, traffic);
      return {
        ...row,
        traffic,
        serving: unknown('endpointSlices') ? null : row.serving,
        route: {
          kind: routing ? hostFacts.route || '' : null,
          state: routeStates[row.host] || '',
          tls: routing ? !!hostFacts.tls : null,
          http3: routing ? !!hostFacts.http3 : null,
        },
        probes: [...new Set(`${row.path || '/'}`.split(/\s+/).filter(Boolean))].map((routePath) => {
          const path = routePath.startsWith('/') ? routePath : `/${routePath}`;
          let url = '';
          try {
            url = new URL(path, `${hostFacts.tls ? 'https' : 'http'}://${row.host}`).href;
          } catch {
            /* a host the conf cannot turn into a URL is not probed */
          }
          return { path, url, state: url ? (probe ? 'pending' : 'not-probed') : 'error', statuses: url ? [] : ['000'] };
        }),
        current: current ? { ...current, serving: unknown('endpointSlices') ? null : row.serving } : null,
        opposite: statusOf(row, traffic ? nextTrafficFactory(traffic) : ''),
      };
    }),
  );
  return { rows, reads, lists };
};

/**
 * Probes the URLs of the rows in a bounded pool and writes each result into every row that shares the URL.
 * @param {object[]} rows - Inventory rows; their probes are updated in place.
 * @param {object} [params]
 * @param {number} [params.concurrency] - Probes at once.
 * @param {number} [params.timeoutSeconds] - Limit of each probe.
 * @param {number} [params.maxProbes] - URLs probed at most; the rest stay `skipped`. 0 probes every URL.
 * @param {number} [params.budgetSeconds] - Limit of the whole phase; when it ends, running probes stop and the rest
 *   are `over-budget`. 0 sets no limit.
 * @param {AbortSignal} [params.signal] - Stops the phase: no new probe starts, running ones stop.
 * @param {Function} [params.probe] - {@link probePublicUrl} replacement.
 * @param {Function} [params.onProbe] - `(url, result, done, total)` after each probe.
 * @returns {Promise<{total: number, probed: number, skipped: number, canceled: boolean, overBudget: boolean}>}
 * @memberof TrafficReport
 */
const probeTrafficRows = async (
  rows,
  {
    concurrency = TRAFFIC_PROBE_DEFAULTS.concurrency,
    timeoutSeconds = TRAFFIC_PROBE_DEFAULTS.timeoutSeconds,
    maxProbes = 0,
    budgetSeconds = 0,
    signal,
    probe = probePublicUrl,
    onProbe = () => {},
  } = {},
) => {
  const urls = probeUrlsFactory(rows);
  const selected = maxProbes > 0 ? urls.slice(0, maxProbes) : urls;
  const budget = budgetSeconds > 0 ? AbortSignal.timeout(budgetSeconds * 1000) : null;
  const stop = budget ? AbortSignal.any([budget, ...(signal ? [signal] : [])]) : signal;
  const results = new Map();
  let done = 0;
  await runBounded(
    selected,
    concurrency,
    async (url) => {
      const result = await probe(url, { signal: stop, timeoutSeconds });
      results.set(url, result);
      onProbe(url, result, ++done, selected.length);
    },
    stop,
  );
  const overBudget = Boolean(budget?.aborted) && !signal?.aborted;
  const stopped = overBudget ? 'over-budget' : 'canceled';
  const probing = new Set(selected);
  for (const row of rows)
    for (const entry of row.probes) {
      if (!entry.url) continue;
      const result = results.get(entry.url);
      if (result)
        Object.assign(entry, {
          state: result.state === 'canceled' ? stopped : result.state,
          statuses: result.statuses,
          at: result.at,
          ms: result.ms,
          ...(result.message ? { message: result.message } : {}),
        });
      else entry.state = probing.has(entry.url) ? stopped : 'skipped';
    }
  return {
    total: urls.length,
    probed: results.size,
    skipped: urls.length - selected.length,
    canceled: Boolean(signal?.aborted),
    overBudget,
  };
};

/** The columns of the report table. */
const TRAFFIC_COLUMNS = Object.freeze(['#', 'HOST', 'PATH', 'KIND', 'ROUTE', 'TLS', 'HTTP3', 'CURRENT', 'OPPOSITE']);

/** The PATH cell of a probe: its response chain once it ran, with its state when it did not end normally. */
const probeCell = ({ path, state, statuses = [] }) => {
  const chain = statuses.filter((code) => state === 'done' || code !== '000').join('→');
  return `${path} [${state === 'done' ? chain : [state, chain].filter(Boolean).join(' ')}]`;
};

/** A fact a failed read left unknown (null) prints as `unknown`. */
const known = (value, text) => (value === null ? 'unknown' : text);

/** The CURRENT or OPPOSITE cell of a colour; `unknown` when the colour itself is unknown. */
const deploymentCell = (traffic, status, includeServing = false) => {
  if (traffic === null) return 'unknown';
  if (!status) return `unrouted - missing${includeServing ? ' not-serving' : ''}`;
  return [
    status.deployment,
    status.replicas,
    known(status.exists, status.exists ? (status.ready ? 'ready' : 'not-ready') : 'missing'),
    ...(includeServing ? [known(status.serving, status.serving ? 'serving' : 'not-serving')] : []),
  ].join(' ');
};

/** The ROUTE cell: the kind, and the controller state when it is not the serving one. */
const routeCell = ({ kind, state }) =>
  known(kind, !kind ? 'none' : !state || state === 'accepted' || state === 'valid' ? kind : `${kind}(${state})`);

/**
 * The cells of the report rows of one environment, as plain text.
 * @param {object[]} rows - Report rows of one environment.
 * @returns {string[][]}
 * @memberof TrafficReport
 */
const trafficCellsFactory = (rows = []) =>
  rows.map((row, index) => [
    `${index + 1}(${row.probes.length})`,
    row.host,
    row.probes.map(probeCell).join(' '),
    row.kind,
    routeCell(row.route),
    known(row.route.tls, row.route.tls ? 'yes' : 'no'),
    known(row.route.http3, row.route.http3 ? 'yes' : 'no'),
    deploymentCell(row.traffic, row.current, true),
    deploymentCell(row.traffic, row.opposite),
  ]);

/** Colours one cell; widths are taken on the plain text, because an ANSI escape counts toward length. */
const paint = (value, column) => {
  if (column === 'PATH')
    return value
      .replace(/\b(?:000|[1-5][0-9]{2})\b/g, (status) =>
        /^[13]/.test(status)
          ? status.cyan
          : /^2/.test(status)
            ? status.green
            : /^4/.test(status)
              ? status.yellow
              : status.red,
      )
      .replace(/\[(pending|skipped|not-probed)\]/g, (match) => match.gray)
      .replace(/\[(timeout[^\]]*|canceled|over-budget|error)\]/g, (match) => match.red);
  if (value === 'unknown') return value.yellow;
  if (column === 'CURRENT' || column === 'OPPOSITE') {
    const [deployment, replicas, status, serving] = value.split(' ');
    const stateDisplay = (state, good) =>
      state === good ? state.green : state === 'unknown' ? state.yellow : state.red;
    const deploymentDisplay = deployment.replace(
      /-(blue|green)$/,
      (_, traffic) => `-${traffic === 'blue' ? traffic.bgBlue.bold.black : traffic.bgGreen.bold.black}`,
    );
    const replicasDisplay = replicasReady(replicas) ? replicas.green : replicas.red;
    const statusDisplay = stateDisplay(status, 'ready');
    const servingDisplay = serving ? stateDisplay(serving, 'serving') : '';
    return [deploymentDisplay, replicasDisplay, statusDisplay, servingDisplay].filter(Boolean).join(' ');
  }
  // TLS and HTTP/3 off is a normal development state, so only the affirmative is highlighted.
  if (column === 'TLS' || column === 'HTTP3') return value === 'yes' ? value.green : value;
  if (column === 'ROUTE') return value === 'none' || value.includes('(') ? value.red : value;
  return value;
};

/**
 * Renders the report as one table per environment: development and production rows never mix.
 * @param {object[]} rows - Report rows.
 * @param {string[]} envs - Environments, in print order.
 * @returns {string} The tables, coloured.
 * @memberof TrafficReport
 */
const renderTrafficTables = (rows, envs) =>
  envs
    .map((env) => {
      const cells = trafficCellsFactory(rows.filter((row) => row.env === env));
      if (cells.length === 0) return '';
      const widths = TRAFFIC_COLUMNS.map((column, i) =>
        Math.max(column.length, ...cells.map((cell) => cell[i].length)),
      );
      const line = (values, painted) =>
        values
          .map(
            (value, i) => (painted ? paint(value, TRAFFIC_COLUMNS[i]) : value) + ' '.repeat(widths[i] - value.length),
          )
          .join('  ');
      return [
        `\n${`[${env.toUpperCase()}]`.bold}`,
        line(TRAFFIC_COLUMNS, false).bold,
        widths.map((width) => '-'.repeat(width)).join('  '),
        ...cells.map((cell) => line(cell, true)),
      ].join('\n');
    })
    .filter(Boolean)
    .join('\n');

/**
 * The cluster reads that failed, as lines; a resource type the cluster does not serve is not one.
 * @param {Object<string, {error: string, message: string}>} reads - Inventory reads.
 * @returns {string[]}
 * @memberof TrafficReport
 */
const readFailuresFactory = (reads = {}) =>
  Object.entries(reads)
    .filter(([, { error }]) => error && error !== 'not-installed')
    .map(([key, { error, message }]) => `${key}: ${error}${message ? ` (${message})` : ''}`);

/**
 * Reports the live colour of every routable deployment. The inventory prints first; the public probes then run in a
 * bounded pool, and the report prints again. An abort of `signal` stops the probes; the report keeps what finished.
 * @param {object} params
 * @param {string[]} params.envs - The environments to report.
 * @param {string[]} params.hosts - The hosts to report; empty reports every host.
 * @param {string[]} params.deployList - The deployments to report.
 * @param {string} params.namespace - The namespace of the workloads.
 * @param {string} params.target - The execution target that reads the cluster.
 * @param {boolean} [params.json] - Prints one JSON document and no table.
 * @param {boolean} [params.probe] - Probes the public URLs.
 * @param {{concurrency: number, timeoutSeconds: number, maxProbes: number, budgetSeconds: number}} params.limits
 * @param {Function} params.stableServiceOf - The stable Service of a deployment.
 * @param {Function} params.legacyRoutingTextOf - The routing text of a host with no route of its own.
 * @param {AbortSignal} params.signal
 * @param {Function} [params.progress] - Writes one progress line.
 * @returns {Promise<object>} The report: environments, rows, cluster reads and the probe summary.
 * @memberof TrafficReport
 */
const reportTraffic = async ({
  envs,
  hosts,
  deployList,
  namespace,
  target,
  json = false,
  probe = true,
  limits,
  stableServiceOf,
  legacyRoutingTextOf,
  signal,
  progress = (line) => process.stderr.write(`${line}\n`),
}) => {
  const { concurrency, timeoutSeconds, maxProbes, budgetSeconds } = limits;
  const report = {
    schemaVersion: TRAFFIC_REPORT_SCHEMA_VERSION,
    observedAt: new Date().toISOString(),
    target,
    envs,
    hosts,
    namespace,
    deployList,
    inventory: 'complete',
    rows: [],
    reads: {},
    probes: null,
    canceled: false,
  };
  const { rows, reads } = await readTrafficInventory({
    envs,
    hosts,
    deployList,
    namespace,
    probe,
    signal,
    stableServiceOf,
    legacyRoutingTextOf,
  });
  Object.assign(report, { rows, reads });
  if (signal.aborted) report.rows = [];
  else if (report.rows.length === 0 && !json)
    progress(
      `No configured host matches the traffic report: ${JSON.stringify({ hosts, envs, deployList, namespace })}`,
    );
  else if (!json) console.log(renderTrafficTables(report.rows, envs));
  const failures = readFailuresFactory(report.reads);
  for (const failure of failures) progress(`cluster read failed: ${failure}`);
  report.inventory = signal.aborted ? 'canceled' : failures.length > 0 ? 'partial' : 'complete';

  if (probe && report.rows.length > 0 && !signal.aborted) {
    const total = probeUrlsFactory(report.rows).length;
    progress(
      `Probing ${maxProbes > 0 && maxProbes < total ? `${maxProbes} of ${total}` : total} public URLs, ` +
        `${concurrency} at once, ${timeoutSeconds}s each${budgetSeconds ? `, ${budgetSeconds}s in all` : ''}. ` +
        'Narrow with a host list or --deploy-id; Ctrl+C prints what finished.',
    );
    report.probes = await probeTrafficRows(report.rows, {
      concurrency,
      timeoutSeconds,
      maxProbes,
      budgetSeconds,
      signal,
      onProbe: (url, { state, statuses, ms, message }, done, count) =>
        progress(
          `  [${done}/${count}] ${state === 'done' ? statuses.join('→') : state} ${url} ${ms}ms` +
            (message ? ` (${message.split('\n')[0]})` : ''),
        ),
    });
    if (report.probes.skipped > 0)
      progress(`${report.probes.skipped} URLs past --max-probes were not probed: they show as skipped.`);
    if (report.probes.overBudget)
      progress(`The probe budget of ${budgetSeconds}s ended: the probes it stopped show as over-budget.`);
    if (!json) console.log(renderTrafficTables(report.rows, envs));
  }
  report.canceled = signal.aborted;
  return report;
};

export {
  TRAFFIC_COLUMNS,
  TRAFFIC_PROBE_DEFAULTS,
  TRAFFIC_READS,
  TRAFFIC_REPORT_SCHEMA_VERSION,
  clusterReadErrorFactory,
  deploymentReadinessFactory,
  hostRouteStatesFactory,
  listClusterItems,
  probePublicUrl,
  probeTrafficRows,
  probeUrlsFactory,
  readFailuresFactory,
  readTrafficInventory,
  readyServicesFactory,
  renderTrafficTables,
  reportTraffic,
  runBounded,
  trafficCellsFactory,
};
