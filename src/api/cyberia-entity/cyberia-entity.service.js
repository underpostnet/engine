import { DataBaseProviderService } from '../../db/database-provider.js';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { DataQuery } from '../../runtime/express/storage/data-query.js';

const logger = loggerFactory(import.meta);

class CyberiaEntityService {
  static post = async (req, res, options) => {
    /** @type {import('./cyberia-entity.model.js').CyberiaEntityModel} */
    const CyberiaEntity = DataBaseProviderService.getModel("CyberiaEntity", options);
    return await new CyberiaEntity(req.body).save();
  };
  static get = async (req, res, options) => {
    /** @type {import('./cyberia-entity.model.js').CyberiaEntityModel} */
    const CyberiaEntity = DataBaseProviderService.getModel("CyberiaEntity", options);
    if (req.params.id) return await CyberiaEntity.findById(req.params.id);

    // Parse query parameters using DataQuery helper
    const { query, sort, skip, limit, page } = DataQuery.parse(req.query);

    const [data, total] = await Promise.all([
      CyberiaEntity.find(query).sort(sort).limit(limit).skip(skip),
      CyberiaEntity.countDocuments(query),
    ]);

    const totalPages = Math.ceil(total / limit);
    return { data, total, page, totalPages };
  };
  static put = async (req, res, options) => {
    /** @type {import('./cyberia-entity.model.js').CyberiaEntityModel} */
    const CyberiaEntity = DataBaseProviderService.getModel("CyberiaEntity", options);
    return await CyberiaEntity.findByIdAndUpdate(req.params.id, req.body, { runValidators: true });
  };
  static delete = async (req, res, options) => {
    /** @type {import('./cyberia-entity.model.js').CyberiaEntityModel} */
    const CyberiaEntity = DataBaseProviderService.getModel("CyberiaEntity", options);
    if (req.params.id) return await CyberiaEntity.findByIdAndDelete(req.params.id);
    else return await CyberiaEntity.deleteMany();
  };
}

export { CyberiaEntityService };
