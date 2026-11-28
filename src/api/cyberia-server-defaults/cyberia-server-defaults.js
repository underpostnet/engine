/**
 * Canonical simulation contract of the Cyberia runtime: simulation / AOI / combat / economy /
 * skill rules, equipment rules, status-icon numeric IDs, inventory resolution and audio routing.
 *
 * Content lives in the cyberia-content artifact (src/projects/cyberia/content/content-artifact.js).
 *
 * STRICT BOUNDARY: never import this from `src/client/`. The browser bundler
 * resolves imports recursively, so one browser-side import ships the whole
 * simulation defaults in the public JS payload.
 *
 * @module src/api/cyberia-server-defaults/cyberia-server-defaults.js
 */

// Shared vocabulary lives under src/client/ so the browser bundler resolves it.
import {
  STAT_TYPES,
  STAT_EFFECTIVE_FLOORS,
  STAT_MODIFIER_MAX,
  ENTITY_LEVEL_MAX,
  SKILL_LOGIC_ID_VALUES,
  AUDIO_BUSES,
  AUDIO_BUS_MUSIC,
  AUDIO_BUS_SFX,
  AUDIO_LOGIC_ID_BUSES,
  AUDIO_LOGIC_ID_VALUES,
  isCanonicalAudioLogicId,
  WEARABLE_ITEM_TYPES,
  WALLET_ITEM_ID,
} from '../../client/components/cyberia/SharedDefaultsCyberia.js';

// ─────────────────────────────────────────────────────────────────────────────
// Equipment rules
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Which ObjectLayer item types may be active together on an entity. The server
 * validates every item_activation against these rules, scoped to the item set
 * of the entity state: liveItemIds while alive, deadItemIds while dead.
 */
export const EQUIPMENT_RULES_DEFAULTS = Object.freeze({
  activeItemTypes: [...WEARABLE_ITEM_TYPES],
  onePerType: true,
  requireSkin: true,
});

// ─────────────────────────────────────────────────────────────────────────────
// Entity Status Indicators (server-side numeric table)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Numeric Entity Status Indicator (ESI) IDs. The server stamps one u8 ID on
 * every entity in the AOI wire format; the client resolves the icon from
 * `SharedDefaultsCyberia.js#STATUS_ICONS_PRESENTATION`. These IDs are wire
 * contract: append only, never renumber.
 */
export const STATUS_ICONS = Object.freeze([
  { id: 0, name: 'none', description: 'No icon (skill/coin bots, world objects)' },
  { id: 1, name: 'passive', description: 'Passive bot — no weapon, non-aggressive' },
  { id: 2, name: 'hostile', description: 'Hostile bot — has weapon, will aggro' },
  { id: 3, name: 'frozen', description: 'Player in FrozenInteractionState (modal open)' },
  { id: 4, name: 'player', description: 'Normal player — alive, not frozen' },
  { id: 5, name: 'dead', description: 'Entity is dead / respawning' },
  { id: 6, name: 'resource', description: 'Resource entity — static, exploitable (wood, minerals, etc.)' },
  { id: 7, name: 'resource-extracted', description: 'Resource entity extracted/depleted (dead state)' },
  {
    id: 8,
    name: 'action-provider',
    description:
      'Capability: bot has a usable cyberia-action (shop/storage/craft/talk) for players who can interact with it. Sent as a capability bit, not a presence state.',
  },
  {
    id: 9,
    name: 'quest-provider',
    description:
      'Capability: bot offers or advances a cyberia-quest for the viewing player (acceptable offer or active talk-target). Sent as a capability bit, not a presence state.',
  },
  {
    id: 10,
    name: 'portal',
    description:
      'Presence: fixed-target portal / transport entity. The client renders the transport icon plus a "<targetMapCode> <x>,<y>" nameplate.',
  },
  {
    id: 11,
    name: 'portal-random',
    description:
      'Presence: random-target portal (inter-random / intra-random, targetCell -1,-1). The client renders the transport-random icon plus a "<targetMapCode>" nameplate (no cell, the destination is random).',
  },
]);

// ─────────────────────────────────────────────────────────────────────────────
// Per-entity-type default resolution (simulation-side only — no presentation here)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The default a placed entity resolves to, by the item ids it already carries.
 *
 * Mirrors `ResolveEntityDefaultBuild` in cyberia-server/game/content/entity_defaults.go, which is the rule
 * the simulation applies at spawn: a default matches only when the entity carries ALL of its live
 * ids, and the most specific match wins — the one requiring the largest set, so `{purple, pistol}`
 * beats `{purple}`. Ties keep the earlier default, which makes the order a world declares them in
 * significant. With no containing match, the first default of that type answers.
 *
 * @param {{entityType: string, itemIds?: string[]}} entity - Placed entity type and its item ids.
 * @param {Array<{entityType: string, liveItemIds?: string[]}>} defaults - Candidate defaults, in order.
 * @returns {object|undefined} The matched default, or undefined when the type has none.
 */
export function resolveEntityDefaultBuild({ entityType, itemIds = [] }, defaults = []) {
  const carried = new Set(itemIds.filter(Boolean));
  let firstOfType;
  let matched;
  let matchedSize = 0;
  for (const candidate of defaults) {
    if (candidate?.entityType !== entityType) continue;
    firstOfType ??= candidate;
    const liveItemIds = candidate.liveItemIds || [];
    if (carried.size === 0 || liveItemIds.length === 0) continue;
    if (!liveItemIds.every((itemId) => carried.has(itemId))) continue;
    if (liveItemIds.length > matchedSize) {
      matched = candidate;
      matchedSize = liveItemIds.length;
    }
  }
  return matched ?? firstOfType;
}

/**
 * The canonical inventory contract: one entity, one inventory, derived.
 *
 * An entity carries the union of every item id its default names — the lifecycle discriminators
 * (live / dead / drop) and the inventory-only extras — deduplicated, in that order. Which slots
 * are *active* is not stored anywhere: it follows from the discriminator the id belongs to, and
 * the runtime flips them as context changes (`activateOrAppendLayer` in
 * cyberia-server/game/content/dead_items.go activates the slot that is already there). Seeding the whole
 * union is what lets it activate rather than append.
 *
 * Spawn state is alive, so the live ids are the active ones. A worn item and an inventory-only
 * item are stock the entity holds, so each starts as one unit. A dead or drop id is a lifecycle
 * slot the runtime activates or scatters later, so it starts empty. The server owns the coin
 * quantity from spawn on, whatever the seed says.
 *
 * `overrideItemsIdsState` adjusts that derivation for one carried id: `active` forces the spawn
 * state — a skin the equipment rules would otherwise leave inactive — and `quantity` sizes a
 * stack, which is how a drop bundle declares how many it scatters. It never adds an id: the union
 * decides membership, an override only what a member starts as, so a rule naming an id no list
 * carries does nothing at all.
 *
 * Activating one item can deactivate another. `EQUIPMENT_RULES_DEFAULTS` allows one active item
 * per type, so an override that activates a skin is a decision about which skin the entity wears:
 * the one the lists derived gives way to the one the author named. Only the governed types are
 * constrained, and only where the item's type is known — a resource visual, a coin, anything the
 * rules do not name, passes through untouched.
 *
 * @param {{liveItemIds?:string[],deadItemIds?:string[],dropItemIds?:string[],inventoryItemsIds?:string[],
 *   overrideItemsIdsState?:Array<{itemId:string,active?:boolean,quantity?:number}>}} entityDefault
 * @param {{itemTypes?:Object<string,string>|Map<string,string>}} [context] - itemId → item type, where known.
 * @returns {Array<{itemId:string,active:boolean,quantity:number,dropChance:number}>} Inventory rows,
 *   as the wire carries them.
 */
export function resolveEntityInventory(entityDefault = {}, { itemTypes } = {}) {
  const live = new Set(entityDefault.liveItemIds || []);
  const overrides = new Map(
    (entityDefault.overrideItemsIdsState || []).filter((rule) => rule?.itemId).map((rule) => [rule.itemId, rule]),
  );
  const itemIds = [
    ...new Set(
      [
        ...(entityDefault.liveItemIds || []),
        ...(entityDefault.deadItemIds || []),
        ...(entityDefault.dropItemIds || []),
        ...(entityDefault.inventoryItemsIds || []),
      ].filter(Boolean),
    ),
  ];
  const drops = new Set(entityDefault.dropItemIds || []);
  const stock = new Set(entityDefault.inventoryItemsIds || []);
  const rows = itemIds.map((itemId) => {
    const override = overrides.get(itemId);
    const active = 'boolean' === typeof override?.active ? override.active : live.has(itemId);
    const held = active || stock.has(itemId);
    const quantity = Number.isFinite(override?.quantity) ? override.quantity : held ? 1 : 0;
    // A drop id scatters on death unless an override says how often. Rows that are not drops
    // carry the same 1, so every consumer reads one field and never a missing one.
    const dropChance =
      drops.has(itemId) && Number.isFinite(override?.dropChance)
        ? Math.min(1, Math.max(0, override.dropChance))
        : 1;
    return { itemId, active, quantity, dropChance };
  });
  return applyEquipmentRules(rows, { itemTypes, overrides });
}

/**
 * One active item per governed type, with the authored choice ahead of the derived one.
 *
 * An override that activates an item states which item of its type the entity wears; a row the
 * lists merely derived yields to it. Two overrides of the same type resolve in list order, first
 * kept — the same first-wins the runtime applies when it normalizes a loadout.
 *
 * @param {Array<{itemId:string,active:boolean,quantity:number}>} rows - Resolved inventory rows.
 * @param {{itemTypes?:Object<string,string>|Map<string,string>, overrides?:Map<string,object>}} context
 * @returns {Array<{itemId:string,active:boolean,quantity:number}>} The same rows, contested types settled.
 */
function applyEquipmentRules(rows, { itemTypes, overrides = new Map() } = {}) {
  if (!itemTypes || !EQUIPMENT_RULES_DEFAULTS.onePerType) return rows;
  const typeOf = (itemId) => (itemTypes instanceof Map ? itemTypes.get(itemId) : itemTypes[itemId]) || '';
  const governed = new Set(EQUIPMENT_RULES_DEFAULTS.activeItemTypes);
  const claimed = new Set();
  // Authored first, so an override wins the slot it asks for; the derived rows fill what is left.
  const contenders = [
    ...rows.filter((row) => row.active && overrides.get(row.itemId)?.active === true),
    ...rows.filter((row) => row.active && overrides.get(row.itemId)?.active !== true),
  ];
  const deactivated = new Set();
  for (const row of contenders) {
    const type = typeOf(row.itemId);
    if (!governed.has(type)) continue;
    if (claimed.has(type)) deactivated.add(row.itemId);
    else claimed.add(type);
  }
  // Taking something off does not take it away: the entity still carries the stack, so only the
  // worn flag changes. A row emptied here would leave the inventory holding nothing.
  return rows.map((row) => (deactivated.has(row.itemId) ? { ...row, active: false } : row));
}

/**
 * The object layers a placed entity spawns with. Mirrors `SpawnObjectLayers` in
 * cyberia-server/game/content/entity_defaults.go: each placed id as its build states it, else worn.
 * An entity that seeds its build (`seedDefaults`: placed without a solid colour) also takes every
 * row of the build, or the build's live ids when nothing answers, and then wears one item per
 * governed type, first kept, and at most `maxActiveLayers` items.
 *
 * @param {{itemIds?:string[], seedDefaults?:boolean}} placed - The ids the map places on the entity.
 * @param {object|undefined} build - Its entity-type default, as resolveEntityDefaultBuild matches it.
 * @param {{itemTypes?:Object<string,string>, maxActiveLayers?:number}} [context] - itemId → item type.
 * @returns {Array<{itemId:string,active:boolean,quantity:number}>} The spawn layers, in stack order.
 */
export function resolveSpawnLoadout(
  { itemIds = [], seedDefaults = true },
  build,
  { itemTypes = {}, maxActiveLayers = 0 } = {},
) {
  const rows = build ? resolveEntityInventory(build, { itemTypes }) : [];
  const layers = [];
  const add = (layer) => {
    if (layer.itemId && !layers.some(({ itemId }) => itemId === layer.itemId)) layers.push(layer);
  };
  for (const itemId of itemIds) add(rows.find((row) => row.itemId === itemId) ?? { itemId, active: true, quantity: 1 });
  if (!seedDefaults || !build) return layers;
  rows.forEach(add);
  if (0 === layers.length) for (const itemId of build.liveItemIds || []) add({ itemId, active: true, quantity: 1 });
  const governed = new Set(EQUIPMENT_RULES_DEFAULTS.activeItemTypes);
  const claimed = new Set();
  let worn = 0;
  return layers.map((layer) => {
    if (!layer.active) return layer;
    const type = itemTypes[layer.itemId] || '';
    if (governed.has(type) && EQUIPMENT_RULES_DEFAULTS.onePerType && claimed.has(type))
      return { ...layer, active: false };
    if (governed.has(type)) claimed.add(type);
    if (0 < maxActiveLayers && maxActiveLayers <= worn) return { ...layer, active: false };
    worn++;
    return layer;
  });
}

/**
 * The effective stats of an entity: each stat is its base at `level` plus what every worn layer adds,
 * floored. Mirrors `StatBreakdown` in cyberia-server/game/content/stats.go. A summon inherits the base
 * and the layers of its caster as `temporary` stats, over its own layers.
 *
 * @param {Array<{itemId:string,active:boolean,quantity:number}>} layers - The layers it wears.
 * @param {{level?:number, rules:object, statsOf:(itemId:string)=>object|undefined, temporary?:Object<string,number>}} context -
 *   Its placed level (0 or none: the default bot level), the progression rules, the stats of an item,
 *   and the stats a caster adds.
 * @returns {Object<string,number>} Each stat, in contract order.
 */
export function effectiveStats(layers, { level, rules, statsOf, temporary = {} }) {
  const at = Math.max(1, Math.min(level || rules.defaultBotLevel, rules.maxLevel));
  const worn = layers.filter(({ active, quantity }) => active && 0 < quantity);
  return Object.fromEntries(
    STAT_TYPES.map((key) => {
      const value = worn.reduce(
        (stat, { itemId }) => stat + (statsOf(itemId)?.[key] || 0),
        rules.baseStats[key] + (at - 1) * rules.perLevelStats[key] + (temporary[key] || 0),
      );
      return [key, Math.max(STAT_EFFECTIVE_FLOORS[key], value)];
    }),
  );
}

/**
 * The stat sum the server shows over an entity with no temporary stats: its {@link effectiveStats},
 * summed and cut to a whole number.
 *
 * @param {Array<{itemId:string,active:boolean,quantity:number}>} layers - The layers it wears.
 * @param {{level?:number, rules:object, statsOf:(itemId:string)=>object|undefined}} context
 * @returns {number}
 */
export const effectiveStatsSum = (layers, context) =>
  Math.trunc(Object.values(effectiveStats(layers, context)).reduce((total, value) => total + value, 0));

// ─────────────────────────────────────────────────────────────────────────────
// Audio seed content
// ─────────────────────────────────────────────────────────────────────────────

/**
 * The audio bank the seeded world needs: one `cyberia-audio` module per asset code.
 *
 * `bus` names the module directory (`cyberia-audio/src/audio-module/<bus-id>/<code>`) and is the
 * asset's natural route; `options` are that module's render parameters. The code is also the
 * identity the client fetches by, so a code here must exist as a module there.
 *
 * @type {ReadonlyArray<{code:string,bus:'music'|'sfx',options?:object}>}
 */
export const DEFAULT_AUDIO_BANK = Object.freeze([
  ...['shoot', 'coin', 'drop', 'item-pickup', 'victory', 'level-up', 'death', 'heal', 'hit', 'portal', 'ui-click', 'footsteps'].map(
    (code) => Object.freeze({ code, bus: AUDIO_BUS_SFX }),
  ),
  Object.freeze({ code: 'exploration', bus: AUDIO_BUS_MUSIC, options: { cycles: 1 } }),
  Object.freeze({ code: 'combat', bus: AUDIO_BUS_MUSIC, options: { rounds: 1 } }),
  Object.freeze({ code: 'boss', bus: AUDIO_BUS_MUSIC }),
  Object.freeze({ code: 'portal-cooldown', bus: AUDIO_BUS_MUSIC }),
  Object.freeze({ code: 'craft', bus: AUDIO_BUS_MUSIC }),
]);

/** Map-level audio settings the seed writes onto every seeded map. */
export const DEFAULT_AUDIO_SETTINGS = Object.freeze({ volume: 0.8, crossfadeMs: 800 });

/**
 * The music bed a seeded map falls back to when no event is holding the bus.
 *
 * One bed for every map of a world: what a map sounds like when nothing is happening is the
 * world's ambient identity, and the events are what make a place sound different — a combat or a
 * boss bed is bound to the moment it belongs to, not to a map index.
 */
export const DEFAULT_MAP_MUSIC = 'exploration';

/**
 * Canonical runtime-event → asset bindings.
 *
 * `logicEventId` is the semantic event the client emits (an audio LogicId, or a skill LogicId the
 * dispatcher runs); `audioCode` is the bank entry that answers it.
 *
 * @type {ReadonlyArray<{logicEventId:string,audioCode:string}>}
 */
export const DEFAULT_AUDIO_BINDINGS = Object.freeze([
  Object.freeze({ logicEventId: 'projectile', audioCode: 'shoot' }),
  Object.freeze({ logicEventId: 'coin_drop_or_transaction', audioCode: 'coin' }),
  Object.freeze({ logicEventId: 'drop', audioCode: 'drop' }),
  Object.freeze({ logicEventId: 'item-pickup', audioCode: 'item-pickup' }),
  Object.freeze({ logicEventId: 'craft', audioCode: 'craft' }),
  Object.freeze({ logicEventId: 'heal', audioCode: 'heal' }),
  Object.freeze({ logicEventId: 'hit', audioCode: 'hit' }),
  Object.freeze({ logicEventId: 'portal', audioCode: 'portal' }),
  Object.freeze({ logicEventId: 'ui-click', audioCode: 'ui-click' }),
  Object.freeze({ logicEventId: 'footsteps', audioCode: 'footsteps' }),
  Object.freeze({ logicEventId: 'combat', audioCode: 'combat' }),
  Object.freeze({ logicEventId: 'boss', audioCode: 'boss' }),
  Object.freeze({ logicEventId: 'victory', audioCode: 'victory' }),
  Object.freeze({ logicEventId: 'level-up', audioCode: 'level-up' }),
  Object.freeze({ logicEventId: 'death', audioCode: 'death' }),
  Object.freeze({ logicEventId: 'portal-cooldown', audioCode: 'portal-cooldown' }),
]);

const AUDIO_BANK_CODES = DEFAULT_AUDIO_BANK.map(({ code }) => code);

for (const { code, bus } of DEFAULT_AUDIO_BANK) {
  if (!AUDIO_BUSES.includes(bus)) {
    throw new Error(`DEFAULT_AUDIO_BANK: "${code}" names bus "${bus}". Allowed: ${AUDIO_BUSES.join(', ')}`);
  }
}

// Fail fast on an audio binding the runtime cannot honour: an unknown event would never fire, and
// an unbanked code would leave the client requesting an asset the seed never imported. Both read
// as silence at play time, so they must surface at boot instead.
for (const { logicEventId, audioCode } of DEFAULT_AUDIO_BINDINGS) {
  if (!isCanonicalAudioLogicId(logicEventId)) {
    throw new Error(
      `DEFAULT_AUDIO_BINDINGS: unknown logicEventId "${logicEventId}". ` +
        `Allowed (SharedDefaultsCyberia): ${[...AUDIO_LOGIC_ID_VALUES, ...SKILL_LOGIC_ID_VALUES].join(', ')}`,
    );
  }
  if (!AUDIO_BANK_CODES.includes(audioCode)) {
    throw new Error(
      `DEFAULT_AUDIO_BINDINGS: "${logicEventId}" binds audioCode "${audioCode}", ` +
        `absent from DEFAULT_AUDIO_BANK: ${AUDIO_BANK_CODES.join(', ')}`,
    );
  }
}
if (!AUDIO_BANK_CODES.includes(DEFAULT_MAP_MUSIC)) {
  throw new Error(`Default map music "${DEFAULT_MAP_MUSIC}" is absent from DEFAULT_AUDIO_BANK`);
}

/**
 * The natural routing of a binding for one runtime event.
 *
 * The bus comes from the canonical audio registry (a skill LogicId is a one-shot, so it falls back
 * to sfx). Music holds the bed in a loop, and only music crossfades.
 *
 * @param {string} logicEventId
 * @returns {{bus:string,loop:boolean,crossfadeMs?:number}}
 */
export function audioEventRouting(logicEventId) {
  const bus = AUDIO_LOGIC_ID_BUSES[logicEventId] ?? AUDIO_BUS_SFX;
  return AUDIO_BUS_MUSIC === bus ? { bus, loop: true } : { bus, loop: false, crossfadeMs: 0 };
}

/**
 * Expands {@link DEFAULT_AUDIO_BINDINGS} into `cyberia-map-audio-conf` event records, each with the
 * natural routing of its event.
 *
 * @param {{volume?:number,crossfadeMs?:number}} [settings=DEFAULT_AUDIO_SETTINGS]
 * @returns {Array<{logicEventId:string,audioCode:string,settings:object}>}
 */
export function buildAudioEventBindings(settings = DEFAULT_AUDIO_SETTINGS) {
  const { volume, crossfadeMs } = { ...DEFAULT_AUDIO_SETTINGS, ...settings };
  return DEFAULT_AUDIO_BINDINGS.map(({ logicEventId, audioCode }) => ({
    logicEventId,
    audioCode,
    settings: { volume, crossfadeMs, ...audioEventRouting(logicEventId) },
  }));
}

// ─────────────────────────────────────────────────────────────────────────────
// Instance-level simulation configuration
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Canonical default Cyberia instance configuration consumed by the gRPC
 * `InstanceConfig` payload. ONLY gameplay-affecting values live here.
 *
 * Anything that does not influence the authoritative simulation (cell-pixel
 * size, camera tunings, palette, interpolation window, render flags) is
 * forbidden — see `SharedDefaultsCyberia.js` and the
 * `/api/v1/cyberia-client-hints` REST endpoint for presentation overrides.
 */
export const PROGRESSION_RULES_DEFAULTS = Object.freeze({
  maxLevel: 100,
  xpPerLevel: 100,
  baseStats: Object.freeze({ effect: 5, resistance: 10, agility: 0, range: 0, intelligence: 0, utility: 0 }),
  perLevelStats: Object.freeze({ effect: 2, resistance: 5, agility: 1, range: 10, intelligence: 1, utility: 1 }),
  killXp: 25,
  questXp: 100,
  objectiveXp: 10,
  minAwardIntervalMs: 500,
  repeatWindowMs: 60000,
  maxRepeatAwards: 4,
  maxAwardsPerWindow: 30,
  defaultBotLevel: 1,
});

/**
 * The level an XP total reaches: the highest level whose threshold `xpPerLevel × (level − 1)²` it
 * meets, capped at `maxLevel`. Mirrors `LevelAtXP` in cyberia-server/game/content/progression.go.
 * @param {number} xp
 * @param {{maxLevel: number, xpPerLevel: number}} [rules]
 * @returns {number}
 */
export function levelAtXp(xp, { maxLevel, xpPerLevel } = PROGRESSION_RULES_DEFAULTS) {
  let level = 1;
  while (level < maxLevel && xpPerLevel * level * level <= xp) level++;
  return level;
}

export const PROGRESSION_RULE_LIMITS = Object.freeze(Object.fromEntries(Object.entries({
  maxLevel: [1, ENTITY_LEVEL_MAX], xpPerLevel: [1, 1000000],
  killXp: [0, 1000000], questXp: [0, 1000000], objectiveXp: [0, 1000000],
  minAwardIntervalMs: [1, 60000], repeatWindowMs: [1000, 3600000],
  maxRepeatAwards: [1, 100], maxAwardsPerWindow: [1, 1000], defaultBotLevel: [1, ENTITY_LEVEL_MAX],
}).map(([key, bounds]) => [key, Object.freeze(bounds)])));

export function resolveProgressionRules(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('Progression rules must be an object.');
  const defaults = PROGRESSION_RULES_DEFAULTS;
  const rules = {
    ...defaults, ...input,
    baseStats: { ...defaults.baseStats, ...input.baseStats },
    perLevelStats: { ...defaults.perLevelStats, ...input.perLevelStats },
  };
  for (const key of ['baseStats', 'perLevelStats']) {
    if (input[key] !== undefined && (!input[key] || typeof input[key] !== 'object' || Array.isArray(input[key]))) {
      throw new TypeError('Base stat curve must be an object: ' + key);
    }
  }
  if (rules.defaultBotLevel > rules.maxLevel) throw new RangeError('Default bot level exceeds maximum level.');
  for (const [key, [min, max]] of Object.entries(PROGRESSION_RULE_LIMITS)) {
    if (!Number.isInteger(rules[key]) || rules[key] < min || rules[key] > max) throw new RangeError('Invalid progression rule: ' + key);
  }
  for (const block of [rules.baseStats, rules.perLevelStats]) {
    for (const [key, value] of Object.entries(block)) {
      if (!STAT_TYPES.includes(key) || !Number.isInteger(value) || value < 0 || value > STAT_MODIFIER_MAX) {
        throw new RangeError('Invalid base stat curve: ' + key);
      }
    }
  }
  for (const key of Object.keys(rules)) {
    if (!(key in defaults)) throw new TypeError('Unknown progression rule: ' + key);
  }
  return rules;
}

// The coin model. A rate is the fraction of the victim's coins that a death drops, by the type of
// the victim. A kill drops at least coinKillMinAmount, never more than the victim holds.
export const ECONOMY_RULES_DEFAULTS = Object.freeze({
  botSpawnCoins: 50,
  playerSpawnCoins: 50,
  coinKillPercentVsBot: 0.4,
  coinKillPercentVsPlayer: 0.15,
  coinKillMinAmount: 10,
  respawnCostPercent: 0,
});

// Coin amounts are integers; rates are fractions of 1.
export const ECONOMY_RULE_LIMITS = Object.freeze(Object.fromEntries(Object.entries({
  botSpawnCoins: [0, 1000000], playerSpawnCoins: [0, 1000000], coinKillMinAmount: [0, 1000000],
  coinKillPercentVsBot: [0, 1], coinKillPercentVsPlayer: [0, 1], respawnCostPercent: [0, 1],
}).map(([key, bounds]) => [key, Object.freeze(bounds)])));

const ECONOMY_RATES = new Set(['coinKillPercentVsBot', 'coinKillPercentVsPlayer', 'respawnCostPercent']);

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Every known field of a block, from its defaults when unset. Throws on an unknown field or a value out of bounds. */
const resolveBlock = (name, input, defaults, limits, isValid) => {
  if (!isPlainObject(input)) throw new TypeError(`${name} must be an object.`);
  for (const key of Object.keys(input)) if (!(key in defaults)) throw new TypeError(`Unknown ${name} field: ${key}`);
  const out = {};
  for (const key of Object.keys(defaults)) {
    const value = input[key] ?? defaults[key];
    const bounds = limits[key];
    if (!isValid(key, value) || (bounds && (value < bounds[0] || value > bounds[1])))
      throw new RangeError(`Invalid ${name} field: ${key}`);
    out[key] = value;
  }
  return out;
};

/** The economy rules of a profile: every known field, from the defaults when unset. Throws on a value out of bounds. */
export const resolveEconomyRules = (input = {}) =>
  resolveBlock('economy rule', input, ECONOMY_RULES_DEFAULTS, ECONOMY_RULE_LIMITS, (key, value) =>
    ECONOMY_RATES.has(key) ? Number.isFinite(value) : Number.isInteger(value),
  );

// ── Economy profile ───────────────────────────────────────────────────────────
// A CyberiaEconomy holds the coin model above, the currency, the operation fees and the item policy
// defaults. A CyberiaEconomicItemPolicy row overrides the defaults for one item. Coin amounts are
// integers. See docs/cyberia/explanation/off-chain-economy.md.

/** The economy a conf names when it names none. Content defines it. */
export const ECONOMY_DEFAULT_CODE = 'standard';

export const ECONOMY_STATUSES = Object.freeze(['active', 'retired']);

/**
 * The wallet currencies: the code of each one is its wallet item. The coin balance is an unsigned 32-bit
 * integer; a credit past the maximum is refused.
 */
export const CURRENCY_CODES = Object.freeze([WALLET_ITEM_ID]);
export const COIN_BALANCE_MAX = 0xffffffff;
export const CURRENCY_DEFAULTS = Object.freeze({ code: WALLET_ITEM_ID, maxBalance: COIN_BALANCE_MAX });

/** Coins one operation that succeeds charges once: a portal transit and an assembly. A market profile owns its fees. */
export const OPERATION_FEE_DEFAULTS = Object.freeze({ portal: 0, craft: 0 });
export const OPERATION_FEE_LIMITS = Object.freeze(
  Object.fromEntries(Object.keys(OPERATION_FEE_DEFAULTS).map((key) => [key, Object.freeze([0, 1000000])])),
);

/**
 * What an item may do in the economy when its policy says nothing. `buybackPayout` is the coins a
 * merchant pays per unit, `burnCoinFee` the coins a burn charges per unit, `craftSurcharge` the coins
 * an assembly charges per produced unit when its recipe names no fee. `market` lets a market list it;
 * a trade permission grants no market.
 */
export const ITEM_POLICY_DEFAULTS = Object.freeze({
  trade: true,
  worldDrop: true,
  buyback: false,
  buybackPayout: 0,
  burn: false,
  burnCoinFee: 0,
  craftSurcharge: 0,
  market: false,
});
export const ITEM_POLICY_FLAGS = Object.freeze(['trade', 'worldDrop', 'buyback', 'burn', 'market']);
export const ITEM_POLICY_LIMITS = Object.freeze({
  buybackPayout: Object.freeze([0, 1000000]),
  burnCoinFee: Object.freeze([0, 1000000]),
  craftSurcharge: Object.freeze([0, 1000000]),
});
/**
 * Fields only an item row sets: unset is no value, never zero. `portalFee` is the coins a portal
 * charges for each active portal item of this label; 0 makes the portal free.
 */
export const ITEM_POLICY_OPTIONAL_LIMITS = Object.freeze({ portalFee: Object.freeze([0, 1000000]) });
/** A burn grants at most `lines` salvage outputs, each 1–`quantity` units per burned unit. */
export const SALVAGE_LIMITS = Object.freeze({ lines: 8, quantity: 1000 });

/** The fields, bounds and defaults of an economy, as the content schema and the Studio show them. */
export const ECONOMY_CONTRACT = Object.freeze({
  defaultCode: ECONOMY_DEFAULT_CODE,
  currencyCodes: CURRENCY_CODES,
  maxBalance: COIN_BALANCE_MAX,
  rules: { defaults: ECONOMY_RULES_DEFAULTS, limits: ECONOMY_RULE_LIMITS },
  fees: { defaults: OPERATION_FEE_DEFAULTS, limits: OPERATION_FEE_LIMITS },
  itemPolicy: { defaults: ITEM_POLICY_DEFAULTS, limits: ITEM_POLICY_LIMITS, optional: ITEM_POLICY_OPTIONAL_LIMITS },
  salvage: SALVAGE_LIMITS,
});

// ── Market ────────────────────────────────────────────────────────────────────
// A CyberiaMarket profile is the shared contract of one market: its scope, the listing modes, the
// durations, the auction rules, the fees and the limits. An action with a `market` capability is a
// terminal: it names a profile and says which items and modes a seller lists there. A market keeps
// its listings in the world of a terminal (`instance`) or in every world of its universe (`universe`).

export const MARKET_STATUSES = Object.freeze(['active', 'retired']);
export const MARKET_SCOPES = Object.freeze(['instance', 'universe']);
export const MARKET_SELECTIONS = Object.freeze(['policy', 'items']);
export const MARKET_MODES = Object.freeze(['fixed', 'auction']);
/** The listing durations a profile may offer, in hours. */
export const MARKET_HOURS = Object.freeze([1, 6, 12, 24, 48, 72, 168]);
/** The rows of one market view. */
export const MARKET_PAGE = 20;

/** The shared rules of a market profile that sets none. */
export const MARKET_PROFILE_DEFAULTS = Object.freeze({
  scope: 'universe',
  currencyCode: CURRENCY_DEFAULTS.code,
  modes: Object.freeze(['fixed', 'auction']),
  hours: Object.freeze([1, 12, 48]),
  auction: Object.freeze({ raisePercent: 5, minRaise: 1 }),
  fees: Object.freeze({ listing: 0, sale: 0 }),
  limits: Object.freeze({ priceMin: 1, priceMax: 1000000000, listingsPerPlayer: 20 }),
});
export const MARKET_PROFILE_LIMITS = Object.freeze({
  auction: Object.freeze({ raisePercent: Object.freeze([1, 100]), minRaise: Object.freeze([1, 1000000]) }),
  fees: Object.freeze({ listing: Object.freeze([0, 1000000]), sale: Object.freeze([0, 1000000]) }),
  limits: Object.freeze({
    priceMin: Object.freeze([1, 1000000000]),
    priceMax: Object.freeze([1, 1000000000]),
    listingsPerPlayer: Object.freeze([1, 100]),
  }),
});

/** The fields, bounds and defaults of a market profile and of a terminal, as the content schema and the Studio show them. */
export const MARKET_CONTRACT = Object.freeze({
  statuses: MARKET_STATUSES,
  scopes: MARKET_SCOPES,
  selections: MARKET_SELECTIONS,
  modes: MARKET_MODES,
  hours: MARKET_HOURS,
  currencyCodes: CURRENCY_CODES,
  page: MARKET_PAGE,
  defaults: MARKET_PROFILE_DEFAULTS,
  limits: MARKET_PROFILE_LIMITS,
});

const resolveIntegers = (name, input = {}) =>
  resolveBlock(`market ${name}`, input, MARKET_PROFILE_DEFAULTS[name], MARKET_PROFILE_LIMITS[name], (key, value) =>
    Number.isInteger(value),
  );

const resolveChoices = (name, input, choices) => {
  const values = input ?? MARKET_PROFILE_DEFAULTS[name];
  if (!Array.isArray(values) || values.length === 0 || new Set(values).size !== values.length)
    throw new RangeError(`market ${name} must name each value once`);
  if (!values.every((value) => choices.includes(value))) throw new RangeError(`Invalid market ${name}`);
  return choices.filter((value) => values.includes(value));
};

/**
 * The shared rules of a market profile, each block complete. Throws on a defect: a price range that
 * is empty, or a sale fee above the lowest price, which would leave a seller with negative proceeds.
 * @param {{scope?: string, currencyCode?: string, modes?: string[], hours?: number[], auction?: Object, fees?: Object, limits?: Object}} input
 */
export const resolveMarketProfile = ({ scope, currencyCode, modes, hours, auction, fees, limits } = {}) => {
  const profile = {
    scope: scope ?? MARKET_PROFILE_DEFAULTS.scope,
    currencyCode: currencyCode ?? MARKET_PROFILE_DEFAULTS.currencyCode,
    modes: resolveChoices('modes', modes, MARKET_MODES),
    hours: resolveChoices('hours', hours, MARKET_HOURS),
    auction: resolveIntegers('auction', auction),
    fees: resolveIntegers('fees', fees),
    limits: resolveIntegers('limits', limits),
  };
  if (!MARKET_SCOPES.includes(profile.scope)) throw new RangeError('Invalid market scope');
  if (!CURRENCY_CODES.includes(profile.currencyCode)) throw new RangeError('Invalid market currency');
  if (profile.limits.priceMin > profile.limits.priceMax) throw new RangeError('market priceMin is above priceMax');
  if (profile.fees.sale > profile.limits.priceMin) throw new RangeError('market sale fee is above priceMin');
  return profile;
};

/**
 * The lowest bid an auction listing takes now: its opening price, or the highest bid raised by the
 * terms the listing recorded.
 * @param {{price: number, bid: number, raisePercent: number, minRaise: number}} listing
 * @returns {number}
 */
export const minBid = ({ price, bid, raisePercent, minRaise }) =>
  bid > 0 ? bid + Math.max(minRaise, Math.ceil((bid * raisePercent) / 100)) : price;

const policyValueValid = (key, value) =>
  ITEM_POLICY_FLAGS.includes(key) ? typeof value === 'boolean' : Number.isInteger(value);

export const resolveOperationFees = (input = {}) =>
  resolveBlock('operation fee', input, OPERATION_FEE_DEFAULTS, OPERATION_FEE_LIMITS, (key, value) =>
    Number.isInteger(value),
  );

export const resolveItemDefaults = (input = {}) =>
  resolveBlock('item policy', input, ITEM_POLICY_DEFAULTS, ITEM_POLICY_LIMITS, policyValueValid);

export const resolveCurrency = (input = {}) =>
  resolveBlock('currency', input, CURRENCY_DEFAULTS, { maxBalance: [1, COIN_BALANCE_MAX] }, (key, value) =>
    key === 'code' ? CURRENCY_CODES.includes(value) : Number.isInteger(value),
  );

/**
 * The profile fields of an economy, each block complete. Throws on a defect.
 * @param {{currency?: Object, rules?: Object, fees?: Object, itemDefaults?: Object}} input
 */
export const resolveEconomyProfile = ({ currency = {}, rules = {}, fees = {}, itemDefaults = {} } = {}) => ({
  currency: resolveCurrency(currency),
  rules: resolveEconomyRules(rules),
  fees: resolveOperationFees(fees),
  itemDefaults: resolveItemDefaults(itemDefaults),
});

/** The policy fields one item row sets; a field it leaves out inherits the profile default. */
export const ITEM_POLICY_ROW_FIELDS = Object.freeze([
  ...Object.keys(ITEM_POLICY_DEFAULTS),
  ...Object.keys(ITEM_POLICY_OPTIONAL_LIMITS),
  'salvage',
]);

/**
 * The first defect of an item policy row, or ''.
 * @param {Object} row - `{economyCode, itemId, ...fields}`; a field left out inherits.
 * @returns {string}
 */
export function itemPolicyDefect(row) {
  if (!isPlainObject(row)) return 'the policy is not an object';
  if (typeof row.itemId !== 'string' || !row.itemId) return 'the item id is missing';
  for (const key of ITEM_POLICY_ROW_FIELDS) {
    const value = row[key];
    if (value === undefined || value === null || key === 'salvage') continue;
    const bounds = ITEM_POLICY_LIMITS[key] ?? ITEM_POLICY_OPTIONAL_LIMITS[key];
    if (!policyValueValid(key, value) || (bounds && (value < bounds[0] || value > bounds[1])))
      return `${row.itemId}: invalid ${key}`;
  }
  const salvage = row.salvage ?? [];
  if (!Array.isArray(salvage) || salvage.length > SALVAGE_LIMITS.lines) return `${row.itemId}: invalid salvage`;
  const outputs = new Set();
  for (const line of salvage) {
    if (typeof line?.itemId !== 'string' || !line.itemId || outputs.has(line.itemId))
      return `${row.itemId}: invalid salvage item`;
    if (line.itemId === row.itemId || CURRENCY_CODES.includes(line.itemId)) return `${row.itemId}: salvage of itself or coins`;
    if (!Number.isInteger(line.qty) || line.qty < 1 || line.qty > SALVAGE_LIMITS.quantity)
      return `${row.itemId}: invalid salvage quantity`;
    outputs.add(line.itemId);
  }
  if (salvage.length > 0 && row.burn === false) return `${row.itemId}: salvage without burn`;
  return '';
}

/**
 * The policy an item runs under: its row over the profile defaults. An optional field the row
 * leaves out stays absent.
 * @param {Object|undefined} row - The item row, or undefined for an item without one.
 * @param {Object} itemDefaults - Resolved profile defaults.
 */
export const effectiveItemPolicy = (row, itemDefaults) => ({
  ...itemDefaults,
  ...Object.fromEntries(
    [...Object.keys(ITEM_POLICY_DEFAULTS), ...Object.keys(ITEM_POLICY_OPTIONAL_LIMITS)]
      .filter((key) => row?.[key] !== undefined && row[key] !== null)
      .map((key) => [key, row[key]]),
  ),
  salvage: (row?.salvage ?? []).map(({ itemId, qty }) => ({ itemId, qty })),
});

export const CYBERIA_INSTANCE_CONF_DEFAULTS = {
  // ── Tick model ─────────────────────────────────────────────────────
  tickRate: 60,

  // ── World / AOI ────────────────────────────────────────────────────
  aoiRadius: 10,
  portalHoldTimeMs: 3000,
  portalSpawnRadius: 3,

  // ── Entity base stats ──────────────────────────────────────────────
  entityBaseSpeed: 5,
  entityBaseMaxLife: 100,
  entityBaseActionCooldownMs: 500,
  entityBaseMinActionCooldownMs: 100,

  // ── Bot defaults ───────────────────────────────────────────────────
  botAggroRange: 10,

  // ── Player defaults ────────────────────────────────────────────────
  defaultPlayerWidth: 2,
  defaultPlayerHeight: 2,
  playerBaseLifeRegenMin: 0.5,
  playerBaseLifeRegenMax: 1.5,
  // Movement speed for the player entity only, in grid cells per second. Bots,
  // projectiles and every other entity keep entityBaseSpeed. 0 falls back to
  // entityBaseSpeed.
  playerBaseSpeed: 8,
  progressionRules: PROGRESSION_RULES_DEFAULTS,
  maxActiveLayers: 4,
  initialLifeFraction: 1.0,

  // ── Combat / death ─────────────────────────────────────────────────
  collisionLifeLoss: 10,

  // ── Economy — the CyberiaEconomy profile the world runs ────────────
  economyCode: ECONOMY_DEFAULT_CODE,

  // ── Chances, as fractions of 1 ───────────────────────────────────
  // A tap has lifeRegenChance to regenerate life; utility raises it. No chance the
  // stats raise passes maxChance, so nothing becomes a certainty.
  lifeRegenChance: 0.15,
  maxChance: 0.95,

  // ── Per-entity-type defaults ───────────────────────────────────────
  // References into the CyberiaEntityTypeDefault collection — see the schema.
  // Empty by default: a conf that names no document resolves against the
  // foundation baseline, so a fresh world is complete without owning a row.
  entityDefaults: [],

  // ── Status icons (numeric IDs only — visuals live in client defaults) ──
  statusIcons: STATUS_ICONS.map((s) => ({ ...s })),

  // ── Skill system ───────────────────────────────────────────────────
  // No skillConfig: the skills an instance runs are derived from its own content, never
  // stored on the conf. See cyberia-instance-items.js for the membership rule.
  skillRules: {
    projectileSpawnChance: 0.75,
    projectileLifetimeMs: 2000,
    projectileWidth: 1,
    projectileHeight: 1,
    projectileSpeedMultiplier: 3,
    doppelgangerSpawnChance: 0.6,
    doppelgangerLifetimeMs: 5000,
    doppelgangerSpawnRadius: 3,
    doppelgangerInitialLifeFraction: 1.0,
  },

  // ── Equipment Rules ────────────────────────────────────────────────
  equipmentRules: { ...EQUIPMENT_RULES_DEFAULTS },
};

// ─────────────────────────────────────────────────────────────────────────────
// Instance-conf default backfill
// ─────────────────────────────────────────────────────────────────────────────

const _isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const _cloneDefault = (v) => JSON.parse(JSON.stringify(v));

/**
 * Recursively backfill one value against its canonical default:
 *   - null / undefined  → deep clone of the default
 *   - empty array       → deep clone of the default (config lists must never
 *                         export empty — e.g. entityDefaults, statusIcons)
 *   - non-empty array   → kept verbatim (author content)
 *   - plain object      → keep author-set keys, recurse to fill missing default keys
 *   - scalar            → kept verbatim when present (0, '', false count as present)
 */
function _deepFillDefaults(value, defaultValue) {
  if (value === null || value === undefined) return _cloneDefault(defaultValue);
  if (Array.isArray(defaultValue)) {
    return Array.isArray(value) && value.length > 0 ? value : _cloneDefault(defaultValue);
  }
  if (_isPlainObject(defaultValue) && _isPlainObject(value)) {
    const out = { ...value };
    for (const key of Object.keys(defaultValue)) {
      out[key] = _deepFillDefaults(value[key], defaultValue[key]);
    }
    return out;
  }
  return value;
}

/**
 * Return a copy of a CyberiaInstanceConf document with every field defined by
 * CyberiaInstanceConfSchema present. Missing, null/undefined, or empty-array
 * fields — common when a doc is read with `.lean()` (which skips Mongoose schema
 * defaults), was created before a schema field existed, or was seeded with the
 * schema's empty-array default (e.g. `entityDefaults`) — are filled from
 * CYBERIA_INSTANCE_CONF_DEFAULTS. Author-set scalars (including 0, '', false), non-empty arrays, and DB
 * metadata (_id, instanceCode, timestamps) are preserved untouched.
 *
 * @param {object} [conf]
 * @returns {object}
 */
export function fillInstanceConfDefaults(conf = {}) {
  const source = _isPlainObject(conf) ? conf : {};
  const out = { ...source };
  for (const key of Object.keys(CYBERIA_INSTANCE_CONF_DEFAULTS)) {
    out[key] = _deepFillDefaults(source[key], CYBERIA_INSTANCE_CONF_DEFAULTS[key]);
  }
  // A conf from before skills were derived still carries the field; it is not part of the
  // schema any more, and leaving it would put a stale second answer back on the wire.
  delete out.skillConfig;
  return out;
}
