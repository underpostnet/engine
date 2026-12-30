import { buildCrudController } from '../../runtime/express/network/middlewares.js';
import { CyberiaSkillService } from './cyberia-skill.service.js';

const CyberiaSkillController = buildCrudController(CyberiaSkillService);

export { CyberiaSkillController };
