import { describe, it, expect } from 'vitest';
import { fetchInstanceObjectLayerItemIds } from '../../../src/projects/cyberia/instance/world-data.js';
import { hasContentArtifact } from '../../../src/projects/cyberia/content/content-artifact.js';

// The baseline is content: a test that runs a world on it needs a built cyberia-content artifact.
const contentBuilt = hasContentArtifact();

const lean = (value) => ({
  lean: async () => value,
  populate: () => lean(value),
  sort: () => lean(value),
  session: () => lean(value),
  then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
});

const buildModels = ({ instance, maps = [], storedItemIds = [] }) => ({
  CyberiaInstance: { findOne: () => lean(instance) },
  CyberiaInstanceConf: {
    findOne: () => lean({ instanceCode: instance?.code, entityDefaults: [] }),
    distinct: () => lean([]),
  },
  CyberiaMap: { find: () => lean(maps) },
  CyberiaEntityTypeDefault: { find: () => lean([]) },
  CyberiaAction: { find: () => lean([]) },
  CyberiaQuest: { find: () => lean([]) },
  CyberiaSkill: { find: () => lean([]) },
  ObjectLayer: {
    find: (filter) => {
      const wanted = new Set(filter.cid.$in);
      return lean(storedItemIds.filter((id) => wanted.has(`cid-${id}`)).map((id) => ({ _id: id, cid: `cid-${id}`, data: { item: { id } } })));
    },
  },
  CyberiaItemCatalog: {
    resolve: async (ids) => new Map(ids.filter((id) => storedItemIds.includes(id)).map((id) => [id, `cid-${id}`])),
  },
  CyberiaEconomy: { findOne: () => lean({ code: 'standard', revision: 1, status: 'active' }) },
  CyberiaEconomicItemPolicy: { find: () => ({ sort: () => lean([]) }) },
});

describe('instance object layer item ids', () => {
  it.skipIf(!contentBuilt)('collects the item ids the instance maps place, limited to stored documents', async () => {
    const models = buildModels({
      instance: { _id: 'i1', code: 'FOREST', cyberiaMapCodes: ['forest-1'] },
      maps: [
        {
          code: 'forest-1',
          entities: [{ objectLayerItemIds: ['anon', 'hatchet'] }, { objectLayerItemIds: ['hatchet', '$runtime'] }],
        },
      ],
      storedItemIds: ['anon', 'hatchet', 'unrelated'],
    });
    const itemIds = await fetchInstanceObjectLayerItemIds(models, 'FOREST');
    expect(itemIds).toContain('anon');
    expect(itemIds).toContain('hatchet');
    expect(itemIds).not.toContain('unrelated');
    expect(itemIds).not.toContain('$runtime');
    expect(new Set(itemIds).size).toBe(itemIds.length);
  });

  it('fails on an unknown instance code', async () => {
    const models = buildModels({ instance: null });
    await expect(fetchInstanceObjectLayerItemIds(models, 'GHOST')).rejects.toThrow('"GHOST" not found');
  });
});
