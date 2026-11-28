/**
 * The runtime of the last publication of a saga workflow: whether the game servers of each world it
 * changed run what the database holds now. Content publication and runtime convergence are separate:
 * this view never changes the publication, and a world with no game server is `awaiting-boot`, not a
 * failure. Every status comes from the registry on each read ({@link worldRuntime}).
 *
 * The version a process must run is the one the database gives now: the version a process that boots
 * loads. A world that changed after the publication says so (`changed`). Each world, and the whole
 * publication, has one runtime state (`SAGA_RUNTIME_STATES`): a process counts as reloaded only by its
 * own report of that version, never by a request.
 *
 * @module src/projects/cyberia/saga/saga-runtime.js
 * @namespace CyberiaSagaRuntime
 */
import { requestWorldReloads, runtimeStatus, worldRuntime, worldVersions } from '../runtime/world-convergence.js';
import { historyEntry } from './saga-workflow.js';

const httpError = (status, message) => Object.assign(new Error(message), { status, expected: true });

/**
 * The publication of a workflow once it made the saga stable, with the worlds its runtime covers: the
 * ones its reload step recorded, else the ones its impact plan reloads and the world it lists.
 */
async function publishedRun({ CyberiaSagaWorkflow }, id) {
  const workflow = await CyberiaSagaWorkflow.findById(id, { publicationRun: 1 })
    .lean()
    .catch(() => null);
  if (!workflow) throw httpError(404, `Saga workflow ${id} not found`);
  const run = workflow.publicationRun;
  const step = (kind) => run?.steps.find((entry) => entry.kind === kind) ?? null;
  if (step('stable')?.status !== 'done') return null;
  const reload = step('reload')?.output ?? null;
  const preflight = step('preflight').output;
  const recorded =
    reload?.versions ??
    Object.fromEntries([...new Set([...preflight.impact.runtime, ...preflight.listing])].map((code) => [code, '']));
  return { run, stable: step('stable').output.stable, requested: Boolean(reload?.versions), recorded };
}

/** The runtime states from the most urgent to the calmest: the state of several worlds is the first one any holds. */
const URGENCY = Object.freeze([
  'reload-failed',
  'stale',
  'reload-requested',
  'not-requested',
  'awaiting-boot',
  'reloaded',
]);

/**
 * The runtime state of one world from its processes ({@link worldRuntime}): `awaiting-boot` when no
 * live process takes sessions, `stale` when every process stopped reporting, `reload-failed`,
 * `reloaded` when every serving process reports the published version, `reload-requested` while a
 * request waits for its outcome, else `not-requested`. A draining process never counts as serving.
 * @param {Array<{status:string}>} processes
 * @returns {string} A key of `SAGA_RUNTIME_STATES`.
 * @memberof CyberiaSagaRuntime
 */
export function worldConvergence(processes) {
  if (processes.length === 0) return 'awaiting-boot';
  const live = processes.filter(({ status }) => status !== 'stale');
  if (live.length === 0) return 'stale';
  const serving = live.filter(({ status }) => status !== 'draining');
  if (serving.length === 0) return 'awaiting-boot';
  if (serving.some(({ status }) => status === 'reload-failed')) return 'reload-failed';
  if (serving.every(({ status }) => status === 'ready')) return 'reloaded';
  if (serving.some(({ status }) => ['reload-requested', 'reload-pending'].includes(status))) return 'reload-requested';
  return 'not-requested';
}

/**
 * The runtime state of a publication: the most urgent state of its worlds, `not-required` for none.
 * @param {string[]} states - The state of each world.
 * @returns {string} A key of `SAGA_RUNTIME_STATES`.
 * @memberof CyberiaSagaRuntime
 */
export const publicationConvergence = (states) =>
  states.length === 0 ? 'not-required' : URGENCY.find((state) => states.includes(state));

/** The version each world of a publication must run: the one the database gives now. */
async function currentVersions(options, recorded) {
  const current = await worldVersions(options, Object.keys(recorded));
  return Object.fromEntries(Object.entries(current).filter(([, version]) => version));
}

/**
 * The runtime of the last publication of a workflow.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id
 * @param {Object} params.options - The API context.
 * @param {Date} [params.now]
 * @returns {Promise<Object|null>} `publicationId`, `revision`, `world`, `content`, `status` and each
 *   world with its processes and endpoints; null before a publication made the saga stable.
 * @memberof CyberiaSagaRuntime
 */
export async function readRuntime({ models, id, options, now = new Date() }) {
  const published = await publishedRun(models, id);
  if (!published) return null;
  const { run, stable, requested, recorded } = published;
  const worlds = (await worldRuntime({ options, versions: await currentVersions(options, recorded), now })).map(
    (world) => ({
      ...world,
      convergence: worldConvergence(world.processes),
      published: recorded[world.code],
      changed: Boolean(recorded[world.code]) && recorded[world.code] !== world.expected,
    }),
  );
  return {
    publicationId: run.id,
    revision: run.basis.revision,
    world: run.basis.world,
    content: { status: 'published', stable },
    requested,
    status: runtimeStatus(worlds),
    convergence: publicationConvergence(worlds.map(({ convergence }) => convergence)),
    worlds,
    checkedAt: now,
  };
}

/**
 * Asks each live game server of the worlds of the last publication that does not run the version of
 * its world again ({@link requestWorldReloads}). The content stays as published. A process with an
 * open request is not asked twice.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id
 * @param {string} params.actor
 * @param {Object} params.options - The API context.
 * @param {Date} [params.now]
 * @returns {Promise<Object>} {@link readRuntime}, with `asked`: the processes this call asked.
 * @throws {Error} 409 before a publication made the saga stable.
 * @memberof CyberiaSagaRuntime
 */
export async function reloadRuntime({ models, id, actor, options, now = new Date() }) {
  const published = await publishedRun(models, id);
  if (!published) throw httpError(409, 'Publish the saga first: a reload follows a stable publication');
  const asked = await requestWorldReloads({
    options,
    versions: await currentVersions(options, published.recorded),
    generation: published.run.id,
    requestedBy: actor,
    now,
  });
  if (asked.length > 0)
    await models.CyberiaSagaWorkflow.updateOne(
      { _id: id },
      {
        $push: {
          history: historyEntry(
            'runtime.reload',
            actor,
            asked.map(({ serverId, id: request }) => `${serverId} ${request}`).join(', '),
            now,
          ),
        },
      },
    );
  return { ...(await readRuntime({ models, id, options, now })), asked };
}
