import { describe, it, expect } from 'vitest';
import {
  PRIMITIVE_SHAPES,
  PRIMITIVE_SIZE,
  PRIMITIVE_VERSION,
  drawPrimitive,
  primitiveColors,
  primitiveOf,
} from '../../../src/projects/cyberia/procedural/generators/primitive/generator.js';
import { renderContractProblems } from '../../../src/projects/cyberia/procedural/generator-registry.js';
import { oklabDistance } from '../../../src/projects/cyberia/procedural/core/oklab.js';
import {
  framesByDirection,
  hexToRgba,
  minimumRenderProblems,
} from '../../../src/client/components/objectlayer-studio/RenderSource.js';
import { ENTITY_TYPE_TO_ITEM_TYPES } from '../../../src/client/components/cyberia/SharedDefaultsCyberia.js';

/** Every item type an entity of a map draws. */
const MAP_ITEM_TYPES = [...new Set(Object.values(ENTITY_TYPE_TO_ITEM_TYPES).flat())];
const semantics = (type) => ({
  item: { id: `sample-${type}`, type, description: 'A sample.', activable: type === 'skill' },
  stats: { effect: 0, resistance: 3, agility: 0, range: 0, intelligence: 0, utility: 1 },
});
const artDirection = {
  palettes: [
    { id: 'tree.veinwood', group: 'foundation', roles: { base: ['#0b6f1f', '#6f3a0b', '#671b93'] } },
    { id: 'biome.violet', group: 'biome', roles: { base: ['#2f5a34'], shadow: ['#1c3620'], outline: ['#120d1c'] } },
  ],
};
const catalog = [{ id: 'natural-deep', roles: { primary: '#2f4a5e', outline: '#14110f' } }];
const contrast = (left, right) => oklabDistance(hexToRgba(left), hexToRgba(right));

/** The fallback a run stores for a type: clear, else opaque where the type contract refuses a clear cell. */
const fallbackOf = (type, primitive) => {
  const clear = drawPrimitive({ data: semantics(type), primitive });
  return renderContractProblems(type, clear.renderSource).length > 0
    ? drawPrimitive({ data: semantics(type), primitive, opaque: true })
    : clear;
};

describe('the identity of a primitive fallback', () => {
  it('is the item id and the algorithm version: the same answer every time, any population or run', () => {
    const first = primitiveOf({ itemId: 'veinwood', artDirection, catalog });
    expect(first).toEqual(primitiveOf({ itemId: 'veinwood', artDirection, catalog }));
    expect(first).toMatchObject({ version: PRIMITIVE_VERSION, seed: expect.any(Number) });
    expect(primitiveOf({ itemId: 'emberroot', artDirection, catalog }).seed).not.toBe(first.seed);
  });

  it('spreads the five shapes over items', () => {
    expect(PRIMITIVE_SHAPES).toEqual(['square', 'circle', 'triangle', 'diamond', 'hexagon']);
    const shapes = new Set(Array.from({ length: 80 }, (_, at) => primitiveOf({ itemId: `item-${at}` }).shape));
    expect([...shapes].sort()).toEqual([...PRIMITIVE_SHAPES].sort());
  });
});

describe('the colors of a primitive fallback', () => {
  it('prefer the item palettes, then its biome, then the global catalog, then the seed', () => {
    const item = primitiveColors({ seed: 4, artDirection, catalog });
    expect(item.colorSource).toBe('item');
    expect(artDirection.palettes[0].roles.base).toContain(item.color);
    const biome = primitiveColors({ seed: 4, artDirection: { palettes: [artDirection.palettes[1]] }, catalog });
    expect(biome).toMatchObject({ colorSource: 'biome', color: '#2f5a34' });
    expect(primitiveColors({ seed: 4, catalog })).toMatchObject({ colorSource: 'catalog', color: '#2f4a5e' });
    expect(primitiveColors({ seed: 4 })).toMatchObject({
      colorSource: 'seed',
      color: expect.stringMatching(/^#[0-9a-f]{6}$/),
    });
  });

  it('give the shape a ground it reads against', () => {
    for (let seed = 0; seed < 40; seed++)
      for (const source of [{ artDirection, catalog }, { catalog }, {}]) {
        const { color, background } = primitiveColors({ seed, ...source });
        expect(contrast(color, background)).toBeGreaterThanOrEqual(0.2);
      }
  });
});

describe('the render of a primitive fallback', () => {
  it('is one idle frame facing down, with no animation, and keeps the semantics as given', () => {
    const data = semantics('static');
    const { data: drawn, renderSource } = drawPrimitive({
      data,
      primitive: { shape: 'circle', color: '#9a5fd0', background: '#2a1640' },
    });
    expect(drawn).toEqual(data);
    expect(drawn).not.toBe(data);
    const frames = framesByDirection(renderSource);
    expect(frames['08']).toHaveLength(1);
    expect(Object.entries(frames).filter(([code, list]) => code !== '08' && list.length > 0)).toEqual([]);
    expect([renderSource.width, renderSource.height]).toEqual([PRIMITIVE_SIZE, PRIMITIVE_SIZE]);
    expect(renderSource.frameDurationMs).toBeGreaterThan(0);
    const colors = new Set(frames['08'][0].flat().map((rgba) => rgba.join(',')));
    expect(colors).toEqual(new Set([[0, 0, 0, 0].join(','), hexToRgba('#9a5fd0').join(',')]));
  });

  it('meets the minimum render contract and the contract of every map item type, in every shape', () => {
    expect(MAP_ITEM_TYPES).toEqual(expect.arrayContaining(['static', 'floor', 'portal', 'obstacle', 'skin', 'coin']));
    for (const type of MAP_ITEM_TYPES)
      for (const shape of PRIMITIVE_SHAPES) {
        const { data, renderSource } = fallbackOf(type, { shape, color: '#9a5fd0', background: '#2a1640' });
        expect(minimumRenderProblems(renderSource), `${type} ${shape}`).toEqual([]);
        expect(renderContractProblems(type, renderSource), `${type} ${shape}`).toEqual([]);
        expect(data).toEqual(semantics(type));
      }
  });

  it('draws a floor opaque, with its ground on every edge, so the tile repeats without a seam', () => {
    for (const shape of PRIMITIVE_SHAPES) {
      const { renderSource } = fallbackOf('floor', { shape, color: '#9a5fd0', background: '#2a1640' });
      const [frame] = framesByDirection(renderSource)['08'];
      const ground = hexToRgba('#2a1640').join(',');
      const edges = [...frame[0], ...frame.at(-1), ...frame.map((row) => row[0]), ...frame.map((row) => row.at(-1))];
      expect(new Set(edges.map((rgba) => rgba.join(',')))).toEqual(new Set([ground]));
      expect(frame.flat().every((rgba) => rgba[3] === 255)).toBe(true);
    }
  });

  it('refuses a shape it does not draw', () => {
    expect(() =>
      drawPrimitive({
        data: semantics('static'),
        primitive: { shape: 'star', color: '#ffffff', background: '#000000' },
      }),
    ).toThrow(RangeError);
  });
});
