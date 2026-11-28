import { describe, it, expect } from 'vitest';
import { connectPortals, portalTopology } from '../../../src/api/cyberia-instance/cyberia-portal-connector.js';

const portalAt = (initCellX, initCellY) => ({ entityType: 'portal', initCellX, initCellY });
const maps = [
  { code: 'ruins', entities: [portalAt(1, 1), portalAt(5, 5), { entityType: 'floor', initCellX: 0, initCellY: 0 }] },
  { code: 'forest', entities: [portalAt(2, 2)] },
  { code: 'island', entities: [] },
];
const edge = (sourceMapCode, sourceCellX, sourceCellY, targetMapCode) => ({
  sourceMapCode,
  sourceCellX,
  sourceCellY,
  targetMapCode,
  targetCellX: 0,
  targetCellY: 0,
  portalMode: 'inter-portal',
});

describe('the portal topology of an instance', () => {
  it('counts maps, portal entities and connections, and walks from the first map', () => {
    const report = portalTopology(['ruins', 'forest'], maps, [
      edge('ruins', 1, 1, 'forest'),
      edge('forest', 2, 2, 'ruins'),
    ]);
    expect(report).toMatchObject({
      maps: 2,
      portalEntities: 3,
      connections: 2,
      unreachable: [],
      unresolved: [],
      invalid: [],
    });
    expect(report.unconnected).toEqual([{ mapCode: 'ruins', cellX: 5, cellY: 5 }]);
  });

  it('names the maps a player cannot reach, by the direction of each portal', () => {
    expect(portalTopology(['ruins', 'forest', 'island'], maps, [edge('forest', 2, 2, 'ruins')]).unreachable).toEqual([
      'forest',
      'island',
    ]);
  });

  it('names a portal with no portal entity at its source, and a portal to a map outside the instance', () => {
    const report = portalTopology(['ruins', 'forest'], maps, [
      edge('ruins', 9, 9, 'forest'),
      edge('ruins', 1, 1, 'island'),
    ]);
    expect(report.unresolved).toEqual([expect.objectContaining({ at: 0, sourceCellX: 9, sourceCellY: 9 })]);
    expect(report.invalid).toEqual([expect.objectContaining({ at: 1, targetMapCode: 'island' })]);
    expect(report.connections).toBe(1);
  });

  it('reads only the maps of the instance', () => {
    expect(portalTopology(['forest'], maps, []).portalEntities).toBe(1);
  });
});

describe('the portal connector', () => {
  const ends = (portals) =>
    portals.map(({ sourceMapCode, targetMapCode, portalMode }) => [sourceMapCode, targetMapCode, portalMode]);

  it('rings every map from its portal entities, and the report finds every map reachable', () => {
    const codes = ['ruins', 'forest'];
    const { portals, topology, unsatisfied } = connectPortals(codes, maps);
    expect(topology).toBe('ring+mixed');
    expect(unsatisfied).toEqual([]);
    expect(ends(portals.slice(0, 2))).toEqual([
      ['ruins', 'forest', 'inter-portal'],
      ['forest', 'ruins', 'inter-portal'],
    ]);
    const report = portalTopology(codes, maps, portals);
    expect(report.unreachable).toEqual([]);
    expect(report.unresolved).toEqual([]);
  });

  it('gives the same portals for the same maps and seed, whatever the order of the entities', () => {
    const many = [
      { code: 'a', entities: [portalAt(1, 1), portalAt(4, 4), portalAt(8, 2)] },
      { code: 'b', entities: [portalAt(2, 2), portalAt(6, 6)] },
      { code: 'c', entities: [portalAt(3, 3), portalAt(7, 7), portalAt(9, 9)] },
    ];
    const reversed = many.map((map) => ({ ...map, entities: [...map.entities].reverse() }));
    const first = connectPortals(['a', 'b', 'c'], many, { seed: 'workflow-1:world' });
    expect(connectPortals(['a', 'b', 'c'], reversed, { seed: 'workflow-1:world' })).toEqual(first);
    expect(first.portals).toHaveLength(8);
    expect(portalTopology(['a', 'b', 'c'], many, first.portals).unreachable).toEqual([]);
  });

  it('lands on a random cell of a map with no portal entity, never on a placeholder cell', () => {
    const { portals } = connectPortals(['ruins', 'island'], maps);
    expect(portals[0]).toEqual({
      sourceMapCode: 'ruins',
      sourceCellX: 1,
      sourceCellY: 1,
      targetMapCode: 'island',
      targetCellX: -1,
      targetCellY: -1,
      portalMode: 'inter-random',
    });
  });

  it('names a map no ring link leaves, keeps an explicit subtype off the ring, and connects it by its subtype', () => {
    const typed = [
      { code: 'hub', entities: [portalAt(1, 1)] },
      { code: 'loop', entities: [{ ...portalAt(2, 2), portalSubtype: 'intra-random' }, portalAt(5, 5)] },
      { code: 'cell', entities: [{ ...portalAt(3, 3), portalSubtype: 'inter-portal' }] },
      { code: 'void', entities: [] },
    ];
    const { portals, unsatisfied } = connectPortals(['hub', 'loop', 'cell', 'void'], typed);
    expect(ends(portals)).toEqual([
      ['hub', 'loop', 'inter-portal'],
      ['loop', 'cell', 'inter-portal'],
      ['loop', 'loop', 'intra-random'],
      ['cell', 'hub', 'inter-portal'],
    ]);
    expect(portals[1]).toMatchObject({ sourceCellX: 5, sourceCellY: 5, targetCellX: 3, targetCellY: 3 });
    expect(unsatisfied).toEqual([
      {
        mapCode: 'cell',
        targetMapCode: 'void',
        reason: 'Its inter-portal entities find no portal entity on void to land on',
      },
      { mapCode: 'void', targetMapCode: 'hub', reason: 'No free portal entity leaves the map' },
    ]);
    expect(portalTopology(['hub', 'loop', 'cell', 'void'], typed, portals).unreachable).toEqual(['void']);
  });

  it('connects one map only to itself, and leaves out a map it does not know', () => {
    const { portals, topology, mapCount } = connectPortals(['ruins', 'ghost'], maps, { seed: 'one' });
    expect([topology, mapCount]).toEqual(['intra-only', 1]);
    expect(
      portals.every(({ sourceMapCode, targetMapCode }) => sourceMapCode === 'ruins' && targetMapCode === 'ruins'),
    ).toBe(true);
    expect(connectPortals([], maps)).toMatchObject({ portals: [], topology: 'none', message: 'Need at least 1 map.' });
  });
});
