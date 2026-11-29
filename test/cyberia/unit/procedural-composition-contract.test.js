import { describe, it, expect } from 'vitest';
import {
  MANDATORY_ROLES,
  compositionProblems,
  floorOf,
  portalItemsOf,
} from '../../../src/projects/cyberia/procedural/population/composition-contract.js';
import { MAP_MINIMUM } from '../../../src/projects/cyberia/procedural/population/placement-planner.js';
import { anchorsOf } from '../../../src/projects/cyberia/procedural/population/auto-run.js';
import { compositionAudit } from '../../../src/projects/cyberia/saga/saga-coverage.js';
import {
  compositionRepairs,
  withCompositionRepairs,
} from '../../../src/projects/cyberia/saga/saga-auto-run-planner.js';
import {
  AMETHYST_CONTEXT,
  AMETHYST_INSTANCE,
  AMETHYST_MAPS,
  AMETHYST_SAGA,
  itemTypeOf,
  storedMap,
} from '../support/amethyst-strata-expansion.js';

const VIOLET_FLOORS = [
  'floor.array-plating',
  'floor.array-plating-mossed',
  'floor.array-plating-overgrown',
  'floor.violet-undergrowth',
  'floor.violet-undergrowth-dense',
];
/**
 * knot-junction-thicket as the approved revision 3 of the failing run composed it: a map of the
 * Violet Strata with growth knots, veinwood, a gate and wardens, and no floor.
 */
const THICKET = Object.freeze({
  id: 'map.knot-junction-thicket',
  name: 'Knot Junction Thicket',
  biome: 'biome.violet-strata',
  composition: [
    { entity: 'vegetation.violet-growth-knot', count: 6 },
    { entity: 'tree.veinwood', count: 4 },
    { entity: 'portal.violet-gate', count: 1 },
    { entity: 'character.elara-voss-kalu', count: 2 },
  ],
});
/** The content index of the saga with more definitions over it. */
const contextWith = (...definitions) => ({
  ...AMETHYST_CONTEXT,
  definitions: {
    ...AMETHYST_CONTEXT.definitions,
    ...Object.fromEntries(definitions.map((entry) => [entry.id, entry])),
  },
  sources: {
    ...AMETHYST_CONTEXT.sources,
    ...Object.fromEntries(definitions.map(({ id }) => [id, AMETHYST_SAGA])),
  },
});
const anchorsFor = (code) => anchorsOf(new Map([[AMETHYST_INSTANCE.code, AMETHYST_INSTANCE]]), code);
/** The audit of a map of the saga, as the composition gate of the Saga Engine runs it. */
const audit = (mapCode, context = AMETHYST_CONTEXT) => {
  const stored = storedMap(mapCode) ?? { gridX: 0, gridY: 0, entities: [] };
  return compositionAudit({
    mapCode,
    context,
    entities: stored.entities,
    itemTypeOf,
    grid: { gridX: Math.max(stored.gridX, MAP_MINIMUM.gridX), gridY: Math.max(stored.gridY, MAP_MINIMUM.gridY) },
    anchors: anchorsFor(mapCode),
  });
};
const entry = (id, count, entity) => ({ id, count, entity });
const contract = (composition, { entities = [], anchors = [], types = itemTypeOf } = {}) =>
  compositionProblems({ composition, entities, itemTypeOf: types, grid: { gridX: 64, gridY: 64 }, anchors });
const rules = (problems) => problems.map(({ rule, ref }) => `${rule}:${ref}`);
const FLOOR = { entityType: 'floor', objectLayerItemIds: ['violet-undergrowth'] };
const GATE = { entityType: 'portal', objectLayerItemIds: ['violet-gate'] };

describe('the composition contract of a map', () => {
  it('holds for each map of amethyst-strata-expansion, with its floors, portals, NPCs, resources and obstacles', () => {
    for (const mapCode of AMETHYST_MAPS) expect(audit(mapCode).problems, mapCode).toEqual([]);
    expect(audit('sap-logic-array').roles).toMatchObject({ floor: 7, obstacle: 15, portal: 2, bot: 4 });
  });

  it('takes a floor and a portal as its mandatory roles', () => {
    expect(MANDATORY_ROLES).toEqual(['floor', 'portal']);
  });

  it('asks the composition itself for a floor: a floor of the map or of the population does not fill it', () => {
    const { entities } = storedMap('amethyst-foliage-expanse');
    expect(rules(contract([entry('portal.violet-gate', 1, GATE)], { entities }))).toEqual(['role:floor']);
    expect(floorOf([], [{ itemId: 'violet-undergrowth', stage: 'floor' }])).toMatchObject({
      source: 'the one floor item',
    });
  });

  it('refuses an entry that names no entity, a count under one, and a type the population does not place', () => {
    const problems = contract([
      entry('floor.missing', 1, null),
      entry('floor.violet-undergrowth', 0, FLOOR),
      entry('player.hero', 1, { entityType: 'player', objectLayerItemIds: ['elara-voss-kalu'] }),
      entry('portal.violet-gate', 1, GATE),
    ]);
    expect(rules(problems)).toEqual([
      'entity:floor.missing',
      'count:floor.violet-undergrowth',
      'placement:player.hero',
      'role:floor',
    ]);
  });

  it('refuses a floor entry whose item is not a floor, and an item no definition types', () => {
    const problems = contract([
      entry('floor.knot', 1, { entityType: 'floor', objectLayerItemIds: ['violet-growth-knot'] }),
      entry('portal.violet-gate', 1, { entityType: 'portal', objectLayerItemIds: ['violet-gate', 'unknown-gate'] }),
    ]);
    expect(problems.map(({ message }) => message)).toEqual([
      'A floor carries violet-growth-knot, a obstacle item it does not take',
      'unknown-gate of portal.violet-gate has no item type: no definition gives it one, so not even the primitive fallback draws it',
      'The composition names no valid floor entity: the Map Fill has no floor to cover the grid with',
      'Neither the composition nor the map names a valid portal: the population cannot place the 2 portals every map holds',
    ]);
  });

  it('accepts several valid floors, and a portal the map already places', () => {
    const portals = storedMap('amethyst-foliage-expanse').entities.filter(({ entityType }) => entityType === 'portal');
    expect(portalItemsOf(portals, [])).toEqual(['amethyst-grass-portal']);
    expect(
      contract(
        [
          entry('floor.violet-undergrowth', 1, FLOOR),
          entry('floor.violet-undergrowth-dense', 3, {
            entityType: 'floor',
            objectLayerItemIds: ['violet-undergrowth-dense'],
          }),
        ],
        { entities: portals },
      ),
    ).toEqual([]);
  });

  it('refuses a topology anchor outside the grid', () => {
    const anchors = [{ cellX: 70, cellY: 2, ref: 'amethyst-strata-expansion: portal to verdant-buffer-zone' }];
    expect(
      contract([entry('floor.violet-undergrowth', 1, FLOOR), entry('portal.violet-gate', 1, GATE)], { anchors }),
    ).toEqual([
      {
        rule: 'anchor',
        ref: anchors[0].ref,
        message: `The anchor of ${anchors[0].ref} at (70, 2) lies outside the 64 × 64 grid`,
      },
    ]);
  });
});

describe('the composition audit of a saga map', () => {
  it('finds that knot-junction-thicket has no floor, and that its biome has five to choose from', () => {
    const { problems, roles } = audit('knot-junction-thicket', contextWith(THICKET));
    expect(roles).toEqual({ obstacle: 6, static: 4, portal: 1, bot: 2 });
    expect(problems).toEqual([expect.objectContaining({ rule: 'role', role: 'floor', candidates: VIOLET_FLOORS })]);
  });

  it('names no candidate for a map with no biome, or a biome with no floor', () => {
    const lost = { ...THICKET, id: 'map.lost-thicket', biome: undefined };
    const barren = { ...THICKET, id: 'map.barren-thicket', biome: 'biome.ash-wastes' };
    expect(audit('lost-thicket', contextWith(lost)).problems[0].candidates).toEqual([]);
    expect(audit('barren-thicket', contextWith(barren)).problems[0].candidates).toEqual([]);
  });

  it('repairs a map whose biome has one floor, then the full audit passes; a choice of several stays for a human', () => {
    const outpost = {
      id: 'map.frontier-camp',
      name: 'Frontier Camp',
      biome: 'biome.frontier-grassland',
      composition: [
        { entity: 'portal.breach-gate', count: 1 },
        { entity: 'character.drifter', count: 2 },
      ],
    };
    const context = contextWith(outpost, THICKET);
    const report = {
      compositions: ['frontier-camp', 'knot-junction-thicket'].map((mapCode) => ({
        ...audit(mapCode, context),
        own: true,
      })),
    };
    const repairs = compositionRepairs(report);
    expect(repairs).toEqual([{ mapCode: 'frontier-camp', role: 'floor', entity: 'floor.frontier-grass' }]);
    const pkg = { saga: { code: AMETHYST_SAGA }, definitions: [outpost, THICKET] };
    const repaired = withCompositionRepairs(pkg, repairs);
    expect(repaired.definitions[0].composition.at(-1)).toEqual({ entity: 'floor.frontier-grass', count: 1 });
    expect(withCompositionRepairs(repaired, repairs)).toEqual(repaired);
    const again = contextWith(...repaired.definitions);
    expect(audit('frontier-camp', again).problems).toEqual([]);
    expect(audit('knot-junction-thicket', again).problems).toHaveLength(1);
  });

  it('repairs no map the saga does not own', () => {
    const report = {
      compositions: [
        {
          ...audit(
            'frontier-camp',
            contextWith({ ...THICKET, id: 'map.frontier-camp', biome: 'biome.frontier-grassland' }),
          ),
          own: false,
        },
      ],
    };
    expect(compositionRepairs(report)).toEqual([]);
  });

  it('passes all six maps once knot-junction-thicket takes a floor of its biome', () => {
    const repaired = {
      ...THICKET,
      composition: [...THICKET.composition, { entity: 'floor.violet-undergrowth', count: 1 }],
    };
    const context = contextWith(repaired);
    for (const mapCode of [...AMETHYST_MAPS, 'knot-junction-thicket'])
      expect(audit(mapCode, context).problems, mapCode).toEqual([]);
  });
});
