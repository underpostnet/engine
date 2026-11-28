/**
 * The combat readiness of a bot as the game server spawns it. The server picks its entity default
 * (`resolveEntityDefaultBuild`), seeds its loadout (`resolveSpawnLoadout`), and takes the bound
 * behavior, or `hostile` when a layer is a weapon. A hostile bot deals damage only through a manual
 * skill that aims at a direction, triggered by an item it wears (`castBotSkill`): a weapon it only
 * carries, or a skill no worn item triggers, gives it none. The skill fires at its spawn chance, raised
 * by intelligence, and its projectile hits with the base of the bot at its level, the layers the bot
 * wears and the layer of the projectile (`StatBreakdown` of a summon).
 *
 * @module src/projects/cyberia/runtime/combat-readiness.js
 * @namespace CyberiaCombatReadiness
 */
import {
  effectiveStats,
  resolveEntityDefaultBuild,
  resolveSpawnLoadout,
} from '../../../api/cyberia-server-defaults/cyberia-server-defaults.js';
import {
  ITEM_TYPES,
  SKILL_ACTIVATIONS,
  SKILL_LOGIC_IDS,
  SKILL_TARGETS,
  STAT_SCALES,
  STAT_TYPES,
  skillSummonedItemId,
  statBoundsForType,
  statProblemText,
  statProblems,
} from '../../../client/components/cyberia/SharedDefaultsCyberia.js';

/** The skill logics a bot casts at a target: manual, aimed at a direction. */
const ATTACK_LOGICS = new Set(
  SKILL_LOGIC_IDS.filter(
    ({ activation, targeting }) => activation === SKILL_ACTIVATIONS.manual && targeting === SKILL_TARGETS.direction,
  ).map(({ id }) => id),
);

/** The skill rule of a world that holds the base spawn chance of each attack logic. */
const SPAWN_CHANCE_RULES = Object.freeze({ projectile: 'projectileSpawnChance' });

/**
 * What keeps a hostile bot from fighting.
 * @constant {Readonly<Object<string,string>>}
 * @memberof CyberiaCombatReadiness
 */
export const COMBAT_PROBLEMS = Object.freeze({
  'no-weapon': 'it wears no weapon',
  'invalid-weapon': 'its weapon has stats outside the weapon bounds',
  'no-attack': 'no item it wears triggers a manual skill that aims at a direction, so it deals no damage',
  'no-chance': 'its attack never fires: the spawn chance of each attack skill is 0',
  'no-damage': 'its attack deals no damage',
});

/**
 * The combat readiness of one placed bot.
 * @param {{entityType:string, itemIds:string[], level?:number}} entity - The entity type, the items its
 *   placement holds, and its placed level (none: the default bot level).
 * @param {Object} world
 * @param {Object[]} world.defaults - The entity defaults of its world, in runtime order.
 * @param {(itemId:string) => string} world.itemTypeOf - The item type of an item, '' when unknown.
 * @param {(itemId:string) => Array<{logicEventId:string, summonedEntityItemId?:string}>} world.skillsOf - The skills an item triggers.
 * @param {(itemId:string) => Object|undefined} world.statsOf - The stats of an item.
 * @param {{progressionRules:Object, skillRules:Object, maxChance:number}} world.rules - The rules of its world.
 * @returns {{behavior:string, worn:string[], weapons:string[], attacks:Array<{triggerItemId:string,
 *   logicEventId:string, summonedItemId:string, damage:number, chance:number}>, weaponStats:Object<string,string[]>,
 *   problems:string[]}} `problems` holds keys of {@link COMBAT_PROBLEMS}, empty for a bot that is not hostile.
 * @memberof CyberiaCombatReadiness
 */
export function combatReadiness({ entityType, itemIds, level }, { defaults, itemTypeOf, skillsOf, statsOf, rules }) {
  const build = resolveEntityDefaultBuild({ entityType, itemIds }, defaults);
  const carried = [
    ...itemIds,
    ...(build?.liveItemIds ?? []),
    ...(build?.deadItemIds ?? []),
    ...(build?.dropItemIds ?? []),
    ...(build?.inventoryItemsIds ?? []),
  ];
  const itemTypes = Object.fromEntries(carried.map((itemId) => [itemId, itemTypeOf(itemId)]));
  const layers = resolveSpawnLoadout({ itemIds, seedDefaults: true }, build, { itemTypes });
  const behavior =
    build?.behavior || (layers.some(({ itemId }) => itemTypes[itemId] === ITEM_TYPES.weapon) ? 'hostile' : 'passive');
  const worn = layers.filter(({ active }) => active).map(({ itemId }) => itemId);
  const weapons = worn.filter((itemId) => itemTypes[itemId] === ITEM_TYPES.weapon);
  const weaponStats = Object.fromEntries(
    weapons
      .map((itemId) => [
        itemId,
        statProblems(statBoundsForType(ITEM_TYPES.weapon), statsOf(itemId)).map(statProblemText),
      ])
      .filter(([, problems]) => problems.length > 0),
  );
  const caster = effectiveStats(layers, { level, rules: rules.progressionRules, statsOf });
  const casterLayers = Object.fromEntries(
    STAT_TYPES.map((key) => [key, worn.reduce((sum, itemId) => sum + (statsOf(itemId)?.[key] || 0), 0)]),
  );
  const attacks = worn.flatMap((triggerItemId) =>
    (skillsOf(triggerItemId) ?? [])
      .filter(({ logicEventId }) => ATTACK_LOGICS.has(logicEventId))
      .map((skill) => {
        const summonedItemId = skillSummonedItemId(skill, triggerItemId);
        const hit = effectiveStats([{ itemId: summonedItemId, active: true, quantity: 1 }], {
          level,
          rules: rules.progressionRules,
          statsOf,
          temporary: casterLayers,
        });
        const base = rules.skillRules?.[SPAWN_CHANCE_RULES[skill.logicEventId]] ?? 0;
        const cap = 0 < rules.maxChance && rules.maxChance <= 1 ? rules.maxChance : 1;
        return {
          triggerItemId,
          logicEventId: skill.logicEventId,
          summonedItemId,
          damage: hit.effect,
          chance: Math.max(0, Math.min(base + caster.intelligence * STAT_SCALES.intelligence, cap)),
        };
      }),
  );
  const problems =
    entityType === 'bot' && behavior === 'hostile'
      ? [
          ...(weapons.length === 0 ? ['no-weapon'] : []),
          ...(Object.keys(weaponStats).length > 0 ? ['invalid-weapon'] : []),
          ...(attacks.length === 0 ? ['no-attack'] : []),
          ...(attacks.length > 0 && attacks.every(({ chance }) => chance <= 0) ? ['no-chance'] : []),
          ...(attacks.length > 0 && attacks.every(({ damage }) => damage <= 0) ? ['no-damage'] : []),
        ]
      : [];
  return { behavior, worn, weapons, attacks, weaponStats, problems };
}
