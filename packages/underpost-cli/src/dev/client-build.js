'use strict';

import { loggerFactory } from '@underpostnet/runtime/logging';
import { Config } from '../server/runtime/conf.js';
import { ProcessController } from '@underpostnet/runtime/process';
import { clientLiveBuild } from '../server/build/client-build-live.js';

await Config.build();

const logger = loggerFactory(import.meta);

await logger.setUpInfo();

await clientLiveBuild();
