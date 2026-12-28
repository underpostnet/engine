import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DataBaseProviderService } from '../../../src/db/database-provider.js';
import { PROCEDURAL_APIS } from '../../../src/projects/cyberia/procedural/engine.js';
import { ensureDefaultProfiles } from '../../../src/projects/cyberia/procedural/profiles/registry.js';
import {
  SAGA_RUN_ACTOR,
  populationActor,
  repairsOf,
} from '../../../src/projects/cyberia/saga/saga-auto-run-planner.js';
import { PLANNER_VERSION } from '../../../src/projects/cyberia/procedural/population/placement-planner.js';
import {
  drainSagaRuns,
  getSagaRun,
  pauseSagaRun,
  resetSagaRun,
  resumeSagaRun,
  sagaResetImpact,
  sagaRunEvents,
  startSagaRun,
  stopSagaRun,
} from '../../../src/projects/cyberia/saga/saga-auto-run.js';
import {
  claimGeneration,
  drainGenerations,
  runGeneration,
} from '../../../src/projects/cyberia/saga/saga-generation.js';
import {
  acceptAndValidate,
  assessRepair,
  proposalReview,
  startAddition,
  startRepair,
  validateRevision,
} from '../../../src/projects/cyberia/saga/saga-metadata-run.js';
import { applyCleanup, cleanupPreview } from '../../../src/projects/cyberia/saga/saga-cleanup.js';
import { SAGA_NARRATIVE_OPTIONS } from '../../../src/client/components/cyberia/SharedDefaultsCyberia.js';
import {
  approveTopology,
  readTopology,
  saveTopologyDraft,
  topologyDraftView,
} from '../../../src/projects/cyberia/saga/saga-topology-review.js';
import { approveProcedural, readProceduralReview } from '../../../src/projects/cyberia/saga/saga-procedural-review.js';
import { approveFinalReview, readFinalReview } from '../../../src/projects/cyberia/saga/saga-final-review.js';
import { readMapDraft, saveMapDraft } from '../../../src/projects/cyberia/saga/saga-editor-context.js';
import { CyberiaMapAudioConfService } from '../../../src/api/cyberia-map-audio-conf/cyberia-map-audio-conf.service.js';
import { reportServer } from '../../../src/api/cyberia-server-registry/cyberia-server-registry.service.js';
import { worldVersions } from '../../../src/projects/cyberia/runtime/world-convergence.js';
import { readRuntime, reloadRuntime } from '../../../src/projects/cyberia/saga/saga-runtime.js';
import { candidateReport } from '../../../src/projects/cyberia/saga/saga-report.js';
import { approveItem, withdrawApproval } from '../../../src/projects/cyberia/procedural/jobs/review.js';
import { proceduralModels } from '../../../src/projects/cyberia/procedural/engine.js';
import { bindItem } from '../../../src/projects/cyberia/catalog/object-layer-catalog.js';
import {
  openWorkflow,
  removeWorkflow,
  resetWorkflow,
} from '../../../src/projects/cyberia/saga/saga-workflow-lifecycle.js';
import { checkWorkflow } from '../../../src/projects/cyberia/saga/saga-dependencies.js';
import {
  readCandidate,
  readWorkflow,
  saveCandidate,
  setExclusion,
  updateContext,
  workflowModels,
} from '../../../src/projects/cyberia/saga/saga-workflow.js';
import { refreshWorkspaceArtifact } from '../../../src/projects/cyberia/content/content-artifact.js';
import { readEconomy, replaceEconomy } from '../../../src/projects/cyberia/economy/economy-policy.js';
import { mongodBinary, startMongod } from '../../support/mongod.js';
import { definitionOf, publishItem, storeItem } from '../support/procedural-engine.js';
import { populationModels } from '../../../src/projects/cyberia/procedural/population/map-context.js';
import { preflight } from '../../../src/projects/cyberia/procedural/population/publication.js';
import { BASELINE_SKIN, writeProceduralArtifact } from '../support/procedural-content.js';
import {
  STUB_ADDITION_STEPS,
  STUB_DEFAULTS,
  STUB_REPAIR_STEPS,
  STUB_STEPS,
  steerPremise,
  stubPackage,
  writeSagaContent,
} from '../support/saga-content.js';

// The three runs of a saga workflow on a real MongoDB replica set, with the real child-process bridge
// over a stub cyberia-content CLI and the real Procedural Engine operations. The metadata run makes
// the newest revision valid and complete, repairs the definitions its findings name and records each
// LLM call; a moderator approves its
// revision; the procedural run hands the maps and items the database lacks to the Procedural Engine as
// drafts, draws and suggests the render of an item no map places, and populates each map from the
// approved composition, writing nothing the runtime reads; the publication checks the reviewed store,
// writes the result to the database and reloads. No run starts another.
const options = { host: 'saga-auto-run-test', path: '/' };
const actor = 'moderator-1';
const model = (name) => DataBaseProviderService.getModel(name, options);
const contentModels = () => ({
  CyberiaEconomy: model('CyberiaEconomy'),
  CyberiaEconomicItemPolicy: model('CyberiaEconomicItemPolicy'),
});
let models;
let root;

/** The items the market of the amethyst-strata-expansion terminal lists. */
const AMETHYST_ITEMS = Object.freeze([
  'purplish-sap-vial',
  'rustbark-log',
  'scrap-alloy',
  'composite-bark-plating',
  'spore-suppressor-slugger',
  'hatchet',
]);
/** The compiled documents of a package: a stall, a talk quest, and one quest or action per added definition. */
const ADDED = {
  'quest.added-collect': {
    quest: { code: 'added-collect', objective: { type: 'collect', itemId: 'scrap', quantity: 2 } },
  },
  'quest.added-kill': { quest: { code: 'added-kill', objective: { type: 'kill', itemId: 'raider', quantity: 3 } } },
  'action.added-craft': {
    action: {
      craftRecipes: [{ outputItems: [{ itemId: 'blaster', qty: 1 }], ingredients: [{ itemId: 'scrap', qty: 2 }] }],
    },
  },
  'action.added-storage': { action: { storageSlots: 12 } },
  'action.added-market': {
    action: { market: { marketCode: 'bazaar', selection: 'policy', itemIds: [], listingModes: ['fixed'] } },
  },
  'action.added-buyback': { action: { buybackItems: ['scrap'] } },
  'action.added-burn': { action: { burnItems: ['scrap'] } },
  // A shop of the amethyst-strata-expansion world: it gives each item the terminal lists a source in the world.
  'action.frontier-supply': {
    action: { shopItems: AMETHYST_ITEMS.map((itemId) => ({ itemId, priceItemId: 'coin', priceQty: 1 })) },
  },
  // The terminal of the amethyst-strata-expansion run: a market on the foundation exchange, for six items.
  'action.interact-knot-node-terminal': {
    action: {
      market: {
        marketCode: 'frontier-exchange',
        selection: 'items',
        itemIds: AMETHYST_ITEMS,
        listingModes: ['fixed', 'auction'],
      },
    },
  },
};
/** The items of the amethyst-strata-expansion run that no map places and no generator draws, by definition id. */
const UNDRAWN = Object.freeze({
  'breastplate.composite-bark-plating': ['composite-bark-plating', 'breastplate'],
  'weapon.hatchet': ['hatchet', 'weapon'],
  'resource.rustbark-log': ['rustbark-log', 'resource'],
});
const compiledQuest = (code, objective, prerequisiteCodes = [], rewards = []) => ({
  code,
  title: code,
  description: `The ${code} quest.`,
  prerequisiteCodes,
  unlocksQuestCodes: [],
  steps: [{ id: 'step', description: 'Do it.', objectives: [objective] }],
  rewards,
});
const compiledAction = (code, payload = {}) => ({
  code,
  label: code,
  dialogCode: 'default-merchant',
  questDialogueCodes: [],
  shopItems: [],
  craftRecipes: [],
  storageSlots: 0,
  buybackItems: [],
  burnItems: [],
  market: { marketCode: '', selection: 'policy', itemIds: [], listingModes: [] },
  ...payload,
});
const line = (code) => ({ code, order: 0, speaker: 'merchant', text: 'Well met.', mood: 'neutral' });
/** The economy the store holds for the saga world: scrap may be sold back, burnt and listed. */
const ECONOMY = {
  code: 'standard',
  name: 'Standard',
  description: '',
  currency: { code: 'coin', maxBalance: 1000000 },
  rules: {},
  fees: {},
  itemDefaults: {},
  items: [{ itemId: 'scrap', buyback: true, buybackPayout: 2, burn: true, market: true }],
};
/** The market profile the store holds for the saga world. */
const MARKET = {
  code: 'bazaar',
  name: 'Bazaar',
  description: '',
  status: 'active',
  scope: 'instance',
  currencyCode: 'coin',
  modes: ['fixed'],
  hours: [24],
  auction: {},
  fees: {},
  limits: {},
};
function compile(pkg) {
  const ids = pkg.definitions.map(({ id }) => id);
  const mapCodes = ids.includes('map.outpost') ? ['outpost'] : [];
  // The first quest rewards each item the package defines: every item it defines has a gameplay use.
  const rewards = [
    ...(ids.includes('skin.knot') ? ['knot'] : []),
    ...ids.filter((id) => UNDRAWN[id]).map((id) => UNDRAWN[id][0]),
  ];
  const quests = [
    compiledQuest(
      'relay-first',
      { type: 'talk', itemId: 'merchant', quantity: 1 },
      [],
      rewards.map((itemId) => ({ itemId, quantity: 1 })),
    ),
    ...ids
      .filter((id) => ADDED[id]?.quest)
      .map((id) => compiledQuest(ADDED[id].quest.code, ADDED[id].quest.objective, ['relay-first'])),
  ];
  // The merchant provides every quest and action: each action links the talk of each quest, as the compiler does.
  const questDialogueCodes = quests.map(({ code }) => ({ questCode: code, dialogCode: `quest-talk-${code}` }));
  const actions = [
    compiledAction('stall', { shopItems: [{ itemId: 'scrap', priceItemId: 'coin', priceQty: 2 }] }),
    ...pkg.definitions
      .filter(({ id }) => ADDED[id]?.action)
      .map(({ id, repaired }) =>
        compiledAction(id.slice('action.'.length), (repaired && ADDED[id].repaired) || ADDED[id].action),
      ),
  ].map((action) => ({ ...action, questDialogueCodes }));
  return {
    saga: {
      code: pkg.saga.code,
      name: pkg.saga.name,
      description: pkg.saga.description,
      references: pkg.references,
      definitions: pkg.definitions,
      mapCodes,
      placeCodes: [],
      itemIds: [
        'merchant',
        'scrap',
        ...(ids.includes('skin.knot') ? ['knot'] : []),
        ...ids.filter((id) => UNDRAWN[id]).map((id) => UNDRAWN[id][0]),
      ],
      questCodes: quests.map(({ code }) => ({ questCode: code, providerSkinItemId: 'merchant', mapCode: 'outpost' })),
      actionCodes: actions.map(({ code }) => ({
        actionCode: code,
        providerSkinItemId: 'merchant',
        mapCode: 'outpost',
      })),
    },
    instance: {
      code: pkg.saga.code,
      name: pkg.saga.name,
      description: pkg.saga.description,
      tags: ['saga'],
      cyberiaMapCodes: mapCodes,
      portals: [],
      topologyMode: 'procedural',
    },
    families: {
      objectLayers: [
        ...(ids.includes('skin.knot')
          ? [{ id: 'skin.knot', itemId: 'knot', payload: { data: definitionOf('knot') } }]
          : []),
        ...ids
          .filter((id) => UNDRAWN[id])
          .map((id) => ({ id, itemId: UNDRAWN[id][0], payload: { data: definitionOf(...UNDRAWN[id]) } })),
      ],
      entityTypeDefaults: [
        { entityType: 'bot', liveItemIds: ['merchant'], dropItemIds: [], behavior: 'provider' },
        { entityType: 'bot', liveItemIds: ['raider'], dropItemIds: [], behavior: 'hostile' },
      ],
      skills: [],
      maps: mapCodes.map((code) => ({ code, name: 'Outpost', description: '', tags: [] })),
      quests,
      dialogues: [line('default-merchant'), ...quests.map(({ code }) => line(`quest-talk-${code}`))],
      markets: [],
      actions,
      economies: [],
    },
  };
}
/** A floor or a portal of the foundation, at home in some biomes. */
const ground = (id, itemType, locations) => ({ id, name: id, locations, objectLayer: { itemType } });
const CONTEXT = {
  definitions: {
    'map.outpost': {
      id: 'map.outpost',
      name: 'Outpost',
      biome: 'biome.outpost-sands',
      composition: [
        { entity: 'floor.outpost-sand', count: 1 },
        { entity: 'portal.outpost-gate', count: 1 },
        { entity: 'character.merchant', count: 1 },
        { entity: 'character.raider', count: 2 },
      ],
    },
    'character.merchant': { id: 'character.merchant', name: 'Merchant' },
    'character.raider': { id: 'character.raider', name: 'Raider' },
    'biome.outpost-sands': { id: 'biome.outpost-sands', name: 'Outpost Sands' },
    'biome.relay-marsh': { id: 'biome.relay-marsh', name: 'Relay Marsh' },
    'floor.outpost-sand': ground('floor.outpost-sand', 'floor', ['biome.outpost-sands']),
    'floor.marsh-reed': ground('floor.marsh-reed', 'floor', ['biome.relay-marsh']),
    'floor.marsh-silt': ground('floor.marsh-silt', 'floor', ['biome.relay-marsh']),
    'portal.outpost-gate': ground('portal.outpost-gate', 'portal', ['biome.outpost-sands', 'biome.relay-marsh']),
  },
  sources: {
    'map.outpost': 'frontier',
    'skin.knot': 'frontier',
    'action.interact-knot-node-terminal': 'amethyst-strata-expansion',
  },
  labels: {
    merchant: 'skin.merchant',
    scrap: 'resource.scrap',
    knot: 'skin.knot',
    'outpost-sand': 'floor.outpost-sand',
    'marsh-reed': 'floor.marsh-reed',
    'marsh-silt': 'floor.marsh-silt',
    'outpost-gate': 'portal.outpost-gate',
    relic: 'resource.relic',
    blaster: 'weapon.blaster',
    ...Object.fromEntries(Object.entries(UNDRAWN).map(([id, [itemId]]) => [itemId, id])),
  },
  entities: {
    'character.merchant': { entityType: 'bot', objectLayerItemIds: ['merchant'] },
    'character.raider': { entityType: 'bot', objectLayerItemIds: ['raider', 'blaster'] },
    'floor.outpost-sand': { entityType: 'floor', objectLayerItemIds: ['outpost-sand'] },
    'floor.marsh-reed': { entityType: 'floor', objectLayerItemIds: ['marsh-reed'] },
    'floor.marsh-silt': { entityType: 'floor', objectLayerItemIds: ['marsh-silt'] },
    'portal.outpost-gate': { entityType: 'portal', objectLayerItemIds: ['outpost-gate'] },
  },
  references: {},
  referencedBy: {},
};
/**
 * The content check: a definition whose id ends in `broken` and no repair marked is a finding, as the
 * stub CLI says. A map the package defines with its own fields holds them over the fixture context, and
 * each definition of the package is the saga's, as the content check says.
 */
const check = async (pkg) => {
  // As the stub content check: an unknown character, or a market only the foundation defines.
  const findings = pkg.definitions
    .filter(({ id, repaired }) => (id.endsWith('broken') || id.endsWith('broken-market')) && !repaired)
    .map(({ id }) =>
      id.endsWith('broken-market')
        ? {
            id,
            message: 'market.market names unknown definition market.nowhere-exchange',
            reference: { id: 'market.nowhere-exchange', kind: 'market', foundationOnly: true },
          }
        : {
            id,
            message: 'provider names unknown definition character.nobody',
            reference: { id: 'character.nobody', kind: 'character', foundationOnly: false },
          },
    );
  const maps = pkg.definitions
    .filter(({ id }) => id.startsWith('map.'))
    .map((definition) => [definition.id, { ...CONTEXT.definitions[definition.id], ...definition }]);
  return findings.length > 0
    ? { findings }
    : {
        findings: [],
        compiled: compile(pkg),
        context: {
          ...CONTEXT,
          definitions: { ...CONTEXT.definitions, ...Object.fromEntries(maps) },
          sources: {
            ...CONTEXT.sources,
            ...Object.fromEntries(pkg.definitions.map(({ id }) => [id, pkg.saga.code])),
          },
        },
      };
};

/**
 * The game server processes of the test, by server id: each one reports the world version it runs
 * and, at its next report, runs the reload the engine asks of it: it loads the world the database
 * holds now, unless `failing` names it, and reports the outcome under the request id.
 */
const processes = new Map();
const failing = new Set();
const report = (serverId, process) =>
  reportServer(
    {
      serverId,
      url: process.url,
      instanceCode: process.instanceCode,
      state: process.state,
      seq: ++process.seq,
      worldVersion: process.version,
      ...(process.reloaded && { reloaded: process.reloaded }),
    },
    options,
  );
/** Starts a process of a world that runs `version`, the world the database holds by default. */
async function serve(instanceCode, serverId, { version, url = 'https://server.cyberia.test' } = {}) {
  const process = {
    instanceCode,
    url,
    state: 'ready',
    seq: 0,
    version: version ?? (await worldVersions(options, [instanceCode]))[instanceCode],
    reloaded: null,
    reloads: 0,
  };
  processes.set(serverId, process);
  await report(serverId, process);
  return process;
}
/** One report of each process, and the reload each answer asks for. */
async function heartbeat() {
  for (const [serverId, process] of processes) {
    const { reload } = await report(serverId, process);
    if (!reload || process.reloaded?.id === reload.id || process.state === 'draining') continue;
    process.reloads++;
    if (failing.has(serverId)) process.reloaded = { id: reload.id, ok: false, message: 'engine unreachable' };
    else {
      process.version = (await worldVersions(options, [process.instanceCode]))[process.instanceCode];
      process.reloaded = { id: reload.id, ok: true };
    }
    await report(serverId, process);
  }
}

const SETTLED = Object.freeze(['ready_for_review', 'waiting_for_human', 'failed', 'cancelled', 'paused']);

/** The grid of a saga map a population drafts: the saga minimum. */
const MAP_GRID = Object.freeze({ gridX: 64, gridY: 64 });
/**
 * Where a populated map places its composition, as the Procedural Engine places it: a floor over the
 * grid, two gates, its provider and its raiders.
 */
const MERCHANT_CELL = Object.freeze({ cellX: 2, cellY: 3 });
const PLACED = Object.freeze([
  {
    entityType: 'floor',
    initCellX: 0,
    initCellY: 0,
    dimX: MAP_GRID.gridX,
    dimY: MAP_GRID.gridY,
    objectLayerItemIds: ['outpost-sand'],
  },
  { entityType: 'portal', initCellX: 20, initCellY: 20, objectLayerItemIds: ['outpost-gate'] },
  { entityType: 'portal', initCellX: 40, initCellY: 40, objectLayerItemIds: ['outpost-gate'] },
  {
    entityType: 'bot',
    initCellX: MERCHANT_CELL.cellX,
    initCellY: MERCHANT_CELL.cellY,
    objectLayerItemIds: ['merchant'],
  },
  { entityType: 'bot', initCellX: 8, initCellY: 8, objectLayerItemIds: ['raider', 'blaster'] },
  { entityType: 'bot', initCellX: 11, initCellY: 4, objectLayerItemIds: ['raider', 'blaster'] },
]);
const placed = () => PLACED.map((entity) => ({ dimX: 1, dimY: 1, color: '#ffffff', ...entity }));
/** Writes the draft of each population a publication committed onto its stored map, as the Procedural Engine does. */
async function commitPopulations() {
  for (const { mapCode, draft } of await model('CyberiaProceduralPopulation')
    .find({ 'publication.commit': { $ne: null }, draft: { $ne: null } }, { mapCode: 1, draft: 1 })
    .lean())
    await model('CyberiaMap').collection.updateOne(
      { code: mapCode, 'entities.0': { $exists: false } },
      { $set: { entities: draft.entities, gridX: draft.grid.gridX, gridY: draft.grid.gridY } },
    );
}

/** Drives the worker on a simulated clock until the run settles, or `until` holds for it. */
async function drive(id, kind = 'metadata', until = (run) => SETTLED.includes(run.status)) {
  let clock = Date.now();
  for (let tick = 0; tick < 80; tick++) {
    clock += 10000;
    await drainSagaRuns({ models, options, holder: 'worker-1', deps: { check }, now: new Date(clock) });
    await drainGenerations({ models, holder: 'worker-1', assess, now: new Date(clock) });
    await commitPopulations();
    await heartbeat();
    const run = await getSagaRun(models, id, kind);
    if (until(run)) return run;
  }
  throw new Error(`The ${kind} run did not settle`);
}
/** The check with no LLM of a repair that changed paths, as the worker runs it. */
const assess = (repair) => assessRepair({ ...repair, options, check });
/** Create from seed: the seed of the content source, uploaded as the JSON package. */
const fromSeed = (who = actor) => openWorkflow({ models, body: { package: stubPackage() }, actor: who });
const open = async () => (await fromSeed())._id;
/** A workflow of the saga with its map and its own item, at revision 2. */
const openWithMap = async (extra = []) => {
  const id = await open();
  const pkg = stubPackage('frontier', [{ id: 'map.outpost', name: 'Outpost' }, ...extra]);
  pkg.definitions.sort((a, b) => a.id.localeCompare(b.id));
  await saveCandidate({ models, id, body: { package: pkg, parent: 1 }, actor });
  return id;
};
const start = (id, kind, revision, extra = {}) =>
  startSagaRun({ models, id, kind, actor, body: { revision, ...extra }, options, check });
/** Validates a revision as the moderator does: with no LLM, and a valid one becomes approved. */
const validate = (id, revision) => validateRevision({ models, id, actor, body: { revision }, options, check });

/** The world of the failing amethyst-strata-expansion run, and where its real configuration lives. */
const AMETHYST = 'amethyst-strata-expansion';
/**
 * The instance backup of the amethyst-strata-expansion world and the foundation exchange as the failing run met
 * them, frozen from cyberia-content at the revision `source` names: the live content moves on.
 */
const WORLD = JSON.parse(
  fs.readFileSync(new URL('../support/amethyst-strata-expansion-world.json', import.meta.url), 'utf8'),
);
const REAL = { economy: 'economy', conf: 'conf', markets: 'markets' };
const readReal = (name) => structuredClone(WORLD[name]);
/**
 * A workflow on the amethyst-strata-expansion world as the failing run met it: the stored economy and
 * conf of its instance backup, the foundation exchange in the served artifact and not in the store,
 * the six items its terminal lists, and the terminal with its map at revision 2.
 */
async function openAmethyst() {
  await replaceEconomy(contentModels(), readReal(REAL.economy));
  const { economyCode, entityDefaults = [] } = readReal(REAL.conf);
  await model('CyberiaInstanceConf').collection.insertOne({ instanceCode: AMETHYST, economyCode, entityDefaults });
  root = writeSagaContent(writeProceduralArtifact({}, { foundation: { markets: readReal(REAL.markets) } }));
  process.env.CYBERIA_CONTENT_ROOT = root;
  refreshWorkspaceArtifact();
  for (const itemId of AMETHYST_ITEMS) await publishItem(itemId, { context: options });
  const id = (await openWorkflow({ models, body: { sagaCode: AMETHYST }, actor }))._id;
  const pkg = stubPackage(AMETHYST, [
    { id: 'action.interact-knot-node-terminal', name: 'Knot Node Terminal' },
    { id: 'map.outpost', name: 'Outpost' },
  ]);
  pkg.definitions.sort((a, b) => a.id.localeCompare(b.id));
  await saveCandidate({ models, id, body: { package: pkg, parent: 1 }, actor });
  return id;
}
/** The economy rows of a report that block it, as the moderator reads them. */
const economyErrors = (report) =>
  report.rows
    .filter(({ gate, level }) => gate === 'economy' && level === 'error')
    .map(({ subject, message, draft }) => [`${subject}: ${message}`, draft ?? '']);
/**
 * Runs the World Topology Auto Run of a workflow whose procedural run ended ready, and approves the
 * candidate once, as the moderator does. A workflow that is not there yet is left as it is.
 */
async function approveTopologyOf(id) {
  const workflow = await readWorkflow(models, id);
  if (workflow.topologyApproved || workflow.proceduralRun?.summary?.outcome !== 'ready') return null;
  await approveProceduralOf(id);
  if (!(await readWorkflow(models, id)).topology?.current) {
    await start(id, 'topology', workflow.proceduralRun.basis.revision);
    expect((await drive(id, 'topology')).status).toBe('ready_for_review');
  }
  const view = await readTopology({ models, id, options, check });
  return await approveTopology({
    models,
    id,
    body: { revision: view.revision, digest: view.digest },
    actor,
    options,
    check,
  });
}
/** Approves the procedural candidate the procedural review shows, as the moderator does, once. */
async function approveProceduralOf(id) {
  if ((await readWorkflow(models, id)).proceduralApproved) return null;
  const { runId, snapshot } = await readProceduralReview({ models, id, options, check });
  return await approveProcedural({ models, id, body: { runId, snapshot }, actor, options, check });
}
/** Approves the Final Review as the moderator does, once: the digests it shows, with the decisions given. */
async function approveReviewOf(id, decisions = {}) {
  if ((await readWorkflow(models, id)).finalReviewApproved) return null;
  await approveTopologyOf(id);
  const { review, impact } = await readFinalReview({ models, id, options, check });
  return await approveFinalReview({ models, id, body: { review, impact, ...decisions }, actor, options, check });
}
/** Starts the publication of the approved Final Review; `reload` asks the live game servers to reload after it. */
const startPublication = (id, revision, reload) =>
  startSagaRun({
    models,
    id,
    kind: 'publication',
    actor,
    body: { revision, ...(reload !== undefined && { reload }) },
    options,
  });
/** Approves the Final Review with the decisions given, then starts its publication. */
const publish = async (id, revision, { reload, ...decisions } = {}) => {
  await approveReviewOf(id, decisions);
  return await startPublication(id, revision, reload);
};
/** Runs the AI run on the newest revision, then validates its revision, as the moderator does. */
const approved = async (id) => {
  const { latest } = await readWorkflow(models, id);
  await start(id, 'metadata', latest.revision);
  const run = await drive(id);
  expect(run.summary).toMatchObject({ outcome: 'ready' });
  return await validate(id, run.basis.revision);
};
/**
 * Ends the automatic run of the open population of a map with an outcome, as the Procedural Engine
 * does, through the population model: a ready population places its composition, and a blocked one
 * names its blocker.
 */
const endPopulation = async (mapCode, outcome, entities = placed()) => {
  const Population = model('CyberiaProceduralPopulation');
  const population = await Population.findOne({ mapCode, cancelledAt: null }).lean();
  const { cellWidth, cellHeight } = population.context.map.grid;
  const draftRevision = outcome === 'ready' ? 1 : (population.draft?.revision ?? 0);
  await Population.updateOne(
    { _id: population._id },
    {
      $set: {
        ...(outcome === 'ready' && {
          draft: {
            revision: draftRevision,
            baseRevision: population.context.map.revision,
            grid: { ...MAP_GRID, cellWidth, cellHeight },
            entities,
            savedAt: new Date(),
          },
        }),
        'autoRun.status': 'ready_for_review',
        'autoRun.lease': null,
        'autoRun.basis': { populationRevision: population.revision, draftRevision, mapRevision: 1 },
        'autoRun.summary': {
          outcome,
          label: outcome === 'ready' ? 'Ready' : 'Blocked · Composition incomplete',
          levels: [],
          blockers:
            outcome === 'ready'
              ? []
              : [{ level: 'blocker', message: 'Dense undergrowth: 0 of 1 placed', ref: 'floor' }],
          warnings: [],
        },
      },
    },
  );
  return population;
};
/** Makes the first candidate of the item generation of an item reviewable and valid, as its worker does. */
const generateRender = async (itemId) => {
  const item = await model('CyberiaProceduralJobItem').findOne({ targetItemId: itemId }).lean();
  const cid = await storeItem(itemId, { context: options });
  await model('CyberiaProceduralJobItem').collection.updateOne(
    { _id: item._id },
    { $set: { status: 'review', revision: 1, candidateCid: cid, validation: { ok: true, problems: [] } } },
  );
  return cid;
};
/**
 * Gives the run the render of an item its renders step approved for every map that places it, as the
 * renders step of a saga with several maps does, before a map population reads it.
 */
const shareRender = (id, itemId, cid) =>
  models.CyberiaSagaWorkflow.updateOne(
    { _id: id, 'proceduralRun.steps.id': 'renders' },
    {
      $push: {
        'proceduralRun.steps.$.output.items': {
          itemId,
          jobId: '',
          state: 'approved',
          source: 'genesis-template',
          cid,
          detail: '',
        },
      },
    },
  );
/** A live outpost that passes every check: a floor over its 64 × 64 grid, two gates and its characters. */
const storeLiveOutpost = (extra = []) =>
  model('CyberiaMap').create({ code: 'outpost', name: 'Outpost', ...MAP_GRID, entities: [...placed(), ...extra] });
/** The placement the Map Studio adds before a moderator assigns it an item. */
const UNASSIGNED = Object.freeze({
  entityType: 'static',
  objectLayerItemIds: [],
  initCellX: 30,
  initCellY: 30,
  dimX: 1,
  dimY: 1,
  color: '#ffffff',
});
const stepOf = (run, id) => run.steps.find((step) => step.id === id);
const actions = async (id, kind) => (await sagaRunEvents(models, id, kind)).events.map(({ action }) => action);

describe.skipIf(!mongodBinary)('the saga runs on a real MongoDB', () => {
  let mongod;

  beforeAll(async () => {
    for (const key of ['DB_USER', 'DB_PASSWORD', 'DB_AUTH_SOURCE', 'DB_REPLICA_SET', 'DEFAULT_DEPLOY_ID'])
      delete process.env[key];
    process.env.IPFS_API_URL = 'http://127.0.0.1:9';
    process.env.IPFS_CLUSTER_API_URL = 'http://127.0.0.1:9';
    mongod = await startMongod('cyberia-saga-runs', { replSet: 'sagaset' });
    await DataBaseProviderService.load({
      apis: [
        'cyberia-saga-workflow',
        'cyberia-saga',
        'cyberia-map',
        'cyberia-map-audio-conf',
        'cyberia-audio',
        'cyberia-instance',
        'cyberia-instance-conf',
        'cyberia-universe',
        'cyberia-quest',
        'cyberia-action',
        'cyberia-dialogue',
        'cyberia-skill',
        'cyberia-market',
        'cyberia-entity-type-default',
        'cyberia-economy',
        'cyberia-economic-item-policy',
        'cyberia-global-map-code-registry',
        'cyberia-server-registry',
        'cyberia-item-catalog',
        'object-layer',
        'object-layer-render-frames',
        'atlas-sprite-sheet',
        'file',
        'ipfs',
        ...PROCEDURAL_APIS,
      ],
      ...options,
      db: { provider: 'mongoose', host: mongod.host, name: 'cyberia-saga-runs', replicaSet: 'sagaset' },
    });
    models = workflowModels(options);
    for (const name of ['CyberiaSagaWorkflow', 'CyberiaMap', 'CyberiaQuest', 'CyberiaInstance', 'CyberiaSaga'])
      await model(name).init();
  }, 60000);

  afterAll(async () => {
    await DataBaseProviderService.getProvider(options)
      ?.close()
      .catch(() => {});
    delete DataBaseProviderService.instance[`${options.host}${options.path}`];
    await mongod?.stop();
    for (const key of ['CYBERIA_CONTENT_ROOT', 'IPFS_API_URL', 'IPFS_CLUSTER_API_URL']) delete process.env[key];
  });

  beforeEach(async () => {
    for (const name of [
      'CyberiaSagaWorkflow',
      'CyberiaSaga',
      'CyberiaMap',
      'CyberiaInstance',
      'CyberiaInstanceConf',
      'CyberiaQuest',
      'CyberiaAction',
      'CyberiaDialogue',
      'CyberiaEntityTypeDefault',
      'CyberiaEconomy',
      'CyberiaEconomicItemPolicy',
      'CyberiaMarket',
      'CyberiaGlobalMapCodeRegistry',
      'CyberiaServerRegistry',
      'CyberiaUniverse',
      'CyberiaItemCatalog',
      'ObjectLayer',
      'ObjectLayerRenderFrames',
      'AtlasSpriteSheet',
      'File',
      'CyberiaProceduralPopulation',
      'CyberiaProceduralJob',
      'CyberiaProceduralJobItem',
      'CyberiaProceduralAudit',
      'CyberiaProceduralProfile',
      'CyberiaSkill',
      'CyberiaMapAudioConf',
      'CyberiaAudio',
    ])
      await model(name).deleteMany({});
    root = writeSagaContent(writeProceduralArtifact());
    process.env.CYBERIA_CONTENT_ROOT = root;
    refreshWorkspaceArtifact();
    await ensureDefaultProfiles({ CyberiaProceduralProfile: model('CyberiaProceduralProfile') });
    for (const [itemId, type] of [
      ['merchant', 'skin'],
      ['scrap', 'resource'],
      ['raider', 'skin'],
      ['bolt', 'skill'],
      ['coin', 'coin'],
      ['outpost-sand', 'floor'],
      ['outpost-gate', 'portal'],
      ['blaster', 'weapon'],
    ])
      await publishItem(itemId, { type, context: options });
    // The audio bank holds each code of the default map audio, so a map with none can take it.
    const { defaultMusic, events } = CyberiaMapAudioConfService.defaultConf('');
    await model('CyberiaAudio').collection.insertMany(
      [...new Set([defaultMusic, ...events.map(({ audioCode }) => audioCode)])].map((code) => ({ code })),
    );
    // The raiders fight with the blaster: its skill fires a bolt.
    await model('CyberiaSkill').create({
      triggerItemId: 'blaster',
      skills: [{ skillId: 'blaster-shot', logicEventId: 'projectile', summonedEntityItemId: 'bolt' }],
    });
    await replaceEconomy(contentModels(), ECONOMY);
    await model('CyberiaMarket').create(MARKET);
    processes.clear();
    failing.clear();
  });

  describe('the metadata review', () => {
    it('approves a valid uploaded package with no LLM, and the procedural run starts on it', async () => {
      const source = await openWithMap();
      await start(source, 'metadata', 2);
      const { basis } = await drive(source);
      const { package: uploaded } = await readCandidate(models, source, basis.revision);
      const other = 'moderator-2';
      const { _id: id } = await fromSeed(other);
      await saveCandidate({ models, id, body: { package: uploaded, parent: 1 }, actor: other });
      const view = await validateRevision({ models, id, actor: other, body: { revision: 2 }, options, check });
      expect(view).toMatchObject({
        approved: true,
        stage: 'approved',
        approval: { revision: 2, by: other },
        validation: { revision: 2, ok: true, findings: [] },
        metadataRun: null,
        generations: [],
      });
      expect(view.package).toEqual(uploaded);
      expect(view.phases[0]).toMatchObject({ id: 'metadata', status: 'approved' });
      expect(view.history.slice(0, 2).map(({ action }) => action)).toEqual([
        'candidate.approved',
        'candidate.validated',
      ]);
      const started = await startSagaRun({
        models,
        id,
        kind: 'procedural',
        actor: other,
        body: { revision: 2 },
        options,
        check,
      });
      expect(started).toMatchObject({ status: 'queued', basis: { revision: 2 } });
      expect((await readWorkflow(models, id)).generations).toEqual([]);
    });

    it('refuses an invalid package with each blocking finding at its JSON path, and changes nothing', async () => {
      const id = await open();
      const broken = stubPackage('frontier', [{ id: 'quest.broken', name: 'Broken', provider: 'character.nobody' }]);
      await saveCandidate({ models, id, body: { package: broken, parent: 1 }, actor });
      const refused = await validate(id, 2);
      expect(refused).toMatchObject({
        approved: false,
        approval: null,
        stage: 'findings',
        validation: { revision: 2, ok: false },
      });
      expect(refused.validation.findings).toContainEqual(
        expect.objectContaining({
          id: 'quest.broken',
          message: 'provider names unknown definition character.nobody',
          path: ['definitions', 1, 'provider'],
        }),
      );
      expect(refused.package).toEqual(broken);
      expect(refused.phases[0]).toMatchObject({ id: 'metadata', status: 'attention' });
      expect(refused.next).toMatch(
        /^Revision 2 has \d+ blocking finding\(s\): fix it in the package editor, or repair it with AI/,
      );
      expect(refused.generations).toEqual([]);
      await expect(start(id, 'procedural', 2)).rejects.toMatchObject({ status: 409 });
    });
    it('repairs the blocking findings into a proposal with no theme and no narrative option, and accepts it as the next revision', async () => {
      const id = await open();
      const broken = stubPackage('frontier', [
        {
          id: 'quest.broken',
          name: 'Broken',
          description: 'Talk again.',
          role: 'A quest.',
          provider: 'character.drift-merchant',
        },
      ]);
      await saveCandidate({ models, id, body: { package: broken, parent: 1 }, actor });
      await validate(id, 2);
      await expect(
        startRepair({ models, id, actor, body: { repair: true, narrative: { tone: 'comedy' } }, options, check }),
      ).rejects.toMatchObject({ status: 400 });
      await startRepair({ models, id, actor, body: { repair: true }, options, check });
      await drainGenerations({ models, holder: 'worker-1', assess });
      const [generation] = (await readWorkflow(models, id)).generations;
      expect(generation).toMatchObject({ status: 'proposed', operation: 'repair', newest: 2, baseRevision: 2 });
      expect(generation.steps.map(({ id: step }) => step)).toEqual(STUB_REPAIR_STEPS);
      expect(generation.request.repair).toContainEqual({
        target: 'quest.broken',
        problem: expect.stringContaining('provider names unknown definition character.nobody'),
        findingId: expect.stringMatching(/^[0-9a-f]{16}$/),
      });
      expect(generation.outcome).toMatchObject({ status: 'repaired', asked: 1, remaining: [] });
      for (const key of Object.keys(SAGA_NARRATIVE_OPTIONS)) expect(generation.request).not.toHaveProperty(key);
      const review = await proposalReview({ models, id, attempt: 1, options, check });
      expect(review).toMatchObject({ attempt: 1, operation: 'repair', revision: 2 });
      expect(review.changes.entries).toEqual([
        { path: ['definitions', 'quest.broken', 'repaired'], op: 'add', after: true },
      ]);
      expect(review.errors.map(({ id: finding }) => finding)).not.toContain('quest.broken');
      expect(review.findings.resolved.map(({ id: finding }) => finding)).toContain('quest.broken');
      expect((await readWorkflow(models, id)).validation).toMatchObject({ revision: 2, ok: false });
      const view = await acceptAndValidate({ models, id, attempt: 1, actor, options, check });
      expect(view.latest).toMatchObject({ revision: 3, kind: 'generated' });
      expect(view.package.saga).toEqual(broken.saga);
      expect(view.package.definitions.map(({ id: definition }) => definition).sort()).toEqual(
        broken.definitions.map(({ id: definition }) => definition).sort(),
      );
      expect(view.validation).toMatchObject({ revision: 3, readiness: expect.objectContaining({ ready: true }) });
      expect(view.validation.findings.map(({ id: finding }) => finding)).not.toContain('quest.broken');
    });

    it('adds the content of one request that meets the market, buyback and burn recommendations, and validates the accepted revision at once', async () => {
      const id = await openWithMap();
      const keys = ['market', 'buyback', 'burn'].map((capability) => `coverage:capability:${capability}`);
      const { validation } = await validate(id, 2);
      for (const key of keys)
        expect(validation.warnings).toContainEqual(expect.objectContaining({ key, level: 'warning', addable: true }));
      const add = (body) => startAddition({ models, id, actor, body, options, check });
      await expect(add({ addition: { instruction: ' ', findings: [] } })).rejects.toMatchObject({ status: 400 });
      await expect(add({ addition: { findings: ['semantic:package'] } })).rejects.toMatchObject({ status: 400 });
      await expect(add({ addition: { findings: ['coverage:capability:gone'] } })).rejects.toMatchObject({
        status: 409,
      });
      await expect(add({ addition: { findings: keys }, narrative: { tone: 'comedy' } })).rejects.toMatchObject({
        status: 400,
      });
      await add({ addition: { instruction: 'Trade in the world economy', findings: keys } });
      await expect(add({ addition: { findings: keys } })).rejects.toMatchObject({ status: 409 });
      const [queued] = (await readWorkflow(models, id)).generations;
      expect(queued).toMatchObject({ status: 'queued', operation: 'addition', newest: 2 });
      expect(queued.request.addition).toEqual({
        instruction: 'Trade in the world economy',
        findings: keys.map((key) => expect.objectContaining({ key, level: 'warning', gate: 'gameplay' })),
      });
      for (const key of Object.keys(SAGA_NARRATIVE_OPTIONS)) expect(queued.request).not.toHaveProperty(key);
      await drainGenerations({ models, holder: 'worker-1', assess });
      const [proposed] = (await readWorkflow(models, id)).generations;
      expect(proposed).toMatchObject({ status: 'proposed', operation: 'addition' });
      expect(proposed.steps.map(({ id: step }) => step)).toEqual(STUB_ADDITION_STEPS);
      const review = await proposalReview({ models, id, attempt: 1, options, check });
      expect(review.findings.resolved.map(({ key }) => key)).toEqual(expect.arrayContaining(keys));
      expect(review.conflicts).toEqual([]);
      expect((await readWorkflow(models, id)).validation.warnings.map(({ key }) => key)).toEqual(
        expect.arrayContaining(keys),
      );
      const source = (await readCandidate(models, id, 2)).package;
      const view = await acceptAndValidate({ models, id, attempt: 1, actor, options, check });
      expect(view.candidates.at(-1)).toMatchObject({ revision: 3, kind: 'generated', parent: 2 });
      expect(view.validation).toMatchObject({ revision: 3, readiness: expect.objectContaining({ ready: true }) });
      for (const key of keys) expect(view.validation.warnings.map(({ key: warning }) => warning)).not.toContain(key);
      expect(view.package.saga).toEqual(source.saga);
      expect(view.package.definitions).toEqual(expect.arrayContaining(source.definitions));
      expect(view.package.definitions.map(({ id: definition }) => definition)).toEqual(
        expect.arrayContaining([
          'action.added-market',
          'action.added-buyback',
          'action.added-burn',
          'quest.added-request',
        ]),
      );
    });

    it('keeps an addition a newer revision outdates from replacing it', async () => {
      const id = await openWithMap();
      await validate(id, 2);
      await startAddition({
        models,
        id,
        actor,
        body: { addition: { findings: ['coverage:capability:market'] } },
        options,
        check,
      });
      const { package: pkg } = await readCandidate(models, id, 2);
      await saveCandidate({
        models,
        id,
        body: { package: { ...pkg, saga: { ...pkg.saga, description: 'Edited meanwhile.' } }, parent: 2 },
        actor,
      });
      await drainGenerations({ models, holder: 'worker-1', assess });
      const view = await readWorkflow(models, id);
      expect(view.generations[0]).toMatchObject({
        status: 'failed',
        error: expect.objectContaining({ code: 'stale' }),
      });
      expect(view.latest.revision).toBe(3);
      expect(view.package.saga.description).toBe('Edited meanwhile.');
      await expect(acceptAndValidate({ models, id, attempt: 1, actor, options, check })).rejects.toMatchObject({
        status: 409,
      });
    });

    it('offers a repair for a warning that names a saga definition, and asks the LLM for its use', async () => {
      const id = await openWithMap([
        { id: 'resource.relic', name: 'Relic', description: 'An old relic.', role: 'Nothing uses it yet.' },
      ]);
      const view = await validate(id, 2);
      expect(view.validation).toMatchObject({ ok: true, repairs: 1 });
      expect(view.validation.warnings).toContainEqual(expect.objectContaining({ id: 'resource.relic' }));
      await startRepair({ models, id, actor, body: { repair: true }, options, check });
      const [generation] = (await readWorkflow(models, id)).generations;
      expect(generation).toMatchObject({ status: 'queued', operation: 'repair', newest: 2 });
      expect(generation.request.repair).toEqual([
        {
          target: 'resource.relic',
          problem: expect.stringContaining('Unused Saga item'),
          findingId: expect.stringMatching(/^[0-9a-f]{16}$/),
        },
      ]);
    });

    it('reads the foundation economy a world lacks with no LLM: an item only the foundation defines is no package defect', async () => {
      const id = await openWithMap();
      await model('CyberiaEconomy').deleteMany({});
      await model('CyberiaEconomicItemPolicy').deleteMany({});
      const foundationEconomy = (itemId) => ({
        foundation: { economies: [{ ...ECONOMY, items: [{ itemId, buyback: true, buybackPayout: 1 }] }] },
      });
      const drafted = async (itemId) => {
        root = writeSagaContent(writeProceduralArtifact({}, foundationEconomy(itemId)));
        process.env.CYBERIA_CONTENT_ROOT = root;
        refreshWorkspaceArtifact();
        const { report } = await candidateReport({ models, id, revision: 2, options, check });
        return report.rows.find(({ key }) => key === 'draft:economy:standard');
      };
      expect(await drafted(BASELINE_SKIN.itemId)).toMatchObject({
        level: 'pending',
        message: expect.stringContaining('The foundation defines economy standard, and the world lacks it'),
      });
      expect(await drafted('ghost-item')).toMatchObject({
        level: 'error',
        message: expect.stringContaining('no definition gives ghost-item'),
      });
    });

    it('binds the foundation items a revision needs and this host lacks, with no render and no LLM, then approves it; a second validation binds nothing', async () => {
      const scrap = { id: 'resource.scrap', itemId: 'scrap', payload: { data: definitionOf('scrap', 'resource') } };
      root = writeSagaContent(writeProceduralArtifact({}, { foundation: { objectLayers: [scrap] } }));
      process.env.CYBERIA_CONTENT_ROOT = root;
      refreshWorkspaceArtifact();
      await model('CyberiaItemCatalog').deleteOne({ itemId: 'scrap' });
      const id = await openWithMap();
      const { report } = await candidateReport({ models, id, revision: 2, options, check });
      expect(report.rows.find(({ key }) => key === 'item:scrap')).toMatchObject({
        gate: 'input',
        status: 'missing-binding',
        remedy: 'prepare',
        mandatory: true,
      });
      expect(await model('CyberiaItemCatalog').exists({ itemId: 'scrap' })).toBeNull();

      const view = await validate(id, 2);
      expect(view).toMatchObject({
        approved: true,
        validation: { ok: true, prepared: [{ itemId: 'scrap', source: 'foundation', cid: expect.any(String) }] },
        approval: { revision: 2, digest: expect.stringMatching(/^sha256:/) },
      });
      const [{ cid }] = view.validation.prepared;
      expect(view.validation.readiness).toMatchObject({ ready: true, counts: { invalid: 0 } });
      expect(view.validation.readiness.items.find(({ itemId }) => itemId === 'scrap')).toMatchObject({
        source: 'foundation',
        strategy: 'primitive-fallback',
      });
      expect(view.history.map(({ action }) => action)).toEqual(
        expect.arrayContaining(['candidate.prepared', 'candidate.validated', 'candidate.approved']),
      );
      expect((await model('CyberiaItemCatalog').findOne({ itemId: 'scrap' }).lean()).objectLayerCid).toBe(cid);
      expect((await model('ObjectLayer').findOne({ cid }).lean()).data.render?.cid).toBeFalsy();

      const definitions = await model('ObjectLayer').countDocuments({ 'data.item.id': 'scrap' });
      const again = await validate(id, 2);
      expect(again.validation).toMatchObject({ ok: true, prepared: [] });
      expect(await model('CyberiaItemCatalog').countDocuments({ itemId: 'scrap' })).toBe(1);
      expect(await model('ObjectLayer').countDocuments({ 'data.item.id': 'scrap' })).toBe(definitions);
      await expect(start(id, 'procedural', 2)).resolves.toMatchObject({ status: 'queued' });
    });

    it('blocks an item no source defines, prepares nothing beside another blocker, and the procedural run refuses the revision', async () => {
      await model('CyberiaItemCatalog').deleteOne({ itemId: 'merchant' });
      const id = await openWithMap();
      const refused = await validate(id, 2);
      expect(refused).toMatchObject({ approved: false, validation: { ok: false, prepared: [] } });
      expect(refused.validation.findings).toContainEqual(
        expect.objectContaining({
          id: 'merchant',
          message: expect.stringContaining('neither this host nor the content artifact holds it'),
        }),
      );
      expect(refused.validation.readiness).toMatchObject({ ready: false });
      expect(refused.validation.readiness.items.find(({ itemId }) => itemId === 'merchant')).toMatchObject({
        strategy: 'invalid',
        prepare: false,
      });
      await expect(start(id, 'procedural', 2)).rejects.toMatchObject({ status: 409 });
    });

    it('previews the definitions nothing uses with no LLM and changes nothing, then applies the cleanup as a validated revision', async () => {
      const id = await openWithMap();
      const { package: pkg } = await readCandidate(models, id, 2);
      const relic = { id: 'resource.relic', name: 'Relic', description: 'An old relic.', role: 'Nothing uses it.' };
      await saveCandidate({
        models,
        id,
        body: { package: { ...pkg, definitions: [...pkg.definitions, relic] }, parent: 2 },
        actor,
      });
      const preview = await cleanupPreview({ models, id, options, check });
      expect(preview).toMatchObject({
        revision: 3,
        complete: true,
        check: { ok: true },
        counts: { before: pkg.definitions.length + 1, after: pkg.definitions.length, unused: 1 },
        proposal: expect.stringMatching(/^sha256:/),
      });
      expect(preview.definitions.find(({ id: definition }) => definition === 'resource.relic')).toMatchObject({
        usage: 'unused',
      });
      expect(preview.definitions.find(({ id: definition }) => definition === 'map.outpost')).toMatchObject({
        usage: 'used',
      });
      expect((await readWorkflow(models, id)).latest.revision).toBe(3);

      await expect(
        applyCleanup({ models, id, actor, body: { revision: 3, proposal: 'sha256:other' }, options, check }),
      ).rejects.toMatchObject({ status: 409 });
      const view = await applyCleanup({
        models,
        id,
        actor,
        body: { revision: 3, proposal: preview.proposal },
        options,
        check,
      });
      expect(view.candidates.at(-1)).toMatchObject({ revision: 4, kind: 'cleaned', parent: 3 });
      expect(view.package.definitions.map(({ id: definition }) => definition)).toEqual(
        pkg.definitions.map(({ id: definition }) => definition),
      );
      expect(view.validation).toMatchObject({ revision: 4, ok: true });
      expect((await readCandidate(models, id, 3)).package.definitions).toContainEqual(relic);
      expect((await cleanupPreview({ models, id, options, check })).proposal).toBe('');
    });

    it('keeps a definition whose label runs outside the package, as a stored document or the catalog names it', async () => {
      const id = await openWithMap([
        { id: 'resource.relic', name: 'Relic', description: 'An old relic.', role: 'A relic.' },
      ]);
      await model('CyberiaEntityTypeDefault').create({
        entityType: 'resource',
        liveItemIds: ['ore'],
        deadItemIds: ['relic'],
        dropItemIds: [],
      });
      const preview = await cleanupPreview({ models, id, options, check });
      expect(preview.definitions.find(({ id: definition }) => definition === 'resource.relic')).toMatchObject({
        usage: 'externally-referenced',
        reason: 'The stored entity default resource of ore names it',
      });
      expect(preview).toMatchObject({ proposal: '', counts: { before: preview.counts.after } });
    });
  });

  describe('the metadata run', () => {
    it('makes the newest revision valid and complete, records each LLM call, ends ready, and starts nothing else', async () => {
      const id = await openWithMap();
      await expect(start(id, 'metadata', 2, { narrative: { tone: 'tragic' } })).rejects.toMatchObject({
        status: 400,
        message: expect.stringContaining('only an empty package takes narrative options'),
      });
      await expect(start(id, 'metadata', 2, { narrative: { model: 'x' } })).rejects.toMatchObject({ status: 400 });
      const started = await start(id, 'metadata', 2, { narrative: { tone: '' } });
      expect(started).toMatchObject({ status: 'queued', basis: { revision: 2 }, requested: '' });
      const saga = { code: 'frontier', name: 'Saga frontier', description: 'The frontier saga.' };
      expect(started.config).toEqual({ ...STUB_DEFAULTS, saga });
      expect(await start(id, 'metadata', 2)).toMatchObject({ id: started.id });

      const run = await drive(id);
      expect(run.status).toBe('ready_for_review');
      expect(run.steps.map(({ id: step }) => step)).toEqual(['audit', 'generate', 'check', 'validate']);
      expect(stepOf(run, 'audit').output).toMatchObject({
        revision: 3,
        findings: [],
        migration: null,
        contract: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      const requirements = {
        objectives: ['collect', 'kill'],
        capabilities: ['craft', 'storage', 'market', 'buyback', 'burn'],
        obtain: [],
      };
      expect(stepOf(run, 'generate')).toMatchObject({
        status: 'done',
        output: {
          generations: [{ attempt: 1, base: 2, requirements, repairs: [], outcome: 'candidate', candidate: 3 }],
          base: 3,
          remaining: null,
          repairs: [],
          stalled: false,
          waiting: null,
        },
      });
      expect(run.summary).toMatchObject({ outcome: 'ready', label: 'Ready for approval · revision 3', revision: 3 });
      expect(run.summary.pending).toBeGreaterThan(0);
      expect(run.summary.dimensions.map(({ id: gate, met }) => [gate, met])).toEqual([
        ['metadata', true],
        ['composition', true],
        ['narrative', true],
        ['gameplay', true],
        ['economy', true],
        ['input', true],
      ]);

      const workflow = await readWorkflow(models, id);
      expect(workflow.generations[0]).toMatchObject({ runId: run.id, baseRevision: 2, status: 'completed' });
      expect(workflow.generations[0].request).toEqual({ ...STUB_DEFAULTS, saga, coverage: requirements, repair: [] });
      expect(workflow).toMatchObject({ approval: null, approved: false, proceduralRun: null, publicationRun: null });
      expect(workflow.phases.map(({ id: phase, status }) => [phase, status])).toEqual([
        ['metadata', 'ready'],
        ['procedural', 'todo'],
        ['proceduralReview', 'todo'],
        ['topology', 'todo'],
        ['topologyReview', 'todo'],
        ['review', 'todo'],
        ['publication', 'todo'],
      ]);
      expect(workflow.next).toBe('Validate revision 3: a valid package continues to the Procedural Auto Run');

      const { events, last, sequence } = await sagaRunEvents(models, id, 'metadata');
      expect(last).toBe(sequence);
      expect(events.map(({ sequence: at }) => at)).toEqual(events.map((_, index) => index + 1));
      const llm = events.filter(({ action }) => action.startsWith('llm.'));
      expect(llm.map(({ action, subject }) => [action, subject])).toEqual([
        ['llm.sent', 'generation 1 · quests'],
        ['llm.answered', 'generation 1 · quests'],
        ['llm.sent', 'generation 1 · actions'],
        ['llm.answered', 'generation 1 · actions'],
      ]);
      expect(llm[0]).toMatchObject({
        actor: SAGA_RUN_ACTOR,
        reason: 'Stub quests: collect, kill · try 1',
        detail: {
          attempt: 1,
          stage: 'quests',
          try: 1,
          template: 'quests',
          purpose: 'Stub quests',
          targets: ['collect', 'kill'],
          promptDigest: '0123456789ab',
        },
      });
      expect(Object.keys(llm[0].detail)).not.toEqual(expect.arrayContaining(['model']));
      expect(llm[1].reason).toMatch(
        /^Answer in \d+ s · 0\.0045 USD estimated: added quest\.added-collect, quest\.added-kill$/,
      );
      expect(events.at(-1)).toMatchObject({ action: 'run.ended', detail: { outcome: 'ready' } });
      expect(await model('CyberiaQuest').countDocuments({})).toBe(0);
      expect(await model('CyberiaMap').countDocuments({})).toBe(0);
    });

    it('migrates a candidate to the current schema first, records the change set, and plans again from it', async () => {
      const id = await open();
      const edited = stubPackage('frontier', [
        { id: 'action.added-craft', name: 'Craft', legacy: 'old' },
        { id: 'action.added-burn', name: 'Burn' },
      ]);
      await saveCandidate({ models, id, body: { package: edited, parent: 1 }, actor });
      await start(id, 'metadata', 2);
      const run = await drive(id, 'metadata', (current) => stepOf(current, 'migrate')?.status === 'done');
      expect(stepOf(run, 'migrate')).toMatchObject({
        status: 'done',
        output: { from: 2, revision: 3, removed: 1 },
        findings: [expect.objectContaining({ level: 'warning', message: expect.stringContaining('legacy') })],
      });
      const workflow = await readWorkflow(models, id);
      expect(workflow.candidates.at(-1)).toMatchObject({ revision: 3, kind: 'migrated', parent: 2 });
      expect(workflow.package.definitions.some((definition) => 'legacy' in definition)).toBe(false);
      const settled = await drive(id);
      expect(stepOf(settled, 'migrate').status).toBe('done');
      expect(await actions(id, 'metadata')).not.toContain('run.replanned');
    });

    it('keeps an item no gameplay path uses as a warning: the AI run leaves it, and the validation approves the package', async () => {
      const id = await openWithMap([{ id: 'resource.relic', name: 'Relic' }]);
      const { report } = await candidateReport({ models, id, revision: 2, options, check });
      expect(report.rows.find(({ key }) => key === 'usage:relic')).toMatchObject({
        gate: 'gameplay',
        status: 'unused',
        level: 'warning',
        definition: 'resource.relic',
        message: 'Unused Saga item — no valid gameplay usage path',
      });
      await start(id, 'metadata', 2);
      const run = await drive(id);
      expect(run.steps.map(({ kind }) => kind)).not.toContain('prune');
      const view = await validate(id, run.basis.revision);
      expect(view.package.definitions.map(({ id: definition }) => definition)).toContain('resource.relic');
      expect(view.validation.warnings).toContainEqual(
        expect.objectContaining({
          id: 'resource.relic',
          message: 'Unused Saga item — no valid gameplay usage path',
        }),
      );
      expect(view).toMatchObject({ approved: true, validation: { ok: true } });
    });

    it('generates an empty saga in full with the narrative options of its start, then completes what its coverage lacks', async () => {
      const view = await openWorkflow({
        models,
        body: { sagaCode: 'relay-watch', context: { prompt: 'A relay keeper' } },
        actor,
      });
      const narrative = { spaceContext: 'hyperspace', tone: 'tragic', factionContext: 'nova-republic' };
      const started = await start(view._id, 'metadata', 1, { narrative: { ...narrative, culturalExposure: '' } });
      expect(started.config).toMatchObject({ ...STUB_DEFAULTS, prompt: 'A relay keeper', ...narrative });
      expect(started.config).not.toHaveProperty('culturalExposure');
      const run = await drive(view._id);
      expect(run.status).toBe('ready_for_review');
      expect(stepOf(run, 'generate').title).toBe('Generate the saga');
      expect(stepOf(run, 'generate').output.generations).toEqual([
        expect.objectContaining({ attempt: 1, base: 1, requirements: null, outcome: 'candidate', candidate: 2 }),
        expect.objectContaining({ attempt: 2, base: 2, outcome: 'candidate', candidate: 3 }),
        expect.objectContaining({
          attempt: 3,
          base: 3,
          requirements: { objectives: [], capabilities: [], obtain: ['resource.scrap'] },
          repairs: [
            {
              target: 'action.added-burn',
              problem:
                'scrap: The burn of added-burn takes scrap: Only an entity or a terminal no map places gives the target',
              findingId: expect.stringMatching(/^[0-9a-f]{16}$/),
            },
            {
              target: 'action.added-buyback',
              problem:
                'scrap: The buyback of added-buyback takes scrap: Only an entity or a terminal no map places gives the target',
              findingId: expect.stringMatching(/^[0-9a-f]{16}$/),
            },
            {
              target: 'action.added-craft',
              problem:
                'scrap: Recipe 1 of added-craft takes scrap: Only an entity or a terminal no map places gives the target',
              findingId: expect.stringMatching(/^[0-9a-f]{16}$/),
            },
            {
              target: 'quest.added-collect',
              problem: 'added-collect: collect scrap: Only an entity or a terminal no map places gives the target',
              findingId: expect.stringMatching(/^[0-9a-f]{16}$/),
            },
          ],
        }),
      ]);
      expect(run.summary).toMatchObject({
        outcome: 'no_progress',
        label:
          'No progress · the saga still needs a source for resource.scrap; repairs of action.added-burn, action.added-buyback, action.added-craft, quest.added-collect',
      });
      const workflow = await readWorkflow(models, view._id);
      expect(workflow.generations[0].request).toMatchObject(narrative);
      expect(workflow.context).not.toHaveProperty('tone');
      expect(workflow.generations[0].request.coverage).toBeUndefined();
      expect(workflow.generations[0].steps.filter(({ call }) => call).map(({ id: step }) => step)).toEqual(
        STUB_STEPS.filter((step) => !['theme', 'repair', 'package'].includes(step)),
      );
    });

    it('ends with no progress when a generation closes no gap, and refuses its approval', async () => {
      const id = await openWithMap();
      await steerPremise(models, id, 'stall');
      await start(id, 'metadata', 2);
      const run = await drive(id);
      expect(run.status).toBe('ready_for_review');
      expect(stepOf(run, 'generate').output).toMatchObject({
        generations: [expect.objectContaining({ attempt: 1, base: 2, outcome: 'candidate', candidate: 2 })],
        stalled: true,
      });
      expect(run.summary).toMatchObject({ outcome: 'no_progress' });
      expect(run.summary.label).toMatch(/^No progress · the saga still needs quests with collect, kill objectives/);
      expect(run.summary.decisions.map(({ message }) => message)).toEqual([
        expect.stringMatching(/^Generation 1 changed nothing/),
      ]);
      const events = (await sagaRunEvents(models, id, 'metadata')).events;
      expect(events.find(({ action }) => action === 'generation.completed').reason).toBe(
        'No change: the package equals revision 2',
      );
      expect((await readWorkflow(models, id)).phases[0]).toMatchObject({ id: 'metadata', status: 'ready' });
      await start(id, 'metadata', 2);
      expect((await drive(id)).summary.decisions.map(({ message }) => message)).toEqual([
        expect.stringMatching(/^Generation 1 already asked the same of revision 2 in the same world/),
      ]);
      expect((await readWorkflow(models, id)).generations).toHaveLength(1);
    });

    it('sends a request again while its packages fail the content rules, and a retry generates the empty saga', async () => {
      const view = await openWorkflow({
        models,
        body: { sagaCode: 'relay-watch', context: { prompt: 'invalid' } },
        actor,
      });
      await start(view._id, 'metadata', 1);
      const run = await drive(view._id);
      expect(stepOf(run, 'generate').output.generations.map(({ outcome }) => outcome)).toEqual([
        'invalid',
        'invalid',
        'invalid',
      ]);
      expect(run.summary).toMatchObject({ outcome: 'blocked' });
      expect(run.summary.decisions.map(({ message }) => message)).toEqual([
        expect.stringMatching(
          /^Generation 3 made a package that fails the content rules, and the run spent its 3 generations/,
        ),
      ]);
      expect(run.summary.usage.unproductiveUsd).toBe(run.summary.usage.costUsd);
      expect((await readWorkflow(models, view._id)).candidates).toHaveLength(1);
      await steerPremise(models, view._id, 'A relay keeper');
      await start(view._id, 'metadata', 1);
      const retried = await drive(view._id);
      expect(stepOf(retried, 'generate').output.generations[0]).toMatchObject({
        attempt: 4,
        base: 1,
        requirements: null,
        outcome: 'candidate',
        candidate: 2,
      });
    });

    it('repairs the definition a content rule names, records the change, then completes and ends ready', async () => {
      const id = await openWithMap([{ id: 'quest.broken', name: 'Broken' }]);
      await start(id, 'metadata', 2);
      const run = await drive(id);
      expect(stepOf(run, 'generate').title).toBe('Complete and repair the saga');
      expect(stepOf(run, 'generate').output.generations[0]).toMatchObject({
        base: 2,
        repairs: [
          { target: 'quest.broken', problem: 'quest.broken: provider names unknown definition character.nobody' },
        ],
        outcome: 'candidate',
        candidate: 3,
      });
      const { generations, package: pkg } = await readWorkflow(models, id);
      expect(generations[0].request.repair).toEqual([expect.objectContaining({ target: 'quest.broken' })]);
      expect(generations[0].steps.find(({ id: step }) => step === 'repair').call).toMatchObject({
        targets: ['quest.broken'],
        changed: ['quest.broken'],
      });
      expect(stepOf(run, 'generate').output.generations[1]).toMatchObject({ base: 3, repairs: [], candidate: 4 });
      expect(pkg.definitions.find(({ id: definition }) => definition === 'quest.broken').repaired).toBe(true);
      expect((await sagaRunEvents(models, id, 'metadata')).events.map(({ reason }) => reason)).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^Answer in \d+ s · 0\.0045 USD estimated: changed quest\.broken$/),
        ]),
      );
      expect(run.summary).toMatchObject({ outcome: 'ready', revision: 4 });
    });

    it('holds on a content rule a repair cannot close, and resumes once a moderator fixes it', async () => {
      const id = await open();
      await steerPremise(models, id, 'stall');
      await saveCandidate({
        models,
        id,
        body: { package: stubPackage('frontier', [{ id: 'quest.broken', name: 'Broken' }]), parent: 1 },
        actor,
      });
      await start(id, 'metadata', 2);
      const held = await drive(id);
      expect(held).toMatchObject({ status: 'waiting_for_human', waiting: { stepId: 'check' } });
      expect(held.waiting.reason).toBe('Revision 2 fails 1 content rule: fix them in the package editor, then resume');
      expect((await readWorkflow(models, id)).phases[0]).toMatchObject({ id: 'metadata', status: 'waiting' });
      await saveCandidate({ models, id, body: { package: stubPackage('frontier'), parent: 2 }, actor });
      await resumeSagaRun({ models, id, kind: 'metadata', actor });
      const run = await drive(id);
      expect(run.status).toBe('ready_for_review');
      expect(run.basis.revision).toBeGreaterThanOrEqual(3);
    });

    it('shows an LLM call in flight with its stage, purpose and heartbeat, then its answer', async () => {
      const id = await openWithMap();
      await start(id, 'metadata', 2);
      const tick = (now) => drainSagaRuns({ models, options, holder: 'worker-1', deps: { check }, now });
      await tick(new Date());
      await tick(new Date());
      const claimed = await claimGeneration({ models, holder: 'worker-g' });
      let answer;
      const answered = new Promise((resolve) => (answer = resolve));
      const running = runGeneration({
        models,
        ...claimed,
        holder: 'worker-g',
        heartbeatMs: 60000,
        runStep: async (state, { onCall }) => {
          const next = STUB_STEPS.find((step) => !state.done.includes(step));
          const done = { ...state, steps: STUB_STEPS, done: [...state.done, next], call: null };
          if (next === 'package') return { ...done, package: state.base, findings: [] };
          if (next !== 'quests') return done;
          const call = {
            template: 'quests',
            purpose: 'Add quests with the objective types the saga lacks',
            targets: ['collect', 'kill'],
            promptDigest: 'abcdefabcdef',
            sentAt: new Date().toISOString(),
          };
          onCall(call);
          await answered;
          return { ...done, call: { ...call, respondedAt: new Date().toISOString(), added: [] } };
        },
      });
      let run;
      for (let attempt = 0; attempt < 50 && !stepOf(run ?? { steps: [] }, 'generate')?.output?.waiting; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        await tick(new Date(Date.now() + 10000 * (attempt + 1)));
        run = await getSagaRun(models, id, 'metadata');
      }
      expect(stepOf(run, 'generate').output.waiting).toMatchObject({
        stage: 'quests',
        purpose: 'Add quests with the objective types the saga lacks',
        targets: ['collect', 'kill'],
        try: 1,
        sentAt: expect.anything(),
        heartbeatAt: expect.anything(),
      });
      expect(await actions(id, 'metadata')).toContain('llm.sent');
      expect(await actions(id, 'metadata')).not.toContain('llm.answered');
      answer();
      await running;
      const settled = await drive(id);
      expect(stepOf(settled, 'generate').output.waiting).toBe(null);
      expect(await actions(id, 'metadata')).toContain('llm.answered');
    });

    it('refuses a run on a revision older than the newest candidate', async () => {
      const id = await open();
      await saveCandidate({
        models,
        id,
        body: { package: stubPackage('frontier', [{ id: 'quest.more' }]), parent: 1 },
        actor,
      });
      await expect(start(id, 'metadata', 1)).rejects.toMatchObject({ status: 409 });
      await expect(startSagaRun({ models, id, kind: 'metadata', actor, body: {} })).rejects.toMatchObject({
        status: 400,
      });
      await expect(start(id, 'other', 2)).rejects.toMatchObject({ status: 404 });
    });

    it('plans again on a candidate a moderator saves while it runs, and never on its own', async () => {
      const id = await open();
      await start(id, 'metadata', 1);
      await drainSagaRuns({ models, options, holder: 'worker-1', deps: { check } });
      await saveCandidate({
        models,
        id,
        body: { package: stubPackage('frontier', [{ id: 'quest.added-kill' }]), parent: 1 },
        actor,
      });
      await drainSagaRuns({ models, options, holder: 'worker-1', deps: { check } });
      const run = await getSagaRun(models, id, 'metadata');
      expect(run.basis).toMatchObject({ revision: 2, newest: 2 });
      expect(stepOf(run, 'audit').output.coverage.requirements.objectives).toEqual(['collect']);
      expect((await actions(id, 'metadata')).filter((action) => action === 'run.replanned')).toHaveLength(1);
    });

    it('pauses after the operation that runs, resumes, stops with the generation it started, and resets', async () => {
      const id = await open();
      await start(id, 'metadata', 1);
      await drainSagaRuns({ models, options, holder: 'worker-1', deps: { check } });
      expect(await pauseSagaRun({ models, id, kind: 'metadata', actor })).toMatchObject({
        status: 'running',
        requested: 'pause',
      });
      await expect(resetSagaRun({ models, id, kind: 'metadata', actor, options })).rejects.toMatchObject({
        status: 409,
      });
      expect(await drive(id)).toMatchObject({ status: 'paused', requested: '' });
      expect(await resumeSagaRun({ models, id, kind: 'metadata', actor })).toMatchObject({ status: 'running' });
      await drainSagaRuns({ models, options, holder: 'worker-1', deps: { check } });
      expect((await readWorkflow(models, id)).generations.at(-1)).toMatchObject({ status: 'queued' });
      await pauseSagaRun({ models, id, kind: 'metadata', actor });
      await drainSagaRuns({ models, options, holder: 'worker-1', deps: { check } });
      expect(await resetSagaRun({ models, id, kind: 'metadata', actor, options })).toBe(null);
      const workflow = await readWorkflow(models, id);
      expect(workflow.metadataRun).toBe(null);
      expect(workflow.generations.at(-1).status).toBe('cancelled');
      expect(workflow.history.slice(0, 2).map(({ action }) => action)).toEqual(['generation.cancelled', 'run.reset']);
      expect(workflow.history[1].detail).toMatch(/^metadata run [0-9a-f-]+: paused$/);
      expect(await start(id, 'metadata', 1)).toMatchObject({ status: 'queued' });
      expect(await stopSagaRun({ models, id, kind: 'metadata', actor })).toMatchObject({ requested: 'stop' });
      expect(await drive(id)).toMatchObject({ status: 'cancelled' });
      await expect(resumeSagaRun({ models, id, kind: 'metadata', actor })).rejects.toMatchObject({ status: 409 });
    });

    it('takes the foundation exchange of amethyst-strata-expansion with no LLM, keeps each economy refusal with its owner, and lets Repair with AI draft it: nothing writes a world document', async () => {
      const id = await openAmethyst();
      const { report } = await candidateReport({ models, id, revision: 2, options, check });
      expect(economyErrors(report)).toEqual(
        expect.arrayContaining(
          AMETHYST_ITEMS.map((itemId) => [
            `interact-knot-node-terminal: World ${AMETHYST} (economy standard), market of ${itemId}: the economy refuses market listing of this item`,
            'economy:standard',
          ]),
        ),
      );
      for (const row of report.rows.filter(
        ({ gate, level, draft }) => gate === 'economy' && level === 'error' && draft,
      ))
        expect(row).toMatchObject({
          ownerDomain: expect.stringMatching(/^(economy|market)$/),
          repairScope: 'world-draft',
          requiredContext: [{ name: 'world', available: true }],
          repairableByMetadata: true,
          link: { view: expect.stringMatching(/^(economy|market)-engine$/) },
        });
      expect(repairsOf(report).map(({ document }) => document)).toContain('economy:standard');
      // A world in no universe joins one at World Topology: its universe market waits for it.
      expect(report.rows.filter(({ message }) => message.includes('belongs to no universe'))).toEqual([]);
      const { validation } = await validate(id, 2);
      expect(validation.findings).toContainEqual(
        expect.objectContaining({ ownerDomain: 'economy', repairableByMetadata: true, link: expect.any(Object) }),
      );
      expect(validation.repairs).toBeGreaterThan(0);
      const { drafts } = await readWorkflow(models, id);
      expect(drafts).toEqual([]);
      expect(await model('CyberiaMarket').exists({ code: 'frontier-exchange' })).toBe(null);
      expect(await model('CyberiaEconomy').exists({ code: AMETHYST })).toBe(null);
      expect((await model('CyberiaInstanceConf').findOne({ instanceCode: AMETHYST }).lean()).economyCode).toBe(
        'standard',
      );
      // The foundation exchange is no workflow draft: the report reads it from the foundation baseline.
      expect(report.rows.find(({ key }) => key === 'draft:market:frontier-exchange')).toMatchObject({
        level: 'pending',
      });
    });

    describe('a finding that names a market only the foundation defines, as revision 7 of amethyst-strata-expansion held it', () => {
      const market = (id, extra = {}) => ({
        id,
        name: 'Border-Watch Workshop',
        description: 'A workshop that trades node cores.',
        role: 'Trades.',
        provider: 'character.drift-merchant',
        ...extra,
      });
      /** A workflow whose revision 2 holds `definitions`, over an artifact whose foundation holds `markets`. */
      const openMarket = async (definitions, markets = ['market.frontier-exchange']) => {
        root = writeSagaContent(
          writeProceduralArtifact(
            {},
            { definitions: markets.map((id) => ({ id, name: 'Frontier Exchange', description: '', role: '' })) },
          ),
        );
        process.env.CYBERIA_CONTENT_ROOT = root;
        refreshWorkspaceArtifact();
        const id = await open();
        const pkg = stubPackage('frontier', definitions);
        pkg.definitions.sort((a, b) => a.id.localeCompare(b.id));
        await saveCandidate({ models, id, body: { package: pkg, parent: 1 }, actor });
        return id;
      };
      const rowOf = async (id, definition) =>
        (await candidateReport({ models, id, revision: 2, options, check })).report.rows.find(
          ({ key }) => key === `semantic:${definition}`,
        );

      it('belongs to the saga package: Repair with AI names a foundation market and writes no world document', async () => {
        const id = await openMarket([market('action.workshop-broken-market')]);
        const markets = await model('CyberiaMarket').countDocuments({});
        const row = await rowOf(id, 'action.workshop-broken-market');
        expect(row).toMatchObject({
          ownerDomain: 'saga-package',
          repairScope: 'definition',
          requiredContext: [{ name: 'foundation', available: true }],
          repairableByMetadata: true,
          reference: { id: 'market.nowhere-exchange', kind: 'market', foundationOnly: true },
        });
        await startRepair({ models, id, actor, body: { repair: true }, options, check });
        const [queued] = (await readWorkflow(models, id)).generations;
        expect(queued.request.repair).toEqual([
          {
            target: 'action.workshop-broken-market',
            problem: expect.stringContaining('market.nowhere-exchange'),
            findingId: row.findingId,
          },
        ]);
        await drainGenerations({ models, holder: 'worker-1', assess });
        const view = await readWorkflow(models, id);
        expect(view.generations[0]).toMatchObject({
          status: 'proposed',
          outcome: { status: 'repaired', asked: 1, resolved: [row.findingId], remaining: [] },
        });
        expect(view.drafts).toEqual([]);
        expect(await model('CyberiaMarket').countDocuments({})).toBe(markets);
        expect(await model('CyberiaMarket').exists({ code: 'nowhere-exchange' })).toBe(null);
      });

      it('reports a partial repair by finding: the one it resolves, and the one that keeps its identity', async () => {
        const id = await openMarket([
          market('action.workshop-broken-market'),
          market('action.stall-broken-market', { unrepairable: true }),
        ]);
        const kept = await rowOf(id, 'action.stall-broken-market');
        const cleared = await rowOf(id, 'action.workshop-broken-market');
        await startRepair({ models, id, actor, body: { repair: true }, options, check });
        await drainGenerations({ models, holder: 'worker-1', assess });
        const [generation] = (await readWorkflow(models, id)).generations;
        expect(generation).toMatchObject({
          status: 'proposed',
          outcome: {
            status: 'partially-repaired',
            asked: 2,
            resolved: [cleared.findingId],
            remaining: [kept.findingId],
          },
        });
        const review = await proposalReview({ models, id, attempt: 1, options, check });
        expect(review.findings.remaining).toContainEqual(
          expect.objectContaining({ findingId: kept.findingId, ownerDomain: 'saga-package' }),
        );
        expect(review.unresolved).toEqual([
          { definition: 'action.stall-broken-market', reason: 'no market of the foundation fits it' },
        ]);
      });

      it('ends a repair that changed nothing as no-op, keeps the finding, and runs the same repair no second time', async () => {
        const id = await openMarket([market('action.stall-broken-market', { unrepairable: true })]);
        const row = await rowOf(id, 'action.stall-broken-market');
        await startRepair({ models, id, actor, body: { repair: true }, options, check });
        await drainGenerations({ models, holder: 'worker-1', assess });
        let view = await readWorkflow(models, id);
        expect(view.generations[0]).toMatchObject({
          status: 'failed',
          candidate: null,
          error: { code: 'unchanged' },
          outcome: { status: 'no-op', asked: 1, resolved: [], remaining: [row.findingId], changed: 0 },
        });
        expect(view.candidates).toHaveLength(2);
        view = await validate(id, 2);
        expect(view.validation.findings).toContainEqual(
          expect.objectContaining({ findingId: row.findingId, ownerDomain: 'saga-package' }),
        );
        await expect(startRepair({ models, id, actor, body: { repair: true }, options, check })).rejects.toMatchObject({
          status: 409,
          message: expect.stringContaining('resolved none of them'),
        });
        const { package: pkg } = await readCandidate(models, id, 2);
        const edited = { ...pkg, saga: { ...pkg.saga, description: 'Edited by the moderator.' } };
        await saveCandidate({ models, id, body: { package: edited, parent: 2 }, actor });
        expect(
          (await startRepair({ models, id, actor, body: { repair: true }, options, check })).generations,
        ).toHaveLength(2);
      });

      it('belongs to the foundation when it defines no market, and needs the foundation where this host holds none', async () => {
        const id = await openMarket([market('action.workshop-broken-market')], []);
        expect(await rowOf(id, 'action.workshop-broken-market')).toMatchObject({
          ownerDomain: 'foundation',
          repairableByMetadata: false,
        });
        await expect(startRepair({ models, id, actor, body: { repair: true }, options, check })).rejects.toMatchObject({
          status: 409,
          message: expect.stringContaining('action.workshop-broken-market is for Foundation'),
        });
        // A host whose artifact does not load holds no foundation.
        root = writeSagaContent(fs.mkdtempSync(path.join(os.tmpdir(), 'cyberia-saga-content-')));
        fs.mkdirSync(path.join(root, 'dist'));
        fs.writeFileSync(path.join(root, 'dist', 'manifest.json'), '{}');
        process.env.CYBERIA_CONTENT_ROOT = root;
        refreshWorkspaceArtifact();
        expect(await rowOf(id, 'action.workshop-broken-market')).toMatchObject({
          ownerDomain: 'foundation',
          requiredContext: [{ name: 'foundation', available: false }],
          repairableByMetadata: false,
        });
        await expect(startRepair({ models, id, actor, body: { repair: true }, options, check })).rejects.toMatchObject({
          status: 409,
          message: expect.stringContaining('needs-domain-context'),
        });
        expect((await readWorkflow(models, id)).generations).toEqual([]);
      });
    });

    it('keeps the drafts of a revision a moderator saves, edits or rejects each one, and refuses a malformed one', async () => {
      const id = await openWithMap();
      const { package: pkg } = await readWorkflow(models, id);
      const market = {
        domain: 'market',
        code: 'bazaar',
        data: { ...MARKET, fees: { listing: 1, sale: 1 } },
        reason: 'Fees',
      };
      let view = await saveCandidate({ models, id, body: { package: pkg, drafts: [market], parent: 2 }, actor });
      expect(view.drafts).toEqual([{ ...market, base: null }]);
      view = await saveCandidate({
        models,
        id,
        body: { package: { ...pkg, saga: { ...pkg.saga, name: 'Renamed' } }, parent: 3 },
        actor,
      });
      expect(view.latest.revision).toBe(4);
      expect(view.drafts).toEqual([{ ...market, base: null }]);
      view = await saveCandidate({ models, id, body: { package: view.package, drafts: [], parent: 4 }, actor });
      expect(view.drafts).toEqual([]);
      for (const drafts of [
        [{ domain: 'shop', code: 'x', data: {} }],
        [{ domain: 'market', code: 'bazaar', data: { ...MARKET, code: 'other' } }],
        [{ domain: 'conf', code: 'frontier', data: { economyCode: 'x', revision: 3 } }],
        [market, market],
      ])
        await expect(
          saveCandidate({ models, id, body: { package: pkg, drafts, parent: 5 }, actor }),
        ).rejects.toMatchObject({ status: 400 });
      const { report } = await candidateReport({ models, id, revision: 3, options, check });
      expect(report.rows.find(({ key }) => key === 'draft:market:bazaar')).toMatchObject({
        level: 'error',
        message: expect.stringMatching(
          /^it changed after this draft was made: the draft starts from no stored document, the store holds revision 1\. Repair the candidate/,
        ),
      });
    });

    it('shows the impact of a draft on an economy another world runs', async () => {
      await model('CyberiaInstanceConf').collection.insertOne({ instanceCode: 'elsewhere', economyCode: 'standard' });
      const id = await openWithMap();
      const { package: pkg } = await readWorkflow(models, id);
      const economy = {
        domain: 'economy',
        code: 'standard',
        data: { ...ECONOMY, items: [...ECONOMY.items, { itemId: 'merchant', market: true }] },
        reason: 'List the merchant',
        base: 1,
      };
      await saveCandidate({ models, id, body: { package: pkg, drafts: [economy], parent: 2 }, actor });
      const { report } = await candidateReport({ models, id, revision: 3, options, check });
      expect(report.rows.filter(({ key }) => key.startsWith('draft:economy:standard'))).toEqual([
        expect.objectContaining({
          level: 'warning',
          message: 'It also runs world elsewhere: the publication changes them too',
        }),
        expect.objectContaining({ level: 'pending', message: 'The publication updates it. List the merchant' }),
      ]);
    });

    it('fails the run when the LLM keeps failing, and a failed request makes no revision', async () => {
      const id = await openWithMap();
      await steerPremise(models, id, 'fail:quests');
      await start(id, 'metadata', 2);
      const run = await drive(id);
      expect(run).toMatchObject({
        status: 'failed',
        error: {
          message: expect.stringMatching(
            /^Complete and repair the saga: Generation 1 ended failed 3 times: quests: The LLM answered 503/,
          ),
        },
      });
      expect(stepOf(run, 'generate').status).toBe('failed');
      expect(run.steps.some(({ status }) => status === 'running')).toBe(false);
      expect((await readWorkflow(models, id)).candidates).toHaveLength(2);
      expect(await actions(id, 'metadata')).toEqual(expect.arrayContaining(['llm.retry', 'llm.failed', 'run.failed']));
    });

    it('stops at once: the LLM request ends, its late answer is discarded, and no step shows running', async () => {
      const id = await openWithMap();
      await start(id, 'metadata', 2);
      const tick = (now) => drainSagaRuns({ models, options, holder: 'worker-1', deps: { check }, now });
      await tick(new Date());
      await tick(new Date());
      const claimed = await claimGeneration({ models, holder: 'worker-g' });
      let answer;
      const answered = new Promise((resolve) => (answer = resolve));
      let aborted = false;
      const running = runGeneration({
        models,
        ...claimed,
        holder: 'worker-g',
        heartbeatMs: 20,
        runStep: async (state, { onCall, signal }) => {
          const next = STUB_STEPS.find((step) => !state.done.includes(step));
          const done = { ...state, steps: STUB_STEPS, done: [...state.done, next], call: null };
          if (next !== 'quests') return done;
          signal.addEventListener('abort', () => (aborted = true));
          const call = {
            template: 'quests',
            purpose: 'Quests',
            targets: [],
            promptDigest: 'abcdefabcdef',
            sentAt: new Date(),
          };
          onCall(call);
          await answered;
          return { ...done, raw: { late: true }, call: { ...call, respondedAt: new Date(), added: ['quest.late'] } };
        },
      });
      for (let attempt = 0; attempt < 50; attempt++) {
        const [generation] = (await readWorkflow(models, id)).generations;
        if (generation.steps.some(({ call }) => call)) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(await stopSagaRun({ models, id, kind: 'metadata', actor })).toMatchObject({ requested: 'stop' });
      expect((await readWorkflow(models, id)).generations[0].cancelRequestedAt).not.toBe(null);
      for (let attempt = 0; attempt < 50 && !aborted; attempt++)
        await new Promise((resolve) => setTimeout(resolve, 20));
      expect(aborted).toBe(true);
      answer();
      expect(await running).toBe('cancelled');
      const [generation] = (await readWorkflow(models, id)).generations;
      expect(generation.status).toBe('cancelled');
      expect((await readWorkflow(models, id)).candidates).toHaveLength(2);
      const stopped = await drive(id);
      expect(stopped.status).toBe('cancelled');
      expect(stopped.steps.some(({ status }) => status === 'running')).toBe(false);
      const generated = await model('CyberiaSagaWorkflow').findById(id, { 'generations.state': 1 }).lean();
      expect(generated.generations[0].state.raw?.late).toBeUndefined();
    });

    it('pauses at a safe boundary: the running request ends, the generation holds, and no revision is made', async () => {
      const id = await openWithMap();
      await start(id, 'metadata', 2);
      const tick = (now) => drainSagaRuns({ models, options, holder: 'worker-1', deps: { check }, now });
      await tick(new Date());
      await tick(new Date());
      const claimed = await claimGeneration({ models, holder: 'worker-g' });
      let answer;
      const answered = new Promise((resolve) => (answer = resolve));
      const running = runGeneration({
        models,
        ...claimed,
        holder: 'worker-g',
        heartbeatMs: 20,
        runStep: async (state, { onCall }) => {
          const next = STUB_STEPS.find((step) => !state.done.includes(step));
          const done = { ...state, steps: STUB_STEPS, done: [...state.done, next], call: null };
          if (next === 'package') return { ...done, package: state.base, findings: [] };
          if (next !== 'quests') return done;
          const call = {
            template: 'quests',
            purpose: 'Quests',
            targets: [],
            promptDigest: 'abcdefabcdef',
            sentAt: new Date(),
          };
          onCall(call);
          await answered;
          return { ...done, call: { ...call, respondedAt: new Date(), added: [] } };
        },
      });
      for (let attempt = 0; attempt < 50; attempt++) {
        const [generation] = (await readWorkflow(models, id)).generations;
        if (generation.steps.some(({ call }) => call)) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await pauseSagaRun({ models, id, kind: 'metadata', actor });
      await tick(new Date(Date.now() + 10000));
      expect(await getSagaRun(models, id, 'metadata')).toMatchObject({ status: 'running', requested: 'pause' });
      expect((await readWorkflow(models, id)).generations[0]).toMatchObject({ status: 'running' });
      answer();
      expect(await running).toBe('paused');
      const [generation] = (await readWorkflow(models, id)).generations;
      expect(generation).toMatchObject({ status: 'paused' });
      expect(generation.steps.find(({ id: step }) => step === 'quests').status).toBe('done');
      await tick(new Date(Date.now() + 20000));
      const paused = await getSagaRun(models, id, 'metadata');
      expect(paused).toMatchObject({ status: 'paused', requested: '' });
      expect(paused.steps.some(({ status }) => status === 'running')).toBe(false);
      await drainGenerations({ models, holder: 'worker-1', assess });
      expect((await readWorkflow(models, id)).generations[0].status).toBe('paused');
      expect((await readWorkflow(models, id)).candidates).toHaveLength(2);
      await resumeSagaRun({ models, id, kind: 'metadata', actor });
      expect((await readWorkflow(models, id)).generations[0].status).toBe('queued');
      expect(await drive(id)).toMatchObject({ status: 'ready_for_review', summary: { outcome: 'ready' } });
    });

    it('fails a run that cannot plan three times in a row, and keeps the workflow as it is', async () => {
      const id = await open();
      await start(id, 'metadata', 1);
      const broken = async () => {
        throw new Error('The saga check exited with 1');
      };
      for (let tick = 0; tick < 3; tick++)
        await drainSagaRuns({ models, options, holder: 'worker-1', deps: { check: broken } });
      const run = await getSagaRun(models, id, 'metadata');
      expect(run).toMatchObject({ status: 'failed', failures: 3, error: { message: 'The saga check exited with 1' } });
      expect((await readWorkflow(models, id)).phases[0]).toMatchObject({ id: 'metadata', status: 'attention' });
    });
  });

  describe('the map compositions before the approval', () => {
    /** A workflow whose map outpost has a biome and a composition with no floor, at revision 2. */
    const openWithoutFloor = async (biome) => {
      const id = await open();
      const pkg = stubPackage('frontier', [
        {
          id: 'map.outpost',
          name: 'Outpost',
          biome,
          composition: [
            { entity: 'portal.outpost-gate', count: 1 },
            { entity: 'character.merchant', count: 1 },
            { entity: 'character.raider', count: 2 },
          ],
        },
      ]);
      pkg.definitions.sort((a, b) => a.id.localeCompare(b.id));
      await saveCandidate({ models, id, body: { package: pkg, parent: 1 }, actor });
      return id;
    };
    const metadataOn = async (id) => {
      await start(id, 'metadata', (await readWorkflow(models, id)).latest.revision);
      return await drive(id);
    };
    const FLOOR_KEY = 'composition:outpost:role:floor';

    it('adds the one floor of the biome as a new revision, checks it in full and ends ready for approval', async () => {
      const id = await openWithoutFloor('biome.outpost-sands');
      const run = await metadataOn(id);
      expect(stepOf(run, 'compose').output).toMatchObject({
        from: 2,
        revision: 3,
        repaired: [{ mapCode: 'outpost', role: 'floor', entity: 'floor.outpost-sand' }],
      });
      expect(run.summary).toMatchObject({
        outcome: 'ready',
        label: `Ready for approval · revision ${run.basis.revision}`,
      });
      expect(run.summary.compositions).toEqual([
        expect.objectContaining({
          mapCode: 'outpost',
          status: 'passes',
          problems: [],
          repaired: [{ mapCode: 'outpost', role: 'floor', entity: 'floor.outpost-sand' }],
        }),
      ]);
      const workflow = await readWorkflow(models, id);
      expect(workflow.candidates.find(({ revision }) => revision === 3)).toMatchObject({ kind: 'composed' });
      expect(await actions(id, 'metadata')).toContain('composition.repaired');
      expect(await validate(id, run.basis.revision)).toMatchObject({ approved: true });
    });

    it('holds a map whose biome has several floors for a choice, and refuses its approval', async () => {
      const id = await openWithoutFloor('biome.relay-marsh');
      const run = await metadataOn(id);
      expect(run.summary.outcome).not.toBe('ready');
      expect(run.summary.compositions).toEqual([
        expect.objectContaining({
          mapCode: 'outpost',
          status: 'blocked',
          problems: [
            expect.objectContaining({
              rule: 'role',
              role: 'floor',
              candidates: ['floor.marsh-reed', 'floor.marsh-silt'],
              message:
                'The composition names no valid floor entity: the Map Fill has no floor to cover the grid with. Biome Relay Marsh has 2 floor definitions, floor.marsh-reed, floor.marsh-silt: the repair or a moderator chooses one',
            }),
          ],
        }),
      ]);
      expect(run.summary.blockers.map(({ message }) => message)).toContainEqual(
        expect.stringMatching(/^outpost: The composition names no valid floor entity/),
      );
      const { latest } = await readWorkflow(models, id);
      const refused = await validate(id, latest.revision);
      expect(refused).toMatchObject({ approved: false, approval: null, validation: { ok: false } });
      expect(refused.validation.findings).toContainEqual(
        expect.objectContaining({
          id: 'map.outpost',
          message: expect.stringMatching(/^The composition names no valid floor entity/),
        }),
      );
      await setExclusion({ models, id, body: { key: FLOOR_KEY, reason: 'Not now' }, actor });
      const { report } = await candidateReport({ models, id, revision: latest.revision, options, check });
      expect(report.rows.find(({ key }) => key === FLOOR_KEY)).toMatchObject({ level: 'error', mandatory: true });
      expect(report.gates.find(({ id: gate }) => gate === 'composition')).toMatchObject({ status: 'blocked' });
    });

    it('never starts a procedural run from an approval its map compositions no longer meet', async () => {
      const id = await openWithoutFloor('biome.relay-marsh');
      const { candidates } = await model('CyberiaSagaWorkflow').findById(id, { candidates: 1 }).lean();
      const { revision, digest } = candidates.at(-1);
      await model('CyberiaSagaWorkflow').collection.updateOne(
        { _id: id },
        { $set: { approval: { revision, digest, by: actor, at: new Date() } } },
      );
      await expect(start(id, 'procedural', revision)).rejects.toMatchObject({
        status: 409,
        message: expect.stringMatching(
          new RegExp(
            `^Revision ${revision} does not pass its validation: map.outpost: The composition names no valid floor entity.*Fix it in the metadata review, then validate it again$`,
          ),
        ),
      });
      expect((await readWorkflow(models, id)).proceduralRun).toBeNull();
    });

    it('reads a candidate and checks its compositions without writing any map, population, quest or binding', async () => {
      const id = await openWithoutFloor('biome.relay-marsh');
      const stores = ['CyberiaMap', 'CyberiaProceduralPopulation', 'CyberiaQuest', 'CyberiaItemCatalog', 'ObjectLayer'];
      const counts = async () => Promise.all(stores.map((name) => model(name).countDocuments({})));
      const before = await counts();
      const { report } = await candidateReport({ models, id, revision: 2, options, check });
      expect(report.compositions.map(({ mapCode, status }) => [mapCode, status])).toEqual([['outpost', 'blocked']]);
      expect(await counts()).toEqual(before);
    });
  });

  describe('the approval and the procedural run', () => {
    it('approves only the newest revision a validation finds valid, a new revision outdates the approval, and the procedural run locks it with its baseline', async () => {
      const id = await openWithMap();
      await expect(validate(id, 1)).rejects.toMatchObject({
        status: 409,
        message: 'The newest candidate is revision 2, not 1: read it again',
      });
      const view = await approved(id);
      expect(view.approval).toMatchObject({ revision: 3, digest: view.latest.digest, by: actor });
      expect(view).toMatchObject({ approved: true, stage: 'approved' });
      expect(view.phases.slice(0, 2).map(({ status }) => status)).toEqual(['approved', 'ready']);
      expect(view.next).toBe('Start the Procedural Auto Run on revision 3');
      expect(view.locks).toEqual({ metadata: '', procedural: '', topology: '', review: '' });
      expect(await validate(id, 3)).toMatchObject({ approved: true, approval: { revision: 3 } });
      await saveCandidate({
        models,
        id,
        body: { package: { ...view.package, saga: { ...view.package.saga, name: 'Renamed' } }, parent: 3 },
        actor,
      });
      const outdated = await readWorkflow(models, id);
      expect(outdated).toMatchObject({ approved: false, approval: { revision: 3 } });
      expect(outdated.next).toBe('Validate revision 4: a valid package continues to the Procedural Auto Run');
      await expect(start(id, 'procedural', 3)).rejects.toMatchObject({ status: 409 });
      await validate(id, 4);
      await start(id, 'procedural', 4);
      const locked = await readWorkflow(models, id);
      expect(locked.dependencies).toMatchObject({
        revision: 4,
        scope: { world: 'frontier', maps: ['outpost'] },
        digest: expect.stringMatching(/^sha256:/),
      });
      expect(locked.dependencies.entries.map(({ key }) => key)).toEqual(
        expect.arrayContaining([
          'artifact:content',
          'contract:runtime',
          'instance:frontier',
          'map:outpost',
          'conf:frontier',
        ]),
      );
      const lock =
        'The approved revision is in the Procedural Auto Run and no longer changes: reset the workflow to change it';
      expect(locked.locks.metadata).toBe(lock);
      await expect(
        saveCandidate({ models, id, body: { package: view.package, parent: 4 }, actor }),
      ).rejects.toMatchObject({ status: 409, message: lock });
      await expect(validate(id, 4)).rejects.toMatchObject({ status: 409, message: lock });
      await expect(startRepair({ models, id, actor, body: { repair: true }, options, check })).rejects.toMatchObject({
        status: 409,
        message: lock,
      });
      await expect(updateContext({ models, id, body: { prompt: 'Another premise' }, actor })).rejects.toMatchObject({
        status: 409,
        message: lock,
      });
      expect((await readWorkflow(models, id)).latest.revision).toBe(4);
    });

    it('never starts without a current approval: a metadata run that ends ready starts nothing', async () => {
      const id = await openWithMap();
      await expect(start(id, 'procedural', 2)).rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining('Validate the newest revision first'),
      });
      await start(id, 'metadata', 2);
      await drive(id);
      expect(await getSagaRun(models, id, 'procedural')).toBe(null);
      await expect(start(id, 'procedural', 3)).rejects.toMatchObject({ status: 409 });
      await expect(start(id, 'publication', 3)).rejects.toMatchObject({ status: 409 });
      await expect(publish(id, 3)).rejects.toMatchObject({ status: 409 });
    });

    it('keeps the map and the new item drafts, populates the map from the approved composition, approves the render of an unplaced item, proposes each provider, and ends ready', async () => {
      const id = await openWithMap([{ id: 'skin.knot', name: 'Knot' }]);
      await approved(id);
      const started = await start(id, 'procedural', 3);
      expect(started).toMatchObject({ basis: { revision: 3 }, config: null });
      const waiting = await drive(id, 'procedural', (run) =>
        Boolean(stepOf(run, 'visual:outpost')?.output?.runId && stepOf(run, 'renders')?.output?.items?.[0]?.jobId),
      );
      expect(stepOf(waiting, 'preflight').output).toMatchObject({
        revision: 3,
        maps: [{ code: 'outpost', stored: false, decision: 'populate' }],
        renders: ['knot'],
        drafts: { maps: ['outpost'], items: ['knot'] },
      });
      expect(stepOf(waiting, 'visual:outpost')).toMatchObject({
        reason: expect.stringContaining('its population drafts the new map document'),
        output: { document: { state: 'new', revision: 1 } },
      });
      expect(waiting.steps.map(({ id: step }) => step)).toEqual([
        'preflight',
        'renders',
        'visual:outpost',
        'providers',
        'validate',
        'readiness',
      ]);
      for (const name of ['CyberiaMap', 'CyberiaInstance', 'CyberiaQuest'])
        expect(await model(name).countDocuments({})).toBe(0);
      expect(await model('CyberiaItemCatalog').findOne({ itemId: 'knot' }).lean()).toBe(null);
      expect(await model('ObjectLayer').countDocuments({ 'data.item.id': 'knot' })).toBe(0);

      const population = await model('CyberiaProceduralPopulation').findOne({ mapCode: 'outpost' }).lean();
      expect(population).toMatchObject({ createdBy: populationActor(id), autoRun: { requestedBy: SAGA_RUN_ACTOR } });
      expect(population.context.composition.map(({ id: entry, count }) => [entry, count])).toEqual([
        ['floor.outpost-sand', 1],
        ['portal.outpost-gate', 1],
        ['character.merchant', 1],
        ['character.raider', 2],
      ]);
      expect(population.targets.map(({ itemId }) => itemId)).not.toContain('knot');
      expect(population.context.map).toMatchObject({ code: 'outpost', revision: 1, draft: true });
      expect(population.context.drafts.knot.data.item).toMatchObject({ id: 'knot' });
      const [job] = await model('CyberiaProceduralJob').find({}).lean();
      expect(job.spec.sources[0]).toMatchObject({
        cid: population.context.drafts.knot.cid,
        draft: { item: population.context.drafts.knot.data.item },
      });

      const cid = await generateRender('knot');
      await endPopulation('outpost', 'ready');
      const run = await drive(id, 'procedural');
      expect(run.status).toBe('ready_for_review');
      expect(stepOf(run, 'renders').output.items).toEqual([
        expect.objectContaining({ itemId: 'knot', state: 'approved', source: 'genesis-template', cid }),
      ]);
      expect(await model('CyberiaProceduralJobItem').findOne({ targetItemId: 'knot' }).lean()).toMatchObject({
        status: 'approved',
        review: { decision: 'approved', reviewer: SAGA_RUN_ACTOR, cid },
      });
      expect(run.summary).toMatchObject({
        outcome: 'ready',
        label: 'Ready · review revision 3, then publish it',
        maps: [
          {
            code: 'outpost',
            outcome: 'ready',
            state: 'draft',
            label: 'Ready — draft available',
            populationId: String(population._id),
            target: { kind: 'draft', populationId: String(population._id), draftRevision: 1 },
          },
        ],
      });
      const cell = { mapCode: 'outpost', ...MERCHANT_CELL };
      const { links, dialogues } = run.summary.providers;
      expect(links.map(({ kind, code }) => `${kind} ${code}`)).toEqual(
        expect.arrayContaining(['quest relay-first', 'action stall']),
      );
      for (const link of links)
        expect(link).toMatchObject({
          skin: 'merchant',
          outcome: 'assigned',
          source: 'single',
          chosen: cell,
          candidates: [cell],
        });
      expect(dialogues).toContainEqual(
        expect.objectContaining({ code: 'default-merchant', actionCode: 'stall', outcome: 'kept' }),
      );
      expect(dialogues).toContainEqual(
        expect.objectContaining({ code: 'quest-talk-relay-first', actionCode: 'added-storage', outcome: 'kept' }),
      );
      expect(await actions(id, 'procedural')).toContain('providers.planned');
      const item = await model('CyberiaProceduralJobItem').findOne({ targetItemId: 'knot' }).lean();
      expect(item.status).toBe('approved');
      for (const name of ['CyberiaMap', 'CyberiaQuest', 'CyberiaAction'])
        expect(await model(name).countDocuments({})).toBe(0);
      expect((await model('CyberiaProceduralPopulation').findById(population._id).lean()).publication).toBe(null);
      const workflow = await readWorkflow(models, id);
      expect(workflow.phases.map(({ status }) => status)).toEqual([
        'approved',
        'done',
        'approval',
        'todo',
        'todo',
        'todo',
        'todo',
      ]);
      expect(workflow.next).toBe(
        'Review the procedural candidate of revision 3: its maps, renders and entity defaults, then approve it',
      );
    });

    it('draws a render again when the content store lost the revision its approved item generation names, and never hands the lost revision to a map', async () => {
      const id = await openWithMap([{ id: 'skin.knot', name: 'Knot' }]);
      await approved(id);
      await start(id, 'procedural', 3);
      await drive(id, 'procedural', (run) =>
        Boolean(stepOf(run, 'visual:outpost')?.output?.runId && stepOf(run, 'renders')?.output?.items?.[0]?.jobId),
      );
      const lost = await generateRender('knot');
      await endPopulation('outpost', 'ready');
      expect((await drive(id, 'procedural')).status).toBe('ready_for_review');
      const [stale] = await model('CyberiaProceduralJob').find({}, { _id: 1 }).lean();
      // A cleanup of the content store removes the revision; the procedural records that name it stay.
      await model('ObjectLayer').deleteMany({ cid: lost });
      await model('ObjectLayerRenderFrames').deleteMany({ objectLayerCid: lost });
      expect(await model('CyberiaProceduralJobItem').findOne({ targetItemId: 'knot' }).lean()).toMatchObject({
        status: 'approved',
        candidateCid: lost,
      });

      await resetSagaRun({ models, id, kind: 'procedural', actor, options });
      await start(id, 'procedural', 3);
      const redrawing = await drive(
        id,
        'procedural',
        (run) =>
          stepOf(run, 'renders')?.output?.items?.[0]?.state === 'generating' &&
          Boolean(stepOf(run, 'visual:outpost')?.output?.runId),
      );
      const [entry] = stepOf(redrawing, 'renders').output.items;
      expect(entry.jobId).not.toBe(String(stale._id));
      expect(await model('CyberiaProceduralJob').exists({ _id: stale._id })).toBe(null);
      const events = (await sagaRunEvents(models, id, 'procedural')).events;
      expect(events.filter(({ action }) => action === 'render.stale')).toEqual([
        expect.objectContaining({
          subject: 'knot',
          reason: `Item generation ${stale._id} names revision ${lost} of knot, but the content store holds no definition for it: the run draws the render again`,
        }),
      ]);

      const cid = await generateRender('knot');
      await endPopulation('outpost', 'ready');
      const run = await drive(id, 'procedural');
      expect(run.status).toBe('ready_for_review');
      expect(stepOf(run, 'renders').output.items).toEqual([
        expect.objectContaining({ itemId: 'knot', state: 'approved', jobId: entry.jobId, cid }),
      ]);
      expect(await model('ObjectLayer').exists({ cid })).toBeTruthy();
    });

    it('never hands a shared render the content store lost to a map: the run plans again, and the map takes the renders the content store holds', async () => {
      const id = await openWithMap([{ id: 'skin.knot', name: 'Knot' }]);
      await approved(id);
      await start(id, 'procedural', 3);
      await drive(id, 'procedural', (run) => Boolean(stepOf(run, 'renders')?.output?.items?.[0]?.jobId));
      const lost = 'bafkreilostmerchantrenderofthecontentstorecleanupxxxxxxxxxxxxxx';
      await shareRender(id, 'merchant', lost);
      await drive(id, 'procedural', (run) => Boolean(stepOf(run, 'visual:outpost')?.output?.runId));
      expect(await model('CyberiaProceduralPopulation').countDocuments({ 'targets.definitionCid': lost })).toBe(0);
      const events = (await sagaRunEvents(models, id, 'procedural')).events;
      expect(events).toContainEqual(
        expect.objectContaining({
          action: 'render.stale',
          subject: 'merchant',
          reason: `The Item renders step names revision ${lost} of merchant, but the content store holds no definition for it: the run draws the render again`,
        }),
      );
      expect(events.filter(({ action }) => action === 'plan.completed')).toHaveLength(2);

      await generateRender('knot');
      await endPopulation('outpost', 'ready');
      const run = await drive(id, 'procedural');
      expect(run.status).toBe('ready_for_review');
      expect(stepOf(run, 'renders').output.items.map(({ itemId }) => itemId)).toEqual(['knot']);
    });

    it('starts again the blocked run of a map population whose shared render the content store held again after that run started', async () => {
      const id = await openWithMap([{ id: 'skin.knot', name: 'Knot' }]);
      await approved(id);
      await start(id, 'procedural', 3);
      await drive(id, 'procedural', (run) => Boolean(stepOf(run, 'renders')?.output?.items?.[0]?.jobId));
      const shared = await model('ObjectLayer').findOne({ 'data.item.id': 'merchant' }).lean();
      await shareRender(id, 'merchant', shared.cid);
      await drive(id, 'procedural', (run) => Boolean(stepOf(run, 'visual:outpost')?.output?.runId));
      await generateRender('knot');
      const held = await endPopulation('outpost', 'blocked');
      const waiting = await drive(id, 'procedural');
      expect(waiting.status).toBe('waiting_for_human');
      const blocked = stepOf(waiting, 'visual:outpost').output.runId;
      // A cleanup of the content store and a new import store the same revision again.
      await model('ObjectLayer').deleteOne({ _id: shared._id });
      await model('ObjectLayer').collection.insertOne({ ...shared, createdAt: new Date(), updatedAt: new Date() });

      await resumeSagaRun({ models, id, kind: 'procedural', actor });
      const again = await drive(id, 'procedural', (run) => {
        const output = stepOf(run, 'visual:outpost')?.output;
        return Boolean(output?.runId && output.runId !== blocked);
      });
      expect(stepOf(again, 'visual:outpost').output.populationId).toBe(String(held._id));
      expect(await actions(id, 'procedural')).toContain('population.outdated');
      expect((await sagaRunEvents(models, id, 'procedural')).events).toContainEqual(
        expect.objectContaining({
          action: 'population.outdated',
          reason: `Map population ${held._id} ended blocked before the content store held a shared render it places: the run starts it again`,
        }),
      );
      await endPopulation('outpost', 'ready');
      expect((await drive(id, 'procedural')).status).toBe('ready_for_review');
    });

    it('gives each item no generator draws a fallback render under its draft semantics, and the publication binds it once', async () => {
      const id = await openWithMap(Object.keys(UNDRAWN).map((definition) => ({ id: definition, name: definition })));
      await approved(id);
      await start(id, 'procedural', 3);
      await drive(id, 'procedural', (run) => Boolean(stepOf(run, 'visual:outpost')?.output?.runId));
      await endPopulation('outpost', 'ready');
      const run = await drive(id, 'procedural');
      expect(run.summary.outcome).toBe('ready');
      const renders = stepOf(run, 'renders').output.items;
      // A live blaster and a live scrap are references of their types; no breastplate is.
      expect(renders.map(({ itemId, state, itemType, source }) => [itemId, state, itemType, source])).toEqual([
        ['composite-bark-plating', 'fallback', 'breastplate', 'primitive-fallback'],
        ['hatchet', 'fallback', 'weapon', 'mutate-item-type-ref'],
        ['rustbark-log', 'fallback', 'resource', 'mutate-item-type-ref'],
      ]);
      const references = { hatchet: 'blaster', 'rustbark-log': 'scrap' };
      for (const { itemId, itemType, cid, cause, detail, fallback, source } of renders) {
        expect(cause).toBe(`There is no generator for ${itemType}`);
        expect(detail).toMatch(
          source === 'primitive-fallback'
            ? /^Primitive fallback: a \w+ in #[0-9a-f]{6}\. There is no generator for /
            : new RegExp(
                `^Item-type reference mutation: the frames of ${references[itemId]} in palette [\\w-]+, contour factor 0\\.5\\. There is no generator for `,
              ),
        );
        expect(fallback).toMatchObject({ strategy: source, cid, semantics: 'draft', version: 1 });
        const drawn = await model('ObjectLayer').findOne({ cid }).lean();
        expect(drawn.data.item).toMatchObject(definitionOf(itemId, itemType).item);
        expect(drawn.data.stats).toEqual(definitionOf(itemId, itemType).stats);
        expect(await model('CyberiaItemCatalog').findOne({ itemId }).lean()).toBe(null);
      }
      expect(await model('CyberiaProceduralJob').countDocuments({})).toBe(0);
      expect(
        (await sagaRunEvents(models, id, 'procedural')).events.filter(({ action }) => action === 'render.fallback'),
      ).toHaveLength(3);
      expect(stepOf(run, 'renders').findings).toEqual([]);
      // The renders step, the report, the visual gate and the candidate readiness read each fallback the same way.
      const { report } = await candidateReport({ models, id, revision: 3, options, check });
      for (const { itemId, cid } of renders) {
        expect(report.usage.items.find((item) => item.itemId === itemId).render).toEqual({
          state: 'fallback',
          label: 'Valid fallback render',
          reason: 'Valid fallback render — a quality warning: the publication binds it',
          cid,
        });
        expect(report.rows.find(({ key }) => key === `item:${itemId}`)).toMatchObject({
          gate: 'visual',
          status: 'fallback',
          level: 'warning',
        });
      }
      expect(report.gates.find(({ id: gate }) => gate === 'visual').status).not.toBe('blocked');
      expect(stepOf(run, 'readiness')).toMatchObject({
        status: 'done',
        output: { readiness: { status: 'ready', counts: { error: 0 } } },
      });

      const population = await model('CyberiaProceduralPopulation').findOne({ mapCode: 'outpost' }).lean();
      expect(population.context.defaults).toEqual([
        expect.objectContaining({ entityType: 'bot', liveItemIds: ['merchant'], behavior: 'provider' }),
        expect.objectContaining({ entityType: 'bot', liveItemIds: ['raider'], behavior: 'hostile' }),
      ]);
      await model('CyberiaProceduralPopulation').collection.updateOne(
        { _id: population._id },
        { $set: { publication: { id: 'p', status: 'completed', commit: { map: { to: 1 } }, history: [] } } },
      );
      await publish(id, 3);
      const published = await drive(id, 'publication');
      expect(published.summary.outcome).toBe('published');
      expect(stepOf(published, 'renders').output.promoted).toEqual(renders.map(({ itemId }) => itemId));
      const bound = await model('CyberiaItemCatalog').resolve(renders.map(({ itemId }) => itemId));
      expect(renders.map(({ itemId }) => bound.get(itemId))).toEqual(renders.map(({ cid }) => cid));

      await expect(publish(id, 3)).rejects.toMatchObject({
        status: 409,
        message: 'Revision 3 is in the live database: reset the workflow to publish another one',
      });
    });

    it('keeps the final review closed while the candidate has a blocker, then opens it on the candidate the check passed', async () => {
      const id = await openWithMap([{ id: 'skin.knot', name: 'Knot' }]);
      await approved(id);
      await start(id, 'procedural', 3);
      await drive(id, 'procedural', (run) =>
        Boolean(stepOf(run, 'visual:outpost')?.output?.runId && stepOf(run, 'renders')?.output?.items?.[0]?.jobId),
      );
      const item = await model('CyberiaProceduralJobItem').findOne({ targetItemId: 'knot' }).lean();
      const foreign = await storeItem('scrap-candidate', { context: options });
      await model('CyberiaProceduralJobItem').collection.updateOne(
        { _id: item._id },
        { $set: { status: 'review', revision: 1, candidateCid: foreign, validation: { ok: true, problems: [] } } },
      );
      await endPopulation('outpost', 'ready');
      const held = await drive(id, 'procedural');
      expect(held.status).toBe('waiting_for_human');
      expect(stepOf(held, 'validate').output.procedural).toEqual({
        outcome: 'ready',
        label: 'Ready · every map, render and provider of revision 3',
      });
      expect(stepOf(held, 'readiness')).toMatchObject({
        status: 'blocked',
        output: {
          readiness: {
            status: 'blocked',
            blockers: [
              expect.objectContaining({
                key: 'item:knot',
                gate: 'visual',
                message: `knot: Render candidate exists but is not bound to this item/revision · ${foreign} of item generation ${item.jobId}`,
              }),
            ],
          },
        },
      });
      const waiting = await readWorkflow(models, id);
      expect(waiting.phases.map(({ status }) => status)).toEqual([
        'approved',
        'waiting',
        'todo',
        'todo',
        'todo',
        'todo',
        'todo',
      ]);
      expect(waiting.next).toMatch(/^Revision 3 is not ready for the final review: Blocked · 1 blocking finding/);

      const cid = await generateRender('knot');
      await approveItem({ models: proceduralModels(options), jobId: item.jobId, id: item._id, actor, cid });
      await resumeSagaRun({ models, id, kind: 'procedural', actor });
      const run = await drive(id, 'procedural');
      expect(run.summary).toMatchObject({
        outcome: 'ready',
        readiness: { status: 'ready', revision: 3 },
        procedural: { outcome: 'ready' },
      });
      expect(run.summary.readiness.snapshot).toMatch(/^sha256:[0-9a-f]{64}$/);
      const { report } = await candidateReport({ models, id, revision: 3, options, check });
      expect(report.usage.items.find(({ itemId }) => itemId === 'knot')).toMatchObject({
        owned: true,
        status: 'used',
        path: 'quest relay-first gives knot',
        render: { state: 'candidate', cid, reason: 'Valid candidate — pending publication' },
      });
      await approveTopologyOf(id);
      const open = await readWorkflow(models, id);
      expect(open.phases.map(({ status }) => status)).toEqual([
        'approved',
        'done',
        'approved',
        'done',
        'approved',
        'approval',
        'todo',
      ]);
    });

    it('stops the held run of a population it made for another composition, then replaces that population', async () => {
      const id = await openWithMap();
      await approved(id);
      await start(id, 'procedural', 3);
      await drive(id, 'procedural', (run) => Boolean(stepOf(run, 'visual:outpost')?.output?.runId));
      const Population = model('CyberiaProceduralPopulation');
      const old = await Population.findOne({ mapCode: 'outpost', cancelledAt: null }).lean();
      await Population.collection.updateOne(
        { _id: old._id },
        {
          $set: {
            fingerprint: 'an older composition',
            'context.contentDigest': 'an older composition',
            'autoRun.status': 'waiting_for_human',
            'autoRun.lease': null,
            'autoRun.waiting': {
              stepId: 'defaults',
              reason: 'No entity-type default matches obstacle|outpost-building',
            },
          },
        },
      );
      let ticks = 0;
      await drive(id, 'procedural', () => ++ticks >= 3);
      expect((await Population.findById(old._id).lean()).autoRun.request).toMatchObject({
        action: 'stop',
        by: SAGA_RUN_ACTOR,
      });
      expect(await Population.countDocuments({ cancelledAt: null })).toBe(1);
      await Population.collection.updateOne(
        { _id: old._id },
        { $set: { 'autoRun.status': 'cancelled', 'autoRun.request': null } },
      );
      const run = await drive(
        id,
        'procedural',
        (next) => stepOf(next, 'visual:outpost')?.output?.populationId !== String(old._id),
      );
      const current = await Population.findOne({ mapCode: 'outpost', cancelledAt: null }).lean();
      expect(stepOf(run, 'visual:outpost').output.populationId).toBe(String(current._id));
      expect(current).toMatchObject({ createdBy: populationActor(id), autoRun: { requestedBy: SAGA_RUN_ACTOR } });
      expect((await Population.findById(old._id).lean()).cancelledAt).not.toBe(null);
      const outdated = (await sagaRunEvents(models, id, 'procedural')).events.filter(
        ({ action }) => action === 'population.outdated',
      );
      expect(outdated.map(({ reason }) => reason)).toEqual([
        `Map population ${old._id} holds another composition, or starts from an older revision of the live map: its run stops, then the run cancels it`,
        `Map population ${old._id} holds another composition, or starts from an older revision of the live map: it is cancelled, its drafts stay as history`,
      ]);
    });

    it('recommends the first of several provider cells, and publishes the cell the final review confirms', async () => {
      const id = await openWithMap();
      await approved(id);
      await start(id, 'procedural', 3);
      await drive(id, 'procedural', (run) => Boolean(stepOf(run, 'visual:outpost')?.output?.runId));
      const second = {
        entityType: 'bot',
        initCellX: 9,
        initCellY: 12,
        dimX: 1,
        dimY: 1,
        objectLayerItemIds: ['merchant'],
      };
      const population = await endPopulation('outpost', 'ready', [...placed(), second]);
      const run = await drive(id, 'procedural');
      expect(run.summary.outcome).toBe('ready');
      const first = { mapCode: 'outpost', ...MERCHANT_CELL };
      const other = { mapCode: 'outpost', cellX: 9, cellY: 12 };
      const relay = run.summary.providers.links.find(({ code }) => code === 'relay-first');
      expect(relay).toMatchObject({
        outcome: 'assigned',
        source: 'recommended',
        chosen: first,
        candidates: [first, other],
      });
      expect(run.summary.warnings.map(({ message }) => message)).toContain(
        'quest relay-first: 2 entities carry merchant; the run recommends outpost (2, 3): confirm or change it in the final review',
      );
      await model('CyberiaProceduralPopulation').collection.updateOne(
        { _id: population._id },
        { $set: { publication: { id: 'p', status: 'completed', commit: { map: { to: 1 } }, history: [] } } },
      );
      await expect(
        approveReviewOf(id, { providers: [{ kind: 'quest', code: 'relay-first', mapCode: 'outpost', cellX: '9' }] }),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        approveReviewOf(id, {
          providers: [{ kind: 'quest', code: 'relay-first', mapCode: 'outpost', cellX: 1, cellY: 1 }],
        }),
      ).rejects.toMatchObject({
        status: 409,
        message: 'quest relay-first: outpost (1, 1) is not a provider cell the Final Review shows',
      });
      expect(await model('CyberiaSaga').countDocuments({})).toBe(0);
      await publish(id, 3, { providers: [{ kind: 'quest', code: 'relay-first', ...other }] });
      expect((await drive(id, 'publication')).summary.outcome).toBe('published');
      expect(await model('CyberiaQuest').findOne({ code: 'relay-first' }).lean()).toMatchObject({
        sourceMapCode: 'outpost',
        sourceCellX: 9,
        sourceCellY: 12,
      });
      expect(await model('CyberiaQuest').findOne({ code: 'added-collect' }).lean()).toMatchObject({
        sourceCellX: MERCHANT_CELL.cellX,
        sourceCellY: MERCHANT_CELL.cellY,
      });
    });

    it('waits for a moderator on a provider another saga links to another skin, and stores nothing', async () => {
      await model('CyberiaSaga').create({
        code: 'elsewhere',
        name: 'Elsewhere',
        questCodes: [{ questCode: 'relay-first', providerSkinItemId: 'stranger', mapCode: '' }],
      });
      const id = await openWithMap();
      await approved(id);
      await start(id, 'procedural', 3);
      await drive(id, 'procedural', (run) => Boolean(stepOf(run, 'visual:outpost')?.output?.runId));
      await endPopulation('outpost', 'ready');
      const run = await drive(id, 'procedural');
      expect(run).toMatchObject({ status: 'waiting_for_human', waiting: { stepId: 'providers' } });
      expect(stepOf(run, 'providers').findings).toContainEqual(
        expect.objectContaining({
          level: 'decision',
          message: 'quest relay-first: another saga links it to another provider: elsewhere (stranger)',
        }),
      );
      for (const name of ['CyberiaQuest', 'CyberiaAction', 'CyberiaMap'])
        expect(await model(name).countDocuments({})).toBe(0);
    });

    it('plans the default audio of each saga map with none of its own, and blocks while neither the audio bank nor the records hold a default code', async () => {
      await model('CyberiaAudio').deleteOne({ code: 'exploration' });
      const audioRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'saga-audio-'));
      process.env.CYBERIA_AUDIO_ROOT = audioRoot;
      try {
        const id = await openWithMap();
        await approved(id);
        await start(id, 'procedural', 3);
        await drive(id, 'procedural', (run) => Boolean(stepOf(run, 'visual:outpost')?.output?.runId));
        await endPopulation('outpost', 'ready');
        const run = await drive(id, 'procedural');
        expect(stepOf(run, 'preflight').output.audio).toEqual({
          seeds: ['outpost'],
          kept: [],
          missing: ['exploration'],
          recorded: [],
        });
        expect(run.summary.outcome).toBe('blocked');
        expect(run.summary.blockers).toContainEqual(
          expect.objectContaining({
            message:
              'Neither the audio bank nor the cyberia-audio records hold exploration: the default audio of outpost cannot be seeded. Record them with cyberia run-workflow seed-audio --records-only, then run the procedural run again',
          }),
        );
      } finally {
        delete process.env.CYBERIA_AUDIO_ROOT;
        fs.rmSync(audioRoot, { recursive: true, force: true });
      }
    });

    it('populates a stored saga map under 64 × 64 cells, and names the grid it lacks', async () => {
      await model('CyberiaMap').create({ code: 'outpost', name: 'Outpost', gridX: 32, gridY: 48 });
      const id = await openWithMap();
      await approved(id);
      await start(id, 'procedural', 3);
      const run = await drive(id, 'procedural', (current) => Boolean(stepOf(current, 'visual:outpost')?.output?.runId));
      expect(stepOf(run, 'preflight').output.maps).toEqual([
        {
          code: 'outpost',
          stored: true,
          decision: 'populate',
          gaps: [
            'placements of floor.outpost-sand (0 of 1), portal.outpost-gate (0 of 1), character.merchant (0 of 1), character.raider (0 of 2)',
          ],
          problems: 3,
        },
      ]);
      expect(stepOf(run, 'visual:outpost').reason).toContain(
        'The grid is 32 × 48: a saga map holds at least 64 × 64 cells',
      );
    });

    it('reuses a live map that passes every check, with the live revision it validated as its result', async () => {
      await storeLiveOutpost();
      const id = await openWithMap();
      await approved(id);
      await start(id, 'procedural', 3);
      const run = await drive(id, 'procedural');
      expect(stepOf(run, 'preflight').output.maps).toEqual([
        { code: 'outpost', stored: true, decision: 'reuse', gaps: [], problems: 0 },
      ]);
      const target = {
        kind: 'live',
        mapCode: 'outpost',
        revision: 1,
        placements: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      };
      expect(stepOf(run, 'visual:outpost')).toMatchObject({
        status: 'done',
        reason: 'The live map, revision 1, passes every check: no changes required',
        output: {
          outcome: 'ready',
          state: 'reused',
          label: 'Ready — no changes required · live map revision 1 validated',
          populationId: '',
          target,
          integrity: { placements: 6, blockers: 0, portals: { placed: 2, minimum: 2 } },
        },
      });
      expect(run.summary.maps).toEqual([expect.objectContaining({ code: 'outpost', state: 'reused', target })]);
      expect(await actions(id, 'procedural')).toContain('map.ready');
      expect(await model('CyberiaProceduralPopulation').countDocuments({})).toBe(0);
    });

    it('populates a live map that holds a placement with no item, and names the check it fails', async () => {
      await storeLiveOutpost([UNASSIGNED]);
      const id = await openWithMap();
      await approved(id);
      await start(id, 'procedural', 3);
      const run = await drive(id, 'procedural', (current) => Boolean(stepOf(current, 'visual:outpost')?.output?.runId));
      expect(stepOf(run, 'preflight').output.maps).toEqual([
        { code: 'outpost', stored: true, decision: 'populate', gaps: [], problems: 1 },
      ]);
      expect(stepOf(run, 'visual:outpost').reason).toBe(
        'Its live placements fail 1 check (first: Entity 6 (static) at (30, 30) is unassigned: it carries no item. Assign one in the Map Studio, or remove it): the Procedural Engine populates it',
      );
      const { output } = stepOf(run, 'visual:outpost');
      expect(output.target).toEqual({
        kind: 'draft',
        populationId: output.populationId,
        runId: output.runId,
        draftRevision: 0,
      });
    });

    it('marks a reused map outdated when the live map fails a check after the plan', async () => {
      await storeLiveOutpost();
      const id = await openWithMap();
      await approved(id);
      await start(id, 'procedural', 3);
      await drive(id, 'procedural', (run) => stepOf(run, 'preflight')?.status === 'done');
      await model('CyberiaMap').updateOne({ code: 'outpost' }, { $push: { entities: UNASSIGNED } });
      const run = await drive(id, 'procedural', (current) => stepOf(current, 'visual:outpost')?.status === 'blocked');
      expect(stepOf(run, 'visual:outpost').output).toMatchObject({
        outcome: 'blocked',
        state: 'outdated',
        label: 'Outdated · the live map changed after the plan',
        target: null,
      });
      expect(stepOf(run, 'visual:outpost').findings.at(-1).message).toMatch(
        /^The live map outpost changed after the plan and fails 1 check, first: Entity 6 \(static\) at \(30, 30\) is unassigned/,
      );
    });

    it('completes a map whose current population ended Ready, and starts an outdated population run again', async () => {
      const id = await openWithMap();
      await approved(id);
      await start(id, 'procedural', 3);
      const first = await drive(id, 'procedural', (run) => Boolean(stepOf(run, 'visual:outpost')?.output?.runId));
      const firstRun = stepOf(first, 'visual:outpost').output.runId;
      const population = await endPopulation('outpost', 'ready');
      await model('CyberiaProceduralPopulation').updateOne(
        { _id: population._id },
        { $set: { 'autoRun.plannerVersion': PLANNER_VERSION - 1 } },
      );
      const restarted = await drive(
        id,
        'procedural',
        (run) => stepOf(run, 'visual:outpost')?.output?.runId !== firstRun,
      );
      expect(stepOf(restarted, 'visual:outpost').status).toBe('running');
      expect(await actions(id, 'procedural')).toContain('population.outdated');
      await endPopulation('outpost', 'ready');
      const run = await drive(id, 'procedural');
      expect(stepOf(run, 'visual:outpost')).toMatchObject({
        status: 'done',
        output: { outcome: 'ready', state: 'draft', label: 'Ready — draft available' },
      });
      expect(run.summary.maps).toEqual([expect.objectContaining({ code: 'outpost', outcome: 'ready', owners: [] })]);
      expect(run.summary.outcome).toBe('ready');
    });

    it('names the other owners of a map it changed structurally, and publishes them on the one Final Review approval', async () => {
      await model('CyberiaSaga').create({ code: 'neighbor', name: 'Neighbor', mapCodes: ['outpost'] });
      const id = await openWithMap();
      await approved(id);
      await start(id, 'procedural', 3);
      await drive(id, 'procedural', (run) => Boolean(stepOf(run, 'visual:outpost')?.output?.runId));
      const population = await endPopulation('outpost', 'ready');
      const grown = { from: { gridX: 16, gridY: 16 }, to: { gridX: 64, gridY: 64 } };
      await model('CyberiaProceduralPopulation').updateOne(
        { _id: population._id },
        {
          $set: {
            'autoRun.steps': [
              {
                id: 'reconcile',
                phase: 'reconcile',
                kind: 'reconcile',
                title: 'Reconcile existing placements',
                status: 'done',
                output: {
                  grid: grown,
                  entries: [],
                  changes: [],
                  resizes: [{ ...grown, reason: 'A saga map holds at least 64 × 64 cells' }],
                  overlaps: { resolved: 0, invalid: 0, visual: 0 },
                  capacity: { fits: true },
                },
              },
            ],
          },
        },
      );
      const run = await drive(id, 'procedural');
      expect(run.summary.outcome).toBe('ready');
      expect(run.summary.maps[0]).toMatchObject({
        owners: ['neighbor'],
        reconciliation: { grid: grown, structural: true },
      });
      expect(run.summary.warnings.map(({ message }) => message)).toContain(
        'Map outpost is shared with neighbor: the Final Review approval covers its structural changes',
      );
      await model('CyberiaProceduralPopulation').collection.updateOne(
        { _id: population._id },
        { $set: { publication: { id: 'p', status: 'completed', commit: { map: { to: 1 } }, history: [] } } },
      );
      await publish(id, 3);
      expect((await readWorkflow(models, id)).reviewApproval.maps).toEqual(['outpost']);
      const published = await drive(id, 'publication');
      expect(published.summary.outcome).toBe('published');
      expect(stepOf(published, 'preflight').output.shared).toEqual(['outpost']);
    });

    it('keeps an incomplete population visibly blocked, and never lets a moderator skip the map', async () => {
      const id = await openWithMap();
      await approved(id);
      await start(id, 'procedural', 3);
      await drive(id, 'procedural', (run) => Boolean(stepOf(run, 'visual:outpost')?.output?.runId));
      await endPopulation('outpost', 'blocked');
      const held = await drive(id, 'procedural');
      expect(held).toMatchObject({ status: 'waiting_for_human', waiting: { stepId: 'visual:outpost' } });
      expect(held.waiting.reason).toBe(
        'Map population of outpost ended Blocked · Composition incomplete: Dense undergrowth: 0 of 1 placed. Finish it in the Procedural Engine, then resume',
      );
      expect(stepOf(held, 'visual:outpost')).toMatchObject({ required: true, output: { outcome: 'blocked' } });
      expect(stepOf(held, 'visual:outpost').findings).toContainEqual(
        expect.objectContaining({ level: 'blocker', message: 'Dense undergrowth: 0 of 1 placed', ref: 'outpost' }),
      );
      await expect(
        resumeSagaRun({ models, id, kind: 'procedural', actor, body: { skip: true } }),
      ).rejects.toMatchObject({
        status: 409,
        message: 'Map outpost is required: fix it, then resume',
      });
      await expect(publish(id, 3)).rejects.toMatchObject({ status: 409 });
      await endPopulation('outpost', 'ready');
      await resumeSagaRun({ models, id, kind: 'procedural', actor });
      expect((await drive(id, 'procedural')).summary.outcome).toBe('ready');
    });

    it('ends once a live dependency changes, keeps the workflow stale, and only a reset supersedes its population', async () => {
      const id = await openWithMap();
      await approved(id);
      await start(id, 'procedural', 3);
      await drive(id, 'procedural', (run) => Boolean(stepOf(run, 'visual:outpost')?.output?.runId));
      await model('CyberiaUniverse').create({
        code: 'unrelated',
        instances: [{ instanceCode: 'elsewhere', x: 0, y: 0 }],
      });
      expect(await checkWorkflow({ models, id, options })).toBe(null);
      await model('CyberiaUniverse').create({ code: 'cyberia', instances: [{ instanceCode: 'frontier', x: 0, y: 0 }] });
      const stale = await checkWorkflow({ models, id, options });
      expect(stale.changes).toEqual([
        {
          key: 'universe:cyberia',
          kind: 'universe',
          code: 'cyberia',
          current: 1,
          message: 'Universe cyberia now holds a world of the saga',
        },
      ]);
      const run = await drive(id, 'procedural');
      expect(run.status).toBe('cancelled');
      expect((await sagaRunEvents(models, id, 'procedural')).events.at(-1)).toMatchObject({
        action: 'run.outdated',
        reason: expect.stringContaining('Universe cyberia now holds a world of the saga'),
      });
      const view = await readWorkflow(models, id);
      expect(view.stage).toBe('stale');
      expect(view.phases.map(({ status }) => status)).toEqual([
        'stale',
        'stale',
        'todo',
        'todo',
        'todo',
        'todo',
        'todo',
      ]);
      expect(view.next).toBe(
        'Live content this workflow depends on changed: Universe cyberia now holds a world of the saga. Reset the workflow: it starts again on the current live state',
      );
      await expect(start(id, 'procedural', 3)).rejects.toMatchObject({ status: 409, message: view.next });
      await expect(resetSagaRun({ models, id, kind: 'procedural', actor, options })).rejects.toMatchObject({
        status: 409,
      });
      expect(await model('CyberiaProceduralPopulation').countDocuments({ cancelledAt: null })).toBe(1);
      const reset = await resetWorkflow({ models, id, actor, options });
      expect(reset).toMatchObject({ stale: null, dependencies: null, proceduralRun: null, approval: null });
      expect(await model('CyberiaProceduralPopulation').countDocuments({ cancelledAt: null })).toBe(0);
      expect(await model('CyberiaUniverse').countDocuments({})).toBe(2);
    });
  });

  describe('the procedural review', () => {
    it('shows the candidate with the entity default the runtime picks for each entity, approves its exact run and snapshot once, and keeps the approved candidate as it is', async () => {
      const id = await openWithMap();
      await approved(id);
      await start(id, 'procedural', 3);
      await expect(readProceduralReview({ models, id, options, check })).rejects.toMatchObject({ status: 409 });
      await drive(id, 'procedural', (run) => Boolean(stepOf(run, 'visual:outpost')?.output?.runId));
      await endPopulation('outpost', 'ready');
      const run = await drive(id, 'procedural');
      expect(run.summary.outcome).toBe('ready');

      const review = await readProceduralReview({ models, id, options, check });
      expect(review).toMatchObject({
        revision: 3,
        runId: run.id,
        snapshot: stepOf(run, 'readiness').output.readiness.snapshot,
        readiness: { status: 'ready' },
        approved: false,
        approval: null,
      });
      expect(review.maps.map(({ code, outcome }) => [code, outcome])).toEqual([['outpost', 'ready']]);
      const entity = (id_) => review.entities.find(({ entity: key }) => key === id_);
      expect(entity('character.raider')).toMatchObject({
        entityType: 'bot',
        behavior: 'hostile',
        default: { entityType: 'bot', liveItemIds: ['raider'], behavior: 'hostile' },
        lifecycle: { live: ['raider'], dead: [], drop: [], inventory: [] },
        combat: {
          worn: ['raider', 'blaster'],
          weapons: ['blaster'],
          attacks: [{ triggerItemId: 'blaster', logicEventId: 'projectile' }],
          problems: [],
        },
        link: { view: 'entity-engine', itemId: 'raider' },
      });
      expect(entity('character.merchant')).toMatchObject({ behavior: 'provider', combat: { problems: [] } });
      expect(review.audio).toEqual([
        {
          mapCode: 'outpost',
          state: 'seed',
          defaultMusic: 'exploration',
          events: 16,
          link: { view: 'map-engine', mapCode: 'outpost', draft: true },
        },
      ]);

      const approve = (body) => approveProcedural({ models, id, body, actor, options, check });
      await expect(approve({ runId: run.id, snapshot: 'sha256:other' })).rejects.toMatchObject({ status: 409 });
      await expect(start(id, 'topology', 3)).rejects.toMatchObject({ status: 409 });
      const approval = await approve({ runId: review.runId, snapshot: review.snapshot });
      expect(approval).toMatchObject({
        runId: run.id,
        snapshot: review.snapshot,
        by: actor,
        dependencies: (await readWorkflow(models, id)).dependencies.digest,
      });
      const workflow = await readWorkflow(models, id);
      expect(workflow).toMatchObject({
        proceduralApproved: true,
        next: 'Start the World Topology Auto Run on revision 3',
      });
      expect(workflow.phases[2]).toEqual({ id: 'proceduralReview', label: 'Procedural review', status: 'approved' });
      expect(workflow.history[0]).toMatchObject({ action: 'procedural.approved', actor });
      expect(await approve({ runId: review.runId, snapshot: review.snapshot })).toEqual(approval);
      expect((await readWorkflow(models, id)).history[0]).toMatchObject({ action: 'procedural.approved' });

      const lock = 'The procedural review is approved and no longer changes: reset the workflow to change it';
      expect((await readProceduralReview({ models, id, options, check })).locked).toBe(lock);
      await expect(resetSagaRun({ models, id, kind: 'procedural', actor, options })).rejects.toMatchObject({
        status: 409,
        message: lock,
      });
      await expect(start(id, 'procedural', 3)).rejects.toMatchObject({ status: 409, message: lock });
      const { revision, baseRevision } = await readMapDraft({ models, id, code: 'outpost', options });
      await expect(
        saveMapDraft({ models, id, code: 'outpost', body: { revision, baseRevision }, actor, options }),
      ).rejects.toMatchObject({ status: 409, message: lock });
      expect(await readWorkflow(models, id)).toMatchObject({ proceduralApproved: true, stale: null });
    });
  });

  describe('the world topology', () => {
    /** A workflow whose procedural run of revision 3 ended ready on a populated outpost. */
    const ready = async () => {
      const id = await openWithMap();
      await approved(id);
      await start(id, 'procedural', 3);
      await drive(id, 'procedural', (run) => Boolean(stepOf(run, 'visual:outpost')?.output?.runId));
      await endPopulation('outpost', 'ready');
      expect((await drive(id, 'procedural')).summary.outcome).toBe('ready');
      await approveProceduralOf(id);
      return id;
    };
    const draft = (id, kind, code) => topologyDraftView({ models, id, kind, code, options, check });
    const save = (id, kind, code, body) => saveTopologyDraft({ models, id, kind, code, body, actor, options, check });
    const topologyOf = (id) => readTopology({ models, id, options, check });

    it('proposes the world of the saga and, on a host with no universe, a universe of its own as candidates, changes no live document, and makes the same candidate again', async () => {
      const id = await openWithMap();
      await approved(id);
      const refusal = {
        status: 409,
        message:
          'Run the Procedural Auto Run on revision 3 until it ends ready, then approve its candidate in the procedural review first',
      };
      await expect(start(id, 'topology', 3)).rejects.toMatchObject(refusal);
      await start(id, 'procedural', 3);
      await drive(id, 'procedural', (run) => Boolean(stepOf(run, 'visual:outpost')?.output?.runId));
      await endPopulation('outpost', 'ready');
      const procedural = await drive(id, 'procedural');
      await expect(start(id, 'topology', 3)).rejects.toMatchObject(refusal);
      await approveProceduralOf(id);
      const started = await start(id, 'topology', 3);
      expect(started.basis).toMatchObject({ revision: 3, procedural: procedural.id });
      const run = await drive(id, 'topology');
      expect(run.steps.map(({ id: step, status }) => [step, status])).toEqual([
        ['preflight', 'done'],
        ['instance:frontier', 'done'],
        ['universes', 'done'],
        ['validate', 'done'],
      ]);
      expect(run.summary).toMatchObject({ outcome: 'ready', candidate: { revision: 1 } });
      expect(await model('CyberiaInstance').countDocuments({})).toBe(0);
      expect(await model('CyberiaUniverse').countDocuments({})).toBe(0);

      const view = await topologyOf(id);
      expect(view).toMatchObject({
        revision: 1,
        current: true,
        approved: false,
        universe: { code: 'frontier', origin: 'own' },
        memberships: { world: 'frontier', live: null, candidate: [{ code: 'frontier', state: 'new' }] },
        checks: { status: 'ready' },
      });
      expect(view.automatic.map(({ key }) => key)).toEqual(['frontier:maps', 'frontier:spawn', 'frontier:universe']);
      const [world, universe] = view.documents;
      expect(universe).toMatchObject({ kind: 'universe', code: 'frontier', state: 'new', baseRevision: null });
      expect(world).toMatchObject({
        kind: 'instance',
        code: 'frontier',
        state: 'new',
        baseRevision: null,
        before: null,
        required: ['outpost'],
        reachable: ['outpost'],
        maps: [{ code: 'outpost', state: 'draft', portals: 2 }],
      });
      expect(world.after.nodes).toEqual([{ code: 'outpost', x: 0, y: 0 }]);
      expect(world.after.spawn).toEqual({ sourceMapCode: 'outpost', sourceCellX: 32, sourceCellY: 32, random: false });
      expect(view.checks.warnings.map(({ key }) => key)).toEqual([
        'frontier:portal:outpost@20,20:idle',
        'frontier:portal:outpost@40,40:idle',
      ]);
      const workflow = await readWorkflow(models, id);
      expect(workflow.phases.slice(3).map(({ id: phase, status }) => [phase, status])).toEqual([
        ['topology', 'done'],
        ['topologyReview', 'approval'],
        ['review', 'todo'],
        ['publication', 'todo'],
      ]);
      expect(workflow.next).toMatch(/^Review the world topology of revision 3/);

      const before = await model('CyberiaSagaWorkflow').findById(id, { updatedAt: 1, topology: 1 }).lean();
      await start(id, 'topology', 3);
      const again = await drive(id, 'topology');
      expect(stepOf(again, 'validate').output).toMatchObject({ revision: 1, kept: true });
      expect(await actions(id, 'topology')).toContain('topology.kept');
      const after = await model('CyberiaSagaWorkflow').findById(id, { topology: 1 }).lean();
      expect(after.topology).toEqual(before.topology);
    });

    it('makes a universe of its own beside an unrelated one, warns about the removal of a live link a Studio edit makes, and approves the exact revision once', async () => {
      const id = await ready();
      await model('CyberiaInstance').create({ code: 'harbor', name: 'Harbor' });
      await model('CyberiaInstance').create({ code: 'isle', name: 'Isle' });
      await model('CyberiaUniverse').create({
        code: 'cyberia',
        instances: [
          { instanceCode: 'harbor', x: 0, y: 0 },
          { instanceCode: 'isle', x: 1, y: 0 },
        ],
        links: [{ sourceInstanceCode: 'harbor', targetInstanceCode: 'isle', bidirectional: true }],
      });
      await start(id, 'topology', 3);
      const run = await drive(id, 'topology');
      expect(run.summary).toMatchObject({ outcome: 'ready' });
      const first = await topologyOf(id);
      expect(first.checks).toMatchObject({ status: 'ready', errors: [] });
      expect(first.documents.map(({ kind, code, state }) => [kind, code, state])).toEqual([
        ['instance', 'frontier', 'new'],
        ['universe', 'frontier', 'new'],
      ]);

      const universe = await draft(id, 'universes', 'cyberia');
      expect(universe).toMatchObject({ state: 'persisted', draftRevision: null, topologyRevision: 1 });
      expect(universe.persistedMembers).toEqual(['harbor', 'isle']);
      const document = { ...universe.document, links: [] };
      const saved = await save(id, 'universes', 'cyberia', { revision: 0, document });
      expect(saved).toMatchObject({ state: 'draft', baseRevision: 1, draftRevision: 1, topologyRevision: 2 });
      expect((await model('CyberiaUniverse').findOne({ code: 'cyberia' }).lean()).links).toHaveLength(1);
      await expect(
        save(id, 'universes', 'cyberia', { revision: 1, document: { ...document, name: 'Renamed' } }),
      ).rejects.toMatchObject({ status: 400, message: expect.stringContaining('not its name') });
      await expect(save(id, 'universes', 'cyberia', { revision: 0, document })).rejects.toMatchObject({
        status: 409,
      });
      const warned = await topologyOf(id);
      expect(warned.checks).toMatchObject({ status: 'ready', errors: [] });
      expect(warned.checks.warnings.map(({ key }) => key)).toContain('cyberia:link:harbor~isle');
      expect((await readWorkflow(models, id)).topology.checks).toMatchObject({ status: 'ready' });

      const world = await draft(id, 'instances', 'frontier');
      expect(world).toMatchObject({
        state: 'new',
        baseRevision: null,
        draftRevision: 1,
        persistedMapCodes: [],
        document: { cyberiaMapCodes: ['outpost'], name: 'Saga frontier' },
      });
      await save(id, 'instances', 'frontier', {
        revision: 1,
        document: { ...world.document, playerSpawn: { sourceMapCode: 'outpost', sourceCellX: 10, sourceCellY: 10 } },
      });
      expect(await model('CyberiaInstance').countDocuments({ code: 'frontier' })).toBe(0);
      const view = await topologyOf(id);
      expect(view).toMatchObject({ revision: 3, checks: { status: 'ready' } });
      expect(view.edits.map(({ action, target }) => [action, target])).toEqual([
        ['saved', 'instance:frontier'],
        ['saved', 'universe:cyberia'],
        ['generated', ''],
      ]);
      const changed = view.documents.find(({ kind, code }) => kind === 'universe' && code === 'cyberia');
      expect(changed.diff.members).toEqual({ added: [], removed: [] });
      expect(changed.after.edges).toEqual([]);

      const approve = (revision, digest) =>
        approveTopology({ models, id, body: { revision, digest }, actor, options, check });
      const approvals = async () =>
        (await models.CyberiaSagaWorkflow.findById(id, { history: 1 }).lean()).history.filter(
          ({ action }) => action === 'topology.approved',
        );
      await expect(approve(2, view.digest)).rejects.toMatchObject({
        status: 409,
        message: 'The topology candidate is at revision 3: review it again, then approve it',
      });
      const both = await Promise.all([approve(3, view.digest), approve(3, view.digest)]);
      expect(both.map(({ approved }) => approved)).toEqual([true, true]);
      expect(both[0].approval).toMatchObject({
        revision: 3,
        digest: view.digest,
        dependencies: (await readWorkflow(models, id)).dependencies.digest,
      });
      expect(await approvals()).toHaveLength(1);
      expect((await approve(3, view.digest)).approval).toEqual(both[0].approval);
      expect(await approvals()).toHaveLength(1);
      const approvedWorkflow = await readWorkflow(models, id);
      expect(approvedWorkflow.phases.slice(4).map(({ status }) => status)).toEqual(['approved', 'approval', 'todo']);

      const lock = 'The world topology review is approved and no longer changes: reset the workflow to change it';
      expect((await draft(id, 'instances', 'frontier')).locked).toBe(lock);
      await expect(
        save(id, 'instances', 'frontier', {
          revision: 2,
          document: { ...world.document, playerSpawn: { sourceMapCode: 'outpost', sourceCellX: 11, sourceCellY: 11 } },
        }),
      ).rejects.toMatchObject({ status: 409, message: lock });
      await expect(start(id, 'topology', 3)).rejects.toMatchObject({ status: 409, message: lock });
      await expect(resetSagaRun({ models, id, kind: 'topology', actor, options })).rejects.toMatchObject({
        status: 409,
        message: lock,
      });
      expect(await readWorkflow(models, id)).toMatchObject({ topologyApproved: true, topology: { revision: 3 } });
    });

    it('reconciles an imported world: keeps it and its live universe, reaches the new map through a portal within one map, keeps a Studio edit on a new run, and the approval locks the candidate', async () => {
      const gate = (cellX, cellY) => ({
        entityType: 'portal',
        initCellX: cellX,
        initCellY: cellY,
        dimX: 1,
        dimY: 1,
        color: '#ffffff',
        portalSubtype: 'inter-random',
      });
      await model('CyberiaMap').create({
        code: 'gate',
        name: 'Gate',
        gridX: 16,
        gridY: 16,
        entities: [gate(1, 1), gate(5, 5)],
      });
      const loops = [
        {
          sourceMapCode: 'gate',
          sourceCellX: 1,
          sourceCellY: 1,
          targetMapCode: 'gate',
          targetCellX: -1,
          targetCellY: -1,
          portalMode: 'intra-random',
        },
        {
          sourceMapCode: 'gate',
          sourceCellX: 5,
          sourceCellY: 5,
          targetMapCode: 'gate',
          targetCellX: 1,
          targetCellY: 1,
          portalMode: 'intra-portal',
        },
      ];
      await model('CyberiaInstance').create({
        code: 'frontier',
        name: 'Frontier',
        cyberiaMapCodes: ['gate'],
        portals: loops,
        mapLayout: [{ mapCode: 'gate', x: 0, y: 0 }],
        playerSpawn: { sourceMapCode: 'gate', sourceCellX: 8, sourceCellY: 8 },
      });
      await model('CyberiaUniverse').create({
        code: 'cyberia',
        instances: [{ instanceCode: 'frontier', x: 0, y: 0 }],
        links: [],
      });
      const id = await ready();
      await start(id, 'topology', 3);
      expect((await drive(id, 'topology')).summary).toMatchObject({ outcome: 'ready', candidate: { revision: 1 } });
      const view = await topologyOf(id);
      expect(view.checks).toMatchObject({ status: 'ready', errors: [] });
      expect(view.documents.map(({ kind, code, state, baseRevision }) => [kind, code, state, baseRevision])).toEqual([
        ['instance', 'frontier', 'draft', 1],
        ['universe', 'cyberia', 'applied', 1],
      ]);
      const [world] = view.documents;
      expect(world).toMatchObject({ entry: { mode: 'fixed', mapCode: 'gate' }, reachable: ['gate', 'outpost'] });
      expect(world.diff.maps).toEqual({ added: ['outpost'], removed: [] });
      expect(world.diff.portals.find(({ key }) => key === 'gate@1,1')).toMatchObject({
        change: 'redirected',
        after: { targetMapCode: 'outpost', portalMode: 'inter-random' },
      });
      expect(world.diff.portals.find(({ key }) => key === 'gate@5,5')).toMatchObject({ change: 'unchanged' });
      expect(view.automatic.map(({ key }) => key)).toEqual([
        'frontier:maps',
        'frontier:reach:outpost',
        'frontier:universe',
      ]);
      expect(view).toMatchObject({
        universe: { code: 'cyberia', origin: 'member' },
        memberships: { world: 'frontier', live: 'cyberia', candidate: [{ code: 'cyberia', state: 'persisted' }] },
      });
      expect(await model('CyberiaUniverse').countDocuments({})).toBe(1);
      expect((await model('CyberiaInstance').findOne({ code: 'frontier' }).lean()).portals).toHaveLength(2);

      const edit = await draft(id, 'instances', 'frontier');
      const saved = await save(id, 'instances', 'frontier', {
        revision: edit.draftRevision,
        document: { ...edit.document, playerSpawn: { sourceMapCode: 'gate', sourceCellX: 9, sourceCellY: 9 } },
      });
      expect(saved).toMatchObject({ topologyRevision: 2, draftRevision: 2 });
      expect((await draft(id, 'instances', 'frontier')).document.playerSpawn).toMatchObject({
        sourceCellX: 9,
        sourceCellY: 9,
      });
      await start(id, 'topology', 3);
      const again = await drive(id, 'topology');
      expect(stepOf(again, 'validate').output).toMatchObject({ revision: 2, kept: true });
      const kept = await topologyOf(id);
      expect(kept.documents[0].after.spawn).toMatchObject({ sourceMapCode: 'gate', sourceCellX: 9, sourceCellY: 9 });
      expect((await readWorkflow(models, id)).phases.slice(3, 5).map(({ status }) => status)).toEqual([
        'done',
        'approval',
      ]);
      expect((await sagaResetImpact({ models, id, kind: 'topology', options })).candidate).toBe(2);
      await approveTopology({ models, id, body: { revision: 2, digest: kept.digest }, actor, options, check });
      expect((await readWorkflow(models, id)).topologyApproved).toBe(true);
      await expect(resetSagaRun({ models, id, kind: 'topology', actor, options })).rejects.toMatchObject({
        status: 409,
      });
      expect(await readWorkflow(models, id)).toMatchObject({ topologyApproved: true, topology: { revision: 2 } });
    });

    it('checks the shared wallet of a universe against the currency of an economy the saga drafts', async () => {
      const id = await openWithMap();
      const { package: pkg } = await readWorkflow(models, id);
      const economy = {
        domain: 'economy',
        code: 'standard',
        data: { ...ECONOMY, currency: { code: 'coin', maxBalance: 500000 } },
        reason: 'Lower the wallet maximum',
        base: 1,
      };
      await saveCandidate({ models, id, body: { package: pkg, drafts: [economy], parent: 2 }, actor });
      const { revision } = (await approved(id)).approval;
      await start(id, 'procedural', revision);
      await drive(id, 'procedural', (run) => Boolean(stepOf(run, 'visual:outpost')?.output?.runId));
      await endPopulation('outpost', 'ready');
      expect((await drive(id, 'procedural')).summary.outcome).toBe('ready');
      await approveProceduralOf(id);
      await replaceEconomy(contentModels(), { ...ECONOMY, code: 'other', name: 'Other' });
      await model('CyberiaInstanceConf').collection.insertOne({ instanceCode: 'harbor', economyCode: 'other' });
      await model('CyberiaInstance').create({ code: 'harbor', name: 'Harbor' });
      await model('CyberiaUniverse').create({
        code: 'cyberia',
        instances: [{ instanceCode: 'harbor', x: 0, y: 0 }],
        links: [],
      });
      await start(id, 'topology', revision);
      await drive(id, 'topology');
      const universe = await draft(id, 'universes', 'cyberia');
      await save(id, 'universes', 'cyberia', {
        revision: 0,
        document: {
          ...universe.document,
          instances: [...universe.document.instances, { instanceCode: 'frontier', x: 1, y: 0 }],
          links: [{ sourceInstanceCode: 'frontier', targetInstanceCode: 'harbor', bidirectional: true }],
        },
      });
      expect((await topologyOf(id)).checks.errors).toContainEqual(
        expect.objectContaining({
          key: 'cyberia:wallet',
          message:
            'Universe cyberia: worlds harbor (other: coin up to 1000000) and frontier (standard: coin up to 500000) hold different wallets',
        }),
      );
    });

    it('makes the old workflow stale once a universe takes its world, and after a reset reuses that universe and makes no second one', async () => {
      const id = await ready();
      const [first, second] = await Promise.all([start(id, 'topology', 3), start(id, 'topology', 3)]);
      expect(second.id).toBe(first.id);
      await drive(id, 'topology');
      const proposed = await topologyOf(id);
      expect(proposed).toMatchObject({ universe: { code: 'frontier', origin: 'own' }, checks: { status: 'ready' } });
      await model('CyberiaInstance').create({ code: 'elsewhere', name: 'Elsewhere' });
      expect(await checkWorkflow({ models, id, options })).toBe(null);
      await model('CyberiaUniverse').create({ code: 'cyberia', instances: [{ instanceCode: 'frontier', x: 0, y: 0 }] });
      const stale = await topologyOf(id);
      expect(stale).toMatchObject({
        checks: { status: 'stale' },
        stale: { changes: [{ key: 'universe:cyberia', message: 'Universe cyberia now holds a world of the saga' }] },
        memberships: {
          world: 'frontier',
          live: 'cyberia',
          candidate: [
            { code: 'cyberia', state: 'persisted' },
            { code: 'frontier', state: 'new' },
          ],
        },
      });
      expect(stale.checks.errors.map(({ key }) => key)).toContain('frontier:universes');
      await expect(
        approveTopology({
          models,
          id,
          body: { revision: proposed.revision, digest: proposed.digest },
          actor,
          options,
          check,
        }),
      ).rejects.toMatchObject({
        status: 409,
        message: expect.stringMatching(/^Live content this workflow depends on/),
      });

      const { package: pkg } = await readCandidate(models, id, 2);
      await resetWorkflow({ models, id, actor, options });
      await saveCandidate({ models, id, body: { package: pkg, parent: 1 }, actor });
      await approved(id);
      await start(id, 'procedural', 3);
      await drive(id, 'procedural', (run) => Boolean(stepOf(run, 'visual:outpost')?.output?.runId));
      await endPopulation('outpost', 'ready');
      expect((await drive(id, 'procedural')).summary.outcome).toBe('ready');
      await approveProceduralOf(id);
      expect((await readWorkflow(models, id)).dependencies.entries).toContainEqual({
        key: 'universe:cyberia',
        kind: 'universe',
        code: 'cyberia',
        version: 1,
      });
      await start(id, 'topology', 3);
      await drive(id, 'topology');
      const reused = await topologyOf(id);
      expect(reused).toMatchObject({
        universe: { code: 'cyberia', origin: 'member' },
        memberships: { world: 'frontier', live: 'cyberia', candidate: [{ code: 'cyberia', state: 'persisted' }] },
        checks: { status: 'ready', errors: [] },
        stale: null,
      });
      expect(reused.documents.filter(({ kind }) => kind === 'universe').map(({ code }) => code)).toEqual(['cyberia']);
      expect(
        (
          await approveTopology({
            models,
            id,
            body: { revision: reused.revision, digest: reused.digest },
            actor,
            options,
            check,
          })
        ).approved,
      ).toBe(true);
      expect(await model('CyberiaUniverse').countDocuments({})).toBe(1);
    });

    it('marks the workflow stale once a live world of its candidate moves: the candidate stays readable and takes no change, and a reset reads the live state again', async () => {
      await model('CyberiaInstance').create({ code: 'frontier', name: 'Frontier', playerSpawn: { random: true } });
      const id = await ready();
      await start(id, 'topology', 3);
      await drive(id, 'topology');
      const world = await draft(id, 'instances', 'frontier');
      expect(world).toMatchObject({ state: 'draft', baseRevision: 1, document: { cyberiaMapCodes: ['outpost'] } });
      await save(id, 'instances', 'frontier', {
        revision: world.draftRevision,
        document: { ...world.document, playerSpawn: { sourceMapCode: 'outpost', sourceCellX: 9, sourceCellY: 9 } },
      });
      const candidate = await topologyOf(id);
      await model('CyberiaInstance').updateOne(
        { code: 'frontier' },
        { $set: { playerSpawn: { sourceMapCode: 'outpost', sourceCellX: 1, sourceCellY: 1 } }, $inc: { revision: 1 } },
      );
      const message =
        'Live content this workflow depends on changed: World frontier changed from revision 1 to revision 2. Reset the workflow: it starts again on the current live state';
      const moved = await topologyOf(id);
      expect(moved).toMatchObject({
        revision: candidate.revision,
        locked: message,
        checks: { status: 'stale', label: `Stale · ${message}` },
        stale: { changes: [{ key: 'instance:frontier', kind: 'instance', expected: 1, current: 2 }] },
      });
      expect(moved.documents.map(({ code }) => code)).toEqual(['frontier', 'frontier']);
      await expect(
        save(id, 'instances', 'frontier', { revision: world.draftRevision + 1, document: world.document }),
      ).rejects.toMatchObject({ status: 409, message });
      await expect(
        approveTopology({
          models,
          id,
          body: { revision: candidate.revision, digest: candidate.digest },
          actor,
          options,
          check,
        }),
      ).rejects.toMatchObject({ status: 409, message });
      await expect(start(id, 'topology', 3)).rejects.toMatchObject({ status: 409, message });
      expect((await readWorkflow(models, id)).phases.map(({ status }) => status)).toEqual([
        'stale',
        'stale',
        'stale',
        'stale',
        'stale',
        'todo',
        'todo',
      ]);
      const reset = await resetWorkflow({ models, id, actor, options });
      expect(reset).toMatchObject({ stale: null, topology: null, topologyRun: null, approval: null });
      expect((await model('CyberiaInstance').findOne({ code: 'frontier' }).lean()).revision).toBe(2);
    });
  });

  describe('the publication', () => {
    /** A workflow whose procedural run of revision 3 ended ready, with a published render source. */
    const reviewed = async () => {
      const id = await openWithMap([{ id: 'skin.knot', name: 'Knot' }]);
      await approved(id);
      await start(id, 'procedural', 3);
      await drive(id, 'procedural', (run) =>
        Boolean(stepOf(run, 'visual:outpost')?.output?.runId && stepOf(run, 'renders')?.output?.items?.[0]?.jobId),
      );
      await generateRender('knot');
      await endPopulation('outpost', 'ready');
      expect((await drive(id, 'procedural')).summary.outcome).toBe('ready');
      return id;
    };
    /** Takes back, or gives again, the approval of the render of an item, as a moderator does. */
    const reviewRender = async (itemId, approve) => {
      const item = await model('CyberiaProceduralJobItem').findOne({ targetItemId: itemId }).lean();
      const params = { models: proceduralModels(options), jobId: item.jobId, id: item._id, actor };
      await (approve ? approveItem({ ...params, cid: item.candidateCid }) : withdrawApproval(params));
    };

    it('reads the Final Review as one summary, binds its approval once, and opens the map draft of the saga context read only, never the live map', async () => {
      const id = await reviewed();
      await approveTopologyOf(id);
      const read = await readFinalReview({ models, id, options, check });
      expect(read).toMatchObject({
        revision: 3,
        state: { status: 'ready', reason: '' },
        approval: null,
        summary: {
          counts: { blocking: 0, maps: 1, worlds: 1 },
          decisions: { sharedMaps: [], listing: { world: 'frontier', listed: false } },
        },
      });
      expect(read.summary.includes.map(({ id: part }) => part)).toEqual([
        'content',
        'procedural',
        'bindings',
        'world',
        'topology',
      ]);
      expect(read.summary.stages.map(({ id: stage, ready }) => [stage, ready])).toEqual([
        ['metadata', true],
        ['procedural', true],
        ['topology', true],
      ]);
      expect(read.plan.review).toBe(read.review);
      const knot = read.plan.bindings.find(({ itemId }) => itemId === 'knot');
      expect(knot).toMatchObject({ source: 'render', previous: expect.any(String) });
      expect(knot.target).not.toBe(knot.previous);
      // A cleanup of the content store between the stages blocks the release that binds the lost render.
      const render = await model('ObjectLayer').findOne({ cid: knot.target }).lean();
      await model('ObjectLayer').deleteOne({ _id: render._id });
      const lost = await readFinalReview({ models, id, options, check });
      const blocker = expect.stringMatching(
        new RegExp(`^knot: Render candidate ${knot.target} fails its render contract: the definition is not stored`),
      );
      expect(lost.summary.blockers).toEqual([blocker]);
      expect(lost.state).toEqual({ status: 'blocked', reason: lost.summary.blockers[0] });
      await expect(
        approveFinalReview({ models, id, body: { review: lost.review, impact: lost.impact }, actor, options, check }),
      ).rejects.toMatchObject({ status: 409, message: `Blocked · ${lost.summary.blockers[0]}` });
      await model('ObjectLayer').collection.insertOne(render);
      expect((await readFinalReview({ models, id, options, check })).state.status).toBe('ready');
      await expect(startPublication(id, 3)).rejects.toMatchObject({
        status: 409,
        message: 'Approve the Final Review of revision 3 first',
      });
      await expect(
        approveFinalReview({
          models,
          id,
          body: { review: read.review, impact: 'sha256:other' },
          actor,
          options,
          check,
        }),
      ).rejects.toMatchObject({
        status: 409,
        message: 'The publication changed since you read the Final Review: read it again',
      });
      const approval = await approveReviewOf(id, { list: ['frontier'] });
      const approvedView = await readWorkflow(models, id);
      expect(approvedView).toMatchObject({ finalReviewApproved: true, contentStatus: 'approved' });
      expect(approvedView.reviewApproval).toMatchObject({
        revision: 3,
        list: ['frontier'],
        maps: [],
        dependencies: approvedView.dependencies.digest,
      });
      expect(approvedView.phases.slice(5).map(({ status }) => status)).toEqual(['approved', 'ready']);
      const again = await readFinalReview({ models, id, options, check });
      expect(
        await approveFinalReview({
          models,
          id,
          body: { review: again.review, impact: again.impact, list: [] },
          actor,
          options,
          check,
        }),
      ).toEqual(approval);
      await expect(
        approveFinalReview({
          models,
          id,
          body: { review: again.review, impact: 'sha256:other' },
          actor,
          options,
          check,
        }),
      ).rejects.toMatchObject({
        status: 409,
        message: 'The Final Review is approved and no longer changes: reset the workflow to change it',
      });

      // The map of the saga exists only as the draft of its population: the saga context opens it there.
      expect(await model('CyberiaMap').exists({ code: 'outpost' })).toBe(null);
      const lock = 'The procedural review is approved and no longer changes: reset the workflow to change it';
      const draft = await readMapDraft({ models, id, code: 'outpost', options });
      expect(draft).toMatchObject({
        mapId: null,
        mapCode: 'outpost',
        locked: lock,
        context: { workflowId: String(id) },
      });
      await expect(readMapDraft({ models, id, code: 'elsewhere', options })).rejects.toMatchObject({ status: 404 });
      const body = { grid: draft.grid, entities: draft.entities.slice(1), revision: draft.revision };
      await expect(saveMapDraft({ models, id, code: 'outpost', body, actor, options })).rejects.toMatchObject({
        status: 409,
        message: lock,
      });
      expect((await readMapDraft({ models, id, code: 'outpost', options })).entities).toHaveLength(
        draft.entities.length,
      );
      expect(await model('CyberiaMap').exists({ code: 'outpost' })).toBe(null);
      expect(await readWorkflow(models, id)).toMatchObject({
        proceduralApproved: true,
        topologyApproved: true,
        finalReviewApproved: true,
        contentStatus: 'approved',
      });
    });

    it('writes the reviewed result and the approved topology to the database, links each provider on the published map, makes the saga stable, asks each server of the world to reload and ends; a published revision publishes once', async () => {
      const id = await reviewed();
      const population = await model('CyberiaProceduralPopulation').findOne({ mapCode: 'outpost' }).lean();
      await model('CyberiaProceduralPopulation').collection.updateOne(
        { _id: population._id },
        { $set: { publication: { id: 'p', status: 'completed', commit: { map: { to: 1 } }, history: [] } } },
      );
      // Two replicas of the world behind one URL run an older world; a process of another world runs its own.
      await serve('frontier', 'frontier-a', { version: 'aaaa' });
      await serve('frontier', 'frontier-b', { version: 'aaaa' });
      await model('CyberiaInstance').create({ code: 'elsewhere', name: 'Elsewhere' });
      await serve('elsewhere', 'elsewhere-a');
      await publish(id, 3, { reload: true });
      const run = await drive(id, 'publication');
      expect(run.status).toBe('ready_for_review');
      expect(run.steps.map(({ id: step, status }) => [step, status])).toEqual([
        ['preflight', 'done'],
        ['saga', 'done'],
        ['renders', 'done'],
        ['population:outpost', 'done'],
        ['providers', 'done'],
        ['audio', 'done'],
        ['instances', 'done'],
        ['universes', 'done'],
        ['verify', 'done'],
        ['stable', 'done'],
        ['reload', 'done'],
      ]);
      expect(stepOf(run, 'audio').output).toEqual({ seeded: ['outpost'], kept: [], imported: [] });
      expect(await model('CyberiaMapAudioConf').findOne({ mapCode: 'outpost' }).lean()).toMatchObject({
        defaultMusic: 'exploration',
      });
      const { impact } = stepOf(run, 'preflight').output;
      expect(impact.runtime).toEqual(['frontier']);
      expect(impact.instances.map(({ code, runtime }) => [code, runtime])).toEqual([['frontier', true]]);
      expect(impact.servers.map(({ serverId }) => serverId)).toEqual(['frontier-a', 'frontier-b']);
      expect(stepOf(run, 'instances').output.written).toEqual([{ code: 'frontier', from: 1, to: 2 }]);
      expect(stepOf(run, 'universes').output.written).toEqual([{ code: 'frontier', from: null, to: 1 }]);
      expect(await model('CyberiaUniverse').findOne({ code: 'frontier' }).lean()).toMatchObject({
        instances: [{ instanceCode: 'frontier', x: 0, y: 0 }],
        links: [],
        revision: 1,
      });
      const world = await model('CyberiaInstance').findOne({ code: 'frontier' }).lean();
      expect(world).toMatchObject({
        cyberiaMapCodes: ['outpost'],
        playerSpawn: { sourceMapCode: 'outpost', sourceCellX: 32, sourceCellY: 32, random: false },
        revision: 2,
      });
      const reload = stepOf(run, 'reload').output;
      expect(reload).toMatchObject({
        worlds: ['frontier'],
        versions: { frontier: (await worldVersions(options, ['frontier'])).frontier },
        status: 'reload-requested',
      });
      expect(reload.requested).toEqual([
        { serverId: 'frontier-a', instanceCode: 'frontier', id: `${run.id}:1` },
        { serverId: 'frontier-b', instanceCode: 'frontier', id: `${run.id}:1` },
      ]);
      expect([...processes.values()].map(({ reloads }) => reloads)).toEqual([1, 1, 0]);
      expect(await actions(id, 'publication')).toEqual(
        expect.arrayContaining(['content.verified', 'saga.stable', 'reload.requested', 'runtime.recorded']),
      );
      const runtime = await readRuntime({ models, id, options });
      expect(runtime).toMatchObject({
        publicationId: run.id,
        revision: 3,
        status: 'ready',
        convergence: 'reloaded',
        requested: true,
      });
      const [served] = runtime.worlds;
      expect(served).toMatchObject({
        code: 'frontier',
        status: 'ready',
        listed: false,
        available: true,
        changed: false,
      });
      expect(served.processes.map(({ serverId, status, current }) => [serverId, status, current])).toEqual([
        ['frontier-a', 'ready', true],
        ['frontier-b', 'ready', true],
      ]);
      expect(served.endpoints).toEqual([
        { url: 'https://server.cyberia.test', processes: 2, ready: 2, draining: 0, stale: 0, converged: true },
      ]);
      expect(stepOf(run, 'preflight').output.import.saga).toMatchObject({ code: 'frontier', status: 'inserted' });
      expect(stepOf(run, 'preflight').output.providers).toContainEqual({
        kind: 'quest',
        code: 'relay-first',
        mapCode: 'outpost',
        ...MERCHANT_CELL,
      });
      expect(stepOf(run, 'saga').output).toMatchObject({
        saga: { status: 'inserted' },
        targetInstance: { code: 'frontier', created: true },
        world: { code: 'frontier', from: null, to: 1 },
      });
      expect(run.summary).toMatchObject({
        outcome: 'published',
        label: 'Published to the live database · revision 3 · world frontier unlisted',
        world: 'frontier',
        listed: false,
        runtime: { status: 'reload-requested', requested: 2 },
      });
      expect((await readWorkflow(models, id)).contentStatus).toBe('published');
      expect(stepOf(run, 'listing')).toBeUndefined();
      expect((await model('CyberiaInstance').findOne({ code: 'frontier' }).lean()).status).toBe('unlisted');
      const record = await model('CyberiaSaga').findOne({ code: 'frontier' }).lean();
      expect(record).toMatchObject({
        pending: null,
        stable: { revision: 3, publicationId: run.id, workflowId: String(id), publishedBy: actor },
      });
      expect(record.stable.digest).toBe(stepOf(run, 'preflight').output.stable.digest);
      expect(stepOf(run, 'stable').output).toMatchObject({ status: 'stable', stable: { revision: 3 } });
      const pointer = { digest: record.stable.digest, publicationId: run.id, revision: 3 };
      expect((await readWorkflow(models, id)).baseline).toMatchObject({ kind: 'content', stable: pointer });
      const next = await fromSeed('moderator-2');
      expect(next.baseline).toMatchObject({ kind: 'content', stable: pointer });
      expect(next.candidates).toEqual([
        expect.objectContaining({ revision: 1, kind: 'content', digest: next.baseline.digest }),
      ]);
      expect(next.history[0].detail).toMatch(
        /^opened saga frontier of the content source sha256:[0-9a-f]{64}; the stable publication .* holds another package$/,
      );
      const seedFile = path.join(root, 'src', 'content', 'sagas', 'frontier.json');
      const seed = fs.readFileSync(seedFile);
      fs.rmSync(seedFile);
      const unseeded = await openWorkflow({ models, body: { sagaCode: 'frontier' }, actor: 'moderator-3' });
      fs.writeFileSync(seedFile, seed);
      expect(unseeded.baseline).toMatchObject({ kind: 'published', digest: record.stable.digest, stable: pointer });
      expect(unseeded.candidates).toEqual([
        expect.objectContaining({ revision: 1, kind: 'published', digest: record.stable.digest }),
      ]);
      expect(unseeded.package.definitions).toEqual(record.definitions);
      expect(await model('CyberiaQuest').countDocuments({})).toBe(3);
      const stored = await model('CyberiaMap').findOne({ code: 'outpost' }).lean();
      expect(stored.entities.map(({ objectLayerItemIds }) => objectLayerItemIds)).toEqual(
        PLACED.map(({ objectLayerItemIds }) => objectLayerItemIds),
      );
      expect(stored.revision).toBe(population.context.map.revision);
      for (const name of ['CyberiaQuest', 'CyberiaAction'])
        for (const doc of await model(name).find({}).lean())
          expect(doc).toMatchObject({ sourceMapCode: 'outpost', sourceCellX: 2, sourceCellY: 3 });
      expect((await model('CyberiaAction').findOne({ code: 'added-storage' }).lean()).questDialogueCodes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ questCode: 'relay-first', dialogCode: 'quest-talk-relay-first' }),
        ]),
      );
      expect(stepOf(run, 'providers').output.counts.assigned).toBeGreaterThan(0);
      expect(await actions(id, 'publication')).toContain('providers.linked');
      const workflow = await readWorkflow(models, id);
      expect(workflow).toMatchObject({
        stage: 'published',
        next: 'Revision 3 is in the live database. Publication shows the game server runtime',
      });
      expect(workflow.phases.map(({ status }) => status)).toEqual([
        'approved',
        'done',
        'approved',
        'done',
        'approved',
        'approved',
        'published',
      ]);

      const quests = await model('CyberiaQuest').find({}, { revision: 1 }).lean();
      expect(await checkWorkflow({ models, id, options })).toBe(null);
      await expect(startPublication(id, 3)).rejects.toMatchObject({
        status: 409,
        message: 'Revision 3 is in the live database: reset the workflow to publish another one',
      });
      expect(await model('CyberiaQuest').find({}, { revision: 1 }).lean()).toEqual(quests);
      expect(await model('CyberiaSaga').findOne({ code: 'frontier' }).lean()).toMatchObject({
        pending: null,
        stable: { revision: 3, digest: record.stable.digest, publicationId: run.id },
      });
    });

    it('refuses a render whose approval was taken back, and a store that changed since the final review', async () => {
      const id = await reviewed();
      await approveReviewOf(id);
      await reviewRender('knot', false);
      await startPublication(id, 3);
      const refused = await drive(id, 'publication');
      expect(refused).toMatchObject({
        status: 'failed',
        error: {
          message:
            'The render of knot is no longer approved: approve one in the Procedural Engine, or reset the workflow',
        },
      });
      await reviewRender('knot', true);
      await model('CyberiaQuest').create({ code: 'relay-first', title: 'Changed meanwhile' });
      await startPublication(id, 3);
      const stale = await drive(id, 'publication');
      expect(stale).toMatchObject({
        status: 'failed',
        error: { message: 'The database changed since the Final Review: reset the workflow' },
      });
      expect(await model('CyberiaQuest').countDocuments({})).toBe(1);
      expect(await model('CyberiaSaga').countDocuments({})).toBe(0);
    });

    /**
     * Runs the amethyst-strata-expansion workflow to a ready procedural run, its population committed.
     * The moderator drafts the world in World drafts: the exchange the terminal names at the instance
     * scope (`base`: the stored revision it edits), an economy coded as the world that allows each
     * terminal item, and the conf that selects it.
     */
    /**
     * A reviewed revision of the amethyst-strata-expansion world: the drafts of its market, economy and conf, and a
     * shop that gives each item its terminal lists. Revision 2, with no source of those items, stays blocked.
     */
    const reviewedAmethyst = async (base = null) => {
      const id = await openAmethyst();
      const blocked = await validate(id, 2);
      expect(
        blocked.validation.findings
          .filter(({ message }) => message.endsWith('No drop, shop, recipe or quest reward gives the target'))
          .map(({ message }) => message.split(':')[0]),
      ).toEqual(AMETHYST_ITEMS.map((itemId) => `The market of interact-knot-node-terminal takes ${itemId}`));
      const { package: revision } = await readCandidate(models, id, 2);
      const pkg = {
        ...revision,
        definitions: [...revision.definitions, { id: 'action.frontier-supply', name: 'Frontier Supply' }].sort((a, b) =>
          a.id.localeCompare(b.id),
        ),
      };
      const standard = await readEconomy(contentModels(), 'standard');
      const rows = standard.items.filter(({ itemId }) => !AMETHYST_ITEMS.includes(itemId));
      const allowed = AMETHYST_ITEMS.map((itemId) => ({
        itemId,
        market: true,
        buyback: true,
        buybackPayout: 1,
        burn: true,
      }));
      const [exchange] = readReal(REAL.markets);
      const drafts = [
        {
          domain: 'market',
          code: 'frontier-exchange',
          data: { ...exchange, scope: 'instance' },
          reason: 'The terminal lists in its world',
          base,
        },
        {
          domain: 'economy',
          code: AMETHYST,
          data: {
            ...standard,
            code: AMETHYST,
            items: [...rows, ...allowed].sort((a, b) => a.itemId.localeCompare(b.itemId)),
          },
          reason: 'The world economy allows each item of the terminal',
          base: null,
        },
        {
          domain: 'conf',
          code: AMETHYST,
          data: { economyCode: AMETHYST },
          reason: 'The world runs its economy',
          base: 'standard',
        },
      ];
      await saveCandidate({ models, id, body: { package: pkg, drafts, parent: 2 }, actor });
      const { approved, validation } = await validate(id, 3);
      expect(validation.findings).toEqual([]);
      expect(approved).toBe(true);
      const basis = { revision: 3 };
      await start(id, 'procedural', basis.revision);
      await drive(id, 'procedural', (run) => Boolean(stepOf(run, 'visual:outpost')?.output?.runId));
      const population = await endPopulation('outpost', 'ready');
      expect((await drive(id, 'procedural')).summary.outcome).toBe('ready');
      await model('CyberiaProceduralPopulation').collection.updateOne(
        { _id: population._id },
        { $set: { publication: { id: 'p', status: 'completed', commit: { map: { to: 1 } }, history: [] } } },
      );
      return { id, revision: basis.revision };
    };

    it('publishes the world drafts once: the market and the world economy, the economy the world runs, and no other change', async () => {
      const standard = await (async () => {
        await replaceEconomy(contentModels(), readReal(REAL.economy));
        return await readEconomy(contentModels(), 'standard');
      })();
      const { id, revision } = await reviewedAmethyst();
      const { entityDefaults } = await model('CyberiaInstanceConf').findOne({ instanceCode: AMETHYST }).lean();
      await publish(id, revision);
      const run = await drive(id, 'publication');
      expect(run.summary).toMatchObject({ outcome: 'published' });
      expect(stepOf(run, 'saga').output.families).toMatchObject({
        markets: { inserted: 1 },
        economies: { inserted: 1 },
      });
      const stored = async () => ({
        markets: await model('CyberiaMarket').find({}, { code: 1, scope: 1, revision: 1 }).sort({ code: 1 }).lean(),
        economy: await readEconomy(contentModels(), AMETHYST),
        conf: await model('CyberiaInstanceConf').findOne({ instanceCode: AMETHYST }, { updatedAt: 0 }).lean(),
      });
      const first = await stored();
      expect(first.markets.map(({ code, scope }) => [code, scope])).toEqual([
        ['bazaar', 'instance'],
        ['frontier-exchange', 'instance'],
      ]);
      expect(first.economy.items.filter(({ market }) => market).map(({ itemId }) => itemId)).toEqual(
        expect.arrayContaining([...AMETHYST_ITEMS]),
      );
      expect(first.conf).toMatchObject({
        economyCode: AMETHYST,
        entityDefaults: expect.arrayContaining(entityDefaults),
      });
      expect(await readEconomy(contentModels(), 'standard')).toEqual(standard);

      await expect(startPublication(id, revision)).rejects.toMatchObject({ status: 409 });
      expect(await stored()).toEqual(first);
    });

    it('updates a stored market under its own code', async () => {
      await model('CyberiaMarket').create({ ...readReal(REAL.markets)[0], revision: 1 });
      const { id, revision } = await reviewedAmethyst(1);
      const { drafts } = await readWorkflow(models, id);
      expect(drafts.find(({ domain }) => domain === 'market')).toMatchObject({ code: 'frontier-exchange', base: 1 });
      await publish(id, revision);
      expect((await drive(id, 'publication')).summary.outcome).toBe('published');
      const markets = await model('CyberiaMarket').find({ code: 'frontier-exchange' }).lean();
      expect(markets.map(({ scope, revision: stored }) => [scope, stored])).toEqual([['instance', 2]]);
    });

    it('marks the workflow stale once an economy it drafts is created after the Final Review, and publishes nothing', async () => {
      await model('CyberiaMarket').create({ ...readReal(REAL.markets)[0], revision: 1 });
      const { id, revision } = await reviewedAmethyst(1);
      await approveReviewOf(id);
      await model('CyberiaEconomy').create({ code: AMETHYST, name: 'Made meanwhile' });
      const message =
        'Live content this workflow depends on changed: Economy amethyst-strata-expansion was created. Reset the workflow: it starts again on the current live state';
      await expect(startPublication(id, revision)).rejects.toMatchObject({ status: 409, message });
      await model('CyberiaEconomy').deleteOne({ code: AMETHYST });
      await expect(startPublication(id, revision)).rejects.toMatchObject({ status: 409, message });
      const view = await readWorkflow(models, id);
      expect(view).toMatchObject({ stage: 'stale', publicationRun: null, finalReviewApproved: true });
      expect(view.stale.changes).toEqual([
        expect.objectContaining({ key: `economy:${AMETHYST}`, expected: null, current: 1 }),
      ]);
      const review = await readFinalReview({ models, id, options, check });
      expect(review.summary.blockers).toEqual([message]);
      expect(review.state).toMatchObject({ status: 'stale', reason: message });
      expect((await model('CyberiaMarket').findOne({ code: 'frontier-exchange' }).lean()).revision).toBe(1);
    });

    it('resumes a publication a moderator stopped after a write from the operation it stopped at, and writes nothing twice', async () => {
      const id = await reviewed();
      const population = await model('CyberiaProceduralPopulation').findOne({ mapCode: 'outpost' }).lean();
      await model('CyberiaProceduralPopulation').collection.updateOne(
        { _id: population._id },
        { $set: { publication: { id: 'p', status: 'completed', commit: { map: { to: 1 } }, history: [] } } },
      );
      await publish(id, 3);
      await drive(id, 'publication', (run) => stepOf(run, 'saga')?.status === 'done');
      await stopSagaRun({ models, id, kind: 'publication', actor });
      const stopped = await drive(id, 'publication');
      expect(stopped.status).toBe('cancelled');
      expect((await readWorkflow(models, id)).publicationState).toBe('recovering');
      await resumeSagaRun({ models, id, kind: 'publication', actor });
      const resumed = await drive(id, 'publication');
      expect(resumed).toMatchObject({ id: stopped.id, summary: { outcome: 'published' } });
      expect(stepOf(resumed, 'saga')).toMatchObject({
        attempts: stepOf(stopped, 'saga').attempts,
        finishedAt: stepOf(stopped, 'saga').finishedAt,
        output: stepOf(stopped, 'saga').output,
      });
      expect((await readWorkflow(models, id)).publicationState).toBe('published');
    });

    it('makes the saga stable while a game server fails its reload, names that process in the runtime, and asks it again on a retry', async () => {
      const id = await reviewed();
      const population = await model('CyberiaProceduralPopulation').findOne({ mapCode: 'outpost' }).lean();
      await model('CyberiaProceduralPopulation').collection.updateOne(
        { _id: population._id },
        { $set: { publication: { id: 'p', status: 'completed', commit: { map: { to: 1 } }, history: [] } } },
      );
      await serve('frontier', 'frontier-a', { version: 'aaaa' });
      await serve('frontier', 'frontier-b', { version: 'aaaa' });
      failing.add('frontier-b');
      await publish(id, 3, { reload: true });
      const run = await drive(id, 'publication');
      expect(run).toMatchObject({ status: 'ready_for_review', summary: { outcome: 'published' } });
      expect(await model('CyberiaSaga').findOne({ code: 'frontier' }).lean()).toMatchObject({
        pending: null,
        stable: { revision: 3, publicationId: run.id },
      });
      const published = await readWorkflow(models, id);
      expect(published).toMatchObject({ stage: 'published', contentStatus: 'published' });
      expect(published.phases[6]).toMatchObject({ id: 'publication', status: 'published' });
      const failed = await readRuntime({ models, id, options });
      expect(failed).toMatchObject({ status: 'partial', convergence: 'reload-failed' });
      expect(failed.worlds[0].processes.map(({ serverId, status }) => [serverId, status])).toEqual([
        ['frontier-a', 'ready'],
        ['frontier-b', 'reload-failed'],
      ]);
      expect(failed.worlds[0].processes[1].reloaded).toMatchObject({ id: `${run.id}:1`, ok: false });

      failing.clear();
      const retried = await reloadRuntime({ models, id, actor, options });
      expect(retried.asked).toEqual([{ serverId: 'frontier-b', instanceCode: 'frontier', id: `${run.id}:2` }]);
      expect((await reloadRuntime({ models, id, actor, options })).asked).toEqual([]);
      await heartbeat();
      expect(await readRuntime({ models, id, options })).toMatchObject({ status: 'ready', convergence: 'reloaded' });
      expect([processes.get('frontier-a').reloads, processes.get('frontier-b').reloads]).toEqual([1, 2]);
      expect((await readWorkflow(models, id)).history[0]).toMatchObject({
        action: 'runtime.reload',
        detail: `frontier-b ${run.id}:2`,
      });
      expect(stepOf(run, 'instances').output.written).toEqual([{ code: 'frontier', from: 1, to: 2 }]);
    });

    it('lists the world the final review lists with no game server, ends published and awaiting boot, and a game server that boots later runs it', async () => {
      const id = await reviewed();
      const population = await model('CyberiaProceduralPopulation').findOne({ mapCode: 'outpost' }).lean();
      await model('CyberiaProceduralPopulation').collection.updateOne(
        { _id: population._id },
        { $set: { publication: { id: 'p', status: 'completed', commit: { map: { to: 1 } }, history: [] } } },
      );
      await expect(approveReviewOf(id, { list: ['elsewhere'] })).rejects.toMatchObject({
        status: 409,
        message: 'The publication lists only the world of the saga, frontier, not elsewhere',
      });
      await publish(id, 3, { list: ['frontier'], reload: true });
      const run = await drive(id, 'publication');
      expect(run.summary).toMatchObject({
        outcome: 'published',
        world: 'frontier',
        listed: true,
        runtime: { status: 'awaiting-boot', requested: 0 },
      });
      expect(stepOf(run, 'listing').output).toEqual({ listed: ['frontier'], kept: [] });
      expect(stepOf(run, 'reload').output).toMatchObject({
        worlds: ['frontier'],
        requested: [],
        status: 'awaiting-boot',
      });
      expect((await model('CyberiaInstance').findOne({ code: 'frontier' }).lean()).status).toBe('published');
      expect(await actions(id, 'publication')).toEqual(expect.arrayContaining(['world.listed', 'saga.stable']));
      expect(await model('CyberiaSaga').findOne({ code: 'frontier' }).lean()).toMatchObject({
        pending: null,
        stable: { revision: 3, publicationId: run.id },
      });
      const waiting = await readRuntime({ models, id, options });
      expect(waiting).toMatchObject({
        status: 'awaiting-boot',
        convergence: 'awaiting-boot',
        content: { status: 'published' },
      });
      expect(waiting.worlds[0]).toMatchObject({
        status: 'awaiting-boot',
        listed: true,
        available: false,
        processes: [],
      });
      expect((await readWorkflow(models, id)).stage).toBe('published');

      await serve('frontier', 'frontier-a');
      const booted = await readRuntime({ models, id, options });
      expect(booted.worlds[0]).toMatchObject({ status: 'ready', convergence: 'reloaded', available: true });
      expect(processes.get('frontier-a').reloads).toBe(0);
    });

    it('holds the verification while an item the client draws resolves to no render, keeps the saga pending, and ends once the item runs a rendered definition', async () => {
      const id = await reviewed();
      const population = await model('CyberiaProceduralPopulation').findOne({ mapCode: 'outpost' }).lean();
      await model('CyberiaProceduralPopulation').collection.updateOne(
        { _id: population._id },
        { $set: { publication: { id: 'p', status: 'completed', commit: { map: { to: 1 } }, history: [] } } },
      );
      // The render job reads as promoted, but the catalog still binds knot to its first definition.
      const item = await model('CyberiaProceduralJobItem').findOne({ targetItemId: 'knot' }).lean();
      await model('CyberiaProceduralJobItem').collection.updateOne({ _id: item._id }, { $set: { status: 'promoted' } });
      await publish(id, 3);
      const held = await drive(id, 'publication');
      expect(held).toMatchObject({ status: 'waiting_for_human', waiting: { stepId: 'verify' } });
      const bound = (await model('CyberiaItemCatalog').findOne({ itemId: 'knot' }).lean()).objectLayerCid;
      expect(held.waiting.reason).toBe(
        `1 item the game client draws resolves to no usable render: knot (unrendered ${bound}). Bind each one to a rendered definition in the Item Catalog, then resume`,
      );
      expect(await actions(id, 'publication')).toContain('content.unrendered');
      expect(await model('CyberiaSaga').findOne({ code: 'frontier' }).lean()).toMatchObject({
        stable: null,
        pending: { workflowId: String(id), publicationId: held.id, revision: 3 },
      });
      expect((await readWorkflow(models, id)).contentStatus).toBe('publishing');
      await expect(fromSeed('moderator-2')).rejects.toMatchObject({
        status: 409,
        message: expect.stringMatching(/has not completed: resume it/),
      });
      await expect(removeWorkflow({ models, id, actor })).rejects.toMatchObject({
        status: 409,
        message: expect.stringMatching(/^Publication .* of this workflow holds saga frontier: resume it/),
      });

      await model('CyberiaItemCatalog').bind('knot', item.candidateCid, { expectedCid: bound, source: 'studio' });
      await resumeSagaRun({ models, id, kind: 'publication', actor });
      expect((await drive(id, 'publication')).summary.outcome).toBe('published');
    });

    it('marks the workflow stale once a reused map changes its placements after the final review, and publishes nothing', async () => {
      await storeLiveOutpost();
      const id = await openWithMap();
      await approved(id);
      await start(id, 'procedural', 3);
      expect((await drive(id, 'procedural')).summary.outcome).toBe('ready');
      await approveReviewOf(id);
      await model('CyberiaMap').updateOne(
        { code: 'outpost' },
        { $push: { entities: UNASSIGNED }, $inc: { revision: 1 } },
      );
      await expect(startPublication(id, 3)).rejects.toMatchObject({
        status: 409,
        message:
          'Live content this workflow depends on changed: Map outpost changed its placements. Reset the workflow: it starts again on the current live state',
      });
      expect(await readWorkflow(models, id)).toMatchObject({ stage: 'stale', publicationRun: null });
    });

    it('publishes a reused map whose name alone changed after the procedural run: its placements are what it validated', async () => {
      await storeLiveOutpost();
      const id = await openWithMap();
      await approved(id);
      await start(id, 'procedural', 3);
      const run = await drive(id, 'procedural');
      expect(stepOf(run, 'visual:outpost').output.target).toMatchObject({
        kind: 'live',
        revision: 1,
        placements: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      });
      await model('CyberiaMap').updateOne(
        { code: 'outpost' },
        { $set: { name: 'Renamed outpost' }, $inc: { revision: 1 } },
      );
      await publish(id, 3);
      const published = await drive(id, 'publication');
      expect(published.summary.outcome).toBe('published');
      expect(await model('CyberiaMap').findOne({ code: 'outpost' }).lean()).toMatchObject({ name: 'Outpost' });
    });

    it('refuses to publish a candidate whose render changed after its readiness check', async () => {
      const id = await reviewed();
      await approveReviewOf(id);
      const replaced = await storeItem('knot', { type: 'weapon', context: options });
      await model('CyberiaProceduralJobItem').collection.updateOne(
        { targetItemId: 'knot' },
        { $set: { candidateCid: replaced } },
      );
      await startPublication(id, 3);
      expect(await drive(id, 'publication')).toMatchObject({
        status: 'failed',
        error: { message: 'The candidate changed after its readiness check: reset the workflow' },
      });
      expect(await model('CyberiaQuest').countDocuments({})).toBe(0);
    });

    it('shows the approval as no longer holding once another moderator binds an item of the binding plan, and publishes nothing', async () => {
      const id = await reviewed();
      await approveReviewOf(id);
      const approvedRead = await readFinalReview({ models, id, options, check });
      expect(approvedRead.state).toEqual({ status: 'approved', reason: '' });
      expect(approvedRead.operations.digest).toBe((await readWorkflow(models, id)).reviewApproval.plan);
      const knot = approvedRead.plan.bindings.find(({ itemId }) => itemId === 'knot');
      const other = await storeItem('knot', { type: 'weapon', context: options });
      await bindItem({
        models: proceduralModels(options),
        itemId: 'knot',
        objectLayerCid: other,
        expectedCid: knot.previous || null,
        source: 'content',
        options,
      });
      const read = await readFinalReview({ models, id, options, check });
      expect(read.plan.bindings).toContainEqual({ ...knot, previous: other });
      expect(read.state).toMatchObject({ status: 'stale', reason: expect.stringMatching(/reset the workflow$/) });
      expect((await readWorkflow(models, id)).stale.changes).toEqual([
        expect.objectContaining({ key: 'review:approval', kind: 'review' }),
      ]);
      await expect(startPublication(id, 3)).rejects.toMatchObject({
        status: 409,
        message: expect.stringMatching(
          /^Live content this workflow depends on changed: The approved Final Review no longer holds/,
        ),
      });
      expect(await model('CyberiaQuest').countDocuments({})).toBe(0);
      expect((await model('CyberiaItemCatalog').findOne({ itemId: 'knot' }).lean()).objectLayerCid).toBe(other);
    });

    it('holds a map publication the Procedural Engine refused with its reason, never asks again on its own, and asks once more on resume', async () => {
      const id = await reviewed();
      await publish(id, 3);
      const requestedOf = (run) => stepOf(run, 'population:outpost')?.output?.requested;
      const asked = await drive(id, 'publication', (run) => Boolean(requestedOf(run)));
      const Population = model('CyberiaProceduralPopulation');
      const population = await Population.findOne({ mapCode: 'outpost' }).lean();
      expect(population.publication).toMatchObject({ id: requestedOf(asked), status: 'queued' });
      const reason =
        'Map outpost is at revision 2; the draft starts from revision 1. Review the live map and rebase the draft';
      await Population.collection.updateOne(
        { _id: population._id },
        {
          $set: {
            'publication.status': 'preflight_failed',
            'publication.error': { phase: 'preflight', message: reason, problems: [reason] },
          },
        },
      );
      const held = await drive(id, 'publication');
      expect(held.status).toBe('waiting_for_human');
      const step = stepOf(held, 'population:outpost');
      expect(step).toMatchObject({
        status: 'blocked',
        output: { status: 'preflight_failed', requested: '' },
        error: { category: 'discrepancy', link: { view: 'procedural', populationId: String(population._id) } },
      });
      expect(step.findings.at(-1).message).toBe(
        `The Procedural Engine refused map outpost after the preflight passed it: ${reason}. Repair it in the Procedural Engine, then resume: the publication asks again`,
      );
      expect((await Population.findById(population._id).lean()).publication.id).toBe(requestedOf(asked));
      expect((await actions(id, 'publication')).filter((action) => action === 'population.publishing')).toHaveLength(1);

      await resumeSagaRun({ models, id, kind: 'publication', actor });
      const again = await drive(id, 'publication', (run) => Boolean(requestedOf(run)));
      expect(requestedOf(again)).not.toBe(requestedOf(asked));
      expect((await Population.findById(population._id).lean()).publication).toMatchObject({
        id: requestedOf(again),
        status: 'queued',
      });
    });

    it('moves the draft across the map revision its own saga import made, so the population publishes what it reviewed', async () => {
      await model('CyberiaMap').create({
        code: 'outpost',
        name: 'Old outpost',
        ...MAP_GRID,
        entities: placed().slice(0, 1),
      });
      const id = await openWithMap();
      await approved(id);
      await start(id, 'procedural', 3);
      await drive(id, 'procedural', (run) => Boolean(stepOf(run, 'visual:outpost')?.output?.runId));
      const population = await endPopulation('outpost', 'ready');
      expect((await drive(id, 'procedural')).summary.outcome).toBe('ready');
      expect((await model('CyberiaProceduralPopulation').findById(population._id).lean()).draft.baseRevision).toBe(1);
      await publish(id, 3);
      const run = await drive(id, 'publication', (current) =>
        Boolean(stepOf(current, 'population:outpost')?.output?.requested),
      );
      expect(stepOf(run, 'saga').output.moved).toEqual([{ code: 'outpost', from: 1, to: 2 }]);
      const map = await model('CyberiaMap').findOne({ code: 'outpost' }).lean();
      expect(map).toMatchObject({ name: 'Outpost', revision: 2, gridX: MAP_GRID.gridX });
      expect(map.entities).toHaveLength(1);
      const followed = await model('CyberiaProceduralPopulation').findById(population._id).lean();
      expect(followed.draft).toMatchObject({ baseRevision: 2, revision: 1 });
      expect(followed.revision).toBe(population.revision);
      expect(await actions(id, 'publication')).toContain('population.rebased');
      const { problems } = await preflight(populationModels(options), followed, options);
      expect(problems.filter((problem) => problem.includes('is at revision'))).toEqual([]);
    });

    /**
     * A publication whose saga step is done, with the first kept target of the outpost population and
     * the binding move the saga import made of its item, as the preflight recorded it.
     */
    const importMovedKeptBinding = async () => {
      const id = await reviewed();
      await publish(id, 3);
      await drive(id, 'publication', (run) => stepOf(run, 'saga')?.status === 'done');
      const Population = model('CyberiaProceduralPopulation');
      const population = await Population.findOne({ mapCode: 'outpost', cancelledAt: null }).lean();
      const kept = population.targets.find(({ resolution, observed }) => resolution === 'keep' && observed);
      expect(kept).toBeDefined();
      const to = await storeItem(kept.itemId, { context: options });
      await bindItem({
        models: proceduralModels(options),
        itemId: kept.itemId,
        objectLayerCid: to,
        expectedCid: kept.observed.cid,
        source: 'content',
        options,
      });
      const move = { itemId: kept.itemId, from: kept.observed.cid, to };
      await models.CyberiaSagaWorkflow.updateOne(
        { _id: id },
        { $push: { 'publicationRun.steps.0.output.import.bindings': move } },
      );
      return { id, population, kept, move };
    };

    it('follows a binding its own saga import moved for an item a map population keeps, and asks for the map publication', async () => {
      const { id, population, kept, move } = await importMovedKeptBinding();
      const run = await drive(id, 'publication', (current) =>
        Boolean(stepOf(current, 'population:outpost')?.output?.requested),
      );
      expect(stepOf(run, 'preflight').output.import).toMatchObject({
        entries: expect.arrayContaining([expect.objectContaining({ key: 'conf:frontier' })]),
        bindings: expect.arrayContaining([move]),
      });
      expect(stepOf(run, 'population:outpost').operation.expected).toMatchObject({
        populationId: String(population._id),
        revision: population.revision,
      });
      expect(await actions(id, 'publication')).toContain('population.bindings_followed');
      const followed = await model('CyberiaProceduralPopulation').findById(population._id).lean();
      expect(followed.revision).toBe(population.revision);
      expect(followed.targets.find(({ itemId }) => itemId === kept.itemId)).toMatchObject({
        cid: move.to,
        observed: { cid: move.to, bindingRevision: kept.observed.bindingRevision + 1 },
      });
      expect(followed.publication).toMatchObject({
        status: 'queued',
        reload: false,
        acknowledged: population.targets.map(({ itemId }) => itemId),
      });
    });

    it('stops a map publication as recovery required when another writer binds a kept item after the approved plan', async () => {
      const { id, population, kept, move } = await importMovedKeptBinding();
      const other = await storeItem(kept.itemId, { type: 'weapon', context: options });
      await bindItem({
        models: proceduralModels(options),
        itemId: kept.itemId,
        objectLayerCid: other,
        expectedCid: move.to,
        source: 'studio',
        options,
      });
      const held = await drive(id, 'publication');
      expect(held.status).toBe('waiting_for_human');
      const step = stepOf(held, 'population:outpost');
      expect(step).toMatchObject({ status: 'blocked', error: { category: 'precondition', retryable: false } });
      expect(step.findings.at(-1).message).toBe(
        `Another writer bound ${kept.itemId} after the approved plan: ${kept.itemId} keeps ${kept.observed.cid} at binding revision ${kept.observed.bindingRevision}, the catalog binds ${other} at revision ${kept.observed.bindingRevision + 2}. Nothing writes over the change: reset the workflow`,
      );
      const stored = await model('CyberiaProceduralPopulation').findById(population._id).lean();
      expect(stored.publication).toBe(null);
      expect(stepOf(held, 'saga').status).toBe('done');
    });

    it('refuses an undecided map population at the procedural approval and at the Final Review, before any write', async () => {
      const id = await reviewed();
      const Population = model('CyberiaProceduralPopulation');
      const population = await Population.findOne({ mapCode: 'outpost', cancelledAt: null }).lean();
      const [target] = population.targets;
      const undecide = (resolution) =>
        Population.collection.updateOne(
          { _id: population._id, 'targets.itemId': target.itemId },
          { $set: { 'targets.$.resolution': resolution, 'targets.$.definitionCid': '' } },
        );
      await undecide('author');
      const decide = `Keep the current artwork, select new artwork, author it by hand or remove: ${target.itemId}`;
      await expect(approveProceduralOf(id)).rejects.toMatchObject({
        status: 409,
        message: `The map population of outpost cannot publish: ${decide}`,
      });
      await undecide(target.resolution);
      await approveTopologyOf(id);
      await undecide('author');
      const read = await readFinalReview({ models, id, options, check });
      expect(read.summary.blockers).toContain(
        `The map population of outpost cannot publish: ${decide}. Reset the workflow`,
      );
      await expect(
        approveFinalReview({ models, id, body: { review: read.review, impact: read.impact }, actor, options, check }),
      ).rejects.toMatchObject({ status: 409 });
      expect((await readWorkflow(models, id)).reviewApproval).toBe(null);
      expect(await model('CyberiaQuest').countDocuments({})).toBe(0);
    });

    it('names a map population edited after the procedural run in its review, and refuses its approval', async () => {
      const changed =
        'The map population of outpost changed after the procedural run: run it again, it keeps the change and checks it';
      const id = await reviewed();
      const { runId, snapshot } = await readProceduralReview({ models, id, options, check });
      await model('CyberiaProceduralPopulation').collection.updateOne(
        { mapCode: 'outpost' },
        { $inc: { revision: 1, 'draft.revision': 1 } },
      );
      const edited = await readProceduralReview({ models, id, options, check });
      expect(edited).toMatchObject({ approved: false, locked: '', edited: [{ code: 'outpost', message: changed }] });
      await expect(
        approveProcedural({ models, id, body: { runId, snapshot }, actor, options, check }),
      ).rejects.toMatchObject({ status: 409, message: changed });
    });

    it('names a map population edited outside the Saga Engine after the approvals, and refuses to publish it', async () => {
      const changed = 'The map population of outpost changed after the procedural approval: reset the workflow';
      const id = await reviewed();
      await approveReviewOf(id);
      await model('CyberiaProceduralPopulation').collection.updateOne(
        { mapCode: 'outpost' },
        { $inc: { revision: 1, 'draft.revision': 1 } },
      );
      const edited = await readProceduralReview({ models, id, options, check });
      expect(edited).toMatchObject({ approved: true, edited: [{ code: 'outpost', message: changed }] });
      await startPublication(id, 3);
      expect(await drive(id, 'publication')).toMatchObject({ status: 'failed', error: { message: changed } });
    });

    it('previews a reset, supersedes the open population the run made, keeps its drafts, and starts the next run fresh', async () => {
      const id = await reviewed();
      const Population = model('CyberiaProceduralPopulation');
      const population = await Population.findOne({ mapCode: 'outpost' }).lean();
      const impact = await sagaResetImpact({ models, id, kind: 'procedural', options });
      expect(impact).toEqual({
        run: expect.objectContaining({ status: 'ready_for_review', revision: 3 }),
        working: false,
        generation: null,
        candidate: null,
        populations: [
          {
            populationId: String(population._id),
            mapCode: 'outpost',
            status: 'open',
            superseded: true,
            reason: 'The run made it: its own run stops, it is cancelled, and its drafts stay as history',
          },
        ],
      });
      await resetSagaRun({ models, id, kind: 'procedural', actor, options });
      const superseded = await Population.findById(population._id).lean();
      expect(superseded.cancelledAt).toBeInstanceOf(Date);
      expect(superseded.draft.entities).toEqual(population.draft.entities);
      expect(await sagaResetImpact({ models, id, kind: 'procedural', options })).toBe(null);
      expect(await resetSagaRun({ models, id, kind: 'procedural', actor, options })).toBe(null);

      await start(id, 'procedural', 3);
      const next = await drive(id, 'procedural', (run) => Boolean(stepOf(run, 'visual:outpost')?.output?.populationId));
      expect(stepOf(next, 'visual:outpost').output.populationId).not.toBe(String(population._id));
      expect(await Population.countDocuments({ cancelledAt: null })).toBe(1);
    });

    it('keeps a population a moderator made through a reset', async () => {
      const id = await reviewed();
      const Population = model('CyberiaProceduralPopulation');
      await Population.collection.updateOne({ mapCode: 'outpost' }, { $set: { createdBy: actor } });
      expect((await sagaResetImpact({ models, id, kind: 'procedural', options })).populations).toEqual([
        expect.objectContaining({ superseded: false, reason: 'A moderator made it: their work stays' }),
      ]);
      await resetSagaRun({ models, id, kind: 'procedural', actor, options });
      expect((await Population.findOne({ mapCode: 'outpost' }).lean()).cancelledAt).toBe(null);
    });

    it('resets each run and removes the workflow without deleting a map, item, population or published record', async () => {
      const id = await reviewed();
      await resetSagaRun({ models, id, kind: 'procedural', actor, options });
      await resetSagaRun({ models, id, kind: 'metadata', actor, options });
      const workflow = await readWorkflow(models, id);
      expect(workflow).toMatchObject({ metadataRun: null, proceduralRun: null, approved: true });
      expect(workflow.history.slice(0, 2).map(({ action }) => action)).toEqual(['run.reset', 'run.reset']);
      const counts = async () =>
        Promise.all(
          ['CyberiaItemCatalog', 'ObjectLayer', 'CyberiaProceduralPopulation', 'CyberiaProceduralJob'].map((name) =>
            model(name).countDocuments({}),
          ),
        );
      const before = await counts();
      expect(before.every((count) => count > 0)).toBe(true);
      await removeWorkflow({ models, id, actor });
      expect(await counts()).toEqual(before);
      expect(await models.CyberiaSagaWorkflow.countDocuments({})).toBe(0);
    });
  });
});
