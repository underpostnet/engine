'use strict';

import { loggerFactory } from '@underpostnet/runtime/logging';
import { buildProxy } from '../server/network/proxy.js';
import { ProcessController } from '@underpostnet/runtime/process';
import { Config } from '../server/runtime/conf.js';

await Config.build(process.argv[2], process.argv[3], process.argv[4]);

const logger = loggerFactory(import.meta);

await logger.setUpInfo();

await buildProxy();

ProcessController.init(logger);
