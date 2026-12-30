/**
 * Which private releases keep their images and bulky artifacts, and why: the active release, the releases a rollback
 * returns to, and the incoming release. Every other release keeps its signed records, and its OCI archives, source
 * packs and checkouts are reclaimable: the image prune and the release prune remove them.
 * @module packages/underpost-cli/src/server/release/release-retention.js
 * @namespace ReleaseRetention
 */

import fs from 'fs-extra';
import nodePath from 'node:path';
import { lifecycleRoot } from './lifecycle.js';
import { RETAINED_PREVIOUS_GROUPS } from './prune-plan.js';
import { RELEASE_ID, releaseDirectory } from './private-release-manifest.js';
import { groupOpen, groupState, releaseGroups } from './release-group.js';

/** The environment of every private release. */
const RELEASE_ENVIRONMENT = 'production';

/** Why a release stays. */
const RETENTION = Object.freeze({
  active: 'active release',
  rollback: 'rollback release',
  incoming: 'incoming release',
});

/** The parts of a release directory a reclaim removes, besides its OCI archives; every signed record stays, and the
 * receipt of each execution context. */
const RECLAIMABLE_DIRECTORIES = Object.freeze(['sources', 'checkouts']);

/** The record a reclaim leaves in a release directory: no stage runs the release again. */
const RECLAIM_RECORD = 'reclaimed.json';

/**
 * The retention of the releases of one deploy id. Active: a release a pod runs, and the release of the newest verified
 * group. Rollback: the releases of the verified groups a rollback returns to. Incoming: the release of a group that is
 * still open, and the newest release when no group deploys it yet. `activeOnly` keeps the active releases alone.
 * @param {{releaseIds: string[], groups: object[], inUse?: Iterable<string>, activeOnly?: boolean}} params -
 *   `groups`: its release groups, newest first; `inUse`: release ids that pods run.
 * @returns {Map<string, string>} The reason of each kept release.
 * @memberof ReleaseRetention
 */
const releaseRetention = ({ releaseIds, groups, inUse = [], activeOnly = false }) => {
  const owned = new Set(releaseIds);
  const kept = new Map();
  const keep = (releaseId, reason) => {
    if (owned.has(releaseId) && !kept.has(releaseId)) kept.set(releaseId, reason);
  };
  const released = groups.filter(({ release }) => RELEASE_ID.test(`${release?.releaseId}`));
  const verified = released.filter((group) => groupState(group) === 'verified');
  for (const releaseId of inUse) keep(releaseId, RETENTION.active);
  keep(verified[0]?.release.releaseId, RETENTION.active);
  if (activeOnly) return kept;
  for (const group of verified.slice(1, 1 + RETAINED_PREVIOUS_GROUPS))
    keep(group.release.releaseId, RETENTION.rollback);
  for (const group of released) if (groupOpen(group)) keep(group.release.releaseId, RETENTION.incoming);
  const deployed = new Set(released.map(({ release }) => release.releaseId));
  const newest = [...owned].sort().at(-1);
  if (!deployed.has(newest)) keep(newest, RETENTION.incoming);
  return kept;
};

/**
 * The release ids of each deploy id in the lifecycle store of this host, oldest first.
 * @returns {Map<string, string[]>}
 * @memberof ReleaseRetention
 */
const storeReleases = () => {
  const root = nodePath.join(lifecycleRoot(), 'releases');
  const releases = new Map();
  for (const deployId of fs.existsSync(root) ? fs.readdirSync(root) : []) {
    const directory = nodePath.join(root, deployId, RELEASE_ENVIRONMENT);
    const releaseIds = fs.existsSync(directory)
      ? fs.readdirSync(directory).filter((name) => RELEASE_ID.test(name))
      : [];
    if (releaseIds.length) releases.set(deployId, releaseIds.sort());
  }
  return releases;
};

/**
 * The retention of every release in the lifecycle store of this host ({@link releaseRetention}).
 * @param {{inUse?: Iterable<string>, activeOnly?: boolean, releases?: Map<string, string[]>,
 *   groupsOf?: (deployId: string) => object[]}} [params]
 * @returns {Map<string, string>|null} The reason of each kept release; null when the store holds no release.
 * @memberof ReleaseRetention
 */
const storeRetention = ({
  inUse = [],
  activeOnly = false,
  releases = storeReleases(),
  groupsOf = (deployId) => releaseGroups(deployId, RELEASE_ENVIRONMENT),
} = {}) => {
  if (!releases.size) return null;
  const used = [...inUse];
  const kept = new Map();
  for (const [deployId, releaseIds] of releases)
    for (const [releaseId, reason] of releaseRetention({
      releaseIds,
      groups: groupsOf(deployId),
      inUse: used,
      activeOnly,
    }))
      kept.set(releaseId, reason);
  return kept;
};

/** The `--keep-release` value of a retention with no kept release. */
const NO_RELEASE = 'none';

/**
 * A retention as one command argument: `<release id>=<kind>` pairs, comma-separated; `none` when it keeps nothing.
 * @param {Map<string, string>} kept - {@link storeRetention}.
 * @returns {string}
 * @memberof ReleaseRetention
 */
const retentionArgument = (kept) =>
  [...kept]
    .map(([releaseId, reason]) => `${releaseId}=${Object.keys(RETENTION).find((kind) => RETENTION[kind] === reason)}`)
    .join(',') || NO_RELEASE;

/**
 * Reads a retention argument ({@link retentionArgument}).
 * @param {string} value
 * @returns {Map<string, string>}
 * @memberof ReleaseRetention
 */
const parseRetention = (value) => {
  const kept = new Map();
  if (`${value}` === NO_RELEASE) return kept;
  for (const pair of `${value}`.split(',')) {
    const [releaseId, kind] = pair.split('=');
    if (!RELEASE_ID.test(releaseId) || !Object.hasOwn(RETENTION, kind))
      throw new Error(`--keep-release takes <release id>=<${Object.keys(RETENTION).join('|')}> pairs, not "${pair}"`);
    kept.set(releaseId, RETENTION[kind]);
  }
  return kept;
};

/** The release id an image reference names by its tag, or ''. */
const releaseIdOfTag = (reference) => {
  const tag = `${reference}`.split('@')[0].split('/').pop().split(':')[1] ?? '';
  return RELEASE_ID.test(tag) ? tag : '';
};

/**
 * The releases that image references name: by a release tag, or by the digest of an image its manifest records. A
 * production pod names its image by digest only.
 * @param {Iterable<string>} references
 * @param {Map<string, string[]>} [releases] - {@link storeReleases}.
 * @returns {string[]}
 * @memberof ReleaseRetention
 */
const releaseIdsOfImages = (references, releases = storeReleases()) => {
  const named = [...references];
  const digests = new Set(named.map((reference) => `${reference}`.split('@')[1]).filter(Boolean));
  const ids = new Set(named.map(releaseIdOfTag).filter(Boolean));
  for (const [deployId, releaseIds] of digests.size ? releases : [])
    for (const releaseId of releaseIds) {
      const manifest = fs.readJsonSync(nodePath.join(releaseDirectory(deployId, releaseId), 'manifest.json'), {
        throws: false,
      });
      if (Object.values(manifest?.images ?? {}).some(({ digest }) => digests.has(digest))) ids.add(releaseId);
    }
  return [...ids];
};

/** The bytes a file or a directory tree holds; a link counts as itself. */
const treeBytes = (path) => {
  const stat = fs.lstatSync(path);
  if (!stat.isDirectory()) return stat.size;
  return fs.readdirSync(path).reduce((sum, name) => sum + treeBytes(nodePath.join(path, name)), 0);
};

/**
 * The parts of one release directory a reclaim removes: its OCI archives, source packs, checkouts and the trees and
 * runtimes of its execution contexts.
 * @param {string} directory
 * @returns {string[]} Paths relative to the release directory.
 * @memberof ReleaseRetention
 */
const reclaimableParts = (directory) => {
  const entriesOf = (name) => {
    const path = nodePath.join(directory, name);
    return fs.existsSync(path) ? fs.readdirSync(path).map((entry) => `${name}/${entry}`) : [];
  };
  return [
    ...entriesOf('images').filter((path) => path.endsWith('.oci.tar')),
    ...[
      ...RECLAIMABLE_DIRECTORIES,
      ...entriesOf('contexts').flatMap((path) => [`${path}/tree`, `${path}/runtime`]),
    ].filter((path) => fs.existsSync(nodePath.join(directory, path))),
  ];
};

/**
 * Why no stage can run a release any more, or '': a reclaim removed its archives and sources.
 * @param {string} directory
 * @param {string} releaseId
 * @returns {string}
 * @memberof ReleaseRetention
 */
const reclaimedProblem = (directory, releaseId) => {
  const record = nodePath.join(directory, RECLAIM_RECORD);
  if (!fs.existsSync(record)) return '';
  const { at } = fs.readJsonSync(record, { throws: false }) ?? {};
  return `${releaseId}: a release prune removed its archives and sources${at ? ` at ${at}` : ''}: plan a new release`;
};

/**
 * Removes the OCI archives, source packs and checkouts of each release of this host that its retention does not keep,
 * and records the reclaim in the release; its signed records stay. With `dryRun` it only measures them.
 * @param {{kept: Map<string, string>, deployId?: string, protect?: string[], dryRun?: boolean,
 *   releases?: Map<string, string[]>, now?: Date}} params - `kept`: {@link storeRetention}; `deployId`: its releases
 *   alone; `protect`: releases to keep as incoming whatever the retention says.
 * @returns {Array<{deployId: string, releaseId: string, bytes: number, result: string, reason: string}>} `result`:
 *   `removed`, `removable`, `kept` or `empty`.
 * @memberof ReleaseRetention
 */
const reclaimReleases = ({
  kept,
  deployId,
  protect = [],
  dryRun = false,
  releases = storeReleases(),
  now = new Date(),
}) => {
  const rows = [];
  for (const [owner, releaseIds] of releases) {
    if (deployId && owner !== deployId) continue;
    for (const releaseId of releaseIds) {
      const directory = releaseDirectory(owner, releaseId);
      const parts = reclaimableParts(directory);
      const bytes = parts.reduce((sum, part) => sum + treeBytes(nodePath.join(directory, part)), 0);
      const reason = kept.get(releaseId) ?? (protect.includes(releaseId) ? RETENTION.incoming : '');
      const row = { deployId: owner, releaseId, bytes, reason };
      if (reason) rows.push({ ...row, result: 'kept' });
      else if (!parts.length) rows.push({ ...row, result: 'empty' });
      else if (dryRun) rows.push({ ...row, result: 'removable' });
      else {
        for (const part of parts) fs.removeSync(nodePath.join(directory, part));
        fs.writeFileSync(
          nodePath.join(directory, RECLAIM_RECORD),
          `${JSON.stringify({ at: now.toISOString(), parts, bytes }, null, 2)}\n`,
          { mode: 0o600 },
        );
        rows.push({ ...row, result: 'removed' });
      }
    }
  }
  return rows;
};

export {
  RECLAIM_RECORD,
  RETENTION,
  parseRetention,
  reclaimReleases,
  reclaimableParts,
  reclaimedProblem,
  releaseIdsOfImages,
  releaseRetention,
  retentionArgument,
  storeReleases,
  storeRetention,
  treeBytes,
};
