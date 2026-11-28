/**
 * The procedural review of a saga workflow: the procedural candidate the Procedural Auto Run made for
 * the approved revision, as a moderator inspects and approves it. It shows each map with its result,
 * each item render with its state, each entity a map of the saga composes with the entity default the
 * runtime picks for it, its resolved inventory, its combat readiness and the render of each item it
 * shows, and the audio of each map: its own, or the default the publication seeds. A moderator
 * adjusts each one in its own editor: a change of the package makes a new revision, and a change the
 * procedural run reads makes a new readiness snapshot, so the approval of that run and that snapshot
 * no longer holds. A map population draft changed after the run (`edited`) refuses the approval until
 * the Procedural Auto Run checks it again: the run keeps the edit and gives it a new snapshot. A map
 * population the publication check of the Procedural Engine refuses also refuses it
 * ({@link populationBlockers}).
 *
 * @module src/projects/cyberia/saga/saga-procedural-review.js
 * @namespace CyberiaSagaProceduralReview
 */
import { DataBaseProviderService } from '../../../db/database-provider.js';
import { CyberiaMapAudioConfService } from '../../../api/cyberia-map-audio-conf/cyberia-map-audio-conf.service.js';
import { SAGA_RUN_FIELDS } from '../../../api/cyberia-saga-workflow/cyberia-saga-workflow.model.js';
import { optionalContentArtifact } from '../content/content-artifact.js';
import { isRunCurrent } from '../procedural/population/auto-run.js';
import { populationModels } from '../procedural/population/map-context.js';
import { findPopulation, populationStatus } from '../procedural/population/population.js';
import { preflight } from '../procedural/population/publication.js';
import { changedScalars, documentChanged } from '../procedural/population/working-graph.js';
import { candidateReadiness } from './saga-auto-run-planner.js';
import { draftLink, draftedMaps } from './saga-editor-context.js';
import { candidateReport, composedEntities, indexOver, reportModels } from './saga-report.js';
import { assertCurrent } from './saga-dependencies.js';
import {
  approvalCurrent,
  assertOpen,
  historyEntry,
  proceduralApproved,
  proceduralSnapshot,
  stageLock,
} from './saga-workflow.js';

const httpError = (status, message) => Object.assign(new Error(message), { status, expected: true });

/** The fields of a workflow the review leaves out: packages, generations, history and run events. */
const REVIEW_PROJECTION = Object.freeze({
  'candidates.package': 0,
  'candidates.drafts': 0,
  generations: 0,
  history: 0,
  ...Object.fromEntries(Object.values(SAGA_RUN_FIELDS).map((field) => [`${field}.events`, 0])),
});

/** The workflow with what the review reads. */
async function reviewWorkflow({ CyberiaSagaWorkflow }, id) {
  const workflow = await CyberiaSagaWorkflow.findById(id, REVIEW_PROJECTION)
    .lean()
    .catch(() => null);
  if (!workflow) throw httpError(404, `Saga workflow ${id} not found`);
  return workflow;
}

/** The procedural run of the approved revision of a workflow, once it ended ready. */
function readyRun(workflow) {
  if (!approvalCurrent(workflow)) throw httpError(409, 'Validate the newest revision first');
  const run = workflow.proceduralRun;
  const { revision } = workflow.approval;
  if (
    run?.basis?.revision !== revision ||
    run.status !== 'ready_for_review' ||
    run.summary?.outcome !== 'ready' ||
    !proceduralSnapshot(run)
  )
    throw httpError(409, `Run the Procedural Auto Run on revision ${revision} until it ends ready first`);
  return run;
}

/**
 * The map populations whose drafts a procedural run made ready, each with the revisions it reviewed.
 * @param {Object} run - The procedural run.
 * @returns {Array<{code:string, populationId:string, revision:number, draftRevision:number}>}
 * @memberof CyberiaSagaProceduralReview
 */
export const readyPopulations = (run) =>
  run.steps
    .filter(({ kind, output }) => kind === 'visual' && output?.state === 'draft')
    .map(({ subject, output }) => ({
      code: subject,
      populationId: output.populationId,
      revision: output.populationRevision,
      draftRevision: output.target.draftRevision,
    }));

/** The remedy of a map population that no longer publishes as checked: before or after the procedural approval. */
const remedyOf = (approved, open) => (approved ? 'reset the workflow' : open);

/**
 * The map populations of a procedural run that are no longer what it checked: gone, or an open
 * population whose revision, draft or run changed after it, such as a moderator edit in the Map Engine.
 * @param {Object} run - The procedural run.
 * @param {Object} options - The API context.
 * @param {boolean} [approved=false] - Whether the procedural candidate is approved: only a reset changes it.
 * @returns {Promise<Array<{code:string, populationId:string, message:string}>>}
 * @memberof CyberiaSagaProceduralReview
 */
export async function editedPopulations(run, options, approved = false) {
  const populations = readyPopulations(run);
  if (populations.length === 0) return [];
  const stored = await populationModels(options)
    .CyberiaProceduralPopulation.find(
      { _id: { $in: populations.map(({ populationId }) => populationId) } },
      { revision: 1, cancelledAt: 1, publication: 1, 'draft.revision': 1, autoRun: 1 },
    )
    .lean();
  return populations.flatMap(({ code, populationId, revision, draftRevision }) => {
    const population = stored.find(({ _id }) => String(_id) === populationId);
    if (!population || population.cancelledAt)
      return [
        {
          code,
          populationId,
          message: `The map population of ${code} is gone: ${remedyOf(approved, 'run the procedural run again')}`,
        },
      ];
    const changed =
      populationStatus(population) === 'open' &&
      (population.revision !== revision || population.draft?.revision !== draftRevision || !isRunCurrent(population));
    return changed
      ? [
          {
            code,
            populationId,
            message: approved
              ? `The map population of ${code} changed after the procedural approval: reset the workflow`
              : `The map population of ${code} changed after the procedural run: run it again, it keeps the change and checks it`,
          },
        ]
      : [];
  });
}

/**
 * The items whose global change a publication of a saga map population accepts: every item of it. The
 * approval of the procedural candidate and of the Final Review covers each change they show.
 * @param {{targets:Object[]}} population
 * @returns {string[]}
 * @memberof CyberiaSagaProceduralReview
 */
export const acceptedChanges = ({ targets }) => targets.map(({ itemId }) => itemId);

/** The build of an entity-type default in words: its entity type and live items. */
const buildText = ({ entityType, liveItemIds = [] }) => `${entityType} · ${liveItemIds.join(' + ') || 'no live item'}`;

/**
 * The writes of one publication that meet on one resource where a later operation cannot follow an
 * earlier one. The saga import runs first, then the map populations, then the topology. Each map
 * population check reads the store before the import, so this check reads what the import and each
 * earlier population write: a stored entity-type default the import rewrites or another population
 * edits, a conf scalar the import or another population sets to another value, a world whose fields
 * another population or the approved topology changes, and a world the import creates or moves.
 * References of a conf never meet: each population merges its own over the conf stored then.
 * @param {Array<{code:string, populationId:string, population:Object}>} drafted - The open map populations, in plan order.
 * @param {Object|null} effects - What the saga import and the topology write ({@link publicationImpact}); null
 *   checks the populations against each other only.
 * @returns {Array<{code:string, populationId:string, message:string}>}
 * @memberof CyberiaSagaProceduralReview
 */
export function publicationCollisions(drafted, effects) {
  const blockers = [];
  const rows = new Map();
  const worlds = new Map();
  const scalars = new Map();
  for (const entry of drafted) {
    const { code, populationId, population } = entry;
    const block = (message) => blockers.push({ code, populationId, message });
    for (const { rowId } of population.defaultDrafts ?? []) {
      if (!rowId) continue;
      const rewritten = effects?.rows.find(({ id }) => id === rowId);
      if (rewritten)
        block(
          `The saga import rewrites entity-type default ${rowId} (${buildText(rewritten)}), and the map population of ${code} edits it too: discard the edit in the defaults workspace of the population`,
        );
      if (rows.has(rowId))
        block(
          `The map populations of ${rows.get(rowId)} and ${code} both edit entity-type default ${rowId}: keep the edit in one of them`,
        );
      else rows.set(rowId, code);
    }
    for (const draft of population.instanceDrafts ?? []) {
      const world = draft.code;
      const imported = effects?.world.code === world ? effects.world : null;
      if (imported?.created && draft.baseRevision === null)
        block(
          `The saga import creates world ${world}, and the map population of ${code} creates it too: discard its draft of the world`,
        );
      if (documentChanged(draft)) {
        if (effects?.topology.includes(world))
          block(
            `The map population of ${code} changes world ${world}, and the approved topology writes it too: discard the draft of the world in the population`,
          );
        if (imported?.moves && draft.baseRevision !== null)
          block(
            `The saga import links the conf of world ${world} and moves its revision, and the map population of ${code} changes the world: discard the draft of the world in the population`,
          );
        if (worlds.has(world))
          block(
            `The map populations of ${worlds.get(world)} and ${code} both change world ${world}: keep the change in one of them`,
          );
        else worlds.set(world, code);
      }
      for (const { field, value } of changedScalars(draft)) {
        if (
          imported &&
          field === 'economyCode' &&
          imported.economy.to !== imported.economy.from &&
          value !== imported.economy.to
        )
          block(
            `The saga import sets the economy of world ${world} to ${imported.economy.to}, and the map population of ${code} sets it to ${value}: keep one economy`,
          );
        const held = scalars.get(`${world}:${field}`);
        if (held && held.value !== value)
          block(
            `The map populations of ${held.code} and ${code} set ${field} of world ${world} to ${held.value} and ${value}: keep one value`,
          );
        else if (!held) scalars.set(`${world}:${field}`, { code, value });
      }
    }
  }
  return blockers;
}

/**
 * Why the map populations of a procedural run cannot publish now: a population that is gone or edited
 * ({@link editedPopulations}), each problem the publication check of the Procedural Engine finds with
 * each draft of the saga taken as stored (an undecided item, a kept binding that moved, a map that
 * moved, a working-graph defect), and each write of the publication a later one cannot follow
 * ({@link publicationCollisions}). A population whose own publication runs or ended is not checked
 * again. The procedural approval, the Final Review and the publication preflight read this one check.
 * @param {Object} run - The procedural run.
 * @param {Object} options - The API context.
 * @param {boolean} [approved=false] - Whether the procedural candidate is approved: only a reset changes it.
 * @param {Object|null} [effects=null] - What the saga import and the topology write; the Final Review and the preflight give it.
 * @returns {Promise<Array<{code:string, populationId:string, message:string}>>}
 * @memberof CyberiaSagaProceduralReview
 */
export async function populationBlockers(run, options, approved = false, effects = null) {
  const blockers = await editedPopulations(run, options, approved);
  const models = populationModels(options);
  const remedy = approved ? '. Reset the workflow' : '';
  const drafted = [];
  for (const { code, populationId } of readyPopulations(run)) {
    if (blockers.some((entry) => entry.populationId === populationId)) continue;
    const population = await findPopulation(models, populationId);
    if (populationStatus(population) !== 'open') continue;
    drafted.push({ code, populationId, population });
    const { problems } = await preflight(
      models,
      { ...population, publication: { acknowledged: acceptedChanges(population) } },
      options,
      { drafted: true },
    );
    blockers.push(
      ...problems.map((problem) => ({
        code,
        populationId,
        message: `The map population of ${code} cannot publish: ${problem}${remedy}`,
      })),
    );
  }
  return [
    ...blockers,
    ...publicationCollisions(drafted, effects).map((blocker) => ({ ...blocker, message: blocker.message + remedy })),
  ];
}

/** The render state of each item of a report: what the review shows next to each item it names. */
const rendersOf = (report) =>
  new Map(
    (report.usage?.items ?? [])
      .filter(({ render }) => render)
      .map(({ itemId, render }) => [itemId, { state: render.state, label: render.label, cid: render.cid }]),
  );

/**
 * The procedural review of a workflow.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id
 * @param {Object} params.options - The API context.
 * @param {Function} [params.check] - The content check.
 * @returns {Promise<Object>} `revision`, `runId`, `snapshot`, `readiness`, `approval`, `approved`,
 *   `locked` (why the candidate takes no change, or ''), `edited`, `maps`, `renders`, `entities` and `audio`.
 * @throws {Error} 404 for an unknown workflow; 409 before a procedural run of the approved revision ended ready.
 * @memberof CyberiaSagaProceduralReview
 */
export async function readProceduralReview({ models, id, options, check }) {
  const workflow = await reviewWorkflow(models, id);
  const run = readyRun(workflow);
  const { semantic, report } = await candidateReport({ models, id, revision: run.basis.revision, options, check });
  const { compiled } = semantic;
  const renders = rendersOf(report);
  const entities = await composedEntities({
    models: reportModels(options),
    code: compiled.saga.code,
    compiled,
    index: indexOver(optionalContentArtifact(), semantic.context),
  });
  const mapCodes = [...(compiled.saga.mapCodes ?? []), ...(compiled.saga.placeCodes ?? [])];
  const audio = await DataBaseProviderService.getModel('CyberiaMapAudioConf', options)
    .find({ mapCode: { $in: mapCodes } }, { mapCode: 1, defaultMusic: 1, events: 1 })
    .lean();
  const readiness = run.steps.find(({ kind }) => kind === 'readiness').output.readiness;
  const approved = proceduralApproved(workflow);
  const edited = await editedPopulations(run, options, approved);
  const drafted = draftedMaps(run);
  return {
    revision: run.basis.revision,
    runId: run.id,
    snapshot: proceduralSnapshot(run),
    readiness: { status: readiness.status, label: readiness.label, counts: readiness.counts },
    approval: workflow.proceduralApproval ?? null,
    approved,
    locked: stageLock(workflow, 'procedural'),
    edited,
    maps: run.summary.maps ?? [],
    renders: run.summary.renders ?? [],
    entities: entities.map(
      ({ id: entity, entityType, itemIds, source, owned, build, inventory, combat, itemTypes }) => ({
        entity,
        entityType,
        itemIds,
        source,
        owned,
        behavior: combat.behavior,
        default: build && {
          entityType: build.entityType,
          liveItemIds: build.liveItemIds ?? [],
          behavior: build.behavior ?? '',
        },
        lifecycle: {
          live: build?.liveItemIds ?? [],
          dead: build?.deadItemIds ?? [],
          drop: build?.dropItemIds ?? [],
          inventory: build?.inventoryItemsIds ?? [],
        },
        inventory: inventory.map((row) => ({
          ...row,
          type: itemTypes[row.itemId] ?? '',
          render: renders.get(row.itemId) ?? null,
        })),
        combat: { worn: combat.worn, weapons: combat.weapons, attacks: combat.attacks, problems: combat.problems },
        link: draftLink(
          { link: { view: 'entity-engine', itemId: itemIds[0] }, ...(owned && { definition: entity }) },
          drafted,
        ),
      }),
    ),
    audio: mapCodes.map((mapCode) => {
      const conf =
        audio.find((entry) => entry.mapCode === mapCode) ??
        (compiled.saga.mapCodes.includes(mapCode) ? CyberiaMapAudioConfService.defaultConf(mapCode) : null);
      return {
        mapCode,
        state: audio.some((entry) => entry.mapCode === mapCode) ? 'kept' : conf ? 'seed' : 'inherit',
        defaultMusic: conf?.defaultMusic ?? '',
        events: conf?.events.length ?? 0,
        link: draftLink({ link: { view: 'map-engine', mapCode } }, drafted),
      };
    }),
  };
}

/**
 * Approves the procedural candidate of a workflow, `{ runId, snapshot }`: the run and the snapshot
 * the review showed. The readiness of the candidate runs again now, and must give that snapshot, and no
 * live dependency of the workflow may have changed. The approval records the baseline of the workflow,
 * and the approved candidate no longer changes. Approving it again writes nothing.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id
 * @param {{runId:string, snapshot:string}} params.body
 * @param {string} params.actor
 * @param {Object} params.options - The API context.
 * @param {Function} [params.check] - The content check.
 * @returns {Promise<Object>} The workflow approval.
 * @throws {Error} 409 for another run, another snapshot, a map population that cannot publish, a
 *   candidate that changed since its check, or a stale workflow.
 * @memberof CyberiaSagaProceduralReview
 */
export async function approveProcedural({ models, id, body = {}, actor, options, check }) {
  const workflow = await reviewWorkflow(models, id);
  const run = readyRun(workflow);
  const snapshot = proceduralSnapshot(run);
  if (body?.runId !== run.id || body?.snapshot !== snapshot)
    throw httpError(409, 'The procedural candidate changed since you read it: review it again');
  if (proceduralApproved(workflow)) return workflow.proceduralApproval;
  assertOpen(workflow);
  await assertCurrent({ models, workflow, options });
  const [blocked] = await populationBlockers(run, options);
  if (blocked) throw httpError(409, blocked.message);
  const { report } = await candidateReport({ models, id, revision: run.basis.revision, options, check });
  const now = candidateReadiness(report, run);
  if (now.status !== 'ready' || now.snapshot !== snapshot)
    throw httpError(
      409,
      `The candidate changed after its readiness check (${now.label}): resume or run the procedural run again, then review it`,
    );
  const approval = {
    runId: run.id,
    snapshot,
    dependencies: workflow.dependencies.digest,
    by: actor,
    at: new Date(),
  };
  const written = await models.CyberiaSagaWorkflow.updateOne(
    { _id: id, 'proceduralRun.id': run.id, 'approval.digest': workflow.approval.digest, stale: null },
    {
      $set: { proceduralApproval: approval },
      $push: {
        history: historyEntry(
          'procedural.approved',
          actor,
          `revision ${run.basis.revision} · ${snapshot.replace(/^sha256:/, '').slice(0, 12)}`,
        ),
      },
    },
  );
  if (written.matchedCount === 0) throw httpError(409, 'Another procedural run started meanwhile: review it again');
  return approval;
}
