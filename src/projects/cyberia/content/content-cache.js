/**
 * The cache namespaces of the Cyberia content a host serves. Each owner declares its own namespace; this
 * list names the ones whose values derive from content documents, so a write that changes content around
 * their owners invalidates them together: a content import, a workspace drop, a saga publication, and
 * `cyberia cache clear --scope content`. A namespace keyed by an identity, such as a render by CID, never
 * holds stale content and is not in it.
 *
 * @module src/projects/cyberia/content/content-cache.js
 * @namespace CyberiaContentCache
 */
import { CacheService } from '../../../runtime/express/storage/cache.js';
import { hintsCache } from '../../../api/cyberia-client-hints/cyberia-client-hints.service.js';
import { instanceCache } from '../../../api/cyberia-instance/cyberia-instance.service.js';
import { mapCache } from '../../../api/cyberia-map/cyberia-map.service.js';
import { objectLayerCache } from '../../../api/object-layer/object-layer.publication.js';

/** The namespace factories of the content scope, each from the service that owns it. */
const CONTENT_NAMESPACES = Object.freeze([instanceCache, mapCache, hintsCache, objectLayerCache]);

/**
 * The content namespaces of a deployment context.
 * @param {{host:string,path:string}} options - The API context.
 * @returns {import('../../../runtime/express/storage/cache.js').CacheNamespace[]}
 * @memberof CyberiaContentCache
 */
export const contentCacheNamespaces = (options) => CONTENT_NAMESPACES.map((namespace) => namespace(options));

/**
 * Invalidates every content namespace of a deployment context, after the write that changed the content
 * committed. An invalidation the provider misses waits in this process ({@link CacheService.pending}).
 * @param {{host:string,path:string}} options - The API context.
 * @returns {Promise<string[]>} The labels of the namespaces.
 * @memberof CyberiaContentCache
 */
export async function invalidateContentCache(options) {
  const namespaces = contentCacheNamespaces(options);
  for (const namespace of namespaces) await CacheService.invalidate(namespace);
  return namespaces.map(({ label }) => label);
}
