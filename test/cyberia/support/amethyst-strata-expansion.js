'use strict';

/**
 * @module test/cyberia/support/amethyst-strata-expansion
 * @description The five maps of the amethyst-strata-expansion saga as its content defines them: each
 * composition, the stored placements of the four maps the instance backup holds (the-bloom-apex is a
 * saga draft map with none), the content entities the compositions name, the instance topology, a
 * content index of the map definitions, the floors and portals of their biomes and the item types of
 * every composed item, and the item types the catalog binds to the other stored placements. `amethyst-strata-expansion.json` is a snapshot of the cyberia-content checkout.
 */

import { readFileSync } from 'node:fs';
import { entityKey } from '../../../src/client/components/cyberia/MapPlacementCyberia.js';

const snapshot = JSON.parse(readFileSync(new URL('./amethyst-strata-expansion.json', import.meta.url)));

/** The map codes of the saga. */
export const AMETHYST_MAPS = Object.freeze(Object.keys(snapshot.maps));

/** The instance of the saga: its map codes, portals and player spawn. */
export const AMETHYST_INSTANCE = snapshot.instance;

/** The saga that defines the maps. */
export const AMETHYST_SAGA = AMETHYST_INSTANCE.code;

/** The content index of the maps: their definitions, the floors and portals of their biomes, the labels and the entities. */
export const AMETHYST_CONTEXT = Object.freeze({
  definitions: snapshot.definitions,
  labels: snapshot.labels,
  entities: snapshot.entities,
  sources: Object.fromEntries(Object.keys(snapshot.maps).map((code) => [`map.${code}`, AMETHYST_SAGA])),
});

/** The item type of an item id in the content index, empty when no definition gives one. */
export const itemTypeOf = (itemId) => snapshot.definitions[snapshot.labels[itemId]]?.objectLayer?.itemType ?? '';

/** The item type the catalog binds to an item id: the content index, else the object layer of a stored placement. */
export const catalogTypeOf = (itemId) => itemTypeOf(itemId) || (snapshot.catalog[itemId] ?? '');

/** The stored map of a code, `{ gridX, gridY, entities }`, or null for a saga draft map or another map. */
export function storedMap(code) {
  const stored = snapshot.maps[code]?.stored;
  if (!stored) return null;
  return {
    gridX: stored.gridX,
    gridY: stored.gridY,
    entities: stored.entities.map(([entityType, items, initCellX, initCellY, dimX, dimY]) => ({
      entityType,
      objectLayerItemIds: items.split(','),
      initCellX,
      initCellY,
      dimX,
      dimY,
    })),
  };
}

/** The composition of a map: each entry with its definition id, role, entity, key and count. */
export const compositionOf = (code) =>
  snapshot.maps[code].composition.map(({ entity: id, count }) => {
    const entity = snapshot.entities[id];
    return { id, name: id, role: id.slice(0, id.indexOf('.')), key: entityKey(entity), entity, count };
  });
