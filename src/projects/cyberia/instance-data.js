/**
 * The `instanceEnv` and `ssrData` hooks of the Cyberia catalog: the env of a game instance, which
 * `instance-build-manifest` writes, and the build-time data of the SSR components of a client. The
 * runtime loads neither: it reads the world through `instance/world-data.js`.
 * @module src/projects/cyberia/instance-data.js
 */

import { buildCyberiaMmoInstanceEnv } from './content/release-content.js';
import { gameOriginEnv } from './runtime/game-origins.js';
import { ssrData } from './instance/public-worlds.js';

/**
 * The env of one game instance of a deploy: its world, and the origins it links to in its
 * environment. `instance-build-manifest` writes it for every instance and both environments.
 * @param {{deployId: string, instance: Object, environment: string, env: Object}} params
 * @returns {Object<string, string>}
 */
const buildInstanceEnv = ({ deployId, instance, environment, env }) => ({
  ...buildCyberiaMmoInstanceEnv({ instance, env }),
  ...gameOriginEnv({ deployId, instance, environment }),
});

export { buildInstanceEnv, ssrData };
