import { DataBaseProviderService } from '../../db/database-provider.js';
import { DataQuery } from '../../runtime/express/storage/data-query.js';

class CyberiaWorldDropService {
  static get = async (req, res, options) => {
    const WorldDrop = DataBaseProviderService.getModel('CyberiaWorldDrop', options);
    if (req.params.id) return await WorldDrop.findOne(DataQuery.naturalKeyFilter('dropId', req.params.id)).lean();
    return await DataQuery.findPage(WorldDrop, req.query);
  };
}

export { CyberiaWorldDropService };
