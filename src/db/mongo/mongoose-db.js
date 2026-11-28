import fs from 'node:fs';
import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import mongoose from 'mongoose';
import { getCapVariableName } from '../../client/components/core/CommonJs.js';
import { loggerFactory } from '../../server/ops/logger.js';
import { isOciRuntime } from '../../server/runtime/environment.js';

/**
 * Module for connecting to and loading models for a MongoDB database using Mongoose.
 * @module src/db/mongo/mongoose-db.js
 * @namespace MongooseDBService
 */

const logger = loggerFactory(import.meta);

const API_ROOT = fileURLToPath(new URL('../../api/', import.meta.url));

const MONGODB_SERVICE_NAME = 'mongodb-service';
const MONGODB_STATEFULSET_NAME = 'mongodb';
const MONGODB_DEFAULT_AUTH_SOURCE = 'admin';
const MONGODB_DEFAULT_PORT = 27017;
const MONGODB_DEFAULT_REPLICA_SET = 'rs0';
const MONGODB_DEFAULT_REPLICA_COUNT = 3;
const MONGODB_DATA_ROOT = '/data/mongodb';
const MONGODB_STORAGE_CLASS_NAME = 'mongodb-storage-class';
const MONGODB_STORAGE_CLASS_PROVISIONER = 'kubernetes.io/no-provisioner';
/** A MongoDB database name: no separator, space or reserved character, at most 63 bytes. */
const MONGODB_DATABASE_NAME = /^[^/\\. "$*<>:|?]{1,63}$/;

/**
 * Mongoose connection options for MongoDB, with sensible defaults for production and development environments.
 * @type {import('mongoose').ConnectOptions}
 */
const MONGODB_CONNECTION_OPTIONS = {
  autoIndex: process.env.NODE_ENV !== 'production',
  heartbeatFrequencyMS: 10000,
  maxConnecting: 2,
  maxPoolSize: 10,
  minPoolSize: 0,
  retryReads: true,
  retryWrites: true,
  serverSelectionTimeoutMS: 30000,
  socketTimeoutMS: 120000,
  waitQueueTimeoutMS: 10000,
};

/**
 * Resolves MongoDB replica hosts from explicit input or StatefulSet defaults.
 * @param {{hostList?: string, replicaCount?: number}} [options] - Host resolution options.
 * @returns {Array<string>} Normalized host:port entries.
 */
const resolveMongoReplicaHosts = ({ hostList = '', replicaCount = MONGODB_DEFAULT_REPLICA_COUNT }) => {
  if (hostList) {
    return hostList
      .split(',')
      .map((host) => host.trim())
      .filter(Boolean)
      .map((host) => (host.includes(':') ? host : `${host}:${MONGODB_DEFAULT_PORT}`));
  }

  return Array.from(
    { length: replicaCount },
    (_, index) => `${MONGODB_STATEFULSET_NAME}-${index}.${MONGODB_SERVICE_NAME}:${MONGODB_DEFAULT_PORT}`,
  );
};

/**
 * @class
 * @alias MongooseDBService
 * @memberof MongooseDBService
 * @classdesc Manages the Mongoose connection lifecycle and dynamic loading of database models
 * based on API configuration.
 *
 * Connection parameters are resolved in the following order:
 * 1. Explicit values passed as arguments to {@link MongooseDBService#connect}.
 * 2. Environment variables (`DB_HOST` for host, `DB_NAME` for database name).
 * 3. No built-in defaults — both `host` and `name` are required from the caller or environment.
 */
class MongooseDBService {
  /**
   * Establishes a Mongoose connection to the specified MongoDB instance.
   *
   * @async
   * @param {object|string} configOrHost - Either a db config object or a legacy host string.
   * @param {string} [configOrHost.host] - Legacy single host or comma-separated host list.
   * @param {string} [configOrHost.name] - The database name.
   * @param {string} [configOrHost.replicaSet] - The MongoDB replica set name.
   * @param {string} [configOrHost.authSource] - The authentication database.
   * @param {string} [configOrHost.user] - The MongoDB username.
   * @param {string} [configOrHost.password] - The MongoDB password.
   * @param {boolean} [configOrHost.directConnection] - Talk to the one host alone, whatever replica
   *   set the environment names: a member reached through a port-forward. A development process
   *   outside a container always does, for a single host.
   * @param {string} [name] - Legacy database name when a host string is passed.
   * @returns {Promise<mongoose.Connection>} A promise that resolves to the established Mongoose connection object.
   * @throws {Error} If neither the argument nor the corresponding environment variable supplies a value.
   */
  async connect(configOrHost, name) {
    const uri = this.buildUri(configOrHost, name);
    // if (process.env.NODE_ENV === 'development') logger.info(`Connecting to MongoDB with URI`, uri);
    return await mongoose.createConnection(uri, MONGODB_CONNECTION_OPTIONS).asPromise();
  }
  /**
   * Normalizes Mongo host inputs into plain host:port entries.
   * @param {Array<string>|string} hosts - Host input as list or comma-separated string.
   * @returns {Array<string>} Normalized host:port entries.
   */
  normalizeHosts(hosts) {
    const hostEntries = Array.isArray(hosts) ? hosts : `${hosts || ''}`.split(',');

    return hostEntries
      .map((entry) => `${entry || ''}`.trim())
      .filter(Boolean)
      .map((entry) => entry.replace(/^mongodb:\/\//, '').replace(/\/.*$/, ''));
  }

  /**
   * Normalizes connection config from object or legacy host/name signature.
   * @param {object|string} configOrHost - Connection config object or host string.
   * @param {string} [name] - Legacy DB name when using host string input.
   * @returns {{authSource: string, dbName: string, directConnection: boolean, hosts: Array<string>, password: string, replicaSet: string, user: string}} Normalized config.
   */
  normalizeConfig(configOrHost, name) {
    const config =
      typeof configOrHost === 'object' && configOrHost !== null ? { ...configOrHost } : { host: configOrHost, name };

    const rawHosts = config.host || process.env.DB_HOST;
    const hosts = this.normalizeHosts(rawHosts);
    const dbName = config.name || process.env.DB_NAME;

    if (!hosts.length || !dbName) {
      const missing = [!hosts.length && 'host (db.host|DB_HOST)', !dbName && 'name (db.name|DB_NAME)']
        .filter(Boolean)
        .join(', ');
      throw new Error(`MongooseDBService.connect: missing required parameter(s): ${missing}`);
    }

    const user = config.user || process.env.DB_USER || '';
    const password = config.password || process.env.DB_PASSWORD || '';
    const hasExplicitReplicaSet = !!(config.replicaSet || process.env.DB_REPLICA_SET);
    // A development process on this host reaches one forwarded member: the member names resolve only in the cluster.
    const forwarded = process.env.NODE_ENV === 'development' && !isOciRuntime();
    const directConnection =
      hosts.length === 1 && (config.directConnection === true || !hasExplicitReplicaSet || forwarded);
    const replicaSet = directConnection
      ? ''
      : config.replicaSet || process.env.DB_REPLICA_SET || MONGODB_DEFAULT_REPLICA_SET;
    const authSource = config.authSource || process.env.DB_AUTH_SOURCE || (user ? MONGODB_DEFAULT_AUTH_SOURCE : '');

    return {
      authSource,
      dbName,
      directConnection,
      hosts,
      password,
      replicaSet,
      user,
    };
  }

  /**
   * Builds a MongoDB URI from normalized config options.
   * @param {object|string} configOrHost - Connection config object or host string.
   * @param {string} [name] - Legacy DB name when using host string input.
   * @returns {string} MongoDB connection URI.
   */
  buildUri(configOrHost, name) {
    const config = this.normalizeConfig(configOrHost, name);
    const credentials =
      config.user && config.password
        ? `${encodeURIComponent(config.user)}:${encodeURIComponent(config.password)}@`
        : '';
    const query = new URLSearchParams();

    if (config.directConnection) query.set('directConnection', 'true');
    else if (config.replicaSet) query.set('replicaSet', config.replicaSet);
    if (config.authSource) query.set('authSource', config.authSource);

    return `mongodb://${credentials}${config.hosts.join(',')}/${config.dbName}${query.size ? `?${query.toString()}` : ''}`;
  }

  /**
   * The connection an API's models bind to: the partition database that names the API, else
   * the connection itself. A partition is a sibling database on the same server, so its
   * credentials and topology are the connection's.
   * @param {mongoose.Connection} conn - The active connection.
   * @param {string} api - API name.
   * @param {Object<string,{name:string,apis:string[]}>} [partitions] - Partition databases keyed by partition name.
   * @returns {mongoose.Connection}
   */
  partitionConnection(conn, api, partitions = {}) {
    const database = this.partitionDatabase(api, partitions);
    return database ? conn.useDb(database, { useCache: true }) : conn;
  }

  /**
   * The partition database that names an API.
   * @param {string} api - API name.
   * @param {Object<string,{name:string,apis:string[]}>} [partitions] - Partition databases keyed by partition name.
   * @returns {string} The partition database, or `''` when the API binds to the connection's own database.
   */
  partitionDatabase(api, partitions = {}) {
    return Object.values(partitions).find((entry) => entry?.name && entry.apis?.includes(api))?.name ?? '';
  }

  /**
   * Binds one API's model to a connection.
   * @param {mongoose.Connection} conn - Connection the model binds to.
   * @param {string} api - API name.
   * @returns {Promise<mongoose.Model>}
   */
  async bindModel(conn, api) {
    const { ProviderSchema } = await import(`../../api/${api}/${api}.model.js`);
    const keyModel = getCapVariableName(api);
    const model = conn.models[keyModel] ?? conn.model(keyModel, ProviderSchema);
    // On an open connection, initialize one model at a time so no burst fills the pool; an index error only logs.
    if (conn.readyState === mongoose.ConnectionStates.connected)
      await model.init().catch((error) => logger.error(`${keyModel} initialization failed: ${error.message}`));
    return model;
  }

  /**
   * The collection a model of an API binds to, without binding it: a read through the driver names
   * the collection and creates nothing. An API this tree does not ship has the default name of its model.
   *
   * @async
   * @param {string} api - API name (folder).
   * @returns {Promise<string>}
   */
  async collectionName(api) {
    const schema = this.apis().includes(api) ? await this.schemaOf(api) : null;
    return schema?.get('collection') ?? mongoose.pluralize()(getCapVariableName(api));
  }

  /**
   * Every API that ships a model: the folders of `src/api` with a `<api>.model.js`.
   * @returns {string[]} API names, sorted.
   */
  apis() {
    return fs
      .readdirSync(API_ROOT, { withFileTypes: true })
      .filter(
        (entry) => entry.isDirectory() && fs.existsSync(nodePath.join(API_ROOT, entry.name, `${entry.name}.model.js`)),
      )
      .map((entry) => entry.name)
      .sort();
  }

  /**
   * The API whose model a name selects: the API name itself, or its model name.
   * @param {string} name - Such as `company` or `Company`.
   * @returns {string} The API name, or `''` when no API ships that model.
   */
  apiOf(name) {
    return this.apis().find((api) => api === name || getCapVariableName(api) === name) ?? '';
  }

  /**
   * The API whose model owns a collection, named by the API or by its collection.
   *
   * @async
   * @param {string} name - Such as `document` or `documents`.
   * @returns {Promise<{owner:string, collection:string}>} `owner` is `''` for a collection no model owns.
   */
  async collectionOwner(name) {
    const apis = this.apis();
    if (apis.includes(name)) return { owner: name, collection: await this.collectionName(name) };
    for (const api of apis) if ((await this.collectionName(api)) === name) return { owner: api, collection: name };
    return { owner: '', collection: name };
  }

  /**
   * The schema of an API's model, without binding it to a connection.
   *
   * @async
   * @param {string} api - API name (folder).
   * @returns {Promise<mongoose.Schema>}
   */
  async schemaOf(api) {
    const { ProviderSchema } = await import(`../../api/${api}/${api}.model.js`);
    return ProviderSchema;
  }

  /**
   * The references a schema declares: each ObjectId path with a `ref`, through nested objects,
   * subdocuments and arrays. A `ref` that is not a model name, and a `refPath`, are dynamic: their
   * `ref` is null.
   * @param {mongoose.Schema} schema
   * @param {string} [prefix=''] - Path of the schema inside its parent.
   * @returns {Array<{path:string, ref:string|null}>}
   */
  referencesOf(schema, prefix = '') {
    const references = [];
    schema.eachPath((path, type) => {
      const full = `${prefix}${path}`;
      if (type.schema) {
        references.push(...this.referencesOf(type.schema, `${full}.`));
        return;
      }
      let leaf = type;
      while (leaf?.$isMongooseArray) leaf = leaf.embeddedSchemaType ?? leaf.caster;
      if (leaf?.schema) {
        references.push(...this.referencesOf(leaf.schema, `${full}.`));
        return;
      }
      const { ref, refPath } = leaf?.options ?? {};
      if (!ref && !refPath) return;
      references.push({ path: full, ref: typeof ref === 'string' ? ref : null });
    });
    return references;
  }

  /**
   * Dynamically loads Mongoose models for a list of APIs and binds them to the given connection,
   * or to the partition database that names the API.
   *
   * @async
   * @param {object} [options] - Options for model loading.
   * @param {Array<string>} [options.apis=['test']] - List of API names (folders) to load models from.
   * @param {mongoose.Connection} [options.conn=new mongoose.Connection()] - The active Mongoose connection.
   * @param {Object<string,{name:string,apis:string[]}>} [options.partitions] - Partition databases, see {@link partitionConnection}.
   * @returns {Promise<object>} A promise that resolves to an object map of loaded Mongoose models.
   */
  async loadModels(options = { apis: ['test'], conn: new mongoose.Connection() }) {
    const { conn, apis, partitions } = options;
    const models = {};
    for (const api of apis) {
      models[getCapVariableName(api)] = await this.bindModel(this.partitionConnection(conn, api, partitions), api);
    }
    return models;
  }
}

/**
 * Singleton instance of the MongooseDBService class for backward compatibility.
 * @alias MongooseDB
 * @memberof MongooseDBService
 * @type {MongooseDBService}
 */
const MongooseDB = new MongooseDBService();

export {
  MongooseDB,
  MongooseDBService as MongooseDBClass,
  MONGODB_DATA_ROOT,
  MONGODB_DATABASE_NAME,
  MONGODB_DEFAULT_AUTH_SOURCE,
  MONGODB_DEFAULT_PORT,
  MONGODB_DEFAULT_REPLICA_COUNT,
  MONGODB_DEFAULT_REPLICA_SET,
  MONGODB_SERVICE_NAME,
  MONGODB_STATEFULSET_NAME,
  MONGODB_STORAGE_CLASS_NAME,
  MONGODB_STORAGE_CLASS_PROVISIONER,
  resolveMongoReplicaHosts,
};
