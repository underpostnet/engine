/**
 * The container state store: the runtime status of one workload. It resets with the container.
 *
 * Contract (schema 2): the store is `container-state.env` in the state root, with `container-state-schema=2`.
 * Bridge: while a global installation or `UNDERPOST_CONFIG_DIR` gives a legacy `.state`, the CLI of an earlier
 * container stage reads and writes only that file. The legacy file then stays the source of truth: every read takes
 * it, every write goes to it first and then to the state root copy. A container without a global installation uses
 * the state root only.
 * @module src/server/runtime/container-state.js
 * @namespace ContainerState
 */
'use strict';

import dotenv from 'dotenv';
import fs from 'fs-extra';
import nodePath from 'node:path';
import { loggerFactory } from '../ops/logger.js';
import { dotenvStoreFactory } from './dotenv-store.js';
import { USER_CONFIG_SOURCE, hostConfigRootFactory, renderEnv } from './environment.js';
import { storageRootsFactory, writeStorageFile } from './storage-roots.js';

const logger = loggerFactory(import.meta);

/**
 * The file name of the container state store in the state root.
 * @constant {string}
 * @memberof ContainerState
 */
const CONTAINER_STATE_FILE = 'container-state.env';

/**
 * The schema of the state root store, and its key.
 * @constant {string}
 * @memberof ContainerState
 */
const CONTAINER_STATE_SCHEMA = '2';
const SCHEMA_KEY = 'container-state-schema';

/**
 * Where the container state store is: the state root file, and the legacy `.state` the bridge keeps while a global
 * installation or a named host configuration root exists ('' without one).
 * @returns {{path: string, legacy: string}}
 * @memberof ContainerState
 */
const containerStateLocation = () => {
  const { root, source } = hostConfigRootFactory();
  return {
    path: nodePath.join(storageRootsFactory().stateRoot, CONTAINER_STATE_FILE),
    legacy: source === USER_CONFIG_SOURCE ? '' : nodePath.join(root, '.state'),
  };
};

const readFile = (path) =>
  fs.existsSync(path) && fs.statSync(path).isFile() ? dotenv.parse(fs.readFileSync(path)) : {};

/** Reads the state root file, and refuses a schema newer than this code. */
const readStateRoot = (path) => {
  const values = readFile(path);
  if (values[SCHEMA_KEY] && Number(values[SCHEMA_KEY]) > Number(CONTAINER_STATE_SCHEMA))
    throw Object.assign(
      new Error(`[container-state] ${path} has schema ${values[SCHEMA_KEY]}; this CLI reads ${CONTAINER_STATE_SCHEMA}`),
      { expected: true },
    );
  const { [SCHEMA_KEY]: schema, ...rest } = values;
  return rest;
};

/** Writes the state root copy with its schema. A bridge keeps working when the copy cannot be written. */
const writeStateRoot = (path, values, { bridged }) => {
  try {
    writeStorageFile(path, renderEnv({ [SCHEMA_KEY]: CONTAINER_STATE_SCHEMA, ...values }));
  } catch (error) {
    if (!bridged) throw error;
    logger.warn('The state root copy of the container state is not writable: the legacy store stays the only copy', {
      path,
      code: error.code,
    });
  }
};

/**
 * The container state store. Its reads and writes follow the contract and the bridge of this module.
 * @constant {object}
 * @memberof ContainerState
 */
const containerStateStore = dotenvStoreFactory({
  path: () => {
    const { path, legacy } = containerStateLocation();
    return legacy || path;
  },
  read: () => {
    const { path, legacy } = containerStateLocation();
    return legacy ? readFile(legacy) : readStateRoot(path);
  },
  writeFile: (storePath, content) => {
    const { path, legacy } = containerStateLocation();
    const values = dotenv.parse(content);
    if (legacy) {
      fs.ensureDirSync(nodePath.dirname(legacy));
      fs.writeFileSync(legacy, content, 'utf8');
    }
    writeStateRoot(path, values, { bridged: Boolean(legacy) });
    return true;
  },
  remove: () => {
    const { path, legacy } = containerStateLocation();
    if (legacy) fs.removeSync(legacy);
    fs.removeSync(path);
  },
  label: 'container state',
});

export { CONTAINER_STATE_FILE, CONTAINER_STATE_SCHEMA, containerStateLocation, containerStateStore };
