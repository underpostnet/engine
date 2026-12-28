/**
 * The `tmp` command: what fills the temporary directories of this host, and the removal of what no process uses.
 * @module packages/underpost-cli/src/cli/tmp.js
 * @namespace UnderpostTmp
 */

import os from 'node:os';
import { removeTemporaryEntries, temporaryEntries, temporaryMemory } from '../server/ops/temporary-files.js';
import { listPrinter } from '../server/runtime/list-output.js';
import { megabytes } from '../server/runtime/resource-governor.js';

/** The entries the list for a person shows. */
const SHOWN = 20;

const COLUMNS = Object.freeze({
  bytes: 'SIZE',
  ageHours: 'AGE',
  uid: 'UID',
  state: 'STATE',
  path: 'PATH',
  reason: 'KEPT',
});

const FORMAT = Object.freeze({
  bytes: megabytes,
  ageHours: (hours) => (hours < 48 ? `${Math.floor(hours)} h` : `${Math.floor(hours / 24)} d`),
});

const sizeOf = (entries) => megabytes(entries.reduce((total, { bytes }) => total + bytes, 0));

const memoryText = ({ totalBytes, availableBytes, tmpfs }) =>
  [
    `RAM: ${megabytes(availableBytes)} available of ${megabytes(totalBytes)}`,
    ...tmpfs.map(({ path, bytes }) => `${path} holds ${megabytes(bytes)} of it`),
  ].join('; ');

/**
 * Prints the entries of the temporary directories, the largest first. With `apply` it removes the unused ones.
 * @param {object} options - `apply`, `minAge` (hours), and the output of {@link ListOutput.listPrinter}: `field`,
 *   `json`, `table`.
 * @returns {object[]} The entries; exit code 1 when one was not removed.
 * @memberof UnderpostTmp
 */
const temporaryFiles = ({ apply = false, minAge, field = '', json = false, table = false }) => {
  const print = listPrinter({ columns: COLUMNS, format: FORMAT, field, json, table });
  const entries = temporaryEntries({ minAgeHours: minAge });
  print(field || json ? entries : entries.slice(0, SHOWN));
  // The document goes to stdout alone.
  const say = (line) => console.error(line);
  if (entries.length > SHOWN && !field && !json) say(`... ${entries.length - SHOWN} smaller entries: --json shows all`);
  const unused = entries.filter(({ state }) => state === 'inactive');
  const others = entries.filter(({ uid }) => uid !== process.getuid());
  say(`\n${memoryText(temporaryMemory())}`);
  if (others.length && process.getuid() !== 0)
    say(`${others.length} entries are of another account than ${os.userInfo().username}: run as root to include them`);
  if (!apply) {
    say(`${unused.length} unused entries hold ${sizeOf(unused)}${unused.length ? ': --apply removes them' : ''}`);
    return entries;
  }
  const { removed, failed } = removeTemporaryEntries(entries);
  say(`Removed ${removed.length} entries of ${sizeOf(removed)}. ${memoryText(temporaryMemory())}`);
  for (const { path } of failed) say(`Not removed: ${path}`);
  if (failed.length) process.exitCode = 1;
  return entries;
};

export { temporaryFiles };
