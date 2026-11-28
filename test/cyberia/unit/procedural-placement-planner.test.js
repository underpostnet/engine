import { describe, it, expect } from 'vitest';
import {
  PLACEMENT_DEFAULTS,
  PORTAL_MINIMUM,
  PLACEMENT_PASSES,
  compositionFindings,
  entityColor,
  floorCoverage,
  footprintOf,
  missingTiles,
  overlapsOf,
  planPass,
  unreachablePoints,
  withFloors,
} from '../../../src/projects/cyberia/procedural/population/placement-planner.js';

const grid = (gridX, gridY) => ({ gridX, gridY });
const entity = (entityType, objectLayerItemIds, initCellX, initCellY, dimX = 1, dimY = 1) => ({
  entityType,
  objectLayerItemIds,
  initCellX,
  initCellY,
  dimX,
  dimY,
});
const floor = (x, y, size = 2) => entity('floor', ['moss'], x, y, size, size);
const passOf = (id) => PLACEMENT_PASSES.find((pass) => pass.id === id);
const requirement = (entityType, items, count, footprint = { dimX: 1, dimY: 1 }, placed = 0) => ({
  key: `${entityType}|${items.join(',')}`,
  name: items.join(' '),
  entity: { entityType, objectLayerItemIds: items },
  count,
  placed,
  footprint,
});
const cellsOf = ({ initCellX, initCellY, dimX, dimY }) =>
  Array.from({ length: dimX * dimY }, (_, at) => `${initCellX + (at % dimX)},${initCellY + Math.floor(at / dimX)}`);

describe('the floor coverage of a Map Fill', () => {
  it('asks for every tile of an empty grid', () => {
    expect(missingTiles(grid(4, 4), { dimX: 2, dimY: 2 }, [])).toHaveLength(4);
  });

  it('asks only for tiles with a cell no floor covers, so a second fill adds nothing', () => {
    const area = grid(4, 4);
    const first = missingTiles(area, { dimX: 2, dimY: 2 }, [floor(0, 0), entity('bot', ['walker'], 0, 0)]);
    expect(first).toEqual([
      { initCellX: 2, initCellY: 0 },
      { initCellX: 0, initCellY: 2 },
      { initCellX: 2, initCellY: 2 },
    ]);
    const filled = [floor(0, 0), ...first.map(({ initCellX, initCellY }) => floor(initCellX, initCellY))];
    expect(missingTiles(area, { dimX: 2, dimY: 2 }, filled)).toEqual([]);
    expect(floorCoverage(area, filled).every(Boolean)).toBe(true);
  });

  it('counts a floor that reaches past the edge only on the grid', () => {
    expect(floorCoverage(grid(3, 3), [floor(2, 2)]).reduce((sum, cell) => sum + cell, 0)).toBe(1);
  });

  it('draws new floors before every entity, so a placed floor and every other entity stay on top', () => {
    const placed = [floor(0, 0), entity('bot', ['walker'], 1, 1)];
    expect(withFloors(placed, [floor(2, 2)]).map(({ initCellX }) => initCellX)).toEqual([2, 0, 1]);
  });
});

describe('the footprint of a composition entity', () => {
  it('takes the most common footprint of the same entity in the draft', () => {
    const walker = { entityType: 'bot', objectLayerItemIds: ['walker'] };
    const draft = [
      entity('bot', ['walker'], 0, 0, 4, 2),
      entity('bot', ['walker'], 5, 0, 4, 2),
      entity('bot', ['walker'], 9, 0, 1, 1),
    ];
    expect(footprintOf(walker, draft)).toEqual({ dimX: 4, dimY: 2, source: 'draft' });
  });

  it('else takes the versioned placement defaults of its type, and names them as its source', () => {
    expect(PLACEMENT_DEFAULTS).toMatchObject({ id: 'placement-defaults', version: 1 });
    expect(footprintOf({ entityType: 'obstacle', objectLayerItemIds: ['rock'] }, [])).toEqual({
      ...PLACEMENT_DEFAULTS.footprints.obstacle,
      source: 'placement-defaults v1',
    });
    expect(footprintOf({ entityType: 'player', objectLayerItemIds: ['hero'] }, [])).toEqual({
      dimX: 1,
      dimY: 1,
      source: 'placement-defaults v1',
    });
  });
});

describe('a placement pass', () => {
  it('places what the composition still misses, inside the grid, apart and off reserved cells', () => {
    const anchors = [{ kind: 'spawn', cellX: 5, cellY: 5, ref: 'world: player spawn' }];
    const existing = [floor(0, 0), entity('bot', ['walker'], 1, 1, 2, 2)];
    const { placements, unplaced } = planPass({
      pass: passOf('interactive'),
      grid: grid(12, 12),
      entities: existing,
      requirements: [requirement('bot', ['walker'], 4, { dimX: 2, dimY: 2 }, 1)],
      anchors,
      seed: 7,
    });
    expect(unplaced).toEqual([]);
    expect(placements).toHaveLength(3);
    const taken = new Set([...cellsOf(existing[1]), '4,4', '5,4', '6,4', '4,5', '5,5', '6,5', '4,6', '5,6', '6,6']);
    for (const placed of placements) {
      expect(placed.initCellX + placed.dimX).toBeLessThanOrEqual(12);
      expect(placed.initCellY + placed.dimY).toBeLessThanOrEqual(12);
      for (const cell of cellsOf(placed)) expect(taken.has(cell)).toBe(false);
      for (const cell of cellsOf(placed)) taken.add(cell);
      expect(placed).toMatchObject({ entityType: 'bot', objectLayerItemIds: ['walker'], color: entityColor('bot') });
    }
  });

  it('gives the same placements for the same seed, and others for another seed', () => {
    const plan = (seed) =>
      planPass({
        pass: passOf('decoration'),
        grid: grid(20, 20),
        entities: [],
        requirements: [requirement('static', ['crate'], 3, { dimX: 2, dimY: 2 })],
        anchors: [],
        seed,
      }).placements.map(({ initCellX, initCellY }) => [initCellX, initCellY]);
    expect(plan(11)).toEqual(plan(11));
    expect(plan(11)).not.toEqual(plan(12));
  });

  it('places nothing of another pass and nothing a requirement already has', () => {
    const { placements } = planPass({
      pass: passOf('obstacles'),
      grid: grid(10, 10),
      entities: [],
      requirements: [requirement('bot', ['walker'], 2), requirement('obstacle', ['rock'], 1, undefined, 1)],
      anchors: [],
      seed: 1,
    });
    expect(placements).toEqual([]);
  });

  describe('the portals pass', () => {
    const portals = (entities, requirements, anchors = [], size = grid(12, 12)) =>
      planPass({ pass: passOf('portals'), grid: size, entities, requirements, anchors, seed: 3 });
    const gate = (count, placed = 0) => requirement('portal', ['gate'], count, { dimX: 2, dimY: 2 }, placed);
    const origins = ({ placements }) => placements.map(({ initCellX, initCellY }) => [initCellX, initCellY]);

    it('places at least two portals, though the composition asks for one, and counts those the draft holds', () => {
      expect(PORTAL_MINIMUM).toBe(2);
      expect(PLACEMENT_PASSES.map(({ id, critical }) => [id, critical])).toEqual([
        ['portals', true],
        ['interactive', true],
        ['obstacles', false],
        ['decoration', false],
      ]);
      expect(portals([], [gate(1)]).placements).toHaveLength(2);
      const one = [entity('portal', ['gate'], 1, 1, 2, 2)];
      expect(portals(one, [gate(1, 1)]).placements).toHaveLength(1);
      const two = [...one, entity('portal', ['gate'], 8, 8, 2, 2)];
      expect(portals(two, [gate(1, 2)])).toEqual({ placements: [], unplaced: [] });
      expect(portals([], [gate(3)]).placements).toHaveLength(3);
    });

    it('keeps each portal inside the grid, apart from the others, and the same for the same seed', () => {
      const first = portals([entity('bot', ['walker'], 5, 5, 2, 2)], [gate(1)]);
      expect(first.unplaced).toEqual([]);
      const taken = new Set(['5,5', '6,5', '5,6', '6,6']);
      for (const placed of first.placements) {
        expect(placed).toMatchObject({ entityType: 'portal', objectLayerItemIds: ['gate'], dimX: 2, dimY: 2 });
        expect(placed.initCellX + 2).toBeLessThanOrEqual(12);
        expect(placed.initCellY + 2).toBeLessThanOrEqual(12);
        for (const cell of cellsOf(placed)) expect(taken.has(cell)).toBe(false);
        for (const cell of cellsOf(placed)) taken.add(cell);
      }
      expect(origins(portals([entity('bot', ['walker'], 5, 5, 2, 2)], [gate(1)]))).toEqual(origins(first));
    });

    it('takes a free topology anchor first, and none another entity covers', () => {
      const anchors = [
        { kind: 'portal', cellX: 1, cellY: 1, ref: 'world: portal to north' },
        { kind: 'portal', cellX: 8, cellY: 8, ref: 'world: portal to south' },
      ];
      expect(origins(portals([], [gate(1)], anchors))).toEqual([
        [1, 1],
        [8, 8],
      ]);
      const covered = portals([entity('obstacle', ['rock'], 8, 8, 2, 2)], [gate(1)], anchors);
      expect(origins(covered)[0]).toEqual([1, 1]);
      expect(origins(covered)[1]).not.toEqual([8, 8]);
    });

    it('reports the portals a map misses when nothing names a portal item, or no space keeps their gap', () => {
      expect(portals([entity('portal', ['gate'], 1, 1)], [])).toEqual({
        placements: [],
        unplaced: [
          {
            key: 'portal',
            missing: 1,
            reason:
              'a map holds at least 2 portals, and neither the composition nor the population names a portal item',
          },
        ],
      });
      const cramped = portals([], [gate(1)], [], grid(4, 4));
      expect(cramped.placements).toHaveLength(1);
      expect(cramped.unplaced).toEqual([
        { key: 'portal|gate', missing: 1, reason: 'no free 2 × 2 space keeps its gap and every route open' },
      ]);
    });
  });

  it('places no obstacle that cuts a required point off', () => {
    const plan = (footprint) =>
      planPass({
        pass: passOf('obstacles'),
        grid: grid(9, 3),
        entities: [entity('bot', ['walker'], 0, 1)],
        requirements: [requirement('obstacle', ['rock'], 1, footprint)],
        anchors: [{ kind: 'portal', cellX: 8, cellY: 1, ref: 'world: portal to east' }],
        seed: 5,
      });
    const wall = plan({ dimX: 1, dimY: 3 });
    expect(wall.placements).toEqual([]);
    expect(wall.unplaced[0].reason).toContain('every route open');
    const rock = plan({ dimX: 1, dimY: 2 });
    expect(rock.placements).toHaveLength(1);
    expect(unreachablePoints(grid(9, 3), [entity('bot', ['walker'], 0, 1), ...rock.placements], [])).toEqual([]);
  });
});

describe('the composition findings', () => {
  it('names each blocker and warning with what causes it, by the runtime rules of each overlap', () => {
    const area = grid(6, 6);
    const anchors = [{ kind: 'portal', cellX: 5, cellY: 0, ref: 'world: portal to east' }];
    const findings = compositionFindings({
      grid: area,
      entities: [
        floor(0, 0, 4),
        floor(7, 0),
        entity('bot', ['walker'], 1, 1, 2, 2),
        entity('obstacle', ['rock'], 2, 2),
        entity('static', ['crate'], 6, 1),
        entity('static', ['crate'], 5, 5, 2, 2),
        entity('bot', ['walker'], 1, 1),
        floor(4, 4),
      ],
      requirements: [
        { key: 'bot|walker', name: 'Walker', count: 3, placed: 2 },
        { key: 'floor|moss', name: 'Moss', count: 1, placed: 3 },
      ],
      anchors,
    });
    const messages = findings.map(({ level, message }) => `${level}: ${message}`);
    expect(messages).toEqual([
      'blocker: 16 of 36 cells have no floor',
      'warning: 1 floors draw over entities placed before them',
      'blocker: Entity 1 (floor) at (7, 0) starts outside the grid',
      'blocker: Entity 3 (obstacle) at (2, 2) and Entity 2 (bot) at (1, 1) overlap: an obstacle blocks an entity a player reaches',
      'blocker: Entity 4 (static) at (6, 1): its footprint runs past the grid',
      'blocker: Entity 5 (static) at (5, 5): its footprint runs past the grid',
      'warning: Walker: 2 of 3 placed',
      'warning: No portal stands at the anchor (5, 0) of world: portal to east',
    ]);
  });

  it('lets scenery, composite obstacles and a crowd of bots draw over each other: only the invalid overlaps count', () => {
    const entities = [
      entity('obstacle', ['wall'], 0, 0, 3, 3),
      entity('obstacle', ['wall'], 2, 0, 3, 3),
      entity('foreground', ['roof'], 0, 0, 5, 3),
      entity('static', ['tree'], 6, 0, 2, 2),
      entity('static', ['tree'], 7, 1, 2, 2),
      entity('bot', ['walker'], 6, 5, 2, 2),
      entity('bot', ['walker'], 7, 5, 2, 2),
      entity('portal', ['gate'], 0, 6, 2, 2),
      entity('portal', ['gate'], 1, 7, 2, 2),
      entity('obstacle', ['rock'], 9, 9),
    ];
    const anchors = [{ kind: 'spawn', cellX: 9, cellY: 9, ref: 'world: player spawn' }];
    const { invalid, visual } = overlapsOf(grid(10, 10), entities, anchors);
    expect(invalid).toEqual([
      { index: 8, other: 7, reason: 'two portals share cells' },
      { index: 9, other: null, reason: 'it covers the anchor of world: player spawn' },
    ]);
    expect(visual).toBe(5);
  });

  it('blocks on a required point obstacles enclose', () => {
    const ring = [
      entity('obstacle', ['rock'], 0, 0, 3, 1),
      entity('obstacle', ['rock'], 0, 2, 3, 1),
      entity('obstacle', ['rock'], 0, 1),
      entity('obstacle', ['rock'], 2, 1),
    ];
    const findings = compositionFindings({
      grid: grid(5, 5),
      entities: [floor(0, 0, 5), ...ring, entity('bot', ['walker'], 1, 1), entity('bot', ['walker'], 4, 4)],
      requirements: [],
      anchors: [],
    });
    expect(
      findings.filter(({ level, message }) => level === 'blocker' && message.startsWith('No walkable route')),
    ).toHaveLength(1);
  });
});

describe('the color of a placed entity', () => {
  it('is the fallback color the client takes for its type', () => {
    expect(entityColor('floor')).toBe('rgba(60, 60, 60, 1)');
    expect(entityColor('foreground')).toBe('rgba(255, 255, 255, 0.74)');
  });
});
