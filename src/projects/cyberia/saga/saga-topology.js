/**
 * The world topology candidate of a saga workflow: the instances and universes the approved revision
 * needs, as the publication would leave them. The candidate holds the topology fields of each
 * document only ({@link INSTANCE_TOPOLOGY_FIELDS}, {@link UNIVERSE_TOPOLOGY_FIELDS}) and the live
 * revision each one starts from; the live documents change only at the publication.
 *
 * The source of a candidate is the approved revision, the ready procedural run of that revision, the
 * maps as that run leaves them (each map population draft, else the live map) and the live instances
 * and universes. Its fingerprint names each of them: a candidate whose source changed is stale.
 *
 * The proposal reconciles three inputs: the live documents, the current candidate (every automatic
 * and manual change of the workflow) and what the saga needs. It starts from the candidate entry of
 * each document, else from the live document, and adds the least it needs. A live document that moved
 * after the candidate took it makes the workflow stale (`saga-dependencies.js`): the proposal never
 * merges it. It is deterministic: the same inputs give the same candidate, and a candidate that holds
 * what the saga needs stays as it is. Each change it makes is an automatic decision of the candidate,
 * never a question to a moderator:
 *
 * - The world of the saga takes each map of the saga no other world holds. A new world spawns on the
 *   first map of the saga.
 * - A portal the candidate added that the maps no longer resolve goes; every live portal stays.
 * - A world with no portal takes the whole Portal Connector ring. Any other world keeps its portals
 *   and reaches each required map it misses through one exit of a reached map: a free portal entity,
 *   else the entity of a portal no route needs, else the entity of a route the new maps continue
 *   ({@link reachRepair}). The Portal Connector rings the new maps from that exit, seeded by the
 *   approved digest and the world. A repair never cuts a route between two maps.
 * - Each new node takes the first free layout cell; every other cell stays.
 * - The world belongs to one universe, its target ({@link targetUniverse}): the live universe that
 *   holds it, else the one the candidate names, else the one universe the owners of its places share,
 *   linked to each of them, else the universe of its own code with no link. The candidate keeps that
 *   target, and the world leaves every other universe of the candidate. Shared content alone never
 *   links two worlds.
 *
 * The checks read the runtime contract ({@link instanceTopologyFindings}, {@link universeTopologyFindings})
 * and the map registry, each map of the saga must be in a world, and each world in one universe at most:
 * the world of the saga in the live universe that holds it. A defect the live documents hold already is
 * a warning, never the saga's. A moderator approves the whole candidate once.
 *
 * @module src/projects/cyberia/saga/saga-topology.js
 * @namespace CyberiaSagaTopology
 */
import { createHash } from 'node:crypto';
import canonicalize from 'canonicalize';
import { DataBaseProviderService } from '../../../db/database-provider.js';
import {
  connectPortals,
  portalTopology,
  reachableMaps,
} from '../../../api/cyberia-instance/cyberia-portal-connector.js';
import { universeWalletDefect } from '../economy/economy-policy.js';
import { registryDefects } from '../instance/map-registry.js';
import {
  INSTANCE_TOPOLOGY_FIELDS,
  UNIVERSE_TOPOLOGY_FIELDS,
  instanceTopologyDiff,
  instanceTopologyFindings,
  linkKey,
  placeNodes,
  portalEntities,
  portalKey,
  sameMapMode,
  universeTopologyDiff,
  universeTopologyFindings,
  worldEntry,
} from '../instance/world-topology.js';
import { optionalContentArtifact } from '../content/content-artifact.js';
import { indexOver } from './saga-report.js';
import { approvalCurrent, candidateSemantic, proceduralApproved } from './saga-workflow.js';

/**
 * The statuses of a candidate: `ready` once its checks hold, `blocked` on an error, `stale` once its
 * source changed.
 * @constant {ReadonlyArray<string>}
 * @memberof CyberiaSagaTopology
 */
export const TOPOLOGY_STATUS = Object.freeze(['ready', 'blocked', 'stale']);

/** The entity types the topology reads in a map: the portals it connects and the obstacles a spawn avoids. */
const TOPOLOGY_ENTITIES = Object.freeze(['portal', 'obstacle']);

const httpError = (status, message) => Object.assign(new Error(message), { status, expected: true });
const plain = (value) => JSON.parse(JSON.stringify(value ?? null));
const same = (a, b) => canonicalize(plain(a)) === canonicalize(plain(b));
const pick = (value, fields) => Object.fromEntries(fields.map((field) => [field, plain(value?.[field] ?? null)]));
const sha = (value) => `sha256:${createHash('sha256').update(canonicalize(value)).digest('hex')}`;
const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;

/** The findings a stored check keeps of one list. */
const CHECK_LIMIT = 100;

/**
 * The models a topology reads and writes: the content models the runtime serves and the universes of the host.
 * @param {Object} options - The API context.
 * @returns {Object}
 * @memberof CyberiaSagaTopology
 */
export const topologyModels = (options) =>
  Object.fromEntries(
    [
      'CyberiaMap',
      'CyberiaInstance',
      'CyberiaInstanceConf',
      'CyberiaUniverse',
      'CyberiaEconomy',
      'CyberiaProceduralPopulation',
    ].map((name) => [name, DataBaseProviderService.servedModels(options)[name] ?? null]),
  );

/** A portal edge in its stored form: every field, with the default mode. */
const portalOf = ({
  sourceMapCode,
  sourceCellX,
  sourceCellY,
  targetMapCode,
  targetCellX,
  targetCellY,
  portalMode,
}) => ({
  sourceMapCode,
  sourceCellX: sourceCellX ?? 0,
  sourceCellY: sourceCellY ?? 0,
  targetMapCode,
  targetCellX: targetCellX ?? 0,
  targetCellY: targetCellY ?? 0,
  portalMode: portalMode || 'inter-portal',
});

/** A player spawn in its stored form: a fixed cell names its map, and `random` is always set. */
const spawnOf = ({ sourceMapCode, sourceCellX, sourceCellY, random } = {}) => ({
  ...(sourceMapCode && { sourceMapCode, sourceCellX: sourceCellX ?? 0, sourceCellY: sourceCellY ?? 0 }),
  random: Boolean(random),
});

/** The topology fields of an instance, in their stored form: two forms of one topology compare equal. */
export const instanceTopology = (instance) => ({
  cyberiaMapCodes: [...(instance?.cyberiaMapCodes ?? [])],
  portals: (instance?.portals ?? []).map(portalOf),
  mapLayout: (instance?.mapLayout ?? [])
    .filter(({ mapCode }) => instance?.cyberiaMapCodes?.includes(mapCode))
    .map(({ mapCode, x, y }) => ({ mapCode, x, y })),
  playerSpawn: spawnOf(instance?.playerSpawn ?? {}),
});

/** The topology fields of a universe, in their stored form. */
export const universeTopology = (universe) => ({
  instances: plain(universe?.instances ?? []).map(({ instanceCode, x, y }) => ({ instanceCode, x, y })),
  links: plain(universe?.links ?? []).map(({ sourceInstanceCode, targetInstanceCode, bidirectional }) => ({
    sourceInstanceCode,
    targetInstanceCode,
    bidirectional: bidirectional !== false,
  })),
});

/** The topology fields and the stored form of each kind of candidate entry. */
const ENTRY_KINDS = Object.freeze({
  instances: { fields: INSTANCE_TOPOLOGY_FIELDS, of: instanceTopology },
  universes: { fields: UNIVERSE_TOPOLOGY_FIELDS, of: universeTopology },
});

/** A map as the topology reads it: its grid and world origin, and its portal and obstacle entities. */
const mapOf = (map, entities, extra = {}) => ({
  code: map.code,
  name: map.name ?? '',
  revision: map.revision ?? 1,
  gridX: map.gridX,
  gridY: map.gridY,
  worldX: map.worldX ?? null,
  worldY: map.worldY ?? null,
  entities: (entities ?? []).filter(({ entityType }) => TOPOLOGY_ENTITIES.includes(entityType)),
  ...extra,
});

/** Every stored map with its portal and obstacle entities. */
const storedMaps = (CyberiaMap) =>
  CyberiaMap.aggregate([
    {
      $project: {
        code: 1,
        name: 1,
        revision: 1,
        gridX: 1,
        gridY: 1,
        worldX: 1,
        worldY: 1,
        entities: {
          $map: {
            input: { $filter: { input: '$entities', cond: { $in: ['$$this.entityType', TOPOLOGY_ENTITIES] } } },
            in: {
              entityType: '$$this.entityType',
              initCellX: '$$this.initCellX',
              initCellY: '$$this.initCellY',
              dimX: '$$this.dimX',
              dimY: '$$this.dimY',
              portalSubtype: '$$this.portalSubtype',
              objectLayerItemIds: '$$this.objectLayerItemIds',
            },
          },
        },
      },
    },
  ]);

/** The mode a portal entity declares: its own subtype, else the portal definition of its item in the content. */
const portalModeOf = (index) => (entity) => {
  if (entity.portalSubtype) return entity.portalSubtype;
  const definition = index.definitions?.[index.labels?.[entity.objectLayerItemIds?.[0]]];
  return definition?.mode ?? '';
};

/**
 * How near two maps are in the content: 2 in one region, 1 when one region connects to the other, else 0.
 * Visual layout is never a reason.
 */
const nearnessOf = (index) => (a, b) => {
  const regionOf = (code) => index.definitions?.[index.definitions?.[`map.${code}`]?.biome]?.region ?? '';
  const [left, right] = [regionOf(a), regionOf(b)];
  if (!left || !right) return 0;
  if (left === right) return 2;
  const connects = (from, to) => (index.definitions?.[from]?.connectsTo ?? []).includes(to);
  return connects(left, right) || connects(right, left) ? 1 : 0;
};

/**
 * The source of a topology: what the proposal and the checks read. It is read again for each check,
 * so a check always meets the live state.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {Object} params.workflow - A workflow with its approval and its procedural run.
 * @param {Object} params.options - The API context.
 * @param {Function} [params.check] - The content check.
 * @returns {Promise<Object>}
 * @throws {Error} 409 when the approval or the procedural approval does not hold, or the revision does not compile.
 * @memberof CyberiaSagaTopology
 */
export async function topologySource({ models, workflow, options, check }) {
  if (!approvalCurrent(workflow)) throw httpError(409, 'Validate the newest revision first');
  const procedural = workflow.proceduralRun;
  const { revision, digest } = workflow.approval;
  if (!proceduralApproved(workflow))
    throw httpError(
      409,
      `The procedural candidate of revision ${revision} is not approved: approve it in the procedural review`,
    );
  const { semantic } = await candidateSemantic(models, workflow._id, revision, check);
  const { compiled } = semantic;
  if (!compiled) {
    const [first] = semantic.findings;
    throw httpError(
      409,
      `Revision ${revision} does not compile${first ? ` (${first.id}: ${first.message})` : ''}: reset the workflow, then fix it in the metadata review`,
    );
  }
  const index = indexOver(optionalContentArtifact(), semantic.context);
  const content = topologyModels(options);
  const [stored, instances, universes, confs] = await Promise.all([
    storedMaps(content.CyberiaMap),
    content.CyberiaInstance.find(
      {},
      { code: 1, name: 1, description: 1, tags: 1, status: 1, revision: 1, ...fieldsOf(INSTANCE_TOPOLOGY_FIELDS) },
    )
      .sort({ code: 1 })
      .lean(),
    content.CyberiaUniverse
      ? content.CyberiaUniverse.find({}, { code: 1, name: 1, revision: 1, ...fieldsOf(UNIVERSE_TOPOLOGY_FIELDS) })
          .sort({ code: 1 })
          .lean()
      : [],
    content.CyberiaInstanceConf.find({}, { instanceCode: 1, economyCode: 1 }).lean(),
  ]);
  const live = new Map(stored.map((map) => [map.code, mapOf(map, map.entities, { state: 'persisted' })]));
  const maps = new Map(live);
  const drafted = procedural.steps.filter(({ kind, output }) => kind === 'visual' && output?.state === 'draft');
  const populations = new Map(
    (
      await content.CyberiaProceduralPopulation.find(
        { _id: { $in: drafted.map(({ output }) => output.populationId) } },
        { mapCode: 1, draft: 1, 'context.map': 1 },
      ).lean()
    ).map((population) => [population.mapCode, population]),
  );
  for (const { subject, output } of drafted) {
    const population = populations.get(subject);
    if (!population?.draft) continue;
    const stored = live.get(subject) ?? { code: subject, revision: population.context?.map?.revision ?? 1 };
    maps.set(
      subject,
      mapOf({ ...stored, ...population.draft.grid }, population.draft.entities, {
        state: 'draft',
        populationId: output.populationId,
        draftRevision: population.draft.revision,
      }),
    );
  }
  const owners = new Map(
    instances.flatMap(({ code, cyberiaMapCodes = [] }) => cyberiaMapCodes.map((map) => [map, code])),
  );
  const world = compiled.instance.code;
  const related = [...new Set((compiled.saga.placeCodes ?? []).map((code) => owners.get(code)))]
    .filter((code) => code && code !== world)
    .sort();
  return {
    revision,
    digest,
    procedural: procedural.id,
    saga: {
      code: compiled.saga.code,
      world,
      mapCodes: compiled.saga.mapCodes ?? [],
      placeCodes: compiled.saga.placeCodes ?? [],
      related,
      shell: pick(compiled.instance, ['name', 'description', 'tags', 'economyCode']),
    },
    currencies: Object.fromEntries(
      (semantic.drafts ?? [])
        .filter(({ domain }) => domain === 'economy')
        .map(({ code, data }) => [code, data.currency ?? {}]),
    ),
    maps,
    live,
    owners,
    instances: new Map(instances.map((instance) => [instance.code, instance])),
    universes: new Map(universes.map((universe) => [universe.code, universe])),
    confs: new Map(confs.map(({ instanceCode, economyCode }) => [instanceCode, economyCode])),
    hostsUniverses: Boolean(content.CyberiaUniverse),
    seed: digest,
    modeOf: portalModeOf(index),
    nearness: nearnessOf(index),
  };
}

const fieldsOf = (fields) => Object.fromEntries(fields.map((field) => [field, 1]));

/**
 * The fingerprint of what a candidate reads: the approved revision, the procedural run, each map of
 * its worlds with its state and revision, and each live world and universe it names or the saga
 * reaches. The same fingerprint and the same proposal rules give the same candidate.
 * @param {Object} source - {@link topologySource}.
 * @param {{instances:Object[], universes:Object[]}} topology - The candidate documents.
 * @returns {string}
 * @memberof CyberiaSagaTopology
 */
export function sourceFingerprint(source, topology) {
  const instances = [...new Set([...instanceScope(source), ...topology.instances.map(({ code }) => code)])].sort();
  const maps = [
    ...new Set([
      ...source.saga.mapCodes,
      ...topology.instances.flatMap(({ document }) => document.cyberiaMapCodes),
      ...instances.flatMap((code) => source.instances.get(code)?.cyberiaMapCodes ?? []),
    ]),
  ].sort();
  const universes = [
    ...new Set([
      ...topology.universes.map(({ code }) => code),
      ...[...source.universes.values()]
        .filter((universe) => universe.instances.some(({ instanceCode }) => instances.includes(instanceCode)))
        .map(({ code }) => code),
    ]),
  ].sort();
  return sha({
    revision: source.revision,
    digest: source.digest,
    procedural: source.procedural,
    maps: maps.map((code) => {
      const map = source.maps.get(code);
      return [code, map?.state ?? 'missing', map?.revision ?? null, map?.draftRevision ?? null];
    }),
    instances: instances.map((code) => [code, source.instances.get(code)?.revision ?? null]),
    universes: universes.map((code) => [code, source.universes.get(code)?.revision ?? null]),
  });
}

/**
 * The instances of the topology scope of a saga: its world, then each world that owns a map of the
 * saga. The maps of the saga change in those worlds only.
 * @param {Object} source - {@link topologySource}.
 * @returns {string[]}
 * @memberof CyberiaSagaTopology
 */
export const instanceScope = ({ saga, owners }) => [
  saga.world,
  ...[...new Set(saga.mapCodes.map((code) => owners.get(code)))].filter((code) => code && code !== saga.world).sort(),
];

/** The maps of the saga a world owns, or would own: the maps players must reach in it. */
const requiredIn = ({ saga, owners }, code) => saga.mapCodes.filter((map) => (owners.get(map) ?? saga.world) === code);

/** The free cell nearest the centre of a map: no obstacle covers it and no portal entity stands on it. */
function spawnCell(map) {
  const taken = new Set();
  for (const { entityType, initCellX, initCellY, dimX = 1, dimY = 1 } of map.entities)
    for (let y = initCellY; y < initCellY + (entityType === 'portal' ? 1 : dimY); y++)
      for (let x = initCellX; x < initCellX + (entityType === 'portal' ? 1 : dimX); x++) taken.add(`${x},${y}`);
  const [cx, cy] = [Math.floor((map.gridX || 16) / 2), Math.floor((map.gridY || 16) / 2)];
  let best = null;
  for (let y = 0; y < (map.gridY || 16); y++)
    for (let x = 0; x < (map.gridX || 16); x++) {
      if (taken.has(`${x},${y}`)) continue;
      const distance = Math.abs(x - cx) + Math.abs(y - cy);
      if (!best || distance < best.distance) best = { x, y, distance };
    }
  return best && { cellX: best.x, cellY: best.y };
}

/** A portal entity as the Portal Connector reads it, with the mode it declares. */
const connectorEntity = ({ cellX, cellY, mode }) => ({
  entityType: 'portal',
  initCellX: cellX,
  initCellY: cellY,
  portalSubtype: mode,
});

/** The portal entities of a map in cell order, each with the mode it declares. */
const entitiesOf = (map, modeOf) =>
  [...portalEntities(map, modeOf).values()].sort((a, b) => a.cellY - b.cellY || a.cellX - b.cellX);

/** A map with its free portal entities only, each with the mode it declares: what the connector may use. */
const freeMap = (map, taken, modeOf) => ({
  code: map.code,
  entities: entitiesOf(map, modeOf)
    .filter(
      ({ cellX, cellY }) => !taken.has(portalKey({ sourceMapCode: map.code, sourceCellX: cellX, sourceCellY: cellY })),
    )
    .map(connectorEntity),
});

/** The portals of a world the runtime resolves: each one {@link portalTopology} neither drops nor finds off a portal entity. */
const resolvable = (members, maps, portals) => {
  const { invalid, unresolved } = portalTopology(members, maps, portals);
  const dropped = new Set([...invalid, ...unresolved].map(({ at }) => at));
  return portals.filter((portal, at) => !dropped.has(at));
};

/** The members a player reaches from each member through the portals the runtime resolves. */
const routesOf = (members, maps, portals) => {
  const edges = resolvable(members, maps, portals);
  return new Map(members.map((code) => [code, reachableMaps([code], edges)]));
};

/** The keys of the runtime errors of a world, its unreachable maps aside: what a repair never adds. */
const contractErrors = (code, document, maps) =>
  new Set(
    instanceTopologyFindings({ instance: { code, ...document }, maps })
      .findings.filter(({ level, key }) => level === 'error' && !key.endsWith(':unreachable'))
      .map(({ key }) => key),
  );

/** The order a repair tries its exits in: a free entity, then a portal no route needs, then a route. */
const EXIT_KINDS = Object.freeze(['free', 'spare', 'route']);

/**
 * The exits of the reached maps of a world, in the order a repair tries them: each portal entity that
 * leaves its map, by {@link EXIT_KINDS}, then the nearest map in the content, a portal within one map
 * before a route between two maps, the first map in map order and the first cell. The entity of a
 * portal is a `spare` exit and, between two maps, a `route` exit too: the repair keeps the first one
 * that cuts no route.
 */
function exitsOf({ document, maps, reached, target, modeOf, nearness }) {
  const order = new Map(document.cyberiaMapCodes.map((code, index) => [code, index]));
  return document.cyberiaMapCodes
    .filter((code) => reached.has(code) && maps.has(code))
    .flatMap((mapCode) =>
      entitiesOf(maps.get(mapCode), modeOf)
        .filter(({ mode }) => !sameMapMode(mode))
        .flatMap((entity) => {
          const key = portalKey({ sourceMapCode: mapCode, sourceCellX: entity.cellX, sourceCellY: entity.cellY });
          const edge = document.portals.find((portal) => portalKey(portal) === key) ?? null;
          const loop = edge?.targetMapCode === mapCode;
          const kinds = !edge ? ['free'] : loop ? ['spare'] : ['spare', 'route'];
          return kinds.map((kind) => ({ mapCode, entity, edge, kind, loop }));
        }),
    )
    .sort(
      (a, b) =>
        EXIT_KINDS.indexOf(a.kind) - EXIT_KINDS.indexOf(b.kind) ||
        nearness(b.mapCode, target) - nearness(a.mapCode, target) ||
        Number(b.loop) - Number(a.loop) ||
        order.get(a.mapCode) - order.get(b.mapCode) ||
        a.entity.cellY - b.entity.cellY ||
        a.entity.cellX - b.entity.cellX,
    );
}

/**
 * The portal that closes a ring taken from a route, sent on to the target of that route: on the cell
 * the route landed on, else on a random cell when the entity of the portal allows it. Null when it
 * cannot.
 */
function continued(closing, route, maps, modeOf) {
  const declared = portalEntities(maps.get(closing.sourceMapCode), modeOf).get(
    `${closing.sourceCellX},${closing.sourceCellY}`,
  )?.mode;
  const landing = route.portalMode === 'inter-portal' ? { x: route.targetCellX, y: route.targetCellY } : null;
  const random = closing.portalMode === 'inter-random' || !landing;
  if (random && declared === 'inter-portal') return null;
  return {
    ...closing,
    targetMapCode: route.targetMapCode,
    targetCellX: random ? -1 : landing.x,
    targetCellY: random ? -1 : landing.y,
    portalMode: random ? 'inter-random' : 'inter-portal',
  };
}

/** One repair through one exit: the Portal Connector rings the exit with the maps players miss. */
function repairThrough({ code, document, maps, unreached, exit, modeOf, seed }) {
  const kept = document.portals.filter((portal) => portal !== exit.edge);
  const taken = new Set(kept.map(portalKey));
  const ring = [exit.mapCode, ...unreached];
  const result = connectPortals(
    ring,
    ring.map((mapCode) =>
      mapCode === exit.mapCode
        ? { code: mapCode, entities: [connectorEntity(exit.entity)] }
        : freeMap(maps.get(mapCode), taken, modeOf),
    ),
    { seed: `${seed}:${code}` },
  );
  if (exit.kind !== 'route') return { portals: [...kept, ...result.portals], ring, result };
  const closing = result.portals.findIndex(
    ({ sourceMapCode, targetMapCode }) => sourceMapCode === ring.at(-1) && targetMapCode === exit.mapCode,
  );
  const next = closing < 0 ? null : continued(result.portals[closing], exit.edge, maps, modeOf);
  if (!next) return null;
  return { portals: [...kept, ...result.portals.with(closing, next)], ring, result };
}

/** What a repair did, in words. */
function repairDecision(code, target, exit, { ring, result }) {
  const at = `${exit.mapCode} (${exit.entity.cellX}, ${exit.entity.cellY})`;
  const how = {
    free: `the free portal entity at ${at}`,
    spare: exit.loop
      ? `the portal at ${at}, which led within its own map`
      : `the portal at ${at}, which led to ${exit.edge?.targetMapCode} on a route players keep without it`,
    route: `the portal at ${at} on its route to ${exit.edge?.targetMapCode}: the route goes on from ${ring.at(-1)}`,
  }[exit.kind];
  const missed = result.unsatisfied.map(({ mapCode, reason }) => `${mapCode}: ${reason}`);
  return {
    key: `${code}:reach:${target}`,
    subject: `instance:${code}`,
    message:
      `World ${code} reaches ${target} through ${how}. The Portal Connector rings ${ring.join(' → ')} with ${plural(result.portals.length, 'portal')}` +
      (missed.length > 0 ? `; it cannot leave ${missed.join('; ')}` : ''),
  };
}

/**
 * Connects each required map of a world that no player reaches from its entry. A world with no portal
 * takes the whole Portal Connector ring. Any other world keeps its portals and takes, for the first
 * map it misses, the first exit ({@link exitsOf}) whose ring reaches that map, keeps every route
 * between two maps and adds no runtime error; then the next map it misses. Pure: the same world,
 * maps and seed give the same portals.
 * @param {Object} params
 * @param {string} params.code - The world.
 * @param {Object} params.document - Its topology fields.
 * @param {Map<string,Object>} params.maps - The maps by code.
 * @param {string[]} params.required - The maps of the saga players must reach in it.
 * @param {string[]} params.entries - The maps players enter on.
 * @param {(entity:Object)=>string} params.modeOf - The mode a portal entity declares.
 * @param {(a:string, b:string)=>number} params.nearness - How near two maps are in the content.
 * @param {string} params.seed
 * @returns {{portals:Object[], decisions:Object[], unresolved:Array<{mapCode:string, reason:string}>}}
 * @memberof CyberiaSagaTopology
 */
export function reachRepair({ code, document, maps, required, entries, modeOf, nearness, seed }) {
  const members = document.cyberiaMapCodes.filter((map) => maps.has(map));
  const list = [...maps.values()];
  const reachedBy = (portals) => reachableMaps(entries, resolvable(members, list, portals));
  const missing = (portals) => {
    const reached = reachedBy(portals);
    return required.filter((map) => members.includes(map) && !reached.has(map));
  };
  if (missing(document.portals).length === 0) return { portals: document.portals, decisions: [], unresolved: [] };
  if (document.portals.length === 0) {
    const result = connectPortals(
      members,
      members.map((map) => freeMap(maps.get(map), new Set(), modeOf)),
      { seed: `${seed}:${code}` },
    );
    const missed = result.unsatisfied.map(({ mapCode, reason }) => `${mapCode}: ${reason}`);
    return {
      portals: result.portals,
      decisions: [
        {
          key: `${code}:ring`,
          subject: `instance:${code}`,
          message:
            `The Portal Connector rings ${members.join(' → ')} with ${plural(result.portals.length, 'portal')}` +
            (missed.length > 0 ? `; it cannot leave ${missed.join('; ')}` : ''),
        },
      ],
      unresolved: missing(result.portals).map((mapCode) => ({
        mapCode,
        reason: 'the Portal Connector finds no portal entity to lead there: add one in the Map Engine',
      })),
    };
  }
  let portals = document.portals;
  const decisions = [];
  for (let unreached = missing(portals); unreached.length > 0; unreached = missing(portals)) {
    const [target] = unreached;
    const current = { ...document, portals };
    const routes = routesOf(members, list, portals);
    const errors = contractErrors(code, current, maps);
    const exits = exitsOf({ document: current, maps, reached: reachedBy(portals), target, modeOf, nearness });
    let repair = null;
    for (const exit of exits) {
      const tried = repairThrough({ code, document: current, maps, unreached, exit, modeOf, seed });
      if (!tried || !reachedBy(tried.portals).has(target)) continue;
      const after = routesOf(members, list, tried.portals);
      if (![...routes].every(([from, to]) => [...to].every((map) => after.get(from).has(map)))) continue;
      const added = contractErrors(code, { ...current, portals: tried.portals }, maps);
      if ([...added].some((key) => !errors.has(key))) continue;
      repair = { ...tried, decision: repairDecision(code, target, exit, tried) };
      break;
    }
    if (!repair) {
      const reason =
        exits.length === 0
          ? 'no map players reach has a portal entity that leaves it: add one in the Map Engine'
          : `every exit of a map players reach is a route ${target} cannot go on from: connect it in the Instance Studio`;
      return { portals, decisions, unresolved: unreached.map((mapCode) => ({ mapCode, reason })) };
    }
    portals = repair.portals;
    decisions.push(repair.decision);
  }
  return { portals, decisions, unresolved: [] };
}

/** Where the reconciliation of one document starts: its candidate entry, else the live document, else nothing. */
function startOf(kind, source, entry, code) {
  const { of } = ENTRY_KINDS[kind];
  if (entry) return { code, baseRevision: entry.baseRevision, base: plain(entry.base), document: of(entry.document) };
  const stored = source[kind].get(code) ?? null;
  const live = stored ? of(stored) : null;
  return { code, baseRevision: stored ? (stored.revision ?? 1) : null, base: live, document: live ?? of({}) };
}

/** A candidate entry of a start. */
const entryOf = ({ code, baseRevision, base, document }) => ({ code, baseRevision, base, document });

/** The portals of a world without each one the candidate added that the maps no longer resolve. */
function resolvedPortals(code, document, base, maps) {
  const live = new Set((base?.portals ?? []).map((portal) => canonicalize(plain(portal))));
  const broken = new Set(
    instanceTopologyFindings({ instance: { code, ...document }, maps })
      .findings.filter(({ level, key }) => level === 'error' && key.startsWith(`${code}:portal:`))
      .map(({ key }) => key.slice(`${code}:portal:`.length).split(':')[0]),
  );
  return document.portals.filter((portal) => live.has(canonicalize(plain(portal))) || !broken.has(portalKey(portal)));
}

/** The reconciliation of one world of the scope from its start: its entry, and the decisions it made. */
function reconcileInstance(source, start, held) {
  const { code } = start;
  const decisions = [];
  const kept = start.document.cyberiaMapCodes;
  const required = requiredIn(source, code).filter((map) => kept.includes(map) || !held.has(map));
  const members = [...kept, ...required.filter((map) => !kept.includes(map))];
  const added = members.filter((map) => !kept.includes(map));
  if (added.length > 0)
    decisions.push({
      key: `${code}:maps`,
      subject: `instance:${code}`,
      message: `World ${code} takes map${added.length === 1 ? '' : 's'} ${added.join(', ')} of the saga, each on the first free layout cell`,
    });
  const placed = { ...start.document, cyberiaMapCodes: members };
  const portals = resolvedPortals(code, placed, start.base, source.maps);
  const dropped = start.document.portals.filter((portal) => !portals.includes(portal));
  if (dropped.length > 0)
    decisions.push({
      key: `${code}:resolved`,
      subject: `instance:${code}`,
      message: `World ${code} drops ${plural(dropped.length, 'candidate portal')} the maps no longer resolve: ${dropped.map(portalKey).join(', ')}`,
    });
  const document = instanceTopology({
    cyberiaMapCodes: members,
    portals,
    mapLayout: placeNodes(members, kept, start.document.mapLayout, 'mapCode'),
    playerSpawn: start.document.playerSpawn,
  });
  const spawned = document.playerSpawn.random || document.playerSpawn.sourceMapCode;
  const first = required.find((map) => source.maps.has(map));
  const cell = !spawned && first ? spawnCell(source.maps.get(first)) : null;
  if (cell) {
    document.playerSpawn = { sourceMapCode: first, sourceCellX: cell.cellX, sourceCellY: cell.cellY, random: false };
    decisions.push({
      key: `${code}:spawn`,
      subject: `instance:${code}`,
      message: `New players of world ${code} spawn on map ${first} at (${cell.cellX}, ${cell.cellY}), the free cell nearest its centre`,
    });
  }
  const entry = worldEntry(document, source.maps);
  const entries = entry.mode === 'fixed' ? entry.maps : kept.length > 0 ? kept : [first];
  const repaired = reachRepair({
    code,
    document,
    maps: source.maps,
    required: required.filter((map) => members.includes(map)),
    entries: entries.filter(Boolean),
    modeOf: source.modeOf,
    nearness: source.nearness,
    seed: source.seed,
  });
  return {
    entry: entryOf({ ...start, document: { ...document, portals: repaired.portals } }),
    decisions: [...decisions, ...repaired.decisions],
  };
}

/** Whether a universe document holds a world. */
const holds = (document, world) => document.instances.some(({ instanceCode }) => instanceCode === world);

/**
 * The universe the world of a saga belongs to, and why ({@link UNIVERSE_ORIGINS}): the live universe
 * that holds it (`member`); else the universe the candidate names, a moderator's choice or an earlier
 * resolution; else the one universe the owners of its places share (`related`); else the universe of
 * its own code (`own`). Null when the owners of its places share no single universe.
 * @param {Object} source - {@link topologySource}.
 * @param {Object|null} candidate - The current candidate.
 * @returns {{code:string, origin:string}|null}
 * @memberof CyberiaSagaTopology
 */
export function targetUniverse(source, candidate) {
  const { world, related } = source.saga;
  const universes = [...source.universes.values()].map((universe) => ({
    ...universeTopology(universe),
    code: universe.code,
  }));
  const member = universes.find((universe) => holds(universe, world));
  if (member) return { code: member.code, origin: 'member' };
  if (candidate?.universe) return { code: candidate.universe.code, origin: candidate.universe.origin };
  const shared = [
    ...new Set(related.map((code) => universes.find((universe) => holds(universe, code))?.code).filter(Boolean)),
  ];
  if (shared.length > 1) return null;
  return shared.length === 1 ? { code: shared[0], origin: 'related' } : { code: world, origin: 'own' };
}

/** The decision that names the universe of the world, by why it belongs there. */
function targetDecision(world, target, start, linked) {
  const message =
    target.origin === 'member'
      ? `World ${world} stays in universe ${target.code}, the live universe that holds it`
      : target.origin === 'chosen'
        ? `World ${world} belongs to universe ${target.code}, the universe a moderator chose`
        : target.origin === 'related'
          ? `World ${world} joins universe ${target.code}${linked.length > 0 ? `, linked both ways to ${linked.join(', ')}` : ''}: the saga places content in its worlds`
          : start.baseRevision === null
            ? `World ${world} starts universe ${target.code} of its own: one member, no link; players launch it directly`
            : `World ${world} joins universe ${target.code}, the universe of its own code, with no link`;
  return { key: `${world}:universe`, subject: `universe:${target.code}`, message };
}

/**
 * The reconciliation of the universes: every universe the candidate holds, and the target of the world
 * of the saga ({@link targetUniverse}). The world joins its target once, linked to the related worlds
 * it holds when the saga places content there, and leaves every other universe of the candidate: an
 * entry that then holds what the live universe holds goes, and so does a new universe with no member.
 * A target the candidate holds already makes no decision.
 */
function reconcileUniverses(source, candidate) {
  if (!source.hostsUniverses) return { universe: null, entries: [], decisions: [] };
  const { world, related } = source.saga;
  const target = targetUniverse(source, candidate);
  const starts = new Map(
    (candidate?.universes ?? []).map((entry) => [entry.code, startOf('universes', source, entry, entry.code)]),
  );
  const decisions = [];
  for (const [code, start] of starts) {
    if (code === target?.code || !holds(start.document, world)) continue;
    const document = universeTopology({
      instances: start.document.instances.filter(({ instanceCode }) => instanceCode !== world),
      links: start.document.links.filter(
        ({ sourceInstanceCode, targetInstanceCode }) => sourceInstanceCode !== world && targetInstanceCode !== world,
      ),
    });
    if (start.baseRevision === null ? document.instances.length === 0 : same(document, start.base)) starts.delete(code);
    else starts.set(code, { ...start, document });
    decisions.push({
      key: `${world}:leaves:${code}`,
      subject: `universe:${code}`,
      message: `World ${world} leaves universe ${code} of the candidate: it belongs to universe ${target?.code ?? 'none'} only`,
    });
  }
  if (!target) return { universe: null, entries: [...starts.values()].map(entryOf), decisions };
  const start = starts.get(target.code) ?? startOf('universes', source, null, target.code);
  const members = start.document.instances.map(({ instanceCode }) => instanceCode);
  const codes = members.includes(world) ? members : [...members, world];
  const linked = target.origin === 'related' ? related.filter((member) => codes.includes(member)) : [];
  const links = linked
    .map((code) => ({ sourceInstanceCode: world, targetInstanceCode: code, bidirectional: true }))
    .filter((link) => !start.document.links.some((existing) => linkKey(existing) === linkKey(link)));
  starts.set(target.code, {
    ...start,
    document: {
      instances: placeNodes(codes, members, start.document.instances, 'instanceCode'),
      links: [...start.document.links, ...links],
    },
  });
  if (!members.includes(world) || links.length > 0 || !same(candidate?.universe ?? null, target))
    decisions.push(targetDecision(world, target, start, linked));
  return { universe: target, entries: [...starts.values()].map(entryOf), decisions };
}

/**
 * The proposal of a topology: the reconciliation of the live documents, the current candidate and what
 * the saga needs, as the module describes it. Deterministic: the same source and candidate give the
 * same proposal, and a candidate that holds what the saga needs comes back as it is. Each automatic
 * change is a decision of the proposal, which the review shows.
 * @param {Object} source - {@link topologySource}.
 * @param {Object|null} [candidate] - The current candidate of the workflow.
 * @returns {{instances:Object[], universes:Object[], universe:Object|null, decisions:Object[]}}
 * @memberof CyberiaSagaTopology
 */
export function proposeTopology(source, candidate = null) {
  const starts = new Map(
    (candidate?.instances ?? []).map((entry) => [entry.code, startOf('instances', source, entry, entry.code)]),
  );
  const scope = [...new Set([...instanceScope(source), ...starts.keys()])];
  for (const code of scope) if (!starts.has(code)) starts.set(code, startOf('instances', source, null, code));
  const documents = new Map(
    [...source.instances.values()].map((instance) => [instance.code, instanceTopology(instance)]),
  );
  for (const [code, start] of starts) documents.set(code, start.document);
  const heldBesides = (code) =>
    new Set([...documents].filter(([other]) => other !== code).flatMap(([, document]) => document.cyberiaMapCodes));
  const proposed = scope.map((code) => reconcileInstance(source, starts.get(code), heldBesides(code)));
  const universes = reconcileUniverses(source, candidate);
  return {
    instances: proposed.map(({ entry }) => entry),
    universes: universes.entries,
    universe: universes.universe,
    decisions: [...proposed.flatMap(({ decisions }) => decisions), ...universes.decisions],
  };
}

/**
 * The working graph of a candidate: the maps of its source, each instance and universe of the host
 * with the candidate over it, and the live documents. Each document carries its `state`: `persisted`,
 * `draft` (the candidate changes it) or `new`.
 * @param {Object} source - {@link topologySource}.
 * @param {Object} topology - The candidate.
 * @returns {{maps:Map, instances:Map, universes:Map, persisted:{instances:Map, universes:Map}}}
 * @memberof CyberiaSagaTopology
 */
export function topologyGraph(source, topology) {
  const instances = new Map(
    [...source.instances.values()].map((instance) => [
      instance.code,
      { ...instance, ...instanceTopology(instance), revision: instance.revision ?? 1, state: 'persisted' },
    ]),
  );
  const universes = new Map(
    [...source.universes.values()].map((universe) => [
      universe.code,
      { ...universe, ...universeTopology(universe), revision: universe.revision ?? 1, state: 'persisted' },
    ]),
  );
  const persisted = { instances: new Map(instances), universes: new Map(universes) };
  for (const entry of topology?.instances ?? [])
    instances.set(entry.code, {
      ...(persisted.instances.get(entry.code) ?? { code: entry.code, ...source.saga.shell, status: 'unlisted' }),
      ...entry.document,
      code: entry.code,
      revision: persisted.instances.get(entry.code)?.revision ?? null,
      state: entry.baseRevision === null ? 'new' : 'draft',
      baseRevision: entry.baseRevision,
      draftRevision: entry.revision,
    });
  for (const entry of topology?.universes ?? [])
    universes.set(entry.code, {
      ...(persisted.universes.get(entry.code) ?? { code: entry.code, name: entry.code }),
      ...entry.document,
      code: entry.code,
      revision: persisted.universes.get(entry.code)?.revision ?? null,
      state: entry.baseRevision === null ? 'new' : 'draft',
      baseRevision: entry.baseRevision,
      draftRevision: entry.revision,
    });
  return { maps: source.maps, instances, universes, persisted };
}

/** Each world of some universes, with the universes that hold it. */
const holdersOf = (universes) => {
  const holders = new Map();
  for (const universe of universes.values())
    for (const { instanceCode } of universe.instances)
      holders.set(instanceCode, [...(holders.get(instanceCode) ?? []), universe]);
  return holders;
};

/** What the state of a universe of the working graph means for a membership. */
const MEMBERSHIP_STATES = Object.freeze({
  persisted: 'live',
  draft: 'live, changed in the candidate',
  new: 'new: the publication creates it',
});

/**
 * The universe membership of the world of a saga: the live universe that holds it, if one does, and
 * each universe of the candidate that holds it, with its state: `persisted` (the live document as it
 * is), `draft` (the candidate changes it) or `new`.
 * @param {Object} graph - {@link topologyGraph}.
 * @param {string} world
 * @returns {{world:string, live:string|null, candidate:Array<{code:string, state:string}>}}
 * @memberof CyberiaSagaTopology
 */
export function universeMemberships(graph, world) {
  return {
    world,
    live: holdersOf(graph.persisted.universes).get(world)?.[0]?.code ?? null,
    candidate: (holdersOf(graph.universes).get(world) ?? []).map((universe) => ({
      code: universe.code,
      state: membershipState(graph, universe),
    })),
  };
}

/** The state of a universe of the working graph in a membership: `persisted` while it holds the live document. */
const membershipState = (graph, universe) => {
  const live = graph.persisted.universes.get(universe.code);
  return live && same(universeTopology(live), universeTopology(universe)) ? 'persisted' : universe.state;
};

/** A finding of a check, with the document it belongs to. */
const finding = (level, key, subject, message, extra = {}) => ({ level, key, subject, message, ...extra });

/**
 * The warnings a candidate change of a live document gives: a removed map, member or link, and any
 * change of a world the saga does not author. The approval of the candidate covers each one.
 */
function changeWarnings(kind, code, diff, world) {
  const subject = `${kind}:${code}`;
  if (kind === 'instance')
    return [
      ...diff.maps.removed.map((map) =>
        finding('warning', `${code}:remove:${map}`, subject, `World ${code} leaves out map ${map}`),
      ),
      ...(code !== world && diff.changed
        ? [
            finding(
              'warning',
              `${code}:shared`,
              subject,
              `The saga changes the topology of world ${code}, which it does not own`,
            ),
          ]
        : []),
    ];
  return [
    ...diff.members.removed.map((member) =>
      finding('warning', `${code}:remove:${member}`, subject, `Universe ${code} leaves out world ${member}`),
    ),
    ...diff.links
      .filter(({ change }) => change === 'removed')
      .map(({ key, before }) =>
        finding(
          'warning',
          `${code}:link:${key}`,
          subject,
          `Universe ${code} removes its link ${before.sourceInstanceCode} → ${before.targetInstanceCode}`,
        ),
      ),
  ];
}

/** The status and label of a candidate from its findings. */
function statusOf({ stale, errors, warnings, revision }) {
  if (stale) return { status: 'stale', label: `Stale · ${stale}` };
  if (errors.length > 0)
    return {
      status: 'blocked',
      label: `Blocked · ${errors.length} error${errors.length === 1 ? '' : 's'}, first: ${errors[0].message}`,
    };
  return {
    status: 'ready',
    label: `Ready for approval · candidate revision ${revision}${warnings.length > 0 ? ` · ${warnings.length} warning${warnings.length === 1 ? '' : 's'}` : ''}`,
  };
}

/**
 * Why a required map of a world stays out of reach: the World Topology Auto Run connects it, or the
 * exact constraint that stops it ({@link reachRepair}).
 */
function unreachedReason(source, code, instance, required) {
  const entry = worldEntry(instance, source.maps);
  const { unresolved } = reachRepair({
    code,
    document: instanceTopology(instance),
    maps: source.maps,
    required,
    entries: entry.mode === 'fixed' ? entry.maps : instance.cyberiaMapCodes,
    modeOf: source.modeOf,
    nearness: source.nearness,
    seed: source.seed,
  });
  return (mapCode) =>
    unresolved.find((entry) => entry.mapCode === mapCode)?.reason ??
    'run the World Topology Auto Run again: it connects it';
}

/**
 * Checks a candidate on its live source: each document starts from the live revision it names, and
 * holds the runtime contract and the map registry. A defect the live documents hold already is a
 * warning. A required map no player reaches names its repair or the constraint that stops it.
 * @param {Object} params
 * @param {Object} params.source - {@link topologySource}.
 * @param {Object} params.topology - The candidate.
 * @param {Object} params.options - The API context: the economies of a universe wallet.
 * @returns {Promise<Object>} `status`, `label`, `errors`, `warnings` and `documents` (each with its
 *   kind, code, state, revisions, diff and findings).
 * @memberof CyberiaSagaTopology
 */
export async function checkTopology({ source, topology, options }) {
  const graph = topologyGraph(source, topology);
  const { world } = source.saga;
  const found = [];
  const documents = [];
  const stale =
    topology.source.revision !== source.revision ||
    topology.source.digest !== source.digest ||
    topology.source.procedural !== source.procedural
      ? `the candidate was made on revision ${topology.source.revision} and procedural run ${topology.source.procedural}: run the World Topology Auto Run again`
      : '';

  const baselineOf = (instance) =>
    new Set(instanceTopologyFindings({ instance, maps: source.live, required: [] }).findings.map(({ key }) => key));
  for (const entry of topology.instances) {
    const live = graph.persisted.instances.get(entry.code);
    const instance = graph.instances.get(entry.code);
    const subject = `instance:${entry.code}`;
    const own = [];
    const applied = Boolean(live) && same(instanceTopology(live), entry.document);
    const before = live ? baselineOf(live) : new Set();
    const required = requiredIn(source, entry.code);
    const audit = instanceTopologyFindings({ instance, maps: graph.maps, required });
    const unreached = `${entry.code}:map:`;
    let reason = null;
    for (const item of audit.findings) {
      const target =
        item.level === 'error' && item.key.startsWith(unreached) && item.key.endsWith(':unreachable')
          ? item.key.slice(unreached.length, -':unreachable'.length)
          : '';
      if (target) reason ??= unreachedReason(source, entry.code, instance, required);
      own.push(
        before.has(item.key) && item.level === 'error'
          ? finding('warning', item.key, subject, `${item.message} (already in the live world)`)
          : finding(item.level, item.key, subject, target ? `${item.message}: ${reason(target)}` : item.message),
      );
    }
    const diff = instanceTopologyDiff(entry.base, entry.document);
    own.push(...changeWarnings('instance', entry.code, diff, world));
    found.push(...own);
    documents.push({
      kind: 'instance',
      code: entry.code,
      state: applied ? 'applied' : instance.state,
      baseRevision: entry.baseRevision,
      revision: live?.revision ?? null,
      draftRevision: entry.revision,
      entry: audit.entry,
      reachable: audit.reachable,
      required: requiredIn(source, entry.code),
      diff,
      findings: own,
    });
  }

  const known = new Set(graph.instances.keys());
  for (const entry of topology.universes) {
    const live = graph.persisted.universes.get(entry.code);
    const universe = graph.universes.get(entry.code);
    const subject = `universe:${entry.code}`;
    const own = [];
    const applied = Boolean(live) && same(universeTopology(live), entry.document);
    const before = live
      ? new Set(universeTopologyFindings({ universe: live, instances: known }).map(({ key }) => key))
      : new Set();
    for (const item of universeTopologyFindings({ universe, instances: known }))
      own.push(
        before.has(item.key) && item.level === 'error'
          ? finding('warning', item.key, subject, `${item.message} (already in the live universe)`)
          : finding(item.level, item.key, subject, item.message),
      );
    const codes = universe.instances.map(({ instanceCode }) => instanceCode);
    // One member shares its wallet with no other world.
    const wallet =
      codes.length > 1 &&
      (await universeWalletDefect(
        {
          CyberiaInstanceConf: DataBaseProviderService.servedModels(options).CyberiaInstanceConf,
          CyberiaEconomy: DataBaseProviderService.servedModels(options).CyberiaEconomy,
        },
        codes,
        {
          confs:
            codes.includes(world) && source.saga.shell.economyCode ? { [world]: source.saga.shell.economyCode } : {},
          economies: source.currencies,
          pending: 'after the publication',
        },
      ));
    if (wallet) own.push(finding('error', `${entry.code}:wallet`, subject, `Universe ${entry.code}: ${wallet}`));
    const diff = universeTopologyDiff(entry.base, entry.document);
    own.push(...changeWarnings('universe', entry.code, diff, world));
    found.push(...own);
    documents.push({
      kind: 'universe',
      code: entry.code,
      state: applied ? 'applied' : universe.state,
      baseRevision: entry.baseRevision,
      revision: live?.revision ?? null,
      draftRevision: entry.revision,
      diff,
      findings: own,
    });
  }

  const memberships = universeMemberships(graph, world);
  for (const [instanceCode, universes] of holdersOf(graph.universes))
    if (universes.length > 1)
      found.push(
        finding(
          'error',
          `${instanceCode}:universes`,
          `instance:${instanceCode}`,
          `World ${instanceCode} belongs to one universe, and the candidate puts it in ${universes.map((universe) => `${universe.code} (${MEMBERSHIP_STATES[membershipState(graph, universe)]})`).join(' and ')}: remove it from all but one in the Universe Studio`,
        ),
      );
  const kept = memberships.candidate.length === 1 && memberships.candidate[0].code === memberships.live;
  if (memberships.live && !kept && memberships.candidate.length <= 1)
    found.push(
      finding(
        'error',
        `${world}:universe:${memberships.live}`,
        `universe:${memberships.live}`,
        `World ${world} belongs to universe ${memberships.live} in the live state: the saga keeps it there. Add it back to universe ${memberships.live} in the Universe Studio`,
      ),
    );
  if (source.hostsUniverses && memberships.candidate.length === 0)
    found.push(
      finding(
        'warning',
        `${world}:outside`,
        `instance:${world}`,
        `World ${world} belongs to no universe: accounts cannot launch it and no travel leads to it. Add it to a universe in the Universe Studio`,
      ),
    );

  const held = new Set([...graph.instances.values()].flatMap(({ cyberiaMapCodes }) => cyberiaMapCodes));
  for (const mapCode of source.saga.mapCodes.filter((code) => !held.has(code)))
    found.push(
      finding(
        'error',
        `${world}:map:${mapCode}:omitted`,
        `instance:${world}`,
        `Map ${mapCode} of the saga is in no world: add it to world ${world} in the Instance Studio`,
      ),
    );

  const baseline = new Set(registryDefects([...source.live.values()], [...graph.persisted.instances.values()]));
  for (const defect of registryDefects([...graph.maps.values()], [...graph.instances.values()]))
    if (!baseline.has(defect)) found.push(finding('error', `registry:${defect}`, 'registry', defect));

  const errors = found.filter(({ level }) => level === 'error');
  const warnings = found.filter(({ level }) => level === 'warning');
  return {
    ...statusOf({ stale, errors, warnings, revision: topology.revision }),
    errors,
    warnings,
    documents,
    world,
    memberships,
  };
}

/**
 * What a candidate stores of its checks: the status, the label and each list, at most
 * {@link CHECK_LIMIT} entries each. The workflow view and the run summary read it.
 * @param {Object} checks - {@link checkTopology}.
 * @returns {Object}
 * @memberof CyberiaSagaTopology
 */
export const checksSummary = ({ status, label, errors, warnings }) => {
  const compact = (entries) =>
    entries
      .slice(0, CHECK_LIMIT)
      .map(({ level, key, subject = '', message = '' }) => ({ level, key, subject, message }));
  return { status, label, errors: compact(errors), warnings: compact(warnings) };
};

/**
 * The digest of a candidate: its source, the universe of the world, and each document with the
 * revision it starts from. The approval binds it.
 * @param {Object} topology
 * @returns {string}
 * @memberof CyberiaSagaTopology
 */
export const topologyDigest = (topology) =>
  sha({
    source: topology.source,
    universe: topology.universe ?? null,
    instances: topology.instances.map(({ code, baseRevision, document }) => ({ code, baseRevision, document })),
    universes: topology.universes.map(({ code, baseRevision, document }) => ({ code, baseRevision, document })),
  });

/**
 * The automatic decisions a candidate keeps: each earlier one, and each new one in place of an earlier
 * one of its key, at most {@link CHECK_LIMIT}, newest last.
 * @param {Object[]} previous
 * @param {Object[]} next
 * @returns {Object[]}
 * @memberof CyberiaSagaTopology
 */
export const decisionLog = (previous, next) =>
  [...previous.filter(({ key }) => !next.some((decision) => decision.key === key)), ...next].slice(-CHECK_LIMIT);

/** The edits a candidate keeps, newest last. */
const EDIT_LIMIT = 200;

/**
 * The entries of a candidate after a change: an entry whose document or base changed takes its next
 * revision, and every other entry stays as it is.
 * @param {Object[]} previous - The entries before.
 * @param {Object[]} next - `{ code, baseRevision, base, document }` of each entry after.
 * @param {string} actor
 * @param {Date} now
 * @returns {Object[]}
 * @memberof CyberiaSagaTopology
 */
export function nextEntries(previous, next, actor, now) {
  const before = new Map(previous.map((entry) => [entry.code, entry]));
  return next.map(({ code, baseRevision, base, document }) => {
    const entry = before.get(code);
    const same =
      entry &&
      entry.baseRevision === baseRevision &&
      canonicalize(plain(entry.document)) === canonicalize(plain(document)) &&
      canonicalize(plain(entry.base)) === canonicalize(plain(base));
    return same
      ? entry
      : {
          code,
          baseRevision,
          base: plain(base),
          document: plain(document),
          revision: (entry?.revision ?? 0) + 1,
          savedBy: actor,
          savedAt: now,
        };
  });
}

/**
 * Writes the next revision of the candidate of a workflow, guarded on the revision it read: a write
 * over a newer candidate is a 409. Its digest covers the documents, their bases and the source, and
 * the write clears the topology approval: an approval binds one digest. It stores the checks of the
 * candidate on the source `checked` ({@link checksSummary}).
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id
 * @param {Object|null} params.previous - The candidate it read; null for the first one.
 * @param {Object} params.fields - `source`, `instances`, `universes`, and optionally `universe`, `decisions`
 *   and `runId`.
 * @param {string} params.actor
 * @param {string} params.action - What the edit did: `generated`, `saved` or `rebased`.
 * @param {string} [params.target] - The document it changed.
 * @param {Object} params.checked - {@link topologySource}: the source the checks read.
 * @param {Object} params.options - The API context.
 * @param {Date} [params.now]
 * @returns {Promise<Object>} The candidate written, with its `checks`.
 * @throws {Error} 409 when another write moved the candidate.
 * @memberof CyberiaSagaTopology
 */
export async function writeTopology({
  models,
  id,
  previous,
  fields,
  actor,
  action,
  target = '',
  checked,
  options,
  now = new Date(),
}) {
  const revision = (previous?.revision ?? 0) + 1;
  const topology = {
    revision,
    runId: fields.runId ?? previous?.runId ?? '',
    source: fields.source,
    universe: fields.universe === undefined ? (previous?.universe ?? null) : fields.universe,
    instances: fields.instances,
    universes: fields.universes,
    decisions: fields.decisions ?? previous?.decisions ?? [],
    edits: [...(previous?.edits ?? []), { revision, action, target, actor, at: now }].slice(-EDIT_LIMIT),
  };
  topology.digest = topologyDigest(topology);
  topology.checks = checksSummary(await checkTopology({ source: checked, topology, options }));
  const { matchedCount } = await models.CyberiaSagaWorkflow.updateOne(
    { _id: id, ...(previous ? { 'topology.revision': previous.revision } : { topology: null }) },
    {
      $set: { topology, topologyApproval: null },
      $push: {
        history: {
          action: action === 'generated' ? 'topology.generated' : 'topology.saved',
          actor,
          at: now,
          detail: `topology candidate ${revision}${target ? `: ${action} ${target}` : `: ${action}`}`,
        },
      },
    },
  );
  if (matchedCount === 0) throw httpError(409, 'The topology candidate changed meanwhile: read it again');
  return topology;
}

/**
 * Stores fresh checks of a candidate that keeps its revision, so the stored checks follow the live
 * state. Checks equal to the stored ones write nothing.
 * @param {Object} models - The workflow models.
 * @param {string} id
 * @param {Object} topology - The candidate it read.
 * @param {Object} checks - {@link checkTopology}.
 * @returns {Promise<Object>} {@link checksSummary}.
 * @memberof CyberiaSagaTopology
 */
export async function storeChecks(models, id, topology, checks) {
  const summary = checksSummary(checks);
  if (same(topology.checks, summary)) return summary;
  await models.CyberiaSagaWorkflow.updateOne(
    { _id: id, 'topology.revision': topology.revision },
    { $set: { 'topology.checks': summary } },
    { timestamps: false },
  );
  return summary;
}
