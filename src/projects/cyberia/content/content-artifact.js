/**
 * The engine side of the Cyberia content artifact.
 *
 * The artifact is data: `dist/manifest.json` and the files it lists, built by `cyberia-content`.
 * Its root is a `cyberia-content` source checkout, or a packed artifact of the same layout. The root
 * is resolved only when a content operation asks for it, so every other operation runs without it.
 * A release database holds a copy of the files a running engine reads, and an engine that serves
 * the release reads that copy. The artifact is the only content source: a missing, altered or
 * unsupported artifact fails, and nothing falls back. This module also imports the compiled
 * document families into the operational models and audits serialized content against the artifact.
 *
 * @module src/projects/cyberia/content/content-artifact.js
 * @namespace CyberiaContentArtifact
 */
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { productCheckoutPath } from '@underpostnet/runtime/release';
import { isObjectLayerCid, objectLayerIdentity } from '../../../api/object-layer/object-layer.identity.js';
import {
  collectInstanceItemIds,
  collectSummonedItemIds,
  isMaterialItemId,
} from '../../../api/cyberia-instance/cyberia-instance-items.js';
import { STAT_TYPES } from '../../../client/components/cyberia/SharedDefaultsCyberia.js';
import { revisionGuard } from '../../../runtime/express/storage/revision.js';
import {
  bindItem,
  composeItemDefinition,
  findAllBoundDefinitions,
  findBoundDefinition,
  publishItemDefinition,
} from '../catalog/object-layer-catalog.js';
import { economyDocument, readEconomy, replaceEconomy } from '../economy/economy-policy.js';
import { bindingConflicts, releaseInstanceCodes, snapshotBindings } from './release-content.js';

/** The artifact layout and document shapes this engine reads. */
export const CONTENT_SCHEMA_VERSION = 13;

/**
 * The document families of the artifact by file name, in import order: a family names only what
 * an earlier one holds. The foundation and each saga carry one file per family.
 * @memberof CyberiaContentArtifact
 */
export const CONTENT_FAMILIES = Object.freeze({
  objectLayers: 'object-layers',
  entityTypeDefaults: 'entity-type-defaults',
  skills: 'skills',
  maps: 'maps',
  quests: 'quests',
  dialogues: 'dialogues',
  markets: 'markets',
  actions: 'actions',
  economies: 'economies',
});

const ENGINE_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

/**
 * A checkout the engine works with: the path its variable names, else the product checkout of the private release the
 * host deploys, else the one nested in the engine.
 * @param {string} variable - The environment variable that overrides it.
 * @param {string} name - The directory of the nested checkout.
 * @returns {string}
 * @memberof CyberiaContentArtifact
 */
export const checkoutRoot = (variable, name) =>
  path.resolve(process.env[variable] || productCheckoutPath(name, ENGINE_ROOT));

/**
 * The content artifact root: `CYBERIA_CONTENT_ROOT`, or the nested `cyberia-content` checkout.
 * @memberof CyberiaContentArtifact
 */
export const contentRoot = () => checkoutRoot('CYBERIA_CONTENT_ROOT', 'cyberia-content');

/**
 * The deployment checkout: `CYBERIA_DEPLOYMENT_ROOT`, or the nested `cyberia-deployment` checkout.
 * @memberof CyberiaContentArtifact
 */
export const deploymentRoot = () => checkoutRoot('CYBERIA_DEPLOYMENT_ROOT', 'cyberia-deployment');

/**
 * Whether the content root is a source checkout. A packed artifact has no sources.
 * @returns {boolean}
 * @memberof CyberiaContentArtifact
 */
export const hasContentSources = () => fs.existsSync(path.join(contentRoot(), 'src'));

/**
 * Whether the content sources are a git checkout: a copy someone commits. An image carries the
 * sources without their history, so it can generate and check but holds nothing a commit keeps.
 * @returns {boolean}
 * @memberof CyberiaContentArtifact
 */
export const hasContentCheckout = () => hasContentSources() && fs.existsSync(path.join(contentRoot(), '.git'));

/**
 * The sources of the content root: where an export and the runtime contract land. A packed
 * artifact is never written to.
 * @returns {string}
 * @throws {Error} When the content root is not a source checkout.
 * @memberof CyberiaContentArtifact
 */
export function contentSources() {
  if (!hasContentSources()) throw new Error(`${contentRoot()} is not a cyberia-content source checkout`);
  return path.join(contentRoot(), 'src');
}

/**
 * The source directory of one instance: where its export lands.
 * @param {string} code - Instance code.
 * @returns {string}
 * @memberof CyberiaContentArtifact
 */
export const instanceSourceDir = (code) => path.join(contentSources(), 'content', 'instances', code);

/**
 * The items the release instances of the content checkout bind to different definitions.
 * @returns {string[]} {@link bindingConflicts} lines.
 * @memberof CyberiaContentArtifact
 */
export const sourceBindingConflicts = () =>
  bindingConflicts(
    Object.fromEntries(releaseInstanceCodes().map((code) => [code, snapshotBindings(instanceSourceDir(code))])),
  );

/**
 * The directory of the saga packages of the content checkout.
 * @returns {string}
 * @memberof CyberiaContentArtifact
 */
export const sagaSourceDir = () => path.join(contentSources(), 'content', 'sagas');

/** The configuration file of a content checkout. */
const CONTENT_CONFIG_FILE = 'cyberia-content.config.js';

/** The ignored saga codes of the configuration file as the content loader last read it, by file stamp. */
let ignoredRead = { stamp: '', codes: new Set() };

/**
 * The saga codes the configuration of the content checkout ignores (`ignoreSagas`), as the content
 * loader reads them: `cyberia-content config` runs again only when the file changes. None on a host
 * with no content sources or no configuration file: an artifact holds no ignored saga.
 * @returns {Set<string>}
 * @memberof CyberiaContentArtifact
 */
export function ignoredSagas() {
  const root = contentRoot();
  const file = path.join(root, CONTENT_CONFIG_FILE);
  if (!hasContentSources() || !fs.existsSync(file)) return new Set();
  const { mtimeMs, size } = fs.statSync(file);
  const stamp = `${root}:${mtimeMs}:${size}`;
  if (ignoredRead.stamp !== stamp) {
    const out = execFileSync(process.execPath, [path.join(root, 'bin', 'cyberia-content.js'), 'config'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    ignoredRead = { stamp, codes: new Set(JSON.parse(out).ignoreSagas.map(({ code }) => code)) };
  }
  return ignoredRead.codes;
}

/**
 * Refuses a saga the content configuration ignores: it exists for no import, workflow or publication.
 * @param {string} code
 * @throws {Error} 409 for an ignored saga.
 * @memberof CyberiaContentArtifact
 */
export function assertSagaOperable(code) {
  if (ignoredSagas().has(code))
    throw Object.assign(
      new Error(
        `Saga ${code} is ignored by ${CONTENT_CONFIG_FILE} (ignoreSagas): remove it from that list to import or author it`,
      ),
      { status: 409, expected: true },
    );
}

/** The directory of global content in the artifact and in the content sources. */
export const GLOBAL_CONTENT_DIR = 'global';

/**
 * The source directory of the global content: where its export lands, one file per definition.
 * @returns {string}
 * @memberof CyberiaContentArtifact
 */
export const globalContentSourceDir = () => path.join(contentSources(), 'content', GLOBAL_CONTENT_DIR);

/**
 * The source directory a live export writes for one of its names: the global content, or a world.
 * @param {string} name - {@link GLOBAL_CONTENT_DIR} or an instance code.
 * @returns {string}
 * @memberof CyberiaContentArtifact
 */
export const exportSourceDir = (name) =>
  name === GLOBAL_CONTENT_DIR ? globalContentSourceDir() : instanceSourceDir(name);

/**
 * The sha256 of the files of some directories: each relative path and its bytes, in path order.
 * @param {string[]} dirs - Absent directories hold nothing.
 * @returns {string} `sha256:<hex>`.
 * @memberof CyberiaContentArtifact
 */
export const treeDigest = (dirs) => {
  const hash = crypto.createHash('sha256');
  for (const dir of dirs.filter((entry) => fs.existsSync(entry)))
    for (const file of fs.readdirSync(dir, { recursive: true }).sort())
      if (fs.statSync(path.join(dir, file)).isFile())
        hash.update(`${path.basename(dir)}/${file}\0`).update(fs.readFileSync(path.join(dir, file)));
  return `sha256:${hash.digest('hex')}`;
};

/**
 * Whether the content root holds a built artifact. Callers that only run in a full workspace skip
 * without one, as they do without the other sibling checkouts.
 * @returns {boolean}
 * @memberof CyberiaContentArtifact
 */
export const hasContentArtifact = () => fs.existsSync(path.join(contentRoot(), 'dist', 'manifest.json'));

const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const REVISION_PATTERN = /^[0-9a-f]{40}$/;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

const sha256 = (data) => `sha256:${crypto.createHash('sha256').update(data).digest('hex')}`;

/** The content digest: the sha256 of one `<path> <digest>` line per file, in path order. */
const contentDigest = (files) =>
  sha256(
    Object.keys(files)
      .sort()
      .map((file) => `${file} ${files[file]}\n`)
      .join(''),
  );

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isCodeList = (value) => Array.isArray(value) && value.every((code) => typeof code === 'string' && code);

/**
 * The collection in which a release database holds its content artifact.
 * @memberof CyberiaContentArtifact
 */
export const RELEASE_ARTIFACT_COLLECTION = 'cyberia-content-artifact';

/**
 * The collection in which a release database keeps the import files of its artifact while the
 * release builds, so a retry imports them instead of building the artifact again.
 * @memberof CyberiaContentArtifact
 */
export const RELEASE_IMPORT_COLLECTION = 'cyberia-content-artifact-import';

const MANIFEST_FILE = 'manifest.json';

/** The files only an import reads: the instance backups and the global content. */
const IMPORT_ONLY = Object.freeze(['instances/', 'global/']);

const isImportFile = (file) => IMPORT_ONLY.some((prefix) => file.startsWith(prefix));

/** The files a running engine reads: every file an import alone does not read. */
const runtimeFiles = (manifest) =>
  Object.keys(manifest.files)
    .filter((file) => !isImportFile(file))
    .sort();

/** The reason a manifest is invalid, or '' when it is valid. */
function manifestDefect(manifest) {
  if (!isPlainObject(manifest)) return 'the manifest is not an object';
  if (typeof manifest.repository !== 'string' || !manifest.repository) return 'repository is missing';
  if (!REVISION_PATTERN.test(manifest.sourceRevision ?? '')) return 'sourceRevision is not a commit id';
  if (!Number.isInteger(manifest.schemaVersion) || manifest.schemaVersion < 1) return 'schemaVersion is missing';
  if (!DIGEST_PATTERN.test(manifest.contentDigest ?? '')) return 'contentDigest is not a sha256 digest';
  if (!isPlainObject(manifest.build)) return 'build is missing';
  if (!isCodeList(manifest.instances) || !isCodeList(manifest.sagas)) return 'instances and sagas must be code lists';
  if (!Array.isArray(manifest.global) || !manifest.global.every(isObjectLayerCid))
    return 'global must list Object Layer CIDs';
  if (!isPlainObject(manifest.files) || !Object.values(manifest.files).every((digest) => DIGEST_PATTERN.test(digest)))
    return 'files must map each artifact path to a sha256 digest';
  return '';
}

/** Parses and checks a manifest: its fields, its version, its schema and its content digest. */
function verifiedManifest(text) {
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    throw new Error(`Invalid content artifact: ${error.message}`);
  }
  if (!VERSION_PATTERN.test(manifest?.contentVersion ?? ''))
    throw new Error('The content artifact names no content version');
  const defect = manifestDefect(manifest);
  if (defect) throw new Error(`Invalid content artifact: ${defect}`);
  if (manifest.schemaVersion !== CONTENT_SCHEMA_VERSION)
    throw new Error(
      `Content artifact schema ${manifest.schemaVersion} is not supported; this engine reads ${CONTENT_SCHEMA_VERSION}`,
    );
  if (contentDigest(manifest.files) !== manifest.contentDigest)
    throw new Error('Content digest mismatch: the file list does not match contentDigest');
  return manifest;
}

/** An opened artifact over the bytes of its files: every read checks the digest of the file it returns. */
function artifactReader(manifest, bytesOf, instanceDir) {
  const read = (file) => {
    const expected = manifest.files[file];
    if (!expected) throw new Error(`The content artifact holds no ${file}`);
    const data = bytesOf(file);
    if (!data) throw new Error(`Invalid content artifact: ${file} is missing`);
    if (sha256(data) !== expected) throw new Error(`Content digest mismatch: ${file}`);
    return data;
  };
  return {
    manifest,
    read,
    json: (file) => JSON.parse(read(file).toString('utf8')),
    instanceDir(code) {
      if (!manifest.instances.includes(code)) throw new Error(`The content artifact holds no instance ${code}`);
      return instanceDir(code, read);
    },
    globalContent(cid) {
      if (!manifest.global.includes(cid)) throw new Error(`The content artifact holds no global content ${cid}`);
      return read(`global/${cid}.json`).toString('utf8');
    },
  };
}

/**
 * Opens and verifies the artifact of a content root. Open checks the manifest, the schema and the
 * content digest; every read checks the digest of the file it returns.
 * @param {string} [root] - {@link contentRoot} by default.
 * @returns {{manifest:Object, read:(file:string)=>Buffer, json:(file:string)=>any, instanceDir:(code:string)=>string}}
 * @throws {Error} When the artifact is missing, invalid, unversioned, unsupported or altered.
 * @memberof CyberiaContentArtifact
 */
export function openContentArtifact(root = contentRoot()) {
  const dist = path.join(root, 'dist');
  const manifestFile = path.join(dist, MANIFEST_FILE);
  if (!fs.existsSync(manifestFile))
    throw new Error(`No content artifact at ${dist}: build it in cyberia-content, or set CYBERIA_CONTENT_ROOT`);
  const manifest = verifiedManifest(fs.readFileSync(manifestFile, 'utf8'));
  const target = (file) => path.join(dist, file);
  return artifactReader(
    manifest,
    (file) => (fs.existsSync(target(file)) ? fs.readFileSync(target(file)) : null),
    (code, read) => {
      const prefix = `instances/${code}/`;
      for (const file of Object.keys(manifest.files).filter((name) => name.startsWith(prefix))) read(file);
      return path.join(dist, 'instances', code);
    },
  );
}

/**
 * Stores the files a running engine reads in a release database: the manifest and every file but
 * the instance backups and the global content, one document per file. Replaces what the database held.
 * @param {import('mongodb').Db} db - The release database.
 * @param {Object} opened - {@link openContentArtifact} output.
 * @returns {Promise<number>} The files stored, the manifest included.
 * @memberof CyberiaContentArtifact
 */
export async function storeContentArtifact(db, opened) {
  const documents = [
    { _id: MANIFEST_FILE, data: JSON.stringify(opened.manifest) },
    ...runtimeFiles(opened.manifest).map((file) => ({ _id: file, data: opened.read(file).toString('utf8') })),
  ];
  const collection = db.collection(RELEASE_ARTIFACT_COLLECTION);
  await collection.deleteMany({});
  await collection.insertMany(documents);
  return documents.length;
}

/**
 * Opens the content artifact a release database holds. It is verified as the artifact on disk is,
 * every file at once, and it must be the content the release records. It holds no instance backups
 * and no global content.
 * @param {import('mongodb').Db} db - The release database.
 * @param {string} digest - The content digest the release records.
 * @returns {Promise<Object>} An opened artifact, as {@link openContentArtifact} returns one, and
 *   `files`: the stored files it verified.
 * @throws {Error} When the database holds no artifact, another artifact, or an incomplete or altered one.
 * @memberof CyberiaContentArtifact
 */
export async function loadContentArtifact(db, digest) {
  const stored = new Map(
    (await db.collection(RELEASE_ARTIFACT_COLLECTION).find({}).toArray()).map(({ _id, data }) => [_id, data]),
  );
  if (!stored.has(MANIFEST_FILE)) throw new Error(`No content artifact in ${db.databaseName}`);
  const manifest = verifiedManifest(stored.get(MANIFEST_FILE));
  if (manifest.contentDigest !== digest)
    throw new Error(
      `${db.databaseName} holds content ${manifest.contentDigest}; the release records ${digest || 'no content'}`,
    );
  const opened = artifactReader(
    manifest,
    (file) => (stored.has(file) ? Buffer.from(stored.get(file), 'utf8') : null),
    (code) => {
      throw new Error(`A release database holds no instance backup: import ${code} from the content artifact`);
    },
  );
  const files = runtimeFiles(manifest);
  for (const file of files) opened.read(file);
  return { ...opened, files };
}

/**
 * Stores the files only an import reads in a release database: the instance backups and the global
 * content, one document per file. Replaces what the collection held.
 * @param {import('mongodb').Db} db - The release database.
 * @param {Object} opened - {@link openContentArtifact} output.
 * @returns {Promise<number>} The files stored.
 * @memberof CyberiaContentArtifact
 */
export async function stageImportArtifact(db, opened) {
  const files = Object.keys(opened.manifest.files).filter(isImportFile).sort();
  const collection = db.collection(RELEASE_IMPORT_COLLECTION);
  await collection.deleteMany({});
  for (let index = 0; index < files.length; index += 50)
    await collection.insertMany(
      files.slice(index, index + 50).map((file) => ({ _id: file, data: opened.read(file).toString('utf8') })),
    );
  return files.length;
}

/**
 * Writes the whole artifact a release database holds to a content root: the manifest, the runtime
 * files and the staged import files, each checked against the manifest.
 * @param {import('mongodb').Db} db - The release database.
 * @param {string} digest - The content digest the release records.
 * @param {string} root - An empty directory.
 * @returns {Promise<string>} The content root, ready for {@link openContentArtifact}.
 * @throws {Error} When the database holds another, an incomplete or an altered artifact.
 * @memberof CyberiaContentArtifact
 */
export async function materializeContentArtifact(db, digest, root) {
  const stored = await loadContentArtifact(db, digest);
  const imports = new Map(
    (await db.collection(RELEASE_IMPORT_COLLECTION).find({}).toArray()).map(({ _id, data }) => [_id, data]),
  );
  const dist = path.join(root, 'dist');
  for (const [file, expected] of Object.entries(stored.manifest.files)) {
    const data = isImportFile(file)
      ? imports.has(file)
        ? Buffer.from(imports.get(file), 'utf8')
        : null
      : stored.read(file);
    if (!data) throw new Error(`${db.databaseName} holds no ${file}: build the release artifact again`);
    if (sha256(data) !== expected) throw new Error(`Content digest mismatch: ${file}`);
    fs.mkdirSync(path.dirname(path.join(dist, file)), { recursive: true });
    fs.writeFileSync(path.join(dist, file), data);
  }
  fs.writeFileSync(path.join(dist, MANIFEST_FILE), JSON.stringify(stored.manifest));
  openContentArtifact(root);
  return root;
}

/**
 * Removes the staged import files of a release database: a validated release imports nothing more.
 * @param {import('mongodb').Db} db - The release database.
 * @returns {Promise<void>}
 * @memberof CyberiaContentArtifact
 */
export async function dropImportArtifact(db) {
  await db.collection(RELEASE_IMPORT_COLLECTION).deleteMany({});
}

let workspaceArtifact;
let served = null;

/** Freezes a value and everything it holds: the runtime data one process shares stays as the artifact holds it. */
const deepFreeze = (value) => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const entry of Object.values(value)) deepFreeze(entry);
  }
  return value;
};

/** One document list per {@link CONTENT_FAMILIES} key, read from a directory of the artifact. */
const readFamilies = (opened, directory) =>
  Object.fromEntries(
    Object.entries(CONTENT_FAMILIES).map(([family, file]) => [family, opened.json(`${directory}/${file}.json`)]),
  );

/** The runtime data of an opened artifact. Its foundation is deeply frozen. */
function runtimeArtifact(opened) {
  const foundation = deepFreeze(readFamilies(opened, 'foundation'));
  return Object.freeze({
    manifest: deepFreeze(opened.manifest),
    foundation,
    baseline: deepFreeze(opened.json('foundation/baseline.json')),
    itemBaseline: deepFreeze(opened.json('foundation/item-baseline.json')),
    byItemId: new Map(foundation.objectLayers.map((item) => [item.itemId, item])),
    context: deepFreeze(opened.json('context.json')),
    procedural: deepFreeze({
      templates: opened.json('procedural/genesis-templates.json'),
      ...opened.json('procedural/palettes.json'),
    }),
    sagaRecord(code) {
      if (!opened.manifest.sagas.includes(code)) throw new Error(`The content artifact holds no saga ${code}`);
      return opened.json(`sagas/${code}/saga.json`);
    },
    saga(code) {
      return {
        saga: this.sagaRecord(code),
        instance: opened.json(`sagas/${code}/instance.json`),
        families: readFamilies(opened, `sagas/${code}`),
      };
    },
    instanceDir: opened.instanceDir,
    globalContent: opened.globalContent,
  });
}

/**
 * The verified content artifact of the content this process serves: the copy the served release
 * holds ({@link serveContentArtifact}), else the artifact on disk, opened once per build
 * ({@link refreshWorkspaceArtifact}).
 * @returns {{manifest:Object, foundation:Object<string,Object[]>, baseline:ReadonlyArray<Object>,
 *   itemBaseline:Object<string,string>, byItemId:Map<string,Object>, context:Object,
 *   procedural:{templates:Object[], families:string[], palettes:Object[]}, sagaRecord:(code:string)=>Object,
 *   saga:(code:string)=>{saga:Object, instance:Object, families:Object<string,Object[]>}, instanceDir:(code:string)=>string,
 *   globalContent:(cid:string)=>string}} `baseline` holds the entity-type defaults every world resolves
 *   against; `itemBaseline` the item label a new item of each type takes its function from; `context` is
 *   the index of every definition and its references; `procedural` the Genesis Templates and the palette
 *   families and templates; `globalContent` the text of one `global/<cid>.json` file.
 * @throws {Error} When the artifact is missing, invalid, altered or of an unsupported schema.
 * @memberof CyberiaContentArtifact
 */
export function contentArtifact() {
  if (served?.error) throw served.error;
  if (served) return served.artifact;
  return (workspaceArtifact ??= runtimeArtifact(openContentArtifact()));
}

/**
 * {@link contentArtifact}, or null where the host holds none or it fails to load.
 * @returns {ReturnType<typeof contentArtifact>|null}
 * @memberof CyberiaContentArtifact
 */
export const optionalContentArtifact = () => {
  try {
    return contentArtifact();
  } catch {
    return null;
  }
};

/**
 * Makes the next read open the artifact on disk again when its manifest names another content
 * digest than the copy this process holds. A manifest that is missing or unreadable, as during a
 * build, changes nothing.
 * @returns {boolean} Whether the next read opens the artifact again.
 * @memberof CyberiaContentArtifact
 */
export function refreshWorkspaceArtifact() {
  if (!workspaceArtifact) return false;
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(contentRoot(), 'dist', MANIFEST_FILE), 'utf8'));
  } catch {
    return false;
  }
  if (manifest?.contentDigest === workspaceArtifact.manifest.contentDigest) return false;
  workspaceArtifact = undefined;
  return true;
}

/**
 * The output of a git command in a checkout, or '' when git cannot read it.
 * @param {string} root - The checkout.
 * @param {...string} args - The git arguments.
 * @returns {string}
 * @memberof CyberiaContentArtifact
 */
export const checkoutGit = (root, ...args) => {
  try {
    return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
};

const contentGit = (...args) => (hasContentSources() ? checkoutGit(contentRoot(), ...args) : '');

/**
 * The commit the content checkout is at; '' on a host with no content sources, or a checkout git
 * cannot read.
 * @returns {string}
 * @memberof CyberiaContentArtifact
 */
export const contentCheckoutRevision = () => contentGit('rev-parse', 'HEAD');

/**
 * Whether a file of the content checkout differs from its commit: changed, added or untracked.
 * @param {string} file - A path relative to the checkout root.
 * @returns {boolean}
 * @memberof CyberiaContentArtifact
 */
export const contentSourceChanged = (file) => Boolean(contentGit('status', '--porcelain', '--', file));

/**
 * Whether the content this process serves is built from the commit the content checkout is at. A
 * host with no content sources, or a checkout git cannot read, answers no checkout revision.
 * @returns {{sourceRevision:string, checkoutRevision:string, stale:boolean}} `stale` when the checkout
 *   holds a commit the served artifact does not: build cyberia-content and release it.
 * @throws {Error} When the served artifact cannot be read.
 * @memberof CyberiaContentArtifact
 */
export function contentFreshness() {
  const { sourceRevision } = contentArtifact().manifest;
  const checkoutRevision = contentCheckoutRevision();
  return { sourceRevision, checkoutRevision, stale: Boolean(checkoutRevision) && checkoutRevision !== sourceRevision };
}

/**
 * Makes this process read the artifact of the content it serves: the copy a release database
 * holds, or the artifact on disk while the workspace serves. A copy that fails to load fails every
 * read until a later call loads it.
 * @param {Object} [params]
 * @param {string} [params.releaseId] - The served release; empty while the workspace serves.
 * @param {import('mongodb').Db} [params.db] - The database of the release.
 * @param {string} [params.digest] - The content digest the release records.
 * @returns {Promise<{releaseId:string, error:string}>} {@link servedContentArtifact} after the call.
 * @memberof CyberiaContentArtifact
 */
export async function serveContentArtifact({ releaseId = '', db, digest = '' } = {}) {
  if ((served?.releaseId ?? '') === releaseId && !served?.error) return servedContentArtifact();
  if (!releaseId) served = null;
  else
    try {
      served = { releaseId, artifact: runtimeArtifact(await loadContentArtifact(db, digest)) };
    } catch (error) {
      served = { releaseId, error: new Error(`Content release ${releaseId}: ${error.message}`) };
    }
  return servedContentArtifact();
}

/**
 * The release whose artifact this process reads, and why it cannot, if it cannot.
 * @returns {{releaseId:string, error:string}} An empty release id while the workspace serves.
 * @memberof CyberiaContentArtifact
 */
export const servedContentArtifact = () => ({
  releaseId: served?.releaseId ?? '',
  error: served?.error?.message ?? '',
});

/**
 * The source lock entry of an artifact: its repository, its source revision and its content digest.
 * @param {Object} manifest - Artifact manifest.
 * @returns {{repository:string, revision:string, artifact:{digest:string}}}
 * @memberof CyberiaContentArtifact
 */
export const contentLockEntry = ({ repository, sourceRevision, contentDigest }) => ({
  repository,
  revision: sourceRevision,
  artifact: { digest: contentDigest },
});

/** What a new label starts with: no render until an artist draws it. */
const RENDERLESS = Object.freeze({ data: { render: {} } });

const ITEM_FIELDS = ['type', 'description', 'activable'];

/** The content fields a composed definition changes against the bound one. */
function changedFields(bound, next) {
  const fields = ITEM_FIELDS.filter((field) => bound.data?.item?.[field] !== next.data.item[field]).map(
    (field) => `item.${field}`,
  );
  for (const key of STAT_TYPES)
    if ((bound.data?.stats?.[key] ?? 0) !== next.data.stats[key]) fields.push(`stats.${key}`);
  if (bound.profile?.id !== next.profile.id || bound.profile?.version !== next.profile.version) fields.push('profile');
  return fields;
}

/** The definition an import stores for an artifact item, composed over the one its label is bound to. */
const composedOf = (item, bound) =>
  composeItemDefinition({ boundData: bound?.data ?? null, payload: item.payload, setOnInsert: RENDERLESS });

/**
 * The draft of an artifact item the catalog does not bind: the definition and the cid an import
 * stores for it, read without a write. The Procedural Engine draws from it before the publication.
 * @param {{payload:Object}} item - An artifact Object Layer item.
 * @returns {{cid:string, data:Object}}
 * @memberof CyberiaContentArtifact
 */
export function draftDefinition(item) {
  const definition = composedOf(item, null);
  return { cid: objectLayerIdentity(definition).cid, data: definition.data };
}

/**
 * The Object Layer item one source of an artifact defines for an item label: the foundation, or a
 * saga the artifact holds.
 * @param {ReturnType<typeof contentArtifact>|null} artifact
 * @param {string} itemId - The item label.
 * @param {string} source - `foundation` or a saga code.
 * @returns {{id:string, itemId:string, payload:Object}|null} Null when that source defines no such label.
 * @memberof CyberiaContentArtifact
 */
export function sourceObjectLayer(artifact, itemId, source) {
  if (!artifact) return null;
  if (source === 'foundation') return artifact.byItemId.get(itemId) ?? null;
  if (!artifact.manifest.sagas.includes(source)) return null;
  return artifact.saga(source).families.objectLayers.find((item) => item.itemId === itemId) ?? null;
}

/**
 * How one artifact item stands against the definition its label is bound to.
 * @param {{id:string, itemId:string, payload:Object}} item - An artifact Object Layer item.
 * @param {Object|null} bound - Plain bound Object Layer document, or null.
 * @returns {{id:string,itemId:string,status:'absent'|'in-sync'|'differs',cid:string,boundCid:string,fields:string[]}}
 * @memberof CyberiaContentArtifact
 */
export function planObjectLayer(item, bound) {
  const next = composedOf(item, bound);
  const { cid } = objectLayerIdentity(next);
  const entry = { id: item.id, itemId: item.itemId, cid, boundCid: bound?.cid ?? '', fields: [] };
  if (!bound) return { ...entry, status: 'absent' };
  if (bound.cid === cid) return { ...entry, status: 'in-sync' };
  return { ...entry, status: 'differs', fields: changedFields(bound, next) };
}

/**
 * The plan of artifact items against a deployment's catalog: each composed definition against the
 * definition its label is bound to. The plan compares identities, never item ids.
 * @param {Object} params
 * @param {Object[]} params.items - Artifact Object Layer items.
 * @param {import('../catalog/object-layer-catalog.js').CatalogModels} params.models
 * @returns {Promise<Object[]>} {@link planObjectLayer} entries, in item order.
 * @memberof CyberiaContentArtifact
 */
export async function planMaterialization({ items, models }) {
  const plan = [];
  for (const item of items) {
    const bound = await findBoundDefinition(models, item.itemId);
    plan.push(planObjectLayer(item, bound ? bound.toObject({ virtuals: false }) : null));
  }
  return plan;
}

/**
 * Writes what a plan calls for: every absent label, and every differing one when `rebind` is set.
 * A stored definition never changes: a rebind publishes a new one and moves the label, and the
 * previous definition stays. Idempotent.
 * @param {Object} params
 * @param {Object[]} params.plan - {@link planMaterialization} output.
 * @param {Object[]} params.items - The planned artifact items.
 * @param {import('../catalog/object-layer-catalog.js').CatalogModels} params.models
 * @param {Object} [params.options] - The API context of this host.
 * @param {boolean} [params.rebind=false]
 * @returns {Promise<Object[]>} The written entries, with the cid the label is bound to now.
 * @memberof CyberiaContentArtifact
 */
export async function materializeObjectLayers({ plan, items, models, options, rebind = false }) {
  const byId = new Map(items.map((item) => [item.id, item]));
  const written = [];
  for (const entry of plan) {
    if (entry.status === 'in-sync' || (entry.status === 'differs' && !rebind)) continue;
    const definition = await publishItemDefinition({
      models,
      payload: byId.get(entry.id).payload,
      setOnInsert: RENDERLESS,
      options,
    });
    await bindItem({
      models,
      itemId: entry.itemId,
      objectLayerCid: definition.cid,
      expectedCid: entry.boundCid,
      source: 'content',
      options,
    });
    written.push({ ...entry, cid: definition.cid });
  }
  return written;
}

/** Whether a stored document holds every value a compiled one holds. What else it stores never counts. */
export const holdsContent = (stored, expected) => {
  if (Array.isArray(expected))
    return (
      Array.isArray(stored) &&
      stored.length === expected.length &&
      expected.every((entry, index) => holdsContent(stored[index], entry))
    );
  if (expected !== null && typeof expected === 'object')
    return (
      stored !== null &&
      typeof stored === 'object' &&
      Object.keys(expected).every((key) => holdsContent(stored[key], expected[key]))
    );
  return (stored ?? null) === (expected ?? null);
};

/**
 * The natural key of an entity-type default: its entity type and its live items.
 * @param {{entityType:string, liveItemIds:string[]}} doc
 * @returns {{entityType:string, liveItemIds:string[]}}
 * @memberof CyberiaContentArtifact
 */
export const entityTypeDefaultKey = ({ entityType, liveItemIds }) => ({ entityType, liveItemIds });

/** Placement fields of a quest or an action: Studio sets them, and an import writes them only on insert. */
const PLACEMENT_FIELDS = Object.freeze(['sourceMapCode', 'sourceCellX', 'sourceCellY']);

/**
 * A quest or an action without its placement fields: what an import writes over a stored document.
 * @param {Object} doc
 * @returns {Object}
 * @memberof CyberiaContentArtifact
 */
export const withoutPlacement = (doc) =>
  Object.fromEntries(Object.entries(doc).filter(([key]) => !PLACEMENT_FIELDS.includes(key)));

/**
 * How a family is stored: its model, the natural key of a compiled document, the content an
 * import compares and writes, and whether a write counts a revision. A dialogue document is every
 * line of one code. A compiled map has no entities: Studio places them, and an import never writes them.
 */
const FAMILY_STORES = Object.freeze({
  entityTypeDefaults: { model: 'CyberiaEntityTypeDefault', key: entityTypeDefaultKey },
  skills: { model: 'CyberiaSkill', key: ({ triggerItemId }) => ({ triggerItemId }) },
  maps: { model: 'CyberiaMap', key: ({ code }) => ({ code }), revised: true },
  quests: { model: 'CyberiaQuest', key: ({ code }) => ({ code }), content: withoutPlacement, revised: true },
  dialogues: { model: 'CyberiaDialogue', key: ([{ code }]) => ({ code }) },
  markets: { model: 'CyberiaMarket', key: ({ code }) => ({ code }), revised: true },
  actions: { model: 'CyberiaAction', key: ({ code }) => ({ code }), content: withoutPlacement, revised: true },
});

/** The documents of a family as the store keeps them: dialogue lines grouped by code. */
const documentsOf = (family, documents) =>
  family === 'dialogues' ? [...Map.groupBy(documents, ({ code }) => code).values()] : documents;

const catalogOf = ({ ObjectLayer, CyberiaItemCatalog }) => ({ ObjectLayer, CyberiaItemCatalog });

const findStored = (Model, family, key, session) =>
  family === 'dialogues'
    ? Model.find(key, null, { session }).sort({ order: 1 }).lean()
    : Model.findOne(key, null, { session }).lean();

/**
 * The plan of compiled families against a store. A document or an Object Layer item is absent,
 * in sync, or differs. A stored document of a revised family also gives its id and revision; an economy
 * gives its revision, null when absent.
 * @param {Object} params
 * @param {Object<string,Object[]>} params.families - Compiled families, as {@link contentArtifact} reads them.
 * @param {Object} params.models - The content models and the catalog models.
 * @param {import('mongoose').ClientSession} [params.session] - Reads the documents in this session.
 * @returns {Promise<{objectLayers:Object[], documents:Object<string,Array<{doc:Object, status:string, stored?:Object}>>}>}
 * @memberof CyberiaContentArtifact
 */
export async function planContent({ families, models, session = null }) {
  const documents = {};
  for (const [family, { model, key, content = (doc) => doc, revised }] of Object.entries(FAMILY_STORES)) {
    documents[family] = [];
    for (const doc of documentsOf(family, families[family])) {
      const stored = await findStored(models[model], family, key(doc), session);
      const found = Array.isArray(stored) ? stored.length > 0 : !!stored;
      const status = !found ? 'absent' : holdsContent(stored, content(doc)) ? 'in-sync' : 'differs';
      documents[family].push({
        doc,
        status,
        ...(found && revised && { stored: { _id: stored._id, revision: stored.revision } }),
      });
    }
  }
  // An economy is one profile with its item rows, stored apart and compared whole in its canonical form.
  documents.economies = [];
  for (const doc of families.economies) {
    const [stored, profile] = await Promise.all([
      readEconomy(models, doc.code),
      models.CyberiaEconomy.findOne({ code: doc.code }, { revision: 1 }).lean(),
    ]);
    documents.economies.push({
      doc,
      status: !stored ? 'absent' : holdsContent(stored, economyDocument(doc)) ? 'in-sync' : 'differs',
      stored: { revision: profile?.revision ?? null },
    });
  }
  return {
    objectLayers: await planMaterialization({ items: families.objectLayers, models: catalogOf(models) }),
    documents,
  };
}

/** The natural key of a planned document: its family store key, the code of an economy. */
const documentKey = (family, doc) => JSON.stringify(FAMILY_STORES[family]?.key(doc) ?? { code: doc.code });

/**
 * Each entry of a content plan as a later import checks it: its key, its status against the store, the
 * version it writes (the cid of an item, the digest of a document) and the version it replaces (the
 * bound cid of an item, the stored revision of a revised document or an economy).
 * @param {{objectLayers:Object[], documents:Object<string,Object[]>}} plan - {@link planContent}.
 * @returns {Array<{key:string, status:string, target:string, base:(string|number|null)}>}
 * @memberof CyberiaContentArtifact
 */
export const contentPlanEntries = ({ objectLayers, documents }) => [
  ...objectLayers.map(({ id, status, cid, boundCid }) => ({
    key: `objectLayers:${id}`,
    status,
    target: cid,
    base: boundCid,
  })),
  ...Object.keys(documents)
    .sort()
    .flatMap((family) =>
      documents[family].map(({ doc, status, stored }) => ({
        key: `${family}:${documentKey(family, doc)}`,
        status,
        target: sha256(JSON.stringify(doc)),
        base: stored?.revision ?? null,
      })),
    ),
];

/**
 * The digest of a content plan: its {@link contentPlanEntries}. Two plans of the same documents have the
 * same digest only while the store did not change under them: a review publishes what it saw.
 * @param {{objectLayers:Object[], documents:Object<string,Object[]>}} plan - {@link planContent}.
 * @returns {string}
 * @memberof CyberiaContentArtifact
 */
export const contentPlanDigest = (plan) => sha256(JSON.stringify(contentPlanEntries(plan)));

/**
 * The planned entries the store holds neither as planned nor as written: what another writer changed
 * after the plan. An entry an import of the plan wrote since is in sync with the version it writes.
 * @param {Object[]} planned - {@link contentPlanEntries} of the plan.
 * @param {Object[]} current - {@link contentPlanEntries} of a plan of the same families now.
 * @returns {Array<{key:string, expected:Object, current:(Object|null)}>}
 * @memberof CyberiaContentArtifact
 */
export function unplannedEntries(planned, current) {
  const now = new Map(current.map((entry) => [entry.key, entry]));
  return planned.flatMap((entry) => {
    const live = now.get(entry.key) ?? null;
    const asPlanned = live?.status === entry.status && live.target === entry.target && live.base === entry.base;
    const written = live?.status === 'in-sync' && live.target === entry.target;
    return asPlanned || written ? [] : [{ key: entry.key, expected: entry, current: live }];
  });
}

/** What an import does with the planned entries of one family; `conflict` counts the rebinds it lost. */
const familySummary = (entries, rebind, conflict = 0) => {
  const count = (status) => entries.filter((entry) => entry.status === status).length;
  return {
    inserted: count('absent'),
    inSync: count('in-sync'),
    differsKept: rebind ? 0 : count('differs'),
    rebound: rebind ? count('differs') - conflict : 0,
    conflict,
  };
};

/**
 * A {@link familySummary} of each family of a content plan, Object Layer items first.
 * @param {Object} plan - {@link planContent} output.
 * @param {boolean} rebind
 * @param {Array<{family:string}>} [conflicts] - The rebinds another writer got ahead of.
 * @returns {Object<string,{inserted:number, inSync:number, differsKept:number, rebound:number, conflict:number}>}
 * @memberof CyberiaContentArtifact
 */
export const contentSummary = (plan, rebind, conflicts = []) => ({
  objectLayers: familySummary(plan.objectLayers, rebind),
  ...Object.fromEntries(
    Object.entries(plan.documents).map(([family, entries]) => [
      family,
      familySummary(entries, rebind, conflicts.filter((conflict) => conflict.family === family).length),
    ]),
  ),
});

/**
 * Imports compiled families in dependency order: Object Layer items and their catalog bindings,
 * entity-type defaults, skills, maps, quests, dialogues, markets, actions, then economies with their item rows. It inserts what is absent,
 * and with `rebind` moves differing labels and documents to the artifact. Studio's work stays: an
 * item keeps its render, a quest or action its source, and a map its entities. A rebind of a
 * revised document or an economy writes only the revision it planned against. Idempotent.
 * @param {Object} params
 * @param {Object<string,Object[]>} params.families - Compiled families.
 * @param {Object} params.models - The content models and the catalog models.
 * @param {{host:string,path:string}} [params.context] - Host the models belong to.
 * @param {boolean} [params.rebind=false] - Move differing labels and documents to the artifact.
 * @param {import('mongoose').ClientSession} [params.session] - Reads and writes the documents in this
 *   transaction; Object Layer items and economies never join it.
 * @returns {Promise<{plan:Object, families:Object<string,Object>, conflicts:Object[], entityTypeDefaultIds:Array}>}
 *   The plan, its {@link contentSummary}, each rebind another writer got ahead of, and the id of each
 *   entity-type default in compiled order.
 * @memberof CyberiaContentArtifact
 */
export async function importContent({ families, models, context, rebind = false, session = null }) {
  const plan = await planContent({ families, models, session });
  await materializeObjectLayers({
    plan: plan.objectLayers,
    items: families.objectLayers,
    models: catalogOf(models),
    options: context,
    rebind,
  });
  const conflicts = [];
  for (const [family, { model, key, content = (doc) => doc, revised }] of Object.entries(FAMILY_STORES)) {
    const Model = models[model];
    for (const { doc, status, stored } of plan.documents[family]) {
      if (status === 'in-sync' || (status === 'differs' && !rebind)) continue;
      // An insert is an upsert of a copy on the natural key: the artifact stays frozen, and two imports store one document.
      if (family === 'dialogues') {
        if (status === 'differs') await Model.deleteMany(key(doc), { session });
        await Model.bulkWrite(
          doc.map((line) => ({
            updateOne: {
              filter: { code: line.code, order: line.order },
              update: { $setOnInsert: structuredClone(line) },
              upsert: true,
            },
          })),
          { session },
        );
      } else if (status === 'absent')
        await Model.updateOne(key(doc), { $setOnInsert: structuredClone(doc) }, { upsert: true, session });
      else if (!revised) await Model.updateOne(key(doc), { $set: content(doc) }, { session });
      else {
        const { filter, next } = revisionGuard(stored);
        const { matchedCount } = await Model.updateOne(
          filter,
          { $set: { ...content(doc), revision: next } },
          { session },
        );
        if (matchedCount === 0)
          conflicts.push({ family, ...key(doc), message: 'changed after the plan: kept, import again' });
      }
    }
  }
  for (const { doc, status, stored } of plan.documents.economies) {
    if (status === 'in-sync' || (status === 'differs' && !rebind)) continue;
    try {
      await replaceEconomy(models, doc, { expectedRevision: stored.revision });
    } catch (error) {
      if (error?.status !== 409) throw error;
      conflicts.push({ family: 'economies', code: doc.code, message: error.message });
    }
  }
  const entityTypeDefaultIds = [];
  for (const row of families.entityTypeDefaults)
    entityTypeDefaultIds.push(
      (
        await models.CyberiaEntityTypeDefault.findOne(
          FAMILY_STORES.entityTypeDefaults.key(row),
          { _id: 1 },
          { session },
        )
          .sort({ _id: 1 })
          .lean()
      )._id,
    );
  return { plan, families: contentSummary(plan, rebind, conflicts), conflicts, entityTypeDefaultIds };
}

/** Collections an audit reads, with the backup directory each one is exported to. */
const BACKUP_DIRECTORIES = Object.freeze({
  objectLayers: 'object-layers',
  entityDefaults: 'cyberia-entity-type-defaults',
  skills: 'cyberia-skills',
  maps: 'maps',
  actions: 'cyberia-actions',
  quests: 'cyberia-quests',
  dialogues: 'cyberia-dialogues',
  sagas: 'cyberia-sagas',
});

/**
 * The content of one instance backup directory.
 * @param {string} backupDir
 * @returns {Object} Content shape: one array per collection, plus `source`.
 * @memberof CyberiaContentArtifact
 */
export function readBackupContent(backupDir) {
  const content = { source: `backup ${path.basename(path.resolve(backupDir))}` };
  for (const [collection, directory] of Object.entries(BACKUP_DIRECTORIES)) {
    const dir = path.join(backupDir, directory);
    content[collection] = fs.existsSync(dir)
      ? fs
          .readdirSync(dir)
          .filter((file) => file.endsWith('.json'))
          .sort()
          .flatMap((file) => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')))
      : [];
  }
  return content;
}

/**
 * The content of a live database: the definitions the catalog binds, and every content collection.
 * @param {Object} models
 * @returns {Promise<Object>} Content shape.
 * @memberof CyberiaContentArtifact
 */
export async function readDatabaseContent(models) {
  const all = (Model, projection = {}) => Model.find({}, projection).lean();
  return {
    source: 'database',
    objectLayers: await findAllBoundDefinitions(models),
    entityDefaults: await all(models.CyberiaEntityTypeDefault),
    skills: await all(models.CyberiaSkill),
    maps: await all(models.CyberiaMap, { code: 1, 'entities.objectLayerItemIds': 1 }),
    actions: await all(models.CyberiaAction),
    quests: await all(models.CyberiaQuest),
    dialogues: await all(models.CyberiaDialogue),
    sagas: await all(models.CyberiaSaga),
  };
}

/**
 * Every label the content names or stores, classified — foundation, generated by a saga, or
 * unresolved — and every stored skill against the artifact skills.
 * @param {Object} params
 * @param {Object} params.content - {@link readBackupContent} or {@link readDatabaseContent} output.
 * @param {Object} [params.artifact] - {@link contentArtifact} by default.
 * @returns {{source:string, inspected:Object, foundation:Object[], generated:Object[], unresolved:Object[], skills:Object[]}}
 * @memberof CyberiaContentArtifact
 */
export function auditContent({ content, artifact: { byItemId, foundation } = contentArtifact() }) {
  const stored = new Map(content.objectLayers.map((doc) => [doc?.data?.item?.id, doc]));
  const generated = new Map();
  for (const saga of content.sagas)
    for (const { id, objectLayer } of saga.definitions ?? [])
      if (objectLayer) generated.set(id.slice(id.indexOf('.') + 1), saga.code);

  const named = collectInstanceItemIds(content);
  for (const skill of content.skills) if (isMaterialItemId(skill.triggerItemId)) named.add(skill.triggerItemId);
  for (const itemId of collectSummonedItemIds(content.skills)) named.add(itemId);

  const report = {
    source: content.source,
    inspected: Object.fromEntries(
      Object.keys(BACKUP_DIRECTORIES).map((collection) => [collection, content[collection].length]),
    ),
    foundation: [],
    generated: [],
    unresolved: [],
    skills: [],
  };
  for (const itemId of [...new Set([...named, ...stored.keys()])].filter(Boolean).sort()) {
    const item = byItemId.get(itemId);
    if (item) report.foundation.push(planObjectLayer(item, stored.get(itemId) ?? null));
    else if (generated.has(itemId)) report.generated.push({ itemId, saga: generated.get(itemId) });
    else report.unresolved.push({ itemId, stored: stored.has(itemId), named: named.has(itemId) });
  }

  const compiled = new Map(foundation.skills.map((skill) => [skill.triggerItemId, skill]));
  for (const skill of content.skills) {
    const expected = compiled.get(skill.triggerItemId);
    report.skills.push({
      triggerItemId: skill.triggerItemId,
      status: !expected ? 'not-foundation' : holdsContent(skill, expected) ? 'in-sync' : 'differs',
    });
  }
  return report;
}
