/**
 * The runtime of the worlds the database holds: what each game server process loads, derived on each
 * read from the registry. A world version is the digest of everything a game server loads for one
 * world (`worldVersion`); each process reports the version it runs, and the registry orders its
 * reports by `seq`. Nothing here is stored: the registry is the one authority for the processes.
 *
 * | Process status     | the process                                                              |
 * | ------------------ | ------------------------------------------------------------------------ |
 * | `ready`            | reports in time, takes sessions and runs the version its world must run  |
 * | `draining`         | keeps its players and takes no new session; it ends once they leave      |
 * | `reload-requested` | owes a reload it has not seen: it has not reported since the request     |
 * | `reload-pending`   | reported since the request, with no outcome of it yet                    |
 * | `reload-failed`    | reported that the last reload request failed                             |
 * | `outdated`         | runs another version, with no request open                               |
 * | `unverifiable`     | reports no world version: its build is older than this contract          |
 * | `stale`            | its last report is older than the registry TTL: it serves nobody         |
 *
 * | World status       | its processes                                                            |
 * | ------------------ | ------------------------------------------------------------------------ |
 * | `awaiting-boot`    | none: the next process that starts loads the world as the database holds |
 * | `ready`            | every live process is ready                                              |
 * | `partial`          | some live processes are ready                                            |
 * | `reload-requested` | none is ready, and a request waits to be seen                            |
 * | `reload-pending`   | none is ready, and a request waits for its outcome                       |
 * | `loaded`           | none is ready, and each live process runs the version: all drain         |
 * | `degraded`         | none is ready, and a process failed, is outdated or unverifiable         |
 * | `stale`            | every process stopped reporting                                          |
 *
 * A process is never ready by a request, a URL or another replica: only its own report counts. A
 * world takes new sessions only through a ready process.
 *
 * @module src/projects/cyberia/runtime/world-convergence.js
 * @namespace CyberiaWorldConvergence
 */
import {
  SERVER_REPORT_SECONDS,
  SERVER_TTL_SECONDS,
} from '../../../api/cyberia-server-registry/cyberia-server-registry.model.js';
import {
  liveServers,
  registeredServers,
  requestReload,
} from '../../../api/cyberia-server-registry/cyberia-server-registry.service.js';
import { LISTED_STATUS } from '../../../client/components/cyberia/SharedDefaultsCyberia.js';
import { getInstanceModels, worldVersion } from '../instance/world-data.js';

/**
 * How long a request waits for the report of its outcome: three report intervals and a world rebuild.
 * A request older than this may be asked again.
 * @constant {number}
 * @memberof CyberiaWorldConvergence
 */
export const RELOAD_WAIT_MS = (SERVER_REPORT_SECONDS * 3 + 60) * 1000;

/** The process statuses a reload request may change. */
const REQUESTABLE = Object.freeze(['outdated', 'reload-failed']);
/** The process statuses of an open request. */
const REQUESTED = Object.freeze(['reload-requested', 'reload-pending']);

const byServer = (a, b) => a.instanceCode.localeCompare(b.instanceCode) || a.serverId.localeCompare(b.serverId);

/**
 * The world version each instance loads now; '' for an instance the database lacks.
 * @param {Object} options - The API context.
 * @param {string[]} instanceCodes
 * @returns {Promise<Object<string,string>>}
 * @memberof CyberiaWorldConvergence
 */
export async function worldVersions(options, instanceCodes) {
  const models = getInstanceModels(options);
  const versions = {};
  for (const code of instanceCodes) versions[code] = await worldVersion(models, code, options).catch(() => '');
  return versions;
}

/**
 * The status of one process against the version its world must run.
 * @param {Object} server - A registry document: `state`, `worldVersion`, `reload`, `reloaded`, `lastSeen`.
 * @param {string} expected - The version its world must run.
 * @param {Date} [now]
 * @returns {string} A process status of this module.
 * @memberof CyberiaWorldConvergence
 */
export function processStatus(server, expected, now = new Date()) {
  if (now - new Date(server.lastSeen) > SERVER_TTL_SECONDS * 1000) return 'stale';
  if (server.state === 'draining') return 'draining';
  if (!server.worldVersion) return 'unverifiable';
  if (server.worldVersion === expected) return 'ready';
  const asked = server.reload?.id;
  if (!asked) return 'outdated';
  if (server.reloaded?.id === asked) return server.reloaded.ok ? 'outdated' : 'reload-failed';
  return new Date(server.lastSeen) >= new Date(server.reload.requestedAt) ? 'reload-pending' : 'reload-requested';
}

/**
 * The status of a world from the statuses of its processes.
 * @param {Array<{status:string, current:boolean}>} processes
 * @returns {string} A world status of this module.
 * @memberof CyberiaWorldConvergence
 */
export function worldStatus(processes) {
  if (processes.length === 0) return 'awaiting-boot';
  const live = processes.filter(({ status }) => status !== 'stale');
  if (live.length === 0) return 'stale';
  const ready = live.filter(({ status }) => status === 'ready').length;
  if (ready === live.length) return 'ready';
  if (ready > 0) return 'partial';
  if (live.some(({ status }) => status === 'reload-pending')) return 'reload-pending';
  if (live.some(({ status }) => status === 'reload-requested')) return 'reload-requested';
  return live.every(({ current }) => current) ? 'loaded' : 'degraded';
}

/**
 * The runtime of several worlds: one status for all, `not-required` for none, `partial` when they differ.
 * @param {Array<{status:string}>} worlds
 * @returns {string}
 * @memberof CyberiaWorldConvergence
 */
export function runtimeStatus(worlds) {
  if (worlds.length === 0) return 'not-required';
  const [first] = worlds;
  return worlds.every(({ status }) => status === first.status) ? first.status : 'partial';
}

/** One logical endpoint: the processes behind one public URL, each counted by its status. */
const endpointOf = (url, processes) => {
  const live = processes.filter(({ status }) => status !== 'stale');
  return {
    url,
    processes: processes.length,
    ready: live.filter(({ status }) => status === 'ready').length,
    draining: live.filter(({ status }) => status === 'draining').length,
    stale: processes.length - live.length,
    converged: live.filter(({ status }) => status !== 'draining').every(({ current }) => current),
  };
};

/**
 * The runtime of each world against the version it must run: each process with its status in server
 * order, each logical endpoint, the world status, whether it is listed and whether it takes new sessions.
 * @param {Object} params
 * @param {Object} params.options - The API context.
 * @param {Object<string,string>} params.versions - The version each world must run.
 * @param {Date} [params.now]
 * @returns {Promise<Object[]>} Each `{ code, expected, status, listed, available, processes, endpoints }`.
 * @memberof CyberiaWorldConvergence
 */
export async function worldRuntime({ options, versions, now = new Date() }) {
  const codes = Object.keys(versions);
  if (codes.length === 0) return [];
  const [servers, listed] = await Promise.all([
    registeredServers(options, { instanceCodes: codes }),
    getInstanceModels(options)
      .CyberiaInstance.find({ code: { $in: codes }, status: LISTED_STATUS }, { code: 1 })
      .lean(),
  ]);
  return codes.map((code) => {
    const expected = versions[code];
    const processes = servers
      .filter(({ instanceCode }) => instanceCode === code)
      .sort(byServer)
      .map((server) => ({
        serverId: server.serverId,
        url: server.url,
        name: server.name ?? '',
        state: server.state,
        seq: server.seq,
        build: server.build ?? '',
        releaseId: server.releaseId ?? '',
        worldVersion: server.worldVersion ?? '',
        current: Boolean(server.worldVersion) && server.worldVersion === expected,
        status: processStatus(server, expected, now),
        reload: server.reload ?? null,
        reloaded: server.reloaded ?? null,
        startedAt: server.startedAt,
        lastSeen: server.lastSeen,
      }));
    const urls = [...new Set(processes.map(({ url }) => url))].sort();
    return {
      code,
      expected,
      status: worldStatus(processes),
      listed: listed.some((instance) => instance.code === code),
      available: processes.some(({ status }) => status === 'ready'),
      processes,
      endpoints: urls.map((url) =>
        endpointOf(
          url,
          processes.filter((process) => process.url === url),
        ),
      ),
    };
  });
}

/** The attempt of a request id of a generation: `<generation>:<attempt>`, 0 for another generation. */
const attemptOf = (id, generation) =>
  String(id ?? '').startsWith(`${generation}:`) ? Number(String(id).slice(generation.length + 1)) || 0 : 0;

/**
 * Asks each live process that runs another version than its world must run for a reload: an outdated
 * one, one whose last reload failed, and one whose request waited longer than {@link RELOAD_WAIT_MS}.
 * A draining process and an open request are never asked, so a second call asks nothing twice. Each
 * request id is `<generation>:<attempt>`.
 * @param {Object} params
 * @param {Object} params.options - The API context.
 * @param {Object<string,string>} params.versions - The version each world must run.
 * @param {string} params.generation - The id of the generation, such as a publication.
 * @param {string} params.requestedBy
 * @param {Date} [params.now]
 * @returns {Promise<Array<{serverId:string, instanceCode:string, id:string}>>} The processes asked, in server order.
 * @memberof CyberiaWorldConvergence
 */
export async function requestWorldReloads({ options, versions, generation, requestedBy, now = new Date() }) {
  const codes = Object.keys(versions);
  const live = codes.length > 0 ? await liveServers(options, { instanceCodes: codes }) : [];
  const asks = new Map();
  for (const server of live) {
    const status = processStatus(server, versions[server.instanceCode], now);
    const late = REQUESTED.includes(status) && now - new Date(server.reload.requestedAt) > RELOAD_WAIT_MS;
    if (!REQUESTABLE.includes(status) && !late) continue;
    const id = `${generation}:${attemptOf(server.reload?.id, generation) + 1}`;
    asks.set(id, [...(asks.get(id) ?? []), server]);
  }
  const requested = [];
  for (const [id, servers] of asks) {
    const asked = await requestReload(
      { serverIds: servers.map(({ serverId }) => serverId), id, mode: 'full', requestedBy },
      options,
    );
    for (const { serverId, instanceCode } of servers)
      if (asked.includes(serverId)) requested.push({ serverId, instanceCode, id });
  }
  return requested.sort(byServer);
}
