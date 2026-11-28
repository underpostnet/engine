/**
 * Central Portal Connector — pure-function module.
 *
 * Sole responsibility: build, validate, and connect portal topology for a CyberiaInstance. Given map
 * documents with portal entities, it produces a minimal ring that guarantees full reachability, then
 * connects every remaining portal entity by its subtype.
 *
 * Every choice is seeded: the same map codes, portal entities, subtypes and seed give the same
 * portals. An edge is made only when the runtime can resolve it; a ring link it cannot make is named
 * in `unsatisfied`, never filled with a placeholder cell.
 *
 * Shared by the backend (CyberiaInstanceService.portalConnect, the population working graph and the
 * Saga Engine topology) so the same logic runs everywhere without a DB dependency.
 *
 * All exported functions are stateless and synchronous.
 *
 * @module src/api/cyberia-instance/cyberia-portal-connector
 */
import { seededRandom } from '../../client/components/objectlayer-studio/PixelRegion.js';
import { deriveSeed } from '../../projects/cyberia/procedural/core/seed.js';

// ── Portal mode constants ────────────────────────────────────────────────────

/**
 * Canonical portal mode strings.
 * @enum {string}
 */
const PORTAL_MODES = Object.freeze({
  INTER_PORTAL: 'inter-portal', // teleport to a portal on another map
  INTER_RANDOM: 'inter-random', // teleport to a random spot on another map
  INTRA_RANDOM: 'intra-random', // teleport to a random spot on the same map
  INTRA_PORTAL: 'intra-portal', // teleport to a portal on the same map
});

/**
 * All portal mode values as an array (for seeded selection).
 * @type {string[]}
 */
const PORTAL_MODE_LIST = Object.values(PORTAL_MODES);

/** The subtypes a ring link may start from: the ones that leave the map, and no subtype. */
const LEAVING = Object.freeze(['', PORTAL_MODES.INTER_PORTAL, PORTAL_MODES.INTER_RANDOM]);

/** The target cell of a random mode: the runtime spawns on any walkable cell of the target map. */
const RANDOM_CELL = -1;

const subtypeOf = (entity) => entity.portalSubtype || '';
const byCell = (a, b) => (a.initCellY ?? 0) - (b.initCellY ?? 0) || (a.initCellX ?? 0) - (b.initCellX ?? 0);

// ── Portal topology builders ─────────────────────────────────────────────────

/**
 * Extract all portal-type entities from each map document and build a lookup
 * `{ [mapCode]: portalEntity[] }`, each list in cell order.
 *
 * @param {Array<{ code: string, entities: Array<{ entityType: string, portalSubtype?: string, initCellX: number, initCellY: number }> }>} maps
 * @returns {Record<string, object[]>}
 */
function indexPortalEntities(maps) {
  const idx = {};
  for (const map of maps) {
    idx[map.code] = (map.entities || []).filter((e) => e.entityType === 'portal').sort(byCell);
  }
  return idx;
}

/** The seed of a topology: the seed it was given and every input that decides an edge. */
const topologySeed = (orderedCodes, portalIndex, seed) =>
  deriveSeed(
    seed,
    ...orderedCodes.flatMap((code) => [
      code,
      ...(portalIndex[code] || []).map((e) => `${e.initCellX ?? 0},${e.initCellY ?? 0}:${subtypeOf(e)}`),
    ]),
  );

/** One portal edge from a source entity. */
const edgeOf = (sourceMapCode, source, targetMapCode, portalMode, target = null) => ({
  sourceMapCode,
  sourceCellX: source.initCellX ?? 0,
  sourceCellY: source.initCellY ?? 0,
  targetMapCode,
  targetCellX: target ? (target.initCellX ?? 0) : RANDOM_CELL,
  targetCellY: target ? (target.initCellY ?? 0) : RANDOM_CELL,
  portalMode,
});

/**
 * Build portal edges from a set of maps with portal entities.
 *
 * Phase 1 — **Ring guarantee**: each map links to the next in a circle (0→1→…→n-1→0) so that every map
 * is reachable from every other map. A link starts from a free portal entity that leaves the map (no
 * subtype, `inter-portal` or `inter-random`). It lands on a portal entity of the next map, or on a
 * random cell of it when that map has no portal entity or the source is `inter-random`. A map with no
 * such entity is named in `unsatisfied`.
 *
 * Phase 2 — **Extra edges**: each remaining portal entity produces an edge by its `portalSubtype`, or
 * by a seeded mode among the ones the maps can resolve when it has none:
 *   inter-portal  → portal on a DIFFERENT map
 *   inter-random  → random pos on a DIFFERENT map
 *   intra-random  → random pos on the SAME map
 *   intra-portal  → another portal on the SAME map
 * An entity whose subtype no map can resolve gets no edge.
 *
 * @param {string[]} orderedCodes  Map codes in instance order.
 * @param {Record<string, object[]>} portalIndex  From `indexPortalEntities`.
 * @param {{ seed?: string|number }} [options]  The seed of the choices.
 * @returns {{ portals: object[], topology: string, unsatisfied: Array<{ mapCode: string, targetMapCode: string, reason: string }> }}
 */
function buildTopologyFromSubtypes(orderedCodes, portalIndex, { seed = '' } = {}) {
  const n = orderedCodes.length;
  if (n < 1) return { portals: [], topology: 'none', unsatisfied: [] };

  const random = seededRandom(topologySeed(orderedCodes, portalIndex, seed));
  const pick = (list) => list[Math.floor(random() * list.length)];
  const portals = [];
  const unsatisfied = [];
  const used = new Set();

  // ── Phase 1: Guaranteed ring ────────────────────────────────────────
  if (n >= 2) {
    for (let i = 0; i < n; i++) {
      const srcCode = orderedCodes[i];
      const tgtCode = orderedCodes[(i + 1) % n];
      const landings = portalIndex[tgtCode] || [];
      const free = (portalIndex[srcCode] || []).filter((e) => !used.has(e) && LEAVING.includes(subtypeOf(e)));
      const usable = free.filter((e) => subtypeOf(e) !== PORTAL_MODES.INTER_PORTAL || landings.length > 0);
      const srcEnt = usable.find((e) => subtypeOf(e) !== PORTAL_MODES.INTER_RANDOM) ?? usable[0];
      if (!srcEnt) {
        unsatisfied.push({
          mapCode: srcCode,
          targetMapCode: tgtCode,
          reason:
            free.length > 0
              ? `Its inter-portal entities find no portal entity on ${tgtCode} to land on`
              : 'No free portal entity leaves the map',
        });
        continue;
      }
      used.add(srcEnt);
      const mode =
        subtypeOf(srcEnt) === PORTAL_MODES.INTER_RANDOM || landings.length === 0
          ? PORTAL_MODES.INTER_RANDOM
          : PORTAL_MODES.INTER_PORTAL;
      portals.push(edgeOf(srcCode, srcEnt, tgtCode, mode, mode === PORTAL_MODES.INTER_PORTAL ? pick(landings) : null));
    }
  }

  // ── Phase 2: Extra edges from remaining portals ─────────────────────
  for (const srcCode of orderedCodes) {
    const allOnMap = portalIndex[srcCode] || [];
    const others = orderedCodes.filter((code) => code !== srcCode);
    const landingMaps = others.filter((code) => (portalIndex[code] || []).length > 0);
    for (const srcEnt of allOnMap.filter((e) => !used.has(e))) {
      const sameMap = allOnMap.filter(
        (e) => e !== srcEnt && (e.initCellX !== srcEnt.initCellX || e.initCellY !== srcEnt.initCellY),
      );
      const resolves = {
        [PORTAL_MODES.INTER_PORTAL]: landingMaps.length > 0,
        [PORTAL_MODES.INTER_RANDOM]: others.length > 0,
        [PORTAL_MODES.INTRA_RANDOM]: true,
        [PORTAL_MODES.INTRA_PORTAL]: sameMap.length > 0,
      };
      const mode = subtypeOf(srcEnt) || pick(PORTAL_MODE_LIST.filter((entry) => resolves[entry]));
      if (!resolves[mode]) continue;
      switch (mode) {
        case PORTAL_MODES.INTER_PORTAL: {
          const tgtCode = pick(landingMaps);
          portals.push(edgeOf(srcCode, srcEnt, tgtCode, mode, pick(portalIndex[tgtCode])));
          break;
        }
        case PORTAL_MODES.INTER_RANDOM:
          portals.push(edgeOf(srcCode, srcEnt, pick(others), mode));
          break;
        case PORTAL_MODES.INTRA_RANDOM:
          portals.push(edgeOf(srcCode, srcEnt, srcCode, mode));
          break;
        case PORTAL_MODES.INTRA_PORTAL:
          portals.push(edgeOf(srcCode, srcEnt, srcCode, mode, pick(sameMap)));
          break;
      }
    }
  }

  return { portals, topology: n === 1 ? 'intra-only' : 'ring+mixed', unsatisfied };
}

/**
 * Central portal-connect pipeline.
 *
 * Given an instance's ordered map codes and the full map documents (with entities), returns the
 * auto-generated portal edge list. The same input and seed give the same portals.
 *
 * @param {string[]} mapCodes       Instance's `cyberiaMapCodes` array.
 * @param {Array<{ code: string, entities: object[] }>} maps  Map documents (lean or JSON).
 * @param {{ seed?: string|number }} [options]  The seed of the choices.
 * @returns {{ portals: object[], topology: string, mapCount: number, unsatisfied: object[], message?: string }}
 */
function connectPortals(mapCodes, maps, { seed = '' } = {}) {
  if (!mapCodes || mapCodes.length < 1) {
    return {
      portals: [],
      topology: 'none',
      mapCount: mapCodes?.length ?? 0,
      unsatisfied: [],
      message: 'Need at least 1 map.',
    };
  }

  const portalIndex = indexPortalEntities(maps);

  // Filter to codes that actually exist in the fetched maps.
  const knownCodes = new Set(maps.map((m) => m.code));
  const ordered = mapCodes.filter((c) => knownCodes.has(c));
  if (ordered.length < 1) {
    return { portals: [], topology: 'none', mapCount: 0, unsatisfied: [], message: 'Need at least 1 map.' };
  }

  const { portals, topology, unsatisfied } = buildTopologyFromSubtypes(ordered, portalIndex, { seed });
  return { portals, topology, mapCount: ordered.length, unsatisfied };
}

/**
 * The maps a player reaches from the entry maps through portal edges.
 * @param {string[]} entries
 * @param {object[]} portals
 * @returns {Set<string>}
 */
function reachableMaps(entries, portals) {
  const reached = new Set(entries);
  const queue = [...reached];
  while (queue.length > 0) {
    const code = queue.shift();
    for (const { sourceMapCode, targetMapCode } of portals)
      if (sourceMapCode === code && !reached.has(targetMapCode)) {
        reached.add(targetMapCode);
        queue.push(targetMapCode);
      }
  }
  return reached;
}

/**
 * What the portals of an instance connect, and what they leave out: the maps a player cannot reach
 * from the entry maps, the portals whose source cell holds no portal entity, the portals that name a
 * map outside the instance, and the portal entities no portal starts from. The runtime drops a portal
 * outside the instance or without a portal entity, so neither one connects a map.
 *
 * @param {string[]} mapCodes  Instance's `cyberiaMapCodes` array.
 * @param {Array<{ code: string, entities: object[] }>} maps  Map documents (lean or JSON).
 * @param {object[]} portals  The portal edges of the instance.
 * @param {{ entries?: string[] }} [options]  Where the walk starts: the first map by default.
 * @returns {{ maps: number, portalEntities: number, connections: number, unreachable: string[],
 *   unresolved: object[], invalid: object[], unconnected: object[] }}
 */
function portalTopology(mapCodes, maps, portals, { entries = mapCodes.slice(0, 1) } = {}) {
  const index = indexPortalEntities(maps.filter(({ code }) => mapCodes.includes(code)));
  const known = new Set(mapCodes);
  const numbered = portals.map((portal, at) => ({ at, ...portal }));
  const invalid = numbered.filter(
    ({ sourceMapCode, targetMapCode }) => !known.has(sourceMapCode) || !known.has(targetMapCode),
  );
  const atCell = (code, x, y) => (index[code] || []).some((e) => e.initCellX === x && e.initCellY === y);
  const unresolved = numbered.filter(
    ({ sourceMapCode, sourceCellX, sourceCellY }) =>
      known.has(sourceMapCode) && !atCell(sourceMapCode, sourceCellX, sourceCellY),
  );
  const valid = portals.filter(
    ({ sourceMapCode, targetMapCode }) => known.has(sourceMapCode) && known.has(targetMapCode),
  );
  const unconnected = Object.entries(index).flatMap(([code, entities]) =>
    entities
      .filter(
        (e) =>
          !valid.some(
            (p) => p.sourceMapCode === code && p.sourceCellX === e.initCellX && p.sourceCellY === e.initCellY,
          ),
      )
      .map((e) => ({ mapCode: code, cellX: e.initCellX, cellY: e.initCellY })),
  );
  const reached = reachableMaps(
    entries,
    valid.filter(({ sourceMapCode, sourceCellX, sourceCellY }) => atCell(sourceMapCode, sourceCellX, sourceCellY)),
  );
  return {
    maps: mapCodes.length,
    portalEntities: Object.values(index).reduce((sum, entities) => sum + entities.length, 0),
    connections: valid.length,
    unreachable: mapCodes.filter((code) => !reached.has(code)),
    unresolved,
    invalid,
    unconnected,
  };
}

// ── Public API ───────────────────────────────────────────────────────────────

export {
  // Portal topology
  connectPortals,
  buildTopologyFromSubtypes,
  indexPortalEntities,
  portalTopology,
  reachableMaps,
  // Portal modes
  PORTAL_MODES,
  PORTAL_MODE_LIST,
};
