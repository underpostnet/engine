/**
 * The background worker of the Saga Engine: it runs the generations that wait, and advances the
 * automatic runs one operation at a time. Each runs on its own loop, so a long generation never stops
 * the runs of other workflows.
 *
 * @module src/projects/cyberia/saga/saga-worker.js
 * @namespace CyberiaSagaWorker
 */
import { randomUUID } from 'node:crypto';
import { loggerFactory } from '../../../server/ops/logger.js';
import { drainSagaRuns } from './saga-auto-run.js';
import { drainGenerations } from './saga-generation.js';
import { assessRepair } from './saga-metadata-run.js';
import { workflowModels } from './saga-workflow.js';

const logger = loggerFactory(import.meta);

/** How often the worker looks for work. */
const POLL_MS = 3000;

const workers = new Map();

/**
 * Starts the worker of a deployment context. A second start for the same context returns the first
 * worker.
 * @param {import('../../../api/types.js').ApiRouterContext} options - The API context.
 * @param {{intervalMs?:number}} [params]
 * @returns {{stop:()=>void}}
 * @memberof CyberiaSagaWorker
 */
export function startSagaWorker(options, { intervalMs = POLL_MS } = {}) {
  const key = `${options.host}${options.path}`;
  if (workers.has(key)) return workers.get(key);
  const holder = randomUUID();
  const loop = (name, drain) => {
    let busy = false;
    const tick = async () => {
      if (busy) return;
      busy = true;
      try {
        await drain();
      } catch (error) {
        logger.warn(`Saga worker ${name} failed: ${String(error?.message ?? error)}`);
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(tick, intervalMs);
    tick();
    timer.unref?.();
    return timer;
  };
  const timers = [
    loop('generations', () =>
      drainGenerations({
        models: workflowModels(options),
        holder,
        assess: (repair) => assessRepair({ ...repair, options }),
      }),
    ),
    loop('runs', () => drainSagaRuns({ models: workflowModels(options), options, holder })),
  ];
  const worker = {
    stop: () => {
      timers.forEach(clearInterval);
      workers.delete(key);
    },
  };
  workers.set(key, worker);
  return worker;
}
