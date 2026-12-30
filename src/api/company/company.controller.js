import { buildCrudController, serviceHandler } from '../../runtime/express/network/middlewares.js';
import { CompanyService } from './company.service.js';

const CompanyController = buildCrudController(CompanyService, {
  get: serviceHandler(CompanyService.get),
});

export { CompanyController };
