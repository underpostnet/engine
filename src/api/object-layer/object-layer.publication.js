/**
 * Publication of Object Layer definitions: the one path that makes a definition canonical.
 *
 * The Object Layer authority is the only writer of canonical definitions. A host that consumes
 * Object Layer never stores one: it keeps its authoring work as `draft` documents, asks the
 * authority to store the content, and keeps the answer as a `cache` copy. When the authority
 * does not answer, the draft stays a draft and the caller gets a {@link PublicationError}.
 *
 * @module src/api/object-layer/object-layer.publication.js
 * @namespace ObjectLayerPublication
 */
import { loggerFactory } from '@underpostnet/runtime/logging';
import { consumesOf } from '../../runtime/express/domain/consumed-api.js';
import { domainOrigin } from '../../runtime/express/domain/domain-client.js';
import { publishObjectLayer } from '../../runtime/express/domain/object-layer-resolver.js';
import { canonicalObjectLayerBytes, objectLayerIdentity } from './object-layer.identity.js';
import { objectLayerMfsPaths, storeResource } from './object-layer.ipfs.js';
import { CACHE_POLICY, CacheService } from '../../runtime/express/storage/cache.js';

const logger = loggerFactory(import.meta);

/**
 * The cache of the definitions a host serves: every list, every key, and the render File an item
 * label resolves to. Every write to the host's ObjectLayer collection or its atlases invalidates it.
 * @param {{host?:string,path?:string}} [options] - The API context.
 * @returns {import('../../runtime/express/storage/cache.js').CacheNamespace}
 * @memberof ObjectLayerPublication
 */
export const objectLayerCache = (options) => CacheService.namespace(options, 'object-layer', CACHE_POLICY.registry);

/**
 * A definition that could not be published. The draft it names stays stored and unbound.
 * @memberof ObjectLayerPublication
 */
export class PublicationError extends Error {
  /**
   * @param {string} cid - The draft's cid.
   * @param {string} reason
   */
  constructor(cid, reason) {
    super(`Object Layer ${cid} is kept as a draft: ${reason}`);
    this.name = 'PublicationError';
    this.cid = cid;
  }
}

/**
 * The API context that keeps every definition a write stores as a draft: an import into a content
 * release stores its content first, and its publication stage makes each definition canonical.
 * @param {Object} options - The API context.
 * @returns {Object}
 * @memberof ObjectLayerPublication
 */
export const deferPublication = (options) => ({ ...options, publication: 'deferred' });

/**
 * Whether a host is the Object Layer authority: it serves the API and consumes it from nobody.
 * @param {{host?:string,path?:string,consumes?:Object<string,string>}} [options] - The API context.
 * @returns {boolean}
 * @memberof ObjectLayerPublication
 */
export const isObjectLayerAuthority = (options) => !consumesOf(options)['object-layer'];

/**
 * Pins the canonical bytes of a definition to IPFS, records the pin and lists the bytes as
 * `object-layer.json` under the definition's CID (`object-layer.ipfs.js`). The node assigns the
 * CID the identity computed; a different one is reported.
 * @param {Object} params
 * @param {import('mongoose').Model} params.ObjectLayer - Bound ObjectLayer model.
 * @param {Object} params.definition - Canonical definition (document or payload).
 * @param {Object} [params.options] - The host path ({ host, path }).
 * @returns {Promise<boolean>} True when the node holds the pin.
 * @memberof ObjectLayerPublication
 */
export async function pinCanonical({ ObjectLayer, definition, options }) {
  const { cid } = objectLayerIdentity(definition);
  let published = false;
  try {
    ({ pinned: published } = await storeResource({
      bytes: canonicalObjectLayerBytes(definition),
      cid,
      resourceType: 'object-layer-data',
      mfsPath: objectLayerMfsPaths(cid)['object-layer.json'],
      options,
    }));
  } catch (error) {
    logger.error(`Failed to pin canonical bytes of ${cid}: ${error.message}`);
  }
  await ObjectLayer.setPublished(cid, published);
  await CacheService.invalidate(objectLayerCache(options));
  return published;
}

/**
 * Stores a definition as a draft: the authoring work of a host, published nowhere, bound to no
 * label and served to no one. Identical content resolves to the stored document.
 * @param {Object} params
 * @param {import('mongoose').Model} params.ObjectLayer - Bound ObjectLayer model of this host.
 * @param {Object} params.payload - `{ profile, data, createdBy?, _id? }`.
 * @param {Object} [params.options] - The API context of this host.
 * @returns {Promise<Object>} The stored document.
 * @memberof ObjectLayerPublication
 */
export async function storeDraft({ ObjectLayer, payload, options }) {
  const draft = await ObjectLayer.upsertByIdentity(payload, { origin: 'draft' });
  await CacheService.invalidate(objectLayerCache(options));
  return draft;
}

/**
 * Stores a definition as canonical content. On the authority it is written and pinned here; on
 * a consumer it is kept as a draft until the authority stores it, then cached. With
 * {@link deferPublication} options a consumer keeps the draft and asks nobody.
 *
 * @param {Object} params
 * @param {import('mongoose').Model} params.ObjectLayer - Bound ObjectLayer model of this host.
 * @param {Object} params.payload - `{ profile, data, createdBy?, _id? }`.
 * @param {Object} [params.options] - The API context of this host.
 * @param {(definition:Object)=>Promise<{cid:string}>} [params.publish] - Authority write; defaults to the domain client.
 * @returns {Promise<Object>} The stored document, `canonical` or `cache`.
 * @throws {PublicationError} When a consumer cannot get the content stored at the authority.
 * @memberof ObjectLayerPublication
 */
export async function publishDefinition({ ObjectLayer, payload, options, publish = publishObjectLayer }) {
  if (isObjectLayerAuthority(options)) {
    const definition = await ObjectLayer.upsertByIdentity(payload, { origin: 'canonical' });
    definition.published = await pinCanonical({ ObjectLayer, definition, options });
    return definition;
  }

  const draft = await storeDraft({ ObjectLayer, payload, options });
  if (draft.origin !== 'draft' || options?.publication === 'deferred') return draft;
  if (!domainOrigin('object-layer')) throw new PublicationError(draft.cid, 'no Object Layer authority is configured');
  let stored;
  try {
    stored = await publish(draft);
  } catch (error) {
    throw new PublicationError(draft.cid, error.message);
  }
  if (stored?.cid !== draft.cid) throw new PublicationError(draft.cid, `the authority stored it as ${stored?.cid}`);
  const cached = await ObjectLayer.upsertByIdentity(payload, { origin: 'cache' });
  await CacheService.invalidate(objectLayerCache(options));
  return cached;
}

/**
 * Has the canonical bytes of a stored definition pinned again and listed under its CID. The
 * authority pins them itself; a consumer sends the definition to the authority, which stores
 * known content as it is and pins it. Idempotent. The canonical bytes are the authority's alone:
 * this is how a restore repairs them, never by writing them.
 * @param {Object} params
 * @param {import('mongoose').Model} params.ObjectLayer - Bound ObjectLayer model of this host.
 * @param {Object} params.definition - Stored definition (document or lean).
 * @param {Object} [params.options] - The API context of this host.
 * @param {(definition:Object)=>Promise<{cid:string}>} [params.publish] - Authority write; defaults to the domain client.
 * @returns {Promise<boolean>} True when the canonical bytes are pinned.
 * @throws {Error} When the authority stores the content under another identity.
 * @memberof ObjectLayerPublication
 */
export async function repinCanonical({ ObjectLayer, definition, options, publish = publishObjectLayer }) {
  if (isObjectLayerAuthority(options)) return await pinCanonical({ ObjectLayer, definition, options });
  const stored = await publish(definition);
  if (stored?.cid !== definition.cid) throw new Error(`The authority stored ${definition.cid} as ${stored?.cid}`);
  return true;
}

/**
 * Removes the pin records of canonical bytes a consumer holds. They are the authority's alone
 * ({@link pinCanonical}); a consumer copy can only go stale and point an MFS path at other bytes.
 * Idempotent; a no-op on the authority.
 * @param {Object} params
 * @param {import('mongoose').Model} params.Ipfs - Bound Ipfs registry model of this host.
 * @param {Object} [params.options] - The API context of this host.
 * @returns {Promise<number>} Records removed.
 * @memberof ObjectLayerPublication
 */
export async function dropConsumerCanonicalPins({ Ipfs, options }) {
  if (isObjectLayerAuthority(options)) return 0;
  return (await Ipfs.deleteMany({ resourceType: 'object-layer-data' })).deletedCount;
}

/**
 * Keeps a copy of a definition the authority holds, for a consumer to serve. The content must
 * be the canonical content: its identity is checked against the cid it was asked for.
 * @param {Object} params
 * @param {import('mongoose').Model} params.ObjectLayer - Bound ObjectLayer model of this host.
 * @param {string} params.cid - The cid asked for.
 * @param {Object} params.definition - The authority's answer.
 * @param {Object} [params.options] - The API context of this host.
 * @returns {Promise<Object>} The `cache` document.
 * @memberof ObjectLayerPublication
 */
export async function cacheCanonical({ ObjectLayer, cid, definition, options }) {
  const identity = objectLayerIdentity(definition);
  if (identity.cid !== cid)
    throw new Error(`The authority answered ${cid} with content that hashes to ${identity.cid}`);
  const cached = await ObjectLayer.upsertByIdentity(
    { schemaVersion: definition.schemaVersion, profile: definition.profile, data: definition.data },
    { origin: 'cache' },
  );
  await CacheService.invalidate(objectLayerCache(options));
  return cached;
}
