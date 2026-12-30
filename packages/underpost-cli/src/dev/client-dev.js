'use strict';

import { loggerFactory } from '@underpostnet/runtime/logging';
import { ProcessController } from '@underpostnet/runtime/process';
import { Config, buildClientStaticConf } from '../server/runtime/conf.js';
import { createClientDevServer } from '../server/build/client-dev-server.js';

const logger = loggerFactory(import.meta);

await logger.setUpInfo();

await buildClientStaticConf({ devProxy: process.argv[6] === 'proxy' });

await Config.build();

await createClientDevServer();

ProcessController.init(logger);
