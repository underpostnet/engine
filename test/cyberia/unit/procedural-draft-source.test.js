import { describe, expect, it } from 'vitest';
import {
  generateSpriteVariant,
  prepareSpriteBatch,
  spriteParameters,
} from '../../../src/projects/cyberia/procedural/generators/sprite/generator.js';
import { resolveProceduralContext } from '../../../src/projects/cyberia/procedural/context.js';
import { candidatePalette } from '../../../src/projects/cyberia/procedural/palettes/resolver.js';
import { specSource } from '../../../src/projects/cyberia/procedural/source.js';
import { compatibilityProblems, resolveTemplate } from '../../../src/projects/cyberia/procedural/templates.js';
import { SKIN_DEFAULT_PROFILE as profile } from '../../../src/projects/cyberia/procedural/profiles/registry.js';
import { framesByDirection } from '../../../src/client/components/objectlayer-studio/RenderSource.js';
import { SKIN_TEMPLATE } from '../support/procedural-content.js';

// A saga item has a draft definition and no stored one until its publication. Its generation reads
// the draft the spec holds, so the Genesis Template draws it with no store read.
const template = resolveTemplate(SKIN_TEMPLATE);
const AMETHYST_SKINS = [
  'drifter',
  'elara-voss-kalu',
  'fragmentation',
  'jiro-samsara-lin',
  'knot-node-terminal',
  'survivor',
  'thon-zheng',
  'vossen-khyber',
];
const draftOf = (itemId) => ({
  itemId,
  cid: `draft-${itemId}`,
  draft: { item: { id: itemId, type: 'skin', description: `The skin of ${itemId}`, activable: true }, stats: {} },
});
const unstored = {
  ObjectLayer: {
    findByCid: () => {
      throw new Error('a draft source reads no stored definition');
    },
  },
};

describe('the source of a spec entry', () => {
  it('is the draft definition the entry holds, with no render and no store read', async () => {
    const entry = draftOf('thon-zheng');
    expect(await specSource(unstored, entry)).toEqual({ cid: entry.cid, data: entry.draft, renderSource: null });
  });

  it('is the stored definition of its cid for an entry that holds no draft', async () => {
    const stored = { cid: 'bafkrei-stored', data: { item: { id: 'drifter', type: 'skin' }, stats: { effect: 1 } } };
    const models = {
      ObjectLayer: { findByCid: (cid) => ({ lean: async () => (cid === stored.cid ? stored : null) }) },
      ObjectLayerRenderFrames: { findOne: () => ({ lean: async () => null }) },
    };
    expect(await specSource(models, { itemId: 'drifter', cid: stored.cid })).toEqual({
      cid: stored.cid,
      data: stored.data,
      renderSource: null,
    });
    await expect(specSource(models, { itemId: 'drifter', cid: 'bafkrei-other' })).rejects.toMatchObject({
      status: 404,
    });
  });
});

describe('the humanoid skin template on a drafted skin', { timeout: 30_000 }, () => {
  it.each(AMETHYST_SKINS)('draws a valid render of %s from its draft definition', async (itemId) => {
    const source = await specSource(unstored, draftOf(itemId));
    const batch = prepareSpriteBatch(resolveProceduralContext({ source, template, profile, origin: 'template' }));
    const variant = generateSpriteVariant(batch, {
      itemId,
      seed: 7,
      parameters: spriteParameters({ variation: 0.6 }, profile),
      palette: candidatePalette(template),
    });
    expect(compatibilityProblems(template, variant.renderSource, 'skin')).toEqual([]);
    const frames = framesByDirection(variant.renderSource);
    expect(Object.values(frames).some((list) => list.length > 0)).toBe(true);
  });
});
