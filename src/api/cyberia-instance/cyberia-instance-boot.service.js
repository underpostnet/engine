/**
 * REST boot service — the /api/v1/cyberia-instance/boot/* fallback transport.
 *
 * Serves the CyberiaDataService payloads (world load, hot reload) over REST, so
 * the game server can boot from its --data-server-url when the engine gRPC
 * server is off for the deploy. The data assembly lives in
 * src/projects/cyberia/instance/world-data.js, shared with
 * src/grpc/cyberia/grpc-server.js, so both transports stay equivalent.
 *
 * Endpoints (all GET, internal server-to-server, mirroring the RPCs):
 *   /boot/ping                         → { serverTimeMs }
 *   /boot/object-layers[?itemType=x]   → ObjectLayerMessage[]        (getObjectLayerBatch)
 *   /boot/object-layer/:itemId         → ObjectLayerMessage | 404    (getObjectLayer)
 *   /boot/item-content/:itemId         → item content                 (getItemContent)
 *   /boot/map/:mapCode[?instanceCode=] → { map } | 404               (getMapData)
 *   /boot/full-instance[/:instanceCode]→ full world payload           (getFullInstance)
 *   /boot/object-layer-manifest        → { entries }                  (getObjectLayerManifest)
 */

import {
  fetchFullInstance,
  fetchItemContent,
  fetchMapData,
  fetchObjectLayer,
  fetchObjectLayerBatch,
  fetchObjectLayerManifest,
  getInstanceModels,
  pingData,
} from '../../projects/cyberia/instance/world-data.js';

class CyberiaInstanceBootService {
  static ping = async () => pingData();

  static objectLayerBatch = async (req, res, options) =>
    await fetchObjectLayerBatch(getInstanceModels(options), req.query.itemType);

  static objectLayer = async (req, res, options) => {
    const msg = await fetchObjectLayer(getInstanceModels(options), req.params.itemId);
    if (!msg) throw new Error(`ObjectLayer "${req.params.itemId}" not found`);
    return msg;
  };

  static itemContent = async (req, res, options) =>
    await fetchItemContent(getInstanceModels(options), req.params.itemId);

  static mapData = async (req, res, options) => {
    const result = await fetchMapData(getInstanceModels(options), {
      mapCode: req.params.mapCode,
      instanceCode: req.query.instanceCode,
    });
    if (!result) throw new Error(`Map "${req.params.mapCode}" not found`);
    return result;
  };

  static fullInstance = async (req, res, options) =>
    await fetchFullInstance(getInstanceModels(options), req.params.instanceCode, options);

  static objectLayerManifest = async (req, res, options) =>
    await fetchObjectLayerManifest(getInstanceModels(options));
}

export { CyberiaInstanceBootService };
