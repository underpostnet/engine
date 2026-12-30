/**
 * Key-level stores over dotenv files, and the versioned container state store of one workload.
 *
 * Container state (schema 2): `container-state.env` in the state root, or the file `UNDERPOST_CONTAINER_STATE_FILE`
 * names. Bridge (temporary): when `UNDERPOST_LEGACY_STATE_FILE` names the `.state` of a global installation, that file
 * is the source of truth for the CLI of an earlier container stage; each write goes to it first, then to the state
 * file. A lock beside the file of record serializes each read-modify-write of the store.
 * @module @underpostnet/runtime/state
 */
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import fs from 'fs-extra';
import nodePath from 'node:path';
import { loggerFactory } from './logging.js';
import { ensureStorageDirectory, storageRootsFactory, writeStorageFile } from './storage.js';

const logger = loggerFactory(import.meta);

/**
 * One dotenv line that parses back to its value: bare when it can, else in the first quote that keeps it, so a
 * multi-line key survives. A value no quote keeps throws.
 * @param {string} key
 * @param {*} value
 * @returns {string}
 */
const renderEnvLine = (key, value) => {
  const text = `${value}`;
  for (const quote of ['', "'", '"', '`']) {
    const line = `${key}=${quote}${text}${quote}`;
    if (dotenv.parse(line)[key] === text) return line;
  }
  throw new Error(`[state] ${key} has a value that no dotenv quote keeps`);
};

/**
 * Environment values as dotenv text; each value parses back unchanged.
 * @param {Object<string, *>} values
 * @returns {string}
 */
const renderEnv = (values) =>
  Object.keys(values)
    .map((key) => renderEnvLine(key, values[key]))
    .join('\n');

/**
 * Writes environment values as a dotenv file.
 * @param {string} path
 * @param {Object<string, *>} values
 */
const writeEnv = (path, values) => fs.writeFileSync(path, renderEnv(values), 'utf8');

/**
 * Removes a store path that exists as a directory, which a previous EISDIR bug could leave behind.
 * @param {string} storePath - Path to the store file.
 */
const guardStorePath = (storePath) => {
  if (fs.existsSync(storePath) && !fs.statSync(storePath).isFile()) {
    logger.warn(`Removing stale directory at store path: ${storePath}`);
    fs.removeSync(storePath);
  }
};

/**
 * Builds the CRUD surface for one dotenv-backed store.
 * @param {object} options - Store definition.
 * @param {Function} options.path - Resolves the store file path at call time, so a store whose
 *   location depends on the installation root is never captured at import.
 * @param {string} options.label - Name used in log lines.
 * @param {Function} [options.writeFile] - Writes the rendered store and returns true; a false result keeps the
 *   default write, which keeps the file mode the path already has.
 * @param {Function} [options.read] - Reads the values; the file at `path` otherwise.
 * @param {Function} [options.remove] - Removes the store; the file at `path` otherwise.
 * @param {Function} [options.transaction] - Runs one read-modify-write; a lock of the store goes here.
 * @returns {{get: Function, set: Function, delete: Function, list: Function, clean: Function, path: Function}} Store API.
 */
const dotenvStoreFactory = ({
  path,
  label,
  writeFile = () => false,
  read = () => {
    const storePath = path();
    if (!fs.existsSync(storePath) || !fs.statSync(storePath).isFile()) return {};
    return dotenv.parse(fs.readFileSync(storePath, 'utf8'));
  },
  remove = () => fs.removeSync(path()),
  transaction = (run) => run(),
}) => {
  const write = (values) => {
    const storePath = path();
    if (writeFile(storePath, renderEnv(values))) return;
    fs.ensureDirSync(nodePath.dirname(storePath));
    guardStorePath(storePath);
    writeEnv(storePath, values);
  };

  return {
    path,

    /**
     * Reads one key.
     * @param {string} key - Key to read.
     * @param {*} [value] - Unused; keeps the CLI argument arity uniform.
     * @param {object} [options] - Options.
     * @param {boolean} [options.plain] - Print the bare value on stdout.
     * @param {boolean} [options.disableLog] - Suppress logging.
     * @returns {string|undefined} Stored value.
     */
    get(key, value, options = {}) {
      // The environment is the fallback, not an override: the store file always wins where it has
      // the key. A container gets this configuration injected as environment variables rather than
      // as a mounted file — bind-mounting the directory that holds the file would hand the pod a
      // home-directory tree no unprivileged container can read under SELinux.
      const stored = read()[key] ?? process.env[key];
      // `--plain` is a machine read: an absent key prints nothing, never the string `undefined`,
      // so a caller testing for empty output is not handed a value that looks set.
      if (!options.disableLog)
        options.plain === true ? console.log(stored ?? '') : logger.info(`${key}(${typeof stored})`, stored);
      return stored;
    },

    /**
     * Writes one key.
     * @param {string} key - Key to write.
     * @param {string} value - Value to write.
     */
    set(key, value) {
      transaction(() => write({ ...read(), [key]: value }));
    },

    /**
     * Removes one key.
     * @param {string} key - Key to remove.
     */
    delete(key) {
      transaction(() => {
        const values = read();
        delete values[key];
        write(values);
      });
    },

    /**
     * Lists the store, optionally narrowed by a case-insensitive substring of key or value.
     * @param {*} [key] - Unused; keeps the CLI argument arity uniform.
     * @param {*} [value] - Unused; keeps the CLI argument arity uniform.
     * @param {object} [options] - Options.
     * @param {string} [options.filter] - Substring filter.
     * @param {boolean} [options.disableLog] - Suppress logging.
     * @returns {Object<string, string>} Stored values.
     */
    list(key, value, options = {}) {
      let values = read();
      if (options.filter) {
        const keyword = options.filter.toLowerCase();
        values = Object.fromEntries(
          Object.entries(values).filter(
            ([storedKey, storedValue]) =>
              storedKey.toLowerCase().includes(keyword) || `${storedValue}`.toLowerCase().includes(keyword),
          ),
        );
      }
      if (!options.disableLog) logger.info(options.filter ? `${label} (filtered: ${options.filter})` : label, values);
      return values;
    },

    /**
     * Empties the store, optionally retaining named keys.
     * @param {object} [options] - Options.
     * @param {Array<string>} [options.keepKeys=[]] - Keys to retain.
     */
    clean(options = {}) {
      const keepKeys = options.keepKeys ?? [];
      if (keepKeys.length === 0) return transaction(remove);
      transaction(() => write(Object.fromEntries(Object.entries(read()).filter(([key]) => keepKeys.includes(key)))));
    },
  };
};

/** A lock older than this, or held by a process that no longer runs, is stale. */
const LOCK_STALE_MS = 10_000;
/** How long a writer waits for the lock. */
const LOCK_WAIT_MS = 5_000;

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const processRuns = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

/** A path beside a lock that no other process names. */
const besideLock = (lock, role) => `${lock}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.${role}`;

/** The owner of a lock directory, `<pid> <created ms>`, or null when it has none. */
const lockOwner = (lock) => {
  try {
    return fs.readFileSync(nodePath.join(lock, 'owner'), 'utf8').trim() || null;
  } catch {
    return null;
  }
};

/** Whether a lock of this owner is stale. An owner without a creation time takes the time of the directory. */
const isStale = (lock, owner) => {
  const [pid, created] = owner.split(' ').map(Number);
  let at = created;
  if (!at)
    try {
      at = fs.statSync(lock).mtimeMs;
    } catch {
      return false;
    }
  return Date.now() - at > LOCK_STALE_MS || (pid > 0 && !processRuns(pid));
};

/**
 * Removes the lock of one owner. The lock moves aside first, so the check and the removal see one lock: a lock of
 * another owner goes back.
 * @returns {boolean} Whether the lock of `owner` was removed.
 */
const removeLock = (lock, owner) => {
  const removed = besideLock(lock, 'removed');
  try {
    fs.renameSync(lock, removed);
  } catch {
    return false;
  }
  const taken = lockOwner(removed);
  if (taken !== owner)
    try {
      fs.renameSync(removed, lock);
      return false;
    } catch {
      logger.warn('A lock was taken during the removal of a stale one', { lock });
    }
  fs.rmSync(removed, { recursive: true, force: true });
  return taken === owner;
};

/**
 * Runs `run` while this process holds the lock directory of a file. A lock appears with its owner: a staged
 * directory renames onto the lock path, which fails while another lock exists. A stale lock is removed.
 * @param {string} path - The file the lock protects.
 * @param {Function} run
 * @returns {*} What `run` returns.
 * @throws {Error} When another live process holds the lock longer than {@link LOCK_WAIT_MS}.
 */
const withFileLock = (path, run) => {
  const lock = `${path}.lock`;
  ensureStorageDirectory(nodePath.dirname(path));
  const owner = `${process.pid} ${Date.now()}`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    const staged = besideLock(lock, 'staged');
    fs.mkdirSync(staged, { mode: 0o700 });
    fs.writeFileSync(nodePath.join(staged, 'owner'), owner);
    try {
      fs.renameSync(staged, lock);
      break;
    } catch (error) {
      fs.rmSync(staged, { recursive: true, force: true });
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
    }
    const holder = lockOwner(lock);
    if (!holder) continue;
    if (isStale(lock, holder)) {
      removeLock(lock, holder);
      continue;
    }
    if (Date.now() > deadline)
      throw Object.assign(new Error(`[state] ${path} stays locked by process ${holder.split(' ')[0]}`), {
        expected: true,
      });
    pause(20);
  }
  try {
    return run();
  } finally {
    removeLock(lock, owner);
  }
};

/**
 * The file name of the container state store in the state root.
 * @constant {string}
 */
const CONTAINER_STATE_FILE = 'container-state.env';

/**
 * The schema of the container state file, and its key.
 * @constant {string}
 */
const CONTAINER_STATE_SCHEMA = '2';
const SCHEMA_KEY = 'container-state-schema';

/**
 * Where the container state store is: its file, and the legacy file the bridge writes ('' without one).
 * @returns {{path: string, legacy: string}}
 */
const containerStateLocation = () => ({
  path:
    process.env.UNDERPOST_CONTAINER_STATE_FILE || nodePath.join(storageRootsFactory().stateRoot, CONTAINER_STATE_FILE),
  legacy: process.env.UNDERPOST_LEGACY_STATE_FILE || '',
});

const readFile = (path) =>
  fs.existsSync(path) && fs.statSync(path).isFile() ? dotenv.parse(fs.readFileSync(path)) : {};

/** Reads the state file, and refuses a schema newer than this package. */
const readStateFile = (path) => {
  const values = readFile(path);
  if (values[SCHEMA_KEY] && Number(values[SCHEMA_KEY]) > Number(CONTAINER_STATE_SCHEMA))
    throw Object.assign(
      new Error(`[state] ${path} has schema ${values[SCHEMA_KEY]}; this runtime reads ${CONTAINER_STATE_SCHEMA}`),
      { expected: true },
    );
  const { [SCHEMA_KEY]: schema, ...rest } = values;
  return rest;
};

/** Writes the state file with its schema. While a bridge exists, a state file that cannot be written only warns. */
const writeStateFile = (path, values, { bridged }) => {
  try {
    writeStorageFile(path, renderEnv({ [SCHEMA_KEY]: CONTAINER_STATE_SCHEMA, ...values }));
  } catch (error) {
    if (!bridged) throw error;
    logger.warn('The container state file is not writable: the legacy store stays the only copy', {
      path,
      code: error.code,
    });
  }
};

/**
 * The container state store.
 * @constant {object}
 */
const containerStateStore = dotenvStoreFactory({
  path: () => {
    const { path, legacy } = containerStateLocation();
    return legacy || path;
  },
  read: () => {
    const { path, legacy } = containerStateLocation();
    return legacy ? readFile(legacy) : readStateFile(path);
  },
  writeFile: (storePath, content) => {
    const { path, legacy } = containerStateLocation();
    if (legacy) {
      fs.ensureDirSync(nodePath.dirname(legacy));
      fs.writeFileSync(legacy, content, 'utf8');
    }
    writeStateFile(path, dotenv.parse(content), { bridged: Boolean(legacy) });
    return true;
  },
  remove: () => {
    const { path, legacy } = containerStateLocation();
    if (legacy) fs.removeSync(legacy);
    fs.removeSync(path);
  },
  transaction: (run) => {
    const { path, legacy } = containerStateLocation();
    return withFileLock(legacy || path, run);
  },
  label: 'container state',
});

export {
  CONTAINER_STATE_FILE,
  CONTAINER_STATE_SCHEMA,
  containerStateLocation,
  containerStateStore,
  dotenvStoreFactory,
  renderEnv,
  withFileLock,
  writeEnv,
};
