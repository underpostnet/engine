import { buildCrudController } from '../../runtime/express/network/middlewares.js';
import { DefaultService } from './default.service.js';

const DefaultController = buildCrudController(DefaultService);

export { DefaultController };
