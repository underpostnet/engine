import { buildCrudController, serviceHandler } from '../../runtime/express/network/middlewares.js';
import { CoreService } from './core.service.js';

const CoreController = buildCrudController(CoreService, {
  get: serviceHandler(CoreService.get),
});

export { CoreController };
