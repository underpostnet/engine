/**
 * The Source Release contract: the source channels, the release profiles, a release id, an exact source revision and
 * the deployment source lock (`underpost.lock.json`) that pins each repository of a deployment. Core releases by it;
 * a product runtime reads the lock of its deployment. Repository names come from `@underpostnet/runtime/repository`.
 * @module @underpostnet/runtime/release
 */
'use strict';

import fs from 'fs-extra';
import path from 'node:path';
import { safeGitOutput } from './git.js';

/** The source channels. `private` fetches from the private mirror of the same repository. */
export const SOURCE_CHANNELS = Object.freeze(['public', 'private']);

/** The release profiles: what releasing a repository means, and where it runs. */
export const RELEASE_PROFILES = Object.freeze({
  'application-release': 'The engine: source sync, configuration, image rollout and readiness, on its existing flow.',
  'data-release': 'Content built in a Release Job, ingested into its own database, validated and activated.',
  'container-release': 'An OCI image, pulled from CI or built on the host, deployed by digest.',
  'source-sync': 'The exact revision checked out on the node.',
  'package-release': 'A Core or Builder package: built, tested, packed, verified and attested; it never deploys.',
});

/** Release ids name a database suffix and a Job name: lower-case letters, digits and dashes. */
export const RELEASE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;

const REVISION_PATTERN = /^[0-9a-f]{40}$/;

/**
 * A valid release id, or an error.
 * @param {string} releaseId
 * @returns {string}
 */
export function assertReleaseId(releaseId) {
  const id = String(releaseId ?? '').trim();
  if (!RELEASE_ID_PATTERN.test(id))
    throw new Error(`Invalid release id "${releaseId}": use lower-case letters, digits and dashes`);
  return id;
}

/** The variable that names the product checkouts of the private release a control host deploys. */
export const RELEASE_SOURCES_VARIABLE = 'UNDERPOST_RELEASE_SOURCES';

/**
 * The checkout of a product repository: in the product checkouts of the private release a control host deploys, else
 * nested in `root`.
 * @param {string} name - The repository directory name.
 * @param {string} [root='.'] - Where the nested checkouts sit.
 * @returns {string}
 */
export const productCheckoutPath = (name, root = '.') =>
  `${(process.env[RELEASE_SOURCES_VARIABLE] || root).replace(/\/+$/, '')}/${name}`;

/** The file name of the Underpost CLI package that an image build context carries: its Dockerfile copies it. */
export const STAGED_CLI_PACKAGE = 'underpost-cli.tgz';

/** The release store of a node: `UNDERPOST_RELEASE_STORE`, else `/home/dd/release-store`. */
export const RELEASE_STORE_ROOT = process.env.UNDERPOST_RELEASE_STORE || '/home/dd/release-store';

/**
 * The record of a content release workspace: what the release is built from.
 * @param {{repository: string, revision: string, digest: string, channel: string, sourceRepository: string,
 *   sources: Array<{name: string, repository: string, sourceRevision: string}>}} params - `repository`: the public name
 *   of the source; `sourceRepository`: where its channel keeps it; `digest`: its locked artifact; `sources`: every
 *   source the deploy resolved.
 * @returns {object}
 */
export const workspaceRecordFactory = ({ repository, revision, digest, channel, sourceRepository, sources }) => ({
  repository,
  sourceRevision: revision,
  digest,
  channel,
  sourceRepository,
  sources,
});

/**
 * One release workspace of a release store, read only: `underpost source-release workspace` creates it.
 *
 *   <root>/<release-id>/release.json   what the release is built from
 *   <root>/<release-id>/source/        the source at exactly `sourceRevision`, with its history
 */
export class ReleaseWorkspace {
  /**
   * @param {{root?: string, releaseId: string}} params
   */
  constructor({ root = RELEASE_STORE_ROOT, releaseId }) {
    this.root = path.resolve(root);
    this.releaseId = assertReleaseId(releaseId);
    this.dir = path.join(this.root, this.releaseId);
  }

  /** The source snapshot. */
  get sourceDir() {
    return path.join(this.dir, 'source');
  }

  /** What the release is built from. */
  record() {
    return fs.readJsonSync(path.join(this.dir, 'release.json'));
  }

  exists() {
    return fs.existsSync(this.dir);
  }

  /**
   * Fails unless the source is exactly the recorded revision: HEAD is that commit and no tracked file changed.
   * @throws {Error}
   */
  verify() {
    const { sourceRevision } = this.record();
    const head = safeGitOutput(this.sourceDir, ['rev-parse', 'HEAD']);
    if (head !== sourceRevision) throw new Error(`Workspace ${this.releaseId} is at ${head}, not ${sourceRevision}`);
    const changed = safeGitOutput(this.sourceDir, [
      '--no-optional-locks',
      'status',
      '--porcelain',
      '--untracked-files=no',
    ]);
    if (changed) throw new Error(`Workspace ${this.releaseId} changed a tracked file: ${changed.split('\n')[0]}`);
  }
}

/**
 * A valid source channel, or an error.
 * @param {string} channel
 * @returns {string}
 */
export function assertSourceChannel(channel) {
  if (!SOURCE_CHANNELS.includes(channel))
    throw new Error(`Invalid source channel "${channel}": use ${SOURCE_CHANNELS.join(' or ')}`);
  return channel;
}

/**
 * An exact source revision, or an error: never a branch or another moving reference.
 * @param {string} revision
 * @returns {string}
 */
export function assertSourceRevision(revision) {
  const value = String(revision ?? '').trim();
  if (!REVISION_PATTERN.test(value))
    throw new Error(`Invalid source revision "${revision}": give the exact 40-character commit id`);
  return value;
}


/** The file a deployment repository holds its lock in. */
export const SOURCE_LOCK_FILE = 'underpost.lock.json';

/** The version of the lock document. */
export const SOURCE_LOCK_VERSION = 2;

const NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const REPOSITORY_PATTERN = /^[^/\s]+\/[^/\s]+$/;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const assertKnownFields = (at, value, fields) => {
  const unknown = Object.keys(value).filter((field) => !fields.includes(field));
  if (unknown.length) throw new Error(`${at}: unknown field ${unknown.join(', ')}`);
};

/**
 * One locked source in canonical form.
 * @param {string} name - Repository name.
 * @param {Object} entry - `{repository, revision, artifact?: {digest}}`.
 * @returns {{repository:string, revision:string, artifact?:{digest:string}}}
 * @throws {Error} Naming the source and its first invalid field.
 */
export function lockedSourceFactory(name, entry) {
  const at = `${SOURCE_LOCK_FILE} ${name}`;
  if (!NAME_PATTERN.test(name)) throw new Error(`${SOURCE_LOCK_FILE}: "${name}" is not a repository name`);
  if (!isPlainObject(entry)) throw new Error(`${at} is not an object`);
  assertKnownFields(at, entry, ['repository', 'revision', 'artifact']);
  const { repository, revision, artifact } = entry;
  if (!REPOSITORY_PATTERN.test(repository ?? '') || repository.endsWith('-private'))
    throw new Error(`${at}: repository is not a public owner/name`);
  let exact;
  try {
    exact = assertSourceRevision(revision);
  } catch (error) {
    throw new Error(`${at}: ${error.message}`);
  }
  if (artifact === undefined) return { repository, revision: exact };
  if (!isPlainObject(artifact)) throw new Error(`${at}: artifact is not an object`);
  assertKnownFields(`${at} artifact`, artifact, ['digest']);
  if (!DIGEST_PATTERN.test(artifact.digest ?? '')) throw new Error(`${at}: artifact digest is not a sha256 digest`);
  return { repository, revision: exact, artifact: { digest: artifact.digest } };
}

/**
 * Reads a lock document: every source checked, in name order.
 * @param {Object} document
 * @returns {{lockVersion:number, sources:Object<string,Object>}}
 * @throws {Error} Naming the first invalid field.
 */
export function readSourceLock(document) {
  if (!isPlainObject(document)) throw new Error(`${SOURCE_LOCK_FILE} is not an object`);
  assertKnownFields(SOURCE_LOCK_FILE, document, ['lockVersion', 'sources']);
  if (document.lockVersion !== SOURCE_LOCK_VERSION)
    throw new Error(`${SOURCE_LOCK_FILE}: lockVersion ${document.lockVersion} is not ${SOURCE_LOCK_VERSION}`);
  if (!isPlainObject(document.sources) || !Object.keys(document.sources).length)
    throw new Error(`${SOURCE_LOCK_FILE} pins no source`);
  return {
    lockVersion: SOURCE_LOCK_VERSION,
    sources: Object.fromEntries(
      Object.keys(document.sources)
        .sort()
        .map((name) => [name, lockedSourceFactory(name, document.sources[name])]),
    ),
  };
}

/**
 * The locked source of a repository name.
 * @param {Object} lock - {@link readSourceLock} output.
 * @param {string} name
 * @returns {{repository:string, revision:string, artifact?:{digest:string}}}
 * @throws {Error} When the lock pins no such source.
 */
export function lockedSource(lock, name) {
  const entry = lock.sources[name];
  if (!entry) throw new Error(`${SOURCE_LOCK_FILE} pins no ${name}`);
  return entry;
}

const lockedFields = ({ repository, revision, artifact }) => ({
  repository,
  revision,
  'artifact digest': artifact?.digest,
});

/**
 * Checks that a source is the one the lock pins.
 * @param {Object} lock - {@link readSourceLock} output.
 * @param {string} name
 * @param {Object} source - The source as found, in the form of a locked source.
 * @throws {Error} Naming every field that differs.
 */
export function verifyLockedSource(lock, name, source) {
  const locked = lockedFields(lockedSource(lock, name));
  const found = lockedFields(lockedSourceFactory(name, source));
  const differs = Object.keys(locked).filter((field) => locked[field] !== found[field]);
  if (differs.length)
    throw new Error(
      `${name} is not the locked one: ${differs.map((field) => `${field} ${found[field]} (lock: ${locked[field]})`).join(', ')}`,
    );
}

/**
 * Reads a lock file.
 * @param {string} file
 * @returns {{lockVersion:number, sources:Object<string,Object>}}
 */
export function readSourceLockFile(file) {
  if (!fs.existsSync(file)) throw new Error(`No ${SOURCE_LOCK_FILE} at ${file}`);
  return readSourceLock(fs.readJsonSync(file));
}

/**
 * Writes a lock file in canonical form.
 * @param {string} file
 * @param {Object<string,Object>} sources - Repository name → locked source.
 * @returns {{lockVersion:number, sources:Object<string,Object>}} The lock written.
 */
export function writeSourceLockFile(file, sources) {
  const lock = readSourceLock({ lockVersion: SOURCE_LOCK_VERSION, sources });
  fs.writeJsonSync(file, lock, { spaces: 2 });
  return lock;
}

/** The graph files a repository can commit in its graph directory; a graph commits all of them by default. */
export const GRAPH_FILES = Object.freeze(['GRAPH_REPORT.md', 'graph.json']);

/** The file that records what the committed graph was built from. */
export const GRAPH_STAMP = 'graph.stamp.json';

/**
 * Whether release stages build and check code graphs: the CLI flag, else the product setting, else off.
 * @param {boolean} [flag] - `--graphify` or `--no-graphify`.
 * @param {boolean} [configured] - The `graphify` setting of the product catalog.
 * @returns {boolean}
 */
export const graphifyEnabled = (flag, configured = false) => flag ?? configured;

/**
 * A graph directory: relative, inside the repository, never its root.
 * @param {string} out
 * @returns {string} The normalized directory.
 */
export const assertGraphDir = (out) => {
  const dir = path.posix.normalize(`${out ?? ''}`).replace(/\/+$/, '');
  if (!out || path.posix.isAbsolute(dir) || dir === '.' || dir === '..' || dir.startsWith('../'))
    throw new Error(`"${out}" is not a graph directory inside a repository`);
  return dir;
};

/**
 * The graph files a graph commits: graph files only, at least one.
 * @param {string[]} [files]
 * @returns {string[]}
 */
export const assertGraphFiles = (files = GRAPH_FILES) => {
  if (!files.length || files.some((name) => !GRAPH_FILES.includes(name)))
    throw new Error(`${JSON.stringify(files)} names no graph files of ${JSON.stringify(GRAPH_FILES)}`);
  return [...files];
};

/**
 * The code graphs of a release: the graph directory of each repository that declares one, while enabled.
 * @param {Array<{name:string, graph?:string}>} repositories - The `releaseRepositories` of a catalog.
 * @param {boolean} enabled - See {@link graphifyEnabled}.
 * @returns {Object<string,string>} Graph directory by repository name.
 */
export const releaseGraphs = (repositories, enabled) =>
  enabled
    ? Object.fromEntries(
        repositories.filter(({ graph }) => graph).map(({ name, graph }) => [name, assertGraphDir(graph)]),
      )
    : {};

/**
 * The paths a release commits for a graph, relative to the repository root.
 * @param {string} out
 * @param {string[]} [files] - The graph files it commits.
 * @returns {string[]}
 */
export const graphPaths = (out, files = GRAPH_FILES) =>
  [...assertGraphFiles(files), GRAPH_STAMP].map((file) => `${assertGraphDir(out)}/${file}`);
