/**
 * The saga draft context of the Studio editors: where a workflow stages each resource a review links
 * to, and the editor that edits it there. A Studio editor opened from the Saga Engine edits the staged
 * draft of the workflow, never the live document:
 *
 * | Resource                                        | Staged in                         | Editor                            |
 * | ----------------------------------------------- | --------------------------------- | --------------------------------- |
 * | A definition of the saga package                | the candidate revision            | Semantic package                  |
 * | The grid and placements of a map the run drafts | the map population of the run     | Map Engine (`?saga=`)             |
 * | The items and renders of a map population       | the map population of the run     | Procedural Engine                 |
 * | A world or universe of the topology             | the topology candidate            | Instance or Universe Studio       |
 * | An economy, market or world conf                | the world drafts of the revision  | World drafts                      |
 *
 * A live resource the saga does not change has no draft: its link carries `live`, the reason the
 * review opens no editor for it. Every read and write checks the moderator's ownership of the workflow
 * first (`ownWorkflow`). A map draft save names the draft revision it read; once the procedural review
 * is approved, or the workflow is stale, a map draft takes no save: a reset of the workflow changes it.
 *
 * @module src/projects/cyberia/saga/saga-editor-context.js
 * @namespace CyberiaSagaEditorContext
 */
import { AUTO_RUN_HOLDS } from '../../../client/components/cyberia/SharedDefaultsCyberia.js';
import { SAGA_RUN_FIELDS } from '../../../api/cyberia-saga-workflow/cyberia-saga-workflow.model.js';
import { populationModels } from '../procedural/population/map-context.js';
import { getDraft, saveDraft } from '../procedural/population/population.js';
import { assertOpen, historyEntry, stageLock } from './saga-workflow.js';

const httpError = (status, message) => Object.assign(new Error(message), { status, expected: true });

/** The editors of live documents: a review in a workflow opens none of them on a live resource. */
const LIVE_EDITORS = Object.freeze([
  'action-engine',
  'entity-engine',
  'item-catalog',
  'economy-engine',
  'market-engine',
  'map-engine',
]);

/** The links a workflow review resolves in its draft context: the live editors and the Instance Studio. */
const RESOLVED_VIEWS = Object.freeze([...LIVE_EDITORS, 'instance-engine']);

/** The editors of the world documents a saga changes through world drafts only. */
const WORLD_EDITORS = Object.freeze(['economy-engine', 'market-engine']);

/** Why a review opens no editor on a live resource. */
const LIVE_REASON =
  'The saga does not change this live document, so it has no draft here. Edit it from the Studio menu, outside the saga.';

/** Why a review opens no editor on a world document. */
const WORLD_REASON =
  'The saga changes this document through a world draft: Repair with AI or World drafts writes it. Its editor changes the live document, outside the saga.';

/**
 * The maps a procedural run drafts: map code → map population.
 * @param {Object|null} run - The procedural run.
 * @returns {Map<string,string>}
 * @memberof CyberiaSagaEditorContext
 */
export const draftedMaps = (run) =>
  new Map(
    (run?.steps ?? [])
      .filter(({ kind, output }) => kind === 'visual' && output?.state === 'draft' && output.populationId)
      .map(({ subject, output }) => [subject, output.populationId]),
  );

/**
 * The link a review of a workflow shows for a row, in the saga draft context.
 * @param {{link?:Object|null, definition?:string}} row - A report row, or any row with a link.
 * @param {Map<string,string>} drafted - {@link draftedMaps}.
 * @returns {Object|null|undefined} The link: unchanged, moved to its draft editor, or marked `live`.
 * @memberof CyberiaSagaEditorContext
 */
export function draftLink({ link, definition }, drafted) {
  if (!RESOLVED_VIEWS.includes(link?.view)) return link;
  if (WORLD_EDITORS.includes(link.view)) return { ...link, live: WORLD_REASON };
  if (definition) return { view: 'package', definition };
  if (link.view === 'instance-engine') return { view: 'topology-review' };
  if (link.view === 'map-engine' && drafted.has(link.mapCode))
    return { view: 'map-engine', mapCode: link.mapCode, draft: true };
  return { ...link, live: LIVE_REASON };
}

/** The workflow, its moderator's map population of a map, and the runs that hold it. */
async function mapPopulation({ CyberiaSagaWorkflow }, id, code) {
  const workflow = await CyberiaSagaWorkflow.findById(id, {
    'candidates.package': 0,
    'candidates.drafts': 0,
    generations: 0,
    history: 0,
    topology: 0,
    ...Object.fromEntries(Object.values(SAGA_RUN_FIELDS).map((field) => [`${field}.events`, 0])),
  })
    .lean()
    .catch(() => null);
  if (!workflow) throw httpError(404, `Saga workflow ${id} not found`);
  const populationId = draftedMaps(workflow.proceduralRun).get(code);
  if (!populationId)
    throw httpError(
      404,
      `Map ${code} has no draft in this workflow: the Procedural Auto Run drafts the maps of the saga`,
    );
  return { workflow, populationId };
}

/** What an editor shows of the workflow that holds a draft. */
const contextOf = ({ _id, sagaCode, context }, populationId) => ({
  workflowId: String(_id),
  sagaCode,
  name: context?.saga?.name || sagaCode,
  populationId,
});

/**
 * The draft of a map of a workflow, as the Map Engine edits it: the grid and placements of the map
 * population of its procedural run, with the workflow that holds it and why it takes no save, if so.
 * The map may not exist live yet.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id
 * @param {string} params.code - The map code.
 * @param {Object} params.options - The API context.
 * @returns {Promise<Object>} `context`, `locked` and the population draft view.
 * @throws {Error} 404 for an unknown workflow, or a map the workflow does not draft.
 * @memberof CyberiaSagaEditorContext
 */
export async function readMapDraft({ models, id, code, options }) {
  const { workflow, populationId } = await mapPopulation(models, id, code);
  return {
    context: contextOf(workflow, populationId),
    locked: stageLock(workflow, 'procedural'),
    ...(await getDraft(populationModels(options), populationId)),
  };
}

/**
 * Saves the draft of a map of a workflow: `{ grid, entities, revision, baseRevision }` go to the map
 * population of its procedural run, with the draft revision the editor read. The live map does not
 * change; the procedural run checks the change when it runs again.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id
 * @param {string} params.code - The map code.
 * @param {Object} params.body
 * @param {string} params.actor
 * @param {Object} params.options - The API context.
 * @returns {Promise<Object>} The saved draft: `revision`, `baseRevision`, `grid`, `placements`, `savedAt`.
 * @throws {Error} 404 for a map the workflow does not draft; 409 for an approved procedural review, a
 *   stale workflow, a run that works, a closed population or a stale draft revision.
 * @memberof CyberiaSagaEditorContext
 */
export async function saveMapDraft({ models, id, code, body, actor, options }) {
  const { workflow, populationId } = await mapPopulation(models, id, code);
  assertOpen(workflow, 'procedural');
  if (Object.values(SAGA_RUN_FIELDS).some((field) => AUTO_RUN_HOLDS.includes(workflow[field]?.status)))
    throw httpError(409, 'A run of this workflow works: wait for it to end');
  const saved = await saveDraft({ models: populationModels(options), id: populationId, body, actor });
  await models.CyberiaSagaWorkflow.updateOne(
    { _id: id },
    {
      $push: {
        history: historyEntry(
          'draft.saved',
          actor,
          `map ${code} · draft revision ${saved.revision}: run the Procedural Auto Run again, then approve it`,
        ),
      },
    },
  );
  return saved;
}
