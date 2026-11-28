/**
 * Job creation in the Procedural Engine. A job holds the spec of {@link module:src/projects/cyberia/procedural/spec.js}
 * and one item for each candidate the spec lists. The items are stored whole, so a request that
 * failed halfway completes when it is sent again.
 *
 * @module src/projects/cyberia/procedural/jobs/job.js
 * @namespace CyberiaProceduralJob
 */
import { createHash } from 'node:crypto';
import canonicalize from 'canonicalize';
import { itemSeed } from '../core/seed.js';
import { recordAudit, requestError, syncJob } from '../engine.js';
import { resolveSpec } from '../spec.js';

/** Where a source came from: the procedural revision it is, if it is one. */
async function lineageOf({ CyberiaProceduralJobItem }, sourceCid, generationRunId) {
  const parent = sourceCid
    ? await CyberiaProceduralJobItem.findOne({ 'revisions.cid': sourceCid }, { targetItemId: 1, revisions: 1 }).lean()
    : null;
  return {
    parentCid: sourceCid,
    parentItemId: parent?.targetItemId ?? '',
    parentRevision: parent?.revisions.find(({ cid }) => cid === sourceCid).revision ?? null,
    generationRunId,
  };
}

/** The candidate states that hold a new item id. */
const LIVE = Object.freeze({ $nin: ['rejected', 'cancelled', 'failed'] });
/** How long a reservation holds with no live candidate: the window of the job that takes the id. */
const RESERVATION_GRACE_MS = 5 * 60 * 1000;
/** The tries to take a reservation a stale holder releases meanwhile. */
const RESERVE_TRIES = 3;

/**
 * Whether a map population still holds a new item id it reserved: it is open, it still has the item,
 * and a candidate of the item lives or the reservation is younger than the grace of a new job.
 */
async function stillHolds({ CyberiaProceduralJob, CyberiaProceduralJobItem }, holder, itemId, now) {
  if (holder.cancelledAt || holder.publication?.commit || !holder.targets.some((target) => target.itemId === itemId))
    return false;
  const { at } = holder.reservations.find((entry) => entry.itemId === itemId);
  if (now.getTime() - new Date(at).getTime() < RESERVATION_GRACE_MS) return true;
  const jobs = await CyberiaProceduralJob.distinct('_id', { populationId: holder._id });
  return Boolean(await CyberiaProceduralJobItem.exists({ jobId: { $in: jobs }, targetItemId: itemId, status: LIVE }));
}

/**
 * The map population that holds a new item id, or null. A holder that no longer holds it releases it.
 * @returns {Promise<Object|null>}
 */
async function holderOf(models, itemId, now) {
  const { CyberiaProceduralPopulation: Population } = models;
  const holder = await Population.findOne(
    { 'reservations.itemId': itemId },
    { mapCode: 1, cancelledAt: 1, 'publication.commit': 1, 'targets.itemId': 1, reservations: 1 },
  ).lean();
  if (!holder || (await stillHolds(models, holder, itemId, now))) return holder;
  await Population.updateOne({ _id: holder._id }, { $pull: { reservations: { itemId } } }, { timestamps: false });
  return null;
}

/** The refusal of a new item id another map population holds. */
const reservedError = (holder, itemId) =>
  Object.assign(
    requestError(`Item ${itemId} is reserved by the map population of ${holder.mapCode} (${holder._id})`, 409),
    { reservation: { itemId, populationId: String(holder._id), mapCode: holder.mapCode } },
  );

/**
 * Reserves new item ids for a map population: one population holds a canonical item id at a time, by
 * the unique index on `reservations.itemId`, so two populations never create competing definitions of
 * one id. A holder that closed, removed the item, or keeps no live candidate of it past the grace of a
 * new job releases it to the population that asks. Reserving an id the population holds changes nothing.
 * @param {Object} models
 * @param {string[]} itemIds
 * @param {import('mongoose').Types.ObjectId|string} populationId
 * @param {Date} [now]
 * @returns {Promise<void>}
 * @throws {Error} 409 with `reservation` for an id another population holds.
 * @memberof CyberiaProceduralJob
 */
export async function reserveItems(models, itemIds, populationId, now = new Date()) {
  const { CyberiaProceduralPopulation: Population } = models;
  for (const itemId of itemIds) {
    let reserved = false;
    for (let attempt = 0; attempt < RESERVE_TRIES && !reserved; attempt++)
      try {
        await Population.updateOne(
          { _id: populationId, 'reservations.itemId': { $ne: itemId } },
          { $push: { reservations: { itemId, at: now } } },
          { timestamps: false },
        );
        reserved = true;
      } catch (error) {
        if (error?.code !== 11000) throw error;
        const holder = await holderOf(models, itemId, now);
        if (holder) throw reservedError(holder, itemId);
      }
    if (!reserved) throw requestError(`Item ${itemId} changed hands while it was reserved: try again`, 409);
  }
}

/**
 * Refuses new item ids a definition runs, another map population reserved, or a generation of no map
 * population holds with a live candidate. The runs of one map population share the new item ids of
 * its targets; the reservation alone decides between map populations.
 */
async function assertItemsFree(models, itemIds, populationId, now) {
  const { CyberiaItemCatalog, CyberiaProceduralJob, CyberiaProceduralJobItem } = models;
  const bound = await CyberiaItemCatalog.findOne({ itemId: { $in: itemIds } }, { itemId: 1 }).lean();
  if (bound) throw requestError(`Item ${bound.itemId} already runs a definition`, 409);
  if (populationId) await reserveItems(models, itemIds, populationId, now);
  else
    for (const itemId of itemIds) {
      const holder = await holderOf(models, itemId, now);
      if (holder) throw reservedError(holder, itemId);
    }
  const standalone = await CyberiaProceduralJob.distinct('_id', { populationId: null });
  const live = await CyberiaProceduralJobItem.findOne(
    { targetItemId: { $in: itemIds }, status: LIVE, jobId: { $in: standalone } },
    { targetItemId: 1, jobId: 1 },
  ).lean();
  if (live)
    throw Object.assign(requestError(`Item ${live.targetItemId} belongs to another generation`, 409), {
      reservation: { itemId: live.targetItemId, jobId: String(live.jobId) },
    });
}

/** Stores the items of a job that are not stored yet; safe to run again. */
async function ensureItems(models, job) {
  const { CyberiaProceduralJobItem } = models;
  const { spec } = job;
  const stored = new Set(
    (await CyberiaProceduralJobItem.find({ jobId: job._id }, { ordinal: 1 }).lean()).map(({ ordinal }) => ordinal),
  );
  const lineages = new Map();
  const missing = [];
  for (const { ordinal, targetItemId, sourceCid, templateId, paletteId } of spec.candidates) {
    if (stored.has(ordinal)) continue;
    if (!lineages.has(sourceCid)) lineages.set(sourceCid, await lineageOf(models, sourceCid, job.generationRunId));
    missing.push({
      jobId: job._id,
      ordinal,
      targetItemId,
      sourceCid,
      paletteId: paletteId ?? '',
      templateId,
      lineage: lineages.get(sourceCid),
      seed: itemSeed({
        rootSeed: job.rootSeed,
        sourceCid,
        itemId: targetItemId,
        ordinal,
        generationRunId: job.generationRunId,
        generatorId: spec.generator.id,
        profileId: spec.profile.profileId,
      }),
    });
  }
  if (missing.length === 0) return;
  try {
    await CyberiaProceduralJobItem.insertMany(missing, { ordered: false });
  } catch (error) {
    const failures = error.writeErrors ?? [error];
    if (!failures.every((failure) => (failure.code ?? failure.err?.code) === 11000)) throw error;
  }
}

/**
 * Stores the job of a resolved spec, or returns the one an equal spec stored.
 * @param {Object} params
 * @param {Object} params.models
 * @param {Object} params.spec - {@link resolveSpec}.
 * @param {string} params.actor - User id of the moderator.
 * @param {import('mongoose').Types.ObjectId|null} [params.populationId] - The map population whose item the job generates.
 * @param {string} [params.populationItemId] - That item.
 * @returns {Promise<Object>} The job.
 * @throws {Error} 409 when a proposed item id is taken.
 * @memberof CyberiaProceduralJob
 */
export async function storeJob({ models, spec, actor, populationId = null, populationItemId = '' }) {
  const { CyberiaProceduralJob } = models;
  const requestFingerprint = createHash('sha256').update(canonicalize(spec)).digest('hex');
  const creates = spec.mode === 'create-new' ? spec.candidates.map(({ targetItemId }) => targetItemId) : [];
  let job = await CyberiaProceduralJob.findOne({ requestFingerprint }).lean();
  if (!job) {
    if (creates.length > 0) await assertItemsFree(models, creates, populationId, new Date());
    try {
      job = (
        await CyberiaProceduralJob.create({
          generatorId: spec.generator.id,
          proceduralProfileId: spec.profile.profileId,
          generationRunId: `run-${requestFingerprint.slice(0, 16)}`,
          requestFingerprint,
          rootSeed: spec.seed.value,
          spec,
          populationId,
          populationItemId,
          createdBy: actor,
        })
      ).toObject();
      await recordAudit(models, { action: 'job.created', actor, jobId: job._id });
    } catch (error) {
      if (error?.code !== 11000) throw error;
      job = await CyberiaProceduralJob.findOne({ requestFingerprint }).lean();
    }
  }
  await ensureItems(models, job);
  await syncJob({ models, jobId: job._id });
  return await CyberiaProceduralJob.findById(job._id).lean();
}

/**
 * Creates the job of a request, or returns the one an equal spec created.
 * @param {Object} params
 * @param {Object} params.models
 * @param {Object} params.request - See {@link module:src/projects/cyberia/procedural/spec.js}.
 * @param {string} params.actor - User id of the moderator.
 * @param {Object} [params.drafts] - Draft definitions by item id: see `resolveSpec`.
 * @returns {Promise<Object>} The job.
 * @throws {Error} 400 for an invalid request; 409 when a proposed item id is taken.
 * @memberof CyberiaProceduralJob
 */
export const createJob = async ({ models, request, actor, drafts }) =>
  await storeJob({ models, spec: (await resolveSpec(models, request, drafts)).spec, actor });
