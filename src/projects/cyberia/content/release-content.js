/**
 * The release content of dd-cyberia: what a release carries — the foundation, its sagas and the
 * worlds it serves, one instance code per public path — and the operations that check, select and
 * apply it. Importing this module runs nothing.
 * @module src/projects/cyberia/content/release-content.js
 * @namespace CyberiaReleaseContent
 */

import fs from 'fs';
import path from 'path';
import { normalizeInstanceTopology } from '@underpostnet/runtime/config';
import {
  CONTENT_CODE_PATTERN,
  DEFAULT_INSTANCE_CODE,
  worldPathOf,
} from '../../../client/components/cyberia/SharedDefaultsCyberia.js';

/**
 * The content set of a release. `/` serves the default world, which the portal reads too.
 * @type {Readonly<{foundation: true, sagas: ReadonlyArray<string>, instances: ReadonlyArray<Readonly<{path:string, instanceCode:string}>>}>}
 * @memberof CyberiaReleaseContent
 */
const RELEASE_CONTENT = Object.freeze({
  foundation: true,
  sagas: Object.freeze(['amethyst-strata-expansion', 'beneath-leviathan']),
  instances: Object.freeze(
    [
      { path: '/', instanceCode: DEFAULT_INSTANCE_CODE },
      { path: '/beneath-leviathan', instanceCode: 'beneath-leviathan' },
    ].map((instance) => Object.freeze(instance)),
  ),
});

/**
 * Checks a release content set: the foundation, valid saga codes, and instances with `/` first,
 * a valid path and a valid code each, none twice, each at the path launch and travel reach it by.
 * @param {Object} [content=RELEASE_CONTENT]
 * @returns {Object} The same content set.
 * @throws {Error} On the first defect.
 * @memberof CyberiaReleaseContent
 */
const validateReleaseContent = (content = RELEASE_CONTENT) => {
  if (content.foundation !== true) throw new Error('A release carries the foundation');
  const assertCodes = (kind, codes) => {
    const invalid = codes.find((code) => !CONTENT_CODE_PATTERN.test(`${code ?? ''}`));
    if (invalid !== undefined) throw new Error(`Invalid release ${kind} code "${invalid}"`);
    if (new Set(codes).size !== codes.length) throw new Error(`The release names one ${kind} code twice`);
  };
  assertCodes('saga', content.sagas);
  if (content.instances[0]?.path !== '/') throw new Error('The first release instance must serve /');
  normalizeInstanceTopology({ variants: content.instances.map(({ path }) => path) }, 'release instances');
  assertCodes(
    'instance',
    content.instances.map(({ instanceCode }) => instanceCode),
  );
  for (const { path, instanceCode } of content.instances) {
    const reached = worldPathOf(instanceCode) || '/';
    if (path !== reached)
      throw new Error(`Release instance ${instanceCode} serves ${path}; launch and travel reach it at ${reached}`);
  }
  return content;
};

/**
 * The instance codes a release carries: the named ones, else the release instances.
 * @param {string[]} [requested=[]] - Codes the caller names.
 * @param {Object} [content=RELEASE_CONTENT]
 * @returns {string[]}
 * @memberof CyberiaReleaseContent
 */
const releaseInstanceCodes = (requested = [], content = RELEASE_CONTENT) =>
  requested.length > 0 ? [...requested] : content.instances.map(({ instanceCode }) => instanceCode);

/** The snapshot of a world binds each item to the definition in `object-layers/<itemId>.json`. */
const SNAPSHOT_BINDINGS = 'object-layers';

/**
 * The definition each item of a world snapshot directory is bound to.
 * @param {string} dir - A world snapshot directory.
 * @returns {Object<string,string>} Item id → cid; empty without a snapshot.
 * @memberof CyberiaReleaseContent
 */
const snapshotBindings = (dir) => {
  const bound = path.join(dir, SNAPSHOT_BINDINGS);
  if (!fs.existsSync(bound)) return {};
  return Object.fromEntries(
    fs
      .readdirSync(bound)
      .filter((file) => file.endsWith('.json'))
      .map((file) => [path.basename(file, '.json'), JSON.parse(fs.readFileSync(path.join(bound, file), 'utf8')).cid]),
  );
};

/** The definition each item of a world of an opened artifact is bound to, read through its verified reader. */
const artifactBindings = ({ manifest, json }, code) => {
  const prefix = `instances/${code}/${SNAPSHOT_BINDINGS}/`;
  return Object.fromEntries(
    Object.keys(manifest.files)
      .filter((file) => file.startsWith(prefix))
      .map((file) => [path.basename(file, '.json'), json(file).cid]),
  );
};

/**
 * The items that worlds bind to different definitions. A release keeps one binding per item, so it
 * cannot run them all.
 * @param {Object<string, Object<string,string>>} bindings - World code → item id → cid.
 * @returns {string[]} One line per item, `<itemId>: <code> <cid>, …`, by item id.
 * @memberof CyberiaReleaseContent
 */
const bindingConflicts = (bindings) => {
  const byItem = new Map();
  for (const [code, items] of Object.entries(bindings))
    for (const [itemId, cid] of Object.entries(items)) byItem.set(itemId, { ...byItem.get(itemId), [code]: cid });
  return [...byItem]
    .filter(([, worlds]) => new Set(Object.values(worlds)).size > 1)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([itemId, worlds]) =>
        `${itemId}: ${Object.entries(worlds)
          .map(([code, cid]) => `${code} ${cid}`)
          .join(', ')}`,
    );
};

/**
 * What a release imports from a content artifact: the release sagas, the selected instances and all
 * the global content. Any other saga or instance of the artifact stays out.
 * @param {Object} params
 * @param {{manifest: {sagas: string[], instances: string[], global: string[], files: Object}, json: Function}} params.artifact -
 *   The opened content artifact.
 * @param {string[]} [params.instances=[]] - Instance codes to import; the release instances when empty.
 * @param {Object} [params.content=RELEASE_CONTENT]
 * @returns {{sagas: string[], instances: string[], globalContent: string[]}}
 * @throws {Error} When the content set is invalid, the artifact lacks a selected saga or instance, or
 *   two selected instances bind one item to different definitions.
 * @memberof CyberiaReleaseContent
 */
const selectReleaseContent = ({ artifact, instances = [], content = RELEASE_CONTENT }) => {
  const { manifest } = artifact;
  validateReleaseContent(content);
  const held = (kind, codes, available) => {
    const missing = codes.filter((code) => !available.includes(code));
    if (missing.length > 0)
      throw new Error(
        `The content artifact holds no ${kind} ${missing.join(', ')}; it holds ${available.join(', ') || 'none'}`,
      );
    return codes;
  };
  const selected = {
    sagas: held('saga', [...content.sagas], manifest.sagas),
    instances: held('instance', releaseInstanceCodes(instances, content), manifest.instances),
    globalContent: [...manifest.global],
  };
  const conflicts = bindingConflicts(
    Object.fromEntries(selected.instances.map((code) => [code, artifactBindings(artifact, code)])),
  );
  if (conflicts.length > 0)
    throw new Error(
      `The release instances bind one item to different definitions; export each of them again from one workspace:\n${conflicts.join('\n')}`,
    );
  return selected;
};

/**
 * The code of the world a path serves.
 * @param {string} path - A release path.
 * @returns {string}
 * @throws {Error} When no release instance serves the path.
 * @memberof CyberiaReleaseContent
 */
const releaseInstanceCode = (path) => {
  const instance = RELEASE_CONTENT.instances.find((entry) => entry.path === path);
  if (!instance) throw new Error(`No dd-cyberia release instance serves ${path}`);
  return instance.instanceCode;
};

/**
 * Sets the release paths as the variants of each named instance family.
 * @param {Array<object>} confInstances - The raw entries of conf.instances.json.
 * @param {string[]} familyIds - The template ids to set.
 * @returns {Array<object>} New entries.
 * @throws {Error} When the release content is invalid, or the conf declares no entry for a family.
 * @memberof CyberiaReleaseContent
 */
const withReleaseVariants = (confInstances, familyIds) => {
  validateReleaseContent();
  const missing = familyIds.filter((id) => !confInstances.some((entry) => entry.id === id));
  if (missing.length) throw new Error(`conf.instances.json declares no ${missing.join(', ')}`);
  const variants = RELEASE_CONTENT.instances.map(({ path }) => path);
  return confInstances.map((entry) =>
    familyIds.includes(entry.id) ? { ...entry, multiInstance: { variants } } : entry,
  );
};

/**
 * Builds the runtime env of one game instance: the instance keys its runtime reads, from the world
 * its path serves. Other runtimes keep their env.
 * @param {object} context
 * @param {{runtime?:string, path?:string}} [context.instance] - Expanded instance descriptor.
 * @param {Object<string,string>} [context.env] - Canonical env values.
 * @returns {Object<string,string>}
 * @memberof CyberiaReleaseContent
 */
function buildCyberiaMmoInstanceEnv({ instance = {}, env = {} }) {
  if (instance.runtime === 'cyberia-server')
    return { ...env, INSTANCE_CODE: releaseInstanceCode(instance.path), CYBERIA_BASE_PATH: instance.path };
  if (instance.runtime === 'cyberia-client') {
    // The client reads no instance code: its pod never receives one.
    const { CYBERIA_INSTANCE_CODE: _code, ...rest } = env;
    return { ...rest, CYBERIA_BASE_PATH: instance.path };
  }
  return { ...env };
}

/**
 * The renders of one instance family: the `run instance-build-manifest` flags of each environment a build writes. The
 * production one names the node that runs the pods; a Kind cluster has no such node.
 * @param {{dev?: boolean, nodeName?: string}} [options]
 * @returns {string[][]}
 * @throws {Error} When a production render names no node.
 * @memberof CyberiaReleaseContent
 */
const gameManifestRenders = ({ dev = false, nodeName = '' } = {}) => {
  const development = ['--kind', '--env', 'development'];
  if (dev) return [development];
  if (!nodeName)
    throw new Error(
      'The production game manifests name the node that runs their pods: give --node-name <node>, or --dev for the ' +
        'development manifests only',
    );
  return [development, ['--kubeadm', '--env', 'production', '--node-name', nodeName]];
};

export {
  RELEASE_CONTENT,
  bindingConflicts,
  buildCyberiaMmoInstanceEnv,
  gameManifestRenders,
  releaseInstanceCode,
  releaseInstanceCodes,
  selectReleaseContent,
  snapshotBindings,
  validateReleaseContent,
  withReleaseVariants,
};
