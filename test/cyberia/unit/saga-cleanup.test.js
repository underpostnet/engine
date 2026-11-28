import { describe, expect, it } from 'vitest';
import { cleanupPlan } from '../../../src/projects/cyberia/saga/saga-cleanup.js';

const stats = { effect: 0, resistance: 0, agility: 0, range: 0, intelligence: 0, utility: 0 };
const resource = (id, name, description = `${name}.`, fields = {}) => ({
  id,
  name,
  description,
  objectLayer: { itemType: 'resource', stats },
  ...fields,
});

const pkg = {
  saga: { code: 'grove-saga', name: 'Grove', description: 'A grove.' },
  references: ['faction.drifters', 'faction.atlas', 'currency.coin'],
  definitions: [
    { id: 'map.grove', name: 'Grove', composition: [{ entity: 'character.raider', count: 1 }] },
    { id: 'character.raider', name: 'Raider', loadout: ['skin.raider', 'weapon.rifle'] },
    { id: 'skin.raider', name: 'Raider skin' },
    { id: 'weapon.rifle', name: 'Rifle', factions: ['faction.atlas'], abilities: ['ability.shot'] },
    { id: 'ability.shot', name: 'Shot' },
    resource('resource.sap', 'Sap', 'Violet sap.', { artBrief: { matches: ['resource.orphan'] } }),
    resource('resource.orphan', 'Orphan'),
    resource('resource.extracted', 'Extracted sap'),
    { id: 'weapon.relic', name: 'Relic', factions: ['faction.drifters'], abilities: ['ability.relic-burst'] },
    { id: 'ability.relic-burst', name: 'Relic burst' },
    resource('resource.core', 'Core'),
    resource('resource.core-copy', 'Core'),
    resource('resource.sap-variant', 'Sap', 'Sap of another tree.'),
    { id: 'quest.q', name: 'Quest' },
    { id: 'action.a', name: 'Shop', shop: [{ item: 'resource.core-copy', price: 'currency.coin', quantity: 3 }] },
  ],
};

const context = {
  labels: Object.fromEntries(
    ['raider', 'rifle', 'sap', 'orphan', 'extracted', 'relic', 'core', 'core-copy', 'sap-variant'].map((label) => [
      label,
      pkg.definitions.find(({ id }) => id.endsWith(`.${label}`)).id,
    ]),
  ),
  entities: { 'character.raider': { entityType: 'bot', objectLayerItemIds: ['raider', 'rifle'] } },
  references: {
    'weapon.rifle': [
      { field: 'factions', id: 'faction.atlas' },
      { field: 'abilities', id: 'ability.shot' },
    ],
    'weapon.relic': [
      { field: 'factions', id: 'faction.drifters' },
      { field: 'abilities', id: 'ability.relic-burst' },
    ],
    'action.a': [
      { field: 'shop.item', id: 'resource.core-copy' },
      { field: 'shop.price', id: 'currency.coin' },
    ],
  },
  referencedBy: {
    'character.raider': [{ field: 'composition.entity', id: 'map.grove' }],
    'skin.raider': [{ field: 'loadout', id: 'character.raider' }],
    'weapon.rifle': [{ field: 'loadout', id: 'character.raider' }],
    'ability.shot': [{ field: 'abilities', id: 'weapon.rifle' }],
    'resource.sap': [{ field: 'entity.drops.item', id: 'character.raider' }],
    'resource.orphan': [{ field: 'artBrief.matches', id: 'resource.sap' }],
    'ability.relic-burst': [{ field: 'abilities', id: 'weapon.relic' }],
    'resource.core': [{ field: 'rewards.item', id: 'quest.q' }],
    'resource.core-copy': [{ field: 'shop.item', id: 'action.a' }],
    'resource.sap-variant': [{ field: 'steps.objectives.target', id: 'quest.q' }],
  },
};

const usage = {
  items: [
    ...['raider', 'rifle', 'sap', 'core', 'core-copy', 'sap-variant'].map((itemId) => ({
      itemId,
      status: 'used',
      path: `map grove reaches ${itemId}`,
    })),
    ...['orphan', 'extracted', 'relic'].map((itemId) => ({
      itemId,
      status: 'unused',
      reason: 'No candidate document names it',
    })),
  ],
  documents: [
    { kind: 'dialogue', id: 'default-orphan', definition: 'resource.orphan' },
    { kind: 'dialogue', id: 'default-extracted', definition: 'resource.extracted' },
    { kind: 'dialogue', id: 'lost-lines', definition: '' },
  ],
};

const external = new Map([
  [
    'extracted',
    [{ source: 'snapshot', text: 'The entity default resource of sap of the instance snapshot grove names it' }],
  ],
]);

const usageOf = (plan) => Object.fromEntries(plan.definitions.map(({ id, usage: of }) => [id, of]));

describe('the cleanup plan of a saga package', () => {
  it('removes orphans and the definitions only they name, merges exact duplicates, and keeps what runs outside', () => {
    const plan = cleanupPlan({ pkg, context, usage, external, complete: true });
    expect(usageOf(plan)).toMatchObject({
      'map.grove': 'used',
      'character.raider': 'used',
      'ability.shot': 'used',
      'resource.orphan': 'unused',
      'weapon.relic': 'unused',
      'ability.relic-burst': 'unused',
      'resource.extracted': 'externally-referenced',
      'resource.core': 'used',
      'resource.core-copy': 'redundant-identical',
      'resource.sap': 'possible-duplicate',
      'resource.sap-variant': 'possible-duplicate',
      'quest.q': 'used',
      'action.a': 'used',
    });
    expect(plan.definitions.find(({ id }) => id === 'resource.core-copy').survivor).toBe('resource.core');
    expect(plan.rewrites).toEqual(
      expect.arrayContaining([
        { id: 'resource.sap', field: 'artBrief.matches', from: 'resource.orphan', to: '' },
        { id: 'action.a', field: 'shop.item', from: 'resource.core-copy', to: 'resource.core' },
      ]),
    );
    expect(plan.rewrites).toHaveLength(2);
    expect(plan.references).toEqual(['faction.drifters']);
    expect(plan.dialogues).toEqual([
      { code: 'default-orphan', definition: 'resource.orphan', removed: true },
      { code: 'default-extracted', definition: 'resource.extracted', removed: false },
      { code: 'lost-lines', definition: '', removed: false },
    ]);
    expect(plan.counts).toMatchObject({ before: 15, after: 11, unused: 3, 'redundant-identical': 1 });
    const cleaned = new Map(plan.package.definitions.map((definition) => [definition.id, definition]));
    expect([...cleaned.keys()]).not.toEqual(
      expect.arrayContaining(['resource.orphan', 'weapon.relic', 'ability.relic-burst', 'resource.core-copy']),
    );
    expect(cleaned.get('resource.sap').artBrief.matches).toEqual([]);
    expect(cleaned.get('action.a').shop[0].item).toBe('resource.core');
    expect(cleaned.get('resource.extracted')).toBeDefined();
    expect(plan.package.references).toEqual(['faction.atlas', 'currency.coin']);
  });

  it('removes nothing and merges nothing while an external source cannot be read', () => {
    const plan = cleanupPlan({ pkg, context, usage, external, complete: false });
    expect(usageOf(plan)).toMatchObject({
      'resource.orphan': 'usage-unknown',
      'weapon.relic': 'usage-unknown',
      'ability.relic-burst': 'usage-unknown',
      'resource.core': 'possible-duplicate',
      'resource.core-copy': 'possible-duplicate',
    });
    expect(plan.counts).toMatchObject({ before: 15, after: 15 });
    expect(plan.package.definitions).toEqual(pkg.definitions);
    expect(plan.rewrites).toEqual([]);
  });

  it('keeps an identical duplicate whose label runs outside the package as the survivor', () => {
    const plan = cleanupPlan({
      pkg,
      context,
      usage,
      external: new Map([['core-copy', [{ source: 'binding', text: 'The catalog binds core-copy' }]]]),
      complete: true,
    });
    expect(usageOf(plan)).toMatchObject({ 'resource.core': 'redundant-identical', 'resource.core-copy': 'used' });
    expect(plan.rewrites).toContainEqual({
      id: 'quest.q',
      field: 'rewards.item',
      from: 'resource.core',
      to: 'resource.core-copy',
    });
  });

  it('keeps a definition an invalid relationship names: the validation owns it', () => {
    const plan = cleanupPlan({
      pkg,
      context,
      usage: {
        ...usage,
        items: usage.items.map((item) =>
          item.itemId === 'orphan' ? { ...item, status: 'invalid', reason: 'a bot drops world content' } : item,
        ),
      },
      external,
      complete: true,
    });
    expect(usageOf(plan)['resource.orphan']).toBe('referenced');
    expect(plan.package.definitions.some(({ id }) => id === 'resource.orphan')).toBe(true);
  });

  it('keeps an entity no map composes that a kept definition names apart from the used ones, as the validation reports it', () => {
    const vance = { id: 'character.vance', name: 'Vance' };
    const plan = cleanupPlan({
      pkg: { ...pkg, definitions: [...pkg.definitions, vance] },
      context: {
        ...context,
        entities: { ...context.entities, 'character.vance': { entityType: 'bot', objectLayerItemIds: [] } },
        referencedBy: { ...context.referencedBy, 'character.vance': [{ field: 'provider', id: 'quest.q' }] },
      },
      usage: {
        ...usage,
        documents: [
          ...usage.documents,
          { kind: 'entity', id: 'character.vance', reason: 'no map of the saga composes it' },
        ],
      },
      external,
      complete: false,
    });
    expect(plan.definitions.find(({ id }) => id === 'character.vance')).toEqual({
      id: 'character.vance',
      usage: 'referenced',
      reason: 'quest.q names it in provider, but no map of the saga composes it. The validation reports it',
    });
    expect(usageOf(plan)['skin.raider']).toBe('used');
    expect(plan.counts).toMatchObject({ before: 16, after: 16, referenced: 1, 'usage-unknown': 3 });
  });
});
