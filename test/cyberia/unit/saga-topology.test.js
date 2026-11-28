import { describe, expect, it } from 'vitest';
import {
  checkTopology,
  checksSummary,
  decisionLog,
  instanceScope,
  instanceTopology,
  proposeTopology,
  sourceFingerprint,
  targetUniverse,
  topologyDigest,
} from '../../../src/projects/cyberia/saga/saga-topology.js';

// The proposal of the World Topology Auto Run on an in-memory source: the same source and candidate give
// the same candidate; a saga map joins the world of the saga unless another world holds it; a world
// reaches each map it misses through one exit of a reached map, never cutting a route; the edits of the
// candidate stay; no choice waits for a moderator; the world belongs to one universe, the live one that
// holds it first; saved layout cells stay.
const portal = (cellX, cellY, portalSubtype = '') => ({
  entityType: 'portal',
  initCellX: cellX,
  initCellY: cellY,
  portalSubtype,
});
const map = (code, entities, extra = {}) => ({
  code,
  name: code,
  revision: 1,
  gridX: 16,
  gridY: 16,
  worldX: null,
  worldY: null,
  entities,
  state: 'persisted',
  ...extra,
});
const REGIONS = { reed: 'marsh', silt: 'marsh', gate: 'plains', dock: 'plains', cove: 'coast', 'harbor-dock': 'coast' };
const CONNECTED = [['coast', 'plains']];
const nearness = (a, b) =>
  REGIONS[a] && REGIONS[a] === REGIONS[b]
    ? 2
    : CONNECTED.some(([x, y]) => (x === REGIONS[a] && y === REGIONS[b]) || (y === REGIONS[a] && x === REGIONS[b]))
      ? 1
      : 0;
const edge = (source, [sx, sy], target, [tx, ty], portalMode = 'inter-portal') => ({
  sourceMapCode: source,
  sourceCellX: sx,
  sourceCellY: sy,
  targetMapCode: target,
  targetCellX: tx,
  targetCellY: ty,
  portalMode,
});

/** A source as `topologySource` reads it, with the live documents given. */
function sourceOf({ mapCodes, instances = [], universes = [], related = [], maps }) {
  const all = new Map(maps.map((entry) => [entry.code, entry]));
  return {
    revision: 3,
    digest: 'sha256:revision-3',
    procedural: 'procedural-run-1',
    saga: { code: 'frontier', world: 'frontier', mapCodes, placeCodes: [], related, shell: { name: 'Frontier' } },
    currencies: {},
    maps: all,
    live: all,
    owners: new Map(
      instances.flatMap(({ code, cyberiaMapCodes }) => cyberiaMapCodes.map((mapCode) => [mapCode, code])),
    ),
    instances: new Map(instances.map((instance) => [instance.code, { revision: 1, ...instance }])),
    universes: new Map(universes.map((universe) => [universe.code, { revision: 1, ...universe }])),
    confs: new Map(),
    hostsUniverses: false,
    seed: 'sha256:revision-3',
    modeOf: (entity) => entity.portalSubtype,
    nearness,
  };
}
const MAPS = () => [
  map('reed', [portal(1, 1), portal(14, 14)]),
  map('silt', [portal(2, 2), portal(12, 12)]),
  map('gate', [portal(1, 1), portal(5, 5)]),
  map('dock', [portal(2, 2), portal(9, 9)]),
  map('cove', [portal(4, 4), portal(11, 11)]),
  map('harbor-dock', [portal(3, 3)]),
];
/** A candidate of a proposal, as the topology run writes it. */
const candidateOf = (source, proposal, extra = {}) => {
  const topology = {
    revision: 1,
    source: {
      revision: source.revision,
      digest: source.digest,
      procedural: source.procedural,
      fingerprint: sourceFingerprint(source, proposal),
    },
    universe: proposal.universe ?? null,
    instances: proposal.instances.map((entry) => ({ ...entry, revision: 1 })),
    universes: proposal.universes.map((entry) => ({ ...entry, revision: 1 })),
    decisions: proposal.decisions,
    ...extra,
  };
  return { ...topology, digest: topologyDigest(topology) };
};

describe('the proposal of a world topology', () => {
  it('makes a new world of the saga maps, spawns on the first, and rings them through the Portal Connector', () => {
    const source = sourceOf({ mapCodes: ['reed', 'silt'], maps: MAPS() });
    const proposal = proposeTopology(source);
    expect(instanceScope(source)).toEqual(['frontier']);
    const [world] = proposal.instances;
    expect(world).toMatchObject({ code: 'frontier', baseRevision: null, base: null });
    expect(world.document).toEqual({
      cyberiaMapCodes: ['reed', 'silt'],
      portals: [
        edge('reed', [1, 1], 'silt', [12, 12]),
        edge('silt', [2, 2], 'reed', [14, 14]),
        edge('reed', [14, 14], 'silt', [-1, -1], 'inter-random'),
        edge('silt', [12, 12], 'silt', [2, 2], 'intra-portal'),
      ],
      mapLayout: [
        { mapCode: 'reed', x: 0, y: 0 },
        { mapCode: 'silt', x: 1, y: 0 },
      ],
      playerSpawn: { sourceMapCode: 'reed', sourceCellX: 8, sourceCellY: 8, random: false },
    });
    expect(proposal.decisions.map(({ key }) => key)).toEqual(['frontier:maps', 'frontier:spawn', 'frontier:ring']);
    expect(proposal.decisions.every((decision) => !('choice' in decision))).toBe(true);
    expect(proposal.decisions[2].message).toBe('The Portal Connector rings reed → silt with 4 portals');
    expect(proposeTopology(sourceOf({ mapCodes: ['reed', 'silt'], maps: MAPS() }))).toEqual(proposal);
  });

  it('keeps the maps, saved cells, portals and spawn of a live world, and rings the missing map from the first free exit', () => {
    const frontier = {
      code: 'frontier',
      cyberiaMapCodes: ['gate', 'dock'],
      portals: [edge('gate', [1, 1], 'dock', [2, 2]), edge('dock', [2, 2], 'gate', [1, 1])],
      mapLayout: [
        { mapCode: 'gate', x: 4, y: 4 },
        { mapCode: 'dock', x: 0, y: 0 },
      ],
      playerSpawn: { sourceMapCode: 'gate', sourceCellX: 8, sourceCellY: 8 },
    };
    const source = sourceOf({ mapCodes: ['reed'], instances: [frontier], maps: MAPS() });
    const { instances, decisions } = proposeTopology(source);
    expect(instances[0]).toMatchObject({ baseRevision: 1, base: instanceTopology(frontier) });
    const { document } = instances[0];
    expect(document.cyberiaMapCodes).toEqual(['gate', 'dock', 'reed']);
    expect(document.mapLayout).toEqual([
      { mapCode: 'gate', x: 4, y: 4 },
      { mapCode: 'dock', x: 0, y: 0 },
      { mapCode: 'reed', x: 1, y: 0 },
    ]);
    expect(document.portals).toEqual([
      ...frontier.portals,
      edge('gate', [5, 5], 'reed', [1, 1]),
      edge('reed', [1, 1], 'gate', [5, 5]),
      edge('reed', [14, 14], 'gate', [-1, -1], 'inter-random'),
    ]);
    expect(document.playerSpawn).toEqual({ sourceMapCode: 'gate', sourceCellX: 8, sourceCellY: 8, random: false });
    expect(decisions.find(({ key }) => key === 'frontier:reach:reed').message).toBe(
      'World frontier reaches reed through the free portal entity at gate (5, 5). The Portal Connector rings gate → reed with 3 portals',
    );
  });

  it('rings from the semantically nearest map, never from a map that only sits next to it', () => {
    const frontier = {
      code: 'frontier',
      cyberiaMapCodes: ['reed', 'gate'],
      portals: [edge('reed', [1, 1], 'gate', [1, 1]), edge('gate', [1, 1], 'reed', [1, 1])],
      mapLayout: [
        { mapCode: 'reed', x: 0, y: 0 },
        { mapCode: 'gate', x: 5, y: 5 },
      ],
      playerSpawn: { sourceMapCode: 'reed', sourceCellX: 8, sourceCellY: 8 },
    };
    const source = sourceOf({ mapCodes: ['cove'], instances: [frontier], maps: MAPS() });
    const { instances, decisions } = proposeTopology(source);
    expect(instances[0].document.mapLayout.find(({ mapCode }) => mapCode === 'cove')).toEqual({
      mapCode: 'cove',
      x: 1,
      y: 0,
    });
    expect(decisions.find(({ key }) => key === 'frontier:reach:cove').message).toContain(
      'through the free portal entity at gate (5, 5). The Portal Connector rings gate → cove',
    );
  });

  it('leaves a saga map in the world that owns it, and holds that world in the scope as it is', () => {
    const harbor = {
      code: 'harbor',
      cyberiaMapCodes: ['harbor-dock'],
      portals: [],
      mapLayout: [],
      playerSpawn: { random: true },
    };
    const source = sourceOf({ mapCodes: ['reed', 'harbor-dock'], instances: [harbor], maps: MAPS() });
    const { instances } = proposeTopology(source);
    expect(instanceScope(source)).toEqual(['frontier', 'harbor']);
    expect(instances.map(({ code, document }) => [code, document.cyberiaMapCodes])).toEqual([
      ['frontier', ['reed']],
      ['harbor', ['harbor-dock']],
    ]);
    expect(instances[1].document).toEqual(instances[1].base);
  });

  it('joins the one universe the owners of its places share, linked both ways to each, on the first free cell', () => {
    const harbor = { code: 'harbor', cyberiaMapCodes: ['harbor-dock'], portals: [], mapLayout: [], playerSpawn: {} };
    const cyberia = {
      code: 'cyberia',
      instances: [{ instanceCode: 'harbor', x: 0, y: 0 }],
      links: [],
    };
    const source = {
      ...sourceOf({ mapCodes: ['reed'], instances: [harbor], universes: [cyberia], related: ['harbor'], maps: MAPS() }),
      hostsUniverses: true,
    };
    const { universes, universe, decisions } = proposeTopology(source);
    expect(universe).toEqual({ code: 'cyberia', origin: 'related' });
    expect(universes).toEqual([
      {
        code: 'cyberia',
        baseRevision: 1,
        base: { instances: cyberia.instances, links: [] },
        document: {
          instances: [
            { instanceCode: 'harbor', x: 0, y: 0 },
            { instanceCode: 'frontier', x: 1, y: 0 },
          ],
          links: [{ sourceInstanceCode: 'frontier', targetInstanceCode: 'harbor', bidirectional: true }],
        },
      },
    ]);
    expect(decisions.at(-1)).toEqual({
      key: 'frontier:universe',
      subject: 'universe:cyberia',
      message:
        'World frontier joins universe cyberia, linked both ways to harbor: the saga places content in its worlds',
    });
  });

  it('proposes no universe when the owners of its places belong to several, and the check warns', async () => {
    const source = {
      ...sourceOf({
        mapCodes: ['reed'],
        instances: [
          { code: 'harbor', cyberiaMapCodes: ['harbor-dock'], portals: [], mapLayout: [], playerSpawn: {} },
          { code: 'isle', cyberiaMapCodes: ['cove'], portals: [], mapLayout: [], playerSpawn: {} },
        ],
        universes: [
          { code: 'east', instances: [{ instanceCode: 'harbor', x: 0, y: 0 }], links: [] },
          { code: 'west', instances: [{ instanceCode: 'isle', x: 0, y: 0 }], links: [] },
        ],
        related: ['harbor', 'isle'],
        maps: MAPS(),
      }),
      hostsUniverses: true,
    };
    const proposal = proposeTopology(source);
    expect(proposal).toMatchObject({ universes: [], universe: null });
    const checks = await checkTopology({ source, topology: candidateOf(source, proposal), options: {} });
    expect(checks).toMatchObject({ status: 'ready', errors: [] });
    expect(checks.warnings.map(({ key }) => key)).toContain('frontier:outside');
  });

  it('starts a universe of its own with no link, beside an unrelated universe too: shared content never links worlds', () => {
    const empty = { ...sourceOf({ mapCodes: ['reed'], maps: MAPS() }), hostsUniverses: true };
    const { universes, universe, decisions } = proposeTopology(empty);
    expect(universe).toEqual({ code: 'frontier', origin: 'own' });
    expect(universes).toEqual([
      {
        code: 'frontier',
        baseRevision: null,
        base: null,
        document: { instances: [{ instanceCode: 'frontier', x: 0, y: 0 }], links: [] },
      },
    ]);
    expect(decisions.at(-1)).toEqual({
      key: 'frontier:universe',
      subject: 'universe:frontier',
      message: 'World frontier starts universe frontier of its own: one member, no link; players launch it directly',
    });
    expect(proposeTopology(empty)).toEqual(proposeTopology(empty));
    const unrelated = {
      ...sourceOf({
        mapCodes: ['reed'],
        universes: [{ code: 'east', instances: [{ instanceCode: 'harbor', x: 0, y: 0 }], links: [] }],
        maps: MAPS(),
      }),
      hostsUniverses: true,
    };
    expect(proposeTopology(unrelated).universes).toEqual(universes);
  });
});

describe('the checks of a world topology candidate', () => {
  it('makes a five-map world in a universe of one member ready for one approval, with no decision', async () => {
    const source = {
      ...sourceOf({ mapCodes: ['reed', 'silt', 'gate', 'dock', 'cove'], maps: MAPS() }),
      hostsUniverses: true,
    };
    const topology = candidateOf(source, proposeTopology(source));
    expect(topology.universes[0].document).toEqual({
      instances: [{ instanceCode: 'frontier', x: 0, y: 0 }],
      links: [],
    });
    const checks = await checkTopology({ source, topology, options: {} });
    expect(checks).toMatchObject({
      status: 'ready',
      label: 'Ready for approval · candidate revision 1',
      errors: [],
      warnings: [],
    });
    expect(checks.documents[0]).toMatchObject({
      kind: 'instance',
      state: 'new',
      reachable: ['reed', 'silt', 'gate', 'dock', 'cove'],
    });
    expect(checksSummary(checks)).toEqual({
      status: 'ready',
      label: 'Ready for approval · candidate revision 1',
      errors: [],
      warnings: [],
    });
  });

  it('blocks a candidate that leaves a map of the saga out of every world', async () => {
    const source = sourceOf({ mapCodes: ['reed', 'silt', 'gate'], maps: MAPS() });
    const proposal = proposeTopology(source);
    const [entry] = proposal.instances;
    const without = {
      ...entry,
      document: {
        ...entry.document,
        cyberiaMapCodes: entry.document.cyberiaMapCodes.filter((code) => code !== 'gate'),
        portals: entry.document.portals.filter(
          ({ sourceMapCode, targetMapCode }) => sourceMapCode !== 'gate' && targetMapCode !== 'gate',
        ),
        mapLayout: entry.document.mapLayout.filter(({ mapCode }) => mapCode !== 'gate'),
      },
    };
    const checks = await checkTopology({
      source,
      topology: candidateOf(source, { ...proposal, instances: [without] }),
      options: {},
    });
    expect(checks.status).toBe('blocked');
    expect(checks.errors).toEqual([
      {
        level: 'error',
        key: 'frontier:map:gate:omitted',
        subject: 'instance:frontier',
        message: 'Map gate of the saga is in no world: add it to world frontier in the Instance Studio',
      },
    ]);
  });

  it('lets a removed route pass, and calls a candidate the live world holds applied', async () => {
    const frontier = {
      code: 'frontier',
      cyberiaMapCodes: ['gate', 'dock'],
      portals: [edge('gate', [1, 1], 'dock', [2, 2]), edge('dock', [2, 2], 'gate', [1, 1])],
      mapLayout: [],
      playerSpawn: { random: true },
    };
    const source = sourceOf({ mapCodes: ['gate'], instances: [frontier], maps: MAPS() });
    const [entry] = proposeTopology(source).instances;
    const removed = { ...entry, document: { ...entry.document, portals: [entry.document.portals[0]] } };
    const topology = candidateOf(source, { instances: [removed], universes: [], decisions: [] });
    expect(await checkTopology({ source, topology, options: {} })).toMatchObject({ status: 'ready', errors: [] });
    const applied = {
      ...source,
      instances: new Map([['frontier', { ...frontier, ...removed.document, revision: 2 }]]),
    };
    const checked = await checkTopology({ source: applied, topology, options: {} });
    expect(checked.errors).toEqual([]);
    expect(checked.documents[0].state).toBe('applied');
  });

  it('calls a candidate of another approved revision or procedural run stale', async () => {
    const source = sourceOf({ mapCodes: ['reed', 'silt'], maps: MAPS() });
    const topology = candidateOf(source, proposeTopology(source));
    const other = { ...source, procedural: 'procedural-run-2' };
    expect(await checkTopology({ source: other, topology, options: {} })).toMatchObject({
      status: 'stale',
      label: expect.stringContaining('run the World Topology Auto Run again'),
    });
    expect(sourceFingerprint(other, topology)).not.toBe(topology.source.fingerprint);
  });
});

describe('the reconciliation of an imported world with a new saga map', () => {
  // An imported world whose ten portals use each portal entity of its four maps: no exit is free.
  const live = () => ({
    code: 'strata',
    revision: 14,
    cyberiaMapCodes: ['foliage', 'outpost', 'array', 'buffer'],
    portals: [
      edge('foliage', [27, 56], 'outpost', [16, 10]),
      edge('outpost', [51, 6], 'array', [7, 18]),
      edge('array', [7, 18], 'buffer', [24, 12]),
      edge('buffer', [24, 12], 'foliage', [53, 5]),
      edge('foliage', [53, 5], 'foliage', [-1, -1], 'intra-random'),
      edge('outpost', [16, 10], 'buffer', [-1, -1], 'inter-random'),
      edge('outpost', [35, 38], 'outpost', [16, 10], 'intra-portal'),
      edge('array', [58, 58], 'buffer', [-1, -1], 'inter-random'),
      edge('buffer', [31, 25], 'foliage', [53, 5]),
      edge('buffer', [42, 13], 'buffer', [-1, -1], 'intra-random'),
    ],
    mapLayout: [
      { mapCode: 'outpost', x: 2, y: -1 },
      { mapCode: 'array', x: 1, y: 0 },
      { mapCode: 'buffer', x: 1, y: 1 },
    ],
    playerSpawn: { sourceMapCode: 'array', sourceCellX: 35, sourceCellY: 55 },
  });
  const MAPS = () => [
    map('foliage', [portal(27, 56, 'inter-random'), portal(53, 5, 'inter-random')], { gridX: 64, gridY: 64 }),
    map('outpost', [portal(51, 6), portal(16, 10), portal(35, 38)], { gridX: 64, gridY: 64 }),
    map('array', [portal(7, 18, 'inter-random'), portal(58, 58, 'inter-random')], { gridX: 64, gridY: 64 }),
    map('buffer', [portal(24, 12, 'inter-random'), portal(31, 25, 'inter-random'), portal(42, 13, 'inter-random')], {
      gridX: 128,
      gridY: 64,
    }),
    map('apex', [portal(16, 29, 'inter-random'), portal(55, 62, 'inter-random')], {
      gridX: 64,
      gridY: 64,
      state: 'draft',
    }),
  ];
  const strataSource = (instance = live(), maps = MAPS()) => ({
    ...sourceOf({
      mapCodes: [...live().cyberiaMapCodes, 'apex'],
      instances: [instance],
      universes: [{ code: 'cyberia', instances: [{ instanceCode: 'strata', x: 0, y: 0 }], links: [] }],
      maps,
    }),
    saga: {
      code: 'strata',
      world: 'strata',
      mapCodes: [...live().cyberiaMapCodes, 'apex'],
      placeCodes: [],
      related: [],
      shell: {},
    },
    hostsUniverses: true,
    nearness: () => 2,
  });
  const ownOf = (checks) => checks.documents.find(({ kind, code }) => kind === 'instance' && code === 'strata');

  it('keeps the world and its universe, and reaches the new map through the entity of a portal within one map', async () => {
    const source = strataSource();
    const proposal = proposeTopology(source);
    const [world] = proposal.instances;
    expect(world).toMatchObject({ code: 'strata', baseRevision: 14 });
    expect(proposal.universe).toEqual({ code: 'cyberia', origin: 'member' });
    expect(proposal.universes).toEqual([
      {
        code: 'cyberia',
        baseRevision: 1,
        base: { instances: [{ instanceCode: 'strata', x: 0, y: 0 }], links: [] },
        document: { instances: [{ instanceCode: 'strata', x: 0, y: 0 }], links: [] },
      },
    ]);
    expect(world.document.cyberiaMapCodes).toEqual(['foliage', 'outpost', 'array', 'buffer', 'apex']);
    expect(world.document.playerSpawn).toEqual({
      sourceMapCode: 'array',
      sourceCellX: 35,
      sourceCellY: 55,
      random: false,
    });
    const checks = await checkTopology({ source, topology: candidateOf(source, proposal), options: {} });
    expect(checks).toMatchObject({ status: 'ready', errors: [], warnings: [] });
    expect(ownOf(checks).reachable).toEqual(['foliage', 'outpost', 'array', 'buffer', 'apex']);
    const changed = ownOf(checks).diff.portals.filter(({ change }) => change !== 'unchanged');
    expect(changed.map(({ key, change, after }) => [key, change, after.targetMapCode, after.portalMode])).toEqual([
      ['apex@16,29', 'added', 'foliage', 'inter-random'],
      ['apex@55,62', 'added', 'foliage', 'inter-random'],
      ['foliage@53,5', 'redirected', 'apex', 'inter-random'],
    ]);
    expect(proposal.decisions.map(({ key }) => key)).toEqual(['strata:maps', 'strata:reach:apex', 'strata:universe']);
    expect(proposal.decisions[2].message).toBe(
      'World strata stays in universe cyberia, the live universe that holds it',
    );
    expect(proposal.decisions[1].message).toMatch(
      /^World strata reaches apex through the portal at foliage \(53, 5\), which led within its own map/,
    );
    expect(proposeTopology(source)).toEqual(proposal);
  });

  it('reconciles the candidate again into itself: a second run adds no portal, cell or member', () => {
    const source = strataSource();
    const first = proposeTopology(source);
    const again = proposeTopology(source, candidateOf(source, first));
    expect(again.instances).toEqual(first.instances);
    expect(again.universes).toEqual(first.universes);
    expect(again.decisions).toEqual([]);
  });

  it('keeps an edit the moderator saved into the candidate, and repairs only what the edit left out', () => {
    const source = strataSource();
    const first = proposeTopology(source);
    const [world] = first.instances;
    const edited = {
      ...world,
      document: {
        ...world.document,
        portals: [
          ...live().portals.filter(
            ({ sourceMapCode, sourceCellX }) => !(sourceMapCode === 'array' && sourceCellX === 58),
          ),
          edge('array', [58, 58], 'apex', [-1, -1], 'inter-random'),
          edge('apex', [16, 29], 'array', [-1, -1], 'inter-random'),
        ],
      },
    };
    const candidate = candidateOf(source, { ...first, instances: [edited] });
    const proposal = proposeTopology(source, candidate);
    expect(proposal.instances[0].document).toEqual(edited.document);
    expect(proposal.decisions).toEqual([]);
    const cut = {
      ...world,
      document: { ...world.document, portals: live().portals },
    };
    const repaired = proposeTopology(source, candidateOf(source, { ...first, instances: [cut] }));
    expect(repaired.decisions.map(({ key }) => key)).toEqual(['strata:reach:apex']);
    expect(repaired.instances[0].document.portals.slice(0, 4)).toEqual(live().portals.slice(0, 4));
  });

  it('starts from the candidate entry as it is: a live world that moved makes the workflow stale, never a merge', () => {
    const source = strataSource();
    const [world] = proposeTopology(source).instances;
    const candidate = candidateOf(source, { instances: [world], universes: [], decisions: [] });
    const moved = { ...live(), revision: 15, mapLayout: [...live().mapLayout, { mapCode: 'foliage', x: 0, y: 2 }] };
    const proposal = proposeTopology(strataSource(moved), candidate);
    expect(proposal.instances[0]).toEqual({
      code: 'strata',
      baseRevision: 14,
      base: world.base,
      document: world.document,
    });
    expect(proposal.decisions.filter(({ subject }) => subject === 'instance:strata')).toEqual([]);
  });

  it('drops a portal the candidate added that the maps no longer resolve, and keeps every live portal', () => {
    const source = strataSource();
    const [world] = proposeTopology(source).instances;
    const stale = {
      ...world,
      document: {
        ...world.document,
        portals: [...world.document.portals, edge('apex', [3, 29], 'array', [-1, -1], 'inter-random')],
      },
    };
    const proposal = proposeTopology(source, candidateOf(source, { instances: [stale], universes: [], decisions: [] }));
    expect(proposal.instances[0].document.portals).toEqual(world.document.portals);
    expect(proposal.decisions.find(({ key }) => key === 'strata:resolved').message).toBe(
      'World strata drops 1 candidate portal the maps no longer resolve: apex@3,29',
    );
  });

  it('continues a route through the new map when every portal of the reached maps carries a route', async () => {
    const ring = {
      code: 'strata',
      cyberiaMapCodes: ['array', 'buffer'],
      portals: [edge('array', [1, 1], 'buffer', [2, 2]), edge('buffer', [2, 2], 'array', [1, 1])],
      mapLayout: [],
      playerSpawn: { sourceMapCode: 'array', sourceCellX: 8, sourceCellY: 8 },
    };
    const maps = [
      map('array', [portal(1, 1)]),
      map('buffer', [portal(2, 2)]),
      map('apex', [portal(4, 4), portal(9, 9)]),
    ];
    const source = {
      ...sourceOf({ mapCodes: ['array', 'buffer', 'apex'], instances: [ring], maps }),
      saga: { ...strataSource().saga, mapCodes: ['array', 'buffer', 'apex'] },
    };
    const proposal = proposeTopology(source);
    const checks = await checkTopology({ source, topology: candidateOf(source, proposal), options: {} });
    expect(checks.errors).toEqual([]);
    expect(ownOf(checks).reachable).toEqual(['array', 'buffer', 'apex']);
    expect(proposal.instances[0].document.portals).toEqual([
      edge('buffer', [2, 2], 'array', [1, 1]),
      edge('array', [1, 1], 'apex', [9, 9]),
      edge('apex', [4, 4], 'buffer', [2, 2]),
      edge('apex', [9, 9], 'array', [-1, -1], 'inter-random'),
    ]);
    expect(proposal.decisions.at(-1).message).toMatch(
      /through the portal at array \(1, 1\) on its route to buffer: the route goes on from apex/,
    );
  });

  it('names the exact constraint when no exit can reach the new map without cutting a route', async () => {
    const ring = {
      code: 'strata',
      cyberiaMapCodes: ['array', 'buffer'],
      portals: [edge('array', [1, 1], 'buffer', [2, 2]), edge('buffer', [2, 2], 'array', [1, 1])],
      mapLayout: [],
      playerSpawn: { sourceMapCode: 'array', sourceCellX: 8, sourceCellY: 8 },
    };
    const maps = [map('array', [portal(1, 1)]), map('buffer', [portal(2, 2)]), map('apex', [])];
    const source = {
      ...sourceOf({ mapCodes: ['array', 'buffer', 'apex'], instances: [ring], maps }),
      saga: { ...strataSource().saga, mapCodes: ['array', 'buffer', 'apex'] },
    };
    const proposal = proposeTopology(source);
    expect(proposal.instances[0].document.portals).toEqual(ring.portals);
    const checks = await checkTopology({ source, topology: candidateOf(source, proposal), options: {} });
    expect(checks.status).toBe('blocked');
    expect(checks.errors.map(({ message }) => message)).toEqual([
      'No player reaches map apex from the entry on array: every exit of a map players reach is a route apex cannot go on from: connect it in the Instance Studio',
    ]);
  });

  it('keeps the newest automatic decision of each key in the candidate', () => {
    const older = [
      { key: 'strata:maps', message: 'takes apex' },
      { key: 'strata:reach:apex', message: 'old exit' },
    ];
    expect(decisionLog(older, [{ key: 'strata:reach:apex', message: 'new exit' }])).toEqual([
      { key: 'strata:maps', message: 'takes apex' },
      { key: 'strata:reach:apex', message: 'new exit' },
    ]);
  });
});

describe('the universe of the world of a saga', () => {
  const strata = {
    code: 'strata',
    cyberiaMapCodes: ['gate'],
    portals: [],
    mapLayout: [],
    playerSpawn: { random: true },
  };
  const universeSource = (universes, related = []) => ({
    ...sourceOf({ mapCodes: ['gate'], instances: [strata], universes, related, maps: MAPS() }),
    saga: { code: 'strata', world: 'strata', mapCodes: ['gate'], placeCodes: [], related, shell: {} },
    hostsUniverses: true,
  });
  const ownUniverse = (code) => ({
    code,
    baseRevision: null,
    base: null,
    document: { instances: [{ instanceCode: 'strata', x: 0, y: 0 }], links: [] },
    revision: 1,
  });
  const cyberia = { code: 'cyberia', instances: [{ instanceCode: 'strata', x: 0, y: 0 }], links: [], revision: 3 };

  it('reuses the live universe that holds the world, and drops the universe of its own an earlier run proposed', async () => {
    const earlier = proposeTopology(universeSource([]));
    expect(earlier.universe).toEqual({ code: 'strata', origin: 'own' });
    const source = universeSource([cyberia]);
    const candidate = candidateOf(universeSource([]), earlier);
    const checks = await checkTopology({ source, topology: candidate, options: {} });
    expect(checks.status).toBe('blocked');
    expect(checks.memberships).toEqual({
      world: 'strata',
      live: 'cyberia',
      candidate: [
        { code: 'cyberia', state: 'persisted' },
        { code: 'strata', state: 'new' },
      ],
    });
    expect(checks.errors.find(({ key }) => key === 'strata:universes').message).toBe(
      'World strata belongs to one universe, and the candidate puts it in cyberia (live) and strata (new: the publication creates it): remove it from all but one in the Universe Studio',
    );
    const proposal = proposeTopology(source, candidate);
    expect(targetUniverse(source, candidate)).toEqual({ code: 'cyberia', origin: 'member' });
    expect(proposal.universe).toEqual({ code: 'cyberia', origin: 'member' });
    expect(proposal.universes).toEqual([
      {
        code: 'cyberia',
        baseRevision: 3,
        base: { instances: cyberia.instances, links: [] },
        document: { instances: cyberia.instances, links: [] },
      },
    ]);
    expect(proposal.decisions.map(({ key }) => key)).toEqual(['strata:leaves:strata', 'strata:universe']);
    const reconciled = candidateOf(source, proposal);
    expect(await checkTopology({ source, topology: reconciled, options: {} })).toMatchObject({
      status: 'ready',
      errors: [],
    });
    const again = proposeTopology(source, reconciled);
    expect(again.universes).toEqual(proposal.universes);
    expect(again.decisions).toEqual([]);
  });

  it('keeps the universe a moderator chose and lets the world leave every other universe of the candidate', () => {
    const east = { code: 'east', instances: [{ instanceCode: 'harbor', x: 0, y: 0 }], links: [], revision: 2 };
    const source = universeSource([east]);
    const earlier = proposeTopology(source);
    const chosen = {
      code: 'east',
      baseRevision: 2,
      base: { instances: east.instances, links: [] },
      document: { instances: [...east.instances, { instanceCode: 'strata', x: 3, y: 0 }], links: [] },
      revision: 1,
    };
    const candidate = candidateOf(source, {
      ...earlier,
      universe: { code: 'east', origin: 'chosen' },
      universes: [ownUniverse('strata'), chosen],
    });
    const proposal = proposeTopology(source, candidate);
    expect(proposal.universe).toEqual({ code: 'east', origin: 'chosen' });
    expect(proposal.universes).toEqual([
      { code: 'east', baseRevision: 2, base: chosen.base, document: chosen.document },
    ]);
    expect(proposal.decisions.map(({ key }) => key)).toEqual(['strata:leaves:strata']);
  });

  it('blocks a candidate that moves the world out of the live universe that holds it', async () => {
    const source = universeSource([cyberia]);
    const proposal = proposeTopology(source);
    const moved = candidateOf(source, {
      ...proposal,
      universes: [{ ...proposal.universes[0], document: { instances: [], links: [] } }],
    });
    const checks = await checkTopology({ source, topology: moved, options: {} });
    expect(checks.errors.map(({ key }) => key)).toEqual(['strata:universe:cyberia']);
    expect(checks.errors[0].message).toBe(
      'World strata belongs to universe cyberia in the live state: the saga keeps it there. Add it back to universe cyberia in the Universe Studio',
    );
  });
});
