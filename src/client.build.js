'use strict';

import { loggerFactory } from '@underpost/runtime/logging';
import { Config } from './server/runtime/conf.js';
import { ProcessController } from '@underpost/runtime/process';
import { clientLiveBuild } from './server/build/client-build-live.js';

await Config.build();

const logger = loggerFactory(import.meta);

await logger.setUpInfo();

await clientLiveBuild();
