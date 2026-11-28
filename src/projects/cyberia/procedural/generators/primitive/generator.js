/**
 * The primitive fallback: the universal minimum render of a map item that no generator and no
 * Genesis Template draws. It draws one of five geometric shapes in one solid color, as one idle frame
 * facing down (direction `08`), with no animation. The background is transparent, or a contrasting
 * ground where the render contract of the item type allows no clear cell; the ground fills the edges,
 * so an opaque tile repeats without a seam. The semantics of the item (its id, type, description,
 * activable flag and stats) pass through as they are given: the fallback adds none.
 *
 * The identity of a fallback is the item id and {@link PRIMITIVE_VERSION}: a retry, a replan, a restart
 * and another population give the same shape and color while the content stays the same. The color
 * comes from the item's own foundation palettes, else from its biome palettes, else from the global
 * palette catalog of the content, else from the seed. Pure functions: the caller reads the content.
 *
 * @module src/projects/cyberia/procedural/generators/primitive/generator.js
 */
import {
  hexToRgba,
  sourceFromDirectionFrames,
} from '../../../../../client/components/objectlayer-studio/RenderSource.js';
import { fromOklch, oklabDistance, toOklch } from '../../core/oklab.js';
import { deriveSeed } from '../../core/seed.js';

/**
 * The version of the fallback algorithm: a change of the shapes, the colors or the canvas is a new version.
 * @constant {number}
 */
export const PRIMITIVE_VERSION = 1;

/**
 * The shapes the fallback draws, in a fixed order: the seed picks one.
 * @constant {ReadonlyArray<string>}
 */
export const PRIMITIVE_SHAPES = Object.freeze(['square', 'circle', 'triangle', 'diamond', 'hexagon']);

/** The cells of the canvas, across and down. */
export const PRIMITIVE_SIZE = 24;
/** The duration of the one frame. */
const FRAME_DURATION_MS = 500;
/** The empty cells between the shape and the edge of the canvas. */
const MARGIN = 3;
/** The least OKLab distance between the shape and its ground. */
const MIN_CONTRAST = 0.2;
const CLEAR = Object.freeze([0, 0, 0, 0]);

const center = (PRIMITIVE_SIZE - 1) / 2;
const radius = PRIMITIVE_SIZE / 2 - MARGIN;
const inside = (x, y) => x >= MARGIN && y >= MARGIN && x < PRIMITIVE_SIZE - MARGIN && y < PRIMITIVE_SIZE - MARGIN;

/** Whether a cell is inside each shape. */
const COVERS = Object.freeze({
  square: inside,
  circle: (x, y) => (x - center) ** 2 + (y - center) ** 2 <= radius ** 2,
  triangle: (x, y) =>
    inside(x, y) && Math.abs(x - center) <= ((y - MARGIN + 1) / (PRIMITIVE_SIZE - 2 * MARGIN)) * radius,
  diamond: (x, y) => Math.abs(x - center) + Math.abs(y - center) <= radius,
  hexagon: (x, y) =>
    Math.abs(y - center) <= (radius * Math.sqrt(3)) / 2 &&
    Math.sqrt(3) * Math.abs(x - center) + Math.abs(y - center) <= Math.sqrt(3) * radius,
});

const toHex = (rgb) => `#${rgb.map((value) => value.toString(16).padStart(2, '0')).join('')}`;
const contrast = (left, right) => oklabDistance(hexToRgba(left), hexToRgba(right));
const shifted = (hex, lightness) => {
  const [, chroma, hue] = toOklch(hexToRgba(hex).slice(0, 3));
  return toHex(fromOklch([lightness, chroma * 0.8, hue]));
};
const roleColors = (palettes, roles) =>
  palettes.flatMap((palette) => roles.flatMap((role) => [palette.roles?.[role] ?? []].flat()));

/**
 * The color sources of a fallback, in order of preference, each with its fill colors and grounds.
 * @param {Object|null} artDirection - The art direction of the item: its `palettes` by `group`.
 * @param {Object[]} catalog - The global palettes of the content.
 */
function colorSources(artDirection, catalog) {
  const own = (group) => (artDirection?.palettes ?? []).filter((palette) => palette.group === group);
  const item = own('foundation');
  const biome = own('biome');
  return [
    { id: 'item', fills: roleColors(item, ['base']), grounds: roleColors(item, ['base', 'shadow', 'outline']) },
    { id: 'biome', fills: roleColors(biome, ['base']), grounds: roleColors(biome, ['shadow', 'outline']) },
    { id: 'catalog', fills: roleColors(catalog, ['primary']), grounds: roleColors(catalog, ['outline']) },
  ];
}

/**
 * The colors of a fallback: the fill from the first source that gives one, picked by the seed, and
 * the first ground that contrasts with it, else a darker or a lighter tone of the fill.
 * @param {Object} params
 * @param {number} params.seed
 * @param {Object|null} [params.artDirection] - {@link colorSources}.
 * @param {Object[]} [params.catalog] - The global palettes of the content.
 * @returns {{color:string,background:string,colorSource:'item'|'biome'|'catalog'|'seed'}} `#rrggbb` colors.
 */
export function primitiveColors({ seed, artDirection = null, catalog = [] }) {
  const source = colorSources(artDirection, catalog).find(({ fills }) => fills.length > 0);
  const color = source
    ? source.fills[seed % source.fills.length].slice(0, 7)
    : toHex(fromOklch([0.7, 0.13, (seed % 360) / 360]));
  const [lightness] = toOklch(hexToRgba(color).slice(0, 3));
  const tones = [shifted(color, lightness * 0.45), shifted(color, Math.min(1, lightness + 0.45))];
  const grounds = [...(source?.grounds ?? []).map((hex) => hex.slice(0, 7)), ...tones];
  const background =
    grounds.find((ground) => contrast(color, ground) >= MIN_CONTRAST) ??
    tones.reduce((best, tone) => (contrast(color, tone) > contrast(color, best) ? tone : best));
  return { color, background, colorSource: source?.id ?? 'seed' };
}

/**
 * The primitive of an item: its shape and colors, the same for the same item id, version and content.
 * @param {Object} params
 * @param {string} params.itemId
 * @param {Object|null} [params.artDirection] - See {@link primitiveColors}.
 * @param {Object[]} [params.catalog] - See {@link primitiveColors}.
 * @returns {{version:number,seed:number,shape:string,color:string,background:string,colorSource:string}}
 */
export function primitiveOf({ itemId, artDirection = null, catalog = [] }) {
  const seed = deriveSeed(PRIMITIVE_VERSION, 'primitive', itemId);
  return {
    version: PRIMITIVE_VERSION,
    seed,
    shape: PRIMITIVE_SHAPES[seed % PRIMITIVE_SHAPES.length],
    ...primitiveColors({ seed: seed >>> 3, artDirection, catalog }),
  };
}

/**
 * Draws a primitive: the shape in its color over a clear canvas, or over its ground when `opaque`.
 * One frame, direction `08`.
 * @param {Object} params
 * @param {Object} params.data - The semantics of the item: `item` and `stats`, kept as they are.
 * @param {{shape:string,color:string,background:string}} params.primitive - {@link primitiveOf}.
 * @param {boolean} [params.opaque] - Every cell takes a color.
 * @returns {{data:Object,renderSource:Object}} The form a generator result takes.
 * @throws {RangeError} For a shape the fallback does not draw.
 */
export function drawPrimitive({ data, primitive, opaque = false }) {
  const covers = COVERS[primitive.shape];
  if (!covers)
    throw new RangeError(`The primitive fallback draws ${PRIMITIVE_SHAPES.join(', ')}, not ${primitive.shape}`);
  const fill = hexToRgba(primitive.color);
  const ground = opaque ? hexToRgba(primitive.background) : CLEAR;
  const frame = Array.from({ length: PRIMITIVE_SIZE }, (_, y) =>
    Array.from({ length: PRIMITIVE_SIZE }, (_, x) => (covers(x, y) ? fill : ground).slice()),
  );
  return {
    data: { item: { ...data.item }, stats: { ...data.stats } },
    renderSource: sourceFromDirectionFrames({ framesByCode: { '08': [frame] }, frameDurationMs: FRAME_DURATION_MS }),
  };
}
