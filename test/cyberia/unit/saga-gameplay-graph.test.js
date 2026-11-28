import { describe, expect, it } from 'vitest';
import { composedEntitySignatures, sagaCoverage } from '../../../src/projects/cyberia/saga/saga-coverage.js';
import { gameplayGraph, graphItemIds, pathText } from '../../../src/projects/cyberia/saga/saga-gameplay-graph.js';

const SAGA = 'frontier';
const entity = (id, entityType, items) => [id, { entityType, objectLayerItemIds: items }];
/** A content index of the saga over the foundation: what each item label and entity names. */
const INDEX = {
  definitions: {
    'map.outpost': {
      composition: [
        { entity: 'character.merchant', count: 1 },
        { entity: 'character.raider', count: 2 },
        { entity: 'tree.rustbark', count: 1 },
      ],
    },
  },
  entities: Object.fromEntries([
    entity('character.merchant', 'bot', ['merchant', 'lantern']),
    entity('character.raider', 'bot', ['raider']),
    entity('tree.rustbark', 'resource', ['rustbark']),
    entity('character.hermit', 'bot', ['hermit']),
  ]),
  labels: {
    merchant: 'skin.merchant',
    lantern: 'static.lantern',
    raider: 'skin.raider',
    rustbark: 'tree.rustbark',
    log: 'resource.log',
    coin: 'currency.coin',
    plating: 'armor.plating',
    sap: 'resource.sap',
    rifle: 'weapon.rifle',
    spark: 'projectile.spark',
    relic: 'resource.relic',
    charm: 'resource.charm',
    banner: 'static.banner',
    hermit: 'skin.hermit',
  },
  sources: {
    'skin.merchant': SAGA,
    'static.lantern': SAGA,
    'skin.raider': 'foundation',
    'tree.rustbark': 'foundation',
    'resource.log': 'foundation',
    'currency.coin': 'foundation',
    'armor.plating': SAGA,
    'resource.sap': SAGA,
    'weapon.rifle': SAGA,
    'projectile.spark': SAGA,
    'resource.relic': SAGA,
    'resource.charm': SAGA,
    'static.banner': SAGA,
    'skin.hermit': SAGA,
    'character.merchant': SAGA,
    'character.hermit': SAGA,
  },
};
const quest = (code, extra) => ({ code, steps: [], rewards: [], ...extra });
const COMPILED = {
  saga: {
    code: SAGA,
    mapCodes: ['outpost'],
    placeCodes: [],
    questCodes: [
      { questCode: 'first', providerSkinItemId: 'merchant' },
      { questCode: 'locked', providerSkinItemId: 'merchant' },
    ],
    actionCodes: [{ actionCode: 'stall', providerSkinItemId: 'merchant' }],
  },
  families: {
    quests: [
      quest('first', {
        steps: [{ objectives: [{ type: 'collect', itemId: 'sap', quantity: 2 }] }],
        rewards: [{ itemId: 'rifle', quantity: 1 }],
      }),
      quest('locked', { prerequisiteCodes: ['locked'], rewards: [{ itemId: 'relic', quantity: 1 }] }),
    ],
    actions: [
      {
        code: 'stall',
        shopItems: [{ itemId: 'gel', priceItemId: 'coin', priceQty: 1 }],
        craftRecipes: [{ outputItems: [{ itemId: 'plating', qty: 1 }], ingredients: [{ itemId: 'log', qty: 2 }] }],
        market: { selection: 'items', itemIds: ['charm'] },
        questDialogueCodes: [{ questCode: 'first', dialogCode: 'quest-talk-first' }],
      },
    ],
    entityTypeDefaults: [{ entityType: 'resource', liveItemIds: ['rustbark'], dropItemIds: ['log'], deadItemIds: [] }],
    skills: [
      { triggerItemId: 'rifle', skills: [{ summonedEntityItemId: 'spark' }] },
      { triggerItemId: 'spark', skills: [{ summonedEntityItemId: 'rifle' }] },
      { triggerItemId: 'banner', skills: [] },
    ],
    dialogues: [
      { code: 'default-merchant' },
      { code: 'quest-talk-first' },
      { code: 'default-banner' },
      { code: 'lost-lines' },
    ],
  },
};
const worldOf = (compiled, stored = { quests: [], actions: [] }) => ({
  quests: compiled.families.quests,
  actions: compiled.families.actions,
  stored,
  bots: [],
  placedBots: new Set(),
  sources: new Set(),
});
const graphOf = ({
  compiled = COMPILED,
  index = INDEX,
  stored,
  itemTypeOf,
  baseline,
  skills = compiled.families.skills,
} = {}) => {
  const world = worldOf(compiled, stored);
  const entities = composedEntitySignatures(compiled, index);
  const coverage = sagaCoverage({ compiled, context: index, world, entities, itemTypeOf });
  const definitions = new Set(Object.keys(index.sources).filter((id) => index.sources[id] === SAGA));
  return gameplayGraph({ code: SAGA, definitions, compiled, index, coverage, world, skills, itemTypeOf, baseline });
};
const usageOf = (graph, itemId) => graph.items.find((item) => item.itemId === itemId);

describe('the gameplay graph of a saga candidate', () => {
  const graph = graphOf();

  it('reaches an item through a loadout, a quest objective and reward, a recipe, a shop and a market listing', () => {
    const paths = Object.fromEntries(graph.items.map(({ itemId, path }) => [itemId, pathText(path)]));
    expect(paths).toMatchObject({
      lantern: 'map outpost composes character.merchant, which carries lantern',
      sap: 'quest first asks for sap',
      rifle: 'quest first gives rifle',
      plating: 'action stall crafts plating',
      charm: 'action stall lists charm',
      gel: 'action stall sells gel',
      coin: 'action stall prices in coin',
      log: 'action stall consumes log',
    });
    for (const itemId of ['lantern', 'sap', 'rifle', 'plating', 'charm', 'merchant'])
      expect(usageOf(graph, itemId), itemId).toMatchObject({ owned: true, status: 'used' });
  });

  it('accepts a shared item a valid path reaches as a dependency, and never as a saga item', () => {
    expect(usageOf(graph, 'raider')).toMatchObject({ owned: false, status: 'dependency' });
    expect(usageOf(graph, 'log')).toMatchObject({ owned: false, status: 'dependency' });
    expect(pathText(usageOf(graph, 'rustbark').path)).toBe(
      'map outpost composes tree.rustbark, which carries rustbark',
    );
  });

  it('runs the one entity default the runtime picks for a composed entity, and reaches its dead state and drops', () => {
    const foundation = (id) => ({ [id]: 'foundation' });
    const picked = graphOf({
      compiled: {
        ...COMPILED,
        families: {
          ...COMPILED.families,
          entityTypeDefaults: [
            { entityType: 'resource', liveItemIds: [], dropItemIds: ['ember'] },
            { entityType: 'resource', liveItemIds: ['rustbark'], dropItemIds: ['log'], deadItemIds: ['stump'] },
            { entityType: 'resource', liveItemIds: ['rustbark', 'sap'], dropItemIds: ['husk'] },
          ],
        },
      },
      index: {
        ...INDEX,
        labels: { ...INDEX.labels, stump: 'tree.stump', ember: 'resource.ember', husk: 'resource.husk' },
        sources: {
          ...INDEX.sources,
          ...foundation('tree.stump'),
          ...foundation('resource.ember'),
          ...foundation('resource.husk'),
        },
      },
    });
    expect(pathText(usageOf(picked, 'stump').path)).toBe(
      'map outpost composes tree.rustbark, which runs the default the resource default of rustbark, which turns into stump',
    );
    expect(usageOf(picked, 'log')).toMatchObject({ status: 'dependency', reached: true });
    expect(usageOf(picked, 'ember').reached).toBe(false);
    expect(usageOf(picked, 'husk').reached).toBe(false);
  });

  it('follows a skill cycle from a reached trigger, and rejects no cycle the domain allows', () => {
    expect(usageOf(graph, 'spark')).toMatchObject({ status: 'used' });
    expect(pathText(usageOf(graph, 'spark').path)).toBe(
      'quest first gives rifle, which triggers the skill of rifle, which summons spark',
    );
  });

  it('keeps an item only an unreachable quest names out of gameplay, with why', () => {
    expect(usageOf(graph, 'relic')).toMatchObject({
      owned: true,
      status: 'invalid',
      reason: 'quest locked gives it, but no chain of prerequisites reaches it',
    });
  });

  it('finds an unused saga item, an outdated reference and an unresolved one', () => {
    expect(usageOf(graph, 'banner')).toMatchObject({ owned: true, status: 'unused', path: [] });
    const outdated = graphOf({
      stored: { quests: [quest('first', { rewards: [{ itemId: 'banner', quantity: 1 }] })], actions: [] },
    });
    expect(usageOf(outdated, 'banner')).toMatchObject({ status: 'outdated' });
    const unresolved = graphOf({
      compiled: {
        ...COMPILED,
        families: {
          ...COMPILED.families,
          quests: [quest('first', { rewards: [{ itemId: 'ghost', quantity: 1 }] })],
        },
      },
    });
    expect(usageOf(unresolved, 'ghost')).toMatchObject({ owned: false, status: 'unresolved' });
  });

  it('names each document of the saga no valid path reaches with the definition it comes from, and never a root or a reached one', () => {
    expect(graph.documents).toEqual([
      { kind: 'entity', id: 'character.hermit', reason: 'no map of the saga composes it' },
      {
        kind: 'dialogue',
        id: 'default-banner',
        reason: 'no action or item of the saga a player reaches shows it',
        definition: 'static.banner',
      },
      {
        kind: 'dialogue',
        id: 'lost-lines',
        reason: 'no action or item of the saga a player reaches shows it',
        definition: '',
      },
      { kind: 'skill', id: 'banner', reason: 'its trigger item banner has no gameplay use' },
    ]);
    expect(graph.reached.has('map:outpost')).toBe(true);
    expect(graph.reached.has('dialogue:quest-talk-first')).toBe(true);
  });

  it('stops counting an action whose provider no map places', () => {
    const unplaced = graphOf({
      compiled: {
        ...COMPILED,
        saga: { ...COMPILED.saga, actionCodes: [{ actionCode: 'stall', providerSkinItemId: 'hermit' }] },
      },
    });
    expect(usageOf(unplaced, 'plating')).toMatchObject({
      status: 'invalid',
      reason: 'action stall crafts it, but no map places its provider',
    });
    expect(usageOf(unplaced, 'charm')).toMatchObject({ status: 'invalid' });
  });
});

describe('the item roles of the gameplay graph', () => {
  const TYPES = {
    merchant: 'skin',
    lantern: 'static',
    raider: 'skin',
    rustbark: 'resource',
    log: 'resource',
    coin: 'coin',
    plating: 'breastplate',
    sap: 'resource',
    rifle: 'weapon',
    spark: 'skill',
    relic: 'resource',
    charm: 'resource',
    banner: 'static',
    knot: 'obstacle',
    core: 'resource',
    gel: 'consumable',
    'trading-card': 'coin',
    stump: 'resource',
  };
  const typed = (families) =>
    graphOf({
      compiled: { ...COMPILED, families: { ...COMPILED.families, ...families } },
      index: {
        ...INDEX,
        definitions: {
          'map.outpost': {
            composition: [...INDEX.definitions['map.outpost'].composition, { entity: 'vegetation.knot', count: 2 }],
          },
        },
        entities: { ...INDEX.entities, 'vegetation.knot': { entityType: 'obstacle', objectLayerItemIds: ['knot'] } },
        labels: { ...INDEX.labels, knot: 'vegetation.knot', core: 'resource.core', stump: 'tree.stump' },
        sources: { ...INDEX.sources, 'vegetation.knot': SAGA, 'resource.core': SAGA, 'tree.stump': 'foundation' },
      },
      itemTypeOf: (itemId) => TYPES[itemId] ?? '',
    });
  const rolesOf = (graph) =>
    graph.roles.map(({ from, type, itemId, problem }) => `${from} ${type} ${itemId}: ${problem}`);

  it('refuses world content as a drop or a collect target, even where a map places it', () => {
    const graph = typed({
      quests: [quest('first', { steps: [{ objectives: [{ type: 'collect', itemId: 'knot', quantity: 1 }] }] })],
      entityTypeDefaults: [
        { entityType: 'bot', liveItemIds: ['merchant', 'lantern'], behavior: 'provider' },
        {
          entityType: 'bot',
          liveItemIds: ['raider'],
          behavior: 'hostile',
          dropItemIds: ['knot', 'core'],
          deadItemIds: ['stump'],
        },
        { entityType: 'resource', liveItemIds: ['rustbark'], dropItemIds: ['log'], deadItemIds: ['stump'] },
      ],
    });
    expect(rolesOf(graph)).toEqual(
      expect.arrayContaining([
        'default:bot:raider drops knot: a drop is a skin, breastplate, weapon, resource, consumable, coin, not an obstacle',
        'quest:first objective knot: a collect objective is a skin, breastplate, weapon, resource, consumable, not an obstacle',
        'entity:character.merchant carries lantern: bot layers are skin, weapon, not a static',
        'default:bot:raider dead-state stump: bot layers are skin, weapon, not a resource',
      ]),
    );
    expect(rolesOf(graph).some((line) => line.includes(' core:'))).toBe(false);
    expect(usageOf(graph, 'knot')).toMatchObject({ status: 'used', reached: true });
    expect(graph.roles.find(({ itemId, type }) => itemId === 'knot' && type === 'drops')).toMatchObject({
      label: 'drop',
      remedy: 'Drop an item a player holds or the coin; define what a node yields as its own item.',
    });
  });

  it('prices a shop line in the coin or, as a barter, in an item stack, and refuses a coin that is not the wallet item', () => {
    const [stall] = COMPILED.families.actions;
    const graph = typed({
      actions: [
        {
          ...stall,
          shopItems: [
            { itemId: 'gel', priceItemId: 'sap', priceQty: 3 },
            { itemId: 'core', priceItemId: 'trading-card', priceQty: 1 },
          ],
        },
      ],
    });
    expect(rolesOf(graph).filter((line) => line.startsWith('action:stall'))).toEqual([
      'action:stall prices trading-card: only the wallet item coin is a coin: give trading-card an ordinary type, such as resource, and trade it as an item',
    ]);
  });

  it('refuses a drop of an entity that never dies, and an override no list of its default names', () => {
    const graph = typed({
      entityTypeDefaults: [
        {
          entityType: 'bot',
          liveItemIds: ['merchant', 'lantern'],
          behavior: 'provider',
          dropItemIds: ['core'],
          overrideItemsIdsState: [{ itemId: 'relic', quantity: 2 }],
        },
      ],
    });
    expect(rolesOf(graph)).toEqual(
      expect.arrayContaining([
        'default:bot:merchant+lantern drops core: an entity of type bot and behavior provider never dies, so it never drops',
        'default:bot:merchant+lantern overrides relic: an override changes only an item the live, dead, drop or carried lists name, and none names it',
      ]),
    );
  });

  it('runs a manual skill only from an item an entity wears', () => {
    const graph = typed({
      skills: [{ triggerItemId: 'relic', skills: [{ logicEventId: 'projectile', summonedEntityItemId: 'spark' }] }],
    });
    expect(rolesOf(graph)).toContain(
      'skill:relic triggers relic: a manual skill trigger is a skin, breastplate, weapon, not a resource',
    );
  });
});

describe('the world of a saga', () => {
  const BASELINE = [
    {
      entityType: 'player',
      liveItemIds: ['survivor', 'pistol'],
      deadItemIds: [],
      dropItemIds: [],
      inventoryItemsIds: ['coin'],
    },
  ];
  const compiled = {
    ...COMPILED,
    families: {
      ...COMPILED.families,
      skills: [
        ...COMPILED.families.skills,
        { triggerItemId: 'pistol', skills: [{ summonedEntityItemId: 'round' }] },
        { triggerItemId: 'flare', skills: [{ summonedEntityItemId: 'round' }] },
      ],
    },
  };
  const index = {
    ...INDEX,
    labels: {
      ...INDEX.labels,
      survivor: 'skin.survivor',
      pistol: 'weapon.pistol',
      round: 'projectile.round',
      flare: 'weapon.flare',
    },
    sources: {
      ...INDEX.sources,
      'skin.survivor': 'foundation',
      'weapon.pistol': 'foundation',
      'projectile.round': 'foundation',
      'weapon.flare': 'foundation',
    },
  };

  it('runs the baseline defaults after its own: the saga reaches what a player wears and what its weapon summons', () => {
    const graph = graphOf({ compiled, index, baseline: BASELINE });
    expect(usageOf(graph, 'survivor')).toMatchObject({ status: 'dependency', owned: false });
    expect(pathText(usageOf(graph, 'round').path)).toBe(
      'the player default of survivor+pistol wears pistol, which triggers the skill of pistol, which summons round',
    );
    expect(graph.documents.filter(({ kind }) => kind === 'skill').map(({ id }) => id)).toEqual(['banner']);
  });

  it('reaches what the stored skill of a weapon the world names summons, and never a placeholder', () => {
    const stored = {
      triggerItemId: 'pistol',
      skills: [{ summonedEntityItemId: 'round' }, { summonedEntityItemId: '$active_skin' }],
    };
    expect(graphOf({ index, baseline: BASELINE }).reached.has('item:round')).toBe(false);
    const graph = graphOf({ index, baseline: BASELINE, skills: [...COMPILED.families.skills, stored] });
    expect(usageOf(graph, 'round')).toMatchObject({ status: 'dependency', reached: true });
    expect(pathText(usageOf(graph, 'round').path)).toBe(
      'the player default of survivor+pistol wears pistol, which triggers the skill of pistol, which summons round',
    );
    expect(usageOf(graph, '$active_skin')).toBeUndefined();
    const itemIds = graphItemIds({
      compiled: COMPILED,
      index,
      world: worldOf(COMPILED),
      baseline: BASELINE,
      skills: [stored],
    });
    expect(itemIds).toEqual(expect.arrayContaining(['pistol', 'round']));
    expect(itemIds).not.toContain('$active_skin');
  });

  it('reaches no baseline item when the world runs no baseline', () => {
    const graph = graphOf({ compiled, index });
    expect(graph.reached.has('item:survivor')).toBe(false);
  });
});
