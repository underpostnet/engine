/**
 * The procedural run of a saga workflow: the visual, spatial and provider work of the approved
 * revision, through the Procedural Engine. It never changes the semantics of the saga, and it writes
 * nothing the game runtime reads.
 *
 * Its preflight refuses a revision whose approval no longer holds, or whose metadata still lacks a
 * dependency: that is work of the metadata run. A map the database lacks, the definition of an item
 * the catalog does not bind, and the entity-type defaults of the revision reach the Procedural Engine
 * as drafts: its populations and item generations hold them, and only the publication stores them.
 * Each item of the saga or the foundation without a render that no map of the saga composes, or that
 * several of its maps compose, gets its render once by the item policy of the Procedural Engine, with
 * no LLM and no moderator: a render it runs or an approved render stays, else an item generation draws
 * it from its Genesis Template and the run approves its first valid render, else it gets the primitive
 * fallback. A render counts only while the content store holds its revision with render frames: a
 * procedural record that names a lost revision draws nothing. Each map gets its population, frozen on
 * the composition and the defaults of the revision, with that one render for each item it shares, and
 * its automatic run. Once every map is populated, the synchronization of the saga previews the provider
 * of each quest and action on the final placements, with its dialogues. The run ends `ready` only when
 * every population ended ready, every render has a valid candidate and every quest and action has a
 * provider. A run whose approval changes ends, and what the Procedural Engine made stays there.
 *
 * @module src/projects/cyberia/saga/saga-procedural-run.js
 * @namespace CyberiaSagaProceduralRun
 */
import { REVISION_GAPS, renderedCids, revisionStates } from '../catalog/object-layer-catalog.js';
import {
  AUTO_RUN_ACTIVE,
  AUTO_RUN_HOLDS,
  fallbackText,
} from '../../../client/components/cyberia/SharedDefaultsCyberia.js';
import { ITEM_REVIEWABLE } from '../../../api/cyberia-procedural-job-item/cyberia-procedural-job-item.model.js';
import { draftDefinition, optionalContentArtifact, planMaterialization } from '../content/content-artifact.js';
import { deriveSeed } from '../procedural/core/seed.js';
import { deleteJob, proceduralModels } from '../procedural/engine.js';
import { fallbackRender } from '../procedural/fallback.js';
import { createJob } from '../procedural/jobs/job.js';
import { approveItem } from '../procedural/jobs/review.js';
import { persistCandidate } from '../procedural/jobs/worker.js';
import {
  isRunCurrent,
  reconciliationOf,
  startAutoRun as startPopulationRun,
  stopAutoRun as stopPopulationRun,
} from '../procedural/population/auto-run.js';
import { populationModels, resolveMapContext } from '../procedural/population/map-context.js';
import {
  UNFINISHED,
  cancelPopulation,
  createPopulation,
  getDraft,
  populationStatus,
} from '../procedural/population/population.js';
import { loadItemSource } from '../procedural/source.js';
import {
  MAP_RESULTS,
  RENDER_READY,
  SAGA_RUN_ACTOR,
  candidateReadiness,
  finding,
  outcome,
  planProcedural,
  plural,
  populationActor,
  proceduralReadiness,
  sagaMade,
} from './saga-auto-run-planner.js';
import { mapItems } from './saga-coverage.js';
import { captureDependencies } from './saga-dependencies.js';
import { metadataValidation } from './saga-metadata-run.js';
import { linksOf, planSync, syncModels } from './saga-sync.js';
import { approvalCurrent, revisionLocked } from './saga-workflow.js';
import { CyberiaMapAudioConfService } from '../../../api/cyberia-map-audio-conf/cyberia-map-audio-conf.service.js';
import { recordedAudioCodes } from '../instance/seed-audio.js';
import { candidateReport, indexOver, liveMapIntegrity } from './saga-report.js';

const httpError = (status, message) => Object.assign(new Error(message), { status, expected: true });
const messageOf = (error) => String(error?.message ?? error);
/** The render states whose artwork every map population that places the item uses. */
const SHARED_ARTWORK = Object.freeze(['approved', 'fallback']);
/** The statuses of an item generation candidate that holds an approved render. */
const APPROVED_RENDERS = Object.freeze(['approved', 'promoted']);
/** The statuses of an item generation candidate its worker still draws. */
const DRAWING = Object.freeze(['queued', 'running']);
const isClientError = (error) => error?.status >= 400 && error?.status < 500;
const list = (values) => values.join(', ');

/**
 * The drafts of a compiled revision: each map the database lacks, as the saga import stores it, the
 * definition of each item the catalog does not bind, with the cid the import gives it, and the
 * entity-type defaults the import stores. Read only.
 */
async function draftsOf(compiled, options) {
  const models = populationModels(options);
  const { objectLayers = [], maps = [] } = compiled.families;
  const absent = new Set(
    (await planMaterialization({ items: objectLayers, models }))
      .filter(({ status }) => status === 'absent')
      .map(({ id }) => id),
  );
  const stored = new Set(await models.CyberiaMap.distinct('code', { code: { $in: maps.map(({ code }) => code) } }));
  return {
    maps: Object.fromEntries(maps.filter(({ code }) => !stored.has(code)).map((map) => [map.code, map])),
    items: Object.fromEntries(
      objectLayers.filter(({ id }) => absent.has(id)).map((item) => [item.itemId, draftDefinition(item)]),
    ),
    defaults: compiled.families.entityTypeDefaults ?? [],
  };
}

/**
 * A revision read with its report: refused unless it passes its validation ({@link metadataValidation})
 * now, such as a map that breaks the composition contract or an item with no identity. The dependency
 * check before the run covers the content artifact and runtime contract of its approval.
 */
async function metadataReady({ models, workflow, revision, options, check }) {
  const { semantic, report, ok, errors } = await metadataValidation({
    models,
    id: workflow._id,
    revision,
    options,
    check,
  });
  if (!ok)
    throw httpError(
      409,
      `Revision ${revision} does not pass its validation: ${errors[0] ? `${errors[0].id}: ${errors[0].message}` : 'it does not compile'}. ${revisionLocked(workflow) ? 'Reset the workflow, then fix it in the metadata review' : 'Fix it in the metadata review, then validate it again'}`,
    );
  return { semantic, report };
}

/** The approved revision of the run, read with its report and drafts: refused while its metadata is not ready. */
async function approvedRevision({ models, workflow, run, options, check }) {
  const { semantic, report } = await metadataReady({ models, workflow, revision: run.basis.revision, options, check });
  return {
    semantic,
    report,
    index: indexOver(optionalContentArtifact(), semantic.context),
    drafts: await draftsOf(semantic.compiled, options),
  };
}

/**
 * The plan of a procedural run: the preflight reads the approved revision, each of its maps with what
 * it lacks, and the items without a render no map of the saga composes or several of its maps compose.
 */
async function plan(context) {
  const { workflow, run } = context;
  const { semantic, report, index, drafts } = await approvedRevision(context);
  const { compiled } = semantic;
  const unrendered = new Set(
    report.rows
      .filter(
        ({ key, status }) =>
          key.startsWith('item:') && ['missing-render', 'invalid-render', 'stale-render', 'pending'].includes(status),
      )
      .map(({ subject }) => subject),
  );
  const mapCodes = compiled.saga.mapCodes ?? [];
  const placedBy = Map.groupBy(
    mapCodes.flatMap((code) => [...new Set(mapItems(code, index))]),
    (itemId) => itemId,
  );
  const shared = new Set([...unrendered].filter((itemId) => placedBy.get(itemId)?.length > 1));
  const models = populationModels(context.options);
  const lives = new Map(
    await Promise.all(
      mapCodes
        .filter((code) => !drafts.maps[code])
        .map(async (code) => [code, await liveMapIntegrity(models, code, index)]),
    ),
  );
  const maps = mapCodes.map((code) => {
    const live = lives.get(code) ?? null;
    const short = (live?.output.entries ?? []).filter(({ placed: placements, count }) => placements < count);
    const problems = (live?.findings ?? []).filter(({ level }) => level === 'blocker');
    const renders = mapItems(code, index).filter((itemId) => unrendered.has(itemId));
    const gaps = [
      ...(!live ? ['its map document', 'its placements'] : []),
      ...(short.length > 0
        ? [`placements of ${list(short.map(({ id, placed, count }) => `${id} (${placed} of ${count})`))}`]
        : []),
      ...(renders.length > 0 ? [`renders of ${list([...new Set(renders)])}`] : []),
    ];
    const invalid =
      problems.length > 0
        ? `its live placements fail ${plural(problems.length, 'check')} (first: ${problems[0].message})`
        : '';
    const decision = gaps.length > 0 || invalid ? 'populate' : 'reuse';
    return {
      code,
      shares: decision === 'populate' && mapItems(code, index).some((itemId) => shared.has(itemId)),
      stored: Boolean(live),
      gaps,
      problems: problems.length,
      decision,
      reason:
        decision === 'reuse'
          ? `The live map, revision ${live.revision}, passes every check: no changes required`
          : !live
            ? `The saga defines the map and the database lacks it: its population drafts the new map document${renders.length > 0 ? ` with the renders of ${list([...new Set(renders)])}` : ''}, and the publication creates it`
            : `${gaps.length > 0 ? `The map lacks ${list(gaps)}${invalid ? `; ${invalid}` : ''}` : invalid[0].toUpperCase() + invalid.slice(1)}: the Procedural Engine populates it`,
    };
  });
  const renders = [...unrendered].filter((itemId) => !placedBy.has(itemId) || shared.has(itemId)).sort();
  const steps = planProcedural({ maps, renders });
  const approval = workflow.approval;
  const seeding = await CyberiaMapAudioConfService.seedPlan(mapCodes, context.options);
  const audio = { ...seeding, recorded: recordedAudioCodes(seeding.missing) };
  const unrecorded = audio.missing.filter((code) => !audio.recorded.includes(code));
  return {
    basis: { ...run.basis, world: compiled.instance.code },
    steps: steps.map((entry) =>
      entry.kind === 'renders'
        ? {
            ...entry,
            output: { items: renders.map((itemId) => ({ itemId, jobId: '', state: 'pending', detail: '' })) },
          }
        : entry,
    ),
    output: {
      revision: run.basis.revision,
      digest: run.basis.digest,
      approval: { by: approval.by, at: approval.at },
      maps: maps.map(({ code, stored, gaps, problems, decision }) => ({ code, stored, gaps, problems, decision })),
      renders,
      shared: [...shared].sort(),
      items: (compiled.saga.itemIds ?? []).length,
      drafts: { maps: Object.keys(drafts.maps), items: Object.keys(drafts.items) },
      audio,
    },
    findings: [
      finding(
        'info',
        `${plural(maps.length, 'map')} · ${plural(renders.length - shared.size, 'item')} no map places and ${plural(shared.size, 'item')} several maps place lack a render`,
      ),
      ...(shared.size > 0
        ? [
            finding(
              'info',
              `One render serves every map that places ${list([...shared].sort())}: each map population uses it`,
            ),
          ]
        : []),
      ...(audio.seeds.length > 0
        ? [
            finding(
              'info',
              `${plural(audio.seeds.length, 'map')} with no audio of ${audio.seeds.length === 1 ? 'its' : 'their'} own take the default audio at the publication: ${list(audio.seeds)}`,
            ),
          ]
        : []),
      ...(audio.seeds.length > 0 && audio.recorded.length > 0
        ? [
            finding(
              'info',
              `The audio bank lacks ${list(audio.recorded)}: the publication imports ${audio.recorded.length === 1 ? 'it' : 'them'} from the cyberia-audio records`,
              'audio',
            ),
          ]
        : []),
      ...(audio.seeds.length > 0 && unrecorded.length > 0
        ? [
            finding(
              'blocker',
              `Neither the audio bank nor the cyberia-audio records hold ${list(unrecorded)}: the default audio of ${list(audio.seeds)} cannot be seeded. Record them with cyberia run-workflow seed-audio --records-only, then run the procedural run again`,
              'audio',
            ),
          ]
        : []),
      ...Object.keys(drafts.maps).map((code) =>
        finding(
          'info',
          `Map ${code} is new: its population holds the map document until the publication creates it`,
          code,
        ),
      ),
      ...(Object.keys(drafts.items).length > 0
        ? [
            finding(
              'info',
              `${plural(Object.keys(drafts.items).length, 'item')} the catalog does not bind start from their draft definitions`,
            ),
          ]
        : []),
    ],
    detail: { maps: maps.map(({ code, decision }) => ({ code, decision })), renders },
  };
}

/**
 * The item generation request of one item without a render. Its seed derives from the item alone, so
 * every workflow that needs the item asks for the same generation of its source: the Procedural Engine
 * stores one job for an equal request.
 */
const renderRequest = (itemId) => ({
  mode: 'update-existing',
  source: { itemIds: [itemId], fromTemplate: [itemId] },
  output: { variantsPerItem: 1 },
  seed: { mode: 'fixed', value: deriveSeed(itemId, 'saga-render') },
});

/**
 * The fallback render of an item no specialized path draws ({@link fallbackRender}), stored as a draft
 * definition: an item-type reference mutation, else the primitive fallback. Its source is the strategy
 * that drew it. It refuses only an item no source defines, or a fallback that breaks a contract.
 */
async function fallbackEntry({ models, entry, drafts, options, cause }) {
  const { itemId } = entry;
  try {
    const { data } = await loadItemSource(models, itemId, drafts.items);
    const { strategy, ...fallback } = await fallbackRender({
      models,
      itemId,
      itemType: data.item.type,
      drafts: drafts.items,
      store: (artwork) => persistCandidate({ models, result: artwork, createdBy: SAGA_RUN_ACTOR, options }),
      options,
    });
    const refused = fallback.refusal ? ` (the mutation failed: ${fallback.refusal})` : '';
    const detail = `${fallbackText({ strategy, ...fallback })}${refused}. ${cause}`;
    return {
      entry: {
        ...entry,
        itemType: data.item.type,
        state: 'fallback',
        source: strategy,
        cid: fallback.cid,
        fallback: { strategy, ...fallback },
        cause,
        detail,
      },
      events: [
        {
          action: 'render.fallback',
          subject: itemId,
          reason: `${detail}: the publication binds it, unless ${itemId} gets authored artwork first`,
          detail: { strategy, ...fallback, cause },
        },
      ],
    };
  } catch (error) {
    if (!isClientError(error)) throw error;
    return { entry: refusal({ ...entry, cause }, error, `${cause}; ${messageOf(error)}`), events: [] };
  }
}

/**
 * A refused render: an item no source defines has no identity, a package defect the metadata review
 * owns (`defect: 'metadata'`); any other refusal waits for authored artwork.
 */
const refusal = (entry, error, detail = messageOf(error)) => ({
  ...entry,
  state: 'refused',
  detail,
  defect: error?.status === 404 ? 'metadata' : 'authoring',
});

/**
 * The event of a render whose revision the content store lost: a cleanup of the content store keeps the
 * procedural records that name it, so the run draws the render again.
 */
const lostRender = (itemId, cid, state, source) => ({
  action: 'render.stale',
  subject: itemId,
  reason: `${source} names revision ${cid} of ${itemId}, but ${REVISION_GAPS[state]}: the run draws the render again`,
  detail: { cid, state },
});

/**
 * The render of one item no map of the saga composes, by the item policy of the Procedural Engine, with
 * its source, a key of `RENDER_STRATEGIES`: a render its bound definition has stays (`existing-artwork`);
 * an approved item generation stays, else its item generation draws it from its Genesis Template and
 * the run approves its first valid render (`genesis-template`); an item no generator or Genesis
 * Template draws, or whose generation made no valid render, gets its fallback render
 * (`mutate-item-type-ref`, else `primitive-fallback`), which a render or an approval made later
 * replaces. An item no source defines
 * waits for a moderator. A render counts only while the content store holds its revision with render
 * frames ({@link revisionStates}): a lost approved render or fallback starts again, and the run deletes and
 * starts again its own item generation whose every candidate names a lost revision.
 */
async function itemRender({ models, entry: given, drafts, options }) {
  const { itemId } = given;
  const events = [];
  let entry = given;
  if (entry.state === 'rendered') return { entry, events };
  if (SHARED_ARTWORK.includes(entry.state)) {
    const state = (await revisionStates(models, [entry.cid])).get(entry.cid);
    if (state === 'stored' && entry.state === 'approved') return { entry, events };
    if (state !== 'stored') {
      events.push(
        lostRender(
          itemId,
          entry.cid,
          state,
          entry.state === 'fallback' ? 'Its fallback render' : 'Its approved render',
        ),
      );
      entry = { itemId, jobId: '', state: 'pending', detail: '' };
    }
  }
  const answer = (next, more = []) => ({ entry: next, events: [...events, ...more] });
  const bound = (await models.CyberiaItemCatalog.resolve([itemId])).get(itemId);
  if (bound && (await renderedCids(models, [bound])).has(bound))
    return answer({
      ...entry,
      state: 'rendered',
      source: 'existing-artwork',
      detail: 'Its bound definition has a render',
    });
  const approvedRenders = await models.CyberiaProceduralJobItem.find(
    { targetItemId: itemId, status: { $in: APPROVED_RENDERS } },
    { jobId: 1, candidateCid: 1 },
  )
    .sort({ _id: -1 })
    .lean();
  const held = await revisionStates(
    models,
    approvedRenders.map(({ candidateCid }) => candidateCid),
  );
  const kept = approvedRenders.find(({ candidateCid }) => held.get(candidateCid) === 'stored');
  if (kept)
    return answer({
      ...entry,
      jobId: String(kept.jobId),
      cid: kept.candidateCid,
      state: 'approved',
      source: 'genesis-template',
      detail: `Item generation ${kept.jobId} holds its render`,
    });
  if (entry.state === 'fallback') return answer(entry);
  let { jobId } = entry;
  const started = !jobId;
  if (started)
    try {
      jobId = String(
        (
          await createJob({
            models,
            request: renderRequest(itemId),
            actor: SAGA_RUN_ACTOR,
            drafts: drafts.items,
          })
        )._id,
      );
    } catch (error) {
      if (error?.status === 400) {
        const fallen = await fallbackEntry({ models, entry, drafts, options, cause: messageOf(error) });
        return answer(fallen.entry, fallen.events);
      }
      if (!isClientError(error)) throw error;
      return answer(refusal(entry, error));
    }
  const candidates = await models.CyberiaProceduralJobItem.find({ jobId, targetItemId: itemId })
    .sort({ ordinal: 1 })
    .lean();
  const states = await revisionStates(
    models,
    candidates.map(({ candidateCid }) => candidateCid),
  );
  const named = candidates.filter(({ candidateCid }) => candidateCid);
  if (
    named.length > 0 &&
    !candidates.some(({ status }) => DRAWING.includes(status)) &&
    named.every(({ candidateCid }) => states.get(candidateCid) !== 'stored')
  ) {
    const lost = named.map(({ candidateCid }) => candidateCid);
    const job = await models.CyberiaProceduralJob.findById(jobId, { createdBy: 1 }).lean();
    if (job?.createdBy !== SAGA_RUN_ACTOR)
      return answer(
        refusal(
          { ...entry, jobId },
          httpError(
            409,
            `Item generation ${jobId} holds only revisions the content store lost: delete it in the Procedural Engine, then resume`,
          ),
        ),
      );
    await deleteJob({ models, jobId, options });
    const again = await itemRender({
      models,
      entry: { itemId, jobId: '', state: 'pending', detail: '' },
      drafts,
      options,
    });
    return {
      entry: again.entry,
      events: [
        ...events,
        lostRender(itemId, lost[0], states.get(lost[0]), `Item generation ${jobId}`),
        ...again.events,
      ],
    };
  }
  if (started)
    events.push({
      action: 'render.started',
      subject: itemId,
      reason: `Item generation ${jobId} draws it`,
      detail: { jobId },
    });
  const valid = candidates.find(
    ({ status, validation, candidateCid }) =>
      ITEM_REVIEWABLE.includes(status) && validation?.ok && states.get(candidateCid) === 'stored',
  );
  if (valid) {
    try {
      await approveItem({
        models,
        jobId,
        id: valid._id,
        cid: valid.candidateCid,
        actor: SAGA_RUN_ACTOR,
        reason: 'The minimum render of the saga',
      });
    } catch (error) {
      if (error?.status !== 409) throw error;
      return answer({ ...entry, jobId, state: 'generating', detail: `Item generation ${jobId} runs` });
    }
    events.push({
      action: 'render.approved',
      subject: itemId,
      reason: `Genesis Template render ${valid.candidateCid} of item generation ${jobId}: the publication binds it`,
      detail: { jobId, cid: valid.candidateCid },
    });
    return answer({
      ...entry,
      jobId,
      candidateId: String(valid._id),
      cid: valid.candidateCid,
      state: 'approved',
      source: 'genesis-template',
      detail: `Item generation ${jobId} holds its render`,
    });
  }
  if (candidates.length > 0 && candidates.every(({ status }) => ['failed', 'rejected', 'cancelled'].includes(status))) {
    const fallen = await fallbackEntry({
      models,
      entry: { ...entry, jobId },
      drafts,
      options,
      cause: `Item generation ${jobId} made no valid render`,
    });
    return answer(fallen.entry, fallen.events);
  }
  return answer({ ...entry, jobId, state: 'generating', detail: `Item generation ${jobId} runs` });
}

/**
 * The renders of the items no map of the saga composes, or several of its maps compose
 * ({@link itemRender}). The publication binds each approved render and each fallback render. Only an
 * item no source defines, or whose fallback breaks a contract, holds the step.
 */
async function rendersStep(context) {
  const { step, options, now } = context;
  const models = proceduralModels(options);
  const { drafts } = await approvedRevision(context);
  const items = [];
  const events = [];
  for (const entry of step.output.items) {
    const render = await itemRender({ models, entry, drafts, options });
    items.push(render.entry);
    events.push(...render.events);
  }
  const output = { items };
  if (items.some(({ state }) => state === 'generating')) return outcome.waiting({ output }, now, events);
  const open = items.filter(({ state }) => !RENDER_READY.includes(state));
  const undefinedItems = open.filter(({ defect }) => defect === 'metadata').map(({ itemId }) => itemId);
  if (open.length > 0)
    return outcome.blocked(
      {
        output,
        findings: open.map(({ itemId, detail, defect }) =>
          finding(defect === 'metadata' ? 'blocker' : 'decision', `${itemId}: ${detail}`, itemId),
        ),
      },
      undefinedItems.length > 0
        ? `${plural(undefinedItems.length, 'item')} of revision ${context.run.basis.revision} ${undefinedItems.length === 1 ? 'has' : 'have'} no identity: ${list(undefinedItems)}. The metadata review resolves ${undefinedItems.length === 1 ? 'it' : 'them'}: validate the revision again`
        : `${plural(open.length, 'item')} ${open.length === 1 ? 'has' : 'have'} no render: author ${list(open.map(({ itemId }) => itemId))} in the Object Layer Studio, then resume`,
      events,
    );
  const fallbacks = items.filter(({ state }) => state === 'fallback').length;
  return outcome.done({ output }, [
    ...events,
    {
      action: 'renders.ready',
      reason: `${plural(items.length, 'render')} with a valid candidate${fallbacks > 0 ? ` · ${plural(fallbacks, 'fallback render')}` : ''}`,
    },
  ]);
}

/**
 * The map document a population drafts: `new` when the publication creates it, else `stored`, with
 * the map revision its draft starts from.
 */
const documentOf = (population) => ({
  state: population.context.map.draft ? 'new' : 'stored',
  revision: population.draft?.baseRevision ?? population.mapRevision,
});

/**
 * The owners of a map besides the saga: the foundation or the other saga whose content defines it,
 * and each other stored saga that lists it as its map or its place.
 */
async function otherOwners(mapCode, sagaCode, index, options) {
  const defined = index.sources?.[`map.${mapCode}`];
  const listed = await syncModels(options).CyberiaSaga.distinct('code', {
    code: { $ne: sagaCode },
    $or: [{ mapCodes: mapCode }, { placeCodes: mapCode }],
  });
  return [...new Set([...(defined && defined !== sagaCode ? [defined] : []), ...listed])].sort();
}

/**
 * One map of the saga, with its result ({@link MAP_RESULTS}) and the target a reviewer inspects. A map
 * the plan reuses is checked again on its live placements ({@link liveMapIntegrity}): it is ready with
 * no draft only while it passes every check, and a map that changed after the plan is outdated. Any
 * other map gets its population, frozen on the composition, the defaults and the drafts of the
 * approved revision and the render the run made for each item it shares with another map, and its
 * automatic run. A map the database lacks is a new map document: the population drafts it from the
 * definition of the saga, and the publication creates it. The step reuses an open population of the
 * map that this workflow or a moderator made, only while it holds that composition and starts from the
 * live map revision; an outdated population the run made is cancelled, and its drafts stay as history.
 * A population of another workflow stays untouched. It never publishes the population. A current run that
 * ended ready completes the step with its draft, what it reconciled and the other owners of the map;
 * one that ended blocked holds the step with its blockers. A run outdated by a later change or by
 * older placement rules starts again. A paused or waiting run holds the step for a moderator: the run
 * never calls an incomplete map done. A shared render the content store lost since the Item renders
 * step never reaches a population: the run plans again to draw it. A run that ended blocked, requested
 * before the content store held a shared render it places, as one the run drew again, starts again.
 */
async function visualStep({ models: workflowModels, workflow, run, step, options, now, check }) {
  const mapCode = step.subject;
  const output = {
    populationId: '',
    runId: '',
    outcome: '',
    state: '',
    label: '',
    target: null,
    ...(step.output ?? {}),
  };
  const models = populationModels(options);
  const { index, drafts } = await approvedRevision({ models: workflowModels, workflow, run, options, check });
  if (step.decision === 'reuse') {
    const live = await liveMapIntegrity(models, mapCode, index);
    const problems = [
      ...(live?.findings ?? []).filter(({ level }) => level === 'blocker').map(({ message }) => message),
      ...(live?.output.entries ?? [])
        .filter(({ placed, count }) => placed < count)
        .map(({ id, placed, count }) => `${id} stands ${placed} of ${count} times`),
    ];
    if (!live || problems.length > 0)
      return outcome.blocked(
        {
          output: {
            ...output,
            outcome: 'blocked',
            state: 'outdated',
            label: `${MAP_RESULTS.outdated} · the live map changed after the plan`,
          },
          findings: problems.map((message) => finding('blocker', message, mapCode)),
        },
        live
          ? `The live map ${mapCode} changed after the plan and fails ${plural(problems.length, 'check')}, first: ${problems[0]}. Stop this run and run it again: its plan populates the map`
          : `Map ${mapCode} is no longer stored: stop this run and run it again`,
      );
    return outcome.done(
      {
        output: {
          ...output,
          outcome: 'ready',
          state: 'reused',
          label: `${MAP_RESULTS.reused} · live map revision ${live.revision} validated`,
          target: { kind: 'live', mapCode, revision: live.revision, placements: live.placements },
          integrity: live.output,
        },
      },
      [
        {
          action: 'map.ready',
          subject: mapCode,
          reason: `No changes required: live map revision ${live.revision} passes every check`,
          detail: { mapCode, revision: live.revision },
        },
      ],
    );
  }
  const placed = new Set(mapItems(mapCode, index));
  const artwork = Object.fromEntries(
    (run.steps.find(({ kind }) => kind === 'renders')?.output?.items ?? [])
      .filter(({ itemId, state, cid }) => cid && placed.has(itemId) && SHARED_ARTWORK.includes(state))
      .map(({ itemId, cid }) => [itemId, cid]),
  );
  const lost = [...(await revisionStates(models, Object.values(artwork))).entries()].filter(
    ([, state]) => state !== 'stored',
  );
  if (lost.length > 0) {
    const items = new Map(Object.entries(artwork).map(([itemId, cid]) => [cid, itemId]));
    return outcome.replan(
      { output },
      lost.map(([cid, state]) => lostRender(items.get(cid), cid, state, 'The Item renders step')),
    );
  }
  const mapDrafts = { map: drafts.maps[mapCode] ?? null, items: drafts.items, defaults: drafts.defaults, artwork };
  const { contentDigest } = await resolveMapContext(models, mapCode, index, mapDrafts);
  const liveRevision = (await models.CyberiaMap.findOne({ code: mapCode }, { revision: 1 }).lean())?.revision;
  const events = [];
  const findings = [];
  const creator = populationActor(String(workflow._id));
  const adopted = (
    await models.CyberiaProceduralPopulation.find({ mapCode, ...UNFINISHED }, { createdBy: 1 })
      .sort({ updatedAt: -1 })
      .lean()
  ).find((entry) => String(entry._id) === output.populationId || entry.createdBy === creator || !sagaMade(entry));
  let population = adopted ? await models.CyberiaProceduralPopulation.findById(adopted._id).lean() : null;
  const stale =
    population &&
    (population.context.contentDigest !== contentDigest ||
      (liveRevision !== undefined && (population.draft?.baseRevision ?? population.mapRevision) !== liveRevision));
  if (stale) {
    const why = `holds another composition, or starts from an older revision of the live map`;
    if (!sagaMade(population))
      findings.push(
        finding(
          'warning',
          `A moderator opened map population ${population._id}, which ${why}: the run works with it`,
          mapCode,
        ),
      );
    else if (AUTO_RUN_HOLDS.includes(population.autoRun?.status)) {
      if (population.autoRun.request?.action === 'stop') return outcome.waiting({ output, findings }, now);
      await stopPopulationRun({ models, id: population._id, actor: SAGA_RUN_ACTOR });
      return outcome.waiting({ output, findings }, now, [
        {
          action: 'population.outdated',
          subject: mapCode,
          reason: `Map population ${population._id} ${why}: its run stops, then the run cancels it`,
        },
      ]);
    } else if (populationStatus(population) === 'open') {
      await cancelPopulation({ models, id: population._id, actor: SAGA_RUN_ACTOR });
      events.push({
        action: 'population.outdated',
        subject: mapCode,
        reason: `Map population ${population._id} ${why}: it is cancelled, its drafts stay as history`,
      });
      population = null;
    }
  }
  try {
    if (!population) {
      const created = await createPopulation({
        models,
        request: { mapCode, seed: { mode: 'fixed', value: deriveSeed(run.seed, run.id, mapCode) } },
        actor: creator,
        content: index,
        drafts: mapDrafts,
      });
      population = await models.CyberiaProceduralPopulation.findById(created._id).lean();
      events.push({
        action: 'population.created',
        subject: mapCode,
        reason: population.context.map.draft
          ? `Map population ${created._id} drafts the new map document from the saga definition, at revision ${population.context.map.revision}`
          : `Map population ${created._id} drafts the map from revision ${population.mapRevision}`,
        detail: { populationId: String(created._id), document: documentOf(population) },
      });
    }
  } catch (error) {
    if (!isClientError(error)) throw error;
    return outcome.blocked({ output, findings }, `Map ${mapCode}: ${messageOf(error)}`, events);
  }
  output.populationId = String(population._id);
  output.document = documentOf(population);
  const own = population.autoRun;
  const ref = { populationId: output.populationId, mapCode };
  const target = {
    kind: 'draft',
    populationId: output.populationId,
    runId: own?.id ?? '',
    draftRevision: population.draft?.revision ?? 0,
  };
  if (populationStatus(population) === 'publishing' || AUTO_RUN_ACTIVE.includes(own?.status))
    return outcome.waiting({ output: { ...output, runId: own?.id ?? '', target }, findings }, now, events);
  if (['paused', 'waiting_for_human'].includes(own?.status))
    return outcome.blocked(
      {
        output: {
          ...output,
          runId: own.id,
          outcome: 'blocked',
          state: 'decision',
          label: `${MAP_RESULTS.decision} · ${own.waiting?.reason ?? 'its run is paused'}`,
          target,
        },
        findings,
      },
      `Map population of ${mapCode} waits for a moderator: ${own.waiting?.reason ?? 'it is paused'}. Finish it in the Procedural Engine, then resume`,
      [
        ...events,
        { action: 'map.waiting', subject: mapCode, reason: own.waiting?.reason ?? 'Its run is paused', detail: ref },
      ],
    );
  const redrawn =
    isRunCurrent(population) &&
    own.summary.outcome !== 'ready' &&
    Boolean(
      await models.ObjectLayer.exists({ cid: { $in: Object.values(artwork) }, createdAt: { $gt: own.requestedAt } }),
    );
  if (isRunCurrent(population) && !redrawn) {
    const { summary } = own;
    const owners = await otherOwners(mapCode, workflow.sagaCode, index, options);
    const ready = summary.outcome === 'ready';
    const ended = {
      ...output,
      runId: own.id,
      outcome: summary.outcome,
      state: ready ? 'draft' : 'blocked',
      label: ready
        ? `${MAP_RESULTS.draft}${summary.levels.some(({ warnings }) => warnings > 0) ? ' · with warnings' : ''}`
        : summary.label,
      target,
      populationRevision: population.revision,
      integrity: own.steps.find(({ kind }) => kind === 'validate')?.output ?? null,
      levels: summary.levels.map(({ id, met, warnings, detail }) => ({ id, met, warnings, detail })),
      reconciliation: reconciliationOf(own.steps),
      owners,
    };
    const event = {
      action: 'map.population_ended',
      subject: mapCode,
      reason: summary.label,
      detail: { ...ref, runId: own.id, outcome: summary.outcome },
    };
    if (owners.length > 0 && ended.reconciliation?.structural)
      findings.push(
        finding(
          'warning',
          `Map ${mapCode} is shared with ${list(owners)}: the Final Review approval covers its structural changes`,
          mapCode,
        ),
      );
    if (ready) return outcome.done({ output: ended, findings }, [...events, event]);
    const cause =
      summary.blockers[0]?.message ?? summary.levels.find(({ id, met }) => !met && id !== 'production')?.detail;
    return outcome.blocked(
      {
        output: ended,
        findings: [...findings, ...summary.blockers.map(({ message }) => finding('blocker', message, mapCode))],
      },
      `Map population of ${mapCode} ended ${summary.label}${cause ? `: ${cause}` : ''}. Finish it in the Procedural Engine, then resume`,
      [...events, event],
    );
  }
  if (own && own.status !== 'ready_for_review' && own.id === output.runId)
    return outcome.blocked(
      {
        output: {
          ...output,
          runId: own.id,
          outcome: 'blocked',
          state: 'failed',
          label: `${MAP_RESULTS.failed} · ${own.status}`,
          target,
        },
        findings,
      },
      `Map population of ${mapCode} ${own.status}${own.error?.message ? `: ${own.error.message}` : ''}. Start its run again in the Procedural Engine, then resume`,
      events,
    );
  if (own?.status === 'ready_for_review')
    events.push({
      action: 'population.outdated',
      subject: mapCode,
      reason: redrawn
        ? `Map population ${population._id} ended blocked before the content store held a shared render it places: the run starts it again`
        : `Map population ${population._id} changed after its run ended, or its run used older placement rules: the run starts it again`,
      detail: ref,
    });
  const started = await startPopulationRun({
    models,
    id: population._id,
    actor: SAGA_RUN_ACTOR,
    body: { revision: population.revision },
  });
  return outcome.waiting(
    { output: { ...output, runId: started.id, target: { ...target, runId: started.id } }, findings },
    now,
    [
      ...events,
      {
        action: 'map.population_started',
        subject: mapCode,
        reason: 'The Procedural Engine resolves its artwork and places its composition',
        detail: { ...ref, runId: started.id },
      },
    ],
  );
}

/** The provider cell of a link the publication applies: the fields a synchronization selection takes. */
const cellOf = ({ mapCode, cellX, cellY }) => ({ mapCode, cellX, cellY });

/**
 * The state the publication leaves for the synchronization of the saga: each map as its population
 * drafts it, the documents and dialogues of the revision, and the items it binds with a render: its
 * own items, the items of each population and each render of the run.
 */
async function workingOf({ run, compiled, options }) {
  const models = populationModels(options);
  const maps = [];
  const items = new Set(compiled.families.objectLayers.map(({ itemId }) => itemId));
  for (const { subject, output } of run.steps.filter(({ kind }) => kind === 'visual'))
    if (output?.populationId) {
      const draft = await getDraft(models, output.populationId);
      maps.push({ code: subject, revision: draft.mapRevision, entities: draft.entities });
      for (const { itemId } of draft.items) items.add(itemId);
    }
  for (const { itemId, state } of run.steps.find(({ kind }) => kind === 'renders')?.output?.items ?? [])
    if (RENDER_READY.includes(state)) items.add(itemId);
  const { quests, actions, dialogues } = compiled.families;
  return { maps, quests, actions, dialogues: [...new Set(dialogues.map(({ code }) => code))], items: [...items] };
}

/**
 * The provider of each quest and action of the saga on the final placements: the synchronization of
 * the saga ({@link planSync}) previews what the publication writes, and writes nothing. A link takes
 * the cell its document keeps, else its one provider cell, else the first of several as a
 * recommendation the final review may change. Each action takes the default dialogue of its provider
 * and the talk of each quest that provider gives. A conflict with another saga waits for a moderator;
 * a provider no map places, or a link that cannot run, is a blocker of the metadata.
 */
async function providersStep(context) {
  const { run, options } = context;
  const { semantic } = await approvedRevision(context);
  const { compiled } = semantic;
  const models = syncModels(options);
  const working = await workingOf({ run, compiled, options });
  const first = await planSync({ models, saga: compiled.saga, working });
  const recommended = first.entries
    .filter(
      ({ kind, outcome: result, candidates }) =>
        ['quest', 'action'].includes(kind) && result === 'choose' && candidates.length > 0,
    )
    .map(({ kind, code, candidates }) => ({ kind, code, ...cellOf(candidates[0]) }));
  const plan =
    recommended.length > 0 ? await planSync({ models, saga: compiled.saga, working, selections: recommended }) : first;
  const skins = new Map(linksOf(compiled.saga).map(({ kind, code, skin }) => [`${kind}:${code}`, skin]));
  const links = plan.entries
    .filter(({ kind }) => kind === 'quest' || kind === 'action')
    .map(({ kind, code, outcome: result, detail, candidates = [], chosen, conflicts = [] }) => ({
      kind,
      code,
      skin: skins.get(`${kind}:${code}`),
      outcome: result,
      source:
        result === 'kept'
          ? 'kept'
          : recommended.some((entry) => entry.kind === kind && entry.code === code)
            ? 'recommended'
            : result === 'assigned'
              ? 'single'
              : '',
      chosen: chosen ? cellOf(chosen) : null,
      candidates: candidates.map(cellOf),
      conflicts,
      detail,
    }));
  const dialogues = plan.entries
    .filter(({ kind }) => kind === 'dialogue')
    .map(({ code, actionCode, outcome: result, detail }) => ({ code, actionCode, outcome: result, detail }));
  const output = { links, dialogues };
  const ref = ({ kind, code }) => `${kind}:${code}`;
  const findings = [
    ...links
      .filter(({ outcome: result }) => result === 'conflict')
      .map((link) => finding('decision', `${link.kind} ${link.code}: ${link.detail}`, ref(link))),
    ...links
      .filter(({ outcome: result }) => ['choose', 'omitted', 'failed'].includes(result))
      .map((link) => finding('blocker', `${link.kind} ${link.code}: ${link.detail}`, ref(link))),
    ...dialogues
      .filter(({ outcome: result }) => result === 'failed')
      .map((entry) => finding('blocker', `Dialogue ${entry.code}: ${entry.detail}`, entry.actionCode)),
    ...dialogues
      .filter(({ outcome: result }) => result === 'omitted')
      .map((entry) => finding('warning', `Dialogue ${entry.code}: ${entry.detail}`, entry.actionCode)),
    ...dialogues
      .filter(({ outcome: result }) => result === 'assigned')
      .map((entry) =>
        finding(
          'warning',
          `Dialogue ${entry.code} (${entry.detail}) is not in the revision: the publication links it, and each saga import resets it until the metadata links it`,
          entry.actionCode,
        ),
      ),
    ...links
      .filter(({ source }) => source === 'recommended')
      .map((link) =>
        finding(
          'warning',
          `${link.kind} ${link.code}: ${link.candidates.length} entities carry ${link.skin}; the run recommends ${link.chosen.mapCode} (${link.chosen.cellX}, ${link.chosen.cellY}): confirm or change it in the final review`,
          ref(link),
        ),
      ),
  ];
  const open = findings.filter(({ level }) => level === 'blocker' || level === 'decision');
  const proposed = links.filter(({ chosen }) => chosen).length;
  const events = [
    {
      action: 'providers.planned',
      reason: `${proposed} of ${plural(links.length, 'quest and action', 'quests and actions')} have a provider · ${plural(dialogues.filter(({ outcome: result }) => ['assigned', 'kept'].includes(result)).length, 'dialogue link')}`,
      detail: {
        counts: Object.fromEntries(
          ['assigned', 'kept', 'choose', 'conflict', 'omitted', 'failed'].map((key) => [
            key,
            links.filter(({ outcome: result }) => result === key).length,
          ]),
        ),
      },
    },
  ];
  if (open.length > 0)
    return outcome.blocked(
      { output, findings },
      `${plural(open.length, 'provider link')} ${open.length === 1 ? 'needs' : 'need'} you, first ${open[0].message}. Place each provider in the composition of its map, or resolve the conflict in Providers and sync, then resume`,
      events,
    );
  return outcome.done({ output, findings }, events);
}

/** The procedural readiness, from the outputs of the Procedural Engine: that work alone, never the candidate. */
const validateStep = async ({ run }) => {
  const { procedural } = proceduralReadiness({ steps: run.steps, basis: run.basis });
  return outcome.done({ output: { procedural } }, [
    { action: 'validation.completed', reason: procedural.label, detail: { outcome: procedural.outcome } },
  ]);
};

/**
 * The candidate readiness: one check of the approved revision with what this run made, on the report the
 * final review shows ({@link candidateReadiness}). Every gate counts, not only the procedural ones. A
 * blocking row holds the step with its finding and the view that resolves it; the final review opens
 * only on a ready candidate. Its snapshot names the exact inputs it checked: the publication checks
 * them again.
 */
async function readinessStep({ models, workflow, run, options, check }) {
  const { report } = await candidateReport({ models, id: workflow._id, revision: run.basis.revision, options, check });
  const readiness = candidateReadiness(report, run);
  const output = { readiness };
  if (readiness.status === 'ready')
    return outcome.done({ output }, [
      { action: 'readiness.ready', reason: readiness.label, detail: { snapshot: readiness.snapshot } },
    ]);
  return outcome.blocked(
    { output, findings: readiness.blockers.map(({ message, ref }) => finding('blocker', message, ref)) },
    `Revision ${run.basis.revision} is not ready for the final review: ${readiness.label}. Resolve each blocker where it links to, then resume: the check runs again`,
    [{ action: 'readiness.blocked', reason: readiness.label, detail: { counts: readiness.counts } }],
  );
}

/** Why a reset keeps a map population the run worked on. */
const KEPT = Object.freeze({
  published: 'Published: the live map holds it',
  publishing: 'Its publication runs: it ends on its own',
  cancelled: 'Already superseded: its drafts stay as history',
  moderator: 'A moderator made it: their work stays',
});

/**
 * What a reset of a procedural run does to each map population its run worked on: an open population
 * the run made is superseded (its own run stops, it is cancelled, and its drafts stay as history);
 * every other one stays, with why. Nothing is deleted.
 * @param {{run:Object, options:Object}} params
 * @returns {Promise<Array<{populationId:string, mapCode:string, status:string, superseded:boolean, reason:string}>>}
 */
async function resetImpact({ run, options }) {
  const ids = run.steps
    .filter(({ kind, output }) => kind === 'visual' && output?.populationId)
    .map(({ output }) => output.populationId);
  if (ids.length === 0) return [];
  const populations = await populationModels(options)
    .CyberiaProceduralPopulation.find(
      { _id: { $in: ids } },
      { mapCode: 1, createdBy: 1, cancelledAt: 1, publication: 1 },
    )
    .sort({ mapCode: 1 })
    .lean();
  return populations.map((population) => {
    const status = populationStatus(population);
    const kept = status !== 'open' ? status : sagaMade(population) ? null : 'moderator';
    return {
      populationId: String(population._id),
      mapCode: population.mapCode,
      status,
      superseded: !kept,
      reason: kept ? KEPT[kept] : 'The run made it: its own run stops, it is cancelled, and its drafts stay as history',
    };
  });
}

/** Supersedes each population {@link resetImpact} names: a second reset finds none open. */
async function supersede({ impact, actor, options }) {
  const models = populationModels(options);
  for (const { populationId, superseded } of impact.filter((entry) => entry.superseded)) {
    await stopPopulationRun({ models, id: populationId, actor });
    await cancelPopulation({ models, id: populationId, actor });
  }
}

/**
 * The procedural run. It starts on the approved revision, never while a metadata run may change the
 * revision, and ends when the approval no longer holds. Its first start on the approved revision records
 * the baseline of the live dependencies of the workflow ({@link captureDependencies}): the revision
 * locks from then on.
 * @constant {Object}
 * @memberof CyberiaSagaProceduralRun
 */
export const proceduralRun = Object.freeze({
  stage: 'procedural',
  async start({ models, workflow, revision, options, check }) {
    if (!approvalCurrent(workflow))
      throw httpError(409, 'Validate the newest revision first: the procedural run works on the approved revision');
    if (workflow.approval.revision !== revision)
      throw httpError(409, `The approved revision is ${workflow.approval.revision}, not ${revision}: review it again`);
    if (AUTO_RUN_HOLDS.includes(workflow.metadataRun?.status))
      throw httpError(409, 'The AI run works on this saga: wait for it to end, then validate its revision');
    const { semantic } = await metadataReady({ models, workflow, revision, options, check });
    const newest = workflow.candidates.at(-1);
    const recorded = workflow.dependencies?.revision === revision;
    return {
      basis: { revision: newest.revision, digest: newest.digest, newest: newest.revision },
      fields: recorded
        ? {}
        : {
            dependencies: {
              revision,
              ...(await captureDependencies({ compiled: semantic.compiled, drafts: semantic.drafts, options })),
              at: new Date(),
            },
          },
    };
  },
  stale: (workflow, run) =>
    approvalCurrent(workflow) && workflow.approval.revision === run.basis.revision
      ? ''
      : `Revision ${run.basis.revision} is no longer the approved revision: validate the newest revision, then start the procedural run again`,
  replans: false,
  plan,
  resetImpact,
  reset: supersede,
  executors: Object.freeze({
    renders: rendersStep,
    visual: visualStep,
    providers: providersStep,
    validate: validateStep,
    readiness: readinessStep,
  }),
  summarize: async ({ run }) => proceduralReadiness({ steps: run.steps, basis: run.basis }),
});
