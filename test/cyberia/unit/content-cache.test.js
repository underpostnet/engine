/**
 * The content scope of the cache: an invalidation of the content of a host gives each content namespace
 * a fresh version, and leaves every other namespace and every other host as it was. Valkey is a memory
 * stand-in.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryValkey } from '../../support/valkey-memory.js';

vi.mock('../../../src/db/valkey/valkey.js', async () =>
  (await import('../../support/valkey-memory.js')).memoryValkeyModule(),
);

const { CacheService, CACHE_POLICY } = await import('../../../src/runtime/express/storage/cache.js');
const { contentCacheNamespaces, invalidateContentCache } =
  await import('../../../src/projects/cyberia/content/content-cache.js');

const host = { host: 'services.test', path: '/' };
const other = { host: 'other.test', path: '/' };
const read = (namespace, load) => CacheService.getOrLoad(namespace, { identifier: 'list', load });

describe('the content scope of the cache', () => {
  beforeEach(() => {
    memoryValkey.clear();
    memoryValkey.setDown(false);
  });

  it('names the instance, map, client hint and Object Layer namespaces of a host', () => {
    expect(contentCacheNamespaces(host).map(({ label }) => label)).toEqual([
      'services.test/:cyberia-instance',
      'services.test/:cyberia-map',
      'services.test/:cyberia-client-hints',
      'services.test/:object-layer',
    ]);
  });

  it('reloads every content namespace after an invalidation, and keeps renders and other hosts cached', async () => {
    const renders = CacheService.namespace(host, 'atlas-sprite-sheet', CACHE_POLICY.immutable);
    const otherMaps = contentCacheNamespaces(other)[1];
    const namespaces = [...contentCacheNamespaces(host), renders, otherMaps];
    for (const namespace of namespaces) await read(namespace, async () => 'old');

    expect(await invalidateContentCache(host)).toEqual(contentCacheNamespaces(host).map(({ label }) => label));

    for (const namespace of contentCacheNamespaces(host)) expect(await read(namespace, async () => 'new')).toBe('new');
    expect(await read(renders, async () => 'new')).toBe('old');
    expect(await read(otherMaps, async () => 'new')).toBe('old');
  });

  it('holds back an invalidation while Valkey is down, and the reads go to the loader until it answers', async () => {
    const [instances] = contentCacheNamespaces(host);
    await read(instances, async () => 'old');
    memoryValkey.setDown(true);
    await invalidateContentCache(host);
    expect(CacheService.pending()).toEqual(
      expect.arrayContaining(contentCacheNamespaces(host).map(({ label }) => label)),
    );
    memoryValkey.setDown(false);
    expect(await read(instances, async () => 'new')).toBe('new');
    expect(CacheService.pending()).toEqual([]);
  });
});
