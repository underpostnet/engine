/**
 * The Map Placement Planner of a map population: how the automatic run reconciles a map draft with
 * its composition, where it puts the floor and the entities the composition still misses, and what is
 * wrong with a composition. Pure and deterministic: the same grid, entities, provenance,
 * requirements, anchors and seed give the same answer.
 *
 * The planner reads an occupancy grid of the map draft. A floor covers cells and occupies none.
 * Every other entity occupies its footprint, and an obstacle also blocks movement, as the game
 * server blocks the cells of an obstacle. The planner places in passes: portals, at least
 * {@link PORTAL_MINIMUM} on the map, then NPCs and interactive entities, then obstacles, then decoration.
 * A footprint comes from the draft, else from the versioned {@link PLACEMENT_DEFAULTS}. A new entity
 * keeps its footprint inside the grid, off occupied and reserved cells, and one cell away from every
 * other entity. Among the first valid candidates of a seeded order, it takes the one farthest from the
 * entities before it. A portal takes a free topology anchor first. An obstacle never cuts a required
 * point off the others. The planner places entities only: it connects no portal.
 *
 * Before any placement, {@link reconcile} makes the most of what the draft holds: it reuses exact
 * matches, gives a compatible human placement the item a composition entry misses, retires what an
 * earlier run placed and no entry needs, moves the entities of an invalid overlap, and grows the grid
 * where the composition does not fit. Growth keeps the origin: no coordinate moves.
 *
 * @module src/projects/cyberia/procedural/population/placement-planner.js
 * @namespace CyberiaPlacementPlanner
 */
import {
  ENTITY_COLOR_KEYS,
  ENTITY_TYPES,
  PALETTE,
} from '../../../../client/components/cyberia/SharedDefaultsCyberia.js';
import { entityKey, fillTiles } from '../../../../client/components/cyberia/MapPlacementCyberia.js';
import { seededRandom } from '../../../../client/components/objectlayer-studio/PixelRegion.js';
import { deriveSeed, shuffled } from '../core/seed.js';

/**
 * The version of the placement rules: a run records it, and a change of the rules is a new version.
 * @constant {number}
 * @memberof CyberiaPlacementPlanner
 */
export const PLANNER_VERSION = 4;

/**
 * The smallest grid of a saga map: a smaller side grows to it, and no side shrinks.
 * @constant {{gridX:number,gridY:number}}
 * @memberof CyberiaPlacementPlanner
 */
export const MAP_MINIMUM = Object.freeze({ gridX: 64, gridY: 64 });

/**
 * The largest grid an automatic expansion reaches: a composition that needs more waits for a human.
 * @constant {{gridX:number,gridY:number}}
 * @memberof CyberiaPlacementPlanner
 */
export const MAP_LIMIT = Object.freeze({ gridX: 256, gridY: 256 });

/**
 * Where a placement of a draft comes from, the most protected first: the live map, a moderator in the
 * draft, an automatic run. A run changes a placement of the first two only as a reviewed change.
 * @constant {ReadonlyArray<string>}
 * @memberof CyberiaPlacementPlanner
 */
export const PROVENANCES = Object.freeze(['stored', 'draft', 'generated']);

/** The cells one expansion round adds to one side. */
const EXPANSION_STEP = 8;

/**
 * The entity types a reconciliation may give another item: every placed type but a bot, whose items
 * are a character with its own identity.
 */
const REBINDABLE = new Set([
  ENTITY_TYPES.portal,
  ENTITY_TYPES.obstacle,
  ENTITY_TYPES.static,
  ENTITY_TYPES.foreground,
  ENTITY_TYPES.resource,
  ENTITY_TYPES.loot,
  ENTITY_TYPES.coin,
  ENTITY_TYPES.skill,
]);

/**
 * The entity types whose every item plays one role: any portal is a passage. A placement of such a
 * type with no known role is compatible with every entry of its type; any other needs the role of the
 * entry.
 */
const ONE_ROLE = new Set([ENTITY_TYPES.portal]);

/**
 * How the game server treats the cells of an entity type: a floor is the ground, an obstacle blocks
 * movement, a static or foreground entity only draws, and a player reaches every other one.
 */
const LAYERS = Object.freeze({
  [ENTITY_TYPES.floor]: 'ground',
  [ENTITY_TYPES.obstacle]: 'solid',
  [ENTITY_TYPES.static]: 'scenery',
  [ENTITY_TYPES.foreground]: 'scenery',
});
const layerOf = ({ entityType }) => LAYERS[entityType] ?? 'interactive';

/**
 * The portal entities every map holds at least: the instance topology connects them later.
 * @constant {number}
 * @memberof CyberiaPlacementPlanner
 */
export const PORTAL_MINIMUM = 2;

/**
 * The placement passes, in order, each with the entity types it places. A shortfall of a critical
 * pass leaves the map unusable; one of another pass is a warning.
 * @constant {ReadonlyArray<{id:string,name:string,entityTypes:ReadonlyArray<string>,critical:boolean}>}
 * @memberof CyberiaPlacementPlanner
 */
export const PLACEMENT_PASSES = Object.freeze(
  [
    { id: 'portals', name: 'Portals', entityTypes: [ENTITY_TYPES.portal], critical: true },
    {
      id: 'interactive',
      name: 'NPCs and interactive entities',
      entityTypes: [ENTITY_TYPES.bot, ENTITY_TYPES.resource, ENTITY_TYPES.loot, ENTITY_TYPES.coin, ENTITY_TYPES.skill],
      critical: true,
    },
    { id: 'obstacles', name: 'Obstacles', entityTypes: [ENTITY_TYPES.obstacle], critical: false },
    {
      id: 'decoration',
      name: 'Decoration',
      entityTypes: [ENTITY_TYPES.static, ENTITY_TYPES.foreground],
      critical: false,
    },
  ].map((pass) => Object.freeze({ ...pass, entityTypes: Object.freeze(pass.entityTypes) })),
);

/**
 * The versioned placement defaults: the footprint of each entity type where the draft places none of
 * the same entity. The content gives no footprint; these are the most common footprints of the shipped
 * content maps. Any other type takes 1 × 1. A change of a value is a new version.
 * @constant {{id:string,version:number,footprints:Object<string,{dimX:number,dimY:number}>}}
 * @memberof CyberiaPlacementPlanner
 */
export const PLACEMENT_DEFAULTS = Object.freeze({
  id: 'placement-defaults',
  version: 1,
  footprints: Object.freeze({
    [ENTITY_TYPES.floor]: { dimX: 4, dimY: 4 },
    [ENTITY_TYPES.obstacle]: { dimX: 3, dimY: 3 },
    [ENTITY_TYPES.portal]: { dimX: 2, dimY: 2 },
    [ENTITY_TYPES.bot]: { dimX: 2, dimY: 2 },
    [ENTITY_TYPES.resource]: { dimX: 2, dimY: 2 },
    [ENTITY_TYPES.static]: { dimX: 3, dimY: 3 },
    [ENTITY_TYPES.foreground]: { dimX: 5, dimY: 5 },
    [ENTITY_TYPES.loot]: { dimX: 1, dimY: 1 },
    [ENTITY_TYPES.coin]: { dimX: 1, dimY: 1 },
    [ENTITY_TYPES.skill]: { dimX: 1, dimY: 1 },
  }),
});

/** The valid candidates the best-candidate choice compares. */
const CANDIDATES = 12;
/** The free cells between two entities, and around an anchor. */
const GAP = 1;
const OCCUPIED = 1;
const RESERVED = 2;
const BLOCKED = 4;

/**
 * The entity types a map places: each has a placement default that sizes it.
 * @constant {ReadonlySet<string>}
 * @memberof CyberiaPlacementPlanner
 */
export const PLACEABLE_TYPES = Object.freeze(new Set(Object.keys(PLACEMENT_DEFAULTS.footprints)));

const isFloor = ({ entityType }) => entityType === ENTITY_TYPES.floor;
const blocks = ({ entityType }) => entityType === ENTITY_TYPES.obstacle;

/**
 * The solid color a placed entity of a type shows where its items draw nothing: the fallback the
 * game client takes for the type.
 * @param {string} entityType
 * @returns {string} `rgba(r, g, b, a)`.
 * @memberof CyberiaPlacementPlanner
 */
export function entityColor(entityType) {
  const key = ENTITY_COLOR_KEYS.find((entry) => entry.entityType === entityType)?.colorKey ?? 'BACKGROUND';
  const { r, g, b, a } = PALETTE.find((entry) => entry.key === key);
  return `rgba(${r}, ${g}, ${b}, ${Number((a / 255).toFixed(2))})`;
}

/** The most common footprint of some entities: ties take the smaller area, then the first seen. */
const mostCommon = (entities) => {
  const counts = new Map();
  for (const { dimX, dimY } of entities) {
    const key = `${dimX}x${dimY}`;
    counts.set(key, { dimX, dimY, count: (counts.get(key)?.count ?? 0) + 1 });
  }
  return (
    [...counts.values()].sort(
      (left, right) => right.count - left.count || left.dimX * left.dimY - right.dimX * right.dimY,
    )[0] ?? null
  );
};

/**
 * The placement footprint of a composition entity, with its provenance: the most common footprint of
 * the same entity in the draft, else the one {@link PLACEMENT_DEFAULTS} gives its type.
 * @param {{entityType:string,objectLayerItemIds:string[]}} entity
 * @param {Object[]} entities - The entities of the draft.
 * @returns {{dimX:number,dimY:number,source:string}} `source` is `draft`, or the defaults with their version.
 * @memberof CyberiaPlacementPlanner
 */
export function footprintOf(entity, entities) {
  const key = entityKey(entity);
  const own = mostCommon(entities.filter((placed) => entityKey(placed) === key));
  if (own) return { dimX: own.dimX, dimY: own.dimY, source: 'draft' };
  const { id, version, footprints } = PLACEMENT_DEFAULTS;
  return { ...(footprints[entity.entityType] ?? { dimX: 1, dimY: 1 }), source: `${id} v${version}` };
}

/** Each cell of an entity inside the grid, as an index. */
function cellsOf({ gridX, gridY }, { initCellX, initCellY, dimX, dimY }) {
  const cells = [];
  for (let y = Math.max(0, initCellY); y < Math.min(gridY, initCellY + dimY); y++)
    for (let x = Math.max(0, initCellX); x < Math.min(gridX, initCellX + dimX); x++) cells.push(y * gridX + x);
  return cells;
}

/**
 * The cells of the grid that floors cover.
 * @param {{gridX:number,gridY:number}} grid
 * @param {Object[]} entities
 * @returns {Uint8Array} 1 for a covered cell, row by row.
 * @memberof CyberiaPlacementPlanner
 */
export function floorCoverage(grid, entities) {
  const covered = new Uint8Array(grid.gridX * grid.gridY);
  for (const entity of entities.filter(isFloor)) for (const cell of cellsOf(grid, entity)) covered[cell] = 1;
  return covered;
}

/**
 * The tiles a Map Fill of a footprint still needs: each tile of {@link fillTiles} with a cell inside
 * the grid that no floor covers. A grid the floors cover needs none, so a second fill adds nothing.
 * @param {{gridX:number,gridY:number}} grid
 * @param {{dimX:number,dimY:number}} footprint
 * @param {Object[]} entities - The entities of the draft.
 * @returns {Array<{initCellX:number,initCellY:number}>}
 * @memberof CyberiaPlacementPlanner
 */
export function missingTiles(grid, footprint, entities) {
  const covered = floorCoverage(grid, entities);
  return fillTiles(grid, footprint).filter((origin) =>
    cellsOf(grid, { ...origin, ...footprint }).some((cell) => !covered[cell]),
  );
}

/**
 * The entities with new floors drawn first: the floors a moderator placed draw over them, and every
 * other entity draws over both.
 * @param {Object[]} entities
 * @param {Object[]} floors
 * @returns {Object[]}
 * @memberof CyberiaPlacementPlanner
 */
export const withFloors = (entities, floors) => [...floors, ...entities];

/** An occupancy grid of the entities and the anchors: occupied, reserved and blocked cells. */
function occupancyOf(grid, entities, anchors) {
  const flags = new Uint8Array(grid.gridX * grid.gridY);
  for (const entity of entities.filter((entity) => !isFloor(entity)))
    for (const cell of cellsOf(grid, entity)) flags[cell] |= OCCUPIED | (blocks(entity) ? BLOCKED : 0);
  for (const { cellX, cellY } of anchors)
    for (const cell of cellsOf(grid, {
      initCellX: cellX - GAP,
      initCellY: cellY - GAP,
      dimX: 1 + 2 * GAP,
      dimY: 1 + 2 * GAP,
    }))
      flags[cell] |= RESERVED;
  return flags;
}

/**
 * Whether a footprint at an origin is inside the grid and keeps its gap from the cells `avoid` flags:
 * occupied and reserved cells, or occupied cells only for a portal on its own anchor.
 */
function fits(grid, flags, { initCellX, initCellY }, { dimX, dimY }, avoid = OCCUPIED | RESERVED) {
  if (initCellX < 0 || initCellY < 0 || initCellX + dimX > grid.gridX || initCellY + dimY > grid.gridY) return false;
  const ring = { initCellX: initCellX - GAP, initCellY: initCellY - GAP, dimX: dimX + 2 * GAP, dimY: dimY + 2 * GAP };
  return cellsOf(grid, ring).every((cell) => !(flags[cell] & avoid));
}

/** Whether the footprint of an entity is inside the grid. */
const inside = (grid, { initCellX, initCellY, dimX, dimY }) =>
  initCellX >= 0 && initCellY >= 0 && initCellX + dimX <= grid.gridX && initCellY + dimY <= grid.gridY;

/** The center of an entity or an anchor. */
const centerOf = ({ initCellX, initCellY, dimX = 1, dimY = 1 }) => [initCellX + dimX / 2, initCellY + dimY / 2];

/** Why two overlapping entities break the game server, or null when one only draws over the other. */
function collisionOf(left, right) {
  const layers = [layerOf(left), layerOf(right)];
  if (layers.includes('solid') && layers.includes('interactive'))
    return 'an obstacle blocks an entity a player reaches';
  if (left.entityType === ENTITY_TYPES.portal && right.entityType === ENTITY_TYPES.portal)
    return 'two portals share cells';
  return null;
}

/**
 * The overlaps of the placements of a draft by the runtime rules of their types, over full
 * footprints. An obstacle over an entity a player reaches, two portals that share cells, an obstacle
 * on an anchor and a footprint past the grid are invalid. Any other overlap only draws one entity
 * over another: a scenery layer, a composite structure of obstacles, a crowd of bots.
 * @param {{gridX:number,gridY:number}} grid
 * @param {Object[]} entities
 * @param {Array<{cellX:number,cellY:number,ref:string}>} anchors
 * @returns {{invalid:Array<{index:number,other:number|null,reason:string}>,visual:number}} `index` is
 *   the later entity; `other` is null for a bound or an anchor.
 * @memberof CyberiaPlacementPlanner
 */
export function overlapsOf(grid, entities, anchors) {
  const invalid = [];
  const owners = new Map();
  const pairs = new Set();
  let visual = 0;
  entities.forEach((entity, index) => {
    if (isFloor(entity)) return;
    if (!inside(grid, entity)) invalid.push({ index, other: null, reason: 'its footprint runs past the grid' });
    for (const cell of cellsOf(grid, entity)) {
      for (const other of owners.get(cell) ?? []) {
        if (pairs.has(`${other},${index}`)) continue;
        pairs.add(`${other},${index}`);
        const reason = collisionOf(entities[other], entity);
        if (reason) invalid.push({ index, other, reason });
        else visual++;
      }
      owners.set(cell, [...(owners.get(cell) ?? []), index]);
    }
  });
  for (const { cellX, cellY, ref } of anchors) {
    if (cellX < 0 || cellY < 0 || cellX >= grid.gridX || cellY >= grid.gridY) continue;
    for (const index of owners.get(cellY * grid.gridX + cellX) ?? [])
      if (blocks(entities[index])) invalid.push({ index, other: null, reason: `it covers the anchor of ${ref}` });
  }
  return { invalid, visual };
}

/**
 * The cells every walkable route must join: each anchor, and the origin of each entity a player
 * reaches. Scenery only draws, so no route needs it.
 * @param {{gridX:number,gridY:number}} grid
 * @param {Object[]} entities
 * @param {Array<{cellX:number,cellY:number}>} anchors
 * @returns {number[]} Cell indexes inside the grid.
 * @memberof CyberiaPlacementPlanner
 */
export function requiredPoints(grid, entities, anchors) {
  const inside = ({ x, y }) => x >= 0 && y >= 0 && x < grid.gridX && y < grid.gridY;
  return [
    ...anchors.map(({ cellX, cellY }) => ({ x: cellX, y: cellY })),
    ...entities
      .filter((entity) => layerOf(entity) === 'interactive')
      .map(({ initCellX, initCellY }) => ({ x: initCellX, y: initCellY })),
  ]
    .filter(inside)
    .map(({ x, y }) => y * grid.gridX + x);
}

/**
 * The required points no walkable route reaches from the first one: a 4-neighbor flood fill over
 * the cells no obstacle blocks. A point an obstacle covers is unreachable.
 * @param {{gridX:number,gridY:number}} grid
 * @param {Uint8Array} flags - Cell flags; `BLOCKED` cells are not walkable.
 * @param {number[]} points
 * @returns {number[]} The points cut off.
 */
function cutOff(grid, flags, points) {
  const open = points.filter((cell) => !(flags[cell] & BLOCKED));
  const blocked = points.filter((cell) => flags[cell] & BLOCKED);
  if (open.length === 0) return blocked;
  const seen = new Uint8Array(flags.length);
  const queue = [open[0]];
  seen[open[0]] = 1;
  while (queue.length > 0) {
    const cell = queue.pop();
    const x = cell % grid.gridX;
    const next = [cell - grid.gridX, cell + grid.gridX, x > 0 ? cell - 1 : -1, x < grid.gridX - 1 ? cell + 1 : -1];
    for (const other of next)
      if (other >= 0 && other < flags.length && !seen[other] && !(flags[other] & BLOCKED)) {
        seen[other] = 1;
        queue.push(other);
      }
  }
  return [...blocked, ...open.filter((cell) => !seen[cell])];
}

/**
 * Whether each required point is reachable from the others, with obstacles as the game server
 * blocks them.
 * @param {{gridX:number,gridY:number}} grid
 * @param {Object[]} entities
 * @param {Array<{cellX:number,cellY:number}>} anchors
 * @returns {Array<{cellX:number,cellY:number}>} The points cut off; empty when every one joins.
 * @memberof CyberiaPlacementPlanner
 */
export function unreachablePoints(grid, entities, anchors) {
  const flags = occupancyOf(grid, entities, []);
  return cutOff(grid, flags, requiredPoints(grid, entities, anchors)).map((cell) => ({
    cellX: cell % grid.gridX,
    cellY: Math.floor(cell / grid.gridX),
  }));
}

/** The entity a requirement places at an origin. */
const placedEntity = ({ entity, footprint }, { initCellX, initCellY }) => ({
  entityType: entity.entityType,
  initCellX,
  initCellY,
  dimX: footprint.dimX,
  dimY: footprint.dimY,
  color: entityColor(entity.entityType),
  objectLayerItemIds: [...entity.objectLayerItemIds],
});

/** The free portal anchors: on the grid, and with no portal at their cell yet. */
const freeAnchors = (grid, entities, anchors) =>
  anchors
    .filter(
      ({ kind, cellX, cellY }) =>
        kind === 'portal' && cellX >= 0 && cellY >= 0 && cellX < grid.gridX && cellY < grid.gridY,
    )
    .filter(
      ({ cellX, cellY }) =>
        !entities.some(
          ({ entityType, initCellX, initCellY }) =>
            entityType === ENTITY_TYPES.portal && initCellX === cellX && initCellY === cellY,
        ),
    )
    .sort((left, right) => left.cellY - right.cellY || left.cellX - right.cellX);

/**
 * The best origin for one more entity: among the first {@link CANDIDATES} valid origins of a seeded
 * order, the one farthest from every placed entity and anchor; an obstacle takes the best one that
 * cuts no more required points off than before.
 */
function bestOrigin({ grid, flags, requirement, placed, anchors, seed }) {
  const { dimX, dimY } = requirement.footprint;
  const origins = [];
  for (let initCellY = 0; initCellY + dimY <= grid.gridY; initCellY++)
    for (let initCellX = 0; initCellX + dimX <= grid.gridX; initCellX++) origins.push({ initCellX, initCellY });
  const valid = [];
  for (const origin of shuffled(origins, seededRandom(seed))) {
    if (fits(grid, flags, origin, requirement.footprint)) valid.push(origin);
    if (valid.length === CANDIDATES) break;
  }
  const others = [
    ...placed.filter((entity) => !isFloor(entity)).map(centerOf),
    ...anchors.map(({ cellX, cellY }) => centerOf({ initCellX: cellX, initCellY: cellY })),
  ];
  const distance = (origin) => {
    const [x, y] = centerOf({ ...origin, dimX, dimY });
    return others.length === 0 ? 0 : Math.min(...others.map(([ox, oy]) => Math.hypot(x - ox, y - oy)));
  };
  const ranked = valid
    .map((origin, order) => ({ origin, order, distance: distance(origin) }))
    .sort((left, right) => right.distance - left.distance || left.order - right.order)
    .map(({ origin }) => origin);
  if (!blocks(requirement.entity)) return ranked[0] ?? null;
  return openOrigin(grid, flags, requiredPoints(grid, placed, anchors), requirement.footprint, ranked);
}

/** The first of some origins where an obstacle cuts no more required points off than before. */
function openOrigin(grid, flags, points, footprint, origins) {
  const before = cutOff(grid, flags, points).length;
  return (
    origins.find((origin) => {
      const trial = flags.slice();
      for (const cell of cellsOf(grid, { ...origin, ...footprint })) trial[cell] |= BLOCKED;
      return cutOff(grid, trial, points).length <= before;
    }) ?? null
  );
}

/**
 * The origin nearest to where an entity stands that keeps its gap and stays off the anchors, and
 * for an obstacle keeps every route open: rings of growing distance, each in a seeded order.
 */
function nearestOrigin({ grid, entities, index, anchors, seed }) {
  const entity = entities[index];
  const rest = entities.filter((_, at) => at !== index);
  const flags = occupancyOf(grid, rest, anchors);
  const footprint = { dimX: entity.dimX, dimY: entity.dimY };
  const origins = [];
  for (let initCellY = 0; initCellY + footprint.dimY <= grid.gridY; initCellY++)
    for (let initCellX = 0; initCellX + footprint.dimX <= grid.gridX; initCellX++)
      origins.push({ initCellX, initCellY });
  const distance = ({ initCellX, initCellY }) =>
    Math.max(Math.abs(initCellX - entity.initCellX), Math.abs(initCellY - entity.initCellY));
  const valid = shuffled(origins, seededRandom(seed))
    .filter((origin) => fits(grid, flags, origin, footprint))
    .sort((left, right) => distance(left) - distance(right));
  if (!blocks(entity)) return valid[0] ?? null;
  return openOrigin(grid, flags, requiredPoints(grid, rest, anchors), footprint, valid.slice(0, CANDIDATES));
}

/**
 * What each portal requirement places: what the composition misses, then the first requirement up to
 * {@link PORTAL_MINIMUM} portals on the map, with the `existing` portals of the draft.
 */
function portalQuota(requirements, existing) {
  const quota = requirements.map((requirement) => ({
    requirement,
    missing: Math.max(0, requirement.count - requirement.placed),
  }));
  const total = existing + quota.reduce((sum, { missing }) => sum + missing, 0);
  if (quota.length > 0) quota[0].missing += Math.max(0, PORTAL_MINIMUM - total);
  return quota;
}

/**
 * Plans one placement pass: for each requirement of the pass, in key order, the entities it still
 * misses. The portals pass places at least {@link PORTAL_MINIMUM} portals on the map, each on a free
 * topology anchor it fits on, else on {@link bestOrigin}; with no portal requirement, it reports the
 * portals the map misses. Every other entity takes {@link bestOrigin}. A requirement the grid cannot
 * satisfy is unplaced, with the reason; the planner invents no cell.
 * @param {Object} params
 * @param {{id:string,entityTypes:ReadonlyArray<string>}} params.pass - One of {@link PLACEMENT_PASSES}.
 * @param {{gridX:number,gridY:number}} params.grid
 * @param {Object[]} params.entities - The entities of the draft: they stay as they are.
 * @param {Array<{key:string,entity:Object,count:number,placed:number,footprint:{dimX:number,dimY:number}}>} params.requirements
 * @param {Array<{cellX:number,cellY:number,kind:'portal'|'spawn',ref:string}>} params.anchors
 * @param {number} params.seed
 * @returns {{placements:Object[],unplaced:Array<{key:string,missing:number,reason:string}>}}
 * @memberof CyberiaPlacementPlanner
 */
export function planPass({ pass, grid, entities, requirements, anchors, seed }) {
  const own = requirements
    .filter(({ entity }) => pass.entityTypes.includes(entity.entityType))
    .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  const portals = pass.id === 'portals';
  const existing = entities.filter(({ entityType }) => entityType === ENTITY_TYPES.portal).length;
  const quota = portals
    ? portalQuota(own, existing)
    : own.map((requirement) => ({ requirement, missing: requirement.count - requirement.placed }));
  const flags = occupancyOf(grid, entities, anchors);
  const placed = [...entities];
  const placements = [];
  const unplaced = [];
  if (portals && quota.length === 0 && existing < PORTAL_MINIMUM)
    unplaced.push({
      key: ENTITY_TYPES.portal,
      missing: PORTAL_MINIMUM - existing,
      reason: `a map holds at least ${PORTAL_MINIMUM} portals, and neither the composition nor the population names a portal item`,
    });
  for (const { requirement, missing } of quota)
    for (let index = 0; index < missing; index++) {
      const anchor = portals
        ? freeAnchors(grid, placed, anchors)
            .map(({ cellX, cellY }) => ({ initCellX: cellX, initCellY: cellY }))
            .find((origin) => fits(grid, flags, origin, requirement.footprint, OCCUPIED))
        : null;
      const origin =
        anchor ??
        bestOrigin({
          grid,
          flags,
          requirement,
          placed,
          anchors,
          seed: deriveSeed(seed, PLANNER_VERSION, pass.id, requirement.key, index),
        });
      if (!origin) {
        unplaced.push({
          key: requirement.key,
          missing: missing - index,
          reason: `no free ${requirement.footprint.dimX} × ${requirement.footprint.dimY} space keeps its gap and every route open`,
        });
        break;
      }
      const entity = placedEntity(requirement, origin);
      for (const cell of cellsOf(grid, entity)) flags[cell] |= OCCUPIED | (blocks(entity) ? BLOCKED : 0);
      placed.push(entity);
      placements.push(entity);
    }
  return { placements, unplaced };
}

/**
 * Every placement pass in order on a copy of the draft, as the run places them: what the passes add,
 * and what they leave unplaced with the criticality of its pass.
 * @param {Object} params
 * @param {{gridX:number,gridY:number}} params.grid
 * @param {Object[]} params.entities
 * @param {Array<{key:string,entity:Object,count:number,footprint:{dimX:number,dimY:number}}>} params.requirements
 *   - The requirements of every pass.
 * @param {Array<{cellX:number,cellY:number,kind:string,ref:string}>} params.anchors
 * @param {number} params.seed
 * @returns {{placements:Object[],unplaced:Array<{key:string,missing:number,reason:string,critical:boolean}>}}
 * @memberof CyberiaPlacementPlanner
 */
export function planPlacements({ grid, entities, requirements, anchors, seed }) {
  let placed = [...entities];
  const placements = [];
  const unplaced = [];
  for (const pass of PLACEMENT_PASSES) {
    const counted = requirements.map((requirement) => ({
      ...requirement,
      placed: placed.filter((entity) => entityKey(entity) === requirement.key).length,
    }));
    const planned = planPass({ pass, grid, entities: placed, requirements: counted, anchors, seed });
    placements.push(...planned.placements);
    unplaced.push(...planned.unplaced.map((entry) => ({ ...entry, critical: pass.critical })));
    placed = [...placed, ...planned.placements];
  }
  return { placements, unplaced };
}

/** The cells across and down of a grid. */
const dims = ({ gridX, gridY }) => ({ gridX, gridY });

/** A placement with the items of an entity, as a rebind gives it: its cell, footprint and fields stay. */
const withItems = (entity, { objectLayerItemIds }) => ({ ...entity, objectLayerItemIds: [...objectLayerItemIds] });

/** Where a change starts or ends: the key and the origin of a placement. */
const spotOf = (entity) => ({ key: entityKey(entity), cellX: entity.initCellX, cellY: entity.initCellY });

/** How far a footprint is from the one an entry asks for: 0 for the same area. */
const footprintCost = ({ dimX, dimY }, footprint) =>
  Math.round(Math.abs(Math.log2((dimX * dimY) / (footprint.dimX * footprint.dimY))) * 10);

/** Compares two cost tuples, item by item. */
const byCost = (left, right) => {
  const at = left.findIndex((value, index) => value !== right[index]);
  return at < 0 ? 0 : left[at] < right[at] ? -1 : 1;
};

/**
 * Matches the composition entries of the entities a floor does not cover with the placements of a
 * draft, in order: the human placements of the same entity; a compatible human placement, which takes
 * the item of an entry; the placements an earlier run made of the same entity. A compatible placement
 * has the entity type of the entry and its role, the kind of its definition: a wall never becomes a
 * plant. A portal with no known role is compatible with every portal entry ({@link ONE_ROLE}). A bot
 * is a character and keeps its items. A placement an earlier run made that no entry needs gives its cell to an entry of its type
 * that still misses one, else it leaves the draft, unless the map needs it for its portal minimum.
 */
function matchComposition({ entities, provenance, requirements }) {
  const placing = requirements.filter(({ entity, count }) => !isFloor(entity) && count > 0);
  const byKey = new Map(placing.map((requirement) => [requirement.key, requirement]));
  const roles = new Map(requirements.map(({ key, role }) => [key, role ?? null]));
  const need = new Map(placing.map(({ key, count }) => [key, count]));
  const results = entities.map(() => null);
  const human = (index) => provenance[index] !== 'generated';
  const open = (index) => !isFloor(entities[index]) && results[index] === null;
  const take = (index, requirement, outcome) => {
    results[index] = { outcome, requirement };
    need.set(requirement.key, need.get(requirement.key) - 1);
  };
  const exact = (side) =>
    entities.forEach((entity, index) => {
      const requirement = byKey.get(entityKey(entity));
      if (requirement && open(index) && side(index) && need.get(requirement.key) > 0) take(index, requirement, 'kept');
    });
  exact(human);
  const pairs = [];
  entities.forEach((entity, index) => {
    if (!open(index) || !human(index) || !REBINDABLE.has(entity.entityType)) return;
    const role = roles.get(entityKey(entity)) ?? null;
    for (const requirement of placing)
      if (
        requirement.entity.entityType === entity.entityType &&
        requirement.key !== entityKey(entity) &&
        (role ? role === requirement.role : ONE_ROLE.has(entity.entityType))
      )
        pairs.push({
          index,
          requirement,
          cost: [role ? 0 : 1, footprintCost(entity, requirement.footprint), index, requirement.key],
        });
  });
  for (const { index, requirement } of pairs.sort((left, right) => byCost(left.cost, right.cost)))
    if (open(index) && need.get(requirement.key) > 0) take(index, requirement, 'rebound');
  exact((index) => !human(index));
  entities.forEach((entity, index) => {
    if (!open(index) || human(index)) return;
    const requirement = placing.find(
      ({ key, entity: wanted }) => wanted.entityType === entity.entityType && need.get(key) > 0,
    );
    if (requirement) take(index, requirement, 'replaced');
  });
  let portals = entities.filter(
    (entity, index) => entity.entityType === ENTITY_TYPES.portal && (human(index) || results[index]),
  ).length;
  entities.forEach((entity, index) => {
    if (!open(index)) return;
    if (human(index)) {
      if (byKey.has(entityKey(entity))) results[index] = { outcome: 'retained_extra' };
      return;
    }
    if (entity.entityType === ENTITY_TYPES.portal && portals < PORTAL_MINIMUM) {
      portals++;
      results[index] = { outcome: 'kept' };
      return;
    }
    results[index] = { outcome: 'removed_obsolete_draft' };
  });
  const kept = [];
  const changes = [];
  entities.forEach((entity, index) => {
    const result = results[index];
    const change = (outcome, to, reason) =>
      changes.push({
        outcome,
        provenance: provenance[index],
        review: human(index),
        from: spotOf(entity),
        to: to && spotOf(to),
        reason,
      });
    if (result?.outcome === 'removed_obsolete_draft') {
      change(result.outcome, null, 'An earlier automatic run placed it, and no composition entry needs it');
      return;
    }
    const next = ['rebound', 'replaced'].includes(result?.outcome)
      ? withItems(entity, result.requirement.entity)
      : entity;
    if (next !== entity)
      change(
        result.outcome,
        next,
        result.outcome === 'rebound'
          ? `${result.requirement.name} asks for ${result.requirement.count}: this ${entity.entityType} takes its item, no new placement`
          : `An earlier automatic run placed it; ${result.requirement.name} still misses one`,
      );
    kept.push({ entity: next, provenance: provenance[index] });
  });
  const tally = (key, outcome) =>
    results.filter((result) => result?.outcome === outcome && result.requirement?.key === key).length;
  return {
    entities: kept.map(({ entity }) => entity),
    provenance: kept.map(({ provenance: source }) => source),
    changes,
    entries: placing.map(({ key, name, count }) => ({
      key,
      name,
      count,
      before: entities.filter((entity) => entityKey(entity) === key).length,
      kept: tally(key, 'kept'),
      rebound: tally(key, 'rebound'),
      replaced: tally(key, 'replaced'),
      retained: entities.filter(
        (entity, index) => results[index]?.outcome === 'retained_extra' && entityKey(entity) === key,
      ).length,
      missing: need.get(key),
    })),
  };
}

/**
 * How much a placement resists a move: a portal on a topology anchor never moves, a human placement
 * moves as a reviewed change, and one an automatic run made moves freely.
 */
const rankOf = (entity, provenance, anchors) =>
  entity.entityType === ENTITY_TYPES.portal &&
  anchors.some(
    ({ kind, cellX, cellY }) => kind === 'portal' && cellX === entity.initCellX && cellY === entity.initCellY,
  )
    ? 0
    : provenance === 'generated'
      ? 2
      : 1;

/** The entity of an invalid overlap that moves: the less protected; between equals, the one a player reaches, else the later. */
function moverOf({ index, other }, entities, ranks) {
  if (other === null) return index;
  if (ranks[index] !== ranks[other]) return ranks[index] > ranks[other] ? index : other;
  return layerOf(entities[other]) === 'interactive' && layerOf(entities[index]) === 'solid' ? other : index;
}

/**
 * One expansion round: the side whose growth keeps the aspect ratio of the reference grid closest
 * grows by {@link EXPANSION_STEP}, up to {@link MAP_LIMIT}. Null at the limit.
 */
function grown(grid, reference) {
  const sides = grid.gridX / reference.gridX <= grid.gridY / reference.gridY ? ['gridX', 'gridY'] : ['gridY', 'gridX'];
  const side = sides.find((key) => grid[key] < MAP_LIMIT[key]);
  return side ? { ...grid, [side]: Math.min(MAP_LIMIT[side], grid[side] + EXPANSION_STEP) } : null;
}

/**
 * Repairs each invalid overlap ({@link overlapsOf}) by moving one entity ({@link moverOf}) to the
 * nearest valid cell. A human placement past the grid grows the grid to hold it instead. With no
 * valid cell, the grid grows in rounds until one holds it; when none does up to the limit, or for an
 * anchored portal, the grid stays and the overlap waits for a human.
 */
function repairPlacements({ grid, entities, provenance, anchors, seed, reference }) {
  let size = grid;
  const placed = [...entities];
  const ranks = placed.map((entity, index) => rankOf(entity, provenance[index], anchors));
  const changes = [];
  const resizes = [];
  const stuck = new Set();
  for (;;) {
    const overlap = overlapsOf(size, placed, anchors)
      .invalid.map((entry) => ({ ...entry, mover: moverOf(entry, placed, ranks) }))
      .find(({ mover }) => !stuck.has(mover));
    if (!overlap) break;
    const { mover, reason } = overlap;
    const entity = placed[mover];
    const human = provenance[mover] !== 'generated';
    const where = `${entityKey(entity)} at (${entity.initCellX}, ${entity.initCellY})`;
    const enclosing = {
      ...size,
      gridX: Math.max(size.gridX, entity.initCellX + entity.dimX),
      gridY: Math.max(size.gridY, entity.initCellY + entity.dimY),
    };
    if (
      human &&
      !inside(size, entity) &&
      entity.initCellX >= 0 &&
      entity.initCellY >= 0 &&
      enclosing.gridX <= MAP_LIMIT.gridX &&
      enclosing.gridY <= MAP_LIMIT.gridY
    ) {
      resizes.push({ from: dims(size), to: dims(enclosing), reason: `${where} runs past the grid` });
      size = enclosing;
      continue;
    }
    const relocation = (target) =>
      nearestOrigin({
        grid: target,
        entities: placed,
        index: mover,
        anchors,
        seed: deriveSeed(seed, PLANNER_VERSION, 'relocate', entityKey(entity), entity.initCellX, entity.initCellY),
      });
    let target = size;
    let origin = ranks[mover] > 0 ? relocation(size) : null;
    for (let next = origin || ranks[mover] === 0 ? null : grown(size, reference); next && !origin;) {
      target = next;
      origin = relocation(target);
      next = grown(target, reference);
    }
    if (origin) {
      if (target !== size) {
        resizes.push({ from: dims(size), to: dims(target), reason: `No free cell holds ${where}` });
        size = target;
      }
      placed[mover] = { ...entity, ...origin };
      changes.push({
        outcome: 'relocated',
        provenance: provenance[mover],
        review: human,
        from: spotOf(entity),
        to: spotOf(placed[mover]),
        reason: `${where}: ${reason}`,
      });
      continue;
    }
    stuck.add(mover);
    changes.push({
      outcome: 'needs_human_review',
      provenance: provenance[mover],
      review: true,
      from: spotOf(entity),
      to: null,
      reason: `${where}: ${reason}, and ${ranks[mover] === 0 ? 'it is a portal on a topology anchor' : `no free cell holds it inside ${MAP_LIMIT.gridX} × ${MAP_LIMIT.gridY}`}`,
    });
  }
  return { grid: size, entities: placed, changes, resizes };
}

/**
 * The smallest grid, from `grid` up in expansion rounds, where the placement passes place every entity
 * the composition misses; else the smallest where every critical one fits; else `grid`. The free
 * cells against the cells the missing entities need, each footprint with its gap, give the first
 * grid to try; two rounds in a row that place no more end the search.
 */
function fitGrid({ grid, entities, requirements, anchors, seed, reference }) {
  const footprints = new Map(requirements.map(({ key, footprint }) => [key, footprint]));
  const attempt = (size) => {
    const unplaced = planPlacements({ grid: size, entities, requirements, anchors, seed }).unplaced.filter(({ key }) =>
      footprints.has(key),
    );
    return {
      size,
      missing: unplaced.reduce((sum, { missing }) => sum + missing, 0),
      critical: unplaced.some(({ critical }) => critical),
      unplaced,
    };
  };
  const first = attempt(grid);
  const free = occupancyOf(grid, entities, anchors).reduce((sum, flag) => sum + (flag ? 0 : 1), 0);
  const required = first.unplaced.reduce((sum, { key, missing }) => {
    const { dimX, dimY } = footprints.get(key);
    return sum + missing * (dimX + GAP) * (dimY + GAP);
  }, 0);
  const capacity = { free, required, missing: first.missing };
  if (first.missing === 0) return { grid, capacity: { ...capacity, fits: true } };
  const freeIn = (size) => free + size.gridX * size.gridY - grid.gridX * grid.gridY;
  let size = grid;
  while (freeIn(size) < required) {
    const next = grown(size, reference);
    if (!next) break;
    size = next;
  }
  let best = first.critical ? null : first;
  let last = first;
  let stale = 0;
  for (let next = size === grid ? grown(grid, reference) : size; next; next = grown(next, reference)) {
    const tried = attempt(next);
    if (tried.missing === 0) return { grid: next, capacity: { ...capacity, fits: true } };
    if (!best && !tried.critical) best = tried;
    stale = tried.missing < last.missing ? 0 : stale + 1;
    if (stale >= 2) break;
    last = tried;
  }
  const chosen = best ?? first;
  return { grid: chosen.size, capacity: { ...capacity, fits: false, critical: !chosen.critical } };
}

/**
 * Reconciles a map draft with its composition before the placement passes add anything. A saga map
 * grows to {@link MAP_MINIMUM}. The composition entries then match the placements of the draft
 * ({@link matchComposition}); each invalid overlap and each footprint past the grid is repaired; and
 * the grid grows in rounds where the placement passes cannot place what the composition still misses.
 * Growth adds cells at the right and bottom edges: no coordinate, anchor or reference moves. A floor
 * reconciles in the Map Fill ({@link reconcileFloors}). The same input gives the same answer, and a
 * reconciled draft reconciles to itself.
 * @param {Object} params
 * @param {{gridX:number,gridY:number}} params.grid - The grid of the draft; other fields stay.
 * @param {Object[]} params.entities - The placements of the draft.
 * @param {string[]} params.provenance - The {@link PROVENANCES} entry of each placement.
 * @param {Array<{key:string,name:string,role:string|null,entity:Object,count:number,footprint:{dimX:number,dimY:number}}>} params.requirements
 *   - Every composition entry, and the portal a map takes for its minimum when no entry names one.
 * @param {Array<{cellX:number,cellY:number,kind:string,ref:string}>} params.anchors
 * @param {number} params.seed
 * @param {{gridX:number,gridY:number}|null} [params.minimum] - {@link MAP_MINIMUM} for a saga map.
 * @returns {{grid:Object,entities:Object[],provenance:string[],entries:Object[],changes:Object[],
 *   resizes:Array<{from:Object,to:Object,reason:string}>,overlaps:{resolved:number,visual:number,invalid:number},
 *   capacity:{free:number,required:number,missing:number,fits:boolean,critical?:boolean}}} Each change
 *   names its `outcome`, the `provenance` of the placement, whether a human `review`s it, where it
 *   starts (`from`) and ends (`to`, null for a removal), and why.
 * @memberof CyberiaPlacementPlanner
 */
export function reconcile({ grid, entities, provenance, requirements, anchors, seed, minimum = null }) {
  const resizes = [];
  let size = grid;
  if (minimum && (grid.gridX < minimum.gridX || grid.gridY < minimum.gridY)) {
    size = { ...grid, gridX: Math.max(grid.gridX, minimum.gridX), gridY: Math.max(grid.gridY, minimum.gridY) };
    resizes.push({
      from: dims(grid),
      to: dims(size),
      reason: `A saga map holds at least ${minimum.gridX} × ${minimum.gridY} cells`,
    });
  }
  const matched = matchComposition({ entities, provenance, requirements });
  const repaired = repairPlacements({
    grid: size,
    entities: matched.entities,
    provenance: matched.provenance,
    anchors,
    seed,
    reference: size,
  });
  const fitted = fitGrid({
    grid: repaired.grid,
    entities: repaired.entities,
    requirements: requirements.map((requirement) => ({
      ...requirement,
      footprint: footprintOf(requirement.entity, repaired.entities),
    })),
    anchors,
    seed,
    reference: size,
  });
  if (fitted.grid !== repaired.grid)
    resizes.push({
      from: dims(repaired.grid),
      to: dims(fitted.grid),
      reason: `The composition misses ${fitted.capacity.missing} entities the grid has no room for`,
    });
  const before = overlapsOf(grid, entities, anchors).invalid.length;
  const after = overlapsOf(fitted.grid, repaired.entities, anchors);
  return {
    grid: fitted.grid,
    entities: repaired.entities,
    provenance: matched.provenance,
    entries: matched.entries,
    changes: [...matched.changes, ...repaired.changes],
    resizes: [...resizes, ...repaired.resizes],
    overlaps: {
      resolved: Math.max(0, before - after.invalid.length),
      visual: after.visual,
      invalid: after.invalid.length,
    },
    capacity: fitted.capacity,
  };
}

/**
 * Gives floor tiles the floor items the composition misses, after the Map Fill covered the grid: each
 * floor entry with fewer tiles than it asks for takes tiles of a floor no entry needs, or of an entry
 * with tiles to spare. A tile an automatic run placed goes first, then one a moderator placed, then
 * one of the live map; then the most common floor, in a seeded order. A tile keeps its cell and
 * footprint, so a covered grid stays covered and a second pass changes nothing.
 * @param {Object} params
 * @param {Object[]} params.entities
 * @param {string[]} params.provenance - The {@link PROVENANCES} entry of each placement.
 * @param {Array<{key:string,name:string,entity:Object,count:number}>} params.requirements - The composition entries.
 * @param {number} params.seed
 * @returns {{entities:Object[],changes:Object[],entries:Array<{key:string,name:string,count:number,before:number,after:number}>}}
 * @memberof CyberiaPlacementPlanner
 */
export function reconcileFloors({ entities, provenance, requirements, seed }) {
  const floors = requirements.filter(({ entity, count }) => isFloor(entity) && count > 0);
  const counts = new Map();
  for (const entity of entities.filter(isFloor))
    counts.set(entityKey(entity), (counts.get(entityKey(entity)) ?? 0) + 1);
  const before = new Map(counts);
  const spare = (key) => (counts.get(key) ?? 0) - (floors.find((entry) => entry.key === key)?.count ?? 0);
  const protection = (index) => PROVENANCES.indexOf(provenance[index]);
  const tiles = shuffled(
    entities.map((_, index) => index).filter((index) => isFloor(entities[index])),
    seededRandom(deriveSeed(seed, PLANNER_VERSION, 'floors')),
  ).sort(
    (left, right) =>
      protection(right) - protection(left) ||
      before.get(entityKey(entities[right])) - before.get(entityKey(entities[left])),
  );
  const next = [...entities];
  const changes = [];
  for (const floor of floors)
    for (const index of tiles) {
      if ((counts.get(floor.key) ?? 0) >= floor.count) break;
      const key = entityKey(next[index]);
      if (key === floor.key || spare(key) <= 0) continue;
      next[index] = withItems(next[index], floor.entity);
      counts.set(key, counts.get(key) - 1);
      counts.set(floor.key, (counts.get(floor.key) ?? 0) + 1);
      const human = provenance[index] !== 'generated';
      changes.push({
        outcome: human ? 'rebound' : 'replaced',
        provenance: provenance[index],
        review: human,
        from: spotOf(entities[index]),
        to: spotOf(next[index]),
        reason: `${floor.name} asks for ${floor.count}: the tile takes its floor`,
      });
    }
  return {
    entities: next,
    changes,
    entries: floors.map(({ key, name, count }) => ({
      key,
      name,
      count,
      before: before.get(key) ?? 0,
      after: counts.get(key) ?? 0,
    })),
  };
}

/**
 * What is wrong with a composition, each as a blocker or a warning that names what causes it. Every
 * placement counts, not only the ones the composition asks for: a type no map places, a cell or a
 * footprint that is no whole number, an unassigned placement (it carries no item), floor cells no floor
 * covers, floors outside the grid, invalid overlaps and footprints past the grid ({@link overlapsOf}),
 * composition counts not met, anchors with no portal, floors that draw over other entities, and
 * required points no route reaches.
 * @param {Object} params
 * @param {{gridX:number,gridY:number}} params.grid
 * @param {Object[]} params.entities
 * @param {Array<{key:string,name:string,count:number,placed:number}>} params.requirements
 * @param {Array<{cellX:number,cellY:number,kind:string,ref:string}>} params.anchors
 * @returns {Array<{level:'blocker'|'warning',message:string,ref:string}>}
 * @memberof CyberiaPlacementPlanner
 */
export function compositionFindings({ grid, entities, requirements, anchors }) {
  const findings = [];
  const add = (level, message, ref = '') => findings.push({ level, message, ref });
  const uncovered = floorCoverage(grid, entities).reduce((sum, covered) => sum + (covered ? 0 : 1), 0);
  if (uncovered > 0) add('blocker', `${uncovered} of ${grid.gridX * grid.gridY} cells have no floor`, 'floor');
  const firstOther = entities.findIndex((entity) => !isFloor(entity));
  const lateFloors = firstOther < 0 ? 0 : entities.slice(firstOther).filter(isFloor).length;
  if (lateFloors > 0) add('warning', `${lateFloors} floors draw over entities placed before them`, 'floor');
  const named = (index) => {
    const { entityType, initCellX: x, initCellY: y } = entities[index];
    return `Entity ${index} (${entityType}) at (${x}, ${y})`;
  };
  const refOf = ({ initCellX, initCellY, ...entity }) => `${entityKey(entity)}@${initCellX},${initCellY}`;
  entities.forEach((entity, index) => {
    const { entityType, initCellX: x, initCellY: y, dimX, dimY, objectLayerItemIds = [] } = entity;
    if (!PLACEABLE_TYPES.has(entityType))
      add('blocker', `${named(index)}: no map places a ${entityType}`, refOf(entity));
    if (![x, y].every(Number.isInteger) || ![dimX, dimY].every((side) => Number.isInteger(side) && side > 0))
      add('blocker', `${named(index)} has no valid cell or footprint`, refOf(entity));
    if (objectLayerItemIds.length === 0)
      add(
        'blocker',
        `${named(index)} is unassigned: it carries no item. Assign one in the Map Studio, or remove it`,
        refOf(entity),
      );
    if (isFloor(entity) && (x < 0 || y < 0 || x >= grid.gridX || y >= grid.gridY))
      add('blocker', `${named(index)} starts outside the grid`, refOf(entity));
  });
  for (const { index, other, reason } of overlapsOf(grid, entities, anchors).invalid)
    add(
      'blocker',
      other === null ? `${named(index)}: ${reason}` : `${named(index)} and ${named(other)} overlap: ${reason}`,
      refOf(entities[index]),
    );
  for (const { key, name, count, placed } of requirements)
    if (placed < count) add('warning', `${name}: ${placed} of ${count} placed`, key);
  for (const anchor of freeAnchors(grid, entities, anchors))
    add('warning', `No portal stands at the anchor (${anchor.cellX}, ${anchor.cellY}) of ${anchor.ref}`, anchor.ref);
  for (const { cellX, cellY } of unreachablePoints(grid, entities, anchors))
    add('blocker', `No walkable route reaches (${cellX}, ${cellY})`, `cell@${cellX},${cellY}`);
  return findings;
}
