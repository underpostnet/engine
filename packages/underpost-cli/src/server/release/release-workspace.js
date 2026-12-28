/**
 * The release workspace: the exact source revision of one release, fetched on the host into the
 * release store and read only from the moment it exists. It holds no credentials: the fetch
 * passes them in the child environment and configures no remote. A Release Job reads the store as
 * a user other than the host's, so every entry is readable by anyone and writable by no one.
 *
 *   <root>/<release-id>/release.json   what the release is built from
 *   <root>/<release-id>/source/        the source at exactly `sourceRevision`, with its history
 *   <root>/.engine/                    the engine a Release Job runs: see {@link stageReleaseEngine}
 *
 * @module packages/underpost-cli/src/server/release/release-workspace.js
 * @namespace ReleaseWorkspace
 */
import fs from 'fs-extra';
import path from 'node:path';
import { shellArgumentFactory } from '@underpostnet/runtime/process';
import { shellExec } from '../runtime/process.js';
import { fetchRevision, safeGitOutput as git } from '@underpostnet/runtime/git';
import {
  RELEASE_ID_PATTERN,
  RELEASE_STORE_ROOT,
  ReleaseWorkspace as ReleaseWorkspaceReader,
  assertReleaseId,
  assertSourceRevision,
} from '@underpostnet/runtime/release';

const lastLine = (error) =>
  `${error?.stderr || error?.message || error}`.trim().split('\n').filter(Boolean).pop() ?? 'unknown error';

/** Seals a tree whatever the umask: anyone reads it and no one writes it. */
const seal = (target) => {
  const stat = fs.lstatSync(target);
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) for (const entry of fs.readdirSync(target)) seal(path.join(target, entry));
  fs.chmodSync(target, stat.isDirectory() || stat.mode & 0o111 ? 0o555 : 0o444);
};

/** Gives the owner back the write bits of a tree, then removes it. */
const removeTree = (target) => {
  const unseal = (entry) => {
    const stat = fs.lstatSync(entry);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) for (const child of fs.readdirSync(entry)) unseal(path.join(entry, child));
    fs.chmodSync(entry, stat.mode | 0o200);
  };
  if (fs.existsSync(target)) unseal(target);
  fs.removeSync(target);
};

/** Creates the store root when absent and opens it to every reader. */
const openStore = (root) => {
  if (fs.existsSync(root) && !fs.lstatSync(root).isDirectory())
    throw new Error(`Release store ${root} is not a directory`);
  fs.mkdirpSync(root);
  fs.chmodSync(root, 0o755);
};

/**
 * One release's source snapshot in the release store: the read side of `@underpostnet/runtime/release`, plus its
 * creation and removal.
 * @memberof ReleaseWorkspace
 */
export class ReleaseWorkspace extends ReleaseWorkspaceReader {
  /**
   * Fetches exactly `record.sourceRevision` of `record.sourceRepository`, records `record` beside
   * it, and seals both. A workspace of the same revision is reused; one of another is refused.
   * @param {Object} params
   * @param {string} [params.root]
   * @param {string} params.releaseId
   * @param {{sourceRepository:string, sourceRevision:string}} params.record - What the release is built from.
   * @param {string} params.repository - Where the source repository is fetched from: `owner/repo`, a clone URL or a path.
   * @returns {ReleaseWorkspace}
   * @throws {Error} When the repository does not hold the revision.
   */
  static materialize({ root = RELEASE_STORE_ROOT, releaseId, record, repository }) {
    const workspace = new ReleaseWorkspace({ root, releaseId });
    const revision = assertSourceRevision(record.sourceRevision);
    openStore(workspace.root);
    if (workspace.exists()) {
      if (workspace.record().sourceRevision !== revision)
        throw new Error(`Workspace ${releaseId} holds another revision; use a new release id`);
      workspace.verify();
      seal(workspace.dir);
      return workspace;
    }
    const partial = `${workspace.dir}.partial`;
    removeTree(partial);
    const source = path.join(partial, 'source');
    fs.mkdirpSync(source);
    try {
      fetchRevision(source, repository, revision);
    } catch (error) {
      removeTree(partial);
      throw new Error(`${record.sourceRepository} holds no revision ${revision}: ${lastLine(error)}`);
    }
    fs.writeJsonSync(path.join(partial, 'release.json'), { releaseId, ...record }, { spaces: 2 });
    fs.renameSync(partial, workspace.dir);
    workspace.verify();
    seal(workspace.dir);
    return workspace;
  }

  /** Removes the workspace. */
  cleanup() {
    removeTree(this.dir);
    removeTree(`${this.dir}.partial`);
  }
}

/**
 * Removes every release workspace of the store but the kept ones. A release that needs its
 * workspace again fetches the same exact revision.
 * @param {Object} params
 * @param {string} [params.root] - The release store.
 * @param {string[]} [params.keep] - The release ids whose workspaces stay.
 * @returns {string[]} The release ids whose workspaces were removed.
 * @memberof ReleaseWorkspace
 */
export function pruneReleaseStore({ root = RELEASE_STORE_ROOT, keep = [] }) {
  const store = path.resolve(root);
  if (!fs.existsSync(store)) return [];
  const kept = new Set(keep.map(assertReleaseId));
  const releaseIds = new Set(
    fs
      .readdirSync(store)
      .map((entry) => entry.replace(/\.partial$/, ''))
      .filter((releaseId) => RELEASE_ID_PATTERN.test(releaseId) && !kept.has(releaseId)),
  );
  for (const releaseId of releaseIds) new ReleaseWorkspace({ root: store, releaseId }).cleanup();
  return [...releaseIds].sort();
}

/**
 * Stages the engine a Release Job runs, at `<root>/.engine`: the tracked files of the engine checkout
 * at HEAD, with the deploy's `conf.*.json` files and its package manifest as `package.json`. It holds
 * no env file and no credential. A stage of the same revision is reused; another revision replaces it.
 * @param {Object} params
 * @param {string} [params.root] - The release store.
 * @param {string} [params.engineRoot='.'] - The engine checkout the deploy runs.
 * @param {string} params.deployId
 * @returns {{revision:string, dir:string}}
 * @memberof ReleaseWorkspace
 */
export function stageReleaseEngine({ root = RELEASE_STORE_ROOT, engineRoot = '.', deployId }) {
  const revision = git(engineRoot, ['rev-parse', 'HEAD']);
  const dir = path.join(path.resolve(root), '.engine');
  const record = path.join(dir, '.revision');
  openStore(path.resolve(root));
  if (fs.existsSync(record) && fs.readFileSync(record, 'utf8').trim() === revision) {
    seal(dir);
    return { revision, dir };
  }
  const partial = `${dir}.partial`;
  removeTree(partial);
  fs.mkdirpSync(partial);
  shellExec(`git archive HEAD | tar -x -C ${shellArgumentFactory(partial)}`, { cwd: engineRoot, disableLog: true });
  const conf = path.join(engineRoot, 'engine-private', 'conf', deployId);
  for (const file of fs.readdirSync(conf).filter((name) => /^conf\..+\.json$/.test(name)))
    fs.copySync(path.join(conf, file), path.join(partial, 'engine-private', 'conf', deployId, file));
  if (fs.existsSync(path.join(conf, 'package.json')))
    fs.copySync(path.join(conf, 'package.json'), path.join(partial, 'package.json'));
  fs.writeFileSync(path.join(partial, '.revision'), `${revision}\n`);
  removeTree(dir);
  fs.renameSync(partial, dir);
  seal(dir);
  return { revision, dir };
}
