/**
 * The temporary files of a host: which entries of the temporary directories no process uses, and their removal. An
 * entry is used while a process has a file of it open, mapped, as its directory, on its command line or in its
 * environment, while a socket or a mount is in it, or while the owner of a bulk scratch directory runs.
 * @module packages/underpost-cli/src/server/ops/temporary-files.js
 * @namespace TemporaryFiles
 */

import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { HOST_LOCK_DIRECTORY, processRecordAlive } from '../runtime/host-lock.js';
import { bootId } from '../runtime/linux-resources.js';
import { bulkScratchRoot, scratchOwner } from '../runtime/scratch.js';

/** The hours without a change after which an unused entry can go, by default. */
const DEFAULT_MIN_AGE_HOURS = 24;

/** The filesystem type `statfs` reports for a tmpfs. */
const TMPFS_MAGIC = 0x01021994;

/** The names that belong to a service of the host or hold live platform state. */
const RESERVED_NAMES = [
  /^\./,
  /^systemd-private-/,
  /^snap[-.]/,
  /^underpost-(sandbox|kubecontext-\d+)$/,
  new RegExp(`^${nodePath.basename(HOST_LOCK_DIRECTORY)}$`),
];

const refusal = (message) => Object.assign(new Error(`[tmp] ${message}`), { expected: true });

const attempt = (read, otherwise) => {
  try {
    return read();
  } catch {
    return otherwise;
  }
};

/**
 * The temporary directories a scan reads. The one on disk keeps files across boots, so a scan takes the entries of
 * the platform alone there.
 */
const temporaryRoots = () => {
  const roots = [{ path: os.tmpdir(), only: null }];
  if (bulkScratchRoot() !== os.tmpdir()) roots.push({ path: bulkScratchRoot(), only: /^underpost-/ });
  return roots;
};

/**
 * The first process that uses each entry of the roots, from `/proc`. Without root it reads the open files of the
 * processes of this account only.
 * @param {string[]} roots
 * @param {string} [proc] - The procfs mount.
 * @returns {Map<string, string>} The user of each entry path.
 * @memberof TemporaryFiles
 */
const temporaryUsers = (roots, proc = '/proc') => {
  const users = new Map();
  const patterns = roots.map((root) => [
    root,
    new RegExp(`(?<![\\w./-])${RegExp.escape(root)}/([^/\\0\\s:;,'"]+)`, 'g'),
  ]);
  const claim = (text, user) => {
    for (const [root, pattern] of patterns)
      for (const [, name] of text.matchAll(pattern)) {
        const path = nodePath.join(root, name);
        if (!users.has(path)) users.set(path, user);
      }
  };
  const read = (file) => attempt(() => fs.readFileSync(nodePath.join(proc, file), 'utf8'), '');
  const link = (file) => attempt(() => fs.readlinkSync(nodePath.join(proc, file)), '');
  const processes = fs
    .readdirSync(proc)
    .filter((name) => /^\d+$/.test(name) && Number(name) !== process.pid)
    .map((pid) => ({ pid, user: `${read(`${pid}/comm`).trim() || 'process'} (${pid})` }));
  // A process that has the file open names the user better than one that inherited an environment.
  for (const { pid, user } of processes)
    for (const file of ['cwd', 'root', 'exe', ...attempt(() => fs.readdirSync(nodePath.join(proc, pid, 'fd')), [])])
      claim(link(/^\d+$/.test(file) ? `${pid}/fd/${file}` : `${pid}/${file}`), user);
  for (const { pid, user } of processes)
    for (const file of ['cmdline', 'environ', 'maps']) claim(read(`${pid}/${file}`), user);
  claim(read('net/unix'), 'a socket');
  claim(read('self/mounts'), 'a mount');
  return users;
};

/** The bytes a tree holds and the time of its last change, without the trees this account cannot read. */
const treeUsage = (path) => {
  let bytes = 0;
  let changedAt = 0;
  const visit = (file) => {
    const stat = attempt(() => fs.lstatSync(file), null);
    if (!stat) return;
    bytes += stat.blocks * 512;
    changedAt = Math.max(changedAt, stat.mtimeMs, stat.ctimeMs);
    if (stat.isDirectory())
      for (const name of attempt(() => fs.readdirSync(file), [])) visit(nodePath.join(file, name));
  };
  visit(path);
  return { bytes, changedAt };
};

/**
 * The entries of the temporary directories, the largest first.
 * @param {object} [params]
 * @param {number} [params.minAgeHours] - An unused entry stays `active` until this time without a change.
 * @param {Array<{path: string, only: RegExp|null}>} [params.roots]
 * @param {Map<string, string>} [params.users] - From {@link temporaryUsers}.
 * @param {number} [params.uid] - The account that scans: root takes the entries of every account.
 * @param {number} [params.now]
 * @returns {Array<{path: string, bytes: number, ageHours: number, uid: number, state: 'active'|'inactive',
 *   reason: string}>} `inactive`: nothing uses the entry and this account can remove it.
 * @throws {Error} When the age is less than one hour.
 * @memberof TemporaryFiles
 */
const temporaryEntries = ({
  minAgeHours = DEFAULT_MIN_AGE_HOURS,
  roots = temporaryRoots(),
  users = temporaryUsers(roots.map(({ path }) => path)),
  uid = process.getuid(),
  now = Date.now(),
} = {}) => {
  // A command that runs now can hold a directory that no process has open.
  if (!(minAgeHours >= 1)) throw refusal('--min-age takes 1 hour or more');
  const entries = roots.flatMap(({ path: root, only }) =>
    attempt(() => fs.readdirSync(root), [])
      .filter((name) => !RESERVED_NAMES.some((reserved) => reserved.test(name)) && (!only || only.test(name)))
      .flatMap((name) => {
        const path = nodePath.join(root, name);
        const stat = attempt(() => fs.lstatSync(path), null);
        if (!stat) return [];
        const { bytes, changedAt } = treeUsage(path);
        const ageHours = Math.max(0, (now - changedAt) / 3600000);
        const owner = scratchOwner(name);
        const reason =
          uid !== 0 && stat.uid !== uid
            ? 'of another account'
            : users.has(path)
              ? `used by ${users.get(path)}`
              : owner && processRecordAlive({ pid: owner, startTicks: null, bootId: bootId() })
                ? `scratch of process ${owner}`
                : ageHours < minAgeHours
                  ? `changed in the last ${minAgeHours} h`
                  : '';
        return [{ path, bytes, ageHours, uid: stat.uid, state: reason ? 'active' : 'inactive', reason }];
      }),
  );
  return entries.sort((a, b) => b.bytes - a.bytes);
};

/**
 * Removes the `inactive` entries of a scan. A link goes, never what it points at.
 * @param {Array<{path: string, state: string}>} entries - From {@link temporaryEntries}.
 * @returns {{removed: object[], failed: object[]}}
 * @memberof TemporaryFiles
 */
const removeTemporaryEntries = (entries) => {
  const { removed = [], failed = [] } = Object.groupBy(
    entries.filter(({ state }) => state === 'inactive'),
    ({ path }) =>
      attempt(() => {
        fs.rmSync(path, { recursive: true, force: true });
        return 'removed';
      }, 'failed'),
  );
  return { removed, failed };
};

/**
 * The RAM of the host, and the part the files of each temporary directory on tmpfs hold.
 * @returns {{totalBytes: number, availableBytes: number, tmpfs: Array<{path: string, bytes: number}>}}
 * @memberof TemporaryFiles
 */
const temporaryMemory = () => ({
  totalBytes: os.totalmem(),
  availableBytes: process.availableMemory(),
  tmpfs: temporaryRoots()
    .map(({ path }) => ({ path, stat: fs.statfsSync(path) }))
    .filter(({ stat }) => stat.type === TMPFS_MAGIC)
    .map(({ path, stat }) => ({ path, bytes: (stat.blocks - stat.bfree) * stat.bsize })),
});

export {
  DEFAULT_MIN_AGE_HOURS,
  removeTemporaryEntries,
  temporaryEntries,
  temporaryMemory,
  temporaryRoots,
  temporaryUsers,
};
