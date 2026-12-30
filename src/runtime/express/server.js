/**
 * The entry point of the Express runtime: `node src/runtime/express/server.js [deploy-id]`. It serves the internal
 * status endpoint, builds each host path of the deploy and reports the runtime phase. The application root is
 * `UNDERPOST_APP_ROOT`, else the checkout of this module. The configuration is read only: the process environment,
 * `<root>/.env` when it exists, and the deploy configuration under the root. No Core or Builder module loads.
 * @module src/runtime/express/server.js
 */
'use strict';

import dotenv from 'dotenv';
import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeRuntimeServers } from '@underpostnet/runtime/http';
import { buildRuntime } from '@underpostnet/runtime/launcher';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { ProcessController } from '@underpostnet/runtime/process';
import {
  RUNTIME_STATUS,
  deployStatusPort,
  latchAwaitDeploy,
  setRuntimeStatus,
  setStartContainerStatus,
  startInternalStatusServer,
} from '@underpostnet/runtime/status';

const root = process.env.UNDERPOST_APP_ROOT
  ? nodePath.resolve(process.env.UNDERPOST_APP_ROOT)
  : fileURLToPath(new URL('../../..', import.meta.url));
// Every relative path of the runtime is a path in the application root.
process.chdir(root);
// The environment file of the workspace wins over the inherited environment, as `underpost env` wrote it.
dotenv.config({ path: nodePath.join(root, '.env'), override: true, quiet: true });
if (process.argv[2]?.startsWith('dd-')) process.env.DEPLOY_ID = process.argv[2];

const deployId = `${process.env.DEPLOY_ID ?? ''}`;
const env = process.env.NODE_ENV || 'production';
const logger = loggerFactory(import.meta);

await logger.setUpInfo();
startInternalStatusServer(deployStatusPort(deployId, env));
setRuntimeStatus(deployId, env, RUNTIME_STATUS.INIT);
try {
  latchAwaitDeploy();
  await buildRuntime({ root });
  setRuntimeStatus(deployId, env, RUNTIME_STATUS.RUNNING);
  setStartContainerStatus(deployId, env);
} catch (error) {
  logger.error('The Express runtime did not start', { deployId, env, message: error.message });
  setRuntimeStatus(deployId, env, RUNTIME_STATUS.ERROR);
}
ProcessController.init(logger);
// Kubernetes stops a pod with SIGTERM: each host path stops accepting connections, then the process ends.
process.once('SIGTERM', async () => {
  logger.info('SIGTERM: closing the host paths');
  await closeRuntimeServers();
  process.exit(0);
});
