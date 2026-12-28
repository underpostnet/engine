// The record and the lock of a rollout operation. The records live in the scratch state root of the test run; the
// lock of each test has its own deploy id, so no test meets an operation of the host.

import { beforeEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'fs-extra';
import nodePath from 'node:path';
import { lifecycleRoot } from '../../../packages/underpost-cli/src/server/release/lifecycle.js';
import {
  ENDED_STATES,
  RECORD_STATES,
  acquireRolloutLocks,
  lockRecord,
  openOperationRecords,
  openRolloutOperation,
  operationRecords,
  planDigest,
  rolloutLockName,
  withRolloutOperation,
} from '../../../packages/underpost-cli/src/server/rollout/operation.js';
import { hostLockHolders } from '../../../packages/underpost-cli/src/server/runtime/host-lock.js';

const ENV = 'development';
let deployId;
const params = (more = {}) => ({ runner: 'promote', deployId, env: ENV, plan: { to: 'green' }, ...more });
const newest = () => operationRecords(deployId, ENV)[0];
const events = (record) => record.stages.map(({ name, event }) => `${name}:${event}`);

beforeEach(() => {
  deployId = `dd-fixture-${crypto.randomBytes(4).toString('hex')}`;
});

describe('rollout operation: the record', () => {
  it('names the record states, and the ones that close a record', () => {
    expect(RECORD_STATES).toEqual([
      'planned',
      'running',
      'succeeded',
      'failed-before-change',
      'partial',
      'rollback-started',
      'rolled-back',
      'rollback-failed',
      'recovery-required',
    ]);
    expect(ENDED_STATES).toEqual(['succeeded', 'failed-before-change', 'rolled-back']);
  });

  it('gives one digest to one plan, whatever the order of its keys', () => {
    expect(planDigest({ a: 1, b: { c: 2, d: 3 } })).toBe(planDigest({ b: { d: 3, c: 2 }, a: 1 }));
    expect(planDigest({ a: 1 })).not.toBe(planDigest({ a: 2 }));
    expect(planDigest({ a: 1 })).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('records the plan before the first stage, and stays planned through a stage that changes nothing', async () => {
    const operation = await openRolloutOperation(params());
    expect(newest()).toMatchObject({
      operationId: operation.operationId,
      runner: 'promote',
      deployId,
      env: ENV,
      plan: { to: 'green' },
      planDigest: planDigest({ to: 'green' }),
      state: 'planned',
      closedAt: '',
    });
    await operation.stage('readiness', async () => 'ready', { mutates: false });
    expect(operation.changed()).toBe(false);
    expect(newest().state).toBe('planned');
    operation.end('failed-before-change');
  });

  it('runs from the first stage that changes the target, and closes on success', async () => {
    const result = await withRolloutOperation(params(), async (operation) => {
      operation.skip('fallback', 'a live colour serves');
      expect(await operation.stage('route', async () => 'routed')).toBe('routed');
      expect(newest().state).toBe('running');
      expect(operation.changed()).toBe(true);
      return { summary: { to: 'green' } };
    });
    expect(result).toEqual({ summary: { to: 'green' } });
    const record = newest();
    expect(record).toMatchObject({ state: 'succeeded', result: { to: 'green' }, error: '' });
    expect(record.closedAt).toBe(record.endedAt);
    expect(events(record)).toEqual(['fallback:skipped', 'route:begin', 'route:done']);
    expect(record.stages[0].detail).toBe('a live colour serves');
    expect(openOperationRecords(deployId, ENV)).toEqual([]);
  });

  it('ends as failed-before-change, closed, when it stops before a change', async () => {
    await expect(
      withRolloutOperation(params(), (operation) =>
        operation.stage(
          'readiness',
          async () => {
            throw new Error('the colour is not ready');
          },
          { mutates: false },
        ),
      ),
    ).rejects.toThrow(/^the colour is not ready \(operation op-\d{8}T\d{9}Z-[0-9a-f]{6}: failed-before-change\)$/);
    expect(newest()).toMatchObject({ state: 'failed-before-change', error: 'the colour is not ready' });
    expect(events(newest())).toEqual(['readiness:begin', 'readiness:failed']);
    expect(openOperationRecords(deployId, ENV)).toEqual([]);
  });

  it('ends as partial, open, when it stops after a change', async () => {
    await expect(
      withRolloutOperation(params(), async (operation) => {
        await operation.stage('route', async () => {});
        throw new Error('the verification failed');
      }),
    ).rejects.toThrow('the verification failed (operation');
    expect(newest()).toMatchObject({ state: 'partial', closedAt: '' });
    expect(openOperationRecords(deployId, ENV).map(({ state }) => state)).toEqual(['partial']);
  });

  it.each([
    ['rolled-back', []],
    ['recovery-required', ['recovery-required']],
    ['rollback-failed', ['rollback-failed']],
  ])('ends as the state an error names: %s', async (operationState, open) => {
    const error = await withRolloutOperation(params(), async (operation) => {
      await operation.stage('route', async () => {});
      throw Object.assign(new Error('stopped'), { operationState });
    }).catch((thrown) => thrown);
    expect(error.message).toBe(`stopped (operation ${newest().operationId}: ${operationState})`);
    expect(newest().state).toBe(operationState);
    expect(openOperationRecords(deployId, ENV).map(({ state }) => state)).toEqual(open);
  });

  it('refuses a state that is not a record state', async () => {
    const operation = await openRolloutOperation(params());
    expect(() => operation.end('done')).toThrow('Unknown operation state "done"');
    expect(hostLockHolders(rolloutLockName(deployId, ENV))).toEqual([]);
  });

  it('closes the open records of the target only when a recovery succeeds', async () => {
    const stop = () =>
      withRolloutOperation(params(), async (operation) => {
        await operation.stage('route', async () => {});
        throw new Error('stopped');
      }).catch(() => {});
    await stop();
    await withRolloutOperation(params(), async () => ({}));
    expect(openOperationRecords(deployId, ENV)).toHaveLength(1);
    await stop();
    let recovery;
    await withRolloutOperation(params({ recover: true }), async ({ operationId }) => {
      recovery = operationId;
      return {};
    });
    expect(openOperationRecords(deployId, ENV)).toEqual([]);
    const stopped = operationRecords(deployId, ENV).filter(({ state }) => state === 'partial');
    expect(stopped.map(({ recoveredBy }) => recoveredBy)).toEqual([recovery, recovery]);
  });
});

describe('rollout operation: the lock', () => {
  it('names one lock for a deployment in an environment', () => {
    expect(rolloutLockName('dd-core', 'production')).toBe('rollout-dd-core-production');
    expect(rolloutLockName('dd-core', 'production')).not.toBe(rolloutLockName('dd-core', 'development'));
  });

  it('refuses a second operation on the target with no wait, and records nothing for it', async () => {
    const first = await openRolloutOperation(params());
    await expect(openRolloutOperation(params({ runner: 'sync' }))).rejects.toThrow(
      new RegExp(
        `^${deployId} development is in an operation: process ${process.pid} \\(.*\\)\\. Wait for its end\\.$`,
      ),
    );
    expect(operationRecords(deployId, ENV)).toHaveLength(1);
    first.end('failed-before-change');
    const second = await openRolloutOperation(params({ runner: 'sync' }));
    second.end('failed-before-change');
    expect(operationRecords(deployId, ENV)).toHaveLength(2);
  });

  it('holds the lock from the plan to the end of the record, on success and on failure', async () => {
    const holders = () => hostLockHolders(rolloutLockName(deployId, ENV)).length;
    await withRolloutOperation(params(), async () => {
      expect(holders()).toBe(1);
    });
    expect(holders()).toBe(0);
    await withRolloutOperation(params(), async () => {
      throw new Error('stopped');
    }).catch(() => {});
    expect(holders()).toBe(0);
  });

  it('takes the lock of another target for an operation that changes what that target owns', async () => {
    const parent = `${deployId}-parent`;
    const operation = await openRolloutOperation(params({ scopes: [rolloutLockName(parent, ENV)] }));
    expect(hostLockHolders(rolloutLockName(parent, ENV))).toHaveLength(1);
    expect(hostLockHolders(rolloutLockName(deployId, ENV))).toEqual([]);
    expect(newest().deployId).toBe(deployId);
    operation.end('failed-before-change');
  });

  it('takes several scopes in the order of their names, and frees the ones it took when one is held', async () => {
    const [a, b, c] = ['a', 'b', 'c'].map((name) => rolloutLockName(`${deployId}-${name}`, ENV));
    const held = await acquireRolloutLocks([b], { operationId: 'op-held' });
    await expect(acquireRolloutLocks([c, b, a], { operationId: 'op-next' })).rejects.toThrow('is in an operation');
    expect(hostLockHolders(a)).toEqual([]);
    expect(hostLockHolders(c)).toEqual([]);
    held.release();
    const all = await acquireRolloutLocks([c, a, b, a], { operationId: 'op-next' });
    expect(all.tokens.map(({ scope }) => scope)).toEqual([a, b, c]);
    all.release();
  });

  it('gives each holder of a scope a new generation, and keeps the record of the scope after its release', async () => {
    const operation = await openRolloutOperation(params());
    const scope = rolloutLockName(deployId, ENV);
    const { generation } = lockRecord(scope);
    expect(lockRecord(scope)).toMatchObject({ scope, operationId: operation.operationId, releasedAt: '' });
    expect(newest().locks).toEqual([{ scope, generation }]);
    operation.end('failed-before-change');
    expect(lockRecord(scope)).toMatchObject({ generation, operationId: operation.operationId });
    expect(lockRecord(scope).releasedAt).not.toBe('');
    const next = await openRolloutOperation(params());
    expect(lockRecord(scope).generation).toBe(generation + 1);
    next.end('failed-before-change');
  });

  it('runs no stage once another operation holds a newer generation of its scope', async () => {
    const operation = await openRolloutOperation(params());
    const scope = rolloutLockName(deployId, ENV);
    const path = nodePath.join(lifecycleRoot(), 'locks', `${scope}.json`);
    fs.writeJsonSync(path, { ...lockRecord(scope), generation: lockRecord(scope).generation + 1, operationId: 'op-x' });
    let ran = false;
    await expect(
      operation.stage('route', async () => {
        ran = true;
      }),
    ).rejects.toThrow(`Operation ${operation.operationId} no longer holds ${scope}: operation op-x holds generation`);
    expect(ran).toBe(false);
    expect(events(newest())).toEqual([]);
    operation.end('failed-before-change');
    expect(lockRecord(scope).operationId).toBe('op-x');
  });

  it('runs inside the operation of its caller: no second lock, no second record, and the caller ends it', async () => {
    await withRolloutOperation(params(), async (held) => {
      const inner = await withRolloutOperation(params({ held, runner: 'instance-promote' }), async (operation) => {
        expect(operation).toBe(held);
        await operation.stage('route', async () => {});
        return 'inner';
      });
      expect(inner).toBe('inner');
      expect(newest().state).toBe('running');
    });
    expect(operationRecords(deployId, ENV).map(({ runner, state }) => [runner, state])).toEqual([
      ['promote', 'succeeded'],
    ]);
  });
});
