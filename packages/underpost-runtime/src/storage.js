/**
 * The storage roots of a process: configuration, state, logs, cache, data, development TLS and extensions. They
 * follow the XDG base directories of the scope user. Under `sudo` the scope user is the caller, never root.
 * @module @underpostnet/runtime/storage
 */
'use strict';

import crypto from 'node:crypto';
import fs from 'fs-extra';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import nodePath from 'node:path';

/**
 * Who runs this process: the effective user, and the user `sudo` ran it for.
 * @returns {{user: string, uid: number, sudoUser: string, sudoUid: number|null}}
 */
const identityFactory = () => {
  const { username, uid } = os.userInfo();
  const sudoUid = Number.parseInt(process.env.SUDO_UID ?? '', 10);
  return {
    user: username,
    uid,
    sudoUser: `${process.env.SUDO_USER ?? ''}`,
    sudoUid: Number.isInteger(sudoUid) ? sudoUid : null,
  };
};

const scopeCache = new Map();

/**
 * The user whose roots this process uses: the `sudo` caller when root runs for another user, else the effective
 * user.
 * @returns {{user: string, uid: number, gid: number, home: string, elevated: boolean}}
 * @throws {Error} When the home of the `sudo` caller is unknown.
 */
const storageScopeFactory = () => {
  const identity = identityFactory();
  const elevated = identity.uid === 0 && Boolean(identity.sudoUser) && Boolean(identity.sudoUid);
  const key = elevated ? identity.sudoUser : '';
  if (scopeCache.has(key)) return scopeCache.get(key);
  let scope;
  if (!elevated)
    scope = { user: identity.user, uid: identity.uid, gid: process.getgid(), home: os.homedir(), elevated };
  else {
    let entry = '';
    try {
      entry = execFileSync('getent', ['passwd', identity.sudoUser], { encoding: 'utf8' }).trim();
    } catch {
      entry = '';
    }
    const [, , uid, gid, , home] = entry.split(':');
    if (!home || Number(uid) !== identity.sudoUid)
      throw Object.assign(
        new Error(`The home of SUDO_USER ${identity.sudoUser} is unknown: set the XDG base directories explicitly`),
        { expected: true },
      );
    scope = { user: identity.sudoUser, uid: identity.sudoUid, gid: Number(gid), home, elevated };
  }
  scopeCache.set(key, scope);
  return scope;
};

/**
 * The `underpost` directory of one XDG base directory. A relative XDG value is ignored, as the specification says.
 * @param {string} key - XDG variable name.
 * @param {string} fallback - Default base, relative to the home of the scope user.
 * @param {string} home - Home of the scope user.
 * @returns {string} Absolute path.
 */
const xdgRootFactory = (key, fallback, home) => {
  const base = `${process.env[key] ?? ''}`.trim();
  return nodePath.join(nodePath.isAbsolute(base) ? base : nodePath.join(home, fallback), 'underpost');
};

/**
 * The storage roots of this process. Nothing creates them.
 * @returns {{storageScope: object, userConfigRoot: string, stateRoot: string, logRoot: string, cacheRoot: string,
 *   dataRoot: string, tlsRoot: string, extensionRoot: string}} Absolute paths.
 */
const storageRootsFactory = () => {
  const storageScope = storageScopeFactory();
  const root = (key, fallback) => xdgRootFactory(key, fallback, storageScope.home);
  const stateRoot = root('XDG_STATE_HOME', '.local/state');
  const dataRoot = root('XDG_DATA_HOME', '.local/share');
  return {
    storageScope,
    userConfigRoot: root('XDG_CONFIG_HOME', '.config'),
    stateRoot,
    logRoot: nodePath.join(stateRoot, 'logs'),
    cacheRoot: root('XDG_CACHE_HOME', '.cache'),
    dataRoot,
    tlsRoot: nodePath.join(dataRoot, 'tls'),
    extensionRoot: nodePath.join(dataRoot, 'extensions'),
  };
};

/** Gives a path the scope user under `sudo`, so the data of the caller stays the caller's. */
const ownByScope = (path, scope = storageScopeFactory()) => {
  if (scope.elevated) fs.lchownSync(path, scope.uid, scope.gid);
};

/**
 * Creates a storage directory and each missing parent with mode 0700. Under `sudo` the scope user owns what this
 * creates.
 * @param {string} path - Absolute directory.
 * @returns {string} The directory.
 */
const ensureStorageDirectory = (path) => {
  const missing = [];
  for (let current = nodePath.resolve(path); !fs.existsSync(current); current = nodePath.dirname(current))
    missing.unshift(current);
  for (const directory of missing) {
    try {
      fs.mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
      // Another process created it first, and owns it.
      if (error.code === 'EEXIST') continue;
      throw error;
    }
    ownByScope(directory);
  }
  return path;
};

/**
 * Writes one storage file with an owner-only mode through a temporary file, an fsync and a rename, then fsyncs its
 * directory: after a crash the file holds the old content or the new one, never a part.
 * @param {string} path - Absolute file path.
 * @param {string|Buffer} content - File content.
 * @param {number} [mode=0o600] - File mode.
 * @returns {void}
 */
const writeStorageFile = (path, content, mode = 0o600) => {
  const directory = nodePath.dirname(path);
  ensureStorageDirectory(directory);
  const staged = `${path}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const file = fs.openSync(staged, 'wx', mode);
  try {
    fs.writeFileSync(file, content);
    fs.fsyncSync(file);
  } finally {
    fs.closeSync(file);
  }
  ownByScope(staged);
  fs.renameSync(staged, path);
  const parent = fs.openSync(directory, 'r');
  try {
    fs.fsyncSync(parent);
  } finally {
    fs.closeSync(parent);
  }
};

/**
 * The SHA-256 digest of a file, or of a directory tree by its relative paths, link targets and file contents.
 * @param {string} path - Absolute path.
 * @returns {string} Hex digest.
 */
const contentDigest = (path) => {
  const hash = crypto.createHash('sha256');
  const visit = (absolute, relative) => {
    const stat = fs.lstatSync(absolute);
    if (stat.isSymbolicLink()) hash.update(`link:${relative}:${fs.readlinkSync(absolute)}\n`);
    else if (stat.isDirectory()) {
      hash.update(`dir:${relative}\n`);
      for (const name of fs.readdirSync(absolute).sort())
        visit(nodePath.join(absolute, name), relative ? `${relative}/${name}` : name);
    } else
      hash.update(`file:${relative}:${crypto.createHash('sha256').update(fs.readFileSync(absolute)).digest('hex')}\n`);
  };
  visit(path, '');
  return hash.digest('hex');
};

export {
  contentDigest,
  ensureStorageDirectory,
  identityFactory,
  ownByScope,
  storageRootsFactory,
  storageScopeFactory,
  writeStorageFile,
  xdgRootFactory,
};
