/**
 * How a client reaches the MongoDB replica set of the cluster: its names, port, replica set, authentication database
 * and member hosts. Core provisions the replica set to this contract and the runtimes connect by it. It holds no
 * credential, loads no driver and provisions nothing.
 * @module @underpostnet/runtime/mongodb
 * @namespace MongoTopology
 */

const MONGODB_SERVICE_NAME = 'mongodb-service';
const MONGODB_STATEFULSET_NAME = 'mongodb';
const MONGODB_DEFAULT_AUTH_SOURCE = 'admin';
const MONGODB_DEFAULT_PORT = 27017;
const MONGODB_DEFAULT_REPLICA_SET = 'rs0';
const MONGODB_DEFAULT_REPLICA_COUNT = 3;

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
  MONGODB_DEFAULT_AUTH_SOURCE,
  MONGODB_DEFAULT_PORT,
  MONGODB_DEFAULT_REPLICA_COUNT,
  MONGODB_DEFAULT_REPLICA_SET,
  MONGODB_SERVICE_NAME,
  MONGODB_STATEFULSET_NAME,
  resolveMongoReplicaHosts,
};
