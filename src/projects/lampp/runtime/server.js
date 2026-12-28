/**
 * The entry point of the LAMP product image. It serves the internal status endpoint, builds each LAMP and WordPress
 * path of the deploy, starts Apache and reports the runtime phase. The configuration comes from the environment and
 * the mounted deploy configuration; no Core CLI module loads.
 * @module src/projects/lampp/runtime/server.js
 * @namespace LamppServer
 */
'use strict';

import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { Lampp } from './lampp.js';
import { ProcessController } from '@underpostnet/runtime/process';
import { buildRuntime } from '@underpostnet/runtime/launcher';
import {
  RUNTIME_STATUS,
  deployStatusPort,
  latchAwaitDeploy,
  setRuntimeStatus,
  setStartContainerStatus,
  startInternalStatusServer,
} from '@underpostnet/runtime/status';

dotenv.config();

const deployId = `${process.env.DEPLOY_ID ?? ''}`;
const env = process.env.NODE_ENV || 'production';
const logger = loggerFactory(import.meta);

await logger.setUpInfo();
startInternalStatusServer(deployStatusPort(deployId, env));
setRuntimeStatus(deployId, env, RUNTIME_STATUS.INIT);
try {
  latchAwaitDeploy();
  await buildRuntime({ root: fileURLToPath(new URL('../../../..', import.meta.url)) });
  setRuntimeStatus(deployId, env, RUNTIME_STATUS.RUNNING);
  setStartContainerStatus(deployId, env);
} catch (error) {
  logger.error('The LAMP runtime did not start', { deployId, env, message: error.message });
  setRuntimeStatus(deployId, env, RUNTIME_STATUS.ERROR);
}
ProcessController.init(logger);
// Kubernetes stops a pod with SIGTERM: Apache stops, then the process ends.
process.once('SIGTERM', () => {
  logger.info('SIGTERM: stopping the LAMP services');
  Lampp.stop();
  process.exit(0);
});
