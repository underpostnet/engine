import { describe, expect, it } from 'vitest';
import { documentChanged, mergeConf } from '../../../src/projects/cyberia/procedural/population/working-graph.js';

// The amethyst-strata-expansion case: a map population drafted a new obstacle row, then the saga import added
// the hostile elara-voss-kalu bot row to the stored conf.
const STORED = ['6a5979c02e1dbf5a3a3086f3', '6a428562fad4aceeacd9e681'];
const IMPORTED = '6b06cc3d712d1414c24b7deb';
const DRAFTED = 'draft:d34f959d-837c-4172-8416-e86959e83ffb';
const conf = (entityDefaults, economyCode = 'standard', aoiRadius = 15) => ({ aoiRadius, economyCode, entityDefaults });

describe('the conf an instance draft writes over the conf stored now', () => {
  it('keeps a reference another writer added after the draft, and the draft addition', () => {
    const { conf: merged, conflicts } = mergeConf(
      conf(STORED),
      conf([...STORED, DRAFTED]),
      conf([...STORED, IMPORTED], 'amethyst-strata-expansion'),
    );
    expect(conflicts).toEqual([]);
    expect(merged).toEqual(conf([...STORED, DRAFTED, IMPORTED], 'amethyst-strata-expansion'));
  });

  it('drops a reference the store dropped, and keeps a removal and the order of the draft', () => {
    const [first, second] = STORED;
    const variant = 'variant:1c4f0b9e-2d7a-4c1e-9a55-0d3b8f7e6a21';
    expect(mergeConf(conf([first, second]), conf([variant, second]), conf([second])).conf.entityDefaults).toEqual([
      variant,
      second,
    ]);
    expect(
      mergeConf(conf([first, second]), conf([second]), conf([first, second, IMPORTED])).conf.entityDefaults,
    ).toEqual([second, IMPORTED]);
  });

  it('names a scalar both changed to different values, and takes each other change', () => {
    expect(mergeConf(conf(STORED), conf(STORED, 'frontier'), conf(STORED, 'coastal')).conflicts).toEqual([
      { field: 'economyCode', base: 'standard', draft: 'frontier', stored: 'coastal' },
    ]);
    expect(mergeConf(conf(STORED), conf(STORED, 'frontier'), conf(STORED, 'frontier')).conflicts).toEqual([]);
    expect(mergeConf(conf(STORED), conf(STORED, 'standard', 20), conf(STORED, 'coastal'))).toEqual({
      conf: conf(STORED, 'coastal', 20),
      conflicts: [],
    });
  });

  it('writes the draft of a new instance as it is', () => {
    expect(mergeConf(null, conf([DRAFTED]), conf(STORED))).toEqual({ conf: conf([DRAFTED]), conflicts: [] });
  });
});

describe('whether an instance draft changes its document', () => {
  const document = { name: 'Amethyst', cyberiaMapCodes: ['athel-ferrum-outpost'] };

  it('is false for a draft that changes only the conf', () => {
    expect(documentChanged({ base: { document, conf: conf(STORED) }, document: { ...document } })).toBe(false);
  });

  it('is true for a changed field and for a new instance', () => {
    expect(documentChanged({ base: { document, conf: conf(STORED) }, document: { ...document, name: 'Other' } })).toBe(
      true,
    );
    expect(documentChanged({ base: null, document })).toBe(true);
  });
});
