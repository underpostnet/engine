/**
 * The origins of the Cyberia processes of a deploy in one environment, from its canonical conf: the
 * portal (the host that serves the launch tickets and the content), the game client, the game
 * server, and the engine address the game server reads content at. Production uses the public
 * hosts; development the local ports the conf assigns them, and the stable traffic Service of the
 * deploy inside the cluster.
 *
 * @module src/projects/cyberia/runtime/game-origins.js
 * @namespace CyberiaGameOrigins
 */
import { deployHostPortsFactory } from '@underpostnet/runtime/http';
import { readConfInstances, readConfJson } from '@underpostnet/runtime/config';
import { instanceOriginsFactory } from '@underpostnet/runtime/routes';
import { trafficServiceName } from '@underpostnet/runtime/service-dns';

/** The world processes of a runtime listen this many ports apart on one host. */
const WORLD_PORT_STEP = 10;

/**
 * The local origin of one world process of a runtime.
 * @param {string} origin - The development origin of the runtime.
 * @param {number} rank - `0` is the port of the origin itself.
 * @returns {string}
 * @memberof CyberiaGameOrigins
 */
const worldOrigin = (origin, rank) => `http://localhost:${Number(new URL(origin).port) + rank * WORLD_PORT_STEP}`;

/**
 * @param {string} deployId
 * @param {'development'|'production'} environment
 * @returns {{portal: string, client: string, server: string, engine: string}}
 * @throws {Error} When the conf serves the launch tickets on no host, or declares no game runtime.
 * @memberof CyberiaGameOrigins
 */
const gameOrigins = (deployId, environment) => {
  const development = environment === 'development';
  const confServer = readConfJson(deployId, 'server', { loadReplicas: true });
  const portal = Object.keys(confServer).find((host) => confServer[host]['/']?.apis?.includes('cyberia-game-ticket'));
  if (!portal) throw new Error(`gameOrigins: no host of ${deployId} serves cyberia-game-ticket`);
  const { 'cyberia-client': client, 'cyberia-server': server } = instanceOriginsFactory(
    readConfInstances(deployId),
    development,
  );
  if (!client || !server) throw new Error(`gameOrigins: ${deployId} declares no cyberia-client or cyberia-server`);
  if (!development) return { portal: `https://${portal}`, client, server, engine: `https://${portal}` };
  const port = deployHostPortsFactory(deployId, environment)[`${portal}/`];
  const service = trafficServiceName({ deployId, env: environment });
  return { portal: `http://localhost:${port}`, client, server, engine: `http://${service}:${port}` };
};

/**
 * The origins a game instance links to, as its env: the client reads content from the portal and
 * plays on the server; the server reads content from the engine, accepts the browser origins of
 * the portal and the client, and reports its public endpoint (origin and path) to the registry.
 * @param {{deployId: string, instance: {runtime: string, path: string}, environment: string}} params
 * @returns {Object<string, string>}
 * @memberof CyberiaGameOrigins
 */
const gameOriginEnv = ({ deployId, instance, environment }) => {
  const { portal, client, server, engine } = gameOrigins(deployId, environment);
  if (instance.runtime === 'cyberia-client')
    return { CYBERIA_DATA_SERVER_URL: portal, CYBERIA_WS_ORIGIN: server.replace(/^http/, 'ws') };
  if (instance.runtime === 'cyberia-server')
    return {
      CYBERIA_DATA_SERVER_URL: engine,
      CYBERIA_CORS_ALLOWED_ORIGINS: `${portal},${client}`,
      CYBERIA_PUBLIC_URL: `${server}${instance.path === '/' ? '' : instance.path}`,
    };
  return {};
};

export { gameOriginEnv, gameOrigins, worldOrigin };
