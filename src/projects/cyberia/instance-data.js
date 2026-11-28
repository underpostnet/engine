/**
 * Shared Cyberia instance world-load / boot data assembly.
 *
 * Single source of truth for the payloads the simulation server needs to boot
 * and hot-reload an instance: the full world (instance + maps + object layers +
 * simulation config + actions/quests), single map / object-layer lookups, and
 * the object-layer manifest.
 *
 * Both boot transports adapt this module, so they stay equivalent:
 *  - gRPC `CyberiaDataService` (src/grpc/cyberia/grpc-server.js), primary.
 *  - REST `/api/v1/cyberia-instance/boot/*`, fallback when gRPC is off.
 *
 * @module src/projects/cyberia/instance-data.js
 */

import crypto from 'crypto';
import { DataBaseProviderService } from '../../db/database-provider.js';
import {
  collectEconomyItemIds,
  collectInstanceItemIds,
  collectSummonedItemIds,
  selectInstanceSkills,
  skillDefect,
} from '../../api/cyberia-instance/cyberia-instance-items.js';
import {
  findGlobalDefaults,
  runtimeEntityDefaults,
} from '../../api/cyberia-entity-type-default/cyberia-entity-type-default.service.js';
import { loggerFactory } from '../../server/ops/logger.js';
import { resolveMapOwner } from './instance/map-registry.js';
import { playerSpawnConfig } from './instance/entry-spawn.js';
import { domainOrigin } from '../../server/domain/domain-client.js';
import { resolveLedgerBindings } from '../../server/domain/object-layer-resolver.js';
import { findAllBoundDefinitions, findBoundDefinition, findBoundDefinitions } from './catalog/object-layer-catalog.js';
import {
  CYBERIA_INSTANCE_CONF_DEFAULTS as FALLBACK_CONFIG_DEFAULTS,
  resolveProgressionRules,
  resolveEntityInventory,
} from '../../api/cyberia-server-defaults/cyberia-server-defaults.js';
import { compileEconomySnapshot, confEconomyCode, defaultEconomySnapshot } from './economy/economy-policy.js';
import { worldMarkets } from './economy/market-profile.js';
import {
  ENTITY_TYPES,
  skillSummonedItemId,
  validateStats,
  validateEntityLevel,
  validateRespawnDuration,
  WALLET_ITEM_ID,
  walletIdentityProblem,
} from '../../client/components/cyberia/SharedDefaultsCyberia.js';
import { contentArtifact, servedContentArtifact } from './content/content-artifact.js';
import { buildCyberiaMmoInstanceEnv } from './content/release-content.js';
import { gameOriginEnv } from './runtime/game-origins.js';
import { ssrData } from './instance/public-worlds.js';

const logger = loggerFactory(import.meta);

/**
 * Resolves the mongoose model bag for a DB context: the content it serves.
 * @param {{host?: string, path?: string}|string} context - An API context, a host path
 *   or a resolved `${host}${path}` key (the gRPC dbKey form).
 */
function getInstanceModels(context) {
  return DataBaseProviderService.servedModels(context);
}

// The wire still carries inventory rows; the model no longer stores them. `defaultObjectLayers`
// is derived here, once, from the discriminator lists — see resolveEntityInventory().
function normalizeEntityDefault(entityDefault = {}, canonical = {}, itemTypes) {
  const normalized = {
    entityType: entityDefault.entityType ?? canonical.entityType ?? '',
    liveItemIds: [...(entityDefault.liveItemIds ?? canonical.liveItemIds ?? [])],
    deadItemIds: [...(entityDefault.deadItemIds ?? canonical.deadItemIds ?? [])],
    dropItemIds: [...(entityDefault.dropItemIds ?? canonical.dropItemIds ?? [])],
    inventoryItemsIds: [...(entityDefault.inventoryItemsIds ?? canonical.inventoryItemsIds ?? [])],
    overrideItemsIdsState: [
      ...(entityDefault.overrideItemsIdsState ?? canonical.overrideItemsIdsState ?? []),
    ],
    behavior: entityDefault.behavior ?? canonical.behavior ?? '',
  };
  return { ...normalized, defaultObjectLayers: resolveEntityInventory(normalized, { itemTypes }) };
}

// Map CyberiaSkill documents to the proto skillConfig shape. The collection is the authoritative
// source and carries the full metadata (skillId, summonedEntityItemId, name, description); the wire message
// is built from the subset this instance runs, which nothing persists. A logic that summons its
// trigger item stores no summon, so the summon is resolved here.
function skillDocsToConfig(skillDocs = []) {
  return skillDocs
    .filter((d) => d && d.triggerItemId)
    .map((d) => ({
      triggerItemId: d.triggerItemId,
      skills: (d.skills || []).map((sk) => ({
        skillId: sk.skillId,
        logicEventId: sk.logicEventId || '',
        name: sk.name || '',
        description: sk.description || '',
        summonedEntityItemId: skillSummonedItemId(sk, d.triggerItemId) || '',
      })),
    }));
}

// Every skill definition the deployment knows. Which of them an instance runs is decided by
// selectInstanceSkills against that instance's own content. Returns [] when the model is not
// loaded (api not mounted), so callers fall back to the foundation skills.
async function loadSkillDocs(models) {
  if (!models.CyberiaSkill) return [];
  return await models.CyberiaSkill.find({}).lean();
}

// The skill documents that can run. A defective one is left out and reported, never sent.
function runnableSkills(skillDocs) {
  return skillDocs.filter((doc) => {
    const defect = skillDefect(doc);
    if (defect) logger.warn(`The skill of "${doc?.triggerItemId}" is left out: ${defect}`);
    return !defect;
  });
}

// Map CyberiaEntityTypeDefault docs to the wire entityDefaults shape. Lookup is
// by liveItemIds membership, so each variant travels as its own entry.
function entityTypeDefaultDocsToConfig(docs = []) {
  return docs
    .filter((d) => d && d.entityType)
    .map((d) => ({
      entityType: d.entityType,
      liveItemIds: [...(d.liveItemIds || [])],
      deadItemIds: [...(d.deadItemIds || [])],
      dropItemIds: [...(d.dropItemIds || [])],
      inventoryItemsIds: [...(d.inventoryItemsIds || [])],
      overrideItemsIdsState: [...(d.overrideItemsIdsState || [])],
      behavior: d.behavior || '',
    }));
}

// Load the entity-type defaults THIS instance references. The conf names them by _id, so a
// document reaches a world only when that world points at it — never because another instance
// happens to share an item id with it, which is what used to drag foreign wiring into a build.
async function loadEntityTypeDefaultDocs(models, conf) {
  if (!models.CyberiaEntityTypeDefault) return [];
  const ids = (conf?.entityDefaults || []).map((id) => String(id?._id ?? id)).filter(Boolean);
  if (ids.length === 0) return [];
  const docs = await models.CyberiaEntityTypeDefault.find({ _id: { $in: ids } }).lean();
  const byId = new Map(docs.map((doc) => [String(doc._id), doc]));
  return ids.filter((id) => byId.has(id)).map((id) => byId.get(id));
}

// The instance rows, the baseline and the global rows in runtime order. `itemTypes` lets the
// equipment rules settle a contested slot; without it every row keeps the state its list derives.
function mergeEntityDefaults(entityDefaults = [], itemTypes, baseline = contentArtifact().baseline, global = []) {
  return runtimeEntityDefaults({ instance: entityDefaults, baseline, global }).map(({ row, source }) =>
    normalizeEntityDefault(row, source === 'baseline' ? row : {}, itemTypes),
  );
}

/** itemId → item type, read from the ObjectLayer documents a world already loads for its atlases. */
function itemTypesOf(objectLayerDocs = []) {
  const types = {};
  for (const doc of objectLayerDocs) {
    const item = doc?.data?.item;
    if (item?.id && item?.type) types[item.id] = item.type;
  }
  return types;
}

// ── Mongoose doc → wire message converters (proto camelCase shapes) ────────

// The wire's `ledger` is the ItemLedger binding of the definition, a projection Cyberia reads;
// the document stores none of it.
function toObjectLayerMsg(doc, binding = null) {
  const d = doc.data || {};
  const item = d.item || {};
  const render = d.render || {};
  return {
    stats: validateStats(d.stats),
    item: {
      id: item.id || '',
      type: item.type || '',
      description: item.description || '',
      activable: !!item.activable,
    },
    ledger: binding
      ? {
          standard: binding.standard || 'ERC1155',
          chainId: Number(binding.chainId) || 0,
          contractAddress: binding.contractAddress || '',
          tokenId: binding.tokenId || '',
        }
      : { standard: '', chainId: 0, contractAddress: '', tokenId: '' },
    render: {
      cid: render.cid || '',
      metadataCid: render.metadataCid || '',
    },
    cid: doc.cid || '',
  };
}

/**
 * ItemLedger bindings of the given definitions, keyed by cid. The ItemLedger host reads its
 * own projection; any other deployment asks the ItemLedger API. A ledger that cannot be
 * reached serves every definition as unregistered: play never waits on the ledger.
 * @param {object} models - Instance models, see {@link getInstanceModels}.
 * @param {object[]} docs - ObjectLayer documents.
 * @returns {Promise<Map<string, object>>}
 */
async function fetchLedgerBindings(models, docs = []) {
  const bindings = new Map();
  const cids = [...new Set(docs.map((doc) => doc?.cid).filter(Boolean))];
  if (cids.length === 0) return bindings;
  if (models.ItemLedger) {
    const rows = await models.ItemLedger.find({ objectLayerCid: { $in: cids } })
      .sort({ chainId: 1, contractAddress: 1 })
      .lean();
    for (const row of rows) if (!bindings.has(row.objectLayerCid)) bindings.set(row.objectLayerCid, row);
    return bindings;
  }
  if (!domainOrigin('item-ledger')) return bindings;
  await Promise.all(
    cids.map(async (cid) => {
      try {
        const [row] = await resolveLedgerBindings(cid);
        if (row) bindings.set(cid, row);
      } catch (error) {
        logger.warn(`ItemLedger unavailable for ${cid}: ${error.message}`);
      }
    }),
  );
  return bindings;
}

/** Wire messages of definitions with their ItemLedger bindings. */
async function toObjectLayerMsgs(models, docs) {
  const bindings = await fetchLedgerBindings(models, docs);
  return docs.map((doc) => toObjectLayerMsg(doc, bindings.get(doc.cid) || null));
}

/**
 * Parse a CSS rgba() colour string into {r, g, b, a} integer components.
 * Returns {r:0, g:0, b:0, a:0} (transparent) when the string is absent or malformed.
 */
function parseRgba(str) {
  if (!str) return { r: 0, g: 0, b: 0, a: 0 };
  const m = str.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+))?\s*\)/);
  if (!m) return { r: 0, g: 0, b: 0, a: 0 };
  // CSS alpha is 0-1 float; the wire format uses 0-255 int.
  const cssAlpha = m[4] !== undefined ? parseFloat(m[4]) : 1;
  return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: Math.round(cssAlpha * 255) };
}

function toEntityMsg(ent) {
  const rgba = parseRgba(ent.color);
  return {
    entityType: ent.entityType || 'floor',
    level: ent.level === undefined ? 0 : validateEntityLevel(ent.level),
    respawnDurationMs: ent.respawnDurationMs === undefined ? 0 : validateRespawnDuration(ent.respawnDurationMs),
    initCellX: ent.initCellX || 0,
    initCellY: ent.initCellY || 0,
    dimX: ent.dimX || 1,
    dimY: ent.dimY || 1,
    color: ent.color || '',
    objectLayerItemIds: ent.objectLayerItemIds || [],
    spawnRadius: ent.spawnRadius || 0,
    aggroRange: ent.aggroRange || 0,
    maxLife: ent.maxLife || 0,
    lifeRegen: ent.lifeRegen || 0,
    portalSubtype: ent.portalSubtype || '',
    colorR: rgba.r,
    colorG: rgba.g,
    colorB: rgba.b,
    colorA: rgba.a,
  };
}

function toMapMsg(doc) {
  return {
    mongoId: String(doc._id),
    code: doc.code || '',
    name: doc.name || '',
    gridX: doc.gridX || 16,
    gridY: doc.gridY || 16,
    cellWidth: doc.cellWidth || 32,
    cellHeight: doc.cellHeight || 32,
    entities: (doc.entities || []).map(toEntityMsg),
  };
}

function toInstanceMsg(doc) {
  return {
    mongoId: String(doc._id),
    code: doc.code || '',
    name: doc.name || '',
    description: doc.description || '',
    tags: doc.tags || [],
    mapCodes: doc.cyberiaMapCodes || [],
    portals: (doc.portals || []).map((p) => ({
      sourceMapCode: p.sourceMapCode || '',
      sourceCellX: p.sourceCellX || 0,
      sourceCellY: p.sourceCellY || 0,
      targetMapCode: p.targetMapCode || '',
      targetCellX: p.targetCellX || 0,
      targetCellY: p.targetCellY || 0,
      portalMode: p.portalMode || 'inter-portal',
    })),
    topologyMode: doc.topologyMode || 'hybrid',
    seed: doc.seed || '',
    playerSpawn: playerSpawnConfig(doc),
  };
}

const toCraftItemMsg = (i) => ({ itemId: i.itemId || '', qty: i.qty ?? 1 });

// CyberiaAction → CyberiaActionMessage (proto camelCase fields).
function toActionMsg(a) {
  return {
    code: a.code || '',
    label: a.label || '',
    sourceMapCode: a.sourceMapCode || '',
    sourceCellX: a.sourceCellX || 0,
    sourceCellY: a.sourceCellY || 0,
    dialogCode: a.dialogCode || '',
    questDialogueCodes: (a.questDialogueCodes || []).map((qd) => ({
      questCode: qd.questCode || '',
      dialogCode: qd.dialogCode || '',
    })),
    shopItems: (a.shopItems || []).map((si) => ({
      itemId: si.itemId || '',
      priceItemId: si.priceItemId || 'coin',
      priceQty: si.priceQty ?? 1,
    })),
    craftRecipes: (a.craftRecipes || []).map((r) => ({
      outputItems: (r.outputItems || []).map(toCraftItemMsg),
      ingredients: (r.ingredients || []).map(toCraftItemMsg),
      craftTimeMs: r.craftTimeMs ?? 0,
      ...(Number.isInteger(r.fee) ? { fee: r.fee } : {}),
    })),
    storageSlots: a.storageSlots ?? 0,
    buybackItems: a.buybackItems || [],
    burnItems: a.burnItems || [],
    market: {
      marketCode: a.market?.marketCode || '',
      selection: a.market?.selection || 'policy',
      itemIds: a.market?.itemIds || [],
      listingModes: a.market?.listingModes || [],
    },
  };
}

// CyberiaQuest → CyberiaQuestMessage.
function toQuestMsg(q) {
  return {
    code: q.code || '',
    title: q.title || '',
    description: q.description || '',
    unlocksQuestCodes: q.unlocksQuestCodes || [],
    prerequisiteCodes: q.prerequisiteCodes || [],
    sourceMapCode: q.sourceMapCode || '',
    sourceCellX: q.sourceCellX || 0,
    sourceCellY: q.sourceCellY || 0,
    steps: (q.steps || []).map((s) => ({
      id: s.id || '',
      description: s.description || '',
      objectives: (s.objectives || []).map((o) => ({
        type: o.type || '',
        itemId: o.itemId || '',
        quantity: o.quantity || 1,
      })),
    })),
    rewards: (q.rewards || []).map((r) => ({
      itemId: r.itemId || '',
      quantity: r.quantity || 1,
    })),
  };
}

/**
 * Converts a CyberiaInstanceConf Mongoose document (or plain object) into
 * a complete InstanceConfig message.
 * Any field that is null/undefined in `gc` falls back to FALLBACK_CONFIG_DEFAULTS,
 * so partial DB documents always produce a fully playable config.
 */
// A chance is a fraction of one. Anything else a conf carries is not a chance and resolves to
// the default, the same way a partial progression curve inherits its missing fields.
const chanceOf = (value, fallback) => (Number.isFinite(value) && value >= 0 && value <= 1 ? value : fallback);

function toInstanceConfig(gc, baseline) {
  const fb = FALLBACK_CONFIG_DEFAULTS;
  if (!gc) return buildFallbackConfig();

  // STRICT BOUNDARY: this config is simulation only. Presentation values
  // (palette, camera tunings, screen factors, devUi, interpolationMs,
  // status-icon visuals, entityDefaults[].colorKey, cellSize, defaultObj*)
  // reach the client through /api/v1/cyberia-client-hints, never a boot transport.

  // The conf carries references, not documents: the caller resolves them and overwrites this
  // with the result. The foundation baseline alone is the correct answer for a world that
  // references none; a caller with a baseline of its own passes it.
  const entityDefaults = mergeEntityDefaults([], undefined, baseline);

  return {
    tickRate: gc.tickRate ?? fb.tickRate,
    aoiRadius: gc.aoiRadius ?? fb.aoiRadius,
    portalHoldTimeMs: gc.portalHoldTimeMs ?? fb.portalHoldTimeMs,
    portalSpawnRadius: gc.portalSpawnRadius ?? fb.portalSpawnRadius,
    entityBaseSpeed: gc.entityBaseSpeed ?? fb.entityBaseSpeed,
    entityBaseMaxLife: gc.entityBaseMaxLife ?? fb.entityBaseMaxLife,
    entityBaseActionCooldownMs: gc.entityBaseActionCooldownMs ?? fb.entityBaseActionCooldownMs,
    entityBaseMinActionCooldownMs: gc.entityBaseMinActionCooldownMs ?? fb.entityBaseMinActionCooldownMs,
    botAggroRange: gc.botAggroRange ?? fb.botAggroRange,
    defaultPlayerWidth: gc.defaultPlayerWidth ?? fb.defaultPlayerWidth,
    defaultPlayerHeight: gc.defaultPlayerHeight ?? fb.defaultPlayerHeight,
    playerBaseSpeed: gc.playerBaseSpeed ?? fb.playerBaseSpeed,
    playerBaseLifeRegenMin: gc.playerBaseLifeRegenMin ?? fb.playerBaseLifeRegenMin,
    playerBaseLifeRegenMax: gc.playerBaseLifeRegenMax ?? fb.playerBaseLifeRegenMax,
    progressionRules: resolveProgressionRules(gc.progressionRules),
    maxActiveLayers: gc.maxActiveLayers ?? fb.maxActiveLayers,
    initialLifeFraction: gc.initialLifeFraction ?? fb.initialLifeFraction,
    collisionLifeLoss: gc.collisionLifeLoss ?? fb.collisionLifeLoss,
    // Filled in by the caller with the snapshot of the economy the conf names.
    economyRules: defaultEconomySnapshot(),
    lifeRegenChance: chanceOf(gc.lifeRegenChance, fb.lifeRegenChance),
    maxChance: chanceOf(gc.maxChance, fb.maxChance),
    entityDefaults,
    // Filled in by the caller from the skills this world's own content triggers; a conf stores
    // none, so there is nothing here to fall back to.
    skillConfig: [],
    skillRules: {
      projectileSpawnChance: chanceOf(gc.skillRules?.projectileSpawnChance, fb.skillRules.projectileSpawnChance),
      projectileLifetimeMs: gc.skillRules?.projectileLifetimeMs ?? fb.skillRules.projectileLifetimeMs,
      projectileWidth: gc.skillRules?.projectileWidth ?? fb.skillRules.projectileWidth,
      projectileHeight: gc.skillRules?.projectileHeight ?? fb.skillRules.projectileHeight,
      projectileSpeedMultiplier: gc.skillRules?.projectileSpeedMultiplier ?? fb.skillRules.projectileSpeedMultiplier,
      doppelgangerSpawnChance: chanceOf(gc.skillRules?.doppelgangerSpawnChance, fb.skillRules.doppelgangerSpawnChance),
      doppelgangerLifetimeMs: gc.skillRules?.doppelgangerLifetimeMs ?? fb.skillRules.doppelgangerLifetimeMs,
      doppelgangerSpawnRadius: gc.skillRules?.doppelgangerSpawnRadius ?? fb.skillRules.doppelgangerSpawnRadius,
      doppelgangerInitialLifeFraction:
        gc.skillRules?.doppelgangerInitialLifeFraction ?? fb.skillRules.doppelgangerInitialLifeFraction,
    },
    // Equipment rules — activation constraints (nested EquipmentRules message).
    equipmentRules: {
      activeItemTypes: gc.equipmentRules?.activeItemTypes ?? fb.equipmentRules.activeItemTypes,
      onePerType: gc.equipmentRules?.onePerType ?? fb.equipmentRules.onePerType,
      requireSkin: gc.equipmentRules?.requireSkin ?? fb.equipmentRules.requireSkin,
    },
  };
}

/**
 * Builds a minimal InstanceConfig with playable defaults.
 * Derived from CYBERIA_INSTANCE_CONF_DEFAULTS (shared with the Mongoose model).
 * Used when the requested instance does not exist in the database.
 */
function buildFallbackConfig() {
  const { economyCode, ...config } = JSON.parse(JSON.stringify(FALLBACK_CONFIG_DEFAULTS));
  return { ...config, economyRules: defaultEconomySnapshot() };
}

// ═══════════════════════════════════════════════════════════════════
// Transport-agnostic fetchers — one per CyberiaDataService RPC
// ═══════════════════════════════════════════════════════════════════

/** Ping payload (RPC: ping). */
const pingData = () => ({ serverTimeMs: Date.now() });

/** Mongo filter for object-layer batch queries (RPC: getObjectLayerBatch). */
const objectLayerQueryFilter = (itemTypeFilter) => (itemTypeFilter ? { 'data.item.type': itemTypeFilter } : {});

/** All ObjectLayers, optionally filtered by item type (RPC: getObjectLayerBatch). */
async function fetchObjectLayerBatch(models, itemTypeFilter) {
  const docs = await findAllBoundDefinitions(models, objectLayerQueryFilter(itemTypeFilter));
  return await toObjectLayerMsgs(models, docs);
}

/** The definition bound to an item label, null when unbound (RPC: getObjectLayer). */
async function fetchObjectLayer(models, itemId) {
  const doc = await findBoundDefinition(models, itemId);
  return doc ? (await toObjectLayerMsgs(models, [doc]))[0] : null;
}

/** Bounds of one item content: how deep summons go, how many items and how many bytes it carries. */
const ITEM_CONTENT_LIMITS = Object.freeze({ depth: 3, items: 16, bytes: 512 * 1024 });

/**
 * The content one item needs in a world that does not warm it, from the release the runtime
 * serves: its bound definition, its skill, and what the skill summons, transitively and within
 * `limits`. Each label is read once, so a summon cycle ends. A label it cannot carry is listed as
 * unavailable with the reason, and the caller runs none of the item (RPC: getItemContent).
 * @param {object} models - Instance models, see {@link getInstanceModels}.
 * @param {string} itemId - The label a stack names.
 * @param {{depth:number, items:number, bytes:number}} [limits=ITEM_CONTENT_LIMITS]
 * @returns {Promise<{releaseId:string, objectLayers:Object[], skills:Object[], unavailable:Array<{itemId:string, reason:string}>}>}
 */
async function fetchItemContent(models, itemId, limits = ITEM_CONTENT_LIMITS) {
  const content = { releaseId: servedContentArtifact().releaseId, objectLayers: [], skills: [], unavailable: [] };
  const unavailable = (label, reason) => content.unavailable.push({ itemId: label, reason });
  const seen = new Set([itemId]);
  let bytes = 0;
  let level = [itemId];
  for (let depth = 0; level.length > 0; depth++) {
    const next = [];
    for (const label of level) {
      const doc = await findBoundDefinition(models, label);
      if (!doc) {
        unavailable(label, 'unbound');
        continue;
      }
      const [message] = await toObjectLayerMsgs(models, [doc]);
      bytes += Buffer.byteLength(JSON.stringify(message));
      if (bytes > limits.bytes) {
        unavailable(label, 'too_large');
        continue;
      }
      content.objectLayers.push(message);
      const skill = models.CyberiaSkill ? await models.CyberiaSkill.findOne({ triggerItemId: label }).lean() : null;
      if (!skill) continue;
      const defect = skillDefect(skill);
      if (defect) {
        logger.warn(`The skill of "${label}" is not served: ${defect}`);
        unavailable(label, 'malformed');
        continue;
      }
      content.skills.push(skill);
      for (const summoned of collectSummonedItemIds([skill])) {
        if (seen.has(summoned)) continue;
        seen.add(summoned);
        if (depth + 1 > limits.depth) unavailable(summoned, 'too_deep');
        else if (seen.size > limits.items) unavailable(summoned, 'too_many');
        else next.push(summoned);
      }
    }
    level = next;
  }
  content.skills = skillDocsToConfig(content.skills);
  return content;
}

/**
 * Single map by code, null when absent (RPC: getMapData). With `instanceCode`, the map registry
 * must name that instance as the owner of the map. A read writes nothing.
 */
async function fetchMapData(models, { mapCode, instanceCode } = {}) {
  const doc = await models.CyberiaMap.findOne({ code: mapCode }).lean();
  if (!doc) return null;
  if (instanceCode && (await resolveMapOwner(models, mapCode))?.instanceCode !== instanceCode)
    throw new Error(`The map registry names no navigable map ${mapCode} of ${instanceCode}`);
  return { map: toMapMsg(doc) };
}

/** Label → bound definition cid (RPC: getObjectLayerManifest). */
async function fetchObjectLayerManifest(models) {
  const entries = await models.CyberiaItemCatalog.find({}, { itemId: 1, objectLayerCid: 1 }).lean();
  const stored = entries.length
    ? await models.ObjectLayer.distinct('cid', { cid: { $in: entries.map((e) => e.objectLayerCid) } })
    : [];
  const served = new Set(stored);
  return {
    entries: entries
      .filter((e) => served.has(e.objectLayerCid))
      .map((e) => ({ itemId: e.itemId, cid: e.objectLayerCid })),
  };
}

/**
 * The stored content of one world: the instance, its conf, its maps, its entity-type defaults,
 * the actions and quests on its maps, the skills it runs, and every item id they name. The world
 * load and the binding check read a world through here, so they never disagree on what it holds.
 * @throws {Error} When no CyberiaInstance holds that code.
 */
async function loadWorld(models, instanceCode) {
  const inst = await models.CyberiaInstance.findOne({ code: instanceCode }).populate('conf').lean();
  if (!inst) throw new Error(`CyberiaInstance "${instanceCode}" not found`);

  // ── Load maps + entity OLs + config default OLs ──────
  // `populate('conf')` returns null when the ObjectId ref is missing or
  // orphaned. The direct instanceCode lookup keeps every tuning field coming
  // from the database instead of FALLBACK_CONFIG_DEFAULTS.
  let conf = inst.conf;
  if (!conf) {
    conf = await models.CyberiaInstanceConf.findOne({ instanceCode }).lean();
    if (conf) {
      logger.warn(`fetchFullInstance: conf ref missing on instance "${instanceCode}" — resolved by instanceCode lookup`);
    }
  }
  conf = conf || {};
  const mapCodes = inst.cyberiaMapCodes || [];
  const mapDocs = mapCodes.length ? await models.CyberiaMap.find({ code: { $in: mapCodes } }).lean() : [];

  // The instance rows are the documents this instance's conf references; the global rows are the
  // documents no conf references, and every world runs them after the instance rows and the baseline.
  const [entityDefaultDocs, globalDefaultDocs] = await Promise.all([
    loadEntityTypeDefaultDocs(models, conf),
    models.CyberiaEntityTypeDefault ? findGlobalDefaults(models) : [],
  ]);
  const entityDefaultsConfig = entityTypeDefaultDocsToConfig(entityDefaultDocs);
  const globalDefaultsConfig = entityTypeDefaultDocsToConfig(globalDefaultDocs);

  // Mission content for this instance: actions and quests bound to its maps (by sourceMapCode).
  // Delivered with the world so the Go server never opens a separate content channel, and never
  // receives content from other instances' maps. Read before the item set because what a vendor
  // sells and what a quest asks for are part of what this world owns.
  const actionDocs =
    mapCodes.length && models.CyberiaAction
      ? await models.CyberiaAction.find({ sourceMapCode: { $in: mapCodes } }).lean()
      : [];
  const questDocs =
    mapCodes.length && models.CyberiaQuest
      ? await models.CyberiaQuest.find({ sourceMapCode: { $in: mapCodes } }).lean()
      : [];

  // Everything this world names, by the one rule the export and the editor's sync also use. The
  // baseline defaults join the instance's own: every world runs on both, so an entity here can
  // hold what they wire — the baseline Fragmentation among them — even when no map places it.
  const owned = collectInstanceItemIds({
    maps: mapDocs,
    entityDefaults: [...entityDefaultsConfig, ...contentArtifact().baseline, ...globalDefaultsConfig],
    actions: actionDocs,
    quests: questDocs,
  });

  const itemIds = new Set(owned);

  // The skills this world runs: the collection owns the definitions, and a trigger item the
  // world never names is unreachable here. The foundation skills stand in only for a deployment
  // whose collection is empty — never for a world that legitimately selects none of them, which
  // would put back skills an operator deleted. What the selected skills summon needs an atlas,
  // so those ids join the set before the ObjectLayer query.
  const storedSkills = await loadSkillDocs(models);
  const skillDocs = selectInstanceSkills(
    runnableSkills(storedSkills.length ? storedSkills : contentArtifact().foundation.skills),
    owned,
  );
  for (const summoned of collectSummonedItemIds(skillDocs)) itemIds.add(summoned);

  // The economy the world runs, and every item it names.
  const economy = await compileEconomySnapshot(models, confEconomyCode(conf));
  for (const itemId of collectEconomyItemIds(economy.itemPolicies)) itemIds.add(itemId);
  return {
    inst,
    conf,
    mapDocs,
    entityDefaultDocs,
    entityDefaultsConfig,
    globalDefaultDocs,
    globalDefaultsConfig,
    actionDocs,
    questDocs,
    skillDocs,
    itemIds,
    economy,
  };
}

/**
 * Why a world breaks the wallet identity: a definition it runs, or a coin entity row that shows
 * another item than the wallet item. The game server takes its wallet item from the coin row.
 * @param {object[]} olDocs - The definitions the world runs.
 * @param {object[]} entityDefaults - Every entity-type row the world runs.
 * @returns {string[]}
 */
const walletProblems = (olDocs, entityDefaults) => [
  ...olDocs.flatMap(({ cid, data }) => {
    const problem = walletIdentityProblem(data?.item?.id, data?.item?.type);
    return problem ? [`${data.item.id} runs ${cid}: ${problem}`] : [];
  }),
  ...entityDefaults
    .filter(({ entityType }) => entityType === ENTITY_TYPES.coin)
    .flatMap(({ liveItemIds = [] }) => liveItemIds.filter((itemId) => itemId !== WALLET_ITEM_ID))
    .map((itemId) => `the coin entity shows ${itemId}, not the wallet item ${WALLET_ITEM_ID}`),
];

/**
 * The content of one world as its load reads it, with `version`: the digest of everything the
 * simulation reads. The world load sends this version, and a game server reports the version it runs.
 * @param {object} models - Instance models, see {@link getInstanceModels}.
 * @param {string} instanceCode
 * @param {{host: string, path: string}|string} context - The host the models belong to.
 * @throws {Error} When no CyberiaInstance holds that code; 409 when the world breaks the wallet identity.
 */
async function worldContent(models, instanceCode, context) {
  const world = await loadWorld(models, instanceCode);
  const {
    inst,
    conf,
    mapDocs,
    entityDefaultDocs,
    globalDefaultDocs,
    actionDocs,
    questDocs,
    skillDocs,
    itemIds,
    economy,
  } = world;

  // The catalog is the one authority for the definition each item runs.
  const olDocs = await findBoundDefinitions(models, [...itemIds]);
  const problems = walletProblems(olDocs, [
    ...world.entityDefaultsConfig,
    ...contentArtifact().baseline,
    ...world.globalDefaultsConfig,
  ]);
  if (problems.length > 0)
    throw Object.assign(new Error(`World ${instanceCode} does not load: ${problems.join('; ')}`), { status: 409 });
  const actions = actionDocs.map(toActionMsg);
  const quests = questDocs.map(toQuestMsg);
  const markets = await worldMarkets(instanceCode, actionDocs, context);

  // Opaque version over what the simulation reads. The server compares it to
  // skip a full world rebuild when nothing changed; a layout edit changes nothing here.
  const versionParts = [JSON.stringify(toInstanceMsg(inst)), JSON.stringify(toInstanceConfig(conf))];
  for (const m of mapDocs) versionParts.push(String(m.updatedAt || m._id));
  if (conf.updatedAt) versionParts.push(String(conf.updatedAt));
  // Skill edits live in their own collection — fold them in so a skill
  // change triggers a Go-side world rebuild instead of serving stale skills.
  for (const sk of skillDocs) versionParts.push(String(sk.updatedAt || sk._id || sk.triggerItemId));
  // Entity-type-default edits live in their own collection too — fold them
  // in so adding/editing a default (e.g. a new resource) rebuilds the world.
  for (const ed of [...entityDefaultDocs, ...globalDefaultDocs]) versionParts.push(String(ed.updatedAt || ed._id));
  // A bind, a rebind or an unbind of an item the world names rebuilds the world.
  versionParts.push(...olDocs.map((doc) => `${doc.data?.item?.id}=${doc.cid}`).sort());
  // So does an economy write, or a rebind of an item the economy names, and an edit of a terminal,
  // a quest or a market profile.
  versionParts.push(JSON.stringify(economy), JSON.stringify(actions), JSON.stringify(quests), JSON.stringify(markets));
  const version = crypto.createHash('sha256').update(versionParts.join('|')).digest('hex');
  return { ...world, olDocs, actions, quests, markets, version };
}

/**
 * Every item id one world names, bound to a definition or not: what its maps place, its defaults wire,
 * its actions and quests trade, its skills summon and its economy names. A change of the binding of
 * one of them changes the world a game server loads.
 * @param {object} models - Instance models, see {@link getInstanceModels}.
 * @param {string} instanceCode
 * @returns {Promise<string[]>}
 * @throws {Error} When no CyberiaInstance holds that code.
 */
const worldItemIds = async (models, instanceCode) => [...(await loadWorld(models, instanceCode)).itemIds];

/**
 * The version of the world one instance loads now: what a game server that runs the current state
 * of the database reports.
 * @param {object} models - Instance models, see {@link getInstanceModels}.
 * @param {string} instanceCode
 * @param {{host: string, path: string}|string} context - The host the models belong to.
 * @returns {Promise<string>}
 * @throws {Error} When no CyberiaInstance holds that code.
 */
const worldVersion = async (models, instanceCode, context) =>
  (await worldContent(models, instanceCode, context)).version;

/**
 * Full world-load payload for one instance (RPC: getFullInstance):
 * `{ instance, maps, objectLayers, config, version, actions, quests, releaseId, markets }`.
 * @param {object} models - Instance models, see {@link getInstanceModels}.
 * @param {string} instanceCode
 * @param {{host: string, path: string}|string} context - The host the models belong to.
 * @throws {Error} When no CyberiaInstance holds that code.
 */
async function fetchFullInstance(models, instanceCode, context) {
  const {
    inst,
    conf,
    mapDocs,
    entityDefaultsConfig,
    globalDefaultsConfig,
    skillDocs,
    economy,
    olDocs,
    actions,
    quests,
    markets,
    version,
  } = await worldContent(models, instanceCode, context);

  const baseConfig = toInstanceConfig(conf);
  // The instance rows, the baseline and the global rows, in runtime order. Every variant — each
  // resource skin, say — reaches the Go runtime keyed by liveItemIds. Applied BEFORE
  // default-player-inventory so the player layer additions survive.
  baseConfig.entityDefaults = mergeEntityDefaults(
    entityDefaultsConfig,
    itemTypesOf(olDocs),
    contentArtifact().baseline,
    globalDefaultsConfig,
  );
  // The wire still carries a skillConfig; nothing stores one. It is exactly the skills selected
  // above, so what the simulation runs and what the export writes come from one decision.
  baseConfig.skillConfig = skillDocsToConfig(skillDocs);
  baseConfig.economyRules = economy;

  return {
    instance: toInstanceMsg(inst),
    maps: mapDocs.map(toMapMsg),
    objectLayers: await toObjectLayerMsgs(models, olDocs),
    config: baseConfig,
    version,
    actions,
    quests,
    releaseId: servedContentArtifact().releaseId,
    markets,
  };
}

/**
 * The env of one game instance of a deploy: its world, and the origins it links to in its
 * environment. `instance-build-manifest` writes it for every instance and both environments.
 * @param {{deployId: string, instance: Object, environment: string, env: Object}} params
 * @returns {Object<string, string>}
 */
const buildInstanceEnv = ({ deployId, instance, environment, env }) => ({
  ...buildCyberiaMmoInstanceEnv({ instance, env }),
  ...gameOriginEnv({ deployId, instance, environment }),
});

/**
 * Every ObjectLayer item id one instance runs on, as stored documents.
 *
 * Reads the world the same way the runtime does, so a tool never disagrees with the
 * simulation about what a world owns. Ids the instance names but the catalog binds to no stored
 * definition are absent, as in {@link fetchFullInstance}.
 *
 * @param {object} models - Instance models, see {@link getInstanceModels}.
 * @param {string} instanceCode - Instance code, must exist.
 * @returns {Promise<string[]>} Item ids, no duplicates.
 * @throws {Error} When no CyberiaInstance holds that code.
 */
async function fetchInstanceObjectLayerItemIds(models, instanceCode) {
  const { itemIds } = await loadWorld(models, instanceCode);
  const olDocs = await findBoundDefinitions(models, [...itemIds]);
  return [...new Set(olDocs.map((doc) => doc?.data?.item?.id).filter(Boolean))];
}

export {
  buildInstanceEnv,
  ssrData,
  fetchInstanceObjectLayerItemIds,
  worldItemIds,
  worldVersion,
  getInstanceModels,
  itemTypesOf,
  normalizeEntityDefault,
  skillDocsToConfig,
  entityTypeDefaultDocsToConfig,
  mergeEntityDefaults,
  parseRgba,
  toObjectLayerMsg,
  toObjectLayerMsgs,
  fetchLedgerBindings,
  toEntityMsg,
  toMapMsg,
  toInstanceMsg,
  toActionMsg,
  toQuestMsg,
  toInstanceConfig,
  buildFallbackConfig,
  pingData,
  objectLayerQueryFilter,
  fetchObjectLayerBatch,
  fetchObjectLayer,
  fetchItemContent,
  fetchMapData,
  fetchObjectLayerManifest,
  fetchFullInstance,
  loadWorld,
};
