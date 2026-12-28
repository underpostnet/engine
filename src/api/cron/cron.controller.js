import { buildCrudController, serviceHandler } from '../../runtime/express/network/middlewares.js';
import { CronService } from './cron.service.js';

const CronController = buildCrudController(CronService, {
  get: serviceHandler(CronService.get),
});

export { CronController };
