import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Types } from 'mongoose';

// Object-level authorization of the Object Layer API over a stubbed store: who may delete a
// copy, who may purge a definition, who may change a lifecycle, and where a lifecycle is changed.
const models = {};
vi.mock('../../../src/db/database-provider.js', () => ({
  DataBaseProviderService: { getModel: (name) => models[name] },
}));
vi.mock('../../../src/runtime/express/domain/object-layer-resolver.js', () => ({
  resolveRegisteredCids: async () => new Set(),
  publishObjectLayer: async () => null,
}));
// The atlas store needs the Cyberia catalog packages; no suite here reaches it.
vi.mock('../../../src/api/atlas-sprite-sheet/atlas-sprite-sheet.store.js', () => ({ AtlasSpriteSheetStore: {} }));
const purged = [];
vi.mock('../../../src/api/object-layer/object-layer.purge.js', () => ({
  purgeObjectLayers: async ({ filter }) => {
    purged.push(filter);
    return { kept: [] };
  },
}));

const { assertOwnerOrAdmin } = await import('../../../src/runtime/express/security/auth.js');
const { ObjectLayerService } = await import('../../../src/api/object-layer/object-layer.service.js');

const owner = new Types.ObjectId();
const admin = { _id: String(new Types.ObjectId()), role: 'admin' };
const other = { _id: String(new Types.ObjectId()), role: 'moderator' };
const service = { _id: 'service:services.cyberiaonline.com', role: 'moderator', service: true };
const authority = { host: 'objectlayer.org', path: '/', consumes: {} };
const consumer = { host: 'services.cyberiaonline.com', path: '/', consumes: { 'object-layer': 'object-layer' } };

describe('owner or admin', () => {
  it('lets the owner and an admin act, as a user id or as a domain principal', () => {
    expect(() => assertOwnerOrAdmin({ _id: String(owner), role: 'user' }, owner)).not.toThrow();
    expect(() => assertOwnerOrAdmin(admin, owner)).not.toThrow();
    expect(() => assertOwnerOrAdmin(service, 'service:services.cyberiaonline.com')).not.toThrow();
  });

  it('refuses everyone else with 403, and a resource with no owner to all but an admin', () => {
    expect(() => assertOwnerOrAdmin(other, owner)).toThrow(expect.objectContaining({ status: 403 }));
    expect(() => assertOwnerOrAdmin(other, '')).toThrow(expect.objectContaining({ status: 403 }));
    expect(() => assertOwnerOrAdmin(undefined, owner)).toThrow(expect.objectContaining({ status: 403 }));
    expect(() => assertOwnerOrAdmin(admin, '')).not.toThrow();
  });
});

describe('the Object Layer lifecycle', () => {
  const cid = 'bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku';
  let stored;
  const archived = [];

  beforeEach(() => {
    archived.length = 0;
    stored = { _id: new Types.ObjectId(), cid, origin: 'canonical', createdBy: String(owner), archivedAt: null };
    models.ObjectLayer = {
      findByCid: () => stored,
      findById: async () => stored,
      setArchived: async (_cid, value) => {
        archived.push(value);
        return { ...stored, archivedAt: value ? new Date() : null };
      },
    };
  });

  const lifecycle = (user, options, body = { archived: true }) =>
    ObjectLayerService.lifecycle({ params: { id: cid }, body, auth: { user } }, {}, options);

  it('is changed at the authority by the owner or an admin', async () => {
    expect((await lifecycle({ _id: String(owner), role: 'moderator' }, authority)).archivedAt).toBeInstanceOf(Date);
    expect((await lifecycle(admin, authority, { archived: false })).archivedAt).toBeNull();
    expect(archived).toEqual([true, false]);
  });

  it('is refused to another moderator, before anything is written', async () => {
    await expect(lifecycle(other, authority)).rejects.toMatchObject({ status: 403 });
    expect(archived).toEqual([]);
  });

  it('belongs to the authority: a consumer changes only its drafts', async () => {
    await expect(lifecycle(admin, consumer)).rejects.toThrow(/belongs to the Object Layer authority/);
    stored.origin = 'draft';
    expect((await lifecycle(admin, consumer)).archivedAt).toBeInstanceOf(Date);
  });

  it('takes one explicit boolean', async () => {
    await expect(lifecycle(admin, authority, {})).rejects.toThrow(/archived: boolean/);
    await expect(lifecycle(admin, authority, { archived: 'yes' })).rejects.toThrow(/archived: boolean/);
  });
});

describe('deleting a copy of a definition', () => {
  const remove = (user, stored) => {
    models.ObjectLayer = { findById: async () => stored };
    return ObjectLayerService.delete({ params: { id: String(stored._id) }, auth: { user } }, {}, consumer);
  };

  it('refuses a stranger, and refuses to destroy a published definition even to its owner', async () => {
    const draft = { _id: new Types.ObjectId(), cid: 'bafkreidraft', origin: 'draft', createdBy: String(owner) };
    await expect(remove(other, draft)).rejects.toMatchObject({ status: 403 });
    const canonical = { ...draft, origin: 'canonical' };
    await expect(remove({ _id: String(owner), role: 'moderator' }, canonical)).rejects.toThrow(/archive it instead/);
  });
});

describe('purging a definition at the authority', () => {
  const cid = 'bafkreihybtse75bd3lj6whsoy26ywxqmrw63eai3ehgpsk6tbogjyh3owa';
  const stored = { _id: new Types.ObjectId(), cid, origin: 'canonical', createdBy: service._id };
  const purge = (user, body = { cid }) => {
    models.ObjectLayer = { findByCid: () => stored };
    return ObjectLayerService.purge({ params: { id: cid }, body, auth: { user } }, {}, authority);
  };

  beforeEach(() => {
    purged.length = 0;
  });

  it('lets the domain that published it, or an admin, purge it', async () => {
    await purge(service);
    await purge(admin);
    expect(purged).toEqual([{ _id: stored._id }, { _id: stored._id }]);
  });

  it('refuses another moderator and a stale cid before anything is removed', async () => {
    await expect(purge(other)).rejects.toMatchObject({ status: 403 });
    await expect(purge(admin, { cid: 'bafkreiother' })).rejects.toThrow(/names the cid it removes/);
    expect(purged).toEqual([]);
  });
});
