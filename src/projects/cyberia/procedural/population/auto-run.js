/**
 * The automatic run of a map population: one optional, durable and observable execution of the map
 * population workflow. A moderator starts it, watches it, pauses it, edits, resumes it or stops it.
 * It runs the same domain operations a moderator runs by hand, on the drafts of the population, and
 * ends in `ready_for_review`: it never publishes.
 *
 * ```text
 * queued → planning → running → ready_for_review
 *                     ⇅      ↘ waiting_for_human → running
 *                   paused   ↘ failed | cancelled
 * ```
 *
 * The plan is a list of steps ({@link planSteps}): the analysis, the artwork of each item, the
 * entity-type defaults, the reconciliation of the placements the draft holds, the Map Fill, the
 * placement passes, the composition validation and the runtime audit. The worker of the Procedural Engine advances one operation of a run per tick under a
 * lease, and records the step before it releases the lease. A worker that stops loses the lease; the
 * next one continues from the last recorded step. A pause or a stop is a request the worker applies at
 * its next checkpoint, after the operation that runs.
 *
 * Each step reconciles what is stored with what the map needs: an item that is ready, a covered grid
 * or a composition count met asks for no work. Before each step the run compares the population,
 * draft and map revisions with the ones it recorded after its own last write. A change it did not
 * make plans the run again from what is stored, so it never continues on a stale snapshot, and a
 * completed step does no work twice. Every write of an operation keeps its own revision check, so the
 * run never overwrites a newer human edit.
 *
 * Each event goes to the audit trail with the run id and its sequence: the history a client reads
 * after the last sequence it holds.
 *
 * @module src/projects/cyberia/procedural/population/auto-run.js
 * @namespace CyberiaAutoRun
 */
import { randomUUID } from 'node:crypto';
import { loggerFactory } from '../../../../server/ops/logger.js';
import { AUTO_RUN_ACTOR } from '../../../../api/cyberia-procedural-audit/cyberia-procedural-audit.model.js';
import { POPULATION_VERSION } from '../../../../api/cyberia-procedural-population/cyberia-procedural-population.model.js';
import { resolveEntityDefaultBuild } from '../../../../api/cyberia-server-defaults/cyberia-server-defaults.js';
import {
  AUTO_RUN_ACTIVE as ACTIVE,
  AUTO_RUN_HOLDS,
  ENTITY_TYPES,
  SELECTABLE_ENTITY_BEHAVIORS,
  fallbackText,
} from '../../../../client/components/cyberia/SharedDefaultsCyberia.js';
import { entityKey, trackComposition } from '../../../../client/components/cyberia/MapPlacementCyberia.js';
import { contentArtifact } from '../../content/content-artifact.js';
import { mapContext } from '../../content/foundation-context.js';
import { deriveSeed } from '../core/seed.js';
import { recordAudit, requestError } from '../engine.js';
import { referencePools } from '../fallback.js';
import { MAX_GENERATIONS, POLICY_VERSION, itemDecision, planFingerprint, planSteps } from './auto-run-planner.js';
import { compositionProblems, floorOf, portalItemsOf } from './composition-contract.js';
import { mapIntegrity } from './map-integrity.js';
import { derivedDefault, saveDefault, workspaceOf } from './defaults.js';
import {
  MAP_LIMIT,
  MAP_MINIMUM,
  PLACEMENT_PASSES,
  PLANNER_VERSION,
  PORTAL_MINIMUM,
  entityColor,
  floorCoverage,
  footprintOf,
  missingTiles,
  planPass,
  reconcile,
  reconcileFloors,
  withFloors,
} from './placement-planner.js';
import {
  STILL_OPEN,
  autoRunView,
  capabilitiesNow,
  closedReason,
  findPopulation,
  getDraft,
  liveMap,
  only,
  openPopulation,
  populationView,
  runsOf,
  saveDraft,
  stopJob,
  targetsOf,
  updateTarget,
} from './population.js';
import { preflight } from './publication.js';
import { resolutionsOf } from './resolution.js';
import { fallbackTarget, generateTarget, retryEntry, selectEntry, targetResults } from './results.js';
import { workingInstances } from './working-graph.js';

const logger = loggerFactory(import.meta);

/** How long a claim holds a run before another worker may take it. */
const LEASE_MS = 2 * 60 * 1000;
/** The tries of a step that meets a transient failure before the run fails. */
const MAX_ATTEMPTS = 3;
/** The wait before the next try of a step, doubled each try. */
const BACKOFF_MS = 5000;
/** The plans in a row with no step done before the run asks a human. */
const MAX_REPLANS = 20;
/** The wait before an artwork step looks at the generation it waits for again. */
const AWAIT_MS = 3000;
/** The wait before an artwork step asks again for a new item id another population reserved. */
const RESERVATION_RETRY_MS = 30 * 1000;
/** How long an artwork step waits for a reservation before it asks a human. */
const RESERVATION_WAIT_MS = 10 * 60 * 1000;
/** The most events one read answers. */
const EVENT_PAGE = 200;
/** The portal modes whose target cell is a portal entity of the target map. */
const PORTAL_TARGETS = Object.freeze(['inter-portal', 'intra-portal']);
/** The entity types whose behavior a moderator chooses in a default. */
const BEHAVIOR_TYPES = new Set(SELECTABLE_ENTITY_BEHAVIORS.map(({ entityType }) => entityType));

const messageOf = (error) => String(error?.message ?? error);
const finding = (level, message, ref = '') => ({ level, message, ref });

// ── Reads ─────────────────────────────────────────────────────────────────

/** The composition of a population: the one it froze from a saga revision, else the served artifact's. */
function compositionEntries({ mapCode, context }, entities) {
  if (context.composition) return trackComposition(context.composition, entities);
  let artifact;
  try {
    artifact = contentArtifact();
  } catch {
    return [];
  }
  return mapContext({ code: mapCode, map: { entities } }, artifact.context).composition;
}

/**
 * The composition of the map of a population tracked against the entities of its draft: each entry
 * with its entity, its role (the kind of its definition), how many the composition asks for and how
 * many the draft places. Empty where no content defines the map.
 */
const compositionOf = (population, entities) =>
  compositionEntries(population, entities).map(({ id, name, entity, count, placed }) => ({
    id,
    name,
    role: id.slice(0, id.indexOf('.')),
    key: entityKey(entity),
    entity,
    count,
    placed,
  }));

/** Whether a saga defines the map of a population: it froze its composition, or the served content names a saga as its source. */
function sagaMap({ mapCode, context }) {
  if (context.composition) return true;
  try {
    const source = contentArtifact().context.sources[`map.${mapCode}`];
    return Boolean(source) && source !== 'foundation';
  } catch {
    return false;
  }
}

/** The cells across and down of a grid. */
const sizeOf = ({ gridX, gridY }) => ({ gridX, gridY });

/**
 * The requirements of the placement passes on the placements of a draft: each composition entry with
 * its footprint, and the portal item a map whose composition names no portal takes for its minimum.
 */
function requirementsOf(population, entities, targets) {
  const composition = compositionOf(population, entities);
  const items = composition.some(({ entity }) => entity.entityType === ENTITY_TYPES.portal)
    ? null
    : portalItemsOf(entities, targets);
  const portal = items && { entityType: ENTITY_TYPES.portal, objectLayerItemIds: items };
  return [
    ...composition,
    ...(portal
      ? [
          {
            id: '',
            name: items.join(', '),
            role: ENTITY_TYPES.portal,
            key: entityKey(portal),
            entity: portal,
            count: 0,
            placed: entities.filter((entity) => entityKey(entity) === entityKey(portal)).length,
          },
        ]
      : []),
  ].map((entry) => ({ ...entry, footprint: footprintOf(entry.entity, entities) }));
}

/** The run events that record the cells an automatic run placed an entity on. */
const PLACING_EVENTS = Object.freeze(['map.fill.completed', 'placement.completed', 'placement.reconciled']);

/**
 * Where each placement of a draft comes from ({@link PROVENANCES}): one with the type, cell and
 * footprint of a placement of the live map is stored, even with other items; one an automatic run of
 * the population recorded at its cell is generated; any other is a moderator's.
 */
async function provenanceOf(models, population, entities) {
  const [map, records] = await Promise.all([
    liveMap(models, population.mapCode, population),
    models.CyberiaProceduralAudit.find(
      { populationId: population._id, action: { $in: PLACING_EVENTS }, 'detail.cells.0': { $exists: true } },
      { 'detail.cells': 1 },
    ).lean(),
  ]);
  const spotOf = ({ entityType, initCellX, initCellY, dimX, dimY }) =>
    `${entityType}@${initCellX},${initCellY}:${dimX}x${dimY}`;
  const stored = new Map();
  for (const entity of map.entities) stored.set(spotOf(entity), (stored.get(spotOf(entity)) ?? 0) + 1);
  const generated = new Set(
    records.flatMap(({ detail }) => detail.cells.map(({ key, cellX, cellY }) => `${key}@${cellX},${cellY}`)),
  );
  return entities.map((entity) => {
    const left = stored.get(spotOf(entity)) ?? 0;
    if (left > 0) {
      stored.set(spotOf(entity), left - 1);
      return 'stored';
    }
    return generated.has(`${entityKey(entity)}@${entity.initCellX},${entity.initCellY}`) ? 'generated' : 'draft';
  });
}

/** The cell records of the placements a run made: what a later run reads as generated. */
const cellsOf = (entities) =>
  entities.map((entity) => ({ key: entityKey(entity), cellX: entity.initCellX, cellY: entity.initCellY }));

/**
 * The fixed cells of a map in the working graph: each portal cell a topology of an instance that lists
 * the map names on it, and the player spawn of such an instance. The planner invents none.
 */
export function anchorsOf(instances, mapCode) {
  const anchors = new Map();
  const add = (kind, cellX, cellY, ref) => {
    if (Number.isInteger(cellX) && Number.isInteger(cellY))
      anchors.set(`${kind}@${cellX},${cellY}`, { kind, cellX, cellY, ref });
  };
  for (const instance of instances.values()) {
    if (!(instance.cyberiaMapCodes ?? []).includes(mapCode)) continue;
    for (const portal of instance.portals ?? []) {
      if (portal.sourceMapCode === mapCode)
        add('portal', portal.sourceCellX, portal.sourceCellY, `${instance.code}: portal to ${portal.targetMapCode}`);
      if (portal.targetMapCode === mapCode && PORTAL_TARGETS.includes(portal.portalMode))
        add('portal', portal.targetCellX, portal.targetCellY, `${instance.code}: portal from ${portal.sourceMapCode}`);
    }
    const spawn = instance.playerSpawn;
    if (spawn?.sourceMapCode === mapCode && !spawn.random)
      add('spawn', spawn.sourceCellX, spawn.sourceCellY, `${instance.code}: player spawn`);
  }
  return [...anchors.values()].sort((left, right) => left.cellY - right.cellY || left.cellX - right.cellX);
}

/** The anchors of the map of a population in its working graph. */
const mapAnchors = async (models, population) =>
  anchorsOf((await workingInstances(models, population)).instances, population.mapCode);

/** The revisions a run compares: the population, its map draft and the live map. */
async function basisOf(models, populationId) {
  const population = await models.CyberiaProceduralPopulation.findById(populationId, {
    revision: 1,
    mapCode: 1,
    'draft.revision': 1,
    'context.map': 1,
  }).lean();
  const map = await models.CyberiaMap.findOne({ code: population.mapCode }, { revision: 1 }).lean();
  return {
    populationRevision: population.revision,
    draftRevision: population.draft?.revision ?? 0,
    mapRevision: map?.revision ?? (population.context.map.draft ? population.context.map.revision : 0),
  };
}

const sameBasis = (left, right) =>
  Boolean(left) &&
  left.populationRevision === right.populationRevision &&
  left.draftRevision === right.draftRevision &&
  left.mapRevision === right.mapRevision;

// ── Run record and events ─────────────────────────────────────────────────

/** Records one event of a run in the audit trail at its sequence. */
const recordEvent = (
  models,
  population,
  runId,
  sequence,
  { action, actor = AUTO_RUN_ACTOR, itemId = '', reason = '', detail = null },
) => recordAudit(models, { action, actor, populationId: population._id, itemId, runId, sequence, reason, detail });

/**
 * Appends an event of a moderator request to the audit trail, at the next sequence of the run.
 * @param {Object} models
 * @param {Object} population
 * @param {string} runId
 * @param {{action:string,actor?:string,itemId?:string,reason?:string,detail?:Object}} event
 * @returns {Promise<void>}
 */
async function emit(models, population, runId, event) {
  const counted = await models.CyberiaProceduralPopulation.findOneAndUpdate(
    { _id: population._id, 'autoRun.id': runId },
    { $inc: { 'autoRun.sequence': 1 } },
    { projection: { 'autoRun.sequence': 1 }, returnDocument: 'after', timestamps: false },
  ).lean();
  if (counted) await recordEvent(models, population, runId, counted.autoRun.sequence, event);
}

/**
 * Writes fields of a run the worker still holds, and takes the sequences of its events in the same
 * write, so a reader that sees the fields also sees the sequence of each event; then records the
 * events. Answers whether the worker held the run.
 * @param {{models:Object,population:Object,holder:string}} context
 * @param {Object} fields - `autoRun` fields.
 * @param {Object[]} [events]
 * @returns {Promise<boolean>}
 */
async function commit({ models, population, holder }, fields, events = []) {
  const { id } = population.autoRun;
  const written = await models.CyberiaProceduralPopulation.findOneAndUpdate(
    { _id: population._id, 'autoRun.id': id, 'autoRun.lease.holder': holder },
    {
      $set: Object.fromEntries(Object.entries(fields).map(([key, value]) => [`autoRun.${key}`, value])),
      ...(events.length > 0 && { $inc: { 'autoRun.sequence': events.length } }),
    },
    { projection: { 'autoRun.sequence': 1 }, returnDocument: 'after', timestamps: false },
  ).lean();
  if (!written) return false;
  const first = written.autoRun.sequence - events.length + 1;
  for (const [at, event] of events.entries()) await recordEvent(models, population, id, first + at, event);
  return true;
}

/** The view of the run of a population, read again. */
const runOf = async (models, id) => autoRunView((await findPopulation(models, id)).autoRun ?? null);

/**
 * Whether the run of a population ended on what the population holds now, under the placement rules
 * and the item policy of today. A population or draft that changed after the run, or a run of older
 * rules, is outdated: its outcome no longer describes the map.
 * @param {{revision:number,draft:Object|null,autoRun:Object|null}} population - A lean population.
 * @returns {boolean}
 * @memberof CyberiaAutoRun
 */
export const isRunCurrent = ({ revision, draft, autoRun }) =>
  autoRun?.status === 'ready_for_review' &&
  Boolean(autoRun.summary?.outcome) &&
  autoRun.plannerVersion === PLANNER_VERSION &&
  autoRun.policyVersion === POLICY_VERSION &&
  autoRun.basis?.populationRevision === revision &&
  autoRun.basis?.draftRevision === (draft?.revision ?? 0);

// ── Moderator requests ────────────────────────────────────────────────────

/**
 * Starts an automatic run of a population at the revision the moderator saw, or answers the run that
 * holds it: a request repeated while a run holds the population starts nothing new.
 * @param {Object} params
 * @param {Object} params.models - {@link populationModels}.
 * @param {string} params.id
 * @param {string} params.actor
 * @param {{revision:number}} params.body
 * @param {Date} [params.now]
 * @returns {Promise<Object>} {@link autoRunView}.
 * @throws {Error} 400 with no revision; 404 for an unknown population; 409 for a closed population,
 *   a publication that runs, or a population that changed since the moderator read it.
 * @memberof CyberiaAutoRun
 */
export async function startAutoRun({ models, id, actor, body, now = new Date() }) {
  const { revision } = only(body, ['revision'], 'An automatic run');
  if (!Number.isInteger(revision)) throw requestError('An automatic run names the population revision it starts from');
  const population = await openPopulation(models, id);
  if (AUTO_RUN_HOLDS.includes(population.autoRun?.status)) return autoRunView(population.autoRun);
  if (population.revision !== revision)
    throw requestError(`The population is at revision ${population.revision}, not ${revision}: review it again`, 409);
  const run = {
    id: randomUUID(),
    status: 'queued',
    requestedBy: actor,
    requestedAt: now,
    seed: deriveSeed(population.rootSeed, 'auto-run'),
    plannerVersion: PLANNER_VERSION,
    policyVersion: POLICY_VERSION,
  };
  const started = await models.CyberiaProceduralPopulation.updateOne(
    {
      _id: population._id,
      revision,
      $and: [STILL_OPEN, { $or: [{ autoRun: null }, { 'autoRun.status': { $nin: AUTO_RUN_HOLDS } }] }],
    },
    { $set: { autoRun: run } },
    { timestamps: false },
  );
  if (!started.matchedCount) {
    const again = await findPopulation(models, id);
    if (AUTO_RUN_HOLDS.includes(again.autoRun?.status)) return autoRunView(again.autoRun);
    throw requestError('The population changed meanwhile: review it again', 409);
  }
  await emit(models, population, run.id, {
    action: 'run.started',
    actor,
    reason: `Started from population revision ${revision}`,
  });
  return await runOf(models, id);
}

/**
 * Asks the run of a population to pause: the worker pauses it after the operation that runs.
 * @param {Object} params
 * @param {Object} params.models
 * @param {string} params.id
 * @param {string} params.actor
 * @param {Date} [params.now]
 * @returns {Promise<Object>} {@link autoRunView}.
 * @throws {Error} 409 when no run is active.
 * @memberof CyberiaAutoRun
 */
export async function pauseAutoRun({ models, id, actor, now = new Date() }) {
  const population = await findPopulation(models, id);
  const run = population.autoRun;
  if (!ACTIVE.includes(run?.status)) throw requestError('No automatic run of this population runs', 409);
  await models.CyberiaProceduralPopulation.updateOne(
    { _id: population._id, 'autoRun.id': run.id, 'autoRun.status': { $in: ACTIVE }, 'autoRun.request': null },
    { $set: { 'autoRun.request': { action: 'pause', by: actor, at: now } } },
    { timestamps: false },
  );
  return await runOf(models, id);
}

/**
 * Resumes a paused run, or a run that waits for a human, from its last recorded step; the worker
 * compares the revisions first and plans again when they changed. Every step that waits for a human
 * runs again. `skip` continues without the step the run waits on: the step is skipped with the
 * moderator's name and its findings stay. A required step is never skipped. A resume before the
 * worker applied a pause takes the pause back.
 * @param {Object} params
 * @param {Object} params.models
 * @param {string} params.id
 * @param {string} params.actor
 * @param {{skip?:boolean}} [params.body]
 * @returns {Promise<Object>} {@link autoRunView}.
 * @throws {Error} 400 for a skip of a run that waits for nobody; 409 for a closed population, a run
 *   that stops, no run to resume, or a skip of a required step.
 * @memberof CyberiaAutoRun
 */
export async function resumeAutoRun({ models, id, actor, body = {} }) {
  const { skip = false } = only(body, ['skip'], 'A resume');
  if (typeof skip !== 'boolean') throw requestError('skip is true or false');
  const population = await openPopulation(models, id);
  const run = population.autoRun;
  if (run?.request?.action === 'stop') throw requestError('The run stops', 409);
  if (ACTIVE.includes(run?.status) && run.request?.action === 'pause') {
    await models.CyberiaProceduralPopulation.updateOne(
      { _id: population._id, 'autoRun.id': run.id, 'autoRun.request.action': 'pause' },
      { $set: { 'autoRun.request': null } },
      { timestamps: false },
    );
    return await runOf(models, id);
  }
  if (!['paused', 'waiting_for_human'].includes(run?.status))
    throw requestError('Only a paused run, or a run that waits for a human, resumes', 409);
  if (skip && run.status !== 'waiting_for_human') throw requestError('Only a step that waits for a human is skipped');
  const waiting = run.waiting?.stepId;
  const held = run.steps.find(({ id: stepId }) => stepId === waiting);
  if (skip && held?.required)
    throw requestError(`${held.title} holds a mandatory map requirement: fix it, then resume`, 409);
  const steps = run.steps.map((step) =>
    skip && step.id === waiting
      ? { ...step, status: 'skipped', skippedBy: actor, finishedAt: new Date() }
      : step.id === waiting || step.status === 'blocked'
        ? { ...step, status: 'pending' }
        : step,
  );
  const resumed = await models.CyberiaProceduralPopulation.updateOne(
    { _id: population._id, 'autoRun.id': run.id, 'autoRun.status': run.status, 'autoRun.request': null },
    { $set: { 'autoRun.status': 'running', 'autoRun.waiting': null, 'autoRun.steps': steps, 'autoRun.replans': 0 } },
    { timestamps: false },
  );
  if (!resumed.matchedCount) throw requestError('The run changed meanwhile: read it again', 409);
  await emit(models, population, run.id, {
    action: 'run.resumed',
    actor,
    reason: skip ? `Continued without ${waiting}` : 'Resumed',
    detail: skip ? { skipped: waiting } : null,
  });
  return await runOf(models, id);
}

/**
 * Asks the run of a population to stop: the worker stops it after the operation that runs, stops the
 * generations it started that still run, and keeps every result, draft and audit record. A run that
 * ended answers as it is.
 * @param {Object} params
 * @param {Object} params.models
 * @param {string} params.id
 * @param {string} params.actor
 * @param {Date} [params.now]
 * @returns {Promise<Object|null>} {@link autoRunView}.
 * @memberof CyberiaAutoRun
 */
export async function stopAutoRun({ models, id, actor, now = new Date() }) {
  const population = await findPopulation(models, id);
  const run = population.autoRun;
  if (AUTO_RUN_HOLDS.includes(run?.status))
    await models.CyberiaProceduralPopulation.updateOne(
      { _id: population._id, 'autoRun.id': run.id, 'autoRun.status': { $in: AUTO_RUN_HOLDS } },
      { $set: { 'autoRun.request': { action: 'stop', by: actor, at: now } } },
      { timestamps: false },
    );
  return await runOf(models, id);
}

/**
 * The run of a population.
 * @param {Object} models
 * @param {string} id
 * @returns {Promise<Object|null>} {@link autoRunView}; null when it never ran.
 * @memberof CyberiaAutoRun
 */
export const getAutoRun = (models, id) => runOf(models, id);

/**
 * The events of a run after a sequence, in order, a bounded page at a time: the durable history a
 * client reads again after a reconnection, from the last sequence it holds. Without `runId`, the run
 * the population holds now.
 * @param {Object} models
 * @param {string} id
 * @param {{afterSequence?:string|number,runId?:string,limit?:string|number}} [query]
 * @returns {Promise<{runId:string,events:Object[],last:number,sequence:number,more:boolean}>} `last` is
 *   the sequence of the last event answered; `sequence` the last one the run recorded; `more` whether
 *   events after `last` wait for the next read.
 * @throws {Error} 400 for a cursor or a limit that is not a whole number.
 * @memberof CyberiaAutoRun
 */
export async function autoRunEvents(models, id, { afterSequence = 0, runId, limit = EVENT_PAGE } = {}) {
  const [from, size] = [Number(afterSequence), Math.min(Number(limit), EVENT_PAGE)];
  if (!Number.isInteger(from) || from < 0) throw requestError('afterSequence is a whole number');
  if (!Number.isInteger(size) || size < 1) throw requestError(`limit is a whole number from 1 to ${EVENT_PAGE}`);
  const population = await findPopulation(models, id);
  const run = runId ? String(runId) : (population.autoRun?.id ?? '');
  if (!run) return { runId: '', events: [], last: from, sequence: 0, more: false };
  const events = await models.CyberiaProceduralAudit.find(
    { populationId: population._id, runId: run, sequence: { $gt: from } },
    { action: 1, actor: 1, itemId: 1, sequence: 1, reason: 1, detail: 1, createdAt: 1 },
  )
    .sort({ sequence: 1 })
    .limit(size)
    .lean();
  const last = events.at(-1)?.sequence ?? from;
  const sequence = run === population.autoRun?.id ? population.autoRun.sequence : last;
  return { runId: run, events, last, sequence, more: events.length === size && last < sequence };
}

// ── Worker ────────────────────────────────────────────────────────────────

/**
 * Leases the next run the worker advances: an active run, or a held run a stop waits for, with no
 * live lease.
 * @param {Object} params
 * @param {Object} params.models
 * @param {string} params.holder
 * @param {Date} [params.now]
 * @param {Array} [params.exclude] - Populations this drain already advanced.
 * @returns {Promise<Object|null>} The leased population, or null.
 * @memberof CyberiaAutoRun
 */
export const claimAutoRun = ({ models, holder, now = new Date(), exclude = [] }) =>
  models.CyberiaProceduralPopulation.findOneAndUpdate(
    {
      _id: { $nin: exclude },
      version: POPULATION_VERSION,
      $and: [
        {
          $or: [
            { 'autoRun.status': { $in: ACTIVE } },
            { 'autoRun.status': { $in: AUTO_RUN_HOLDS }, 'autoRun.request.action': 'stop' },
          ],
        },
        { $or: [{ 'autoRun.lease': null }, { 'autoRun.lease.expiresAt': { $lt: now } }] },
      ],
    },
    { $set: { 'autoRun.lease': { holder, expiresAt: new Date(now.getTime() + LEASE_MS) } } },
    { returnDocument: 'after', timestamps: false },
  ).lean();

/**
 * Advances a leased run by one operation: it applies a stop or a pause, plans, plans again after a
 * change it did not make, runs the next step, or ends the run for review. The lease goes with the
 * write that records the operation.
 * @param {Object} params
 * @param {Object} params.models - {@link populationModels}.
 * @param {Object} params.population - A population whose run this worker leased.
 * @param {string} params.holder
 * @param {Object} params.options - The API context.
 * @param {Date} [params.now]
 * @returns {Promise<string>} The status of the run after the operation.
 * @memberof CyberiaAutoRun
 */
export async function advanceAutoRun({ models, population, holder, options, now = new Date() }) {
  const run = population.autoRun;
  const context = { models, population, run, holder, options, now };
  if (run.request?.action === 'stop')
    return await end(context, 'cancelled', {
      action: 'run.stopped',
      actor: run.request.by,
      reason: 'A moderator stopped the run',
    });
  const closed = closedReason(population);
  if (closed) return await end(context, 'cancelled', { action: 'run.stopped', reason: closed });
  if (run.request?.action === 'pause') {
    const paused = await commit(context, { status: 'paused', request: null, lease: null }, [
      { action: 'run.paused', actor: run.request.by, reason: 'Paused after the operation that ran' },
    ]);
    return paused ? 'paused' : run.status;
  }
  if (run.status !== 'running') return await plan(context, 'plan.completed');
  const current = await basisOf(models, population._id);
  if (!sameBasis(run.basis, current)) {
    if (run.replans >= MAX_REPLANS)
      return await hold(
        context,
        'analyze',
        'The population changes faster than the run plans: pause it, finish the edits, then resume',
      );
    return await plan(context, 'run.replanned');
  }
  const { index, hold: held } = nextStep(run.steps, now);
  if (held !== undefined) return await hold(context, run.steps[held].id, reasonOf(run.steps[held]));
  if (index === null) return await review(context);
  if (index < 0) {
    await commit(context, { lease: null });
    return run.status;
  }
  const step = run.steps[index];
  let outcome;
  try {
    outcome = await EXECUTORS[step.kind]({ ...context, step });
  } catch (error) {
    outcome = await failure(context, step, error);
  }
  return await record(context, index, outcome);
}

/** The statuses of a step the run still works on. */
const OPEN = Object.freeze(['pending', 'running']);

/** Why a blocked step waits: its last blocker. */
const reasonOf = (step) => step.findings.findLast(({ level }) => level === 'blocker')?.message ?? step.title;

/**
 * The step a run advances now. While artwork steps are open, the due one that waited longest, so
 * one item waits for its generation while the next one starts. Once no artwork step is open, an
 * artwork step that needs a human holds the run; else the first open step, when it is due. A step
 * waits until its `nextAttemptAt`.
 * @param {Object[]} steps
 * @param {Date} now
 * @returns {{index:number|null,hold?:number}} `index` -1 while every open step waits, null when none is
 *   open; `hold` the index of a step that waits for a human.
 */
function nextStep(steps, now) {
  const due = (step) => !step.nextAttemptAt || new Date(step.nextAttemptAt) <= now;
  const waited = (index) => (steps[index].nextAttemptAt ? new Date(steps[index].nextAttemptAt).getTime() : 0);
  const open = steps.flatMap((step, index) => (OPEN.includes(step.status) ? [index] : []));
  const artwork = open.filter((index) => steps[index].kind === 'artwork');
  if (artwork.length > 0)
    return {
      index: artwork.filter((index) => due(steps[index])).sort((left, right) => waited(left) - waited(right))[0] ?? -1,
    };
  const blocked = steps.findIndex((step) => step.kind === 'artwork' && step.status === 'blocked');
  if (blocked >= 0) return { index: -1, hold: blocked };
  if (open.length === 0) return { index: null };
  return { index: due(steps[open[0]]) ? open[0] : -1 };
}

/**
 * Advances every run that waits for the worker, one operation each.
 * @param {Object} params
 * @param {Object} params.models - {@link populationModels}.
 * @param {Object} params.options - The API context.
 * @param {string} params.holder
 * @returns {Promise<number>} Runs advanced.
 * @memberof CyberiaAutoRun
 */
export async function drainAutoRuns({ models, options, holder }) {
  const advanced = [];
  for (let population = await claimAutoRun({ models, holder }); population;) {
    advanced.push(population._id);
    try {
      await advanceAutoRun({ models, population, holder, options });
    } catch (error) {
      logger.warn(`Automatic run of population ${population._id} failed an operation: ${messageOf(error)}`);
      await commit({ models, population, holder }, { lease: null });
    }
    population = await claimAutoRun({ models, holder, exclude: advanced });
  }
  return advanced.length;
}

// ── Transitions ───────────────────────────────────────────────────────────

/**
 * Plans the run from what is stored: the analysis, with each problem of the composition contract
 * ({@link compositionProblems}) as a warning, then a step for each operation with its decision. A
 * step a moderator skipped stays skipped, and an artwork step keeps the runs it started and the
 * generations it counted, so the generation budget of an item holds across plans.
 */
async function plan({ models, population, run, holder, now }, action) {
  const [view, draft, anchors] = await Promise.all([
    populationView(models, population),
    getDraft(models, population._id),
    mapAnchors(models, population),
  ]);
  const composition = compositionOf(population, draft.entities);
  const previous = new Map((run.steps ?? []).map((step) => [step.id, step]));
  const pools = await referencePools(models, [...new Set(view.targets.map(({ itemType }) => itemType))]);
  const decided = await Promise.all(
    view.targets.map(async (target) => {
      const results = ['choose', 'failed'].includes(target.state)
        ? (await targetResults(models, population._id, target.itemId)).results
        : [];
      const generations = previous.get(`artwork:${target.itemId}`)?.output?.generations ?? 0;
      const references = pools.get(target.itemType);
      return { ...target, decision: itemDecision(target, { results, generations, references }) };
    }),
  );
  const missing = {};
  for (const { entity, count, placed } of composition)
    missing[entity.entityType] = (missing[entity.entityType] ?? 0) + Math.max(0, count - placed);
  const basis = await basisOf(models, population._id);
  const analysis = {
    map: { code: draft.mapCode, revision: draft.mapRevision, grid: draft.grid, placements: draft.entities.length },
    population: { id: String(population._id), revision: basis.populationRevision },
    draft: { revision: draft.revision, baseRevision: draft.baseRevision },
    items: decided.map(
      ({ itemId, itemType, stage, state, resolution, chosen, artwork, binding, selected, decision }) => ({
        itemId,
        itemType,
        stage,
        state,
        resolution,
        chosenBy: chosen?.by ?? '',
        artwork,
        binding: binding?.cid ?? null,
        selected: selected?.cid ?? null,
        decision: decision.action,
      }),
    ),
    composition: composition.map(({ key, name, count, placed }) => ({ key, name, count, placed })),
    anchors,
    biome: population.context.biome,
    palettes: population.context.palettes.length,
    contentDigest: population.context.contentDigest,
    seed: run.seed,
    plannerVersion: PLANNER_VERSION,
    policyVersion: POLICY_VERSION,
  };
  const contract =
    composition.length > 0
      ? compositionProblems({
          composition,
          entities: draft.entities,
          itemTypeOf: (itemId) => decided.find((target) => target.itemId === itemId)?.itemType ?? '',
          grid: draft.grid,
          anchors,
        })
      : [];
  const steps = planSteps({ targets: decided, missing }).map((step) => {
    const before = previous.get(step.id);
    if (step.id === 'analyze')
      return {
        ...step,
        status: 'done',
        startedAt: now,
        finishedAt: now,
        output: { ...analysis, contract },
        findings: contract.map(({ message, ref }) => finding('warning', message, ref)),
      };
    if (before?.status === 'skipped') return before;
    return { ...step, status: 'pending', output: step.kind === 'artwork' ? (before?.output ?? null) : null };
  });
  const fingerprint = planFingerprint({ seed: run.seed, basis, steps });
  const count = (decision) => decided.filter((target) => target.decision.action === decision).length;
  const planned = await commit(
    { models, population, holder },
    {
      status: 'running',
      startedAt: run.startedAt ?? now,
      steps,
      basis,
      fingerprint,
      replans: action === 'run.replanned' ? run.replans + 1 : 0,
      waiting: null,
      lease: null,
    },
    [
      {
        action,
        reason:
          action === 'run.replanned'
            ? 'The population, its draft or its map changed outside the run: the run planned again from what is stored'
            : `${steps.length} steps for ${decided.length} items and ${composition.length} composition entries`,
        detail: {
          fingerprint,
          basis,
          reuse: count('reuse'),
          generate: count('generate') + count('retry') + count('await'),
          mutate: count('mutate'),
          fallback: count('fallback'),
          select: count('select'),
          human: count('human'),
        },
      },
    ],
  );
  return planned ? 'running' : run.status;
}

/** Holds a run for a human at a step, with the reason. */
async function hold(context, stepId, reason) {
  const held = await commit(context, { status: 'waiting_for_human', waiting: { stepId, reason }, lease: null }, [
    { action: 'run.waiting_for_human', reason, detail: { stepId } },
  ]);
  return held ? 'waiting_for_human' : context.run.status;
}

/**
 * Ends a run: a stop also stops the generations of the run that still run, and keeps every result,
 * draft and record.
 */
async function end(context, status, event) {
  const { models, run, now } = context;
  const fields = { status, finishedAt: now, request: null, waiting: null, lease: null };
  if (!(await commit(context, fields, [event]))) return run.status;
  if (status === 'cancelled') {
    const jobs = run.steps.flatMap(({ output }) => output?.jobs ?? []);
    const active = await models.CyberiaProceduralJobItem.distinct('jobId', {
      jobId: { $in: jobs },
      status: { $in: ['queued', 'running', 'generated'] },
    });
    for (const jobId of active)
      await stopJob(models, jobId, {
        actor: event.actor ?? AUTO_RUN_ACTOR,
        reason: `Automatic run ${run.id} stopped`,
        now,
      });
  }
  return status;
}

const plural = (n, noun, many = `${noun}s`) => `${n} ${n === 1 ? noun : many}`;

/** The label of the first level a map does not meet. */
const UNMET = Object.freeze({
  content: 'Artwork incomplete',
  renderable: 'Not renderable',
  placement: 'Placement invalid',
  composition: 'Composition incomplete',
  runtime: 'Runtime checks fail',
});

/**
 * The readiness of a map at the end of a run, one level of {@link READINESS_LEVELS} at a time: each
 * met or not, its non-blocking warnings, and what decides it with explicit counts; and the label of
 * the map. A fallback render is valid artwork. A shortfall of a non-critical composition entry and
 * a map no instance runs yet are warnings. `checks` records that every machine check ended; `review`
 * is met only when every criterion before it is met. A run never publishes, so `production` waits for
 * a human.
 * @param {Object} params
 * @param {Object[]} params.targets - The targets of the population view.
 * @param {Array<{itemId:string}>} params.missing - The placed items that draw nothing ({@link getDraft}).
 * @param {Object[]} params.steps - The steps of the run.
 * @returns {{levels:Array<{id:string,met:boolean,warnings:number,detail:string}>,label:string,
 *   outcome:'ready'|'blocked'}}
 * @memberof CyberiaAutoRun
 */
export function readinessOf({ targets, missing, steps }) {
  const done = (kind) => steps.find((step) => step.kind === kind && step.status === 'done') ?? null;
  const list = (values) => [...new Set(values)].join(', ');
  const level = (id, met, detail, warnings = 0) => ({ id, met, warnings, detail });
  const [validate, defaults, audit] = ['validate', 'defaults', 'audit'].map(done);
  const ready = targets.filter(({ artwork }) => artwork.cid);
  const fallbacks = targets.filter(({ artwork }) => artwork.source === 'fallback').length;
  const bare = targets.filter(({ artwork }) => !artwork.cid).map(({ itemId }) => itemId);
  const skipped = steps.filter(({ status }) => status === 'skipped').map(({ title }) => title);
  const portals = validate?.output.portals;
  const short = (validate?.output.entries ?? []).filter(({ count, placed }) => placed < count);
  const critical = short.filter((entry) => entry.critical);
  const counts = short.map(({ name, placed, count }) => `${name} ${placed} of ${count} placed`).join(', ');
  const unassigned = audit !== null && audit.output.instances.length === 0;
  const runtime = [
    !defaults && 'The defaults check did not end',
    defaults?.output.unmatched.length > 0 && `No default matches ${list(defaults.output.unmatched)}`,
    !audit && 'The runtime audit did not end',
    audit?.output.problems > 0 && `${plural(audit.output.problems, 'publication check')} fail`,
  ].filter(Boolean);
  const criteria = [
    level(
      'content',
      bare.length === 0,
      `${ready.length} of ${plural(targets.length, 'item')} ready${fallbacks > 0 ? ` · ${plural(fallbacks, 'fallback render')}` : ''}${bare.length > 0 ? ` · ${list(bare)} ${bare.length === 1 ? 'has' : 'have'} no artwork` : ''}`,
    ),
    level(
      'renderable',
      missing.length === 0,
      missing.length > 0
        ? `${list(missing.map(({ itemId }) => itemId))} draw nothing on the map`
        : 'Every placed item draws',
    ),
    level(
      'placement',
      validate !== null && validate.output.placementBlockers === 0 && portals.placed >= portals.minimum,
      validate === null
        ? 'The composition validation did not end'
        : `${portals.placed} portals, at least ${portals.minimum} · ${validate.output.placementBlockers > 0 ? plural(validate.output.placementBlockers, 'spatial blocker') : 'floor, bounds and routes hold'}`,
    ),
    level(
      'composition',
      validate !== null && critical.length === 0,
      validate === null
        ? 'The composition validation did not end'
        : short.length === 0
          ? 'Every requested entity is placed'
          : `${counts}${critical.length === 0 ? ' · completed with warnings' : ''}`,
      short.length - critical.length,
    ),
    level(
      'runtime',
      runtime.length === 0,
      runtime.length > 0
        ? runtime.join('; ')
        : unassigned
          ? 'The checks pass · runtime unassigned: an instance adds the map and connects its portals'
          : `The checks pass · runs in ${list(audit.output.instances)}`,
      unassigned ? 1 : 0,
    ),
  ];
  const unmet = criteria.find(({ met }) => !met);
  const levels = [
    ...criteria,
    level(
      'checks',
      true,
      skipped.length > 0
        ? `Every machine check ended; a moderator skipped ${list(skipped)}`
        : 'Every machine check ended',
      skipped.length,
    ),
    level(
      'review',
      !unmet,
      unmet ? `Not yet: ${UNMET[unmet.id].toLowerCase()}` : 'Every criterion is met: a human reviews the draft',
    ),
    level('production', false, 'A human reviews it and publishes it from the publish step'),
  ];
  const warned = levels.some(({ warnings }) => warnings > 0);
  const label = unmet ? `Blocked · ${UNMET[unmet.id]}` : warned ? 'Ready · With warnings' : 'Ready';
  return { levels, label, outcome: unmet ? 'blocked' : 'ready' };
}

/**
 * What a run did to the placements of its map, from the outputs of its steps: the grid before and
 * after, each change counted, the composition placements reused and the extras kept, the entities and
 * floor tiles it added, the overlaps it repaired and the ones that only draw, the grid changes and the
 * changes of human placements a reviewer checks, whether those make a structural change, and each
 * composition entry before and after. Null for a run with no reconcile step.
 * @param {Object[]} steps - The steps of the run.
 * @returns {Object|null}
 * @memberof CyberiaAutoRun
 */
export function reconciliationOf(steps) {
  const output = (kind) => steps.find((step) => step.kind === kind && step.status === 'done')?.output ?? null;
  const [analysis, reconciled, fill, validate] = ['analyze', 'reconcile', 'fill', 'validate'].map(output);
  if (!reconciled) return null;
  const changes = [...reconciled.changes, ...(fill?.changes ?? [])];
  const counted = (outcome) => changes.filter((change) => change.outcome === outcome).length;
  const summed = (field) => reconciled.entries.reduce((sum, entry) => sum + entry[field], 0);
  const before = new Map((analysis?.composition ?? []).map(({ key, placed }) => [key, placed]));
  const reviewed = changes.filter(({ review }) => review);
  return {
    grid: { from: reconciled.grid.from, to: validate?.grid ?? reconciled.grid.to },
    reused: summed('kept'),
    rebound: counted('rebound'),
    relocated: counted('relocated'),
    replaced: counted('replaced'),
    removed: counted('removed_obsolete_draft'),
    unresolved: counted('needs_human_review'),
    created: steps
      .filter(({ kind, status }) => kind === 'place' && status === 'done')
      .reduce((sum, { output: placed }) => sum + (placed?.placed ?? 0), 0),
    tiles: fill?.added ?? 0,
    excess: summed('retained'),
    overlaps: {
      resolved: reconciled.overlaps.resolved,
      invalid: validate?.overlaps.invalid ?? reconciled.overlaps.invalid,
      visual: validate?.overlaps.visual ?? reconciled.overlaps.visual,
    },
    resizes: reconciled.resizes,
    reviewed,
    structural: reconciled.resizes.length > 0 || reviewed.length > 0,
    composition: (validate?.entries ?? []).map(({ key, name, count, placed }) => ({
      key,
      name,
      count,
      before: before.get(key) ?? 0,
      after: placed,
    })),
  };
}

/** Ends a run whose steps are all done or skipped: its readiness, and the findings of every step. */
async function review(context) {
  const { models, population, run, now } = context;
  const [view, draft] = await Promise.all([populationView(models, population), getDraft(models, population._id)]);
  const findings = [
    ...new Map(run.steps.flatMap(({ findings: list }) => list).map((entry) => [entry.message, entry])).values(),
  ];
  const blockers = findings.filter(({ level }) => level === 'blocker');
  const warnings = findings.filter(({ level }) => level === 'warning');
  const { levels, label, outcome } = readinessOf({ targets: view.targets, missing: draft.missing, steps: run.steps });
  const held = await commit(
    context,
    {
      status: 'ready_for_review',
      finishedAt: now,
      summary: { label, outcome, levels, blockers, warnings },
      lease: null,
    },
    [
      {
        action: 'run.ready_for_review',
        reason: `${label}: review it, then publish it in the publish step`,
        detail: {
          blockers: blockers.length,
          warnings: warnings.length,
          met: levels.filter(({ met }) => met).map(({ id }) => id),
        },
      },
    ],
  );
  return held ? 'ready_for_review' : run.status;
}

/**
 * The outcome of a step that threw. A conflict reads what is stored again and tries the step once
 * more: a write that met a newer one passes on fresh reads. The same refusal twice, or any other
 * refusal of a domain operation, waits for a human. Anything else is transient: the step tries again
 * after a wait, and the run fails after {@link MAX_ATTEMPTS}.
 */
async function failure({ run, now }, step, error) {
  const status = error?.status;
  const message = messageOf(error);
  if (status === 409 && step.error?.message !== message)
    return { status: 'pending', step: { error: { message, retryable: false, at: now } } };
  if (status >= 400 && status < 500) return blocked({}, message);
  const attempts = step.attempts + 1;
  logger.warn(`Automatic run ${run.id} step ${step.id} failed try ${attempts}: ${message}`);
  const cause = { message, retryable: true, at: now };
  if (attempts >= MAX_ATTEMPTS) return { status: 'failed', step: { attempts, error: cause } };
  return {
    status: 'pending',
    step: { attempts, error: cause, nextAttemptAt: new Date(now.getTime() + BACKOFF_MS * 2 ** (attempts - 1)) },
  };
}

/**
 * Records the outcome of a step with the revisions after it, its events, and what it leaves the run
 * waiting for, in one write that releases the lease. An artwork step that needs a human while other
 * artwork steps work stays blocked; the run asks the human once they settle ({@link nextStep}).
 */
async function record(context, index, outcome) {
  const { models, population, run, now } = context;
  const step = run.steps[index];
  const status = outcome.status === 'failed' ? 'pending' : outcome.status;
  const next = {
    ...step,
    ...outcome.step,
    findings: outcome.step?.findings ?? (status === 'done' ? [] : step.findings),
    status,
    startedAt: step.startedAt ?? now,
    finishedAt: ['done', 'blocked'].includes(status) ? now : null,
    ...(status === 'done' && { error: null, nextAttemptAt: null }),
  };
  const settles =
    status === 'blocked' &&
    step.kind === 'artwork' &&
    run.steps.some((other, at) => at !== index && other.kind === 'artwork' && OPEN.includes(other.status));
  const holds = status === 'blocked' && !settles;
  const fields = {
    steps: run.steps.map((entry, at) => (at === index ? next : entry)),
    basis: await basisOf(models, population._id),
    replans: status === 'done' ? 0 : run.replans,
    lease: null,
    ...(holds && { status: 'waiting_for_human', waiting: { stepId: step.id, reason: outcome.reason } }),
    ...(outcome.status === 'failed' && { status: 'failed', finishedAt: now, error: next.error }),
  };
  const events = [
    ...(outcome.events ?? []),
    ...(holds ? [{ action: 'run.waiting_for_human', reason: outcome.reason, detail: { stepId: step.id } }] : []),
    ...(outcome.status === 'failed'
      ? [
          {
            action: 'run.failed',
            reason: `${step.title} failed ${next.attempts} times: ${next.error.message}. Start a new run: it keeps what this one did`,
            detail: { stepId: step.id },
          },
        ]
      : []),
  ];
  if (!(await commit(context, fields, events))) return run.status;
  return holds ? 'waiting_for_human' : outcome.status === 'failed' ? 'failed' : 'running';
}

// ── Steps ─────────────────────────────────────────────────────────────────

const done = (step, events = []) => ({ status: 'done', step, events });
const blocked = (step, reason, events = []) => ({
  status: 'blocked',
  reason,
  step: { ...step, findings: [...(step.findings ?? []), finding('blocker', reason)] },
  events,
});

/**
 * The outcome of an artwork step whose new item id another map population reserved: it asks again
 * after {@link RESERVATION_RETRY_MS}, so the other items go on, and waits for a human after
 * {@link RESERVATION_WAIT_MS}.
 */
function reservationWait({ base, output, events, error, itemId, stepId, now }) {
  const since = output.reserved?.since ? new Date(output.reserved.since) : now;
  if (now.getTime() - since.getTime() >= RESERVATION_WAIT_MS)
    return blocked(
      base,
      `${error.message}: finish, cancel or remove it there, author ${itemId} here, or continue without it`,
      events,
    );
  const reserved = { ...error.reservation, since };
  return {
    status: 'running',
    step: { ...base, output: { ...output, reserved }, nextAttemptAt: new Date(now.getTime() + RESERVATION_RETRY_MS) },
    events: output.reserved
      ? events
      : [
          ...events,
          {
            action: 'item.generation.waiting',
            itemId,
            reason: `${error.message}: the run asks again until that generation ends`,
            detail: { stepId, reservation: reserved },
          },
        ],
  };
}

/** The artwork of one item, by the decision of the policy now. */
async function artworkStep({ models, population, step, options, now }) {
  const { itemId } = step;
  const id = population._id;
  const target = (await targetsOf(models, population)).find((entry) => entry.itemId === itemId);
  if (!target)
    return done({ decision: { action: 'reuse', reason: 'A moderator removed it from the population' } }, [
      {
        action: 'item.resolved',
        itemId,
        reason: 'A moderator removed it from the population',
        detail: { stepId: step.id },
      },
    ]);
  const output = { jobs: [], reported: [], generations: 0, ...(step.output ?? {}) };
  const { own, current } = await capabilitiesNow(models, target);
  const results = ['choose', 'failed'].includes(target.state) ? (await targetResults(models, id, itemId)).results : [];
  const references = (await referencePools(models, [target.itemType])).get(target.itemType);
  const decision = itemDecision(
    { ...target, resolutions: resolutionsOf(current, own) },
    { results, generations: output.generations, references },
  );
  const events = [];
  const failed = results.find(
    ({ jobId, state }) => state === 'failed' && output.jobs.includes(jobId) && !output.reported.includes(jobId),
  );
  if (failed) {
    output.reported = [...output.reported, failed.jobId];
    events.push({
      action: 'item.generation.failed',
      itemId,
      reason: failed.error,
      detail: { stepId: step.id, jobId: failed.jobId, retryable: failed.retryable },
    });
  }
  const phase = output.generations > 0 ? 'generate' : decision.phase;
  const base = {
    phase,
    decision: { action: decision.action, reason: decision.reason, resolution: decision.resolution ?? '' },
    output,
  };
  const detail = { stepId: step.id, resolution: target.resolution, chosenBy: target.chosen?.by ?? '' };
  switch (decision.action) {
    case 'reuse':
      return done({ ...base, output: { ...output, artwork: target.artwork } }, [
        ...events,
        { action: 'item.resolved', itemId, reason: decision.reason, detail: { ...detail, artwork: target.artwork } },
      ]);
    case 'human':
      return blocked(base, decision.reason, events);
    case 'await':
      return { status: 'running', step: { ...base, nextAttemptAt: new Date(now.getTime() + AWAIT_MS) }, events };
    case 'select': {
      await selectEntry({
        models,
        id,
        itemId,
        body: { entryId: decision.entryId, cid: decision.cid },
        actor: AUTO_RUN_ACTOR,
      });
      const generated = output.jobs.includes(decision.jobId);
      return done({ ...base, output: { ...output, cid: decision.cid } }, [
        ...events,
        {
          action: generated ? 'item.generation.completed' : 'item.resolved',
          itemId,
          reason: generated ? `Its new result ${decision.cid} is selected` : `${decision.reason}: ${decision.cid}`,
          detail: { ...detail, jobId: decision.jobId, entryId: decision.entryId, cid: decision.cid },
        },
      ]);
    }
    case 'generate':
    case 'retry': {
      if (decision.resolution !== target.resolution)
        await updateTarget({ models, id, itemId, body: { resolution: decision.resolution }, actor: AUTO_RUN_ACTOR });
      try {
        if (decision.action === 'retry')
          await retryEntry({ models, id, itemId, entryId: decision.entryId, actor: AUTO_RUN_ACTOR });
        else await generateTarget({ models, id, itemId, count: 1, actor: AUTO_RUN_ACTOR });
      } catch (error) {
        if (!error.reservation) throw error;
        return reservationWait({ base, output, events, error, itemId, stepId: step.id, now });
      }
      const jobId = decision.jobId ?? String((await runsOf(models, id, itemId))[0]._id);
      const generations = output.generations + 1;
      const next = { ...output, generations, reserved: null, jobs: [...new Set([...output.jobs, jobId])] };
      return {
        status: 'running',
        step: { ...base, phase: 'generate', output: next, nextAttemptAt: new Date(now.getTime() + AWAIT_MS) },
        events: [
          ...events,
          {
            action: 'item.generation.started',
            itemId,
            reason: `${decision.reason} · generation ${generations} of ${MAX_GENERATIONS}`,
            detail: {
              ...detail,
              resolution: decision.resolution,
              jobId,
              templateId: target.templateId,
              retry: decision.action === 'retry',
              generation: generations,
            },
          },
        ],
      };
    }
    case 'mutate':
    case 'fallback': {
      const fallback = await fallbackTarget({ models, id, itemId, actor: AUTO_RUN_ACTOR, options, now });
      return done({ ...base, output: { ...output, fallback } }, [
        ...events,
        {
          action: 'item.fallback.created',
          itemId,
          reason: `${fallbackText(fallback)}${fallback.refusal ? ` (the mutation failed: ${fallback.refusal})` : ''}. ${itemId} is ready, and the Object Layer Studio can refine it`,
          detail: { ...detail, fallback },
        },
      ]);
    }
  }
}

/**
 * The entity-type defaults of the placed entities with a behavior: each must match a default by the
 * rule of the runtime ({@link resolveEntityDefaultBuild}), among the rows of the workspace, the
 * defaults of the saga revision and the content baseline. A matched row keeps its scope and behavior.
 * An entity no row matches gets a draft default made from the type default of the content baseline
 * ({@link derivedDefault}), that the worlds of the map run: the publication stores it. Only a map no
 * world runs waits for a human.
 */
async function defaultsStep({ models, population, options }) {
  const [targets, draft] = await Promise.all([targetsOf(models, population), getDraft(models, population._id)]);
  const workspace = await workspaceOf(models, population, targets);
  let baseline = [];
  try {
    ({ baseline } = contentArtifact());
  } catch {
    baseline = [];
  }
  const revision = population.context.defaults ?? [];
  const rows = [...workspace.rows, ...revision, ...baseline];
  const sourceOf = new Map([
    ...revision.map((row) => [row, 'the saga revision']),
    ...baseline.map((row) => [row, 'the content baseline']),
  ]);
  const entities = new Map();
  for (const entity of [...compositionOf(population, draft.entities).map(({ entity: own }) => own), ...draft.entities])
    if (BEHAVIOR_TYPES.has(entity.entityType)) entities.set(entityKey(entity), entity);
  const matches = (entity) => {
    const row = resolveEntityDefaultBuild({ entityType: entity.entityType, itemIds: entity.objectLayerItemIds }, rows);
    const live = row?.liveItemIds ?? [];
    return live.length > 0 && live.every((itemId) => entity.objectLayerItemIds.includes(itemId)) ? row : null;
  };
  const scope = (row) =>
    row.rowId
      ? row.draft
        ? `a draft for ${row.instances.length > 0 ? `instances ${row.instances.join(', ')}` : 'every world'}`
        : row.instances.length > 0
          ? `instances ${row.instances.join(', ')}`
          : 'every world'
      : sourceOf.get(row);
  const findings = [];
  const unmatched = [];
  for (const [key, entity] of entities) {
    const row = matches(entity);
    if (row)
      findings.push(finding('info', `${key} runs the ${row.behavior || 'automatic'} default of ${scope(row)}`, key));
    else unmatched.push(key);
  }
  const output = { rows: workspace.rows.length, matched: entities.size - unmatched.length, unmatched, drafted: [] };
  if (unmatched.length === 0)
    return done({ findings, output }, [
      {
        action: 'defaults.resolved',
        reason: `Every placed entity with a behavior matches a default: ${entities.size} checked, none changed`,
        detail: output,
      },
    ]);
  if (workspace.mapInstances.length === 0) {
    const reason = `No entity-type default matches ${unmatched.join(', ')}, and no world runs map ${population.mapCode}: add the map to a world, then resume`;
    return blocked({ findings, output }, reason, [
      { action: 'defaults.needs_attention', reason, detail: { unmatched } },
    ]);
  }
  let populationRevision = population.revision;
  for (const key of unmatched) {
    const { row, base } = derivedDefault(entities.get(key), baseline);
    const view = await saveDefault({
      models,
      id: population._id,
      body: { row, instanceCodes: workspace.mapInstances, populationRevision },
      actor: AUTO_RUN_ACTOR,
      options,
    });
    populationRevision = view.populationRevision;
    const from = base ? entityKey({ entityType: base.entityType, objectLayerItemIds: base.liveItemIds }) : '';
    output.drafted.push({ key, draft: view.key, from });
    findings.push(
      finding(
        'info',
        `${key} runs a draft default in ${workspace.mapInstances.join(', ')}, made from ${from ? `the baseline default ${from}` : 'no baseline default of its type'}`,
        key,
      ),
    );
  }
  output.unmatched = [];
  return done({ findings, output }, [
    {
      action: 'defaults.drafted',
      reason: `${plural(unmatched.length, 'draft default')} for ${unmatched.join(', ')}: the publication stores ${unmatched.length === 1 ? 'it' : 'them'}`,
      detail: output,
    },
  ]);
}

/**
 * Reconciles the draft with its composition before the Map Fill and the placement passes add anything
 * ({@link reconcile}): a saga map grows to {@link MAP_MINIMUM}; the draft keeps and rebinds what it
 * holds, retires what an earlier run placed and no entry needs, repairs each invalid overlap, and grows
 * where the composition does not fit. A change of a human placement or of the grid is a reviewed
 * change of the draft. An overlap the planner cannot repair, and a critical composition that does not
 * fit inside {@link MAP_LIMIT}, wait for a human.
 */
async function reconcileStep({ models, population, run }) {
  const [draft, anchors, targets] = await Promise.all([
    getDraft(models, population._id),
    mapAnchors(models, population),
    targetsOf(models, population),
  ]);
  const provenance = await provenanceOf(models, population, draft.entities);
  const result = reconcile({
    grid: draft.grid,
    entities: draft.entities,
    provenance,
    requirements: requirementsOf(population, draft.entities, targets),
    anchors,
    seed: run.seed,
    minimum: sagaMap(population) ? MAP_MINIMUM : null,
  });
  const unresolved = result.changes.filter(({ outcome }) => outcome === 'needs_human_review');
  const output = {
    grid: { from: sizeOf(draft.grid), to: sizeOf(result.grid) },
    provenance: Object.fromEntries(
      ['stored', 'draft', 'generated'].map((source) => [source, provenance.filter((entry) => entry === source).length]),
    ),
    entries: result.entries,
    changes: result.changes,
    resizes: result.resizes,
    overlaps: result.overlaps,
    capacity: result.capacity,
  };
  const counted = Object.entries(
    result.changes.reduce((sum, { outcome }) => ({ ...sum, [outcome]: (sum[outcome] ?? 0) + 1 }), {}),
  ).map(([outcome, n]) => `${n} ${outcome.replaceAll('_', ' ')}`);
  const kept = result.entries.reduce((sum, entry) => sum + entry.kept, 0);
  const events = result.resizes.map(({ from, to, reason }) => ({
    action: 'map.resized',
    reason: `${from.gridX} × ${from.gridY} → ${to.gridX} × ${to.gridY}: ${reason}`,
    detail: { from, to },
  }));
  if (result.changes.length > unresolved.length || result.resizes.length > 0) {
    await saveDraft({
      models,
      id: population._id,
      body: {
        grid: result.grid,
        entities: result.entities,
        revision: draft.revision,
        baseRevision: draft.baseRevision,
      },
      actor: AUTO_RUN_ACTOR,
    });
    output.draftRevision = draft.revision + 1;
  }
  events.push({
    action: 'placement.reconciled',
    reason: `${plural(kept, 'composition placement')} reused${counted.length > 0 ? ` · ${counted.join(', ')}` : ' · nothing to change'}`,
    detail: {
      grid: output.grid,
      overlaps: result.overlaps,
      cells: result.changes.filter(({ provenance: source, to }) => source === 'generated' && to).map(({ to }) => to),
    },
  });
  const findings = result.changes
    .filter(({ review }) => review)
    .map(({ outcome, reason }) =>
      finding(outcome === 'needs_human_review' ? 'blocker' : 'info', `${outcome.replaceAll('_', ' ')}: ${reason}`),
    );
  if (unresolved.length > 0)
    return blocked(
      { output, findings },
      `${plural(unresolved.length, 'overlap')} the planner cannot repair, first ${unresolved[0].reason}: move ${unresolved.length === 1 ? 'it' : 'them'} in the Map Studio, then resume`,
      events,
    );
  if (!result.capacity.fits && !result.capacity.critical)
    return blocked(
      { output, findings },
      `The composition misses ${result.capacity.missing} entities, and the portals and interactive entities do not fit inside ${MAP_LIMIT.gridX} × ${MAP_LIMIT.gridY}: reduce the composition or free cells in the Map Studio, then resume`,
      events,
    );
  return done({ output, findings }, events);
}

/**
 * Map Fill: the floor covers every cell before any other entity, with the rule of the Map Studio.
 * Then each floor entry of the composition takes the tiles it asks for ({@link reconcileFloors}):
 * a grid every floor covers is not complete while it misses a floor item of its composition.
 */
async function fillStep({ models, population, run }) {
  const [draft, targets] = await Promise.all([getDraft(models, population._id), targetsOf(models, population)]);
  const composition = compositionOf(population, draft.entities);
  const floor = floorOf(composition, targets);
  if (floor.problem) return blocked({}, floor.problem);
  const unready = [
    ...new Set(
      composition
        .filter(({ entity }) => entity.entityType === ENTITY_TYPES.floor)
        .flatMap(({ entity }) => entity.objectLayerItemIds)
        .concat(floor.entity.objectLayerItemIds),
    ),
  ].filter((itemId) => !targets.find((target) => target.itemId === itemId)?.artwork.cid);
  if (unready.length > 0)
    return blocked(
      {},
      `The floor ${unready.join(', ')} has no artwork yet: make it ready in the items step, then resume`,
    );
  const footprint = footprintOf(floor.entity, draft.entities);
  const tiles = missingTiles(draft.grid, footprint, draft.entities);
  const cells = draft.grid.gridX * draft.grid.gridY;
  const floors = tiles.map((origin) => ({
    entityType: ENTITY_TYPES.floor,
    ...origin,
    dimX: footprint.dimX,
    dimY: footprint.dimY,
    color: entityColor(ENTITY_TYPES.floor),
    objectLayerItemIds: [...floor.entity.objectLayerItemIds],
  }));
  const provenance = [...floors.map(() => 'generated'), ...(await provenanceOf(models, population, draft.entities))];
  const reconciled = reconcileFloors({
    entities: withFloors(draft.entities, floors),
    provenance,
    requirements: composition,
    seed: run.seed,
  });
  const output = {
    items: floor.entity.objectLayerItemIds,
    source: floor.source,
    footprint,
    added: tiles.length,
    floors: reconciled.entries,
    changes: reconciled.changes,
  };
  const rebound = reconciled.entries.filter(({ before, after }) => after > before);
  if (tiles.length === 0 && reconciled.changes.length === 0)
    return done({ output }, [
      {
        action: 'map.fill.completed',
        reason: 'Every cell has a floor and every floor entry its tiles: the fill adds nothing',
        detail: output,
      },
    ]);
  const before = cells - floorCoverage(draft.grid, draft.entities).reduce((sum, covered) => sum + covered, 0);
  await saveDraft({
    models,
    id: population._id,
    body: {
      grid: draft.grid,
      entities: reconciled.entities,
      revision: draft.revision,
      baseRevision: draft.baseRevision,
    },
    actor: AUTO_RUN_ACTOR,
  });
  return done({ output }, [
    ...(tiles.length > 0
      ? [
          {
            action: 'map.fill.started',
            reason: `${before} of ${cells} cells have no floor: ${tiles.length} tiles of ${footprint.dimX} × ${footprint.dimY} (${footprint.source})`,
            detail: { added: tiles.length, footprint },
          },
        ]
      : []),
    {
      action: 'map.fill.completed',
      reason: [
        `${floor.entity.objectLayerItemIds.join(', ')} covers every cell`,
        ...rebound.map(({ name, count, after }) => `${name}: ${after} of ${count} tiles`),
      ].join(' · '),
      detail: {
        draftRevision: draft.revision + 1,
        added: tiles.length,
        floors: reconciled.entries,
        cells: [
          ...cellsOf(reconciled.entities.slice(0, floors.length)),
          ...reconciled.changes.filter(({ provenance: source }) => source === 'generated').map(({ to }) => to),
        ],
      },
    },
  ]);
}

/**
 * One placement pass of the composition entries the draft still misses ({@link planPass}); the portals
 * pass also places at least {@link PORTAL_MINIMUM} portals. A shortfall of a critical pass waits for a
 * human; one of another pass is a warning, and the run goes on with what it placed.
 */
async function placeStep({ models, population, run, step }) {
  const pass = PLACEMENT_PASSES.find(({ id }) => step.id === `place:${id}`);
  const portals = pass.id === 'portals';
  const [draft, anchors, targets] = await Promise.all([
    getDraft(models, population._id),
    mapAnchors(models, population),
    targetsOf(models, population),
  ]);
  const all = requirementsOf(population, draft.entities, targets);
  const requirements = all.filter(({ entity }) => pass.entityTypes.includes(entity.entityType));
  const { placements, unplaced } = planPass({
    pass,
    grid: draft.grid,
    entities: draft.entities,
    requirements,
    anchors,
    seed: run.seed,
  });
  const keyOf = ({ entityType, objectLayerItemIds }) => entityKey({ entityType, objectLayerItemIds });
  const output = {
    pass: pass.id,
    placed: placements.length,
    counts: requirements.map(({ key, name, count, placed }) => ({
      key,
      name,
      count,
      placed: placed + placements.filter((entity) => keyOf(entity) === key).length,
    })),
    ...(portals && {
      portals: {
        placed:
          draft.entities.filter(({ entityType }) => entityType === ENTITY_TYPES.portal).length + placements.length,
        minimum: PORTAL_MINIMUM,
      },
    }),
    footprints: requirements.map(({ key, footprint }) => ({ key, ...footprint })),
    cells: placements.map((entity) => ({ key: keyOf(entity), cellX: entity.initCellX, cellY: entity.initCellY })),
    unplaced,
  };
  if (placements.length === 0 && unplaced.length === 0)
    return done({
      output,
      findings: all.every(({ id }) => !id)
        ? [finding('info', 'The foundation gives this map no composition: place its entities in the Map Studio')]
        : [],
    });
  const counted = [
    ...output.counts.map(({ name, placed, count }) => `${name}: ${count} requested, ${placed} placed`),
    ...(portals ? [`${output.portals.placed} portals on the map, at least ${PORTAL_MINIMUM}`] : []),
  ].join(', ');
  const shortfall = unplaced.map(({ key, missing, reason }) => `${key}: ${missing} not placed, ${reason}`).join('; ');
  const events = [
    {
      action: 'placement.started',
      reason: `${pass.name}: ${requirements.map(({ name, count, placed }) => `${name} ${placed} of ${count}`).join(', ') || `at least ${PORTAL_MINIMUM} portals`}`,
      detail: { pass: pass.id, footprints: output.footprints },
    },
  ];
  if (placements.length > 0) {
    await saveDraft({
      models,
      id: population._id,
      body: {
        grid: draft.grid,
        entities: [...draft.entities, ...placements],
        revision: draft.revision,
        baseRevision: draft.baseRevision,
      },
      actor: AUTO_RUN_ACTOR,
    });
    events.push({
      action: 'placement.completed',
      reason: `${plural(placements.length, 'entity', 'entities')} placed · ${counted}`,
      detail: { pass: pass.id, cells: output.cells, draftRevision: draft.revision + 1 },
    });
  }
  if (unplaced.length > 0 && pass.critical)
    return blocked({ output }, shortfall, [
      ...events,
      { action: 'placement.blocked', reason: shortfall, detail: { pass: pass.id, unplaced } },
    ]);
  const findings = unplaced.map(({ key, missing, reason }) =>
    finding('warning', `${key}: ${missing} not placed, ${reason}. The map stays valid with the others`, key),
  );
  if (unplaced.length > 0)
    events.push({
      action: 'placement.shortfall',
      reason: `${counted}: ${shortfall}. The map stays valid: the run goes on`,
      detail: { pass: pass.id, unplaced },
    });
  return done({ output, findings }, events);
}

/**
 * The composition validation of the draft by the integrity contract of a map ({@link mapIntegrity}):
 * each blocker and warning names what causes it, every placement counts, and the step records the
 * spatial blockers, the overlaps, the portals and each composition entry with whether a shortfall is
 * critical.
 */
async function validateStep({ models, population }) {
  const [draft, anchors, targets] = await Promise.all([
    getDraft(models, population._id),
    mapAnchors(models, population),
    targetsOf(models, population),
  ]);
  const { findings, output } = await mapIntegrity(models, {
    grid: draft.grid,
    entities: draft.entities,
    composition: compositionOf(population, draft.entities),
    anchors,
    minimum: sagaMap(population) ? MAP_MINIMUM : null,
    targets,
  });
  const recorded = { draftRevision: draft.revision, ...output };
  return done({ findings, output: recorded }, [
    {
      action: 'audit.completed',
      reason: `Composition: ${output.blockers} blockers, ${findings.filter(({ level }) => level === 'warning').length} warnings`,
      detail: { scope: 'composition', ...recorded },
    },
  ]);
}

/**
 * The runtime audit: what the publication would check now, with every global change taken as accepted
 * (the publish step asks for each) and each draft of the saga taken as bound (its publication stores
 * them first), the impact of each item, each fallback render, and the instances that run the map
 * once it publishes.
 */
async function auditStep({ models, population, options }) {
  const [current, view, { instances }] = await Promise.all([
    findPopulation(models, population._id),
    populationView(models, population),
    workingInstances(models, population),
  ]);
  const { problems, warnings } = await preflight(
    models,
    { ...current, publication: { acknowledged: view.targets.map(({ itemId }) => itemId) } },
    options,
    { drafted: true },
  );
  const listing = [...instances.values()]
    .filter(({ cyberiaMapCodes }) => cyberiaMapCodes.includes(population.mapCode))
    .map(({ code }) => code);
  const findings = [
    ...problems.map((message) => finding('blocker', message, 'publication')),
    ...warnings.map((message) => finding('warning', message, 'publication')),
    ...view.targets
      .filter(({ usage, artwork, binding }) => usage?.impact === 'global' && artwork.cid !== (binding?.cid ?? null))
      .map(({ itemId }) =>
        finding(
          'warning',
          `${itemId} also runs on other maps or on players, and its artwork changes: the publish step asks you to accept it`,
          itemId,
        ),
      ),
    ...view.targets
      .filter(({ artwork }) => artwork.source === 'fallback')
      .map(({ itemId, fallback }) => finding('info', `${itemId}: ${fallbackText(fallback)}`, itemId)),
    ...(listing.length === 0
      ? [
          finding(
            'warning',
            'Runtime unassigned: no instance runs this map yet. Add it to an instance in the Instance Engine, then connect its portals with the Portal Connector',
            'runtime',
          ),
        ]
      : []),
  ];
  const output = { ready: problems.length === 0, problems: problems.length, instances: listing };
  return done({ findings, output }, [
    {
      action: 'audit.completed',
      reason: `Runtime: ${output.ready ? 'the publication checks pass' : `${plural(problems.length, 'publication check')} fail`} · ${listing.length > 0 ? `runs in ${listing.join(', ')}` : 'runtime unassigned'}`,
      detail: { scope: 'runtime', ...output },
    },
  ]);
}

const EXECUTORS = Object.freeze({
  analyze: async () => done({}),
  artwork: artworkStep,
  defaults: defaultsStep,
  reconcile: reconcileStep,
  fill: fillStep,
  place: placeStep,
  validate: validateStep,
  audit: auditStep,
});
