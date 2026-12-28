/**
 * The supervised operations of a private release on its control host. Each mutating stage runs in a transient systemd
 * service, never in the SSH session or the terminal that started it. An operation keeps a record, an append-only event
 * journal and one output log in its release directory. A reader derives the state of an operation whose process ended
 * with no result as `interrupted`; the next command that changes the release records it.
 * @module packages/underpost-cli/src/server/release/release-operation.js
 * @namespace ReleaseOperation
 */

import crypto from 'node:crypto';
import fs from 'fs-extra';
import nodePath from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { writeStorageFile } from '@underpostnet/runtime/storage';
import { canonicalJson } from '../runtime/canonical-json.js';
import { runCommandSync } from '../runtime/process.js';
import { acquireHostLock, processRecord, processRecordAlive } from '../runtime/host-lock.js';
import { OPERATION_ID, operationIdFactory } from '../rollout/operation.js';
import { systemdRunArgsFactory } from '../ops/systemd.js';
import { authPaths } from '../auth/auth-paths.js';
import { DELEGATION_TTL_MS, removeDelegation, writeDelegation } from '../auth/auth-store.js';
import { missingTransfers } from './private-release.js';
import { contextPaths } from './context-preparation.js';

const refusal = (message, fields = {}) => Object.assign(new Error(message), { expected: true, ...fields });

/** The record format. */
const OPERATION_SCHEMA = 1;

/** The environment variable that names the operation a supervised process runs. */
const OPERATION_ENV = 'UNDERPOST_RELEASE_OPERATION';

/**
 * The stages that run as supervised operations, in pipeline order. `verify` is a short read that the deploy itself
 * runs, so it runs in the process that asks for it.
 * @constant {Readonly<string[]>}
 * @memberof ReleaseOperation
 */
const SUPERVISED_STAGES = Object.freeze(['acquire', 'prepare-context', 'dependencies', 'build', 'transfer', 'deploy']);

/**
 * The states of an operation; the release group keeps the states of a deployment apart. `queued`: recorded, its
 * process not started. `running`: its process runs. `succeeded`, `failed`, `cancelled`: it ended so. `interrupted`:
 * its process ended with no result, such as at a restart of the host.
 * @constant {Readonly<string[]>}
 * @memberof ReleaseOperation
 */
const OPERATION_STATES = Object.freeze(['queued', 'running', 'succeeded', 'failed', 'cancelled', 'interrupted']);

/** The states of an operation that can still change the release. */
const OPEN_STATES = Object.freeze(['queued', 'running']);

/** The stages before verify, each with the record that says it is done. A plan with no execution context has done
 * `prepare-context`. */
const PIPELINE = Object.freeze(['acquire', 'prepare-context', 'dependencies', 'build', 'transfer']);

/** How long a queued operation may wait for its process. */
const START_GRACE_MS = 60_000;

/** How often a running operation records its heartbeat. */
const HEARTBEAT_MS = 15_000;

/** How long a stopped operation may take to end its steps before systemd kills what remains. */
const STOP_TIMEOUT_S = 300;

/** The environment a supervised process keeps from the process that starts it. */
const KEPT_ENV = Object.freeze(['PATH', 'HOME', 'LANG', 'XDG_STATE_HOME', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME']);

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

/**
 * The files of one operation in its release directory.
 * @param {string} directory - The release directory.
 * @param {string} operationId
 * @returns {{root: string, record: string, events: string, log: string}}
 * @memberof ReleaseOperation
 */
const operationFiles = (directory, operationId) => {
  if (!OPERATION_ID.test(`${operationId}`)) throw refusal(`"${operationId}" is no operation id`);
  const root = nodePath.join(directory, 'operations', operationId);
  return {
    root,
    record: nodePath.join(root, 'record.json'),
    events: nodePath.join(root, 'events.jsonl'),
    log: nodePath.join(root, 'output.log'),
  };
};

/** The transient systemd service of an operation. */
const unitOf = (operationId) => `underpost-release-${operationId}.service`;

const saveRecord = (directory, record) => {
  const saved = { ...record, updatedAt: new Date().toISOString() };
  writeStorageFile(operationFiles(directory, record.operationId).record, `${JSON.stringify(saved, null, 2)}\n`);
  return saved;
};

/**
 * Reads the record of one operation of a release.
 * @param {string} directory
 * @param {string} operationId
 * @returns {object}
 * @memberof ReleaseOperation
 */
const readOperation = (directory, operationId) => {
  const file = operationFiles(directory, operationId).record;
  if (!fs.existsSync(file)) throw refusal(`${operationId} is no operation of ${nodePath.basename(directory)}`);
  return fs.readJsonSync(file);
};

/** Appends one event to the journal of an operation, then saves its record with the new sequence. */
const appendEvent = (directory, record, event) => {
  const sequence = record.lastEventSequence + 1;
  const entry = { sequence, at: new Date().toISOString(), ...event };
  fs.appendFileSync(operationFiles(directory, record.operationId).events, `${JSON.stringify(entry)}\n`, {
    mode: 0o600,
  });
  return saveRecord(directory, { ...record, lastEventSequence: sequence });
};

const transition = (directory, record, state, fields = {}) =>
  appendEvent(directory, { ...record, ...fields, state }, { type: 'state', state, error: fields.error || undefined });

/** Removes the delegation an operation holds: a missing one is no error. */
const dropDelegation = (record) => {
  if (record.delegation)
    removeDelegation({ paths: authPaths({ engineRoot: record.engineRoot }), requestId: record.delegation });
};

/**
 * The state of an operation as its process says: an open operation whose process ended, or that never started, reads
 * `interrupted`. Writes nothing.
 * @param {object} record
 * @param {{alive?: Function, now?: number}} [options]
 * @returns {object}
 * @memberof ReleaseOperation
 */
const reconcileOperation = (record, { alive = processRecordAlive, now = Date.now() } = {}) => {
  if (!OPEN_STATES.includes(record.state)) return record;
  if (record.state === 'running' ? alive(record.process) : now - Date.parse(record.startedAt) < START_GRACE_MS)
    return record;
  const error =
    record.state === 'queued'
      ? 'its service did not start'
      : record.process.bootId !== processRecord().bootId
        ? 'the host restarted while it ran'
        : `process ${record.process.pid} ended with no result`;
  return { ...record, state: 'interrupted', error };
};

/** Records the reconciled state of an operation and frees what an ended one held. */
const settleOperation = (directory, record, options) => {
  const settled = reconcileOperation(record, options);
  if (settled.state === record.state) return record;
  dropDelegation(record);
  return transition(directory, record, settled.state, { error: settled.error });
};

/**
 * The operations of a release, newest first, as {@link reconcileOperation} reads them.
 * @param {string} directory
 * @param {{alive?: Function, now?: number}} [options]
 * @returns {object[]}
 * @memberof ReleaseOperation
 */
const releaseOperations = (directory, options) =>
  storedOperations(directory).map((record) => reconcileOperation(record, options));

/** The stored records of the operations of a release, newest first. */
const storedOperations = (directory) => {
  const root = nodePath.join(directory, 'operations');
  return (fs.existsSync(root) ? fs.readdirSync(root) : [])
    .filter((name) => OPERATION_ID.test(name) && fs.existsSync(operationFiles(directory, name).record))
    .sort()
    .reverse()
    .map((name) => readOperation(directory, name));
};

/**
 * Refuses a change to a release while one of its operations is open: `already-running` with its id. A record whose
 * process ended is written as interrupted first.
 * @param {string} directory
 * @param {string} releaseId
 * @param {{alive?: Function}} [options]
 * @returns {object[]} The records, newest first.
 * @throws {Error} With `operationId` and code 4 while an operation is open.
 * @memberof ReleaseOperation
 */
const assertNoOpenOperation = (directory, releaseId, { alive } = {}) => {
  const records = storedOperations(directory).map((record) => settleOperation(directory, record, { alive }));
  const open = records.find(({ state }) => OPEN_STATES.includes(state));
  if (open)
    throw refusal(
      `already-running: operation ${open.operationId} (${open.stage}) of ${releaseId} is ${open.state}; ` +
        'follow it with private-release follow',
      { operationId: open.operationId, code: 4 },
    );
  return records;
};

/**
 * Records a new operation of one stage of a release, queued. A release runs one operation at a time: an open one
 * refuses the next with `already-running` and its id. A delegation of the request that starts it is copied for the
 * operation, with the same principal, scope and end: the supervised process acts under the copy.
 * @param {{directory: string, releaseId: string, deployId: string, stage: string, planDigest: string,
 *   controlNode: string, buildNode?: string, engineRoot: string, argv: string[], delegation?: object|null,
 *   alive?: Function, now?: Date}} params - `argv`: the program and arguments the service runs.
 * @returns {Promise<object>} The record.
 * @memberof ReleaseOperation
 */
const openOperation = async ({
  directory,
  releaseId,
  deployId,
  stage,
  planDigest,
  controlNode,
  buildNode = '',
  engineRoot,
  argv,
  delegation = null,
  alive,
  now = new Date(),
}) => {
  if (!SUPERVISED_STAGES.includes(stage)) throw refusal(`${stage} is no supervised stage`);
  const lock = await acquireHostLock({ name: `release-${releaseId}`.toLowerCase() });
  if (!lock) throw refusal(`Another command holds ${releaseId}: read it with private-release status`);
  try {
    const records = assertNoOpenOperation(directory, releaseId, { alive });
    const operationId = operationIdFactory(now);
    const files = operationFiles(directory, operationId);
    fs.mkdirpSync(files.root, { mode: 0o700 });
    fs.writeFileSync(files.log, '', { flag: 'wx', mode: 0o600 });
    const expiresAt = delegation?.expiresAt ?? new Date(now.getTime() + DELEGATION_TTL_MS).toISOString();
    const held = delegation ? crypto.randomUUID() : '';
    if (held)
      writeDelegation({
        paths: authPaths({ engineRoot }),
        delegation: { ...delegation, requestId: held, operationId, expiresAt },
      });
    const record = {
      schema: OPERATION_SCHEMA,
      operationId,
      releaseId,
      deployId,
      planDigest,
      stage,
      stageAttempt: records.filter((entry) => entry.stage === stage).length + 1,
      controlNode,
      buildNode,
      deploymentGroupId: '',
      state: 'queued',
      startedAt: now.toISOString(),
      updatedAt: '',
      heartbeatAt: '',
      expiresAt,
      lastEventSequence: 0,
      exitCode: null,
      result: null,
      resultDigest: '',
      error: '',
      unit: unitOf(operationId),
      process: null,
      actor: delegation ? { principalId: delegation.principalId, request: delegation.requestId } : null,
      delegation: held,
      engineRoot,
      argv,
    };
    return appendEvent(directory, record, { type: 'state', state: 'queued', stage });
  } finally {
    lock.release();
  }
};

/**
 * The arguments of the systemd-run call that starts the service of an operation: its output goes to the operation
 * log, and it ends with its delegation.
 * @param {string} directory
 * @param {object} record
 * @param {{env?: object, now?: number}} [options]
 * @returns {string[]}
 * @memberof ReleaseOperation
 */
const launchArgs = (directory, record, { env = process.env, now = Date.now() } = {}) => {
  const { log } = operationFiles(directory, record.operationId);
  return systemdRunArgsFactory({
    unit: record.unit,
    wait: false,
    workingDirectory: record.engineRoot,
    properties: {
      RuntimeMaxSec: Math.max(60, Math.floor((Date.parse(record.expiresAt) - now) / 1000)),
      TimeoutStopSec: STOP_TIMEOUT_S,
      StandardOutput: `append:${log}`,
      StandardError: `append:${log}`,
    },
    environment: {
      ...Object.fromEntries(KEPT_ENV.filter((name) => env[name]).map((name) => [name, env[name]])),
      ...(record.delegation ? { UNDERPOST_AUTH_REQUEST: record.delegation } : {}),
      [OPERATION_ENV]: record.operationId,
    },
    command: record.argv,
  });
};

/**
 * Starts the service of a queued operation. A service that does not start fails the operation.
 * @param {string} directory
 * @param {object} record
 * @param {{run?: Function}} [options]
 * @returns {object} The record.
 * @memberof ReleaseOperation
 */
const launchOperation = (directory, record, { run = runCommandSync } = {}) => {
  try {
    run('systemd-run', launchArgs(directory, record), { disableLog: true });
    return record;
  } catch (error) {
    dropDelegation(record);
    return transition(directory, record, 'failed', {
      error: `its service did not start: ${`${error.message}`.slice(0, 400)}`,
    });
  }
};

/**
 * Runs the work of a queued operation in its supervised process: it records the process, a heartbeat while it runs
 * and its result. SIGTERM, which a cancel sends, ends it as `cancelled` once its steps stop.
 * @param {{directory: string, operationId: string, releaseId: string, stage: string, work: () => Promise<*>,
 *   settle?: (outcome: object) => Promise<object|null>|object|null}} params - `settle`: the result to record, from
 *   the outcome of the work.
 * @returns {Promise<*>} What `work` returns.
 * @throws {Error} When the work fails or stops.
 * @memberof ReleaseOperation
 */
const runSupervised = async ({ directory, operationId, releaseId, stage, work, settle = () => null }) => {
  let record = readOperation(directory, operationId);
  if (record.releaseId !== releaseId || record.stage !== stage || record.state !== 'queued')
    throw refusal(
      `operation ${operationId} is a ${record.state} ${record.stage} of ${record.releaseId}, not a queued ${stage} ` +
        `of ${releaseId}`,
    );
  const started = new Date().toISOString();
  record = transition(directory, record, 'running', { process: processRecord(), heartbeatAt: started });
  let stopped = false;
  const stop = () => (stopped = true);
  process.on('SIGTERM', stop);
  const heartbeat = setInterval(() => {
    record = saveRecord(directory, { ...record, heartbeatAt: new Date().toISOString() });
  }, HEARTBEAT_MS);
  heartbeat.unref();
  let outcome;
  try {
    outcome = { state: 'succeeded', value: await work() };
  } catch (error) {
    outcome = { state: stopped ? 'cancelled' : 'failed', error };
  } finally {
    clearInterval(heartbeat);
    process.off('SIGTERM', stop);
  }
  const result = (await settle(outcome)) ?? null;
  dropDelegation(record);
  transition(directory, record, outcome.state, {
    deploymentGroupId: result?.deploymentGroupId ?? record.deploymentGroupId,
    exitCode: outcome.state === 'succeeded' ? 0 : 1,
    error: outcome.error ? `${outcome.error.message}`.slice(0, 500) : '',
    result,
    resultDigest: result ? sha256(canonicalJson(result)) : '',
  });
  if (outcome.error) throw outcome.error;
  return outcome.value;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Copies the log of an operation from a byte offset until the operation ends, then returns its record. An operation
 * that ended already prints the rest of its log and returns at once. `json` writes one line per chunk, with its offset,
 * so a reader continues from the next offset with nothing lost or twice.
 * @param {{directory: string, operationId: string, from?: number, json?: boolean, write?: Function,
 *   pollMs?: number, alive?: Function}} params
 * @returns {Promise<{record: object, offset: number}>}
 * @memberof ReleaseOperation
 */
const followOperation = async ({
  directory,
  operationId,
  from = 0,
  json = false,
  write = (chunk) => process.stdout.write(chunk),
  pollMs = 1000,
  alive,
}) => {
  const input = fs.openSync(operationFiles(directory, operationId).log, 'r');
  const buffer = Buffer.alloc(64 * 1024);
  const decoder = new StringDecoder('utf8');
  let offset = from;
  const drain = () => {
    for (let read; (read = fs.readSync(input, buffer, 0, buffer.length, offset)) > 0; offset += read) {
      const chunk = buffer.subarray(0, read);
      write(json ? `${JSON.stringify({ type: 'output', offset, text: decoder.write(chunk) })}\n` : Buffer.from(chunk));
    }
  };
  try {
    for (;;) {
      const record = reconcileOperation(readOperation(directory, operationId), { alive });
      drain();
      if (!OPEN_STATES.includes(record.state)) {
        if (json) write(`${JSON.stringify({ type: 'result', offset, operation: record })}\n`);
        return { record, offset };
      }
      await sleep(pollMs);
    }
  } finally {
    fs.closeSync(input);
  }
};

/**
 * Stops the service of an open operation: systemd sends SIGTERM to each of its processes, and kills what remains
 * after {@link STOP_TIMEOUT_S}. An operation that ended is returned as it is.
 * @param {string} directory
 * @param {string} operationId
 * @param {{run?: Function, alive?: Function}} [options]
 * @returns {object} The record.
 * @memberof ReleaseOperation
 */
const cancelOperation = (directory, operationId, { run = runCommandSync, alive } = {}) => {
  const record = settleOperation(directory, readOperation(directory, operationId), { alive });
  if (OPEN_STATES.includes(record.state)) run('systemctl', ['stop', '--no-block', record.unit], { disableLog: true });
  return record;
};

/**
 * Which stages of a release are done, from the records each stage writes.
 * @param {string} directory
 * @returns {{approved: boolean, acquire: boolean, 'prepare-context': boolean, dependencies: boolean, build: boolean,
 *   transfer: boolean}}
 * @memberof ReleaseOperation
 */
const releaseProgress = (directory) => {
  const has = (name) => fs.existsSync(nodePath.join(directory, name));
  const manifest = has('manifest.json') ? fs.readJsonSync(nodePath.join(directory, 'manifest.json')) : null;
  const contexts = fs.readJsonSync(nodePath.join(directory, 'plan.json')).executionContexts ?? [];
  return {
    approved: has('plan.json.sig'),
    acquire: has('acquired.json'),
    'prepare-context': contexts.every(({ contextId }) => fs.existsSync(contextPaths(directory, contextId).receipt)),
    dependencies: has('dependencies.json'),
    build: Boolean(manifest),
    transfer: Boolean(manifest) && !missingTransfers({ manifest, directory }).length,
  };
};

/**
 * What a resume of a release does: follow its open operation, run the stages it still needs, or report what its last
 * deploy left. A resume never starts a deploy: the operator names its start and its restore point.
 * @param {{progress: ReturnType<typeof releaseProgress>, operations: object[],
 *   groups: Array<{groupId: string, state: string, open: boolean, operationId: string}>}} status
 * @returns {{outcome: string, stages: string[], operationId?: string, groupId?: string, reason: string}}
 *   `outcome`: already-running, not-approved, pending, ready, verified, deploy-ended or recovery-required.
 * @memberof ReleaseOperation
 */
const resumeStep = ({ progress, operations, groups }) => {
  const open = operations.find(({ state }) => OPEN_STATES.includes(state));
  if (open)
    return {
      outcome: 'already-running',
      stages: [],
      operationId: open.operationId,
      reason: `${open.stage} ${open.operationId} is ${open.state}`,
    };
  if (!progress.approved) return { outcome: 'not-approved', stages: [], reason: 'its plan has no approval' };
  const pending = PIPELINE.filter((stage) => !progress[stage]);
  if (pending.length)
    return { outcome: 'pending', stages: [...pending, 'verify'], reason: `${pending.join(', ')} not done` };
  const deploy = operations.find(({ stage }) => stage === 'deploy');
  if (!deploy) return { outcome: 'ready', stages: ['verify'], reason: 'every stage before the deploy is done' };
  const group = groups.find(({ operationId }) => operationId === deploy.operationId);
  const ids = { operationId: deploy.operationId, ...(group ? { groupId: group.groupId } : {}) };
  if (group?.state === 'verified')
    return { outcome: 'verified', stages: [], ...ids, reason: `release group ${group.groupId} is verified` };
  if (group?.open)
    return {
      outcome: 'recovery-required',
      stages: [],
      ...ids,
      reason: `deploy ${deploy.operationId} is ${deploy.state} and release group ${group.groupId} is ${group.state}`,
    };
  return {
    outcome: 'deploy-ended',
    stages: ['verify'],
    ...ids,
    reason: `deploy ${deploy.operationId} is ${deploy.state}${group ? ` and release group ${group.groupId} is ${group.state}` : ' before it planned a release group'}`,
  };
};

export {
  OPEN_STATES,
  OPERATION_ENV,
  OPERATION_SCHEMA,
  OPERATION_STATES,
  SUPERVISED_STAGES,
  assertNoOpenOperation,
  cancelOperation,
  followOperation,
  launchArgs,
  launchOperation,
  openOperation,
  operationFiles,
  readOperation,
  reconcileOperation,
  releaseOperations,
  releaseProgress,
  resumeStep,
  runSupervised,
  settleOperation,
  unitOf,
};
