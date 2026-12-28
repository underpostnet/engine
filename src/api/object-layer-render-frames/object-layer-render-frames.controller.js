import { buildCrudController } from '../../runtime/express/network/middlewares.js';
import { ObjectLayerRenderFramesService } from './object-layer-render-frames.service.js';

const ObjectLayerRenderFramesController = buildCrudController(ObjectLayerRenderFramesService);

export { ObjectLayerRenderFramesController };
