'use strict';

/**
 * Runs a runtime entry for development and restarts it when a source of the workspace changes.
 * Usage: `node packages/underpost-cli/src/dev/watch.js <entry> [args...]`.
 * @module packages/underpost-cli/src/dev/watch.js
 */
import { loggerFactory } from '@underpostnet/runtime/logging';
import { exitOnSignals, watchRunnerFactory } from '../server/runtime/watch-runner.js';

const logger = loggerFactory(import.meta);

const [script, ...args] = process.argv.slice(2);
if (!script) throw new Error('Usage: node packages/underpost-cli/src/dev/watch.js <entry> [args...]');

// The API server of a split development serves no client: a client change does not restart it.
const watch = { directory: 'src', ignoredPaths: /(^|\/)dev\/api(\.js)?$/.test(script) ? ['client'] : [] };
const runner = watchRunnerFactory({ script, args, ...watch });
logger.info('Development watcher', { script, args, ...watch });
runner.start();
exitOnSignals(runner);
