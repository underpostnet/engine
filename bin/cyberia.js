#! /usr/bin/env node

/**
 * Cyberia Online CLI for object layer management.
 * Provides commands for importing, viewing, and managing object layer assets,
 * render frames, and atlas sprite sheets from the command line.
 *
 * @module bin/cyberia.js
 * @namespace CyberiaCLI
 */

import { etcHostFactory } from '@underpostnet/runtime/http';
import dotenv from 'dotenv';
import { registerStatCommands } from '../src/projects/cyberia/stats/stat-commands.js';
import { generateStatContract } from '../src/projects/cyberia/stats/stat-contract-generator.js';
import {
  STORAGE_CATEGORIES,
  checkCatalogStorage,
  checkWorldBindings,
} from '../src/projects/cyberia/catalog/catalog-consistency.js';
import { migrateObjectLayerStorage } from '../src/api/object-layer/object-layer.ipfs.js';
import { Command, InvalidArgumentError, Option } from 'commander';
import fs from 'fs-extra';
import { runCommand, runCommandSync, shellEnvFactory } from '@underpostnet/runtime/process';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { generateBesuManifests, deployBesu, removeBesu } from '../src/projects/cyberia/stack/besu-genesis-generator.js';
import { DataBaseProviderService } from '../src/db/database-provider.js';
import { CyberiaAudioService } from '../src/api/cyberia-audio/cyberia-audio.service.js';
import { CyberiaEntityTypeDefaultService } from '../src/api/cyberia-entity-type-default/cyberia-entity-type-default.service.js';
import { CyberiaInstanceConfService } from '../src/api/cyberia-instance-conf/cyberia-instance-conf.service.js';
import {
  collectInstanceItemIds,
  collectSummonedItemIds,
  selectInstanceSkills,
} from '../src/api/cyberia-instance/cyberia-instance-items.js';
import { audioRecordsPath, recordAudioBank, seedInstanceAudio } from '../src/projects/cyberia/instance/seed-audio.js';
import { refreshMapPreviews } from '../src/projects/cyberia/instance/map-preview-generator.js';
import { refreshWorldPreviews } from '../src/projects/cyberia/instance/world-preview.js';
import {
  catalogRegistryModels,
  reconcileMapRegistry,
  registryTransaction,
} from '../src/projects/cyberia/instance/map-registry.js';
import {
  CyberiaMapAudioConfService,
  parseEventAudioBinding,
} from '../src/api/cyberia-map-audio-conf/cyberia-map-audio-conf.service.js';
import { deployBasePortFactory, instanceProjectPathFactory, loadConfServerJson } from '@underpostnet/runtime/config';
import { isOciRuntime } from '@underpostnet/runtime/status';
import {
  ObjectLayerEngine,
  resolveItemIdentity,
  pngDirectoryIteratorByObjectLayerType,
  writeFrameImage,
} from '../src/projects/cyberia/object-layer/object-layer.js';
import {
  ITEM_DEFINITION_APIS,
  bindItem,
  boundItemIds,
  catalogModels,
  reconcileItemCatalog,
  findBoundCid,
  findBoundDefinition,
  findBoundDefinitions,
  reviseItemDefinition,
  seedItemCatalog,
} from '../src/projects/cyberia/catalog/object-layer-catalog.js';
import { heldReport, rebindHeld } from '../src/projects/cyberia/player/player-maintenance.js';
import { objectLayerTokenId, ownershipRecord } from '../src/api/item-ledger/item-ledger.model.js';
import { sha256HexFromCid } from '../src/api/object-layer/object-layer.identity.js';
import { ItemLedgerIndexer } from '../src/api/item-ledger/item-ledger.indexer.js';
import { CyberiaObjectLayerProfile } from '../src/client/components/cyberia/ObjectLayerProfileCyberia.js';
import {
  fetchInstanceObjectLayerItemIds,
  getInstanceModels,
  loadWorld,
} from '../src/projects/cyberia/instance/world-data.js';
import {
  activeEconomy,
  confEconomyCode,
  readEconomy,
  replaceEconomy,
} from '../src/projects/cyberia/economy/economy-policy.js';
import {
  RELEASE_CONTENT,
  releaseInstanceCodes,
  selectReleaseContent,
  withReleaseVariants,
} from '../src/projects/cyberia/content/release-content.js';
import { gatewayHostAliases } from '../src/projects/cyberia/compose-stack.js';
import {
  STACK_BUILDER_STAGE,
  STACK_IMAGE_IDS,
  STACK_WORKDIR,
  assertStackImages,
  assertStackSource,
  engineCloneArgs,
  localImage,
  localImageEnv,
  stackProbes,
  stackUniverse,
  stageLocalEngineSource,
} from '../src/projects/cyberia/stack/local-stack.js';
import { seedUniverse } from '../src/api/cyberia-universe/cyberia-universe.service.js';
import {
  DEBUG_TARGETS,
  debugCommand,
  debugInstance,
  loadDebugTopology,
  startDebugGateway,
} from '../src/projects/cyberia/stack/debug-stack.js';
import {
  atlasFileIdsOf,
  declaredDocument,
  exportObjectLayerBackup,
  fileBackup,
  fileFromBackup,
  restoreObjectLayerBackup,
  snapshotItemProblems,
} from '../src/projects/cyberia/instance/instance-backup.js';
import { getKeyframeDirectionsByCode } from '../src/client/components/objectlayer-studio/ObjectLayerProtocol.js';
import { DEFAULT_ATLAS_UPSCALE_FACTOR } from '../src/api/atlas-sprite-sheet/atlas-sprite-sheet.generator.js';
import { AtlasSpriteSheetStore } from '../src/api/atlas-sprite-sheet/atlas-sprite-sheet.store.js';
import {
  CONTENT_PARTITION,
  activateContentRelease,
  advanceContentRelease,
  beginContentRelease,
  contentFingerprint,
  contentReleaseRowFactory,
  failContentRelease,
  importArtifactContent,
  liveChanges,
  materializeWorkspace,
  promoteContentRelease,
  publishReleaseDefinitions,
  releaseStep,
  pruneContentReleases,
  rebaseContentReleases,
  releaseDbConf,
  reloadContentServers,
  retireContentRelease,
  rollbackContentRelease,
  servedContent,
  validateContentRelease,
} from '../src/projects/cyberia/content/content-release.js';
import {
  declareSafeDirectory,
  fetchRevision,
  githubSlug,
  gitOutput,
  headRevision,
  pushRepository,
  remoteUrl,
  remoteUrlFactory,
  runGit,
  setOrigin,
} from '@underpostnet/runtime/git';
import { resumeTasks, taskSummary } from '../src/projects/cyberia/content/release-tasks.js';
import { pruneBackups, readVerifications, recordVerification, verifyBackup } from '@underpostnet/runtime/backup';
import { objectStore } from '@underpostnet/runtime/object-store';
import { inspectMongoArchive, inventoryDefects, restoreMongoArchive } from '@underpostnet/runtime/mongo-archive';
import {
  BASELINE_PROFILE,
  BASELINE_STREAMS,
  assertDevelopmentTarget,
  baselineFileIds,
  verifyBaselineRestore,
  baselineOwnedCids,
  captureContentBaseline,
  downloadContentBaseline,
  listContentBaselines,
  readContentBaseline,
  restoreContentBaseline,
} from '../src/projects/cyberia/content/content-baseline.js';
import {
  RELEASE_PROFILES,
  RELEASE_STORE_ROOT,
  ReleaseWorkspace,
  SOURCE_CHANNELS,
  SOURCE_LOCK_FILE,
  STAGED_CLI_PACKAGE,
  assertReleaseId,
  assertSourceChannel,
  graphPaths,
  graphifyEnabled,
  lockedSource,
  readSourceLockFile,
  releaseGraphs,
  verifyLockedSource,
  writeSourceLockFile,
} from '@underpostnet/runtime/release';
import { channelRepository } from '@underpostnet/runtime/repository';
import { API_BASE_PATH } from '@underpostnet/runtime/routes';
import {
  deferPublication,
  dropConsumerCanonicalPins,
  isObjectLayerAuthority,
} from '../src/api/object-layer/object-layer.publication.js';
import { purgeObjectLayers } from '../src/api/object-layer/object-layer.purge.js';
import { dataOperationsProvider } from '../src/db/data-operations.js';
import {
  cleanWorkspace,
  inspectWorkspace,
  workspaceScopes,
} from '../src/projects/cyberia/content/content-workspace.js';
import * as cyberiaStudio from '../src/projects/cyberia/object-layer.extension.js';
import { consumedApisOf, ownsApi } from '../src/runtime/express/domain/consumed-api.js';
import {
  CYBERIA_PLAYER_APIS,
  CYBERIA_RUNTIME_APIS,
  validateDomainConf,
} from '../src/projects/cyberia/stack/domain-ownership.js';
import { resolveMarketProfile } from '../src/api/cyberia-server-defaults/cyberia-server-defaults.js';
import { runtimeModels, syncRuntimeIndexes } from '../src/projects/cyberia/runtime/runtime-indexes.js';
import { PROCEDURAL_APIS } from '../src/projects/cyberia/procedural/engine.js';
import { populationModels } from '../src/projects/cyberia/procedural/population/map-context.js';
import { migratePopulations } from '../src/projects/cyberia/procedural/population/migration.js';
import { DRAFT_RETENTION_DAYS, pruneClosedDrafts } from '../src/projects/cyberia/procedural/population/retention.js';
import { paletteCatalog } from '../src/projects/cyberia/procedural/palettes/catalog.js';
import { migrateJobs } from '../src/projects/cyberia/procedural/jobs/migration.js';
import { migrateSkills } from '../src/projects/cyberia/content/skill-migration.js';
import { genesisTemplates } from '../src/projects/cyberia/procedural/templates.js';
import { ValkeyAPI, closeValkeyConnection, createValkeyConnection } from '../src/db/valkey/valkey.js';
import { CacheService } from '../src/runtime/express/storage/cache.js';
import os from 'os';
import nodePath from 'path';
import { MongooseDB } from '../src/db/mongo/mongoose-db.js';
import { MONGODB_STATEFULSET_NAME } from '@underpostnet/runtime/mongodb';
import cyberiaCatalog from '../src/projects/cyberia/catalog-cyberia.js';
import {
  clusterPlacement,
  edgeContext,
  edgeState,
  forwardDeployPrimary,
  isUnderpostCommand,
  runUnderpostCommand,
  sandboxState,
  underpostCommandJson,
  underpostCommandOutput,
} from '../src/projects/cyberia/stack/underpost-cli.js';
import { CYBERIA_VERSION } from '../src/projects/cyberia/stack/product-version.js';
import {
  assertSagaOperable,
  auditContent,
  contentArtifact,
  contentLockEntry,
  checkoutGit,
  contentCheckoutRevision,
  contentRoot,
  contentSourceChanged,
  contentSummary,
  deploymentRoot,
  dropImportArtifact,
  entityTypeDefaultKey,
  exportSourceDir,
  GLOBAL_CONTENT_DIR,
  hasContentCheckout,
  hasContentSources,
  importContent,
  instanceSourceDir,
  materializeContentArtifact,
  openContentArtifact,
  optionalContentArtifact,
  planContent,
  readBackupContent,
  readDatabaseContent,
  sourceBindingConflicts,
  stageImportArtifact,
  storeContentArtifact,
  treeDigest,
} from '../src/projects/cyberia/content/content-artifact.js';
import { importSaga } from '../src/projects/cyberia/saga/saga-import.js';
import {
  CONTEXT_POLICY,
  CONTEXT_REQUIREMENTS,
  EXECUTION_CONTEXTS,
  LIFECYCLE_APIS,
  LIFECYCLE_EXIT,
  RELEASE_OPERATIONS,
  SHARE_ENV,
  assertCycleOpen,
  assertOperationReady,
  assertStageReady,
  cancelLifecycle,
  failure,
  handoffText,
  hostContexts,
  lifecycleModels,
  lifecyclePlan,
  lifecycleSummary,
  noteOperation,
  readLifecycle,
  recordStage,
  runsTargetKind,
  startLifecycle,
} from '../src/projects/cyberia/content/content-lifecycle.js';
import {
  STAGE_VERIFIERS,
  assertExportArtifact,
  cycleBaseline,
} from '../src/projects/cyberia/content/content-lifecycle-stages.js';
import {
  SHARE_DEFAULT_HOURS,
  SHARE_MAX_HOURS,
  openShareServer,
  revokeShare,
  shareClient,
  shareView,
  sweepShares,
} from '../src/projects/cyberia/content/content-lifecycle-share.js';
import { sandboxTarget, sourceTarget } from '../src/projects/cyberia/content/content-lifecycle-target.js';
import {
  NODE_CAPABILITIES,
  UNDERPOST_EDGE,
  hostAddressesFactory,
  roleHasCapability,
  tunnelAddressFactory,
} from '@underpostnet/runtime/edge';
import { observeHost } from '../src/projects/cyberia/content/content-lifecycle-host.js';
import { CATALOG_FILTERS, sagaCatalog } from '../src/projects/cyberia/saga/saga-catalog.js';
import { consolidateWorkflows, ensureWorkflow } from '../src/projects/cyberia/saga/saga-workflow-lifecycle.js';
import { workflowModels } from '../src/projects/cyberia/saga/saga-workflow.js';
import { artifactSemantic, buildReport } from '../src/projects/cyberia/saga/saga-report.js';
import { syncSaga } from '../src/projects/cyberia/saga/saga-sync.js';
import { contentCacheNamespaces, invalidateContentCache } from '../src/projects/cyberia/content/content-cache.js';
import { dataKeyOf, servedSignature } from '../src/db/served-databases.js';
import {
  exportGlobalContent,
  reconcileGlobalContent,
  representedCids,
  restoreGlobalContent,
} from '../src/projects/cyberia/content/global-content-source.js';

import {
  ITEM_TYPES as itemTypes,
  walletIdentityProblem,
} from '../src/client/components/cyberia/SharedDefaultsCyberia.js';
import { commonModeratorGuard } from '../src/client/components/core/CommonJs.js';
import { balanceStats, resolveStatBounds, statPolicyActive } from '../src/projects/cyberia/stats/stat-balance.js';

/**
 * The resolved server conf of the deploy the env names.
 * @returns {Object}
 */
function deployConfServer() {
  const confServerPath = `./engine-private/conf/${process.env.DEFAULT_DEPLOY_ID}/conf.server.json`;
  if (!fs.existsSync(confServerPath)) {
    throw new Error(`Server config not found: ${confServerPath}. Ensure DEFAULT_DEPLOY_ID is set.`);
  }
  return loadConfServerJson(confServerPath, { resolve: true });
}

/**
 * The MongoDB host of a configuration as a workload of the cluster addresses it: the loopback host
 * of a development configuration becomes the first member of the replica set, by the name the
 * namespace placement gives it.
 * @param {string} host - The `db.host` of a configuration.
 * @param {Object} [options] - Parsed command options, with their namespace overrides.
 * @returns {string}
 */
const clusterDbHost = (host, options = {}) =>
  `${host}`.replace(
    '127.0.0.1',
    clusterPlacement({ resource: 'mongodb', member: `${MONGODB_STATEFULSET_NAME}-0`, options }).serviceHost,
  );

/** The help of `--dev`: the development sandbox of this host, never another meaning. */
const SANDBOX_DEV_HELP =
  'Uses the development sandbox of this host (underpost sandbox up): its MongoDB, Valkey and IPFS through their ' +
  'forwards, with the development env. Refused when no sandbox runs.';

/**
 * The db configuration a command connects with: the `--mongo-host` override, the MongoDB of the
 * development sandbox with `--dev`, or the cluster service host.
 * @param {Object} db - A `db` block of the server conf, secrets resolved.
 * @param {{mongoHost?:string, mongoDirect?:boolean, dev?:boolean}} [options] - Parsed command options.
 * @returns {Object}
 */
const reachableDb = (db, options = {}) =>
  options.mongoHost
    ? { ...db, host: options.mongoHost, ...(options.mongoDirect ? { directConnection: true } : {}) }
    : options.dev
      ? sandboxDatabase(db)
      : { ...db, host: clusterDbHost(db.host, options) };

/**
 * A `db` block that reaches the MongoDB of the live Development Sandbox of this host.
 * @param {Object} db
 * @returns {Object}
 */
function sandboxDatabase(db) {
  const { host, port } = sandboxState({ endpoint: 'mongodb' }).endpoint;
  return { ...db, host: `${host}:${port}`, directConnection: true };
}

/**
 * The host that owns the ItemLedger API, and its database: ledger records live there only.
 * @param {Object} confServer - Resolved server conf.
 * @param {Object} [options] - {@link reachableDb} options.
 * @returns {{host:string,path:string,db:Object}}
 */
function ledgerDbContext(confServer, options) {
  const entry = Object.entries(confServer).find(([, paths]) => ownsApi(paths['/'], 'item-ledger'));
  if (!entry) throw new Error('No host of this deploy owns the item-ledger API');
  return { host: entry[0], path: '/', db: reachableDb(entry[1]['/'].db, options) };
}

/**
 * Opens the models a chain command writes: the Object Layer catalog of the Cyberia host and the
 * ItemLedger projection of the ItemLedger host, each in its own database.
 *
 * @async
 * @function connectDbForChain
 * @param {Object} params
 * @param {string} params.envPath   – path to .env file.
 * @param {string} [params.mongoHost] – optional mongo host override.
 * @param {boolean} [params.dev] – reach the development sandbox.
 * @returns {Promise<{ObjectLayer: import('mongoose').Model, CyberiaItemCatalog: import('mongoose').Model, ItemLedger: import('mongoose').Model, host: string, path: string, ledger: {host:string,path:string}}>}
 * @memberof CyberiaCLI
 */
async function connectDbForChain(options) {
  const host = process.env.DEFAULT_DEPLOY_HOST;
  const path = process.env.DEFAULT_DEPLOY_PATH;
  const confServer = deployConfServer();
  const db = reachableDb(confServer[host][path].db, options);
  await DataBaseProviderService.load({ apis: ['object-layer', 'cyberia-item-catalog'], host, path, db });

  const ledger = ledgerDbContext(confServer, options);
  await DataBaseProviderService.load({ apis: ['item-ledger'], ...ledger });
  const ItemLedger = DataBaseProviderService.getModel('item-ledger', ledger);
  return { ...catalogModels({ host, path }), ItemLedger, host, path, ledger: { host: ledger.host, path: ledger.path } };
}

/** Closes both databases {@link connectDbForChain} opened. */
async function closeChainDb(connection) {
  for (const context of [connection, connection.ledger]) {
    try {
      await DataBaseProviderService.getProvider({ host: context.host, path: context.path }, 'mongoose').close();
    } catch (_) {
      /* ignore close errors */
    }
  }
}

/** The product repository of the ObjectLayerToken contract and its Hardhat workspace. */
const HARDHAT_SOURCE = 'cyberia-hardhat';

/** The identity vectors the contract suite checks: the engine owns `source`, the workspace holds a copy at `copy`. */
const IDENTITY_VECTORS = Object.freeze({
  source: 'test/object-layer/support/object-layer-identity-vectors.json',
  copy: 'test/support/object-layer-identity-vectors.json',
});

/**
 * The Hardhat workspace: the cyberia-hardhat checkout, or an error.
 * @returns {string}
 */
const hardhatRoot = () => {
  const root = checkoutDir(HARDHAT_SOURCE);
  if (!fs.existsSync(nodePath.join(root, 'hardhat.config.js')))
    throw new Error(
      `No ${HARDHAT_SOURCE} checkout at ${root}: clone ${releaseRepository(HARDHAT_SOURCE).repository} there`,
    );
  return root;
};

/**
 * Runs the Hardhat CLI in the workspace. Its output goes to this terminal, or to the result with `capture`.
 * @param {string[]} args
 * @param {{capture?: boolean, silentOnError?: boolean}} [options]
 * @returns {{code: number, stdout: string, stderr: string}}
 */
const hardhat = (args, { capture = false, silentOnError = false } = {}) =>
  runCommandSync('npx', ['hardhat', ...args], { cwd: hardhatRoot(), inherit: !capture, silentOnError });

/**
 * Runs a script on a Hardhat network from the workspace, then deletes it.
 * @param {string} name - The workspace ignores `scripts/_cli_<name>_tmp.js`.
 * @param {string} source - ES module source.
 * @param {string} network - Hardhat network name.
 * @param {object} [options] - {@link hardhat} options.
 */
function runHardhatScript(name, source, network, options) {
  const script = `scripts/_cli_${name}_tmp.js`;
  const file = nodePath.join(hardhatRoot(), script);
  fs.writeFileSync(file, source, 'utf8');
  try {
    return hardhat(['run', script, '--network', network], options);
  } finally {
    fs.removeSync(file);
  }
}

/**
 * The deployment artifact `chain deploy-contract` writes for a network.
 * @param {string} network - Hardhat network name.
 * @returns {string}
 */
const contractDeploymentPath = (network) =>
  nodePath.join(hardhatRoot(), 'deployments', `${network}-ObjectLayerToken.json`);

/**
 * JSON-RPC endpoint of a Hardhat network name, as the workspace `hardhat.config.js` resolves it.
 * @param {string} network
 * @returns {string}
 */
function rpcUrlOf(network) {
  const byNetwork = {
    'besu-ibft2': process.env.BESU_IBFT2_RPC_URL || 'http://127.0.0.1:8545',
    'besu-qbft': process.env.BESU_QBFT_RPC_URL || 'http://127.0.0.1:8545',
    'besu-k8s': process.env.BESU_K8S_RPC_URL || 'http://127.0.0.1:30545',
    hardhat: 'http://127.0.0.1:8545',
  };
  const url = byNetwork[network];
  if (!url) {
    logger.error(`Unknown network "${network}"; expected one of ${Object.keys(byNetwork).join(', ')}`);
    process.exit(1);
  }
  return url;
}

/**
 * Opens the ItemLedger projection models for the indexer, in the ItemLedger host's database.
 * @param {Object} options - {@link reachableDb} options.
 * @returns {Promise<{models:import('../src/api/item-ledger/item-ledger.indexer.js').IndexerModels,host:string,path:string}>}
 */
async function connectDbForIndexer(options) {
  const { host, path, db } = ledgerDbContext(deployConfServer(), options);
  const apis = ['item-ledger', 'item-ledger-transfer', 'item-ledger-balance', 'item-ledger-checkpoint'];
  await DataBaseProviderService.load({ apis, host, path, db });
  const models = Object.fromEntries(
    ['ItemLedger', 'ItemLedgerTransfer', 'ItemLedgerBalance', 'ItemLedgerCheckpoint'].map((name) => [
      name,
      DataBaseProviderService.getModel(name, { host, path }),
    ]),
  );
  return { models, host, path };
}

/**
 * Reads the deployment artifact `chain deploy-contract` wrote for a network, or exits.
 * @param {string} network - Hardhat network name.
 * @returns {{address:string,chainId:string,network:string}}
 */
function readContractDeployment(network) {
  const artifactPath = contractDeploymentPath(network);
  if (!fs.existsSync(artifactPath)) {
    logger.error(`Deployment artifact not found: ${artifactPath}. Run "cyberia chain deploy-contract" first.`);
    process.exit(1);
  }
  return JSON.parse(fs.readFileSync(artifactPath, 'utf8'));
}

/**
 * Records an on-chain registration as an ItemLedger binding. Opens the database when the
 * caller holds no connection; a database that is unreachable only costs the index entry.
 * @param {object} params
 * @param {{ItemLedger:object,host:string,path:string}|null} params.db - Open connection, or null.
 * @param {{address:string,chainId:string}} params.deployment - Contract deployment artifact.
 * @param {{objectLayerCid:string,itemId:string,tokenId:string,txHash:string}} params.binding
 * @param {string} params.envPath
 * @param {string} [params.mongoHost]
 * @param {boolean} [params.keepOpen=false] - Leave the connection open for further bindings.
 */
async function recordLedgerBinding({ db, deployment, binding, envPath, mongoHost, keepOpen = false }) {
  let connection = db;
  try {
    if (!connection) connection = await connectDbForChain({ envPath, mongoHost });
    const stored = await connection.ItemLedger.bind({
      ...binding,
      chainId: Number(deployment.chainId),
      contractAddress: deployment.address,
    });
    logger.info(
      `ItemLedger binding recorded: ${stored.objectLayerCid} → ${stored.chainId}/${stored.contractAddress}/${stored.tokenId}`,
    );
  } catch (bindErr) {
    logger.warn(
      `ItemLedger binding not recorded (${bindErr.message}); index it with "cyberia chain bind --cid ${binding.objectLayerCid}" once the database is reachable`,
    );
  } finally {
    if (connection && !keepOpen) await closeChainDb(connection);
  }
}

/**
 * The db configuration of the deploy the env names, as the CLI connects to it: the cluster
 * service host unless overridden, and the content partition of one release when asked.
 * @param {Object} params
 * @param {string} [params.envPath] - Env file; `./.env` when absent.
 * @param {string} [params.mongoHost] - Mongo host override.
 * @param {boolean} [params.mongoDirect] - With `mongoHost`, talk to that one member alone.
 * @param {boolean} [params.dev] - Use the development sandbox: `.env.development`, and its MongoDB and
 *   Valkey through their forwards on this host.
 * @param {string} [params.release] - Release id whose database the content partition binds to.
 * @returns {{deployId:string,host:string,path:string,db:Object,apis:string[],valkey:Object,release:string,releaseDatabase:string,workspaceDatabase:string}}
 */
function resolveDeployDb({ envPath, mongoHost, mongoDirect, dev, release } = {}) {
  const envFile = envPath || './.env';
  if (envPath && !fs.existsSync(envPath)) throw new Error(`Env file not found: ${envPath}`);
  if (fs.existsSync(envFile)) dotenv.config({ path: envFile, override: true });
  if (dev && process.env.DEFAULT_DEPLOY_ID) {
    const devEnvPath = `./engine-private/conf/${process.env.DEFAULT_DEPLOY_ID}/.env.development`;
    if (fs.existsSync(devEnvPath)) dotenv.config({ path: devEnvPath, override: true });
  }
  const deployId = process.env.DEFAULT_DEPLOY_ID;
  const host = process.env.DEFAULT_DEPLOY_HOST;
  const path = process.env.DEFAULT_DEPLOY_PATH;
  const confServerPath = `./engine-private/conf/${deployId}/conf.server.json`;
  if (!fs.existsSync(confServerPath)) throw new Error(`Server config not found: ${confServerPath}`);
  const confServer = loadConfServerJson(confServerPath, { resolve: true });
  const hostConf = confServer[host][path];
  let db = reachableDb(hostConf.db, { mongoHost, mongoDirect, dev });
  const valkey =
    dev && hostConf.valkey ? { ...hostConf.valkey, ...sandboxState({ endpoint: 'valkey' }).endpoint } : hostConf.valkey;
  let releaseDatabase = '';
  const workspaceDatabase = db.partitions?.[CONTENT_PARTITION]?.name ?? '';
  if (release) ({ db, database: releaseDatabase } = releaseDbConf(db, release));
  const owns = (api) => ownsApi(hostConf, api);
  return {
    deployId,
    host,
    path,
    db,
    apis: hostConf.apis ?? [],
    valkey,
    owns,
    consumes: consumedApisOf(hostConf),
    release: release || '',
    releaseDatabase,
    workspaceDatabase,
  };
}

/**
 * The options that reach the deploy database from this host. The member names resolve only in the
 * cluster, so a production command on a host outside it reaches the primary through a forward until
 * `close`. `--dev`, `--mongo-host` and a container connect as they are.
 * @param {Object} options - Parsed command options; `namespace` names the MongoDB namespace.
 * @returns {Promise<{options:Object, close:() => void, ended:Promise<void>}>}
 */
async function reachDeployDb(options) {
  if (options.dev || options.mongoHost || isOciRuntime())
    return { options, close: () => {}, ended: new Promise(() => {}) };
  const { deployId, host, path } = resolveDeployDb(options);
  const forward = await forwardDeployPrimary({
    deployId,
    host,
    path,
    args: ['--namespace-mongodb', clusterPlacement({ resource: 'mongodb', options }).namespace],
  });
  return {
    options: { ...options, mongoHost: forward.host, mongoDirect: true },
    close: forward.close,
    ended: forward.ended,
  };
}

/**
 * Connects the Valkey of a deploy host, so the cache invalidations of a write reach the engine
 * that serves from that cache. Without it the engine caches serve their values until they expire.
 * @param {{host:string, path:string, valkey?:Object}} params - {@link resolveDeployDb} output.
 * @returns {Promise<void>}
 */
async function connectEngineCache({ host, path, valkey }) {
  if (!valkey) return;
  await createValkeyConnection({ host, path }, valkey);
  if (ValkeyAPI.isConnected({ host, path })) return;
  closeValkeyConnection({ host, path });
  logger.warn('Valkey is not reachable: the engine caches serve their values until they expire');
}

/**
 * Invalidates the content caches of a deploy host after a write that committed, and warns when Valkey
 * holds an invalidation back: the engine serves those values until their TTL ends.
 * @param {{host:string, path:string, valkey?:Object}} target - {@link resolveDeployDb} output.
 * @returns {Promise<{invalidated:string[], pending:string[]}>}
 */
async function refreshContentCache(target) {
  await connectEngineCache(target);
  const invalidated = await invalidateContentCache(target);
  const pending = CacheService.pending();
  if (pending.length > 0)
    logger.warn(`Valkey holds back the invalidation of ${pending.join(', ')}: the engine serves them until their TTL ends`);
  return { invalidated, pending };
}

/**
 * Brings the map registry of a catalog to its maps and instances, after a write that went around the
 * API. A defect is logged and kept; the catalog stays as the write left it.
 * @param {import('mongoose').Connection} connection - The runtime database connection.
 * @param {string} catalog - The content database the write changed.
 * @returns {Promise<Object>} The reconciliation report.
 */
async function reconcileCatalogRegistry(connection, catalog) {
  const { report } = await registryTransaction(await catalogRegistryModels(connection, catalog));
  for (const defect of report.defects) logger.error(`Map registry of ${catalog}: ${defect}`);
  logger.info(`Map registry of ${catalog}: ${report.changes.length} change(s), ${report.defects.length} defect(s)`);
  return report;
}

/**
 * Refuses a destructive action unless the caller confirmed it with the deploy id it targets.
 * @param {Object} options - Parsed command options.
 * @param {string} deployId - The deploy the action would touch.
 * @param {string} action - What would be destroyed, for the message.
 */
function assertDestructiveConfirmation(options, deployId, action) {
  if (options.confirm === deployId) return;
  logger.error(
    `${action} destroys data of ${deployId}. Pass --confirm ${deployId} to run it. It is never part of a deploy.`,
  );
  process.exit(1);
}

/** The exit code of a failed command: 3 when a precondition refused it, 1 otherwise. */
const exitCodeOf = (error) => LIFECYCLE_EXIT[error?.outcome] ?? LIFECYCLE_EXIT.failed;

/**
 * This host as a content lifecycle sees it: its node document, the contexts its role allows in the
 * environment the command targets, and the operator. `--dev` selects the environment; it grants nothing.
 * @param {Object} options - Parsed command options.
 * @returns {{node:{nodeName:string, role:string, peerId:string}, environment:string, actor:string,
 *   sources:boolean, contexts:string[]}}
 */
function lifecycleHost(options) {
  const { identity } = edgeState();
  const environment = options.dev ? 'development' : 'production';
  const sources = hasContentSources();
  return {
    node: { nodeName: identity.nodeName, role: identity.role, peerId: identity.peerId },
    environment,
    actor: `${os.userInfo().username}@${os.hostname()}`,
    sources,
    contexts: hostContexts({
      role: identity.role,
      capabilities: NODE_CAPABILITIES[identity.role] ?? [],
      environment,
      sources,
    }),
  };
}

/**
 * The execution targets this host observes, by kind: its content checkout when it runs a source stage,
 * and, for a development command, the Development Sandbox that serves its database. A host that runs
 * no source stage follows the source stages of the workstations. A target this host does not observe
 * names the reason in `unobserved`; a stage of that kind then refuses with it.
 * @param {Object} options - Parsed command options.
 * @param {Object} host - {@link lifecycleHost} output.
 * @returns {Promise<{targets:Object, unobserved:Object<string,string>}>}
 */
async function observeTargets(options, host) {
  const targets = {};
  const unobserved = {};
  const source = runsTargetKind(host.contexts, 'source') && sourceTarget({ node: host.node });
  if (source) targets.source = source;
  else unobserved.source = 'it runs no source stage: it is no workstation with a cyberia-content checkout';
  if (!options.dev) return { targets, unobserved };
  const { deployId, db } = resolveDeployDb(options);
  const connection = await MongooseDB.connect(db);
  try {
    const hosts = MongooseDB.normalizeHosts(db.host);
    targets.sandbox = await sandboxTarget({
      node: host.node,
      observation: await observeHost({ database: hosts.length === 1 ? hosts[0] : '' }),
      deployId,
      environment: host.environment,
      db,
      client: connection.getClient(),
    });
  } catch (error) {
    if (!error.expected) throw error;
    unobserved.sandbox = error.message;
  } finally {
    await connection.close();
  }
  return { targets, unobserved };
}

/**
 * The Development Sandbox target of a development command, refused when this host observes none.
 * @param {Object} options - Parsed command options.
 * @param {?Object} store - The store of the cycle, when the command runs in one.
 * @returns {Promise<Object>}
 */
async function developmentSandbox(options, store) {
  const { targets, unobserved } = store?.host.targets
    ? store.host
    : await observeTargets(options, lifecycleHost(options));
  if (!targets.sandbox) throw failure('blocked', unobserved.sandbox);
  return targets.sandbox;
}

/**
 * The deploy host the options name, refused when it does not own the content lifecycle APIs.
 * @param {Object} options - Parsed command options.
 * @returns {ReturnType<typeof resolveDeployDb>}
 */
function lifecycleDeploy(options) {
  const target = resolveDeployDb(options);
  if (!LIFECYCLE_APIS.every((api) => target.owns(api)))
    throw failure(
      'blocked',
      `${target.deployId} (${target.host}${target.path}) holds no content lifecycle: name the Cyberia deploy with ` +
        '--env-path ./engine-private/conf/<deploy-id>/.env.production',
    );
  return target;
}

/** How a host that does not keep the cycles reaches one. */
const lifecycleStoreHint = (cycleId = '<cycle-id>') =>
  `On the control node, "cyberia content lifecycle share ${cycleId} --peer-id <peer-id>" opens the cycle to a ` +
  `workstation and prints the ${SHARE_ENV} to set there`;

/**
 * The node documents of a role on the hub of this host, with the tunnel address of each peer.
 * @param {string} role
 * @returns {{hubHost:string, hosts:Array<{nodeName:string, role:string, peerId:string, address:string}>}}
 */
function enrolledNodes(role) {
  const { context: edge, contextError, nodes } = edgeState();
  if (!edge) throw new Error(contextError);
  return {
    hubHost: edge.hubHost,
    hosts: nodes
      .filter((node) => node.role === role && node.hubHost === edge.hubHost)
      .map((node) => ({
        nodeName: node.nodeName,
        role: node.role,
        peerId: node.peerId,
        address: tunnelAddressFactory(edge.peers.find((peer) => peer.id === node.peerId)?.address),
      }))
      .filter((node) => node.address),
  };
}

/**
 * The cycles of the deployment, where this host reaches them. With `CYBERIA_LIFECYCLE_SHARE`, the one
 * cycle a control node shares; else the runtime database of the deploy host the options name, with
 * the release ledger and the game server registry the stage verifiers read. A deploy host that does
 * not own the lifecycle APIs is refused before any connection.
 * @param {Object} options - Parsed command options.
 * @returns {Promise<Object>} `deployId`, `host`, `read`, `events`, `record`, `note` and `close`; `share`
 *   on a workstation; `db`, `models` and `ended` where the cycles live.
 */
async function openLifecycleStore(options) {
  const { deployId } = lifecycleDeploy(options);
  const host = lifecycleHost(options);
  Object.assign(host, await observeTargets(options, host));
  if (process.env[SHARE_ENV]) {
    const client = shareClient(process.env[SHARE_ENV]);
    return {
      deployId,
      host,
      share: client.address,
      read: client.read,
      events: (cycleId, limit) => client.events(limit),
      record: (fields) => client.record({ ...fields, host }),
      note: (fields) => client.note({ ...fields, host }),
      close: async () => {},
    };
  }
  let reach;
  try {
    reach = await reachDeployDb(options);
  } catch (error) {
    throw failure('blocked', `${error.message}. ${lifecycleStoreHint(options.cycle)}`);
  }
  try {
    const { db } = resolveDeployDb({ ...reach.options, release: undefined });
    const connection = await MongooseDB.connect(db);
    const models = {
      ...(await lifecycleModels(connection)),
      CyberiaContentRelease: await MongooseDB.bindModel(connection, 'cyberia-content-release'),
      CyberiaServerRegistry: await MongooseDB.bindModel(connection, 'cyberia-server-registry'),
    };
    if (host.contexts.includes('infrastructure-control')) {
      const expired = await sweepShares(models, { deployId, host });
      if (expired) logger.warn(`${expired} share(s) of ${deployId} ended without a close: recorded as expired`);
    }
    return {
      deployId,
      db,
      models,
      host,
      ended: reach.ended,
      read: async (cycleId) => {
        try {
          return await readLifecycle(models, cycleId);
        } catch (error) {
          if (error.status === 404 && options.dev)
            error.message += ` in the development database of this host. ${lifecycleStoreHint(cycleId)}`;
          throw error;
        }
      },
      events: (cycleId, limit) =>
        models.CyberiaContentLifecycleEvent.find({ cycleId }).sort({ seq: -1 }).limit(limit).lean(),
      record: (fields) => recordStage(models, { ...fields, host }),
      note: (fields) => noteOperation(models, { ...fields, host }),
      close: async () => {
        await connection.close();
        reach.close();
      },
    };
  } catch (error) {
    reach.close();
    throw error;
  }
}

/**
 * The models of a store that keeps the cycles, refused on a workstation.
 * @param {Object} store - {@link openLifecycleStore} output.
 * @param {string} command - The command, for the refusal.
 * @returns {Object}
 */
function storeModels(store, command) {
  if (store.models) return store.models;
  throw failure('blocked', `${command} runs where the cycles are, on the control node: a share opens one cycle`);
}

/**
 * The workstation a share opens a cycle to: a node document on the hub of this control node whose role
 * takes the development contexts, and the tunnel address of its peer.
 * @param {string} [peerId] - Required when more than one is enrolled.
 * @returns {{nodeName:string, role:string, peerId:string, address:string}}
 */
function sharePeer(peerId) {
  const { role } = CONTEXT_POLICY['content-development'];
  const { hubHost, hosts } = enrolledNodes(role);
  const named = peerId ? hosts.filter((host) => host.peerId === peerId) : hosts;
  if (named.length === 1) return named[0];
  const list = hosts.map((host) => `${host.peerId} (${host.nodeName})`).join(', ');
  throw failure(
    'blocked',
    !hosts.length
      ? `No ${role} is enrolled on hub ${hubHost}: enroll one with node bin wireguard --node-config --node-role ${role}`
      : peerId
        ? `Peer ${peerId} is not a ${role} of hub ${hubHost}; its ${role} peers are ${list}`
        : `Name the ${role} with --peer-id: ${list}`,
  );
}

/**
 * Opens one cycle of a production deployment to one workstation: a share on the WireGuard address of
 * this control node until `close`, its expiry or its revocation. The journal records its open and its end.
 * @param {string} cycleId
 * @param {Object} options - Parsed command options: `peerId`, `port` and `hours`.
 * @returns {Promise<{deployId:string, peer:Object, handle:string, shareId:string, address:string,
 *   expiresAt:Date, stats:Object, ended:Promise<string>, close:() => Promise<void>}>}
 */
async function openLifecycleShare(cycleId, options) {
  if (options.dev) throw failure('blocked', 'A share opens a cycle of production: run it without --dev');
  if (process.env[SHARE_ENV])
    throw failure('blocked', `${SHARE_ENV} is set: a share runs where the cycles are, on the control node`);
  const store = await openLifecycleStore(options);
  let server;
  let watch;
  try {
    if (!store.host.contexts.includes('infrastructure-control'))
      throw failure('blocked', `A share runs on a control node; this one is ${store.host.node.role || 'none'}`);
    assertCycleOpen(await store.read(cycleId));
    const named = sharePeer(options.peerId);
    const peer = { ...named, capabilities: NODE_CAPABILITIES[named.role] ?? [] };
    const address = tunnelAddressFactory(edgeContext().address);
    server = await openShareServer({
      cycleId,
      models: store.models,
      host: store.host,
      peer,
      address,
      port: Number.parseInt(options.port, 10),
      hours: Number(options.hours ?? SHARE_DEFAULT_HOURS),
      onRequest: ({ status, route, source }) =>
        (status < 400 ? logger.info : logger.warn)(`Share ${route} from ${source}: ${status}`),
    });
    const left = new Promise((resolve) => {
      watch = setInterval(() => {
        if (!hostAddressesFactory().has(address)) resolve(`The tunnel address ${address} left this host`);
      }, 5000);
    });
    return {
      deployId: store.deployId,
      peer,
      handle: server.handle,
      shareId: server.shareId,
      address: `${address}:${server.port}`,
      expiresAt: server.expiresAt,
      stats: server.stats,
      ended: Promise.race([left, server.ended, store.ended.then(() => 'The forward to the MongoDB primary stopped')]),
      close: async () => {
        clearInterval(watch);
        await server.close();
        await store.close();
      },
    };
  } catch (error) {
    clearInterval(watch);
    await server?.close();
    await store.close();
    throw error;
  }
}

/** Adds `--cycle` to a command whose operation can belong to a content lifecycle. */
const cycleOption = (command) =>
  command.option('--cycle <cycle-id>', 'Record this operation in the journal of this content lifecycle');

/** Adds `--new-attempt` to a stage that runs once per target unless asked again. */
const newAttemptOption = (command) =>
  command.option('--new-attempt', 'Run the stage again for a target it is complete for: a new attempt in the journal');

/**
 * Runs an operation for the content lifecycle `--cycle` names, or alone without one. A stage refuses
 * before it runs when this host may not run it or has no target of its kind, its cycle waits for an
 * earlier stage, or, without `rerun` or `--new-attempt`, it is complete for that target already. Its
 * outcome is recorded with the evidence `run` returns. Any other operation is noted in the journal
 * with its summary and the scope it adds.
 * @param {Object} options - Parsed command options.
 * @param {{stage?:string, operation?:string, rerun?:boolean, commandId:string}} target
 * @param {(cycle:Object|null, store:Object|null) => Promise<Object>} run - Resolves to `{ evidence,
 *   references }` for a stage, `{ summary, scope, references }` for an operation.
 * @returns {Promise<Object>} What `run` resolved to.
 */
async function forCycle(options, { stage, operation, rerun = false, commandId }, run) {
  if (!options.cycle) return await run(null, null);
  const store = await openLifecycleStore(options);
  const startedAt = new Date();
  const record = (cycle, status, fields) =>
    stage
      ? store.record({ cycle, stageId: stage, status, commandId, startedAt, ...fields })
      : store.note({ cycleId: cycle.cycleId, operation, status, commandId, startedAt, ...fields });
  try {
    const cycle = await store.read(options.cycle);
    try {
      if (stage) assertStageReady(cycle, stage, store.host, { rerun: rerun || options.newAttempt === true });
      else assertOperationReady(cycle, operation, store.host);
    } catch (error) {
      if (stage) await record(cycle, 'blocked', { error: error.message });
      throw error;
    }
    let outcome;
    try {
      outcome = await run(cycle, store);
    } catch (error) {
      await record(cycle, error.outcome === 'blocked' ? 'blocked' : 'failed', { error: error.message });
      throw error;
    }
    const { evidence, references, summary, scope } = outcome ?? {};
    await record(cycle, 'succeeded', stage ? { evidence, references } : { summary, scope, references });
    return outcome;
  } finally {
    await store.close();
  }
}

/**
 * Runs the idempotent ObjectLayer identity migration under the Cyberia profile, links every
 * materialization to its definition by cid, and binds every label that has one definition.
 * Exits when a label has several definitions and no binding.
 * @param {import('../src/projects/cyberia/catalog/object-layer-catalog.js').CatalogModels} models
 * @param {{host:string,path:string}} [context] - Host the models belong to; the Object Layer
 *   authority states legacy documents canonical, a consumer states them drafts to publish.
 */
async function runIdentityMigration(models, context) {
  const result = await models.ObjectLayer.migrateIdentity({
    profile: CyberiaObjectLayerProfile,
    origin: isObjectLayerAuthority(context) ? 'canonical' : 'draft',
  });
  if (result.migrated > 0) logger.info(`Migrated ${result.migrated} ObjectLayer document(s) to content identity`);
  if (result.originsSet > 0) logger.info(`Stated the origin of ${result.originsSet} ObjectLayer document(s)`);
  if (result.indexesDropped.length > 0)
    logger.info(`Dropped legacy ObjectLayer index(es): ${result.indexesDropped.join(', ')}`);
  if (result.bindings > 0) logger.info(`Recorded ${result.bindings} legacy ledger binding(s) in ItemLedger`);
  for (const binding of result.unbound) {
    logger.warn(
      `Legacy on-chain ledger of "${binding.itemId}" (${binding.contractAddress} / ${binding.tokenId}) was dropped from the document; index it with "cyberia chain bind --cid ${binding.objectLayerCid}"`,
    );
  }
  // Materializations reference their definition by cid; their indexes hold one per definition.
  const materializations = {
    AtlasSpriteSheet: DataBaseProviderService.getModel('AtlasSpriteSheet', context),
    ObjectLayerRenderFrames: DataBaseProviderService.getModel('ObjectLayerRenderFrames', context),
  };
  const indexed = await materializations.ObjectLayerRenderFrames.migrateFormat();
  if (indexed > 0) logger.info(`Moved ${indexed} editor source(s) to indexed pixel frames`);
  const materialized = await models.ObjectLayer.migrateMaterializations(materializations);
  if (materialized.linked > 0)
    logger.info(`Linked ${materialized.linked} materialization(s) to their definition by cid`);
  if (materialized.unowned > 0)
    logger.warn(
      `Removed ${materialized.unowned} materialization(s) no definition referenced; sweep their Files with "node bin db --clean-fs-collection"`,
    );
  for (const [name, Model] of Object.entries(materializations)) {
    const indexesDropped = await Model.syncIndexes();
    if (indexesDropped.length > 0) logger.info(`Dropped legacy ${name} index(es): ${indexesDropped.join(', ')}`);
  }
  const dropped = await dropConsumerCanonicalPins({
    Ipfs: DataBaseProviderService.getModel('Ipfs', context),
    options: context,
  });
  if (dropped > 0)
    logger.info(`Dropped ${dropped} canonical-bytes pin record(s); the Object Layer authority holds them`);
  const seeded = await seedItemCatalog(models);
  if (seeded.bound > 0) logger.info(`Bound ${seeded.bound} item label(s) to their single definition`);
  for (const { itemId, cids, reason } of seeded.refused)
    logger.error(`Item "${itemId}" stays unbound: ${reason} (${cids.join(', ')})`);
  if (seeded.ambiguous.length > 0) {
    for (const { itemId, cids } of seeded.ambiguous) {
      logger.error(`Item "${itemId}" has ${cids.length} definitions and no binding: ${cids.join(', ')}`);
    }
    logger.error(
      `Bind each label with POST /${API_BASE_PATH}/cyberia-item-catalog { itemId, objectLayerCid, expectedCid: '' } before writing`,
    );
    process.exit(1);
  }
}

/** The product repositories whose checkouts the content and deployment roots name. */
const CONTENT_SOURCE = 'cyberia-content';
const DEPLOYMENT_SOURCE = 'cyberia-deployment';

/**
 * A product repository of the catalog.
 * @param {string} name
 * @returns {{name:string, repository:string, profile:string}}
 */
const releaseRepository = (name) => {
  const entry = cyberiaCatalog.releaseRepositories.find((repository) => repository.name === name);
  if (!entry) throw new Error(`${name} is not a product repository: see cyberia release list`);
  return entry;
};

/** The product repositories the deployment lock pins: every one but the deployment, which holds it. */
const lockedRepositories = () => cyberiaCatalog.releaseRepositories.filter(({ name }) => name !== DEPLOYMENT_SOURCE);

/**
 * Runs a package script of the catalog: a shell command line, as npm runs it, with the installed commands of this
 * package first on the PATH.
 * @param {string} name
 * @param {Object<string, string>} [env] - The shell environment by default.
 * @returns {{code: number}}
 */
const runPackageScript = (name, env = shellEnvFactory()) =>
  runCommandSync('sh', ['-c', cyberiaCatalog.packageScripts[name]], {
    env: { ...env, PATH: [nodePath.resolve('node_modules/.bin'), env.PATH].filter(Boolean).join(nodePath.delimiter) },
    inherit: true,
  });

/**
 * The code graph directory of each product repository, by name, while Graphify is on.
 * @param {boolean} [flag] - `--graphify` or `--no-graphify`.
 * @returns {Object<string,string>}
 */
const codeGraphs = (flag) =>
  releaseGraphs(cyberiaCatalog.releaseRepositories, graphifyEnabled(flag, cyberiaCatalog.graphify));

/**
 * Refuses a release whose code graphs are not fresh at the revisions it ships.
 * @param {Object<string,string>} revisions - The revision to check, by repository name.
 * @param {boolean} [flag] - `--graphify` or `--no-graphify`.
 */
const assertFreshGraphs = (revisions, flag) => {
  const stale = Object.entries(codeGraphs(flag))
    .filter(([name]) => revisions[name])
    .map(([name, out]) => {
      const root = checkoutDir(name);
      const args = ['graphify', root, '--out', out, '--revision', revisions[name], '--check'];
      return { name, root, out, ...underpostCommandJson(args) };
    })
    .filter(({ fresh }) => !fresh);
  if (!stale.length) return;
  throw new Error(
    [
      ...stale.map(({ name, root, out, reason }) => `${name}: the code graph ${nodePath.join(root, out)} ${reason}`),
      `Run cyberia release build ${stale.map(({ name }) => name).join(' ')} --commit, then cyberia release lock ` +
        '--commit; --no-graphify releases without code graphs',
    ].join('\n'),
  );
};

/**
 * The repository a checkout tracks, as `owner/repo`: its origin.
 * @param {string} dir
 * @returns {string}
 */
const checkoutRepository = (dir) => {
  const origin = remoteUrl(dir);
  const slug = githubSlug(origin);
  if (!slug) throw new Error(`The origin of ${dir} is not a GitHub repository: ${origin}`);
  return slug;
};

/**
 * The absolute checkout of a product repository: the content and deployment roots, else the nested checkout.
 * @param {string} name - A `releaseRepositories` name.
 * @returns {string}
 */
const checkoutDir = (name) =>
  ({ [CONTENT_SOURCE]: contentRoot(), [DEPLOYMENT_SOURCE]: deploymentRoot() })[name] || nodePath.resolve(name);

const deploymentLockPath = (root = deploymentRoot()) => nodePath.join(root, SOURCE_LOCK_FILE);

/**
 * The lock of a deployment checkout, checked against the catalog: it pins each locked repository, under
 * the same repository, and nothing else.
 * @param {string} [root] - The deployment checkout; {@link deploymentRoot} by default.
 * @returns {{lockVersion:number, sources:Object<string,Object>}}
 */
const deploymentLock = (root) => {
  const file = deploymentLockPath(root);
  let lock;
  try {
    lock = readSourceLockFile(file);
  } catch (error) {
    throw new Error(`${error.message}: run cyberia release lock --commit, then cyberia release publish --channel <channel>`);
  }
  const names = lockedRepositories()
    .map(({ name }) => name)
    .sort();
  const pinned = Object.keys(lock.sources);
  if (pinned.join() !== names.join())
    throw new Error(`${file} pins ${pinned.join(', ')}, not ${names.join(', ')}: run cyberia release lock`);
  for (const { name, repository } of lockedRepositories())
    if (lock.sources[name].repository !== repository)
      throw new Error(`${file} pins ${name} from ${lock.sources[name].repository}, not ${repository}`);
  return lock;
};

/**
 * Commander parser for the repeatable `<logic-event-id>:<audio-code>` flag.
 *
 * @function eventAudioBindingFactory
 * @param {string} flag - Flag name, used in the usage error.
 * @returns {(value: string, previous: Array<{event: string, code: string}>) => Array<{event: string, code: string}>} Accumulating parser.
 * @memberof CyberiaCLI
 */
const eventAudioBindingFactory =
  (flag) =>
  (value, previous = []) => {
    try {
      return previous.concat([parseEventAudioBinding(value)]);
    } catch {
      throw new InvalidArgumentError(`${flag} expects <logic-event-id>:<audio-code>`);
    }
  };

/** @type {Function} */
const logger = loggerFactory(import.meta);

/**
 * Reads the comma-separated item-id argument of the `ol` command.
 *
 * @param {string} [itemId] - The raw command argument.
 * @returns {string[]} Trimmed, non-empty item ids.
 */
const parseItemIds = (itemId) =>
  itemId
    ? itemId
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean)
    : [];

/**
 * Applies the `ol` stat policy (`--normalize-stats`, `--random-stats`,
 * `--min-stat`, `--max-stat`) to one object layer before it is written.
 * Marks the path on a Mongoose document so the save carries it; a plain
 * payload needs no mark. A policy that changes nothing leaves the stats alone.
 *
 * @param {{ data: { item: { id: string, type: string }, stats: Object }, markModified?: Function }} objectLayer
 * @param {import('../src/projects/cyberia/stats/stat-balance.js').StatPolicy} policy
 * @returns {boolean} Whether the stats were rewritten.
 */
const applyStatPolicy = (objectLayer, policy) => {
  if (!statPolicyActive(policy)) return false;
  const { stats, item } = objectLayer.data;
  objectLayer.data.stats = balanceStats({
    stats: typeof stats?.toObject === 'function' ? stats.toObject() : stats,
    itemType: item.type,
    policy,
  });
  if (typeof objectLayer.markModified === 'function') objectLayer.markModified('data.stats');
  logger.info(
    `Stats for '${objectLayer.data.item.id}' (${objectLayer.data.item.type}): ${JSON.stringify(objectLayer.data.stats)}`,
  );
  return true;
};

/**
 * Finds the asset type directory that holds one item id.
 *
 * @param {string} itemId - Object layer item id.
 * @returns {{ type: string, folder: string }|null} The type and folder, or null when absent.
 */
const findAssetFolder = (itemId) => {
  for (const type of Object.keys(itemTypes)) {
    const folder = `./src/client/public/cyberia/assets/${type}/${itemId}`;
    if (fs.existsSync(folder) && fs.statSync(folder).isDirectory()) return { type, folder };
  }
  return null;
};

/**
 * Resolves the stored item ids one `ol` action works on.
 *
 * The scope is the item-id argument, one instance, or the whole ObjectLayer
 * collection. Only ids the collection holds survive, so an action can never
 * create an object layer. Exits when the scope resolves to nothing.
 *
 * @param {Object} params
 * @param {import('mongoose').Model} params.ObjectLayer - Mongoose ObjectLayer model.
 * @param {string} [params.itemId] - The comma-separated item-id argument.
 * @param {string} [params.instance] - Instance code from `--instance`.
 * @param {string} params.host - Deploy host.
 * @param {string} params.path - Deploy path.
 * @param {string} params.action - The flag being served, for the log lines.
 * @returns {Promise<string[]>} Item ids to work on.
 */
const selectScopedItemIds = async ({ itemId, instance, host, path, action }) => {
  let storedItemIds;
  if (instance) {
    try {
      storedItemIds = await fetchInstanceObjectLayerItemIds(getInstanceModels({ host, path }), instance);
    } catch (instanceError) {
      logger.error(instanceError.message);
      process.exit(1);
    }
    logger.info(`Instance '${instance}' runs on ${storedItemIds.length} stored object layer(s)`);
  } else {
    storedItemIds = await boundItemIds(catalogModels({ host, path }));
  }

  const { itemIds, missingItemIds } = ObjectLayerEngine.selectStoredItemIds({
    storedItemIds,
    requestedItemIds: parseItemIds(itemId),
  });

  const scope = instance ? `instance '${instance}'` : 'the item catalog';
  if (missingItemIds.length > 0) logger.warn(`Not in ${scope}, skipped: ${missingItemIds.join(', ')}`);
  if (itemIds.length === 0) {
    logger.error(`No object layer of ${scope} matches the requested item-id(s) for ${action}`);
    process.exit(1);
  }
  return itemIds;
};

/** Resolves every name of the compose gateway to this host, in one identified /etc/hosts block. */
const installCyberiaDockerHostAliases = () => {
  const aliases = gatewayHostAliases('dd-cyberia');
  try {
    const { changed } = etcHostFactory(aliases, {
      append: true,
      blockId: 'dd-cyberia-docker-compose',
    });
    return { aliases, changed };
  } catch (error) {
    if (error?.code === 'EACCES' || error?.code === 'EPERM')
      throw new Error('Cannot update /etc/hosts for Cyberia Docker aliases. Re-run the workflow as root.');
    throw error;
  }
};

/** The command tree: the one registry of every command, its options and its handler. */
const program = new Command();

try {
  registerStatCommands(program);

  /** @type {string} */
  const version = CYBERIA_VERSION;

  program
    .name('cyberia')
    .description(
      `    cyberia online network object layer management ${version}
      https://services.cyberiaonline.com/object-layer-engine`,
    )
    .version(version);

  const content = program
    .command('content')
    .description(
      'Content lifecycle: the artifact, sagas, imports, object layers, audio, the item catalog, map owners, populations, content releases and baselines',
    );
  const instanceCommand = program
    .command('instance')
    .description('Runtime worlds: list them, export and import their snapshots, and their presentation hints');

  content
    .command('object-layer [item-id]')
    .option(
      '--to-atlas-sprite-sheet [dim]',
      'Rebuild the render of stored object layers and publish the definitions that name it, optionally capped to a dimension (default: auto-calculated based on frame count)',
    )
    .option('--show-atlas-sprite-sheet', 'Save and open the primary render of the definition an item-id is bound to')
    .option(
      '--import',
      'Import specific item-id(s) passed as comma-separated command argument: from an instance backup with --instance (e.g. ol hatchet,sword --instance FOREST --import), else from the asset tree with --client-public',
    )
    .option(
      '--sync',
      'Bring stored object layers in line with the current profile, stats and schema, and derive their upscaled render and idle preview again; the render contract never changes (e.g. ol hatchet --sync, or ol --sync for all)',
    )
    .option(
      '--instance <instance-code>',
      'Limit --sync and --to-atlas-sprite-sheet to the object layers one instance runs on, or make --import restore item(s) from that instance backup under engine-private (e.g. ol hatchet --instance FOREST --import)',
    )
    .option(
      '--normalize-stats',
      'Clamp every stat of each object layer the action writes into the semantic bounds of its item type',
    )
    .option(
      '--random-stats',
      'Regenerate every stat of each object layer the action writes, with random signed modifiers',
    )
    .option(
      '--min-stat <value>',
      'Lowest value --random-stats or --normalize-stats may leave (default: -100)',
      parseInt,
    )
    .option(
      '--max-stat <value>',
      'Highest value --random-stats or --normalize-stats may leave (default: 100)',
      parseInt,
    )
    .option(
      '--upscale <px-factor>',
      `Pixels per cell of the upscaled derived render; the factor is part of the render metadata, so on its own it rebuilds the render (default: ${DEFAULT_ATLAS_UPSCALE_FACTOR})`,
      parseInt,
    )
    .option(
      '--import-types [object-layer-type]',
      'Batch import by object layer type from the asset tree, needs --client-public (e.g. skin,floors or all)',
    )
    .option('--show-frame [direction-frame]', 'View object layer frame for given item-id e.g. 08_0 (default: 08_0)')
    .option('--env-path <env-path>', 'Env path e.g. ./engine-private/conf/dd-cyberia/.env.development')
    .option('--mongo-host <mongo-host>', 'Mongo host override')
    .option('--drop', 'Drop existing data before importing (needs --confirm <deploy-id>; never part of a deploy)')
    .option('--confirm <deploy-id>', 'Confirm a destructive action against this deploy id')
    .option('--release <release-id>', 'Work on the content release database of this id instead of the workspace')
    .option(
      '--client-public',
      'Keep src/client/public/cyberia/assets consistent with the operation: an import reads the asset tree (without --instance), every item an action writes has its frames and metadata written there from MongoDB, and --drop removes the folders of the dropped items',
    )
    .option('--dev', SANDBOX_DEV_HELP)
    .action(
      /**
       * Main action handler for the `ol` command.
       * Manages object layer import, frame viewing, atlas generation, and atlas display.
       *
       * @param {string|undefined} itemId - Optional item ID argument.
       * @param {Object} options - Command options parsed by Commander.
       * @param {boolean} options.import - Import specific item-id(s) from the command argument (comma-separated).
       * @param {boolean} options.sync - Bring stored item(s) and their derived renders in line.
       * @param {string} options.instance - Instance code whose object layers --sync reprocesses.
       * @param {boolean} options.normalizeStats - Clamp the stats of every object layer the action writes to its type's bounds.
       * @param {boolean} options.randomStats - Regenerate the stats of every object layer the action writes.
       * @param {number} [options.minStat] - Lowest value --random-stats may draw.
       * @param {number} [options.maxStat] - Highest value --random-stats may draw.
       * @param {number} options.upscale - Pixels per cell of the upscaled render.
       * @param {boolean|string} options.importTypes - Object layer types to batch import (e.g., 'all', 'skin,floor') or `false`.
       * @param {boolean|string} options.showFrame - Direction-frame string (e.g., '08_0') or `true` for default.
       * @param {string} options.envPath - Path to the `.env` file.
       * @param {string} options.mongoHost - MongoDB host override.
       * @param {boolean|string} options.toAtlasSpriteSheet - Atlas dimension or `true` for auto-calc.
       * @param {boolean} options.showAtlasSpriteSheet - Whether to display the atlas sprite sheet.
       * @param {boolean} options.drop - Whether to drop existing data before importing.
       * @param {boolean} options.clientPublic - Keep the asset tree consistent with the operation.
       * @param {boolean} options.dev - Force development environment.
       * @returns {Promise<void>}
       * @memberof CyberiaCLI
       */
      async (
        itemId,
        options = {
          import: false,
          sync: false,
          instance: '',
          upscale: DEFAULT_ATLAS_UPSCALE_FACTOR,
          importTypes: false,
          normalizeStats: false,
          randomStats: false,
          showFrame: '',
          envPath: '',
          mongoHost: '',
          toAtlasSpriteSheet: '',
          showAtlasSpriteSheet: false,
          drop: false,
          clientPublic: false,
          dev: false,
        },
      ) => {
        const upscaleFactor = options.upscale ?? DEFAULT_ATLAS_UPSCALE_FACTOR;
        if (!Number.isInteger(upscaleFactor) || upscaleFactor < 1) {
          logger.error('--upscale takes a whole pixel factor of 1 or more');
          process.exit(1);
        }

        const { deployId, host, path, db, valkey, owns, releaseDatabase, workspaceDatabase } = resolveDeployDb(options);
        if (options.drop) assertDestructiveConfirmation(options, deployId, 'ol --drop');

        logger.info('env', {
          env: options.envPath,
          deployId,
          host,
          path,
          release: options.release || '',
        });

        const rebuildAtlases = ObjectLayerEngine.selectAtlasRebuild(options);
        const writes = Boolean(options.import || options.sync || options.importTypes || options.drop || rebuildAtlases);

        // Content that pins Object Layer references is migrated with the collection, so its
        // collections load for every flow. `--instance` reads the world the runtime reads. A write
        // draws the map previews again and reaches the game servers that serve its content.
        const contentApis = ['cyberia-quest', 'cyberia-action'];
        const instanceApis = options.instance
          ? ['cyberia-instance', 'cyberia-instance-conf', 'cyberia-map', 'cyberia-skill', 'cyberia-entity-type-default']
          : [];
        const writeApis = writes
          ? ['cyberia-map', 'cyberia-instance', 'cyberia-content-release', 'cyberia-server-registry'].filter(owns)
          : [];

        await DataBaseProviderService.load({
          apis: [
            ...new Set([
              ...ITEM_DEFINITION_APIS,
              ...(owns('item-ledger') ? ['item-ledger'] : []),
              ...contentApis,
              ...instanceApis,
              ...writeApis,
            ]),
          ],
          host,
          path,
          db,
        });

        /** @type {import('mongoose').Model} */
        const ObjectLayerRenderFrames = DataBaseProviderService.getModel('object-layer-render-frames', { host, path });
        /** @type {import('mongoose').Model} */
        const AtlasSpriteSheet = DataBaseProviderService.getModel('atlas-sprite-sheet', { host, path });

        // A model handle binds to one connection, and the health monitor replaces that
        // connection when it drops. A batch that runs for minutes therefore resolves its
        // models per item instead of holding the handles it started with.
        const models = () => catalogModels({ host, path });

        /** With --client-public, the asset trees follow an item the action wrote: its stored frames and metadata. */
        const writeClientPublic = async (objectLayer) => {
          if (!options.clientPublic || !objectLayer) return;
          const stored = await ObjectLayerRenderFrames.findOne({ objectLayerCid: objectLayer.cid }).lean();
          if (!stored) return;
          await ObjectLayerEngine.writeStaticFrameAssets({
            basePaths: ObjectLayerEngine.clientPublicPaths({ host, path }),
            itemType: objectLayer.data.item.type,
            itemId: objectLayer.data.item.id,
            objectLayerRenderFramesData: ObjectLayerRenderFrames.sourceOf(stored),
            objectLayerData: ObjectLayerEngine.payloadOf(objectLayer),
            cellPixelDim: upscaleFactor,
          });
        };

        /* Bounds fail here, before any write, rather than on the first item. */
        const statPolicy = {
          normalize: !!options.normalizeStats,
          random: !!options.randomStats,
          min: options.minStat,
          max: options.maxStat,
        };
        if (statPolicyActive(statPolicy)) {
          try {
            resolveStatBounds('', statPolicy);
          } catch (boundsError) {
            logger.error(`--min-stat/--max-stat: ${boundsError.message}`);
            process.exit(1);
          }
        } else if (statPolicy.min !== undefined || statPolicy.max !== undefined) {
          logger.warn('--min-stat and --max-stat only bound --random-stats and --normalize-stats, ignored');
        }

        if (options.instance && !options.sync && !rebuildAtlases && !options.import) {
          logger.warn('--instance only narrows --sync and --to-atlas-sprite-sheet, or sources --import, ignored');
        }

        /** The labels the flows below wrote; `all` once a flow wrote every label. */
        const touched = { itemIds: new Set(), all: false };

        if (writes) {
          // A write invalidates the engine caches it changes, so the running engine serves it at once.
          await connectEngineCache({ host, path, valkey });
          // Idempotent migration: every document carries its content identity and every label its
          // binding before a write lands. A read-only subcommand stays free of side effects.
          await runIdentityMigration(models(), { host, path });
        }

        if (options.drop) {
          // Parse comma-separated item IDs for targeted drop; if none provided, drop everything
          const dropItemIds = itemId
            ? itemId
                .split(',')
                .map((id) => id.trim())
                .filter(Boolean)
            : null;
          const isTargetedDrop = dropItemIds && dropItemIds.length > 0;

          if (isTargetedDrop) {
            logger.info(`Targeted drop for item(s): ${dropItemIds.join(', ')}`);
          } else {
            logger.info('Dropping ALL object layer data');
          }

          // Every definition that carries a dropped label goes, with its label binding, and with
          // --client-public its folder in the asset trees.
          const report = await purgeObjectLayers({
            options: { host, path, extension: cyberiaStudio },
            filter: isTargetedDrop ? { 'data.item.id': { $in: dropItemIds } } : {},
            pruneOrphans: true,
            assets: Boolean(options.clientPublic),
          });
          if (isTargetedDrop) for (const droppedItemId of dropItemIds) touched.itemIds.add(droppedItemId);
          else touched.all = true;

          logger.info(
            `Dropped: ${report.objectLayers} ObjectLayer, ${report.renderFrames} RenderFrames, ${report.atlases} AtlasSpriteSheet, ${report.files} File (atlas)`,
          );
          logger.info(
            `IPFS cleanup: ${report.unpinned} CIDs unpinned, ${report.pinRecords} pin record(s) dropped, ${report.mfsPaths} MFS path(s) removed`,
          );
          for (const { cid, itemId: keptItemId } of report.kept)
            logger.warn(`Kept ${cid} ("${keptItemId}"): registered in ItemLedger`);
        }

        // ── Handle --sync (stored item-id(s)) ────────────────────────────
        // Brings each definition in scope in line with the current profile, stats and schema, and
        // with --random-stats or --normalize-stats; only a changed definition is written. Then its
        // upscaled render and idle preview are derived again. The render contract never changes.
        if (options.sync) {
          const selectedItemIds = await selectScopedItemIds({
            itemId,
            instance: options.instance,
            host,
            path,
            action: '--sync',
          });

          logger.info(`Sync of ${selectedItemIds.length} stored item(s)`);
          const tally = { written: 0, updated: 0, unchanged: 0, missing: 0, failed: [] };

          // Isolated per item, for the same reason the render rebuild is.
          for (const currentItemId of selectedItemIds) {
            try {
              const { definition, written } = await reviseItemDefinition({
                models: models(),
                itemId: currentItemId,
                revise: (payload) => applyStatPolicy(payload, statPolicy),
                options: { host, path },
              });
              const { status } = await AtlasSpriteSheetStore.syncDerivedRenders({
                objectLayerCid: definition?.cid,
                options: { host, path },
              });
              await writeClientPublic(definition);
              touched.itemIds.add(currentItemId);
              if (written) tally.written++;
              tally[status]++;
              if (status === 'missing')
                logger.warn(`No render stored for '${currentItemId}'; build it with --to-atlas-sprite-sheet`);
              else
                logger.info(
                  `Synced '${currentItemId}': ${written ? 'definition written, ' : ''}derived renders ${status}`,
                );
            } catch (syncError) {
              logger.error(`Sync failed for '${currentItemId}': ${syncError.message}`);
              tally.failed.push(currentItemId);
            }
          }

          logger.info(
            `Sync done: ${tally.written} definition(s) written; derived renders ${tally.updated} updated, ` +
              `${tally.unchanged} unchanged, ${tally.missing} without a render; ${tally.failed.length} failed`,
          );
          if (tally.failed.length > 0) {
            logger.warn(`Rerun for the failed item(s): ${tally.failed.join(',')}`);
          }
        }

        // ── Handle --import --instance: restore item(s) from the instance backup ──
        // The backup in the content artifact is the authority for the item id: every document it
        // holds for the item replaces the database's, rather than regenerating from the asset
        // directory. The item never touches the stat policy — the backup already states its stats.
        if (options.import && options.instance) {
          const itemIds = parseItemIds(itemId);
          if (itemIds.length === 0) {
            logger.error(
              'item-id is required for --import --instance (e.g. ol hatchet,sword --instance FOREST --import)',
            );
            process.exit(1);
          }
          const backupDir = contentArtifact().instanceDir(options.instance);
          logger.info(`Restoring ${itemIds.length} item(s) from instance backup '${options.instance}'`);
          let restored = 0;
          for (const currentItemId of itemIds) {
            try {
              const summary = await restoreObjectLayerBackup({
                backupDir,
                itemId: currentItemId,
                options: { host, path },
                clientPublic: Boolean(options.clientPublic),
              });
              logger.info(`Restored '${currentItemId}' from backup`, summary);
              touched.itemIds.add(currentItemId);
              restored++;
            } catch (restoreError) {
              logger.error(`Restore failed for '${currentItemId}': ${restoreError.message}`);
            }
          }
          // The replaced atlases took their renders out of reach; prune what no atlas points at.
          await AtlasSpriteSheetStore.pruneOrphanRenders({ options: { host, path } });
          logger.info(`Instance restore done: ${restored}/${itemIds.length} item(s)`);
        }

        if (options.import && !options.instance && !options.clientPublic) {
          logger.error(
            '--import needs a source: --instance <code> for a backup, or --client-public for the asset tree',
          );
          process.exit(1);
        }
        if (options.importTypes && !options.clientPublic) {
          logger.error('--import-types reads the asset tree and needs --client-public');
          process.exit(1);
        }

        // ── Handle --import --client-public (specific item-id(s) from the asset tree) ──
        if (options.import && !options.instance) {
          const itemIds = parseItemIds(itemId);
          if (itemIds.length === 0) {
            logger.error(
              'item-id is required for --import --client-public (comma-separated item IDs, e.g. ol hatchet,sword --client-public --import)',
            );
            process.exit(1);
          }
          logger.info(`Importing specific item(s) from the asset directory: ${itemIds.join(', ')}`);

          for (const currentItemId of itemIds) {
            const found = findAssetFolder(currentItemId);
            if (!found) {
              logger.error(
                `Item-id '${currentItemId}' not found in any asset type directory (${Object.keys(itemTypes).join(', ')})`,
              );
              continue;
            }
            logger.info(`Found item '${currentItemId}' in type '${found.type}' at ${found.folder}`);

            const { objectLayerRenderFramesData, objectLayerData } =
              await ObjectLayerEngine.buildObjectLayerDataFromDirectory({
                folder: found.folder,
                objectLayerType: found.type,
                objectLayerId: currentItemId,
              });
            applyStatPolicy(objectLayerData, statPolicy);

            const expectedCid = await findBoundCid(models(), currentItemId);
            const objectLayer = await ObjectLayerEngine.persistObjectLayerDocuments({
              models: models(),
              objectLayerRenderFramesData,
              objectLayerData,
              persistOptions: { upscaleFactor, options: { host, path } },
            });
            await bindItem({
              models: models(),
              itemId: currentItemId,
              objectLayerCid: objectLayer.cid,
              expectedCid,
              source: 'content',
              options: { host, path },
            });
            await writeClientPublic(objectLayer);
            touched.itemIds.add(currentItemId);

            console.log(objectLayer.toObject());
          }
        }

        // ── Handle --import-types (batch by type) ────────────────────────
        if (options.importTypes) {
          /** @type {boolean} */
          const isImportAll = options.importTypes === 'all';

          /** @type {string[]} */
          const argItemTypes = isImportAll ? Object.keys(itemTypes) : options.importTypes.split(',');

          /**
           * Accumulated object layer data keyed by objectLayerId.
           * @type {Object<string, import('../src/projects/cyberia/object-layer/object-layer.js').ObjectLayerData>}
           */
          const objectLayers = {};

          // When importing all types, pre-fetch the bound labels so they are skipped entirely
          /** @type {Set<string>} */
          const existingItemIds = new Set();
          if (isImportAll) {
            for (const boundId of await boundItemIds(models())) existingItemIds.add(boundId);
            if (existingItemIds.size > 0) {
              logger.info(`Skipping ${existingItemIds.size} existing item(s): ${[...existingItemIds].join(', ')}`);
            }
          }

          for (const argItemType of argItemTypes) {
            await pngDirectoryIteratorByObjectLayerType(
              argItemType,
              async ({ path: framePath, objectLayerType, objectLayerId, direction, frame }) => {
                // Skip items that already exist in the database (bulk import only)
                if (isImportAll && existingItemIds.has(objectLayerId)) return;

                console.log(framePath, { objectLayerType, objectLayerId, direction, frame });

                // On first encounter of an objectLayerId, build its data from the asset directory
                if (!objectLayers[objectLayerId]) {
                  const folder = `./src/client/public/cyberia/assets/${objectLayerType}/${objectLayerId}`;
                  const { objectLayerRenderFramesData, objectLayerData } =
                    await ObjectLayerEngine.buildObjectLayerDataFromDirectory({
                      folder,
                      objectLayerType,
                      objectLayerId,
                    });
                  applyStatPolicy(objectLayerData, statPolicy);
                  objectLayers[objectLayerId] = { ...objectLayerData, objectLayerRenderFramesData };
                }
              },
            );
          }

          for (const objectLayerId of Object.keys(objectLayers)) {
            const entry = objectLayers[objectLayerId];

            // A bulk import of every type skips atlas generation; `--to-atlas-sprite-sheet`
            // or a targeted `--import` builds the atlas for an item that needs one.
            const expectedCid = await findBoundCid(models(), objectLayerId);
            const objectLayer = await ObjectLayerEngine.persistObjectLayerDocuments({
              models: models(),
              objectLayerRenderFramesData: entry.objectLayerRenderFramesData,
              objectLayerData: { data: entry.data },
              persistOptions: { generateAtlas: !isImportAll, upscaleFactor, options: { host, path } },
            });
            await bindItem({
              models: models(),
              itemId: objectLayerId,
              objectLayerCid: objectLayer.cid,
              expectedCid,
              source: 'content',
              options: { host, path },
            });
            await writeClientPublic(objectLayer);
            touched.itemIds.add(objectLayerId);

            console.log(objectLayer.toObject());
          }
        }

        // ── Handle --show-frame ──────────────────────────────────────────
        if (options.showFrame !== undefined) {
          if (!itemId) {
            logger.error('item-id is required for --show-frame');
            process.exit(1);
          }

          // Parse direction and frame (default: 08_0)
          /** @type {string} */
          const showFrameInput = options.showFrame === true ? '08_0' : options.showFrame;
          const [direction, frameIndex] = showFrameInput.split('_');
          /** @type {number} */
          const frameIndexNum = parseInt(frameIndex) || 0;

          logger.info(`Showing frame for item: ${itemId}, direction: ${direction}, frame: ${frameIndexNum}`);

          const objectLayer = await findBoundDefinition(models(), itemId);
          if (!objectLayer) {
            logger.error(`Item "${itemId}" is not bound to an Object Layer definition`);
            process.exit(1);
          }
          const stored = await ObjectLayerRenderFrames.findOne({ objectLayerCid: objectLayer.cid }).lean();
          if (!stored) {
            logger.error(`ObjectLayerRenderFrames not found for item: ${itemId}`);
            process.exit(1);
          }

          const objectLayerFrameDirections = getKeyframeDirectionsByCode(direction);
          if (objectLayerFrameDirections.length === 0) {
            logger.error(`Invalid direction code: ${direction}. Valid codes: 08, 18, 02, 12, 04, 14, 06, 16`);
            process.exit(1);
          }

          const objectLayerFrameDirection = objectLayerFrameDirections[0];
          const source = ObjectLayerRenderFrames.sourceOf(stored);
          const frames = source.frames[objectLayerFrameDirection];

          if (!frames || frames.length === 0) {
            logger.error(`No frames found for direction: ${objectLayerFrameDirection}`);
            process.exit(1);
          }

          if (frameIndexNum >= frames.length) {
            logger.error(
              `Frame index ${frameIndexNum} out of range. Available frames: 0-${
                frames.length - 1
              } for direction ${objectLayerFrameDirection}`,
            );
            process.exit(1);
          }

          const outputPath = `./${objectLayer.data.item.id}_${showFrameInput}.png`;

          await writeFrameImage({
            source,
            pixels: frames[frameIndexNum],
            imagePath: outputPath,
            cellPixelDim: upscaleFactor,
          });

          logger.info(`Frame saved to: ${outputPath}`);
          runCommandSync('firefox', [outputPath], { inherit: true });
        }

        // ── Handle --to-atlas-sprite-sheet ───────────────────────────────
        // Rebuilds the render, publishes the definition that names it and binds the item to it. The scope is the
        // same selection --sync uses: the given item-id(s), one instance, or the whole
        // collection. A bare --upscale asks for the same rebuild: the factor is part of the
        // layout, so it is part of the render contract.
        if (rebuildAtlases) {
          /** @type {number|null} */
          const maxAtlasDim =
            options.toAtlasSpriteSheet === true || options.toAtlasSpriteSheet === undefined
              ? null
              : parseInt(options.toAtlasSpriteSheet) || null;

          if (maxAtlasDim !== null) {
            const sizeRecommendation =
              maxAtlasDim < 2048
                ? ' (Warning: May be too small for all frames)'
                : maxAtlasDim > 4096
                  ? ' (Large size: ensure GPU compatibility)'
                  : ' (Recommended size)';
            logger.info(`Max atlas dimension: ${maxAtlasDim}x${maxAtlasDim}${sizeRecommendation}`);
          }

          const selectedItemIds = await selectScopedItemIds({
            itemId,
            instance: options.instance,
            host,
            path,
            action: '--to-atlas-sprite-sheet',
          });

          logger.info(`Atlas rebuild for ${selectedItemIds.length} stored item(s) at ${upscaleFactor}px per cell`);
          const tally = { rebuilt: 0, skipped: 0, failed: [] };

          // One item at a time, isolated: a long batch runs through IPFS and can
          // meet a dropped database connection, and a rerun of a failed item is a
          // no-op for every item that already succeeded.
          for (const currentItemId of selectedItemIds) {
            try {
              const objectLayer = await findBoundDefinition(models(), currentItemId);
              const rebuilt =
                objectLayer &&
                (await ObjectLayerEngine.rebuildItemRender({
                  models: models(),
                  objectLayer,
                  upscaleFactor,
                  maxAtlasDim,
                  revise: (payload) => applyStatPolicy(payload, statPolicy),
                  options: { host, path },
                }));
              if (!rebuilt) {
                logger.warn(`No render frames stored for '${currentItemId}', skipped`);
                tally.skipped++;
                continue;
              }
              await bindItem({
                models: models(),
                itemId: currentItemId,
                objectLayerCid: rebuilt.definition.cid,
                expectedCid: objectLayer.cid,
                source: 'revise',
                options: { host, path },
              });

              const { metadata } = rebuilt.atlas;
              const frameCount = Object.values(metadata.frames).reduce((sum, frames) => sum + frames.length, 0);
              logger.info(
                `Atlas for '${currentItemId}': ${metadata.atlasWidth}x${metadata.atlasHeight} cells, ` +
                  `${frameCount} frames packed`,
              );
              await writeClientPublic(rebuilt.definition);
              touched.itemIds.add(currentItemId);
              tally.rebuilt++;
            } catch (rebuildError) {
              logger.error(`Atlas rebuild failed for '${currentItemId}': ${rebuildError.message}`);
              tally.failed.push(currentItemId);
            }
          }

          logger.info(
            `Atlas rebuild done: ${tally.rebuilt} rebuilt, ${tally.skipped} without render frames, ` +
              `${tally.failed.length} failed`,
          );
          if (tally.failed.length > 0) {
            logger.warn(`Rerun for the failed item(s): ${tally.failed.join(',')}`);
          }
        }

        // ── Handle --show-atlas-sprite-sheet ─────────────────────────────
        if (options.showAtlasSpriteSheet) {
          if (!itemId) {
            logger.error('item-id is required for --show-atlas-sprite-sheet');
            process.exit(1);
          }

          logger.info(`Looking up atlas sprite sheet for item: ${itemId}`);

          const objectLayer = await findBoundDefinition(models(), itemId);

          if (!objectLayer) {
            logger.error(`Item "${itemId}" is not bound to an Object Layer definition`);
            process.exit(1);
          }

          const atlasDoc = await AtlasSpriteSheet.findOne({ objectLayerCid: objectLayer.cid }).populate('fileId');

          if (!atlasDoc || !atlasDoc.fileId) {
            logger.error(
              `Atlas sprite sheet not found for item: ${itemId}. Generate it first with --to-atlas-sprite-sheet`,
            );
            process.exit(1);
          }

          const itemKey = objectLayer.data.item.id;
          const outputPath = `./${itemKey}-render.png`;

          await fs.writeFile(outputPath, atlasDoc.fileId.data);
          logger.info(`Primary render ${objectLayer.data.render?.cid} saved to: ${outputPath}`);

          // Open with firefox
          runCommandSync('firefox', [outputPath], { inherit: true });

          logger.info(
            `Atlas sprite sheet dimensions: ${atlasDoc.metadata.atlasWidth}x${atlasDoc.metadata.atlasHeight}`,
          );
        }

        // A write reaches what draws and serves the written labels: the map previews of this host
        // and the world previews that hold those maps, then the game servers, when the runtime
        // serves the content database the write went to.
        if (touched.all || touched.itemIds.size > 0) {
          if (owns('cyberia-map')) {
            const previews = await refreshMapPreviews({
              itemIds: touched.all ? null : [...touched.itemIds],
              options: { host, path },
            });
            logger.info(
              `Map previews: ${previews.drawn} drawn, ${previews.empty} without a picture, ${previews.failed.length} failed`,
            );
            if (owns('cyberia-instance')) {
              const worlds = await refreshWorldPreviews({ mapCodes: previews.codes, options: { host, path } });
              logger.info(`World previews: ${worlds.current} current, ${worlds.failed.length} failed`);
            }
          }
          const served = owns('cyberia-content-release')
            ? (await servedContent({ host, path }, workspaceDatabase)).database
            : workspaceDatabase;
          if (served === (releaseDatabase || workspaceDatabase)) {
            const reloads = await reloadContentServers({ host, path }, { mode: 'incremental' });
            const failed = reloads.filter(({ error }) => error);
            logger.info(`Object layers reloaded on ${reloads.length - failed.length} game server(s)`);
            for (const { url, error } of failed) logger.warn(`The reload of ${url} failed: ${error}`);
          } else logger.info(`The runtime serves ${served}: the game servers see this write once it is promoted`);
        }

        closeValkeyConnection({ host, path });
        await DataBaseProviderService.getProvider({ host, path }, 'mongoose').close();
      },
    )
    .description('Object layer management');

  // ── instance: Cyberia instance backup / restore ─────────────────────────
  instanceCommand
    .command('snapshot <instance-code>')
    .option(
      '--export [path]',
      'Replace a backup directory with the instance and its related documents (default: the instance sources ' +
        'of the cyberia-content checkout)',
    )
    .option(
      '--import [path]',
      'Import instance and related documents from a backup directory (preserveUUID, upsert); ' +
        'the content artifact backup by default',
    )
    .option(
      '--conf',
      'When used with --export or --import, only process cyberia-instance.json and cyberia-instance-conf.json',
    )
    .option(
      '--drop',
      'Drop all documents associated with the instance code before importing or as a standalone action (needs --confirm <deploy-id>; never part of a deploy)',
    )
    .option('--confirm <deploy-id>', 'Confirm a destructive action against this deploy id')
    .option(
      '--release <release-id>',
      'Import into, or export from, the content release database of this id instead of the workspace',
    )
    .option(
      '--client-public',
      'With --import, also write the frames and metadata of each object layer to the asset tree; ' +
        'otherwise the frames stay in MongoDB only',
    )
    .option('--env-path <env-path>', 'Env path e.g. ./engine-private/conf/dd-cyberia/.env.development')
    .option('--mongo-host <mongo-host>', 'Mongo host override')
    .option('--dev', SANDBOX_DEV_HELP)
    .option(
      '--sync-entities',
      'Drop the conf references whose entity-type default is gone, rewrite the placed entities by the defaults they resolve to, and report the skills their items trigger',
    )
    .description('Export/import a Cyberia instance with all related maps, entities and object layers')
    .action(async (instanceCode, options = {}) => {
      if (options.clientPublic && options.import === undefined) {
        logger.error('--client-public requires --import');
        process.exit(1);
      }

      // An explicitly named env must exist: falling through to the ambient `./.env` resolves the
      // instance against whatever deployment was loaded last, which is not the one the caller named.
      if (options.envPath && !fs.existsSync(options.envPath)) {
        logger.error(`Env file not found: ${options.envPath}`);
        process.exit(1);
      }
      // A missing `./.env` is not an error: a pod receives its environment from a Secret.
      const envPath = options.envPath || './.env';
      if (fs.existsSync(envPath)) dotenv.config({ path: envPath, override: true });

      if (options.dev && process.env.DEFAULT_DEPLOY_ID) {
        const deployDevEnvPath = `./engine-private/conf/${process.env.DEFAULT_DEPLOY_ID}/.env.development`;
        if (fs.existsSync(deployDevEnvPath)) {
          dotenv.config({ path: deployDevEnvPath, override: true });
        }
      }

      const deployId = process.env.DEFAULT_DEPLOY_ID;
      const host = process.env.DEFAULT_DEPLOY_HOST;
      const path = process.env.DEFAULT_DEPLOY_PATH;

      const confServerPath = `./engine-private/conf/${deployId}/conf.server.json`;
      if (!fs.existsSync(confServerPath)) {
        logger.error(`Server config not found: ${confServerPath}`);
        process.exit(1);
      }

      const { db, owns, releaseDatabase, valkey } = resolveDeployDb(options);
      if (options.drop) assertDestructiveConfirmation(options, deployId, 'instance --drop');

      logger.info('instance env', {
        env: options.envPath,
        deployId,
        host,
        path,
        release: options.release || '',
        releaseDatabase,
      });

      await DataBaseProviderService.load({
        apis: [
          'cyberia-instance',
          'cyberia-instance-conf',
          'cyberia-dialogue',
          'cyberia-map',
          'cyberia-entity',
          'cyberia-quest',
          'cyberia-action',
          'cyberia-skill',
          'cyberia-entity-type-default',
          'cyberia-saga',
          'cyberia-audio',
          'cyberia-map-audio-conf',
          'cyberia-economy',
          'cyberia-economic-item-policy',
          'cyberia-market',
          ...ITEM_DEFINITION_APIS,
          ...(owns('item-ledger') ? ['item-ledger'] : []),
        ],
        host,
        path,
        db,
      });

      const CyberiaInstance = DataBaseProviderService.getModel('cyberia-instance', { host, path });
      const CyberiaInstanceConf = DataBaseProviderService.getModel('cyberia-instance-conf', { host, path });
      const CyberiaDialogue = DataBaseProviderService.getModel('cyberia-dialogue', { host, path });
      const CyberiaMap = DataBaseProviderService.getModel('cyberia-map', { host, path });
      const CyberiaQuest = DataBaseProviderService.getModel('cyberia-quest', { host, path });
      const CyberiaAction = DataBaseProviderService.getModel('cyberia-action', { host, path });
      const CyberiaMarket = DataBaseProviderService.getModel('cyberia-market', { host, path });
      const CyberiaSkill = DataBaseProviderService.getModel('cyberia-skill', { host, path });
      const CyberiaEntityTypeDefault = DataBaseProviderService.getModel('cyberia-entity-type-default', { host, path });
      const CyberiaSaga = DataBaseProviderService.getModel('cyberia-saga', { host, path });
      const CyberiaAudio = DataBaseProviderService.getModel('cyberia-audio', { host, path });
      const CyberiaMapAudioConf = DataBaseProviderService.getModel('cyberia-map-audio-conf', { host, path });
      const ObjectLayer = DataBaseProviderService.getModel('object-layer', { host, path });
      const CyberiaItemCatalog = DataBaseProviderService.getModel('cyberia-item-catalog', { host, path });
      const File = DataBaseProviderService.getModel('file', { host, path });
      const models = { ObjectLayer, CyberiaItemCatalog };
      const economyModels = {
        CyberiaEconomy: DataBaseProviderService.getModel('cyberia-economy', { host, path }),
        CyberiaEconomicItemPolicy: DataBaseProviderService.getModel('cyberia-economic-item-policy', { host, path }),
      };

      // ── SYNC ENTITY-TYPE DEFAULTS ───────────────────────────────────
      if (options.syncEntities) {
        const result = await CyberiaEntityTypeDefaultService.syncInstance({ instanceCode }, { host, path });
        logger.info(`sync-entities ${instanceCode}`, {
          maps: result.mapCodes.length,
          references: result.entityDefaults.length,
          ...(result.dropped.length > 0 ? { dropped: result.dropped } : {}),
          ...(result.skills.length > 0 ? { skills: result.skills } : {}),
          ...(result.entitiesUpdated.length > 0
            ? { entitiesUpdated: result.entitiesUpdated.map(({ mapCode, entities }) => `${mapCode}:${entities}`) }
            : {}),
          ...(result.duplicates.length > 0 ? { duplicateReferencesDeleteOne: result.duplicates } : {}),
        });
        if (options.export === undefined && !options.import && !options.drop) {
          await DataBaseProviderService.getProvider({ host, path }, 'mongoose').close();
          return;
        }
      }

      // ── EXPORT ──────────────────────────────────────────────────────
      if (options.export !== undefined) {
        const instance = await CyberiaInstance.findOne({ code: instanceCode }).lean();
        if (!instance) {
          logger.error(`CyberiaInstance with code "${instanceCode}" not found`);
          await DataBaseProviderService.getProvider({ host, path }, 'mongoose').close();
          process.exit(1);
        }

        // Only a content checkout takes an export by default: an image holds its sources without history.
        const intoSource = !(typeof options.export === 'string' && options.export);
        if (intoSource && !hasContentCheckout()) {
          logger.error('This host holds no cyberia-content git checkout: name the directory of --export');
          await DataBaseProviderService.getProvider({ host, path }, 'mongoose').close();
          process.exit(1);
        }
        const target = intoSource ? instanceSourceDir(instanceCode) : options.export;
        // The export is a projection of what this instance references: it writes a fresh directory and
        // replaces the target with it once complete, so a document that drops out of the world leaves
        // the target, and a failed export leaves the target as it was. `--conf` rewrites two files of
        // the target and leaves the rest.
        const backupDir = options.conf
          ? target
          : fs.mkdtempSync(nodePath.join(os.tmpdir(), `instance-${instanceCode}-`));
        if (options.conf) fs.ensureDirSync(target);
        else process.once('exit', () => fs.removeSync(backupDir));
        logger.info('Exporting instance', { code: instanceCode, target });

        // Helper: export a File document to the files/ directory
        const exportFileDoc = async (fileId, fileKey) => {
          if (!fileId) return;
          const file = await File.findById(fileId).lean();
          if (!file) return;
          fs.outputJsonSync(`${backupDir}/files/${fileKey}.json`, fileBackup(file), { spaces: 2 });
        };

        // 1. Save instance document, thumbnail and world preview
        fs.writeJsonSync(`${backupDir}/cyberia-instance.json`, instance, { spaces: 2 });
        if (!options.conf && instance.thumbnail) {
          await exportFileDoc(instance.thumbnail, `thumb-instance-${instanceCode}`);
        }
        if (!options.conf && instance.preview) {
          await exportFileDoc(instance.preview, `preview-instance-${instanceCode}`);
        }
        logger.info('Exported CyberiaInstance', { code: instanceCode });

        // 1b. Export linked CyberiaInstanceConf (skillRules, equipmentRules, entityDefaults, etc.)
        // If no conf doc exists yet (instance created before auto-upsert logic), create one using
        // schema defaults — identical to the behaviour in CyberiaInstanceService.post().
        //
        // Compact first: a reference whose entity-type default is gone cannot be exported, and
        // writing it into the backup would carry the dangling id into every world restored from
        // it. Dropping it here repairs the live conf and the backup in one step.
        await CyberiaEntityTypeDefaultService.compactInstanceRefs({ host, path }, { instanceCode });
        let instanceConf =
          (await CyberiaInstanceConf.findOne({ instanceCode }).lean()) ||
          (instance.conf ? await CyberiaInstanceConf.findById(instance.conf).lean() : null);
        if (!instanceConf) {
          logger.info('No CyberiaInstanceConf found — creating default', { instanceCode });
          const created = await CyberiaInstanceConf.findOneAndUpdate(
            { instanceCode },
            { $setOnInsert: { instanceCode } },
            { upsert: true, returnDocument: 'after' },
          );
          // Back-fill the instance.conf ref if it was missing
          if (created && !instance.conf) {
            await CyberiaInstance.findByIdAndUpdate(instance._id, { conf: created._id });
          }
          instanceConf = created?.toObject ? created.toObject() : created;
        }
        if (instanceConf) {
          // `.lean()` skips the schema defaults, and a document an older schema wrote may carry a
          // value the schema now rejects or a field it retired; the backup holds the conf whole,
          // valid and declared only, so it imports back as-is.
          const economyCode = confEconomyCode(instanceConf);
          ({ conf: instanceConf } = await CyberiaInstanceConfService.coerceToSchema(instanceConf, CyberiaInstanceConf));
          fs.writeJsonSync(
            `${backupDir}/cyberia-instance-conf.json`,
            declaredDocument(CyberiaInstanceConf, instanceConf),
            { spaces: 2 },
          );
          logger.info('Exported CyberiaInstanceConf', { instanceCode });
          if (!options.conf) {
            const economy = await readEconomy(economyModels, economyCode);
            if (!economy)
              throw new Error(`Instance ${instanceCode} names economy ${economyCode}, which does not exist`);
            fs.writeJsonSync(`${backupDir}/cyberia-economy.json`, economy, { spaces: 2 });
            logger.info('Exported CyberiaEconomy', { economyCode, items: economy.items.length });
          }
        } else {
          logger.warn('Could not create or find CyberiaInstanceConf', { instanceCode });
        }

        if (options.conf) {
          logger.info('Instance export completed in --conf mode', {
            backupDir,
            exportedFiles: ['cyberia-instance.json', 'cyberia-instance-conf.json'],
          });
          await DataBaseProviderService.getProvider({ host, path }, 'mongoose').close();
          return;
        }

        // 2. Collect all map codes (instance maps + portal targets)
        const mapCodes = new Set(instance.cyberiaMapCodes || []);
        for (const portal of instance.portals || []) {
          if (portal.sourceMapCode) mapCodes.add(portal.sourceMapCode);
          if (portal.targetMapCode) mapCodes.add(portal.targetMapCode);
        }

        // 3. Export maps + thumbnails + Instance Map previews
        const maps = await CyberiaMap.find({ code: { $in: [...mapCodes] } }).lean();
        fs.ensureDirSync(`${backupDir}/maps`);
        for (const map of maps) {
          fs.writeJsonSync(`${backupDir}/maps/${map.code}.json`, map, { spaces: 2 });
          if (map.thumbnail) {
            await exportFileDoc(map.thumbnail, `thumb-map-${map.code}`);
          }
          if (map.preview) {
            await exportFileDoc(map.preview, `preview-map-${map.code}`);
          }
        }
        logger.info(`Exported ${maps.length} CyberiaMap document(s)`, { codes: maps.map((m) => m.code) });

        // 3a. Export the audio configuration of those maps, and the assets it binds.
        //     A CyberiaMapAudioConf belongs to one map, so it travels with the instance. A
        //     CyberiaAudio is global and shared by every map that binds its code, so it travels
        //     as a copy: the import upserts it by code and leaves other instances' bindings alone.
        //     The WAV rides along as an ordinary File document, keeping its _id so `fileId` still
        //     resolves after a restore.
        const audioConfs = await CyberiaMapAudioConf.find({ mapCode: { $in: [...mapCodes] } }).lean();
        if (audioConfs.length > 0) {
          fs.ensureDirSync(`${backupDir}/cyberia-map-audio-confs`);
          const audioCodes = new Set();
          for (const conf of audioConfs) {
            fs.writeJsonSync(`${backupDir}/cyberia-map-audio-confs/${encodeURIComponent(conf.mapCode)}.json`, conf, {
              spaces: 2,
            });
            if (conf.defaultMusic) audioCodes.add(conf.defaultMusic);
            for (const event of conf.events || []) if (event.audioCode) audioCodes.add(event.audioCode);
          }
          logger.info(`Exported ${audioConfs.length} CyberiaMapAudioConf document(s)`, {
            mapCodes: audioConfs.map((c) => c.mapCode),
          });

          const audioAssets = await CyberiaAudio.find({ code: { $in: [...audioCodes] } }).lean();
          if (audioAssets.length > 0) {
            fs.ensureDirSync(`${backupDir}/cyberia-audio`);
            for (const asset of audioAssets) {
              fs.writeJsonSync(`${backupDir}/cyberia-audio/${encodeURIComponent(asset.code)}.json`, asset, {
                spaces: 2,
              });
              if (asset.fileId) await exportFileDoc(asset.fileId, `audio-${asset.code}`);
            }
          }
          const missingAudioCodes = [...audioCodes].filter((code) => !audioAssets.some((asset) => asset.code === code));
          logger.info(`Exported ${audioAssets.length} CyberiaAudio document(s)`, {
            codes: audioAssets.map((a) => a.code),
          });
          if (missingAudioCodes.length > 0) {
            logger.warn(
              'Audio bindings reference codes with no imported CyberiaAudio document — ' +
                'run `node bin/cyberia content audio --import` before restoring this backup',
              { codes: missingAudioCodes },
            );
          }
        }

        // 3b. Export quests + actions bound to THIS instance's maps (sourceMapCode
        //     in the instance's map codes) — only the content tied to this instance,
        //     with the fields their schema declares: items by item id, never a cid.
        //     Dialogue codes the actions reference are collected so they travel too.
        const actionDialogueCodes = new Set();
        const quests = await CyberiaQuest.find({ sourceMapCode: { $in: [...mapCodes] } }).lean();
        if (quests.length > 0) {
          fs.ensureDirSync(`${backupDir}/cyberia-quests`);
          for (const quest of quests) {
            fs.writeJsonSync(
              `${backupDir}/cyberia-quests/${encodeURIComponent(quest.code)}.json`,
              declaredDocument(CyberiaQuest, quest),
              { spaces: 2 },
            );
          }
          logger.info(`Exported ${quests.length} CyberiaQuest document(s)`, { codes: quests.map((q) => q.code) });
        }

        const actions = await CyberiaAction.find({ sourceMapCode: { $in: [...mapCodes] } }).lean();
        if (actions.length > 0) {
          fs.ensureDirSync(`${backupDir}/cyberia-actions`);
          for (const action of actions) {
            fs.writeJsonSync(
              `${backupDir}/cyberia-actions/${encodeURIComponent(action.code)}.json`,
              declaredDocument(CyberiaAction, action),
              { spaces: 2 },
            );
            if (action.dialogCode) actionDialogueCodes.add(action.dialogCode);
            for (const qd of action.questDialogueCodes || []) {
              if (qd.dialogCode) actionDialogueCodes.add(qd.dialogCode);
            }
          }
          logger.info(`Exported ${actions.length} CyberiaAction document(s)`, { codes: actions.map((a) => a.code) });
          // The market profiles its terminals open travel with the world.
          const markets = await CyberiaMarket.find({
            code: { $in: [...new Set(actions.map((a) => a.market?.marketCode).filter(Boolean))] },
          }).lean();
          if (markets.length > 0) {
            fs.ensureDirSync(`${backupDir}/cyberia-markets`);
            for (const market of markets)
              fs.writeJsonSync(
                `${backupDir}/cyberia-markets/${encodeURIComponent(market.code)}.json`,
                declaredDocument(CyberiaMarket, market),
                { spaces: 2 },
              );
            logger.info(`Exported ${markets.length} CyberiaMarket document(s)`, { codes: markets.map((m) => m.code) });
          }
        }

        // 4. Export the entity-type defaults this instance's conf references, by _id.
        //    Membership is a reference, not a resemblance: matching on item ids used to pull in
        //    every document that happened to share a skin, so two instances built on the same
        //    art exported each other's wiring and overwrote it on the way back in.
        const referencedIds = (instanceConf?.entityDefaults || []).map((id) => String(id?._id ?? id));
        // Every reference resolves: the conf was compacted before it was read.
        const entityDefaults = referencedIds.length
          ? await CyberiaEntityTypeDefault.find({ _id: { $in: referencedIds } }).lean()
          : [];
        if (entityDefaults.length > 0) {
          fs.ensureDirSync(`${backupDir}/cyberia-entity-type-defaults`);
          for (const ed of entityDefaults) {
            fs.writeJsonSync(`${backupDir}/cyberia-entity-type-defaults/${ed._id}.json`, ed, { spaces: 2 });
          }
          logger.info(`Exported ${entityDefaults.length} CyberiaEntityTypeDefault document(s)`, {
            entityTypes: entityDefaults.map((ed) => ed.entityType),
          });
        }

        // 4b. The snapshot holds each item and skill the world load runs, the baseline rows included.
        const { itemIds: objectLayerItemIds, skillDocs: skills } = await loadWorld(
          getInstanceModels({ host, path }),
          instanceCode,
        );
        if (skills.length > 0) {
          fs.ensureDirSync(`${backupDir}/cyberia-skills`);
          for (const skill of skills) {
            fs.writeJsonSync(`${backupDir}/cyberia-skills/${encodeURIComponent(skill.triggerItemId)}.json`, skill, {
              spaces: 2,
            });
          }
          logger.info(`Exported ${skills.length} CyberiaSkill document(s)`, {
            triggerItemIds: skills.map((sk) => sk.triggerItemId),
          });
        }

        // 4c. Export the saga whose code is the instance code.
        const sagaCodeMatch = instanceCode ? await CyberiaSaga.find({ code: instanceCode }).lean() : [];
        const allSagas = [...new Map(sagaCodeMatch.map((s) => [s._id.toString(), s])).values()];
        if (allSagas.length > 0) {
          fs.ensureDirSync(`${backupDir}/cyberia-sagas`);
          for (const saga of allSagas) {
            fs.writeJsonSync(`${backupDir}/cyberia-sagas/${encodeURIComponent(saga.code)}.json`, saga, { spaces: 2 });
          }
          logger.info(`Exported ${allSagas.length} CyberiaSaga document(s)`, { codes: allSagas.map((s) => s.code) });
        }

        // 4d. Export dialogues for all relevant object-layer items (codes follow the
        //     pattern "default-<itemId>") plus the dialogue codes the instance's
        //     actions reference. An item with no stored dialogue serves the flavor
        //     text of its content definition, so nothing is exported for it.
        if (objectLayerItemIds.size > 0 || actionDialogueCodes.size > 0) {
          const requestedItemIds = [...objectLayerItemIds];
          const requestedCodes = [
            ...new Set([...requestedItemIds.map((id) => `default-${id}`), ...actionDialogueCodes]),
          ];
          const dialogueDocs = await CyberiaDialogue.find({ code: { $in: requestedCodes } })
            .sort({ code: 1, order: 1 })
            .lean();
          if (dialogueDocs.length > 0) {
            fs.ensureDirSync(`${backupDir}/cyberia-dialogues`);
            const dialoguesByCode = new Map();

            for (const dialogue of dialogueDocs) {
              if (!dialoguesByCode.has(dialogue.code)) {
                dialoguesByCode.set(dialogue.code, []);
              }
              dialoguesByCode.get(dialogue.code).push(dialogue);
            }

            for (const [code, dialogues] of dialoguesByCode.entries()) {
              fs.writeJsonSync(`${backupDir}/cyberia-dialogues/${encodeURIComponent(code)}.json`, dialogues, {
                spaces: 2,
              });
            }

            logger.info(`Exported ${dialogueDocs.length} CyberiaDialogue document(s)`, {
              codes: [...dialoguesByCode.keys()],
            });
          }
        }

        // 5. Export object layers: the binding of each item the instance names, frozen into the
        //    snapshot as `object-layers/<itemId>.json`, with its render frames, atlas and atlas Files.
        if (objectLayerItemIds.size > 0) {
          const bindings = await models.CyberiaItemCatalog.resolve([...objectLayerItemIds]);
          const definitions = new Map(
            (await findBoundDefinitions(models, [...bindings.keys()])).map((definition) => [
              definition.cid,
              definition,
            ]),
          );
          const identityProblems = [...bindings]
            .map(([boundItemId, cid]) => [
              boundItemId,
              walletIdentityProblem(boundItemId, definitions.get(cid)?.data?.item?.type),
            ])
            .filter(([, problem]) => problem);
          if (identityProblems.length > 0)
            throw new Error(
              `The snapshot is not exported: ${identityProblems.map(([boundItemId, problem]) => `${boundItemId}: ${problem}`).join('; ')}`,
            );
          for (const [boundItemId, cid] of bindings) {
            const definition = definitions.get(cid);
            if (!definition) {
              // A deferred draft of a release travels with the artifact that composes it.
              if (!(await ObjectLayer.exists({ cid })))
                throw new Error(`'${boundItemId}' is bound to ${cid}, which no stored definition holds`);
              logger.warn(`'${boundItemId}' runs ${cid}, which this host does not serve; not exported`);
              continue;
            }
            const exported = await exportObjectLayerBackup({
              backupDir,
              itemId: boundItemId,
              definition,
              options: { host, path },
            });
            if (definition.data?.render?.cid && !exported.atlas)
              logger.warn(`'${boundItemId}' names render ${definition.data.render.cid} but has no atlas to back up`);
          }
          logger.info(`Exported ${definitions.size} ObjectLayer document(s)`, { itemIds: [...bindings.keys()] });
        } else {
          logger.info('No ObjectLayer references found in map entities');
        }

        fs.moveSync(backupDir, target, { overwrite: true });
        logger.info('Instance export completed', { target });
        if (intoSource) {
          const conflicts = sourceBindingConflicts();
          if (conflicts.length > 0)
            logger.warn(
              `The release instances bind one item to different definitions: export the other instances that hold it too\n${conflicts.join('\n')}`,
            );
        }
      }

      // ── IMPORT ──────────────────────────────────────────────────────
      if (options.import !== undefined) {
        const backupDir =
          typeof options.import === 'string' && options.import
            ? options.import
            : contentArtifact().instanceDir(instanceCode);

        if (!fs.existsSync(backupDir)) {
          logger.error(`Backup directory not found: ${backupDir}`);
          await DataBaseProviderService.getProvider({ host, path }, 'mongoose').close();
          process.exit(1);
        }

        const itemProblems = snapshotItemProblems(backupDir);
        if (itemProblems.length > 0) {
          for (const problem of itemProblems) logger.error(`Snapshot object layer ${problem}`);
          logger.error('The snapshot is not imported: correct the content and export it again');
          await DataBaseProviderService.getProvider({ host, path }, 'mongoose').close();
          process.exit(1);
        }

        logger.info('Importing instance', { code: instanceCode, backupDir });
        // The engine serves a release database only once it is promoted, and a promotion reads fresh keys.
        if (!options.release) await connectEngineCache({ host, path, valkey });

        // A restore writes object layers, so every stored document carries its content identity
        // and every label its binding first.
        await runIdentityMigration(models, { host, path });

        let restoredObjectLayers = 0;
        const restoreFailures = [];

        // 0. Drop existing documents if --drop is set
        if (options.drop && !options.conf) {
          const existingInstance = await CyberiaInstance.findOne({ code: instanceCode }).lean();
          if (existingInstance) {
            const dropMapCodes = new Set(existingInstance.cyberiaMapCodes || []);
            for (const portal of existingInstance.portals || []) {
              if (portal.sourceMapCode) dropMapCodes.add(portal.sourceMapCode);
              if (portal.targetMapCode) dropMapCodes.add(portal.targetMapCode);
            }

            // Collect thumbnail File IDs to drop
            const thumbFileIds = [];
            for (const fileId of [existingInstance.thumbnail, existingInstance.preview])
              if (fileId) thumbFileIds.push(fileId);
            const dropOlItemIds = new Set();

            // Query other instances/maps for shared thumbnail exclusion
            const otherInstances = await CyberiaInstance.find(
              { code: { $ne: instanceCode } },
              { thumbnail: 1, preview: 1 },
            ).lean();

            // Add the item ids the conf's referenced entity-type defaults name.
            const existingConf =
              (await CyberiaInstanceConf.findOne({ instanceCode }).lean()) ||
              (existingInstance.conf ? await CyberiaInstanceConf.findById(existingInstance.conf).lean() : null);
            if (existingConf) {
              // The conf names its entity-type defaults by _id; read the documents to reach their items.
              const referencedIds = (existingConf.entityDefaults || []).map((id) => String(id?._id ?? id));
              const referenced = referencedIds.length
                ? await CyberiaEntityTypeDefault.find({ _id: { $in: referencedIds } }).lean()
                : [];
              for (const itemId of collectInstanceItemIds({ entityDefaults: referenced })) dropOlItemIds.add(itemId);
            }

            const otherMaps = await CyberiaMap.find(
              { code: { $nin: [...dropMapCodes] } },
              { 'entities.objectLayerItemIds': 1, thumbnail: 1, preview: 1 },
            ).lean();

            if (dropMapCodes.size > 0) {
              const dropMaps = await CyberiaMap.find({ code: { $in: [...dropMapCodes] } }).lean();
              for (const map of dropMaps) {
                if (map.thumbnail) thumbFileIds.push(map.thumbnail);
                if (map.preview) thumbFileIds.push(map.preview);
                if (map.preview) thumbFileIds.push(map.preview);
                for (const entity of map.entities || []) {
                  for (const itemId of entity.objectLayerItemIds || []) {
                    dropOlItemIds.add(itemId);
                  }
                }
              }

              const mapResult = await CyberiaMap.deleteMany({ code: { $in: [...dropMapCodes] } });
              logger.info(`Dropped ${mapResult.deletedCount} CyberiaMap document(s)`);

              // A map's audio configuration belongs to that map. The assets it bound do not:
              // they are global and shared, so they stay.
              const audioConfResult = await CyberiaMapAudioConf.deleteMany({ mapCode: { $in: [...dropMapCodes] } });
              if (audioConfResult.deletedCount > 0)
                logger.info(`Dropped ${audioConfResult.deletedCount} CyberiaMapAudioConf document(s)`);

              // Quests + actions are bound to maps by sourceMapCode, so they drop
              // with this instance's maps — only the content tied to this instance.
              const questResult = await CyberiaQuest.deleteMany({ sourceMapCode: { $in: [...dropMapCodes] } });
              if (questResult.deletedCount > 0)
                logger.info(`Dropped ${questResult.deletedCount} CyberiaQuest document(s)`);

              // Collect instance-specific dialogue codes the actions reference
              // (e.g. quest-talk-<questCode>) before deleting the actions. The
              // shared "default-<itemId>" greetings are left to the item-shared
              // logic below so dialogues shared with other instances survive.
              const dropActions = await CyberiaAction.find(
                { sourceMapCode: { $in: [...dropMapCodes] } },
                { dialogCode: 1, 'questDialogueCodes.dialogCode': 1 },
              ).lean();
              const dropActionDialogueCodes = new Set();
              const collectDlg = (code) => {
                if (code && !code.startsWith('default-')) dropActionDialogueCodes.add(code);
              };
              for (const a of dropActions) {
                collectDlg(a.dialogCode);
                for (const qd of a.questDialogueCodes || []) collectDlg(qd.dialogCode);
              }
              const actionResult = await CyberiaAction.deleteMany({ sourceMapCode: { $in: [...dropMapCodes] } });
              if (actionResult.deletedCount > 0)
                logger.info(`Dropped ${actionResult.deletedCount} CyberiaAction document(s)`);
              if (dropActionDialogueCodes.size > 0) {
                const advResult = await CyberiaDialogue.deleteMany({ code: { $in: [...dropActionDialogueCodes] } });
                if (advResult.deletedCount > 0)
                  logger.info(`Dropped ${advResult.deletedCount} CyberiaDialogue document(s) (action-referenced)`);
              }
            }

            // A conf stores no skills: the ones this instance ran are the ones its own items trigger.
            // What those summon is drawn by this instance alone, so it joins the drop surface and is
            // then protected by the same shared-with-another-map check as everything else.
            for (const itemId of collectSummonedItemIds(
              selectInstanceSkills(await CyberiaSkill.find({}).lean(), dropOlItemIds),
            )) {
              dropOlItemIds.add(itemId);
            }

            // Exclude OL item IDs referenced by maps outside this instance
            const sharedOlItemIds = new Set();
            for (const m of otherMaps) {
              for (const entity of m.entities || []) {
                for (const itemId of entity.objectLayerItemIds || []) {
                  if (dropOlItemIds.has(itemId)) sharedOlItemIds.add(itemId);
                }
              }
            }
            for (const shared of sharedOlItemIds) dropOlItemIds.delete(shared);
            if (sharedOlItemIds.size > 0) {
              logger.info(`Preserved ${sharedOlItemIds.size} ObjectLayer(s) shared with other maps`);
            }

            // Exclude thumbnail/preview File IDs referenced by other instances or maps
            const otherMapThumbs = otherMaps
              .flatMap((m) => [m.thumbnail?.toString(), m.preview?.toString()])
              .filter(Boolean);
            const otherInstThumbs = otherInstances
              .flatMap((i) => [i.thumbnail?.toString(), i.preview?.toString()])
              .filter(Boolean);
            const sharedThumbIds = new Set([...otherMapThumbs, ...otherInstThumbs]);
            for (let i = thumbFileIds.length - 1; i >= 0; i--) {
              if (sharedThumbIds.has(thumbFileIds[i].toString())) thumbFileIds.splice(i, 1);
            }

            if (dropOlItemIds.size > 0) {
              const dropDialogueCodes = [...dropOlItemIds].map((id) => `default-${id}`);
              const dialogueResult = await CyberiaDialogue.deleteMany({ code: { $in: dropDialogueCodes } });
              logger.info(`Dropped ${dialogueResult.deletedCount} CyberiaDialogue document(s)`);

              // Skills are keyed by triggerItemId — drop those whose trigger item is
              // being removed (i.e. not shared with another instance's maps).
              const skillResult = await CyberiaSkill.deleteMany({ triggerItemId: { $in: [...dropOlItemIds] } });
              if (skillResult.deletedCount > 0)
                logger.info(`Dropped ${skillResult.deletedCount} CyberiaSkill document(s)`);
              const report = await purgeObjectLayers({
                options: { host, path, extension: cyberiaStudio },
                filter: { 'data.item.id': { $in: [...dropOlItemIds] } },
              });
              logger.info(
                `Dropped: ${report.objectLayers} ObjectLayer, ${report.renderFrames} RenderFrames, ${report.atlases} AtlasSpriteSheet, ${report.files} File (atlas)`,
              );
              logger.info(
                `IPFS cleanup: ${report.unpinned} CIDs unpinned, ${report.pinRecords} pin record(s) dropped, ${report.mfsPaths} MFS path(s) removed`,
              );
              for (const { cid, itemId: keptItemId } of report.kept)
                logger.warn(`Kept ${cid} ("${keptItemId}"): registered in ItemLedger`);
            }

            // Drop thumbnail File documents (instance + maps), excluding shared ones
            if (thumbFileIds.length > 0) {
              const thumbResult = await File.deleteMany({ _id: { $in: thumbFileIds } });
              logger.info(`Dropped ${thumbResult.deletedCount} File document(s) (thumbnails)`);
            }

            await CyberiaInstance.deleteOne({ code: instanceCode });
            logger.info('Dropped CyberiaInstance', { code: instanceCode });
            await CyberiaInstanceConf.deleteOne({ instanceCode });
            logger.info('Dropped CyberiaInstanceConf', { instanceCode });
          } else {
            logger.info('No existing instance to drop', { code: instanceCode });
          }
        } else if (options.drop && options.conf) {
          logger.info(
            'Skipping full instance drop because --conf only imports cyberia-instance.json and cyberia-instance-conf.json',
          );
        }

        if (options.conf) {
          const confImportPath = `${backupDir}/cyberia-instance-conf.json`;
          let importedConf = null;
          if (fs.existsSync(confImportPath)) {
            // Made whole and valid before the live conf is touched, so a backup the schema
            // rejects resets to defaults rather than leaving the instance with no conf.
            const { conf: confData } = await CyberiaInstanceConfService.coerceToSchema(
              fs.readJsonSync(confImportPath),
              CyberiaInstanceConf,
            );
            if (confData._id) await CyberiaInstanceConf.deleteOne({ _id: confData._id });
            await CyberiaInstanceConf.deleteOne({ instanceCode: confData.instanceCode });
            // Bump updatedAt so the world version changes and the server
            // re-applies the config without a restart.
            confData.updatedAt = new Date();
            importedConf = await CyberiaInstanceConf.create(confData);
            logger.info('Imported CyberiaInstanceConf', { instanceCode: confData.instanceCode });
          } else {
            logger.warn(`CyberiaInstanceConf backup not found: ${confImportPath}`);
          }

          // --conf must not recreate the CyberiaInstance: that would overwrite
          // cyberiaMapCodes, portals and itemIds from a possibly stale backup.
          // Update the conf ref and bump updatedAt, so the world version changes
          // and the server re-applies the config.
          if (importedConf) {
            const result = await CyberiaInstance.updateOne(
              { code: instanceCode },
              { $set: { conf: importedConf._id, updatedAt: new Date() } },
            );
            if (result.matchedCount > 0) {
              logger.info('Updated CyberiaInstance conf ref', { code: instanceCode });
            } else {
              logger.warn(`CyberiaInstance not found in DB for code "${instanceCode}" — cannot update conf ref`);
            }
          } else {
            logger.warn(`Skipping CyberiaInstance conf ref update — no conf was imported`);
          }

          logger.info('Instance import completed in --conf mode', {
            backupDir,
            importedFiles: ['cyberia-instance.json', 'cyberia-instance-conf.json'],
          });
          closeValkeyConnection({ host, path });
          await DataBaseProviderService.getProvider({ host, path }, 'mongoose').close();
          return;
        }

        // 1. Import File documents: thumbnails, previews, audio. Atlas renders travel with their
        //    object layer, below.
        const filesDir = `${backupDir}/files`;
        if (fs.existsSync(filesDir)) {
          const atlasFileIds = atlasFileIdsOf(backupDir);
          const fileFiles = fs.readdirSync(filesDir).filter((f) => f.endsWith('.json'));
          let fileCount = 0;
          for (const f of fileFiles) {
            const fileData = fileFromBackup(fs.readJsonSync(`${filesDir}/${f}`));
            if (atlasFileIds.has(String(fileData._id))) continue;
            // preserveUUID: delete any existing doc with this _id then create with exact _id
            await File.deleteOne({ _id: fileData._id });
            await File.create(fileData);
            fileCount++;
          }
          logger.info(`Imported ${fileCount} File document(s)`);
        }

        // 2. Import object layers: each definition with its render frames, atlas, atlas Files and
        //    render payloads, from one restore shared with `content object-layer --instance`.
        const olDir = `${backupDir}/object-layers`;
        if (fs.existsSync(olDir)) {
          let staticFiles = 0;
          let rebuilt = 0;
          for (const file of fs.readdirSync(olDir).filter((f) => f.endsWith('.json'))) {
            const olItemId = nodePath.basename(file, '.json');
            try {
              const restored = await restoreObjectLayerBackup({
                backupDir,
                itemId: olItemId,
                options: options.release ? deferPublication({ host, path }) : { host, path },
                clientPublic: !!options.clientPublic,
              });
              restoredObjectLayers++;
              staticFiles += restored.staticFiles;
              if (restored.rebuilt) rebuilt++;
            } catch (restoreError) {
              restoreFailures.push(olItemId);
              logger.error(`Restore failed for '${olItemId}': ${restoreError.message}`);
            }
          }
          // The replaced atlases took their renders out of reach; prune what no atlas points at.
          await AtlasSpriteSheetStore.pruneOrphanRenders({ options: { host, path } });
          logger.info(
            `Imported ${restoredObjectLayers} ObjectLayer document(s) (${rebuilt} render(s) rebuilt), ${staticFiles} static frame PNG(s)`,
          );
        }

        // 3. Import maps (preserveUUID: delete by code then create with exact _id)
        const mapsDir = `${backupDir}/maps`;
        if (fs.existsSync(mapsDir)) {
          const mapFiles = fs.readdirSync(mapsDir).filter((f) => f.endsWith('.json'));
          let mapCount = 0;
          for (const file of mapFiles) {
            const mapData = fs.readJsonSync(`${mapsDir}/${file}`);
            await CyberiaMap.deleteOne({ code: mapData.code });
            await CyberiaMap.deleteOne({ _id: mapData._id });
            await CyberiaMap.create(mapData);
            mapCount++;
          }
          logger.info(`Imported ${mapCount} CyberiaMap document(s)`);
        }

        // 3a. Import audio assets, then the map bindings that reference them by code. Assets are
        //     upserted by code (they are global and may already be present from another import);
        //     their File documents were restored above with their original _id, so `fileId` still
        //     resolves. A binding whose asset is absent is kept: the code is the reference, and
        //     importing the asset later makes it play.
        const audioAssetsDir = `${backupDir}/cyberia-audio`;
        if (fs.existsSync(audioAssetsDir)) {
          const assetFiles = fs.readdirSync(audioAssetsDir).filter((f) => f.endsWith('.json'));
          let assetCount = 0;
          let replacedFiles = 0;
          for (const file of assetFiles) {
            const assetData = fs.readJsonSync(`${audioAssetsDir}/${file}`);
            if (!assetData.code) {
              logger.warn(`Skipping CyberiaAudio backup without code: ${file}`);
              continue;
            }
            // The asset this restore supersedes may hold different bytes under a different
            // fileId. Replacing the document without dropping that blob leaves it referenced by
            // nothing — an orphan `db clean-fs` would later have to sweep.
            const superseded = await CyberiaAudio.find({
              $or: [{ code: assetData.code }, ...(assetData._id ? [{ _id: assetData._id }] : [])],
            }).lean();
            await CyberiaAudio.deleteOne({ code: assetData.code });
            if (assetData._id) await CyberiaAudio.deleteOne({ _id: assetData._id });
            await CyberiaAudio.create(assetData);
            for (const old of superseded) {
              if (!old.fileId || String(old.fileId) === String(assetData.fileId)) continue;
              if (await File.findByIdAndDelete(old.fileId)) replacedFiles++;
            }
            assetCount++;
          }
          logger.info(`Imported ${assetCount} CyberiaAudio document(s)`, {
            ...(replacedFiles > 0 ? { replacedFiles } : {}),
          });
        }

        const audioConfsDir = `${backupDir}/cyberia-map-audio-confs`;
        if (fs.existsSync(audioConfsDir)) {
          const confFiles = fs.readdirSync(audioConfsDir).filter((f) => f.endsWith('.json'));
          let audioConfCount = 0;
          for (const file of confFiles) {
            const confData = fs.readJsonSync(`${audioConfsDir}/${file}`);
            if (!confData.mapCode) {
              logger.warn(`Skipping CyberiaMapAudioConf backup without mapCode: ${file}`);
              continue;
            }
            await CyberiaMapAudioConf.deleteOne({ mapCode: confData.mapCode });
            if (confData._id) await CyberiaMapAudioConf.deleteOne({ _id: confData._id });
            await CyberiaMapAudioConf.create(confData);
            audioConfCount++;
          }
          logger.info(`Imported ${audioConfCount} CyberiaMapAudioConf document(s)`);
        }

        // 4. Import CyberiaInstanceConf (skillRules, equipmentRules, entityDefaults, etc.) with the
        //    economy it names: the one the backup carries, else the foundation economy of that code
        //    when the database holds none. The economy is replaced by code, with its item rows.
        const confImportPath = `${backupDir}/cyberia-instance-conf.json`;
        if (fs.existsSync(confImportPath)) {
          const backupConf = fs.readJsonSync(confImportPath);
          const economyCode = confEconomyCode(backupConf);
          const economyImportPath = `${backupDir}/cyberia-economy.json`;
          const economy = fs.existsSync(economyImportPath)
            ? fs.readJsonSync(economyImportPath)
            : !(await economyModels.CyberiaEconomy.exists({ code: economyCode })) &&
              contentArtifact().foundation.economies.find(({ code }) => code === economyCode);
          if (economy) {
            await replaceEconomy(economyModels, economy);
            logger.info('Imported CyberiaEconomy', { economyCode: economy.code, items: economy.items?.length ?? 0 });
          }
          await activeEconomy(economyModels, economyCode);
          // Made whole and valid before the live conf is touched, so a backup the schema
          // rejects resets to defaults rather than leaving the instance with no conf.
          const { conf: confData } = await CyberiaInstanceConfService.coerceToSchema(backupConf, CyberiaInstanceConf);
          if (confData._id) await CyberiaInstanceConf.deleteOne({ _id: confData._id });
          await CyberiaInstanceConf.deleteOne({ instanceCode: confData.instanceCode });
          await CyberiaInstanceConf.create(confData);
          logger.info('Imported CyberiaInstanceConf', { instanceCode: confData.instanceCode });
        } else {
          logger.warn(`CyberiaInstanceConf backup not found: ${confImportPath}`);
        }

        // 5. Import instance (preserveUUID: delete by code then create with exact _id)
        const instancePath = `${backupDir}/cyberia-instance.json`;
        if (fs.existsSync(instancePath)) {
          const instanceData = fs.readJsonSync(instancePath);
          await CyberiaInstance.deleteOne({ code: instanceCode });
          await CyberiaInstance.deleteOne({ _id: instanceData._id });
          await CyberiaInstance.create(instanceData);
          logger.info('Imported CyberiaInstance', { code: instanceCode });
        } else {
          logger.warn(`Instance file not found: ${instancePath}`);
        }

        // 6. Import CyberiaDialogue documents
        const dialoguesDir = `${backupDir}/cyberia-dialogues`;
        if (fs.existsSync(dialoguesDir)) {
          const dialogueFiles = fs.readdirSync(dialoguesDir).filter((f) => f.endsWith('.json'));
          let dialogueCount = 0;

          for (const file of dialogueFiles) {
            const rawDialogueData = fs.readJsonSync(`${dialoguesDir}/${file}`);
            const dialogues = Array.isArray(rawDialogueData) ? rawDialogueData : [rawDialogueData];
            const dialogueCodes = [...new Set(dialogues.map((dialogue) => dialogue.code).filter(Boolean))];
            if (dialogueCodes.length === 0) {
              logger.warn(`Skipping CyberiaDialogue backup without code: ${file}`);
              continue;
            }

            await CyberiaDialogue.deleteMany({ code: { $in: dialogueCodes } });

            const dialogueIds = dialogues.map((dialogue) => dialogue._id).filter(Boolean);
            if (dialogueIds.length > 0) {
              await CyberiaDialogue.deleteMany({ _id: { $in: dialogueIds } });
            }

            await CyberiaDialogue.create(dialogues);
            dialogueCount += dialogues.length;
          }

          logger.info(`Imported ${dialogueCount} CyberiaDialogue document(s)`);
        }

        // 6b. Import CyberiaQuest documents (overwrite by code).
        const questsDir = `${backupDir}/cyberia-quests`;
        if (fs.existsSync(questsDir)) {
          const questFiles = fs.readdirSync(questsDir).filter((f) => f.endsWith('.json'));
          let questCount = 0;
          for (const file of questFiles) {
            const questData = fs.readJsonSync(`${questsDir}/${file}`);
            if (!questData.code) {
              logger.warn(`Skipping CyberiaQuest backup without code: ${file}`);
              continue;
            }
            await CyberiaQuest.deleteOne({ code: questData.code });
            if (questData._id) await CyberiaQuest.deleteOne({ _id: questData._id });
            await CyberiaQuest.create(questData);
            questCount++;
          }
          logger.info(`Imported ${questCount} CyberiaQuest document(s)`);
        }

        // 6c. Import the CyberiaMarket profiles the terminals open (overwrite by code, raising the revision;
        //     a stored profile keeps its scope and currency), then the CyberiaAction documents (overwrite by code).
        const marketsDir = `${backupDir}/cyberia-markets`;
        if (fs.existsSync(marketsDir)) {
          let marketCount = 0;
          for (const file of fs.readdirSync(marketsDir).filter((f) => f.endsWith('.json'))) {
            const { _id, revision, createdAt, updatedAt, __v, ...market } = fs.readJsonSync(`${marketsDir}/${file}`);
            resolveMarketProfile(market);
            const stored = await CyberiaMarket.findOne({ code: market.code }, { scope: 1, currencyCode: 1 }).lean();
            if (stored && (stored.scope !== market.scope || stored.currencyCode !== market.currencyCode)) {
              logger.warn(`Kept CyberiaMarket ${market.code}: its scope and currency change only in the Studio`);
              continue;
            }
            if (stored)
              await CyberiaMarket.updateOne(
                { _id: stored._id },
                { $set: market, $inc: { revision: 1 } },
                { runValidators: true },
              );
            else await CyberiaMarket.create(market);
            marketCount++;
          }
          logger.info(`Imported ${marketCount} CyberiaMarket document(s)`);
        }
        const actionsDir = `${backupDir}/cyberia-actions`;
        if (fs.existsSync(actionsDir)) {
          const actionFiles = fs.readdirSync(actionsDir).filter((f) => f.endsWith('.json'));
          let actionCount = 0;
          for (const file of actionFiles) {
            const actionData = fs.readJsonSync(`${actionsDir}/${file}`);
            if (!actionData.code) {
              logger.warn(`Skipping CyberiaAction backup without code: ${file}`);
              continue;
            }
            await CyberiaAction.deleteOne({ code: actionData.code });
            if (actionData._id) await CyberiaAction.deleteOne({ _id: actionData._id });
            await CyberiaAction.create(actionData);
            actionCount++;
          }
          logger.info(`Imported ${actionCount} CyberiaAction document(s)`);
        }

        // 6d. Import CyberiaSkill documents (own model, overwrite by triggerItemId).
        const skillsDir = `${backupDir}/cyberia-skills`;
        if (fs.existsSync(skillsDir)) {
          const skillFiles = fs.readdirSync(skillsDir).filter((f) => f.endsWith('.json'));
          let skillCount = 0;
          for (const file of skillFiles) {
            const skillData = fs.readJsonSync(`${skillsDir}/${file}`);
            if (!skillData.triggerItemId) {
              logger.warn(`Skipping CyberiaSkill backup without triggerItemId: ${file}`);
              continue;
            }
            await CyberiaSkill.deleteOne({ triggerItemId: skillData.triggerItemId });
            if (skillData._id) await CyberiaSkill.deleteOne({ _id: skillData._id });
            await CyberiaSkill.create(skillData);
            skillCount++;
          }
          logger.info(`Imported ${skillCount} CyberiaSkill document(s)`);
        }

        // 8d-bis. Import CyberiaEntityTypeDefault documents by _id (preserveUUID), which is how
        //     the conf's references keep resolving after a restore. A backup document replaces
        //     each one of its entity type and live items that no other instance conf references:
        //     the foundation or a saga made it. Another world's document stays.
        const entityDefaultsDir = `${backupDir}/cyberia-entity-type-defaults`;
        if (fs.existsSync(entityDefaultsDir)) {
          const entityDefaultFiles = fs.readdirSync(entityDefaultsDir).filter((f) => f.endsWith('.json'));
          const otherWorlds = new Set(
            (await CyberiaInstanceConf.find({ instanceCode: { $ne: instanceCode } }, { entityDefaults: 1 }).lean())
              .flatMap(({ entityDefaults }) => entityDefaults || [])
              .map((id) => String(id?._id ?? id)),
          );
          let entityDefaultCount = 0;
          let replacedCount = 0;
          for (const file of entityDefaultFiles) {
            const edData = fs.readJsonSync(`${entityDefaultsDir}/${file}`);
            if (!edData.entityType || !edData._id) {
              logger.warn(`Skipping CyberiaEntityTypeDefault backup without entityType or _id: ${file}`);
              continue;
            }
            const replaced = (await CyberiaEntityTypeDefault.find(entityTypeDefaultKey(edData), { _id: 1 }).lean())
              .map(({ _id }) => String(_id))
              .filter((id) => id !== String(edData._id) && !otherWorlds.has(id));
            await CyberiaEntityTypeDefault.deleteMany({ _id: { $in: [edData._id, ...replaced] } });
            await CyberiaEntityTypeDefault.create(edData);
            entityDefaultCount++;
            replacedCount += replaced.length;
          }
          logger.info(`Imported ${entityDefaultCount} CyberiaEntityTypeDefault document(s)`, {
            ...(replacedCount > 0 ? { replaced: replacedCount } : {}),
          });
        }

        // A conf can reference a default this backup does not carry — an older backup, or one
        // exported before the reference existed. Restoring that reference would recreate the
        // orphan the export just removed, so the restored conf is compacted too.
        await CyberiaEntityTypeDefaultService.compactInstanceRefs({ host, path }, { instanceCode });

        // 6f. Import CyberiaSaga documents (overwrite by code).
        const sagasDir = `${backupDir}/cyberia-sagas`;
        if (fs.existsSync(sagasDir)) {
          const sagaFiles = fs.readdirSync(sagasDir).filter((f) => f.endsWith('.json'));
          let sagaCount = 0;
          for (const file of sagaFiles) {
            const sagaData = fs.readJsonSync(`${sagasDir}/${file}`);
            if (!sagaData.code) {
              logger.warn(`Skipping CyberiaSaga backup without code: ${file}`);
              continue;
            }
            await CyberiaSaga.deleteOne({ code: sagaData.code });
            if (sagaData._id) await CyberiaSaga.deleteOne({ _id: sagaData._id });
            await CyberiaSaga.create(sagaData);
            sagaCount++;
          }
          logger.info(`Imported ${sagaCount} CyberiaSaga document(s)`);
        }

        if (restoreFailures.length > 0) {
          logger.error(`Instance import incomplete: ${restoreFailures.length} object layer(s) failed`, {
            items: restoreFailures,
          });
          await DataBaseProviderService.getProvider({ host, path }, 'mongoose').close();
          process.exit(1);
        }
        logger.info('Instance import completed', { backupDir });
      }

      // ── DROP (standalone) ───────────────────────────────────────────
      if (options.drop && options.import === undefined) {
        const existingInstance = await CyberiaInstance.findOne({ code: instanceCode }).lean();
        if (existingInstance) {
          const dropMapCodes = new Set(existingInstance.cyberiaMapCodes || []);
          for (const portal of existingInstance.portals || []) {
            if (portal.sourceMapCode) dropMapCodes.add(portal.sourceMapCode);
            if (portal.targetMapCode) dropMapCodes.add(portal.targetMapCode);
          }

          // Collect thumbnail File IDs to drop
          const thumbFileIds = [];
          for (const fileId of [existingInstance.thumbnail, existingInstance.preview])
            if (fileId) thumbFileIds.push(fileId);
          const dropOlItemIds = new Set();

          // Query other instances for shared thumbnail exclusion
          const otherInstances = await CyberiaInstance.find(
            { code: { $ne: instanceCode } },
            { thumbnail: 1, preview: 1 },
          ).lean();

          // Add the item ids the conf's referenced entity-type defaults name.
          const existingConf =
            (await CyberiaInstanceConf.findOne({ instanceCode }).lean()) ||
            (existingInstance.conf ? await CyberiaInstanceConf.findById(existingInstance.conf).lean() : null);
          if (existingConf) {
            // The conf names its entity-type defaults by _id; read the documents to reach their items.
            const referencedIds = (existingConf.entityDefaults || []).map((id) => String(id?._id ?? id));
            const referenced = referencedIds.length
              ? await CyberiaEntityTypeDefault.find({ _id: { $in: referencedIds } }).lean()
              : [];
            for (const itemId of collectInstanceItemIds({ entityDefaults: referenced })) dropOlItemIds.add(itemId);
          }

          const otherMaps = await CyberiaMap.find(
            { code: { $nin: [...dropMapCodes] } },
            { 'entities.objectLayerItemIds': 1, thumbnail: 1, preview: 1 },
          ).lean();

          if (dropMapCodes.size > 0) {
            const dropMaps = await CyberiaMap.find({ code: { $in: [...dropMapCodes] } }).lean();
            for (const map of dropMaps) {
              if (map.thumbnail) thumbFileIds.push(map.thumbnail);
              if (map.preview) thumbFileIds.push(map.preview);
              for (const entity of map.entities || []) {
                for (const itemId of entity.objectLayerItemIds || []) {
                  dropOlItemIds.add(itemId);
                }
              }
            }
            const mapResult = await CyberiaMap.deleteMany({ code: { $in: [...dropMapCodes] } });
            logger.info(`Dropped ${mapResult.deletedCount} CyberiaMap document(s)`);

            // A map's audio configuration belongs to that map; the shared assets it bound do not.
            const audioConfResult = await CyberiaMapAudioConf.deleteMany({ mapCode: { $in: [...dropMapCodes] } });
            if (audioConfResult.deletedCount > 0)
              logger.info(`Dropped ${audioConfResult.deletedCount} CyberiaMapAudioConf document(s)`);
          }

          // A conf stores no skills: the ones this instance ran are the ones its own items trigger.
          // What those summon is drawn by this instance alone, so it joins the drop surface and is
          // then protected by the same shared-with-another-map check as everything else.
          for (const itemId of collectSummonedItemIds(
            selectInstanceSkills(await CyberiaSkill.find({}).lean(), dropOlItemIds),
          )) {
            dropOlItemIds.add(itemId);
          }

          // Exclude OL item IDs referenced by maps outside this instance
          const sharedOlItemIds = new Set();
          for (const m of otherMaps) {
            for (const entity of m.entities || []) {
              for (const itemId of entity.objectLayerItemIds || []) {
                if (dropOlItemIds.has(itemId)) sharedOlItemIds.add(itemId);
              }
            }
          }
          for (const shared of sharedOlItemIds) dropOlItemIds.delete(shared);
          if (sharedOlItemIds.size > 0) {
            logger.info(`Preserved ${sharedOlItemIds.size} ObjectLayer(s) shared with other maps`);
          }

          // Exclude thumbnail/preview File IDs referenced by other instances or maps
          const otherMapThumbs = otherMaps
            .flatMap((m) => [m.thumbnail?.toString(), m.preview?.toString()])
            .filter(Boolean);
          const otherInstThumbs = otherInstances
            .flatMap((i) => [i.thumbnail?.toString(), i.preview?.toString()])
            .filter(Boolean);
          const sharedThumbIds = new Set([...otherMapThumbs, ...otherInstThumbs]);
          for (let i = thumbFileIds.length - 1; i >= 0; i--) {
            if (sharedThumbIds.has(thumbFileIds[i].toString())) thumbFileIds.splice(i, 1);
          }

          if (dropOlItemIds.size > 0) {
            const dropDialogueCodes = [...dropOlItemIds].map((id) => `default-${id}`);
            const dialogueResult = await CyberiaDialogue.deleteMany({ code: { $in: dropDialogueCodes } });
            logger.info(`Dropped ${dialogueResult.deletedCount} CyberiaDialogue document(s)`);

            const report = await purgeObjectLayers({
              options: { host, path, extension: cyberiaStudio },
              filter: { 'data.item.id': { $in: [...dropOlItemIds] } },
            });
            logger.info(
              `Dropped: ${report.objectLayers} ObjectLayer, ${report.renderFrames} RenderFrames, ${report.atlases} AtlasSpriteSheet, ${report.files} File (atlas)`,
            );
            logger.info(
              `IPFS cleanup: ${report.unpinned} CIDs unpinned, ${report.pinRecords} pin record(s) dropped, ${report.mfsPaths} MFS path(s) removed`,
            );
            for (const { cid, itemId: keptItemId } of report.kept)
              logger.warn(`Kept ${cid} ("${keptItemId}"): registered in ItemLedger`);
          }

          // Drop thumbnail File documents (instance + maps), excluding shared ones
          if (thumbFileIds.length > 0) {
            const thumbResult = await File.deleteMany({ _id: { $in: thumbFileIds } });
            logger.info(`Dropped ${thumbResult.deletedCount} File document(s) (thumbnails)`);
          }

          await CyberiaInstance.deleteOne({ code: instanceCode });
          logger.info('Dropped CyberiaInstance', { code: instanceCode });
          await CyberiaInstanceConf.deleteOne({ instanceCode });
          logger.info('Dropped CyberiaInstanceConf', { instanceCode });
        } else {
          logger.info('No existing instance to drop', { code: instanceCode });
        }
      }

      if (options.export === undefined && options.import === undefined && !options.drop) {
        logger.error('Specify --export, --import, or --drop flag');
      }
      if (options.import !== undefined || options.drop)
        await reconcileCatalogRegistry(
          DataBaseProviderService.getProvider({ host, path }, 'mongoose').connection,
          CyberiaMap.db.name,
        );

      closeValkeyConnection({ host, path });
      await DataBaseProviderService.getProvider({ host, path }, 'mongoose').close();
    });

  // ── client-hints: presentation hints management ──────────────────────────
  instanceCommand
    .command('hints [instance-code]')
    .option('--export [path]', 'Export CyberiaClientHints document to JSON (default: ./client-hints-<code>.json)')
    .option('--import [path]', 'Upsert CyberiaClientHints from a JSON file')
    .option('--seed-defaults', 'Upsert canonical presentation-hint defaults for the given instance code')
    .option('--drop', 'Remove the CyberiaClientHints document for the given instance code')
    .option('--env-path <env-path>', 'Env path e.g. ./engine-private/conf/dd-cyberia/.env.development')
    .option('--mongo-host <mongo-host>', 'Mongo host override')
    .option('--dev', SANDBOX_DEV_HELP)
    .description('Manage per-instance client presentation hints (palette, camera, status icons, interpolation)')
    .action(async (instanceCode, options = {}) => {
      try {
        const envPath =
          options.envPath || `./engine-private/conf/dd-cyberia/.env.${options.dev ? 'development' : 'production'}`;
        if (fs.existsSync(envPath)) dotenv.config({ path: envPath, override: true });

        const { CYBERIA_CLIENT_HINTS_DEFAULTS, buildClientHints } =
          await import('../src/client/components/cyberia/SharedDefaultsCyberia.js');

        const deployId = process.env.DEFAULT_DEPLOY_ID;
        const host = process.env.DEFAULT_DEPLOY_HOST;
        const path = process.env.DEFAULT_DEPLOY_PATH;
        const confServerPath = `./engine-private/conf/${deployId}/conf.server.json`;
        if (!fs.existsSync(confServerPath)) throw new Error(`Config not found: ${confServerPath}`);
        const confServer = loadConfServerJson(confServerPath, { resolve: true });
        const db = reachableDb(confServer[host][path].db, options);

        await DataBaseProviderService.load({ apis: ['cyberia-client-hints'], host, path, db });
        const CyberiaClientHints = DataBaseProviderService.getModel('cyberia-client-hints', { host, path });

        if (!instanceCode && !options.seedDefaults) {
          logger.error('instance-code required for client-hints operations (omit only with --seed-defaults on all)');
          process.exit(1);
        }

        if (options.drop) {
          if (!instanceCode) {
            logger.error('instance-code required for --drop');
            process.exit(1);
          }
          const result = await CyberiaClientHints.deleteOne({ code: instanceCode });
          logger.info(`instance hints --drop: removed ${result.deletedCount} document(s) for code="${instanceCode}"`);
        }

        if (options.seedDefaults) {
          const codes = instanceCode ? [instanceCode] : [];
          if (codes.length === 0) {
            logger.error('instance-code required for --seed-defaults');
            process.exit(1);
          }
          for (const code of codes) {
            await CyberiaClientHints.findOneAndUpdate(
              { code },
              { $setOnInsert: { code } },
              { upsert: true, returnDocument: 'after' },
            );
            logger.info(`instance hints --seed-defaults: seeded overrides shell for code="${code}"`);
          }
        }

        if (options.import) {
          const filePath = typeof options.import === 'string' ? options.import : `./client-hints-${instanceCode}.json`;
          if (!fs.existsSync(filePath)) throw new Error(`Import file not found: ${filePath}`);
          const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
          const code = data.code || instanceCode;
          if (!code) {
            logger.error('instance-code required (from file.code or CLI argument)');
            process.exit(1);
          }
          await CyberiaClientHints.updateOne({ code }, { $set: { code, ...data } }, { upsert: true });
          logger.info(`instance hints --import: upserted code="${code}" from ${filePath}`);
        }

        if (options.export) {
          if (!instanceCode) {
            logger.error('instance-code required for --export');
            process.exit(1);
          }
          const doc = await CyberiaClientHints.findOne({ code: instanceCode }).lean();
          if (!doc) {
            logger.warn(`No client-hints document found for code="${instanceCode}", exporting defaults`);
          }
          const outPath = typeof options.export === 'string' ? options.export : `./client-hints-${instanceCode}.json`;
          fs.writeFileSync(
            outPath,
            JSON.stringify(doc || { code: instanceCode, ...CYBERIA_CLIENT_HINTS_DEFAULTS }, null, 2),
          );
          logger.info(`instance hints --export: wrote ${outPath}`);
        }

        await DataBaseProviderService.getProvider({ host, path }, 'mongoose').close();
      } catch (err) {
        logger.error('client-hints command error:', err);
        process.exit(1);
      }
    });

  const runAudioCommand = async (audioCode, options = {}) => {
    const assignments = {
      ...(options.setDefaultMusic === undefined ? {} : { defaultMusic: options.setDefaultMusic }),
      events: options.setEvent ?? [],
    };
    const configuring = assignments.defaultMusic !== undefined || assignments.events.length > 0;

    if (configuring && !options.map) {
      logger.error('--map <map-code> is required to apply --set-default-music/--set-event');
      process.exit(1);
    }
    if (!options.import && !options.map) {
      logger.error('Nothing to do: pass --import, or --map <map-code> to read or configure a map');
      process.exit(1);
    }

    if (options.envPath && !fs.existsSync(options.envPath)) {
      logger.error(`Env file not found: ${options.envPath}`);
      process.exit(1);
    }
    const envPath =
      options.envPath || `./engine-private/conf/dd-cyberia/.env.${options.dev ? 'development' : 'production'}`;
    if (fs.existsSync(envPath)) dotenv.config({ path: envPath, override: true });

    const deployId = process.env.DEFAULT_DEPLOY_ID;
    const host = process.env.DEFAULT_DEPLOY_HOST;
    const path = process.env.DEFAULT_DEPLOY_PATH;
    const confServerPath = `./engine-private/conf/${deployId}/conf.server.json`;
    if (!fs.existsSync(confServerPath)) {
      logger.error(`Server config not found: ${confServerPath}. Ensure DEFAULT_DEPLOY_ID is set.`);
      process.exit(1);
    }
    const confServer = loadConfServerJson(confServerPath, { resolve: true });
    const db = reachableDb(confServer[host][path].db, options);

    logger.info('env', { env: envPath, deployId, host, path });

    await DataBaseProviderService.load({
      apis: ['cyberia-audio', 'cyberia-instance', 'cyberia-map', 'cyberia-map-audio-conf', 'file'],
      host,
      path,
      db,
    });

    try {
      if (options.seedWorld) {
        const result = await seedInstanceAudio(
          { instanceCode: options.instance, recordsPath: options.recordsPath },
          { host, path },
        );
        logger.info(
          `seed-audio --instance ${options.instance}: ${result.assets.length} assets, ${result.maps.length} maps`,
        );
      } else if (options.import) {
        const recordsPath = options.recordsPath || audioRecordsPath();
        const codes = audioCode
          ? audioCode
              .split(',')
              .map((code) => code.trim())
              .filter(Boolean)
          : null;
        const imported = await CyberiaAudioService.importRecords({ recordsPath, codes }, { host, path });
        logger.info(`audio --import: imported ${imported.length} asset(s) from ${recordsPath}`);
      }

      if (options.map) {
        /** @type {import('mongoose').Model} */
        const CyberiaMap = DataBaseProviderService.getModel('cyberia-map', { host, path });
        if (!(await CyberiaMap.exists({ code: options.map }))) {
          throw new Error(`cyberia-map not found for code="${options.map}"`);
        }

        if (configuring) {
          const conf = await CyberiaMapAudioConfService.assign(
            { mapCode: options.map, ...assignments },
            { host, path },
          );
          logger.info(`audio --map: updated audio configuration for "${options.map}"`, {
            defaultMusic: conf.defaultMusic || null,
            events: conf.events.map(({ logicEventId, audioCode: code }) => `${logicEventId}:${code}`),
          });
        } else {
          const conf = await CyberiaMapAudioConfService.getByMapCode(options.map, { host, path });
          if (!conf) logger.warn(`No audio configuration for map "${options.map}"`);
          else console.log(JSON.stringify(conf, null, 2));
        }
      }
    } finally {
      await DataBaseProviderService.getProvider({ host, path }, 'mongoose').close();
    }
  };

  // ── audio: import cyberia-audio assets and configure per-map audio ──
  content
    .command('audio [audio-code]')
    .option('--import', 'Import <name>.wav + <name>.json pairs into MongoDB (all pairs when no id is given)')
    .option(
      '--records-path <records-path>',
      `Records directory to import from (default: ${audioRecordsPath()})`,
    )
    .option('--map <map-code>', 'Target cyberia-map code to read or configure')
    .option('--set-default-music <audio-code>', 'Set the default background music of --map')
    .option(
      '--set-event <logic-event-id:audio-code>',
      'Bind an audio asset to a logic event e.g. combat:combat or shoot:shoot, repeatable',
      eventAudioBindingFactory('--set-event'),
      [],
    )
    .option('--env-path <env-path>', 'Env path e.g. ./engine-private/conf/dd-cyberia/.env.development')
    .option('--mongo-host <mongo-host>', 'Mongo host override')
    .option('--dev', SANDBOX_DEV_HELP)
    .description('Import cyberia-audio assets into MongoDB and configure cyberia-map audio')
    .action(runAudioCommand);

  const chain = program.command('chain').description('Hyperledger Besu chain & ERC-1155 ObjectLayerToken lifecycle');

  chain
    .command('deploy')
    .description(
      'Deploy Besu IBFT2 network to kubeadm Kubernetes cluster.\n' +
        'Dynamically generates fresh validator keys, genesis, extraData, enode URLs,\n' +
        'and all K8s manifests in manifests/besu/ before applying via kustomize.\n' +
        'Each invocation creates a unique chain identity (new keys, new extraData).',
    )
    .option('--pull-image', 'Pull Besu container images into containerd before deployment')
    .option('--validators <count>', 'Number of IBFT2 validators (default: 4)', '4')
    .option('--chain-id <chainId>', 'Chain ID for the network (default: 777771)', '777771')
    .option('--block-period <seconds>', 'IBFT2 block period in seconds (default: 5)', '5')
    .option('--epoch-length <length>', 'IBFT2 epoch length (default: 30000)', '30000')
    .option('--coinbase-address <address>', 'Coinbase deployer address (auto-detected from engine-private if omitted)')
    .option('--besu-image <image>', 'Besu container image', 'hyperledger/besu:24.12.1')
    .option('--curl-image <image>', 'Curl init container image', 'curlimages/curl:8.11.1')
    .option('--node-port-rpc <port>', 'NodePort for external JSON-RPC access', '30545')
    .option('--node-port-ws <port>', 'NodePort for external WebSocket access', '30546')
    .option('--namespace <ns>', 'Kubernetes namespace for Besu resources', 'besu')
    .option('--skip-generate', 'Skip manifest generation and use existing manifests/besu/ as-is')
    .option('--skip-wait', 'Skip waiting for validators to reach Running state')
    .action(async (options) => {
      const result = await deployBesu({
        pullImage: !!options.pullImage,
        validators: parseInt(options.validators, 10),
        chainId: parseInt(options.chainId, 10),
        blockPeriodSeconds: parseInt(options.blockPeriod, 10),
        epochLength: parseInt(options.epochLength, 10),
        coinbaseAddress: options.coinbaseAddress || '',
        besuImage: options.besuImage,
        curlImage: options.curlImage,
        nodePortRpc: parseInt(options.nodePortRpc, 10),
        nodePortWs: parseInt(options.nodePortWs, 10),
        namespace: options.namespace,
        clusterDomain: clusterPlacement({ resource: 'workloads', options }).clusterDomain,
        skipGenerate: !!options.skipGenerate,
        skipWait: !!options.skipWait,
        manifestsPath: './manifests/besu',
        networkConfigDir: nodePath.join(hardhatRoot(), 'networks'),
        privateKeysDir: './engine-private/eth-networks/besu/validators',
      });
      if (!result && !options.skipGenerate) {
        process.exit(1);
      }
    });

  chain
    .command('remove')
    .description('Remove Besu IBFT2 network from kubeadm Kubernetes cluster')
    .option('--namespace <ns>', 'Kubernetes namespace for Besu resources', 'besu')
    .option('--clean-keys', 'Also remove generated validator keys from engine-private/')
    .option('--clean-manifests', 'Also remove the generated manifests/besu/ directory')
    .action(async (options) => {
      removeBesu({
        namespace: options.namespace,
        cleanKeys: !!options.cleanKeys,
        cleanManifests: !!options.cleanManifests,
        manifestsPath: './manifests/besu',
        privateKeysDir: './engine-private/eth-networks/besu/validators',
      });
    });

  chain
    .command('generate-manifests')
    .description(
      'Generate fresh Besu IBFT2 K8s manifests without deploying.\n' +
        'Creates new validator keys, genesis, extraData, and all manifest files\n' +
        'in manifests/besu/. Use "cyberia chain deploy --skip-generate" to apply them later.',
    )
    .option('--validators <count>', 'Number of IBFT2 validators (default: 4)', '4')
    .option('--chain-id <chainId>', 'Chain ID for the network (default: 777771)', '777771')
    .option('--block-period <seconds>', 'IBFT2 block period in seconds (default: 5)', '5')
    .option('--epoch-length <length>', 'IBFT2 epoch length (default: 30000)', '30000')
    .option('--coinbase-address <address>', 'Coinbase deployer address (auto-detected from engine-private if omitted)')
    .option('--besu-image <image>', 'Besu container image', 'hyperledger/besu:24.12.1')
    .option('--curl-image <image>', 'Curl init container image', 'curlimages/curl:8.11.1')
    .option('--node-port-rpc <port>', 'NodePort for external JSON-RPC access', '30545')
    .option('--node-port-ws <port>', 'NodePort for external WebSocket access', '30546')
    .option('--namespace <ns>', 'Kubernetes namespace for Besu resources', 'besu')
    .option('--output-dir <dir>', 'Output directory for manifests', './manifests/besu')
    .action(async (options) => {
      try {
        const result = await generateBesuManifests({
          outputDir: options.outputDir,
          networkConfigDir: nodePath.join(hardhatRoot(), 'networks'),
          validatorCount: parseInt(options.validators, 10),
          namespace: options.namespace,
          clusterDomain: clusterPlacement({ resource: 'workloads', options }).clusterDomain,
          chainId: parseInt(options.chainId, 10),
          blockPeriodSeconds: parseInt(options.blockPeriod, 10),
          epochLength: parseInt(options.epochLength, 10),
          requestTimeoutSeconds: 10,
          coinbaseAddress: options.coinbaseAddress || '',
          besuImage: options.besuImage,
          curlImage: options.curlImage,
          nodePortRpc: parseInt(options.nodePortRpc, 10),
          nodePortWs: parseInt(options.nodePortWs, 10),
          savePrivateKeys: true,
          privateKeysDir: './engine-private/eth-networks/besu/validators',
        });
        logger.info('');
        logger.info('Manifests generated successfully. To deploy:');
        logger.info('  cyberia chain deploy --skip-generate');
        logger.info('');
        logger.info('Validator summary:');
        for (const v of result.validators) {
          logger.info(`  Validator ${v.index}: address=${v.address} pubkey=${v.publicKey.slice(0, 16)}...`);
        }
      } catch (err) {
        logger.error(`Manifest generation failed: ${err.message}`);
        process.exit(1);
      }
    });

  chain
    .command('deploy-contract')
    .description('Deploy ObjectLayerToken (ERC-1155) contract to a Besu network via Hardhat')
    .option('--network <network>', 'Hardhat network name (besu-k8s for kubeadm cluster)', 'besu-k8s')
    .action(async (options) => {
      const network = options.network || 'besu-k8s';
      logger.info(`Deploying ObjectLayerToken to network: ${network}`);
      hardhat(['run', 'scripts/deployObjectLayerToken.js', '--network', network]);
      logger.info(`Contract deployment complete: ${contractDeploymentPath(network)}`);
    });

  chain
    .command('compile')
    .description('Compile Solidity contracts via Hardhat')
    .action(async () => {
      logger.info('Compiling contracts...');
      hardhat(['compile']);
      logger.info('Compilation complete.');
    });

  chain
    .command('test')
    .description('Run Hardhat tests for ObjectLayerToken')
    .action(async () => {
      logger.info('Running ObjectLayerToken tests...');
      hardhat(['test', 'test/ObjectLayerToken.js']);
    });

  chain
    .command('register')
    .description(
      'Register an Object Layer on-chain via the deployed ObjectLayerToken contract.\n' +
        'The token id is derived from the canonical Object Layer CID. Give the CID directly with --cid,\n' +
        'or name a Cyberia item with --item-id --from-db to register its current definition.\n' +
        'The ItemLedger binding is recorded in MongoDB when the database is reachable.',
    )
    .option('--cid <olCid>', 'Canonical Object Layer CID to register')
    .option('--item-id <itemId>', 'Cyberia item id whose current definition is registered (with --from-db)')
    .option('--from-db', 'Resolve the canonical CID of --item-id from the ObjectLayer collection')
    .option('--supply <supply>', 'Initial token supply (1 = non-fungible, >1 = semi-fungible)', '1')
    .option('--network <network>', 'Hardhat network name', 'besu-k8s')
    .option('--env-path <envPath>', 'Env path', './.env')
    .option('--mongo-host <mongoHost>', 'MongoDB host override')
    .action(async (options) => {
      if (fs.existsSync(options.envPath)) dotenv.config({ path: options.envPath, override: true });

      const deployment = readContractDeployment(options.network);
      const contractAddress = deployment.address;

      let objectLayerCid = options.cid || '';
      let itemId = options.itemId || '';
      let db = null;

      if (options.fromDb || (!objectLayerCid && itemId)) {
        if (!itemId) {
          logger.error('--from-db needs --item-id');
          process.exit(1);
        }
        try {
          db = await connectDbForChain(options);
          const resolved = await resolveItemIdentity({
            itemId,
            models: db,
            options: { host: db.host, path: db.path },
          });
          if (objectLayerCid && objectLayerCid !== resolved.cid) {
            logger.warn(
              `--cid "${objectLayerCid}" differs from the current definition of "${itemId}" (${resolved.cid}).`,
            );
            logger.warn('Using the current definition.');
          }
          objectLayerCid = resolved.cid;
          logger.info(`Object Layer CID of "${itemId}": ${objectLayerCid}`);
          logger.info(`  Content hash: ${resolved.contentHash}`);
        } catch (dbErr) {
          logger.error(`Failed to resolve the Object Layer CID from the database: ${dbErr.message}`);
          process.exit(1);
        }
      }

      if (!objectLayerCid) {
        logger.error('Give --cid <olCid>, or --item-id <itemId> --from-db');
        process.exit(1);
      }

      const tokenId = objectLayerTokenId(objectLayerCid);
      const contentHash = `0x${sha256HexFromCid(objectLayerCid)}`;
      logger.info(`Registering Object Layer ${objectLayerCid} on contract ${contractAddress}`);
      logger.info(`  Content hash: ${contentHash}`);
      logger.info(`  Token id: ${tokenId}`);
      logger.info(`  Supply: ${options.supply}`);

      const registerScript = `
        import hre from 'hardhat';
        const { ethers } = await hre.network.connect();
        async function main() {
          const [deployer] = await ethers.getSigners();
          const token = await ethers.getContractAt('ObjectLayerToken', '${contractAddress}');
          const tx = await token.registerObjectLayer(deployer.address, '${contentHash}', ${options.supply}, '0x');
          const receipt = await tx.wait();
          console.log('Registered tokenId:', (await token.computeTokenId('${contentHash}')).toString());
          console.log('Object Layer CID:', await token.getObjectLayerCid('${tokenId}'));
          console.log('Tx hash:', receipt.hash);
        }
        main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
      `;
      const result = runHardhatScript('register', registerScript, options.network, {
        capture: true,
        silentOnError: true,
      });
      process.stdout.write(result.stdout);
      if (result.code !== 0) {
        logger.error('On-chain registration failed');
        process.exit(1);
      }
      const txHash = /Tx hash: (0x[0-9a-fA-F]+)/.exec(result.stdout || '')?.[1] || '';

      await recordLedgerBinding({
        db,
        deployment,
        binding: { objectLayerCid, itemId, tokenId, txHash },
        envPath: options.envPath,
        mongoHost: options.mongoHost,
      });
    });

  chain
    .command('mint')
    .description('Mint additional tokens for an existing token ID')
    .requiredOption('--token-id <tokenId>', 'ERC-1155 token ID (uint256)')
    .requiredOption('--to <address>', 'Recipient address')
    .requiredOption('--amount <amount>', 'Amount to mint')
    .option('--network <network>', 'Hardhat network name', 'besu-k8s')
    .option('--env-path <envPath>', 'Env path', './.env')
    .action(async (options) => {
      if (fs.existsSync(options.envPath)) dotenv.config({ path: options.envPath, override: true });

      const contractAddress = readContractDeployment(options.network).address;

      logger.info(`Minting ${options.amount} of token ID ${options.tokenId} to ${options.to}`);

      const mintScript = `
        import hre from 'hardhat';
        const { ethers } = await hre.network.connect();
        async function main() {
          const token = await ethers.getContractAt('ObjectLayerToken', '${contractAddress}');
          const tx = await token.mint('${options.to}', ${options.tokenId}, ${options.amount}, '0x');
          const receipt = await tx.wait();
          console.log('Mint tx hash:', receipt.hash);
          const balance = await token.balanceOf('${options.to}', ${options.tokenId});
          console.log('New balance:', balance.toString());
        }
        main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
      `;
      runHardhatScript('mint', mintScript, options.network);
    });

  chain
    .command('status')
    .description('Query Besu chain and ObjectLayerToken contract status')
    .option('--network <network>', 'Hardhat network name', 'besu-k8s')
    .option('--env-path <envPath>', 'Env path', './.env')
    .action(async (options) => {
      if (fs.existsSync(options.envPath)) dotenv.config({ path: options.envPath, override: true });

      const artifactPath = contractDeploymentPath(options.network);

      logger.info('── Besu Chain Status ──');

      // Check node connectivity
      const statusScript = `
        import hre from 'hardhat';
        import { readFileSync } from 'fs';
        const { ethers } = await hre.network.connect();
        async function main() {
          const provider = ethers.provider;
          const network = await provider.getNetwork();
          const blockNumber = await provider.getBlockNumber();
          const [deployer] = await ethers.getSigners();
          const balance = await provider.getBalance(deployer.address);
          console.log('Network:', JSON.stringify({
            name: network.name,
            chainId: network.chainId.toString(),
            blockNumber,
            deployerAddress: deployer.address,
            deployerBalance: ethers.formatEther(balance) + ' ETH'
          }, null, 2));

          ${
            fs.existsSync(artifactPath)
              ? `
          const deployment = JSON.parse(readFileSync('${artifactPath}', 'utf8'));
          try {
            const token = await ethers.getContractAt('ObjectLayerToken', deployment.address);
            const cryptokoynSupply = await token['totalSupply(uint256)'](0);
            const deployerCKY = await token.balanceOf(deployer.address, 0);
            const isPaused = false; // pausable check would need try-catch
            console.log('Contract:', JSON.stringify({
              address: deployment.address,
              cryptokoynTotalSupply: ethers.formatEther(cryptokoynSupply) + ' CKY',
              deployerCryptokoynBalance: ethers.formatEther(deployerCKY) + ' CKY',
            }, null, 2));
          } catch (e) {
            console.log('Contract not accessible:', e.message);
          }
          `
              : `console.log('No deployment artifact found for network ${options.network}.');`
          }
        }
        main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
      `;
      runHardhatScript('status', statusScript, options.network);
    });

  chain
    .command('pause')
    .description('Pause all token transfers on the ObjectLayerToken contract (emergency governance)')
    .option('--network <network>', 'Hardhat network name', 'besu-k8s')
    .action(async (options) => {
      const deployment = readContractDeployment(options.network);

      const pauseScript = `
        import hre from 'hardhat';
        const { ethers } = await hre.network.connect();
        async function main() {
          const token = await ethers.getContractAt('ObjectLayerToken', '${deployment.address}');
          const tx = await token.pause();
          await tx.wait();
          console.log('Contract PAUSED. All transfers are frozen.');
        }
        main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
      `;
      runHardhatScript('pause', pauseScript, options.network);
    });

  chain
    .command('unpause')
    .description('Unpause token transfers on the ObjectLayerToken contract')
    .option('--network <network>', 'Hardhat network name', 'besu-k8s')
    .action(async (options) => {
      const deployment = readContractDeployment(options.network);

      const unpauseScript = `
        import hre from 'hardhat';
        const { ethers } = await hre.network.connect();
        async function main() {
          const token = await ethers.getContractAt('ObjectLayerToken', '${deployment.address}');
          const tx = await token.unpause();
          await tx.wait();
          console.log('Contract UNPAUSED. Transfers resumed.');
        }
        main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
      `;
      runHardhatScript('unpause', unpauseScript, options.network);
    });

  // ── key-gen: Generate Ethereum secp256k1 key pair ───────────────────────
  chain
    .command('key-gen')
    .description('Generate a new Ethereum secp256k1 key pair for player identity or deployer accounts')
    .option(
      '--save',
      `Persist key files to default paths (private → ./engine-private/, public → ./${HARDHAT_SOURCE}/deployments/)`,
    )
    .option('--private-path <path>', 'Custom path for the private key JSON file (overrides default)')
    .option('--public-path <path>', 'Custom path for the public key JSON file (overrides default)')
    .action(async (options) => {
      const { ethers } = await import('ethers');
      const wallet = ethers.Wallet.createRandom();

      const addressLower = wallet.address.toLowerCase();

      const privateData = {
        address: wallet.address,
        privateKey: wallet.privateKey,
        mnemonic: wallet.mnemonic ? wallet.mnemonic.phrase : null,
      };

      const publicData = {
        address: wallet.address,
        publicKey: wallet.publicKey,
      };

      logger.info('── New Ethereum Key Pair ──');
      logger.info(`  Address    : ${wallet.address}`);
      logger.info(`  Private Key: ${wallet.privateKey}`);
      logger.info(`  Public Key : ${wallet.publicKey}`);
      if (privateData.mnemonic) {
        logger.info(`  Mnemonic   : ${privateData.mnemonic}`);
      }

      const shouldSave = options.save || options.privatePath || options.publicPath;

      if (shouldSave) {
        const privatePath = options.privatePath || `./engine-private/eth-networks/besu/${addressLower}.key.json`;
        const publicPath =
          options.publicPath || nodePath.join(hardhatRoot(), 'deployments', `${addressLower}.pub.json`);

        fs.ensureDirSync(nodePath.dirname(privatePath));
        fs.writeJsonSync(privatePath, privateData, { spaces: 2 });
        logger.info(`  Private key saved to: ${privatePath}`);
        logger.warn('  ⚠  Keep this file secure! Anyone with the private key controls this address.');

        fs.ensureDirSync(nodePath.dirname(publicPath));
        fs.writeJsonSync(publicPath, publicData, { spaces: 2 });
        logger.info(`  Public key saved to : ${publicPath}`);
      }
    });

  // ── set-coinbase: Set the Besu deployer (coinbase) private key ──────────
  chain
    .command('set-coinbase')
    .description(
      'Set the coinbase deployer private key used by hardhat.config.js for Besu network deployments.\n' +
        'Accepts either a raw hex private key via --private-key, or a .key.json file generated by "cyberia chain key-gen --save" via --from-file.',
    )
    .option('--private-key <hex>', 'Raw hex private key (with or without 0x prefix)')
    .option(
      '--from-file <path>',
      'Path to a .key.json file (e.g. ./engine-private/eth-networks/besu/<address>.key.json)',
    )
    .option(
      '--coinbase-path <path>',
      'Custom output path for the coinbase file',
      './engine-private/eth-networks/besu/coinbase',
    )
    .action(async (options) => {
      let privateKey;

      if (options.fromFile) {
        if (!fs.existsSync(options.fromFile)) {
          logger.error(`Key file not found: ${options.fromFile}`);
          process.exit(1);
        }
        try {
          const keyData = fs.readJsonSync(options.fromFile);
          if (!keyData.privateKey) {
            logger.error(`Key file does not contain a "privateKey" field: ${options.fromFile}`);
            process.exit(1);
          }
          privateKey = keyData.privateKey;
          logger.info(`Read private key for address ${keyData.address || '(unknown)'} from ${options.fromFile}`);
        } catch (e) {
          logger.error(`Failed to parse key file: ${e.message}`);
          process.exit(1);
        }
      } else if (options.privateKey) {
        privateKey = options.privateKey;
      } else {
        logger.error('Provide either --private-key <hex> or --from-file <path>.');
        process.exit(1);
      }

      // Normalise: ensure 0x prefix
      privateKey = privateKey.trim();
      if (!privateKey.startsWith('0x')) privateKey = `0x${privateKey}`;

      // Validate the key by deriving the address
      try {
        const { ethers } = await import('ethers');
        const wallet = new ethers.Wallet(privateKey);
        logger.info(`  Derived address: ${wallet.address}`);
      } catch (e) {
        logger.error(`Invalid private key: ${e.message}`);
        process.exit(1);
      }

      // Write the coinbase file
      const coinbasePath = options.coinbasePath;
      fs.ensureDirSync(nodePath.dirname(coinbasePath));
      fs.writeFileSync(coinbasePath, privateKey, 'utf8');
      logger.info(`Coinbase private key written to: ${coinbasePath}`);
      logger.warn('⚠  Keep this file secure! Anyone with the private key controls the deployer address.');
      logger.info('hardhat.config.js will read this file automatically for Besu network deployments.');
    });

  // ── balance: Query token balance for an address ─────────────────────────
  chain
    .command('balance')
    .description('Read the ERC-1155 balance of an address: an ownership record projected from chain state')
    .requiredOption('--address <address>', 'Ethereum address to query')
    .option('--token-id <tokenId>', 'ERC-1155 token ID (default: 0 = CKY)', '0')
    .option('--network <network>', 'Hardhat network name', 'besu-k8s')
    .option('--env-path <envPath>', 'Env path', './.env')
    .action(async (options) => {
      if (fs.existsSync(options.envPath)) dotenv.config({ path: options.envPath, override: true });

      const deployment = readContractDeployment(options.network);
      const contractAddress = deployment.address;

      const balanceScript = `
        import hre from 'hardhat';
        const { ethers } = await hre.network.connect();
        async function main() {
          const token = await ethers.getContractAt('ObjectLayerToken', '${contractAddress}');
          const balance = await token.balanceOf('${options.address}', ${options.tokenId});
          const objectLayerCid = await token.getObjectLayerCid(${options.tokenId});
          let totalSupply;
          try { totalSupply = await token['totalSupply(uint256)'](${options.tokenId}); } catch (_) { totalSupply = 'N/A'; }
          console.log(JSON.stringify({
            balance: balance.toString(),
            objectLayerCid: objectLayerCid || '',
            totalSupply: totalSupply.toString(),
          }));
        }
        main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
      `;
      const result = runHardhatScript('balance', balanceScript, options.network, {
        capture: true,
        silentOnError: true,
      });
      if (result.code !== 0) {
        logger.error(`Balance read failed: ${result.stderr || result.stdout}`);
        process.exit(1);
      }
      const read = JSON.parse((result.stdout || '').trim().split('\n').pop());
      const ownership = ownershipRecord({
        chainId: deployment.chainId,
        contractAddress,
        tokenId: options.tokenId,
        ownerAddress: options.address,
        balance: read.balance,
      });
      console.log(
        JSON.stringify(
          {
            ...ownership,
            objectLayerCid: read.objectLayerCid || (ownership.tokenId === '0' ? '(cryptokoyn)' : '(unregistered)'),
            formattedBalance:
              ownership.tokenId === '0' ? `${Number(read.balance) / 1e18} CKY` : `${read.balance} units`,
            totalSupply: read.totalSupply,
          },
          null,
          2,
        ),
      );
    });

  chain
    .command('transfer')
    .description('Transfer ERC-1155 tokens (CKY, semi-fungible resources, or non-fungible items)')
    .requiredOption('--from <address>', 'Sender address (must be the deployer/owner for relayed transfers)')
    .requiredOption('--to <address>', 'Recipient address')
    .requiredOption('--token-id <tokenId>', 'ERC-1155 token ID (0 = CKY)')
    .requiredOption('--amount <amount>', 'Amount to transfer')
    .option('--network <network>', 'Hardhat network name', 'besu-k8s')
    .option('--env-path <envPath>', 'Env path', './.env')
    .action(async (options) => {
      if (fs.existsSync(options.envPath)) dotenv.config({ path: options.envPath, override: true });

      const contractAddress = readContractDeployment(options.network).address;

      logger.info(
        `Transferring ${options.amount} of token ID ${options.tokenId} from ${options.from} to ${options.to}`,
      );

      const transferScript = `
        import hre from 'hardhat';
        const { ethers } = await hre.network.connect();
        async function main() {
          const [signer] = await ethers.getSigners();
          const token = await ethers.getContractAt('ObjectLayerToken', '${contractAddress}');
          const tx = await token.safeTransferFrom(
            '${options.from}',
            '${options.to}',
            ${options.tokenId},
            ${options.amount},
            '0x'
          );
          const receipt = await tx.wait();
          console.log('Transfer tx hash:', receipt.hash);
          const senderBal = await token.balanceOf('${options.from}', ${options.tokenId});
          const recipientBal = await token.balanceOf('${options.to}', ${options.tokenId});
          console.log('Sender balance:', senderBal.toString());
          console.log('Recipient balance:', recipientBal.toString());
        }
        main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
      `;
      runHardhatScript('transfer', transferScript, options.network);
    });

  // ── burn: Burn ERC-1155 tokens ──────────────────────────────────────────
  chain
    .command('burn')
    .description(
      'Burn ERC-1155 tokens (CKY to reduce supply, semi-fungible for crafting cost, non-fungible to destroy)',
    )
    .requiredOption('--address <address>', 'Address holding the tokens to burn')
    .requiredOption('--token-id <tokenId>', 'ERC-1155 token ID (0 = CKY)')
    .requiredOption('--amount <amount>', 'Amount to burn')
    .option('--network <network>', 'Hardhat network name', 'besu-k8s')
    .option('--env-path <envPath>', 'Env path', './.env')
    .action(async (options) => {
      if (fs.existsSync(options.envPath)) dotenv.config({ path: options.envPath, override: true });

      const contractAddress = readContractDeployment(options.network).address;

      logger.info(`Burning ${options.amount} of token ID ${options.tokenId} from ${options.address}`);

      const burnScript = `
        import hre from 'hardhat';
        const { ethers } = await hre.network.connect();
        async function main() {
          const token = await ethers.getContractAt('ObjectLayerToken', '${contractAddress}');
          const tx = await token.burn('${options.address}', ${options.tokenId}, ${options.amount});
          const receipt = await tx.wait();
          console.log('Burn tx hash:', receipt.hash);
          const remaining = await token.balanceOf('${options.address}', ${options.tokenId});
          console.log('Remaining balance:', remaining.toString());
          let totalSupply;
          try { totalSupply = await token['totalSupply(uint256)'](${options.tokenId}); } catch (_) { totalSupply = 'N/A'; }
          console.log('Total supply after burn:', totalSupply.toString());
        }
        main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
      `;
      runHardhatScript('burn', burnScript, options.network);
    });

  // ── batch-register: Register multiple Object Layer items in one tx ──────
  chain
    .command('batch-register')
    .description(
      'Batch-register Object Layers on-chain in a single transaction.\n' +
        'Each item names a canonical CID ("cid") or a Cyberia item id ("itemId"). With --from-db every\n' +
        'item id resolves to the CID of its current definition. Bindings are recorded in ItemLedger.',
    )
    .requiredOption(
      '--items <json>',
      'JSON array of items: [{"cid":"bafk...","supply":1}, {"itemId":"wood","supply":500000}]',
    )
    .option('--from-db', 'Resolve the CID of every "itemId" from the ObjectLayer collection')
    .option('--network <network>', 'Hardhat network name', 'besu-k8s')
    .option('--env-path <envPath>', 'Env path', './.env')
    .option('--mongo-host <mongoHost>', 'MongoDB host override')
    .action(async (options) => {
      if (fs.existsSync(options.envPath)) dotenv.config({ path: options.envPath, override: true });

      let items;
      try {
        items = JSON.parse(options.items);
        if (!Array.isArray(items) || items.length === 0) throw new Error('Must be a non-empty array');
      } catch (e) {
        logger.error(`Invalid --items JSON: ${e.message}`);
        process.exit(1);
      }

      const deployment = readContractDeployment(options.network);
      const contractAddress = deployment.address;

      let db = null;
      const needsDb = options.fromDb || items.some((item) => !item.cid && item.itemId);
      if (needsDb) {
        try {
          db = await connectDbForChain(options);
        } catch (dbErr) {
          logger.error(`Failed to connect to database: ${dbErr.message}`);
          process.exit(1);
        }
        for (const item of items) {
          if (!item.itemId) continue;
          try {
            const resolved = await resolveItemIdentity({
              itemId: item.itemId,
              models: db,
              options: { host: db.host, path: db.path },
            });
            if (item.cid && item.cid !== resolved.cid) {
              logger.warn(
                `Item "${item.itemId}": cid "${item.cid}" differs from its current definition ${resolved.cid}. Using the current one.`,
              );
            }
            item.cid = resolved.cid;
            logger.info(`  "${item.itemId}" → ${resolved.cid}`);
          } catch (resolveErr) {
            logger.error(`Failed to resolve "${item.itemId}": ${resolveErr.message}`);
            process.exit(1);
          }
        }
      }

      const missing = items.filter((item) => !item.cid);
      if (missing.length) {
        logger.error(`Every item needs a "cid" or an "itemId" with --from-db: ${JSON.stringify(missing)}`);
        process.exit(1);
      }

      const contentHashes = items.map((item) => `0x${sha256HexFromCid(item.cid)}`);
      const supplies = items.map((item) => item.supply || 1);

      logger.info(`Batch-registering ${items.length} Object Layers on contract ${contractAddress}`);
      for (const item of items) {
        logger.info(`  - ${item.cid} (token id: ${objectLayerTokenId(item.cid)}, supply: ${item.supply || 1})`);
      }

      const batchScript = `
        import hre from 'hardhat';
        const { ethers } = await hre.network.connect();
        async function main() {
          const [deployer] = await ethers.getSigners();
          const token = await ethers.getContractAt('ObjectLayerToken', '${contractAddress}');
          const contentHashes = ${JSON.stringify(contentHashes)};
          const supplies = ${JSON.stringify(supplies)};
          const tx = await token.batchRegisterObjectLayers(deployer.address, contentHashes, supplies, '0x');
          const receipt = await tx.wait();
          console.log('Batch register tx hash:', receipt.hash);
          for (const contentHash of contentHashes) {
            const tokenId = await token.computeTokenId(contentHash);
            const balance = await token.balanceOf(deployer.address, tokenId);
            console.log('  ' + (await token.getObjectLayerCid(tokenId)) + ' -> tokenId:', tokenId.toString(), '  balance:', balance.toString());
          }
        }
        main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
      `;
      const result = runHardhatScript('batch_register', batchScript, options.network, {
        capture: true,
        silentOnError: true,
      });
      process.stdout.write(result.stdout);
      if (result.code !== 0) {
        logger.error('On-chain batch registration failed');
        process.exit(1);
      }
      const txHash = /tx hash: (0x[0-9a-fA-F]+)/.exec(result.stdout || '')?.[1] || '';

      for (const item of items) {
        await recordLedgerBinding({
          db,
          deployment,
          binding: {
            objectLayerCid: item.cid,
            itemId: item.itemId || '',
            tokenId: objectLayerTokenId(item.cid),
            txHash,
          },
          envPath: options.envPath,
          mongoHost: options.mongoHost,
          keepOpen: true,
        });
      }
      if (db) await closeChainDb(db);
    });

  chain
    .command('bind')
    .description(
      'Index an Object Layer that is already registered on-chain as an ItemLedger binding.\n' +
        'Reads the contract to confirm the registration; sends no transaction.',
    )
    .requiredOption('--cid <olCid>', 'Canonical Object Layer CID')
    .option('--item-id <itemId>', 'Semantic label to keep on the binding for discovery', '')
    .option('--tx-hash <txHash>', 'Registration transaction hash, when known', '')
    .option('--network <network>', 'Hardhat network name', 'besu-k8s')
    .option('--env-path <envPath>', 'Env path', './.env')
    .option('--mongo-host <mongoHost>', 'MongoDB host override')
    .action(async (options) => {
      if (fs.existsSync(options.envPath)) dotenv.config({ path: options.envPath, override: true });

      const deployment = readContractDeployment(options.network);
      const tokenId = objectLayerTokenId(options.cid);

      const readScript = `
        import hre from 'hardhat';
        const { ethers } = await hre.network.connect();
        async function main() {
          const token = await ethers.getContractAt('ObjectLayerToken', '${deployment.address}');
          console.log(JSON.stringify({ cid: await token.getObjectLayerCid('${tokenId}') }));
        }
        main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
      `;
      const result = runHardhatScript('bind', readScript, options.network, { silent: true, silentOnError: true });
      if (result.code !== 0) {
        logger.error(`Contract read failed: ${result.stderr || result.stdout}`);
        process.exit(1);
      }
      const { cid } = JSON.parse((result.stdout || '').trim().split('\n').pop());
      if (cid !== options.cid) {
        logger.error(`Token id ${tokenId} is not registered for ${options.cid} on ${deployment.address}`);
        process.exit(1);
      }

      await recordLedgerBinding({
        db: null,
        deployment,
        binding: { objectLayerCid: options.cid, itemId: options.itemId, tokenId, txHash: options.txHash },
        envPath: options.envPath,
        mongoHost: options.mongoHost,
      });
    });

  chain
    .command('index')
    .description(
      'Project ObjectLayerToken events into the ItemLedger collections: registrations, transfers\n' +
        'and balances per owner. Idempotent and checkpointed: a rerun resumes after the last block it projected.',
    )
    .option('--network <network>', 'Hardhat network name', 'besu-k8s')
    .option('--confirmations <blocks>', 'Blocks behind the head the projection stays', '0')
    .option('--batch-size <blocks>', 'Blocks per log query', '2000')
    .option('--follow <ms>', 'Keep projecting, polling the head every <ms> milliseconds')
    .option('--env-path <envPath>', 'Env path', './.env')
    .option('--mongo-host <mongoHost>', 'MongoDB host override')
    .action(async (options) => {
      if (fs.existsSync(options.envPath)) dotenv.config({ path: options.envPath, override: true });
      const deployment = readContractDeployment(options.network);
      const { JsonRpcProvider } = await import('ethers');
      const provider = new JsonRpcProvider(rpcUrlOf(options.network), Number(deployment.chainId));
      const { models, host, path } = await connectDbForIndexer(options);
      const indexer = new ItemLedgerIndexer({
        provider,
        chainId: Number(deployment.chainId),
        contractAddress: deployment.address,
        models,
        confirmations: Number(options.confirmations),
        batchSize: Number(options.batchSize),
        startBlock: Number(deployment.blockNumber || 0),
      });
      const run = async () => {
        const summary = await indexer.sync();
        logger.info(
          `Indexed blocks ${summary.fromBlock}..${summary.toBlock}: ${summary.registrations} registration(s), ${summary.transfers} transfer leg(s)`,
        );
      };
      try {
        await run();
        while (options.follow) {
          await new Promise((resolve) => setTimeout(resolve, Number(options.follow)));
          await run();
        }
      } finally {
        await DataBaseProviderService.getProvider({ host, path }, 'mongoose').close();
      }
    });

  chain
    .command('reconcile')
    .description('Reread every projected balance from the contract and correct the rows that drifted')
    .option('--network <network>', 'Hardhat network name', 'besu-k8s')
    .option('--env-path <envPath>', 'Env path', './.env')
    .option('--mongo-host <mongoHost>', 'MongoDB host override')
    .action(async (options) => {
      if (fs.existsSync(options.envPath)) dotenv.config({ path: options.envPath, override: true });
      const deployment = readContractDeployment(options.network);
      const { JsonRpcProvider } = await import('ethers');
      const provider = new JsonRpcProvider(rpcUrlOf(options.network), Number(deployment.chainId));
      const { models, host, path } = await connectDbForIndexer(options);
      try {
        const indexer = new ItemLedgerIndexer({
          provider,
          chainId: Number(deployment.chainId),
          contractAddress: deployment.address,
          models,
        });
        const result = await indexer.reconcile();
        logger.info(`Reconciled ${result.checked} balance row(s); ${result.corrected.length} corrected`);
        for (const row of result.corrected) {
          logger.warn(`Token ${row.tokenId} of ${row.ownerAddress}: projected ${row.projected}, chain ${row.chain}`);
        }
      } finally {
        await DataBaseProviderService.getProvider({ host, path }, 'mongoose').close();
      }
    });

  // ─── Content releases ───────────────────────────────────────────────────────
  // The data release of cyberia-content. The host prepares a read-only workspace at the locked
  // revision; a Release Job builds it with the repository's own commands, ingests it into its own
  // database and validates it. Promotion switches the pointer. Nothing drops a served database.
  const contentRelease = content
    .command('release')
    .description('Versioned Cyberia content: prepare, build and validate a release, promote, roll back, prune');

  const RELEASE_APIS = [
    'cyberia-content-release',
    'cyberia-server-registry',
    'cyberia-player',
    'cyberia-universe',
    'file',
    'cyberia-item-catalog',
    'cyberia-global-content',
    'object-layer',
    'object-layer-render-frames',
    'atlas-sprite-sheet',
    'ipfs',
    'cyberia-quest',
    'cyberia-action',
    'cyberia-map',
    'cyberia-entity-type-default',
    'cyberia-skill',
    'cyberia-instance',
    'cyberia-instance-conf',
    'cyberia-economy',
    'cyberia-economic-item-policy',
    'cyberia-market',
  ];

  const releaseEnvOptions = (command) =>
    command
      .option('--env-path <env-path>', 'Env path e.g. ./engine-private/conf/dd-cyberia/.env.development')
      .option('--mongo-host <mongo-host>', 'Mongo host override')
      .option('--dev', SANDBOX_DEV_HELP);

  const storeOption = (command) =>
    command.option('--store <path>', `The release store (default: ${RELEASE_STORE_ROOT})`, RELEASE_STORE_ROOT);

  /** Opens the release ledger (runtime database) and, when a release is named, that release's content. */
  const openReleases = async (options, releaseId = '') => {
    const context = resolveDeployDb({ ...options, release: releaseId });
    await DataBaseProviderService.load({ apis: RELEASE_APIS, host: context.host, path: context.path, db: context.db });
    const provider = DataBaseProviderService.getProvider({ host: context.host, path: context.path }, 'mongoose');
    // A reconnect replaces the connection and the models of the provider.
    return {
      ...context,
      provider,
      get models() {
        return provider.models;
      },
      get connection() {
        return provider.connection;
      },
    };
  };

  const printChecks = (validation) => {
    for (const entry of validation.checks) {
      const line = `${entry.ok ? 'ok  ' : 'FAIL'} ${entry.name} (${entry.count})`;
      if (entry.ok) logger.info(line);
      else logger.error(line);
      for (const message of entry.findings) (entry.ok ? logger.info : logger.error)(`      ${message}`);
    }
  };

  /** The database of the release a context names, through the driver: its artifact has no model. */
  const releaseStore = (context) => context.connection.getClient().db(context.releaseDatabase);

  /**
   * Stores the content artifact of a root in the release database: an engine that serves the release
   * reads its runtime files there, and a retry of the build imports its staged import files.
   */
  const storeReleaseArtifact = async (context, root) => {
    const opened = openContentArtifact(root);
    const stored = await storeContentArtifact(releaseStore(context), opened);
    const staged = await stageImportArtifact(releaseStore(context), opened);
    logger.info(
      `Stored ${stored} content artifact file(s) and staged ${staged} import file(s) in ${context.releaseDatabase}`,
    );
    return { digest: opened.manifest.contentDigest };
  };

  /** Validates the content the models read. */
  const runValidation = async (context) => {
    const { models, host, path, consumes, release } = context;
    const artifact = release
      ? {
          db: releaseStore(context),
          digest:
            (await models.CyberiaContentRelease.findOne({ releaseId: release }, { content: 1 }).lean())?.content
              ?.digest ?? '',
        }
      : undefined;
    const validation = await validateContentRelease(models, { options: { host, path, consumes }, artifact });
    printChecks(validation);
    return validation;
  };

  /** Records a validation report on a release. */
  const recordValidation = async (models, releaseId, validation) => {
    const { manifest, dependencies, ...report } = validation;
    await models.CyberiaContentRelease.updateOne(
      { releaseId },
      { $set: { validation: report, manifest, dependencies } },
    );
  };

  const codeList = (value) =>
    `${value ?? ''}`
      .split(',')
      .map((code) => code.trim())
      .filter(Boolean);

  /**
   * Runs one `cyberia` command line of an artifact import in a child process that reads the artifact
   * of `root`, with the database options of this command. The event loop keeps running meanwhile.
   * @param {string} root - The content root.
   * @param {Object} options - `envPath`, `mongoHost` and `dev`.
   * @returns {(args:string)=>Promise<void>}
   */
  const artifactImportRunner = (root, options) => {
    const passthrough = [
      ...(options.envPath ? ['--env-path', options.envPath] : []),
      ...(options.mongoHost ? ['--mongo-host', options.mongoHost] : []),
      ...(options.dev ? ['--dev'] : []),
    ];
    // A command line holds ids and flags: its words hold no space.
    return (args) =>
      runCommand(process.execPath, [process.argv[1], ...args.split(' ').filter(Boolean), ...passthrough], {
        env: { ...process.env, CYBERIA_CONTENT_ROOT: root },
        inherit: true,
      });
  };

  /** The source checkouts the deploy resolved: the engine root and each product repository beside it. */
  const resolvedSources = () =>
    [
      { name: 'engine', dir: '.' },
      ...cyberiaCatalog.releaseRepositories.map(({ name }) => ({ name, dir: checkoutDir(name) })),
    ]
      .filter(({ dir }) => fs.existsSync(`${dir}/.git`))
      .map(({ name, dir }) => ({
        name,
        repository: checkoutRepository(dir),
        sourceRevision: headRevision(dir),
      }));

  /** Builds the content repository at its exact revision with its own commands, and no Secret in their environment. */
  const runContentContract = async (sourceDir, buildDir) => {
    fs.copySync(sourceDir, buildDir, { preserveTimestamps: true });
    // The release workspace is read-only; the build writes into its copy.
    const entries = fs.readdirSync(buildDir, { recursive: true }).map((name) => nodePath.join(buildDir, name));
    for (const entry of [buildDir, ...entries]) {
      const stat = fs.lstatSync(entry);
      if (!stat.isSymbolicLink()) fs.chmodSync(entry, stat.mode | 0o200);
    }
    for (const step of ['ci', 'test', 'pack']) {
      const { code } = await runCommand('npm', [step], {
        cwd: buildDir,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, CI: 'true' },
        inherit: true,
        silentOnError: true,
      });
      if (code !== 0) throw new Error(`npm ${step} exited with ${code}`);
    }
  };

  /** The tasks of a release in words: one line per stage and per kind of task. */
  const taskReport = (release) => {
    const lines = [];
    for (const kind of ['stage', 'ingest', 'publish']) {
      const summary = taskSummary(release, { kinds: [kind] });
      if (!summary.total) continue;
      const counts = Object.entries(summary.counts)
        .filter(([, count]) => count)
        .map(([status, count]) => `${count} ${status}`)
        .join(', ');
      lines.push(
        `${kind}: ${summary.total} task(s): ${counts}${summary.nextAttemptAt ? `; next retry ${summary.nextAttemptAt.toISOString()}` : ''}`,
      );
      for (const { id, status, attempts, error } of summary.failures.slice(0, 25))
        lines.push(
          `  ${status} ${id} after ${attempts} attempt(s): ${error?.class ?? ''} ${error?.message ?? ''}`.trimEnd(),
        );
      for (const { id, holder } of summary.running) lines.push(`  running ${id} (${holder})`);
    }
    return lines;
  };

  /**
   * Builds one release through its lifecycle: `building` while its content is built, verified and
   * ingested; `candidate` once its database holds it and its definitions are canonical; `validated`
   * or `failed` at the stage that stopped it. A failed release resumes on the next build: its
   * candidate database and its completed steps and publications stay.
   */
  const buildRelease = async (context, releaseId, { fields, build, resetCandidate = false }) => {
    const Model = context.models.CyberiaContentRelease;
    const holder = process.env.HOSTNAME || os.hostname();
    const begun = await beginContentRelease(Model, {
      releaseId,
      holder,
      resetCandidate,
      fields: {
        ...fields,
        database: context.releaseDatabase,
        provenance: {
          engineVersion: JSON.parse(fs.readFileSync('./package.json', 'utf8')).version,
          engineCommit: gitOutput(['rev-parse', '--short', 'HEAD'], { allowFailure: true }),
          job: process.env.HOSTNAME || '',
          builtAt: new Date(),
          builtBy: os.userInfo().username,
        },
      },
      reset: async (database) => context.connection.useDb(database, { useCache: true }).dropDatabase(),
    });
    if (begun.skipped) return begun.release;
    if (begun.resumed) {
      logger.info(`Release ${releaseId} resumes generation ${begun.release.generation} of its candidate`);
      for (const line of taskReport(begun.release)) logger.info(line);
    }
    // A rerun is the decision to try what stopped again; completed work stays completed.
    await resumeTasks(Model, { releaseId }, { kinds: ['stage', 'ingest'] });
    const step = (kind) => (key, run) => releaseStep(Model, releaseId, { kind, key, holder, run });
    let stage = 'build';
    try {
      await build({ stage: (name) => (stage = name), step: step('stage'), ingest: step('ingest') });
      stage = 'publish';
      const publication = await publishReleaseDefinitions({
        CyberiaContentRelease: Model,
        releaseId,
        models: context.models,
        options: { host: context.host, path: context.path, consumes: context.consumes },
        holder,
        onEvent: ({ type, id, attempts, error, nextAttemptAt }) => {
          if (type === 'retry')
            logger.warn(
              `${id}: attempt ${attempts} failed (${error.message}); next attempt ${nextAttemptAt.toISOString()}`,
            );
          else if (type === 'blocked' || type === 'failed')
            logger.error(`${id}: ${type} after ${attempts} attempt(s): ${error.message}`);
        },
      });
      if (publication.skipped) logger.info(`Publication skipped: ${publication.skipped}`);
      else logger.info(`Publication: ${publication.counts.completed} of ${publication.cids} definition(s) canonical`);
      if (!publication.done)
        throw new Error(
          `${publication.total - publication.counts.completed} of ${publication.total} definition(s) are not canonical yet ` +
            `(${publication.counts.retry} waiting, ${publication.counts.blocked} blocked, ${publication.counts.failed} failed); ` +
            'build the release again to resume',
        );
      await advanceContentRelease(Model, releaseId, 'candidate');
      stage = 'validate';
      const validation = await runValidation(context);
      await recordValidation(context.models, releaseId, validation);
      if (!validation.ok)
        throw new Error(
          `failed checks: ${validation.checks
            .filter((entry) => !entry.ok)
            .map((entry) => entry.name)
            .join(', ')}`,
        );
      const validated = await advanceContentRelease(Model, releaseId, 'validated', {
        fingerprint: await contentFingerprint(context.connection.useDb(context.releaseDatabase, { useCache: true })),
      });
      await dropImportArtifact(releaseStore(context));
      return validated;
    } catch (error) {
      await failContentRelease(Model, releaseId, stage, error);
      for (const line of taskReport(await Model.findOne({ releaseId }).lean())) logger.error(line);
      throw new Error(`Release ${releaseId} failed at ${stage}: ${error.message}`);
    }
  };

  const discardOption = (command) =>
    command
      .option(
        '--discard-live-changes <active-release-id>',
        'Promote although this active release serves live changes its build does not hold: they stop serving',
      )
      .option('--discard-reason <reason>', 'Why the live changes stop serving; the release ledger records it');

  /** The live changes of the active release, in words; `notice` is empty when it serves none. */
  const liveChangeNotice = async (context) => {
    const { release, known, changed } = await liveChanges({
      CyberiaContentRelease: context.models.CyberiaContentRelease,
      connection: context.connection,
    });
    if (!release || (known && !changed.length)) return { release, notice: '' };
    const what = known
      ? `serves live changes its build does not hold: ${changed.join(', ')}`
      : 'records no build fingerprint, so its live changes are unknown';
    return { release, known, changed, notice: `Release ${release.releaseId} ${what}` };
  };

  const exportHint = (releaseId) =>
    `Capture a baseline of ${releaseId} with \`cyberia content baseline capture\`, export it with ` +
    `\`cyberia content source export-live\` on a development host and commit the change to cyberia-content`;

  /**
   * Why the live changes of the active release block the next promotion: '' when it serves none, or
   * when `--discard-live-changes` names that active release and `--discard-reason` says why.
   */
  const liveChangeRefusal = ({ release, notice }, options) => {
    if (!notice) return '';
    const discard = `--discard-live-changes ${release.releaseId} --discard-reason <why>`;
    if (!options.discardLiveChanges)
      return `${notice}. A promotion stops serving them. ${exportHint(release.releaseId)}, or pass ${discard}`;
    if (options.discardLiveChanges !== release.releaseId)
      return `--discard-live-changes names ${options.discardLiveChanges}, but the active release is ${release.releaseId}: pass ${discard}`;
    if (!String(options.discardReason ?? '').trim()) return `${notice}. Say why they stop serving: ${discard}`;
    return '';
  };

  /** Promotes a release once {@link liveChangeRefusal} lets it replace the active one. */
  const promoteRelease = async (context, releaseId, options) => {
    const live = await liveChangeNotice(context);
    const { release, known, changed, notice } = live;
    if (notice && release.releaseId !== releaseId) {
      const refusal = liveChangeRefusal(live, options);
      if (refusal) throw new Error(refusal);
      logger.warn(`${notice}. They stay in ${release.database} until a prune drops it`);
      const entry = {
        at: new Date(),
        by: `${os.userInfo().username}@${process.env.HOSTNAME || os.hostname()}`,
        action: 'discard-live-changes',
        detail: {
          discarded: release.releaseId,
          database: release.database,
          promoted: releaseId,
          changes: known ? changed : null,
          reason: options.discardReason.trim(),
          notice,
        },
      };
      await context.models.CyberiaContentRelease.updateMany(
        { releaseId: { $in: [releaseId, release.releaseId] } },
        { $push: { audit: entry } },
      );
    }
    const { active, retired } = await promoteContentRelease(context.models.CyberiaContentRelease, releaseId);
    logger.info(
      `Active release: ${active.releaseId} (${active.database})${retired ? `; rollback target: ${retired.releaseId}` : ''}`,
    );
  };

  /** Promotes when asked: always with `--promote`, with `--bootstrap` only while no release is active. */
  const promoteWhenAsked = async (context, releaseId, options) => {
    if (options.promote || (options.bootstrap && !(await context.models.CyberiaContentRelease.active())))
      await promoteRelease(context, releaseId, options);
  };

  /** Ends a content-release command: the provider closes and the exit code says whether it succeeded. */
  const endRelease = async (context, ok) => {
    await context.provider.close();
    process.exit(ok ? 0 : 1);
  };

  storeOption(
    contentRelease
      .command('prepare <release-id>')
      .requiredOption(
        '--channel <channel>',
        'The source channel the locked revision is fetched from: public or private',
      )
      .description(
        `On the host: fetch the content revision the deployment ${SOURCE_LOCK_FILE} pins into a read-only release workspace`,
      ),
  ).action((releaseId, options = {}) => {
    try {
      const { repository, revision, artifact } = lockedSource(deploymentLock(), CONTENT_SOURCE);
      if (!artifact) throw new Error(`${deploymentLockPath()} pins no ${CONTENT_SOURCE} artifact`);
      const sourceRepository = channelRepository(repository, assertSourceChannel(options.channel));
      const record = {
        repository,
        sourceRevision: revision,
        digest: artifact.digest,
        channel: options.channel,
        sourceRepository,
        sources: resolvedSources(),
      };
      runUnderpostCommand([
        'source-release',
        'workspace',
        releaseId,
        '--record',
        JSON.stringify(record),
        '--store',
        options.store,
      ]);
      const { dir } = new ReleaseWorkspace({ root: options.store, releaseId });
      logger.info(`Release ${releaseId} prepared at ${dir}`, { sourceRepository, revision });
      process.exit(0);
    } catch (error) {
      logger.error(error.message);
      process.exit(1);
    }
  });

  storeOption(
    releaseEnvOptions(
      discardOption(contentRelease.command('build <release-id>'))
        .option(
          '--from <source>',
          'source (the prepared workspace), backups (the local content artifact) or workspace (what the portal authored)',
          'backups',
        )
        .option('--instances <codes>', 'Comma-separated instance codes (default: every instance the release serves)')
        .option('--promote', 'Promote the release once it is validated')
        .option('--bootstrap', 'Promote the release once it is validated, only while no release is active')
        .option(
          '--reset',
          'Start the candidate again from an empty database: completed steps and publications are discarded and the audit trail records it',
        )
        .description(
          'Build a release into its own database, publish its definitions, then validate it. A failed release resumes: completed steps and publications stay',
        ),
    ),
  ).action(async (releaseId, options = {}) => {
    const id = assertReleaseId(releaseId);
    if (!['source', 'backups', 'workspace'].includes(options.from)) {
      logger.error(`--from takes source, backups or workspace, not "${options.from}"`);
      process.exit(1);
    }
    const context = await openReleases(options, id);
    const instances = releaseInstanceCodes(codeList(options.instances));
    const resetCandidate = !!options.reset;
    try {
      let release;
      if (options.from === 'source') {
        const workspace = new ReleaseWorkspace({ root: options.store, releaseId: id });
        const record = workspace.record();
        const buildDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), `content-release-${id}-`));
        try {
          release = await buildRelease(context, id, {
            resetCandidate,
            fields: {
              instances,
              source: {
                from: 'source',
                channel: record.channel,
                repository: record.repository,
                sourceRevision: record.sourceRevision,
              },
              sources: record.sources,
              content: {
                version: fs.readJsonSync(nodePath.join(workspace.sourceDir, 'package.json')).version,
                digest: record.digest,
              },
            },
            build: async ({ stage, step, ingest }) => {
              // The artifact is built and verified once per release; a retry reads it from the candidate.
              stage('artifact');
              const built = `${buildDir}/source`;
              const artifact = await step('artifact', async () => {
                stage('contract');
                workspace.verify();
                await runContentContract(workspace.sourceDir, built);
                stage('verify');
                const { manifest } = openContentArtifact(built);
                if (manifest.contentDigest !== record.digest || manifest.sourceRevision !== record.sourceRevision)
                  throw new Error(
                    `built ${manifest.contentDigest} at ${manifest.sourceRevision}; the lock names ${record.digest} at ${record.sourceRevision}`,
                  );
                stage('artifact');
                return await storeReleaseArtifact(context, built);
              });
              const root = artifact.skipped
                ? await materializeContentArtifact(releaseStore(context), record.digest, `${buildDir}/stored`)
                : built;
              if (artifact.skipped)
                logger.info(
                  `Release ${id} reads its verified artifact ${record.digest} from ${context.releaseDatabase}`,
                );
              stage('ingest');
              await importArtifactContent({
                run: artifactImportRunner(root, options),
                ...selectReleaseContent({ artifact: openContentArtifact(root), instances }),
                releaseId: id,
                step: ingest,
              });
            },
          });
        } finally {
          fs.removeSync(buildDir);
        }
      } else if (options.from === 'backups') {
        const artifact = openContentArtifact(contentRoot());
        const { manifest } = artifact;
        release = await buildRelease(context, id, {
          resetCandidate,
          fields: {
            instances,
            source: { from: 'backups' },
            content: { version: manifest.contentVersion, digest: manifest.contentDigest },
          },
          build: async ({ stage, step, ingest }) => {
            stage('artifact');
            await step('artifact', () => storeReleaseArtifact(context, contentRoot()));
            stage('ingest');
            await importArtifactContent({
              run: artifactImportRunner(contentRoot(), options),
              ...selectReleaseContent({ artifact, instances }),
              releaseId: id,
              step: ingest,
            });
          },
        });
      } else {
        // The workspace holds what the content artifact on disk imported: the release carries that artifact.
        const { manifest } = openContentArtifact(contentRoot());
        release = await buildRelease(context, id, {
          resetCandidate,
          fields: {
            source: { from: 'workspace' },
            content: { version: manifest.contentVersion, digest: manifest.contentDigest },
          },
          build: async ({ stage, step, ingest }) => {
            stage('artifact');
            await step('artifact', () => storeReleaseArtifact(context, contentRoot()));
            stage('ingest');
            await ingest('workspace', async () => {
              const copied = await materializeWorkspace({
                connection: context.connection,
                workspace: context.workspaceDatabase,
                database: context.releaseDatabase,
                apis: context.db.partitions[CONTENT_PARTITION].apis,
              });
              logger.info('Copied the workspace', copied);
              const codes = (await context.models.CyberiaInstance.find({}, { code: 1 }).lean()).map((doc) => doc.code);
              await context.models.CyberiaContentRelease.updateOne({ releaseId: id }, { $set: { instances: codes } });
              return { instances: codes };
            });
          },
        });
      }
      logger.info(`Release ${id} is ${release.status}`);
      await promoteWhenAsked(context, id, options);
      await endRelease(context, true);
    } catch (error) {
      logger.error(error.message);
      await endRelease(context, false);
    }
  });

  cycleOption(
    releaseEnvOptions(
      contentRelease
        .command('validate [release-id]')
        .description('Run every check on a release and record the report; on the workspace when no release is named'),
    ),
  ).action(async (releaseId, options = {}) => {
    const id = releaseId ? assertReleaseId(releaseId) : '';
    const context = await openReleases(options, id);
    try {
      const { validation } = await forCycle(
        options,
        { operation: 'release.validate', commandId: 'content release validate' },
        async () => {
          if (id && !(await context.models.CyberiaContentRelease.exists({ releaseId: id })))
            throw failure('failed', `Release ${id} does not exist`);
          const checked = await runValidation(context);
          if (id) await recordValidation(context.models, id, checked);
          logger.info(`${id ? `Release ${id}` : 'The workspace'} is ${checked.ok ? 'valid' : 'invalid'}`);
          return { validation: checked, summary: { releaseId: id || 'workspace', ok: checked.ok } };
        },
      );
      await endRelease(context, validation.ok);
    } catch (error) {
      logger.error(error.message);
      await context.provider.close();
      process.exit(exitCodeOf(error));
    }
  });

  releaseEnvOptions(
    contentRelease
      .command('retire')
      .description('Stop serving the active release: the runtime serves the workspace, and rollback re-promotes it'),
  ).action(async (options = {}) => {
    const context = await openReleases(options);
    const retired = await retireContentRelease(context.models.CyberiaContentRelease);
    const base = context.db.partitions?.[CONTENT_PARTITION]?.name ?? '';
    logger.info(`Retired release: ${retired.releaseId}; the runtime serves ${base}`);
    await context.provider.close();
  });

  releaseEnvOptions(
    discardOption(contentRelease.command('promote <release-id>')).description(
      'Serve a validated release. Running engines rebind and reload the game servers',
    ),
  ).action(async (releaseId, options = {}) => {
    const context = await openReleases(options);
    try {
      await promoteRelease(context, assertReleaseId(releaseId), options);
      await endRelease(context, true);
    } catch (error) {
      logger.error(error.message);
      await endRelease(context, false);
    }
  });

  releaseEnvOptions(
    discardOption(contentRelease.command('live-changes')).description(
      'Name the live changes of the active release its build does not hold; exits 1 unless the next promotion may stop serving them',
    ),
  ).action(async (options = {}) => {
    const context = await openReleases(options);
    const live = await liveChangeNotice(context);
    const refusal = liveChangeRefusal(live, options);
    if (refusal) logger.error(refusal);
    else if (live.notice) logger.warn(`${live.notice}. The promotion stops serving them: ${options.discardReason}`);
    else logger.info(live.release ? `Release ${live.release.releaseId} serves no live change` : 'No release is active');
    await endRelease(context, !refusal);
  });

  /** The files of `to` against `from`, by relative path. */
  const treeChanges = (from, to) => {
    const files = (dir) =>
      fs.existsSync(dir)
        ? fs.readdirSync(dir, { recursive: true }).filter((file) => fs.statSync(nodePath.join(dir, file)).isFile())
        : [];
    const before = new Set(files(from));
    const changes = { created: [], modified: [], removed: [], unchanged: 0 };
    for (const file of files(to)) {
      if (!before.delete(file)) changes.created.push(file);
      else if (fs.readFileSync(nodePath.join(from, file)).equals(fs.readFileSync(nodePath.join(to, file))))
        changes.unchanged++;
      else changes.modified.push(file);
    }
    changes.removed.push(...before);
    return changes;
  };

  releaseEnvOptions(
    contentRelease
      .command('rollback')
      .option('--from <release-id>', 'Roll back only while this release is the active one')
      .description('Serve the release that was active before the current one'),
  ).action(async (options = {}) => {
    const context = await openReleases(options);
    const result = await rollbackContentRelease(context.models.CyberiaContentRelease, { from: options.from });
    if (!result) logger.info(`Release ${options.from} is not active; nothing to roll back`);
    else
      logger.info(
        `Active release: ${result.active.releaseId} (${result.active.database})${
          result.retired ? `; retired: ${result.retired.releaseId}` : ''
        }`,
      );
    await context.provider.close();
  });

  releaseEnvOptions(
    contentRelease.command('status').description('The active release and what this ledger holds'),
  ).action(async (options = {}) => {
    const context = await openReleases(options);
    const active = await context.models.CyberiaContentRelease.active();
    const base = context.db.partitions?.[CONTENT_PARTITION]?.name ?? '';
    logger.info(
      active
        ? `Active release: ${active.releaseId} (${active.database})`
        : `No release promoted; the runtime serves ${base}`,
    );
    // Ledger rows are data, so they go to stdout plainly, never through the logger.
    for (const entry of await context.models.CyberiaContentRelease.find({}).sort({ createdAt: -1 }).lean())
      console.log(contentReleaseRowFactory(entry));
    await context.provider.close();
  });

  releaseEnvOptions(
    contentRelease
      .command('inspect <release-id>')
      .description('The stage, the tasks and the audit trail of one release'),
  ).action(async (releaseId, options = {}) => {
    const context = await openReleases(options);
    const release = await context.models.CyberiaContentRelease.findOne({
      releaseId: assertReleaseId(releaseId),
    }).lean();
    if (!release) {
      logger.error(`Release ${releaseId} does not exist`);
      await endRelease(context, false);
    }
    // Ledger rows are data, so they go to stdout plainly, never through the logger.
    console.log(contentReleaseRowFactory(release));
    console.log(`generation ${release.generation ?? 1}  content ${release.content?.digest || '-'}`);
    if (release.status === 'failed') console.log(`failed at ${release.failure.stage}: ${release.failure.message}`);
    for (const line of taskReport(release)) console.log(line);
    for (const entry of release.audit ?? [])
      console.log(
        `audit ${new Date(entry.at).toISOString()} ${entry.action} by ${entry.by} ${JSON.stringify(entry.detail)}`,
      );
    await endRelease(context, true);
  });

  releaseEnvOptions(
    contentRelease
      .command('prune')
      .option('--keep <n>', 'Releases to keep beyond the protected ones, newest first', parseInt, 2)
      .description(
        'Drop old releases: their databases and ledger entries. Never a building, validated or active release, the rollback target, or a render a player owns',
      ),
  ).action(async (options = {}) => {
    const context = await openReleases(options);
    const removed = await pruneContentReleases({
      CyberiaContentRelease: context.models.CyberiaContentRelease,
      CyberiaPlayer: context.models.CyberiaPlayer,
      connection: context.connection,
      context: { host: context.host, path: context.path, consumes: context.consumes },
      baseDatabase: context.db.partitions?.[CONTENT_PARTITION]?.name ?? '',
      keep: options.keep,
    });
    logger.info(removed.length ? `Pruned: ${removed.join(', ')}` : 'Nothing to prune');
    await context.provider.close();
  });

  releaseEnvOptions(
    contentRelease
      .command('rebase')
      .option('--apply', 'Writes the new database names. Without it, the command prints the plan only.')
      .description(
        'Points each release at its database under the configured content base: run it after the base database was renamed (underpost db --import --rename-database)',
      ),
  ).action(async (options = {}) => {
    const reach = await reachDeployDb(options);
    const context = await openReleases(reach.options);
    const base = context.db.partitions?.[CONTENT_PARTITION]?.name ?? '';
    const { databases } = await context.connection.getClient().db('admin').admin().listDatabases({ nameOnly: true });
    try {
      const changes = await rebaseContentReleases({
        CyberiaContentRelease: context.models.CyberiaContentRelease,
        databases: databases.map(({ name }) => name),
        base,
        by: `${os.userInfo().username}@${process.env.HOSTNAME || os.hostname()}`,
        apply: !!options.apply,
      });
      // Ledger rows are data, so they go to stdout plainly, never through the logger.
      for (const { releaseId, status, from, to } of changes)
        console.log(`${status.padEnd(9)} ${releaseId}  ${from} -> ${to}`);
      logger.info(
        !changes.length
          ? `Every release is under ${base}`
          : options.apply
            ? `${changes.length} release(s) now under ${base}`
            : `${changes.length} release(s) to move under ${base}: add --apply`,
      );
    } catch (error) {
      logger.error(error.message);
      reach.close();
      await endRelease(context, false);
    }
    reach.close();
    await context.provider.close();
  });

  releaseEnvOptions(
    contentRelease
      .command('activate')
      .description('Bind this process to the active release (what a running engine does on start and on promotion)'),
  ).action(async (options = {}) => {
    const context = await openReleases(options);
    const result = await activateContentRelease({ host: context.host, path: context.path });
    logger.info(
      result ? `Serving ${result.releaseId || '(base)'} from ${result.database}` : 'No content partition on this host',
    );
    await context.provider.close();
  });

  const baselines = content
    .command('baseline')
    .description(
      'Production content baselines in the object store: capture on the production control host, review on a development host. Git never carries them',
    );

  /** One baseline of the deployment the environment names, or the newest available one. */
  const baselineId = async (deployId, backupId) => {
    if (backupId) return backupId;
    const latest = (await listContentBaselines({ store: objectStore(), deployId })).find(
      ({ status }) => status === 'available',
    );
    if (!latest) throw new Error(`No available content baseline of ${deployId}`);
    return latest.backupId;
  };

  cycleOption(
    releaseEnvOptions(
      baselines
        .command('capture')
        .option(
          '--namespace <namespace>',
          'The namespace of the MongoDB replica set; without it, conf.cluster.json places it',
        )
        .option('--attempts <n>', 'Captures tried while content writes land in the capture window', parseInt, 3)
        .description(
          'On the production control host: capture what the active release serves, its referenced Files and the CIDs players own, with a dbHash consistency proof',
        ),
    ),
  ).action(async (options = {}) => {
    if (options.dev) {
      logger.error('A baseline captures production: run capture without --dev');
      process.exit(1);
    }
    let reach;
    let code = 0;
    try {
      // One forward to the primary carries the cycle records, the reads and the dbHash.
      reach = await reachDeployDb(options);
      await forCycle(reach.options, { stage: 'baseline-capture', commandId: 'content baseline capture' }, async (cycle) => {
        const context = await openReleases(reach.options);
        try {
          const manifest = await captureContentBaseline({
            deployId: context.deployId,
            namespace: clusterPlacement({ resource: 'mongodb', options }).namespace,
            context,
            apis: context.db.partitions[CONTENT_PARTITION].apis,
            store: objectStore(),
            attempts: options.attempts,
          });
          const { release, scope, consistency } = manifest.meta;
          logger.info(
            `Baseline ${manifest.backupId} of release ${release.releaseId} is available: ${scope.files} File(s), ` +
              `${scope.owned} owned CID(s), ${(manifest.totals.bytes / 2 ** 20).toFixed(1)} MiB, dbHash ${consistency.after}`,
          );
          return (
            cycle &&
            (await STAGE_VERIFIERS['baseline-capture']({ cycle, store: objectStore(), input: { baseline: manifest.backupId } }))
          );
        } finally {
          await context.provider.close();
        }
      });
    } catch (error) {
      logger.error(error.message);
      code = exitCodeOf(error);
    }
    reach?.close();
    process.exit(code);
  });

  releaseEnvOptions(baselines.command('list').description('The baselines of this deployment, newest first')).action(
    async (options = {}) => {
      const { deployId } = resolveDeployDb(options);
      const listed = await listContentBaselines({ store: objectStore(), deployId });
      if (!listed.length) logger.info(`No content baseline of ${deployId}`);
      // Rows are data, so they go to stdout plainly, never through the logger.
      for (const { backupId, status, bytes, verified } of listed)
        console.log(
          `${status.padEnd(10)} ${backupId}  ${(bytes / 2 ** 20).toFixed(1).padStart(8)} MiB  ${verified ? 'verified' : '-'}`,
        );
      process.exit(0);
    },
  );

  releaseEnvOptions(
    baselines
      .command('inspect [baseline-id]')
      .description('The release, scope, consistency and verifications of a baseline'),
  ).action(async (id, options = {}) => {
    try {
      const { deployId } = resolveDeployDb(options);
      const store = objectStore();
      const manifest = await readContentBaseline({ store, deployId, backupId: await baselineId(deployId, id) });
      const { release, scope, consistency, liveChanges: live, capturedAt } = manifest.meta;
      console.log(`baseline     ${manifest.backupId}  captured ${capturedAt}  expires ${manifest.retention.expiresAt}`);
      console.log(
        `release      ${release.releaseId}  ${release.database}  source ${release.source?.channel || release.source?.from}@${release.source?.sourceRevision || '-'}`,
      );
      console.log(`content      ${release.content?.digest || '-'}  engine ${release.provenance?.engineCommit || '-'}`);
      console.log(
        `consistency  ${consistency.mechanism} on the ${consistency.member}: ${consistency.before} = ${consistency.after}`,
      );
      console.log(
        `scope        ${scope.files} File(s), ${scope.owned} owned CID(s), ${manifest.meta.dependencies.length} dependency CID(s)`,
      );
      console.log(
        `live changes ${live.known ? live.changed.join(', ') || 'none' : 'unknown: the release records no fingerprint'}`,
      );
      for (const stream of manifest.streams)
        console.log(
          `stream       ${stream.name.padEnd(12)} ${stream.parts.length} part(s)  ${stream.plain.bytes} bytes  sha256 ${stream.plain.sha256}`,
        );
      for (const report of await readVerifications({ store, manifest }))
        console.log(`verified     ${report.checkedAt}  ${report.ok ? 'ok' : 'FAILED'}`);
      process.exit(0);
    } catch (error) {
      logger.error(error.message);
      process.exit(1);
    }
  });

  cycleOption(
    releaseEnvOptions(
      baselines
        .command('verify [baseline-id]')
        .description(
          'Read every part of a baseline, check its checksums, seal and archive inventory, and record the result',
        ),
    ),
  ).action(async (id, options = {}) => {
    try {
      await forCycle(options, { stage: 'baseline-verify', rerun: true, commandId: 'content baseline verify' }, async (cycle) => {
        const { deployId } = resolveDeployDb(options);
        const store = objectStore();
        const backupId = cycle ? cycleBaseline(cycle, id) : await baselineId(deployId, id);
        const manifest = await readContentBaseline({ store, deployId, backupId });
        const report = await verifyBackup({
          store,
          manifest,
          deep: true,
          inspect: async (entry, plaintext) => {
            if (entry.kind !== 'mongodb') {
              for await (const _ of plaintext);
              return [];
            }
            return inventoryDefects(entry.inventory, await inspectMongoArchive(plaintext));
          },
        });
        await recordVerification({ store, manifest, report });
        for (const check of report.checks)
          (check.ok ? logger.info : logger.error)(`${check.ok ? 'ok  ' : 'FAIL'} ${check.name}: ${check.detail}`);
        if (!report.ok) throw failure('failed', `Baseline ${manifest.backupId} is NOT verified`);
        logger.info(`Baseline ${manifest.backupId} is verified`);
        return cycle && (await STAGE_VERIFIERS['baseline-verify']({ cycle, store }));
      });
      process.exit(0);
    } catch (error) {
      logger.error(error.message);
      process.exit(exitCodeOf(error));
    }
  });

  releaseEnvOptions(
    baselines
      .command('download [baseline-id]')
      .description(
        'Download and verify a baseline into the local cache: UNDERPOST_BASELINE_CACHE, by default ~/.cache/underpost/content-baselines',
      ),
  ).action(async (id, options = {}) => {
    try {
      const { deployId } = resolveDeployDb(options);
      const backupId = await baselineId(deployId, id);
      const { dir, downloaded } = await downloadContentBaseline({ store: objectStore(), deployId, backupId });
      logger.info(`Baseline ${backupId} is ${downloaded ? 'downloaded' : 'already downloaded'} and verified at ${dir}`);
      process.exit(0);
    } catch (error) {
      logger.error(error.message);
      process.exit(1);
    }
  });

  newAttemptOption(
    cycleOption(
      releaseEnvOptions(
        baselines
          .command('restore <baseline-id>')
          .requiredOption(
            '--confirm <baseline-id>',
            'The same baseline id: the release database of this host is replaced',
          )
          .description(
            'On a development host: restore a baseline into the MongoDB of the Development Sandbox that serves the ' +
              'development database: its release database under its local name, its Files by id and its ledger row, ' +
              'then check what it wrote. Refuses a database no sandbox session serves, and the replica set the baseline ' +
              'was captured from',
          ),
      ),
    ),
  ).action(async (id, options = {}) => {
    if (!options.dev) {
      logger.error('A baseline restores into a development host only: pass --dev');
      process.exit(1);
    }
    if (options.confirm !== id) {
      logger.error(`Pass --confirm ${id} to replace the release database of this host`);
      process.exit(1);
    }
    let context;
    let code = 0;
    try {
      await forCycle(
        options,
        { stage: 'baseline-restore', commandId: 'content baseline restore' },
        async (cycle, store) => {
          if (cycle) cycleBaseline(cycle, id);
          const sandbox = await developmentSandbox(options, store);
          const { deployId } = resolveDeployDb(options);
          const baseline = await downloadContentBaseline({ store: objectStore(), deployId, backupId: id });
          const { release } = baseline.manifest.meta;
          context = await openReleases(options);
          const client = context.connection.getClient();
          await assertDevelopmentTarget({ client, manifest: baseline.manifest });
          const { database } = releaseDbConf(context.db, release.releaseId);
          const result = await restoreContentBaseline({
            client,
            baseline,
            runtimeDatabase: context.db.name,
            releaseDatabase: database,
          });
          const verified = await verifyBaselineRestore({
            client,
            baseline,
            runtimeDatabase: context.db.name,
            collections: result.collections,
          });
          logger.info(
            `Restored baseline ${id} into sandbox ${sandbox.identity.sandboxId} (replica set ${sandbox.identity.replicaSetId}): ` +
              `release ${release.releaseId} as ${database}, ${result.files} File(s)` +
              `${result.ledger ? ', and its ledger row as a validated release' : ''}; verified ${verified.documents} document(s)`,
          );
          return {
            evidence: {
              baselineId: id,
              releaseId: release.releaseId,
              contentDigest: release.content?.digest ?? '',
              database,
              files: result.files,
              ledger: Boolean(result.ledger),
              verified,
            },
            references: {},
          };
        },
      );
    } catch (error) {
      logger.error(error.message);
      code = exitCodeOf(error);
    }
    await context?.provider.close();
    process.exit(code);
  });

  releaseEnvOptions(
    baselines
      .command('prune')
      .option('--keep <n>', 'Available baselines to keep, newest first', parseInt, 5)
      .option('--dry-run', 'Report what would be removed and remove nothing')
      .description('Remove the baselines retention no longer keeps, and failed or abandoned captures'),
  ).action(async (options = {}) => {
    try {
      const { deployId } = resolveDeployDb(options);
      const result = await pruneBackups({
        store: objectStore(),
        deployId,
        profile: BASELINE_PROFILE,
        keep: options.keep,
        dryRun: !!options.dryRun,
      });
      for (const { backupId, status } of result.removed)
        console.log(`${result.dryRun ? 'would remove' : 'removed'} ${status} ${backupId}`);
      logger.info(
        `${result.removed.length} baseline(s) ${result.dryRun ? 'to remove' : 'removed'}, ${result.kept.length} kept`,
      );
      process.exit(0);
    } catch (error) {
      logger.error(error.message);
      process.exit(1);
    }
  });

  const catalog = content.command('catalog').description('The Cyberia item catalog: the definition each label runs on');

  releaseEnvOptions(
    catalog
      .command('reconcile')
      .description('Unbind every label whose definition the Object Layer authority no longer offers. Idempotent'),
  ).action(async (options = {}) => {
    const { host, path, db, consumes } = resolveDeployDb(options);
    await DataBaseProviderService.load({ apis: ['object-layer', 'cyberia-item-catalog'], host, path, db });
    const result = await reconcileItemCatalog(catalogModels({ host, path }), { host, path, consumes });
    for (const { itemId, objectLayerCid, reason } of result.unbound)
      logger.info(`Unbound ${itemId} from ${objectLayerCid}: ${reason}`);
    logger.info(`Checked ${result.checked} bindings, unbound ${result.unbound.length}`);
    process.exit(0);
  });

  // ─── Map registry ───────────────────────────────────────────────────────────

  releaseEnvOptions(
    content
      .command('map-registry')
      .option('--release <release-id>', 'The catalog of this release instead of the one the host serves')
      .option('--apply', 'Write the changes in one transaction')
      .description(
        'Compare the map owners the registry holds with the maps and instances of a catalog. Prints the ' +
          'changes and the defects, and exits 1 on a defect. Writes nothing without --apply',
      ),
  ).action(async (options = {}) => {
    const context = await openReleases(options, options.release);
    try {
      const catalog =
        context.releaseDatabase ||
        (await context.models.CyberiaContentRelease.active())?.database ||
        context.workspaceDatabase;
      const models = await catalogRegistryModels(context.connection, catalog);
      const report = options.apply ? (await registryTransaction(models)).report : await reconcileMapRegistry(models);
      console.log(JSON.stringify(report, null, 2));
      if (report.defects.length) process.exitCode = 1;
    } finally {
      await context.provider.close();
    }
  });

  // ─── IPFS storage ───────────────────────────────────────────────────────────
  const ipfs = program.command('ipfs').description('IPFS storage of Object Layer definitions, by CID');

  releaseEnvOptions(
    ipfs
      .command('migrate')
      .description(
        'Move IPFS storage to the CID-first layout: one registry record per CID, every stored definition listed under /object-layer/cid/<cid>/, no listing by item id. Reports only without --apply',
      )
      .option('--apply', 'Write the migration'),
  ).action(async (options = {}) => {
    const { host, path, db, consumes } = resolveDeployDb(options);
    await DataBaseProviderService.load({ apis: ITEM_DEFINITION_APIS, host, path, db });
    const context = { host, path, consumes };
    const report = await migrateObjectLayerStorage({
      ObjectLayer: DataBaseProviderService.getModel('ObjectLayer', context),
      Ipfs: DataBaseProviderService.getModel('Ipfs', context),
      canonical: isObjectLayerAuthority(context),
      apply: !!options.apply,
      options: context,
    });
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.failed.length > 0 ? 1 : 0);
  });

  // ─── Skills ─────────────────────────────────────────────────────────────────
  const skill = content.command('skill').description('The skill documents of the trigger items');

  releaseEnvOptions(
    skill
      .command('migrate')
      .description(
        'Give each stored skill without a skill id the id of a free compiled skill of the same trigger item and ' +
          'handler, else the slug of its trigger item and its name, and remove the logicEventIds list. A skill id ' +
          'never changes. Prints the report as JSON and exits 1 while one skill id names two definitions; writes ' +
          'nothing then, and nothing without --apply',
      )
      .option('--apply', 'Write the migration'),
  ).action(async (options = {}) => {
    const { host, path, db } = resolveDeployDb(options);
    await DataBaseProviderService.load({ apis: ['cyberia-skill'], host, path, db });
    try {
      const artifact = contentArtifact();
      const compiled = [
        ...artifact.foundation.skills,
        ...artifact.manifest.sagas.flatMap((code) => artifact.saga(code).families.skills),
      ];
      const report = await migrateSkills({
        CyberiaSkill: DataBaseProviderService.getModel('CyberiaSkill', { host, path }),
        compiled,
        apply: !!options.apply,
      });
      console.log(JSON.stringify(report, null, 2));
      if (report.conflicts.length > 0) process.exitCode = 1;
    } finally {
      await DataBaseProviderService.getProvider({ host, path }, 'mongoose').close();
    }
  });

  // ─── Map populations ────────────────────────────────────────────────────────
  const population = content.command('population').description('Map populations of the Procedural Engine');

  releaseEnvOptions(
    population
      .command('migrate')
      .description(
        'Move every version 2 to 5 map population to the current version: each strategy takes its resolution, ' +
          'each palette its global id with the same colors, and each stored publication names the revision and the ' +
          'result of each asset; of a version 2 or 3 record, a kept item keeps the CID it read, an excluded item is ' +
          'removed and its runs stop, every entity-default change is kept in full for review and the default it ' +
          'names joins the defaults workspace, and a publication before its commit is cancelled. Then move every ' +
          'job spec stored before the global palettes: its templates take their palette roles and its palettes ' +
          'their global ids, with the same colors, seeds and run. A job whose items still generate waits for a ' +
          'later run. No binding, CID or default changes. A record of another earlier version stays outdated. ' +
          'Prints the report as JSON, and exits 1 while something waits; writes nothing without --apply',
      )
      .option('--apply', 'Write the migration'),
  ).action(async (options = {}) => {
    const { host, path, db } = resolveDeployDb(options);
    await DataBaseProviderService.load({
      apis: [
        ...ITEM_DEFINITION_APIS,
        ...PROCEDURAL_APIS,
        'cyberia-map',
        'cyberia-instance',
        'cyberia-instance-conf',
        'cyberia-entity-type-default',
      ],
      host,
      path,
      db,
    });
    try {
      const models = populationModels({ host, path });
      const apply = !!options.apply;
      const report = {
        ...(await migratePopulations(models, {
          apply,
          palettes: new Set(paletteCatalog().palettes.map(({ id }) => id)),
        })),
        jobs: await migrateJobs(models, { apply, templates: genesisTemplates() }),
      };
      console.log(JSON.stringify(report, null, 2));
      if (report.outdated.length + report.jobs.generating.length + report.jobs.unresolved.length > 0)
        process.exitCode = 1;
    } finally {
      await DataBaseProviderService.getProvider({ host, path }, 'mongoose').close();
    }
  });

  releaseEnvOptions(
    population
      .command('prune')
      .description(
        `Clear the working copies of every map population closed for longer than the retention window ` +
          `(${DRAFT_RETENTION_DAYS} days by default): its map draft and its instance, universe and default drafts, ` +
          'with the draft thumbnails no stored instance shows. A published population keeps its publication record ' +
          'and its targets; an open population, or one whose publication runs or waits for its reload, stays as it ' +
          'is. Prints what it cleared and what the window keeps as JSON; writes nothing without --apply',
      )
      .option('--apply', 'Clear the working copies')
      .option(
        '--retention-days <days>',
        'Days a closed population keeps its working copies',
        String(DRAFT_RETENTION_DAYS),
      ),
  ).action(async (options = {}) => {
    const { host, path, db } = resolveDeployDb(options);
    await DataBaseProviderService.load({
      apis: [
        ...PROCEDURAL_APIS,
        'file',
        'cyberia-map',
        'cyberia-instance',
        'cyberia-instance-conf',
        'cyberia-entity-type-default',
      ],
      host,
      path,
      db,
    });
    try {
      const retentionDays = Number(options.retentionDays);
      if (!Number.isFinite(retentionDays) || retentionDays < 0)
        throw new Error('--retention-days takes a number of days');
      const report = await pruneClosedDrafts({
        models: populationModels({ host, path }),
        options: { host, path },
        apply: !!options.apply,
        retentionDays,
      });
      console.log(JSON.stringify(report, null, 2));
    } finally {
      await DataBaseProviderService.getProvider({ host, path }, 'mongoose').close();
    }
  });

  // ─── Runtime indexes ────────────────────────────────────────────────────────
  releaseEnvOptions(
    program
      .command('runtime-indexes')
      .option(
        '--apply',
        'Delete the records without a required field of a unique key, drop the indexes no model declares, then build the missing ones',
      )
      .description(
        'Compare the indexes of the runtime records (players, sessions, tickets, markets, registries, content ' +
          'releases, Procedural Engine jobs) with the ones their models declare. Prints what differs as JSON, and ' +
          'exits 1 while something differs or a build fails. The deploy runs it with --apply before the rollout',
      ),
  ).action(async (options = {}) => {
    const { host, path, db } = resolveDeployDb(options);
    await DataBaseProviderService.load({ apis: CYBERIA_RUNTIME_APIS, host, path, db });
    try {
      const result = await syncRuntimeIndexes(runtimeModels({ host, path }), { apply: !!options.apply });
      console.log(JSON.stringify({ applied: !!options.apply, ...result }, null, 2));
      if (!result.ready) process.exitCode = 1;
    } finally {
      await DataBaseProviderService.getProvider({ host, path }, 'mongoose').close();
    }
  });

  // ─── Player records ─────────────────────────────────────────────────────────
  const player = program.command('player').description('Cyberia player records: held stacks');

  const openPlayers = async (options) => {
    const { host, path, db } = resolveDeployDb(options);
    await DataBaseProviderService.load({
      apis: [...CYBERIA_PLAYER_APIS, 'cyberia-item-catalog'],
      host,
      path,
      db,
    });
    return (name) => DataBaseProviderService.getModel(name, { host, path });
  };

  releaseEnvOptions(
    player
      .command('held')
      .description('List the held stacks of every profile: universe, world, label, definition and reason')
      .option('--universe <universe-code>', 'One universe only'),
  ).action(async (options = {}) => {
    const model = await openPlayers(options);
    console.log(JSON.stringify(await heldReport(model('CyberiaPlayer'), { universeCode: options.universe }), null, 2));
    process.exit(0);
  });

  releaseEnvOptions(
    player
      .command('rebind-held <item-id>')
      .description(
        'Give the held stacks of a label the definition the catalog binds now, so they load at the next session. Skips profiles in a live session. Reports only without --apply',
      )
      .option('--universe <universe-code>', 'One universe only')
      .option('--apply', 'Write the rebind'),
  ).action(async (itemId, options = {}) => {
    const model = await openPlayers(options);
    const olCid = await findBoundCid({ CyberiaItemCatalog: model('CyberiaItemCatalog') }, itemId);
    if (!olCid) {
      logger.error(`${itemId} has no binding`);
      process.exit(1);
    }
    const report = await rebindHeld(
      { Player: model('CyberiaPlayer'), GameSession: model('CyberiaGameSession') },
      { itemId, olCid, universeCode: options.universe, apply: !!options.apply },
    );
    console.log(JSON.stringify({ itemId, olCid, ...report }, null, 2));
    process.exit(0);
  });

  // ─── Content artifact ───────────────────────────────────────────────────────
  // The content artifact is the only content source. These commands show its identity, audit
  // serialized content against it, and import it.
  const CONTENT_APIS = [
    'cyberia-economy',
    'cyberia-economic-item-policy',
    'cyberia-market',
    'cyberia-skill',
    'cyberia-entity-type-default',
    'cyberia-map',
    'cyberia-action',
    'cyberia-quest',
    'cyberia-dialogue',
    'cyberia-saga',
    'cyberia-instance',
    'cyberia-instance-conf',
    'cyberia-global-content',
    ...ITEM_DEFINITION_APIS,
  ];

  /** The models the Saga Engine workflow of a moderator needs beside the content models. */
  const SAGA_ENGINE_APIS = ['user', 'cyberia-saga-workflow'];

  /** Opens the content models of the deploy host, or the models of `apis`. */
  const openContent = async (options, apis = CONTENT_APIS) => {
    const { host, path, db, valkey, consumes } = resolveDeployDb(options);
    await DataBaseProviderService.load({ apis, host, path, db });
    return { host, path, valkey, consumes, provider: DataBaseProviderService.getProvider({ host, path }, 'mongoose') };
  };

  releaseEnvOptions(
    catalog
      .command('check')
      .description(
        'Check that every item each world names runs a stored, published definition with its atlas, and that no document pins a definition',
      )
      .option('--instance <codes>', 'Comma-separated instance codes; every instance by default')
      .option('--ipfs', 'Also check how every bound definition is stored: binding, content, MFS and pin'),
  ).action(async (options = {}) => {
    const { host, path, consumes, provider } = await openContent(options);
    const result = await checkWorldBindings(provider.models, { instanceCodes: options.instance?.split(',') });
    for (const { instanceCode, items, findings } of result.worlds) {
      logger.info(`World ${instanceCode}: ${items} item(s), ${findings.filter(({ error }) => error).length} error(s)`);
      for (const { itemId, cid, problem, error } of findings)
        logger[error ? 'error' : 'warn'](`${instanceCode}: ${itemId} ${problem}${cid ? ` (${cid})` : ''}`);
    }
    let ok = result.ok;
    if (options.ipfs) {
      const context = { host, path, consumes };
      const storage = await checkCatalogStorage(provider.models, {
        canonical: isObjectLayerAuthority(context),
        options: context,
      });
      for (const category of STORAGE_CATEGORIES) {
        const findings = storage.findings.filter((finding) => finding.category === category);
        logger.info(`Storage ${category}: ${findings.length} finding(s)`);
        for (const { itemIds, cid, file, problem } of findings)
          logger.error(`${category}: ${itemIds.join(',')} ${cid}${file ? `/${file}` : ''} ${problem}`);
      }
      ok = ok && storage.ok;
    }
    process.exit(ok ? 0 : 1);
  });

  content
    .command('status')
    .description('Show the identity of the installed content artifact')
    .action(() => {
      const { manifest } = contentArtifact();
      logger.info('Content artifact', {
        repository: manifest.repository,
        version: manifest.contentVersion,
        sourceRevision: manifest.sourceRevision,
        digest: manifest.contentDigest,
        schemaVersion: manifest.schemaVersion,
        instances: manifest.instances,
        sagas: manifest.sagas,
      });
      process.exit(0);
    });

  const printAudit = (report) => {
    logger.info(`Audit of ${report.source}`, report.inspected);
    for (const status of ['in-sync', 'differs', 'absent']) {
      const entries = report.foundation.filter((entry) => entry.status === status);
      if (entries.length === 0) continue;
      logger.info(
        `  foundation ${status} (${entries.length}): ${entries
          .map((entry) => (entry.fields.length ? `${entry.itemId} [${entry.fields.join(', ')}]` : entry.itemId))
          .join(', ')}`,
      );
    }
    if (report.generated.length > 0)
      logger.info(
        `  generated (${report.generated.length}): ${report.generated.map(({ itemId, saga }) => `${itemId} (${saga})`).join(', ')}`,
      );
    if (report.unresolved.length > 0)
      logger.warn(
        `  unresolved (${report.unresolved.length}): ${report.unresolved
          .map(({ itemId, stored }) => (stored ? itemId : `${itemId} (named only)`))
          .join(', ')}`,
      );
    if (report.skills.length > 0)
      logger.info(
        `  skills: ${report.skills.map(({ triggerItemId, status }) => `${triggerItemId} ${status}`).join(', ')}`,
      );
  };

  /** The content an audit or an export reads: the named backups, or the database. */
  const readContentSources = async (options) => {
    if (options.backup) return options.backup.split(',').map((dir) => readBackupContent(dir.trim()));
    const { provider } = await openContent(options);
    const database = await readDatabaseContent(provider.models);
    await provider.close();
    return [database];
  };

  releaseEnvOptions(
    content
      .command('audit')
      .option('--backup <dirs>', 'Comma-separated instance backup directories to audit instead of the database')
      .description('Classify every label content names or stores, and plan each artifact label against its definition'),
  ).action(async (options = {}) => {
    for (const source of await readContentSources(options)) printAudit(auditContent({ content: source }));
    process.exit(0);
  });

  /** Logs a content plan: Object Layer labels, then each family by status. */
  const printPlan = ({ objectLayers, documents }, rebind) => {
    const counts = (entries) =>
      ['absent', 'in-sync', 'differs']
        .map((status) => [status, entries.filter((entry) => entry.status === status).length])
        .filter(([, count]) => count > 0)
        .map(([status, count]) => `${status} ${count}`)
        .join(', ');
    logger.info(`object layers: ${counts(objectLayers) || 'none'}`);
    for (const entry of objectLayers.filter(({ status }) => status === 'differs'))
      logger.info(`  ${entry.itemId} differs in ${entry.fields.join(', ')}${rebind ? '' : ' — kept'}`);
    for (const [family, entries] of Object.entries(documents))
      logger.info(
        `${family}: ${counts(entries) || 'none'}${!rebind && entries.some(({ status }) => status === 'differs') ? ' — differing kept' : ''}`,
      );
  };

  /**
   * Ensures the Saga Engine workflow of a saga for a moderator, the workflow Studio opens; plans it on a
   * dry run. A workflow that exists keeps its candidates.
   */
  const ensureSagaEngine = async ({ host, path }, { models }, { saga: code, moderator, dryRun }) => {
    const user = await models.User.findOne({ username: moderator }, { role: 1 }).lean();
    if (!user || !commonModeratorGuard(user.role))
      throw Object.assign(new Error(`${host}${path} has no moderator ${moderator}: pass --moderator <username>`), {
        status: 404,
      });
    const workflows = workflowModels({ host, path });
    const entry = await ensureWorkflow({ models: workflows, code, actor: String(user._id), dryRun: !!dryRun });
    if (entry.status === 'differs')
      logger.warn(
        `The workflow of ${moderator} holds revision ${entry.revision} (${entry.digest}), not the ${entry.source.kind} package ${entry.source.digest ?? ''}: kept. Save a package in Studio to replace it`,
      );
    else logger.info(`Saga Engine workflow of ${code} for ${moderator}: ${entry.status}`);
    return { context: `${host}${path}`, database: workflows.CyberiaSagaWorkflow.db.name, moderator, ...entry };
  };

  releaseEnvOptions(
    content
      .command('import')
      .option('--saga <code>', 'Import this saga of the artifact instead of the foundation')
      .option('--saga-engine', 'With --saga: also ensure the Saga Engine workflow of the saga for --moderator')
      .option(
        '--saga-engine-only',
        'With --saga: only ensure the Saga Engine workflow of the saga; import no documents',
      )
      .option('--moderator <username>', 'The moderator who owns the Saga Engine workflow', 'admin')
      .option('--global', 'Import the global content of the artifact instead of the foundation')
      .option('--release <release-id>', 'Import into the content release database of this id instead of the workspace')
      .option('--rebind', 'Move differing labels and documents to the artifact; render and placement stay')
      .option('--instance <instance-code>', 'With --saga: the world the saga joins, instead of its authoring world')
      .option('--create-instance', 'With --instance: create that world when it does not exist')
      .option('--dry-run', 'Plan only; write nothing')
      .option('--cycle <cycle-id>', 'Record this import in the journal of this content lifecycle')
      .description(
        'Import the content artifact: Object Layer definitions and their catalog bindings, entity-type ' +
          'defaults, skills, maps, quests, dialogues, markets, actions and economies of the foundation, or of one ' +
          'saga with its record and the world it joins; or the global content: each definition, its render, its ' +
          'row and the item ids bound to it. Adds only: a stored record, world setting or map list stays. ' +
          'With --saga-engine, the saga also gets the Saga Engine workflow Studio opens: on the content source ' +
          'package, and a workflow that exists keeps its candidates. Idempotent. Prints the report as JSON',
      ),
  ).action(async (options = {}) => {
    if (options.sagaEngine && options.sagaEngineOnly) {
      logger.error(
        '--saga-engine and --saga-engine-only exclude each other: --saga-engine imports the saga and ensures its ' +
          'workflow, --saga-engine-only ensures the workflow alone. Pass one',
      );
      process.exit(1);
    }
    if ((options.sagaEngine || options.sagaEngineOnly) && (!options.saga || options.release)) {
      logger.error('--saga-engine and --saga-engine-only take --saga and author in the workspace: no --release');
      process.exit(1);
    }
    if (options.saga)
      try {
        assertSagaOperable(options.saga);
      } catch (error) {
        logger.error(error.message);
        process.exit(1);
      }
    if (options.sagaEngineOnly) {
      if (options.rebind || options.instance || options.createInstance || options.cycle) {
        logger.error('--saga-engine-only imports no documents: no --rebind, --instance, --create-instance or --cycle');
        process.exit(1);
      }
      const { host, path, provider } = await openContent(options, ['cyberia-saga', ...SAGA_ENGINE_APIS]);
      const report = { database: provider.models.CyberiaSaga.db.name, dryRun: !!options.dryRun, documents: 'skipped' };
      try {
        report.sagaEngine = await ensureSagaEngine({ host, path }, provider, options);
      } catch (error) {
        report.errors = [{ status: error.status ?? 500, message: error.message }];
        process.exitCode = exitCodeOf(error);
      }
      console.log(JSON.stringify(report, null, 2));
      await provider.close();
      process.exit(process.exitCode || 0);
    }
    const artifact = contentArtifact();
    if (options.global) {
      if (options.saga || options.dryRun || options.rebind) {
        logger.error('--global imports the global content as the artifact holds it: no --saga, --dry-run or --rebind');
        process.exit(1);
      }
      const { host, path, valkey, consumes, provider } = await openContent(options);
      if (!options.release) await connectEngineCache({ host, path, valkey });
      const restored = await restoreGlobalContent(catalogModels({ host, path }), {
        artifact,
        options: options.release ? deferPublication({ host, path, consumes }) : { host, path, consumes },
      });
      logger.info(`Imported the global content: ${restored.length} definition(s)`);
      await provider.close();
      process.exit(0);
    }
    if ((options.instance || options.createInstance) && !options.saga) {
      logger.error('--instance and --create-instance name the world a saga joins: pass --saga');
      process.exit(1);
    }
    const saga = options.saga ? artifact.saga(options.saga) : null;
    const families = saga ? saga.families : artifact.foundation;
    const rebind = !!options.rebind;
    const { host, path, valkey, provider } = await openContent(
      options,
      options.sagaEngine ? [...CONTENT_APIS, ...SAGA_ENGINE_APIS] : CONTENT_APIS,
    );
    const { models } = provider;
    const database = models.CyberiaMap.db.name;
    const served = await (await MongooseDB.bindModel(provider.connection, 'cyberia-content-release')).active();
    const report = {
      artifact: { version: artifact.manifest.contentVersion, digest: artifact.manifest.contentDigest },
      database,
      ...(served &&
        !options.release &&
        served.database !== database && { served: { releaseId: served.releaseId, database: served.database } }),
      dryRun: !!options.dryRun,
    };
    if (report.served)
      logger.warn(
        `This host serves release ${served.releaseId}: Studio and the game servers read ${served.database}, not ${database}`,
      );
    if (!options.dryRun) {
      // The engine serves a release database only once it is promoted, and a promotion reads fresh keys.
      if (!options.release) await connectEngineCache({ host, path, valkey });
      // A write stores definitions, so the collection migrates first.
      await runIdentityMigration(catalogModels({ host, path }), { host, path });
    }
    // A release stores its definitions as drafts: its publication stage makes them canonical.
    const context = options.release ? deferPublication({ host, path }) : { host, path };
    try {
      await forCycle(options, { operation: 'content.import', commandId: 'content import' }, async () => {
        if (saga) {
          const { plan, report: imported } = await importSaga({
            saga,
            models: { ...models, ...(await catalogRegistryModels(provider.connection, database)) },
            context,
            rebind,
            instanceCode: options.instance ?? '',
            createInstance: !!options.createInstance,
            dryRun: !!options.dryRun,
          });
          printPlan(plan, rebind);
          Object.assign(report, imported);
        } else if (options.dryRun) {
          const plan = await planContent({ families, models });
          printPlan(plan, rebind);
          Object.assign(report, { families: contentSummary(plan, rebind), conflicts: [] });
        } else {
          const { plan, families: summary, conflicts } = await importContent({ families, models, context, rebind });
          printPlan(plan, rebind);
          const registry = await reconcileCatalogRegistry(provider.connection, database);
          Object.assign(report, { families: summary, conflicts, registry: { changes: registry.changes, defects: registry.defects } });
        }
        const { saga: record, targetInstance, instanceConf, maps, families: summary, conflicts = [] } = report;
        return {
          summary: { dryRun: report.dryRun, saga: record, targetInstance, instanceConf, maps, families: summary, conflicts: conflicts.length },
          scope: saga ? { sagas: [options.saga], instances: [targetInstance.code], maps: maps.attached } : {},
        };
      });
      if (!options.dryRun && !options.release) report.cache = await refreshContentCache({ host, path, valkey });
      if (options.sagaEngine) report.sagaEngine = await ensureSagaEngine({ host, path }, provider, options);
    } catch (error) {
      Object.assign(report, error.report, { errors: [{ status: error.status ?? 500, message: error.message }] });
      process.exitCode = exitCodeOf(error);
    }
    console.log(JSON.stringify(report, null, 2));
    await provider.close();
    process.exit(process.exitCode || (report.conflicts?.length ? 1 : 0));
  });

  /** Runs a command on the models of the deploy host and prints its JSON result; an error exits 1. */
  const runOnHost = async (options, command) => {
    const { host, path, db } = resolveDeployDb(options);
    await DataBaseProviderService.load({ apis: [...CONTENT_APIS, ...CYBERIA_RUNTIME_APIS], host, path, db });
    const provider = DataBaseProviderService.getProvider({ host, path }, 'mongoose');
    try {
      const { result, ok = true } = await command({ host, path }, provider.models);
      console.log(JSON.stringify(result, null, 2));
      if (!ok) process.exitCode = 1;
    } catch (error) {
      logger.error(error.message);
      process.exitCode = exitCodeOf(error);
    } finally {
      await provider.close();
    }
  };

  const sagaCommand = content
    .command('saga')
    .description('The sagas of this host: list and inspect them, check what each one still needs, place its providers');

  releaseEnvOptions(
    sagaCommand
      .command('list')
      .option('--q <text>', 'Only sagas whose code or name contains this text')
      .option('--source <state>', `In the content checkout: ${CATALOG_FILTERS.source.join(' or ')}`)
      .option('--artifact <state>', `In the content artifact: ${CATALOG_FILTERS.artifact.join(' or ')}`)
      .option('--workspace <status>', `The workspace record: ${CATALOG_FILTERS.workspace.join(', ')}`)
      .option('--release <release-id>', 'Only sagas this content release holds')
      .option('--instance <instance-code>', 'Only sagas whose maps or places this world holds')
      .option('--workflow <stage>', `The newest Saga Engine workflow: ${CATALOG_FILTERS.workflow.join(', ')}`)
      .option('--page <page>', 'Page number', '1')
      .option('--limit <limit>', 'Rows per page', '20')
      .description(
        'List the sagas of the content checkout, the content artifact, the workspace and the Saga Engine ' +
          'workflows, with the state of each source. Writes nothing. Prints JSON',
      ),
  ).action(async ({ release, ...options }) =>
    runOnHost(options, async (host) => ({ result: await sagaCatalog(host, { ...options, release }) })),
  );

  releaseEnvOptions(
    sagaCommand
      .command('inspect <saga-code>')
      .description('Show one saga: each source, its world, counts, shared content and placement. Writes nothing. Prints JSON'),
  ).action(async (code, options) =>
    runOnHost(options, async (host) => {
      const { data } = await sagaCatalog(host, { q: code, limit: 50 });
      const saga = data.find((row) => row.code === code);
      if (!saga) throw new Error(`No source of this host holds saga ${code}`);
      return { result: saga };
    }),
  );

  releaseEnvOptions(
    sagaCommand
      .command('consolidate')
      .option('--apply', 'Write the merge')
      .description(
        'Merge the Saga Engine workflows each moderator kept for one saga into one, so a moderator has one ' +
          'workflow per saga: every candidate once by digest and every generation, renumbered by time; the ' +
          'newest check, application and exclusions; the whole history. A generation that runs is cancelled ' +
          'and an Auto Run ends. A workflow that names no saga holds no package and goes. Run it before the ' +
          'runtime index sync. Prints the report as JSON; writes nothing without --apply',
      ),
  ).action(async (options) =>
    runOnHost(options, async (host) => ({
      result: await consolidateWorkflows(workflowModels(host), { apply: Boolean(options.apply) }),
    })),
  );

  releaseEnvOptions(
    sagaCommand
      .command('check <saga-code>')
      .description(
        'Check what a saga of the content artifact still needs on this host: the gates and every blocking row ' +
          'of its completeness report, with the remedy and the editor of each. Writes nothing. Prints JSON, and ' +
          'exits 1 while a gate is blocked',
      ),
  ).action(async (code, options) =>
    runOnHost(options, async (host) => {
      const report = await buildReport({ options: host, semantic: artifactSemantic(code) });
      return {
        result: {
          saga: report.saga,
          gates: report.gates,
          counts: report.counts,
          blocking: report.rows
            .filter((row) => row.level === 'error')
            .map(({ key, gate, subject, status, remedy, message, link }) => ({ key, gate, subject, status, remedy, message, link })),
        },
        ok: report.gates.every((gate) => gate.status !== 'blocked'),
      };
    }),
  );

  cycleOption(
    releaseEnvOptions(
      sagaCommand
        .command('sync <saga-code>')
      .option('--apply', 'Write the plan: each quest and action takes its provider, guarded by the revision it was checked at')
      .description(
        'Plan which entity provides each quest and action of a stored saga; --apply writes it. A provider that ' +
          'several entities could be waits for a choice in the Saga Engine. Prints JSON, and exits 1 while a ' +
          'provider waits for a choice, conflicts or fails',
      ),
    ),
  ).action(async (code, options) =>
    runOnHost(options, async (host) => {
      const { result } = await forCycle(
        options,
        { operation: options.apply ? 'saga.sync' : 'saga.sync-plan', commandId: 'content saga sync' },
        async () => {
          const synced = await syncSaga({ options: host, code, apply: !!options.apply });
          return {
            result: synced,
            summary: { saga: code, applied: synced.applied, counts: synced.counts },
            scope: { sagas: [code] },
          };
        },
      );
      return { result, ok: result.counts.choose + result.counts.conflict + result.counts.failed === 0 };
    }),
  );

  releaseEnvOptions(
    instanceCommand
      .command('list')
      .option('--release <release-id>', 'The worlds of this content release instead of the workspace')
      .description('List the worlds: status, revision, maps, conf link and the sagas whose maps each one holds. Writes nothing. Prints JSON'),
  ).action(async (options) =>
    runOnHost(options, async (host, models) => {
      const [instances, confs, sagas] = await Promise.all([
        models.CyberiaInstance.find({}, { code: 1, name: 1, status: 1, revision: 1, cyberiaMapCodes: 1, conf: 1 })
          .sort({ code: 1 })
          .lean(),
        models.CyberiaInstanceConf.find({}, { instanceCode: 1 }).lean(),
        models.CyberiaSaga.find({}, { code: 1, mapCodes: 1, placeCodes: 1 }).lean(),
      ]);
      const confOf = new Map(confs.map((conf) => [String(conf._id), conf.instanceCode]));
      return {
        result: instances.map(({ code, name, status, revision = 1, cyberiaMapCodes, conf }) => ({
          code,
          name,
          status,
          revision,
          maps: cyberiaMapCodes,
          conf: conf && confOf.get(String(conf)) === code ? 'linked' : 'missing',
          sagas: sagas
            .filter((saga) => [...saga.mapCodes, ...(saga.placeCodes ?? [])].some((mapCode) => cyberiaMapCodes.includes(mapCode)))
            .map((saga) => saga.code),
        })),
      };
    }),
  );

  const source = content
    .command('source')
    .description('The cyberia-content source of this host: reconcile it with the content production served');

  cycleOption(
    releaseEnvOptions(
      source
        .command('export-live')
        .option(
          '--baseline <baseline-id>',
          'The production content baseline to export (default: the newest available one; with --cycle, its baseline)',
        )
        .option('--apply', 'Write the exported instances and the global content to cyberia-content')
        .description(
          'Export every world a production content baseline served, and its global content, into cyberia-content, read ' +
            'by the current models and completed with the content the artifact adds. The global content also takes each ' +
            'definition an item binding or a player stack keeps that no world carries. Restore the same baseline first ' +
            '(`cyberia content baseline restore`): its Files are read from the host database. Writes nothing without --apply',
        ),
    ),
  ).action(async (options = {}) => {
    let context;
    let code = 0;
    try {
      if (options.cycle && !options.apply)
        throw failure('blocked', 'A plan records nothing: pass --apply with --cycle, or drop --cycle');
      const commandId = 'content source export-live';
      await forCycle(options, { stage: 'source-export', rerun: true, commandId }, async (cycle, lifecycle) => {
        if (options.dev) await developmentSandbox(options, lifecycle);
        const { deployId } = resolveDeployDb(options);
        const store = objectStore();
        let backupId = cycle ? cycleBaseline(cycle, options.baseline) : options.baseline;
        if (!backupId) {
          backupId = (await listContentBaselines({ store, deployId })).find(({ status }) => status === 'available')?.backupId;
          if (!backupId) throw new Error(`No content baseline of ${deployId}: capture one on the production control host`);
        }
        const baseline = await downloadContentBaseline({ store, deployId, backupId });
        const { meta } = baseline.manifest;
        const { release } = meta;
        const stagingId = `capture-${backupId.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
        context = await openReleases(options, stagingId);
        const staging = releaseStore(context);
        const exportDir = fs.mkdtempSync(nodePath.join(os.tmpdir(), `content-${stagingId}-`));
        const run = artifactImportRunner(contentRoot(), options);
        try {
          logger.info(
            `Baseline ${backupId}: release ${release.releaseId} at ${release.source?.sourceRevision || '-'}, captured ${meta.capturedAt}`,
          );
          if (meta.liveChanges?.changed?.length)
            logger.info(`Live changes the baseline holds: ${meta.liveChanges.changed.join(', ')}`);
          const fileIds = await baselineFileIds(baseline);
          const present = await context.models.File.countDocuments({ _id: { $in: fileIds } });
          if (present !== fileIds.length)
            throw new Error(
              `${fileIds.length - present} File(s) of baseline ${backupId} are not in this host database: ` +
                `run \`cyberia content baseline restore ${backupId} --dev --confirm ${backupId}\` first`,
            );
          // The index builds of the bound models finish first, so none recreates a collection under the restore.
          await Promise.all(Object.values(context.models).map((Model) => Model.init()));
          await staging.dropDatabase();
          const { restored } = await restoreMongoArchive({
            client: context.connection.getClient(),
            source: fs.createReadStream(baseline.file(BASELINE_STREAMS.release)),
            target: (db) => (db === release.database ? context.releaseDatabase : null),
            indexes: false,
          });
          logger.info(`Restored into ${context.releaseDatabase}`, restored);
          await run(`content import --release ${stagingId}`);
          const validation = await validateContentRelease(context.models, {
            options: { host: context.host, path: context.path, consumes: context.consumes },
            canonical: false,
          });
          printChecks(validation);
          if (!validation.ok) throw new Error('The content fails the current checks; nothing is exported');
          const codes = (await context.models.CyberiaInstance.find({}, { code: 1 }).sort({ code: 1 }).lean()).map(
            ({ code }) => code,
          );
          for (const code of codes)
            await run(`instance snapshot ${code} --export ${nodePath.join(exportDir, code)} --release ${stagingId}`);

          // The staging copy takes what must stay but no world carries; the backup and the host stay as they are.
          const store = { host: context.host, path: context.path, consumes: context.consumes };
          const reconciled = await reconcileGlobalContent(catalogModels(store), {
            options: store,
            represented: representedCids({
              artifact: contentArtifact(),
              snapshots: codes.map((code) => nodePath.join(exportDir, code)),
            }),
            owned: baselineOwnedCids(baseline),
            apply: true,
            by: `export-live ${backupId}`,
          });
          logger.info(
            `Global content: ${reconciled.registered} registered, ${reconciled.added.length} added, ` +
              `${reconciled.represented} carried by a world or the artifact, ${reconciled.invalid.length} invalid, ` +
              `${reconciled.unreferenced.count} kept by nothing`,
          );
          for (const { cid, reason, itemIds } of reconciled.added)
            console.log(`added ${cid} (${reason}${itemIds.length ? `: ${itemIds.join(', ')}` : ''})`);
          for (const { cid, reason, problem } of reconciled.invalid) logger.error(`invalid ${cid} (${reason}): ${problem}`);
          for (const cid of reconciled.unreferenced.cids) console.log(`kept by nothing ${cid}`);
          await exportGlobalContent(catalogModels(store), {
            dir: nodePath.join(exportDir, GLOBAL_CONTENT_DIR),
            options: store,
          });

          const exported = [...codes, GLOBAL_CONTENT_DIR].map((name) => ({
            name,
            source: exportSourceDir(name),
            dir: nodePath.join(exportDir, name),
          }));
          const counted = [];
          for (const { name, source, dir } of exported) {
            const changes = treeChanges(source, dir);
            counted.push({
              name,
              created: changes.created.length,
              modified: changes.modified.length,
              removed: changes.removed.length,
            });
            logger.info(
              `${name}: ${changes.created.length} created, ${changes.modified.length} modified, ` +
                `${changes.removed.length} removed, ${changes.unchanged} unchanged`,
            );
            // File paths are data, so they go to stdout plainly, never through the logger.
            for (const [mark, files] of [
              ['+', changes.created],
              ['~', changes.modified],
              ['-', changes.removed],
            ])
              for (const file of files) console.log(`${mark} ${name}/${file}`);
          }
          if (options.apply) {
            const dirty = gitOutput(['status', '--porcelain', '--', ...exported.map(({ source }) => source)], {
              cwd: contentRoot(),
            });
            if (dirty) throw new Error(`Commit or discard these changes before the export replaces them:\n${dirty}`);
            for (const { source, dir } of exported) {
              fs.removeSync(source);
              fs.copySync(dir, source);
            }
            logger.info(
              `Wrote ${exported.map(({ name }) => name).join(', ')} to ${contentRoot()}: review the change with git diff`,
            );
            // The commit that takes the change carries its provenance.
            console.log(`Baseline: ${backupId} (release ${release.releaseId}, captured ${meta.capturedAt})`);
          } else
            logger.info('Nothing written: pass --apply to write the exported instances and global content to cyberia-content');
          return {
            evidence: {
              baselineId: backupId,
              releaseId: release.releaseId,
              exported: counted,
              global: {
                added: reconciled.added.length,
                invalid: reconciled.invalid.length,
                unreferenced: reconciled.unreferenced.count,
              },
              ownedCids: baselineOwnedCids(baseline).length,
              sourceDigest: treeDigest(exported.map(({ source: dir }) => dir)),
            },
            references: {},
          };
        } finally {
          await staging.dropDatabase();
          const { CyberiaGlobalMapCodeRegistry } = await catalogRegistryModels(context.connection, context.releaseDatabase);
          await CyberiaGlobalMapCodeRegistry.deleteMany({ catalog: context.releaseDatabase });
          fs.removeSync(exportDir);
        }
      });
    } catch (error) {
      logger.error(error.message);
      code = exitCodeOf(error);
    }
    await context?.provider.close();
    process.exit(code);
  });

  const workspace = content
    .command('workspace')
    .description(
      'The content workspace of this host: inspect its collections, import the release content of the artifact, ' +
        'drop it, or reset it with both',
    );

  /**
   * The Cyberia collections of the deploy host for a workspace command: the models `apis` it writes with,
   * then the endpoint of the Underpost collection operations over the same connection. Inspecting binds
   * no model, so it creates no collection.
   */
  const openWorkspace = async (options, apis = []) => {
    const target = resolveDeployDb(options);
    const { deployId, host, path, db } = target;
    await DataBaseProviderService.load({ apis, host, path, db });
    const provider = dataOperationsProvider(db.provider, 'empty');
    const endpoint = await provider.openEndpoint({ deployId, host, path, db });
    return { target, scopes: workspaceScopes(target.apis), provider, endpoint };
  };

  /** Where a workspace command works: the deploy host, its environment, and the workspace or the release. */
  const workspaceTarget = ({ deployId, host, path, release, releaseDatabase, workspaceDatabase, db }) => ({
    deployId,
    host,
    path,
    environment: process.env.NODE_ENV || 'development',
    target: release
      ? { kind: 'release', releaseId: release, database: releaseDatabase }
      : { kind: 'workspace', database: workspaceDatabase || db.name },
  });

  /**
   * Empties the Cyberia content collections of the workspace, or of one release database, with the
   * File documents only they referenced; with `objectLayers`, also every Object Layer definition the
   * purge may remove; with --include-runtime the player records, and with --include-saga-engine the
   * Saga Engine workflows. A dry run reports what each database loses and keeps, and removes nothing. A
   * development drop writes only to the MongoDB of a Development Sandbox session of this host, and in a
   * cycle refuses the replica set the baseline of the cycle came from. Before the first write the target
   * resolves again and must still be the one the plan read.
   */
  const dropWorkspace = async (options, { objectLayers = false, cycle = null, store = null } = {}) => {
    const resolved = resolveDeployDb(options);
    const { deployId, host, path, owns } = resolved;
    if (options.confirm !== deployId)
      throw failure(
        'blocked',
        `A workspace drop destroys data of ${deployId}: pass --confirm ${deployId}. It is never part of a deploy`,
      );
    if (options.includeSagaEngine && (!options.dev || options.release))
      throw failure(
        'blocked',
        '--include-saga-engine removes the Saga Engine workflows of every moderator from the main database: it runs ' +
          'on a development host (--dev) and with no --release',
      );
    if (options.dev && !options.dryRun) await developmentSandbox(options, store);
    const include = {
      runtime: !!options.includeRuntime,
      objectLayer: objectLayers,
      sagaEngine: !!options.includeSagaEngine,
    };
    const { target, scopes, provider, endpoint } = await openWorkspace(
      options,
      objectLayers ? [...ITEM_DEFINITION_APIS, ...(owns('item-ledger') ? ['item-ledger'] : [])] : [],
    );
    try {
      if (options.dev && cycle?.references?.baselineId)
        await assertDevelopmentTarget({
          client: endpoint.client,
          manifest: await readContentBaseline({
            store: objectStore(),
            deployId,
            backupId: cycle.references.baselineId,
          }),
        });
      const { plan, result } = await cleanWorkspace({
        provider,
        endpoint,
        scopes,
        include,
        apply: !options.dryRun,
        purge: () =>
          purgeObjectLayers({ options: { host, path, extension: cyberiaStudio }, filter: {}, pruneOrphans: true }),
        revalidate: async (planned) => {
          const again = resolveDeployDb(options);
          const same =
            again.deployId === deployId &&
            `${again.host}${again.path}` === `${host}${path}` &&
            JSON.stringify(provider.databaseLayout(again).databases) === JSON.stringify(endpoint.databases) &&
            planned.server === endpoint.server;
          if (!same)
            throw failure('blocked', `The target of the drop changed after its plan: run it again to read the new one`);
        },
      });
      const summary = { ...workspaceTarget(target), dryRun: !!options.dryRun, plan };
      if (!result) return summary;
      if (!options.release && result.completed.length > 0) summary.cache = await refreshContentCache(resolved);
      if (result.failed)
        throw Object.assign(
          failure(
            'failed',
            `The drop stopped at ${result.failed.api ?? result.failed.scope}: ${result.failed.message}. ` +
              `Run the same command again to complete it`,
          ),
          { report: { ...summary, result } },
        );
      return { ...summary, result };
    } finally {
      await endpoint.close();
    }
  };

  /** Imports the release content of the artifact: its foundation, the release sagas, then the release instances. */
  const importWorkspace = async (options) => {
    const artifact = openContentArtifact(contentRoot());
    const selected = selectReleaseContent({ artifact });
    await importArtifactContent({ run: artifactImportRunner(contentRoot(), options), ...selected });
    const { contentDigest, contentVersion, sourceRevision } = artifact.manifest;
    return { contentDigest, contentVersion, sourceRevision, ...selected };
  };

  /** Checks that the workspace holds every saga and world an import of the artifact wrote. */
  const verifyWorkspace = async (options, { sagas, instances }) => {
    const { host, path, db } = resolveDeployDb(options);
    await DataBaseProviderService.load({ apis: ['cyberia-saga', 'cyberia-instance'], host, path, db });
    try {
      const missing = [];
      for (const [api, codes] of [
        ['cyberia-saga', sagas],
        ['cyberia-instance', instances],
      ]) {
        const stored = await DataBaseProviderService.getModel(api, { host, path })
          .find({ code: { $in: codes } }, { code: 1 })
          .lean();
        const found = new Set(stored.map(({ code }) => code));
        missing.push(...codes.filter((code) => !found.has(code)).map((code) => `${api} ${code}`));
      }
      if (missing.length)
        throw failure('failed', `The workspace lacks what the artifact imported: ${missing.join(', ')}`);
      return { sagas: sagas.length, instances: instances.length };
    } finally {
      await DataBaseProviderService.getProvider({ host, path }, 'mongoose').close();
    }
  };

  /**
   * Runs a workspace command: prints the JSON summary of its outcome, or its error, the report of what it
   * completed before it, then exits with the code of its outcome. Open database watchers never end the process.
   */
  const runWorkspace = async (command) => {
    try {
      console.log(JSON.stringify((await command()).summary, null, 2));
    } catch (error) {
      if (error.report) console.log(JSON.stringify(error.report, null, 2));
      logger.error(error.message);
      process.exitCode = exitCodeOf(error);
    }
    process.exit(process.exitCode ?? 0);
  };

  releaseEnvOptions(
    workspace
      .command('inspect')
      .option('--release <release-id>', 'Inspect the content of one release database instead of the workspace')
      .description(
        'Report the Cyberia collections of this host by cleanup scope: content, runtime, Object Layer and Saga Engine, ' +
          'each with its database, documents and File references, the workflows of each moderator, and every ' +
          'other collection with the class that keeps it. Reads only; prints no credential. Prints JSON',
      ),
  ).action((options = {}) =>
    runWorkspace(async () => {
      const { target, scopes, provider, endpoint } = await openWorkspace(options);
      try {
        return { summary: { ...workspaceTarget(target), ...(await inspectWorkspace({ provider, endpoint, scopes })) } };
      } finally {
        await endpoint.close();
      }
    }),
  );

  cycleOption(
    releaseEnvOptions(
      workspace
        .command('import')
        .description(
          'Import the release content of the artifact into the workspace: its foundation, the release sagas, then ' +
            'the release instances. Adds what is absent and keeps what is stored. Prints JSON',
        ),
    ),
  ).action((options = {}) =>
    runWorkspace(() =>
      forCycle(options, { operation: 'workspace.import', commandId: 'content workspace import' }, async () => {
        const imported = await importWorkspace(options);
        return { summary: imported, scope: { sagas: imported.sagas, instances: imported.instances } };
      }),
    ),
  );

  cycleOption(
    releaseEnvOptions(
      workspace
        .command('drop')
        .option('--confirm <deploy-id>', 'Confirm the drop against this deploy id')
        .option('--release <release-id>', 'Drop the content of one release database instead of the workspace')
        .option('--include-runtime', 'Also drop the player records. Off by default: content drops never touch runtime state')
        .option(
          '--include-saga-engine',
          'Also drop the Saga Engine workflows of every moderator, in the main database. Development hosts only (--dev)',
        )
        .option('--dry-run', 'Report what each database loses and keeps; remove nothing')
        .description(
          'Bootstrap only: drop the Cyberia content collections and the File documents only they referenced. Users, ' +
            'platform records, releases, lifecycle journals, registries and Object Layer definitions stay. Needs ' +
            '--confirm <deploy-id>; never part of a deploy. A rerun completes an interrupted drop. Prints JSON',
        ),
    ),
  ).action((options = {}) =>
    runWorkspace(() =>
      forCycle(options, { operation: 'workspace.drop', commandId: 'content workspace drop' }, async (cycle, store) => {
        return { summary: await dropWorkspace(options, { cycle, store }) };
      }),
    ),
  );

  newAttemptOption(
    cycleOption(
      releaseEnvOptions(
        workspace
          .command('reset')
          .option('--confirm <deploy-id>', 'Confirm the reset against this deploy id')
          .option('--dry-run', 'Count what the reset drops; drop and import nothing')
          .description(
            'On a development host: drop the content collections and each Object Layer definition the purge may ' +
              'remove (a definition ItemLedger registers stays) in the MongoDB of the Development Sandbox, import the ' +
              'release content of the artifact, then check the workspace holds it: a reset rebuilds the workspace from ' +
              'the artifact. Needs --dev and --confirm <deploy-id>. In a cycle, the artifact must be the build of the ' +
              'committed live export of the cycle. Keeps the Saga Engine workflows, the restored baseline and the ' +
              'lifecycle records. Prints JSON',
          ),
      ),
    ),
  ).action((options = {}) =>
    runWorkspace(async () => {
      if (!options.dev) throw failure('blocked', 'A workspace reset runs on a development host only: pass --dev');
      if (options.dryRun) return { summary: await dropWorkspace(options, { objectLayers: true }) };
      return await forCycle(
        options,
        { stage: 'workspace-reset', commandId: 'content workspace reset' },
        async (cycle, store) => {
          if (cycle) assertExportArtifact(cycle, store.host);
          const dropped = await dropWorkspace(options, { objectLayers: true, cycle, store });
          const imported = await importWorkspace(options);
          const verified = await verifyWorkspace(options, imported);
          return {
            summary: { dropped, imported, verified },
            evidence: { ...imported, dropped: dropped.result.completed, verified },
            references: {},
          };
        },
      );
    }),
  );

  const lifecycleCommand = content
    .command('lifecycle')
    .description(
      'One content maintenance and release cycle across the hosts of a deployment: its stages, its journal, and ' +
        'the stage this host may run',
    );

  /** Runs a lifecycle command on the lifecycle records: prints its JSON result or its text, or its error. */
  const runLifecycle = async (options, command) => {
    let store;
    try {
      store = await openLifecycleStore(options);
      const result = await command(store);
      console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
    } catch (error) {
      logger.error(error.message);
      process.exitCode = exitCodeOf(error);
    } finally {
      await store?.close();
    }
  };

  lifecycleCommand
    .command('observe')
    .description(
      'The facts of this host the lifecycle monitor of an engine shows: node, tunnel and Development Sandbox ' +
        'sessions. Prints one line of JSON',
    )
    .option('--database <host:port>', 'The development database: the sandbox forward that serves it')
    .action(async (options) => {
      try {
        console.log(JSON.stringify(await observeHost({ database: options.database ?? '' })));
      } catch (error) {
        logger.error(error.message);
        process.exitCode = exitCodeOf(error);
      }
    });

  /**
   * This host: its node identity and tunnel, its execution context, its workspace with the database
   * the command targets, and the contexts it may take. The tunnel health is a live probe.
   */
  const hostReport = async (store, options) => {
    const { host } = store;
    let tunnel;
    try {
      const { context: edge, contextError, health } = edgeState({ health: true });
      if (!edge) throw new Error(contextError);
      tunnel = {
        status: health.ok ? 'connected' : 'down',
        hubHost: edge.hubHost,
        peerId: edge.peerId,
        address: tunnelAddressFactory(edge.address),
        interface: edge.interfaceName,
        health,
      };
    } catch (error) {
      tunnel = { status: 'not enrolled', error: error.message };
    }
    const { db } = resolveDeployDb(options);
    const artifact = optionalContentArtifact();
    const active = await store.models?.CyberiaContentRelease.active();
    return {
      node: { hostname: os.hostname(), ...host.node, capabilities: NODE_CAPABILITIES[host.node.role] ?? [], tunnel },
      execution: {
        deployId: store.deployId,
        environment: host.environment,
        contexts: host.contexts,
        actor: host.actor,
        cycles: store.share ? `share ${store.share}` : 'this host',
        targets: Object.fromEntries(Object.entries(host.targets).map(([kind, target]) => [kind, target.id])),
        unobserved: host.unobserved,
      },
      workspace: {
        engine: {
          revision: checkoutGit('.', 'rev-parse', 'HEAD'),
          changed: Boolean(checkoutGit('.', 'status', '--porcelain')),
        },
        enginePrivate: { revision: checkoutGit('./engine-private', 'rev-parse', 'HEAD') },
        content: {
          sources: host.sources,
          revision: contentCheckoutRevision(),
          changed: host.sources && contentSourceChanged('src'),
        },
        deployment: { revision: checkoutGit(deploymentRoot(), 'rev-parse', 'HEAD') },
        artifact: artifact && {
          version: artifact.manifest.contentVersion,
          digest: artifact.manifest.contentDigest,
          sourceRevision: artifact.manifest.sourceRevision,
        },
        database: {
          host: String(db.host ?? '').replace(/\/\/[^@/]*@/, '//'),
          runtime: db.name,
          content: db.partitions?.[CONTENT_PARTITION]?.name ?? '',
        },
        activeRelease: active && {
          releaseId: active.releaseId,
          database: active.database,
          contentDigest: active.content?.digest ?? '',
        },
      },
      security: {
        kubernetesAdministration: roleHasCapability(host.node.role, 'kubernetes-administration')
          ? 'available'
          : 'unavailable',
        contexts: Object.fromEntries(
          EXECUTION_CONTEXTS.map((context) => [
            context,
            host.contexts.includes(context) ? 'permitted' : `refused: needs ${CONTEXT_REQUIREMENTS[context]}`,
          ]),
        ),
      },
    };
  };

  /**
   * The Development Sandbox of a development command: the target it writes, the session and the check
   * of each service it exposes, whether the target is apart from the replica set of the baseline, and
   * whether it holds the restored baseline and an initialized workspace. Null for any other command.
   */
  const sandboxReport = async (store, options, cycle) => {
    if (!options.dev) return null;
    const { db } = resolveDeployDb(options);
    const target = store.host.targets.sandbox;
    if (!target) return { target: null, refused: store.host.unobserved.sandbox };
    const session = sandboxState({ probe: true }).sessions.find(
      ({ sandboxId }) => sandboxId === target.identity.sandboxId,
    );
    const services = (session?.forwards ?? []).map((forward) => ({
      id: forward.id,
      label: forward.label,
      endpoint: `${forward.address}:${forward.localPort}`,
      resource: `${forward.namespace}/${forward.resource}:${forward.remotePort}`,
      forward: forward.state,
      ...forward.health,
    }));
    let productionExclusion = 'not applicable: the cycle keeps no baseline';
    if (cycle?.references?.baselineId) {
      const connection = await MongooseDB.connect(db);
      try {
        await assertDevelopmentTarget({
          client: connection.getClient(),
          manifest: await readContentBaseline({
            store: objectStore(),
            deployId: store.deployId,
            backupId: cycle.references.baselineId,
          }),
        });
        productionExclusion = `verified: not the replica set of baseline ${cycle.references.baselineId}`;
      } catch (error) {
        productionExclusion = error.message;
      } finally {
        await connection.close();
      }
    }
    const releaseId = cycle?.references?.baselineReleaseId;
    const releaseDatabase = releaseId && releaseDbConf(db, releaseId).database;
    return {
      target: { id: target.id, fingerprint: target.fingerprint, identity: target.identity },
      session: session && {
        sandboxId: session.sandboxId,
        pid: session.pid,
        startedAt: session.startedAt,
        kubeContext: session.descriptor.kubeContext,
        fingerprint: session.descriptor.fingerprint,
      },
      services,
      productionExclusion,
      baselineRestore: !releaseId
        ? 'not applicable: the cycle names no baseline release'
        : target.databases.includes(releaseDatabase)
          ? `restored: ${releaseDatabase} holds release ${releaseId}`
          : `not restored: no database ${releaseDatabase}`,
      workspace: target.databases.includes(target.identity.contentDatabase)
        ? `initialized: ${target.identity.contentDatabase}`
        : 'not initialized',
    };
  };

  releaseEnvOptions(
    lifecycleCommand
      .command('start')
      .option('--saga <codes>', 'Comma-separated saga codes the cycle covers', codeList, [])
      .option('--instance <codes>', 'Comma-separated world codes the cycle covers', codeList, [])
      .option('--map <codes>', 'Comma-separated map codes the cycle covers', codeList, [])
      .option('--item <item-ids>', 'Comma-separated item ids the cycle covers', codeList, [])
      .description(
        'Start a content lifecycle of this deployment and print its plan. With --dev, a rehearsal that targets development',
      ),
  ).action((options) =>
    runLifecycle(options, async (store) =>
      lifecyclePlan(
        await startLifecycle(storeModels(store, 'lifecycle start'), {
          deployId: store.deployId,
          environment: store.host.environment,
          scope: { sagas: options.saga, instances: options.instance, maps: options.map, items: options.item },
          host: store.host,
          commandId: 'content lifecycle start',
        }),
        store.host,
      ),
    ),
  );

  releaseEnvOptions(
    lifecycleCommand
      .command('list')
      .option('--page <page>', 'Page number', '1')
      .option('--limit <limit>', 'Cycles per page', '10')
      .description('List the content lifecycles of this deployment, newest change first. Prints JSON'),
  ).action((options) =>
    runLifecycle(options, async (store) => {
      const { deployId } = store;
      const models = storeModels(store, 'lifecycle list');
      const limit = Math.min(50, Math.max(1, Number.parseInt(options.limit, 10) || 10));
      const page = Math.max(1, Number.parseInt(options.page, 10) || 1);
      const [cycles, total] = await Promise.all([
        models.CyberiaContentLifecycle.find({ deployId })
          .sort({ updatedAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .lean(),
        models.CyberiaContentLifecycle.countDocuments({ deployId }),
      ]);
      return {
        data: cycles.map((cycle) => lifecycleSummary(cycle, store.host)),
        total,
        page,
        totalPages: Math.ceil(total / limit),
      };
    }),
  );

  releaseEnvOptions(
    lifecycleCommand
      .command('doctor [cycle-id]')
      .description(
        'Report this host: its node, role, capabilities and tunnel, its environment, contexts and execution targets, ' +
          'its checkouts, content artifact and target database, and what it may run. With --dev, its Development ' +
          'Sandbox: the target, the session, a check of each service, and, with a cycle, whether the target is apart ' +
          'from the production replica set and holds the restored baseline. Changes no content; with a cycle, it ' +
          'records the preflight the first time and notes each later run. Prints JSON',
      ),
  ).action((cycleId, options) =>
    runLifecycle(options, async (store) => {
      const report = await hostReport(store, options);
      if (!cycleId) return { ...report, sandbox: await sandboxReport(store, options, null) };
      const cycle = await store.read(cycleId);
      const evidence = {
        node: store.host.node,
        environment: store.host.environment,
        contexts: store.host.contexts,
        engine: report.workspace.engine.revision,
        enginePrivate: report.workspace.enginePrivate.revision,
        content: report.workspace.content.revision,
        artifact: report.workspace.artifact?.digest ?? '',
      };
      const commandId = 'content lifecycle doctor';
      if (lifecyclePlan(cycle).stages[0].state === 'pending') {
        assertStageReady(cycle, 'preflight', store.host);
        await store.record({ cycle, stageId: 'preflight', status: 'succeeded', evidence, commandId });
      } else if (!['cancelled', 'completed'].includes(cycle.status))
        await store.note({ cycleId, operation: 'lifecycle.doctor', status: 'succeeded', summary: evidence, commandId });
      const plan = lifecyclePlan(await store.read(cycleId), store.host);
      return {
        ...report,
        sandbox: await sandboxReport(store, options, cycle),
        security: {
          ...report.security,
          stages: Object.fromEntries(plan.stages.map(({ id, here, reason }) => [id, here ? 'permitted' : reason])),
        },
        plan,
      };
    }),
  );

  releaseEnvOptions(
    lifecycleCommand
      .command('plan <cycle-id>')
      .description(
        'The state of each stage of a cycle and whether this host may run it, and the next stage with its commands. Prints JSON',
      ),
  ).action((cycleId, options) =>
    runLifecycle(options, async (store) => lifecyclePlan(await store.read(cycleId), store.host)),
  );

  releaseEnvOptions(
    lifecycleCommand.command('handoff <cycle-id>').description('The plan of a cycle as text for the operator of the next host'),
  ).action((cycleId, options) =>
    runLifecycle(options, async (store) => {
      const plan = lifecyclePlan(await store.read(cycleId), store.host);
      let enrollment = null;
      try {
        if (plan.next?.role) enrollment = enrolledNodes(plan.next.role);
      } catch {
        // A host outside the WireGuard network shows the plan without the enrolled nodes.
      }
      return handoffText(plan, enrollment);
    }),
  );

  releaseEnvOptions(
    lifecycleCommand
      .command('share <cycle-id>')
      .option('--peer-id <peer-id>', 'The workstation peer; required when more than one workstation is enrolled')
      .option(
        '--port <port>',
        'The port of the share, at the WireGuard address of this node',
        `${UNDERPOST_EDGE.workstationPort}`,
      )
      .option('--hours <hours>', `The life of the share, at most ${SHARE_MAX_HOURS} hours`, `${SHARE_DEFAULT_HOURS}`)
      .option(
        '--namespace <namespace>',
        'The namespace of the MongoDB replica set; without it, conf.cluster.json places it',
      )
      .description(
        'On the control node: open one cycle to one workstation peer through the WireGuard network until Ctrl+C, ' +
          `its expiry or its revocation, and print the ${SHARE_ENV} to set there. Only that peer, with that value, ` +
          'reads the cycle and records the stages its role may run. The journal records the open and the end of the share',
      ),
  ).action(async (cycleId, options) => {
    let share;
    let code = 0;
    try {
      share = await openLifecycleShare(cycleId, options);
      // The value is a credential: it goes to stdout for the operator, never through the logger.
      console.log(`export ${SHARE_ENV}=${share.handle}`);
      logger.info(
        `Share ${share.shareId}: cycle ${cycleId} of ${share.deployId} answers peer ${share.peer.peerId} ` +
          `(${share.peer.nodeName}) on ${share.address} until Ctrl+C or ${share.expiresAt.toISOString()}`,
      );
      const stopped = await Promise.race([
        new Promise((resolve) => ['SIGINT', 'SIGTERM'].forEach((signal) => process.once(signal, () => resolve('')))),
        // A Ctrl+C also ends the forward: its signal wins this short grace.
        share.ended.then((reason) => new Promise((resolve) => setTimeout(() => resolve(reason), 500))),
      ]);
      if (stopped) throw failure('failed', `${stopped}: the share closed`);
    } catch (error) {
      logger.error(error.message);
      code = exitCodeOf(error);
    }
    if (share) logger.info(`The share of ${cycleId} closed`, share.stats);
    await share?.close();
    process.exit(code);
  });

  releaseEnvOptions(
    lifecycleCommand
      .command('revoke-share <cycle-id> <share-id>')
      .requiredOption('--reason <reason>', 'Why the share ends')
      .description(
        'On the control node: end an open share of a cycle. Its service refuses every request from then on and ' +
          'stops; the journal records the revocation. Prints the share',
      ),
  ).action((cycleId, shareId, options) =>
    runLifecycle(options, async (store) =>
      revokeShare(storeModels(store, 'lifecycle revoke-share'), {
        cycleId,
        shareId,
        host: store.host,
        reason: options.reason,
      }),
    ),
  );

  releaseEnvOptions(
    lifecycleCommand
      .command('verify <stage>')
      .requiredOption('--cycle <cycle-id>', 'The cycle the stage belongs to')
      .option('--backup <backup-id>', 'infrastructure-backup: this backup instead of the newest one since the cycle started')
      .option('--baseline <baseline-id>', 'baseline-capture: the baseline the cycle takes, captured without --cycle')
      .description(
        `Verify a stage on this host from the records its domain owns, and record the evidence: ${Object.keys(STAGE_VERIFIERS).join(', ')}. ` +
          'Refuses a stage this host may not run, or whose earlier stage is not complete. New evidence makes every later stage stale. Prints JSON',
      ),
  ).action(async (stageId, options) => {
    try {
      const verifier = STAGE_VERIFIERS[stageId];
      if (!verifier)
        throw failure(
          'blocked',
          `${stageId} has no verifier: the command that runs it records it (cyberia content lifecycle plan ${options.cycle})`,
        );
      const outcome = await forCycle(
        options,
        { stage: stageId, rerun: true, commandId: `content lifecycle verify ${stageId}` },
        (cycle, store) =>
          verifier({
            cycle,
            store: objectStore(),
            models: store.models,
            input: { backup: options.backup, baseline: options.baseline },
          }),
      );
      console.log(JSON.stringify({ stage: stageId, ...outcome }, null, 2));
    } catch (error) {
      logger.error(error.message);
      process.exitCode = exitCodeOf(error);
    }
  });

  releaseEnvOptions(
    lifecycleCommand
      .command('inspect <cycle-id>')
      .option('--events <n>', 'The newest journal events to print', '50')
      .description('A cycle as it is stored, with the newest events of its journal. Prints JSON'),
  ).action((cycleId, options) =>
    runLifecycle(options, async ({ read, events }) => {
      const cycle = await read(cycleId);
      return {
        cycle: { ...cycle, shares: (cycle.shares ?? []).map((share) => shareView(share)) },
        events: await events(cycleId, Math.min(500, Math.max(1, Number.parseInt(options.events, 10) || 50))),
      };
    }),
  );

  releaseEnvOptions(
    lifecycleCommand
      .command('cancel <cycle-id>')
      .requiredOption('--reason <reason>', 'Why the cycle stops')
      .description('Cancel a cycle: it takes no stage and no operation after this. Prints the event'),
  ).action((cycleId, options) =>
    runLifecycle(options, async (store) =>
      cancelLifecycle(storeModels(store, 'lifecycle cancel'), {
        cycleId,
        reason: options.reason,
        host: store.host,
        commandId: 'content lifecycle cancel',
      }),
    ),
  );

  const cache = program.command('cache').description('The platform cache of this deploy host in Valkey');

  /** Connects the Valkey of the deploy host and reads what it holds for the host, without a value. */
  const openCache = async (options) => {
    const target = resolveDeployDb(options);
    const { host, path, valkey } = target;
    if (!valkey) throw new Error(`${host}${path} declares no valkey connection`);
    await createValkeyConnection({ host, path }, valkey);
    return { target, held: await CacheService.inspect({ host, path }) };
  };

  /**
   * The content data the running engine reads: the database of the active content release, else the
   * databases of its own partitions (`base`).
   */
  const servedContentData = async (options) => {
    const { db, provider } = await openContent(options, ['cyberia-content-release']);
    try {
      const active = await provider.models.CyberiaContentRelease.active();
      const partitions = DataBaseProviderService.partitionsOf(db);
      return {
        release: active ? { releaseId: active.releaseId, database: active.database } : null,
        data: dataKeyOf(active ? servedSignature({ [CONTENT_PARTITION]: active.database }, partitions) : ''),
      };
    } finally {
      await provider.close();
    }
  };

  releaseEnvOptions(
    cache
      .command('status')
      .option('--metrics-url <url>', 'Also read the cache measurements of the running engine from its metrics endpoint')
      .description(
        'Report the cache of this deploy host in this environment: Valkey connectivity, each namespace with its scope, ' +
          'version, keys and content data, the content data the engine serves and whether the cached keys belong to ' +
          'it, the invalidations this process holds back, and with --metrics-url the hit ratio, latencies, errors, ' +
          'bypasses and invalidations of each namespace. Reads no cached value. Prints JSON',
      ),
  ).action(async (options = {}) => {
    const { target, held } = await openCache(options);
    const { deployId, host, path, valkey } = target;
    const content = new Set(contentCacheNamespaces({ host, path }).map(({ label }) => label));
    const namespaces = held.namespaces.map((namespace) => ({
      ...namespace,
      scope: content.has(namespace.label) ? 'content' : 'host',
    }));
    const report = {
      deployId,
      host,
      path,
      environment: process.env.NODE_ENV || 'development',
      valkey: { host: valkey.host, port: valkey.port, connected: held.connected },
      keys: held.keys,
      namespaces,
      content: await servedContentData(options)
        .then((served) => {
          const cached = [...new Set(namespaces.filter(({ scope }) => scope === 'content').flatMap(({ data }) => data))];
          return { ...served, cached, matches: cached.every((data) => data === served.data) };
        })
        .catch((error) => ({ error: error.message })),
      pending: CacheService.pending(),
    };
    if (options.metricsUrl) {
      const own = CacheService.namespace({ host, path }, '').label;
      report.metrics = await fetch(options.metricsUrl)
        .then(async (response) => ({
          source: options.metricsUrl,
          namespaces: CacheService.measurements(await response.text()).filter(({ namespace }) =>
            namespace.startsWith(own),
          ),
        }))
        .catch((error) => ({ source: options.metricsUrl, error: error.message }));
    }
    console.log(JSON.stringify(report, null, 2));
    process.exit(0);
  });

  releaseEnvOptions(
    cache
      .command('clear')
      .option(
        '--scope <scope>',
        'host: remove every cached value of this deploy host; content: invalidate only the namespaces of its content',
        'host',
      )
      .option('--dry-run', 'Report what the clear removes or invalidates; change nothing')
      .description(
        'Clear the platform cache of this deploy host in this environment: every value (host), or a fresh version of ' +
          'each content namespace (content). MongoDB is untouched. Prints JSON',
      ),
  ).action(async (options = {}) => {
    if (!['host', 'content'].includes(options.scope)) {
      logger.error(`--scope is host or content, not ${options.scope}`);
      process.exit(1);
    }
    const { target, held } = await openCache(options);
    const { host, path } = target;
    if (!held.connected) {
      logger.error(`The Valkey of ${host}${path} is not reachable: nothing is cleared`);
      process.exit(1);
    }
    const keysOf = (label) => held.namespaces.find((namespace) => namespace.label === label)?.keys ?? 0;
    const environment = process.env.NODE_ENV || 'development';
    if (options.scope === 'content') {
      const labels = contentCacheNamespaces({ host, path }).map(({ label }) => label);
      if (!options.dryRun) await invalidateContentCache({ host, path });
      const pending = CacheService.pending();
      const namespaces = labels.map((label) => ({ label, keys: keysOf(label) }));
      console.log(JSON.stringify({ scope: 'content', environment, dryRun: !!options.dryRun, namespaces, pending }, null, 2));
      process.exit(pending.length > 0 ? 1 : 0);
    }
    const removed = options.dryRun ? 0 : await CacheService.clear({ host, path });
    const namespaces = held.namespaces.map(({ label, keys }) => ({ label, keys }));
    console.log(
      JSON.stringify({ scope: 'host', environment, dryRun: !!options.dryRun, keys: held.keys, removed, namespaces }, null, 2),
    );
    process.exit(0);
  });

  // ─── Debug run ──────────────────────────────────────────────────────────────
  program
    .command('debug [target] [path]')
    .description(
      `Run one process of the development topology in this terminal: ${DEBUG_TARGETS.join(', ')}. ` +
        'A game runtime runs the world at [path] (default /). Without a target, lists the processes',
    )
    .option('--build', 'Build the client bundle before serving it')
    .action(async (target, path = '/', options = {}) => {
      try {
        if (target && !DEBUG_TARGETS.includes(target))
          throw new Error(`${target} is no debug target; use ${DEBUG_TARGETS.join(', ')}`);
        if (target === 'engine-cyberia') return runCommandSync('npm', ['run', 'dev', 'dd-cyberia'], { inherit: true });
        const topology = loadDebugTopology('dd-cyberia');
        if (target === 'gateway') {
          for (const { origin, router } of await startDebugGateway(topology)) logger.info(`Gateway ${origin}`, router);
          return;
        }
        if (target) {
          const instance = debugInstance(topology, target, path);
          const { cwd, command, env } = debugCommand({
            topology,
            instance,
            checkout: checkoutDir(target),
            build: !!options.build,
          });
          return runCommandSync('sh', ['-c', command], { cwd, env: { ...process.env, ...env }, inherit: true });
        }
        console.table([
          { process: 'debug engine-cyberia', listens: `${topology.engine.url}, gRPC ${topology.engine.grpc}` },
          {
            process: 'debug gateway',
            listens: [...new Set(topology.instances.map(({ origin }) => origin))].join(', '),
          },
          ...topology.instances.map(({ runtime, path: world, port, origin }) => ({
            process: `debug ${runtime} ${world}`,
            listens: `http://localhost:${port}`,
            serves: `${origin}${world === '/' ? '' : world}`,
          })),
        ]);
      } catch (error) {
        logger.error(error.message);
        process.exit(1);
      }
    });

  const runner = program.command('run-workflow').description('Run a Cyberia script from the "scripts" directory');

  runner
    .command('seed-audio')
    .option('--records-path <path>', 'Recorded WAV and manifest directory', audioRecordsPath())
    .option('--records-only', 'Record the WAV and manifest pairs without touching the database')
    .option(
      '--instance <instance-code>',
      "Configure that instance's maps, in its own cyberiaMapCodes order (required unless --records-only)",
    )
    .option('--env-path <path>', 'Engine environment file')
    .option('--mongo-host <host>', 'Mongo host override')
    .option('--dev', SANDBOX_DEV_HELP)
    .description("Record audio, upsert generic files and audio metadata, and configure a world's maps")
    .action(async (options) => {
      if (!options.recordsOnly && !options.instance) {
        logger.error('--instance <instance-code> is required unless --records-only');
        process.exit(1);
      }
      // Recording writes only `records/`: the client bundles no audio and fetches every asset
      // from engine-cyberia by code, so seeding the database is what makes a recording reachable.
      await recordAudioBank({ recordsPath: options.recordsPath ?? audioRecordsPath() });
      if (!options.recordsOnly) await runAudioCommand(undefined, { ...options, import: true, seedWorld: true });
      logger.info('seed-audio complete');
    });

  releaseEnvOptions(
    runner
      .command('seed-universe')
      .description(
        'Create the universe of the Docker stack: every release world, linked both ways to the world at /. ' +
          'Writes nothing while a universe holds its code or one of its worlds. Prints JSON',
      ),
  ).action(async (options = {}) => {
    try {
      const { host, path, db } = resolveDeployDb(options);
      await DataBaseProviderService.load({
        apis: ['cyberia-universe', 'cyberia-instance', 'cyberia-instance-conf', 'cyberia-economy'],
        host,
        path,
        db,
      });
      console.log(JSON.stringify(await seedUniverse(stackUniverse(), { host, path }), null, 2));
      process.exit(0);
    } catch (error) {
      logger.error(error.message);
      process.exit(1);
    }
  });

  runner
    .command('validate-domains')
    .option('--env <env>', 'Deploy environment; production also checks the cross-domain wiring', 'development')
    .option('--env-path <env-path>', 'Env path e.g. ./engine-private/conf/dd-cyberia/.env.production')
    .description('Check API ownership, content partitions, views and client components of the dd-cyberia domains')
    .action((options = {}) => {
      const envPath = options.envPath || `./engine-private/conf/dd-cyberia/.env.${options.env}`;
      if (fs.existsSync(envPath)) dotenv.config({ path: envPath, override: true });
      const errors = validateDomainConf({
        confServer: loadConfServerJson('./engine-private/conf/dd-cyberia/conf.server.json', { resolve: true }),
        confClient: fs.readJsonSync('./engine-private/conf/dd-cyberia/conf.client.json'),
        env: options.env,
      });
      for (const error of errors) logger.error(error);
      if (errors.length) process.exit(1);
      logger.info(`dd-cyberia domain configuration is consistent (${options.env})`);
    });

  runner.command('setup-workspace').action(() => {
    runUnderpostCommand(['fs', 'src/client/public/cyberia', '--tracked', '--pull', '--deploy-id', 'dd-cyberia']);
    for (const name of ['cyberia-server', 'cyberia-client'])
      if (!fs.existsSync(`./${name}`)) runUnderpostCommand(['clone', `underpostnet/${name}`]);
  });

  runner.command('cluster').action(() => {
    runUnderpostCommand([
      ...['run', 'cluster', '--env', 'development'],
      ...['--deploy-id', 'dd-cyberia', '--instance-id', 'mmo-server'],
    ]);
  });

  /** The release builds whose output a stack image takes when it builds from this workspace. */
  const STACK_IMAGE_BUILDS = {
    'engine-cyberia': [CONTENT_SOURCE, DEPLOYMENT_SOURCE],
    'cyberia-server': ['cyberia-server'],
    'cyberia-client': ['cyberia-client'],
  };

  /**
   * A fresh checkout of a product repository of a source channel, at one revision, in the stack work directory.
   * @param {string} name - A product repository.
   * @param {string} channel
   * @param {string} revision - A commit, or `HEAD` for the branch tip.
   * @returns {string} The checkout.
   */
  const fetchChannelCheckout = (name, channel, revision) => {
    const dir = nodePath.join(STACK_WORKDIR, 'sources', name);
    fs.removeSync(dir);
    fs.mkdirpSync(dir);
    const repository = channelRepository(releaseRepository(name).repository, channel);
    fetchRevision(dir, repository, revision);
    return dir;
  };

  /**
   * The build context and build args of one stack image. The engine image clones its sources in its
   * own build, or takes them staged from this workspace; a game image builds a checkout: this
   * workspace's, or a clone at the revision the lock pins.
   * @param {string} id - A stack image.
   * @param {{source:string, channel:string, lock?:Object}} params
   * @returns {{context:string, buildArgs?:Object<string,string>}}
   */
  const stackImageContext = (id, { source, channel, lock }) => {
    if (id === 'engine-cyberia') {
      const context = nodePath.join(STACK_WORKDIR, id);
      fs.removeSync(context);
      // A clone build leaves source/ empty; the context holds it in every mode.
      fs.mkdirpSync(nodePath.join(context, 'source'));
      fs.copyFileSync('./src/runtime/engine-cyberia/Dockerfile.dev', nodePath.join(context, 'Dockerfile.dev'));
      if (source === 'local') {
        stageLocalEngineSource({
          context,
          engineRoot: '.',
          deploymentRoot: deploymentRoot(),
          contentRoot: contentRoot(),
        });
        return { context, buildArgs: { CYBERIA_SOURCE: 'local' } };
      }
      return {
        context,
        buildArgs: engineCloneArgs({
          channel,
          deploymentRepository: releaseRepository(DEPLOYMENT_SOURCE).repository,
          contentRepository: releaseRepository(CONTENT_SOURCE).repository,
        }),
      };
    }
    if (source === 'local') return { context: checkoutDir(id) };
    return { context: fetchChannelCheckout(id, channel, lock.sources[id].revision) };
  };

  /** Why image cleanup runs as root: the stack builds its images into the container storage of root. */
  const CONTAINER_STORAGE = 'removes images from the container storage of root';

  /** Removes the untagged images of podman and Docker: what a newer build or load replaced. */
  const pruneSupersededImages = () => {
    for (const engine of ['podman', 'docker'])
      runCommandSync(engine, ['image', 'prune', '-f'], { privileged: CONTAINER_STORAGE, inherit: true });
  };

  /**
   * Builds the dev images of the stack from one source and loads them into Docker. A local build runs
   * the release builds its images take first; a clone build reads the lock of the channel's deployment.
   * Each image leaves on the host only its Docker copy and the tagged builder stage, its build cache.
   * @param {{ids:string[], source:string, channel:string}} params
   */
  const buildStackImages = ({ ids, source, channel }) => {
    pruneSupersededImages();
    if (source === 'local') {
      const builds = Object.keys(RELEASE_BUILDS).filter((name) =>
        ids.some((id) => STACK_IMAGE_BUILDS[id].includes(name)),
      );
      runCommandSync(process.execPath, [process.argv[1], 'release', 'build', ...builds, '--dev', '--no-graphify'], {
        inherit: true,
      });
    }
    const lock =
      source === 'clone' && ids.some((id) => id !== 'engine-cyberia')
        ? deploymentLock(fetchChannelCheckout(DEPLOYMENT_SOURCE, channel, 'HEAD'))
        : null;
    const { archive: cliPackage } = underpostCommandJson(['package', '--stage-cli', STACK_WORKDIR]);
    const archives = nodePath.join(STACK_WORKDIR, 'images');
    for (const id of ids) {
      const { context, buildArgs } = stackImageContext(id, { source, channel, lock });
      fs.copyFileSync(cliPackage, nodePath.join(context, STAGED_CLI_PACKAGE));
      const image = localImage(id);
      const build = [
        'image',
        '--build',
        '--path',
        context,
        '--dockerfile-name',
        'Dockerfile.dev',
        ...Object.entries(buildArgs ?? {}).flatMap(([key, value]) => ['--build-arg', `${key}=${value}`]),
        ...(source === 'clone' ? ['--build-secret-env', 'github_token=GITHUB_TOKEN'] : []),
      ];
      runUnderpostCommand([...build, '--image-name', image.builder, '--target', STACK_BUILDER_STAGE]);
      runUnderpostCommand([...build, '--image-name', image.name, '--image-out-path', archives, '--docker-compose']);
      // Docker holds the image the stack runs: the podman copy and the archive are leftovers.
      runCommandSync('podman', ['rmi', `${image.repository}:${image.tag}`], {
        privileged: CONTAINER_STORAGE,
        inherit: true,
      });
      fs.removeSync(archives);
      pruneSupersededImages();
    }
  };

  /**
   * Requests every probe of the running stack through the gateway names.
   * @returns {Promise<boolean>} Whether every probe answered below 400.
   */
  const probeStack = async () => {
    const results = await Promise.all(
      stackProbes().map(async ({ name, url }) => {
        try {
          const { status } = await fetch(url, { signal: AbortSignal.timeout(10000) });
          return { name, url, status, ok: status < 400 };
        } catch (error) {
          return { name, url, status: error.cause?.code || error.name, ok: false };
        }
      }),
    );
    for (const { name, url, status, ok } of results) logger[ok ? 'info' : 'error'](`${name}: ${status} ${url}`);
    return results.every(({ ok }) => ok);
  };

  runner
    .command('dev-env [images...]')
    .option(
      '--source <source>',
      'local: the working trees of this workspace; clone: the repositories of --channel',
      'local',
    )
    .option('--channel <channel>', 'The source channel a clone fetches from: public or private', 'private')
    .option('--no-build', 'Run the stack on the dev images already loaded')
    .option('--reset', 'Only tear the stack down: its containers, network and volumes')
    .option('--test', 'Only probe the gateway routes of the running stack')
    .description(
      `Reset the Docker stack, build its dev images (${STACK_IMAGE_IDS.join(', ')}; default: all) from one source, ` +
        'then run the stack on them. Nothing is committed or published',
    )
    .action(async (images = [], options = {}) => {
      try {
        if (options.reset) {
          runPackageScript('docker:reset');
          return;
        }
        if (options.test) {
          if (!(await probeStack())) process.exit(1);
          return;
        }
        const ids = assertStackImages(images);
        const source = assertStackSource(options.source);
        const channel = assertSourceChannel(options.channel);
        runPackageScript('docker:reset');
        if (options.build) buildStackImages({ ids, source, channel });
        const { aliases, changed } = installCyberiaDockerHostAliases();
        logger.info(`Docker host aliases ${changed ? 'installed' : 'already configured'}`, { aliases });
        runPackageScript('docker:up', { ...shellEnvFactory(), ...localImageEnv() });
      } catch (error) {
        logger.error(error.message);
        process.exit(1);
      }
    });

  runner.command('deploy [id]').action((id) => {
    if (!STACK_IMAGE_IDS.includes(id)) {
      logger.error(`Invalid deploy id: ${id}. Must be one of: ${STACK_IMAGE_IDS.join(', ')}`);
      process.exit(1);
    }
    runCommandSync('gh', ['workflow', 'run', `${id}.cd.yml`, '-R', `underpostnet/${id}`, '-f', 'job=deploy'], {
      inherit: true,
    });
  });

  runner
    .command('sync-cluster')
    .option('--build')
    .action((options) => {
      for (const deployId of ['dd-cyberia', 'dd-core'])
        runCommandSync(process.execPath, ['bin/build.js', deployId, '--channel', 'private', '--source-sync'], { inherit: true });
      if (options.build) return;
      runUnderpostCommand([
        'wireguard',
        '--sync',
        '--repo-engine',
        'underpostnet/engine-cyberia-private',
        '--repo-engine-private',
        'underpostnet/engine-private',
      ]);
    });

  runner
    .command('test')
    .option('--n-con <connections>', 'Number of concurrent WebSocket connections')
    .option('--duration <ms>', 'Load test duration in milliseconds')
    .option('--tap-freq <seconds>', 'Frequency of tap events in seconds')
    .action((options) => {
      runUnderpostCommand(['test', 'cyberia', '--grep', 'Cyberia load'], {
        env: {
          ...process.env,
          CYBERIA_LOAD_WS_URL: 'ws://localhost:8081/ws',
          CYBERIA_LOAD_CONNECTIONS: `${options.nCon ?? 40}`,
          CYBERIA_LOAD_TAP_FREQUENCY: `${options.tapFreq ?? 5}`,
          CYBERIA_LOAD_DURATION_MS: `${options.duration ?? 1000 * 60 * 30}`,
        },
      });
    });

  for (const cmd of Object.keys(cyberiaCatalog.packageScripts))
    runner.command(cmd).action(() => {
      if (cmd === 'docker:up' || cmd === 'docker:up:build' || cmd === 'docker:restart') {
        const { aliases, changed } = installCyberiaDockerHostAliases();
        logger.info(`Docker host aliases ${changed ? 'installed' : 'already configured'}`, { aliases });
      }
      runPackageScript(cmd);
    });

  // The instance families `release build` sets the release variants of and writes manifests and status
  // pages for. instanceProjectPathFactory reads the checkout each one publishes to off its conf entry.
  const CYBERIA_INSTANCE_IDS = ['mmo-client', 'mmo-server'];
  const CYBERIA_CONF_INSTANCES_PATH = './engine-private/conf/dd-cyberia/conf.instances.json';
  const CYBERIA_CONF_SSR_PATH = './engine-private/conf/dd-cyberia/conf.ssr.json';
  // Copy shared by the server and the client for a given status code. A status
  // without an entry falls back to its conf.ssr.json view title.
  const CYBERIA_STATUS_PAGE_META = {
    404: {
      title: 'Cyberia — Sector Not Found',
      description: 'Cyberia Online 404 — the requested sector is not on the grid.',
    },
  };

  /**
   * Reads the raw (unexpanded) conf.instances.json entries.
   * @returns {Array<object>} Instance entries, or an empty list when unavailable.
   */
  const readCyberiaConfInstances = () => {
    try {
      return JSON.parse(fs.readFileSync(CYBERIA_CONF_INSTANCES_PATH, 'utf8'));
    } catch (err) {
      logger.warn(`Could not read ${CYBERIA_CONF_INSTANCES_PATH}: ${err.message}`);
      return [];
    }
  };

  /**
   * Resolves the SSR view that renders a status page. The view is declared in
   * conf.ssr.json as a route whose path is the bare status code (`/404`), the
   * same declaration the PWA build turns into `/404/index.html`.
   * @param {string} status - HTTP status code.
   * @returns {{ client: string, title: string }|null} View descriptor, or null when undeclared.
   */
  const resolveStatusPageView = (status) => {
    if (!fs.existsSync(CYBERIA_CONF_SSR_PATH)) return null;
    const confSSR = JSON.parse(fs.readFileSync(CYBERIA_CONF_SSR_PATH, 'utf8'));
    for (const clientConf of Object.values(confSSR))
      for (const view of clientConf?.views || []) if (view.path === `/${status}`) return view;
    return null;
  };

  /**
   * Renders one custom status page to a static HTML artifact. The workloads no
   * longer serve error pages themselves — the document is carried into the
   * gateway config by `run instance-build-manifest`, so this only has to place
   * it at the `hostPath` the instance declares.
   * @param {string} status - HTTP status code.
   * @param {string} outputPath - Destination HTML path, `<site root>/<status>/index.html` as an SSR view.
   * @param {string} application - The application the build manifest of the page names.
   * @param {boolean} [dev] - Render the development variant.
   * @returns {boolean} True when the artifact was rendered.
   */
  const buildCyberiaStatusPage = ({ status, outputPath, application, dev = false }) => {
    const view = resolveStatusPageView(status);
    const pagePath = `./src/client/ssr/views/${view?.client || `Cyberia${status}`}.js`;
    if (!fs.existsSync(pagePath)) {
      logger.warn(`[build-status-page] No SSR view for status ${status}; skipping`, { pagePath, outputPath });
      return false;
    }
    const meta = CYBERIA_STATUS_PAGE_META[status] || {};
    const title = meta.title || view?.title || `Cyberia — ${status}`;
    const description = meta.description || `Cyberia Online ${status}.`;
    runUnderpostCommand([
      'static',
      ...['--page', pagePath, '--output-path', outputPath],
      ...['--site-root', nodePath.dirname(nodePath.dirname(outputPath)), '--application', application],
      ...['--title', title, '--favicon', '/favicon.ico', '--description', description],
      ...['--lang', 'en', '--env', dev ? 'development' : 'production'],
    ]);
    return true;
  };

  runner
    .command('build-server-dashboard')
    .option(
      '--dev',
      'Build a development variant of the dashboard with dev-specific env vars (e.g. localhost API endpoints).',
    )
    .option(
      '--output-path <path>',
      'Override output path for the rendered HTML (default: ./cyberia-server/public/index.html). ' +
        'Used by CI when this command is invoked from inside an engine checkout that lives ' +
        'alongside (not inside) the cyberia-server repo — pass e.g. ../public/index.html.',
    )
    .description('Build a static HTML dashboard for cyberia-server metrics and operational status. ')
    .action((options) => {
      const outputPath = options.outputPath || './cyberia-server/public/index.html';
      runUnderpostCommand([
        'static',
        ...['--page', './src/client/ssr/views/CyberiaServerMetrics.js', '--output-path', outputPath],
        ...['--application', 'cyberia-server', '--title', 'Metrics | CYBERIA MMO', '--favicon', '/favicon.ico'],
        ...['--description', 'Operational dashboard for the cyberia-server MMO runtime.', '--lang', 'en'],
        ...['--env', options.dev ? 'development' : 'production'],
      ]);
    });

  runner
    .command('build-status-page')
    .requiredOption(
      '--status <status>',
      'HTTP status code to render (must be declared as an SSR view in conf.ssr.json).',
    )
    .option('--dev', 'Build a development variant of the status page.')
    .option(
      '--output-path <path>',
      'Output path for the rendered HTML, `<site root>/<status>/index.html`. Defaults to the `hostPath` the mmo-server instance declares for the status.',
    )
    .description(
      'Build one custom status page artifact. The SSR view is resolved from the conf.ssr.json route whose path is ' +
        'the bare status code; the rendered document is served by the gateway, not by the workload.',
    )
    .action((options) => {
      const status = `${options.status}`;
      const statusPage = (
        readCyberiaConfInstances().find((entry) => entry.id === 'mmo-server')?.customStatusPages || []
      ).find((page) => `${page.status}` === status);
      const outputPath =
        options.outputPath || (statusPage ? nodePath.normalize(`./cyberia-server/${statusPage.hostPath}`) : null);
      if (!outputPath) {
        logger.error(`[build-status-page] No --output-path and no customStatusPages entry for status ${status}`);
        return;
      }
      buildCyberiaStatusPage({ status, outputPath, application: 'cyberia-server', dev: !!options.dev });
    });

  runner
    .command('build-cyberia-404')
    .option('--dev', 'Build a development variant of the 404 page.')
    .option(
      '--output-path <path>',
      'Output path for the rendered 404 page (default: ./cyberia-server/public/404/index.html). ' +
        'The same page is served, sub-path aware, by the gateway for every instance variant of both the ' +
        'cyberia-server and cyberia-client workloads.',
    )
    .description(
      'Build the cyberpunk pixel-art "sector not found" (404) page shared by the Cyberia server + client. ' +
        'Thin alias of `build-status-page --status 404`, kept as the entrypoint the instance CI workflows call.',
    )
    .action((options) => {
      buildCyberiaStatusPage({
        status: '404',
        outputPath: options.outputPath || './cyberia-server/public/404/index.html',
        application: 'cyberia-server',
        dev: !!options.dev,
      });
    });

  /** Writes the release instances into conf.instances.json: every game instance family serves their paths. */
  const writeReleaseVariants = () => {
    const confInstances = withReleaseVariants(readCyberiaConfInstances(), CYBERIA_INSTANCE_IDS);
    fs.writeFileSync(CYBERIA_CONF_INSTANCES_PATH, `${JSON.stringify(confInstances, null, 2)}\n`, 'utf8');
  };

  /**
   * Writes what a game checkout carries from this engine: its status pages, its instance manifests, the
   * deploy scripts in the engine layout, and the mirrored files.
   * @param {string} name - `cyberia-server` or `cyberia-client`.
   * @param {{dev?:boolean, nodeName?:string}} options
   */
  const buildGameCheckout = (name, options) => {
    const dir = checkoutDir(name);
    const conf = readCyberiaConfInstances();
    const instances = CYBERIA_INSTANCE_IDS.map((id) => {
      const instance = conf.find((entry) => entry.id === id);
      if (!instance) throw new Error(`${CYBERIA_CONF_INSTANCES_PATH} declares no ${id}`);
      return instance;
    }).filter((instance) => nodePath.resolve(instanceProjectPathFactory(instance)) === dir);
    // The gateway manifests embed each status page, so the pages come first.
    for (const instance of instances)
      for (const page of instance.customStatusPages || [])
        if (page?.status && page?.hostPath)
          buildCyberiaStatusPage({
            status: page.status,
            outputPath: nodePath.join(dir, page.hostPath),
            application: name,
            dev: options.dev,
          });
    const nodeFlags = options.nodeName ? ['--node-name', options.nodeName] : [];
    // Each manifest takes the pods the rollout profile of the catalog declares.
    const render = (cluster, env) => [cluster, '--env', env];
    for (const flags of options.dev
      ? [render('--kind', 'development')]
      : [render('--kind', 'development'), render('--kubeadm', 'production')])
      for (const { id } of instances)
        runUnderpostCommand([
          ...['run', 'instance-build-manifest', '--deploy-id', 'dd-cyberia', '--instance-id', id],
          ...flags,
          ...nodeFlags,
        ]);
    fs.removeSync(`${dir}/deploy`);
    fs.copySync('./deploy/lib', `${dir}/deploy/lib`);
    fs.copySync(`./deploy/${name}`, `${dir}/deploy/${name}`);
    const docs = { 'cyberia-server': 'game-server.md', 'cyberia-client': 'game-client.md' };
    fs.copyFileSync(`./src/client/public/docs/cyberia/explanation/${docs[name]}`, `${dir}/README.md`);
    for (const dockerfile of ['Dockerfile', 'Dockerfile.dev'])
      fs.copyFileSync(`./src/runtime/${name}/${dockerfile}`, `${dir}/${dockerfile}`);
    fs.copyFileSync(`./.github/workflows/${name}.cd.yml`, `${dir}/.github/workflows/${name}.cd.yml`);
  };

  /**
   * Writes the deployment checkout: the dd-cyberia conf and package manifest, the runtime images and the
   * manifests. Each of the three trees is rebuilt whole, so nothing the topology no longer declares stays.
   */
  const buildDeploymentCheckout = async () => {
    const deployment = deploymentRoot();
    if (!fs.existsSync(deployment))
      runUnderpostCommand(['sync', deployment, releaseRepository(DEPLOYMENT_SOURCE).repository]);
    for (const tree of ['conf', 'images', 'manifests']) fs.removeSync(`${deployment}/${tree}`);
    runUnderpostCommand(['release', '--cluster-manifests']);
    for (const file of fs.readdirSync('.').filter((name) => /^underpost\.config\.dd.*\.js$/.test(name)))
      fs.removeSync(file);
    runPackageScript('docker:generate', process.env);
    // The rendered stack is public; the operator compose.env never leaves engine-private.
    fs.copySync('./engine-private/conf/dd-cyberia/docker-compose/cyberia', './src/runtime/engine-cyberia', {
      filter: (src) => nodePath.basename(src) !== 'compose.env',
    });
    const conf = `${deployment}/conf/dd-cyberia`;
    fs.mkdirpSync(conf);
    for (const file of [
      'conf.server.json',
      'conf.client.json',
      'conf.cron.json',
      'conf.ssr.json',
      'conf.volume.json',
      'conf.instances.json',
    ])
      fs.copyFileSync(`./engine-private/conf/dd-cyberia/${file}`, `${conf}/${file}`);
    // The deploy's package manifest under the product identity, from the builder of every generated manifest.
    runUnderpostCommand(['package', 'dd-cyberia', '--write-manifest', `${conf}/package.json`]);
    // The public env of an image: the placeholders of the stack, and the base port of its environment.
    const composeEnv = fs.readFileSync('./src/runtime/engine-cyberia/compose.env.example', 'utf8');
    for (const env of ['production', 'development', 'test'])
      fs.writeFileSync(
        `${conf}/.env.${env}`,
        `${composeEnv.trimEnd()}\nPORT=${deployBasePortFactory('dd-cyberia', env)}\n`,
        'utf8',
      );
    // The staged CLI package is a build-context artifact, never deployment state.
    fs.copySync('./src/runtime/engine-cyberia', `${deployment}/images/engine-cyberia`, {
      filter: (src) => nodePath.basename(src) !== STAGED_CLI_PACKAGE,
    });
    fs.copySync('./manifests/deployment/dd-cyberia-development/.', `${deployment}/images/engine-cyberia/.`);
    for (const [name, id] of [
      ['cyberia-client', 'mmo-client'],
      ['cyberia-server', 'mmo-server'],
    ]) {
      fs.copySync(`./src/runtime/${name}`, `${deployment}/images/${name}`);
      fs.copySync(
        `./engine-private/conf/dd-cyberia/instances/${id}/build/development/.`,
        `${deployment}/images/${name}/.`,
      );
    }
    fs.copySync(`${checkoutDir('cyberia-server')}/manifests`, `${deployment}/manifests`);
    fs.copySync(`${checkoutDir('cyberia-client')}/manifests`, `${deployment}/manifests`);
    fs.copySync(
      './manifests/deployment/dd-cyberia-development',
      `${deployment}/manifests/deployments/dd-cyberia-development`,
    );
  };

  const GAME_BUILD_MESSAGE = 'Update build and deployment manifests';
  const CODE_GRAPH_MESSAGE = 'Update the code graph';

  /**
   * The build of each product repository, in build order: the deployment copies the game manifests. A
   * build with a commit message writes tracked files; the content build writes only its ignored artifact.
   */
  const RELEASE_BUILDS = {
    'cyberia-server': {
      build: (options) => {
        buildGameCheckout('cyberia-server', options);
        const outputPath = `${checkoutDir('cyberia-server')}/public/index.html`;
        runCommandSync(
          process.execPath,
          [process.argv[1], 'run-workflow', 'build-server-dashboard', '--output-path', outputPath],
          { inherit: true },
        );
      },
      message: () => GAME_BUILD_MESSAGE,
    },
    'cyberia-client': {
      build: (options) => buildGameCheckout('cyberia-client', options),
      message: () => GAME_BUILD_MESSAGE,
    },
    [CONTENT_SOURCE]: {
      build: () =>
        runCommandSync(process.execPath, ['bin/cyberia-content.js', 'pack'], { cwd: contentRoot(), inherit: true }),
    },
    [HARDHAT_SOURCE]: {
      build: () => {
        const root = hardhatRoot();
        fs.copySync(IDENTITY_VECTORS.source, nodePath.join(root, IDENTITY_VECTORS.copy));
        fs.copyFileSync(
          './src/client/public/docs/item-ledger/reference/object-layer-token-contract.md',
          nodePath.join(root, 'README.md'),
        );
      },
      message: () => 'Update the files the engine writes',
    },
    [DEPLOYMENT_SOURCE]: {
      build: buildDeploymentCheckout,
      message: (options) =>
        underpostCommandOutput([
          'release',
          '--change-summary',
          '--format',
          'message',
          ...(options.fromNCommit ? ['--from-n-commit', `${options.fromNCommit}`] : []),
        ]).trim() || 'Update deployment',
    },
  };

  /**
   * Commits the changes of a checkout under the given paths, when there are any.
   * @param {string} dir
   * @param {string} message
   * @param {string|string[]} [paths='.']
   */
  const commitCheckout = (dir, message, paths = '.') => {
    const pathspec = [paths].flat();
    declareSafeDirectory(dir);
    if (!gitOutput(['status', '--porcelain', '--', ...pathspec], { cwd: dir })) return;
    runGit(['add', '--', ...pathspec], { cwd: dir });
    runGit(['commit', '-q', '-m', message, '--', ...pathspec], { cwd: dir });
    logger.info(`Committed ${dir}: ${message.split('\n')[0]}`);
  };

  /**
   * Pushes a checkout to a repository, then tracks that repository as origin.
   * @param {{dir:string, target:string}} checkout
   * @param {boolean} [force] - Push with `-f`, which can rewrite the history of the repository.
   * @returns {boolean} False when the push fails; the origin then stays.
   */
  const publishCheckout = ({ dir, target }, force = false) => {
    declareSafeDirectory(dir);
    try {
      pushRepository({ path: dir, repository: target, force });
    } catch (error) {
      logger.error(`${dir} not pushed to ${target}: its origin stays (${error.reason})`);
      return false;
    }
    setOrigin({ path: dir, repository: target });
    return true;
  };

  const release = program
    .command('release')
    .option('-f, --force', 'Force the operation: publish pushes with -f')
    .option('--graphify', 'Build (build) and check (lock, publish) the code graphs, whatever the catalog sets')
    .option('--no-graphify', 'Neither build nor check the code graphs')
    .description(`The product repositories: profiles, builds, the deployment ${SOURCE_LOCK_FILE} and publication`);

  release
    .command('list')
    .option('--profile <profile>', `Only one profile: ${Object.keys(RELEASE_PROFILES).join(', ')}`)
    .option(
      '--locked',
      `Only the repositories the deployment ${SOURCE_LOCK_FILE} pins, with the revision as a fourth field`,
    )
    .description('Print `<name> <repository> <profile>` for each product repository')
    .action((options = {}) => {
      try {
        const lock = options.locked ? deploymentLock() : null;
        for (const { name, repository, profile } of lock ? lockedRepositories() : cyberiaCatalog.releaseRepositories) {
          if (!RELEASE_PROFILES[profile]) throw new Error(`${name}: unknown release profile "${profile}"`);
          if (options.profile && options.profile !== profile) continue;
          console.log(`${name} ${repository} ${profile}${lock ? ` ${lock.sources[name].revision}` : ''}`);
        }
      } catch (error) {
        logger.error(error.message);
        process.exit(1);
      }
    });

  cycleOption(release.command('build [names...]'))
    .option('--dev', 'Write only the development manifests of the game checkouts')
    .option(
      '--node-name <node-name>',
      'The node the hostPath volumes of the game manifests bind to (default: the workloads node of conf.cluster.json, then this host)',
    )
    .option('--commit', 'Commit what each build writes to the game and deployment checkouts, and each code graph')
    .option('--from-n-commit <n>', 'The engine commits the deployment commit message sums up', '1')
    .description(
      'Set the release instances in conf.instances.json, then build the named product repositories and their ' +
        'code graphs. With no names: the shared runtime contract, every repository, then the secret scan',
    )
    .action(async (names = [], options = {}, command) => {
      try {
        await forCycle(options, { operation: RELEASE_OPERATIONS.build, commandId: 'release build' }, async () => {
          const graphs = codeGraphs(command.optsWithGlobals().graphify);
          for (const name of names)
            if (!RELEASE_BUILDS[name] && !graphs[name])
              throw new Error(`${releaseRepository(name).name} has nothing to build`);
          writeReleaseVariants();
          // Every build reads the ports that the route table assigns.
          runUnderpostCommand(['client', 'sync-data-deploy']);
          if (!names.length) logger.info('Runtime contract', await generateStatContract());
          for (const name of new Set([...Object.keys(RELEASE_BUILDS), ...Object.keys(graphs)])) {
            if (names.length && !names.includes(name)) continue;
            const dir = checkoutDir(name);
            const { build, message } = RELEASE_BUILDS[name] ?? {};
            // The graph comes first: a content pack records the commit it builds from.
            if (graphs[name]) {
              try {
                runUnderpostCommand(['graphify', dir, '--out', graphs[name]]);
              } catch (error) {
                throw new Error(`${name}: ${error.message}; --no-graphify builds without the code graph`);
              }
              if (options.commit && !message) commitCheckout(dir, CODE_GRAPH_MESSAGE, graphPaths(graphs[name]));
            }
            if (!build) continue;
            await build(options);
            if (options.commit && message) commitCheckout(dir, message(options));
          }
          if (!names.length) runCommandSync('npm', ['run', 'security:secrets:ci'], { inherit: true });
          return { summary: { names, commit: Boolean(options.commit) } };
        });
      } catch (error) {
        logger.error(error.message);
        process.exit(exitCodeOf(error));
      }
    });

  cycleOption(release.command('lock'))
    .option('--commit', `Commit ${SOURCE_LOCK_FILE} in the deployment checkout`)
    .description(
      `Pin the committed revision of each product repository, and the content artifact, in the deployment ${SOURCE_LOCK_FILE}`,
    )
    .action(async (options = {}, command) => {
      try {
        await forCycle(options, { operation: RELEASE_OPERATIONS.lock, commandId: 'release lock' }, async () => {
          const sources = {};
          for (const { name, repository } of lockedRepositories()) {
            const dir = checkoutDir(name);
            if (!fs.existsSync(`${dir}/.git`)) throw new Error(`${dir} is not a checkout of ${repository}`);
            if (gitOutput(['status', '--porcelain'], { cwd: dir }))
              throw new Error(`${dir} has uncommitted changes: commit them before a lock`);
            sources[name] = { repository, revision: headRevision(dir) };
          }
          const content = contentLockEntry(contentArtifact().manifest);
          const checkout = sources[CONTENT_SOURCE];
          if (content.repository !== checkout.repository || content.revision !== checkout.revision)
            throw new Error(
              `The content artifact is ${content.repository} at ${content.revision}, not ${checkout.revision}: build ${CONTENT_SOURCE} first`,
            );
          assertFreshGraphs(
            Object.fromEntries(Object.entries(sources).map(([name, { revision }]) => [name, revision])),
            command.optsWithGlobals().graphify,
          );
          sources[CONTENT_SOURCE] = content;
          const lock = writeSourceLockFile(deploymentLockPath(), sources);
          const revisions = Object.fromEntries(Object.entries(lock.sources).map(([name, { revision }]) => [name, revision]));
          logger.info(`Locked ${deploymentLockPath()}`, revisions);
          if (options.commit) commitCheckout(deploymentRoot(), 'Lock the deployment sources', SOURCE_LOCK_FILE);
          return { summary: { sources: revisions, commit: Boolean(options.commit) }, references: { lockedSources: revisions } };
        });
      } catch (error) {
        logger.error(error.message);
        process.exit(exitCodeOf(error));
      }
    });

  release
    .command('verify')
    .description(`Check that the installed content artifact is the one the deployment ${SOURCE_LOCK_FILE} pins`)
    .action(() => {
      try {
        verifyLockedSource(deploymentLock(), CONTENT_SOURCE, contentLockEntry(contentArtifact().manifest));
        logger.info(`The content artifact is the one ${deploymentLockPath()} pins`);
      } catch (error) {
        logger.error(error.message);
        process.exit(1);
      }
    });

  cycleOption(release.command('publish [names...]'))
    .addOption(
      new Option(
        '--channel <channel>',
        'The source channel to push to: public (<repository>) or private (<repository>-private)',
      )
        .choices(SOURCE_CHANNELS)
        .makeOptionMandatory(),
    )
    .option(
      '--dry-run',
      'Print each destination with its branch, remote head and local head, track it as origin, and list the commits it lacks; push nothing',
    )
    .description(
      'Push the named product checkouts (default: all of them) to the repositories of one source channel, and ' +
        'track them as origin. The deployment goes last, once every other named checkout is pushed. A Git write only: ' +
        'no package or image is published',
    )
    .action(async (names = [], options = {}, command) => {
      const { force, graphify } = command.optsWithGlobals();
      const published = (name) => !names.length || names.includes(name);
      const operation = options.dryRun ? 'source.publish-plan' : RELEASE_OPERATIONS.publish;
      try {
        await forCycle(options, { operation, commandId: 'release publish' }, async () => {
          for (const name of names) releaseRepository(name);
          // The graphs are checked at the revisions the lock pins, and nothing is pushed while one is stale.
          if (Object.keys(codeGraphs(graphify)).some(published))
            assertFreshGraphs(
              Object.fromEntries(
                Object.entries(deploymentLock().sources)
                  .filter(([name]) => published(name))
                  .map(([name, { revision }]) => [name, revision]),
              ),
              graphify,
            );
          const channel = assertSourceChannel(options.channel);
          const checkouts = [...lockedRepositories(), releaseRepository(DEPLOYMENT_SOURCE)]
            .filter(({ name }) => published(name))
            .map(({ name, repository }) => ({
              name,
              dir: checkoutDir(name),
              target: channelRepository(repository, channel),
            }));
          if (options.dryRun) {
            for (const { dir, target } of checkouts) {
              const branch = gitOutput(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir });
              const url = remoteUrlFactory(target);
              const remoteHead = gitOutput(['ls-remote', '--', url, 'HEAD'], { remote: url, allowFailure: true }).split(/\s/)[0];
              logger.info(
                `${dir} → ${target} ${branch}: ${remoteHead || '(empty)'} → ${headRevision(dir)}${force ? ' (force)' : ''}`,
              );
              declareSafeDirectory(dir);
              setOrigin({ path: dir, repository: target });
              runUnderpostCommand(['status', dir, '--log', '--unpushed']);
            }
            return { summary: { channel, dryRun: true, checkouts: checkouts.map(({ name }) => name) } };
          }
          const failed = [];
          for (const checkout of checkouts) {
            if (checkout.name === DEPLOYMENT_SOURCE && failed.length) {
              logger.error(`${checkout.dir} not pushed: its lock pins ${failed.join(', ')}`);
              failed.push(checkout.dir);
            } else if (!publishCheckout(checkout, force)) failed.push(checkout.dir);
          }
          if (failed.length) throw failure('failed', `Not published: ${failed.join(', ')}`);
          return { summary: { channel, published: checkouts.map(({ name }) => name) } };
        });
      } catch (error) {
        logger.error(error.message);
        process.exit(exitCodeOf(error));
      }
    });

  release
    .command('clean [names...]')
    .description(
      'Discard every change not committed in the named checkouts a build writes (default: all of them); commits stay',
    )
    .action((names = []) => {
      const written = Object.keys(RELEASE_BUILDS).filter((name) => RELEASE_BUILDS[name].message);
      const unknown = names.filter((name) => !written.includes(name));
      if (unknown.length) {
        logger.error(`A build writes no tracked file of ${unknown.join(', ')}: name ${written.join(', ')}`);
        process.exit(1);
      }
      for (const dir of (names.length ? names : written).map(checkoutDir)) {
        declareSafeDirectory(dir);
        runUnderpostCommand(['discard', dir, '--force', '--root']);
      }
    });

  // An unknown command that `underpost` serves names that command, and never runs it.
  program.on('command:*', ([name]) => {
    if (!isUnderpostCommand(name)) return program.unknownCommand();
    program.error(`error: unknown command '${name}': it is an underpost command, run \`underpost ${name}\``, {
      code: 'commander.unknownCommand',
    });
  });

  // An import reads the command tree; only the entry point parses a command line.
  if (import.meta.main !== false) await program.parseAsync();
} catch (error) {
  // Every error exits non-zero, so a CI parent sees the failure.
  logger.error(error);
  process.exit(1);
}

export { program, openLifecycleShare, openLifecycleStore, reachDeployDb };
