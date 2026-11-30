/**
 * Semantic generations of the Saga Engine: durable jobs a background worker runs, one generator step
 * at a time, under a lease.
 *
 * A generation is queued with a frozen request and the provenance of the content it runs on. A worker
 * claims it with a lease and runs its next step through the cyberia-content CLI. It stores a result
 * only while it holds the lease and no cancel waits, so a stale worker stores nothing. A worker that
 * dies loses its lease when it expires; the next claim resumes at the first step not done. A step
 * that fails on a transient error runs again after a doubling wait, up to {@link MAX_ATTEMPTS} times;
 * a request the generator refuses fails the generation for good. A cancel kills the running step and
 * its LLM request within one heartbeat, and its answer is discarded. A pause of the run that started
 * it lets the running step end, then holds the generation `paused` until the run resumes. A package
 * that passes the content rules becomes the next candidate of its workflow, only while the generation
 * and its run still hold, and never replaces an earlier one. A package with findings fails the
 * generation and keeps them, and so does a package whose newest revision a moderator replaced while it
 * ran: its state holds the package for a moderator to review by hand. A repair, an addition or a rework
 * a moderator asks for ends as a proposal: the moderator accepts it as the next candidate, or rejects it.
 *
 * @module src/projects/cyberia/saga/saga-generation.js
 * @namespace CyberiaSagaGeneration
 */
import { loggerFactory } from '../../../server/ops/logger.js';
import { ACTIVE_GENERATION } from '../../../api/cyberia-saga-workflow/cyberia-saga-workflow.model.js';
import { AUTO_RUN_HOLDS, SAGA_OPERATIONS } from '../../../client/components/cyberia/SharedDefaultsCyberia.js';
import { contentArtifact, contentCheckoutRevision, ignoredSagas } from '../content/content-artifact.js';
import { assertContentSources, runGenerationStep, runtimeContractDigest } from './content-cli.js';
import {
  appendCandidate,
  assertOpen,
  candidateDigest,
  checkDrafts,
  checkRequest,
  generationContext,
  historyEntry,
  narrativeOf,
  proposalOf,
  readCandidate,
  readWorkflow,
  requestOf,
  workflowModels,
} from './saga-workflow.js';

const logger = loggerFactory(import.meta);

/** The runs one step gets before its generation fails. */
export const MAX_ATTEMPTS = 3;
/** How long a claim holds a generation before another worker may take it. */
const LEASE_MS = 2 * 60 * 1000;
/** How often a running step renews its lease and looks for a cancel. */
const HEARTBEAT_MS = 5 * 1000;
/** The log lines a step keeps, newest last. */
const LOG_LINES = 40;
/** The wait before a step that failed on a transient error runs again, doubled each try. */
const RETRY_MS = 30 * 1000;
/** The findings a failed generation keeps of its package. */
const FINDING_LIMIT = 50;

const httpError = (status, message) => Object.assign(new Error(message), { status, expected: true });
const messageOf = (error) => String(error?.message ?? error);

/** Where a generation runs from: the served artifact and the content checkout. */
function provenanceOf() {
  let manifest = {};
  try {
    manifest = contentArtifact().manifest;
  } catch {
    manifest = {};
  }
  return {
    contentVersion: manifest.contentVersion ?? '',
    artifactSchema: manifest.schemaVersion ?? null,
    artifactRevision: manifest.sourceRevision ?? '',
    checkoutRevision: contentCheckoutRevision(),
    contract: runtimeContractDigest(),
  };
}

/** The next step of a generator state: the first of its steps it has not done. */
const nextStepOf = ({ steps, done }) => steps.find((step) => !done.includes(step)) ?? null;

/** The longest instruction a rework or an addition takes, and the longest package text a rework reads. */
export const INSTRUCTION_LIMIT = 4000;
const SOURCE_LIMIT = 1024 * 1024;

/**
 * The rework of a request body: what the moderator asks the package to become, and the text of a
 * package that does not parse, when the rework starts from it.
 * @param {*} rework
 * @returns {{instruction:string, source:string}|null} Null without a rework.
 * @throws {Error} 400 for a malformed rework.
 */
function reworkOf(rework) {
  if (rework === undefined) return null;
  const { instruction = '', source = '', ...unknown } = rework ?? {};
  if (Object.keys(unknown).length > 0)
    throw httpError(400, `A rework does not take ${Object.keys(unknown).join(', ')}`);
  if (typeof instruction !== 'string' || instruction.length > INSTRUCTION_LIMIT)
    throw httpError(400, `A rework instruction is text of at most ${INSTRUCTION_LIMIT} characters`);
  if (typeof source !== 'string' || source.length > SOURCE_LIMIT)
    throw httpError(400, `A rework source is text of at most ${SOURCE_LIMIT} characters`);
  return { instruction: instruction.trim(), source };
}

/**
 * Queues a generation: the next attempt of the workflow. Its request is the narrative context of the
 * workflow with the narrative options of this request (`narrative`), each option it leaves empty at
 * the generator default: the configuration every retry runs again. A `rework` reworks the whole newest
 * revision as its instruction asks, with its target world (`world`), or the text of a package that does
 * not parse (`source`). A
 * `prepared` request is a repair or an addition of the newest revision the metadata review checked,
 * with no narrative option. A rework, a repair and an addition end as a proposal ({@link proposalOf}),
 * and a new generation supersedes the proposal that waits. A metadata run queues a generation with the configuration it froze: a full generation, or a
 * completion of the package of a candidate revision with the coverage it adds and the findings it
 * repairs.
 * @param {Object} params
 * @param {Object} params.models - {@link workflowModels}.
 * @param {string} params.id - The workflow.
 * @param {{narrative?:Object, rework?:{instruction?:string, source?:string}}} [params.body]
 * @param {string} params.actor
 * @param {Object|null} [params.world] - The target world a rework reads, as `worldDocuments` of saga-report.js answers it.
 * @param {{runId:string, request:Object, base:number|null, coverage:Object|null, repair:Object[],
 *   world:Object|null, requestKey:string}} [params.run] - The metadata run that asks for it, its
 *   configuration, and for a completion the base revision, the coverage to add, the findings to repair
 *   with the target world they read, and the key of the request.
 * @param {{revision:number, base:Object, request:Object, requestKey?:string}} [params.prepared] - A repair or
 *   an addition of the revision `revision`: the package it reads (`base`), its checked request, and for a
 *   repair the key of that request.
 * @returns {Promise<Object>} The workflow view.
 * @throws {Error} 400 for an unknown field or a value no generator option takes; 409 while a generation
 *   of the workflow is queued or running, without content sources, or for a prepared request of a
 *   revision that is no longer the newest.
 * @memberof CyberiaSagaGeneration
 */
export async function startGeneration({ models, id, body = {}, actor, world = null, run = null, prepared = null }) {
  assertContentSources();
  const unknown = Object.keys(body ?? {}).filter((key) => !['narrative', 'rework'].includes(key));
  if (unknown.length > 0) throw httpError(400, `A generation does not take ${unknown.join(', ')}`);
  const rework = reworkOf(body.rework);
  const workflow = await models.CyberiaSagaWorkflow.findById(id, {
    context: 1,
    'candidates.revision': 1,
    'candidates.digest': 1,
    'candidates.color': 1,
    'generations.attempt': 1,
    'generations.status': 1,
    'proceduralRun.basis': 1,
    approval: 1,
    dependencies: 1,
    stale: 1,
  })
    .lean()
    .catch(() => null);
  if (!workflow) throw httpError(404, `Saga workflow ${id} not found`);
  assertOpen(workflow, 'metadata');
  if (workflow.generations.some(({ status }) => ACTIVE_GENERATION.includes(status)))
    throw httpError(409, 'A generation of this workflow runs: wait for it or cancel it');
  const newest = workflow.candidates.at(-1)?.revision ?? null;
  const operation = prepared && SAGA_OPERATIONS[proposalOf({ request: prepared.request })];
  if (prepared && prepared.revision !== newest)
    throw httpError(
      409,
      `Revision ${newest} arrived after the ${operation.label.toLowerCase()} read revision ${prepared.revision}: start it again`,
    );
  const completes = run !== null && run.base !== null;
  const baseRevision = completes ? run.base : prepared ? prepared.revision : rework && !rework.source ? newest : null;
  const { effective: request, steps } = await checkRequest(
    run
      ? {
          ...run.request,
          ...(completes && { coverage: run.coverage, repair: run.repair, ...(run.world && { world: run.world }) }),
        }
      : prepared
        ? prepared.request
        : {
            ...requestOf(generationContext(workflow), narrativeOf(body.narrative)),
            ...(rework && { rework: rework.instruction, ...(rework.source && { source: rework.source }) }),
            ...(rework && world && { world }),
          },
  );
  const base = prepared ? prepared.base : baseRevision ? (await readCandidate(models, id, baseRevision)).package : null;
  const now = new Date();
  const attempt = (workflow.generations.at(-1)?.attempt ?? 0) + 1;
  const { modifiedCount } = await models.CyberiaSagaWorkflow.updateOne(
    { _id: id, 'generations.status': { $nin: ACTIVE_GENERATION }, 'generations.attempt': { $ne: attempt } },
    {
      $push: {
        generations: {
          attempt,
          status: 'queued',
          request,
          provenance: provenanceOf(),
          state: { request, steps, done: [], ...(base && { base }) },
          steps: [],
          newest,
          baseRevision,
          runId: run?.runId ?? '',
          requestKey: run?.requestKey ?? prepared?.requestKey ?? '',
          createdBy: actor,
          createdAt: now,
        },
        history: historyEntry(
          'generation.queued',
          actor,
          completes
            ? `generation ${attempt}: completes revision ${run.base}`
            : prepared
              ? `generation ${attempt}: ${operation.running.toLowerCase()} revision ${baseRevision}`
              : rework
                ? `generation ${attempt}: reworks ${baseRevision ? `revision ${baseRevision}` : 'the text of a package'}`
                : `generation ${attempt}`,
          now,
        ),
      },
    },
    { runValidators: true },
  );
  if (modifiedCount === 0) throw httpError(409, 'Another generation started meanwhile: reload the workflow');
  await models.CyberiaSagaWorkflow.updateOne(
    { _id: id },
    {
      $set: {
        'generations.$[p].status': 'rejected',
        'generations.$[p].decidedBy': actor,
        'generations.$[p].decidedAt': now,
      },
    },
    { arrayFilters: [{ 'p.status': 'proposed', 'p.attempt': { $lt: attempt } }] },
  );
  return await readWorkflow(models, id);
}

/** A generation of a workflow, with its state. */
async function findGeneration({ CyberiaSagaWorkflow }, id, attempt) {
  const workflow = await CyberiaSagaWorkflow.findById(id, { generations: { $elemMatch: { attempt: Number(attempt) } } })
    .lean()
    .catch(() => null);
  const generation = workflow?.generations?.[0];
  if (!generation) throw httpError(404, `Saga workflow ${id} has no generation ${attempt}`);
  return generation;
}

/**
 * A generation with its stage results: the generator state after its last step done.
 * @param {Object} models - {@link workflowModels}.
 * @param {string} id
 * @param {number} attempt
 * @returns {Promise<Object>}
 * @memberof CyberiaSagaGeneration
 */
export const readGeneration = (models, id, attempt) => findGeneration(models, id, attempt);

/** The filter of a generation `holder` runs: it holds the lease, and no cancel waits. */
const live = (attempt, holder) => ({
  generations: { $elemMatch: { attempt, status: 'running', 'lease.holder': holder, cancelRequestedAt: null } },
});

/**
 * The filter of a workflow whose generation `holder` still runs: for a generation a run started, that
 * run is still the metadata run of the workflow, holds, and no stop waits.
 */
const fenceOf = ({ attempt, runId }, holder) => ({
  ...live(attempt, holder),
  ...(runId && {
    'metadataRun.id': runId,
    'metadataRun.status': { $in: AUTO_RUN_HOLDS },
    'metadataRun.request.action': { $ne: 'stop' },
  }),
});

/** Updates the generation `attempt` of a workflow while `holder` runs it. */
const held = (models, id, attempt, holder, update, stepId) =>
  models.CyberiaSagaWorkflow.updateOne({ _id: id, ...live(attempt, holder) }, update, {
    arrayFilters: [{ 'g.attempt': attempt }, ...(stepId ? [{ 's.id': stepId }] : [])],
  });

/**
 * Leases the next generation that waits and is due, or runs under an expired lease, to a worker. A
 * generation of an ignored saga waits until the saga is no longer ignored.
 * @param {Object} params
 * @param {Object} params.models - {@link workflowModels}.
 * @param {string} params.holder - The worker.
 * @param {Date} [params.now]
 * @param {number} [params.leaseMs]
 * @returns {Promise<{id:string, attempt:number}|null>}
 * @memberof CyberiaSagaGeneration
 */
export async function claimGeneration({ models, holder, now = new Date(), leaseMs = LEASE_MS }) {
  const eligible = [
    { status: 'queued', retryAt: { $not: { $gt: now } } },
    { status: 'running', 'lease.expiresAt': { $lt: now } },
  ];
  const claimed = await models.CyberiaSagaWorkflow.findOneAndUpdate(
    { sagaCode: { $nin: [...ignoredSagas()] }, generations: { $elemMatch: { $or: eligible } } },
    {
      $set: {
        'generations.$[g].status': 'running',
        'generations.$[g].lease': { holder, expiresAt: new Date(now.getTime() + leaseMs) },
        'generations.$[g].heartbeatAt': now,
      },
    },
    {
      arrayFilters: [
        {
          $or: eligible.map((filter) =>
            Object.fromEntries(Object.entries(filter).map(([key, value]) => [`g.${key}`, value])),
          ),
        },
      ],
      sort: { updatedAt: 1 },
      projection: { 'generations.attempt': 1, 'generations.status': 1, 'generations.lease': 1 },
      returnDocument: 'after',
    },
  ).lean();
  const generation = claimed?.generations.find(({ status, lease }) => status === 'running' && lease?.holder === holder);
  return generation ? { id: String(claimed._id), attempt: generation.attempt } : null;
}

/** Ends a cancelled generation, or holds a paused one, at the boundary between two steps. */
const settle = (models, id, attempt, holder, status, now = new Date()) =>
  models.CyberiaSagaWorkflow.updateOne(
    { _id: id, generations: { $elemMatch: { attempt, status: 'running', 'lease.holder': holder } } },
    {
      $set: {
        'generations.$[g].status': status,
        'generations.$[g].lease': { holder: '', expiresAt: null },
        ...(status === 'cancelled' && { 'generations.$[g].finishedAt': now }),
      },
      $push: { history: historyEntry(`generation.${status}`, 'system:saga-worker', `generation ${attempt}`, now) },
    },
    { arrayFilters: [{ 'g.attempt': attempt }] },
  );

/** Fails a generation for good: its package stays in its state, and no candidate takes it. */
const refuse = (models, id, generation, holder, { code, message, findings = [], outcome = null }, now = new Date()) =>
  held(models, id, generation.attempt, holder, {
    $set: {
      'generations.$[g].status': 'failed',
      'generations.$[g].findings': findings.slice(0, FINDING_LIMIT),
      'generations.$[g].outcome': outcome || null,
      'generations.$[g].lease': { holder: '', expiresAt: null },
      'generations.$[g].finishedAt': now,
      'generations.$[g].error': { message, code, retryable: false, at: now },
    },
    $push: {
      history: historyEntry(
        'generation.failed',
        'system:saga-worker',
        `generation ${generation.attempt}: ${message}`,
        now,
      ),
    },
  });

/**
 * Ends a repair, an addition or a rework with its package as a proposal: no revision takes it until a
 * moderator accepts it. A revision saved after it started makes the proposal stale, and a package and
 * world drafts equal to the revision it read make no proposal: the operation ends `unchanged`, with
 * each finding the LLM could not clear and its reason. A repair records its outcome, a status of
 * REPAIR_OUTCOMES: `no-op` when it changed nothing, else what the `assess` check with no LLM finds of
 * the findings it targets. A repair that changed paths and resolved none of them makes no proposal either.
 */
async function propose(models, id, generation, holder, assess) {
  const { candidates } = await models.CyberiaSagaWorkflow.findById(id, {
    'candidates.revision': 1,
    'candidates.digest': 1,
  }).lean();
  const operation = proposalOf(generation);
  const label = SAGA_OPERATIONS[operation].label.toLowerCase();
  const refusal = (code, message, outcome = null) => refuse(models, id, generation, holder, { code, message, outcome });
  if (candidates.at(-1)?.revision !== generation.newest) {
    const { matchedCount } = await refusal(
      'stale',
      `Revision ${candidates.at(-1)?.revision} arrived after the ${label} started: start it again on the newest revision`,
    );
    if (matchedCount > 0) return 'failed';
    await settle(models, id, generation.attempt, holder, 'cancelled');
    return 'cancelled';
  }
  const read = candidates.at(-1);
  const targets = (generation.request.repair ?? []).map(({ findingId }) => findingId).filter(Boolean);
  if (candidateDigest(generation.state.package, await generationDrafts(models, id, generation)) === read.digest) {
    const unresolved = generation.state.unresolved ?? [];
    const reason = unresolved.map(({ definition, reason: why }) => `${definition}, ${why}`).join('; ');
    await refusal(
      'unchanged',
      `The ${label} changed nothing in revision ${read.revision}${reason ? `: ${reason}` : ''}. Its findings stay: correct them in Semantic package, or ask for another operation`,
      operation === 'repair' && {
        status: 'no-op',
        asked: targets.length,
        resolved: [],
        remaining: targets,
        changed: 0,
        reason,
      },
    );
    return 'failed';
  }
  const outcome = operation === 'repair' ? await assess({ models, id, generation }) : null;
  if (outcome?.status === 'failed') {
    await refusal(
      'unresolved',
      `The ${label} of revision ${read.revision} makes no proposal: ${outcome.reason}. Its findings stay: correct them in Semantic package, or ask for another operation`,
      outcome,
    );
    return 'failed';
  }
  const { findings = [] } = generation.state;
  const now = new Date();
  await held(models, id, generation.attempt, holder, {
    $set: {
      'generations.$[g].status': 'proposed',
      'generations.$[g].findings': findings.slice(0, FINDING_LIMIT),
      'generations.$[g].outcome': outcome,
      'generations.$[g].lease': { holder: '', expiresAt: null },
      'generations.$[g].finishedAt': now,
    },
    $push: {
      history: historyEntry(
        'generation.proposed',
        'system:saga-worker',
        `generation ${generation.attempt}: a ${operation} of revision ${generation.newest} with ${findings.length} content finding(s)${outcome ? `, ${outcome.status}` : ''}, for review`,
        now,
      ),
    },
  });
  return 'proposed';
}

/**
 * The world drafts of the candidate a generation makes: the drafts of its base revision, with each
 * world document the generation drafted over them. Each new draft keeps, as its base, what the store
 * held when the request read the world.
 * @param {Object} models - {@link workflowModels}.
 * @param {string} id
 * @param {Object} generation - The generation with its state.
 * @returns {Promise<Object[]>}
 * @throws {Error} 400 for a malformed draft.
 * @memberof CyberiaSagaGeneration
 */
export async function generationDrafts(models, id, generation) {
  const base = generation.baseRevision ? (await readCandidate(models, id, generation.baseRevision)).drafts : [];
  const read = generation.request.world?.documents ?? [];
  const drafted = (generation.state.drafts ?? []).map((draft) => {
    const seen = read.find(({ domain, code }) => domain === draft.domain && code === draft.code);
    return { ...draft, base: seen?.base ?? null };
  });
  const same = (left) => (right) => left.domain === right.domain && left.code === right.code;
  return checkDrafts([...base.filter((draft) => !drafted.some(same(draft))), ...drafted]);
}

/**
 * Turns the package of a generation into the next candidate and completes it. The LLM proposes and the
 * content rules decide: a package with content findings fails the generation, and so does a package
 * whose base a moderator replaced meanwhile.
 */
async function complete(models, id, generation, holder, assess) {
  const { package: pkg, findings = [] } = generation.state;
  if (proposalOf(generation)) return await propose(models, id, generation, holder, assess);
  if (findings.length > 0) {
    await refuse(models, id, generation, holder, {
      code: 'invalid',
      message: `The generated package fails ${findings.length} content rule(s): ${findings[0].id}: ${findings[0].message}`,
      findings,
    });
    return 'failed';
  }
  let drafts;
  try {
    drafts = await generationDrafts(models, id, generation);
  } catch (error) {
    if (error.status !== 400) throw error;
    await refuse(models, id, generation, holder, { code: 'invalid', message: `A world draft: ${messageOf(error)}` });
    return 'failed';
  }
  let candidate;
  try {
    candidate = await appendCandidate({
      models,
      id,
      pkg,
      drafts,
      kind: 'generated',
      actor: generation.createdBy,
      parent: generation.baseRevision,
      generation: generation.attempt,
      newest: generation.newest,
      fence: fenceOf(generation, holder),
    });
  } catch (error) {
    if (error.status !== 409) throw error;
    const { matchedCount } = await refuse(models, id, generation, holder, { code: 'stale', message: messageOf(error) });
    if (matchedCount > 0) return 'failed';
    await settle(models, id, generation.attempt, holder, 'cancelled');
    return 'cancelled';
  }
  const now = new Date();
  await held(models, id, generation.attempt, holder, {
    $set: {
      'generations.$[g].status': 'completed',
      'generations.$[g].candidate': candidate.revision,
      'generations.$[g].lease': { holder: '', expiresAt: null },
      'generations.$[g].finishedAt': now,
    },
    $push: {
      history: historyEntry(
        'generation.completed',
        'system:saga-worker',
        `generation ${generation.attempt}: revision ${candidate.revision}, ${findings.length} generator finding(s)`,
        now,
      ),
    },
  });
  return 'completed';
}

/**
 * Runs a leased generation step after step until it completes, fails, waits for a retry, is
 * cancelled, or loses its lease. Each step renews the lease and the heartbeat while it runs, and
 * records its model call when the call is sent, then again with its answer. A step whose lease is lost
 * or whose generation is cancelled stops at once, and its result is not stored.
 * @param {Object} params
 * @param {Object} params.models - {@link workflowModels}.
 * @param {string} params.id - The workflow.
 * @param {number} params.attempt - The generation.
 * @param {string} params.holder - The worker that holds the lease.
 * @param {typeof runGenerationStep} [params.runStep]
 * @param {(params:{models:Object, id:string, generation:Object})=>Promise<Object>} params.assess - The
 *   check with no LLM of a repair that changed paths: its outcome.
 * @param {number} [params.leaseMs]
 * @param {number} [params.heartbeatMs]
 * @returns {Promise<string>} The status it stops in.
 * @memberof CyberiaSagaGeneration
 */
export async function runGeneration({
  models,
  id,
  attempt,
  holder,
  runStep = runGenerationStep,
  assess,
  leaseMs = LEASE_MS,
  heartbeatMs = HEARTBEAT_MS,
}) {
  for (;;) {
    const generation = await findGeneration(models, id, attempt);
    if (generation.status !== 'running' || generation.lease?.holder !== holder) return generation.status;
    if (generation.cancelRequestedAt) {
      await settle(models, id, attempt, holder, 'cancelled');
      return 'cancelled';
    }
    if (generation.pauseRequestedAt) {
      await settle(models, id, attempt, holder, 'paused');
      return 'paused';
    }
    const stepId = nextStepOf(generation.state);
    if (!stepId) return await complete(models, id, generation, holder, assess);
    const known = generation.steps.find((step) => step.id === stepId);
    const attempts = (known?.attempts ?? 0) + 1;
    const startedAt = new Date();
    const running = {
      id: stepId,
      status: 'running',
      attempts,
      startedAt,
      finishedAt: null,
      error: '',
      log: [],
      call: null,
      calls: known ? [...known.calls, ...(known.call ? [known.call] : [])] : [],
    };
    const marked = await (known
      ? held(models, id, attempt, holder, { $set: { 'generations.$[g].steps.$[s]': running } }, stepId)
      : held(models, id, attempt, holder, { $push: { 'generations.$[g].steps': running } }));
    if (marked.matchedCount === 0) return 'lost';

    const log = [];
    const controller = new AbortController();
    let stop = '';
    const heartbeat = setInterval(async () => {
      const renewed = await models.CyberiaSagaWorkflow.updateOne(
        {
          _id: id,
          generations: { $elemMatch: { attempt, status: 'running', 'lease.holder': holder, cancelRequestedAt: null } },
        },
        {
          $set: {
            'generations.$[g].lease.expiresAt': new Date(Date.now() + leaseMs),
            'generations.$[g].heartbeatAt': new Date(),
          },
        },
        { arrayFilters: [{ 'g.attempt': attempt }] },
      ).catch(() => ({ matchedCount: 0 }));
      if (renewed.matchedCount === 0 && !controller.signal.aborted) {
        stop = 'stopped';
        controller.abort();
      }
    }, heartbeatMs);
    let state;
    let failure = null;
    let call = null;
    let sent = Promise.resolve();
    try {
      state = await runStep(generation.state, {
        signal: controller.signal,
        onLine: (line) => log.push(line) > LOG_LINES && log.shift(),
        onCall: (announced) => {
          call = announced;
          const update = { $set: { 'generations.$[g].steps.$[s].call': call } };
          sent = held(models, id, attempt, holder, update, stepId).catch((error) =>
            logger.warn(`Saga generation ${id}#${attempt} step ${stepId} kept no call: ${messageOf(error)}`),
          );
        },
      });
    } catch (error) {
      failure = error;
    } finally {
      clearInterval(heartbeat);
      await sent;
    }
    const finishedAt = new Date();
    if (stop) continue;
    if (failure) {
      const refused = failure instanceof RangeError;
      const final = refused || attempts >= MAX_ATTEMPTS;
      const message = messageOf(failure);
      logger.warn(`Saga generation ${id}#${attempt} step ${stepId} failed attempt ${attempts}: ${message}`);
      await held(
        models,
        id,
        attempt,
        holder,
        {
          $set: {
            'generations.$[g].steps.$[s]': {
              ...running,
              status: final ? 'failed' : 'queued',
              finishedAt,
              error: message,
              log,
              call,
            },
            'generations.$[g].status': final ? 'failed' : 'queued',
            'generations.$[g].lease': { holder: '', expiresAt: null },
            'generations.$[g].retryAt': final ? null : new Date(finishedAt.getTime() + RETRY_MS * 2 ** (attempts - 1)),
            ...(final && {
              'generations.$[g].error': {
                message: `${stepId}: ${message}`,
                code: refused ? 'refused' : 'step',
                retryable: !refused,
                at: finishedAt,
              },
              'generations.$[g].finishedAt': finishedAt,
            }),
          },
          $push: {
            history: historyEntry(
              final ? 'generation.failed' : 'generation.step_failed',
              'system:saga-worker',
              `generation ${attempt} step ${stepId} (attempt ${attempts}): ${message}`,
              finishedAt,
            ),
          },
        },
        stepId,
      );
      return final ? 'failed' : 'queued';
    }
    const { call: done, ...next } = state;
    const stored = await held(
      models,
      id,
      attempt,
      holder,
      {
        $set: {
          'generations.$[g].state': next,
          'generations.$[g].steps.$[s]': { ...running, status: 'done', finishedAt, log, call: done },
        },
        $push: {
          history: historyEntry(
            'generation.step_done',
            'system:saga-worker',
            `generation ${attempt} step ${stepId}`,
            finishedAt,
          ),
        },
      },
      stepId,
    );
    if (stored.matchedCount === 0) return 'lost';
  }
}

/**
 * Cancels a generation: at once when no worker runs it, else at the next point the worker checks.
 * @param {Object} params
 * @param {Object} params.models - {@link workflowModels}.
 * @param {string} params.id
 * @param {number} params.attempt
 * @param {string} params.actor
 * @param {Date} [params.now]
 * @returns {Promise<Object>} The workflow view.
 * @throws {Error} 409 when the generation does not run.
 * @memberof CyberiaSagaGeneration
 */
export async function cancelGeneration({ models, id, attempt, actor, now = new Date() }) {
  const generation = await findGeneration(models, id, attempt);
  if (!ACTIVE_GENERATION.includes(generation.status)) throw httpError(409, `Generation ${attempt} does not run`);
  const live =
    generation.status === 'running' && generation.lease?.expiresAt && new Date(generation.lease.expiresAt) > now;
  const { modifiedCount } = await models.CyberiaSagaWorkflow.updateOne(
    { _id: id, generations: { $elemMatch: { attempt: generation.attempt, status: generation.status } } },
    {
      $set: live
        ? { 'generations.$[g].cancelRequestedAt': now }
        : {
            'generations.$[g].status': 'cancelled',
            'generations.$[g].lease': { holder: '', expiresAt: null },
            'generations.$[g].finishedAt': now,
          },
      $push: {
        history: historyEntry(
          live ? 'generation.cancel_requested' : 'generation.cancelled',
          actor,
          `generation ${attempt}`,
          now,
        ),
      },
    },
    { arrayFilters: [{ 'g.attempt': generation.attempt }] },
  );
  if (modifiedCount === 0) throw httpError(409, 'The generation moved meanwhile: reload the workflow');
  return await readWorkflow(models, id);
}

/**
 * Holds or releases the generation a run started, at the boundary between two steps: a hold lets the
 * running step end, then the worker holds it `paused`; a release queues it again at its next step.
 * @param {Object} params
 * @param {Object} params.models - {@link workflowModels}.
 * @param {string} params.id
 * @param {string} params.runId
 * @param {boolean} params.hold
 * @param {Date} [params.now]
 * @returns {Promise<string>} The status of that generation now; '' when the run has none that is not over.
 * @memberof CyberiaSagaGeneration
 */
export async function holdRunGeneration({ models, id, runId, hold, now = new Date() }) {
  const workflow = await models.CyberiaSagaWorkflow.findById(id, {
    'generations.attempt': 1,
    'generations.status': 1,
    'generations.runId': 1,
  }).lean();
  const generation = workflow?.generations.find(
    (entry) => entry.runId === runId && ACTIVE_GENERATION.includes(entry.status),
  );
  if (!generation) return '';
  const { attempt, status } = generation;
  const next = hold ? (status === 'running' ? 'running' : 'paused') : status === 'paused' ? 'queued' : status;
  await models.CyberiaSagaWorkflow.updateOne(
    { _id: id, generations: { $elemMatch: { attempt, status } } },
    {
      $set: {
        'generations.$[g].status': next,
        'generations.$[g].pauseRequestedAt': hold ? now : null,
      },
    },
    { arrayFilters: [{ 'g.attempt': attempt }] },
  );
  return next;
}

/**
 * Queues a failed or cancelled generation again. It resumes at its first step not done: the steps it
 * stored never run again.
 * @param {Object} params
 * @param {Object} params.models - {@link workflowModels}.
 * @param {string} params.id
 * @param {number} params.attempt
 * @param {string} params.actor
 * @returns {Promise<Object>} The workflow view.
 * @throws {Error} 409 when the generation runs, completed, failed on a request the generator refuses,
 *   made a package that fails the content rules, or lost its base to a newer revision.
 * @memberof CyberiaSagaGeneration
 */
export async function retryGeneration({ models, id, attempt, actor }) {
  const generation = await findGeneration(models, id, attempt);
  if (!['failed', 'cancelled'].includes(generation.status))
    throw httpError(409, `Generation ${attempt} is ${generation.status}: only a failed or cancelled one runs again`);
  if (generation.error?.code === 'invalid')
    throw httpError(
      409,
      `Generation ${attempt} made a package that fails the content rules: fix it in the package editor, or start a new generation`,
    );
  if (generation.error?.code === 'stale')
    throw httpError(409, `${generation.error.message}. Start a new generation on the newest revision`);
  if (generation.status === 'failed' && !generation.error?.retryable)
    throw httpError(409, `The generator refuses this request: ${generation.error.message}. Start a new generation`);
  const now = new Date();
  const { modifiedCount } = await models.CyberiaSagaWorkflow.updateOne(
    {
      _id: id,
      generations: { $elemMatch: { attempt: generation.attempt, status: generation.status } },
      'generations.status': { $nin: ACTIVE_GENERATION },
    },
    {
      $set: {
        'generations.$[g].status': 'queued',
        'generations.$[g].cancelRequestedAt': null,
        'generations.$[g].error': { message: '', code: '', retryable: false, at: null },
        'generations.$[g].retryAt': null,
        'generations.$[g].finishedAt': null,
        'generations.$[g].steps': generation.steps.map((step) =>
          step.status === 'done' ? step : { ...step, status: 'queued', attempts: 0 },
        ),
      },
      $push: { history: historyEntry('generation.retried', actor, `generation ${attempt}`, now) },
    },
    { arrayFilters: [{ 'g.attempt': generation.attempt }] },
  );
  if (modifiedCount === 0) throw httpError(409, 'Another generation runs, or this one moved: reload the workflow');
  return await readWorkflow(models, id);
}

/**
 * Accepts the proposal of a repair, an addition or a rework: its package, with its world drafts over those of the
 * revision it read, becomes the next revision. A repeated accept answers the same revision.
 * @param {Object} params
 * @param {Object} params.models - {@link workflowModels}.
 * @param {string} params.id
 * @param {number} params.attempt
 * @param {string} params.actor
 * @param {Date} [params.now]
 * @returns {Promise<Object>} The workflow view.
 * @throws {Error} 409 when the generation holds no proposal, or a newer revision makes it stale.
 * @memberof CyberiaSagaGeneration
 */
export async function acceptProposal({ models, id, attempt, actor, now = new Date() }) {
  const generation = await findGeneration(models, id, attempt);
  if (generation.status === 'completed' && generation.candidate) return await readWorkflow(models, id);
  if (generation.status !== 'proposed') throw httpError(409, `Generation ${attempt} holds no proposal to accept`);
  const candidate = await appendCandidate({
    models,
    id,
    pkg: generation.state.package,
    drafts: await generationDrafts(models, id, generation),
    kind: 'generated',
    actor,
    parent: generation.newest,
    generation: generation.attempt,
    newest: generation.newest,
  });
  await models.CyberiaSagaWorkflow.updateOne(
    { _id: id, generations: { $elemMatch: { attempt: generation.attempt, status: 'proposed' } } },
    {
      $set: {
        'generations.$.status': 'completed',
        'generations.$.candidate': candidate.revision,
        'generations.$.decidedBy': actor,
        'generations.$.decidedAt': now,
      },
      $push: {
        history: historyEntry(
          'generation.accepted',
          actor,
          `generation ${attempt}: the ${proposalOf(generation)} is revision ${candidate.revision}`,
          now,
        ),
      },
    },
  );
  return await readWorkflow(models, id);
}

/**
 * Rejects the proposal of a repair, an addition or a rework: no revision takes it, and its state stays for review.
 * A repeated reject changes nothing.
 * @param {Object} params
 * @param {Object} params.models - {@link workflowModels}.
 * @param {string} params.id
 * @param {number} params.attempt
 * @param {string} params.actor
 * @param {Date} [params.now]
 * @returns {Promise<Object>} The workflow view.
 * @throws {Error} 409 when the generation holds no proposal.
 * @memberof CyberiaSagaGeneration
 */
export async function rejectProposal({ models, id, attempt, actor, now = new Date() }) {
  const generation = await findGeneration(models, id, attempt);
  if (generation.status === 'rejected') return await readWorkflow(models, id);
  if (generation.status !== 'proposed') throw httpError(409, `Generation ${attempt} holds no proposal to reject`);
  await models.CyberiaSagaWorkflow.updateOne(
    { _id: id, generations: { $elemMatch: { attempt: generation.attempt, status: 'proposed' } } },
    {
      $set: { 'generations.$.status': 'rejected', 'generations.$.decidedBy': actor, 'generations.$.decidedAt': now },
      $push: {
        history: historyEntry(
          'generation.rejected',
          actor,
          `generation ${attempt}: the ${proposalOf(generation)} is rejected`,
          now,
        ),
      },
    },
  );
  return await readWorkflow(models, id);
}

/**
 * Runs every generation that waits for a worker and is due, one at a time.
 * @param {Object} params
 * @param {Object} params.models - {@link workflowModels}.
 * @param {string} params.holder
 * @param {typeof runGenerationStep} [params.runStep]
 * @param {(params:Object)=>Promise<Object>} params.assess - {@link runGeneration}.
 * @param {Date} [params.now] - When the claims are due.
 * @returns {Promise<number>} Generations run.
 * @memberof CyberiaSagaGeneration
 */
export async function drainGenerations({ models, holder, runStep, assess, now }) {
  let run = 0;
  for (
    let claimed = await claimGeneration({ models, holder, now });
    claimed;
    claimed = await claimGeneration({ models, holder, now })
  ) {
    run++;
    try {
      await runGeneration({ models, ...claimed, holder, runStep, assess });
    } catch (error) {
      logger.warn(`Saga generation ${claimed.id}#${claimed.attempt} stopped: ${messageOf(error)}`);
    }
  }
  return run;
}
