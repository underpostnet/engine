/**
 * The pinned downloads of the LAMP product: the copy the image build verified, else a download checked against
 * its pin. A file that does not match its pin stops the caller.
 * @module src/projects/lampp/runtime/artifacts.js
 * @namespace LamppArtifacts
 */

import crypto from 'node:crypto';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import catalog from '../catalog-lampp.js';
import { runCommandSync } from '../../../server/runtime/process.js';

/** The directory the image build writes the verified artifacts to. */
const IMAGE_ARTIFACT_ROOT = '/opt/underpost/lampp';

/** The artifact root: `UNDERPOST_LAMPP_ARTIFACTS`, else the image directory. */
const artifactRoot = () => process.env.UNDERPOST_LAMPP_ARTIFACTS || IMAGE_ARTIFACT_ROOT;

/** The SHA-256 of a file. */
const sha256 = (path) => crypto.createHash('sha256').update(fs.readFileSync(path)).digest('hex');

/**
 * The download of a plugin of the catalog.
 * @param {{slug: string, version: string, sha256: string}} plugin
 * @returns {{file: string, url: string, sha256: string}}
 * @memberof LamppArtifacts
 */
const pluginArtifact = ({ slug, version, sha256: digest }) => ({
  file: nodePath.join('plugins', `${slug}.${version}.zip`),
  url: `https://downloads.wordpress.org/plugin/${slug}.${version}.zip`,
  sha256: digest,
});

/**
 * Runs `use` with the verified path of an artifact. The image copy is used in place; a download goes to a private
 * temporary directory that is removed after `use`.
 * @template T
 * @param {{file: string, url: string, sha256: string}} artifact - A catalog artifact or a {@link pluginArtifact}.
 * @param {(path: string) => T} use
 * @param {{root?: string, download?: (url: string, path: string) => void}} [options]
 * @returns {T}
 * @memberof LamppArtifacts
 */
const withVerifiedArtifact = (artifact, use, { root = artifactRoot(), download } = {}) => {
  const fetch = download ?? ((url, path) => runCommandSync('curl', ['-fsSL', '--retry', '3', '-o', path, url]));
  const check = (path, origin) => {
    if (sha256(path) !== artifact.sha256)
      throw new Error(`[lampp] ${origin} does not match the pinned SHA-256 of ${artifact.file}`);
    return path;
  };
  const local = nodePath.join(root, artifact.file);
  if (fs.existsSync(local)) return use(check(local, local));
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-lampp-'));
  try {
    const path = nodePath.join(scratch, nodePath.basename(artifact.file));
    fetch(artifact.url, path);
    return use(check(path, artifact.url));
  } finally {
    fs.removeSync(scratch);
  }
};

/**
 * The path the catalog gives a system tool.
 * @param {string} name
 * @returns {string}
 * @memberof LamppArtifacts
 */
const systemToolPath = (name) => catalog.systemTools.find((tool) => tool.name === name).path;

/** The pinned artifacts and plugins of the catalog. */
const ARTIFACTS = catalog.artifacts.files;
const WORDPRESS_PLUGINS = catalog.artifacts.wordpressPlugins;

export {
  ARTIFACTS,
  IMAGE_ARTIFACT_ROOT,
  WORDPRESS_PLUGINS,
  pluginArtifact,
  sha256,
  systemToolPath,
  withVerifiedArtifact,
};
