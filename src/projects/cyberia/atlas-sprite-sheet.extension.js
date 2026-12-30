/**
 * Cyberia Studio routes of the atlas API: regenerate the render of a definition and publish the
 * definition that names it through the Object Layer authority, or remove a definition's atlas from
 * this host. The item keeps its binding. The host declares it in `conf.server.json` as
 * `apiExtensions: { "atlas-sprite-sheet": "cyberia" }`.
 *
 * @module src/projects/cyberia/atlas-sprite-sheet.extension.js
 * @namespace CyberiaAtlasStudio
 */
import { DataBaseProviderService } from '../../db/database-provider.js';
import { serviceHandler } from '../../runtime/express/network/middlewares.js';
import { purgeAtlasDoc } from '../../api/atlas-sprite-sheet/atlas-sprite-sheet.service.js';
import { ObjectLayerEngine } from './object-layer/object-layer.js';
import { catalogModels, catalogMounted, findBoundCid } from './catalog/object-layer-catalog.js';

/**
 * Atlas authoring handlers of the Cyberia Studio.
 * @memberof CyberiaAtlasStudio
 */
class AtlasStudioService {
  /**
   * POST `/generate/:id`: regenerates the render of a definition from its render frames and
   * publishes the definition that names it.
   * @param {Object} req - Express request.
   * @param {Object} res - Express response.
   * @param {import('../../api/types.js').ApiRouterContext} options - The API context.
   * @returns {Promise<Object>} The definition that names the render.
   */
  static generate = async (req, res, options) => {
    const models = catalogModels(options);
    const objectLayer = await models.ObjectLayer.findById(req.params.id);
    if (!objectLayer) throw new Error('ObjectLayer not found');
    const rebuilt = await ObjectLayerEngine.rebuildItemRender({ models, objectLayer, options });
    if (!rebuilt) throw new Error('ObjectLayer has no render frames');
    return rebuilt.definition;
  };

  /**
   * DELETE `/object-layer/:id`: removes this host's atlas of a definition. The definition keeps
   * naming its render: the render is content.
   * @param {Object} req - Express request.
   * @param {Object} res - Express response.
   * @param {import('../../api/types.js').ApiRouterContext} options - The API context.
   * @returns {Promise<{success:boolean}>}
   */
  static deleteByObjectLayerId = async (req, res, options) => {
    const models = catalogModels(options);
    const objectLayer = await models.ObjectLayer.findById(req.params.id);
    if (!objectLayer) throw new Error('ObjectLayer not found');
    const atlasDoc = await DataBaseProviderService.getModel('AtlasSpriteSheet', options).findOne({
      objectLayerCid: objectLayer.cid,
    });
    if (!atlasDoc) return { success: true };

    // A published render stays pinned: other hosts serve that content. A draft's render goes
    // with its atlas, unless another definition names it too.
    const { render } = objectLayer.data;
    const releasesRender =
      objectLayer.origin === 'draft' &&
      !!render?.cid &&
      !(await models.ObjectLayer.exists({ 'data.render.cid': render.cid, _id: { $ne: objectLayer._id } }));
    await purgeAtlasDoc({ atlasDoc, options, render: releasesRender ? render : null });
    return { success: true };
  };
}

const AtlasStudioController = {
  generate: serviceHandler(AtlasStudioService.generate, { errorStatus: 500 }),
  deleteByObjectLayerId: serviceHandler(AtlasStudioService.deleteByObjectLayerId, { errorStatus: 500 }),
};

/**
 * The definition an item label runs on: the one the catalog binds it to. The atlas API reads its
 * atlas for every label route: `/blob/:itemKey`, `/metadata/:itemKey`, `/idle-preview/:itemKey`.
 * @param {string} key - Item label.
 * @param {import('../../api/types.js').ApiRouterContext} options
 * @returns {Promise<string|null>} Canonical Object Layer CID.
 * @memberof CyberiaAtlasStudio
 */
export const resolveKey = async (key, options) =>
  catalogMounted(options) ? await findBoundCid(catalogModels(options), key) : null;

/** The API this module extends. */
export const api = 'atlas-sprite-sheet';

/**
 * Adds the Studio routes to the atlas router.
 * @param {import('express').Router} router
 * @param {import('../../api/types.js').ApiRouterContext} context
 * @memberof CyberiaAtlasStudio
 */
export function mount(router, context) {
  router.post(`/generate/:id`, context.services.auth.requireModerator, (req, res) => {
    /*
      #swagger.summary = 'Regenerate the render of a definition'
      #swagger.description = 'Regenerates the render of the definition `id` names from its render frames, and publishes the definition that names the render through the Object Layer authority.'
      #swagger.path = '/atlas-sprite-sheet/generate/{id}'
      #swagger.method = 'post'
      #swagger.parameters = [
        { name: 'id', in: 'path', description: 'Object Layer document id', required: true, schema: { type: 'string' } },
      ]
    */
    return AtlasStudioController.generate(req, res, context);
  });
  router.delete(`/object-layer/:id`, context.services.auth.requireModerator, (req, res) => {
    /*
      #swagger.summary = 'Remove the atlas of a definition'
      #swagger.description = 'Removes the atlas of this host for the definition `id` names. The definition keeps naming its render, and the item keeps its binding.'
      #swagger.path = '/atlas-sprite-sheet/object-layer/{id}'
      #swagger.method = 'delete'
      #swagger.parameters = [
        { name: 'id', in: 'path', description: 'Object Layer document id', required: true, schema: { type: 'string' } },
      ]
    */
    return AtlasStudioController.deleteByObjectLayerId(req, res, context);
  });
}
