import { describe, expect, it } from 'vitest';
import {
  instanceTopologyDiff,
  instanceTopologyFindings,
  linkKey,
  placeNodes,
  portalKey,
  universeLinkDefects,
  universeTopologyDiff,
  universeTopologyFindings,
} from '../../../src/projects/cyberia/instance/world-topology.js';

// The topology contract of a world and a universe as the runtime reads it: a portal starts on a portal
// entity of a map of the world, its mode agrees with its maps, a portal mode lands on a portal entity,
// the spawn stands on a map of the world, and a required map is reached from the entry. Layout cells
// are view data: they never connect two nodes and never move a portal.
const portal = (cellX, cellY) => ({ entityType: 'portal', initCellX: cellX, initCellY: cellY });
const map = (code, entities = [], grid = 16) => ({ code, gridX: grid, gridY: grid, entities });
const maps = new Map(
  [
    map('gate', [portal(1, 1), portal(5, 5), { entityType: 'obstacle', initCellX: 8, initCellY: 8, dimX: 2, dimY: 2 }]),
    map('marsh', [portal(2, 2), portal(9, 9)]),
    map('vault', [portal(3, 3)]),
  ].map((entry) => [entry.code, entry]),
);
const edge = (source, [sx, sy], target, [tx, ty], portalMode = 'inter-portal') => ({
  sourceMapCode: source,
  sourceCellX: sx,
  sourceCellY: sy,
  targetMapCode: target,
  targetCellX: tx,
  targetCellY: ty,
  portalMode,
});
const world = (fields) => ({
  code: 'frontier',
  cyberiaMapCodes: ['gate', 'marsh', 'vault'],
  portals: [],
  mapLayout: [],
  playerSpawn: { sourceMapCode: 'gate', sourceCellX: 4, sourceCellY: 4 },
  ...fields,
});
const keys = (findings, level) => findings.filter((entry) => entry.level === level).map(({ key }) => key);

describe('the topology of a world', () => {
  it('walks the portals the runtime keeps from the fixed spawn, and refuses a required map no player reaches', () => {
    const instance = world({
      portals: [edge('gate', [1, 1], 'marsh', [2, 2]), edge('marsh', [2, 2], 'gate', [1, 1])],
    });
    const { entry, reachable, findings } = instanceTopologyFindings({ instance, maps, required: ['vault'] });
    expect(entry).toMatchObject({ mode: 'fixed', mapCode: 'gate', maps: ['gate'] });
    expect(reachable).toEqual(['gate', 'marsh']);
    expect(keys(findings, 'error')).toEqual(['frontier:map:vault:unreachable']);
    expect(keys(findings, 'decision')).toEqual([]);
    expect(keys(findings, 'warning')).toEqual([
      'frontier:portal:gate@5,5:idle',
      'frontier:portal:marsh@9,9:idle',
      'frontier:portal:vault@3,3:idle',
    ]);
  });

  it('counts a map no player reaches as a warning when no saga needs it, and every map as an entry of a random spawn', () => {
    const fixed = instanceTopologyFindings({ instance: world({}), maps });
    expect(keys(fixed.findings, 'warning')).toEqual(expect.arrayContaining(['frontier:map:vault:unreachable']));
    const random = instanceTopologyFindings({ instance: world({ playerSpawn: { random: true } }), maps });
    expect(random.reachable).toEqual(['gate', 'marsh', 'vault']);
  });

  it('refuses each portal the runtime drops or misreads, by its source endpoint', () => {
    const instance = world({
      portals: [
        edge('gate', [1, 1], 'nowhere', [0, 0]),
        edge('gate', [2, 2], 'marsh', [2, 2]),
        edge('gate', [5, 5], 'gate', [1, 1], 'inter-portal'),
        edge('marsh', [2, 2], 'vault', [7, 7]),
        edge('marsh', [9, 9], 'vault', [40, 40]),
        edge('vault', [3, 3], 'vault', [3, 3], 'intra-portal'),
      ],
    });
    const { findings } = instanceTopologyFindings({ instance, maps });
    expect(keys(findings, 'error')).toEqual([
      'frontier:portal:gate@1,1',
      'frontier:portal:gate@2,2:source',
      'frontier:portal:gate@5,5:mode',
      'frontier:portal:marsh@2,2:target',
      'frontier:portal:marsh@9,9:target',
      'frontier:portal:vault@3,3:target',
    ]);
    expect(findings.find(({ key }) => key === 'frontier:portal:gate@5,5:mode').message).toBe(
      'The portal at gate (5, 5) is inter-portal, but it leads to its own map',
    );
  });

  it('lands a random portal anywhere, and refuses a portal entity that starts two edges', () => {
    const instance = world({
      portals: [
        edge('gate', [1, 1], 'marsh', [-1, -1], 'inter-random'),
        edge('gate', [1, 1], 'vault', [3, 3]),
        edge('gate', [5, 5], 'gate', [-1, -1], 'intra-random'),
      ],
    });
    expect(keys(instanceTopologyFindings({ instance, maps }).findings, 'error')).toEqual([
      'frontier:portal:gate@1,1:twice',
    ]);
  });

  it('refuses a spawn off the world and warns of a spawn inside an obstacle', () => {
    const off = instanceTopologyFindings({
      instance: world({ playerSpawn: { sourceMapCode: 'gate', sourceCellX: 99, sourceCellY: 0 } }),
      maps,
    });
    expect(keys(off.findings, 'error')).toContain('frontier:spawn');
    const blocked = instanceTopologyFindings({
      instance: world({ playerSpawn: { sourceMapCode: 'gate', sourceCellX: 9, sourceCellY: 9 } }),
      maps,
    });
    expect(keys(blocked.findings, 'warning')).toContain('frontier:spawn');
  });

  it('refuses a missing map, a map listed twice and a layout cell two maps share', () => {
    const instance = world({
      cyberiaMapCodes: ['gate', 'gate', 'ghost'],
      mapLayout: [
        { mapCode: 'gate', x: 0, y: 0 },
        { mapCode: 'ghost', x: 0, y: 0 },
      ],
    });
    expect(keys(instanceTopologyFindings({ instance, maps }).findings, 'error')).toEqual([
      'frontier:map:gate:twice',
      'frontier:map:ghost:missing',
      'frontier:layout',
    ]);
  });
});

describe('the topology of a universe', () => {
  const universe = (links) => ({
    code: 'cyberia',
    instances: [
      { instanceCode: 'frontier', x: 0, y: 0 },
      { instanceCode: 'harbor', x: 1, y: 0 },
      { instanceCode: 'isle', x: 2, y: 0 },
    ],
    links,
  });
  const link = (source, target, bidirectional = true) => ({
    sourceInstanceCode: source,
    targetInstanceCode: target,
    bidirectional,
  });
  const instances = new Set(['frontier', 'harbor', 'isle']);

  it('warns of a member no link leads to, never asks about it, and finds nothing in a universe of one member', () => {
    const findings = universeTopologyFindings({
      universe: universe([link('frontier', 'harbor', false)]),
      instances,
    });
    expect(keys(findings, 'decision')).toEqual([]);
    expect(keys(findings, 'warning')).toEqual(['cyberia:member:frontier:unlinked', 'cyberia:member:isle:unlinked']);
    const single = { code: 'frontier', instances: [{ instanceCode: 'frontier', x: 0, y: 0 }], links: [] };
    expect(universeTopologyFindings({ universe: single, instances })).toEqual([]);
  });

  it('refuses a link outside the universe, a link to itself, two links of one pair and a missing world', () => {
    const findings = universeTopologyFindings({
      universe: universe([
        link('frontier', 'harbor'),
        link('harbor', 'frontier'),
        link('isle', 'isle'),
        link('isle', 'moon'),
      ]),
      instances: new Set(['frontier', 'harbor']),
    });
    expect(keys(findings, 'error')).toEqual([
      'cyberia:member:isle:missing',
      'cyberia:link:frontier~harbor:twice',
      'cyberia:link:isle~isle',
      'cyberia:link:isle~moon',
    ]);
    expect(universeLinkDefects(universe([link('isle', 'moon')]))[0].message).toBe(
      'the link isle → moon names a non-member',
    );
  });
});

describe('a topology diff', () => {
  it('names each portal by its source endpoint, and never shows a layout move as a portal change', () => {
    const base = {
      cyberiaMapCodes: ['gate', 'marsh'],
      portals: [edge('gate', [1, 1], 'marsh', [2, 2]), edge('marsh', [2, 2], 'gate', [1, 1])],
      mapLayout: [
        { mapCode: 'gate', x: 0, y: 0 },
        { mapCode: 'marsh', x: 1, y: 0 },
      ],
      playerSpawn: { random: true },
    };
    const next = {
      cyberiaMapCodes: ['gate', 'marsh', 'vault'],
      portals: [edge('gate', [1, 1], 'vault', [3, 3]), edge('gate', [5, 5], 'marsh', [9, 9])],
      mapLayout: [
        { mapCode: 'gate', x: 0, y: 0 },
        { mapCode: 'marsh', x: 0, y: 1 },
        { mapCode: 'vault', x: 1, y: 0 },
      ],
      playerSpawn: { random: true },
    };
    const diff = instanceTopologyDiff(base, next);
    expect(diff.maps).toEqual({ added: ['vault'], removed: [] });
    expect(diff.portals.map(({ key, change }) => [key, change])).toEqual([
      ['gate@1,1', 'redirected'],
      ['gate@5,5', 'added'],
      ['marsh@2,2', 'removed'],
    ]);
    expect(diff.layout.map(({ mapCode, change }) => [mapCode, change])).toEqual([
      ['gate', 'unchanged'],
      ['marsh', 'moved'],
      ['vault', 'placed'],
    ]);
    expect(diff.spawn.change).toBe('unchanged');
    const moved = instanceTopologyDiff(base, {
      ...base,
      mapLayout: [base.mapLayout[1], { mapCode: 'gate', x: 3, y: 3 }],
    });
    expect(moved.portals.every(({ change }) => change === 'unchanged')).toBe(true);
    expect(portalKey(base.portals[0])).toBe('gate@1,1');
  });

  it('names a universe link by its pair, and a new direction as a redirect', () => {
    const base = {
      instances: [{ instanceCode: 'frontier', x: 0, y: 0 }],
      links: [{ sourceInstanceCode: 'frontier', targetInstanceCode: 'harbor', bidirectional: true }],
    };
    const next = {
      instances: [
        { instanceCode: 'frontier', x: 0, y: 0 },
        { instanceCode: 'harbor', x: 1, y: 0 },
      ],
      links: [{ sourceInstanceCode: 'harbor', targetInstanceCode: 'frontier', bidirectional: false }],
    };
    const diff = universeTopologyDiff(base, next);
    expect(diff.members).toEqual({ added: ['harbor'], removed: [] });
    expect(diff.links.map(({ key, change }) => [key, change])).toEqual([['frontier~harbor', 'redirected']]);
    expect(linkKey(next.links[0])).toBe('frontier~harbor');
  });
});

describe('the cells of new nodes', () => {
  it('keeps every saved cell when the nodes stay, and gives a new node the first free cell', () => {
    const saved = [
      { mapCode: 'gate', x: 5, y: 5 },
      { mapCode: 'marsh', x: 0, y: 0 },
    ];
    expect(placeNodes(['gate', 'marsh'], ['marsh', 'gate'], saved, 'mapCode')).toEqual(saved);
    const placed = placeNodes(['gate', 'marsh', 'vault'], ['gate', 'marsh'], saved, 'mapCode');
    expect(placed).toEqual([
      { mapCode: 'gate', x: 5, y: 5 },
      { mapCode: 'marsh', x: 0, y: 0 },
      { mapCode: 'vault', x: 1, y: 0 },
    ]);
    expect(placeNodes(['gate', 'marsh', 'vault'], ['gate', 'marsh'], saved, 'mapCode')).toEqual(placed);
  });

  it('keeps a node on the default cell the editor shows it on before a new node joins', () => {
    expect(placeNodes(['a', 'b', 'c'], ['a', 'b'], [], 'mapCode')).toEqual([
      { mapCode: 'a', x: 0, y: 0 },
      { mapCode: 'b', x: 1, y: 0 },
      { mapCode: 'c', x: 0, y: 1 },
    ]);
  });
});
