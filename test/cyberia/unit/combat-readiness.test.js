import { describe, expect, it } from 'vitest';
import { combatReadiness } from '../../../src/projects/cyberia/runtime/combat-readiness.js';
import { CYBERIA_INSTANCE_CONF_DEFAULTS } from '../../../src/api/cyberia-server-defaults/cyberia-server-defaults.js';

const TYPES = { raider: 'skin', sage: 'skin', rifle: 'weapon', mirror: 'weapon', bolt: 'skill' };
const SKILLS = {
  rifle: [{ logicEventId: 'projectile', summonedEntityItemId: 'bolt' }],
  mirror: [{ logicEventId: 'doppelganger' }],
};
const STATS = {
  raider: { effect: 1, resistance: 10 },
  rifle: { effect: 8, intelligence: 2 },
  mirror: { effect: 5 },
  bolt: { effect: 3, range: 5 },
};
const { progressionRules, skillRules, maxChance } = CYBERIA_INSTANCE_CONF_DEFAULTS;
const world = (defaults, rules = {}) => ({
  defaults,
  itemTypeOf: (itemId) => TYPES[itemId] ?? '',
  skillsOf: (itemId) => SKILLS[itemId] ?? [],
  statsOf: (itemId) => STATS[itemId],
  rules: { progressionRules, skillRules, maxChance, ...rules },
});
const bot = (itemIds) => ({ entityType: 'bot', itemIds });

describe('the combat readiness of a bot', () => {
  it('fights with the projectile skill of the weapon it wears', () => {
    expect(
      combatReadiness(bot(['raider']), world([{ entityType: 'bot', liveItemIds: ['raider', 'rifle'] }])),
    ).toMatchObject({ problems: [] });
    expect(
      combatReadiness(
        bot(['raider', 'rifle']),
        world([
          { entityType: 'bot', liveItemIds: ['raider'], behavior: 'passive' },
          { entityType: 'bot', liveItemIds: ['raider', 'rifle'], behavior: 'hostile' },
        ]),
      ),
    ).toEqual({
      behavior: 'hostile',
      worn: ['raider', 'rifle'],
      weapons: ['rifle'],
      attacks: [
        { triggerItemId: 'rifle', logicEventId: 'projectile', summonedItemId: 'bolt', damage: 17, chance: 0.85 },
      ],
      weaponStats: {},
      problems: [],
    });
  });

  it('finds a hostile bot with no weapon, and one whose weapon it only carries', () => {
    expect(
      combatReadiness(bot(['raider']), world([{ entityType: 'bot', liveItemIds: ['raider'], behavior: 'hostile' }]))
        .problems,
    ).toEqual(['no-weapon', 'no-attack']);
    const carried = combatReadiness(
      bot(['raider']),
      world([{ entityType: 'bot', liveItemIds: ['raider'], inventoryItemsIds: ['rifle'] }]),
    );
    expect(carried).toMatchObject({ behavior: 'hostile', worn: ['raider'], problems: ['no-weapon', 'no-attack'] });
  });

  it('finds a hostile bot whose loadout names a weapon no definition gives: misfiled-registry-rifle', () => {
    const elara = combatReadiness(
      bot(['elara-voss-kalu', 'misfiled-registry-rifle']),
      world([{ entityType: 'bot', liveItemIds: ['elara-voss-kalu'], behavior: 'hostile' }]),
    );
    expect(elara).toMatchObject({
      worn: ['elara-voss-kalu', 'misfiled-registry-rifle'],
      weapons: [],
      problems: ['no-weapon', 'no-attack'],
    });
  });

  it('counts no skill that aims at the caster as an attack, and asks nothing of a bot that is not hostile', () => {
    expect(
      combatReadiness(bot(['raider', 'mirror']), world([{ entityType: 'bot', liveItemIds: ['raider', 'mirror'] }]))
        .problems,
    ).toEqual(['no-attack']);
    expect(
      combatReadiness(bot(['sage']), world([{ entityType: 'bot', liveItemIds: ['sage'], behavior: 'passive' }])),
    ).toMatchObject({ behavior: 'passive', problems: [] });
  });
});

describe('the damage capability of a hostile bot', () => {
  const armed = [{ entityType: 'bot', liveItemIds: ['raider', 'rifle'], behavior: 'hostile' }];

  it('finds a weapon outside the weapon bounds, and an attack that never fires', () => {
    const broken = combatReadiness(bot(['raider']), {
      ...world(armed),
      statsOf: (itemId) => (itemId === 'rifle' ? { effect: 0 } : STATS[itemId]),
    });
    expect(broken.problems).toEqual(['invalid-weapon']);
    expect(broken.weaponStats).toEqual({ rifle: ['effect 0 is outside 5 to 20'] });
    const jammed = combatReadiness(bot(['raider']), world(armed, { skillRules: { projectileSpawnChance: 0 } }));
    expect(jammed.attacks[0].chance).toBeCloseTo(0.1);
    const sealed = combatReadiness(bot(['raider']), {
      ...world(armed, { skillRules: { projectileSpawnChance: 0 } }),
      statsOf: (itemId) => (itemId === 'rifle' ? { effect: 8 } : STATS[itemId]),
    });
    expect(sealed.problems).toEqual(['no-chance']);
  });

  it('counts the base of the bot at its level in the damage of its projectile', () => {
    const veteran = combatReadiness({ ...bot(['raider']), level: 5 }, world(armed));
    expect(veteran.attacks[0].damage).toBe(25);
  });
});

describe('elara-voss-kalu of the amethyst saga', () => {
  const TYPES_OF = {
    'elara-voss-kalu': 'skin',
    'violet-spore-gland': 'weapon',
    'biometric-masking-array': 'skill',
  };
  const elara = (liveItemIds) => ({
    defaults: [{ entityType: 'bot', liveItemIds, behavior: 'hostile', dropItemIds: ['violet-node-core'] }],
    itemTypeOf: (itemId) => TYPES_OF[itemId] ?? '',
    skillsOf: (itemId) =>
      itemId === 'violet-spore-gland'
        ? [{ logicEventId: 'projectile', summonedEntityItemId: 'biometric-masking-array' }]
        : [],
    statsOf: (itemId) =>
      ({
        'elara-voss-kalu': { effect: 1, resistance: 18, agility: 10 },
        'violet-spore-gland': { effect: 6, range: 3, intelligence: 3, utility: 2 },
        'biometric-masking-array': { effect: 6, resistance: 5, agility: 5, range: 5, intelligence: 10 },
      })[itemId],
    rules: { progressionRules, skillRules, maxChance },
  });

  it('cannot fight wearing only its skin', () => {
    expect(combatReadiness(bot(['elara-voss-kalu']), elara(['elara-voss-kalu'])).problems).toEqual([
      'no-weapon',
      'no-attack',
    ]);
  });

  it('fights with the spore burst of the gland its loadout wears', () => {
    const ready = combatReadiness(
      bot(['elara-voss-kalu', 'violet-spore-gland']),
      elara(['elara-voss-kalu', 'violet-spore-gland']),
    );
    expect(ready).toMatchObject({
      behavior: 'hostile',
      worn: ['elara-voss-kalu', 'violet-spore-gland'],
      weapons: ['violet-spore-gland'],
      problems: [],
    });
    expect(ready.attacks).toEqual([
      {
        triggerItemId: 'violet-spore-gland',
        logicEventId: 'projectile',
        summonedItemId: 'biometric-masking-array',
        damage: 18,
        chance: 0.9,
      },
    ]);
  });
});
