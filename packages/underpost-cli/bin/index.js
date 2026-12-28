#! /usr/bin/env node

import { program } from '../src/cli/index.js';
import { loggerFactory } from '@underpostnet/runtime/logging';

const logger = loggerFactory(import.meta);

try {
  await program.parseAsync();
} catch (error) {
  logger.error(error);
  process.exit(1);
}
