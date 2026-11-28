import { describe, expect, it } from 'vitest';
import {
  framesByDirection,
  hexToRgba,
  minimumRenderProblems,
  sourceFromDirectionFrames,
} from '../../../src/client/components/objectlayer-studio/RenderSource.js';
import {
  mutationArtwork,
  mutationReferences,
  pickReference,
} from '../../../src/projects/cyberia/procedural/fallback.js';

// The item-type reference mutation: the live references an item mutates, the one a seed picks, and the
// artwork it draws from the frames of that reference.

const CLEAR = [0, 0, 0, 0];
/** A 10 × 10 frame: a dark ring around a light disc, shifted by `dx` cells. */
const frame = (dx = 0) =>
  Array.from({ length: 10 }, (_, y) =>
    Array.from({ length: 10 }, (_, x) => {
      const distance = Math.hypot(x - 4.5 - dx, y - 4.5);
      if (distance > 4) return CLEAR.slice();
      return distance > 3 ? [20, 20, 30, 255] : [200, 180, 90, 255];
    }),
  );
const source = sourceFromDirectionFrames({
  framesByCode: { '08': [frame(), frame(0.5)], 18: [frame()] },
  frameDurationMs: 120,
});
const roles = { outline: ['#101820'], shadow: ['#2c3e50'], base: ['#3f7f5f'], highlight: ['#a8e6cf'] };
const data = {
  item: { id: 'veinwood', type: 'static', description: 'A trunk.', activable: false },
  stats: { effect: 0, resistance: 3, agility: 0, range: 0, intelligence: 0, utility: 1 },
};
const draw = (seed) => mutationArtwork({ data, source, roles, seed, referenceId: 'amethyst-tree-alpha' });

describe('the item-type reference mutation', () => {
  it('mutates the references of its type other than itself, only when their frames add up to more than one', () => {
    const pool = [
      { itemId: 'rust-boulder', cid: 'bafk-boulder', frames: 1 },
      { itemId: 'veinwood', cid: 'bafk-veinwood', frames: 6 },
    ];
    expect(mutationReferences(pool, 'veinwood')).toEqual([]);
    expect(mutationReferences([...pool, { itemId: 'array-wall', cid: 'bafk-wall', frames: 1 }], 'veinwood')).toEqual([
      pool[0],
      { itemId: 'array-wall', cid: 'bafk-wall', frames: 1 },
    ]);
    expect(mutationReferences(pool, 'goldcrown')).toEqual(pool);
    expect(mutationReferences(undefined, 'goldcrown')).toEqual([]);
  });

  it('picks a reference by its seed, each weighted by its frames', () => {
    const references = [
      { itemId: 'card-tin', frames: 1 },
      { itemId: 'kaneki', frames: 3 },
    ];
    const picks = [0, 1, 2, 3].map((seed) => pickReference(references, seed).itemId);
    expect(picks).toEqual(['card-tin', 'kaneki', 'kaneki', 'kaneki']);
    expect(pickReference(references, 4_000_000_001).itemId).toBe(pickReference(references, 4_000_000_001).itemId);
  });

  it('keeps the semantics of the item and the directions, frames, canvas and duration of the reference', () => {
    const { artwork, frames, accepted, rejected } = draw(7);
    expect(artwork.data).toEqual(data);
    expect(artwork.data).not.toBe(data);
    const drawn = framesByDirection(artwork.renderSource);
    const given = framesByDirection(source);
    expect(Object.fromEntries(Object.entries(drawn).map(([code, list]) => [code, list.length]))).toEqual(
      Object.fromEntries(Object.entries(given).map(([code, list]) => [code, list.length])),
    );
    expect([artwork.renderSource.width, artwork.renderSource.height]).toEqual([source.width, source.height]);
    expect(artwork.renderSource.frameDurationMs).toBe(120);
    expect(frames).toBe(3);
    expect(accepted + rejected).toBeGreaterThan(0);
    expect(minimumRenderProblems(artwork.renderSource)).toEqual([]);
  });

  it('draws every opaque cell in a color of the palette, and draws the same artwork for the same seed', () => {
    const palette = new Set(
      Object.values(roles)
        .flat()
        .map((hex) => hexToRgba(hex).slice(0, 3).join()),
    );
    const { artwork } = draw(7);
    for (const list of Object.values(framesByDirection(artwork.renderSource)))
      for (const cells of list)
        for (const cell of cells.flat()) if (cell[3] > 0) expect(palette.has(cell.slice(0, 3).join())).toBe(true);
    expect(draw(7).artwork.renderSource).toEqual(artwork.renderSource);
  });
});
