/**
 * The completeness report of a saga: one deterministic row per dependency, each with its status, what
 * resolves it and the editor that owns it, and the readiness gates over the rows.
 *
 * The semantic input is a saga package as cyberia-content checks and compiles it: a workflow
 * candidate, or a saga of the served artifact. The runtime input is what the host stores: the catalog
 * bindings and renders, the maps and their placements, the quests, actions and dialogues, the skills,
 * the economies and markets, the map populations and item generations of the Procedural Engine, and
 * the saga memberships. Nothing here writes, and nothing guesses: a row names the stored document,
 * field, item, map or provider it read.
 *
 * The rows of quests, actions and coverage read the candidate. A document of the saga the database
 * lacks, or stores in another version, is `pending`: the publication writes it. It is never a finding
 * of the candidate. The economy of each terminal runs through the evaluator of the economy domain,
 * in the world of the saga as the publication leaves it: its stored state with the world drafts of the
 * candidate over it. A row that a definition of the saga can correct names it in `definition`; a row
 * that a world draft corrects names that document in `draft` (`<domain>:<code>`). Each world draft is
 * checked by the rules of its owner, against the store it was made from, with its impact on other worlds.
 * Each error and warning row names the domain that owns its correction and whether Repair with AI may
 * correct it ({@link REPAIR_FIELDS}): a definition of the saga package, or a world draft the owner of
 * that world document writes at the publication.
 *
 * Gates: `metadata` (the content rules), `composition` (the composition contract of the Procedural
 * Engine on each map), `narrative` (quest graph and dialogues), `gameplay`
 * (objective and capability coverage, sources, kill targets), `items` (the bindings of the stored links and skills),
 * `economy` (terminals and policies), `input` (the identity of each item the procedural run draws),
 * `visual` (renders and placements), `spatial` (maps and provider placements), `integration` (quest,
 * action, provider and dialogue links) and `runtime` (what the runtime runs).
 *
 * @module src/projects/cyberia/saga/saga-report.js
 * @namespace CyberiaSagaReport
 */
import { createHash } from 'node:crypto';
import canonicalize from 'canonicalize';
import { DataBaseProviderService } from '../../../db/database-provider.js';
import {
  DIALOGUE_MOODS,
  ITEM_DIALOGUE_PREFIX,
  SKILL_LOGIC_ID_VALUES,
  dialogueItemId,
  questTalkDialogueCode,
} from '../../../client/components/cyberia/SharedDefaultsCyberia.js';
import { bindingProblems } from '../catalog/catalog-consistency.js';
import { optionalContentArtifact, planContent, sourceObjectLayer } from '../content/content-artifact.js';
import { entityKey } from '../../../client/components/cyberia/MapPlacementCyberia.js';
import { mapContext } from '../content/foundation-context.js';
import { anchorsOf } from '../procedural/population/auto-run.js';
import { MANDATORY_ROLES } from '../procedural/population/composition-contract.js';
import { mapIntegrity } from '../procedural/population/map-integrity.js';
import { populationModels } from '../procedural/population/map-context.js';
import { MAP_MINIMUM } from '../procedural/population/placement-planner.js';
import { UNFINISHED, populationStatus } from '../procedural/population/population.js';
import {
  itemPolicyDefect,
  resolveEntityDefaultBuild,
  resolveEntityInventory,
} from '../../../api/cyberia-server-defaults/cyberia-server-defaults.js';
import {
  assertEconomyProfile,
  confEconomyCode,
  economyDocument,
  readEconomy,
  walletContract,
} from '../economy/economy-policy.js';
import { assertMarketProfile, marketDefect, scopeKeyOf } from '../economy/market-profile.js';
import { terminalItemIds, worldDiagnostics } from '../economy/terminal-diagnostics.js';
import { loadSagaAssociations } from './saga-associations.js';
import { toInstanceConfig } from '../instance/world-data.js';
import { collectInstanceItemIds, selectInstanceSkills } from '../../../api/cyberia-instance/cyberia-instance-items.js';
import {
  OBJECTIVE_PROBLEMS,
  composedEntitySignatures,
  compositionAudit,
  coverageWorld,
  mapItems,
  sagaCoverage,
} from './saga-coverage.js';
import { linksOf, planSync, syncModels } from './saga-sync.js';
import { draftLink, draftedMaps } from './saga-editor-context.js';
import { reviewDigest } from './saga-import.js';
import { METADATA_GATES, plural } from './saga-auto-run-planner.js';
import {
  EDGE_TYPES,
  ITEM_USAGE,
  gameplayGraph,
  graphItemIds,
  namedItemIds,
  nodeText,
  pathText,
} from './saga-gameplay-graph.js';
import { RENDER_STATES, currentDraft, renderCandidates, renderState } from './saga-render-readiness.js';
import { COMBAT_PROBLEMS, combatReadiness } from '../runtime/combat-readiness.js';
import { candidateSemantic, jsonDiff, withDrafts } from './saga-workflow.js';

/**
 * The gates of a report, in the order a moderator clears them.
 * @memberof CyberiaSagaReport
 */
export const REPORT_GATES = Object.freeze([
  { id: 'metadata', label: 'Metadata' },
  { id: 'composition', label: 'Composition' },
  { id: 'narrative', label: 'Narrative' },
  { id: 'gameplay', label: 'Gameplay' },
  { id: 'items', label: 'Items' },
  { id: 'economy', label: 'Economy' },
  { id: 'input', label: 'Procedural input' },
  { id: 'visual', label: 'Visual' },
  { id: 'spatial', label: 'Spatial' },
  { id: 'integration', label: 'Integration' },
  { id: 'runtime', label: 'Runtime' },
]);

/**
 * The status of a row: what the report found for one dependency.
 * @memberof CyberiaSagaReport
 */
export const REPORT_STATUS = Object.freeze({
  foundation: 'Available in foundation',
  defined: 'Defined in this saga',
  shared: 'Reused from another saga',
  'missing-definition': 'Missing semantic definition',
  'missing-binding': 'Missing runtime item binding',
  'missing-object-layer': 'Missing Object Layer definition',
  'missing-render': 'Missing required render',
  'invalid-render': 'Invalid render',
  'stale-render': 'Stale render candidate',
  fallback: 'Valid fallback render',
  'missing-map': 'Missing map',
  'missing-placement': 'Missing entity placement',
  'missing-provider': 'Missing provider',
  'missing-dialogue': 'Missing dialogue',
  'missing-relationship': 'Missing quest/action relationship',
  unused: 'Unused in gameplay',
  'invalid-capability': 'Invalid runtime capability',
  invalid: 'Invalid content',
  pending: 'Pending publication',
  ready: 'Ready',
  published: 'Published',
});

/**
 * What resolves a row: `generate` (a generation or a population makes it), `decide` (a moderator
 * chooses), `prepare` (the validation stores the definition its source holds), `broken` (a reference
 * names nothing this host stores), `publish` (the publication of the saga writes it), `sync`
 * (synchronize the saga), `shared` (it exists in another source), `excluded` (left out on purpose), or
 * `none`.
 * @memberof CyberiaSagaReport
 */
export const REPORT_REMEDIES = Object.freeze([
  'generate',
  'decide',
  'prepare',
  'broken',
  'publish',
  'sync',
  'shared',
  'excluded',
  'none',
]);

/**
 * The levels of a row: `error` blocks its gate, `warning` informs it, `pending` waits for the
 * publication, `ok` holds, and `excluded` is left out on purpose.
 * @memberof CyberiaSagaReport
 */
export const REPORT_LEVELS = Object.freeze(['error', 'warning', 'pending', 'ok', 'excluded']);

/** A row the publication of the saga writes. */
const PENDING = Object.freeze({ status: 'pending', level: 'pending', remedy: 'publish' });

const REPORT_MODELS = Object.freeze([
  'CyberiaMap',
  'CyberiaInstance',
  'CyberiaQuest',
  'CyberiaAction',
  'CyberiaDialogue',
  'CyberiaSkill',
  'CyberiaSaga',
  'CyberiaMarket',
  'CyberiaInstanceConf',
  'CyberiaEntityTypeDefault',
  'CyberiaEconomy',
  'CyberiaEconomicItemPolicy',
  'CyberiaItemCatalog',
  'ObjectLayer',
  'AtlasSpriteSheet',
  'CyberiaProceduralJob',
  'CyberiaProceduralJobItem',
  'CyberiaProceduralPopulation',
]);

/**
 * The models a report reads.
 * @param {import('../../../api/types.js').ApiRouterContext} options
 * @returns {Object<string,import('mongoose').Model>}
 * @memberof CyberiaSagaReport
 */
export const reportModels = (options) => ({
  ...syncModels(options),
  ...Object.fromEntries(REPORT_MODELS.map((name) => [name, DataBaseProviderService.getModel(name, options)])),
});

const slugOf = (id) => id.slice(id.indexOf('.') + 1);
const kindOf = (id) => id.slice(0, id.indexOf('.'));
/**
 * The semantic input of a saga the served artifact holds: its record, its documents and its context.
 * @param {string} code
 * @returns {{code:string, source:{kind:'artifact'}, findings:[], compiled:Object, context:Object, package:Object}}
 * @throws {Error} 404 when the artifact holds no such saga.
 * @memberof CyberiaSagaReport
 */
export function artifactSemantic(code) {
  const artifact = optionalContentArtifact();
  if (!artifact?.manifest.sagas.includes(code))
    throw Object.assign(new Error(`The served content artifact holds no saga ${code}`), {
      status: 404,
      expected: true,
    });
  const { saga, instance, families } = artifact.saga(code);
  return {
    code,
    source: { kind: 'artifact', contentDigest: artifact.manifest.contentDigest },
    findings: [],
    compiled: { saga, instance, families },
    context: artifact.context,
    package: {
      saga: { code: saga.code, name: saga.name, description: saga.description },
      references: saga.references,
      definitions: saga.definitions,
    },
  };
}

/**
 * The domain that owns the correction of a row of a gate the metadata stage does not correct.
 * @memberof CyberiaSagaReport
 */
export const GATE_OWNERS = Object.freeze({
  items: 'item-catalog',
  visual: 'procedural',
  spatial: 'topology',
  integration: 'providers',
  runtime: 'runtime',
});

/**
 * The fields each error and warning row carries about its correction: `findingId` names the finding (its
 * row key and message), `ownerDomain` the domain whose document changes, `repairScope` what Repair with
 * AI writes for it (`definition`: the definition the row names; `world-draft`: a draft of the world
 * document the row names in `draft`, or that definition; else `none`), `requiredContext` what such a
 * repair reads besides the package, each with whether this host holds it, and `repairableByMetadata`
 * whether Repair with AI takes it. The row `definition` is its source definition, `reference` the
 * definition an unknown reference names and `link` the editor of its owner.
 * @memberof CyberiaSagaReport
 */
export const REPAIR_FIELDS = Object.freeze([
  'findingId',
  'ownerDomain',
  'repairScope',
  'requiredContext',
  'repairableByMetadata',
]);

/**
 * The fields of {@link REPAIR_FIELDS} of a finding row, from what the row names and what the host holds:
 * the owner a section sets (`owner`), the world draft it names, its gate, its remedy, the definition it
 * names and the unknown definition it names.
 * @param {Object} row - A report row of level `error` or `warning`.
 * @param {{world:boolean, foundation:Set<string>|null}} scope - Whether the candidate compiles into its
 *   target world, and the kinds of the definitions the foundation holds (null without an artifact).
 * @returns {{findingId:string, ownerDomain:string, repairScope:string, requiredContext:Object[], repairableByMetadata:boolean}}
 * @memberof CyberiaSagaReport
 */
export function findingOwnership(row, { world, foundation }) {
  const findingId = createHash('sha256').update(`${row.key}\n${row.message}`).digest('hex').slice(0, 16);
  const owned = (ownerDomain, requiredContext = []) => ({
    findingId,
    ownerDomain,
    repairScope: 'none',
    requiredContext,
    repairableByMetadata: false,
  });
  if (row.owner) return owned(row.owner);
  if (row.draft) {
    const context = [{ name: 'world', available: world }];
    const domain = row.draft.slice(0, row.draft.indexOf(':'));
    return world
      ? { ...owned(domain, context), repairScope: 'world-draft', repairableByMetadata: true }
      : owned(domain, context);
  }
  if (!METADATA_GATES.includes(row.gate)) return owned(GATE_OWNERS[row.gate] ?? row.gate);
  if (row.remedy === 'prepare') return owned('item-catalog');
  if (!row.definition) return owned('saga-package');
  if (row.reference?.foundationOnly) {
    const context = [{ name: 'foundation', available: Boolean(foundation) }];
    if (!foundation?.has(row.reference.kind)) return owned('foundation', context);
    return { ...owned('saga-package', context), repairScope: 'definition', repairableByMetadata: true };
  }
  return { ...owned('saga-package'), repairScope: 'definition', repairableByMetadata: true };
}

/**
 * The rows of a report, as each section adds them. An exclusion never waives a `mandatory` row. Each
 * error and warning row takes the fields of {@link REPAIR_FIELDS}; `scope` holds whether the candidate
 * compiles into its target world, and the kinds of the definitions the foundation holds (null when this
 * host holds no artifact).
 */
function rowBook(exclusions, scope) {
  const excluded = new Map(exclusions.map((exclusion) => [exclusion.key, exclusion]));
  const rows = [];
  const keys = new Set();
  const add = ({ key, level = 'ok', remedy = 'none', ...row }) => {
    let unique = key;
    for (let n = 2; keys.has(unique); n++) unique = `${key}#${n}`;
    keys.add(unique);
    const exclusion = !row.mandatory && !['ok', 'pending'].includes(level) && excluded.get(unique);
    const finding = !exclusion && ['error', 'warning'].includes(level);
    rows.push({
      key: unique,
      ...row,
      level: exclusion ? 'excluded' : level,
      remedy: exclusion ? 'excluded' : remedy,
      ...(exclusion && { exclusion: { reason: exclusion.reason, actor: exclusion.actor, at: exclusion.at } }),
      ...(finding && findingOwnership({ ...row, key: unique, remedy }, scope)),
    });
  };
  return { rows, add };
}

/** The kinds of the definitions the foundation of an artifact holds, or null without an artifact. */
const foundationKinds = (artifact) =>
  artifact
    ? new Set(
        Object.keys(artifact.context.definitions)
          .filter((id) => artifact.context.sources[id] === 'foundation')
          .map(kindOf),
      )
    : null;

/** The source of a definition: `foundation`, this saga (`defined`) or another saga (`shared`). */
const sourceStatus = (source, code) =>
  source === 'foundation' ? 'foundation' : source === code ? 'defined' : 'shared';

/**
 * The semantic gate: the findings of the content rules, and the source of each definition the saga
 * defines or names.
 */
function semanticRows({ add }, { code, findings, pkg, context }) {
  const own = new Set((pkg.definitions ?? []).map(({ id }) => id));
  for (const finding of findings)
    add({
      key: `semantic:${finding.id}`,
      category: 'semantic',
      gate: 'metadata',
      subject: finding.id,
      ...(own.has(finding.id) && { definition: finding.id }),
      ...(finding.reference && { reference: finding.reference }),
      status: finding.reference ? 'missing-definition' : 'invalid',
      level: 'error',
      remedy: finding.reference ? 'broken' : 'decide',
      message: finding.message,
      link: { view: 'package', path: finding.path ?? [] },
    });
  if (findings.length === 0)
    add({
      key: 'semantic:package',
      category: 'semantic',
      gate: 'metadata',
      subject: code,
      status: 'ready',
      message: 'The package passes the content rules',
      link: { view: 'package', path: [] },
    });
  for (const id of [...(pkg.definitions ?? []).map((definition) => definition.id), ...(pkg.references ?? [])]) {
    const source = context.sources?.[id] ?? (pkg.references?.includes(id) ? 'foundation' : code);
    add({
      key: `definition:${id}`,
      category: 'definitions',
      gate: 'metadata',
      subject: id,
      source,
      status: sourceStatus(source, code),
      message: source === code ? 'This saga defines it' : `Defined by ${source}`,
      link: { view: 'package', definition: id },
    });
  }
}

/** The procedural work that may give an item its render: its open populations and its generation jobs. */
async function proceduralWork(models, itemIds) {
  if (itemIds.length === 0) return { populations: new Map(), jobs: new Map() };
  const [populations, items] = await Promise.all([
    models.CyberiaProceduralPopulation.find(
      { 'targets.itemId': { $in: itemIds }, ...UNFINISHED },
      { mapCode: 1, cancelledAt: 1, publication: 1, 'targets.itemId': 1, updatedAt: 1 },
    )
      .sort({ updatedAt: -1 })
      .lean(),
    models.CyberiaProceduralJobItem.find({ targetItemId: { $in: itemIds } }, { jobId: 1, targetItemId: 1, status: 1 })
      .sort({ createdAt: -1 })
      .lean(),
  ]);
  const byItem = (entries, itemsOf) => {
    const out = new Map();
    for (const entry of entries) for (const itemId of itemsOf(entry)) if (!out.has(itemId)) out.set(itemId, entry);
    return out;
  };
  return {
    populations: byItem(populations, ({ targets }) =>
      targets.map(({ itemId }) => itemId).filter((id) => itemIds.includes(id)),
    ),
    jobs: byItem(items, ({ targetItemId }) => [targetItemId]),
  };
}

/** Where a render candidate comes from, in words, and the view that opens it. */
const candidateSource = ({ populationId, mapCode, draftRevision, jobId }, itemId) =>
  populationId
    ? {
        text: `map population ${populationId} of ${mapCode}, draft revision ${draftRevision}`,
        link: { view: 'procedural', populationId, itemId },
      }
    : jobId
      ? { text: `item generation ${jobId}`, link: { view: 'procedural', jobId } }
      : { text: 'the renders of the procedural run', link: { view: 'procedural', action: 'generate-item', itemId } };

/** The row of each render state an item can be in, beside its active render. */
const RENDER_ROWS = Object.freeze({
  candidate: () => ({ ...PENDING }),
  fallback: ({ strategy }) => ({ status: 'fallback', level: 'warning', remedy: 'publish', strategy }),
  'not-required': () => ({ status: 'unused', level: 'ok', remedy: 'none' }),
  stale: () => ({ status: 'stale-render', level: 'error', remedy: 'generate' }),
  invalid: () => ({ status: 'invalid-render', level: 'error', remedy: 'generate' }),
  missing: () => ({ status: 'missing-render', level: 'error', remedy: 'generate' }),
});

/**
 * The procedural input and visual gates of the items: every item the saga names or a gameplay path
 * reaches runs on a bound, published definition, and every item a gameplay path uses has a render
 * ({@link renderState}): its active render, or a valid candidate of the procedural run of the revision,
 * which the publication binds. A gameplay path reaches the dead state and the drops of each entity
 * default a map runs, though the saga never names them. An item only the saga defines has no binding
 * yet: its candidate is its render. An unbound item the foundation or another saga of the artifact
 * defines is prepared by the validation; any other identity defect blocks the procedural input.
 */
async function itemRows(
  { add },
  { models, code, compiled, context, artifact, associations, options, run, revision, usage, graph, itemTypeOf },
) {
  const itemIds = [
    ...new Set([
      ...(compiled.saga.itemIds ?? []),
      ...graph.items.filter(({ status }) => ['used', 'dependency'].includes(status)).map(({ itemId }) => itemId),
    ]),
  ].sort();
  const [problems, bindings] = await Promise.all([
    bindingProblems(models, itemIds),
    models.CyberiaItemCatalog.resolve(itemIds),
  ]);
  const proceduralModels = populationModels(options);
  const candidates = await renderCandidates(proceduralModels, run, revision);
  const work = await proceduralWork(
    models,
    itemIds.filter(
      (itemId) => !candidates.has(itemId) && ['unrendered', 'no-atlas'].includes(problems.get(itemId)?.problem),
    ),
  );
  const renders = new Map();
  for (const itemId of itemIds) {
    const id = context.labels?.[itemId] ?? '';
    const source = context.sources?.[id] ?? 'foundation';
    const problem = problems.get(itemId)?.problem ?? '';
    const own = source === code;
    const base = {
      key: `item:${itemId}`,
      category: 'items',
      gate: 'input',
      subject: itemId,
      itemType: itemTypeOf(itemId),
      source,
      sagas: associations.items[itemId] ?? [],
    };
    if (problem === 'unbound' && !own) {
      const prepared = Boolean(sourceObjectLayer(artifact, itemId, source));
      add({
        ...base,
        mandatory: true,
        status: 'missing-binding',
        level: 'error',
        remedy: prepared ? 'prepare' : 'broken',
        message: prepared
          ? `No definition is bound to ${itemId}: ${source} defines it, and Validate stores that definition and its binding`
          : `No definition is bound to ${itemId}: ${source} defines it, and neither this host nor the content artifact holds it`,
        link: { view: 'item-catalog', itemId },
      });
      continue;
    }
    if (['missing', 'draft', 'archived'].includes(problem)) {
      add({
        ...base,
        mandatory: true,
        status: 'missing-object-layer',
        level: 'error',
        remedy: 'decide',
        message: `${itemId} is bound to a ${problem === 'missing' ? 'definition this host does not store' : `${problem} definition`}`,
        link: { view: 'item-catalog', itemId },
      });
      continue;
    }
    const render = await renderState(proceduralModels, {
      itemId,
      problem,
      bound: bindings.get(itemId) ?? '',
      candidate: candidates.get(itemId),
      required: usage.get(itemId) ?? true,
    });
    renders.set(itemId, render);
    if (render.state === 'active') {
      add({
        ...base,
        gate: 'visual',
        status: sourceStatus(source, code) === 'shared' ? 'shared' : 'ready',
        message: render.reason,
      });
      continue;
    }
    const population = work.populations.get(itemId);
    const job = work.jobs.get(itemId);
    const from = render.from && candidateSource(render.from, itemId);
    const working = population
      ? `map population ${population._id} of ${population.mapCode} (${populationStatus(population)}) works on it, but its draft is not the candidate of the procedural run`
      : job
        ? `item generation ${job.jobId} (${job.status}) works on it`
        : '';
    add({
      ...base,
      gate: 'visual',
      ...RENDER_ROWS[render.state](render),
      message: [render.reason, from && `${render.cid} of ${from.text}`, working].filter(Boolean).join(' · '),
      link:
        from?.link ??
        (population
          ? { view: 'procedural', populationId: String(population._id), itemId }
          : job
            ? { view: 'procedural', jobId: String(job.jobId) }
            : { view: 'procedural', action: 'generate-item', itemId }),
    });
  }
  return renders;
}

/**
 * The skills the world of a candidate runs, as the world load selects them: each skill of the candidate,
 * and the stored skill of each other item the world names.
 * @param {Object} models - The models of the report.
 * @param {Object} compiled - The compiled candidate.
 * @param {string[]} itemIds - The items the world names.
 * @returns {Promise<Array<{triggerItemId:string, skills:Object[]}>>}
 * @memberof CyberiaSagaReport
 */
export async function worldSkills(models, compiled, itemIds) {
  const own = compiled.families.skills ?? [];
  const owned = new Set(own.map(({ triggerItemId }) => triggerItemId));
  const stored = await models.CyberiaSkill.find(
    { triggerItemId: { $in: itemIds.filter((itemId) => !owned.has(itemId)) } },
    { _id: 0, triggerItemId: 1, skills: 1 },
  ).lean();
  return [...own, ...stored];
}

/**
 * Each entity a map of the saga composes, as the game server spawns it: the entity default the runtime
 * picks for it (`resolveEntityDefaultBuild`), its resolved inventory (`resolveEntityInventory`) and its
 * combat readiness ({@link combatReadiness}). The combat rows and the procedural review read it.
 * @param {Object} params
 * @param {Object} params.models - The models of the report.
 * @param {string} params.code - The saga code.
 * @param {Object} params.compiled - The compiled candidate.
 * @param {Object} params.index - The context index of the candidate over the served content.
 * @returns {Promise<Array<{id:string, entityType:string, itemIds:string[], source:string, owned:boolean,
 *   build:Object|null, inventory:Object[], combat:Object, itemTypes:Object<string,string>}>>}
 * @memberof CyberiaSagaReport
 */
export async function composedEntities({ models, code, compiled, index }) {
  const ids = [
    ...new Set(
      [...(compiled.saga.mapCodes ?? []), ...(compiled.saga.placeCodes ?? [])].flatMap((mapCode) =>
        (index.definitions?.[`map.${mapCode}`]?.composition ?? []).map(({ entity }) => entity),
      ),
    ),
  ]
    .filter((id) => index.entities?.[id])
    .sort();
  if (ids.length === 0) return [];
  const defaults = compiled.families.entityTypeDefaults ?? [];
  const itemIds = [
    ...new Set([
      ...ids.flatMap((id) => index.entities[id].objectLayerItemIds),
      ...defaults.flatMap(({ liveItemIds = [], deadItemIds = [], dropItemIds = [], inventoryItemsIds = [] }) => [
        ...liveItemIds,
        ...deadItemIds,
        ...dropItemIds,
        ...inventoryItemsIds,
      ]),
    ]),
  ];
  const [run, conf] = await Promise.all([
    worldSkills(models, compiled, itemIds),
    models.CyberiaInstanceConf.findOne(
      { instanceCode: compiled.instance.code },
      { progressionRules: 1, skillRules: 1, maxChance: 1 },
    ).lean(),
  ]);
  const skills = new Map(run.map(({ triggerItemId, skills: list }) => [triggerItemId, list]));
  const summoned = [...skills.values()].flat().map(({ summonedEntityItemId }) => summonedEntityItemId);
  const { typeOf: itemTypeOf, statsOf } = await itemFactsOf(models, index, [
    ...new Set([...itemIds, ...summoned.filter(Boolean)]),
  ]);
  // The rules of the conf alone: the candidate gives the entity defaults, so no baseline merges in.
  const { progressionRules, skillRules, maxChance } = toInstanceConfig(conf, []);
  const itemTypes = Object.fromEntries(itemIds.map((itemId) => [itemId, itemTypeOf(itemId)]));
  return ids.map((id) => {
    const { entityType, objectLayerItemIds } = index.entities[id];
    const build = resolveEntityDefaultBuild({ entityType, itemIds: objectLayerItemIds }, defaults) ?? null;
    const source = index.sources?.[id] ?? 'foundation';
    return {
      id,
      entityType,
      itemIds: objectLayerItemIds,
      source,
      owned: source === code,
      build,
      inventory: build ? resolveEntityInventory(build, { itemTypes }) : [],
      combat: combatReadiness(
        { entityType, itemIds: objectLayerItemIds },
        {
          defaults,
          itemTypeOf,
          skillsOf: (itemId) => skills.get(itemId),
          statsOf,
          rules: { progressionRules, skillRules, maxChance },
        },
      ),
      itemTypes,
    };
  });
}

/**
 * The combat rows of the characters: each hostile bot a map of the saga composes must fight as the game
 * server spawns it ({@link combatReadiness}). A bot that cannot fight blocks the gameplay gate, and no
 * exclusion waives it.
 */
async function combatRows({ add }, input) {
  for (const { id, entityType, itemIds, owned, source, build, combat } of await composedEntities(input)) {
    if (entityType !== 'bot' || combat.behavior !== 'hostile') continue;
    const runs = build ? `runs the bot default of ${build.liveItemIds.join(' + ')}` : 'runs no bot default';
    const base = {
      key: `combat:${id}`,
      category: 'providers',
      gate: 'gameplay',
      subject: id,
      source,
      mandatory: true,
      ...(owned && { definition: id }),
      link: owned ? { view: 'package', definition: id } : { view: 'entity-engine', itemId: itemIds[0] },
    };
    if (combat.problems.length === 0)
      add({
        ...base,
        status: 'ready',
        message: `Hostile: fights with ${combat.attacks
          .map(
            ({ triggerItemId, logicEventId, summonedItemId, damage, chance }) =>
              `${logicEventId} of ${triggerItemId} (${summonedItemId || 'the skill default'}: ${damage} damage per hit, ${Math.round(chance * 100)}% to fire)`,
          )
          .join(', ')}`,
      });
    else
      add({
        ...base,
        status: 'missing-relationship',
        level: 'error',
        remedy: owned ? 'generate' : 'broken',
        message: [
          `Hostile bot ${id} ${runs} and wears ${combat.worn.join(', ') || 'nothing'}`,
          combat.problems.map((problem) => COMBAT_PROBLEMS[problem]).join('; '),
          ...Object.entries(combat.weaponStats).map(([itemId, problems]) => `${itemId}: ${problems.join(', ')}`),
          'Give its loadout a weapon inside the weapon bounds whose skill fires a projectile, or make it passive',
        ].join('. '),
      });
  }
}

/**
 * The role rows of the gameplay gate: each relationship whose item cannot play the role it gives it
 * ({@link gameplayGraph} `roles`), such as world content a bot drops or a quest asks a player to
 * collect. Each row names the revision, the source and its relationship, the item with its type, the
 * role and the rule, and how to repair it. Another path that reaches the item does not waive it.
 */
function roleRows({ add }, { graph, index, code, revision }) {
  for (const { from, itemId, itemType, type, label, problem, remedy } of graph.roles) {
    const definition = index.labels?.[itemId] ?? '';
    const owned = index.sources?.[definition] === code;
    add({
      key: `role:${from}:${type}:${itemId}`,
      category: 'items',
      gate: 'gameplay',
      subject: itemId,
      source: index.sources?.[definition] ?? 'foundation',
      ...(owned && { definition }),
      status: 'invalid',
      level: 'error',
      remedy: 'decide',
      message: `Revision ${revision}: ${nodeText(from)} ${EDGE_TYPES[type]} ${itemId} (${itemType || 'unknown type'}) as a ${label}: ${problem}. ${remedy}`,
      link: owned ? { view: 'package', definition } : { view: 'item-catalog', itemId },
    });
  }
}

/** The row category of each document kind of the gameplay graph. */
const DOCUMENT_CATEGORIES = Object.freeze({ entity: 'providers', dialogue: 'dialogues', skill: 'skills' });

/**
 * The gameplay gate of the items and documents of the saga ({@link gameplayGraph}): each item the saga
 * defines or names, with its usage path or why it has none, and each document of the saga no valid
 * path reaches. An item no content definition names but the catalog binds is a shared dependency. A
 * shared item only an invalid relationship names belongs to the row of that relationship. An unused
 * definition is a warning: the runtime runs without it, and only a moderator removes it.
 */
async function usageRows({ add }, { models, code, index, associations, graph }) {
  const unresolved = graph.items.filter(({ status }) => status === 'unresolved').map(({ itemId }) => itemId);
  const bound = await models.CyberiaItemCatalog.resolve(unresolved);
  const items = [];
  for (const item of graph.items) {
    const { itemId, owned, reached, path, reason } = item;
    const catalogued = item.status === 'unresolved' && bound.has(itemId);
    if ((catalogued && !reached) || (['invalid', 'outdated'].includes(item.status) && !owned)) continue;
    const status = catalogued ? 'dependency' : item.status;
    const definition = index.labels?.[itemId] ?? '';
    const used = ['used', 'dependency'].includes(status);
    items.push({
      itemId,
      owned,
      ...(owned && { definition }),
      status,
      label: ITEM_USAGE[status],
      path: pathText(path),
      reason,
    });
    add({
      key: `usage:${itemId}`,
      category: 'items',
      gate: 'gameplay',
      subject: itemId,
      source: index.sources?.[definition] ?? 'foundation',
      sagas: associations.items[itemId] ?? [],
      ...(owned && { definition }),
      ...(used
        ? { status: status === 'used' ? 'ready' : 'shared', level: 'ok' }
        : status === 'unresolved'
          ? { status: 'missing-definition', level: 'error', remedy: 'broken' }
          : status === 'invalid'
            ? { status: 'invalid', level: 'error', remedy: 'decide' }
            : { status: 'unused', level: 'warning', remedy: 'decide' }),
      message: [ITEM_USAGE[status], used ? pathText(path) : reason].filter(Boolean).join(': '),
      link: owned ? { view: 'package', definition } : { view: 'item-catalog', itemId },
    });
  }
  for (const { kind, id, reason, definition } of graph.documents)
    add({
      key: `usage:${kind}:${id}`,
      category: DOCUMENT_CATEGORIES[kind],
      gate: 'gameplay',
      subject: id,
      source: code,
      ...(kind === 'entity' ? { definition: id } : definition && { definition }),
      status: 'unused',
      level: 'warning',
      remedy: 'decide',
      message: `Unused Saga ${kind} — ${reason}`,
      link:
        kind === 'entity'
          ? { view: 'package', definition: id }
          : { view: 'action-engine', ...(kind === 'dialogue' && { dialogueCode: id }) },
    });
  return { items, documents: graph.documents };
}

/**
 * The context index of a candidate over the served content: each field of the artifact context, with
 * the entries of the candidate over it.
 * @param {Object|null} artifact - The served content artifact.
 * @param {Object} context - The context index of the candidate.
 * @returns {Object}
 * @memberof CyberiaSagaReport
 */
export const indexOver = (artifact, context) => {
  const served = artifact?.context ?? {};
  return Object.fromEntries(
    [...new Set([...Object.keys(served), ...Object.keys(context)])].map((field) => [
      field,
      { ...served[field], ...context[field] },
    ]),
  );
};

/**
 * The integrity of the live map of a saga ({@link mapIntegrity}): every placement the database stores,
 * against the composition of the revision, the topology of the worlds that run it and the saga minimum.
 * `placements` digests the grid and the placements alone: a change of the name, the description or
 * the tags, such as a saga import makes, keeps it. Nothing is written.
 * @param {Object} models - {@link populationModels}.
 * @param {string} mapCode
 * @param {Object} index - {@link indexOver}.
 * @returns {Promise<{revision:number, placements:string, findings:Object[], output:Object}|null>} Null for
 *   a map the database lacks.
 * @memberof CyberiaSagaReport
 */
export async function liveMapIntegrity(models, mapCode, index) {
  const map = await models.CyberiaMap.findOne(
    { code: mapCode },
    { code: 1, revision: 1, gridX: 1, gridY: 1, entities: 1 },
  ).lean();
  if (!map) return null;
  const instances = await models.CyberiaInstance.find(
    { cyberiaMapCodes: mapCode },
    { code: 1, cyberiaMapCodes: 1, portals: 1, playerSpawn: 1 },
  ).lean();
  const { findings, output } = await mapIntegrity(models, {
    grid: { gridX: map.gridX, gridY: map.gridY },
    entities: map.entities,
    composition: mapContext({ code: mapCode, map }, index).composition.map(({ id, name, entity, count, placed }) => ({
      id,
      key: entityKey(entity),
      name,
      entity,
      count,
      placed,
    })),
    anchors: anchorsOf(new Map(instances.map((instance) => [instance.code, instance])), mapCode),
    minimum: MAP_MINIMUM,
  });
  return { revision: map.revision, placements: placementsDigest(map), findings, output };
}

/**
 * The fingerprint of the placements of a stored map: its grid and its entities. A change of its name,
 * description or tags keeps it.
 * @param {{gridX:number, gridY:number, entities?:Object[]}} map
 * @returns {string} `sha256:<hex>`
 * @memberof CyberiaSagaReport
 */
export const placementsDigest = ({ gridX, gridY, entities = [] }) =>
  `sha256:${createHash('sha256')
    .update(canonicalize({ gridX, gridY, entities: entities.map(({ _id, ...entity }) => entity) }))
    .digest('hex')}`;

/**
 * The item type and the stats of each item id: of the definition the candidate or the served content
 * labels with it, else of the definition the catalog binds it to; an empty type and no stats when none
 * gives one.
 */
async function itemFactsOf(models, index, itemIds) {
  const facts = new Map(
    itemIds.flatMap((itemId) => {
      const layer = index.definitions[index.labels[itemId]]?.objectLayer;
      return layer ? [[itemId, { type: layer.itemType, stats: layer.stats }]] : [];
    }),
  );
  const bound = await models.CyberiaItemCatalog.bindingsOf(itemIds.filter((itemId) => !facts.has(itemId)));
  const definitions = await models.ObjectLayer.find(
    { cid: { $in: [...bound.values()].map(({ cid }) => cid) } },
    { cid: 1, 'data.item.type': 1, 'data.stats': 1 },
  ).lean();
  for (const [itemId, { cid }] of bound) {
    const data = definitions.find((definition) => definition.cid === cid)?.data;
    if (data) facts.set(itemId, { type: data.item.type, stats: data.stats });
  }
  return { typeOf: (itemId) => facts.get(itemId)?.type ?? '', statsOf: (itemId) => facts.get(itemId)?.stats };
}

/** What a missing mandatory role of a map needs, from the definitions of that role its biome has. */
function roleRemedy({ role, candidates }, { biome, own, source }, index) {
  const biomeName = index.definitions[biome]?.name ?? biome;
  if (!own) return `${source || 'Another source'} owns this map: its composition changes there`;
  if (!biome) return `The map names no biome, so no ${role} definition applies: add a ${role} entry to its composition`;
  if (candidates.length === 0)
    return `The foundation and the saga define no ${role} of biome ${biomeName}: define one, then add it to the composition`;
  if (candidates.length === 1)
    return `${candidates[0]} is the one ${role} of biome ${biomeName}: the metadata run adds it`;
  return `Biome ${biomeName} has ${candidates.length} ${role} definitions, ${candidates.join(', ')}: the repair or a moderator chooses one`;
}

/**
 * The composition gate: each map of the saga against the composition contract of the Procedural
 * Engine ({@link compositionAudit}), on the candidate as it stands: its definitions over the served
 * content, the placements the map holds now, the grid the population starts from and the topology of
 * the worlds that run it. Nothing is written. Each problem blocks the approval, and no exclusion
 * waives it. Answers the audit of each map, with its own text for each problem.
 */
async function compositionRows({ add }, { models, code, compiled, index }) {
  const mapCodes = compiled.saga.mapCodes ?? [];
  if (mapCodes.length === 0) return [];
  const roleItems = Object.values(index.entities)
    .filter(({ entityType }) => MANDATORY_ROLES.includes(entityType))
    .flatMap(({ objectLayerItemIds }) => objectLayerItemIds);
  const [maps, instances, itemTypeOf] = await Promise.all([
    models.CyberiaMap.find(
      { code: { $in: mapCodes } },
      { code: 1, gridX: 1, gridY: 1, 'entities.entityType': 1, 'entities.objectLayerItemIds': 1 },
    ).lean(),
    models.CyberiaInstance.find(
      { cyberiaMapCodes: { $in: mapCodes } },
      { code: 1, cyberiaMapCodes: 1, portals: 1, playerSpawn: 1 },
    ).lean(),
    itemFactsOf(models, index, [
      ...new Set([...mapCodes.flatMap((mapCode) => mapItems(mapCode, index)), ...roleItems]),
    ]).then(({ typeOf }) => typeOf),
  ]);
  const worlds = new Map(instances.map((instance) => [instance.code, instance]));
  return mapCodes.map((mapCode) => {
    const id = `map.${mapCode}`;
    const map = maps.find((stored) => stored.code === mapCode) ??
      compiled.families.maps.find((draft) => draft.code === mapCode) ?? { gridX: 0, gridY: 0 };
    const source = index.sources[id] ?? '';
    const own = source === code;
    const audit = compositionAudit({
      mapCode,
      context: index,
      entities: map.entities ?? [],
      itemTypeOf,
      grid: { gridX: Math.max(map.gridX, MAP_MINIMUM.gridX), gridY: Math.max(map.gridY, MAP_MINIMUM.gridY) },
      anchors: anchorsOf(worlds, mapCode),
    });
    const problems = audit.problems.map((problem) => ({
      ...problem,
      message: problem.role
        ? `${problem.message}. ${roleRemedy(problem, { ...audit, own, source }, index)}`
        : problem.message,
    }));
    const base = {
      category: 'composition',
      gate: 'composition',
      subject: mapCode,
      source: source || 'placement',
      mandatory: true,
      ...(own && { definition: id }),
      link: { view: 'package', definition: id },
    };
    for (const problem of problems)
      add({
        ...base,
        key: `composition:${mapCode}:${problem.rule}:${problem.ref}`,
        status: problem.rule === 'entity' ? 'missing-definition' : 'invalid',
        level: 'error',
        remedy: problem.rule === 'entity' ? 'broken' : own && problem.candidates?.length === 1 ? 'generate' : 'decide',
        field: 'composition',
        message: problem.message,
      });
    const roles = Object.entries(audit.roles).map(([entityType, count]) => `${count} ${entityType}`);
    if (problems.length === 0)
      add({
        ...base,
        key: `composition:${mapCode}`,
        status: 'ready',
        message: `Meets the population contract: ${roles.join(', ')}`,
      });
    return { ...audit, own, status: problems.length === 0 ? 'passes' : 'blocked', problems };
  });
}

/**
 * The visual and spatial gates of the maps: each is stored, composed as its definition says, valid in
 * every placement ({@link liveMapIntegrity}), and shared openly. Each row says which state it measures:
 * a placement the live map lacks, or a live placement that fails a check, is `pending` while a current
 * candidate draft of the procedural run of the revision ({@link currentDraft}) holds it, else an error.
 * A map the live state satisfies needs no candidate.
 */
async function mapRows(
  { add },
  { models, code, compiled, context, artifact, associations, plan, index, options, outputs },
) {
  const places = new Set(compiled.saga.placeCodes ?? []);
  const mapCodes = [
    ...new Set([
      ...(compiled.saga.mapCodes ?? []),
      ...places,
      ...plan.entries.filter(({ chosen }) => chosen).map(({ chosen }) => chosen.mapCode),
    ]),
  ];
  if (mapCodes.length === 0) return;
  const [maps, instances, populations] = await Promise.all([
    models.CyberiaMap.find(
      { code: { $in: mapCodes } },
      { code: 1, revision: 1, 'entities.objectLayerItemIds': 1, 'entities.entityType': 1 },
    ).lean(),
    models.CyberiaInstance.find({ cyberiaMapCodes: { $in: mapCodes } }, { code: 1, cyberiaMapCodes: 1 }).lean(),
    models.CyberiaProceduralPopulation.find(
      { mapCode: { $in: mapCodes } },
      { mapCode: 1, revision: 1, cancelledAt: 1, publication: 1, updatedAt: 1, draft: 1, autoRun: 1 },
    )
      .sort({ updatedAt: -1 })
      .lean(),
  ]);
  const proceduralModels = populationModels(options);
  for (const mapCode of mapCodes) {
    const id = `map.${mapCode}`;
    const source = context.sources?.[id] ?? artifact?.context.sources[id] ?? '';
    const definition = context.definitions?.[id] ?? artifact?.context.definitions[id];
    const map = maps.find((stored) => stored.code === mapCode);
    const population = populations.find((entry) => entry.mapCode === mapCode);
    const worlds = instances
      .filter(({ cyberiaMapCodes }) => cyberiaMapCodes.includes(mapCode))
      .map((instance) => instance.code);
    const sagas = associations.maps[mapCode] ?? [];
    const place = places.has(mapCode);
    const base = {
      category: 'maps',
      subject: mapCode,
      source: source || 'placement',
      sagas,
      instances: worlds,
      ...(place && { place: true }),
    };
    const populate = population
      ? { view: 'procedural', populationId: String(population._id) }
      : { view: 'procedural', action: 'start-population', mapCode };
    if (!map) {
      add({
        ...base,
        key: `map:${mapCode}`,
        gate: 'spatial',
        ...(source === code
          ? {
              ...PENDING,
              message: 'The saga defines it: the procedural run stores it, the publication attaches it to its world',
            }
          : {
              status: 'missing-map',
              level: 'error',
              remedy: 'broken',
              message: place
                ? `A place of this saga that is not stored: ${source === 'foundation' ? 'the foundation' : `saga ${source}`} owns it`
                : 'The map is not stored on this host',
            }),
        link: populate,
      });
      continue;
    }
    // The source that defines a place owns its composition and its placements: its rows are that source's.
    const live = place || !definition ? null : await liveMapIntegrity(proceduralModels, mapCode, index);
    const draft = currentDraft(outputs.get(mapCode), populations);
    const short = (live?.output.entries ?? []).filter(({ placed, count }) => placed < count);
    for (const entry of short) {
      const drafted = draft ? draft.draft.entities.filter((entity) => entityKey(entity) === entry.key).length : 0;
      const covered = draft && drafted >= entry.count;
      add({
        ...base,
        key: `placement:${mapCode}:${entry.id}`,
        gate: 'visual',
        ...(covered
          ? PENDING
          : { status: 'missing-placement', level: entry.placed === 0 ? 'error' : 'warning', remedy: 'generate' }),
        field: 'composition',
        message: `Missing in the live map: ${entry.id} stands ${entry.placed} of ${entry.count} times${
          covered
            ? `. The candidate draft of map population ${draft._id} places ${drafted}: the publication writes it`
            : draft
              ? `, and the candidate draft places ${drafted}`
              : ', and no current candidate draft places it'
        }`,
        link: populate,
      });
    }
    for (const { message, ref } of (live?.findings ?? []).filter(({ level }) => level === 'blocker'))
      add({
        ...base,
        key: `integrity:${mapCode}:${ref}`,
        gate: 'spatial',
        ...(draft ? PENDING : { status: 'invalid', level: 'error', remedy: 'generate' }),
        field: 'entities',
        message: `Invalid in the live map: ${message}${
          draft
            ? `. The candidate draft of map population ${draft._id} passes every check: the publication replaces it`
            : ''
        }`,
        link: populate,
      });
    const shared = sagas.some((saga) => saga !== code);
    add({
      ...base,
      key: `map:${mapCode}`,
      gate: 'spatial',
      status:
        population && populationStatus(population) === 'published' && short.length === 0
          ? 'published'
          : shared || place
            ? 'shared'
            : 'ready',
      ...(worlds.length > 0
        ? { level: 'ok', remedy: 'none' }
        : source === code
          ? { level: 'pending', remedy: 'publish' }
          : { level: 'warning', remedy: 'decide' }),
      message: [
        place ? `A place of this saga; ${source === 'foundation' ? 'the foundation' : source} owns it` : '',
        `Revision ${map.revision ?? 1}, ${plural(map.entities?.length ?? 0, 'entity', 'entities')}`,
        worlds.length > 0
          ? `in ${worlds.join(', ')}`
          : source === code
            ? 'in no world yet: the publication attaches it to the world of the saga'
            : 'in no world: connect it in the Instance Studio',
        shared
          ? `shared with ${sagas.filter((saga) => saga !== code).join(', ')}: a change there reaches them too`
          : '',
        live
          ? `live map ${live.output.blockers > 0 ? `fails ${plural(live.output.blockers, 'check')}` : 'passes every check'}`
          : '',
        `candidate: ${draft ? `draft of map population ${draft._id}` : outputs.get(mapCode)?.state === 'reused' ? 'reused from the live map' : 'none'}`,
        population
          ? `population ${populationStatus(population)}${population.publication?.status ? ` (${population.publication.status})` : ''}`
          : '',
      ]
        .filter(Boolean)
        .join(' · '),
      link: worlds.length === 0 ? { view: 'instance-engine', mapCode } : populate,
    });
  }
}

/** The spatial gate of the providers: one row per quest and action link, from the synchronization plan. */
function providerRows({ add }, { plan, code }) {
  const RESULT = {
    kept: { status: 'ready', level: 'ok', remedy: 'none' },
    assigned: { status: 'missing-provider', level: 'warning', remedy: 'sync' },
    choose: { status: 'missing-provider', level: 'error', remedy: 'decide' },
    conflict: { status: 'invalid', level: 'error', remedy: 'decide' },
    omitted: { status: 'missing-placement', level: 'error', remedy: 'generate' },
    failed: { status: 'missing-definition', level: 'error', remedy: 'broken' },
  };
  for (const entry of plan.entries.filter(({ kind }) => kind === 'quest' || kind === 'action')) {
    const unstored = entry.outcome === 'failed' && /is not stored/.test(entry.detail);
    add({
      key: `provider:${entry.kind}:${entry.code}`,
      category: 'providers',
      gate: entry.outcome === 'omitted' ? 'spatial' : 'integration',
      subject: `${entry.kind} ${entry.code}`,
      ...RESULT[entry.outcome],
      ...(entry.outcome === 'failed' &&
        /cannot run/.test(entry.detail) && { gate: 'items', status: 'missing-binding', remedy: 'generate' }),
      ...(unstored && PENDING),
      message: unstored
        ? `The publication writes the ${entry.kind} first, then links the provider cell the Final Review shows`
        : entry.outcome === 'assigned'
          ? `Synchronize to place it: ${entry.detail}`
          : entry.detail,
      candidates: entry.candidates,
      conflicts: entry.conflicts,
      ...(!unstored && { link: { view: 'integration', kind: entry.kind, code: entry.code, saga: code } }),
    });
  }
}

/** The import status of the saga documents of one family, by natural code. */
const importStatus = (documents, family) =>
  new Map((documents[family] ?? []).map(({ doc, status }) => [Array.isArray(doc) ? doc[0].code : doc.code, status]));

/** How the report shows each objective problem of the coverage: its gate, status, level and remedy. */
const OBJECTIVE_ROWS = Object.freeze({
  'unknown-type': ['runtime', 'invalid-capability', 'error', 'decide'],
  'no-bot': ['gameplay', 'missing-relationship', 'error', 'decide'],
  immortal: ['gameplay', 'missing-relationship', 'error', 'decide'],
  unplaced: ['spatial', 'missing-placement', 'warning', 'generate'],
  'no-source': ['gameplay', 'missing-relationship', 'error', 'generate'],
  'unplaced-source': ['gameplay', 'missing-relationship', 'error', 'generate'],
  'craft-loop': ['gameplay', 'missing-relationship', 'error', 'decide'],
  'no-talker': ['narrative', 'missing-relationship', 'error', 'decide'],
  unmapped: ['integration', 'missing-dialogue', 'error', 'sync'],
});

/** The narrative and gameplay gates of the quests: imported, gated, and each objective as the runtime meets it. */
async function questRows({ add }, { models, documents, world, coverage, context, code: sagaCode }) {
  const { quests } = world;
  if (quests.length === 0) return;
  const imported = importStatus(documents, 'quests');
  const gateCodes = [
    ...new Set(
      quests.flatMap(({ prerequisiteCodes = [], unlocksQuestCodes = [] }) => [
        ...prerequisiteCodes,
        ...unlocksQuestCodes,
      ]),
    ),
  ];
  const own = new Set(quests.map(({ code }) => code));
  const gates = await models.CyberiaQuest.distinct('code', { code: { $in: gateCodes } });
  for (const quest of quests) {
    const link = { view: 'action-engine', questCode: quest.code };
    const id = `quest.${quest.code}`;
    const base = {
      category: 'quests',
      subject: quest.code,
      link,
      ...(context.sources?.[id] === sagaCode && { definition: id }),
    };
    const status = imported.get(quest.code);
    if (status === 'absent' || status === 'differs')
      add({
        ...base,
        key: `quest:${quest.code}`,
        gate: 'gameplay',
        ...PENDING,
        message:
          status === 'absent'
            ? 'The publication writes it'
            : 'The database stores another version: the publication moves it to this revision',
      });
    else
      add({
        ...base,
        key: `quest:${quest.code}`,
        gate: 'gameplay',
        status: 'ready',
        message: `${plural(quest.steps.length, 'step')}, ${plural(quest.rewards?.length ?? 0, 'reward')}`,
      });
    for (const code of [...(quest.prerequisiteCodes ?? []), ...(quest.unlocksQuestCodes ?? [])].filter(
      (gate) => !gates.includes(gate) && !own.has(gate),
    ))
      add({
        ...base,
        key: `quest-gate:${quest.code}:${code}`,
        gate: 'narrative',
        status: 'missing-definition',
        level: 'error',
        remedy: 'broken',
        field: 'prerequisiteCodes',
        message: `It names quest ${code}, which neither the saga nor this host holds`,
      });
    for (const objective of coverage.objectives.entries.filter(({ questCode }) => questCode === quest.code)) {
      const row = {
        ...base,
        key: `objective:${quest.code}:${objective.type}:${objective.itemId}`,
        field: `steps[${objective.step}].objectives`,
      };
      if (objective.problem) {
        const [gate, rowStatus, level, remedy] = OBJECTIVE_ROWS[objective.problem];
        add({
          ...row,
          gate,
          status: rowStatus,
          level,
          remedy,
          message: `${objective.type} ${objective.itemId}: ${OBJECTIVE_PROBLEMS[objective.problem]}`,
          ...(['no-bot', 'immortal'].includes(objective.problem) && {
            link: { view: 'entity-engine', itemId: objective.itemId },
          }),
        });
      } else
        add({
          ...row,
          gate: objective.type === 'talk' ? 'narrative' : 'gameplay',
          status: 'ready',
          message:
            objective.type === 'talk'
              ? `${objective.itemId} answers it on action ${objective.actionCode}`
              : `${objective.type} ${objective.itemId} × ${objective.quantity}`,
        });
    }
  }
}

/** The report status and the words of each use of a capability ({@link CAPABILITY_USES}). */
const CAPABILITY_ROWS = Object.freeze({
  implemented: { status: 'ready', level: 'ok', remedy: 'none', label: 'Implemented' },
  required: { status: 'missing-relationship', level: 'warning', remedy: 'generate', label: 'Required' },
  recommended: { status: 'missing-relationship', level: 'warning', remedy: 'generate', label: 'Recommended' },
  'not-applicable': { status: 'ready', level: 'ok', remedy: 'none', label: 'Not applicable' },
  invalid: { status: 'invalid-capability', level: 'warning', remedy: 'decide', label: 'Invalid' },
});

/** How the row of each use of an item an offer takes names that offer, and the field that takes it. */
const TAKE_ROWS = Object.freeze({
  ingredient: (index) => ({ offer: `Recipe ${index + 1}`, field: `craftRecipes[${index}].ingredients` }),
  price: (index) => ({ offer: `Shop line ${index + 1}`, field: `shopItems[${index}].priceItemId` }),
  buyback: () => ({ offer: 'The buyback', field: 'buybackItems' }),
  burn: () => ({ offer: 'The burn', field: 'burnItems' }),
  market: () => ({ offer: 'The market', field: 'market.itemIds' }),
});

/**
 * The coverage rows of a saga: which objective types its package uses, how it uses each capability of
 * the runtime, that the runtime runs each capability the host offers, where its quest graph starts,
 * each item an offer takes that no source gives, and the providers no map of the saga composes.
 */
function coverageRows({ add }, { coverage, context, code: sagaCode }) {
  const { objectives, capabilities, quests, items, providers } = coverage;
  const base = { category: 'coverage', link: { view: 'metadata-run' } };
  const coverageRow = (key, subject, { covered, missing }, noun) =>
    add({
      ...base,
      key,
      gate: 'gameplay',
      subject,
      status: missing.length > 0 ? 'missing-relationship' : 'ready',
      level: missing.length > 0 ? 'warning' : 'ok',
      remedy: missing.length > 0 ? 'generate' : 'none',
      message: [
        covered.length > 0 ? `${noun} ${covered.join(', ')}` : '',
        missing.length > 0 ? `none uses ${missing.join(', ')}` : '',
      ]
        .filter(Boolean)
        .join('; '),
    });
  coverageRow('coverage:objectives', 'Quest objectives', objectives, 'Quests use');
  for (const { id, status, reason } of capabilities.uses) {
    const { label, ...row } = CAPABILITY_ROWS[status];
    add({
      ...base,
      ...row,
      key: `coverage:capability:${id}`,
      gate: 'gameplay',
      subject: `Capability ${id}`,
      message: `${label}: ${reason}`,
    });
  }
  if (capabilities.covered.length > 0)
    add({
      ...base,
      key: 'runtime:capabilities',
      gate: 'runtime',
      subject: 'Action capabilities',
      status: 'ready',
      message: `The runtime runs every capability the actions offer: ${capabilities.covered.join(', ')}`,
    });
  if (quests.total > 0 && quests.roots.length === 0)
    add({
      ...base,
      key: 'coverage:roots',
      gate: 'narrative',
      subject: 'Quest graph',
      status: 'invalid',
      level: 'error',
      remedy: 'decide',
      message: 'Every quest has a prerequisite: no player can start the saga',
    });
  for (const code of quests.unreachable)
    add({
      ...base,
      key: `coverage:unreachable:${code}`,
      gate: 'narrative',
      subject: code,
      status: 'invalid',
      level: 'error',
      remedy: 'decide',
      message: 'No chain of prerequisites from a first quest reaches it',
      link: { view: 'action-engine', questCode: code },
    });
  for (const { actionCode, use, index, itemId, problem } of items.takes) {
    const { offer, field } = TAKE_ROWS[use](index);
    add({
      ...base,
      key: ['coverage', use, actionCode, index, itemId].filter((part) => part !== undefined).join(':'),
      gate: 'gameplay',
      subject: itemId,
      ...(context.sources?.[`action.${actionCode}`] === sagaCode && { definition: `action.${actionCode}` }),
      status: 'missing-relationship',
      level: 'error',
      remedy: problem === 'craft-loop' ? 'decide' : 'generate',
      field,
      message: `${offer} of ${actionCode} takes ${itemId}: ${OBJECTIVE_PROBLEMS[problem]}`,
      link: { view: 'action-engine', actionCode },
    });
  }
  for (const { kind, code, skin } of providers.filter(({ composed }) => !composed))
    add({
      ...base,
      key: `coverage:provider:${kind}:${code}`,
      gate: 'spatial',
      subject: `${kind} ${code}`,
      status: 'missing-placement',
      level: 'warning',
      remedy: 'decide',
      message: `No map of the saga composes a character that wears ${skin}: no map population places this provider`,
      link: { view: 'package' },
    });
}

/** The economy the world of a candidate runs once it is published: a conf draft, else its stored conf. */
const worldEconomyCode = ({ compiled, worldConf }) => compiled.instance.economyCode || confEconomyCode(worldConf);

/**
 * What the world of the saga runs once the saga is published: the economy its conf names, and an
 * economy or a market the candidate compiles or drafts replaces the stored one. Each item the saga
 * compiles is bound there. A world in no universe joins one at World Topology (`joinsUniverse`), so its
 * universe market opens there.
 */
async function candidateWorld(input, action) {
  const { models, compiled, options } = input;
  const instanceCode = compiled.instance.code;
  const { economies = [], markets = [], objectLayers = [] } = compiled.families;
  const economyCode = worldEconomyCode(input);
  const compiledEconomy = economies.find(({ code }) => code === economyCode);
  const economy = compiledEconomy ? { status: 'active', ...compiledEconomy } : await readEconomy(models, economyCode);
  const marketCode = action.market?.marketCode;
  const profile =
    marketCode &&
    (markets.find(({ code }) => code === marketCode) ??
      (await models.CyberiaMarket.findOne({ code: marketCode }).lean()));
  const scopeKey = profile ? await scopeKeyOf(profile.scope, instanceCode, options) : '';
  const joinsUniverse = profile?.scope === 'universe' && !scopeKey;
  const defect =
    marketCode &&
    marketDefect(profile || null, {
      scopeKey: joinsUniverse ? instanceCode : scopeKey,
      walletCurrency: economy ? walletContract(economy).code : '',
    });
  const ids = terminalItemIds(action, economy);
  const compiledItems = new Set(objectLayers.map(({ itemId }) => itemId));
  const stored = await models.CyberiaItemCatalog.resolve(ids.filter((itemId) => !compiledItems.has(itemId)));
  return {
    instanceCode,
    world: {
      economyCode,
      economy,
      market: marketCode && {
        code: marketCode,
        status: profile?.status ?? 'active',
        modes: profile?.modes ?? [],
        defect,
        joinsUniverse,
      },
    },
    bindings: new Map([
      ...stored,
      ...ids.filter((itemId) => compiledItems.has(itemId)).map((itemId) => [itemId, 'saga']),
    ]),
  };
}

/**
 * The gameplay row of each action of the saga, and the economy gate of its terminals: every
 * buyback, burn and market item works in the world of the saga, by the rules of the economy domain.
 */
async function actionRows({ add }, input) {
  const { documents, world, coverage, code, context } = input;
  const imported = importStatus(documents, 'actions');
  for (const action of world.actions) {
    const link = { view: 'action-engine', actionCode: action.code };
    const id = `action.${action.code}`;
    const base = {
      category: 'actions',
      subject: action.code,
      link,
      ...(context.sources?.[id] === code && { definition: id }),
    };
    const status = imported.get(action.code);
    const capabilities = coverage.capabilities.offers.find(({ code: offer }) => offer === action.code).capabilities;
    if (status === 'absent' || status === 'differs')
      add({
        ...base,
        key: `action:${action.code}`,
        gate: 'gameplay',
        ...PENDING,
        message:
          status === 'absent'
            ? 'The publication writes it'
            : 'The database stores another version: the publication moves it to this revision',
      });
    else
      add({
        ...base,
        key: `action:${action.code}`,
        gate: 'gameplay',
        status: 'ready',
        message: capabilities.length > 0 ? `Offers ${capabilities.join(', ')}` : 'Offers nothing yet',
      });
    if (!['buyback', 'burn', 'market'].some((capability) => capabilities.includes(capability))) continue;
    const terminal = await candidateWorld(input, action);
    const diagnostics = worldDiagnostics(action, terminal.instanceCode, terminal.world, terminal.bindings);
    const economy = { ...base, gate: 'economy', status: 'invalid-capability', level: 'error', remedy: 'decide' };
    const economyDraft = { draft: `economy:${diagnostics.economy.code}` };
    const marketDraft = diagnostics.market && { draft: `market:${diagnostics.market.code}` };
    const where = `World ${terminal.instanceCode} (economy ${diagnostics.economy.code})`;
    const economyLink = { view: 'economy-engine', economyCode: diagnostics.economy.code };
    if (diagnostics.economy.defect) {
      add({
        ...economy,
        ...economyDraft,
        key: `economy:${action.code}`,
        message: `${where}: ${diagnostics.economy.defect}`,
        link: economyLink,
      });
      continue;
    }
    if (terminal.world.market?.joinsUniverse)
      add({
        ...base,
        key: `market-universe:${action.code}`,
        category: 'world',
        subject: `market ${diagnostics.market.code}`,
        gate: 'economy',
        ...PENDING,
        message: `Action ${action.code} opens it once World Topology places world ${terminal.instanceCode} in a universe`,
        link: { view: 'topology-review' },
      });
    if (diagnostics.market?.defect)
      add({
        ...economy,
        ...marketDraft,
        key: `market:${action.code}`,
        field: 'market.marketCode',
        message: `Market ${diagnostics.market.code}: ${diagnostics.market.defect}`,
        link: { view: 'market-engine', marketCode: diagnostics.market.code },
      });
    for (const [capability, { items = [], warning }] of Object.entries(diagnostics.capabilities)) {
      for (const item of items.filter(({ usable }) => !usable))
        add({
          ...economy,
          // An item with no Object Layer binding waits for the item catalog, not for a world draft.
          ...(item.reason === diagnostics.market?.defect
            ? marketDraft
            : item.olCid
              ? economyDraft
              : { owner: 'item-catalog' }),
          key: `economy:${action.code}:${capability}:${item.itemId}`,
          field: `${capability}Items`,
          message: `${where}, ${capability} of ${item.itemId}: ${item.reason}`,
          link: economyLink,
        });
      if (warning && !diagnostics.market?.defect)
        add({
          ...economy,
          ...economyDraft,
          key: `economy:${action.code}:${capability}`,
          message: `${where}: ${warning}`,
          link: economyLink,
        });
    }
  }
}

/** The runtime document a store holds, without its storage fields. */
const documentOf = (stored) => {
  if (!stored) return null;
  const { _id, __v, createdAt, updatedAt, revision, ...data } = stored;
  return data;
};

/**
 * A world document as the store holds it, without its storage fields, and the base a draft of it
 * records: the revision of a market or an economy, the economy code of a conf.
 * @returns {Promise<{base:(number|string|null), stored:(Object|null)}>}
 */
async function storedDocument(models, domain, code) {
  if (domain === 'market') {
    const stored = await models.CyberiaMarket.findOne({ code }).lean();
    return { base: stored?.revision ?? null, stored: documentOf(stored) };
  }
  if (domain === 'economy') {
    const stored = await models.CyberiaEconomy.findOne({ code }, { revision: 1 }).lean();
    return { base: stored?.revision ?? null, stored: stored ? await readEconomy(models, code) : null };
  }
  const conf = await models.CyberiaInstanceConf.findOne({ instanceCode: code }, { economyCode: 1 }).lean();
  return { base: conf?.economyCode ?? null, stored: conf ? { economyCode: conf.economyCode ?? null } : null };
}

/** The base of a world draft in words: the revision of a market or an economy, the economy of a conf. */
const baseText = (domain, base) =>
  base === null ? 'no stored document' : domain === 'conf' ? `economy ${base}` : `revision ${base}`;

/** The content family of each world domain, as the foundation and the content plan key it. A conf has none. */
const WORLD_FAMILIES = Object.freeze({ market: 'markets', economy: 'economies' });

/** The longest list of changes the review of one world draft shows. */
const DRAFT_CHANGES = 50;

/**
 * A world draft as a moderator reviews it: what the publication does with it, the base it was made
 * from and the base the store holds now, and its changes from the stored document.
 */
function draftReview({ domain, code, data, reason, base }, now) {
  const changes = jsonDiff(now.stored ?? {}, domain === 'economy' ? economyDocument(data) : data);
  return {
    domain,
    code,
    reason,
    base,
    current: now.base,
    op: !now.stored ? 'create' : changes.length > 0 ? 'update' : 'none',
    total: changes.length,
    changes: changes.slice(0, DRAFT_CHANGES),
  };
}

/**
 * The target world of a candidate as a repair reads it: the economy it runs, each world document a
 * repair may draft (the markets its actions name, its economy, an economy coded as the world, and its
 * conf) as the store holds it with its base, as the foundation defines it and as the candidate drafts
 * it, and the economies other worlds run. Read only.
 * @param {Object} params
 * @param {import('../../../api/types.js').ApiRouterContext} params.options
 * @param {Object} params.compiled - The compiled candidate with its drafts.
 * @param {Object[]} params.drafts - The world drafts of the candidate.
 * @returns {Promise<{code:string, economyCode:string, documents:Object[], shared:{economies:string[]}}>}
 * @memberof CyberiaSagaReport
 */
export async function worldDocuments({ options, compiled, drafts }) {
  const models = reportModels(options);
  const world = compiled.instance.code;
  const foundation = optionalContentArtifact()?.foundation ?? { markets: [], economies: [] };
  const documentAt = async (domain, code) => ({
    domain,
    code,
    ...(await storedDocument(models, domain, code)),
    foundation: foundation[WORLD_FAMILIES[domain]]?.find((document) => document.code === code) ?? null,
    draft: drafts.find((draft) => draft.domain === domain && draft.code === code)?.data ?? null,
  });
  const conf = await documentAt('conf', world);
  const economyCode = compiled.instance.economyCode || confEconomyCode(conf.stored);
  const markets = [...new Set(compiled.families.actions.map(({ market }) => market?.marketCode).filter(Boolean))];
  const documents = [];
  for (const code of markets.sort()) documents.push(await documentAt('market', code));
  for (const code of [...new Set([economyCode, world])]) documents.push(await documentAt('economy', code));
  documents.push(conf);
  const shared = await models.CyberiaInstanceConf.distinct('economyCode', { instanceCode: { $ne: world } });
  return { code: world, economyCode, documents, shared: { economies: shared.sort() } };
}

/**
 * The foundation documents a candidate names that its world lacks: each market its actions name, and
 * the economy its world runs, that neither the store nor the candidate holds and the foundation
 * defines. Each one is a world draft of the candidate as the foundation defines it.
 * @param {Awaited<ReturnType<typeof worldDocuments>>} world
 * @returns {Object[]} World drafts, `base` null.
 * @memberof CyberiaSagaReport
 */
export const foundationBaseline = ({ economyCode, documents }) =>
  documents
    .filter(
      ({ domain, code, stored, foundation, draft }) =>
        (domain === 'market' || (domain === 'economy' && code === economyCode)) && !stored && !draft && foundation,
    )
    .map(({ domain, code, foundation }) => ({
      domain,
      code,
      data: structuredClone(foundation),
      reason: `The foundation defines ${domain} ${code}, and the world lacks it`,
      base: null,
    }));

/**
 * The skills the world of a candidate runs that neither the candidate nor the store holds. The world
 * runs the skill of each item it names by the rule of the world load: what its entity-type defaults and
 * the baseline wire, and what its actions and quests name. Each skill comes from the source that
 * defines its trigger item: the foundation, or another saga of the content artifact.
 * @param {Object} params
 * @param {Object} params.models - {@link reportModels}.
 * @param {Object} params.compiled - The compiled candidate.
 * @param {Object} params.context - The context index of the candidate.
 * @param {ReturnType<typeof optionalContentArtifact>} params.artifact
 * @returns {Promise<Object[]>} Skill documents, as their source compiles them.
 * @memberof CyberiaSagaReport
 */
export async function sourceSkills({ models, compiled, context, artifact }) {
  if (!artifact) return [];
  const { entityTypeDefaults = [], actions = [], quests = [], skills = [] } = compiled.families;
  const own = new Set(skills.map(({ triggerItemId }) => triggerItemId));
  const named = [
    ...collectInstanceItemIds({ entityDefaults: [...entityTypeDefaults, ...artifact.baseline], actions, quests }),
  ].filter((itemId) => !own.has(itemId));
  const stored = new Set(await models.CyberiaSkill.distinct('triggerItemId', { triggerItemId: { $in: named } }));
  const sources = Map.groupBy(
    named.filter((itemId) => !stored.has(itemId)),
    (itemId) => context.sources?.[context.labels?.[itemId]] ?? 'foundation',
  );
  return [...sources].flatMap(([source, itemIds]) =>
    source === 'foundation'
      ? selectInstanceSkills(artifact.foundation.skills, itemIds)
      : source !== compiled.saga.code && artifact.manifest.sagas.includes(source)
        ? selectInstanceSkills(artifact.saga(source).families.skills, itemIds)
        : [],
  );
}

/**
 * A candidate read with what the foundation and other sagas give its world: each document its world
 * lacks ({@link foundationBaseline}) as a world draft over it, and each skill its world runs that no
 * source of the world holds yet ({@link sourceSkills}). The report, the validation and the publication
 * read the candidate this way, so the publication writes them as their source defines them, with no LLM.
 * @param {Object} semantic - {@link candidateSemantic} output.
 * @param {import('../../../api/types.js').ApiRouterContext} options
 * @returns {Promise<Object>}
 * @memberof CyberiaSagaReport
 */
export async function withFoundationBaseline(semantic, options) {
  if (!semantic.compiled) return semantic;
  const artifact = optionalContentArtifact();
  const [baseline, skills] = await Promise.all([
    worldDocuments({ options, compiled: semantic.compiled, drafts: semantic.drafts }).then(foundationBaseline),
    sourceSkills({
      models: reportModels(options),
      compiled: semantic.compiled,
      context: indexOver(artifact, semantic.context),
      artifact,
    }),
  ]);
  if (baseline.length === 0 && skills.length === 0) return semantic;
  const compiled = withDrafts(semantic.compiled, baseline);
  return {
    ...semantic,
    drafts: [...semantic.drafts, ...baseline],
    compiled: {
      ...compiled,
      families: { ...compiled.families, skills: [...(compiled.families.skills ?? []), ...skills] },
    },
  };
}

/** Why the owner of a world draft refuses its document, or ''. */
function draftDefect({ domain, code, data }, { compiled, known }) {
  try {
    if (domain === 'market') assertMarketProfile(data);
    if (domain === 'economy') {
      assertEconomyProfile(data);
      const defect = (data.items ?? []).map(itemPolicyDefect).find(Boolean);
      if (defect) return `invalid item policy: ${defect}`;
      const unknown = (data.items ?? []).map(({ itemId }) => itemId).filter((itemId) => !known.has(itemId));
      if (unknown.length > 0) return `no definition gives ${unknown.join(', ')}`;
    }
    if (domain === 'conf') {
      if (code !== compiled.instance.code) return `the target world is ${compiled.instance.code}, not ${code}`;
      if (!known.has(`economy:${data.economyCode}`)) return `no economy ${data.economyCode} is stored or drafted`;
    }
  } catch (error) {
    return error.message;
  }
  return '';
}

/**
 * The economy gate of the world drafts of the candidate: each document checked by the rules of its
 * owner, with a stable code an action of the saga names, against the store it was made from; what
 * the publication does with it; and the other worlds a change of a shared document reaches.
 */
async function draftRows({ add }, input) {
  const { models, compiled, drafts, documents, stores } = input;
  if (drafts.length === 0) return;
  const world = compiled.instance.code;
  const codes = (domain) => drafts.filter((draft) => draft.domain === domain).map(({ code }) => code);
  const economyCodes = codes('economy');
  const [economies, bindings, confs, terminals] = await Promise.all([
    models.CyberiaEconomy.find({}, { code: 1 }).lean(),
    models.CyberiaItemCatalog.resolve(
      drafts.flatMap(({ domain, data }) =>
        domain === 'economy' ? (data.items ?? []).map(({ itemId }) => itemId) : [],
      ),
    ),
    models.CyberiaInstanceConf.find(
      { economyCode: { $in: economyCodes }, instanceCode: { $ne: world } },
      { instanceCode: 1, economyCode: 1 },
    ).lean(),
    models.CyberiaAction.find(
      {
        'market.marketCode': { $in: codes('market') },
        code: { $nin: compiled.families.actions.map(({ code }) => code) },
      },
      { code: 1, 'market.marketCode': 1 },
    ).lean(),
  ]);
  // A foundation item the store lacks is a binding row of the items gate, not a defect of the draft.
  const known = new Set([
    ...bindings.keys(),
    ...(optionalContentArtifact()?.byItemId.keys() ?? []),
    ...(compiled.families.objectLayers ?? []).map(({ itemId }) => itemId),
    ...[...economies.map(({ code }) => code), ...(compiled.families.economies ?? []).map(({ code }) => code)].map(
      (code) => `economy:${code}`,
    ),
  ]);
  const named = new Set(compiled.families.actions.map(({ market }) => market?.marketCode).filter(Boolean));
  const statusOf = ({ domain, code, data }, now) =>
    domain === 'conf'
      ? now === data.economyCode
        ? 'in-sync'
        : 'differs'
      : (documents[WORLD_FAMILIES[domain]] ?? []).find(({ doc }) => doc.code === code)?.status;
  for (const [index, draft] of drafts.entries()) {
    const { domain, code, reason } = draft;
    const base = {
      key: `draft:${domain}:${code}`,
      category: 'world',
      gate: 'economy',
      subject: `${domain} ${code}`,
      draft: `${domain}:${code}`,
      link: { view: 'drafts', draft: `${domain}:${code}` },
    };
    const now = stores[index].base;
    const status = statusOf(draft, now);
    const problem =
      draftDefect(draft, { compiled, known }) ||
      (domain === 'market' && !named.has(code) && now === null
        ? `no action of the saga names market ${code}: a draft keeps the code an action names`
        : '') ||
      (now !== draft.base && status !== 'in-sync'
        ? `it changed after this draft was made: the draft starts from ${baseText(domain, draft.base)}, the store holds ${baseText(domain, now)}. Repair the candidate to draft it again from the store`
        : '');
    if (problem) {
      add({ ...base, status: 'invalid', level: 'error', remedy: 'generate', message: `${problem}. ${reason}`.trim() });
      continue;
    }
    const reached =
      domain === 'economy'
        ? confs.filter(({ economyCode }) => economyCode === code).map(({ instanceCode }) => `world ${instanceCode}`)
        : domain === 'market'
          ? terminals.map(({ code: action }) => `action ${action}`)
          : [];
    if (reached.length > 0 && status !== 'in-sync')
      add({
        ...base,
        key: `${base.key}:impact`,
        status: 'shared',
        level: 'warning',
        remedy: 'decide',
        message: `It also runs ${reached.join(', ')}: the publication changes them too`,
      });
    add({
      ...base,
      ...(status === 'in-sync'
        ? { status: 'ready', level: 'ok', remedy: 'none', message: `The store holds it. ${reason}`.trim() }
        : {
            ...PENDING,
            message:
              `${stores[index].stored ? 'The publication updates it' : 'The publication creates it'}. ${reason}`.trim(),
          }),
    });
  }
}

/**
 * The saga definition that compiles a dialogue code: a quest of its talk, or the character that greets
 * on the skin of an item dialogue, else the labeled definition of its flavor text. Empty for a
 * dialogue the saga does not define.
 */
function dialogueDefinition(dialogueCode, { compiled, context, code }) {
  const own = (id) => (context.sources?.[id] === code ? id : '');
  const quest = (compiled.families.quests ?? []).find(
    ({ code: questCode }) => questTalkDialogueCode(questCode) === dialogueCode,
  );
  if (quest) return own(`quest.${quest.code}`);
  const label = dialogueItemId(dialogueCode);
  const item = label ? context.labels?.[label] : '';
  if (!item) return '';
  const greeter = Object.entries(context.definitions ?? {}).find(
    ([id, definition]) =>
      id.startsWith('character.') && definition.greeting && (definition.loadout ?? []).includes(item),
  )?.[0];
  return own(greeter ?? '') || own(item);
}

/** What keeps a group of dialogue lines from running, as short reasons; empty when it runs. */
const dialogueProblems = (group) =>
  [
    group.some((line, index) => line.order !== index) && 'its orders repeat or skip',
    group.some((line) => !String(line.text ?? '').trim()) && 'a line has no text',
    group.some((line) => !String(line.speaker ?? '').trim()) && 'a line has no speaker',
    group.some((line) => !DIALOGUE_MOODS.includes(line.mood)) && `a mood is not one of ${DIALOGUE_MOODS.join(', ')}`,
  ].filter(Boolean);

/**
 * The narrative gate of the dialogues: every group an action shows, or the saga compiles, has ordered
 * lines, each with its text, speaker and a runtime mood. A group the saga compiles is read from the
 * candidate, and is pending while the database lacks it or stores another version; any other group is
 * read from the database.
 */
async function dialogueRows({ add }, input) {
  const { models, code, compiled, plan, associations, documents } = input;
  const own = Map.groupBy(compiled.families.dialogues ?? [], ({ code: dialogueCode }) => dialogueCode);
  const expected = new Map([...own.keys()].map((dialogueCode) => [dialogueCode, '']));
  for (const entry of plan.entries.filter(({ kind }) => kind === 'dialogue'))
    expected.set(entry.code, expected.get(entry.code) || entry.actionCode);
  if (expected.size === 0) return;
  const stored = Map.groupBy(
    await models.CyberiaDialogue.find(
      { code: { $in: [...expected.keys()].filter((dialogueCode) => !own.has(dialogueCode)) } },
      { code: 1, order: 1, speaker: 1, text: 1, mood: 1 },
    ).lean(),
    ({ code: dialogueCode }) => dialogueCode,
  );
  const imported = importStatus(documents, 'dialogues');
  for (const [dialogueCode, actionCode] of expected) {
    const group = [...(own.get(dialogueCode) ?? stored.get(dialogueCode) ?? [])].sort((a, b) => a.order - b.order);
    const sagas = associations.dialogues[dialogueCode] ?? [];
    const definition = dialogueDefinition(dialogueCode, input);
    const base = {
      key: `dialogue:${dialogueCode}`,
      category: 'dialogues',
      gate: 'narrative',
      subject: dialogueCode,
      sagas,
      ...(definition && { definition }),
      link: { view: 'action-engine', dialogueCode, ...(actionCode && { actionCode }) },
    };
    if (group.length === 0) {
      add({
        ...base,
        status: 'missing-dialogue',
        level: 'error',
        remedy: 'decide',
        message: `Action ${actionCode} shows it, but it has no line`,
      });
      continue;
    }
    const problems = dialogueProblems(group);
    if (problems.length > 0) {
      add({
        ...base,
        status: 'invalid',
        level: 'error',
        remedy: 'decide',
        message: `${plural(group.length, 'line')}: ${problems.join(', ')}`,
      });
      continue;
    }
    const status = imported.get(dialogueCode);
    if (own.has(dialogueCode) && (status === 'absent' || status === 'differs')) {
      add({
        ...base,
        ...PENDING,
        message:
          status === 'absent'
            ? 'The publication writes its lines'
            : 'The database stores other lines: the publication moves them to this revision',
      });
      continue;
    }
    const shared = sagas.some((saga) => saga !== code);
    add({
      ...base,
      status: shared ? 'shared' : 'ready',
      level: 'ok',
      remedy: 'none',
      message: `${plural(group.length, 'line')}${dialogueCode.startsWith(ITEM_DIALOGUE_PREFIX) ? ', the greeting of its skin' : ''}${shared ? `, shared with ${sagas.filter((saga) => saga !== code).join(', ')}` : ''}`,
    });
  }
}

/** The gameplay gate of the skills: each runs a runtime handler on runnable items. */
async function skillRows({ add }, { models, compiled, documents, plan }) {
  const triggers = (compiled.families.skills ?? []).map(({ triggerItemId }) => triggerItemId);
  const stored = await models.CyberiaSkill.find(
    { triggerItemId: { $in: triggers } },
    { triggerItemId: 1, 'skills.logicEventId': 1 },
  ).lean();
  const imported = new Map((documents.skills ?? []).map(({ doc, status }) => [doc.triggerItemId, status]));
  for (const entry of plan.entries.filter(({ kind }) => kind === 'skill')) {
    const skill = stored.find(({ triggerItemId }) => triggerItemId === entry.code);
    const unknown = (skill?.skills ?? [])
      .map(({ logicEventId }) => logicEventId)
      .filter((id) => !SKILL_LOGIC_ID_VALUES.includes(id));
    add({
      key: `skill:${entry.code}`,
      category: 'skills',
      gate: unknown.length > 0 ? 'runtime' : entry.outcome === 'failed' ? 'items' : 'gameplay',
      subject: entry.code,
      status: unknown.length > 0 ? 'invalid-capability' : entry.outcome === 'failed' ? 'missing-binding' : 'ready',
      level: unknown.length > 0 || entry.outcome === 'failed' ? 'error' : 'ok',
      remedy: unknown.length > 0 ? 'decide' : entry.outcome === 'failed' ? 'generate' : 'none',
      message: unknown.length > 0 ? `The runtime has no handler ${unknown.join(', ')}` : entry.detail,
      link: { view: 'action-engine', skill: entry.code },
    });
  }
  for (const trigger of triggers.filter((id) => imported.get(id) === 'absent'))
    add({
      key: `skill:${trigger}`,
      category: 'skills',
      gate: 'gameplay',
      subject: trigger,
      ...PENDING,
      message: 'The publication writes it',
      link: { view: 'action-engine', skill: trigger },
    });
}

/**
 * The status of each gate over its rows: `blocked` by an error, `warning`, `pending` a publication,
 * or `pass`.
 */
const gatesOf = (rows) =>
  REPORT_GATES.map(({ id, label }) => {
    const own = rows.filter((row) => row.gate === id);
    const count = (level) => own.filter((row) => row.level === level).length;
    const errors = count('error');
    const warnings = count('warning');
    const pending = count('pending');
    return {
      id,
      label,
      status: errors > 0 ? 'blocked' : warnings > 0 ? 'warning' : pending > 0 ? 'pending' : 'pass',
      errors,
      warnings,
      pending,
      excluded: count('excluded'),
      rows: own.length,
    };
  });

/** A graph under construction: each node once, each edge once, a node for each id an edge names. */
function graphBook({ context, code, compiled }) {
  const nodes = new Map();
  const edges = new Map();
  const ownMaps = new Set(compiled?.saga.mapCodes ?? []);
  const definitionNode = (id) => {
    const kind = kindOf(id);
    const definition = context.definitions?.[id];
    const source = context.sources?.[id] ?? 'foundation';
    const link =
      kind === 'quest'
        ? { view: 'action-engine', questCode: slugOf(id) }
        : kind === 'action'
          ? { view: 'action-engine', actionCode: slugOf(id) }
          : kind === 'map'
            ? { view: 'instance-engine', mapCode: slugOf(id) }
            : source === code
              ? { view: 'package', definition: id }
              : null;
    return { id, kind, label: definition?.name || slugOf(id), status: sourceStatus(source, code), source, link };
  };
  const node = (id, fields = {}) => {
    if (!nodes.has(id)) nodes.set(id, id.includes(':') ? { id, ...fields } : definitionNode(id));
    return id;
  };
  return {
    node,
    edge(from, to, type, fields = {}) {
      if (!from || !to) return;
      edges.set(`${from}|${to}|${type}`, { from: node(from), to: node(to), type, ...fields });
    },
    sagaNode: () => node(`saga:${code}`, { kind: 'saga', label: compiled?.saga.name || code, status: 'defined' }),
    isOwnMap: (mapCode) => ownMaps.has(mapCode),
    graph: () => ({ nodes: [...nodes.values()], edges: [...edges.values()] }),
  };
}

/**
 * The gameplay graph of a saga as the graph view draws it ({@link gameplayGraph}): each typed
 * relationship from the saga to its items and documents, valid or not.
 */
function gameplayView(input, graph) {
  const book = graphBook(input);
  const saga = book.sagaNode();
  const labels = input.context.labels ?? {};
  const nodeOf = (node) => {
    const [kind, ...rest] = node.split(':');
    const id = rest.join(':');
    if (kind === 'saga') return saga;
    if (kind === 'map') return `map.${id}`;
    if (kind === 'quest' || kind === 'action') return `${kind}.${id}`;
    if (kind === 'entity' || (kind === 'item' && labels[id])) return kind === 'item' ? labels[id] : id;
    return book.node(node, {
      kind,
      label: kind === 'default' ? `${rest[0]} default of ${rest.slice(1).join(':')}` : id,
      status: graph.reached.has(node) ? 'defined' : 'unused',
      link: kind === 'dialogue' ? { view: 'action-engine', dialogueCode: id } : null,
    });
  };
  for (const { from, to, type } of graph.edges) book.edge(nodeOf(from), nodeOf(to), type);
  return book.graph();
}

/**
 * The narrative graph of a saga: the quests it starts with, who offers each quest and action, the
 * quests each one unlocks, what each objective asks for, what each quest gives, and who speaks.
 */
function narrativeGraph(input) {
  const { pkg, context } = input;
  const book = graphBook(input);
  const saga = book.sagaNode();
  const dialogueNode = (dialogueCode, label) =>
    book.node(`dialogue:${dialogueCode}`, {
      kind: 'dialogue',
      label,
      status: 'defined',
      link: { view: 'action-engine', dialogueCode },
    });
  for (const definition of pkg.definitions ?? []) {
    const { id } = definition;
    const kind = kindOf(id);
    if (kind === 'quest') {
      if ((definition.prerequisites ?? []).length === 0) book.edge(saga, id, 'starts');
      book.edge(definition.provider, id, 'offers');
      for (const prerequisite of definition.prerequisites ?? []) book.edge(prerequisite, id, 'unlocks');
      for (const next of definition.unlocks ?? []) book.edge(id, next, 'unlocks');
      for (const { objectives = [] } of definition.steps ?? [])
        for (const objective of objectives) book.edge(id, objective.target, objective.type);
      for (const reward of definition.rewards ?? []) book.edge(id, reward.item, 'reward');
      if ((definition.talk ?? []).length > 0)
        book.edge(
          id,
          dialogueNode(questTalkDialogueCode(slugOf(id)), `Talk of ${definition.name || slugOf(id)}`),
          'talk',
        );
    }
    if (kind === 'action') book.edge(definition.provider, id, 'provides');
    if (kind === 'character' && (definition.greeting ?? []).length > 0) {
      const skin = (definition.loadout ?? []).find((ref) => kindOf(ref) === 'skin');
      if (skin)
        book.edge(
          id,
          dialogueNode(`${ITEM_DIALOGUE_PREFIX}${slugOf(skin)}`, `Greeting of ${definition.name}`),
          'greets',
        );
    }
  }
  return book.graph();
}

/**
 * The content and world graph of a saga: the maps it owns and the places it plays on, what each map
 * composes, the items each entity carries, the other sagas that share a map, and the worlds that
 * hold each map. The portal graph of a world stays in the Instance Studio.
 */
function compositionGraph(input, { associations, instances }) {
  const { compiled, context, code } = input;
  const book = graphBook(input);
  const saga = book.sagaNode();
  const items = new Set(Object.values(context.labels ?? {}));
  for (const mapCode of [...(compiled?.saga.mapCodes ?? []), ...(compiled?.saga.placeCodes ?? [])]) {
    const map = `map.${mapCode}`;
    book.edge(saga, map, book.isOwnMap(mapCode) ? 'owns' : 'place');
    for (const { entity, count } of context.definitions?.[map]?.composition ?? []) {
      book.edge(map, entity, 'composes', { count });
      for (const { field, id } of context.references?.[entity] ?? []) if (items.has(id)) book.edge(entity, id, field);
    }
    for (const other of associations.maps[mapCode] ?? [])
      if (other !== code)
        book.edge(
          book.node(`saga:${other}`, { kind: 'saga', label: other, status: 'shared', link: null }),
          map,
          'shares',
        );
    for (const instance of instances.filter(({ cyberiaMapCodes }) => cyberiaMapCodes.includes(mapCode)))
      book.edge(
        map,
        book.node(`instance:${instance.code}`, {
          kind: 'instance',
          label: instance.code,
          status: 'world',
          link: { view: 'instance-engine', mapCode },
        }),
        'in world',
      );
  }
  return book.graph();
}

/**
 * The completeness report of a saga.
 * @param {Object} params
 * @param {import('../../../api/types.js').ApiRouterContext} params.options
 * @param {{code:string, source:Object, findings:Object[], compiled:Object, context:Object, package:Object}} params.semantic -
 *   The checked package: a workflow candidate, or {@link artifactSemantic}.
 * @param {Object[]} [params.exclusions] - The rows a moderator leaves out, by key, with the reason.
 * @param {Object[]} [params.selections] - Provider choices the synchronization plan takes.
 * @param {Object|null} [params.run] - The procedural run of the workflow: on the same revision, its map
 *   drafts and renders are the candidate the rows measure; on another revision, its renders are stale.
 * @returns {Promise<Object>} `{ saga, source, statuses, generatedAt, gates, counts, rows, usage, graphs, sync, coverage }`:
 *   `statuses` names each row status; `usage` holds each item with its gameplay usage and its render
 *   state, and each document no valid path reaches; `graphs` holds the `narrative`, `gameplay` and
 *   `composition` graphs, each `{ nodes, edges }`; `coverage` is the gameplay coverage
 *   ({@link sagaCoverage}), null without a compiled package.
 * @memberof CyberiaSagaReport
 */
export async function buildReport({ options, semantic, exclusions = [], selections = [], run = null }) {
  const models = reportModels(options);
  const { code, compiled, context, package: pkg } = semantic;
  const artifact = optionalContentArtifact();
  const book = rowBook(exclusions, { world: Boolean(compiled), foundation: foundationKinds(artifact) });
  semanticRows(book, { code, findings: semantic.findings, pkg, context });
  const countsOf = (rows) =>
    Object.fromEntries(REPORT_LEVELS.map((level) => [level, rows.filter((row) => row.level === level).length]));
  if (!compiled)
    return {
      saga: pkg.saga,
      source: semantic.source,
      statuses: REPORT_STATUS,
      generatedAt: new Date(),
      gates: gatesOf(book.rows),
      counts: countsOf(book.rows),
      rows: book.rows,
      compositions: [],
      usage: null,
      graphs: {
        narrative: narrativeGraph({ pkg, context, code, compiled: null }),
        composition: compositionGraph(
          { pkg, context, code, compiled: null },
          { associations: { maps: {} }, instances: [] },
        ),
      },
      sync: null,
      coverage: null,
    };
  const [associations, plan, content] = await Promise.all([
    loadSagaAssociations(options, artifact?.context ?? { definitions: {}, sources: {}, labels: {} }),
    planSync({ models, saga: compiled.saga, selections }),
    planContent({ families: compiled.families, models }),
  ]);
  const { documents } = content;
  plan.links = linksOf(compiled.saga);
  const worldConf = await models.CyberiaInstanceConf.findOne(
    { instanceCode: compiled.instance.code },
    { economyCode: 1 },
  ).lean();
  const drafts = semantic.drafts ?? [];
  const stores = await Promise.all(drafts.map(({ domain, code }) => storedDocument(models, domain, code)));
  const world = await coverageWorld(models, compiled);
  const index = indexOver(artifact, context);
  const baseline = artifact?.baseline ?? [];
  const skills = await worldSkills(models, compiled, namedItemIds({ compiled, index, world, baseline }));
  const { typeOf: itemTypeOf } = await itemFactsOf(
    models,
    index,
    graphItemIds({ compiled, index, world, baseline, skills }),
  );
  const entities = composedEntitySignatures(compiled, index);
  const named = [...new Set(compiled.families.actions.map(({ market }) => market?.marketCode).filter(Boolean))];
  const markets = new Set([
    ...(compiled.families.markets ?? []).map(({ code: market }) => market),
    ...(await models.CyberiaMarket.distinct('code', { code: { $in: named } })),
  ]);
  const coverage = sagaCoverage({ compiled, context, world, entities, itemTypeOf, markets });
  const { revision } = semantic.source;
  const current = run?.basis.revision === revision ? run : null;
  const graphInput = {
    code,
    definitions: new Set((pkg.definitions ?? []).map(({ id }) => id)),
    compiled,
    index,
    coverage,
    world,
    baseline,
    skills,
  };
  const input = {
    models,
    code,
    compiled,
    context,
    index,
    run,
    revision,
    outputs: new Map(
      (current?.steps ?? [])
        .filter(({ kind, output }) => kind === 'visual' && output?.state)
        .map(({ subject, output }) => [subject, output]),
    ),
    graph: gameplayGraph({ ...graphInput, itemTypeOf }),
    itemTypeOf,
    artifact,
    associations,
    plan,
    documents,
    options,
    world,
    coverage,
    drafts,
    stores,
    worldConf,
  };
  coverageRows(book, input);
  const compositions = await compositionRows(book, input);
  const usage = await usageRows(book, input);
  roleRows(book, input);
  const required = new Map(input.graph.items.map(({ itemId, reached }) => [itemId, reached]));
  const renders = await itemRows(book, { ...input, usage: required });
  await mapRows(book, input);
  providerRows(book, input);
  await combatRows(book, input);
  await questRows(book, input);
  await actionRows(book, input);
  await draftRows(book, input);
  await dialogueRows(book, input);
  await skillRows(book, input);
  const counts = countsOf(book.rows);
  const viewInput = { pkg, context: { ...artifact?.context, ...context }, code, compiled };
  return {
    saga: { code, name: compiled.saga.name, description: compiled.saga.description },
    source: semantic.source,
    statuses: REPORT_STATUS,
    generatedAt: new Date(),
    gates: gatesOf(book.rows),
    counts,
    rows: book.rows,
    compositions,
    usage: {
      items: usage.items.map((item) => {
        const render = renders.get(item.itemId);
        return {
          ...item,
          render: render && {
            state: render.state,
            label: RENDER_STATES[render.state],
            reason: render.reason,
            cid: render.cid,
          },
        };
      }),
      documents: usage.documents,
    },
    graphs: {
      narrative: narrativeGraph(viewInput),
      gameplay: gameplayView(viewInput, input.graph),
      composition: compositionGraph(viewInput, {
        associations,
        instances: await models.CyberiaInstance.find(
          { cyberiaMapCodes: { $in: [...compiled.saga.mapCodes, ...(compiled.saga.placeCodes ?? [])] } },
          { code: 1, cyberiaMapCodes: 1 },
        ).lean(),
      }),
    },
    sync: { entries: plan.entries, reviewed: plan.reviewed },
    coverage,
    world: {
      code: compiled.instance.code,
      economyCode: { stored: worldConf?.economyCode ?? null, next: worldEconomyCode(input) },
      drafts: drafts.map((draft, index) => draftReview(draft, stores[index])),
    },
    review: reviewDigest(content, worldConf?.economyCode),
  };
}

/**
 * The report of a package a workflow reads ({@link packageSemantic}): a candidate revision, or a
 * proposal no revision holds yet. The foundation baseline of its world joins it, the exclusions of
 * the workflow apply, and each link opens the draft context of the workflow ({@link draftLink}).
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id - The workflow.
 * @param {Object} params.semantic - The semantic input it reads.
 * @param {Object[]} params.exclusions - The exclusions of the workflow.
 * @param {import('../../../api/types.js').ApiRouterContext} params.options
 * @returns {Promise<{semantic:Object, report:Object}>}
 * @memberof CyberiaSagaReport
 */
export async function semanticReport({ models, id, semantic: read, exclusions, options }) {
  const semantic = await withFoundationBaseline(read, options);
  const { proceduralRun: run } = await models.CyberiaSagaWorkflow.findById(id, {
    'proceduralRun.id': 1,
    'proceduralRun.basis': 1,
    'proceduralRun.steps': 1,
  }).lean();
  const report = await buildReport({ options, semantic, exclusions, run });
  const drafted = draftedMaps(run);
  return {
    semantic,
    report: { ...report, rows: report.rows.map((row) => ({ ...row, link: draftLink(row, drafted) })) },
  };
}

/**
 * The report of a candidate revision of a workflow, with the semantic input it read.
 * @param {Object} params
 * @param {Object} params.models - The workflow models.
 * @param {string} params.id - The workflow.
 * @param {number|string} [params.revision] - The newest candidate by default.
 * @param {import('../../../api/types.js').ApiRouterContext} params.options
 * @param {Function} [params.check] - The content check: the content CLI by default.
 * @returns {Promise<{semantic:Object, report:Object}>}
 * @memberof CyberiaSagaReport
 */
export async function candidateReport({ models, id, revision, options, check }) {
  const { semantic, exclusions } = await candidateSemantic(models, id, revision, check);
  return await semanticReport({ models, id, semantic, exclusions, options });
}
