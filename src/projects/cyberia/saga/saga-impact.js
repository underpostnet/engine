/**
 * The publication impact of a saga workflow: everything the publication of the approved revision and
 * its approved topology writes, and every live game server that must load it, computed from the
 * current relationships before any write. The Final Review shows it and binds its digest, and the
 * publication preflight records it.
 *
 * A world is content-affected when a map it owns is published, a provider of the saga stands on one
 * of its maps, it names an item whose binding changes, or it is the world of the saga; it is
 * topology-affected when the candidate changes its maps, portals, layout or spawn. A game server
 * reloads only for a world whose runtime changes: content, maps, portals or spawn, never a layout
 * cell. A universe is read by the engine for each launch ticket and travel and by the client map:
 * no game server reloads for it. The number of maps is never the number of servers.
 *
 * The binding plan names each item the release binds in the catalog: the definition it runs now and
 * the render candidate it runs after ({@link renderCandidates}). Its digest covers both, so a binding
 * that moves after the Final Review makes the approved impact stale.
 *
 * @module src/projects/cyberia/saga/saga-impact.js
 * @namespace CyberiaSagaImpact
 */
import { DataBaseProviderService } from '../../../db/database-provider.js';
import { liveServers } from '../../../api/cyberia-server-registry/cyberia-server-registry.service.js';
import { LISTED_STATUS } from '../../../client/components/cyberia/SharedDefaultsCyberia.js';
import { getInstanceModels, worldItemIds } from '../instance/world-data.js';
import { portalEntities } from '../instance/world-topology.js';
import { populationModels } from '../procedural/population/map-context.js';
import { entityTypeDefaultKey } from '../content/content-artifact.js';
import { importSaga, reviewDigest } from './saga-import.js';
import { renderCandidates } from './saga-render-readiness.js';
import { withFoundationBaseline } from './saga-report.js';
import { checkTopology, topologyGraph, topologySource } from './saga-topology.js';
import { candidateSemantic, topologyApproved } from './saga-workflow.js';

/**
 * What reads a universe, and why no game server reloads for it.
 * @constant {ReadonlyArray<string>}
 * @memberof CyberiaSagaImpact
 */
export const UNIVERSE_CONSUMERS = Object.freeze([
  'Engine launch tickets: an account launches only a world of a universe',
  'Engine travel between worlds: the links of the universe',
  'Client universe map: it reads the universe view again every 20 s',
]);

const httpError = (status, message) => Object.assign(new Error(message), { status, expected: true });
const count = (entries, change) => entries.filter((entry) => entry.change === change).length;

/** The renders a publication binds: the approved renders of the item generations and the fallback renders. */
const rendersOf = (procedural) =>
  (procedural.steps.find(({ kind }) => kind === 'renders')?.output?.items ?? []).filter(
    ({ jobId, state }) => state === 'fallback' || jobId,
  );

/**
 * The catalog binding plan of a release: each item whose current render candidate the publication
 * binds, with the definition it runs now (`previous`, '' when unbound), the candidate it runs after
 * (`target`) and where that comes from: an item generation `render`, a primitive `fallback`, or the
 * artwork of a `map` population. An item that runs its candidate already is not in it.
 * @param {Object} options - The API context.
 * @param {Object} procedural - The procedural run.
 * @param {number} revision - The approved revision.
 * @returns {Promise<Array<{itemId:string, source:string, previous:string, target:string}>>}
 */
async function bindingPlan(options, procedural, revision) {
  const models = populationModels(options);
  const candidates = [...(await renderCandidates(models, procedural, revision))].filter(([, { stale }]) => !stale);
  const bound = await models.CyberiaItemCatalog.resolve(candidates.map(([itemId]) => itemId));
  return candidates
    .map(([itemId, { state, cid, from }]) => ({
      itemId,
      source: from.mapCode ? 'map' : state === 'fallback' ? 'fallback' : 'render',
      previous: bound.get(itemId) ?? '',
      target: cid,
    }))
    .filter(({ previous, target }) => previous !== target)
    .sort((a, b) => a.itemId.localeCompare(b.itemId));
}

/**
 * What the saga import of a publication writes that a later operation reads: the world it joins
 * (created, its revision moved by a conf link, and the economy its conf names before and after) and
 * each stored entity-type default it rewrites. With the worlds whose topology the publication changes,
 * it is what the map populations of the publication must follow ({@link publicationCollisions}).
 */
async function importEffects(served, plan, report, topology) {
  const { targetInstance, instanceConf } = report;
  const rewritten = plan.documents.entityTypeDefaults.filter(({ status }) => status === 'differs');
  const rows = await Promise.all(
    rewritten.map(({ doc }) =>
      served.CyberiaEntityTypeDefault.findOne(entityTypeDefaultKey(doc), { entityType: 1, liveItemIds: 1 }).lean(),
    ),
  );
  return {
    world: {
      code: targetInstance.code,
      created: targetInstance.created,
      moves: targetInstance.confLinked,
      economy: {
        from: instanceConf.economyCode.stored,
        to: instanceConf.economyCode.next ?? instanceConf.economyCode.stored,
      },
    },
    rows: rows
      .filter(Boolean)
      .map(({ _id, entityType, liveItemIds }) => ({ id: String(_id), entityType, liveItemIds })),
    topology,
  };
}

/** The portal cells of a map, as a sorted list. */
const portalCells = (map) =>
  map
    ? [...portalEntities(map).values()]
        .map(({ cellX, cellY }) => `${cellX},${cellY}`)
        .sort()
        .join(' ')
    : '';

/**
 * The impact of the publication of a workflow: the saga content, each map, world and universe it
 * writes or reaches, and the live game servers of each world whose runtime changes.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {Object} params.workflow - The workflow with its approval, procedural run and topology candidate.
 * @param {Object} params.options - The API context.
 * @param {Function} [params.check] - The content check.
 * @returns {Promise<Object>} `review` (the content review digest), `topology`, `saga`, `maps`,
 *   `bindings` ({@link bindingPlan} with the `maps` each item is placed on), `instances`, `universes`, `servers`, `runtime` (the worlds
 *   whose game servers reload) and `effects` ({@link importEffects}).
 * @throws {Error} 409 when the topology candidate is not approved, or {@link topologySource} refuses the revision.
 * @memberof CyberiaSagaImpact
 */
export async function publicationImpact({ models, workflow, options, check }) {
  if (!topologyApproved(workflow))
    throw httpError(409, 'Approve the world topology first: the impact covers the approved topology');
  const source = await topologySource({ models, workflow, options, check });
  const served = DataBaseProviderService.servedModels(options);
  const { semantic } = await candidateSemantic(models, workflow._id, workflow.approval.revision, check);
  const { compiled } = await withFoundationBaseline(semantic, options);
  const world = compiled.instance.code;
  const { plan, report } = await importSaga({
    saga: compiled,
    models: served,
    context: options,
    instanceCode: world,
    createInstance: true,
    rebind: true,
    attachMaps: false,
    dryRun: true,
  });
  const { topology } = workflow;
  const checks = await checkTopology({ source, topology, options });
  const graph = topologyGraph(source, topology);
  const procedural = workflow.proceduralRun;
  const renders = rendersOf(procedural);
  const changedItems = new Set([
    ...plan.objectLayers.filter(({ status }) => status !== 'in-sync').map(({ itemId }) => itemId),
    ...renders.map(({ itemId }) => itemId),
  ]);
  const ownerOf = (mapCode) =>
    [...graph.instances.values()].find(({ cyberiaMapCodes }) => cyberiaMapCodes.includes(mapCode))?.code ?? '';

  const visual = procedural.steps.filter(({ kind }) => kind === 'visual');
  const drafts = new Map(
    (
      await served.CyberiaProceduralPopulation.find(
        { _id: { $in: visual.map(({ output }) => output?.populationId).filter(Boolean) } },
        { mapCode: 1, 'draft.entities.objectLayerItemIds': 1 },
      ).lean()
    ).map(({ mapCode, draft }) => [mapCode, draft?.entities ?? []]),
  );
  const liveItems = new Map(
    (
      await served.CyberiaMap.find(
        { code: { $in: visual.map(({ subject }) => subject) } },
        { code: 1, 'entities.objectLayerItemIds': 1 },
      ).lean()
    ).map(({ code, entities }) => [code, entities ?? []]),
  );
  const maps = visual.map(({ subject, output }) => {
    const publishes = output?.state === 'draft';
    const entities = (publishes ? drafts.get(subject) : liveItems.get(subject)) ?? [];
    const items = [...new Set(entities.flatMap(({ objectLayerItemIds = [] }) => objectLayerItemIds))];
    return {
      code: subject,
      state: output?.state ?? '',
      revision: source.live.get(subject)?.revision ?? null,
      created: !source.live.has(subject),
      populationId: output?.populationId ?? '',
      publishes,
      bindings: items.filter((itemId) => changedItems.has(itemId)).sort(),
      portals: publishes && portalCells(source.live.get(subject)) !== portalCells(source.maps.get(subject)),
      preview: publishes ? 'redrawn from the published placements' : 'kept',
      instance: ownerOf(subject),
    };
  });

  const providerMaps = new Set(
    (procedural.steps.find(({ kind }) => kind === 'providers')?.output?.links ?? [])
      .map(({ chosen }) => chosen?.mapCode)
      .filter(Boolean),
  );
  const draftedEconomies = new Set(
    (semantic.drafts ?? []).filter(({ domain }) => domain === 'economy').map(({ code }) => code),
  );
  const content = new Map();
  const because = (code, reason) => content.set(code, [...(content.get(code) ?? []), reason]);
  because(world, 'the world of the saga: its documents, quests, actions and conf');
  for (const { code, publishes, instance } of maps)
    if (publishes && instance) because(instance, `map ${code} publishes its placements`);
  for (const mapCode of providerMaps) {
    const instance = ownerOf(mapCode);
    if (instance) because(instance, `a quest or action provider stands on map ${mapCode}`);
  }
  for (const [code, economyCode] of source.confs)
    if (draftedEconomies.has(economyCode)) because(code, `it runs economy ${economyCode}, which the saga drafts`);
  const instanceModels = getInstanceModels(options);
  for (const code of changedItems.size > 0 ? source.instances.keys() : []) {
    const named = (await worldItemIds(instanceModels, code).catch(() => [])).filter((itemId) =>
      changedItems.has(itemId),
    );
    if (named.length > 0)
      because(code, `it names ${named.slice(0, 5).join(', ')}${named.length > 5 ? '…' : ''}, whose binding changes`);
  }

  const documents = new Map(checks.documents.map((document) => [`${document.kind}:${document.code}`, document]));
  const codes = [...new Set([...content.keys(), ...topology.instances.map(({ code }) => code)])].sort((a, b) =>
    a === world ? -1 : b === world ? 1 : a.localeCompare(b),
  );
  const sagaOwners = await served.CyberiaSaga.find(
    { code: { $ne: compiled.saga.code } },
    { code: 1, mapCodes: 1, placeCodes: 1 },
  ).lean();
  const instances = codes.map((code) => {
    const document = documents.get(`instance:${code}`);
    const diff = document?.diff ?? null;
    const runtimeTopology = Boolean(
      diff &&
      (diff.maps.added.length + diff.maps.removed.length > 0 ||
        diff.portals.some(({ change }) => change !== 'unchanged') ||
        diff.spawn.change !== 'unchanged'),
    );
    const members = graph.instances.get(code)?.cyberiaMapCodes ?? [];
    return {
      code,
      name: graph.instances.get(code)?.name || code,
      revision: graph.persisted.instances.get(code)?.revision ?? null,
      created: !graph.persisted.instances.has(code),
      candidate: document ? { baseRevision: document.baseRevision, draftRevision: document.draftRevision } : null,
      content: content.get(code) ?? [],
      topology: diff
        ? {
            changed: diff.changed,
            maps: diff.maps,
            portals: {
              added: count(diff.portals, 'added'),
              removed: count(diff.portals, 'removed'),
              redirected: count(diff.portals, 'redirected'),
            },
            layout: { moved: count(diff.layout, 'moved'), placed: count(diff.layout, 'placed') },
            spawn: diff.spawn.change,
          }
        : null,
      sagas: sagaOwners
        .filter(({ mapCodes = [], placeCodes = [] }) =>
          [...mapCodes, ...placeCodes].some((mapCode) => members.includes(mapCode)),
        )
        .map(({ code: saga }) => saga)
        .sort(),
      runtime: (content.get(code) ?? []).length > 0 || runtimeTopology,
    };
  });

  const universes = checks.documents
    .filter(({ kind }) => kind === 'universe')
    .map(({ code, baseRevision, draftRevision, diff, state }) => ({
      code,
      state,
      revision: graph.persisted.universes.get(code)?.revision ?? null,
      candidate: { baseRevision, draftRevision },
      changed: diff.changed,
      members: diff.members,
      links: {
        added: count(diff.links, 'added'),
        removed: count(diff.links, 'removed'),
        redirected: count(diff.links, 'redirected'),
      },
      layout: { moved: count(diff.layout, 'moved'), placed: count(diff.layout, 'placed') },
      instances: (graph.universes.get(code)?.instances ?? [])
        .map(({ instanceCode }) => instanceCode)
        .filter((instanceCode) => codes.includes(instanceCode)),
      consumers: UNIVERSE_CONSUMERS,
      runtime: false,
    }));

  const bindings = (await bindingPlan(options, procedural, workflow.approval.revision)).map((binding) => ({
    ...binding,
    maps: maps.filter((map) => map.bindings.includes(binding.itemId)).map(({ code }) => code),
  }));
  const runtime = instances.filter(({ runtime: reloads }) => reloads).map(({ code }) => code);
  const servers = runtime.length > 0 ? await liveServers(options, { instanceCodes: runtime }) : [];
  const effects = await importEffects(
    served,
    plan,
    report,
    instances.filter(({ topology: diff }) => diff?.changed).map(({ code }) => code),
  );
  return {
    revision: workflow.approval.revision,
    digest: workflow.approval.digest,
    review: reviewDigest(plan, report.instanceConf.economyCode.stored),
    topology: { revision: topology.revision, digest: topology.digest, status: checks.status, label: checks.label },
    saga: {
      code: compiled.saga.code,
      world,
      listed: source.instances.get(world)?.status === LISTED_STATUS,
      families: report.families,
      record: report.saga,
      renders: renders.filter(({ state }) => state !== 'fallback').length,
      fallbacks: renders.filter(({ state }) => state === 'fallback').length,
      populations: maps.filter(({ publishes }) => publishes).length,
      providers: (procedural.steps.find(({ kind }) => kind === 'providers')?.output?.links ?? []).length,
      items: [...changedItems].sort(),
    },
    maps,
    bindings,
    instances,
    universes,
    runtime,
    effects,
    servers: servers
      .sort((a, b) => a.instanceCode.localeCompare(b.instanceCode) || a.serverId.localeCompare(b.serverId))
      .map(({ serverId, instanceCode, url, state, build, releaseId, worldVersion, seq, lastSeen }) => ({
        serverId,
        instanceCode,
        url,
        state,
        build,
        releaseId,
        worldVersion,
        seq,
        lastSeen,
      })),
  };
}
