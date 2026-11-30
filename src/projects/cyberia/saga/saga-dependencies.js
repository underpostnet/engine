/**
 * The live dependencies of a saga workflow: the live documents its approved stages read and its
 * publication writes over, and the content artifact and runtime contract it was validated on.
 *
 * The first procedural run of the approved revision records them as the baseline of the workflow
 * ({@link captureDependencies}), and the revision locks from then on: the world of the saga, each world
 * that owns a map or a place of the saga, each map of the saga, each universe that holds one of those
 * worlds, the conf of the world, and each economy and market the candidate drafts. A dependency names
 * its document by kind and code, with its revision, or with a fingerprint of what the saga reads of
 * it: the placements of a map ({@link placementsDigest}), the economy of a conf, the digest of the
 * artifact and of the contract. A change to any other document, or to another field of a map, never
 * touches the workflow.
 *
 * A dependency that changed after the baseline, or after the topology candidate took its document,
 * makes the workflow stale ({@link refreshStale}): no run, approval or publication continues, and only
 * a reset of the workflow starts again on the live state. A workflow never merges a live change. The
 * check runs until the publication writes: from then on the publication changes those documents itself.
 *
 * @module src/projects/cyberia/saga/saga-dependencies.js
 * @namespace CyberiaSagaDependencies
 */
import { createHash } from 'node:crypto';
import canonicalize from 'canonicalize';
import { DataBaseProviderService } from '../../../db/database-provider.js';
import { contentCheckoutRevision, optionalContentArtifact } from '../content/content-artifact.js';
import { runtimeContractDigest } from './content-cli.js';
import { SAGA_RUN_ACTOR } from './saga-auto-run-planner.js';
import { placementsDigest } from './saga-report.js';
import { historyEntry, publicationState, revisionLocked, staleMessage } from './saga-workflow.js';

const httpError = (status, message) => Object.assign(new Error(message), { status, expected: true });
const sha = (value) => `sha256:${createHash('sha256').update(canonicalize(value)).digest('hex')}`;

/** What each kind of dependency names, in words. */
const NOUNS = Object.freeze({
  artifact: 'The content artifact',
  contract: 'The runtime contract',
  instance: 'World',
  universe: 'Universe',
  map: 'Map',
  conf: 'The conf of world',
  economy: 'Economy',
  market: 'Market',
});

/** The publication states before the publication writes: the dependencies still hold the baseline. */
const UNWRITTEN = Object.freeze(['not-started', 'preparing', 'failed']);

/**
 * The content a validation checks against: the digest of the served content artifact and of the
 * runtime contract.
 * @returns {{contentDigest:string, contract:string}}
 * @memberof CyberiaSagaDependencies
 */
export const validationBasis = () => ({
  contentDigest: optionalContentArtifact()?.manifest.contentDigest ?? '',
  contract: runtimeContractDigest(),
});

/**
 * What answers an AI request: the validation basis and the generator, the commit of the content
 * checkout. A new generator answers a request again.
 * @returns {{contentDigest:string, contract:string, generator:string}}
 * @memberof CyberiaSagaDependencies
 */
export const requestBasis = () => ({ ...validationBasis(), generator: contentCheckoutRevision() });

/** One dependency: its document and the version the live state holds, null for no document. */
const entryOf = (kind, code, version) => ({ key: `${kind}:${code}`, kind, code, version });

/** The dependencies of some codes of one kind: each code with the revision of its document, or null. */
const revisions = (kind, codes, documents, codeField = 'code') => {
  const found = new Map(documents.map((document) => [document[codeField], document.revision ?? 1]));
  return codes.map((code) => entryOf(kind, code, found.get(code) ?? null));
};

/** The live models a dependency read uses; a host without universes has none of them. */
const modelsOf = (options) => {
  const served = DataBaseProviderService.servedModels(options);
  return Object.fromEntries(
    ['CyberiaInstance', 'CyberiaUniverse', 'CyberiaMap', 'CyberiaInstanceConf', 'CyberiaEconomy', 'CyberiaMarket'].map(
      (name) => [name, served[name] ?? null],
    ),
  );
};

/** The documents of a model whose field is one of some values, with their code and revision. */
const findAll = (Model, field, values, projection = { code: 1, revision: 1 }) =>
  Model && values.length > 0 ? Model.find({ [field]: { $in: values } }, projection).lean() : [];

/**
 * The scope of the baseline of an approved revision: the world of the saga, the worlds that own a map
 * or a place of the saga, the maps of the saga, and the economies and markets its drafts change.
 * @param {Object} params
 * @param {Object} params.compiled - The approved revision compiled, its world drafts over it.
 * @param {Object[]} params.drafts - Its world drafts.
 * @param {Object} params.options - The API context.
 * @returns {Promise<{world:string, instances:string[], maps:string[], economies:string[], markets:string[]}>}
 * @memberof CyberiaSagaDependencies
 */
export async function dependencyScope({ compiled, drafts, options }) {
  const world = compiled.instance.code;
  const maps = [...new Set(compiled.saga.mapCodes ?? [])].sort();
  const places = [...new Set([...maps, ...(compiled.saga.placeCodes ?? [])])];
  const owners = await findAll(modelsOf(options).CyberiaInstance, 'cyberiaMapCodes', places, { code: 1 });
  const drafted = (domain) => drafts.filter((draft) => draft.domain === domain).map(({ code }) => code);
  return {
    world,
    instances: [...new Set([world, ...owners.map(({ code }) => code)])].sort(),
    maps,
    economies: drafted('economy').sort(),
    markets: drafted('market').sort(),
  };
}

/**
 * The dependencies of a scope as the live state holds them now, in key order. Each universe that holds
 * a world of the scope is one. `extra` names more worlds and universes to read by code.
 * @param {Object} scope - {@link dependencyScope}.
 * @param {Object} options - The API context.
 * @param {{instances?:string[], universes?:string[]}} [extra]
 * @returns {Promise<Object[]>} `{ key, kind, code, version }` each.
 * @memberof CyberiaSagaDependencies
 */
export async function readDependencies(scope, options, extra = {}) {
  const models = modelsOf(options);
  const codes = [...new Set([...scope.instances, ...(extra.instances ?? [])])].sort();
  const universes = extra.universes ?? [];
  const [instances, maps, members, named, confs, economies, markets] = await Promise.all([
    findAll(models.CyberiaInstance, 'code', codes),
    findAll(models.CyberiaMap, 'code', scope.maps, { code: 1, gridX: 1, gridY: 1, entities: 1 }),
    findAll(models.CyberiaUniverse, 'instances.instanceCode', scope.instances),
    findAll(models.CyberiaUniverse, 'code', universes),
    findAll(models.CyberiaInstanceConf, 'instanceCode', [scope.world], { instanceCode: 1, economyCode: 1 }),
    findAll(models.CyberiaEconomy, 'code', scope.economies),
    findAll(models.CyberiaMarket, 'code', scope.markets),
  ]);
  const basis = validationBasis();
  const held = new Map([...members, ...named].map((universe) => [universe.code, universe]));
  return [
    entryOf('artifact', 'content', basis.contentDigest || null),
    entryOf('contract', 'runtime', basis.contract || null),
    ...revisions('instance', codes, instances),
    ...scope.maps.map((code) => {
      const map = maps.find((entry) => entry.code === code);
      return entryOf('map', code, map ? placementsDigest(map) : null);
    }),
    ...revisions('universe', [...new Set([...held.keys(), ...universes])], [...held.values()]),
    entryOf('conf', scope.world, confs.length > 0 ? (confs[0].economyCode ?? '') : null),
    ...revisions('economy', scope.economies, economies),
    ...revisions('market', scope.markets, markets),
  ].sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * The baseline of a workflow: its scope, each dependency the live state holds now, and their digest.
 * @param {{compiled:Object, drafts:Object[], options:Object}} params - See {@link dependencyScope}.
 * @returns {Promise<{scope:Object, entries:Object[], digest:string}>}
 * @memberof CyberiaSagaDependencies
 */
export async function captureDependencies(params) {
  const scope = await dependencyScope(params);
  const entries = await readDependencies(scope, params.options);
  return { scope, entries, digest: sha(entries) };
}

/** A version in words. */
const versionText = (version) =>
  version === null || version === ''
    ? 'none'
    : typeof version === 'number'
      ? `revision ${version}`
      : version.replace(/^sha256:/, '').slice(0, 12);

/** What changed of one dependency, in words. */
function changeMessage({ kind, code, expected, current }) {
  const name = ['artifact', 'contract'].includes(kind) ? NOUNS[kind] : `${NOUNS[kind]} ${code}`;
  if (kind === 'universe' && expected === undefined) return `${name} now holds a world of the saga`;
  if (kind === 'universe' && current === undefined) return `${name} no longer holds a world of the saga`;
  if (expected === null) return `${name} was created`;
  if (current === null) return `${name} was deleted`;
  return kind === 'map'
    ? `${name} changed its placements`
    : `${name} changed from ${versionText(expected)} to ${versionText(current)}`;
}

/**
 * The dependencies that differ between what a workflow expects and the live state: each one whose
 * version changed, each one the live state no longer names (a universe that no longer holds a world
 * of the scope), and each one it names now. `expected` or `current` is undefined for a dependency on
 * one side only.
 * @param {Object[]} expected
 * @param {Object[]} current
 * @returns {Array<{key:string, kind:string, code:string, expected:*, current:*, message:string}>}
 * @memberof CyberiaSagaDependencies
 */
export function dependencyChanges(expected, current) {
  const before = new Map(expected.map((entry) => [entry.key, entry]));
  const now = new Map(current.map((entry) => [entry.key, entry]));
  return [...new Set([...before.keys(), ...now.keys()])]
    .sort()
    .filter((key) => !before.has(key) || !now.has(key) || before.get(key).version !== now.get(key).version)
    .map((key) => {
      const { kind, code } = before.get(key) ?? now.get(key);
      const change = { key, kind, code, expected: before.get(key)?.version, current: now.get(key)?.version };
      return { ...change, message: changeMessage(change) };
    });
}

/**
 * What a workflow expects of the live state: its baseline, and the revision each world and universe of
 * its topology candidate starts from (null for one the publication creates).
 * @param {Object} workflow
 * @returns {Object[]}
 * @memberof CyberiaSagaDependencies
 */
export function expectedDependencies(workflow) {
  const entries = new Map(workflow.dependencies.entries.map((entry) => [entry.key, entry]));
  for (const [field, kind] of [
    ['instances', 'instance'],
    ['universes', 'universe'],
  ])
    for (const { code, baseRevision } of workflow.topology?.[field] ?? [])
      if (!entries.has(`${kind}:${code}`)) entries.set(`${kind}:${code}`, entryOf(kind, code, baseRevision));
  return [...entries.values()];
}

/** Whether the live state of a workflow is checked: its revision is locked and its publication wrote nothing. */
const checked = (workflow) =>
  revisionLocked(workflow) && UNWRITTEN.includes(publicationState(workflow.publicationRun ?? null));

/**
 * The changes of the live state a workflow depends on, read now: none before its revision locks or once
 * its publication wrote.
 * @param {Object} workflow - With its approval, baseline, runs and topology candidate.
 * @param {Object} options - The API context.
 * @returns {Promise<Object[]>} {@link dependencyChanges}.
 * @memberof CyberiaSagaDependencies
 */
export async function liveChanges(workflow, options) {
  if (!checked(workflow)) return [];
  const codes = (field) => (workflow.topology?.[field] ?? []).map(({ code }) => code);
  const current = await readDependencies(workflow.dependencies.scope, options, {
    instances: codes('instances'),
    universes: codes('universes'),
  });
  return dependencyChanges(expectedDependencies(workflow), current);
}

/**
 * Marks a workflow stale once a live dependency changed, and answers its stale state: the time and
 * each change, or null. A stale workflow stays stale until a reset.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {Object} params.workflow - With its approval, baseline, runs, topology candidate and stale state.
 * @param {Object} params.options - The API context.
 * @param {Date} [params.now]
 * @returns {Promise<{at:Date, changes:Object[]}|null>}
 * @memberof CyberiaSagaDependencies
 */
export async function refreshStale({ models, workflow, options, now = new Date() }) {
  if (workflow.stale) return workflow.stale;
  const changes = await liveChanges(workflow, options);
  return changes.length === 0 ? null : await markStale({ models, workflow, changes, now });
}

/**
 * Marks a workflow stale with some changes, once: the first mark stays until a reset.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {Object} params.workflow
 * @param {Array<{key:string, kind:string, code:string, expected:*, current:*, message:string}>} params.changes
 * @param {Date} [params.now]
 * @returns {Promise<{at:Date, changes:Object[]}>} The stale state the workflow holds.
 * @memberof CyberiaSagaDependencies
 */
export async function markStale({ models, workflow, changes, now = new Date() }) {
  const stale = { at: now, changes };
  const { modifiedCount } = await models.CyberiaSagaWorkflow.updateOne(
    { _id: workflow._id, stale: null },
    {
      $set: { stale },
      $push: {
        history: historyEntry('workflow.stale', SAGA_RUN_ACTOR, changes.map(({ message }) => message).join('; '), now),
      },
    },
  );
  if (modifiedCount > 0) return stale;
  return (await models.CyberiaSagaWorkflow.findById(workflow._id, { stale: 1 }).lean())?.stale ?? stale;
}

/**
 * Refuses to go on with a workflow whose live dependencies changed: it marks the workflow stale first.
 * @param {Object} params - {@link refreshStale}.
 * @throws {Error} 409 with the first change and the reset it needs.
 * @memberof CyberiaSagaDependencies
 */
export async function assertCurrent(params) {
  const stale = await refreshStale(params);
  if (stale) throw httpError(409, staleMessage(stale));
}

/** The fields of a workflow a dependency check reads. */
const CHECK_PROJECTION = Object.freeze({
  approval: 1,
  dependencies: 1,
  'proceduralRun.basis': 1,
  'candidates.revision': 1,
  'candidates.digest': 1,
  'topology.instances.code': 1,
  'topology.instances.baseRevision': 1,
  'topology.universes.code': 1,
  'topology.universes.baseRevision': 1,
  'publicationRun.status': 1,
  'publicationRun.steps.kind': 1,
  'publicationRun.steps.status': 1,
  stale: 1,
});

/**
 * Checks the live dependencies of a workflow and marks it stale once one changed: what a view of the
 * workflow does before it reads it.
 * @param {{models:Object, id:string, options:Object}} params
 * @returns {Promise<Object|null>} {@link refreshStale}.
 * @memberof CyberiaSagaDependencies
 */
export async function checkWorkflow({ models, id, options }) {
  const workflow = await models.CyberiaSagaWorkflow.findById(id, CHECK_PROJECTION).lean();
  return workflow ? await refreshStale({ models, workflow, options }) : null;
}
