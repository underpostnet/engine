/**
 * The gameplay graph of a saga candidate: typed relationships from its root, the saga with its maps,
 * its places and its quest and action links, through what each document composes, offers, asks for,
 * gives, sells, crafts, drops or summons, to each item and document of the saga. A relationship counts
 * only from a valid source ({@link sagaCoverage}): a quest the quest graph reaches whose provider a map
 * places, an action whose provider a map places, the entity default a composed entity runs as the
 * runtime picks it ({@link resolveEntityDefaultBuild}). Reachability is a fixed point over the valid
 * edges, so a cycle the domain allows is fine.
 *
 * Each relationship to an item names the role the item plays there ({@link ITEM_ROLES}): a drop, a reward
 * or a collect target is an item a player holds, a layer is a type its entity type shows, a manual skill
 * runs from an item an entity wears. A relationship whose item cannot play its role is invalid, and
 * `roles` lists it with the rule it breaks, so a role error shows even when another path reaches the item.
 *
 * An item the saga defines and the graph does not reach is not a gameplay item: the graph says why. No
 * candidate document names it (`unused`), only invalid relationships do (`invalid`), only the stored
 * version of a document the candidate changed does (`outdated`). A reference to an item no definition
 * names is `unresolved`. A shared item the graph reaches is a `dependency`; the saga never owns it.
 *
 * @module src/projects/cyberia/saga/saga-gameplay-graph.js
 * @namespace CyberiaSagaGameplayGraph
 */
import {
  ITEM_DIALOGUE_PREFIX,
  ITEM_ROLES,
  questTalkDialogueCode,
  SKILL_ACTIVATIONS,
  SKILL_LOGIC_IDS,
  itemRoleProblem,
  scattersDrops,
} from '../../../client/components/cyberia/SharedDefaultsCyberia.js';
import { isMaterialItemId } from '../../../api/cyberia-instance/cyberia-instance-items.js';
import { resolveEntityDefaultBuild } from '../../../api/cyberia-server-defaults/cyberia-server-defaults.js';

/**
 * What each edge type means: `<source> <meaning> <target>`.
 * @constant {Readonly<Object<string,string>>}
 * @memberof CyberiaSagaGameplayGraph
 */
export const EDGE_TYPES = Object.freeze({
  map: 'has the map',
  place: 'has the place',
  composes: 'composes',
  carries: 'carries',
  runs: 'runs the default',
  wears: 'wears',
  holds: 'holds',
  overrides: 'overrides the state of',
  drops: 'drops',
  'dead-state': 'turns into',
  offers: 'offers',
  provider: 'is provided by',
  objective: 'asks for',
  reward: 'gives',
  sells: 'sells',
  prices: 'prices in',
  crafts: 'crafts',
  consumes: 'consumes',
  'buys-back': 'buys back',
  burns: 'burns',
  lists: 'lists',
  triggers: 'triggers',
  summons: 'summons',
  shows: 'shows',
});

/**
 * The usage of an item, with what the report says about it.
 * @constant {Readonly<Object<string,string>>}
 * @memberof CyberiaSagaGameplayGraph
 */
export const ITEM_USAGE = Object.freeze({
  used: 'Valid candidate item',
  dependency: 'Valid shared dependency',
  unused: 'Unused Saga item — no valid gameplay usage path',
  invalid: 'Invalid usage relationship',
  outdated: 'Outdated reference — only a stored version the candidate replaces uses it',
  unresolved: 'Unresolved item reference — no definition names it',
});

/** The item role of each relationship type to an item; a type absent here asks no role of its item. */
const EDGE_ROLES = Object.freeze({
  carries: 'layer',
  wears: 'layer',
  'dead-state': 'layer',
  holds: 'inventory',
  drops: 'drop',
  reward: 'reward',
  sells: 'trade',
  crafts: 'trade',
  consumes: 'trade',
  'buys-back': 'trade',
  burns: 'trade',
  lists: 'trade',
  prices: 'price',
});

/** The manual skill logics: each one runs only from an item an entity wears. */
const MANUAL_LOGICS = new Set(
  SKILL_LOGIC_IDS.filter(({ activation }) => activation === SKILL_ACTIVATIONS.manual).map(({ id }) => id),
);

/** The item references of a quest: its objectives, a collect objective with its role, and its rewards. */
const questReferences = (quest) => [
  ...(quest.steps ?? []).flatMap(({ objectives = [] }) =>
    objectives.map(({ itemId, type }) => ({
      itemId,
      type: 'objective',
      ...(type === 'collect' && { role: 'collect' }),
    })),
  ),
  ...(quest.rewards ?? []).map(({ itemId }) => ({ itemId, type: 'reward' })),
];

/** The item references of an action: what it sells and at what price, crafts, consumes, buys back, burns and lists. */
const actionReferences = (action) => [
  ...(action.shopItems ?? []).flatMap(({ itemId, priceItemId }) => [
    { itemId, type: 'sells' },
    ...(priceItemId ? [{ itemId: priceItemId, type: 'prices' }] : []),
  ]),
  ...(action.craftRecipes ?? []).flatMap(({ outputItems = [], ingredients = [] }) => [
    ...outputItems.map(({ itemId }) => ({ itemId, type: 'crafts' })),
    ...ingredients.map(({ itemId }) => ({ itemId, type: 'consumes' })),
  ]),
  ...(action.buybackItems ?? []).map((itemId) => ({ itemId, type: 'buys-back' })),
  ...(action.burnItems ?? []).map((itemId) => ({ itemId, type: 'burns' })),
  ...(action.market?.selection === 'items' ? action.market.itemIds : []).map((itemId) => ({ itemId, type: 'lists' })),
];

/** The items the skills summon, placeholders excluded. */
const summonedOf = (skills) =>
  skills.map(({ summonedEntityItemId }) => summonedEntityItemId).filter((itemId) => isMaterialItemId(itemId));

/**
 * Every item the world of a candidate names before its skills: what the maps of the saga compose, what
 * each entity default of the saga and of the baseline lists, what the quests and actions name, and
 * every item the saga runs on. The world runs the skill of each one.
 * @param {Object} params
 * @param {Object} params.compiled - The compiled candidate: `saga` and `families`.
 * @param {Object} params.index - The context index of the candidate over the served content.
 * @param {Object} params.world - {@link coverageWorld}: the compiled quests and actions.
 * @param {Object[]} [params.baseline] - The entity-type defaults every world runs after its own.
 * @returns {string[]}
 * @memberof CyberiaSagaGameplayGraph
 */
export const namedItemIds = ({ compiled, index, world, baseline = [] }) => [
  ...new Set(
    [
      ...(compiled.saga.itemIds ?? []),
      ...[...(compiled.saga.mapCodes ?? []), ...(compiled.saga.placeCodes ?? [])].flatMap((mapCode) =>
        (index.definitions?.[`map.${mapCode}`]?.composition ?? []).flatMap(
          ({ entity }) => index.entities?.[entity]?.objectLayerItemIds ?? [],
        ),
      ),
      ...[...(compiled.families.entityTypeDefaults ?? []), ...baseline].flatMap((entityDefault) => [
        ...(entityDefault.liveItemIds ?? []),
        ...(entityDefault.deadItemIds ?? []),
        ...(entityDefault.dropItemIds ?? []),
        ...(entityDefault.inventoryItemsIds ?? []),
        ...(entityDefault.overrideItemsIdsState ?? []).map(({ itemId }) => itemId),
      ]),
      ...world.quests.flatMap(questReferences).map(({ itemId }) => itemId),
      ...world.actions.flatMap(actionReferences).map(({ itemId }) => itemId),
    ].filter(Boolean),
  ),
];

/**
 * Every item the gameplay graph of a candidate can name: each item its world names ({@link namedItemIds}),
 * and the trigger and the summons of each skill its world runs. A caller reads the item types of these
 * before it builds the graph.
 * @param {Object} params - {@link namedItemIds} params, and `skills`: the skills the world runs.
 * @returns {string[]}
 * @memberof CyberiaSagaGameplayGraph
 */
export const graphItemIds = ({ skills, ...named }) => [
  ...new Set([
    ...namedItemIds(named),
    ...skills.flatMap(({ triggerItemId, skills: entries = [] }) => [triggerItemId, ...summonedOf(entries)]),
  ]),
];

/**
 * The gameplay graph of a candidate, and what it says about each item and document of the saga. The
 * world of the saga runs the baseline defaults after its own, as the runtime does: the saga reaches
 * each baseline default, and a composed entity no default of the saga matches runs a baseline one.
 * @param {Object} params
 * @param {string} params.code - The saga code.
 * @param {Set<string>} params.definitions - The definition ids the candidate package defines: what the saga owns.
 * @param {Object} params.compiled - The compiled candidate: `saga` and `families`.
 * @param {Object} params.index - The context index of the candidate over the served content.
 * @param {Object} params.coverage - {@link sagaCoverage}: quest reachability and provider placement.
 * @param {Object} params.world - {@link coverageWorld}: the compiled quests and actions, and their stored versions.
 * @param {Object[]} params.skills - The skills the world runs: those of the candidate, and the stored skill of
 *   each other item its world names.
 * @param {(itemId:string) => string} [params.itemTypeOf] - The item type of an item, '' when unknown.
 * @param {Object[]} [params.baseline] - The entity-type defaults every world runs after its own.
 * @returns {{edges:Array<{from:string,to:string,type:string,role?:string,invalid?:string}>, reached:Set<string>,
 *   items:Array<{itemId:string,owned:boolean,reached:boolean,status:string,path:Object[],reason:string}>,
 *   documents:Array<{kind:string,id:string,reason:string,definition?:string}>,
 *   roles:Array<{from:string,itemId:string,itemType:string,type:string,role:string,label:string,problem:string,
 *   remedy:string}>}} `items`
 *   holds every item the saga defines or a candidate document names; `documents` holds each document of
 *   the saga the graph does not reach; `roles` holds each relationship whose item cannot play its role.
 * @memberof CyberiaSagaGameplayGraph
 */
export function gameplayGraph({
  code,
  definitions,
  compiled,
  index,
  coverage,
  world,
  skills,
  itemTypeOf = () => '',
  baseline = [],
}) {
  const root = `saga:${code}`;
  const edges = [];
  const roles = [];
  const edge = (from, to, type, invalid = '') => edges.push({ from, to, type, ...(invalid && { invalid }) });
  const roleError = (from, itemId, itemType, type, role, problem) =>
    roles.push({ from, itemId, itemType, type, role, problem, ...ITEM_ROLES[role] });
  /** A relationship to an item, invalid when the item cannot play the role the relationship gives it. */
  const itemEdge = (from, itemId, type, { role = EDGE_ROLES[type], entityType = '', source = '' } = {}) => {
    const itemType = itemTypeOf(itemId);
    const problem = source || (role ? itemRoleProblem(role, itemType, entityType, itemId) : '');
    if (problem) roleError(from, itemId, itemType, type, role, problem);
    edges.push({ from, to: `item:${itemId}`, type, ...(role && { role }), ...(problem && { invalid: problem }) });
  };
  const defaults = [...(compiled.families.entityTypeDefaults ?? []), ...baseline];
  const defaultNode = ({ entityType, liveItemIds = [] }) => `default:${entityType}:${liveItemIds.join('+')}`;
  for (const [type, mapCodes] of [
    ['map', compiled.saga.mapCodes ?? []],
    ['place', compiled.saga.placeCodes ?? []],
  ])
    for (const mapCode of mapCodes) {
      edge(root, `map:${mapCode}`, type);
      for (const { entity } of index.definitions?.[`map.${mapCode}`]?.composition ?? []) {
        const { entityType, objectLayerItemIds: items = [] } = index.entities?.[entity] ?? {};
        edge(`map:${mapCode}`, `entity:${entity}`, 'composes');
        for (const itemId of items) itemEdge(`entity:${entity}`, itemId, 'carries', { entityType });
        const build = resolveEntityDefaultBuild({ entityType, itemIds: items }, defaults);
        if (build) edge(`entity:${entity}`, defaultNode(build), 'runs');
      }
    }
  for (const entityDefault of baseline) edge(root, defaultNode(entityDefault), 'runs');
  for (const entityDefault of defaults) {
    const node = defaultNode(entityDefault);
    const { entityType } = entityDefault;
    for (const itemId of entityDefault.liveItemIds ?? []) itemEdge(node, itemId, 'wears', { entityType });
    const source = scattersDrops(entityType, entityDefault.behavior)
      ? ''
      : `an entity of type ${entityType}${entityDefault.behavior ? ` and behavior ${entityDefault.behavior}` : ''} never dies, so it never drops`;
    for (const itemId of entityDefault.dropItemIds ?? []) itemEdge(node, itemId, 'drops', { source });
    for (const itemId of entityDefault.deadItemIds ?? []) itemEdge(node, itemId, 'dead-state', { entityType });
    for (const itemId of entityDefault.inventoryItemsIds ?? []) itemEdge(node, itemId, 'holds');
    const carried = new Set([
      ...(entityDefault.liveItemIds ?? []),
      ...(entityDefault.deadItemIds ?? []),
      ...(entityDefault.dropItemIds ?? []),
      ...(entityDefault.inventoryItemsIds ?? []),
    ]);
    for (const { itemId } of entityDefault.overrideItemsIdsState ?? [])
      if (itemId && !carried.has(itemId))
        roles.push({
          from: node,
          itemId,
          itemType: itemTypeOf(itemId),
          type: 'overrides',
          role: 'override',
          label: 'override',
          problem: 'an override changes only an item the live, dead, drop or carried lists name, and none names it',
          remedy: 'Name the item in a list of the default, or remove the override.',
        });
  }

  const unreachable = new Set(coverage.quests.unreachable);
  const composed = new Map(
    coverage.providers.map(({ kind, code: link, composed: placed }) => [`${kind}:${link}`, placed]),
  );
  const skins = new Map(
    [...(compiled.saga.questCodes ?? []), ...(compiled.saga.actionCodes ?? [])].map(
      ({ questCode, actionCode, providerSkinItemId }) => [
        questCode ? `quest:${questCode}` : `action:${actionCode}`,
        providerSkinItemId,
      ],
    ),
  );
  const offer = (node, problem, references, dialogues = []) => {
    const skin = skins.get(node);
    edge(
      root,
      node,
      'offers',
      !skin ? 'no provider link names it' : composed.get(node) ? problem : 'no map places its provider',
    );
    if (skin) edge(node, `item:${skin}`, 'provider');
    for (const { itemId, type, role } of references) itemEdge(node, itemId, type, role ? { role } : {});
    for (const dialogueCode of dialogues) edge(node, `dialogue:${dialogueCode}`, 'shows');
  };
  for (const quest of world.quests)
    offer(
      `quest:${quest.code}`,
      unreachable.has(quest.code) ? 'no chain of prerequisites reaches it' : '',
      questReferences(quest),
    );
  for (const action of world.actions) {
    const skin = skins.get(`action:${action.code}`);
    offer(`action:${action.code}`, '', actionReferences(action), [
      action.dialogCode || `${ITEM_DIALOGUE_PREFIX}${skin}`,
      ...(action.questDialogueCodes ?? []).map(({ dialogCode }) => dialogCode),
    ]);
  }
  const dialogueCodes = [...new Set((compiled.families.dialogues ?? []).map(({ code: dialogueCode }) => dialogueCode))];
  for (const dialogueCode of dialogueCodes.filter((entry) => entry.startsWith(ITEM_DIALOGUE_PREFIX)))
    edge(`item:${dialogueCode.slice(ITEM_DIALOGUE_PREFIX.length)}`, `dialogue:${dialogueCode}`, 'shows');
  for (const { triggerItemId, skills: entries = [] } of skills) {
    const manual = entries.some(({ logicEventId }) => MANUAL_LOGICS.has(logicEventId));
    const itemType = itemTypeOf(triggerItemId);
    const problem = manual ? itemRoleProblem('trigger', itemType, '', triggerItemId) : '';
    if (problem) roleError(`skill:${triggerItemId}`, triggerItemId, itemType, 'triggers', 'trigger', problem);
    edge(`item:${triggerItemId}`, `skill:${triggerItemId}`, 'triggers', problem);
    for (const summoned of summonedOf(entries)) edge(`skill:${triggerItemId}`, `item:${summoned}`, 'summons');
  }

  const parent = new Map([[root, null]]);
  const outgoing = Map.groupBy(
    edges.filter(({ invalid }) => !invalid),
    ({ from }) => from,
  );
  for (const queue = [root]; queue.length > 0;)
    for (const next of outgoing.get(queue.shift()) ?? [])
      if (!parent.has(next.to)) {
        parent.set(next.to, next);
        queue.push(next.to);
      }
  const pathOf = (node) => {
    const path = [];
    for (let step = parent.get(node); step; step = parent.get(step.from)) path.unshift(step);
    return path;
  };
  const incoming = Map.groupBy(edges, ({ to }) => to);
  /** Why each source of a node gives it no valid path: its own invalid role, else what holds the source back. */
  const blockedBy = (node) =>
    (incoming.get(node) ?? []).map(({ from, type, invalid }) => {
      const why = invalid ?? (incoming.get(from) ?? []).find((held) => held.invalid)?.invalid;
      return `${nodeText(from)} ${EDGE_TYPES[type]} it, but ${why ?? `no valid path reaches ${nodeText(from)}`}`;
    });

  const labels = index.labels ?? {};
  const ownedItem = (itemId) => definitions.has(labels[itemId]);
  const stored = new Set(
    [...world.stored.quests.flatMap(questReferences), ...world.stored.actions.flatMap(actionReferences)].map(
      ({ itemId }) => itemId,
    ),
  );
  const referenced = edges.filter(({ to }) => to.startsWith('item:')).map(({ to }) => to.slice('item:'.length));
  const items = [...new Set([...Object.keys(labels).filter(ownedItem), ...referenced])]
    .sort()
    .map((itemId) => {
      const node = `item:${itemId}`;
      const owned = ownedItem(itemId);
      const reached = parent.has(node);
      const usage = (status, reason = '') => ({ itemId, owned, reached, status, path: pathOf(node), reason });
      if (!labels[itemId]) return usage('unresolved', blockedBy(node)[0] ?? '');
      if (reached) return usage(owned ? 'used' : 'dependency');
      const blocked = blockedBy(node);
      if (blocked.length > 0) return usage('invalid', blocked[0]);
      if (stored.has(itemId)) return usage('outdated');
      return owned ? usage('unused') : null;
    })
    .filter(Boolean);

  const unreached = (node) => !parent.has(node);
  /** The definition of the saga a dialogue speaks for: the item whose flavor it is, or the quest whose talk it is. */
  const dialogueSource = (dialogueCode) =>
    [
      labels[dialogueCode.startsWith(ITEM_DIALOGUE_PREFIX) ? dialogueCode.slice(ITEM_DIALOGUE_PREFIX.length) : ''],
      ...world.quests
        .filter(({ code: quest }) => questTalkDialogueCode(quest) === dialogueCode)
        .map(({ code: quest }) => `quest.${quest}`),
    ].find((id) => definitions.has(id));
  const documents = [
    ...Object.keys(index.entities ?? {})
      .filter((id) => definitions.has(id) && unreached(`entity:${id}`))
      .map((id) => ({ kind: 'entity', id, reason: 'no map of the saga composes it' })),
    ...dialogueCodes
      .filter((dialogueCode) => unreached(`dialogue:${dialogueCode}`))
      .map((id) => ({
        kind: 'dialogue',
        id,
        reason: 'no action or item of the saga a player reaches shows it',
        definition: dialogueSource(id) ?? '',
      })),
    ...(compiled.families.skills ?? [])
      .filter(({ triggerItemId }) => ownedItem(triggerItemId) && unreached(`skill:${triggerItemId}`))
      .map(({ triggerItemId: id }) => ({
        kind: 'skill',
        id,
        reason:
          roles.find(({ type, itemId }) => type === 'triggers' && itemId === id)?.problem ??
          `its trigger item ${id} has no gameplay use`,
      })),
  ];
  return { edges, reached: new Set(parent.keys()), items, documents, roles };
}

/**
 * The words of a node: an item or an entity by its id, any other document by its kind and code.
 * @param {string} node
 * @returns {string}
 * @memberof CyberiaSagaGameplayGraph
 */
export const nodeText = (node) => {
  const [kind, ...rest] = node.split(':');
  const id = rest.join(':');
  return kind === 'item' || kind === 'entity'
    ? id
    : kind === 'default'
      ? `the ${rest[0]} default of ${rest.slice(1).join(':')}`
      : kind === 'skill'
        ? `the skill of ${id}`
        : `${kind} ${id}`;
};

/**
 * The words of a usage path below the saga: `map x composes y, which carries z`.
 * @param {Array<{from:string,to:string,type:string}>} path
 * @returns {string}
 * @memberof CyberiaSagaGameplayGraph
 */
export function pathText(path) {
  const steps = path.filter(({ from }) => !from.startsWith('saga:'));
  if (steps.length === 0) return '';
  return `${nodeText(steps[0].from)} ${steps.map(({ to, type }) => `${EDGE_TYPES[type]} ${nodeText(to)}`).join(', which ')}`;
}
