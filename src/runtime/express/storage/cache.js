/**
 * Platform cache: cache-aside reads over Valkey with in-process coalescing, TTL policies,
 * namespace invalidation and metrics.
 *
 * A domain service names what it caches; this module knows no model and no DTO. Valkey is the
 * provider, never the source of truth: when it is down or fails, a read degrades to the loader
 * and the answer is authoritative, only uncached.
 *
 * Key: `cache:{environment}:{domain}:{resource}:{scope}:{identifier}:{variant}`, where the
 * scope carries the content data of the context (the databases it serves) and any user scope
 * the caller adds. The namespace (`environment:domain:resource`) holds a version; an
 * invalidation gives it a version no earlier value holds, so keys of the old version are never
 * read again and expire by their TTL. A namespace whose version key expired or was evicted takes
 * a fresh version too, so no old value comes back. No mutation scans keys. A read that starts after
 * an invalidation never joins a version read or a load that started before it. An invalidation the
 * provider misses is kept in the process and applied once the provider answers again; until then
 * reads of that namespace go to the loader.
 *
 * Consistency: a read never meets a value written before an invalidation the provider applied. An
 * invalidation held back in a process that ends, or held back while another process still reads from
 * the provider, leaves the old values readable until their TTL ends: a policy TTL bounds every staleness.
 * Data that must never be stale is not cached.
 *
 * @module src/runtime/express/storage/cache.js
 * @namespace CacheService
 */
import crypto from 'crypto';
import { ValkeyAPI } from '../../../db/valkey/valkey.js';
import { contentDataKey } from '../../../db/served-databases.js';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { counter, histogram } from '../ops/metrics.js';

const logger = loggerFactory(import.meta);

const MINUTE = 60_000;

/**
 * TTL by mutability of the cached value.
 * @memberof CacheService
 */
export const CACHE_POLICY = Object.freeze({
  /** Content addressed by its identity: a key never names other content. */
  immutable: Object.freeze({ ttlMs: 7 * 24 * 60 * MINUTE }),
  /** Registries and public lists: read often, written rarely, invalidated on every write. */
  registry: Object.freeze({ ttlMs: 5 * MINUTE }),
  /** Management data: short-lived, invalidated after every mutation. */
  mutable: Object.freeze({ ttlMs: 30_000 }),
});

/** Versions outlive every value of their namespace. */
const VERSION_TTL_MS = 30 * 24 * 60 * MINUTE;

/** A version no earlier value of a namespace holds. */
const freshVersion = () => `${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;

/** Runs `start` once per key while it is in flight; concurrent callers of the key share it. */
const shared = (pending, key, start) => {
  if (!pending.has(key)) {
    const run = start().finally(() => pending.get(key) === run && pending.delete(key));
    pending.set(key, run);
  }
  return pending.get(key);
};

/** Version reads in flight, by version key: concurrent reads of a namespace with no version take one. */
const versionReads = new Map();

/** Loads in flight, by key: concurrent misses share one loader call. */
const inflight = new Map();

/** Namespaces whose invalidation the provider missed, by version key. */
const missed = new Map();

const versionKeyOf = (namespace) => `${namespace.prefix}:version`;

/** The version of a namespace; a namespace with none takes a fresh one. */
const versionOf = (namespace) =>
  shared(versionReads, versionKeyOf(namespace), async () => {
    const stored = await ValkeyAPI.get(namespace.instance, versionKeyOf(namespace));
    if (stored !== null) return stored;
    const version = freshVersion();
    await ValkeyAPI.set(namespace.instance, versionKeyOf(namespace), version, VERSION_TTL_MS);
    return version;
  });

const environment = () => process.env.NODE_ENV || 'development';

const operations = counter({
  name: 'underpost_cache_operations_total',
  help: 'Cache reads by outcome, writes, invalidations, deferred invalidations and provider errors',
  labelNames: ['namespace', 'result'],
});
const loadSeconds = histogram({
  name: 'underpost_cache_load_seconds',
  help: 'Time the loader takes on a cache miss',
  labelNames: ['namespace'],
});
const writeSeconds = histogram({
  name: 'underpost_cache_write_seconds',
  help: 'Time a cache write takes',
  labelNames: ['namespace'],
});

const segment = (value) => String(value ?? '').replace(/:/g, '_');

/**
 * @typedef {Object} CacheNamespace
 * @property {{host:string,path:string}} instance - Valkey instance of the deployment context.
 * @property {string} prefix - `cache:{environment}:{domain}:{resource}`.
 * @property {string} label - `{domain}:{resource}`, the metrics label.
 * @property {number} ttlMs
 * @memberof CacheService
 */

class CacheService {
  /**
   * One resource of one domain under one policy. The domain is the deployment context that
   * serves it: two hosts of a deploy never share a value.
   * @param {{host?:string,path?:string}} options - The API context.
   * @param {string} resource - Resource name, an API name or one of its parts.
   * @param {{ttlMs:number}} [policy=CACHE_POLICY.mutable]
   * @returns {CacheNamespace}
   */
  static namespace(options, resource, policy = CACHE_POLICY.mutable) {
    const host = options?.host || '';
    const path = options?.path || '/';
    const domain = segment(`${host}${path}`);
    return {
      instance: { host, path },
      prefix: `cache:${environment()}:${domain}:${segment(resource)}`,
      label: `${domain}:${segment(resource)}`,
      ttlMs: policy.ttlMs,
    };
  }

  /**
   * A deterministic variant segment for a query: its parameters sorted by name as the URL standard
   * sorts them, so the same query in any parameter order gives the same segment.
   * @param {Object<string, string|string[]>} [query] - A parsed query string, as `req.query` holds it.
   * @returns {string}
   */
  static variant(query) {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(query ?? {}))
      for (const item of [value].flat()) params.append(name, item);
    params.sort();
    return crypto.createHash('sha1').update(params.toString()).digest('hex').slice(0, 16);
  }

  /**
   * Reads a value, loading and storing it on a miss. Concurrent misses of one key in this
   * process share one load. A provider failure is counted and the loader answers.
   * @param {CacheNamespace} namespace
   * @param {Object} params
   * @param {string} params.identifier - What is cached: `list`, a cid, a code.
   * @param {string} [params.scope='public'] - User or role scope; the content data is always added.
   * @param {string} [params.variant=''] - Query variant, from {@link CacheService.variant}.
   * @param {() => Promise<*>} params.load - The authoritative read.
   * @param {boolean} [params.binary=false] - The value is a Buffer.
   * @returns {Promise<*>} The loaded or cached value.
   */
  static async getOrLoad(namespace, { identifier, scope = 'public', variant = '', load, binary = false }) {
    const data = `${contentDataKey(`${namespace.instance.host}${namespace.instance.path}`)}.${segment(scope)}`;
    const local = `${namespace.prefix}:${data}:${segment(identifier)}:${segment(variant)}`;
    if (ValkeyAPI.isConnected(namespace.instance) && missed.size > 0) await applyMissed();
    if (!ValkeyAPI.isConnected(namespace.instance) || missed.has(versionKeyOf(namespace))) {
      operations.inc({ namespace: namespace.label, result: 'bypass' });
      return await shared(inflight, local, load);
    }
    let key;
    try {
      const version = await versionOf(namespace);
      key = local.replace(`${namespace.prefix}:`, `${namespace.prefix}:v${version}:`);
      const hit = await ValkeyAPI.get(namespace.instance, key);
      if (hit !== null) {
        operations.inc({ namespace: namespace.label, result: 'hit' });
        return binary ? Buffer.from(hit.base64, 'base64') : hit;
      }
    } catch (error) {
      operations.inc({ namespace: namespace.label, result: 'error' });
      logger.warn(`Cache read failed for ${namespace.label}: ${error.message}`);
      return await shared(inflight, local, load);
    }
    operations.inc({ namespace: namespace.label, result: 'miss' });
    return await shared(inflight, key, async () => {
      const value = await timed(loadSeconds, namespace.label, load);
      if (value === undefined || value === null) return value;
      try {
        const stored = binary ? { base64: value.toString('base64') } : value;
        await timed(writeSeconds, namespace.label, () =>
          ValkeyAPI.set(namespace.instance, key, stored, namespace.ttlMs),
        );
      } catch (error) {
        operations.inc({ namespace: namespace.label, result: 'error' });
        logger.warn(`Cache write failed for ${namespace.label}: ${error.message}`);
      }
      return value;
    });
  }

  /**
   * Invalidates every value of a namespace, in every scope and variant, by giving it a fresh
   * version. Idempotent and safe when the provider is down: the process applies it once the
   * provider answers again.
   * @param {CacheNamespace} namespace
   * @returns {Promise<void>}
   */
  static async invalidate(namespace) {
    versionReads.delete(versionKeyOf(namespace));
    for (const key of inflight.keys()) if (key.startsWith(`${namespace.prefix}:`)) inflight.delete(key);
    missed.set(versionKeyOf(namespace), namespace);
    await applyMissed();
    if (missed.has(versionKeyOf(namespace))) operations.inc({ namespace: namespace.label, result: 'deferred' });
  }

  /**
   * Removes every key of a deployment context's environment: the operator's reset, never a
   * mutation's. Scans the keyspace in batches.
   * @param {{host?:string,path?:string}} options - The API context.
   * @returns {Promise<number>} Keys removed.
   */
  static async clear(options) {
    const { instance, prefix } = CacheService.namespace(options, '');
    let removed = 0;
    await scanKeys(instance, `${prefix.replace(/:$/, '')}:*`, async (keys) => {
      removed += await ValkeyAPI.client(instance).del(...keys);
    });
    return removed;
  }

  /**
   * The labels of the namespaces whose invalidation this process holds back until the provider answers
   * again. A process that ends first loses them: their old values stay until their TTL ends.
   * @returns {string[]}
   */
  static pending() {
    return [...missed.values()].map(({ label }) => label).sort();
  }

  /**
   * What the provider holds for a deployment context in this environment, without reading a value:
   * each namespace with a version, the keys of that version, and the content data the keys belong to.
   * @param {{host?:string,path?:string}} options - The API context.
   * @returns {Promise<{connected:boolean, prefix:string, keys:number,
   *   namespaces:Array<{resource:string, label:string, version:string, keys:number, data:string[]}>}>}
   *   `keys` counts every key of the context, versions and old versions included.
   */
  static async inspect(options) {
    const { instance, prefix } = CacheService.namespace(options, '');
    const base = prefix.replace(/:$/, '');
    if (!ValkeyAPI.isConnected(instance)) return { connected: false, prefix: base, keys: 0, namespaces: [] };
    let total = 0;
    const resources = [];
    await scanKeys(instance, `${base}:*`, async (keys) => {
      total += keys.length;
      for (const key of keys) {
        const resource = key.slice(base.length + 1, -':version'.length);
        if (key.endsWith(':version') && !resource.includes(':')) resources.push(resource);
      }
    });
    const namespaces = [];
    for (const resource of resources.sort()) {
      const namespace = CacheService.namespace(options, resource);
      const version = String(await ValkeyAPI.get(instance, versionKeyOf(namespace)));
      const head = `${namespace.prefix}:v${version}:`;
      const data = new Set();
      let count = 0;
      await scanKeys(instance, `${head}*`, async (keys) => {
        count += keys.length;
        for (const key of keys) data.add(key.slice(head.length).split('.')[0]);
      });
      namespaces.push({ resource, label: namespace.label, version, keys: count, data: [...data].sort() });
    }
    return { connected: true, prefix: base, keys: total, namespaces };
  }

  /**
   * The cache measurements of a Prometheus text exposition, by namespace: reads by outcome, provider
   * errors, invalidations applied and held back, the hit ratio of the reads the provider answered, and
   * the mean time of a load and of a write. The labels are namespaces only: never a key or a user.
   * @param {string} text - What the metrics endpoint of a process answers.
   * @returns {Array<{namespace:string, hit:number, miss:number, bypass:number, error:number,
   *   invalidate:number, deferred:number, hitRatio:number|null, loadSeconds:number|null,
   *   writeSeconds:number|null}>}
   */
  static measurements(text) {
    const byNamespace = new Map();
    const entry = (namespace) => {
      if (!byNamespace.has(namespace))
        byNamespace.set(namespace, {
          namespace,
          hit: 0,
          miss: 0,
          bypass: 0,
          error: 0,
          invalidate: 0,
          deferred: 0,
          load: { sum: 0, count: 0 },
          write: { sum: 0, count: 0 },
        });
      return byNamespace.get(namespace);
    };
    for (const line of text.split('\n')) {
      const match = /^(underpost_cache_\w+)\{([^}]*)\} (\S+)$/.exec(line.trim());
      if (!match) continue;
      const [, name, labels, raw] = match;
      const { namespace, result } = labelsOf(labels);
      const value = Number(raw);
      if (!namespace || !Number.isFinite(value)) continue;
      const row = entry(namespace);
      if (name === 'underpost_cache_operations_total' && result in row) row[result] += value;
      for (const [metric, field] of [
        ['underpost_cache_load_seconds', 'load'],
        ['underpost_cache_write_seconds', 'write'],
      ]) {
        if (name === `${metric}_sum`) row[field].sum += value;
        if (name === `${metric}_count`) row[field].count += value;
      }
    }
    const mean = ({ sum, count }) => (count > 0 ? sum / count : null);
    return [...byNamespace.values()]
      .map(({ load, write, ...row }) => ({
        ...row,
        hitRatio: row.hit + row.miss > 0 ? row.hit / (row.hit + row.miss) : null,
        loadSeconds: mean(load),
        writeSeconds: mean(write),
      }))
      .sort((a, b) => a.namespace.localeCompare(b.namespace));
  }
}

/** Runs `each` on every batch of keys of a pattern; the scan reads key names only. */
const scanKeys = async (instance, pattern, each) => {
  const client = ValkeyAPI.client(instance);
  let cursor = '0';
  do {
    const [next, keys] = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
    cursor = next;
    if (keys.length > 0) await each(keys);
  } while (cursor !== '0');
};

/** The labels of a Prometheus text exposition line: `{name="value",…}`. */
const labelsOf = (text) =>
  Object.fromEntries([...text.matchAll(/(\w+)="((?:[^"\\]|\\.)*)"/g)].map(([, name, value]) => [name, value]));

/** Gives each namespace whose invalidation the provider missed a fresh version, once its provider answers. */
const applyMissed = async () => {
  for (const [versionKey, namespace] of missed) {
    if (!ValkeyAPI.isConnected(namespace.instance)) continue;
    try {
      await ValkeyAPI.set(namespace.instance, versionKey, freshVersion(), VERSION_TTL_MS);
      versionReads.delete(versionKey);
      missed.delete(versionKey);
      operations.inc({ namespace: namespace.label, result: 'invalidate' });
    } catch (error) {
      operations.inc({ namespace: namespace.label, result: 'error' });
      logger.warn(`Cache invalidation failed for ${namespace.label}: ${error.message}`);
    }
  }
};

const timed = async (histogram, namespace, fn) => {
  const end = histogram.startTimer({ namespace });
  try {
    return await fn();
  } finally {
    end();
  }
};

export { CacheService };
