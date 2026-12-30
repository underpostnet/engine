'use strict';

import dotenv from 'dotenv';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { buildRuntime } from '@underpostnet/runtime/launcher';
import { ProcessController } from '@underpostnet/runtime/process';
import { Config, buildApiConf } from '../server/runtime/conf.js';

dotenv.config();

await Config.build(undefined, undefined, await buildApiConf());

const logger = loggerFactory(import.meta);

await logger.setUpInfo();

await buildRuntime();

ProcessController.init(logger);
