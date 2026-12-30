/**
 * The local bundle of a deploy: the built client trees of its routes in one deterministic archive, with a manifest of
 * each file and its digest, at a stable path. It needs no host: no object store, no release, no task scheduler. The
 * same trees give the same bytes.
 * @module @underpostnet/pwa-builder/local-bundle
 * @namespace BuilderLocalBundle
 */

import crypto from 'node:crypto';
import fs from 'fs-extra';
import nodePath from 'node:path';
import zlib from 'node:zlib';
import { builderLogger, hostCapability } from './builder-host.js';

const logger = builderLogger(import.meta);

/** The format of the manifest. */
const LOCAL_BUNDLE_SCHEMA = 1;

/** Where the bundles of an application go, from its root: one directory per deploy. */
const LOCAL_BUNDLE_DIRECTORY = 'build/bundles';

const ARCHIVE_FILE = 'bundle.tar.gz';
const MANIFEST_FILE = 'manifest.json';
const BLOCK = 512;

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

/** A zero-padded octal field of `size` bytes, with its terminating NUL. */
const octal = (value, size) => `${value.toString(8).padStart(size - 1, '0')}\0`;

/**
 * The ustar header of one regular file: mode 0644, owner 0, time 0.
 * @param {string} path - A relative path with `/` separators.
 * @param {number} size - The file size.
 * @returns {Buffer}
 */
const tarHeader = (path, size) => {
  let name = path;
  let prefix = '';
  if (Buffer.byteLength(path) > 100) {
    // A longer path splits at a separator: a prefix of 155 bytes at most and a name of 100.
    const split = [...path.matchAll(/\//g)]
      .map(({ index }) => index)
      .find((index) => Buffer.byteLength(path.slice(index + 1)) <= 100 && Buffer.byteLength(path.slice(0, index)) <= 155);
    if (split === undefined) throw new Error(`[pwa-builder] ${path} is longer than an archive path`);
    prefix = path.slice(0, split);
    name = path.slice(split + 1);
  }
  const header = Buffer.alloc(BLOCK, 0);
  const put = (text, offset) => header.write(text, offset, 'utf8');
  put(name, 0);
  put(octal(0o644, 8), 100);
  put(octal(0, 8), 108);
  put(octal(0, 8), 116);
  put(octal(size, 12), 124);
  put(octal(0, 12), 136);
  put(' '.repeat(8), 148);
  put('0', 156);
  put('ustar\0', 257);
  put('00', 263);
  put(prefix, 345);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  put(`${checksum.toString(8).padStart(6, '0')}\0 `, 148);
  return header;
};

/**
 * A ustar archive of files, in the given order.
 * @param {Array<{path: string, content: Buffer}>} files
 * @returns {Buffer}
 */
const tarArchive = (files) =>
  Buffer.concat([
    ...files.flatMap(({ path, content }) => [
      tarHeader(path, content.length),
      content,
      Buffer.alloc((BLOCK - (content.length % BLOCK)) % BLOCK, 0),
    ]),
    Buffer.alloc(BLOCK * 2, 0),
  ]);

/**
 * The routes of a deploy that serve a built client tree, as its server configuration declares them: a redirect, a
 * route with no rebuild and a single-replica route have none.
 * @param {string} deployId
 * @param {string[]} [hosts] - A host filter; every host otherwise.
 * @returns {Array<{host: string, path: string, tree: string}>} The tree is relative to the application root.
 * @memberof BuilderLocalBundle
 */
const localBundleRoutes = (deployId, hosts = []) => {
  const confServer = hostCapability('project').readConf(deployId, 'server');
  return (hosts.length > 0 ? hosts : Object.keys(confServer)).sort().flatMap((host) => {
    if (!confServer[host]) throw new Error(`[pwa-builder] ${deployId} serves no host ${host}`);
    return Object.keys(confServer[host])
      .sort()
      .filter((path) => {
        const { client, redirect, disabledRebuild, singleReplica } = confServer[host][path] ?? {};
        return client && !redirect && !disabledRebuild && !singleReplica;
      })
      .map((path) => ({ host, path, tree: path === '/' ? `public/${host}` : `public/${host}${path}` }));
  });
};

/**
 * Writes the local bundle of a deploy from its built client trees: `<out>/<deploy-id>/bundle.tar.gz` and
 * `manifest.json`. The archive holds each file once, by its path from the application root, in path order.
 * @param {object} params
 * @param {string} params.deployId
 * @param {string} [params.root=process.cwd()] - The application root.
 * @param {string[]} [params.hosts] - A host filter.
 * @param {string} [params.out] - The bundle directory; `<root>/build/bundles` otherwise.
 * @returns {{directory: string, archive: string, manifest: object}}
 * @throws {Error} When a route tree is not built, or the deploy builds no client.
 * @memberof BuilderLocalBundle
 */
const writeLocalBundle = ({ deployId, root = process.cwd(), hosts = [], out }) => {
  const routes = localBundleRoutes(deployId, hosts);
  if (routes.length === 0) throw new Error(`[pwa-builder] no route of ${deployId} builds a client`);
  for (const { tree } of routes)
    if (!fs.existsSync(nodePath.join(root, tree)))
      throw new Error(`[pwa-builder] ${tree} is not built: run pwa-builder build ${deployId}`);
  const paths = [
    ...new Set(
      routes.flatMap(({ tree }) =>
        fs
          .globSync(`${tree}/**/*`, { cwd: root, withFileTypes: false })
          .filter((file) => fs.lstatSync(nodePath.join(root, file)).isFile())
          .map((file) => file.split(nodePath.sep).join('/')),
      ),
    ),
  ].sort();
  const files = paths.map((path) => ({ path, content: fs.readFileSync(nodePath.join(root, path)) }));
  const archive = zlib.gzipSync(tarArchive(files), { level: 9 });
  const application = fs.existsSync(nodePath.join(root, 'package.json'))
    ? fs.readJsonSync(nodePath.join(root, 'package.json'))
    : {};
  const manifest = {
    schema: LOCAL_BUNDLE_SCHEMA,
    deployId,
    builder: { name: '@underpostnet/pwa-builder', version: hostCapability('identity').version },
    application: { name: application.name ?? '', version: application.version ?? '' },
    routes,
    files: files.map(({ path, content }) => ({ path, bytes: content.length, sha256: sha256(content) })),
    archive: { file: ARCHIVE_FILE, bytes: archive.length, sha256: sha256(archive) },
  };
  const directory = nodePath.resolve(root, out ?? LOCAL_BUNDLE_DIRECTORY, deployId);
  fs.mkdirpSync(directory);
  fs.writeFileSync(nodePath.join(directory, ARCHIVE_FILE), archive);
  fs.writeFileSync(nodePath.join(directory, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
  logger.info('Local bundle', {
    deployId,
    directory,
    routes: routes.length,
    files: files.length,
    sha256: manifest.archive.sha256,
  });
  return { directory, archive: nodePath.join(directory, ARCHIVE_FILE), manifest };
};

/**
 * Checks a local bundle against its manifest: the archive digest, and each file of the archive.
 * @param {string} directory - A {@link writeLocalBundle} directory.
 * @returns {{manifest: object, problems: string[]}}
 * @memberof BuilderLocalBundle
 */
const verifyLocalBundle = (directory) => {
  const manifest = fs.readJsonSync(nodePath.join(directory, MANIFEST_FILE));
  const archive = fs.readFileSync(nodePath.join(directory, manifest.archive.file));
  const problems = [];
  if (sha256(archive) !== manifest.archive.sha256) problems.push(`${manifest.archive.file}: digest mismatch`);
  const tar = zlib.gunzipSync(archive);
  const found = new Map();
  for (let offset = 0; offset + BLOCK <= tar.length; ) {
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.every((byte) => byte === 0)) break;
    const field = (start, size) => header.toString('utf8', start, start + size).replace(/\0.*$/s, '');
    const path = [field(345, 155), field(0, 100)].filter(Boolean).join('/');
    const size = Number.parseInt(field(124, 12), 8);
    found.set(path, sha256(tar.subarray(offset + BLOCK, offset + BLOCK + size)));
    offset += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
  }
  for (const { path, sha256: digest } of manifest.files)
    if (found.get(path) !== digest) problems.push(`${path}: ${found.has(path) ? 'digest mismatch' : 'missing'}`);
  if (found.size !== manifest.files.length) problems.push('the archive holds a file the manifest does not name');
  return { manifest, problems };
};

export { LOCAL_BUNDLE_DIRECTORY, LOCAL_BUNDLE_SCHEMA, localBundleRoutes, verifyLocalBundle, writeLocalBundle };
