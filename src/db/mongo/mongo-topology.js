/**
 * The topology of the MongoDB replica set the cluster runs: its names, port, replica set, storage and the
 * hosts of its members. Cluster bring-up and the database clients share it; it loads no driver.
 * @module src/db/mongo/mongo-topology.js
 * @namespace MongoTopology
 */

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

export {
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
