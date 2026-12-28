/**
 * The MySQL client option file of one database step: the connection credentials in a private file on tmpfs, so no
 * password reaches a process argument. Each step has its own directory, named with the identity of its writer: its pid,
 * its start time and the boot it runs in.
 * @module src/projects/lampp/runtime/mysql-option-file.js
 * @namespace MysqlOptionFile
 */
'use strict';

import fs from 'fs-extra';
import os from 'node:os';
import path from 'node:path';
import { loggerFactory } from '../../../server/ops/logger.js';

const logger = loggerFactory(import.meta);

/** The magic number of a tmpfs file system. */
const TMPFS_MAGIC = 0x01021994;

/** The name of an option directory: its writer's pid, start time and boot, then six random characters. */
const OPTION_DIRECTORY = /^underpost-mysql-(\d+)-(\d+)-([0-9a-f]{8})-[A-Za-z0-9]{6}$/;

/**
 * The age after which a directory of a process that no longer runs is stale.
 * @constant {number}
 * @memberof MysqlOptionFile
 */
const STALE_AFTER_MS = 10 * 60 * 1000;

const active = new Set();
let exitHook = false;

const isTmpfs = (directory) => {
  try {
    return fs.statfsSync(directory).type === TMPFS_MAGIC;
  } catch {
    return false;
  }
};

/**
 * The root of the option directories: the runtime directory of this user, else `/dev/shm`, when it is tmpfs owned as
 * expected. Without one, the temporary directory, with a warning: the file then reaches a disk.
 * @returns {string}
 * @memberof MysqlOptionFile
 */
const optionRoot = () => {
  const runtime = `${process.env.XDG_RUNTIME_DIR ?? ''}`;
  if (runtime && path.isAbsolute(runtime) && isTmpfs(runtime)) {
    const stat = fs.statSync(runtime);
    if (stat.uid === process.getuid() && (stat.mode & 0o077) === 0) return runtime;
  }
  if (isTmpfs('/dev/shm')) return '/dev/shm';
  logger.warn('No tmpfs for the MySQL option file: it uses the temporary directory');
  return os.tmpdir();
};

/** The first eight characters of the boot id; '00000000' without one. */
const bootId = () => {
  try {
    return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').replaceAll('-', '').slice(0, 8);
  } catch {
    return '00000000';
  }
};

/** The start time of a process in clock ticks after boot (field 22 of `/proc/<pid>/stat`); 0 when unknown. */
const processStart = (pid) => {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]) || 0;
  } catch {
    return 0;
  }
};

/**
 * The name prefix of the option directories of a process: its pid, start time and boot.
 * @param {number} [pid]
 * @returns {string}
 * @memberof MysqlOptionFile
 */
const writerPrefix = (pid = process.pid) => `underpost-mysql-${pid}-${processStart(pid)}-${bootId()}-`;

/**
 * Whether the writer of a directory still runs: the same boot, and a process with its pid and its start time. A
 * process that took a reused pid has another start time. Without `/proc`, the pid alone decides.
 */
const writerRuns = (pid, start, boot) => {
  if (boot !== bootId()) return false;
  const current = processStart(pid);
  if (current || start) return current === start;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

/**
 * Removes the option directories a killed process left. A directory goes only when this user owns it, its writer no
 * longer runs (another boot, no process with its pid, or one with another start time), it is older than the threshold,
 * and it holds `client.cnf` only.
 * @param {object} [options]
 * @param {string} [options.root] - The root to sweep.
 * @param {number} [options.maxAgeMs] - The age threshold.
 * @returns {string[]} The removed directories.
 * @memberof MysqlOptionFile
 */
const cleanStaleOptionFiles = ({ root = optionRoot(), maxAgeMs = STALE_AFTER_MS } = {}) => {
  const removed = [];
  for (const name of fs.readdirSync(root)) {
    const match = OPTION_DIRECTORY.exec(name);
    if (!match) continue;
    const directory = path.join(root, name);
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || Date.now() - stat.mtimeMs < maxAgeMs) continue;
    if (writerRuns(Number(match[1]), Number(match[2]), match[3])) continue;
    if (fs.readdirSync(directory).some((entry) => entry !== 'client.cnf')) continue;
    fs.rmSync(directory, { recursive: true, force: true });
    removed.push(directory);
  }
  if (removed.length > 0) logger.warn('Removed stale MySQL option files', { directories: removed.length });
  return removed;
};

/** An option-file value: quoted, with the escape sequences of the MySQL option file grammar. */
const optionValue = (text) =>
  `"${`${text ?? ''}`.replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('\r', '\\r').replaceAll('\t', '\\t')}"`;

/**
 * Runs a step with a client option file of mode 0600 in a new 0700 directory. The directory goes after the step,
 * whether it succeeds or fails, and at process exit; {@link cleanStaleOptionFiles} removes one a SIGKILL leaves.
 * @param {{host: string, user: string, password: string}} credentials
 * @param {(file: string) => *} step - Receives the path of the option file, never its content.
 * @returns {*} What the step returns.
 * @memberof MysqlOptionFile
 */
const withClientOptionFile = ({ host, user, password }, step) => {
  const root = optionRoot();
  cleanStaleOptionFiles({ root });
  if (!exitHook) {
    process.once('exit', () => {
      for (const directory of active) fs.rmSync(directory, { recursive: true, force: true });
    });
    exitHook = true;
  }
  const directory = fs.mkdtempSync(path.join(root, writerPrefix()));
  active.add(directory);
  try {
    const file = path.join(directory, 'client.cnf');
    fs.writeFileSync(
      file,
      `[client]\nhost=${optionValue(host)}\nuser=${optionValue(user)}\npassword=${optionValue(password)}\n`,
      { mode: 0o600, flag: 'wx' },
    );
    return step(file);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
    active.delete(directory);
  }
};

export { STALE_AFTER_MS, cleanStaleOptionFiles, optionRoot, withClientOptionFile, writerPrefix };
