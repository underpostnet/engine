/**
 * The package projections of the canonical engine: each npm workspace that a repository of its own distributes. The
 * engine stays the only source; a projection is a deterministic copy of one workspace at one engine revision.
 * @module src/server/release/package-projection.js
 * @namespace PackageProjection
 */

import crypto from 'node:crypto';
import fs from 'fs-extra';
import nodePath from 'node:path';
import os from 'node:os';
import { importMetafileFactory, importReachFactory } from '../build/package.js';
import { githubSlug, headRevision, remoteUrl, runGit } from '@underpost/runtime/git';
import { runCommandSync } from '../runtime/process.js';
import { channelRepository } from './source-release.js';

/** The format of `export.json`. */
const EXPORT_SCHEMA_VERSION = 1;

/**
 * The workspaces a repository of their own distributes. `repository` is the public repository; the channel resolver
 * names its private one.
 * @constant {ReadonlyArray<{id: string, name: string, path: string, repository: string}>}
 * @memberof PackageProjection
 */
const PACKAGE_PROJECTIONS = Object.freeze([
  Object.freeze({
    id: 'underpost',
    name: 'underpost',
    path: 'packages/underpost-cli',
    repository: 'underpostnet/underpost',
    // The engine modules that move into the workspace, and the entry points of the package.
    sources: Object.freeze(['bin/index.js', 'src/index.js', 'src/cli/', 'src/server/']),
    entryPoints: Object.freeze(['bin/index.js']),
  }),
  Object.freeze({
    id: 'underpost-runtime',
    name: '@underpost/runtime',
    path: 'packages/underpost-runtime',
    repository: 'underpostnet/underpost-runtime',
    sources: Object.freeze(['packages/underpost-runtime/src/']),
    entryPoints: Object.freeze(['packages/underpost-runtime/src/*.js']),
  }),
  Object.freeze({
    id: 'pwa-builder',
    name: '@underpost/pwa-builder',
    path: 'packages/pwa-builder',
    repository: 'underpostnet/pwa-builder',
    sources: Object.freeze(['packages/pwa-builder/src/']),
    entryPoints: Object.freeze(['packages/pwa-builder/src/*.js']),
  }),
]);

/**
 * One projection by id.
 * @param {string} id
 * @returns {{id: string, name: string, path: string, repository: string}}
 * @memberof PackageProjection
 */
const packageProjection = (id) => {
  const projection = PACKAGE_PROJECTIONS.find((entry) => entry.id === id);
  if (!projection)
    throw new Error(`Unknown package projection "${id}": use ${PACKAGE_PROJECTIONS.map((p) => p.id).join(' or ')}`);
  return projection;
};

/**
 * The repository a channel pushes a projection to.
 * @param {string} id
 * @param {string} channel
 * @returns {string}
 * @memberof PackageProjection
 */
const projectionRepository = (id, channel) => channelRepository(packageProjection(id).repository, channel);

/**
 * The imports that leave the sources of a projection: what must move with it, become a declared dependency or load
 * through a workspace contract before the sources move into the workspace. Dynamic imports are followed.
 * @param {{root: string, id: string}} params
 * @returns {Promise<{id: string, modules: number, edges: Array<{from: string, to: string, kind: string}>,
 *   targets: Record<string, number>}>} The modules inside, each edge out, and the edge count by target.
 * @memberof PackageProjection
 */
const projectionBoundaryFactory = async ({ root, id }) => {
  const { sources, entryPoints } = packageProjection(id);
  const inside = (file) =>
    sources.some((source) => file === source || (source.endsWith('/') && file.startsWith(source)));
  const { inputs, entries } = await importMetafileFactory({ root, entryPoints: [...entryPoints] });
  const outside = new Set(Object.keys(inputs).filter((file) => !inside(file)));
  const { files } = importReachFactory(inputs, entries, { dynamic: true, stop: outside });
  const edges = [];
  for (const file of [...files].sort())
    for (const { path, kind, external } of inputs[file].imports)
      if (!external && !inside(path)) edges.push({ from: file, to: path, kind });
  const targets = {};
  for (const { to } of edges) targets[to] = (targets[to] ?? 0) + 1;
  return { id, modules: files.size, edges, targets };
};

const sha256 = (path) => crypto.createHash('sha256').update(fs.readFileSync(path)).digest('hex');

/**
 * Writes the preview of a projection: every file of the workspace (committed, or changed and not ignored) into a
 * directory outside the checkout, its `export.json`, and a Git repository with no remote and no commit. The preview is
 * for review; the engine stays the source.
 * @param {object} params
 * @param {string} params.root - The engine checkout.
 * @param {string} params.out - An absent or empty directory outside the checkout.
 * @param {string} [params.id] - A projection id.
 * @param {object} [params.projection] - The projection; the one of `id` otherwise.
 * @param {string} [params.toolVersion] - The version of the tool that exports.
 * @returns {{out: string, files: number, export: object}}
 * @memberof PackageProjection
 */
const exportPackageProjection = ({ root, out, id, projection = packageProjection(id), toolVersion = '' }) => {
  const stop = (message) => Object.assign(new Error(`[package] ${message}`), { expected: true });
  const checkout = fs.realpathSync(root);
  const workspace = nodePath.join(checkout, projection.path);
  if (!fs.existsSync(nodePath.join(workspace, 'package.json')))
    throw stop(`${projection.path} is not a workspace: it has no package.json`);
  const target = nodePath.resolve(out);
  let existing = target;
  while (!fs.existsSync(existing)) existing = nodePath.dirname(existing);
  const parent = fs.realpathSync(existing);
  if (parent === checkout || parent.startsWith(`${checkout}${nodePath.sep}`))
    throw stop(`${target} is inside the checkout: a preview goes outside it`);
  if (fs.existsSync(target) && fs.readdirSync(target).length > 0) throw stop(`${target} is not empty`);

  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  const listed = runGit(['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', projection.path], {
    cwd: checkout,
  })
    .stdout.split('\0')
    .filter((file) => file && fs.existsSync(nodePath.join(checkout, file)));
  const changed = runGit(['status', '--porcelain', '--', projection.path], { cwd: checkout }).stdout.trim() !== '';
  const files = listed
    .map((file) => nodePath.relative(projection.path, file))
    .sort()
    .map((file) => {
      fs.copySync(nodePath.join(workspace, file), nodePath.join(target, file));
      return { path: file, sha256: sha256(nodePath.join(target, file)) };
    });
  const manifest = fs.readJsonSync(nodePath.join(workspace, 'package.json'));
  const [pack] = JSON.parse(
    runCommandSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: workspace }).stdout,
  );
  const lockfile = nodePath.join(workspace, 'package-lock.json');
  const record = {
    schemaVersion: EXPORT_SCHEMA_VERSION,
    preview: true,
    source: {
      repository: githubSlug(remoteUrl(checkout)) || '',
      commit: headRevision(checkout),
      uncommittedChanges: changed,
      path: projection.path,
    },
    package: { name: manifest.name, version: manifest.version },
    repository: { public: projection.repository, private: channelRepository(projection.repository, 'private') },
    exportTool: { name: 'underpost', version: toolVersion },
    run: { id: '', url: '' },
    lockfile: fs.existsSync(lockfile) ? { sha256: sha256(lockfile) } : null,
    tarball: { files: pack.files.map(({ path }) => path).sort(), integrity: pack.integrity, shasum: pack.shasum },
    files,
  };
  fs.outputFileSync(nodePath.join(target, 'export.json'), `${JSON.stringify(record, null, 2)}\n`);
  runGit(['init', '--quiet', '--initial-branch=main', target]);
  runGit(['config', 'underpost.projection', `preview of ${projection.path} at ${record.source.commit}`], {
    cwd: target,
  });
  return { out: target, files: files.length, export: record };
};

/**
 * Writes the lockfile of a package projection: npm resolves the package manifest alone, in a scratch directory with no
 * install script, as the projection repository resolves it.
 * @param {{root: string, id: string}} params
 * @returns {{lockfile: string, sha256: string, resolved: number}}
 * @memberof PackageProjection
 */
const lockPackageProjection = ({ root, id }) => {
  const workspace = nodePath.join(root, packageProjection(id).path);
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-projection-lock-'));
  try {
    fs.copySync(nodePath.join(workspace, 'package.json'), nodePath.join(scratch, 'package.json'));
    runCommandSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], {
      cwd: scratch,
    });
    const lockfile = nodePath.join(workspace, 'package-lock.json');
    fs.copySync(nodePath.join(scratch, 'package-lock.json'), lockfile);
    return {
      lockfile: nodePath.relative(root, lockfile),
      sha256: sha256(lockfile),
      resolved: Object.keys(fs.readJsonSync(lockfile).packages ?? {}).filter(Boolean).length,
    };
  } finally {
    fs.removeSync(scratch);
  }
};

export {
  EXPORT_SCHEMA_VERSION,
  lockPackageProjection,
  PACKAGE_PROJECTIONS,
  exportPackageProjection,
  packageProjection,
  projectionBoundaryFactory,
  projectionRepository,
};
