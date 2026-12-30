import { buildCrudController, serviceHandler } from '../../runtime/express/network/middlewares.js';
import { CyberiaActionService } from './cyberia-action.service.js';

const CyberiaActionController = buildCrudController(CyberiaActionService, {
  getByCode: serviceHandler(CyberiaActionService.getByCode, { crossOrigin: true, errorStatus: 404 }),
  diagnostics: serviceHandler(CyberiaActionService.diagnostics, { errorStatus: 404 }),
});

export { CyberiaActionController };
