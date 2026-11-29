import { describe, expect, it } from 'vitest';
import {
  RELOAD_WAIT_MS,
  processStatus,
  runtimeStatus,
  worldStatus,
} from '../../../src/projects/cyberia/runtime/world-convergence.js';

// The runtime of a world, derived from registry documents alone: each process by its own report, the
// world by its processes. No document means awaiting boot, never a failure.
const NOW = new Date('2026-11-22T12:00:00Z');
const ago = (seconds) => new Date(NOW.getTime() - seconds * 1000);
const server = (fields = {}) => ({
  state: 'ready',
  worldVersion: 'v2',
  reload: null,
  reloaded: null,
  lastSeen: ago(5),
  ...fields,
});

describe('the status of a game server process', () => {
  it('is ready only on a fresh report of the expected version, and stale past the registry TTL', () => {
    expect(processStatus(server(), 'v2', NOW)).toBe('ready');
    expect(processStatus(server({ lastSeen: ago(61) }), 'v2', NOW)).toBe('stale');
    expect(processStatus(server({ state: 'draining' }), 'v2', NOW)).toBe('draining');
    expect(processStatus(server({ worldVersion: '' }), 'v2', NOW)).toBe('unverifiable');
    expect(processStatus(server({ worldVersion: 'v1' }), 'v2', NOW)).toBe('outdated');
  });

  it('follows one request to its own outcome: requested, pending, failed, or outdated after a reload of another version', () => {
    const reload = { id: 'publication-1:1', mode: 'full', requestedAt: ago(10) };
    const behind = (fields) => processStatus(server({ worldVersion: 'v1', reload, ...fields }), 'v2', NOW);
    expect(behind({ lastSeen: ago(15) })).toBe('reload-requested');
    expect(behind({ lastSeen: ago(2) })).toBe('reload-pending');
    expect(behind({ reloaded: { id: 'publication-1:1', ok: false, message: 'engine down' } })).toBe('reload-failed');
    expect(behind({ reloaded: { id: 'publication-1:1', ok: true } })).toBe('outdated');
    expect(behind({ reloaded: { id: 'publication-0:3', ok: false } })).toBe('reload-pending');
    expect(RELOAD_WAIT_MS).toBeGreaterThan(60000);
  });
});

describe('the status of a world', () => {
  const process = (status, current = status === 'ready') => ({ status, current });

  it('awaits a boot with no process, and is ready only when every live process is', () => {
    expect(worldStatus([])).toBe('awaiting-boot');
    expect(worldStatus([process('ready'), process('stale')])).toBe('ready');
    expect(worldStatus([process('ready'), process('reload-pending')])).toBe('partial');
    expect(worldStatus([process('ready'), process('draining', false)])).toBe('partial');
    expect(worldStatus([process('stale'), process('stale')])).toBe('stale');
  });

  it('names a pending reload, a world that only drains on its version, and a degraded one', () => {
    expect(worldStatus([process('reload-requested'), process('reload-pending')])).toBe('reload-pending');
    expect(worldStatus([process('reload-requested')])).toBe('reload-requested');
    expect(worldStatus([process('draining', true)])).toBe('loaded');
    expect(worldStatus([process('draining', false)])).toBe('degraded');
    expect(worldStatus([process('reload-failed'), process('unverifiable')])).toBe('degraded');
  });

  it('gives several worlds one status, partial when they differ, and not-required for none', () => {
    expect(runtimeStatus([])).toBe('not-required');
    expect(runtimeStatus([{ status: 'awaiting-boot' }, { status: 'awaiting-boot' }])).toBe('awaiting-boot');
    expect(runtimeStatus([{ status: 'ready' }, { status: 'awaiting-boot' }])).toBe('partial');
  });
});
