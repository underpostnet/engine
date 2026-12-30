import { buildCrudController, serviceHandler } from '../../runtime/express/network/middlewares.js';
import { DocumentService } from './document.service.js';

const DocumentController = buildCrudController(DocumentService, {
  get: serviceHandler(DocumentService.get),
  getBySlug: serviceHandler(DocumentService.getBySlug, { crossOrigin: true }),
  patch: serviceHandler(DocumentService.patch),
});

export { DocumentController };
