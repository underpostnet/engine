/**
 * The Saga Auto Runs of a workflow: durable, observable executions a moderator starts, watches,
 * pauses, resumes, stops and resets. Each workflow holds four, and each one starts only on a
 * moderator's request:
 *
 * | run           | works on                                | ends `ready_for_review` with the outcome  |
 * | ------------- | --------------------------------------- | ----------------------------------------- |
 * | `metadata`    | the newest revision                     | of its metadata readiness                 |
 * | `procedural`  | the approved revision                   | of its procedural readiness               |
 * | `topology`    | the ready procedural result             | of its topology candidate                 |
 * | `publication` | the approved topology and final review  | `published`, once every server converged  |
 *
 * ```text
 * queued → planning → running → ready_for_review
 *                     ⇅      ↘ waiting_for_human → running
 *                   paused   ↘ failed | cancelled
 * ```
 *
 * The worker of the Saga Engine advances one operation of a run per tick under a lease, and records
 * the step and its events in one write before it releases the lease. A worker that stops loses the
 * lease; the next one continues from the last recorded step. A pause is a request the worker applies
 * at its next safe boundary: a generation the run started ends its running step first. A stop cancels
 * that generation at once, and the worker ends the run at its next checkpoint. A run that pauses or
 * ends leaves no step running. A step whose work failed for good fails the run. A metadata run plans
 * again from a revision it did not make; a procedural or topology run whose basis changed ends, and
 * what it made stays. Every write of another domain keeps that domain's guard.
 *
 * @module src/projects/cyberia/saga/saga-auto-run.js
 * @namespace CyberiaSagaAutoRun
 */
import { randomUUID } from 'node:crypto';
import { loggerFactory } from '../../../server/ops/logger.js';
import {
  ACTIVE_GENERATION,
  SAGA_RUN_EVENT_LIMIT,
  SAGA_RUN_FIELDS,
} from '../../../api/cyberia-saga-workflow/cyberia-saga-workflow.model.js';
import { AUTO_RUN_ACTIVE as ACTIVE, AUTO_RUN_HOLDS } from '../../../client/components/cyberia/SharedDefaultsCyberia.js';
import { ignoredSagas } from '../content/content-artifact.js';
import { deriveSeed } from '../procedural/core/seed.js';
import { checkSagaPackage, migrateSagaPackage } from './content-cli.js';
import { SAGA_RUN_ACTOR, outcome, planFingerprint, plural } from './saga-auto-run-planner.js';
import { assertCurrent, refreshStale } from './saga-dependencies.js';
import { cancelGeneration, holdRunGeneration } from './saga-generation.js';
import { metadataRun } from './saga-metadata-run.js';
import { proceduralRun } from './saga-procedural-run.js';
import { publicationRun } from './saga-publication.js';
import { topologyRun } from './saga-topology-run.js';
import { assertOpen, historyEntry, runView, staleMessage } from './saga-workflow.js';

const logger = loggerFactory(import.meta);

/**
 * What each run does: how it starts, plans and ends, and the executor of each kind of step.
 * @constant {Readonly<Object<string,Object>>}
 * @memberof CyberiaSagaAutoRun
 */
const RUNS = Object.freeze({
  metadata: metadataRun,
  procedural: proceduralRun,
  topology: topologyRun,
  publication: publicationRun,
});

/**
 * The runs of a workflow.
 * @constant {ReadonlyArray<string>}
 * @memberof CyberiaSagaAutoRun
 */
export const SAGA_RUN_KINDS = Object.freeze(Object.keys(RUNS));

/** How long a claim holds a run before another worker may take it. */
const LEASE_MS = 2 * 60 * 1000;
/** The tries of a step that meets a transient failure before it waits for a human. */
const MAX_ATTEMPTS = 3;
/** The wait before the next try of a step, doubled each try. */
const BACKOFF_MS = 5000;
/** The plans in a row with no step done before the run asks a human. */
const MAX_REPLANS = 20;
/** The most events one read answers. */
const EVENT_PAGE = 200;
/** The findings a step keeps of one list, at most. */
const FINDING_LIMIT = 100;

const httpError = (status, message) => Object.assign(new Error(message), { status, expected: true });
const messageOf = (error) => String(error?.message ?? error);

/** The run definition of a kind, or a 404. */
function runOf(kind) {
  if (!Object.hasOwn(RUNS, kind)) throw httpError(404, `A workflow has no ${kind} run`);
  return { ...RUNS[kind], kind, field: SAGA_RUN_FIELDS[kind] };
}

/** The fields a run read leaves out: the packages, the generator states and the events. */
const projectionOf = () =>
  Object.fromEntries([
    ['candidates.package', 0],
    ['generations.state', 0],
    ['history', 0],
    ...Object.values(SAGA_RUN_FIELDS).map((field) => [`${field}.events`, 0]),
  ]);

// ── Run record and events ─────────────────────────────────────────────────

/** A workflow with its runs, without the heavy fields. */
async function findWorkflow({ CyberiaSagaWorkflow }, id) {
  const workflow = await CyberiaSagaWorkflow.findById(id, projectionOf())
    .lean()
    .catch(() => null);
  if (!workflow) throw httpError(404, `Saga workflow ${id} not found`);
  return workflow;
}

/**
 * Writes fields of a run and appends its events in one write, each event at the next sequence. The
 * write lands only while `filter` holds: a worker that lost its lease changes nothing. A sequence a
 * concurrent write took makes it read the sequence again.
 * @param {Object} models
 * @param {string} id - The workflow.
 * @param {string} field - The run field.
 * @param {string} runId
 * @param {Object} filter - What else must hold, on paths of the run.
 * @param {Object} fields - Run fields to set.
 * @param {Object[]} [events]
 * @param {Object[]} [history] - Workflow history entries to add.
 * @returns {Promise<boolean>} Whether the write landed.
 */
async function writeRun(models, id, field, runId, filter, fields, events = [], history = []) {
  const on = (entries) => Object.fromEntries(Object.entries(entries).map(([key, value]) => [`${field}.${key}`, value]));
  for (let attempt = 0; attempt < 5; attempt++) {
    const stored = await models.CyberiaSagaWorkflow.findOne(
      { _id: id, [`${field}.id`]: runId, ...on(filter) },
      { [`${field}.sequence`]: 1 },
    ).lean();
    if (!stored) return false;
    const sequence = stored[field].sequence;
    const at = new Date();
    const entries = events.map(
      ({ action, actor = SAGA_RUN_ACTOR, subject = '', reason = '', detail = null }, index) => ({
        sequence: sequence + index + 1,
        action,
        actor,
        subject,
        reason,
        detail,
        at,
      }),
    );
    const { matchedCount } = await models.CyberiaSagaWorkflow.updateOne(
      { _id: id, [`${field}.id`]: runId, [`${field}.sequence`]: sequence, ...on(filter) },
      {
        $set: on(fields),
        ...(entries.length > 0 && { $inc: { [`${field}.sequence`]: entries.length } }),
        ...((entries.length > 0 || history.length > 0) && {
          $push: {
            ...(entries.length > 0 && { [`${field}.events`]: { $each: entries, $slice: -SAGA_RUN_EVENT_LIMIT } }),
            ...(history.length > 0 && { history: { $each: history } }),
          },
        }),
      },
      { timestamps: false },
    );
    if (matchedCount > 0) return true;
  }
  return false;
}

/** Writes fields and events of a run the worker still holds. */
const commit = ({ models, workflow, run, definition, holder }, fields, events, history) =>
  writeRun(models, workflow._id, definition.field, run.id, { 'lease.holder': holder }, fields, events, history);

/** The view of a run of a workflow, read again. */
const viewOf = async (models, id, field) => runView((await findWorkflow(models, id))[field] ?? null);

/** A history entry of a run: its kind and id lead the detail. */
const runEntry = (action, actor, { kind, run }, detail = '', at = new Date()) =>
  historyEntry(action, actor, `${kind} run ${run.id}${detail ? `: ${detail}` : ''}`, at);

/** The steps of a run that pauses or ends: none stays running, and none waits for a next try. */
const settled = (steps) =>
  steps.map((entry) => (entry.status === 'running' ? { ...entry, status: 'pending', nextAttemptAt: null } : entry));

/** The generation a run started that still runs, or undefined. */
const runGeneration = (workflow, run) =>
  workflow.generations.find(({ runId, status }) => runId === run.id && ACTIVE_GENERATION.includes(status));

/** Cancels the generation a run started that still runs. */
async function cancelRunGeneration(models, workflow, run, actor, now) {
  const active = runGeneration(workflow, run);
  if (active)
    await cancelGeneration({ models, id: workflow._id, attempt: active.attempt, actor, now }).catch((error) =>
      logger.warn(`Saga run ${run.id} left generation ${active.attempt}: ${messageOf(error)}`),
    );
}

// ── Moderator requests ────────────────────────────────────────────────────

/**
 * Starts a run of a workflow, or answers the run that holds it: a repeated request starts nothing
 * new. What the run works on comes from its definition: the newest revision for a metadata run, the
 * approved revision for a procedural run, the ready procedural result for a topology run, the approved
 * topology and final review for a publication. A definition may set more workflow fields with the run,
 * in the same write: the baseline a procedural run records.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id
 * @param {string} params.kind - One of {@link SAGA_RUN_KINDS}.
 * @param {string} params.actor
 * @param {{revision:number, review?:string}} params.body - The revision it starts from; a publication
 *   also names the digest of the review it publishes.
 * @param {import('../../../api/types.js').ApiRouterContext} params.options - The host a run reads.
 * @param {Function} [params.check] - The content check: the content CLI by default.
 * @param {Date} [params.now]
 * @returns {Promise<Object>} The run view.
 * @throws {Error} 400 without a revision, or for a field the run does not take; 404 for an unknown
 *   workflow or run; 409 when what the run works on is not ready or changed, its stage is approved, or a
 *   live dependency of the workflow changed.
 * @memberof CyberiaSagaAutoRun
 */
export async function startSagaRun({ models, id, kind, actor, body = {}, options, check, now = new Date() }) {
  const definition = runOf(kind);
  const { field } = definition;
  const unknown = Object.keys(body ?? {}).filter((key) => key !== 'revision' && !definition.takes?.includes(key));
  if (unknown.length > 0) throw httpError(400, `A run does not take ${unknown.join(', ')}`);
  if (!Number.isInteger(body.revision)) throw httpError(400, 'A run names the candidate revision it starts from');
  const workflow = await findWorkflow(models, id);
  if (AUTO_RUN_HOLDS.includes(workflow[field]?.status)) return runView(workflow[field]);
  assertOpen(workflow, definition.stage);
  await assertCurrent({ models, workflow, options, now });
  const {
    basis,
    config = null,
    fields = {},
  } = await definition.start({
    models,
    workflow,
    revision: body.revision,
    body,
    options,
    check,
  });
  const run = {
    id: randomUUID(),
    status: 'queued',
    requestedBy: actor,
    requestedAt: now,
    seed: deriveSeed(String(workflow._id), basis.digest, `saga-${kind}-run`),
    config,
    basis,
    steps: [],
    sequence: 1,
    events: [
      {
        sequence: 1,
        action: 'run.started',
        actor,
        subject: '',
        reason: `Started on revision ${basis.revision}`,
        detail: null,
        at: now,
      },
    ],
  };
  const { matchedCount } = await models.CyberiaSagaWorkflow.updateOne(
    {
      _id: workflow._id,
      'candidates.revision': basis.newest,
      $or: [{ [field]: null }, { [`${field}.status`]: { $nin: AUTO_RUN_HOLDS } }],
    },
    {
      $set: { [field]: run, ...fields },
      $push: { history: runEntry('run.started', actor, { kind, run }, `revision ${basis.revision}`, now) },
    },
    { timestamps: false },
  );
  if (matchedCount === 0) {
    const again = await findWorkflow(models, id);
    if (AUTO_RUN_HOLDS.includes(again[field]?.status)) return runView(again[field]);
    throw httpError(409, 'The workflow changed meanwhile: review it again');
  }
  return await viewOf(models, id, field);
}

/**
 * Asks a run to pause: the worker pauses it after the operation that runs.
 * @param {{models:Object, id:string, kind:string, actor:string, now?:Date}} params
 * @returns {Promise<Object>} The run view.
 * @throws {Error} 409 when the run is not active.
 * @memberof CyberiaSagaAutoRun
 */
export async function pauseSagaRun({ models, id, kind, actor, now = new Date() }) {
  const { field } = runOf(kind);
  const run = (await findWorkflow(models, id))[field];
  if (!ACTIVE.includes(run?.status)) throw httpError(409, `No ${kind} run of this workflow runs`);
  await models.CyberiaSagaWorkflow.updateOne(
    { _id: id, [`${field}.id`]: run.id, [`${field}.status`]: { $in: ACTIVE }, [`${field}.request`]: null },
    {
      $set: { [`${field}.request`]: { action: 'pause', by: actor, at: now } },
      $push: { history: runEntry('run.paused', actor, { kind, run }, '', now) },
    },
    { timestamps: false },
  );
  return await viewOf(models, id, field);
}

/**
 * Resumes a paused run, a run that waits for a human, or a run its definition recovers (a publication
 * that ended after a write), from its last recorded step. Every step that waits for a human runs
 * again. `skip` continues without the step the run waits on: it is skipped with the moderator's name,
 * and its findings stay. A required step is never skipped. A resume before the worker applied a pause
 * takes it back.
 * @param {{models:Object, id:string, kind:string, actor:string, body?:{skip?:boolean}}} params
 * @returns {Promise<Object>} The run view.
 * @throws {Error} 400 for a skip of a run that waits for nobody; 409 for a run that stops or does not
 *   hold, a skip of a required step, or a stale workflow.
 * @memberof CyberiaSagaAutoRun
 */
export async function resumeSagaRun({ models, id, kind, actor, body = {} }) {
  const { field, recovers } = runOf(kind);
  const { skip = false } = body ?? {};
  if (typeof skip !== 'boolean') throw httpError(400, 'skip is true or false');
  const workflow = await findWorkflow(models, id);
  assertOpen(workflow);
  const run = workflow[field];
  if (run?.request?.action === 'stop') throw httpError(409, 'The run stops');
  if (ACTIVE.includes(run?.status) && run.request?.action === 'pause') {
    await models.CyberiaSagaWorkflow.updateOne(
      { _id: id, [`${field}.id`]: run.id, [`${field}.request.action`]: 'pause' },
      { $set: { [`${field}.request`]: null } },
      { timestamps: false },
    );
    await holdRunGeneration({ models, id, runId: run.id, hold: false });
    return await viewOf(models, id, field);
  }
  if (!['paused', 'waiting_for_human'].includes(run?.status) && !recovers?.(run))
    throw httpError(409, 'Only a paused run, a run that waits for a human, or a publication that wrote, resumes');
  if (skip && run.status !== 'waiting_for_human') throw httpError(400, 'Only a step that waits for a human is skipped');
  const waiting = run.waiting?.stepId;
  const held = run.steps.find((entry) => entry.id === waiting);
  if (skip && held?.required) throw httpError(409, `${held.title} is required: fix it, then resume`);
  const steps = run.steps.map((entry) =>
    skip && entry.id === waiting
      ? { ...entry, status: 'skipped', skippedBy: actor, finishedAt: new Date() }
      : entry.status === 'blocked'
        ? { ...entry, status: 'pending', attempts: 0, nextAttemptAt: null }
        : entry,
  );
  const resumed = await writeRun(
    models,
    id,
    field,
    run.id,
    { status: run.status, request: null },
    { status: 'running', waiting: null, steps, replans: 0, finishedAt: null },
    [
      {
        action: 'run.resumed',
        actor,
        reason: skip ? `Continued without ${waiting}` : 'Resumed',
        detail: skip ? { skipped: waiting } : null,
      },
    ],
    [runEntry('run.resumed', actor, { kind, run }, skip ? `without ${waiting}` : '')],
  );
  if (!resumed) throw httpError(409, 'The run changed meanwhile: read it again');
  await holdRunGeneration({ models, id, runId: run.id, hold: false });
  return await viewOf(models, id, field);
}

/**
 * Asks a run to stop: the generation it started stops at once with its LLM request, and the worker
 * ends the run after the operation that runs. Nothing the stopped work answers later is stored. Every
 * candidate and record stays, and what another domain made stays with it. A run that ended answers as
 * it is.
 * @param {{models:Object, id:string, kind:string, actor:string, now?:Date}} params
 * @returns {Promise<Object|null>} The run view.
 * @memberof CyberiaSagaAutoRun
 */
export async function stopSagaRun({ models, id, kind, actor, now = new Date() }) {
  const { field } = runOf(kind);
  const workflow = await findWorkflow(models, id);
  const run = workflow[field];
  if (AUTO_RUN_HOLDS.includes(run?.status)) {
    await models.CyberiaSagaWorkflow.updateOne(
      { _id: id, [`${field}.id`]: run.id, [`${field}.status`]: { $in: AUTO_RUN_HOLDS } },
      {
        $set: { [`${field}.request`]: { action: 'stop', by: actor, at: now } },
        $push: { history: runEntry('run.stop_requested', actor, { kind, run }, '', now) },
      },
      { timestamps: false },
    );
    await cancelRunGeneration(models, workflow, run, actor, now);
  }
  return await viewOf(models, id, field);
}

/**
 * What a reset of a run does, before it does it: the run it removes, the generation it stops, what it
 * does to each map population the run worked on (`superseded`, or kept with why), and the topology
 * candidate it discards. The reset applies this same list, so the preview is never the only safety.
 * Every revision, generation, earlier approval, published record and history entry stays.
 * @param {{models:Object, id:string, kind:string, options:Object}} params
 * @returns {Promise<{run:Object, working:boolean, generation:number|null, populations:Object[],
 *   candidate:number|null}|null>} Null when the run never ran.
 * @memberof CyberiaSagaAutoRun
 */
export async function sagaResetImpact({ models, id, kind, options }) {
  const definition = runOf(kind);
  const workflow = await findWorkflow(models, id);
  const run = workflow[definition.field];
  if (!run) return null;
  return {
    run: { id: run.id, status: run.status, revision: run.basis?.revision ?? null },
    working: ACTIVE.includes(run.status),
    generation: runGeneration(workflow, run)?.attempt ?? null,
    populations: definition.resetImpact ? await definition.resetImpact({ run, options }) : [],
    candidate: definition.discards && workflow.topology ? workflow.topology.revision : null,
  };
}

/**
 * Supersedes what each run of a workflow made and no publication took yet: each open map population
 * of its procedural run ({@link sagaResetImpact}). Its drafts stay as history.
 * @param {{workflow:Object, actor:string, options:Object}} params - The workflow with its runs.
 * @returns {Promise<void>}
 * @memberof CyberiaSagaAutoRun
 */
export async function supersedeRunDrafts({ workflow, actor, options }) {
  for (const kind of SAGA_RUN_KINDS) {
    const definition = runOf(kind);
    const run = workflow[definition.field];
    if (run && definition.resetImpact)
      await definition.reset({ impact: await definition.resetImpact({ run, options }), actor, options });
  }
}

/**
 * Resets a run that does not work and whose stage holds no approval: a paused, waiting or ended run
 * goes with its plan and events, the generation it started that still runs stops, and it supersedes
 * and discards what {@link sagaResetImpact} names, so the next run starts from the live state and the
 * approved revision. Every revision, generation, earlier approval, published record and history entry
 * stays. A second reset finds nothing to do.
 * @param {{models:Object, id:string, kind:string, actor:string, options:Object, now?:Date}} params
 * @returns {Promise<null>}
 * @throws {Error} 409 while the run works, once its stage is approved, or on a stale workflow: only a
 *   reset of the workflow changes those.
 * @memberof CyberiaSagaAutoRun
 */
export async function resetSagaRun({ models, id, kind, actor, options, now = new Date() }) {
  const definition = runOf(kind);
  const { field } = definition;
  const workflow = await findWorkflow(models, id);
  const run = workflow[field];
  if (!run) return null;
  assertOpen(workflow, definition.stage);
  if (ACTIVE.includes(run.status)) throw httpError(409, 'The run works: stop it, then reset it');
  if (definition.discards && Object.values(SAGA_RUN_FIELDS).some((name) => ACTIVE.includes(workflow[name]?.status)))
    throw httpError(409, 'Another run of this workflow works: wait for it to end, then reset this one');
  if (definition.resetImpact)
    await definition.reset({ impact: await definition.resetImpact({ run, options }), actor, options });
  const { matchedCount } = await models.CyberiaSagaWorkflow.updateOne(
    { _id: id, [`${field}.id`]: run.id, [`${field}.status`]: { $nin: ACTIVE } },
    {
      $set: { [field]: null, ...Object.fromEntries((definition.discards ?? []).map((name) => [name, null])) },
      $push: { history: runEntry('run.reset', actor, { kind, run }, run.status, now) },
    },
    { timestamps: false },
  );
  if (matchedCount === 0) throw httpError(409, 'The run changed meanwhile: read it again');
  await cancelRunGeneration(models, workflow, run, actor, now);
  return null;
}

/**
 * A run of a workflow.
 * @param {Object} models
 * @param {string} id
 * @param {string} kind
 * @returns {Promise<Object|null>} The run view; null when it never ran.
 * @memberof CyberiaSagaAutoRun
 */
export const getSagaRun = (models, id, kind) => viewOf(models, id, runOf(kind).field);

/**
 * The events of a run after a sequence, in order, a bounded page at a time: the history a client reads
 * again after a reconnection, from the last sequence it holds.
 * @param {Object} models
 * @param {string} id
 * @param {string} kind
 * @param {{afterSequence?:string|number, limit?:string|number}} [query]
 * @returns {Promise<{runId:string, events:Object[], last:number, sequence:number, more:boolean}>}
 * @throws {Error} 400 for a cursor or a limit that is not a whole number.
 * @memberof CyberiaSagaAutoRun
 */
export async function sagaRunEvents({ CyberiaSagaWorkflow }, id, kind, { afterSequence = 0, limit = EVENT_PAGE } = {}) {
  const { field } = runOf(kind);
  const [from, size] = [Number(afterSequence), Math.min(Number(limit), EVENT_PAGE)];
  if (!Number.isInteger(from) || from < 0) throw httpError(400, 'afterSequence is a whole number');
  if (!Number.isInteger(size) || size < 1) throw httpError(400, `limit is a whole number from 1 to ${EVENT_PAGE}`);
  const workflow = await CyberiaSagaWorkflow.findById(id, {
    [`${field}.id`]: 1,
    [`${field}.sequence`]: 1,
    [`${field}.events`]: 1,
  })
    .lean()
    .catch(() => null);
  if (!workflow) throw httpError(404, `Saga workflow ${id} not found`);
  const run = workflow[field];
  if (!run) return { runId: '', events: [], last: from, sequence: 0, more: false };
  const events = run.events.filter(({ sequence }) => sequence > from).slice(0, size);
  const last = events.at(-1)?.sequence ?? from;
  return { runId: run.id, events, last, sequence: run.sequence, more: last < run.sequence };
}

// ── Worker ────────────────────────────────────────────────────────────────

/**
 * Leases the next run of a kind the worker advances: an active run, or a held run a stop waits for,
 * with no live lease. A run of an ignored saga waits until the saga is no longer ignored.
 * @param {{models:Object, kind:string, holder:string, now?:Date, exclude?:Array}} params
 * @returns {Promise<Object|null>} The leased workflow, or null.
 * @memberof CyberiaSagaAutoRun
 */
export function claimSagaRun({ models, kind, holder, now = new Date(), exclude = [] }) {
  const { field } = runOf(kind);
  return models.CyberiaSagaWorkflow.findOneAndUpdate(
    {
      _id: { $nin: exclude },
      sagaCode: { $nin: [...ignoredSagas()] },
      $and: [
        {
          $or: [
            { [`${field}.status`]: { $in: ACTIVE } },
            { [`${field}.status`]: { $in: AUTO_RUN_HOLDS }, [`${field}.request.action`]: 'stop' },
          ],
        },
        { $or: [{ [`${field}.lease`]: null }, { [`${field}.lease.expiresAt`]: { $lt: now } }] },
      ],
    },
    { $set: { [`${field}.lease`]: { holder, expiresAt: new Date(now.getTime() + LEASE_MS) } } },
    { returnDocument: 'after', projection: projectionOf(), timestamps: false },
  ).lean();
}

/** The statuses of a step the run still works on. */
const OPEN = Object.freeze(['pending', 'running']);
const SETTLED = Object.freeze(['done', 'skipped']);

/**
 * The step a run advances now: an open step whose earlier steps are done or skipped, the step that
 * waited longest among the steps of another domain, else the first one in order, once it is due. While
 * no step can run, a blocked step holds the run for a human.
 * @param {Object[]} steps
 * @param {Date} now
 * @returns {{index:number|null, hold?:number}} `index` -1 while every runnable step waits, null when no
 *   step is open or blocked; `hold` the index of the step that waits for a human.
 * @memberof CyberiaSagaAutoRun
 */
export function nextStep(steps, now) {
  const byId = new Map(steps.map((entry) => [entry.id, entry]));
  const due = (entry) => !entry.nextAttemptAt || new Date(entry.nextAttemptAt) <= now;
  const waited = (entry) => (entry.nextAttemptAt ? new Date(entry.nextAttemptAt).getTime() : 0);
  const ready = steps
    .map((entry, index) => ({ step: entry, index }))
    .filter(
      ({ step: entry }) =>
        OPEN.includes(entry.status) && entry.after.every((id) => SETTLED.includes(byId.get(id)?.status ?? 'done')),
    );
  if (ready.length === 0) {
    const blocked = steps.findIndex(({ status }) => status === 'blocked');
    return blocked >= 0
      ? { index: -1, hold: blocked }
      : { index: steps.some(({ status }) => OPEN.includes(status)) ? -1 : null };
  }
  const delegated = ready
    .filter(({ step: entry }) => ['visual', 'populations', 'renders'].includes(entry.kind) && due(entry))
    .sort((a, b) => waited(a.step) - waited(b.step));
  if (delegated.length > 0) return { index: delegated[0].index };
  const first = ready.find(({ step: entry }) => due(entry));
  return { index: first ? first.index : -1 };
}

/**
 * Advances a leased run by one operation: it applies a stop or a pause, ends a run whose basis
 * changed or whose workflow is stale (a check of the live dependencies comes before each plan), plans,
 * plans a metadata run again after a revision it did not make, runs the next step, holds for a human,
 * or ends the run with its summary.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {Object} params.workflow - A workflow whose run of `kind` this worker leased.
 * @param {string} params.kind
 * @param {string} params.holder
 * @param {Object} params.options - The API context.
 * @param {{check?:Function, migrate?:Function}} [params.deps] - The content check and migration of the
 *   content CLI, by default.
 * @param {Date} [params.now]
 * @returns {Promise<string>} The status of the run after the operation.
 * @memberof CyberiaSagaAutoRun
 */
export async function advanceSagaRun({ models, workflow, kind, holder, options, deps = {}, now = new Date() }) {
  const definition = runOf(kind);
  const run = workflow[definition.field];
  const context = {
    models,
    workflow,
    run,
    kind,
    definition,
    holder,
    options,
    now,
    check: deps.check ?? checkSagaPackage,
    migrate: deps.migrate ?? migrateSagaPackage,
  };
  if (run.request?.action === 'stop')
    return await end(context, 'cancelled', {
      action: 'run.stopped',
      actor: run.request.by,
      reason: 'A moderator stopped the run',
    });
  const stale =
    workflow.stale ?? (run.status === 'running' ? null : await refreshStale({ models, workflow, options, now }));
  const outdated = stale ? staleMessage(stale) : (definition.stale?.(workflow, run) ?? '');
  if (outdated) return await end(context, 'cancelled', { action: 'run.outdated', reason: outdated });
  if (run.request?.action === 'pause') {
    if ((await holdRunGeneration({ models, id: workflow._id, runId: run.id, hold: true, now })) === 'running') {
      await commit(context, { lease: null });
      return run.status;
    }
    const paused = await commit(context, { status: 'paused', request: null, lease: null, steps: settled(run.steps) }, [
      { action: 'run.paused', actor: run.request.by, reason: 'Paused at a safe boundary: no work runs' },
    ]);
    return paused ? 'paused' : run.status;
  }
  if (run.status !== 'running')
    return await plan(context, 'plan.completed').catch((error) => planFailed(context, error));
  const newest = workflow.candidates.at(-1);
  if (definition.replans && newest.revision !== run.basis.newest && !definition.made(workflow, run, newest)) {
    if (run.replans >= MAX_REPLANS)
      return await hold(
        context,
        run.steps[0].id,
        'The candidates change faster than the run plans: pause it, finish the edits, then resume',
      );
    return await plan(context, 'run.replanned').catch((error) => planFailed(context, error));
  }
  const { index, hold: held } = nextStep(run.steps, now);
  if (held !== undefined) return await hold(context, run.steps[held].id, reasonOf(run.steps[held]));
  if (index === null) return await review(context);
  if (index < 0) {
    await commit(context, { lease: null });
    return run.status;
  }
  const current = run.steps[index];
  let result;
  try {
    result = await definition.executors[current.kind]({ ...context, step: current });
  } catch (error) {
    result = failure(context, current, error);
  }
  return await record(context, index, result);
}

/**
 * Advances every run that waits for the worker, one operation each, run kind after run kind.
 * @param {{models:Object, options:Object, holder:string, deps?:Object, now?:Date}} params
 * @returns {Promise<number>} Runs advanced.
 * @memberof CyberiaSagaAutoRun
 */
export async function drainSagaRuns({ models, options, holder, deps, now = new Date() }) {
  let advanced = 0;
  for (const kind of SAGA_RUN_KINDS) {
    const definition = runOf(kind);
    const seen = [];
    for (let workflow = await claimSagaRun({ models, kind, holder, now }); workflow;) {
      seen.push(workflow._id);
      try {
        await advanceSagaRun({ models, workflow, kind, holder, options, deps, now });
      } catch (error) {
        logger.warn(`The ${kind} run of saga workflow ${workflow._id} failed an operation: ${messageOf(error)}`);
        await commit({ models, workflow, run: workflow[definition.field], definition, holder }, { lease: null });
      }
      workflow = await claimSagaRun({ models, kind, holder, now, exclude: seen });
    }
    advanced += seen.length;
  }
  return advanced;
}

// ── Transitions ───────────────────────────────────────────────────────────

/** Why a blocked step waits: its last blocker or decision. */
const reasonOf = (entry) =>
  entry.findings.findLast(({ level }) => level === 'blocker' || level === 'decision')?.message ?? entry.title;

/** A step as a plan writes it: pending, with nothing done yet. */
const pendingStep = (entry, output = null) => ({
  ...entry,
  status: 'pending',
  attempts: 0,
  startedAt: null,
  finishedAt: null,
  nextAttemptAt: null,
  output,
  findings: [],
  error: null,
  skippedBy: '',
});

/**
 * Plans the run: its definition reads what the run works on and answers the steps; the first step is
 * done at plan time with what it read. A step a moderator skipped stays skipped.
 */
async function plan(context, action) {
  const { run, now, definition } = context;
  const planned = await definition.plan(context, action);
  const previous = new Map(run.steps.map((entry) => [entry.id, entry]));
  const steps = planned.steps.map((entry, index) => {
    if (index === 0)
      return {
        ...pendingStep(entry, planned.output),
        status: 'done',
        startedAt: now,
        finishedAt: now,
        findings: planned.findings,
      };
    const before = previous.get(entry.id);
    if (before?.status === 'skipped') return before;
    if (entry.keep) return before;
    return pendingStep(entry, entry.output ?? null);
  });
  const basis = planned.basis ?? run.basis;
  const fingerprint = planFingerprint({ seed: run.seed, basis, steps });
  const written = await commit(
    context,
    {
      status: 'running',
      startedAt: run.startedAt ?? now,
      steps: steps.map(({ keep, ...entry }) => entry),
      basis,
      fingerprint,
      failures: 0,
      replans: action === 'run.replanned' ? run.replans + 1 : 0,
      waiting: null,
      lease: null,
    },
    [
      {
        action,
        reason: planned.reason ?? `${plural(steps.length, 'step')} for revision ${basis.revision}`,
        detail: { fingerprint, basis, ...planned.detail },
      },
    ],
  );
  return written ? 'running' : run.status;
}

/**
 * The outcome of a plan that threw: a refusal fails the run at once, a transient error after
 * {@link MAX_ATTEMPTS} plans in a row. A failed run keeps every candidate and record.
 */
async function planFailed(context, error) {
  const { run, now } = context;
  const message = messageOf(error);
  const failures = (run.failures ?? 0) + 1;
  const refused = error?.status >= 400 && error?.status < 500;
  logger.warn(`Saga run ${run.id} could not plan (${failures}): ${message}`);
  if (!refused && failures < MAX_ATTEMPTS) {
    await commit(context, { failures, lease: null });
    return run.status;
  }
  const failed = await commit(
    context,
    {
      status: 'failed',
      failures,
      finishedAt: now,
      error: { message, retryable: !refused, at: now },
      steps: settled(run.steps),
      lease: null,
    },
    [{ action: 'run.failed', reason: `The run cannot plan: ${message}. Start a new run once it is fixed` }],
    [runEntry('run.ended', SAGA_RUN_ACTOR, context, 'failed', now)],
  );
  return failed ? 'failed' : run.status;
}

/** Holds a run for a human at a step, with the reason. */
async function hold(context, stepId, reason) {
  const held = await commit(context, { status: 'waiting_for_human', waiting: { stepId, reason }, lease: null }, [
    { action: 'run.waiting_for_human', reason, detail: { stepId } },
  ]);
  return held ? 'waiting_for_human' : context.run.status;
}

/**
 * Ends a run, and cancels the generation it started that still runs; every candidate and record
 * stays. A failed run records its error.
 */
async function end(context, status, event, { steps = context.run.steps, error = null } = {}) {
  const { models, workflow, run, now } = context;
  const ended = await commit(
    context,
    {
      status,
      finishedAt: now,
      request: null,
      waiting: null,
      lease: null,
      steps: settled(steps),
      ...(error && { error }),
    },
    [event],
    [runEntry('run.ended', event.actor ?? SAGA_RUN_ACTOR, context, `${status}: ${event.reason}`, now)],
  );
  if (!ended) return run.status;
  await cancelRunGeneration(models, workflow, run, event.actor ?? SAGA_RUN_ACTOR, now);
  return status;
}

/** Ends a run whose steps are all settled, with the summary of its validated outputs. */
async function review(context) {
  const { run, now, definition } = context;
  const summary = await definition.summarize(context);
  const ended = await commit(
    context,
    { status: 'ready_for_review', finishedAt: now, summary, lease: null },
    [
      {
        action: 'run.ended',
        reason: summary.label,
        detail: {
          outcome: summary.outcome,
          blockers: summary.blockers?.length ?? 0,
          decisions: summary.decisions?.length ?? 0,
          warnings: summary.warnings?.length ?? 0,
        },
      },
    ],
    [runEntry('run.ended', SAGA_RUN_ACTOR, context, summary.label, now)],
  );
  return ended ? 'ready_for_review' : run.status;
}

/**
 * The outcome of a step that threw. A conflict tries the step once more on fresh reads; the same
 * refusal twice, or any other refusal of a domain operation, waits for a human with the category the
 * refusal names. Anything else is transient: the step tries again after a wait, and waits for a human
 * after {@link MAX_ATTEMPTS}.
 */
function failure({ run, now }, entry, error) {
  const status = error?.status;
  const message = messageOf(error);
  const category = error?.category ?? 'decision';
  if (status === 409 && entry.error?.message !== message)
    return { status: 'pending', step: { error: { message, retryable: false, category, at: now } } };
  if (status >= 400 && status < 500) return outcome.blocked({}, message, [], category);
  const attempts = entry.attempts + 1;
  logger.warn(`Saga run ${run.id} step ${entry.id} failed try ${attempts}: ${message}`);
  const cause = { message, retryable: true, at: now };
  if (attempts >= MAX_ATTEMPTS)
    return outcome.blocked({ attempts, error: cause }, `${entry.title} failed ${attempts} times: ${message}`);
  return {
    status: 'pending',
    step: { attempts, error: cause, nextAttemptAt: new Date(now.getTime() + BACKOFF_MS * 2 ** (attempts - 1)) },
  };
}

/**
 * Records the outcome of a step with its events and the basis it leaves the run on, in one write that
 * releases the lease. A step that made a candidate the next steps depend on plans the run again.
 */
async function record(context, index, result) {
  const { run, now } = context;
  const entry = run.steps[index];
  if (result.status === 'failed') {
    const message = result.step.error.message;
    return await end(
      context,
      'failed',
      { action: 'run.failed', reason: `${entry.title}: ${message}`, detail: { stepId: entry.id } },
      {
        steps: run.steps.map((other, at) =>
          at === index ? { ...other, ...result.step, status: 'failed', finishedAt: now } : other,
        ),
        error: { message: `${entry.title}: ${message}`, retryable: true, at: now },
      },
    );
  }
  const next = {
    ...entry,
    ...result.step,
    findings: (result.step?.findings ?? (result.status === 'done' ? [] : entry.findings)).slice(0, FINDING_LIMIT),
    status: result.status,
    startedAt: entry.startedAt ?? now,
    finishedAt: ['done', 'blocked'].includes(result.status) ? now : null,
    ...(result.status === 'done' && { error: null, nextAttemptAt: null }),
  };
  const fields = {
    steps: run.steps.map((other, at) => (at === index ? next : other)),
    replans: result.status === 'done' ? 0 : run.replans,
    lease: null,
    ...(result.basis && { basis: result.basis }),
    ...(result.plan && { status: 'planning' }),
  };
  if (!(await commit(context, fields, result.events ?? []))) return run.status;
  return result.plan ? 'planning' : 'running';
}
