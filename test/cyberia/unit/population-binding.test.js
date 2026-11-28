import { describe, expect, it } from 'vitest';
import { bindingProblem } from '../../../src/projects/cyberia/procedural/population/population.js';

// misfiled-registry-rifle: a weapon the saga revision added, which the catalog does not bind yet.
const RIFLE = { itemId: 'misfiled-registry-rifle', previousCid: 'bafkrei-draft' };

describe('the binding an asset of a population publication replaces', () => {
  it('passes when its item runs the definition the asset read', () => {
    expect(bindingProblem({ itemId: 'knot', previousCid: 'bafkrei-bound' }, 'bafkrei-bound', '', false)).toBe('');
    expect(bindingProblem({ itemId: 'knot', previousCid: '' }, '', '', false)).toBe('');
  });

  it('takes the draft of the saga as bound in the audit of a run, before the saga publication stores it', () => {
    expect(bindingProblem(RIFLE, '', 'bafkrei-draft', true)).toBe('');
  });

  it('says the saga publication stores the draft first when the population publishes on its own', () => {
    expect(bindingProblem(RIFLE, '', 'bafkrei-draft', false)).toBe(
      'misfiled-registry-rifle runs no definition yet: the saga publication stores its draft bafkrei-draft first',
    );
  });

  it('names another binding the item moved to, draft or not', () => {
    expect(bindingProblem(RIFLE, 'bafkrei-other', 'bafkrei-draft', true)).toBe(
      "'misfiled-registry-rifle' runs bafkrei-other, not bafkrei-draft",
    );
    expect(bindingProblem({ itemId: 'knot', previousCid: 'bafkrei-old' }, '', '', true)).toBe(
      "'knot' runs no definition, not bafkrei-old",
    );
  });
});
