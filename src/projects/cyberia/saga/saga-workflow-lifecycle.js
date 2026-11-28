/**
 * The lifecycle of a saga workflow: the workflow of one moderator on one saga. The pair of moderator
 * and saga code is unique, and the saga code of a workflow never changes.
 *
 * A workflow exists only once a moderator creates it: in Studio from a JSON package or as a blank saga,
 * or with the content import CLI ({@link ensureWorkflow}). No start, list or read creates one. It opens
 * once, on the package the content source holds (the seed), else on the stable definition of its last
 * complete publication, else on an uploaded package, else on the empty package of the saga; a second
 * open answers the same workflow. A blank saga never opens on a seed: the moderator creates it from
 * that seed. The workflow records its baseline, its digest and the stable publication it writes over.
 * A saga the content configuration ignores has no workflow.
 *
 * A removal deletes the workflow record only, and a reset starts it again at revision 1 under the same
 * id: its approvals, candidates, topology candidate and stale state go, and each open map population its
 * procedural run made is superseded. Live maps, items, renders, quests, actions, dialogues, skills,
 * worlds, universes, item generations, the stored saga, the content source and every other workflow
 * stay, and a worker that still runs for the workflow writes nothing more. A reset is the one way to
 * change an approved stage or to leave a stale state; a run resets on its own only before its stage is
 * approved (see `saga-auto-run.js`).
 *
 * {@link consolidateWorkflows} merges the workflows a moderator kept for one saga before a workflow was
 * unique, so the unique index of the model can build.
 *
 * @module src/projects/cyberia/saga/saga-workflow-lifecycle.js
 * @namespace CyberiaSagaWorkflowLifecycle
 */
import { loggerFactory } from '../../../server/ops/logger.js';
import { ACTIVE_GENERATION, SAGA_RUN_FIELDS } from '../../../api/cyberia-saga-workflow/cyberia-saga-workflow.model.js';
import { AUTO_RUN_ACTIVE } from '../../../client/components/cyberia/SharedDefaultsCyberia.js';
import { assertSagaOperable } from '../content/content-artifact.js';
import { assertContentSources, migrateSagaPackage } from './content-cli.js';
import { supersedeRunDrafts } from './saga-auto-run.js';
import { stablePackage, stablePointer } from './saga-stable.js';
import {
  candidateOf,
  checkPackageSize,
  checkRequest,
  codeOf,
  contextOf,
  historyEntry,
  packageDigest,
  readWorkflow,
  requestOf,
  sourcePackage,
} from './saga-workflow.js';

const logger = loggerFactory(import.meta);

const httpError = (status, message) => Object.assign(new Error(message), { status, expected: true });

/**
 * The workflow `id` of a moderator, without its heavy fields: every operation on a workflow reads it.
 * @param {Object} models - The workflow models.
 * @param {string} id
 * @param {string} actor - The moderator.
 * @returns {Promise<Object>}
 * @throws {Error} 404 when the moderator has no such workflow; 409 for a saga the content configuration ignores.
 * @memberof CyberiaSagaWorkflowLifecycle
 */
export async function ownWorkflow({ CyberiaSagaWorkflow }, id, actor) {
  const workflow = await CyberiaSagaWorkflow.findOne({ _id: id, createdBy: actor }, { sagaCode: 1 })
    .lean()
    .catch(() => null);
  if (!workflow) throw httpError(404, `You have no saga workflow ${id}`);
  assertSagaOperable(workflow.sagaCode);
  return workflow;
}

/** The empty package of a saga identity. */
async function shellPackage(identity) {
  const pkg = await migrateSagaPackage({ saga: identity });
  if (pkg.saga.code !== identity.code)
    throw httpError(400, `A saga code is lowercase kebab-case, such as ${pkg.saga.code || 'relay-watch'}`);
  return pkg;
}

/** What the history says a workflow opened on. */
const openedOn = (code, { kind, digest, stable }, uploaded) =>
  [
    kind === 'content'
      ? `opened saga ${code} of the content source ${digest}`
      : kind === 'published'
        ? `opened saga ${code} on its stable publication ${stable.publicationId}: the content source holds none`
        : kind === 'uploaded'
          ? `new saga ${code} from an uploaded package`
          : `new saga ${code}`,
    ...(kind === 'content' && stable && stable.digest !== digest
      ? [`the stable publication ${stable.publicationId} holds another package`]
      : []),
    ...(uploaded ? ['the uploaded package is revision 2'] : []),
  ].join('; ');

/**
 * The package a new workflow of a saga opens on: the package the content source holds, else the stable
 * definition of its last complete publication, else none.
 * @returns {Promise<{known:Object|null, kind:'content'|'published'|'shell', stable:Object|null}>}
 */
async function openingOf(models, code) {
  assertContentSources();
  const source = sourcePackage(code);
  if (source?.error) throw httpError(422, `${source.file} does not parse: ${source.error}`);
  const record = await models.CyberiaSaga.findOne({ code }).lean();
  const stable = stablePointer(record);
  if (source) return { known: source.pkg, kind: 'content', stable };
  return stable ? { known: stablePackage(record), kind: 'published', stable } : { known: null, kind: 'shell', stable };
}

/**
 * The seed the content source holds for a saga: its package as the file holds it, for a moderator to
 * create the saga from. A read creates nothing.
 * @param {string} code - The saga code.
 * @returns {{sagaCode:string, file:string, package:Object, modifiedAt:Date}}
 * @throws {Error} 400 for a code that cannot name a file; 404 without a seed; 409 for an ignored saga or
 *   without a content source; 422 for a seed that does not parse.
 * @memberof CyberiaSagaWorkflowLifecycle
 */
export function readSeed(code) {
  assertContentSources();
  assertSagaOperable(code);
  const source = sourcePackage(code);
  if (!source) throw httpError(404, `The content source holds no seed of saga ${code}`);
  if (source.error) throw httpError(422, `${source.file} does not parse: ${source.error}`);
  return { sagaCode: code, file: source.file, package: source.pkg, modifiedAt: source.modifiedAt };
}

/** An uploaded package, as the moderator sent it. */
function uploadOf(pkg) {
  if (pkg === null || typeof pkg !== 'object' || Array.isArray(pkg))
    throw httpError(400, 'The package must be a JSON object');
  checkPackageSize(pkg);
  return pkg;
}

/**
 * Opens the workflow of a moderator on a saga, or creates it: on the package the content source holds,
 * else on the stable publication of the saga, else on the uploaded `package`, else on the empty package
 * of the saga with `context`. An uploaded package of a saga that exists is revision 2 over it. A
 * package that does not pass its validation opens too. A repeated open answers the same workflow. A
 * new workflow opens on the package of the content source only with that package uploaded, or `seed`.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {{sagaCode?:string, context?:Object, package?:Object}} params.body - `sagaCode` defaults to the
 *   code of `package`.
 * @param {string} params.actor - The moderator.
 * @param {boolean} [params.seed=false] - Create the workflow on the package of the content source, as
 *   the content import CLI does.
 * @returns {Promise<Object>} The workflow view.
 * @throws {Error} 400 without a saga code, for a code that is not kebab-case, a package of another saga or
 *   refused generation settings; 409 for an ignored saga, without a content source, for a blank saga the
 *   content source holds a seed of, while a publication of the saga has not completed, or when the
 *   workflow of the moderator holds another package than the uploaded one; 422 for a content file that
 *   does not parse.
 * @memberof CyberiaSagaWorkflowLifecycle
 */
export async function openWorkflow({ models, body = {}, actor, seed = false }) {
  const unknown = Object.keys(body ?? {}).filter((key) => !['sagaCode', 'context', 'package'].includes(key));
  if (unknown.length > 0) throw httpError(400, `A workflow does not take ${unknown.join(', ')}`);
  const upload = body.package === undefined ? null : uploadOf(body.package);
  const code = (typeof body.sagaCode === 'string' ? body.sagaCode.trim() : '') || codeOf(upload);
  if (!code)
    throw httpError(
      400,
      upload ? 'The package names no saga code: set saga.code' : 'Name the saga code of the workflow',
    );
  if (upload && codeOf(upload) !== code)
    throw httpError(400, `The package composes saga ${codeOf(upload) || 'without a code'}, not ${code}`);
  assertSagaOperable(code);
  const existing = () => models.CyberiaSagaWorkflow.findOne({ createdBy: actor, sagaCode: code }, { _id: 1 }).lean();
  const open = await existing();
  if (open) return await reopen(models, open._id, upload);
  const context = contextOf(body.context ?? {});
  const { known, kind, stable } = await openingOf(models, code);
  if (kind === 'content' && !upload && !seed)
    throw httpError(
      409,
      `The content source holds a seed of saga ${code}: create the saga from it with Create from seed in the Saga Engine, or run cyberia content import --saga ${code} --saga-engine-only`,
    );
  try {
    const created = await models.CyberiaSagaWorkflow.create(
      await firstState({ code, actor, context, upload, opening: { known, kind, stable }, action: 'workflow.created' }),
    );
    return await readWorkflow(models, created._id);
  } catch (error) {
    if (error?.code !== 11000) throw error;
    return await reopen(models, (await existing())._id, upload);
  }
}

/**
 * The first state of the workflow of a moderator on a saga: revision 1 on the package its saga opens on
 * ({@link openingOf}), else on `upload`, else on the empty package of the saga, and an uploaded package
 * of a saga that exists as revision 2. The history records `action`.
 */
async function firstState({ code, actor, context, upload, opening, action, now = new Date() }) {
  const { known, kind, stable } = opening;
  const identity = (known ?? upload)?.saga;
  const saga = {
    code,
    name: identity?.name || context.saga?.name || code,
    description: identity?.description ?? context.saga?.description ?? '',
  };
  await checkRequest(requestOf({ ...context, saga }));
  const pkg = known ?? upload ?? (await shellPackage(saga));
  const baseline = { kind: known ? kind : upload ? 'uploaded' : 'shell', digest: packageDigest(pkg), stable };
  const uploaded = upload && known && packageDigest(upload) !== baseline.digest;
  return {
    sagaCode: code,
    baseline,
    context: { ...context, saga },
    candidates: [
      candidateOf(pkg, { revision: 1, kind: baseline.kind, actor, at: now }),
      ...(uploaded ? [candidateOf(upload, { revision: 2, kind: 'uploaded', parent: 1, actor, at: now })] : []),
    ],
    history: [historyEntry(action, actor, openedOn(code, baseline, uploaded), now)],
    createdBy: actor,
  };
}

/** The workflow a moderator has on a saga; an uploaded package must be its newest candidate. */
async function reopen(models, id, upload) {
  const workflow = await readWorkflow(models, id);
  const newest = workflow.candidates.at(-1);
  if (!upload || newest?.digest === packageDigest(upload)) return workflow;
  throw httpError(
    409,
    `Your workflow of saga ${workflow.sagaCode} holds revision ${newest.revision} (${newest.digest}), not this package: open it and save the package there, or give the package another saga.code`,
  );
}

/**
 * Ensures the workflow of a moderator on a saga, as the content import CLI does: the workflow Studio
 * opens, on the seed of the content source when it holds one. A workflow that exists keeps its
 * candidates; its newest one is compared with the package a new workflow opens on.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.code - The saga code.
 * @param {string} params.actor - The moderator.
 * @param {boolean} [params.dryRun] - Plan only; write nothing.
 * @returns {Promise<{status:'created'|'planned'|'in-sync'|'differs', workflowId:string|null, revision:number,
 *   digest:string|null, source:{kind:string, digest:string|null}}>} `source` is the package a new
 *   workflow opens on; its digest is null for the empty package of a saga none holds.
 * @throws {Error} 409 for a saga the content configuration ignores.
 * @memberof CyberiaSagaWorkflowLifecycle
 */
export async function ensureWorkflow({ models, code, actor, dryRun = false }) {
  assertSagaOperable(code);
  const { known, kind } = await openingOf(models, code);
  const source = { kind, digest: known ? packageDigest(known) : null };
  const open = await models.CyberiaSagaWorkflow.findOne(
    { createdBy: actor, sagaCode: code },
    { candidates: { revision: 1, digest: 1 } },
  ).lean();
  const newest = open?.candidates.at(-1);
  if (open)
    return {
      status: newest.digest === source.digest ? 'in-sync' : 'differs',
      workflowId: String(open._id),
      revision: newest.revision,
      digest: newest.digest,
      source,
    };
  if (dryRun) return { status: 'planned', workflowId: null, revision: 1, digest: source.digest, source };
  const workflow = await openWorkflow({ models, body: { sagaCode: code }, actor, seed: true });
  const created = workflow.candidates.at(-1);
  return {
    status: 'created',
    workflowId: String(workflow._id),
    revision: created.revision,
    digest: created.digest,
    source,
  };
}

/** What holds while no generation and no run of a workflow works. */
const IDLE = Object.freeze({
  'generations.status': { $nin: ACTIVE_GENERATION },
  ...Object.fromEntries(Object.values(SAGA_RUN_FIELDS).map((field) => [`${field}.status`, { $nin: AUTO_RUN_ACTIVE }])),
});

/**
 * The workflow of a moderator that a removal or a reset (`operation`) may change: no generation or run
 * works, and no publication of it holds the saga record pending, since only this workflow completes it.
 */
async function idleWorkflow(models, id, actor, operation) {
  const { sagaCode } = await ownWorkflow(models, id, actor);
  if (!(await models.CyberiaSagaWorkflow.exists({ _id: id, ...IDLE })))
    throw httpError(409, `A generation or a run of this workflow works: stop it, then ${operation} the workflow`);
  const record = await models.CyberiaSaga.findOne({ code: sagaCode }, { pending: 1 }).lean();
  if (record?.pending && String(record.pending.workflowId) === String(id))
    throw httpError(
      409,
      `Publication ${record.pending.publicationId} of this workflow holds saga ${sagaCode}: resume it, or publish again, until the saga is stable, then ${operation} the workflow`,
    );
  return { sagaCode };
}

/**
 * Removes the workflow of a moderator. Only the workflow record goes: its candidates, generations,
 * approval and runs. It refuses while a generation or a run of the workflow works, and while its
 * publication holds the saga record pending: without the workflow, no moderator could complete it,
 * and the saga would open for nobody.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id
 * @param {string} params.actor
 * @returns {Promise<{_id:string, sagaCode:string}>}
 * @throws {Error} 404 when the moderator has no such workflow; 409 while it works or publishes.
 * @memberof CyberiaSagaWorkflowLifecycle
 */
export async function removeWorkflow({ models, id, actor }) {
  const { sagaCode } = await idleWorkflow(models, id, actor, 'remove');
  const { deletedCount } = await models.CyberiaSagaWorkflow.deleteOne({ _id: id, createdBy: actor, ...IDLE });
  if (deletedCount === 0) throw httpError(409, 'A generation or a run of this workflow started: stop it, then remove');
  logger.info(`Saga workflow ${id} of saga ${sagaCode} removed by ${actor}`);
  return { _id: id, sagaCode };
}

/**
 * Resets the workflow of a moderator: its record starts again under the same id, at revision 1 on the
 * package its saga opens on ({@link openingOf}), else on the empty package of the saga, with the
 * narrative context it holds. Each open map population its procedural run made is superseded first
 * ({@link supersedeRunDrafts}). Its candidates, generations, validation, approvals, runs, topology and
 * stale state then go in one write, so an interrupted reset leaves the workflow as it was. Live content
 * never changes. It refuses as a removal does.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id
 * @param {string} params.actor
 * @param {Object} params.options - The API context: the map populations it supersedes.
 * @returns {Promise<Object>} The workflow view.
 * @throws {Error} 404 when the moderator has no such workflow; 409 while it works or publishes; 422 for
 *   a seed that does not parse.
 * @memberof CyberiaSagaWorkflowLifecycle
 */
export async function resetWorkflow({ models, id, actor, options }) {
  const { sagaCode } = await idleWorkflow(models, id, actor, 'reset');
  const workflow = await models.CyberiaSagaWorkflow.findById(id, {
    context: 1,
    ...Object.fromEntries(Object.values(SAGA_RUN_FIELDS).map((field) => [`${field}.steps`, 1])),
  }).lean();
  await supersedeRunDrafts({ workflow, actor, options });
  const { context } = workflow;
  const state = await firstState({
    code: sagaCode,
    actor,
    context: context ?? {},
    upload: null,
    opening: await openingOf(models, sagaCode),
    action: 'workflow.reset',
  });
  const document = new models.CyberiaSagaWorkflow({ _id: id, ...state }).toObject();
  const { matchedCount } = await models.CyberiaSagaWorkflow.replaceOne(
    { _id: id, createdBy: actor, ...IDLE },
    document,
  );
  if (matchedCount === 0) throw httpError(409, 'A generation or a run of this workflow started: stop it, then reset');
  logger.info(`Saga workflow ${id} of saga ${sagaCode} reset by ${actor}`);
  return await readWorkflow(models, id);
}

// ── Consolidation ─────────────────────────────────────────────────────────

/** The saga code of a workflow: its own, else the code its newest candidate or its context names. */
const codeOfWorkflow = ({ sagaCode, candidates = [], context }) =>
  sagaCode || candidates.at(-1)?.sagaCode || context?.saga?.code || '';

/** Every candidate and generation of a group of workflows on one timeline, renumbered from 1. */
function mergeGroup(members, now) {
  const revisions = new Map();
  const candidates = [];
  const origins = [];
  for (const { workflow, candidate } of members
    .flatMap((workflow) => workflow.candidates.map((candidate) => ({ workflow, candidate })))
    .sort((a, b) => new Date(a.candidate.at) - new Date(b.candidate.at))) {
    let kept = candidates.find(({ digest }) => digest === candidate.digest);
    if (!kept) {
      kept = { ...candidate, revision: candidates.length + 1 };
      candidates.push(kept);
      origins.push(workflow._id);
    }
    revisions.set(`${workflow._id}:${candidate.revision}`, kept.revision);
  }
  const attempts = new Map();
  const generations = [];
  const cancelled = [];
  for (const { workflow, generation } of members
    .flatMap((workflow) => workflow.generations.map((generation) => ({ workflow, generation })))
    .sort((a, b) => new Date(a.generation.createdAt) - new Date(b.generation.createdAt))) {
    const same = generations.find(
      ({ createdAt, createdBy }) =>
        new Date(createdAt).getTime() === new Date(generation.createdAt).getTime() &&
        createdBy === generation.createdBy,
    );
    if (same) {
      attempts.set(`${workflow._id}:${generation.attempt}`, same.attempt);
      continue;
    }
    const remap = (revision) => (revision == null ? null : (revisions.get(`${workflow._id}:${revision}`) ?? null));
    const active = ACTIVE_GENERATION.includes(generation.status);
    const merged = {
      ...generation,
      attempt: generations.length + 1,
      candidate: remap(generation.candidate),
      baseRevision: remap(generation.baseRevision),
      runId: '',
      ...(active && {
        status: 'cancelled',
        lease: { holder: '', expiresAt: null },
        finishedAt: now,
      }),
    };
    if (active) cancelled.push(merged.attempt);
    attempts.set(`${workflow._id}:${generation.attempt}`, merged.attempt);
    generations.push(merged);
  }
  candidates.forEach((candidate, index) => {
    const origin = origins[index];
    candidate.parent = candidate.parent == null ? null : (revisions.get(`${origin}:${candidate.parent}`) ?? null);
    candidate.generation =
      candidate.generation == null ? null : (attempts.get(`${origin}:${candidate.generation}`) ?? null);
  });
  const newest = (records, field) =>
    records
      .map(({ workflow, record }) => ({
        ...record,
        revision: revisions.get(`${workflow._id}:${record.revision}`) ?? null,
      }))
      .filter(({ revision }) => revision !== null)
      .sort((a, b) => new Date(b[field]) - new Date(a[field]))[0] ?? null;
  const pick = (key) =>
    members.filter((workflow) => workflow[key]).map((workflow) => ({ workflow, record: workflow[key] }));
  const exclusions = new Map();
  for (const exclusion of members
    .flatMap(({ exclusions: own = [] }) => own)
    .sort((a, b) => new Date(a.at) - new Date(b.at)))
    exclusions.set(exclusion.key, exclusion);
  return {
    candidates,
    generations,
    cancelled,
    validation: newest(pick('validation'), 'checkedAt'),
    exclusions: [...exclusions.values()],
    history: members.flatMap(({ history = [] }) => history).sort((a, b) => new Date(a.at) - new Date(b.at)),
  };
}

/**
 * Merges the workflows each moderator kept for one saga into the one that holds the newest candidate,
 * and gives each workflow without a saga code the code of its newest candidate. The merged workflow
 * keeps every candidate once, by digest, and every generation, both renumbered by time; the newest
 * check and the exclusions; and the whole history. A generation that waits or runs is cancelled, and
 * the approval and every run go: their history entries stay. A workflow that names no saga at all holds
 * no package and is removed. Idempotent: a second run changes nothing.
 * @param {Object} models - The workflow models.
 * @param {{apply?:boolean, now?:Date}} [options] - Without `apply`, it only reports.
 * @returns {Promise<{applied:boolean, merged:Object[], coded:Object[], removed:Object[]}>}
 * @memberof CyberiaSagaWorkflowLifecycle
 */
export async function consolidateWorkflows({ CyberiaSagaWorkflow }, { apply = false, now = new Date() } = {}) {
  const all = await CyberiaSagaWorkflow.find({}, { 'generations.state': 0 }).lean();
  const report = { applied: apply, merged: [], coded: [], removed: [] };
  const groups = new Map();
  for (const workflow of all) {
    const code = codeOfWorkflow(workflow);
    if (!code) {
      report.removed.push({
        _id: String(workflow._id),
        createdBy: workflow.createdBy,
        prompt: workflow.context?.prompt ?? '',
      });
      continue;
    }
    const key = JSON.stringify([workflow.createdBy, code]);
    groups.set(key, [...(groups.get(key) ?? []), { ...workflow, sagaCode: code }]);
  }
  for (const members of groups.values()) {
    const [first] = members;
    if (members.length === 1) {
      if (all.find(({ _id }) => String(_id) === String(first._id)).sagaCode !== first.sagaCode)
        report.coded.push({ _id: String(first._id), sagaCode: first.sagaCode });
      continue;
    }
    const newestAt = (workflow) => Math.max(0, ...workflow.candidates.map(({ at }) => new Date(at).getTime()));
    const [target, ...others] = [...members].sort(
      (a, b) => newestAt(b) - newestAt(a) || new Date(b.updatedAt) - new Date(a.updatedAt),
    );
    const merged = mergeGroup(members, now);
    const detail = `merged workflow(s) ${others.map(({ _id }) => String(_id)).join(', ')}: ${merged.candidates.length} candidate(s), ${merged.generations.length} generation(s)`;
    report.merged.push({
      createdBy: target.createdBy,
      sagaCode: target.sagaCode,
      kept: String(target._id),
      removed: others.map(({ _id }) => String(_id)),
      candidates: merged.candidates.length,
      generations: merged.generations.length,
      cancelled: merged.cancelled,
    });
    if (!apply) continue;
    const states = await CyberiaSagaWorkflow.find(
      { _id: { $in: members.map(({ _id }) => _id) } },
      { _id: 1, 'generations.attempt': 1, 'generations.createdAt': 1, 'generations.state': 1 },
    ).lean();
    const stateOf = (generation) =>
      states
        .flatMap(({ generations }) => generations)
        .find(({ createdAt }) => new Date(createdAt).getTime() === new Date(generation.createdAt).getTime())?.state ??
      {};
    await CyberiaSagaWorkflow.updateOne(
      { _id: target._id },
      {
        $set: {
          sagaCode: target.sagaCode,
          candidates: merged.candidates,
          generations: merged.generations.map((generation) => ({ ...generation, state: stateOf(generation) })),
          validation: merged.validation,
          approval: null,
          ...Object.fromEntries(Object.values(SAGA_RUN_FIELDS).map((field) => [field, null])),
          exclusions: merged.exclusions,
          history: [...merged.history, historyEntry('workflow.consolidated', 'system:saga-consolidation', detail, now)],
        },
      },
      { overwriteImmutable: true },
    );
    await CyberiaSagaWorkflow.deleteMany({ _id: { $in: others.map(({ _id }) => _id) } });
  }
  if (apply) {
    for (const { _id, sagaCode } of report.coded)
      await CyberiaSagaWorkflow.updateOne({ _id }, { $set: { sagaCode } }, { overwriteImmutable: true });
    if (report.removed.length > 0)
      await CyberiaSagaWorkflow.deleteMany({ _id: { $in: report.removed.map(({ _id }) => _id) } });
  }
  return report;
}
