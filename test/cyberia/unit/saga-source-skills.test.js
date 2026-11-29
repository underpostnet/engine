import { describe, expect, it } from 'vitest';
import { sourceSkills } from '../../../src/projects/cyberia/saga/saga-report.js';

// The skills the world of a saga runs that no source of that world holds yet. The world names items by
// the rule of the world load: its defaults with the baseline, its actions and its quests. Each skill
// comes from the source that defines its trigger item; the store and the saga keep their own.
const skill = (triggerItemId, summoned) => ({
  triggerItemId,
  skills: [{ logicEventId: 'projectile', summonedEntityItemId: summoned }],
});
const row = (entityType, liveItemIds, inventoryItemsIds = []) => ({
  entityType,
  liveItemIds,
  deadItemIds: [],
  dropItemIds: [],
  inventoryItemsIds,
});
const ARTIFACT = {
  baseline: [row('player', ['survivor', 'pistol'], ['coin'])],
  foundation: { skills: [skill('pistol', 'round'), skill('coin', 'coin'), skill('hatchet', 'thrown-hatchet')] },
  manifest: { sagas: ['frontier', 'harbor'] },
  saga: (code) => ({
    families: { skills: code === 'harbor' ? [skill('harpoon', 'spear')] : [skill('lance', 'bolt')] },
  }),
};
const CONTEXT = {
  labels: {
    pistol: 'weapon.pistol',
    coin: 'currency.coin',
    hatchet: 'weapon.hatchet',
    harpoon: 'weapon.harpoon',
    lance: 'weapon.lance',
  },
  sources: {
    'weapon.pistol': 'foundation',
    'currency.coin': 'foundation',
    'weapon.hatchet': 'foundation',
    'weapon.harpoon': 'harbor',
    'weapon.lance': 'frontier',
  },
};
const compiledOf = (skills = []) => ({
  saga: { code: 'frontier' },
  families: {
    entityTypeDefaults: [row('bot', ['raider', 'lance'])],
    actions: [{ shopItems: [{ itemId: 'harpoon', priceItemId: 'coin' }] }],
    quests: [],
    skills,
  },
});
const modelsOf = (stored) => ({ CyberiaSkill: { distinct: async () => stored } });
const triggers = (skills) => skills.map(({ triggerItemId }) => triggerItemId).sort();

describe('the skills a saga world takes from the sources of its items', () => {
  it('takes the skill of each item the world names from the source that defines the item', async () => {
    const skills = await sourceSkills({
      models: modelsOf([]),
      compiled: compiledOf(),
      context: CONTEXT,
      artifact: ARTIFACT,
    });
    expect(triggers(skills)).toEqual(['coin', 'harpoon', 'pistol']);
    expect(skills.find(({ triggerItemId }) => triggerItemId === 'harpoon').skills[0].summonedEntityItemId).toBe(
      'spear',
    );
  });

  it('keeps out a skill the store holds and a skill the saga defines', async () => {
    const skills = await sourceSkills({
      models: modelsOf(['coin']),
      compiled: compiledOf([skill('pistol', 'flare')]),
      context: CONTEXT,
      artifact: ARTIFACT,
    });
    expect(triggers(skills)).toEqual(['harpoon']);
  });

  it('takes nothing where the host serves no content artifact', async () => {
    expect(
      await sourceSkills({ models: modelsOf([]), compiled: compiledOf(), context: CONTEXT, artifact: null }),
    ).toEqual([]);
  });
});
