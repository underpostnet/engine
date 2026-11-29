/**
 * What names the item labels of a saga package outside it, from every source this host reads: the
 * catalog binding of a label, each stored document the candidate does not compile, each other saga, and
 * each instance snapshot of the content artifact. Each reference names its source, its words and the
 * document that makes it, as that document runs: a cleanup keeps what runs, and a repair reads how it
 * runs ({@link usageEvidence}).
 *
 * @module src/projects/cyberia/saga/saga-external-usage.js
 * @namespace CyberiaSagaExternalUsage
 */
import canonicalize from 'canonicalize';
import { collectInstanceItemIds } from '../../../api/cyberia-instance/cyberia-instance-items.js';
import { entityTypeDefaultKey, optionalContentArtifact, readBackupContent } from '../content/content-artifact.js';

/** The words of a document of each content collection, and what a reference shows of it. */
const COLLECTIONS = Object.freeze({
  entityDefaults: {
    words: (doc) => `entity default ${doc.entityType} of ${(doc.liveItemIds ?? []).join(' + ')}`,
    document: ({ entityType, behavior = '', ...lists }) => ({
      kind: 'entity-default',
      entityType,
      ...Object.fromEntries(
        ['liveItemIds', 'deadItemIds', 'dropItemIds', 'inventoryItemsIds', 'overrideItemsIdsState'].map((field) => [
          field,
          lists[field] ?? [],
        ]),
      ),
      behavior,
    }),
  },
  maps: {
    words: (doc) => `map ${doc.code}`,
    document: ({ code }, label, entities) => ({
      kind: 'map',
      code,
      places: entities.filter(({ objectLayerItemIds = [] }) => objectLayerItemIds.includes(label)).length,
    }),
  },
  actions: { words: (doc) => `action ${doc.code}`, document: ({ code }) => ({ kind: 'action', code }) },
  quests: { words: (doc) => `quest ${doc.code}`, document: ({ code }) => ({ kind: 'quest', code }) },
});

/** The item labels one document names, as a world collects them. */
const namesOf = (collection, doc) => collectInstanceItemIds({ [collection]: [doc] });

/** The item labels a skill names: its trigger and what it summons. */
const skillNames = ({ triggerItemId, skills = [] }) =>
  [triggerItemId, ...skills.map(({ summonedEntityItemId }) => summonedEntityItemId)].filter(Boolean);

/**
 * What names each item label and definition id of a package outside it.
 * @param {Object} params
 * @param {Object} params.models - The models of the report.
 * @param {Object} params.semantic - The semantic input of the candidate: `code`, `compiled`, `context`, `package`.
 * @param {Object} params.report - Its completeness report.
 * @returns {Promise<{external:Map<string,Array<{source:string, text:string, document:Object}>>, complete:boolean}>}
 *   `complete` is false when a source cannot be read.
 * @memberof CyberiaSagaExternalUsage
 */
export async function externalReferences({ models, semantic, report }) {
  const { code, compiled, context } = semantic;
  const own = new Set((semantic.package.definitions ?? []).map(({ id }) => id));
  const labels = Object.entries(context.labels ?? {})
    .filter(([, id]) => own.has(id))
    .map(([label]) => label);
  const wanted = new Set(labels);
  const external = new Map();
  const note = (key, source, text, document) => {
    if (wanted.has(key) || own.has(key)) external.set(key, [...(external.get(key) ?? []), { source, text, document }]);
  };
  const noteDocument = (collection, doc, source, where) => {
    const { words, document } = COLLECTIONS[collection];
    for (const label of namesOf(collection, doc))
      note(label, source, `The ${where(words(doc))} names it`, document(doc, label, doc.entities ?? []));
  };
  const artifact = optionalContentArtifact();
  let complete = Boolean(artifact);

  for (const [label, cid] of await models.CyberiaItemCatalog.resolve(labels))
    note(label, 'binding', `The catalog binds ${label} to ${cid}: it runs at runtime`, { kind: 'binding', cid });

  const families = compiled.families;
  const compiledDefaults = new Map(
    (families.entityTypeDefaults ?? []).map((entry) => [canonicalize(entityTypeDefaultKey(entry)), entry]),
  );
  const ownCodes = (family) => (families[family] ?? []).map(({ code: entry }) => entry);
  const ownTriggers = (families.skills ?? []).map(({ triggerItemId }) => triggerItemId);
  const $in = { $in: labels };
  const [defaults, maps, quests, actions, skills] = await Promise.all([
    models.CyberiaEntityTypeDefault.find({
      $or: ['liveItemIds', 'deadItemIds', 'dropItemIds', 'inventoryItemsIds'].map((field) => ({ [field]: $in })),
    }).lean(),
    models.CyberiaMap.find(
      { 'entities.objectLayerItemIds': $in },
      { code: 1, 'entities.objectLayerItemIds': 1 },
    ).lean(),
    models.CyberiaQuest.find({
      code: { $nin: ownCodes('quests') },
      $or: [{ 'steps.objectives.itemId': $in }, { 'rewards.itemId': $in }],
    }).lean(),
    models.CyberiaAction.find({
      code: { $nin: ownCodes('actions') },
      $or: [
        'shopItems.itemId',
        'shopItems.priceItemId',
        'craftRecipes.ingredients.itemId',
        'craftRecipes.outputItems.itemId',
        'buybackItems',
        'burnItems',
        'market.itemIds',
      ].map((field) => ({ [field]: $in })),
    }).lean(),
    models.CyberiaSkill.find({
      triggerItemId: { $nin: ownTriggers },
      $or: [{ triggerItemId: $in }, { 'skills.summonedEntityItemId': $in }],
    }).lean(),
  ]);
  const stored = (words) => `stored ${words}`;
  for (const doc of defaults) {
    const compiledDefault = compiledDefaults.get(canonicalize(entityTypeDefaultKey(doc)));
    const internal = compiledDefault ? namesOf('entityDefaults', compiledDefault) : new Set();
    const { words, document } = COLLECTIONS.entityDefaults;
    for (const label of namesOf('entityDefaults', doc))
      if (!internal.has(label)) note(label, 'stored', `The ${stored(words(doc))} names it`, document(doc));
  }
  for (const [collection, docs] of [
    ['maps', maps],
    ['quests', quests],
    ['actions', actions],
  ])
    for (const doc of docs) noteDocument(collection, doc, 'stored', stored);
  for (const skill of skills)
    for (const label of skillNames(skill))
      note(label, 'stored', `The stored skill of ${skill.triggerItemId} names it`, {
        kind: 'skill',
        triggerItemId: skill.triggerItemId,
      });

  for (const { key, subject, sagas = [] } of report.rows)
    if (key === `usage:${subject}`)
      for (const saga of sagas.filter((entry) => entry !== code))
        note(subject, 'saga', `Saga ${saga} uses it`, { kind: 'saga', code: saga });
  for (const id of own)
    for (const reference of artifact?.context.referencedBy?.[id] ?? [])
      if (![code, undefined].includes(artifact.context.sources[reference.id]))
        note(
          id,
          'saga',
          `${reference.id} of saga ${artifact.context.sources[reference.id]} names it in ${reference.field}`,
          { kind: 'saga', code: artifact.context.sources[reference.id] },
        );

  for (const instance of artifact?.manifest.instances ?? []) {
    let content;
    try {
      content = readBackupContent(artifact.instanceDir(instance));
    } catch {
      complete = false;
      continue;
    }
    const where = (words) => `${words} of the instance snapshot ${instance}`;
    for (const collection of Object.keys(COLLECTIONS))
      for (const doc of content[collection] ?? []) noteDocument(collection, doc, 'snapshot', where);
    for (const skill of content.skills ?? [])
      for (const label of skillNames(skill))
        note(label, 'snapshot', `The skill of ${skill.triggerItemId} of the instance snapshot ${instance} names it`, {
          kind: 'skill',
          triggerItemId: skill.triggerItemId,
        });
  }
  return { external, complete };
}

/**
 * What a repair reads of how a world runs an item label: each external reference to the label, and for
 * each entity default among them, the maps of the same source that place what that default shows alive.
 * @param {Map<string,Object[]>} external - {@link externalReferences}.
 * @param {string} label
 * @returns {Array<{source:string, text:string, document:Object}>}
 * @memberof CyberiaSagaExternalUsage
 */
export function usageEvidence(external, label) {
  const references = external.get(label) ?? [];
  const placements = references
    .filter(({ document }) => document.kind === 'entity-default')
    .flatMap(({ source, document }) =>
      document.liveItemIds.flatMap((live) =>
        (external.get(live) ?? []).filter((entry) => entry.source === source && entry.document.kind === 'map'),
      ),
    );
  return [...new Map([...references, ...placements].map((entry) => [entry.text, entry])).values()];
}
