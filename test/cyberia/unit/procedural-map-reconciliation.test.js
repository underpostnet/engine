import { describe, it, expect } from 'vitest';
import {
  MAP_MINIMUM,
  compositionFindings,
  footprintOf,
  missingTiles,
  overlapsOf,
  planPlacements,
  reconcile,
  reconcileFloors,
  unreachablePoints,
} from '../../../src/projects/cyberia/procedural/population/placement-planner.js';
import { anchorsOf } from '../../../src/projects/cyberia/procedural/population/auto-run.js';
import { mapIntegrity } from '../../../src/projects/cyberia/procedural/population/map-integrity.js';
import { entityKey } from '../../../src/client/components/cyberia/MapPlacementCyberia.js';
import {
  AMETHYST_INSTANCE,
  AMETHYST_MAPS,
  catalogTypeOf,
  compositionOf,
  storedMap,
} from '../support/amethyst-strata-expansion.js';

const SEED = 41;
const anchorsFor = (code) => anchorsOf(new Map([[AMETHYST_INSTANCE.code, AMETHYST_INSTANCE]]), code);
const requirementsFor = (code, entities) =>
  compositionOf(code).map((entry) => ({ ...entry, footprint: footprintOf(entry.entity, entities) }));
const countOf = (entities, key) => entities.filter((entity) => entityKey(entity) === key).length;
const cellOf = ({ initCellX, initCellY }) => `${initCellX},${initCellY}`;
const outcomes = (changes) =>
  changes.reduce((sum, { outcome }) => ({ ...sum, [outcome]: (sum[outcome] ?? 0) + 1 }), {});
const entity = (entityType, items, initCellX, initCellY, dimX = 1, dimY = 1) => ({
  entityType,
  objectLayerItemIds: items,
  initCellX,
  initCellY,
  dimX,
  dimY,
});

/**
 * What the automatic run does to a map with the planner, step by step: the reconciliation, the Map
 * Fill of the first floor entry with the floor reconciliation, then every placement pass.
 */
function populate({ code, grid, entities, provenance }) {
  const anchors = anchorsFor(code);
  const reconciled = reconcile({
    grid,
    entities,
    provenance,
    requirements: requirementsFor(code, entities),
    anchors,
    seed: SEED,
    minimum: MAP_MINIMUM,
  });
  const floor = compositionOf(code).find(({ entity: own }) => own.entityType === 'floor');
  const footprint = footprintOf(floor.entity, reconciled.entities);
  const tiles = missingTiles(reconciled.grid, footprint, reconciled.entities).map((origin) => ({
    ...entity('floor', [...floor.entity.objectLayerItemIds], origin.initCellX, origin.initCellY),
    dimX: footprint.dimX,
    dimY: footprint.dimY,
  }));
  const floored = [...tiles.map(() => 'generated'), ...reconciled.provenance];
  const floors = reconcileFloors({
    entities: [...tiles, ...reconciled.entities],
    provenance: floored,
    requirements: compositionOf(code),
    seed: SEED,
  });
  const { placements, unplaced } = planPlacements({
    grid: reconciled.grid,
    entities: floors.entities,
    requirements: requirementsFor(code, floors.entities),
    anchors,
    seed: SEED,
  });
  return {
    reconciled,
    floors,
    tiles,
    placements,
    unplaced,
    anchors,
    grid: reconciled.grid,
    entities: [...floors.entities, ...placements],
    provenance: [...floored, ...placements.map(() => 'generated')],
  };
}

/** A stored map as a new population drafts it: every placement on the live map. */
const fromStore = (code) => {
  const { gridX, gridY, entities } = storedMap(code);
  return { code, grid: { gridX, gridY }, entities, provenance: entities.map(() => 'stored') };
};

/** The blockers of the composition audit of a populated map. */
const blockersOf = (code, { grid, entities, anchors }) =>
  compositionFindings({
    grid,
    entities,
    requirements: compositionOf(code).map((entry) => ({ ...entry, placed: countOf(entities, entry.key) })),
    anchors,
  }).filter(({ level }) => level === 'blocker');

/** Whether the composition of a map is met: each entry places at least what it asks for. */
const unmet = (code, entities) =>
  compositionOf(code)
    .filter(({ key, count }) => countOf(entities, key) < count)
    .map(({ name }) => name);

describe('the dimensions of a saga map', () => {
  const sized = (gridX, gridY) =>
    reconcile({
      grid: { gridX, gridY },
      entities: [],
      provenance: [],
      requirements: [],
      anchors: [],
      seed: SEED,
      minimum: MAP_MINIMUM,
    }).grid;

  it('grows each side under 64 to 64, and never shrinks a side', () => {
    expect(
      [
        [16, 16],
        [32, 48],
        [80, 50],
        [64, 70],
        [100, 64],
        [120, 100],
      ].map(([gridX, gridY]) => sized(gridX, gridY)),
    ).toEqual([
      { gridX: 64, gridY: 64 },
      { gridX: 64, gridY: 64 },
      { gridX: 80, gridY: 64 },
      { gridX: 64, gridY: 70 },
      { gridX: 100, gridY: 64 },
      { gridX: 120, gridY: 100 },
    ]);
  });

  it('keeps the cell size, every coordinate and every anchor when it grows', () => {
    const { entities } = storedMap('athel-ferrum-outpost');
    const inside = entities.filter(({ initCellX, initCellY }) => initCellX < 32 && initCellY < 48);
    const grid = { gridX: 32, gridY: 48, cellWidth: 10, cellHeight: 10 };
    const result = reconcile({
      grid,
      entities: inside,
      provenance: inside.map(() => 'stored'),
      requirements: [],
      anchors: anchorsFor('athel-ferrum-outpost'),
      seed: SEED,
      minimum: MAP_MINIMUM,
    });
    expect(result.grid).toEqual({ gridX: 64, gridY: 64, cellWidth: 10, cellHeight: 10 });
    expect(result.resizes).toEqual([
      {
        from: { gridX: 32, gridY: 48 },
        to: { gridX: 64, gridY: 64 },
        reason: 'A saga map holds at least 64 × 64 cells',
      },
    ]);
    expect(result.entities.map(cellOf)).toEqual(inside.map(cellOf));
    expect(unreachablePoints(result.grid, result.entities, anchorsFor('athel-ferrum-outpost'))).toEqual([]);
  });

  it('grows a dense map in rounds until its composition fits, the same way for the same seed', () => {
    const grove = { entityType: 'static', objectLayerItemIds: ['veinwood'] };
    const requirements = [
      {
        key: 'static|veinwood',
        name: 'Veinwood',
        role: 'tree',
        entity: grove,
        count: 300,
        footprint: { dimX: 3, dimY: 3 },
      },
    ];
    const grow = () =>
      reconcile({
        grid: { gridX: 64, gridY: 64 },
        entities: [],
        provenance: [],
        requirements,
        anchors: [],
        seed: SEED,
        minimum: MAP_MINIMUM,
      });
    const first = grow();
    expect(first.capacity).toMatchObject({ fits: true, free: 64 * 64 });
    expect(first.capacity.missing).toBeGreaterThan(0);
    expect(first.resizes.at(-1).reason).toBe(
      `The composition misses ${first.capacity.missing} entities the grid has no room for`,
    );
    expect(first.grid.gridX * first.grid.gridY).toBeGreaterThan(64 * 64);
    expect(first.grid).toEqual(grow().grid);
    const { placements, unplaced } = planPlacements({
      grid: first.grid,
      entities: [],
      requirements,
      anchors: [],
      seed: SEED,
    });
    expect(unplaced.map(({ key }) => key)).toEqual(['portal']);
    expect(placements.filter((placed) => entityKey(placed) === 'static|veinwood')).toHaveLength(300);
  });

  it('keeps the portal anchors of the topology where they are and reachable after growth', () => {
    const populated = populate({ ...fromStore('sap-logic-array') });
    expect(populated.grid).toMatchObject({ gridX: 65, gridY: 65 });
    for (const { cellX, cellY } of populated.anchors.filter(({ kind }) => kind === 'portal'))
      expect(
        populated.entities.some(
          ({ entityType, initCellX, initCellY }) =>
            entityType === 'portal' && initCellX === cellX && initCellY === cellY,
        ),
      ).toBe(true);
    expect(unreachablePoints(populated.grid, populated.entities, populated.anchors)).toEqual([]);
  });
});

describe('amethyst-foliage-expanse', () => {
  const map = fromStore('amethyst-foliage-expanse');
  const populated = populate(map);

  it('rebinds its two amethyst-grass-portal placements to violet-gate on their cells, and adds no portal', () => {
    const portals = (entities) => entities.filter(({ entityType }) => entityType === 'portal');
    expect(portals(map.entities).map(({ objectLayerItemIds }) => objectLayerItemIds)).toEqual([
      ['amethyst-grass-portal'],
      ['amethyst-grass-portal'],
    ]);
    expect(portals(populated.entities).map((portal) => [portal.objectLayerItemIds, cellOf(portal)])).toEqual(
      portals(map.entities).map((portal) => [['violet-gate'], cellOf(portal)]),
    );
    expect(populated.placements.filter(({ entityType }) => entityType === 'portal')).toEqual([]);
    expect(populated.reconciled.changes.filter(({ from }) => from.key === 'portal|amethyst-grass-portal')).toEqual([
      expect.objectContaining({ outcome: 'rebound', provenance: 'stored', review: true }),
      expect.objectContaining({ outcome: 'rebound', provenance: 'stored', review: true }),
    ]);
  });

  it('meets its composition, the dense undergrowth too, with no invalid overlap', () => {
    expect(unmet('amethyst-foliage-expanse', populated.entities)).toEqual([]);
    expect(countOf(populated.entities, 'floor|violet-undergrowth-dense')).toBe(1);
    expect(populated.unplaced).toEqual([]);
    expect(overlapsOf(populated.grid, populated.entities, populated.anchors).invalid).toEqual([]);
    expect(blockersOf('amethyst-foliage-expanse', populated)).toEqual([]);
  });

  it('reuses its placements before it adds any, and keeps the item of each tree whose role it cannot tell', () => {
    const entries = Object.fromEntries(populated.reconciled.entries.map(({ name, ...entry }) => [name, entry]));
    expect(entries['portal.violet-gate']).toMatchObject({ before: 0, rebound: 2, missing: 0 });
    expect(entries['character.elara-voss-kalu']).toMatchObject({ before: 25, kept: 5, retained: 20, missing: 0 });
    expect(entries['tree.veinwood']).toMatchObject({ before: 0, rebound: 0, missing: 10 });
    expect(entries['vegetation.violet-growth-knot']).toMatchObject({ before: 0, missing: 6 });
    expect(countOf(populated.entities, 'static|amethyst-tree-alpha')).toBe(
      countOf(map.entities, 'static|amethyst-tree-alpha'),
    );
    expect(populated.placements.map(entityKey).sort()).toEqual([
      ...Array(6).fill('obstacle|violet-growth-knot'),
      ...Array(10).fill('static|veinwood'),
    ]);
  });

  it('keeps the cell, footprint and fields of each placement it rebinds', () => {
    for (const { from, to } of populated.reconciled.changes.filter(({ outcome }) => outcome === 'rebound')) {
      const before = map.entities.find(
        (own) => entityKey(own) === from.key && cellOf(own) === `${from.cellX},${from.cellY}`,
      );
      const after = populated.entities.find(
        (own) => entityKey(own) === to.key && cellOf(own) === `${to.cellX},${to.cellY}`,
      );
      expect({ ...after, objectLayerItemIds: before.objectLayerItemIds }).toEqual(before);
    }
  });

  it('reconciles a reconciled map to itself', () => {
    const again = populate({ code: 'amethyst-foliage-expanse', ...populated });
    expect(again.reconciled.changes).toEqual([]);
    expect(again.reconciled.resizes).toEqual([]);
    expect(again.floors.changes).toEqual([]);
    expect(again.tiles).toEqual([]);
    expect(again.placements).toEqual([]);
    expect(again.entities).toEqual(populated.entities);
  });
});

describe('sap-logic-array', () => {
  const map = fromStore('sap-logic-array');
  const populated = populate(map);

  it('had four walls past the edge of its grid and cells with no floor, and no route it cannot walk', () => {
    const messages = blockersOf('sap-logic-array', { ...map, anchors: anchorsFor('sap-logic-array') }).map(
      ({ message }) => message,
    );
    expect(messages.filter((message) => message.endsWith('its footprint runs past the grid'))).toHaveLength(4);
    expect(messages).toContain('160 of 4096 cells have no floor');
    expect(messages.filter((message) => message.startsWith('No walkable route'))).toEqual([]);
  });

  it('grows its grid to hold those human walls, and moves none', () => {
    expect(populated.grid).toMatchObject({ gridX: 65, gridY: 65 });
    expect(populated.reconciled.changes.filter(({ outcome }) => outcome === 'relocated')).toEqual([]);
    expect(populated.reconciled.overlaps).toMatchObject({ resolved: 4, invalid: 0 });
  });

  it('never turns a human wall into a plant: walls whose role it cannot tell keep their items', () => {
    const walls = (entities) =>
      entities.filter(({ objectLayerItemIds }) => objectLayerItemIds[0].startsWith('sap-logic-array-wall'));
    expect(walls(populated.entities).map(cellOf)).toEqual(walls(map.entities).map(cellOf));
    expect(populated.reconciled.changes.filter(({ from }) => from.key.startsWith('obstacle|'))).toEqual([]);
  });

  it('adds what it still misses beside the walls it keeps', () => {
    const entries = Object.fromEntries(populated.reconciled.entries.map(({ name, ...entry }) => [name, entry]));
    expect(entries['structure.array-wall']).toMatchObject({ rebound: 0, missing: 6 });
    expect(entries['vegetation.violet-growth-knot']).toMatchObject({ rebound: 0, missing: 3 });
    expect(entries['character.knot-node-terminal']).toMatchObject({ kept: 1, retained: 2, missing: 0 });
    const missing = populated.reconciled.entries.reduce((sum, entry) => sum + entry.missing, 0);
    expect(populated.placements).toHaveLength(missing);
    expect(unmet('sap-logic-array', populated.entities)).toEqual([]);
  });

  it('rebinds an extra of a known role to a missing entry of the same role', () => {
    const extra = entity('obstacle', ['array-wall'], 40, 40, 3, 3);
    const requirements = requirementsFor('sap-logic-array', map.entities);
    const result = reconcile({
      grid: map.grid,
      entities: [
        ...map.entities,
        ...Array(6)
          .fill(null)
          .map((_, at) => entity('obstacle', ['array-wall'], 4 + at * 4, 4, 3, 3)),
        extra,
      ],
      provenance: [...map.provenance, ...Array(7).fill('stored')],
      requirements,
      anchors: anchorsFor('sap-logic-array'),
      seed: SEED,
      minimum: MAP_MINIMUM,
    });
    expect(result.changes.find(({ from }) => from.cellX === 40 && from.cellY === 40)).toMatchObject({
      outcome: 'rebound',
      from: { key: 'obstacle|array-wall' },
      to: { key: expect.stringMatching(/^obstacle\|array-wall-(worn|crown)$/) },
    });
  });

  it('passes the composition and runtime placement audit', () => {
    expect(blockersOf('sap-logic-array', populated)).toEqual([]);
    expect(overlapsOf(populated.grid, populated.entities, populated.anchors).invalid).toEqual([]);
  });

  it('moves a placement an earlier run made off a wall, to the nearest valid cell, and keeps the wall', () => {
    const wall = map.entities.find(
      ({ entityType, initCellX, initCellY }) => entityType === 'obstacle' && initCellX === 30 && initCellY === 40,
    );
    const stray = entity('bot', ['elara-voss-kalu'], 31, 41, 2, 2);
    const result = reconcile({
      grid: map.grid,
      entities: [...map.entities, stray],
      provenance: [...map.provenance, 'generated'],
      requirements: requirementsFor('sap-logic-array', map.entities),
      anchors: anchorsFor('sap-logic-array'),
      seed: SEED,
      minimum: MAP_MINIMUM,
    });
    expect(result.entities.filter((own) => cellOf(own) === '30,40' && own.entityType === 'obstacle')).toEqual([
      expect.objectContaining({ dimX: wall.dimX, dimY: wall.dimY }),
    ]);
    const moved = result.changes.find(({ outcome }) => outcome === 'relocated');
    expect(moved).toMatchObject({
      provenance: 'generated',
      review: false,
      from: { key: 'bot|elara-voss-kalu', cellX: 31, cellY: 41 },
    });
    expect(moved.reason).toContain('an obstacle blocks an entity a player reaches');
    expect(overlapsOf(result.grid, result.entities, anchorsFor('sap-logic-array')).invalid).toEqual([]);
  });
});

describe('verdant-buffer-zone', () => {
  const populated = populate(fromStore('verdant-buffer-zone'));

  it('keeps its three violet gates and places what its composition misses', () => {
    const entries = Object.fromEntries(populated.reconciled.entries.map(({ name, ...entry }) => [name, entry]));
    expect(entries['portal.violet-gate']).toMatchObject({ kept: 2, retained: 1, missing: 0 });
    expect(populated.floors.entries).toContainEqual(
      expect.objectContaining({ name: 'floor.violet-undergrowth-dense', before: 0, after: 3 }),
    );
    expect(outcomes(populated.reconciled.changes)).toEqual({});
    expect(populated.grid).toMatchObject({ gridX: 128, gridY: 64 });
    expect(unmet('verdant-buffer-zone', populated.entities)).toEqual([]);
    expect(blockersOf('verdant-buffer-zone', populated)).toEqual([]);
  });
});

describe('athel-ferrum-outpost', () => {
  const populated = populate(fromStore('athel-ferrum-outpost'));

  it('keeps its gates, characters and buildings: only rustbark and goldcrown are new', () => {
    expect(populated.reconciled.changes).toEqual([]);
    expect(populated.floors.changes).toEqual([]);
    expect(populated.placements.map(entityKey).sort()).toEqual([
      ...Array(2).fill('resource|goldcrown'),
      ...Array(4).fill('resource|rustbark'),
    ]);
    expect(blockersOf('athel-ferrum-outpost', populated)).toEqual([]);
  });
});

describe('the-bloom-apex', () => {
  const first = populate({ code: 'the-bloom-apex', grid: { gridX: 16, gridY: 16 }, entities: [], provenance: [] });

  it('starts a new saga map at 64 × 64 and places its composition', () => {
    expect(first.grid).toEqual({ gridX: 64, gridY: 64 });
    expect(unmet('the-bloom-apex', first.entities)).toEqual([]);
    expect(blockersOf('the-bloom-apex', first)).toEqual([]);
  });

  it('leaves the map unchanged once it is complete', () => {
    const again = populate({ code: 'the-bloom-apex', ...first });
    expect(again.reconciled.changes).toEqual([]);
    expect(again.reconciled.resizes).toEqual([]);
    expect(again.placements).toEqual([]);
    expect(again.entities).toEqual(first.entities);
  });
});

describe('the integrity of the five maps', () => {
  /** A catalog that binds each item to a rendered definition of its item type. */
  const STORE = Object.freeze({
    CyberiaItemCatalog: {
      bindingsOf: async (itemIds) => new Map(itemIds.map((itemId) => [itemId, { cid: itemId }])),
      resolve: async (itemIds) => new Map(itemIds.map((itemId) => [itemId, itemId])),
    },
    ObjectLayer: {
      find: ({ cid }) => ({
        lean: async () => cid.$in.map((id) => ({ cid: id, data: { item: { type: catalogTypeOf(id) } } })),
      }),
    },
    ObjectLayerRenderFrames: { distinct: async (field, { objectLayerCid }) => objectLayerCid.$in },
  });
  const integrity = (code, { grid, entities, anchors }) =>
    mapIntegrity(STORE, {
      grid,
      entities,
      composition: compositionOf(code).map((entry) => ({ ...entry, placed: countOf(entities, entry.key) })),
      anchors,
      minimum: MAP_MINIMUM,
    });
  const populated = (code) =>
    populate(
      storedMap(code) ? fromStore(code) : { code, grid: { gridX: 16, gridY: 16 }, entities: [], provenance: [] },
    );
  const bloom = populated('the-bloom-apex');
  /** The placement the Map Studio adds before a moderator assigns it an item. */
  const unassigned = entity('static', [], 30, 30);

  it('passes each populated map of amethyst-strata-expansion', async () => {
    for (const code of AMETHYST_MAPS) {
      const { findings, output } = await integrity(code, populated(code));
      expect(
        findings.filter(({ level }) => level === 'blocker'),
        code,
      ).toEqual([]);
      expect(
        output.entries.every(({ placed, count }) => placed >= count),
        code,
      ).toBe(true);
    }
  });

  it('blocks the-bloom-apex on a placement that carries no item, and passes once it is removed', async () => {
    const index = bloom.entities.length;
    const { findings, output } = await integrity('the-bloom-apex', {
      ...bloom,
      entities: [...bloom.entities, unassigned],
    });
    expect(findings).toContainEqual({
      level: 'blocker',
      message: `Entity ${index} (static) at (30, 30) is unassigned: it carries no item. Assign one in the Map Studio, or remove it`,
      ref: 'static|@30,30',
    });
    expect(output.blockers).toBeGreaterThan(0);
    const repaired = await integrity('the-bloom-apex', bloom);
    expect(repaired.output).toMatchObject({ blockers: 0, placements: bloom.entities.length });
  });

  it('blocks a placement no map places, a footprint that is no whole number, and an item no catalog binds', async () => {
    const { findings } = await integrity('the-bloom-apex', {
      ...bloom,
      entities: [
        ...bloom.entities,
        entity('player', ['elara-voss-kalu'], 31, 31),
        entity('static', ['lantern'], 32, 32, 0.5),
      ],
    });
    const messages = findings.filter(({ level }) => level === 'blocker').map(({ message }) => message);
    expect(messages).toEqual(
      expect.arrayContaining([
        `Entity ${bloom.entities.length} (player) at (31, 31): no map places a player`,
        `Entity ${bloom.entities.length + 1} (static) at (32, 32) has no valid cell or footprint`,
        'The map places what cannot run: lantern is not a Cyberia item here',
      ]),
    );
  });

  it('blocks a saga map under 64 × 64 cells before any other check', async () => {
    const { findings } = await integrity('the-bloom-apex', {
      grid: { gridX: 32, gridY: 48 },
      entities: [],
      anchors: [],
    });
    expect(findings[0]).toEqual({
      level: 'blocker',
      message: 'The grid is 32 × 48: a saga map holds at least 64 × 64 cells',
      ref: 'grid',
    });
  });
});

describe('the provenance of a placement', () => {
  const map = fromStore('amethyst-foliage-expanse');
  const gates = [entity('portal', ['violet-gate'], 10, 10, 2, 2), entity('portal', ['violet-gate'], 20, 50, 2, 2)];
  const sketch = entity('static', ['lantern'], 40, 40);

  it('retires the portals an earlier run added beside two compatible human portals, and keeps a moderator placement', () => {
    const result = reconcile({
      grid: map.grid,
      entities: [...map.entities, ...gates, sketch],
      provenance: [...map.provenance, 'generated', 'generated', 'draft'],
      requirements: requirementsFor('amethyst-foliage-expanse', map.entities),
      anchors: anchorsFor('amethyst-foliage-expanse'),
      seed: SEED,
      minimum: MAP_MINIMUM,
    });
    expect(result.entities.filter(({ entityType }) => entityType === 'portal').map(entityKey)).toEqual([
      'portal|violet-gate',
      'portal|violet-gate',
    ]);
    expect(
      result.changes.filter(({ outcome }) => outcome === 'removed_obsolete_draft').map(({ from }) => from),
    ).toEqual(
      gates.map(({ initCellX, initCellY }) => ({ key: 'portal|violet-gate', cellX: initCellX, cellY: initCellY })),
    );
    expect(result.entities).toContainEqual(sketch);
    expect(result.entities).toHaveLength(map.entities.length + 1);
  });

  it('gives the cell of an obsolete generated placement to an entry of its type that still misses one', () => {
    const result = reconcile({
      grid: map.grid,
      entities: [...map.entities, entity('obstacle', ['old-rock'], 40, 40, 3, 3)],
      provenance: [...map.provenance, 'generated'],
      requirements: requirementsFor('amethyst-foliage-expanse', map.entities),
      anchors: anchorsFor('amethyst-foliage-expanse'),
      seed: SEED,
      minimum: MAP_MINIMUM,
    });
    expect(result.changes.find(({ outcome }) => outcome === 'replaced')).toMatchObject({
      provenance: 'generated',
      review: false,
      from: { key: 'obstacle|old-rock', cellX: 40, cellY: 40 },
      to: { key: 'obstacle|violet-growth-knot', cellX: 40, cellY: 40 },
    });
  });

  it('never gives a character another identity: a bot matches its own items only', () => {
    const lone = entity('bot', ['drifter'], 5, 60, 2, 2);
    const result = reconcile({
      grid: map.grid,
      entities: [
        ...map.entities.filter(({ objectLayerItemIds }) => objectLayerItemIds[0] !== 'jiro-samsara-lin'),
        lone,
      ],
      provenance: [...map.provenance.slice(1), 'stored'],
      requirements: requirementsFor('amethyst-foliage-expanse', map.entities),
      anchors: anchorsFor('amethyst-foliage-expanse'),
      seed: SEED,
      minimum: MAP_MINIMUM,
    });
    expect(result.entities).toContainEqual(lone);
    expect(result.entries.find(({ name }) => name === 'character.jiro-samsara-lin')).toMatchObject({ missing: 1 });
  });
});

describe('the floor of a composition', () => {
  const map = fromStore('amethyst-foliage-expanse');
  const requirements = compositionOf('amethyst-foliage-expanse');

  it('is not met by a grid another floor covers: one tile takes the dense undergrowth, and a second pass changes nothing', () => {
    expect(missingTiles(map.grid, { dimX: 5, dimY: 5 }, map.entities)).toEqual([]);
    const first = reconcileFloors({ entities: map.entities, provenance: map.provenance, requirements, seed: SEED });
    expect(first.entries).toEqual([
      { key: 'floor|violet-undergrowth-dense', name: 'floor.violet-undergrowth-dense', count: 1, before: 0, after: 1 },
    ]);
    expect(first.changes).toEqual([
      expect.objectContaining({ outcome: 'rebound', provenance: 'stored', review: true }),
    ]);
    const second = reconcileFloors({ entities: first.entities, provenance: map.provenance, requirements, seed: SEED });
    expect(second.changes).toEqual([]);
    expect(second.entities).toEqual(first.entities);
  });

  it('takes a tile an automatic run placed before a tile of the live map', () => {
    const fill = entity('floor', ['amethyst-grass-alpha'], 0, 0, 5, 5);
    const result = reconcileFloors({
      entities: [fill, ...map.entities],
      provenance: ['generated', ...map.provenance],
      requirements,
      seed: SEED,
    });
    expect(result.changes).toEqual([
      expect.objectContaining({
        outcome: 'replaced',
        provenance: 'generated',
        review: false,
        from: { key: 'floor|amethyst-grass-alpha', cellX: 0, cellY: 0 },
      }),
    ]);
  });
});
