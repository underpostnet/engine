import { describe, it, expect } from 'vitest';
import { registryChecksum } from '../../../src/projects/cyberia/instance/map-registry.js';
import {
  toObjectLayerMsgs,
  getInstanceModels,
  parseRgba,
  toEntityMsg,
  toMapMsg,
  toInstanceMsg,
  toObjectLayerMsg,
  toActionMsg,
  toQuestMsg,
  toInstanceConfig,
  buildFallbackConfig,
  pingData,
  objectLayerQueryFilter,
  fetchObjectLayerBatch,
  fetchObjectLayer,
  fetchItemContent,
  fetchMapData,
  fetchObjectLayerManifest,
  fetchFullInstance,
  skillDocsToConfig,
  entityTypeDefaultDocsToConfig,
  mergeEntityDefaults,
  itemTypesOf,
} from '../../../src/projects/cyberia/instance/world-data.js';
import { CYBERIA_INSTANCE_CONF_DEFAULTS } from '../../../src/api/cyberia-server-defaults/cyberia-server-defaults.js';
import { defaultEconomySnapshot } from '../../../src/projects/cyberia/economy/economy-policy.js';
import { CyberiaEntityModel } from '../../../src/api/cyberia-entity/cyberia-entity.model.js';
import {
  RESPAWN_DURATION_MS_DEFAULT,
  RESPAWN_DURATION_MS_MIN,
} from '../../../src/client/components/cyberia/SharedDefaultsCyberia.js';
import { contentArtifact, hasContentArtifact } from '../../../src/projects/cyberia/content/content-artifact.js';

// The baseline is content: a test that runs a world on it needs a built cyberia-content artifact.
const contentBuilt = hasContentArtifact();

const baseline = () => contentArtifact().baseline;

const lean = (value) => ({
  lean: async () => value,
  populate: () => lean(value),
  sort: () => lean(value),
  session: () => lean(value),
  then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
});
// No instance conf references a row: every stored row is a global row.
const noInstanceRows = { distinct: () => lean([]) };

// A store of definitions, each bound in the item catalog under its label.
const catalog = (definitions = [], onFind = () => {}) => {
  const byCid = new Map(definitions.map((d) => [d.cid, d]));
  const bindings = new Map(definitions.map((d) => [d.data.item.id, d.cid]));
  return {
    ObjectLayer: {
      find: (filter, projection) => {
        onFind(filter, projection);
        return lean(
          [...byCid.values()].filter(
            (d) =>
              filter.cid.$in.includes(d.cid) &&
              (!filter['data.item.type'] || d.data.item.type === filter['data.item.type']),
          ),
        );
      },
      findByCid: async (cid) => byCid.get(cid) ?? null,
      distinct: async (field, filter) => filter.cid.$in.filter((cid) => byCid.has(cid)),
    },
    CyberiaItemCatalog: {
      resolve: async (ids) => new Map(ids.filter((id) => bindings.has(id)).map((id) => [id, bindings.get(id)])),
      distinct: async () => [...bindings.values()],
      find: () => lean([...bindings].map(([itemId, objectLayerCid]) => ({ itemId, objectLayerCid }))),
      findOne: ({ itemId }) => lean(bindings.has(itemId) ? { objectLayerCid: bindings.get(itemId) } : null),
    },
  };
};

// One active economy profile with its item rows.
const economyStore = (items = [], { code = 'standard', revision = 1, status = 'active' } = {}) => ({
  CyberiaEconomy: { findOne: ({ code: wanted }) => lean(wanted === code ? { code, revision, status } : null) },
  CyberiaEconomicItemPolicy: {
    find: () => ({ sort: () => lean(items.map((row) => ({ economyCode: code, ...row }))) }),
  },
});

describe('instance models', () => {
  it('names the context when no database provider was loaded for it', () => {
    expect(() => getInstanceModels({ host: 'nowhere.test', path: '/' })).toThrow('nowhere.test');
  });
});

describe('wire converters', () => {
  it('parses css colours into wire components and treats anything else as transparent', () => {
    expect(parseRgba('rgba(10, 20, 30, 0.5)')).toEqual({ r: 10, g: 20, b: 30, a: 128 });
    expect(parseRgba('rgb(1,2,3)')).toEqual({ r: 1, g: 2, b: 3, a: 255 });
    expect(parseRgba('')).toEqual({ r: 0, g: 0, b: 0, a: 0 });
    expect(parseRgba('#ff0000')).toEqual({ r: 0, g: 0, b: 0, a: 0 });
  });

  it('fills every entity, map and instance field an empty document leaves out', () => {
    const entity = toEntityMsg({});
    expect(entity).toMatchObject({ entityType: 'floor', level: 0, dimX: 1, dimY: 1, objectLayerItemIds: [] });
    expect(toEntityMsg({ level: 3, color: 'rgb(9,8,7)' })).toMatchObject({ level: 3, colorR: 9, colorB: 7 });

    const map = toMapMsg({ _id: 'm1', entities: [{ entityType: 'bot', initCellX: 2, initCellY: 3 }] });
    expect(map).toMatchObject({ mongoId: 'm1', gridX: 16, cellWidth: 32 });
    expect(map.entities).toEqual([expect.objectContaining({ entityType: 'bot', initCellX: 2, initCellY: 3 })]);

    const instance = toInstanceMsg({ _id: 'i1', portals: [{ sourceMapCode: 'a' }] });
    expect(instance).toMatchObject({ mongoId: 'i1', topologyMode: 'hybrid', mapCodes: [] });
    expect(instance.portals[0]).toMatchObject({ sourceMapCode: 'a', portalMode: 'inter-portal', targetCellX: 0 });
    expect(instance.playerSpawn).toEqual({ sourceMapCode: '', sourceCellX: 0, sourceCellY: 0, random: false });
  });

  it('carries the respawn time of a map entity, from the minimum up, in whole milliseconds', async () => {
    const entity = new CyberiaEntityModel({ entityType: 'loot' });
    await entity.validate();
    expect(toEntityMsg(entity.toObject()).respawnDurationMs).toBe(RESPAWN_DURATION_MS_DEFAULT);
    expect(toEntityMsg({ respawnDurationMs: 5000 }).respawnDurationMs).toBe(5000);
    expect(toEntityMsg({}).respawnDurationMs).toBe(0);
    for (const respawnDurationMs of [RESPAWN_DURATION_MS_MIN - 1, 1500.5]) {
      await expect(new CyberiaEntityModel({ respawnDurationMs }).validate()).rejects.toThrow();
    }
    for (const respawnDurationMs of [RESPAWN_DURATION_MS_MIN - 1, 1500.5, null, '2000']) {
      expect(() => toEntityMsg({ respawnDurationMs })).toThrow();
    }
  });

  it('carries an object layer with its cid as the one identity, its render, and no ledger state', () => {
    const msg = toObjectLayerMsg({
      _id: 'o1',
      contentHash: 'a'.repeat(64),
      profile: { id: 'cyberia', version: 2 },
      cid: 'bafkrei-o1',
      data: { item: { id: 'hatchet', type: 'weapon', activable: 1 } },
    });
    expect(msg).toMatchObject({
      item: { id: 'hatchet', type: 'weapon', description: '', activable: true },
      ledger: { standard: '', chainId: 0, contractAddress: '', tokenId: '' },
      render: { cid: '', metadataCid: '' },
      cid: 'bafkrei-o1',
    });
    for (const local of ['mongoId', 'contentHash', 'profile']) expect(msg).not.toHaveProperty(local);
    expect(toObjectLayerMsg({ _id: 'o2' }).item.id).toBe('');
  });

  it('projects the ItemLedger binding of a definition onto the wire ledger', async () => {
    const doc = { _id: 'o1', cid: 'bafkrei-o1', data: { item: { id: 'hatchet', type: 'weapon' } } };
    const binding = {
      objectLayerCid: 'bafkrei-o1',
      standard: 'ERC1155',
      contractAddress: '0xabc',
      tokenId: '42',
      chainId: 1,
    };
    expect(toObjectLayerMsg(doc, binding).ledger).toEqual({
      standard: 'ERC1155',
      chainId: 1,
      contractAddress: '0xabc',
      tokenId: '42',
    });

    const queries = [];
    const models = {
      ItemLedger: { find: (q) => ({ sort: () => ({ lean: async () => (queries.push(q), [binding]) }) }) },
    };
    const [msg] = await toObjectLayerMsgs(models, [doc, { _id: 'o2', cid: 'bafkrei-o2', data: {} }]);
    expect(queries[0]).toEqual({ objectLayerCid: { $in: ['bafkrei-o1', 'bafkrei-o2'] } });
    expect(msg.ledger.tokenId).toBe('42');
    // A deployment without the ItemLedger API serves every definition as unregistered.
    expect((await toObjectLayerMsgs({}, [doc]))[0].ledger.standard).toBe('');
  });

  it('carries vendor, craft and quest content with their defaults', () => {
    const action = toActionMsg({
      code: 'shop',
      shopItems: [{ itemId: 'hatchet', objectLayerCid: 'cid-hatchet' }],
      craftRecipes: [{ outputItems: [{ itemId: 'plank' }], ingredients: [{ itemId: 'wood-1', qty: 2 }] }],
      questDialogueCodes: [{ questCode: 'q1' }],
    });
    // Items travel by item id; a cid a legacy document still pins never reaches the wire.
    expect(action.shopItems[0]).toEqual({ itemId: 'hatchet', priceItemId: 'coin', priceQty: 1 });
    expect(action.craftRecipes[0]).toEqual({
      outputItems: [{ itemId: 'plank', qty: 1 }],
      ingredients: [{ itemId: 'wood-1', qty: 2 }],
      craftTimeMs: 0,
    });
    expect(action.questDialogueCodes[0]).toEqual({ questCode: 'q1', dialogCode: '' });
    expect(toActionMsg({})).toMatchObject({ code: '', storageSlots: 0, shopItems: [] });

    const quest = toQuestMsg({
      code: 'q1',
      steps: [{ id: 's1', objectives: [{ type: 'collect', itemId: 'wood-1', objectLayerCid: 'cid-wood' }] }],
      rewards: [{ itemId: 'coin' }],
    });
    expect(quest.steps[0].objectives[0]).toEqual({ type: 'collect', itemId: 'wood-1', quantity: 1 });
    expect(quest.rewards[0]).toEqual({ itemId: 'coin', quantity: 1 });
    expect(toQuestMsg({})).toMatchObject({ code: '', steps: [], unlocksQuestCodes: [] });
  });
});

describe('instance config', () => {
  it('is the canonical defaults for a world without a conf, on the default economy snapshot', () => {
    const { economyCode, ...defaults } = CYBERIA_INSTANCE_CONF_DEFAULTS;
    expect(toInstanceConfig(null)).toEqual(buildFallbackConfig());
    expect(buildFallbackConfig()).toEqual({ ...defaults, economyRules: defaultEconomySnapshot() });
    expect(defaultEconomySnapshot()).toMatchObject({ code: '', revision: 0, maxBalance: 0xffffffff, itemPolicies: [] });
  });

  it.skipIf(!contentBuilt)('keeps every field a conf sets and fills the rest from the defaults', () => {
    const config = toInstanceConfig({
      tickRate: 5,
      skillRules: { projectileWidth: 3, doppelgangerSpawnChance: 0.2 },
      equipmentRules: { requireSkin: false },
      lifeRegenChance: 7,
    });
    const fb = CYBERIA_INSTANCE_CONF_DEFAULTS;
    expect(config.tickRate).toBe(5);
    expect(config.aoiRadius).toBe(fb.aoiRadius);
    expect(config.economyRules).toEqual(defaultEconomySnapshot());
    expect(config.skillRules).toEqual({ ...fb.skillRules, projectileWidth: 3, doppelgangerSpawnChance: 0.2 });
    expect(config.equipmentRules).toEqual({ ...fb.equipmentRules, requireSkin: false });
    expect(config.lifeRegenChance).toBe(fb.lifeRegenChance);
    expect(config.skillConfig).toEqual([]);
    expect(config.entityDefaults.map(({ entityType }) => entityType)).toEqual(
      baseline().map(({ entityType }) => entityType),
    );
  });

  it('shapes skill and entity-type documents for the wire and drops the ones without a key', () => {
    const shot = { skillId: 'shot', logicEventId: 'projectile' };
    expect(skillDocsToConfig([{ triggerItemId: 'gun', skills: [shot] }, {}, null])).toEqual([
      {
        triggerItemId: 'gun',
        skills: [{ skillId: 'shot', logicEventId: 'projectile', name: '', description: '', summonedEntityItemId: '' }],
      },
    ]);
    expect(
      entityTypeDefaultDocsToConfig([{ entityType: 'bot', liveItemIds: ['x'] }, { liveItemIds: ['y'] }]),
    ).toMatchObject([{ entityType: 'bot', liveItemIds: ['x'], deadItemIds: [] }]);
  });

  it('gives a skill whose logic summons its trigger item that item, whatever the document stores', () => {
    const dose = { logicEventId: 'zero-waste-auto-consume-heal', summonedEntityItemId: '' };
    expect(skillDocsToConfig([{ triggerItemId: 'med-gel', skills: [dose] }])[0].skills[0].summonedEntityItemId).toBe(
      'med-gel',
    );
  });

  it.skipIf(!contentBuilt)(
    'completes a partial set of entity defaults with the canonical types it does not cover',
    () => {
      const merged = mergeEntityDefaults([{ entityType: 'bot', liveItemIds: ['ghost'] }], { ghost: 'skin' });
      const bots = merged.filter(({ entityType }) => entityType === 'bot');
      expect(bots).toHaveLength(1);
      expect(bots[0].liveItemIds).toEqual(['ghost']);
      expect(merged.some(({ entityType }) => entityType === 'player')).toBe(true);
      expect(itemTypesOf([{ data: { item: { id: 'ghost', type: 'skin' } } }, { data: {} }, null])).toEqual({
        ghost: 'skin',
      });
    },
  );
});

describe('transport-agnostic fetchers', () => {
  const ol = (id, type = 'skin') => ({
    _id: `ol-${id}`,
    cid: `cid-${id}`,
    contentHash: `sha-${id}`,
    data: { item: { id, type } },
  });

  it('answers a ping with the server clock', () => {
    expect(pingData().serverTimeMs).toBeGreaterThan(0);
  });

  it('streams the bound definitions, filtered by item type only when one is asked for', async () => {
    expect(objectLayerQueryFilter('')).toEqual({});
    expect(objectLayerQueryFilter('skin')).toEqual({ 'data.item.type': 'skin' });
    const filters = [];
    const models = catalog([ol('anon'), ol('hatchet', 'weapon')], (filter) => filters.push(filter));
    const batch = await fetchObjectLayerBatch(models, 'skin');
    expect(filters[0]).toEqual({
      'data.item.type': 'skin',
      origin: { $ne: 'draft' },
      cid: { $in: ['cid-anon', 'cid-hatchet'] },
    });
    expect(batch.map(({ item }) => item.id)).toEqual(['anon']);
    expect((await fetchObjectLayerBatch(models, '')).map(({ cid }) => cid)).toEqual(['cid-anon', 'cid-hatchet']);
  });

  it('resolves a label through the catalog, or null when unbound', async () => {
    const models = catalog([ol('anon')]);
    expect((await fetchObjectLayer(models, 'anon')).cid).toBe('cid-anon');
    expect(await fetchObjectLayer(models, 'ghost')).toBeNull();
  });

  describe('the content an item brings', () => {
    const shoots = (triggerItemId, summonedEntityItemId) => ({
      triggerItemId,
      skills: [{ skillId: 'shot', logicEventId: 'projectile', name: 'Shot', description: '', summonedEntityItemId }],
    });
    const world = (definitions, skills) => ({
      ...catalog(definitions.map((id) => ol(id, 'weapon'))),
      CyberiaSkill: {
        findOne: ({ triggerItemId }) => lean(skills.find((s) => s.triggerItemId === triggerItemId) ?? null),
      },
    });
    const labels = (content) => content.objectLayers.map(({ item }) => item.id);

    it('carries the definition, the skill and what the skill summons', async () => {
      const content = await fetchItemContent(world(['gun', 'bullet'], [shoots('gun', 'bullet')]), 'gun');
      expect(labels(content)).toEqual(['gun', 'bullet']);
      expect(content.skills).toEqual([
        {
          triggerItemId: 'gun',
          skills: [
            { skillId: 'shot', logicEventId: 'projectile', name: 'Shot', description: '', summonedEntityItemId: 'bullet' },
          ],
        },
      ]);
      expect(content.unavailable).toEqual([]);
      expect(typeof content.releaseId).toBe('string');
    });

    it('reads each label once, so a summon cycle ends', async () => {
      const content = await fetchItemContent(world(['a', 'b'], [shoots('a', 'b'), shoots('b', 'a')]), 'a');
      expect(labels(content)).toEqual(['a', 'b']);
      expect(content.skills.map(({ triggerItemId }) => triggerItemId)).toEqual(['a', 'b']);
    });

    it('names each label it cannot carry and why', async () => {
      const chain = ['a', 'b', 'c', 'd'];
      const models = world(
        chain,
        chain.slice(0, 3).map((id, i) => shoots(id, chain[i + 1])),
      );
      expect((await fetchItemContent(models, 'a', { depth: 2, items: 16, bytes: 1e6 })).unavailable).toEqual([
        { itemId: 'd', reason: 'too_deep' },
      ]);
      expect((await fetchItemContent(models, 'a', { depth: 9, items: 2, bytes: 1e6 })).unavailable).toEqual([
        { itemId: 'c', reason: 'too_many' },
      ]);
      expect((await fetchItemContent(models, 'a', { depth: 9, items: 16, bytes: 1 })).unavailable).toEqual([
        { itemId: 'a', reason: 'too_large' },
      ]);
      expect((await fetchItemContent(world(['gun'], [shoots('gun', 'bullet')]), 'gun')).unavailable).toEqual([
        { itemId: 'bullet', reason: 'unbound' },
      ]);
      const defective = { ...shoots('gun', 'bullet'), skills: [{ logicEventId: 'projectile' }] };
      expect((await fetchItemContent(world(['gun', 'bullet'], [defective]), 'gun')).unavailable).toEqual([
        { itemId: 'gun', reason: 'malformed' },
      ]);
      expect((await fetchItemContent(world([], []), 'ghost')).unavailable).toEqual([
        { itemId: 'ghost', reason: 'unbound' },
      ]);
    });
  });

  it('lists every bound label with the cid of its definition', async () => {
    const models = catalog([ol('anon'), ol('hatchet', 'weapon')]);
    expect(await fetchObjectLayerManifest(models)).toEqual({
      entries: [
        { itemId: 'anon', cid: 'cid-anon' },
        { itemId: 'hatchet', cid: 'cid-hatchet' },
      ],
    });
  });

  it('serves a map, and with an instance code only the map the registry names it the owner of', async () => {
    const entry = {
      catalog: 'release-a',
      mapCode: 'forest-1',
      instanceCode: 'FOREST',
      instanceId: 'i1',
      status: 'active',
    };
    entry.checksum = registryChecksum(entry);
    const writes = [];
    const models = {
      CyberiaMap: {
        db: { name: 'release-a' },
        findOne: ({ code }) => lean(code === 'forest-1' ? { _id: 'm1', code } : null),
      },
      CyberiaInstance: { findOne: () => lean({ code: 'FOREST', name: 'Forest' }) },
      CyberiaGlobalMapCodeRegistry: {
        findOne: ({ catalog }) => lean(catalog === 'release-a' ? entry : null),
        updateOne: async (...args) => writes.push(args),
      },
    };
    expect(await fetchMapData(models, { mapCode: 'ghost' })).toBeNull();
    expect(await fetchMapData(models, { mapCode: 'forest-1', instanceCode: 'FOREST' })).toMatchObject({
      map: { mongoId: 'm1' },
    });
    await expect(fetchMapData(models, { mapCode: 'forest-1', instanceCode: 'OTHER' })).rejects.toThrow(
      'no navigable map',
    );
    expect(writes).toEqual([]);
  });
});

describe.skipIf(!contentBuilt)('full world load', () => {
  const ol = (id, type = 'skin') => ({
    _id: `ol-${id}`,
    cid: `cid-${id}`,
    contentHash: `sha-${id}`,
    data: { item: { id, type } },
  });

  it('fails on an unknown instance code', async () => {
    const models = { CyberiaInstance: { findOne: () => lean(null) }, ...catalog([]) };
    await expect(fetchFullInstance(models, 'GHOST')).rejects.toThrow('CyberiaInstance "GHOST" not found');
  });

  it('loads a stored world from its conf, maps, content and the skills its items trigger', async () => {
    const conf = { _id: 'c1', instanceCode: 'FOREST', tickRate: 7, entityTypeDefaults: [], updatedAt: 't1' };
    const models = {
      CyberiaInstance: {
        findOne: () => lean({ _id: 'i1', code: 'FOREST', cyberiaMapCodes: ['forest-1'], conf, updatedAt: 't0' }),
      },
      CyberiaMap: {
        find: () => lean([{ _id: 'm1', code: 'forest-1', entities: [{ objectLayerItemIds: ['atlas-pistol-mk2'] }] }]),
      },
      CyberiaInstanceConf: noInstanceRows,
      CyberiaEntityTypeDefault: { find: () => lean([]) },
      CyberiaAction: {
        find: () => lean([{ code: 'shop', sourceMapCode: 'forest-1', shopItems: [{ itemId: 'hatchet' }] }]),
      },
      CyberiaQuest: { find: () => lean([{ code: 'q1', sourceMapCode: 'forest-1' }]) },
      CyberiaSkill: { find: () => lean([]) },
      ...catalog(['atlas-pistol-mk2', 'hatchet', 'pulse-round'].map((id) => ol(id))),
      ...economyStore(),
    };
    const world = await fetchFullInstance(models, 'FOREST');
    expect(world.instance.code).toBe('FOREST');
    expect(world.config.tickRate).toBe(7);
    // The map places the pistol and the vendor sells the hatchet: both trigger skills this world runs.
    const triggers = world.config.skillConfig.map(({ triggerItemId }) => triggerItemId);
    expect(triggers).toContain('atlas-pistol-mk2');
    expect(triggers).toContain('hatchet');
    // What the skill summons needs an atlas too.
    expect(world.objectLayers.map(({ item }) => item.id)).toContain('pulse-round');
    expect(world.objectLayers.map(({ item }) => item.id)).toContain('hatchet');
    expect(world.actions[0].shopItems[0].itemId).toBe('hatchet');
    expect(world.quests[0].code).toBe('q1');
    expect(world.version).toMatch(/^[0-9a-f]{64}$/);
  });

  it('changes its version when the catalog binds, rebinds or unbinds an item the world names', async () => {
    const world = (definitions) => ({
      CyberiaInstance: {
        findOne: () => lean({ _id: 'i1', code: 'FOREST', cyberiaMapCodes: ['forest-1'], conf: { _id: 'c1' } }),
      },
      CyberiaMap: {
        find: () => lean([{ _id: 'm1', code: 'forest-1', entities: [{ objectLayerItemIds: ['hatchet'] }] }]),
      },
      CyberiaInstanceConf: noInstanceRows,
      CyberiaEntityTypeDefault: { find: () => lean([]) },
      CyberiaAction: { find: () => lean([]) },
      CyberiaQuest: { find: () => lean([]) },
      CyberiaSkill: { find: () => lean([]) },
      ...catalog(definitions),
      ...economyStore(),
    });
    const version = async (definitions) => (await fetchFullInstance(world(definitions), 'FOREST')).version;
    const bound = await version([ol('hatchet', 'weapon')]);
    expect(await version([ol('hatchet', 'weapon')])).toBe(bound);
    expect(await version([{ ...ol('hatchet', 'weapon'), cid: 'cid-hatchet-2' }])).not.toBe(bound);
    expect(await version([])).not.toBe(bound);
  });

  it('refuses to load a world that runs a coin under another id than the wallet item', async () => {
    const world = (definitions) => ({
      CyberiaInstance: {
        findOne: () => lean({ _id: 'i1', code: 'FOREST', cyberiaMapCodes: ['forest-1'], conf: { _id: 'c1' } }),
      },
      CyberiaMap: {
        find: () => lean([{ _id: 'm1', code: 'forest-1', entities: [{ objectLayerItemIds: ['trading-card'] }] }]),
      },
      CyberiaInstanceConf: noInstanceRows,
      CyberiaEntityTypeDefault: { find: () => lean([]) },
      CyberiaAction: { find: () => lean([]) },
      CyberiaQuest: { find: () => lean([]) },
      CyberiaSkill: { find: () => lean([]) },
      ...catalog(definitions),
      ...economyStore(),
    });
    await expect(fetchFullInstance(world([ol('trading-card', 'coin')]), 'FOREST')).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/World FOREST does not load: trading-card runs cid-trading-card: only the wallet/),
    });
    await expect(fetchFullInstance(world([ol('trading-card', 'resource')]), 'FOREST')).resolves.toBeTruthy();
  });

  // A quest names the definition it means; rebinding the label never moves it.
  it('loads the definition the catalog binds, whatever a legacy quest still pins', async () => {
    const store = catalog([ol('hatchet', 'weapon')]);
    const models = {
      CyberiaInstance: {
        findOne: () => lean({ _id: 'i1', code: 'FOREST', cyberiaMapCodes: ['forest-1'], conf: { _id: 'c1' } }),
      },
      CyberiaMap: {
        find: () => lean([{ _id: 'm1', code: 'forest-1', entities: [{ objectLayerItemIds: ['hatchet'] }] }]),
      },
      CyberiaInstanceConf: noInstanceRows,
      CyberiaEntityTypeDefault: { find: () => lean([]) },
      CyberiaAction: { find: () => lean([]) },
      CyberiaQuest: {
        find: () =>
          lean([
            { code: 'q1', sourceMapCode: 'forest-1', rewards: [{ itemId: 'hatchet', objectLayerCid: 'cid-a' }] },
            { code: 'q2', sourceMapCode: 'forest-1', rewards: [{ itemId: 'hatchet', objectLayerCid: 'cid-b' }] },
          ]),
      },
      CyberiaSkill: { find: () => lean([]) },
      ...store,
      ...economyStore(),
    };
    const world = await fetchFullInstance(models, 'FOREST');
    expect(world.objectLayers.map(({ cid }) => cid)).toEqual(['cid-hatchet']);
    expect(world.quests.map(({ rewards }) => rewards[0])).toEqual([
      { itemId: 'hatchet', quantity: 1 },
      { itemId: 'hatchet', quantity: 1 },
    ]);
  });

  // A world runs the economy its conf names: every item row resolved over the profile defaults and
  // stamped with the definition its item is bound to; every item the economy names joins the world.
  it('compiles the economy the conf names against the catalog binding', async () => {
    const models = (revision) => ({
      CyberiaInstance: {
        findOne: () =>
          lean({ _id: 'i1', code: 'FOREST', cyberiaMapCodes: ['forest-1'], conf: { _id: 'c1', economyCode: 'frontier' } }),
      },
      CyberiaMap: { find: () => lean([{ _id: 'm1', code: 'forest-1', entities: [] }]) },
      CyberiaInstanceConf: noInstanceRows,
      CyberiaEntityTypeDefault: { find: () => lean([]) },
      CyberiaAction: {
        find: () => lean([{ code: 'bench', sourceMapCode: 'forest-1', burnItems: ['hatchet'], buybackItems: ['log'] }]),
      },
      CyberiaQuest: { find: () => lean([]) },
      CyberiaSkill: { find: () => lean([]) },
      ...catalog([ol('hatchet', 'weapon'), ol('log', 'resource'), ol('scrap', 'resource'), ol('resin', 'resource')]),
      ...economyStore(
        [
          { itemId: 'hatchet', burn: true, burnCoinFee: 2, salvage: [{ itemId: 'scrap', qty: 1 }] },
          { itemId: 'log', buyback: true, buybackPayout: 3 },
          { itemId: 'resin', buyback: true, buybackPayout: 1 },
          { itemId: 'ghost', trade: false },
        ],
        { code: 'frontier', revision },
      ),
    });
    const world = await fetchFullInstance(models(4), 'FOREST');
    const economy = world.config.economyRules;
    expect(economy).toMatchObject({ code: 'frontier', revision: 4, botSpawnCoins: 50, fees: { portal: 0, craft: 0 } });
    expect(economy.itemPolicies.map(({ itemId, olCid }) => [itemId, olCid])).toEqual([
      ['hatchet', 'cid-hatchet'],
      ['log', 'cid-log'],
      ['resin', 'cid-resin'],
    ]);
    expect(economy.itemPolicies[0]).toMatchObject({ burn: true, burnCoinFee: 2, trade: true, salvage: [{ itemId: 'scrap', qty: 1 }] });
    expect(world.actions[0]).toMatchObject({ burnItems: ['hatchet'], buybackItems: ['log'] });
    expect(world.objectLayers.map(({ item }) => item.id).sort()).toEqual(['hatchet', 'log', 'resin', 'scrap']);
    expect((await fetchFullInstance(models(5), 'FOREST')).version).not.toBe(world.version);
  });

  describe('global entity-type defaults', () => {
    const GLOBAL = { _id: 'g1', entityType: 'bot', liveItemIds: ['purple'], behavior: 'hostile', updatedAt: 't1' };
    const LOCAL = { _id: 'i1', entityType: 'bot', liveItemIds: ['purple'], behavior: 'passive', updatedAt: 't1' };
    const world = ({ conf, rows }) => ({
      CyberiaInstance: { findOne: () => lean({ _id: 'w1', code: 'FOREST', cyberiaMapCodes: [], conf }) },
      CyberiaInstanceConf: { distinct: () => lean(conf.entityDefaults) },
      CyberiaEntityTypeDefault: {
        find: ({ _id }) =>
          lean(rows.filter((row) => (_id.$in ? _id.$in.includes(row._id) : !_id.$nin.includes(row._id)))),
      },
      ...catalog([ol('purple')]),
      ...economyStore(),
    });
    const bots = ({ config }) => config.entityDefaults.filter(({ entityType }) => entityType === 'bot');

    it('runs a global row in a world with no instance association, after the baseline row of its type', async () => {
      const loaded = await fetchFullInstance(
        world({ conf: { _id: 'c1', entityDefaults: [] }, rows: [GLOBAL] }),
        'FOREST',
      );
      expect(bots(loaded).at(-1)).toMatchObject({ liveItemIds: ['purple'], behavior: 'hostile' });
      expect(bots(loaded)[0].liveItemIds).not.toEqual(['purple']);
      expect(loaded.objectLayers.map(({ item }) => item.id)).toContain('purple');
      const edited = await fetchFullInstance(
        world({ conf: { _id: 'c1', entityDefaults: [] }, rows: [{ ...GLOBAL, updatedAt: 't2' }] }),
        'FOREST',
      );
      expect(edited.version).not.toBe(loaded.version);
    });

    it('runs the instance row of a world before the global row of the same build', async () => {
      const loaded = await fetchFullInstance(
        world({ conf: { _id: 'c1', entityDefaults: ['i1'] }, rows: [LOCAL, GLOBAL] }),
        'FOREST',
      );
      expect(bots(loaded).map(({ behavior }) => behavior)).toEqual(['passive', 'hostile']);
    });
  });

  it('runs a world whose conf reference is gone on the foundation baseline', async () => {
    const models = {
      CyberiaInstance: { findOne: () => lean({ _id: 'i1', code: 'BARE', cyberiaMapCodes: [], conf: null }) },
      CyberiaInstanceConf: { ...noInstanceRows, findOne: () => lean(null) },
      CyberiaEntityTypeDefault: { find: () => lean([]) },
      ...catalog([]),
      ...economyStore(),
    };
    const world = await fetchFullInstance(models, 'BARE');
    expect(world.config.tickRate).toBe(CYBERIA_INSTANCE_CONF_DEFAULTS.tickRate);
    expect(world.maps).toEqual([]);
    expect(world.actions).toEqual([]);
    expect(world.quests).toEqual([]);
    expect(world.objectLayers).toEqual([]);
  });
});
