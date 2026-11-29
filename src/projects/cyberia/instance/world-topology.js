/**
 * The topology of a world and of a universe, as the runtime reads it. Pure: the same documents give
 * the same findings, the same diff and the same cells.
 *
 * Three coordinate spaces stay apart. A placement cell is a position inside one map. A map layout
 * cell is the place of a map in the graph view of its instance. A universe member cell is the place
 * of an instance in the graph view of its universe. A layout cell never moves a portal, an entity or
 * a link, and two nodes side by side are not connected.
 *
 * The runtime contract of a portal (cyberia-server `instance_loader.go`): an edge whose source or
 * target map the instance does not load is dropped, and so is an edge whose source cell holds no
 * portal entity. The runtime binds one target to one portal entity, so the source endpoint is the
 * identity of an edge. A random mode spawns anywhere on the target map; a portal mode spawns near the
 * target cell. A new player spawns on the fixed cell of `playerSpawn`, else on a random walkable cell
 * of a random map. A universe link lets a player travel between two worlds (`routeLeads`): one link
 * per pair of members, one way or both ways.
 *
 * @module src/projects/cyberia/instance/world-topology.js
 * @namespace CyberiaWorldTopology
 */
import {
  PORTAL_MODES,
  graphLayoutDefect,
  resolveGraphLayout,
} from '../../../client/components/cyberia/SharedDefaultsCyberia.js';
import { portalTopology } from '../../../api/cyberia-instance/cyberia-portal-connector.js';
import { entrySpawn } from './entry-spawn.js';

/**
 * The fields of an instance that hold its topology: its maps, portals, layout and spawn.
 * @constant {ReadonlyArray<string>}
 * @memberof CyberiaWorldTopology
 */
export const INSTANCE_TOPOLOGY_FIELDS = Object.freeze(['cyberiaMapCodes', 'portals', 'mapLayout', 'playerSpawn']);

/**
 * The fields of a universe that hold its topology: its members with their cells, and its links.
 * @constant {ReadonlyArray<string>}
 * @memberof CyberiaWorldTopology
 */
export const UNIVERSE_TOPOLOGY_FIELDS = Object.freeze(['instances', 'links']);

/**
 * The changes a diff names.
 * @constant {ReadonlyArray<string>}
 * @memberof CyberiaWorldTopology
 */
export const TOPOLOGY_CHANGES = Object.freeze(['added', 'removed', 'redirected', 'moved', 'placed', 'unchanged']);

/** The portal modes that spawn on a random cell of the target map. */
const RANDOM_MODES = Object.freeze(['inter-random', 'intra-random']);

const cellOf = (x, y) => `${x},${y}`;
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * The identity of a portal edge: its source endpoint, since the runtime binds one target to one portal entity.
 * @param {{sourceMapCode:string, sourceCellX:number, sourceCellY:number}} portal
 * @returns {string}
 * @memberof CyberiaWorldTopology
 */
export const portalKey = ({ sourceMapCode, sourceCellX, sourceCellY }) =>
  `${sourceMapCode}@${cellOf(sourceCellX, sourceCellY)}`;

/**
 * The identity of a universe link: the pair of members, in either direction.
 * @param {{sourceInstanceCode:string, targetInstanceCode:string}} link
 * @returns {string}
 * @memberof CyberiaWorldTopology
 */
export const linkKey = ({ sourceInstanceCode, targetInstanceCode }) =>
  [sourceInstanceCode, targetInstanceCode].sort().join('~');

/**
 * Whether a portal mode keeps a player on its map.
 * @param {string} mode
 * @returns {boolean}
 * @memberof CyberiaWorldTopology
 */
export const sameMapMode = (mode) => String(mode ?? 'inter-portal').startsWith('intra-');

/**
 * Whether a portal mode spawns on a random cell of the target map.
 * @param {string} mode
 * @returns {boolean}
 * @memberof CyberiaWorldTopology
 */
export const randomMode = (mode) => RANDOM_MODES.includes(mode);

/**
 * The portal entities of a map, by cell, with the mode each one declares.
 * @param {{entities?:Object[]}} map
 * @param {(entity:Object)=>string} [modeOf] - The mode a portal entity declares, '' for none.
 * @returns {Map<string,{cellX:number, cellY:number, mode:string}>}
 * @memberof CyberiaWorldTopology
 */
export function portalEntities(map, modeOf = (entity) => entity.portalSubtype ?? '') {
  const cells = new Map();
  for (const entity of map?.entities ?? [])
    if (entity.entityType === 'portal') {
      const key = cellOf(entity.initCellX, entity.initCellY);
      if (!cells.has(key)) cells.set(key, { cellX: entity.initCellX, cellY: entity.initCellY, mode: modeOf(entity) });
    }
  return cells;
}

/** Whether an obstacle of a map covers a cell. */
const blocked = (map, cellX, cellY) =>
  (map?.entities ?? []).some(
    ({ entityType, initCellX, initCellY, dimX = 1, dimY = 1 }) =>
      entityType === 'obstacle' &&
      cellX >= initCellX &&
      cellX < initCellX + dimX &&
      cellY >= initCellY &&
      cellY < initCellY + dimY,
  );

/** Whether a cell lies on the grid of a map. */
const onGrid = (map, x, y) =>
  Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < (map.gridX || 16) && y < (map.gridY || 16);

/**
 * The entry of a world: where a new player spawns, as {@link entrySpawn} resolves it, with the maps it
 * starts on. A random spawn starts on any member map.
 * @param {Object} instance
 * @param {Map<string,Object>} maps
 * @returns {{mode:string, mapCode?:string, cellX?:number, cellY?:number, maps:string[]}}
 * @memberof CyberiaWorldTopology
 */
export function worldEntry(instance, maps) {
  const members = instance.cyberiaMapCodes ?? [];
  const spawn = entrySpawn(instance, members.map((code) => maps.get(code)).filter(Boolean));
  return { ...spawn, maps: spawn.mode === 'fixed' ? [spawn.mapCode] : spawn.mode === 'random' ? [...members] : [] };
}

/**
 * The findings of the topology of one world against its maps and the runtime contract. Each finding
 * has a stable `key`, a `level` (`error` or `warning`) and a message. A required map no player
 * reaches from the entry is an `error`; any other unreachable map is a `warning`. The portal
 * categories come from {@link portalTopology}, walked from the entry of the world.
 * @param {Object} params
 * @param {Object} params.instance - `code` and the {@link INSTANCE_TOPOLOGY_FIELDS}.
 * @param {Map<string,Object>} params.maps - The maps by code, with `gridX`, `gridY` and `entities`.
 * @param {string[]} [params.required] - The member maps players must reach.
 * @returns {{entry:Object, reachable:string[], findings:Array<{key:string, level:string, message:string}>}}
 * @memberof CyberiaWorldTopology
 */
export function instanceTopologyFindings({ instance, maps, required = [] }) {
  const { code } = instance;
  const members = instance.cyberiaMapCodes ?? [];
  const portals = instance.portals ?? [];
  const findings = [];
  const add = (level, key, message) => findings.push({ level, key: `${code}:${key}`, message });
  const label = ({ sourceMapCode, sourceCellX, sourceCellY }) =>
    `The portal at ${sourceMapCode} (${sourceCellX}, ${sourceCellY})`;
  const seen = new Set();
  for (const mapCode of members) {
    if (seen.has(mapCode)) add('error', `map:${mapCode}:twice`, `Map ${mapCode} is listed twice`);
    seen.add(mapCode);
    if (!maps.has(mapCode)) add('error', `map:${mapCode}:missing`, `Map ${mapCode} does not exist`);
  }
  const layout = graphLayoutDefect(members, instance.mapLayout ?? [], 'mapCode');
  if (layout) add('error', 'layout', `Invalid map layout: ${layout}`);

  const entry = worldEntry(instance, maps);
  const topology = portalTopology(members, [...maps.values()], portals, { entries: entry.maps });
  const dropped = new Set([...topology.invalid, ...topology.unresolved].map(({ at }) => at));
  for (const portal of topology.invalid)
    add(
      'error',
      `portal:${portalKey(portal)}`,
      `${label(portal)} leads to ${portal.targetMapCode}, a map outside the world: the runtime drops it`,
    );
  for (const portal of topology.unresolved)
    add(
      'error',
      `portal:${portalKey(portal)}:source`,
      `${label(portal)} stands on no portal entity: the runtime drops it`,
    );
  const sources = new Set();
  for (const [at, portal] of portals.entries()) {
    if (dropped.has(at)) continue;
    const key = `portal:${portalKey(portal)}`;
    const { sourceMapCode, targetMapCode, sourceCellX, sourceCellY, targetCellX, targetCellY } = portal;
    const mode = portal.portalMode ?? 'inter-portal';
    if (sources.has(portalKey(portal)))
      add('error', `${key}:twice`, `${label(portal)} starts two edges: the runtime keeps the last one only`);
    sources.add(portalKey(portal));
    if (!PORTAL_MODES.includes(mode)) add('error', `${key}:mode`, `${label(portal)} has an unknown mode ${mode}`);
    else if (sameMapMode(mode) !== (sourceMapCode === targetMapCode))
      add(
        'error',
        `${key}:mode`,
        `${label(portal)} is ${mode}, but it leads to ${sameMapMode(mode) ? 'another map' : 'its own map'}`,
      );
    const target = maps.get(targetMapCode);
    if (!target || randomMode(mode)) continue;
    if (!onGrid(target, targetCellX, targetCellY))
      add(
        'error',
        `${key}:target`,
        `${label(portal)} lands on (${targetCellX}, ${targetCellY}), outside the grid of ${targetMapCode}`,
      );
    else if (!portalEntities(target).has(cellOf(targetCellX, targetCellY)))
      add(
        'error',
        `${key}:target`,
        `${label(portal)} is ${mode}, but no portal entity stands at (${targetCellX}, ${targetCellY}) of ${targetMapCode}`,
      );
    else if (sourceMapCode === targetMapCode && sourceCellX === targetCellX && sourceCellY === targetCellY)
      add('error', `${key}:target`, `${label(portal)} leads to itself`);
  }

  if (entry.mode === 'unresolved')
    add(
      'error',
      'spawn',
      `The spawn names ${entry.mapCode} (${entry.cellX}, ${entry.cellY}), which is not a cell of a map of the world`,
    );
  else if (entry.mode === 'fixed' && blocked(maps.get(entry.mapCode), entry.cellX, entry.cellY))
    add(
      'warning',
      'spawn',
      `The spawn at ${entry.mapCode} (${entry.cellX}, ${entry.cellY}) stands in an obstacle: the runtime spawns on a random cell instead`,
    );
  for (const mapCode of topology.unreachable.filter((member) => maps.has(member)))
    add(
      required.includes(mapCode) ? 'error' : 'warning',
      `map:${mapCode}:unreachable`,
      `No player reaches map ${mapCode} from the entry${entry.mode === 'fixed' ? ` on ${entry.mapCode}` : ''}`,
    );
  for (const { mapCode, cellX, cellY } of topology.unconnected)
    add(
      'warning',
      `portal:${mapCode}@${cellOf(cellX, cellY)}:idle`,
      `The portal entity at ${mapCode} (${cellX}, ${cellY}) leads nowhere`,
    );
  return { entry, reachable: members.filter((member) => !topology.unreachable.includes(member)), findings };
}

/**
 * The defects of the links of a universe: a link must join two different members, once per pair.
 * @param {{instances:Object[], links:Object[]}} universe
 * @returns {Array<{key:string, message:string}>}
 * @memberof CyberiaWorldTopology
 */
export function universeLinkDefects({ instances, links }) {
  const members = instances.map(({ instanceCode }) => instanceCode);
  const defects = [];
  const pairs = new Set();
  for (const link of links) {
    const { sourceInstanceCode: source, targetInstanceCode: target } = link;
    const key = `link:${linkKey(link)}`;
    if (!members.includes(source) || !members.includes(target))
      defects.push({ key, message: `the link ${source} → ${target} names a non-member` });
    else if (source === target) defects.push({ key, message: `the link of ${source} goes nowhere` });
    else if (pairs.has(linkKey(link)))
      defects.push({ key: `${key}:twice`, message: `${source} and ${target} have two links` });
    pairs.add(linkKey(link));
  }
  return defects;
}

/**
 * The findings of the topology of one universe. Links are optional: a direct launch enters any member.
 * A member no link reaches is a `warning` in a universe of several members, and no finding in a
 * universe of one member. The runtime has no entry world, so no member is the start of a walk.
 * @param {Object} params
 * @param {Object} params.universe - `code` and the {@link UNIVERSE_TOPOLOGY_FIELDS}.
 * @param {Set<string>} params.instances - The instance codes that exist.
 * @returns {Array<{key:string, level:string, message:string}>}
 * @memberof CyberiaWorldTopology
 */
export function universeTopologyFindings({ universe, instances }) {
  const { code } = universe;
  const findings = [];
  const add = (level, key, message) => findings.push({ level, key: `${code}:${key}`, message });
  const members = universe.instances.map(({ instanceCode }) => instanceCode);
  const layout = graphLayoutDefect(members, universe.instances, 'instanceCode');
  if (layout) add('error', 'layout', `Invalid universe layout: ${layout}`);
  for (const member of members.filter((instanceCode) => !instances.has(instanceCode)))
    add('error', `member:${member}:missing`, `World ${member} does not exist`);
  for (const { key, message } of universeLinkDefects(universe))
    add('error', key, message[0].toUpperCase() + message.slice(1));
  if (members.length > 1)
    for (const member of members)
      if (
        !universe.links.some(
          ({ sourceInstanceCode: source, targetInstanceCode: target, bidirectional }) =>
            target === member || (bidirectional !== false && source === member),
        )
      )
        add(
          'warning',
          `member:${member}:unlinked`,
          `No link leads to world ${member}: players reach it only by a direct launch`,
        );
  return findings;
}

/**
 * The cells of a graph after its nodes change. With the same nodes the saved cells stay as they are.
 * Otherwise each kept node stays on the cell the editor shows it on now, and each new node takes the
 * first free cell of the default grid ({@link resolveGraphLayout}): the same input gives the same cells.
 * @param {string[]} codes - The nodes after the change.
 * @param {string[]} baseCodes - The nodes before.
 * @param {Object[]} baseCells - The saved cells before.
 * @param {string} key - The field that names the node of a cell.
 * @returns {Object[]}
 * @memberof CyberiaWorldTopology
 */
export function placeNodes(codes, baseCodes, baseCells, key) {
  if (same([...codes].sort(), [...baseCodes].sort())) return baseCells.filter((cell) => codes.includes(cell[key]));
  const shown = baseCodes.length > 0 ? resolveGraphLayout(baseCodes, baseCells, key) : [];
  return resolveGraphLayout(
    codes,
    shown.filter((cell) => codes.includes(cell[key])),
    key,
  );
}

/** Each change of a keyed list: added, removed, redirected or unchanged. */
function keyedChanges(before, after, keyOf) {
  const was = new Map(before.map((entry) => [keyOf(entry), entry]));
  const now = new Map(after.map((entry) => [keyOf(entry), entry]));
  return [...new Set([...was.keys(), ...now.keys()])].sort().map((key) => ({
    key,
    change: !was.has(key)
      ? 'added'
      : !now.has(key)
        ? 'removed'
        : same(was.get(key), now.get(key))
          ? 'unchanged'
          : 'redirected',
    before: was.get(key) ?? null,
    after: now.get(key) ?? null,
  }));
}

/** Each node of a layout: placed (a cell it had none of), moved, or unchanged; a node that leaves has none. */
function layoutChanges(codes, beforeCells, afterCells, key) {
  const was = new Map(beforeCells.map((cell) => [cell[key], cell]));
  const now = new Map(afterCells.map((cell) => [cell[key], cell]));
  return codes.map((code) => {
    const before = was.get(code) ? { x: was.get(code).x, y: was.get(code).y } : null;
    const after = now.get(code) ? { x: now.get(code).x, y: now.get(code).y } : null;
    return {
      [key]: code,
      change: same(before, after) ? 'unchanged' : before ? 'moved' : 'placed',
      before,
      after,
    };
  });
}

/**
 * What a candidate changes in the topology of a world: the maps it adds and removes, each portal
 * edge by its source endpoint, each layout cell and the spawn. A layout move is never a portal change.
 * @param {Object|null} base - The topology fields before; null for a new world.
 * @param {Object} next - The topology fields after.
 * @returns {{maps:{added:string[], removed:string[]}, portals:Object[], layout:Object[],
 *   spawn:{change:string, before:Object|null, after:Object}, changed:boolean}}
 * @memberof CyberiaWorldTopology
 */
export function instanceTopologyDiff(base, next) {
  const before = base ?? { cyberiaMapCodes: [], portals: [], mapLayout: [], playerSpawn: null };
  const maps = {
    added: next.cyberiaMapCodes.filter((code) => !before.cyberiaMapCodes.includes(code)),
    removed: before.cyberiaMapCodes.filter((code) => !next.cyberiaMapCodes.includes(code)),
  };
  const portals = keyedChanges(before.portals ?? [], next.portals ?? [], portalKey);
  const layout = layoutChanges(next.cyberiaMapCodes, before.mapLayout ?? [], next.mapLayout ?? [], 'mapCode');
  const spawn = {
    change: same(before.playerSpawn ?? {}, next.playerSpawn ?? {}) ? 'unchanged' : 'redirected',
    before: before.playerSpawn ?? null,
    after: next.playerSpawn ?? null,
  };
  const changed =
    maps.added.length + maps.removed.length > 0 ||
    portals.some(({ change }) => change !== 'unchanged') ||
    layout.some(({ change }) => change !== 'unchanged') ||
    spawn.change !== 'unchanged';
  return { maps, portals, layout, spawn, changed };
}

/**
 * What a candidate changes in the topology of a universe: the members it adds and removes, each link
 * by its pair of members (a change of direction redirects it), and each member cell.
 * @param {Object|null} base - The topology fields before; null for a new universe.
 * @param {Object} next - The topology fields after.
 * @returns {{members:{added:string[], removed:string[]}, links:Object[], layout:Object[], changed:boolean}}
 * @memberof CyberiaWorldTopology
 */
export function universeTopologyDiff(base, next) {
  const before = base ?? { instances: [], links: [] };
  const codes = (universe) => universe.instances.map(({ instanceCode }) => instanceCode);
  const members = {
    added: codes(next).filter((code) => !codes(before).includes(code)),
    removed: codes(before).filter((code) => !codes(next).includes(code)),
  };
  const links = keyedChanges(before.links, next.links, linkKey);
  const layout = layoutChanges(codes(next), before.instances, next.instances, 'instanceCode');
  const changed =
    members.added.length + members.removed.length > 0 ||
    links.some(({ change }) => change !== 'unchanged') ||
    layout.some(({ change }) => change !== 'unchanged');
  return { members, links, layout, changed };
}
