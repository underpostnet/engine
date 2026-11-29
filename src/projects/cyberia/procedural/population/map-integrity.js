/**
 * The integrity of the placements of a map: the one check a population validation, a reuse of a live
 * map and a publication run, so `Ready` means the same for a draft and for a live map. Every placement
 * counts, not only the ones the composition asks for: its assignment, geometry and overlaps by the
 * runtime rules ({@link compositionFindings}), a saga grid under {@link MAP_MINIMUM}, the portal
 * minimum, the items no artwork draws ({@link previewOf}) and the items that cannot run
 * ({@link draftProblems}). A human placement keeps its place, never an exemption.
 *
 * @module src/projects/cyberia/procedural/population/map-integrity.js
 * @namespace CyberiaMapIntegrity
 */
import { ENTITY_TYPES } from '../../../../client/components/cyberia/SharedDefaultsCyberia.js';
import { PLACEMENT_PASSES, PORTAL_MINIMUM, compositionFindings, overlapsOf } from './placement-planner.js';
import { draftProblems, previewOf } from './population.js';

/** Whether a shortfall of an entity type leaves the map unusable: the type of a critical pass. */
const criticalOf = (entityType) =>
  PLACEMENT_PASSES.find(({ entityTypes }) => entityTypes.includes(entityType))?.critical ?? true;

const blocker = (message, ref) => ({ level: 'blocker', message, ref });

/**
 * Checks the placements of a map: each blocker and warning names what causes it.
 * @param {Object} models - The population models.
 * @param {Object} params
 * @param {{gridX:number,gridY:number}} params.grid
 * @param {Object[]} params.entities - Every placement of the map.
 * @param {Array<{id:string,key:string,name:string,entity:Object,count:number,placed:number}>} params.composition -
 *   The composition tracked against the placements; `id` names the definition of each entry.
 * @param {Array<{cellX:number,cellY:number,kind:string,ref:string}>} params.anchors
 * @param {{gridX:number,gridY:number}|null} params.minimum - {@link MAP_MINIMUM} for a saga map.
 * @param {Array<{itemId:string,itemType:string}>} [params.targets] - The targets a population stages:
 *   their artwork and item types count before the publication. A live map has none.
 * @returns {Promise<{findings:Array<{level:string,message:string,ref:string}>, output:Object}>} `output`
 *   counts the placements, the blockers and the overlaps, the portals, and each composition entry.
 * @memberof CyberiaMapIntegrity
 */
export async function mapIntegrity(models, { grid, entities, composition, anchors, minimum, targets = [] }) {
  const spatial = [
    ...(minimum && (grid.gridX < minimum.gridX || grid.gridY < minimum.gridY)
      ? [
          blocker(
            `The grid is ${grid.gridX} × ${grid.gridY}: a saga map holds at least ${minimum.gridX} × ${minimum.gridY} cells`,
            'grid',
          ),
        ]
      : []),
    ...compositionFindings({ grid, entities, requirements: composition, anchors }),
  ];
  const portals = entities.filter(({ entityType }) => entityType === ENTITY_TYPES.portal).length;
  const itemIds = [...new Set(entities.flatMap(({ objectLayerItemIds = [] }) => objectLayerItemIds))];
  const [{ missing }, problems] = await Promise.all([
    previewOf(models, targets, itemIds),
    draftProblems(models, entities, new Map(targets.map(({ itemId, itemType }) => [itemId, itemType]))),
  ]);
  const findings = [
    ...spatial,
    ...(portals < PORTAL_MINIMUM
      ? [blocker(`The map holds ${portals} of the ${PORTAL_MINIMUM} portals it needs`, 'portal')]
      : []),
    ...missing.map(({ itemId, reason }) => blocker(reason, itemId)),
    ...problems.map((problem) => blocker(`The map places what cannot run: ${problem}`, 'items')),
  ];
  const overlaps = overlapsOf(grid, entities, anchors);
  return {
    findings,
    output: {
      grid: { gridX: grid.gridX, gridY: grid.gridY },
      minimum,
      placements: entities.length,
      blockers: findings.filter(({ level }) => level === 'blocker').length,
      placementBlockers: spatial.filter(({ level }) => level === 'blocker').length,
      overlaps: { invalid: overlaps.invalid.length, visual: overlaps.visual },
      portals: { placed: portals, minimum: PORTAL_MINIMUM },
      entries: composition.map(({ id, key, name, entity, count, placed }) => ({
        id,
        key,
        name,
        count,
        placed,
        critical: criticalOf(entity.entityType),
      })),
    },
  };
}
