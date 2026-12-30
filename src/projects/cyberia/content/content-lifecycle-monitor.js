/**
 * The Content Lifecycle Monitor of a portal: where this engine reads the cycles, and the read-only
 * projections the monitor shows. The server decides the source. An engine that holds a share reads
 * the one cycle the control node shares with it; a container or a control node reads the central
 * cycles in the runtime database of its deployment; any other engine reads its own development
 * database, which holds rehearsal cycles only. An engine outside a container also reports its
 * Development Sandbox. The share token never leaves this process.
 *
 * @module src/projects/cyberia/content/content-lifecycle-monitor.js
 * @namespace CyberiaContentLifecycleMonitor
 */
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { runCommand } from '@underpostnet/runtime/process';
import { isOciRuntime } from '@underpostnet/runtime/status';
import { DataBaseProviderService } from '../../../db/database-provider.js';
import { MongooseDB } from '../../../db/mongo/mongoose-db.js';
import { DataQuery } from '../../../runtime/express/storage/data-query.js';
import { checkoutGit, optionalContentArtifact } from './content-artifact.js';
import { SHARE_ENV, lifecyclePlan, lifecycleSummary, readLifecycle } from './content-lifecycle.js';
import { shareClient, shareView } from './content-lifecycle-share.js';
import { sandboxTarget, sourceTarget } from './content-lifecycle-target.js';

/**
 * The sources of the cycles a monitor shows.
 * @memberof CyberiaContentLifecycleMonitor
 */
export const MONITOR_SOURCES = Object.freeze({
  share: 'The cycle the control node shares with this workstation, read through the share',
  central: 'The cycles of the deployment, from its runtime database',
  local: 'The cycles of this development database: rehearsals only. The central cycles need a share',
});

const EVENT_PAGE_LIMIT = 100;

/** A refusal the monitor answers with a status, and never with the share value. */
const unavailable = (message, status = 503) => Object.assign(new Error(message), { status, expected: true });

/** The operator CLI of the product, in the checkout of this module. */
const PRODUCT_CLI = fileURLToPath(new URL('../../../../bin/cyberia.js', import.meta.url));

/** How long one observation of the host serves the requests of a page. */
const HOST_OBSERVATION_TTL_MS = 5000;

const observations = new Map();

/**
 * The host facts of this workstation, from `cyberia content lifecycle observe` of this checkout: a container
 * observes no host.
 * @param {import('../../../api/types.js').ApiRouterContext} options
 * @returns {Promise<?Object>} {@link module:src/projects/cyberia/content/content-lifecycle-host.js.observeHost}
 *   output, or `{error}` when the command fails; null in a container.
 * @memberof CyberiaContentLifecycleMonitor
 */
async function hostObservation(options) {
  if (isOciRuntime()) return null;
  const hosts = MongooseDB.normalizeHosts(options.services.database.configuration().host);
  const database = hosts.length === 1 ? hosts[0] : '';
  const cached = observations.get(database);
  if (cached && Date.now() - cached.at < HOST_OBSERVATION_TTL_MS) return cached.value;
  const args = [PRODUCT_CLI, 'content', 'lifecycle', 'observe'];
  const { code, stdout, stderr } = await runCommand(process.execPath, database ? [...args, '--database', database] : args, {
    timeoutMs: 30000,
    silentOnError: true,
  });
  let value;
  try {
    if (code !== 0) throw new Error(stderr.trim().split('\n').pop() || `exit ${code}`);
    value = JSON.parse(stdout.trim().split('\n').pop());
  } catch (error) {
    value = { error: `This engine does not observe its host: ${error.message}` };
  }
  observations.set(database, { at: Date.now(), value });
  return value;
}

/**
 * Where this engine reads the cycles: `share` with a share value, `central` in a container or on a node
 * that administers the cluster, `local` anywhere else.
 * @param {?Object} observation - {@link hostObservation} output.
 * @returns {{kind:'share'|'central'|'local', node:Object}}
 * @memberof CyberiaContentLifecycleMonitor
 */
function monitorSource(observation) {
  const node = observation?.node ?? { hostname: os.hostname(), nodeName: '', role: '', peerId: '' };
  if (process.env[SHARE_ENV]) return { kind: 'share', node };
  const administers = (observation?.capabilities ?? []).includes('kubernetes-administration');
  return { kind: isOciRuntime() || administers ? 'central' : 'local', node };
}

/** Whether the tunnel address of this host is up; a host off the WireGuard network has none. */
const tunnelState = (observation) =>
  observation?.tunnel ?? { up: false, message: observation?.error ?? 'A container is not on the WireGuard network' };

/**
 * The shared cycle and the state of the share: `connected`, or why it is not, never as an empty list.
 * @returns {Promise<{state:string, message:string, address?:string, cycle?:Object, client?:Object}>}
 */
async function readShare(observation) {
  let client;
  try {
    client = shareClient(process.env[SHARE_ENV]);
  } catch (error) {
    return { state: 'invalid', message: error.message };
  }
  try {
    return { state: 'connected', message: '', address: client.address, cycle: await client.read(), client };
  } catch (error) {
    if (error.code === 'unreachable') {
      const tunnel = tunnelState(observation);
      return tunnel.up
        ? {
            state: 'unreachable',
            message: `The control node does not answer at ${client.address}: the share may be closed. Ask for a new share`,
            address: client.address,
          }
        : { state: 'tunnel-down', message: tunnel.message, address: client.address };
    }
    const state = { expired: 'expired', revoked: 'revoked', closed: 'closed' }[error.code] ?? 'refused';
    return {
      state,
      message:
        state === 'refused'
          ? 'The control node refuses this share: it opens to another peer, or a newer share replaced it'
          : `The share is ${state}: ask the control node for a new share`,
      address: client.address,
    };
  }
}

/** The runtime models of the routes, and the database configuration of this deploy host. */
const runtimeOf = (options) => {
  const CyberiaContentLifecycle = DataBaseProviderService.getModel('CyberiaContentLifecycle', options);
  return {
    CyberiaContentLifecycle,
    CyberiaContentLifecycleEvent: DataBaseProviderService.getModel('CyberiaContentLifecycleEvent', options),
    client: CyberiaContentLifecycle.db.getClient(),
    db: options.services.database.configuration(),
  };
};

/**
 * The targets this engine observes: its Development Sandbox and its content checkout. A container
 * observes none.
 */
async function observedTargets(options, node, observation) {
  if (isOciRuntime()) return { targets: {}, unobserved: {} };
  const { client, db } = runtimeOf(options);
  const targets = {};
  const unobserved = {};
  try {
    targets.sandbox = await sandboxTarget({
      node,
      observation,
      deployId: process.env.DEPLOY_ID ?? '',
      environment: 'development',
      db,
      client,
    });
  } catch (error) {
    if (!error.expected) throw error;
    unobserved.sandbox = error.message;
  }
  const source = sourceTarget({ node });
  if (source) targets.source = source;
  else unobserved.source = 'This host has no cyberia-content checkout';
  return { targets, unobserved };
}

/** The Development Sandbox of this engine: its target, its session and a check of each service. */
function sandboxStatus({ targets, unobserved }, observation) {
  const target = targets.sandbox;
  const session =
    target && (observation?.sessions ?? []).find(({ sandboxId }) => sandboxId === target.identity.sandboxId);
  const services = (session?.forwards ?? []).map((forward) => ({
    id: forward.id,
    label: forward.label,
    endpoint: `${forward.address}:${forward.localPort}`,
    resource: `${forward.namespace}/${forward.resource}:${forward.remotePort}`,
    forward: forward.state,
    ...forward.health,
  }));
  const artifact = optionalContentArtifact();
  const source = targets.source;
  return {
    state: target ? 'ready' : 'unavailable',
    message: target ? '' : unobserved.sandbox,
    target: target ? { id: target.id, fingerprint: target.fingerprint, identity: target.identity } : null,
    session: session
      ? {
          sandboxId: session.sandboxId,
          startedAt: session.startedAt,
          kubeContext: session.descriptor.kubeContext,
          namespace: session.descriptor.namespaces.mongodb,
          fingerprint: session.descriptor.fingerprint,
        }
      : null,
    services,
    workspace: target
      ? target.databases.includes(target.identity.contentDatabase)
        ? 'initialized'
        : 'not initialized'
      : 'unknown',
    releases: target ? target.databases.filter((name) => name.startsWith(`${target.identity.contentDatabase}-`)) : [],
    artifact: artifact && {
      version: artifact.manifest.contentVersion,
      digest: artifact.manifest.contentDigest,
      sourceRevision: artifact.manifest.sourceRevision,
    },
    source: source
      ? {
          id: source.id,
          revision: source.revision,
          branch: source.identity.branch,
          changed: source.changed,
          remote: source.identity.remote,
          head: checkoutGit(source.identity.root, 'log', '-1', '--format=%s'),
        }
      : { message: unobserved.source },
  };
}

/**
 * The context of the monitor: the source of its cycles, this node, the state of its share, and, outside
 * a container, its Development Sandbox.
 * @param {import('../../../api/types.js').ApiRouterContext} options
 * @returns {Promise<Object>}
 * @memberof CyberiaContentLifecycleMonitor
 */
export async function monitorRuntime(options) {
  const observation = await hostObservation(options);
  const source = monitorSource(observation);
  const share = source.kind === 'share' ? await readShare(observation) : null;
  const observed = source.kind === 'central' ? null : await observedTargets(options, source.node, observation);
  return {
    source: { kind: source.kind, description: MONITOR_SOURCES[source.kind] },
    node: source.node,
    container: isOciRuntime(),
    share: share && {
      state: share.state,
      message: share.message,
      address: share.address ?? '',
      cycleId: share.cycle?.cycleId ?? '',
    },
    sandbox: observed && sandboxStatus(observed, observation),
  };
}

/** The shared cycle, or a refusal that names why it is not available. */
const sharedCycle = async (observation) => {
  const share = await readShare(observation);
  if (share.state !== 'connected') throw unavailable(share.message);
  return share;
};

/**
 * A page of cycle summaries from the source of this engine, newest change first, for the targets it observes.
 * @param {Object} req - Express request with parsed pagination.
 * @param {import('../../../api/types.js').ApiRouterContext} options
 * @returns {Promise<{data:Object[], total:number, page:number, totalPages:number}>}
 * @memberof CyberiaContentLifecycleMonitor
 */
export async function monitorCycles(req, options) {
  const observation = await hostObservation(options);
  const source = monitorSource(observation);
  const observed = source.kind === 'central' ? null : await observedTargets(options, source.node, observation);
  if (source.kind === 'share') {
    const { cycle } = await sharedCycle(observation);
    return { data: [lifecycleSummary(cycle, observed)], total: 1, page: 1, totalPages: 1 };
  }
  const { CyberiaContentLifecycle } = runtimeOf(options);
  const { query, sort, skip, limit, page } = DataQuery.parse(req.query);
  const [documents, total] = await Promise.all([
    CyberiaContentLifecycle.find(query)
      .sort(Object.keys(sort ?? {}).length ? sort : { updatedAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    CyberiaContentLifecycle.countDocuments(query),
  ]);
  return {
    data: documents.map((cycle) => lifecycleSummary(cycle, observed)),
    total,
    page,
    totalPages: Math.ceil(total / limit),
  };
}

/**
 * The plan of one cycle, evaluated against the targets this engine observes, with its shares.
 * @param {string} cycleId
 * @param {import('../../../api/types.js').ApiRouterContext} options
 * @returns {Promise<Object>}
 * @memberof CyberiaContentLifecycleMonitor
 */
export async function monitorPlan(cycleId, options) {
  const observation = await hostObservation(options);
  const source = monitorSource(observation);
  const cycle =
    source.kind === 'share' ? (await sharedCycle(observation)).cycle : await readLifecycle(runtimeOf(options), cycleId);
  if (cycle.cycleId !== cycleId) throw unavailable(`This engine reads cycle ${cycle.cycleId} only`, 404);
  const observed =
    source.kind === 'central'
      ? { targets: {}, unobserved: {} }
      : await observedTargets(options, source.node, observation);
  return {
    ...lifecyclePlan(cycle, { targets: observed.targets }),
    unobserved: observed.unobserved,
    shares: (cycle.shares ?? []).map((share) => shareView(share)),
  };
}

/**
 * A page of the journal of one cycle, newest first.
 * @param {{cycleId:string, page?:number|string, limit?:number|string}} query
 * @param {import('../../../api/types.js').ApiRouterContext} options
 * @returns {Promise<{data:Object[], total:number, page:number, totalPages:number}>}
 * @memberof CyberiaContentLifecycleMonitor
 */
export async function monitorEvents({ cycleId, page: pageValue, limit: limitValue }, options) {
  if (!cycleId) throw unavailable('cycleId is required', 400);
  const limit = Math.min(EVENT_PAGE_LIMIT, Math.max(1, Number.parseInt(limitValue, 10) || 20));
  const page = Math.max(1, Number.parseInt(pageValue, 10) || 1);
  if (process.env[SHARE_ENV]) {
    const { cycle, client } = await sharedCycle(null);
    if (cycle.cycleId !== cycleId) throw unavailable(`This engine reads cycle ${cycle.cycleId} only`, 404);
    // The share answers the newest events up to a limit: one more page tells whether another follows.
    const events = await client.events(Math.min(500, page * limit + 1));
    const total = Math.min(events.length, page * limit) + (events.length > page * limit ? 1 : 0);
    return {
      data: events.slice((page - 1) * limit, page * limit),
      total,
      page,
      totalPages: Math.ceil(total / limit),
    };
  }
  const { CyberiaContentLifecycleEvent } = runtimeOf(options);
  const [data, total] = await Promise.all([
    CyberiaContentLifecycleEvent.find({ cycleId })
      .sort({ seq: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    CyberiaContentLifecycleEvent.countDocuments({ cycleId }),
  ]);
  return { data, total, page, totalPages: Math.ceil(total / limit) };
}
