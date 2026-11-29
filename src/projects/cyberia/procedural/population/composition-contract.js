/**
 * The composition contract of a map: what its composition and its placements must hold for the
 * automatic population run to process it, checked without placing anything. The run takes the floor
 * and the portal item of a map here; the Saga Engine checks each map of a candidate revision with the
 * same rules before the approval. A composition entry names an entity: an entity type and the items
 * it carries.
 *
 * @module src/projects/cyberia/procedural/population/composition-contract.js
 * @namespace CyberiaCompositionContract
 */
import {
  ENTITY_TYPES,
  ENTITY_TYPE_TO_ITEM_TYPES,
} from '../../../../client/components/cyberia/SharedDefaultsCyberia.js';
import { PLACEABLE_TYPES, PORTAL_MINIMUM } from './placement-planner.js';

/**
 * The roles every composition fills: the floor the Map Fill covers the grid with, and the portal item
 * the portals pass places. Each is an entity type.
 * @constant {ReadonlyArray<string>}
 * @memberof CyberiaCompositionContract
 */
export const MANDATORY_ROLES = Object.freeze([ENTITY_TYPES.floor, ENTITY_TYPES.portal]);

/** The first composition entry of an entity type, or null. */
const entryOf = (composition, entityType) =>
  composition.find(({ entity }) => entity?.entityType === entityType) ?? null;

/**
 * The floor of the Map Fill: the first floor entry of the composition, else the one floor item of the
 * population. Null with the reason when there is none or the choice is not clear.
 * @param {Array<{name:string,entity:Object}>} composition
 * @param {Array<{itemId:string,stage:string}>} targets - The targets of the population.
 * @returns {{entity:Object,source:string}|{problem:string}}
 * @memberof CyberiaCompositionContract
 */
export function floorOf(composition, targets) {
  const entry = entryOf(composition, ENTITY_TYPES.floor);
  if (entry) return { entity: entry.entity, source: `the composition entry ${entry.name}` };
  const floors = targets.filter(({ stage }) => stage === 'floor');
  if (floors.length === 1)
    return {
      entity: { entityType: ENTITY_TYPES.floor, objectLayerItemIds: [floors[0].itemId] },
      source: 'the one floor item',
    };
  return {
    problem:
      floors.length === 0
        ? 'The population has no floor item and the foundation names no floor: add a floor item, then resume'
        : `The foundation names no floor and the population has ${floors.length} floor items: remove the ones the fill must not use, then resume`,
  };
}

/**
 * The portal item of a map whose composition names no portal: the one its placements hold, else the
 * portal item of the population with the first item id. Null when the map names none.
 * @param {Object[]} entities - The placements of the map.
 * @param {Array<{itemId:string,itemType:string}>} targets - The targets of the population.
 * @returns {string[]|null}
 * @memberof CyberiaCompositionContract
 */
export function portalItemsOf(entities, targets) {
  const placed = entities.find(({ entityType }) => entityType === ENTITY_TYPES.portal);
  if (placed) return placed.objectLayerItemIds;
  const portal = targets
    .filter(({ itemType }) => ENTITY_TYPE_TO_ITEM_TYPES[ENTITY_TYPES.portal].includes(itemType))
    .map(({ itemId }) => itemId)
    .sort()[0];
  return portal ? [portal] : null;
}

/**
 * What stops the automatic population run from processing the composition of a map, each problem
 * with its rule, the entry, role or anchor it names, and why:
 *
 * | rule        | the problem                                                                          |
 * | ----------- | ------------------------------------------------------------------------------------ |
 * | `entity`    | an entry names no entity definition                                                  |
 * | `count`     | an entry asks for less than one                                                      |
 * | `placement` | the population places no entity of its type: no placement default sizes it           |
 * | `item`      | an item has no item type, so nothing draws it, not even the primitive fallback; or its entity type does not carry that item type |
 * | `role`      | no valid entry is a floor; or neither a valid entry nor a placement is a portal      |
 * | `anchor`    | a topology anchor lies outside the grid                                              |
 *
 * A `role` problem names the entity type it lacks (`role`). The composition needs the floor itself:
 * a floor the map holds or a population adds does not fill it. Several valid floors are fine.
 * @param {Object} params
 * @param {Array<{id:string,count:number,entity:{entityType:string,objectLayerItemIds:string[]}|null}>} params.composition
 *   - Each entry, its entity null when its id names no entity definition.
 * @param {Object[]} params.entities - The placements the map holds now.
 * @param {(itemId:string) => string} params.itemTypeOf - The item type of an item id, empty when no definition gives one.
 * @param {{gridX:number,gridY:number}} params.grid - The grid the population starts from.
 * @param {Array<{cellX:number,cellY:number,ref:string}>} params.anchors - The topology anchors of the map.
 * @returns {Array<{rule:string,ref:string,message:string,role?:string}>} Empty when the run can process it.
 * @memberof CyberiaCompositionContract
 */
export function compositionProblems({ composition, entities, itemTypeOf, grid, anchors }) {
  const problems = [];
  const add = (rule, ref, message, extra = {}) => problems.push({ rule, ref, message, ...extra });
  const valid = [];
  for (const { id, count, entity } of composition) {
    if (!entity) {
      add('entity', id, `${id} names no entity definition`);
      continue;
    }
    const before = problems.length;
    if (!Number.isInteger(count) || count < 1)
      add('count', id, `${id} asks for ${count}: a count is a whole number from 1`);
    if (!PLACEABLE_TYPES.has(entity.entityType))
      add(
        'placement',
        id,
        `${id} is a ${entity.entityType}: the population places none, and no placement default sizes it`,
      );
    if (entity.objectLayerItemIds.length === 0) add('item', id, `${id} carries no item: nothing draws it`);
    for (const itemId of entity.objectLayerItemIds) {
      const itemType = itemTypeOf(itemId);
      if (!itemType)
        add(
          'item',
          id,
          `${itemId} of ${id} has no item type: no definition gives it one, so not even the primitive fallback draws it`,
        );
      else if (!ENTITY_TYPE_TO_ITEM_TYPES[entity.entityType]?.includes(itemType))
        add('item', id, `A ${entity.entityType} carries ${itemId}, a ${itemType} item it does not take`);
    }
    if (problems.length === before) valid.push({ id, entity });
  }
  if (!entryOf(valid, ENTITY_TYPES.floor))
    add(
      'role',
      ENTITY_TYPES.floor,
      'The composition names no valid floor entity: the Map Fill has no floor to cover the grid with',
      {
        role: ENTITY_TYPES.floor,
      },
    );
  if (!entryOf(valid, ENTITY_TYPES.portal) && !portalItemsOf(entities, []))
    add(
      'role',
      ENTITY_TYPES.portal,
      `Neither the composition nor the map names a valid portal: the population cannot place the ${PORTAL_MINIMUM} portals every map holds`,
      { role: ENTITY_TYPES.portal },
    );
  for (const { cellX, cellY, ref } of anchors)
    if (cellX < 0 || cellY < 0 || cellX >= grid.gridX || cellY >= grid.gridY)
      add(
        'anchor',
        ref,
        `The anchor of ${ref} at (${cellX}, ${cellY}) lies outside the ${grid.gridX} × ${grid.gridY} grid`,
      );
  return problems;
}
