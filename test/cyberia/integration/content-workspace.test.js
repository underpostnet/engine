/**
 * The cleanup of the Cyberia collections of a host against a real MongoDB, over the Underpost collection
 * operations: what an inspection reports and never writes, what each cleanup scope empties, the Files only
 * the emptied documents referenced, what every cleanup keeps, a failure that stops before the next step,
 * and the rerun that completes it.
 *
 * Needs a `mongod` binary: `UNDERPOST_MONGOD_BIN`, or one on PATH. Skipped otherwise.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { mongodBinary, startMongod } from '../../support/mongod.js';
import { MongoCollectionOperations as Mongo } from '../../../src/db/mongo/mongo-collection-operations.js';
import {
  cleanWorkspace,
  inspectWorkspace,
  workspaceScopes,
} from '../../../src/projects/cyberia/content/content-workspace.js';

const { ObjectId } = mongoose.mongo;

/** The APIs of the host: content, player records, item definitions, workflows, lifecycle and platform. */
const APIS = [
  'user',
  'file',
  'cyberia-map',
  'cyberia-quest',
  'cyberia-economy',
  'cyberia-market',
  'cyberia-player',
  'cyberia-game-session',
  'object-layer',
  'cyberia-item-catalog',
  'cyberia-saga-workflow',
  'cyberia-content-lifecycle-event',
];
const CONTENT = [
  'cyberia-map',
  'cyberia-quest',
  'cyberia-economy',
  'cyberia-market',
  'cyberia-item-catalog',
  'object-layer',
];

describe.skipIf(!mongodBinary)('the cleanup of the Cyberia collections of a host', () => {
  let mongod;
  let client;
  let endpoint;
  const db = (name) => client.db(name);
  const count = (database, collection) => db(database).collection(collection).countDocuments();
  const scopes = workspaceScopes(APIS);
  const ids = { owned: new ObjectId(), shared: new ObjectId(), admin: new ObjectId() };

  beforeAll(async () => {
    for (const key of ['DB_USER', 'DB_PASSWORD', 'DB_AUTH_SOURCE', 'DB_REPLICA_SET']) delete process.env[key];
    mongod = await startMongod('cyberia-workspace');
    client = await new mongoose.mongo.MongoClient(`mongodb://${mongod.host}/?directConnection=true`).connect();
    endpoint = await Mongo.openEndpoint({
      deployId: 'dd-test',
      host: 'workspace.test',
      path: '/',
      db: {
        provider: 'mongoose',
        host: mongod.host,
        name: 'cyberia',
        partitions: { content: { name: 'cyberia-content', apis: CONTENT } },
      },
    });
  }, 60000);

  afterAll(async () => {
    await endpoint?.close().catch(() => {});
    await client?.close();
    await mongod?.stop();
  });

  beforeEach(async () => {
    for (const name of ['cyberia', 'cyberia-content', 'other-deploy']) await db(name).dropDatabase();
    await db('cyberia')
      .collection('files')
      .insertMany([
        { _id: ids.owned, name: 'map.png' },
        { _id: ids.shared, name: 'avatar.png' },
      ]);
    await db('cyberia')
      .collection('users')
      .insertOne({ _id: ids.admin, username: 'admin', role: 'admin', profileImageId: ids.shared });
    await db('cyberia-content')
      .collection('cyberiamaps')
      .insertMany([
        { code: 'outpost', thumbnail: ids.owned },
        { code: 'ridge', thumbnail: ids.shared },
      ]);
    await db('cyberia-content').collection('cyberiamaps').createIndex({ code: 1 }, { unique: true });
    await db('cyberia-content').collection('cyberiaquests').insertOne({ code: 'first' });
    await db('cyberia-content').collection('cyberiaeconomies').insertOne({ code: 'standard' });
    await db('cyberia').collection('cyberiaplayers').insertOne({ userId: ids.admin });
    await db('cyberia')
      .collection('cyberiasagaworkflows')
      .insertMany([
        { sagaCode: 'frontier', createdBy: String(ids.admin) },
        { sagaCode: 'ridge', createdBy: String(ids.admin) },
      ]);
    await db('cyberia').collection('cyberiacontentlifecycleevents').insertOne({ cycleId: 'c1' });
    await db('other-deploy').collection('cyberiamaps').insertOne({ code: 'elsewhere' });
  });

  it('inspects each scope with its database, documents and File references, and every collection it keeps, writing nothing', async () => {
    const report = await inspectWorkspace({ provider: Mongo, endpoint, scopes });
    expect(report.databases).toEqual(['cyberia', 'cyberia-content']);
    const content = Object.fromEntries(report.scopes.content.collections.map((entry) => [entry.api, entry]));
    expect(content['cyberia-map']).toMatchObject({
      database: 'cyberia-content',
      collection: 'cyberiamaps',
      documents: 2,
      fileReferences: { paths: ['thumbnail', 'preview'], distinct: 2 },
    });
    expect(content['cyberia-market']).toMatchObject({ exists: false, documents: 0 });
    expect(report.scopes['saga-engine']).toMatchObject({
      option: '--include-saga-engine',
      collections: [{ database: 'cyberia', collection: 'cyberiasagaworkflows', documents: 2 }],
      moderators: [{ moderator: 'admin', workflows: 2, sagas: ['frontier', 'ridge'] }],
    });
    expect(report.kept).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ collection: 'users', class: 'platform' }),
        expect.objectContaining({ collection: 'cyberiacontentlifecycleevents', class: 'runtime records' }),
      ]),
    );
    expect(report.kept.map(({ database }) => database)).not.toContain('other-deploy');
    expect((await db('cyberia-content').listCollections({ name: 'cyberiamarkets' }).toArray()).length).toBe(0);
  });

  it('plans exactly what each database loses and keeps, then empties the content and deletes only the Files no other document references', async () => {
    const include = { runtime: false, objectLayer: false, sagaEngine: false };
    const { plan, result } = await cleanWorkspace({ provider: Mongo, endpoint, scopes, include });
    expect(result).toBeNull();
    const empties = plan.databases.find(({ database }) => database === 'cyberia-content').empties;
    expect(empties).toContainEqual(
      expect.objectContaining({ api: 'cyberia-map', collection: 'cyberiamaps', documents: 2 }),
    );
    expect(plan.databases.find(({ database }) => database === 'cyberia').empties).toEqual([]);
    expect(plan.purge).toBeNull();
    expect(plan.kept).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ collection: 'cyberiaplayers', class: 'runtime scope (--include-runtime)' }),
        expect.objectContaining({
          collection: 'cyberiasagaworkflows',
          class: 'saga-engine scope (--include-saga-engine)',
        }),
        expect.objectContaining({ collection: 'users', class: 'platform' }),
      ]),
    );
    expect(await count('cyberia-content', 'cyberiamaps')).toBe(2);

    const revalidate = vi.fn(async () => {});
    const purge = vi.fn();
    const applied = await cleanWorkspace({
      provider: Mongo,
      endpoint,
      scopes,
      include,
      purge,
      revalidate,
      apply: true,
    });
    expect(revalidate).toHaveBeenCalledWith(applied.plan);
    expect(purge).not.toHaveBeenCalled();
    expect(applied.result).toMatchObject({ failed: null, remaining: [] });
    expect(applied.result.completed).toContainEqual(
      expect.objectContaining({ scope: 'content', api: 'cyberia-map', documents: 2, files: 1 }),
    );
    for (const collection of ['cyberiamaps', 'cyberiaquests', 'cyberiaeconomies'])
      expect(await count('cyberia-content', collection)).toBe(0);
    expect((await db('cyberia-content').collection('cyberiamaps').indexes()).map(({ name }) => name)).toContain(
      'code_1',
    );
    expect(await db('cyberia').collection('files').distinct('_id')).toEqual([ids.shared]);
    expect(await count('cyberia', 'users')).toBe(1);
    expect(await count('cyberia', 'cyberiaplayers')).toBe(1);
    expect(await count('cyberia', 'cyberiasagaworkflows')).toBe(2);
    expect(await count('cyberia', 'cyberiacontentlifecycleevents')).toBe(1);
    expect(await count('other-deploy', 'cyberiamaps')).toBe(1);
  });

  it('empties the player records, the Object Layer by its purge and the workflows only when each one is asked for', async () => {
    const purge = vi.fn(async () => ({ objectLayers: 3, atlases: 1, kept: ['registered'] }));
    const { result } = await cleanWorkspace({
      provider: Mongo,
      endpoint,
      scopes,
      include: { runtime: true, objectLayer: true, sagaEngine: true },
      purge,
      apply: true,
    });
    expect(purge).toHaveBeenCalledTimes(1);
    expect(result.completed.map(({ scope }) => scope)).toEqual(
      expect.arrayContaining(['content', 'runtime', 'object-layer', 'saga-engine']),
    );
    expect(result.completed.find(({ scope }) => scope === 'object-layer')).toEqual({
      scope: 'object-layer',
      definitions: 3,
      atlases: 1,
      kept: 1,
    });
    expect(await count('cyberia', 'cyberiaplayers')).toBe(0);
    expect(await count('cyberia', 'cyberiasagaworkflows')).toBe(0);
    expect(await count('cyberia', 'users')).toBe(1);
    expect(await count('cyberia', 'cyberiacontentlifecycleevents')).toBe(1);
  });

  it('writes nothing when the target changed after the plan', async () => {
    const revalidate = async () => {
      throw new Error('The target of the drop changed after its plan');
    };
    await expect(
      cleanWorkspace({ provider: Mongo, endpoint, scopes, include: {}, revalidate, apply: true }),
    ).rejects.toThrow('changed after its plan');
    expect(await count('cyberia-content', 'cyberiamaps')).toBe(2);
  });

  it('stops at a failed step, names what it completed and what remains, and a rerun completes it', async () => {
    const { emptyCollection } = Mongo;
    const failing = {
      ...Mongo,
      emptyCollection: async (params) => {
        if (params.layout.collection === 'cyberiaquests') throw new Error('connection lost');
        return await emptyCollection(params);
      },
    };
    const include = { runtime: false, objectLayer: false, sagaEngine: false };
    const { result } = await cleanWorkspace({ provider: failing, endpoint, scopes, include, apply: true });
    expect(result.failed).toMatchObject({ scope: 'content', api: 'cyberia-quest', message: 'connection lost' });
    expect(result.completed.map(({ api }) => api)).toEqual(['cyberia-map']);
    expect(result.remaining.map(({ api }) => api)).toEqual(['cyberia-economy', 'cyberia-market']);
    expect(await count('cyberia-content', 'cyberiaquests')).toBe(1);
    expect(await count('cyberia-content', 'cyberiaeconomies')).toBe(1);

    const rerun = await cleanWorkspace({ provider: Mongo, endpoint, scopes, include, apply: true });
    expect(rerun.result).toMatchObject({ failed: null, remaining: [] });
    expect(rerun.result.completed.find(({ api }) => api === 'cyberia-map')).toMatchObject({ documents: 0 });
    expect(await count('cyberia-content', 'cyberiaquests')).toBe(0);
    expect(await count('cyberia-content', 'cyberiaeconomies')).toBe(0);
  });
});
