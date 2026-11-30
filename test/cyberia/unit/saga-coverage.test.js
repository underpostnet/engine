import { describe, expect, it } from 'vitest';
import {
  ACTION_CAPABILITY_IDS,
  QUEST_STEPS_TYPES,
  actionCapabilities,
} from '../../../src/client/components/cyberia/SharedDefaultsCyberia.js';
import {
  composedEntitySignatures,
  coverageWorld,
  needsCompletion,
  sagaCoverage,
} from '../../../src/projects/cyberia/saga/saga-coverage.js';

// The gameplay coverage of a saga over its compiled documents and what the host stores: the vocabulary
// is the runtime contract, craft and storage among the capabilities the runtime runs.
const quest = (code, objectives, { prerequisiteCodes = [], rewards = [] } = {}) => ({
  code,
  prerequisiteCodes,
  unlocksQuestCodes: [],
  steps: [{ id: 'step', objectives }],
  rewards,
});
const objective = (type, itemId, quantity = 1) => ({ type, itemId, quantity });
const action = (code, payload = {}) => ({
  code,
  dialogCode: `default-${code}`,
  questDialogueCodes: [],
  shopItems: [],
  craftRecipes: [],
  storageSlots: 0,
  buybackItems: [],
  burnItems: [],
  market: { marketCode: '' },
  ...payload,
});
const recipe = (output, ingredients) => ({
  outputItems: [{ itemId: output, qty: 1 }],
  ingredients: ingredients.map((itemId) => ({ itemId, qty: 1 })),
});
const coverageOf = ({
  quests = [],
  actions = [],
  defaults = [],
  links = {},
  world = {},
  labels = {},
  composed = ['merchant'],
  markets,
}) =>
  sagaCoverage({
    markets,
    compiled: {
      saga: {
        questCodes: quests.map(({ code }) => ({ questCode: code, providerSkinItemId: 'merchant' })),
        actionCodes: actions.map(({ code }) => ({ actionCode: code, providerSkinItemId: 'merchant' })),
        ...links,
      },
      families: { entityTypeDefaults: defaults },
    },
    context: { labels },
    world: { quests, actions, bots: [], placedBots: new Set(), sources: new Set(), ...world },
    entities: composed.map(bot),
  });
/** A composed bot that wears one item. */
const bot = (itemId) => ({ entityType: 'bot', objectLayerItemIds: [itemId] });
const hostile = (skin) => ({ entityType: 'bot', liveItemIds: [skin], dropItemIds: [], behavior: 'hostile' });

describe('the gameplay coverage of a saga', () => {
  it('names every objective type and capability of the runtime contract, craft and storage among them', () => {
    expect(QUEST_STEPS_TYPES).toEqual(['collect', 'talk', 'kill']);
    expect(ACTION_CAPABILITY_IDS).toEqual([
      'shop',
      'craft',
      'storage',
      'market',
      'buyback',
      'burn',
      'talk',
      'quest-talk',
    ]);
    expect(
      actionCapabilities(action('vault', { storageSlots: 12, craftRecipes: [recipe('bolt', ['scrap'])] }), 1),
    ).toEqual(['craft', 'storage', 'talk', 'quest-talk']);
  });

  it('finds an empty gameplay graph and asks a completion for every objective type and payload capability', () => {
    const coverage = coverageOf({});
    expect(coverage.objectives).toMatchObject({ covered: [], missing: QUEST_STEPS_TYPES });
    expect(coverage.capabilities.missing).toEqual(ACTION_CAPABILITY_IDS);
    expect(coverage.requirements).toEqual({
      objectives: ['collect', 'talk', 'kill'],
      capabilities: ['shop', 'craft', 'storage', 'market', 'buyback', 'burn'],
      obtain: [],
    });
    expect(needsCompletion(coverage)).toBe(true);
  });

  it('covers a saga whose quests use each objective and whose actions offer each capability', () => {
    const coverage = coverageOf({
      quests: [
        quest('hunt', [objective('kill', 'raider')]),
        quest('gather', [objective('collect', 'bolt')], { prerequisiteCodes: ['hunt'] }),
        quest('report', [objective('talk', 'merchant')], { prerequisiteCodes: ['gather'] }),
      ],
      actions: [
        action('stall', {
          shopItems: [{ itemId: 'scrap', priceItemId: 'coin', priceQty: 2 }],
          craftRecipes: [recipe('bolt', ['scrap'])],
          storageSlots: 8,
          market: { marketCode: 'bazaar' },
          buybackItems: ['scrap'],
          burnItems: ['scrap'],
          questDialogueCodes: [{ questCode: 'report', dialogCode: 'quest-talk-report' }],
        }),
      ],
      defaults: [hostile('raider')],
      world: { placedBots: new Set(['raider']) },
    });
    expect(coverage.objectives.missing).toEqual([]);
    expect(coverage.capabilities).toMatchObject({ covered: ACTION_CAPABILITY_IDS, missing: [] });
    expect(coverage.objectives.entries.every(({ problem }) => problem === '')).toBe(true);
    expect(coverage.objectives.entries.find(({ type }) => type === 'talk').actionCode).toBe('stall');
    expect(coverage.quests).toEqual({ total: 3, roots: ['hunt'], unreachable: [] });
    expect(needsCompletion(coverage)).toBe(false);
  });

  it('classifies how the saga uses each capability with its reason, and never counts a shop as a market', () => {
    const talks = [{ questCode: 'report', dialogCode: 'quest-talk-report' }];
    const scene = (markets) =>
      coverageOf({
        quests: [quest('report', [objective('talk', 'merchant')])],
        actions: [
          action('stall', {
            shopItems: [{ itemId: 'scrap', priceItemId: 'coin', priceQty: 2 }],
            market: { marketCode: 'ghost-exchange' },
            questDialogueCodes: talks,
          }),
          action('cellar', { storageSlots: 4 }),
        ],
        links: {
          actionCodes: [
            { actionCode: 'stall', providerSkinItemId: 'merchant' },
            { actionCode: 'cellar', providerSkinItemId: 'hermit' },
          ],
        },
        markets,
      });
    const uses = (coverage) => Object.fromEntries(coverage.capabilities.uses.map(({ id, status }) => [id, status]));
    const coverage = scene();
    expect(uses(coverage)).toEqual({
      shop: 'implemented',
      craft: 'recommended',
      storage: 'invalid',
      market: 'invalid',
      buyback: 'recommended',
      burn: 'recommended',
      talk: 'implemented',
      'quest-talk': 'implemented',
    });
    const reason = (id) => coverage.capabilities.uses.find((use) => use.id === id).reason;
    expect(reason('market')).toBe('No market profile ghost-exchange is stored, drafted or in the foundation');
    expect(reason('storage')).toBe('No map of the saga composes the provider of cellar');
    expect(reason('craft')).toBe('Recipes turn what players gather into items');
    expect(coverage.requirements.capabilities).toEqual(['craft', 'buyback', 'burn']);
    expect(uses(scene(new Set(['ghost-exchange']))).market).toBe('implemented');

    const talkOnly = coverageOf({ actions: [action('greeter')] });
    expect(uses(talkOnly)).toMatchObject({ shop: 'required', talk: 'implemented', 'quest-talk': 'not-applicable' });
    expect(talkOnly.capabilities.uses.find(({ id }) => id === 'shop').reason).toBe(
      'Every provider only talks: a shop gives players the items the saga names',
    );
    expect(uses(coverageOf({ quests: [quest('report', [objective('talk', 'merchant')])] }))).toMatchObject({
      talk: 'required',
      'quest-talk': 'required',
    });
  });

  it('asks a source for a collect target nothing gives, by its definition id', () => {
    const coverage = coverageOf({
      quests: [quest('gather', [objective('collect', 'sap')])],
      labels: { sap: 'resource.sap' },
    });
    expect(coverage.objectives.entries[0].problem).toBe('no-source');
    expect(coverage.items.unobtainable).toEqual(['sap']);
    expect(coverage.requirements.obtain).toEqual(['resource.sap']);
  });

  it('takes a drop of a placed entity, a reward of a reachable quest or stored content as a source', () => {
    const coverage = coverageOf({
      quests: [
        quest('gather', [objective('collect', 'sap'), objective('collect', 'ore'), objective('collect', 'gem')], {
          rewards: [{ itemId: 'gem', quantity: 1 }],
        }),
      ],
      defaults: [{ ...hostile('raider'), dropItemIds: ['sap'] }],
      world: { sources: new Set(['ore']) },
      composed: ['merchant', 'raider'],
    });
    expect(coverage.items.unobtainable).toEqual([]);
  });

  it('follows each source to its root: a drop of an entity no map places, or a shop or recipe of a terminal no map places, gives nothing', () => {
    const coverage = coverageOf({
      quests: [quest('gather', [objective('collect', 'knot'), objective('collect', 'vial')])],
      actions: [
        action('grove', {
          shopItems: [{ itemId: 'vial', priceItemId: 'coin', priceQty: 1 }],
          craftRecipes: [recipe('salve', ['knot'])],
        }),
      ],
      defaults: [
        { entityType: 'bot', liveItemIds: ['merchant'], behavior: 'provider' },
        { ...hostile('growth'), dropItemIds: ['knot'] },
      ],
      links: { actionCodes: [{ actionCode: 'grove', providerSkinItemId: 'warden' }] },
      labels: { knot: 'vegetation.violet-growth-knot', vial: 'resource.sap-vial' },
    });
    expect(coverage.objectives.entries.map(({ itemId, problem }) => [itemId, problem])).toEqual([
      ['knot', 'unplaced-source'],
      ['vial', 'unplaced-source'],
    ]);
    expect(coverage.items.takes).toEqual([
      { actionCode: 'grove', use: 'ingredient', index: 0, itemId: 'knot', problem: 'unplaced-source' },
    ]);
    expect(coverage.requirements.obtain).toEqual(['vegetation.violet-growth-knot', 'resource.sap-vial']);
  });

  it('takes a drop only from the default the runtime picks for a composed entity that can die', () => {
    const coverage = coverageOf({
      quests: [
        quest('gather', [objective('collect', 'husk'), objective('collect', 'scrip'), objective('collect', 'sap')]),
      ],
      defaults: [
        { ...hostile('raider'), dropItemIds: ['sap'] },
        { ...hostile('raider'), liveItemIds: ['raider', 'rifle'], dropItemIds: ['husk'] },
        { entityType: 'bot', liveItemIds: ['merchant'], behavior: 'provider', dropItemIds: ['scrip'] },
      ],
      composed: ['merchant', 'raider'],
    });
    expect(coverage.objectives.entries.map(({ itemId, problem }) => [itemId, problem])).toEqual([
      ['husk', 'unplaced-source'],
      ['scrip', 'unplaced-source'],
      ['sap', ''],
    ]);
  });

  it('asks a player to collect only an item it holds: world content is no target', () => {
    const coverage = sagaCoverage({
      compiled: {
        saga: { questCodes: [{ questCode: 'knots', providerSkinItemId: 'merchant' }], actionCodes: [] },
        families: { entityTypeDefaults: [{ ...hostile('elara'), dropItemIds: ['knot', 'core'] }] },
      },
      context: { labels: { knot: 'vegetation.violet-growth-knot', core: 'resource.violet-node-core' } },
      world: {
        quests: [quest('knots', [objective('collect', 'knot'), objective('collect', 'core')])],
        actions: [],
        bots: [],
        placedBots: new Set(),
        sources: new Set(),
      },
      entities: [bot('merchant'), bot('elara')],
      itemTypeOf: (itemId) => ({ knot: 'obstacle', core: 'resource' })[itemId] ?? '',
    });
    expect(coverage.objectives.entries.map(({ itemId, problem }) => [itemId, problem])).toEqual([
      ['knot', 'not-carried'],
      ['core', ''],
    ]);
    expect(coverage.requirements.obtain).toEqual([]);
  });

  it('takes no reward of a quest no chain of prerequisites reaches', () => {
    const coverage = coverageOf({
      quests: [
        quest('first', [objective('collect', 'gem')], { prerequisiteCodes: ['later'] }),
        quest('later', [objective('talk', 'merchant')], {
          prerequisiteCodes: ['first'],
          rewards: [{ itemId: 'gem', quantity: 1 }],
        }),
      ],
    });
    expect(coverage.objectives.entries[0].problem).toBe('no-source');
  });

  it('finds a craft loop: an output whose ingredients need what no source gives', () => {
    const coverage = coverageOf({
      quests: [quest('forge', [objective('collect', 'blade')])],
      actions: [action('forge', { craftRecipes: [recipe('blade', ['ingot']), recipe('ingot', ['blade'])] })],
      labels: { blade: 'weapon.blade', ingot: 'resource.ingot' },
    });
    expect(coverage.objectives.entries[0].problem).toBe('craft-loop');
    expect(coverage.items.takes).toEqual([
      { actionCode: 'forge', use: 'ingredient', index: 0, itemId: 'ingot', problem: 'craft-loop' },
      { actionCode: 'forge', use: 'ingredient', index: 1, itemId: 'blade', problem: 'craft-loop' },
    ]);
    expect(coverage.requirements.obtain).toEqual(['weapon.blade', 'resource.ingot']);
  });

  it('crafts a chain once the first ingredient has a source', () => {
    const coverage = coverageOf({
      quests: [quest('forge', [objective('collect', 'blade')])],
      actions: [
        action('forge', {
          shopItems: [{ itemId: 'ore', priceItemId: 'coin', priceQty: 1 }],
          craftRecipes: [recipe('blade', ['ingot']), recipe('ingot', ['ore'])],
        }),
      ],
    });
    expect(coverage.items).toEqual({ unobtainable: [], takes: [] });
  });

  it('needs a source for each item an offer takes: a barter price, a buyback, a burn and a market listing', () => {
    const coverage = coverageOf({
      actions: [
        action('bazaar', {
          shopItems: [
            { itemId: 'ore', priceItemId: 'coin', priceQty: 1 },
            { itemId: 'lamp', priceItemId: 'shell', priceQty: 2 },
            { itemId: 'rope', priceItemId: 'ore', priceQty: 1 },
          ],
          buybackItems: ['ore', 'relic'],
          burnItems: ['husk'],
          market: { marketCode: 'exchange', selection: 'items', itemIds: ['gem'], listingModes: ['fixed'] },
        }),
      ],
      labels: { shell: 'resource.shell', relic: 'resource.relic', husk: 'resource.husk', gem: 'resource.gem' },
    });
    expect(coverage.items.takes).toEqual([
      { actionCode: 'bazaar', use: 'price', index: 1, itemId: 'shell', problem: 'no-source' },
      { actionCode: 'bazaar', use: 'buyback', itemId: 'relic', problem: 'no-source' },
      { actionCode: 'bazaar', use: 'burn', itemId: 'husk', problem: 'no-source' },
      { actionCode: 'bazaar', use: 'market', itemId: 'gem', problem: 'no-source' },
    ]);
    expect(coverage.requirements.obtain).toEqual(['resource.shell', 'resource.relic', 'resource.husk', 'resource.gem']);
  });

  it('finds a kill target no bot wears, one only immortal bots wear, and one no map places', () => {
    const coverage = coverageOf({
      quests: [quest('hunt', [objective('kill', 'ghost'), objective('kill', 'merchant'), objective('kill', 'raider')])],
      defaults: [{ ...hostile('merchant'), behavior: 'provider' }, hostile('raider')],
    });
    expect(coverage.objectives.entries.map(({ itemId, problem }) => [itemId, problem])).toEqual([
      ['ghost', 'no-bot'],
      ['merchant', 'immortal'],
      ['raider', 'unplaced'],
    ]);
  });

  it('finds a talk target with no action, and an action that binds no quest talk to the quest, or a greeting', () => {
    const coverage = coverageOf({
      quests: [
        quest('ask', [objective('talk', 'merchant'), objective('talk', 'hermit')]),
        quest('greet', [objective('talk', 'merchant')]),
        quest('report', [objective('talk', 'merchant')]),
      ],
      actions: [
        action('stall', {
          questDialogueCodes: [
            { questCode: 'greet', dialogCode: 'default-merchant' },
            { questCode: 'report', dialogCode: 'quest-talk-report' },
          ],
        }),
      ],
    });
    expect(coverage.objectives.entries.map(({ questCode, itemId, problem }) => [questCode, itemId, problem])).toEqual([
      ['ask', 'merchant', 'unmapped'],
      ['ask', 'hermit', 'no-talker'],
      ['greet', 'merchant', 'unmapped'],
      ['report', 'merchant', ''],
    ]);
  });

  it('finds a quest graph with no first quest, and quests no chain of prerequisites reaches', () => {
    const coverage = coverageOf({
      quests: [
        quest('a', [objective('talk', 'merchant')], { prerequisiteCodes: ['b'] }),
        quest('b', [objective('talk', 'merchant')], { prerequisiteCodes: ['a'] }),
        quest('c', [objective('talk', 'merchant')], { prerequisiteCodes: ['elsewhere'] }),
      ],
    });
    expect(coverage.quests).toEqual({ total: 3, roots: [], unreachable: ['a', 'b'] });
  });

  it('finds a provider no map of the saga composes', () => {
    const coverage = sagaCoverage({
      compiled: {
        saga: { questCodes: [{ questCode: 'ask', providerSkinItemId: 'hermit' }], actionCodes: [] },
        families: {},
      },
      context: {},
      world: { quests: [quest('ask', [])], actions: [], bots: [], placedBots: new Set(), sources: new Set() },
      entities: [bot('merchant')],
    });
    expect(coverage.providers).toEqual([{ kind: 'quest', code: 'ask', skin: 'hermit', composed: false }]);
  });

  it('covers the package, never the stored version of an action it holds, and takes a stored source only where a map of the saga world places it', async () => {
    const stored = { code: 'stall', craftRecipes: [], storageSlots: 0 };
    const queries = [];
    const model = (documents, placed = []) => ({
      find: () => ({ lean: async () => documents }),
      findOne: () => ({ lean: async () => documents[0] ?? null }),
      distinct: async (field, filter) => {
        queries.push([field, filter]);
        return placed;
      },
    });
    const models = {
      CyberiaQuest: model([]),
      CyberiaAction: model([stored]),
      CyberiaEntityTypeDefault: model([
        { entityType: 'bot', behavior: 'hostile', liveItemIds: ['raider'], dropItemIds: ['scrap'] },
        { entityType: 'bot', behavior: 'hostile', liveItemIds: ['ghost'], dropItemIds: ['ectoplasm'] },
      ]),
      CyberiaMap: model([], ['raider']),
      CyberiaInstance: model([{ code: 'frontier', cyberiaMapCodes: ['camp', 'harbor'] }]),
    };
    const compiled = {
      saga: {
        mapCodes: ['camp'],
        placeCodes: ['ruins'],
        questCodes: [],
        actionCodes: [{ actionCode: 'stall', providerSkinItemId: 'merchant' }],
      },
      instance: { code: 'frontier' },
      families: {
        quests: [],
        actions: [action('stall', { craftRecipes: [recipe('bolt', ['scrap', 'ectoplasm'])], storageSlots: 8 })],
      },
    };
    const covered = await coverageWorld(models, compiled);
    expect(covered.actions).toEqual(compiled.families.actions);
    expect(covered.stored.actions).toEqual([stored]);
    expect([...covered.sources]).toEqual(['scrap']);
    const world = ['camp', 'ruins', 'harbor'];
    expect(queries.map(([field, filter]) => [field, filter.code?.$in ?? filter.sourceMapCode?.$in])).toEqual([
      ['entities.objectLayerItemIds', world],
      ['shopItems.itemId', world],
      ['craftRecipes.outputItems.itemId', world],
      ['rewards.itemId', world],
      ['entities.objectLayerItemIds', world],
    ]);
    const coverage = sagaCoverage({ compiled, context: {}, world: covered, entities: [bot('merchant')] });
    expect(coverage.capabilities.covered).toEqual(expect.arrayContaining(['craft', 'storage']));
    expect(coverage.requirements.capabilities).not.toContain('craft');
    expect(coverage.items.takes.map(({ itemId }) => itemId)).toEqual(['ectoplasm']);
  });

  it('reads the entities each map of a saga and each of its places composes', () => {
    const merchant = { entityType: 'bot', objectLayerItemIds: ['merchant', 'pistol'] };
    const raider = { entityType: 'bot', objectLayerItemIds: ['raider'] };
    const context = {
      definitions: {
        'map.camp': { composition: [{ entity: 'character.merchant', count: 1 }] },
        'map.ruins': { composition: [{ entity: 'character.raider', count: 3 }] },
      },
      entities: { 'character.merchant': merchant, 'character.raider': raider },
    };
    expect(composedEntitySignatures({ saga: { mapCodes: ['camp'], placeCodes: ['ruins'] } }, context)).toEqual([
      merchant,
      raider,
    ]);
  });
});
