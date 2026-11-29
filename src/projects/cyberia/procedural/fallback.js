/**
 * The fallback render of one item no generator and no Genesis Template draws, under the semantics the
 * item already has ({@link itemSemantics}), by the first strategy that draws it:
 *
 * 1. `mutate-item-type-ref` ({@link referenceMutation}): the frames of a live definition of the same
 *    item type, in a palette of the content and with a seeded contour mutation, as the Studio imports
 *    frames with Mutate ({@link transformImportedFrames}). It needs more than one live frame of the
 *    type ({@link mutationReferences}).
 * 2. `primitive-fallback` ({@link primitiveFallback}): the universal minimum render ({@link drawPrimitive}).
 *    The background is clear, or opaque when the render contract of the item type refuses a clear cell.
 *
 * The caller stores the artwork as a draft; the stored revision must meet the minimum render contract
 * ({@link storedRenderProblems}) and its atlas must resolve through the render path the game client
 * reads. The same item, content and version give the same CID.
 *
 * A map population gives it to a target; the Saga Engine gives it to an item no map places.
 *
 * @module src/projects/cyberia/procedural/fallback.js
 * @namespace CyberiaProceduralFallback
 */
import { AtlasSpriteSheetService } from '../../../api/atlas-sprite-sheet/atlas-sprite-sheet.service.js';
import { CyberiaObjectLayerProfile } from '../../../client/components/cyberia/ObjectLayerProfileCyberia.js';
import { OBJECT_LAYER_DIRECTIONS } from '../../../client/components/objectlayer-studio/ObjectLayerProtocol.js';
import {
  MINIMUM_RENDER_CONTRACT,
  framesByDirection,
  minimumRenderProblems,
  sourceFromDirectionFrames,
} from '../../../client/components/objectlayer-studio/RenderSource.js';
import { findAllBoundDefinitions, storedRenderProblems } from '../catalog/object-layer-catalog.js';
import { transformImportedFrames } from './core/frame-mutation.js';
import { deriveSeed } from './core/seed.js';
import { requestError } from './engine.js';
import { renderContractProblems } from './generator-registry.js';
import { drawPrimitive, primitiveOf } from './generators/primitive/generator.js';
import { paletteCatalog, randomPalette } from './palettes/catalog.js';
import { artDirectionOf, itemSemantics } from './source.js';
import { importRoles } from './spec.js';

/**
 * The version of the reference mutation: a change of how it draws is a new version.
 * @constant {number}
 * @memberof CyberiaProceduralFallback
 */
export const MUTATION_VERSION = 1;

/** The contour mutation factor of a reference mutation, 0 to 1, as the Studio import takes it. */
const MUTATION_FACTOR = 0.5;

/** The frames of a stored render: the frames of each direction, which each of its keyframes repeats. */
const FRAME_COUNT = Object.freeze({
  $add: OBJECT_LAYER_DIRECTIONS.map(({ keyframes }) => ({
    $max: keyframes.map((keyframe) => ({ $size: { $ifNull: [`$frames.${keyframe}`, []] } })),
  })),
});

const isClientError = (error) => error?.status >= 400 && error?.status < 500;

/** The global palettes of the served content; none where the host holds no content. */
const globalPalettes = () => {
  try {
    return paletteCatalog().palettes;
  } catch {
    return [];
  }
};

/** The semantics a fallback render draws under: those of the item, inside the stat contract. */
async function fallbackSemantics(models, itemId, itemType, drafts) {
  const semantics = await itemSemantics(models, itemId, itemType, drafts);
  if (!semantics)
    throw requestError(
      `No definition, content or ${itemType} baseline gives ${itemId} its semantics: author it in the Object Layer Studio`,
      409,
    );
  try {
    CyberiaObjectLayerProfile.validateStats(semantics.data.stats);
  } catch (error) {
    throw requestError(`The stats of ${itemId} break the stat contract: ${error.message}`, 409);
  }
  return semantics;
}

/** The artwork of a render source under the semantics of an item, as a generator result takes it. */
const artworkOf = ({ data }, renderSource) => ({
  data: { item: { ...data.item }, stats: { ...data.stats } },
  renderSource,
});

const contractProblems = (itemType, { renderSource }) => [
  ...minimumRenderProblems(renderSource),
  ...renderContractProblems(itemType, renderSource),
];

/** Stores the artwork of a fallback render and checks that it draws. Returns its cid. */
async function storeDrawn({ models, itemId, artwork, store, options, label }) {
  const { cid } = await store(artwork);
  const stored = await storedRenderProblems(models, { cid, itemId });
  const atlas = await AtlasSpriteSheetService.renderOf(cid, options).then(
    (render) => (render ? [] : ['its atlas names no render']),
    (error) => [`its atlas does not resolve: ${error.message}`],
  );
  const unrendered = [...stored.problems, ...atlas];
  if (unrendered.length > 0)
    throw requestError(`The ${label} ${cid} of ${itemId} does not draw: ${unrendered.join('; ')}`, 409);
  return cid;
}

/**
 * The references of the live content by item type: each published, unarchived definition the catalog
 * binds that has render frames, with its frame count, in cid order.
 * @param {Object} models - The Object Layer, render frames and catalog models.
 * @param {string[]} itemTypes
 * @returns {Promise<Map<string, Array<{itemId:string, cid:string, frames:number}>>>}
 * @memberof CyberiaProceduralFallback
 */
export async function referencePools(models, itemTypes) {
  const pools = new Map(itemTypes.map((itemType) => [itemType, []]));
  if (itemTypes.length === 0) return pools;
  const definitions = await findAllBoundDefinitions(models, {
    archivedAt: null,
    'data.item.type': { $in: itemTypes },
    'data.render.cid': { $nin: [null, ''] },
  });
  if (definitions.length === 0) return pools;
  const frames = new Map(
    (
      await models.ObjectLayerRenderFrames.aggregate([
        { $match: { objectLayerCid: { $in: definitions.map(({ cid }) => cid) } } },
        { $project: { _id: 0, objectLayerCid: 1, frames: FRAME_COUNT } },
      ])
    ).map(({ objectLayerCid, frames: count }) => [objectLayerCid, count]),
  );
  for (const { cid, data } of definitions.sort((left, right) => (left.cid < right.cid ? -1 : 1)))
    if (frames.get(cid) > 0) pools.get(data.item.type).push({ itemId: data.item.id, cid, frames: frames.get(cid) });
  return pools;
}

/**
 * The references an item mutates: those of its item type other than the item, when their frames add
 * up to more than one. Else none, and the item takes its primitive fallback.
 * @param {Array<{itemId:string, frames:number}>} [pool] - The pool of its item type ({@link referencePools}).
 * @param {string} itemId
 * @returns {Array<{itemId:string, cid:string, frames:number}>}
 * @memberof CyberiaProceduralFallback
 */
export function mutationReferences(pool = [], itemId) {
  const others = pool.filter((reference) => reference.itemId !== itemId);
  return others.reduce((sum, { frames }) => sum + frames, 0) > 1 ? others : [];
}

/**
 * The reference a seed picks, each weighted by its frames, so multi-frame artwork leads.
 * @param {Array<{frames:number}>} references - {@link mutationReferences}, not empty.
 * @param {number} seed
 * @returns {Object}
 * @memberof CyberiaProceduralFallback
 */
export function pickReference(references, seed) {
  let rest = seed % references.reduce((sum, { frames }) => sum + frames, 0);
  return references.find(({ frames }) => (rest -= frames) < 0);
}

/**
 * The artwork of a reference mutation: the frames of the reference in the roles of a palette, with a
 * seeded contour mutation of factor {@link MUTATION_FACTOR}, under the semantics of the item.
 * Directions, frame order, frame count, frame size and frame duration stay.
 * @param {Object} params
 * @param {Object} params.data - The semantics of the item: `item` and `stats`, kept as they are.
 * @param {Object} params.source - The render source of the reference.
 * @param {Object<string,string[]>} params.roles - The target palette ({@link importRoles}).
 * @param {number} params.seed
 * @param {string} params.referenceId - The item id of the reference.
 * @returns {{artwork:{data:Object,renderSource:Object}, frames:number, accepted:number, rejected:number}}
 * @memberof CyberiaProceduralFallback
 */
export function mutationArtwork({ data, source, roles, seed, referenceId }) {
  const { framesByCode, ...metrics } = transformImportedFrames(framesByDirection(source), roles, {
    mutate: true,
    mutationFactor: MUTATION_FACTOR,
    seed,
    source: referenceId,
    target: data.item.id,
  });
  return {
    artwork: artworkOf({ data }, sourceFromDirectionFrames({ framesByCode, frameDurationMs: source.frameDurationMs })),
    ...metrics,
  };
}

/**
 * Draws, stores and checks the item-type reference mutation of an item ({@link mutationArtwork}): the
 * frames of the reference the seed picks, in a palette the seed picks from the content.
 * @param {Object} params
 * @param {Object} params.models - The Object Layer, render frames, catalog and atlas models.
 * @param {string} params.itemId
 * @param {string} params.itemType
 * @param {Object<string,{cid:string,data:Object}>} [params.drafts] - Draft definitions by item id: see {@link itemSemantics}.
 * @param {Array<Object>} params.references - {@link mutationReferences}, not empty.
 * @param {function({data:Object,renderSource:Object}):Promise<{cid:string}>} params.store - Stores the artwork as a draft definition.
 * @param {Object} params.options - The API context.
 * @returns {Promise<Object>} Its provenance: `cid`, `version`, `contractVersion`, `seed`, `reference`
 *   (`itemId`, `cid`), `paletteId`, `factor`, `frames`, `accepted`, `rejected` and `semantics`.
 * @throws {Error} 409 for an item no source defines, stats outside the contract, a content with no
 *   palette, or a mutation that cannot meet a contract.
 * @memberof CyberiaProceduralFallback
 */
export async function referenceMutation({ models, itemId, itemType, drafts = {}, references, store, options }) {
  const semantics = await fallbackSemantics(models, itemId, itemType, drafts);
  const seed = deriveSeed(MUTATION_VERSION, 'mutate-item-type-ref', itemId);
  const reference = pickReference(references, seed);
  const stored = await models.ObjectLayerRenderFrames.findOne({ objectLayerCid: reference.cid }).lean();
  if (!stored) throw requestError(`The render frames of ${reference.itemId} are no longer stored`, 409);
  const source = models.ObjectLayerRenderFrames.sourceOf(stored);
  let paletteId;
  try {
    paletteId = randomPalette({ rootSeed: seed, itemId }).id;
  } catch (error) {
    throw requestError(`${error.message}: a reference mutation needs one`, 409);
  }
  const { artwork, ...metrics } = mutationArtwork({
    data: semantics.data,
    source,
    roles: importRoles({ itemId, paletteId }),
    seed,
    referenceId: reference.itemId,
  });
  const problems = contractProblems(itemType, artwork);
  if (problems.length > 0)
    throw requestError(
      `The mutation of ${reference.itemId} cannot meet the render contract of ${itemId}: ${problems.join('; ')}`,
      409,
    );
  return {
    cid: await storeDrawn({ models, itemId, artwork, store, options, label: 'item-type reference mutation' }),
    version: MUTATION_VERSION,
    contractVersion: MINIMUM_RENDER_CONTRACT.version,
    seed,
    reference: { itemId: reference.itemId, cid: reference.cid },
    paletteId,
    factor: MUTATION_FACTOR,
    ...metrics,
    semantics: semantics.origin,
  };
}

/**
 * Draws, stores and checks the primitive fallback of an item.
 * @param {Object} params
 * @param {Object} params.models - The Object Layer, catalog and atlas models.
 * @param {string} params.itemId
 * @param {string} params.itemType
 * @param {Object<string,{cid:string,data:Object}>} [params.drafts] - Draft definitions by item id: see {@link itemSemantics}.
 * @param {function({data:Object,renderSource:Object}):Promise<{cid:string}>} params.store - Stores the artwork as a draft definition.
 * @param {Object} params.options - The API context.
 * @returns {Promise<{cid:string,version:number,contractVersion:number,seed:number,shape:string,color:string,colorSource:string,semantics:string}>}
 * @throws {Error} 409 for an item no source defines, stats outside the contract, or a render that
 *   cannot meet a contract.
 * @memberof CyberiaProceduralFallback
 */
export async function primitiveFallback({ models, itemId, itemType, drafts = {}, store, options }) {
  const semantics = await fallbackSemantics(models, itemId, itemType, drafts);
  const primitive = primitiveOf({ itemId, artDirection: artDirectionOf(itemId), catalog: globalPalettes() });
  let artwork = drawPrimitive({ data: semantics.data, primitive });
  if (contractProblems(itemType, artwork).length > 0)
    artwork = drawPrimitive({ data: semantics.data, primitive, opaque: true });
  const problems = contractProblems(itemType, artwork);
  if (problems.length > 0)
    throw requestError(
      `The primitive fallback cannot meet the render contract of ${itemId}: ${problems.join('; ')}`,
      409,
    );
  return {
    cid: await storeDrawn({ models, itemId, artwork, store, options, label: 'primitive fallback' }),
    version: primitive.version,
    contractVersion: MINIMUM_RENDER_CONTRACT.version,
    seed: primitive.seed,
    shape: primitive.shape,
    color: primitive.color,
    colorSource: primitive.colorSource,
    semantics: semantics.origin,
  };
}

/**
 * Draws, stores and checks the fallback render of an item: its item-type reference mutation when the
 * live content holds references of its type, else its primitive fallback. A mutation that cannot meet
 * a contract leaves the primitive fallback, with that `refusal`.
 * @param {Object} params - See {@link referenceMutation}, without `references`.
 * @returns {Promise<Object>} The provenance of the strategy that drew it, with `strategy`.
 * @throws {Error} 409 when the primitive fallback cannot draw it either.
 * @memberof CyberiaProceduralFallback
 */
export async function fallbackRender(params) {
  const { models, itemId, itemType } = params;
  const references = mutationReferences((await referencePools(models, [itemType])).get(itemType), itemId);
  let refusal = '';
  if (references.length > 0)
    try {
      return { strategy: 'mutate-item-type-ref', ...(await referenceMutation({ ...params, references })) };
    } catch (error) {
      if (!isClientError(error)) throw error;
      refusal = error.message;
    }
  return { strategy: 'primitive-fallback', ...(await primitiveFallback(params)), ...(refusal && { refusal }) };
}
