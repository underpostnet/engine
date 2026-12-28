'use strict';

import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
import { loggerFactory } from '@underpost/runtime/logging';
import { buildRuntime } from '@underpost/runtime/launcher';
import { ProcessController } from '@underpost/runtime/process';
import { Config } from './server/runtime/conf.js';
import { bridgeLegacyContainerState } from './server/runtime/environment.js';
import { buildClient } from './server/build/pwa-builder.js';

dotenv.config();
bridgeLegacyContainerState();

await Config.build();

const logger = loggerFactory(import.meta);

await logger.setUpInfo();

if (process.env.NODE_ENV === 'development') await buildClient();

await buildRuntime({ root: fileURLToPath(new URL('..', import.meta.url)) });

ProcessController.init(logger);
