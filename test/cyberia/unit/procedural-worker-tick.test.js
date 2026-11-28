import { describe, it, expect } from 'vitest';
import { workerTick } from '../../../src/projects/cyberia/procedural/jobs/worker.js';

const INTERVAL = 1000;
const subsystemsOf = (calls, failing = new Set()) =>
  ['generations', 'publications', 'auto-runs'].map((name) => [
    name,
    async () => {
      calls.push(name);
      if (failing.has(name)) throw new Error(`${name} store is down`);
    },
  ]);

describe('a tick of the Procedural Engine worker', () => {
  it('drains every subsystem though one fails, and backs off the one that fails', async () => {
    const calls = [];
    const backoff = new Map();
    await workerTick({
      context: 'unit.test/',
      subsystems: subsystemsOf(calls, new Set(['publications'])),
      backoff,
      intervalMs: INTERVAL,
      now: 0,
    });
    expect(calls).toEqual(['generations', 'publications', 'auto-runs']);
    expect([...backoff]).toEqual([['publications', { failures: 1, nextAt: 2 * INTERVAL }]]);
  });

  it('skips a failing subsystem until its wait ends, doubles the wait, and forgets it once it drains', async () => {
    const calls = [];
    const backoff = new Map([['publications', { failures: 1, nextAt: 2 * INTERVAL }]]);
    const failing = new Set(['publications']);
    const tick = (now) =>
      workerTick({
        context: 'unit.test/',
        subsystems: subsystemsOf(calls, failing),
        backoff,
        intervalMs: INTERVAL,
        now,
      });
    await tick(INTERVAL);
    expect(calls).toEqual(['generations', 'auto-runs']);
    await tick(2 * INTERVAL);
    expect(backoff.get('publications')).toEqual({ failures: 2, nextAt: 2 * INTERVAL + 4 * INTERVAL });
    failing.clear();
    await tick(10 * INTERVAL);
    expect(backoff.size).toBe(0);
  });

  it('waits at most a minute between two drains of a subsystem that keeps failing', async () => {
    const backoff = new Map([['auto-runs', { failures: 12, nextAt: 0 }]]);
    await workerTick({
      context: 'unit.test/',
      subsystems: subsystemsOf([], new Set(['auto-runs'])),
      backoff,
      intervalMs: INTERVAL,
      now: 0,
    });
    expect(backoff.get('auto-runs')).toEqual({ failures: 13, nextAt: 60 * 1000 });
  });
});
