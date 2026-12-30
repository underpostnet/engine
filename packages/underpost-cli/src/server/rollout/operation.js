/**
 * The record and the lock of one rollout operation of a deployment in an environment. The record names the plan before
 * the first change and each stage as it ends, so an operation that stops is read from its record, never guessed.
 *
 * The lock is a host lock: the kernel frees it when its holder ends, and no clock expires it. An operation takes every
 * scope it changes in the order of their names, with no wait. Each scope has a lock record in the lifecycle store with
 * a generation, the fencing token of its holder: a stage runs only while each scope still names that token. The
 * records live beside the deployment descriptors and hold names and digests only.
 * @module packages/underpost-cli/src/server/rollout/operation.js
 * @namespace RolloutOperation
 */

import crypto from 'node:crypto';
import fs from 'fs-extra';
import nodePath from 'node:path';
import os from 'node:os';
import { redactSensitiveText } from '@underpostnet/runtime/logging';
import { writeStorageFile } from '@underpostnet/runtime/storage';
import { canonicalJson } from '../runtime/canonical-json.js';
import { lifecycleRoot } from '../release/lifecycle.js';
import { acquireHostLock, hostLockHolders } from '../runtime/host-lock.js';

const refusal = (message) => Object.assign(new Error(message), { expected: true });

/** The record format. */
const OPERATION_SCHEMA = 2;

/** The format of a lock record. */
const LOCK_SCHEMA = 1;

/**
 * The states of an operation record. `planned`: no stage started. `running`: a stage that changes the target started.
 * `failed-before-change`: it stopped and changed nothing. `partial`: it stopped after a change and restored nothing.
 * `rolled-back`: it stopped and restored what it changed. `rollback-failed` and `recovery-required`: an operator decides.
 * @constant {Readonly<string[]>}
 * @memberof RolloutOperation
 */
const RECORD_STATES = Object.freeze([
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

/** The states that leave the target as an operation found it, or as it meant to leave it. */
const ENDED_STATES = Object.freeze(['succeeded', 'failed-before-change', 'rolled-back']);

const OPERATION_ID = /^op-\d{8}T\d{9}Z-[0-9a-f]{6}$/;

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

/** The digest of a plan: its canonical JSON. */
const planDigest = (plan) => `sha256:${sha256(canonicalJson(plan))}`;

/** The name of the lock every rollout operation of a deployment in an environment takes. */
const rolloutLockName = (deployId, env) => `rollout-${deployId}-${env}`.toLowerCase().replace(/[^a-z0-9-]/g, '-');

const operationIdFactory = (now = new Date()) =>
  `op-${now.toISOString().replace(/[-:.]/g, '')}-${crypto.randomBytes(3).toString('hex')}`;

const lockRecordPath = (scope) => nodePath.join(lifecycleRoot(), 'locks', `${scope}.json`);

/**
 * The lock record of a scope: its generation and the operation that holds, or last held, it.
 * @param {string} scope - A lock name.
 * @returns {object|null} Null for a scope no operation locked.
 * @memberof RolloutOperation
 */
const lockRecord = (scope) => (fs.existsSync(lockRecordPath(scope)) ? fs.readJsonSync(lockRecordPath(scope)) : null);

const saveLockRecord = (record) =>
  writeStorageFile(lockRecordPath(record.scope), `${JSON.stringify(record, null, 2)}\n`);

/**
 * Takes the host lock of each scope, in the order of their names and with no wait, then gives each scope a new
 * generation. `assertHeld` refuses a holder that another operation replaced; `release` frees every scope and keeps
 * its record.
 * @param {string[]} scopes - Lock names.
 * @param {object} params
 * @param {string} params.operationId - The operation that holds them.
 * @param {string} [params.target] - How a refusal names the target.
 * @returns {Promise<{tokens: Array<{scope: string, generation: number}>, assertHeld: () => void, release: () => void}>}
 * @throws {Error} When another process holds a scope: the scopes taken before it are freed.
 * @memberof RolloutOperation
 */
const acquireRolloutLocks = async (scopes, { operationId, target = '' }) => {
  const held = [];
  const free = () => held.splice(0).forEach(({ lock }) => lock.release());
  for (const scope of [...new Set(scopes)].sort()) {
    const lock = await acquireHostLock({ name: scope, timeoutMs: 1, pollMs: 5 });
    if (!lock) {
      free();
      const holders = hostLockHolders(scope).map(({ pid, command }) => `process ${pid} (${command})`);
      throw refusal(
        `${target || scope} is in an operation: ${holders.join(', ') || 'another process'}. Wait for its end.`,
      );
    }
    held.push({ scope, lock });
  }
  let tokens;
  try {
    const acquiredAt = new Date().toISOString();
    tokens = held.map(({ scope }) => {
      const generation = (lockRecord(scope)?.generation ?? 0) + 1;
      saveLockRecord({
        schema: LOCK_SCHEMA,
        scope,
        generation,
        operationId,
        owner: { user: process.env.SUDO_USER || os.userInfo().username, host: os.hostname(), pid: process.pid },
        // The lease is the life of the holder process: the kernel ends it, and no time does.
        lease: 'process',
        acquiredAt,
        releasedAt: '',
      });
      return { scope, generation };
    });
  } catch (error) {
    free();
    throw error;
  }
  const replaced = ({ scope, generation }) => {
    const current = lockRecord(scope);
    return current?.generation === generation && current.operationId === operationId ? null : current;
  };
  return {
    tokens,
    assertHeld: () => {
      for (const token of tokens) {
        const current = replaced(token);
        if (current)
          throw Object.assign(
            new Error(
              `Operation ${operationId} no longer holds ${token.scope}: operation ${current.operationId} holds ` +
                `generation ${current.generation}. It changes nothing more.`,
            ),
            { staleLock: true },
          );
      }
    },
    release: () => {
      const releasedAt = new Date().toISOString();
      for (const token of tokens) if (!replaced(token)) saveLockRecord({ ...lockRecord(token.scope), releasedAt });
      free();
    },
  };
};

const operationDirectory = (deployId, env) => nodePath.join(lifecycleRoot(), 'operations', deployId, env);

const saveOperationRecord = (record) => {
  const written = { ...record, updatedAt: new Date().toISOString() };
  writeStorageFile(
    nodePath.join(operationDirectory(written.deployId, written.env), `${written.operationId}.json`),
    `${JSON.stringify(written, null, 2)}\n`,
  );
  return written;
};

/**
 * The operation records of a deployment in an environment, newest first.
 * @param {string} deployId
 * @param {string} env
 * @returns {object[]}
 * @memberof RolloutOperation
 */
const operationRecords = (deployId, env) => {
  const directory = operationDirectory(deployId, env);
  if (!fs.existsSync(directory)) return [];
  return fs
    .readdirSync(directory)
    .filter((name) => name.endsWith('.json') && OPERATION_ID.test(name.slice(0, -'.json'.length)))
    .map((name) => fs.readJsonSync(nodePath.join(directory, name)))
    .sort((a, b) => b.operationId.localeCompare(a.operationId));
};

/**
 * The records with no end: each one is an operation that stopped after a change and left the target in a state nobody
 * confirmed. A `planned` record changed nothing.
 * @param {string} deployId
 * @param {string} env
 * @returns {object[]}
 * @memberof RolloutOperation
 */
const openOperationRecords = (deployId, env) =>
  operationRecords(deployId, env).filter(({ closedAt, state }) => !closedAt && state !== 'planned');

/**
 * Records the plan of an operation, before its first change.
 * @param {object} params
 * @param {string} params.runner
 * @param {string} params.deployId
 * @param {string} params.env
 * @param {object} params.plan - What the operation observed and what it will change, by name and digest.
 * @param {string} [params.operationId]
 * @param {Array<{scope: string, generation: number}>} [params.locks] - The fencing token of each scope it holds.
 * @returns {object} The saved record.
 * @memberof RolloutOperation
 */
const beginOperation = ({ runner, deployId, env, plan, operationId = operationIdFactory(), locks = [] }) =>
  saveOperationRecord({
    schema: OPERATION_SCHEMA,
    operationId,
    runner,
    deployId,
    env,
    plan,
    planDigest: planDigest(plan),
    locks,
    state: 'planned',
    stages: [],
    startedAt: new Date().toISOString(),
    closedAt: '',
    error: '',
  });

/**
 * Records one stage event. The first stage that changes the target moves the record to `running`.
 * @param {object} record
 * @param {string} name
 * @param {'begin'|'done'|'failed'|'skipped'} event
 * @param {{mutates?: boolean, detail?: string, output?: object|null}} [options] - `output`: the names and digests the
 *   stage made; never a value of a secret.
 * @returns {object} The saved record.
 * @memberof RolloutOperation
 */
const recordStage = (record, name, event, { mutates = false, detail = '', output = null } = {}) =>
  saveOperationRecord({
    ...record,
    state: event === 'begin' && mutates && record.state === 'planned' ? 'running' : record.state,
    stages: [
      ...record.stages,
      {
        name,
        event,
        mutates,
        at: new Date().toISOString(),
        ...(detail && { detail: redactSensitiveText(detail) }),
        ...(output && { output }),
      },
    ],
  });

/**
 * Ends a record. A state of {@link ENDED_STATES} closes it; any other state keeps it open for an operator.
 * @param {object} record
 * @param {string} state - One of {@link RECORD_STATES}.
 * @param {{error?: string, result?: object}} [options]
 * @returns {object} The saved record.
 * @memberof RolloutOperation
 */
const endOperation = (record, state, { error = '', result = null } = {}) => {
  if (!RECORD_STATES.includes(state)) throw new Error(`Unknown operation state "${state}"`);
  const at = new Date().toISOString();
  return saveOperationRecord({
    ...record,
    state,
    result,
    error: error ? redactSensitiveText(error).slice(0, 500) : '',
    endedAt: at,
    closedAt: ENDED_STATES.includes(state) ? at : '',
  });
};

/**
 * Closes the open records of a target: the operation that restored the target names itself on each.
 * @param {string} deployId
 * @param {string} env
 * @param {string} operationId - The operation that restored the target.
 * @returns {string[]} The ids of the records it closed.
 * @memberof RolloutOperation
 */
const closeRecoveredOperations = (deployId, env, operationId) =>
  openOperationRecords(deployId, env)
    .filter((record) => record.operationId !== operationId)
    .map((record) => saveOperationRecord({ ...record, closedAt: new Date().toISOString(), recoveredBy: operationId }))
    .map((record) => record.operationId);

/**
 * Opens one operation: it takes the lock of each scope with no wait, then records its intent. `plan(made)` records
 * the plan the operation makes under its lock, before its first change. `stage(name, run, {mutates, outputOf})`
 * refuses a holder another operation replaced, then records the start and the end of the stage, with the output
 * `outputOf` takes from its result; `end(state)` ends the record and frees the locks.
 * @param {object} params
 * @param {string} params.runner
 * @param {string} params.deployId
 * @param {string} params.env
 * @param {object} params.plan - The intent of the operation: it plans under its lock.
 * @param {string[]} [params.scopes] - The lock names it holds; the rollout lock of the target by default. An
 *   operation that changes what another target owns names the lock of that target.
 * @returns {Promise<object>} The open operation.
 * @throws {Error} When another process holds a scope.
 * @memberof RolloutOperation
 */
const openRolloutOperation = async ({ runner, deployId, env, plan, scopes = [rolloutLockName(deployId, env)] }) => {
  const operationId = operationIdFactory();
  const locks = await acquireRolloutLocks(scopes, { operationId, target: `${deployId} ${env}` });
  let record;
  try {
    record = beginOperation({ runner, deployId, env, plan, operationId, locks: locks.tokens });
  } catch (error) {
    locks.release();
    throw error;
  }
  let ended = false;
  return {
    operationId,
    get planDigest() {
      return record.planDigest;
    },
    deployId,
    env,
    changed: () => record.state !== 'planned',
    plan: (made) => {
      if (record.state !== 'planned') throw new Error(`Operation ${operationId} changed its target: its plan is final`);
      locks.assertHeld();
      record = saveOperationRecord({ ...record, plan: made, planDigest: planDigest(made) });
      return record.planDigest;
    },
    stage: async (stageName, body, { mutates = true, outputOf = null } = {}) => {
      locks.assertHeld();
      record = recordStage(record, stageName, 'begin', { mutates });
      try {
        const result = await body();
        record = recordStage(record, stageName, 'done', { mutates, output: outputOf ? outputOf(result) : null });
        return result;
      } catch (error) {
        record = recordStage(record, stageName, 'failed', { mutates, detail: error.message });
        throw error;
      }
    },
    skip: (stageName, reason) => {
      record = recordStage(record, stageName, 'skipped', { detail: reason });
    },
    end: (state, options) => {
      if (ended) return record;
      ended = true;
      try {
        record = endOperation(record, state, options);
      } finally {
        locks.release();
      }
      return record;
    },
  };
};

/**
 * Runs one operation under the rollout lock of its target, with its record. A use case that another one starts takes
 * the operation of its caller (`held`). An error ends the record as the error names it (`operationState`), else
 * `partial` after a change and `failed-before-change` before one. The error carries `operation`: the id and the end
 * state of the record.
 * @param {object} params - The parameters of {@link openRolloutOperation}.
 * @param {boolean} [params.recover] - A success closes the open records of the target.
 * @param {object} [params.held] - The operation of the caller.
 * @param {(operation: object) => Promise<*>} run
 * @returns {Promise<*>} What the body returns.
 * @memberof RolloutOperation
 */
const withRolloutOperation = async ({ recover = false, held = null, ...params }, run) => {
  if (held) return run(held);
  const operation = await openRolloutOperation(params);
  try {
    const result = await run(operation);
    operation.end('succeeded', { result: result?.summary ?? null });
    if (recover) closeRecoveredOperations(params.deployId, params.env, operation.operationId);
    return result;
  } catch (error) {
    const state = error.operationState ?? (operation.changed() ? 'partial' : 'failed-before-change');
    operation.end(state, { error: error.message });
    error.operation = { operationId: operation.operationId, state };
    error.message = `${error.message} (operation ${operation.operationId}: ${state})`;
    throw error;
  }
};

export {
  ENDED_STATES,
  OPERATION_ID,
  OPERATION_SCHEMA,
  RECORD_STATES,
  acquireRolloutLocks,
  beginOperation,
  closeRecoveredOperations,
  endOperation,
  lockRecord,
  openOperationRecords,
  openRolloutOperation,
  operationIdFactory,
  operationRecords,
  planDigest,
  recordStage,
  rolloutLockName,
  withRolloutOperation,
};
