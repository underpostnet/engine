import { describe, expect, it } from 'vitest';
import { findingOwnership } from '../../../src/projects/cyberia/saga/saga-report.js';
import { repairsOf } from '../../../src/projects/cyberia/saga/saga-auto-run-planner.js';

// The finding of revision 7 of amethyst-strata-expansion: its own action names a market no source holds.
const marketFinding = {
  key: 'semantic:action.interact-thon-zheng',
  gate: 'metadata',
  level: 'error',
  remedy: 'broken',
  subject: 'action.interact-thon-zheng',
  definition: 'action.interact-thon-zheng',
  message: 'market.market names unknown definition market.amethyst-strata-exchange',
  reference: { id: 'market.amethyst-strata-exchange', kind: 'market', foundationOnly: true },
  link: { view: 'package', path: ['definitions', 3, 'market', 'market'] },
};
const foundation = new Set(['market', 'economy', 'biome', 'weapon']);

describe('the owner of a saga finding', () => {
  it('gives the package a reference to a foundation kind the foundation holds, with the foundation as context', () => {
    expect(findingOwnership(marketFinding, { world: false, foundation })).toEqual({
      findingId: expect.stringMatching(/^[0-9a-f]{16}$/),
      ownerDomain: 'saga-package',
      repairScope: 'definition',
      requiredContext: [{ name: 'foundation', available: true }],
      repairableByMetadata: true,
    });
  });

  it('needs the foundation context on a host with no artifact, and repairs nothing then', () => {
    expect(findingOwnership(marketFinding, { world: false, foundation: null })).toMatchObject({
      ownerDomain: 'foundation',
      repairScope: 'none',
      requiredContext: [{ name: 'foundation', available: false }],
      repairableByMetadata: false,
    });
  });

  it('gives the foundation a reference to a kind it defines none of', () => {
    expect(findingOwnership(marketFinding, { world: false, foundation: new Set(['biome']) })).toMatchObject({
      ownerDomain: 'foundation',
      repairableByMetadata: false,
    });
  });

  // The blockers of revision 1 of amethyst-strata-expansion: the economy standard refuses saga items.
  const economyRow = {
    key: 'economy:interact-thon-zheng:buyback:composite-bark-plating',
    gate: 'economy',
    level: 'error',
    remedy: 'decide',
    subject: 'interact-thon-zheng',
    definition: 'action.interact-thon-zheng',
    draft: 'economy:standard',
    message:
      'World amethyst-strata-expansion (economy standard), buyback of composite-bark-plating: the economy refuses buyback of this item',
  };

  it('keeps a world document with its owner, and lets Repair with AI draft it', () => {
    expect(findingOwnership(economyRow, { world: true, foundation })).toMatchObject({
      ownerDomain: 'economy',
      repairScope: 'world-draft',
      requiredContext: [{ name: 'world', available: true }],
      repairableByMetadata: true,
    });
    expect(
      findingOwnership({ ...economyRow, draft: 'market:frontier-exchange' }, { world: true, foundation }),
    ).toMatchObject({ ownerDomain: 'market', repairableByMetadata: true });
  });

  it('repairs no world document of a candidate that compiles into no world', () => {
    expect(findingOwnership(economyRow, { world: false, foundation })).toMatchObject({
      ownerDomain: 'economy',
      repairScope: 'none',
      requiredContext: [{ name: 'world', available: false }],
      repairableByMetadata: false,
    });
  });

  it('gives each other domain what it owns: the item catalog, the Procedural Engine, the package editor', () => {
    const scope = { world: true, foundation };
    const base = { key: 'k', level: 'error', message: 'm', definition: 'resource.sap' };
    expect(findingOwnership({ ...base, gate: 'economy', owner: 'item-catalog' }, scope).ownerDomain).toBe(
      'item-catalog',
    );
    expect(findingOwnership({ ...base, gate: 'input', remedy: 'prepare' }, scope).ownerDomain).toBe('item-catalog');
    expect(findingOwnership({ ...base, gate: 'visual' }, scope).ownerDomain).toBe('procedural');
    const unnamed = findingOwnership(
      { key: 'semantic:package', gate: 'metadata', level: 'error', message: 'm' },
      scope,
    );
    expect(unnamed).toMatchObject({ ownerDomain: 'saga-package', repairableByMetadata: false });
  });

  it('names a finding by its row and message: a new message is a new finding', () => {
    const scope = { world: false, foundation };
    const id = findingOwnership(marketFinding, scope).findingId;
    expect(findingOwnership({ ...marketFinding }, scope).findingId).toBe(id);
    expect(
      findingOwnership({ ...marketFinding, message: 'market.market names unknown definition market.x' }, scope),
    ).not.toMatchObject({ findingId: id });
  });

  it('asks Repair with AI for what it takes, with the world document a draft of which may clear it', () => {
    const rows = [
      { ...marketFinding, ...findingOwnership(marketFinding, { world: true, foundation }) },
      {
        ...marketFinding,
        key: 'x',
        ...findingOwnership({ ...marketFinding, key: 'x' }, { world: true, foundation: null }),
      },
      { ...economyRow, ...findingOwnership(economyRow, { world: true, foundation }) },
    ];
    expect(repairsOf({ rows })).toEqual([
      {
        target: 'action.interact-thon-zheng',
        problem: `action.interact-thon-zheng: ${marketFinding.message}`,
        findingId: rows[0].findingId,
      },
      {
        target: 'action.interact-thon-zheng',
        problem: `interact-thon-zheng: ${economyRow.message}`,
        findingId: rows[2].findingId,
        document: 'economy:standard',
      },
    ]);
  });
});
