/**
 * The draft contexts the Studios edit a document in, instead of the stored document: the working graph
 * of a map population of the Procedural Engine (`?population=`), or the staged drafts of a saga
 * workflow (`?saga=`). Each context reads and saves through its owner with one contract, and the
 * server checks the moderator and the draft on every request. The Instance and Universe Studios edit a
 * world or universe there: a draft view, a save that names the revision it read, a rebase onto the
 * stored revision (a population only: a saga workflow never merges a live change, a moved live
 * document makes it stale), the portal check and the Portal Connector on the maps as the context drafts
 * them, the draft pictures, and the way back. A draft view of a saga names why it takes no save, if so
 * (`locked`). The Map Engine edits the grid and placements of a map there
 * (`map`): a map the context drafts opens even when no live map exists. A context that edits some
 * fields only names them: the Studio keeps every other field as it is. A context never falls back to
 * the live document: a draft it cannot read is an error.
 * @module src/client/components/cyberia/StudioDraftCyberia.js
 * @namespace StudioDraftCyberia
 */
import { CyberiaProceduralPopulationService as Population } from '../../services/cyberia-procedural-population/CyberiaProceduralPopulationService.js';
import { CyberiaSagaWorkflowService as Workflow } from '../../services/cyberia-saga-workflow/CyberiaSagaWorkflowService.js';
import { ProceduralEngineCyberia } from './ProceduralEngineCyberia.js';
import { StudioCyberia } from './StudioCyberia.js';

/** The fields a context edits of each kind, or null for every field the Studio edits. */
const TOPOLOGY_FIELDS = Object.freeze({
  instances: Object.freeze(['cyberiaMapCodes', 'portals', 'mapLayout', 'playerSpawn']),
  universes: Object.freeze(['instances', 'links']),
});

const CONTEXTS = Object.freeze({
  population: {
    param: 'population',
    owner: 'Procedural Engine',
    holder: 'Procedural Draft',
    drafter: 'the population',
    fields: () => null,
    read: ({ id, kind, code }) => Population.getDocumentDraft({ id, kind, code }),
    save: ({ id, kind, code, view, body }) =>
      Population.saveDocumentDraft({
        id,
        kind,
        code,
        body: { ...body, baseRevision: view ? view.revision : null, revision: view?.draftRevision ?? 0 },
      }),
    rebase: ({ id, kind, code, body }) => Population.rebaseDocumentDraft({ id, kind, code, body }),
    revision: async ({ id, view }) => view?.populationRevision ?? (await Population.get({ id })).data?.revision,
    head: async ({ id }) => {
      const { status, data, message } = await Population.get({ id });
      return status === 'success'
        ? { status, data: { map: { code: data.mapCode, draftRevision: data.draft?.revision ?? null } } }
        : { status, message };
    },
    topology: ({ id, body }) => Population.topology({ id, body }),
    connect: ({ id, body }) => Population.portalConnect({ id, body }),
    worldPicture: ({ id, code, revision }) => Population.worldPicture({ id, code, revision }),
    mapPicture: ({ id, head, code }) =>
      head?.map?.code === code && head.map.draftRevision
        ? Population.mapPicture({ id, revision: head.map.draftRevision })
        : null,
    note: ({ noun, mapCode }) =>
      `${mapCode ? `Map ${mapCode} is among its maps. ` : ''}Save to Procedural Draft keeps the change in the population and returns to it; the stored ${noun} changes when the population publishes.`,
    back: ({ id, step = 'context' }) => ProceduralEngineCyberia.open({ populationId: id, step }),
    map: {
      read: ({ id }) => Population.getDraft({ id }),
      save: ({ id, body }) => Population.saveDraft({ id, body }),
      title: ({ mapCode }) => `Population draft of ${mapCode}`,
      saved: 'The live map does not change until the population publishes.',
      back: ({ id }) => ProceduralEngineCyberia.open({ populationId: id }),
    },
  },
  saga: {
    param: 'saga',
    owner: 'Saga topology review',
    holder: 'topology candidate',
    drafter: 'the saga',
    fields: (kind) => TOPOLOGY_FIELDS[kind],
    read: ({ id, kind, code }) => Workflow.getTopologyDraft({ id, kind, code }),
    save: ({ id, kind, code, view, body }) =>
      Workflow.saveTopologyDraft({
        id,
        kind,
        code,
        body: { document: body.document, revision: view?.draftRevision ?? 0 },
      }),
    revision: async ({ id, view }) => view?.topologyRevision ?? (await Workflow.getTopology({ id })).data?.revision,
    head: async () => ({ status: 'success', data: { map: null } }),
    topology: ({ id, body }) => Workflow.topologyPortals({ id, body }),
    connect: ({ id, body }) => Workflow.topologyPortalConnect({ id, body }),
    worldPicture: ({ id, code, revision }) => Workflow.topologyWorldPicture({ id, code, revision }),
    mapPicture: ({ view, code }) => {
      const map = view?.maps?.find((entry) => entry.code === code);
      return map?.state === 'draft'
        ? Population.mapPicture({ id: map.populationId, revision: map.draftRevision })
        : null;
    },
    note: ({ noun }) =>
      `The topology review edits the ${noun === 'universe' ? 'members, cells and links' : 'maps, portals, layout and spawn'} of this ${noun === 'universe' ? 'universe' : 'world'}. Save to topology candidate keeps the change in the candidate and returns to the review; the stored ${noun} changes when the saga publishes.`,
    back: ({ id }) => StudioCyberia.open('cyberia-saga-engine', { workflow: id, tab: 'topology-review', saga: null }),
    map: {
      read: ({ id, code }) => Workflow.getMapDraft({ id, code }),
      save: ({ id, code, body }) => Workflow.saveMapDraft({ id, code, body }),
      title: ({ name, mapCode }) => `Saga Draft — ${name} · map ${mapCode}`,
      saved:
        'The live map does not change until the saga publishes. Run the Procedural Auto Run again, then approve the procedural review.',
      back: ({ id }) =>
        StudioCyberia.open('cyberia-saga-engine', { workflow: id, tab: 'procedural-review', saga: null }),
    },
  },
});

/**
 * The draft contexts of the Studios.
 * @memberof StudioDraftCyberia
 */
class StudioDraftCyberia {
  /** The query parameters every context reads: a Studio clears them when it leaves its context. */
  static PARAMS = Object.freeze(Object.fromEntries(Object.values(CONTEXTS).map(({ param }) => [param, null])));

  /**
   * The context the query parameters name, or null: `{ kind, id, ...context }`.
   * @param {Object} params - The query parameters.
   * @returns {Object|null}
   */
  static fromQuery(params) {
    const kind = Object.keys(CONTEXTS).find((name) => params?.[CONTEXTS[name].param]);
    return kind ? { kind, id: params[CONTEXTS[kind].param], ...CONTEXTS[kind] } : null;
  }

  /**
   * The query parameters that open a Studio in a context.
   * @param {'population'|'saga'} kind
   * @param {string} id
   * @returns {Object}
   */
  static query(kind, id) {
    return { ...StudioDraftCyberia.PARAMS, [CONTEXTS[kind].param]: id };
  }

  /**
   * The words a Studio shows in a context: its banner label, its save and reset labels, the state of a
   * saved draft and what a save does.
   * @param {Object} context - {@link StudioDraftCyberia.fromQuery}.
   * @param {{noun:string, mapCode?:string}} subject - `instance` or `universe`, and the map the Studio opened with.
   * @returns {{label:string, save:string, reset:string, saved:string, note:string, leave:string, preview:string}}
   */
  static words(context, subject) {
    const noun = subject.noun === 'universe' ? 'Universe' : 'Instance';
    return {
      label: `${context.owner} · ${noun}`,
      save: `Save to ${context.holder}`,
      reset: `Reset to saved ${context.kind === 'saga' ? 'candidate' : 'draft'}`,
      saved: `Saved to ${context.holder}`,
      note: context.note(subject),
      leave: `Leave without saving? Your unsaved changes go. What the ${context.holder} holds stays.`,
      preview: `Save to ${context.holder} to draw its world preview.`,
    };
  }
}

export { StudioDraftCyberia };
