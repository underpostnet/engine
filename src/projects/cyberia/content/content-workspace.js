/**
 * The Cyberia collections of a deploy host by cleanup scope, the inspection of its content workspace and
 * the plan and run of its cleanup. Underpost owns every database operation (`src/db/data-operations.js`):
 * this module names the collections of each scope and runs those operations over them, scope after scope.
 *
 * Scopes, in cleanup order:
 * - `content`: each `cyberia-*` API the host mounts that is neither runtime state nor an item definition,
 *   the rule the domain configuration checks for the content partition.
 * - `runtime`: the player records. Only with `--include-runtime`.
 * - `object-layer`: the item definitions with their renders, atlases, Files and pins. Only the Object
 *   Layer purge empties them, and it keeps each definition ItemLedger registers.
 * - `saga-engine`: the Saga Engine workflows of every moderator, in the main database. Only with
 *   `--include-saga-engine`, on a development host.
 *
 * Every other collection stays: users, platform records, content releases, lifecycle journals, server and
 * map registries, procedural records. Several databases take no single transaction: each step reports on
 * its own, and a rerun completes what an interrupted run left.
 *
 * @module src/projects/cyberia/content/content-workspace.js
 * @namespace CyberiaContentWorkspace
 */
import mongoose from 'mongoose';
import { MongooseDB } from '../../../db/mongo/mongoose-db.js';
import { ITEM_DEFINITION_APIS } from '../catalog/object-layer-catalog.js';
import { CYBERIA_PLAYER_APIS, CYBERIA_RUNTIME_APIS } from '../stack/domain-ownership.js';

/** The API that holds the Saga Engine workflows. */
const SAGA_ENGINE_API = 'cyberia-saga-workflow';

/**
 * The cleanup scopes, in order, each with the option that adds it to a cleanup ('' when every cleanup
 * holds it) and the operation that empties it.
 * @memberof CyberiaContentWorkspace
 */
export const WORKSPACE_SCOPES = Object.freeze({
  content: Object.freeze({ option: '', operation: 'empty' }),
  runtime: Object.freeze({ option: '--include-runtime', operation: 'empty' }),
  'object-layer': Object.freeze({ option: 'reset, or content object-layer --drop', operation: 'purge' }),
  'saga-engine': Object.freeze({ option: '--include-saga-engine', operation: 'empty' }),
});

/**
 * The APIs of each cleanup scope among the APIs a host mounts.
 * @param {string[]} apis - The APIs of the host path.
 * @returns {Record<keyof WORKSPACE_SCOPES, string[]>}
 * @memberof CyberiaContentWorkspace
 */
export const workspaceScopes = (apis) => ({
  content: apis.filter(
    (api) => api.startsWith('cyberia-') && !CYBERIA_RUNTIME_APIS.includes(api) && !ITEM_DEFINITION_APIS.includes(api),
  ),
  runtime: CYBERIA_PLAYER_APIS.filter((api) => apis.includes(api)),
  'object-layer': ITEM_DEFINITION_APIS.filter((api) => api !== 'file' && apis.includes(api)),
  'saga-engine': apis.includes(SAGA_ENGINE_API) ? [SAGA_ENGINE_API] : [],
});

/** What a collection of no cleanup scope is: runtime records, a platform collection, or one no model owns. */
const keptClass = (owner) =>
  CYBERIA_RUNTIME_APIS.includes(owner) ? 'runtime records' : owner ? 'platform' : 'no model';

/** What a collection of a scope a cleanup leaves out is: its scope, and how a cleanup takes it. */
const scopeClass = (scope) => `${scope} scope (${WORKSPACE_SCOPES[scope].option})`;

/** The layout of the collection of an API. */
const layoutOfApi = async (provider, api) =>
  provider.layoutOf({ collection: await MongooseDB.collectionName(api), owner: api });

/** One collection as a report names it: where it is, what it holds and the File ids it references. */
const collectionView = (api, { database, collection, exists, documents, fileReferences }) => ({
  api,
  database,
  collection,
  exists,
  documents,
  fileReferences: { paths: fileReferences.paths, distinct: fileReferences.distinct },
});

/** The workflows of each moderator in the workflow collection, by username where the user exists: a workflow names its moderator by user id. */
async function workflowOwners(endpoint) {
  const database = endpoint.databaseOf(SAGA_ENGINE_API);
  const workflows = endpoint.db(database).collection(await MongooseDB.collectionName(SAGA_ENGINE_API));
  const groups = await workflows
    .aggregate([{ $group: { _id: '$createdBy', workflows: { $sum: 1 }, sagas: { $addToSet: '$sagaCode' } } }])
    .toArray();
  const users = endpoint.db(endpoint.databaseOf('user')).collection(await MongooseDB.collectionName('user'));
  const names = new Map(
    (
      await users
        .find(
          {
            _id: {
              $in: groups
                .map(({ _id }) => String(_id ?? ''))
                .filter((id) => mongoose.isValidObjectId(id))
                .map((id) => new mongoose.mongo.ObjectId(id)),
            },
          },
          { projection: { username: 1 } },
        )
        .toArray()
        .catch(() => [])
    ).map(({ _id, username }) => [String(_id), username]),
  );
  return groups
    .map(({ _id, workflows: count, sagas }) => ({
      moderator: names.get(String(_id)) ?? String(_id),
      workflows: count,
      sagas: sagas.filter(Boolean).sort(),
    }))
    .sort((a, b) => a.moderator.localeCompare(b.moderator));
}

/**
 * Inspects the Cyberia collections of a host: each collection of each scope with its database, documents
 * and File references, the workflows of each moderator, and every other collection of the databases of
 * the host with the class that keeps it. Reads only.
 * @param {Object} params
 * @param {import('../../../db/data-operations.js').DataOperationsProvider} params.provider
 * @param {Object} params.endpoint - {@link import('../../../db/mongo/mongo-collection-operations.js').openEndpoint}.
 * @param {ReturnType<typeof workspaceScopes>} params.scopes
 * @returns {Promise<{server:string, databases:string[], scopes:Object, kept:Object[]}>}
 * @memberof CyberiaContentWorkspace
 */
export async function inspectWorkspace({ provider, endpoint, scopes }) {
  const report = { server: endpoint.server, databases: endpoint.databases, scopes: {}, kept: [] };
  const planned = new Set();
  for (const [scope, apis] of Object.entries(scopes)) {
    const collections = [];
    for (const api of apis) {
      const inspected = await provider.inspectCollection({
        source: endpoint,
        layout: await layoutOfApi(provider, api),
      });
      planned.add(`${inspected.database}\n${inspected.collection}`);
      collections.push(collectionView(api, inspected));
    }
    report.scopes[scope] = {
      ...WORKSPACE_SCOPES[scope],
      collections,
      ...(scope === 'saga-engine' && apis.length > 0 && { moderators: await workflowOwners(endpoint) }),
    };
  }
  for (const database of endpoint.databases)
    for (const { name } of await endpoint.db(database).listCollections({}, { nameOnly: true }).toArray()) {
      if (planned.has(`${database}\n${name}`)) continue;
      const { owner } = await MongooseDB.collectionOwner(name);
      report.kept.push({ database, collection: name, owner: owner || null, class: keptClass(owner) });
    }
  report.kept.sort((a, b) => `${a.database}.${a.collection}`.localeCompare(`${b.database}.${b.collection}`));
  return report;
}

/**
 * The steps of a cleanup: each collection of each scope it holds, in scope order. The `object-layer`
 * scope is one purge step.
 * @param {ReturnType<typeof workspaceScopes>} scopes
 * @param {{runtime?:boolean, objectLayer?:boolean, sagaEngine?:boolean}} include - The optional scopes.
 * @returns {Array<{scope:string, api?:string}>}
 * @memberof CyberiaContentWorkspace
 */
export const cleanupSteps = (scopes, { runtime = false, objectLayer = false, sagaEngine = false } = {}) => [
  ...scopes.content.map((api) => ({ scope: 'content', api })),
  ...(runtime ? scopes.runtime.map((api) => ({ scope: 'runtime', api })) : []),
  ...(objectLayer ? [{ scope: 'object-layer' }] : []),
  ...(sagaEngine ? scopes['saga-engine'].map((api) => ({ scope: 'saga-engine', api })) : []),
];

/**
 * Plans or runs a cleanup of the Cyberia collections of a host. The plan names each database and
 * collection it empties with its documents and File references, the Object Layer purge, and each
 * collection it keeps. A run empties step after step and stops at the first failure: its result names the
 * steps it completed, the step that failed and the steps that remain. A rerun completes them, and a rerun
 * of a completed cleanup finds nothing to do.
 * @param {Object} params
 * @param {import('../../../db/data-operations.js').DataOperationsProvider} params.provider
 * @param {Object} params.endpoint
 * @param {ReturnType<typeof workspaceScopes>} params.scopes
 * @param {Parameters<typeof cleanupSteps>[1]} params.include
 * @param {() => Promise<Object>} [params.purge] - The Object Layer purge of the host.
 * @param {(plan:Object) => Promise<void>} [params.revalidate] - Checks the target again before the first write.
 * @param {boolean} [params.apply=false]
 * @returns {Promise<{plan:Object, result:Object|null}>}
 * @memberof CyberiaContentWorkspace
 */
export async function cleanWorkspace({ provider, endpoint, scopes, include, purge, revalidate, apply = false }) {
  const inspected = await inspectWorkspace({ provider, endpoint, scopes });
  const steps = cleanupSteps(scopes, include);
  const viewOf = ({ scope, api }) => inspected.scopes[scope].collections.find((collection) => collection.api === api);
  const empties = new Set(steps.map(({ scope, api }) => api ?? scope));
  const plan = {
    server: inspected.server,
    databases: inspected.databases.map((database) => ({
      database,
      empties: steps
        .filter(({ api }) => api)
        .map(viewOf)
        .filter((view) => view.database === database)
        .map(({ api, collection, documents, fileReferences }) => ({ api, collection, documents, fileReferences })),
    })),
    purge: include.objectLayer ? inspected.scopes['object-layer'].collections : null,
    ...(include.sagaEngine && { moderators: inspected.scopes['saga-engine'].moderators ?? [] }),
    kept: [
      ...Object.entries(inspected.scopes)
        .filter(([scope]) => !empties.has(scope))
        .flatMap(([scope, { collections }]) =>
          collections
            .filter(({ api }) => !empties.has(api))
            .map(({ api, database, collection }) => ({ database, collection, owner: api, class: scopeClass(scope) })),
        ),
      ...inspected.kept,
    ],
  };
  if (!apply) return { plan, result: null };
  await revalidate?.(plan);
  const result = { completed: [], failed: null, remaining: [] };
  for (const [index, step] of steps.entries()) {
    try {
      if (step.scope === 'object-layer') {
        const purged = await purge();
        result.completed.push({
          scope: step.scope,
          definitions: purged.objectLayers,
          atlases: purged.atlases,
          kept: purged.kept.length,
        });
        continue;
      }
      const { result: emptied } = await provider.emptyCollection({
        source: endpoint,
        layout: await layoutOfApi(provider, step.api),
        apply: true,
      });
      const { database, collection } = viewOf(step);
      result.completed.push({
        scope: step.scope,
        api: step.api,
        database,
        collection,
        documents: emptied.documents,
        files: emptied.files,
      });
    } catch (error) {
      result.failed = { ...step, message: error.message, ...(error.operationId && { operationId: error.operationId }) };
      result.remaining = steps.slice(index + 1);
      break;
    }
  }
  return { plan, result };
}
