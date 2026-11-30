/**
 * The gameplay coverage of a saga: the objective types its quests use, the capabilities its actions
 * offer and how the saga uses each one of the runtime, whether its quest graph starts somewhere and reaches every quest, whether a player can obtain
 * each item a quest or a recipe asks for, whether each objective can complete, and whether a map of
 * the saga places each provider. It also names what a completion of the package must add.
 *
 * The vocabulary is the runtime contract of `SharedDefaultsCyberia.js`: every objective type and every
 * action capability it names runs in the runtime, `craft` and `storage` among them.
 *
 * The coverage of a package reads its compiled quests and actions: that is what a completion adds to
 * and what a publication writes. An item counts as obtainable only at a root a player reaches: a drop
 * of an entity a map places, from the default the runtime picks for it, when that entity can die; a
 * shop or a recipe of a terminal a map places; the reward of a quest the quest graph reaches; or a
 * source other stored content places on a map of the saga world. A recipe counts once each ingredient
 * is obtainable. A collect target or an ingredient is an item a player holds.
 * {@link coverageWorld} adds what only the host holds; {@link sagaCoverage} is pure.
 *
 * {@link compositionAudit} checks the composition of each map against the composition contract of
 * the Procedural Engine, so a revision reaches the approval only when every map can be populated.
 *
 * @module src/projects/cyberia/saga/saga-coverage.js
 * @namespace CyberiaSagaCoverage
 */
import {
  ACTION_CAPABILITY_IDS,
  CARRIED_ITEM_TYPES,
  ENTITY_TYPE_TO_ITEM_TYPES,
  QUEST_STEPS_TYPES,
  WALLET_ITEM_ID,
  actionCapabilities,
  isImmortalBehavior,
  questTalkDialogueCode,
  scattersDrops,
} from '../../../client/components/cyberia/SharedDefaultsCyberia.js';
import { resolveEntityDefaultBuild } from '../../../api/cyberia-server-defaults/cyberia-server-defaults.js';
import { compositionProblems } from '../procedural/population/composition-contract.js';

/** The capabilities the quests of a saga give an action: a completion adds quests, not payloads, for them. */
const QUEST_CAPABILITIES = Object.freeze(['talk', 'quest-talk']);

/** The capabilities a provider offers beyond talk: a payload of its action. */
const SERVICE_CAPABILITIES = Object.freeze(ACTION_CAPABILITY_IDS.filter((id) => !QUEST_CAPABILITIES.includes(id)));

/**
 * How a saga uses an action capability of the runtime: offered and reachable (`implemented`), offered
 * but broken (`invalid`), missing that its gameplay needs (`required`), missing that it would use
 * (`recommended`), or outside its gameplay (`not-applicable`).
 * @constant {ReadonlyArray<string>}
 * @memberof CyberiaSagaCoverage
 */
export const CAPABILITY_USES = Object.freeze(['implemented', 'required', 'recommended', 'not-applicable', 'invalid']);

/** What each service capability gives a player of the saga. */
const SERVICE_REASONS = Object.freeze({
  shop: 'a shop gives players the items the saga names',
  craft: 'recipes turn what players gather into items',
  storage: 'a storage keeps what players carry',
  market: 'a market lets players trade in the world economy',
  buyback: 'a buyback takes back the items players no longer need',
  burn: 'a burn takes items out of the world economy',
});

const sentence = (text) => text[0].toUpperCase() + text.slice(1);

/** The use of each capability by the actions of a saga, with its reason. */
function capabilityUses({ offers, composed, markets, quests }) {
  const services = offers.some(({ capabilities }) => capabilities.some((id) => SERVICE_CAPABILITIES.includes(id)));
  return ACTION_CAPABILITY_IDS.map((id) => {
    const declared = offers.filter(({ capabilities }) => capabilities.includes(id));
    const actions = declared.map(({ code }) => code);
    const use = (status, reason) => ({ id, status, actions, reason });
    if (declared.length > 0) {
      if (declared.every(({ skin }) => !composed.has(skin)))
        return use('invalid', `No map of the saga composes the provider of ${actions.join(', ')}`);
      const unknown = id === 'market' ? declared.map(({ market }) => market).filter((code) => !markets.has(code)) : [];
      if (unknown.length > 0)
        return use('invalid', `No market profile ${unknown.join(', ')} is stored, drafted or in the foundation`);
      return use('implemented', `${actions.join(', ')} offer${actions.length === 1 ? 's' : ''} it`);
    }
    if (id === 'quest-talk')
      return quests > 0
        ? use('required', 'The quests of the saga need a provider that talks them')
        : use('not-applicable', 'The saga has no quest');
    if (id === 'talk') return use('required', 'No action lets a player talk to a character of the saga');
    if (id === 'shop' && !services) return use('required', `Every provider only talks: ${SERVICE_REASONS.shop}`);
    return use('recommended', sentence(SERVICE_REASONS[id]));
  });
}

/** What keeps an objective from completing. */
export const OBJECTIVE_PROBLEMS = Object.freeze({
  'unknown-type': 'The runtime has no such objective',
  'no-bot': 'No bot default wears the target',
  immortal: 'Every bot that wears the target is immortal',
  unplaced: 'No stored map places a bot that wears the target',
  'not-carried': 'A player never holds the target: it is world content or a skill',
  'no-source': 'No drop, shop, recipe or quest reward gives the target',
  'unplaced-source': 'Only an entity or a terminal no map places gives the target',
  'craft-loop': 'Only recipes give the target, and their ingredients need what no source gives',
  'no-talker': 'No action of the saga stands behind the target',
  unmapped: 'The action of the target binds no quest talk to the quest: no dialogue completes it',
});

const objectivesOf = (quest) =>
  (quest.steps ?? []).flatMap((step, index) =>
    (step.objectives ?? []).map((objective) => ({ ...objective, questCode: quest.code, step: index })),
  );

const recipesOf = (actions) =>
  actions.flatMap((action) =>
    (action.craftRecipes ?? []).map((recipe, index) => ({ actionCode: action.code, index, recipe })),
  );

/**
 * What an offer of an action takes from a player, by use: the ingredients of each recipe, the barter
 * price of each shop line (the wallet pays a coin price), and the items it buys back, burns and lists
 * on its market.
 */
const TAKES = Object.freeze({
  ingredient: ({ craftRecipes = [] }) =>
    craftRecipes.flatMap(({ ingredients = [] }, index) => ingredients.map(({ itemId }) => ({ itemId, index }))),
  price: ({ shopItems = [] }) =>
    shopItems
      .map(({ priceItemId }, index) => ({ itemId: priceItemId, index }))
      .filter(({ itemId }) => itemId !== WALLET_ITEM_ID),
  buyback: ({ buybackItems = [] }) => buybackItems.map((itemId) => ({ itemId })),
  burn: ({ burnItems = [] }) => burnItems.map((itemId) => ({ itemId })),
  market: ({ market }) => (market?.selection === 'items' ? (market.itemIds ?? []) : []).map((itemId) => ({ itemId })),
});

/**
 * The gameplay a saga package compiles to, with what the host stores that the package cannot hold: the
 * stored version of each of its quests and actions, the bots that wear each kill target, the maps of
 * the saga world that place them, and the items a collect objective or an offer ({@link TAKES}) needs
 * that other stored content gives on a map of that world: a drop of an entity the map places, a shop or
 * a recipe of another action, or a reward of another quest.
 * The saga world holds the maps and places of the saga and the maps its stored instance holds. A
 * source no map of that world places gives a player of the world nothing.
 * @param {Object} models - The models of the report.
 * @param {Object} compiled - The compiled saga: `saga`, `instance` and `families`.
 * @returns {Promise<Object>} The `world` of {@link sagaCoverage}: its `quests` and `actions` are the
 *   compiled ones, `stored` holds the stored ones.
 * @memberof CyberiaSagaCoverage
 */
export async function coverageWorld(models, compiled) {
  const { quests = [], actions = [] } = compiled.families;
  const questCodes = quests.map(({ code }) => code);
  const actionCodes = actions.map(({ code }) => code);
  const [storedQuests, storedActions, instance] = await Promise.all([
    models.CyberiaQuest.find({ code: { $in: questCodes } }).lean(),
    models.CyberiaAction.find({ code: { $in: actionCodes } }).lean(),
    models.CyberiaInstance.findOne({ code: compiled.instance.code }, { cyberiaMapCodes: 1 }).lean(),
  ]);
  const mapCodes = [
    ...new Set([
      ...(compiled.saga.mapCodes ?? []),
      ...(compiled.saga.placeCodes ?? []),
      ...(instance?.cyberiaMapCodes ?? []),
    ]),
  ];
  const placedOn = { sourceMapCode: { $in: mapCodes } };
  const objectives = quests.flatMap(objectivesOf);
  const targets = (type) => [...new Set(objectives.filter((o) => o.type === type).map((o) => o.itemId))];
  const wanted = [
    ...new Set([
      ...targets('collect'),
      ...actions.flatMap((action) => Object.values(TAKES).flatMap((of) => of(action).map(({ itemId }) => itemId))),
    ]),
  ];
  const kill = targets('kill');
  const [bots, placedBots, droppers, shops, crafts, rewards] = await Promise.all([
    models.CyberiaEntityTypeDefault.find(
      { entityType: 'bot', liveItemIds: { $in: kill } },
      { liveItemIds: 1, behavior: 1 },
    ).lean(),
    models.CyberiaMap.distinct('entities.objectLayerItemIds', {
      code: { $in: mapCodes },
      entities: { $elemMatch: { entityType: 'bot', objectLayerItemIds: { $in: kill } } },
    }),
    models.CyberiaEntityTypeDefault.find(
      { dropItemIds: { $in: wanted } },
      { entityType: 1, behavior: 1, liveItemIds: 1, dropItemIds: 1 },
    ).lean(),
    models.CyberiaAction.distinct('shopItems.itemId', {
      code: { $nin: actionCodes },
      ...placedOn,
      'shopItems.itemId': { $in: wanted },
    }),
    models.CyberiaAction.distinct('craftRecipes.outputItems.itemId', {
      code: { $nin: actionCodes },
      ...placedOn,
      'craftRecipes.outputItems.itemId': { $in: wanted },
    }),
    models.CyberiaQuest.distinct('rewards.itemId', {
      code: { $nin: questCodes },
      ...placedOn,
      'rewards.itemId': { $in: wanted },
    }),
  ]);
  const placed = new Set(
    await models.CyberiaMap.distinct('entities.objectLayerItemIds', {
      code: { $in: mapCodes },
      'entities.objectLayerItemIds': { $in: droppers.flatMap(({ liveItemIds = [] }) => liveItemIds) },
    }),
  );
  const drops = droppers
    .filter(({ entityType, behavior }) => scattersDrops(entityType, behavior))
    .filter(({ liveItemIds = [] }) => liveItemIds.some((itemId) => placed.has(itemId)))
    .flatMap(({ dropItemIds = [] }) => dropItemIds);
  return {
    quests,
    actions,
    stored: { quests: storedQuests, actions: storedActions },
    bots,
    placedBots: new Set(placedBots),
    sources: new Set([...drops, ...shops, ...crafts, ...rewards]),
  };
}

/**
 * The items the composition of one map names: each composition entity with the items it carries.
 * @param {string} mapCode
 * @param {Object} context - The context index of the package, over the artifact context.
 * @returns {string[]}
 * @memberof CyberiaSagaCoverage
 */
export const mapItems = (mapCode, context) =>
  (context.definitions?.[`map.${mapCode}`]?.composition ?? []).flatMap(
    ({ entity }) => context.entities?.[entity]?.objectLayerItemIds ?? [],
  );

/**
 * The entities the maps of a saga compose, its own maps and its places, each as the runtime spawns it:
 * its entity type and the items it holds.
 * @param {Object} compiled
 * @param {Object} context - The context index of the package, over the artifact context.
 * @returns {Array<{entityType:string, objectLayerItemIds:string[]}>}
 * @memberof CyberiaSagaCoverage
 */
export const composedEntitySignatures = (compiled, context) =>
  [...(compiled.saga.mapCodes ?? []), ...(compiled.saga.placeCodes ?? [])]
    .flatMap((mapCode) => context.definitions?.[`map.${mapCode}`]?.composition ?? [])
    .map(({ entity }) => context.entities?.[entity])
    .filter(Boolean);

/**
 * The composition of one map of a saga against the composition contract of the Procedural Engine
 * ({@link compositionProblems}): each entry resolved to its entity, how many entities of each entity
 * type it asks for, and each problem. A mandatory role it lacks lists the definitions of that role
 * that the foundation and the saga place in the biome of the map, and whose items the role takes
 * (`candidates`): one is a safe repair, several are a choice, none is a definition to add.
 * @param {Object} params
 * @param {string} params.mapCode
 * @param {Object} params.context - The context index of the candidate over the artifact context.
 * @param {Object[]} params.entities - The placements the map holds now.
 * @param {(itemId:string) => string} params.itemTypeOf - The item type of an item id, empty when none.
 * @param {{gridX:number,gridY:number}} params.grid - The grid the population starts from.
 * @param {Array<{cellX:number,cellY:number,ref:string}>} params.anchors - The topology anchors of the map.
 * @returns {{mapCode:string, biome:string|null, roles:Object<string,number>,
 *   problems:Array<{rule:string,ref:string,message:string,role?:string,candidates?:string[]}>}}
 * @memberof CyberiaSagaCoverage
 */
export function compositionAudit({ mapCode, context, entities, itemTypeOf, grid, anchors }) {
  const definition = context.definitions?.[`map.${mapCode}`];
  const composition = (definition?.composition ?? []).map(({ entity: id, count }) => ({
    id,
    count,
    entity: context.entities?.[id] ?? null,
  }));
  const roles = {};
  for (const { entity, count } of composition)
    if (entity) roles[entity.entityType] = (roles[entity.entityType] ?? 0) + count;
  const biome = definition?.biome ?? null;
  const candidatesOf = (role) =>
    Object.entries(context.entities ?? {})
      .filter(
        ([id, { entityType, objectLayerItemIds }]) =>
          entityType === role &&
          Boolean(biome) &&
          (context.definitions?.[id]?.locations ?? []).includes(biome) &&
          objectLayerItemIds.every((itemId) => ENTITY_TYPE_TO_ITEM_TYPES[role].includes(itemTypeOf(itemId))),
      )
      .map(([id]) => id)
      .sort();
  return {
    mapCode,
    biome,
    roles,
    problems: compositionProblems({ composition, entities, itemTypeOf, grid, anchors }).map((problem) =>
      problem.role ? { ...problem, candidates: candidatesOf(problem.role) } : problem,
    ),
  };
}

/**
 * The gameplay coverage of a saga.
 * @param {Object} params
 * @param {Object} params.compiled - The compiled saga: `saga` (links, maps) and `families`.
 * @param {Object} params.context - The context index: `labels` (item id → definition id).
 * @param {Object} params.world - {@link coverageWorld}.
 * @param {Array<{entityType:string, objectLayerItemIds:string[]}>} params.entities - {@link composedEntitySignatures}.
 * @param {(itemId:string) => string} [params.itemTypeOf] - The item type of an item, '' when unknown.
 * @param {Set<string>} [params.markets] - The market profiles an action may name: the compiled ones by
 *   default; a report adds the stored ones.
 * @returns {{objectives:Object, capabilities:Object, quests:Object, items:Object, providers:Object[],
 *   requirements:{objectives:string[], capabilities:string[], obtain:string[]}}} `capabilities.uses`
 *   holds the use of each capability ({@link CAPABILITY_USES}) with its reason; `requirements` is the
 *   coverage a completion asks the generator for, each required or recommended payload capability;
 *   `obtain` names definition ids.
 * @memberof CyberiaSagaCoverage
 */
export function sagaCoverage({
  compiled,
  context,
  world,
  entities,
  itemTypeOf = () => '',
  markets = new Set((compiled.families.markets ?? []).map(({ code }) => code)),
}) {
  const { quests, actions } = world;
  const defaults = compiled.families.entityTypeDefaults ?? [];
  const composed = new Set(entities.flatMap(({ objectLayerItemIds = [] }) => objectLayerItemIds));
  const dropped = entities.flatMap(({ entityType, objectLayerItemIds = [] }) => {
    const build = resolveEntityDefaultBuild({ entityType, itemIds: objectLayerItemIds }, defaults);
    return build && scattersDrops(entityType, build.behavior) ? (build.dropItemIds ?? []) : [];
  });
  const carried = (itemId) => {
    const itemType = itemTypeOf(itemId);
    return !itemType || CARRIED_ITEM_TYPES.includes(itemType);
  };
  const questLinks = compiled.saga.questCodes ?? [];
  const actionLinks = compiled.saga.actionCodes ?? [];

  const skinOf = new Map(actionLinks.map(({ actionCode, providerSkinItemId }) => [actionCode, providerSkinItemId]));
  const questSkins = new Set(questLinks.map(({ providerSkinItemId }) => providerSkinItemId));
  const offers = actions.map((action) => ({
    code: action.code,
    skin: skinOf.get(action.code) ?? '',
    market: action.market?.marketCode ?? '',
    capabilities: actionCapabilities(action, questSkins.has(skinOf.get(action.code)) ? 1 : 0),
  }));
  const offered = new Set(offers.flatMap(({ capabilities }) => capabilities));

  const codes = new Set(quests.map(({ code }) => code));
  const roots = quests.filter(({ prerequisiteCodes = [] }) => prerequisiteCodes.length === 0).map(({ code }) => code);
  const reached = new Set(roots);
  for (let grew = true; grew;) {
    grew = false;
    for (const { code, prerequisiteCodes = [] } of quests)
      if (!reached.has(code) && prerequisiteCodes.every((gate) => reached.has(gate) || !codes.has(gate))) {
        reached.add(code);
        grew = true;
      }
  }

  const recipes = recipesOf(actions);
  const placedAction = ({ code }) => composed.has(skinOf.get(code));
  const placedRecipes = recipes.filter(({ actionCode }) => composed.has(skinOf.get(actionCode)));
  const obtainable = new Set([
    ...world.sources,
    ...dropped,
    ...actions.filter(placedAction).flatMap(({ shopItems = [] }) => shopItems.map(({ itemId }) => itemId)),
    ...quests
      .filter(({ code }) => reached.has(code))
      .flatMap(({ rewards = [] }) => rewards.map(({ itemId }) => itemId)),
  ]);
  for (let grew = true; grew;) {
    grew = false;
    for (const { recipe } of placedRecipes)
      if ((recipe.ingredients ?? []).every(({ itemId }) => obtainable.has(itemId)))
        for (const { itemId } of recipe.outputItems ?? [])
          if (!obtainable.has(itemId)) {
            obtainable.add(itemId);
            grew = true;
          }
  }
  const outputs = (list) =>
    new Set(list.flatMap(({ recipe }) => (recipe.outputItems ?? []).map(({ itemId }) => itemId)));
  const crafted = outputs(placedRecipes);
  const given = new Set([
    ...outputs(recipes),
    ...defaults.flatMap(({ dropItemIds = [] }) => dropItemIds),
    ...actions.flatMap(({ shopItems = [] }) => shopItems.map(({ itemId }) => itemId)),
  ]);
  const sourceProblem = (itemId) => {
    if (!carried(itemId)) return 'not-carried';
    if (obtainable.has(itemId)) return '';
    if (crafted.has(itemId)) return 'craft-loop';
    return given.has(itemId) ? 'unplaced-source' : 'no-source';
  };

  const behaviors = new Map();
  for (const { liveItemIds = [], behavior, entityType } of [
    ...defaults,
    ...world.bots.map((bot) => ({ ...bot, entityType: 'bot' })),
  ])
    if (entityType === 'bot')
      for (const skin of liveItemIds) behaviors.set(skin, [...(behaviors.get(skin) ?? []), behavior]);
  const talkers = (skin) => actions.filter(({ code }) => skinOf.get(code) === skin);
  const problemOf = ({ type, itemId, questCode }) => {
    if (!QUEST_STEPS_TYPES.includes(type)) return 'unknown-type';
    if (type === 'collect') return sourceProblem(itemId);
    if (type === 'kill') {
      const worn = behaviors.get(itemId) ?? [];
      if (worn.length === 0) return 'no-bot';
      if (worn.every(isImmortalBehavior)) return 'immortal';
      return world.placedBots.has(itemId) ? '' : 'unplaced';
    }
    const standing = talkers(itemId);
    if (standing.length === 0) return 'no-talker';
    return mappedOf(standing, questCode) ? '' : 'unmapped';
  };
  const mappedOf = (standing, questCode) =>
    standing.find(({ questDialogueCodes = [] }) =>
      questDialogueCodes.some(
        (entry) => entry.questCode === questCode && entry.dialogCode === questTalkDialogueCode(questCode),
      ),
    );
  const objectives = quests.flatMap(objectivesOf).map((objective) => ({
    ...objective,
    problem: problemOf(objective),
    ...(objective.type === 'talk' && {
      actionCode: mappedOf(talkers(objective.itemId), objective.questCode)?.code ?? '',
    }),
  }));
  const used = new Set(objectives.map(({ type }) => type));

  // A price, a buyback, a burn or a listing of what a player never holds is for the content rules.
  const takes = actions
    .flatMap((action) =>
      Object.entries(TAKES).flatMap(([use, of]) =>
        of(action).map((entry) => ({ actionCode: action.code, use, ...entry, problem: sourceProblem(entry.itemId) })),
      ),
    )
    .filter(({ use, problem }) => problem && (use === 'ingredient' || problem !== 'not-carried'));
  const sourced = ({ problem }) => problem && problem !== 'not-carried';
  const unobtainable = [
    ...new Set([
      ...objectives.filter((entry) => entry.type === 'collect' && sourced(entry)).map(({ itemId }) => itemId),
      ...takes.filter(sourced).map(({ itemId }) => itemId),
    ]),
  ];
  const providers = [
    ...questLinks.map(({ questCode, providerSkinItemId }) => ({
      kind: 'quest',
      code: questCode,
      skin: providerSkinItemId,
    })),
    ...actionLinks.map(({ actionCode, providerSkinItemId }) => ({
      kind: 'action',
      code: actionCode,
      skin: providerSkinItemId,
    })),
  ].map((link) => ({ ...link, composed: composed.has(link.skin) }));

  const missingObjectives = QUEST_STEPS_TYPES.filter((type) => !used.has(type));
  const missingCapabilities = ACTION_CAPABILITY_IDS.filter((id) => !offered.has(id));
  const uses = capabilityUses({ offers, composed, markets, quests: quests.length });
  return {
    objectives: {
      covered: QUEST_STEPS_TYPES.filter((type) => used.has(type)),
      missing: missingObjectives,
      entries: objectives,
    },
    capabilities: {
      covered: ACTION_CAPABILITY_IDS.filter((id) => offered.has(id)),
      missing: missingCapabilities,
      offers,
      uses,
    },
    quests: {
      total: quests.length,
      roots,
      unreachable: quests.map(({ code }) => code).filter((code) => !reached.has(code)),
    },
    items: { unobtainable, takes },
    providers,
    requirements: {
      objectives: missingObjectives,
      capabilities: uses
        .filter(({ id, status }) => SERVICE_CAPABILITIES.includes(id) && ['required', 'recommended'].includes(status))
        .map(({ id }) => id),
      obtain: unobtainable.map((itemId) => context.labels?.[itemId]).filter(Boolean),
    },
  };
}

/**
 * Whether a completion of the package has work: an objective type, a capability or a source it must add.
 * @param {{requirements:Object}} coverage
 * @returns {boolean}
 * @memberof CyberiaSagaCoverage
 */
export const needsCompletion = ({ requirements }) => Object.values(requirements).some((list) => list.length > 0);
