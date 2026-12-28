/**
 * The dd-cyberia Docker Compose stack: MongoDB, Valkey and IPFS, the engine and its content release,
 * one game server per release instance, and one game client for all of them. Each process a browser reaches
 * has its own `localhost:<port>`. The containers reach each other by service name; the game servers run in the
 * network of the engine, so the address a server registers is the same one for the engine and for the browser.
 * `node bin docker-compose --generate --deploy-id dd-cyberia --docker-compose-id cyberia` renders it.
 * @module src/projects/cyberia/compose-stack.js
 * @namespace CyberiaComposeStack
 */

import {
  getConfFolder,
  loadConfServerJson,
  normalizeInstanceTopology,
  readConfInstances,
} from '@underpostnet/runtime/config';
import { deployHostPortsFactory, hostPortsFactory } from '@underpostnet/runtime/http';
import { instanceOriginsFactory } from '@underpostnet/runtime/routes';
import { RELEASE_CONTENT, buildCyberiaMmoInstanceEnv } from './content/release-content.js';
import { worldOrigin } from './runtime/game-origins.js';
import { CYBERIA_VERSION } from './stack/product-version.js';

/** The API whose host is the Cyberia data plane: the WASM client's `/api/` and the game servers' engine. */
const DATA_PLANE_API = 'cyberia-instance';

const ENGINE_SERVICE = 'engine-cyberia-runtime';

/** The port the game client listens on inside the network. */
const CLIENT_PORT = 8081;

/** The path under a world's prefix where its game server answers once the world is loaded. */
const SERVER_READY_PATH = '/api/v1/health/ready';

/**
 * The compose variable prefix of each image: `<PREFIX>_IMAGE` and `<PREFIX>_TAG` select it.
 * @memberof CyberiaComposeStack
 */
const STACK_IMAGES = Object.freeze({
  'engine-cyberia': 'ENGINE_CYBERIA',
  'cyberia-server': 'CYBERIA_SERVER',
  'cyberia-client': 'CYBERIA_CLIENT',
});

/** The tuning variables a game server reads, passed through unset. */
const SERVER_PASSTHROUGH = [
  'CYBERIA_SESSION_MODE',
  'CYBERIA_AUTH_TIMEOUT_SEC',
  'CYBERIA_DISABLE_CONNECTION_LIMITS',
  'CYBERIA_MAX_CONNECTIONS',
  'CYBERIA_MAX_CONNECTIONS_PER_IP',
  'CYBERIA_CONNECT_RATE_PER_IP',
  'CYBERIA_CONNECT_BURST_PER_IP',
  'CYBERIA_MESSAGE_RATE',
  'CYBERIA_MESSAGE_BURST',
  'CYBERIA_MAX_STRIKES',
];

const healthy = { condition: 'service_healthy' };
const completed = { condition: 'service_completed_successfully' };

const healthcheck = (test, startPeriod, retries = 5) => ({
  test,
  interval: '15s',
  timeout: '5s',
  retries,
  start_period: startPeriod,
});

const imageReference = (id, env) =>
  `\${${STACK_IMAGES[id]}_IMAGE:-underpost/${id}${env === 'development' ? '-dev' : ''}}:\${${STACK_IMAGES[id]}_TAG:-${CYBERIA_VERSION}}`;

const confServerOf = (deployId) => loadConfServerJson(`${getConfFolder(deployId)}/conf.server.json`);

/** The domains the engine answers at `/`, each on its own port. */
const servedDomains = (confServer) =>
  Object.keys(hostPortsFactory(confServer, 0))
    .filter((key) => key.endsWith('/'))
    .map((key) => key.slice(0, -1));

/**
 * The addresses of the stack on this host, one `localhost:<port>` for each: the hosts the engine serves, the game
 * client, and the game server of each release instance. The game ports are the development ports of
 * `conf.instances.json`, which the portal build names too.
 * @param {string} deployId
 * @param {string} [env='development'] - The env file whose base port the engine ports start from.
 * @returns {{hosts: Object<string,string>, dataPlane: string, client: string, worlds: Array<{path: string, instanceCode: string, server: string}>}}
 *   `dataPlane` is the engine host of the Cyberia APIs and assets.
 * @throws {Error} When no domain serves the Cyberia data plane.
 * @memberof CyberiaComposeStack
 */
const stackAddresses = (deployId, env = 'development') => {
  const confServer = confServerOf(deployId);
  const ports = deployHostPortsFactory(deployId, env);
  const domains = servedDomains(confServer);
  const dataPlane = domains.find((host) => confServer[host]['/'].apis?.includes(DATA_PLANE_API));
  if (!dataPlane) throw new Error(`${deployId}: no domain serves the ${DATA_PLANE_API} API at /`);
  const { 'cyberia-client': client, 'cyberia-server': server } = instanceOriginsFactory(
    readConfInstances(deployId),
    true,
  );
  return {
    hosts: Object.fromEntries(domains.map((host) => [host, `http://localhost:${ports[`${host}/`]}`])),
    dataPlane,
    client,
    worlds: RELEASE_CONTENT.instances.map(({ path, instanceCode }, rank) => ({
      path,
      instanceCode,
      server: `${worldOrigin(server, rank)}${path === '/' ? '' : path}`,
    })),
  };
};

/** Publishes a container port on the loopback of this host only. */
const publish = (host, container = host) => `127.0.0.1:${host}:${container}`;

/**
 * Returns the dd-cyberia compose document.
 * @param {object} context
 * @param {string} context.deployId
 * @param {string} context.env - `development` or `production`: the default images and environments, and
 *   the env file whose base port the engine ports start from.
 * @returns {object} The compose document.
 * @memberof CyberiaComposeStack
 */
const cyberiaComposeStack = ({ deployId, env }) => {
  const { hosts, dataPlane, client, worlds: worldAddresses } = stackAddresses(deployId, env);
  const portOf = (address) => Number(new URL(address).port);
  const ports = Object.values(deployHostPortsFactory(deployId, env));
  const portRange = `${Math.min(...ports)}-${Math.max(...ports)}`;
  const restPort = portOf(hosts[dataPlane]);
  const network = `${deployId}-internal`;
  const engineImage = imageReference('engine-cyberia', env);

  const { variants } = normalizeInstanceTopology({ variants: worldAddresses.map(({ path }) => path) });
  const worlds = worldAddresses.map(({ path, server }, rank) => {
    const slug = variants[rank].slug.slice(1);
    return {
      path,
      address: server,
      port: portOf(server),
      prefix: path === '/' ? '' : path,
      service: `cyberia-server-${slug || 'runtime'}`,
      container: slug ? `-${slug}` : '',
    };
  });

  const engineEnv = {
    NODE_ENV: `\${NODE_ENV:-${env}}`,
    DB_PROVIDER: '${DB_PROVIDER:-mongoose}',
    DB_HOST: '${DB_HOST:-mongodb://mongodb:27017}',
    DB_REPLICA_SET: '${DB_REPLICA_SET:-rs0}',
    DB_AUTH_SOURCE: '${DB_AUTH_SOURCE:-admin}',
    DB_USER: '${MONGO_INITDB_ROOT_USERNAME:?}',
    DB_PASSWORD: '${MONGO_INITDB_ROOT_PASSWORD:?}',
    VALKEY_HOST: '${VALKEY_HOST:-valkey-service}',
    VALKEY_PORT: '${VALKEY_PORT:-6379}',
  };

  /** A one-shot `bin/cyberia` command of the bootstrap, run in the network of the engine. */
  const bootstrapStep = (name, args, dependsOn) => ({
    image: engineImage,
    container_name: `${deployId}-${name}`,
    network_mode: `service:${ENGINE_SERVICE}`,
    command: ['node', 'bin/cyberia', ...args],
    env_file: ['./compose.env'],
    environment: engineEnv,
    depends_on: dependsOn,
    restart: 'no',
  });

  const gameServers = Object.fromEntries(
    worlds.map(({ path, address, port, prefix, service, container }) => [
      service,
      {
        image: imageReference('cyberia-server', env),
        container_name: `${deployId}-server${container}`,
        environment: {
          ...buildCyberiaMmoInstanceEnv({ instance: { runtime: 'cyberia-server', path } }),
          SERVER_PORT: `${port}`,
          CYBERIA_PUBLIC_URL: address,
          // The engine sends control gRPC to the root world only; a world under a path takes the REST trigger.
          ...(path === '/' ? {} : { CYBERIA_HOT_RELOAD_GRPC_ADDRESS: 'localhost:0' }),
          CYBERIA_SERVER_API_KEY: '${CYBERIA_SERVER_API_KEY:-}',
          CYBERIA_DATA_SERVER_URL: hosts[dataPlane],
          CYBERIA_DATA_SERVER_GRPC: '${CYBERIA_DATA_SERVER_GRPC:-localhost:50051}',
          ENGINE_GRPC_RELOAD_INTERVAL_SEC: '${ENGINE_GRPC_RELOAD_INTERVAL_SEC:-300}',
          APP_ENV: `\${CYBERIA_SERVER_APP_ENV:-${env}}`,
          LOG_LEVEL: '${CYBERIA_SERVER_LOG_LEVEL:-}',
          ...Object.fromEntries(SERVER_PASSTHROUGH.map((name) => [name, `\${${name}:-}`])),
        },
        network_mode: `service:${ENGINE_SERVICE}`,
        healthcheck: healthcheck(
          ['CMD-SHELL', `curl -fsS http://127.0.0.1:${port}${prefix}${SERVER_READY_PATH} >/dev/null || exit 1`],
          '30s',
        ),
        depends_on: {
          [ENGINE_SERVICE]: { ...healthy, restart: true },
          'engine-cyberia-universe': completed,
        },
        restart: 'unless-stopped',
      },
    ]),
  );

  return {
    name: deployId,
    services: {
      mongodb: {
        image: '${MONGO_IMAGE:-mongo:latest}',
        container_name: `${deployId}-mongodb`,
        entrypoint: ['bash', '/docker-init/entrypoint.sh'],
        environment: {
          MONGO_INITDB_ROOT_USERNAME: '${MONGO_INITDB_ROOT_USERNAME:?set MONGO_INITDB_ROOT_USERNAME in compose.env}',
          MONGO_INITDB_ROOT_PASSWORD: '${MONGO_INITDB_ROOT_PASSWORD:?set MONGO_INITDB_ROOT_PASSWORD in compose.env}',
          DB_REPLICA_SET: '${DB_REPLICA_SET:-rs0}',
        },
        volumes: ['./mongodb:/docker-init:ro', 'mongodb-keyfile:/opt/keyfile', 'mongodb-data:/data/db'],
        networks: [network],
        expose: ['27017'],
        ports: [publish('${MONGO_HOST_PORT:-27017}', 27017)],
        healthcheck: {
          ...healthcheck(
            [
              'CMD-SHELL',
              'mongosh --quiet -u "$$MONGO_INITDB_ROOT_USERNAME" -p "$$MONGO_INITDB_ROOT_PASSWORD" ' +
                '--authenticationDatabase admin --eval "db.hello().isWritablePrimary" | grep -q true',
            ],
            '60s',
            20,
          ),
          interval: '10s',
        },
        restart: 'unless-stopped',
      },
      // Bounded memory with LRU eviction: every key is a cache entry or a TTL-bound session.
      'valkey-service': {
        image: '${VALKEY_IMAGE:-valkey/valkey:latest}',
        container_name: `${deployId}-valkey`,
        command: [
          'valkey-server',
          '--port',
          '6379',
          '--bind',
          '0.0.0.0',
          '--protected-mode',
          'no',
          '--maxmemory',
          '256mb',
          '--maxmemory-policy',
          'allkeys-lru',
        ],
        volumes: ['valkey-data:/data'],
        networks: [network],
        expose: ['6379'],
        ports: [publish('${VALKEY_NODEPORT:-32079}', 6379)],
        healthcheck: { ...healthcheck(['CMD', 'valkey-cli', '-p', '6379', 'ping'], '10s', 10), interval: '10s' },
        restart: 'unless-stopped',
      },
      ipfs: {
        image: '${IPFS_IMAGE:-ipfs/kubo:latest}',
        container_name: `${deployId}-ipfs`,
        volumes: ['./ipfs/configure-ipfs.sh:/container-init.d/001-configure-ipfs.sh:ro', 'ipfs-data:/data/ipfs'],
        networks: [network],
        expose: ['5001', '8080', '4001'],
        ports: [publish('${IPFS_API_PORT:-5001}', 5001), publish('${IPFS_GATEWAY_PORT:-8080}', 8080)],
        healthcheck: healthcheck(
          ['CMD-SHELL', 'ipfs --api=/ip4/127.0.0.1/tcp/5001 id >/dev/null 2>&1 || exit 1'],
          '40s',
        ),
        restart: 'unless-stopped',
      },
      'ipfs-cluster': {
        image: '${IPFS_CLUSTER_IMAGE:-ipfs/ipfs-cluster:latest}',
        container_name: `${deployId}-ipfs-cluster`,
        depends_on: { ipfs: healthy },
        environment: {
          CLUSTER_PEERNAME: `${deployId}-cluster`,
          CLUSTER_SECRET: '${CLUSTER_SECRET:-0e1d2c3b4a59687778695a4b3c2d1e0f0e1d2c3b4a59687778695a4b3c2d1e0f}',
          CLUSTER_IPFSHTTP_NODEMULTIADDRESS: '/dns4/ipfs/tcp/5001',
          CLUSTER_RESTAPI_HTTPLISTENMULTIADDRESS: '/ip4/0.0.0.0/tcp/9094',
          CLUSTER_CRDT_TRUSTEDPEERS: '*',
        },
        volumes: ['ipfs-cluster-data:/data/ipfs-cluster'],
        networks: [network],
        expose: ['9094', '9096'],
        ports: [publish('${IPFS_CLUSTER_API_PORT:-9094}', 9094)],
        healthcheck: healthcheck(
          ['CMD-SHELL', 'ipfs-cluster-ctl --host /ip4/127.0.0.1/tcp/9094 id >/dev/null 2>&1 || exit 1'],
          '40s',
        ),
        restart: 'unless-stopped',
      },
      // One engine serves every domain of the deploy, one port each in conf.server.json order.
      [ENGINE_SERVICE]: {
        image: engineImage,
        container_name: `${deployId}-engine`,
        env_file: ['./compose.env'],
        environment: engineEnv,
        networks: [network],
        expose: [portRange, '50051'],
        ports: [
          publish(portRange),
          publish('${ENGINE_CYBERIA_GRPC_PORT:-50051}', 50051),
          ...worlds.map(({ port }) => publish(port)),
        ],
        healthcheck: healthcheck(
          ['CMD-SHELL', `timeout 2 bash -c '</dev/tcp/127.0.0.1/${restPort}' || exit 1`],
          '180s',
        ),
        depends_on: { mongodb: healthy, 'valkey-service': healthy, ipfs: healthy, 'ipfs-cluster': healthy },
        restart: 'unless-stopped',
      },
      // The development bootstrap, not a release: the content of the image into the workspace the
      // engine serves, then the universe of its worlds. Each step is idempotent, so a rerun is safe.
      'engine-cyberia-content': bootstrapStep('content', ['content', 'workspace', 'import', '--docker-stack'], {
        [ENGINE_SERVICE]: healthy,
      }),
      'engine-cyberia-universe': bootstrapStep('universe', ['run-workflow', 'seed-universe'], {
        'engine-cyberia-content': completed,
      }),
      ...gameServers,
      // One process serves the client bundle at the path of every world.
      'cyberia-client': {
        image: imageReference('cyberia-client', env),
        container_name: `${deployId}-client`,
        environment: {
          CYBERIA_PORT: `${CLIENT_PORT}`,
          CYBERIA_WORLDS: JSON.stringify(
            Object.fromEntries(
              worlds.map(({ path, address }) => [path, new URL(address).origin.replace(/^http/, 'ws')]),
            ),
          ),
          CYBERIA_DATA_SERVER_URL: hosts[dataPlane],
        },
        networks: [network],
        ports: [publish(portOf(client), CLIENT_PORT)],
        healthcheck: healthcheck(
          ['CMD-SHELL', `curl -fsS http://127.0.0.1:${CLIENT_PORT}/ >/dev/null || exit 1`],
          '20s',
        ),
        restart: 'unless-stopped',
      },
    },
    networks: { [network]: { name: network, driver: 'bridge' } },
    volumes: Object.fromEntries(
      ['mongodb-data', 'mongodb-keyfile', 'valkey-data', 'ipfs-data', 'ipfs-cluster-data'].map((volume) => [
        volume,
        { name: `${deployId}-${volume}` },
      ]),
    ),
  };
};

/** The stacks of this project, by docker-compose id. */
const composeStacks = Object.freeze({ cyberia: cyberiaComposeStack });

export { SERVER_READY_PATH, STACK_IMAGES, composeStacks, cyberiaComposeStack, stackAddresses };
