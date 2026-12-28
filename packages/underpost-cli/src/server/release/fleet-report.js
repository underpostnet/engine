/**
 * The evidence of a fleet sync: one record per node with its source pair, policy, catalog, Core environment and steps.
 * The operation id, the node name, the sequence of a step and its request id correlate it with the decision journal of
 * the node. Every time is UTC in ISO 8601.
 * @module packages/underpost-cli/src/server/release/fleet-report.js
 * @namespace FleetReport
 */

import crypto from 'node:crypto';
import nodePath from 'node:path';
import { redactSensitiveText } from '@underpostnet/runtime/logging';
import { storageRootsFactory, writeStorageFile } from '@underpostnet/runtime/storage';

/** The step of a node sync that changes its source pair. */
const PAIR_STEP = 'deployment-set';

const SOURCES = Object.freeze(['engine', 'enginePrivate']);

/** Why a request failed: the last lines it wrote to stderr, redacted. */
const failureReason = (text = '') =>
  redactSensitiveText(`${text}`)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-3)
    .join(' | ')
    .slice(-500);

/**
 * Runs one step of a node sync and adds its record: sequence, result, request id, UTC times and, on a failure, its
 * reason. A request that throws is a failed step.
 * @param {Array<object>} steps - The records of the node; the step is appended.
 * @param {string} step - Its name.
 * @param {() => Promise<{ok: boolean, stderr?: string, requestId?: string}>} request
 * @returns {Promise<object>} What `request` resolved, or `{ok: false}`.
 * @memberof FleetReport
 */
const recordStep = async (steps, step, request) => {
  const startedAt = new Date().toISOString();
  const sent = await request().catch((error) => ({ ok: false, stderr: error.message }));
  steps.push({
    sequence: steps.length + 1,
    step,
    ok: sent.ok === true,
    requestId: sent.requestId ?? null,
    startedAt,
    endedAt: new Date().toISOString(),
    ...(sent.ok ? {} : { reason: failureReason(sent.stderr) || 'the node gave no reason' }),
  });
  return sent;
};

/** Which source pair a node runs: `previous`, `target`, `mixed`, or `unknown` when it does not answer. */
const activePairOf = ({ set, before, after }) => {
  if (!after?.checkouts) return 'unknown';
  const holds = (commitOf) => SOURCES.every((name) => after.checkouts[name] === commitOf(name));
  if (before?.checkouts && holds((name) => before.checkouts[name]) && after.environment === before.environment)
    return 'previous';
  return holds((name) => set[name].commit) ? 'target' : 'mixed';
};

/**
 * The evidence of one node of a fleet sync.
 * @param {{role: string, set: object, before: object|null, after: object|null, steps: Array<object>}} params -
 *   `before` and `after`: the executor status of the node around the sync.
 * @returns {{role: string, engine: {previous: string|null, target: string}, enginePrivate: object, policy: object,
 *   catalog: string|null, environment: string|null, steps: Array<object>, rollback?: {active: string, reason: string}}}
 *   `rollback`: which pair the node runs after a failed deployment set, and why the set failed.
 * @memberof FleetReport
 */
const nodeEvidence = ({ role, set, before, after, steps }) => {
  const failed = steps.find(({ step, ok }) => step === PAIR_STEP && !ok);
  return {
    role,
    ...Object.fromEntries(
      SOURCES.map((name) => [name, { previous: before?.checkouts?.[name] ?? null, target: set[name].commit }]),
    ),
    policy: { previous: before?.policy?.revision ?? null, target: set.policy.revision },
    catalog: after?.catalog ?? null,
    environment: after?.environment ?? null,
    steps,
    ...(failed ? { rollback: { active: activePairOf({ set, before, after }), reason: failed.reason } } : {}),
  };
};

/**
 * Writes the report of the last fleet sync this host drove, whatever its result.
 * @param {{set: object, nodes: Array<object>, startedAt: string, now?: Date}} params - `nodes`: every selected node,
 *   in the order of the run.
 * @returns {{file: string, report: object}}
 * @memberof FleetReport
 */
const writeFleetReport = ({ set, nodes, startedAt, now = new Date() }) => {
  const operationId = `sync-${startedAt.replace(/[-:.]/g, '')}-${crypto.randomBytes(3).toString('hex')}`;
  const report = {
    operationId,
    startedAt,
    endedAt: now.toISOString(),
    ok: nodes.every(({ ok }) => ok),
    set,
    nodes: nodes.map((node, index) => ({ sequence: index + 1, ...node })),
  };
  const file = nodePath.join(storageRootsFactory().stateRoot, 'fleet', 'last-report.json');
  writeStorageFile(file, `${JSON.stringify(report, null, 2)}\n`);
  return { file, report };
};

const short = (value) => (value ? `${value}`.slice(0, 12) : 'none');

/**
 * The lines that show the evidence of one node.
 * @param {object} node - A node of the report.
 * @returns {string[]}
 * @memberof FleetReport
 */
const evidenceLines = ({ role, engine, enginePrivate, policy, catalog, environment, steps, rollback }) => [
  `${role}, policy ${policy.previous ?? 'none'} -> ${policy.target}, catalog ${short(catalog)}, Core environment ${short(environment)}`,
  `engine ${short(engine.previous)} -> ${short(engine.target)}, engine-private ${short(enginePrivate.previous)} -> ${short(enginePrivate.target)}`,
  ...steps.map(
    ({ step, ok, endedAt, reason }) => `${ok ? 'ok  ' : 'FAIL'} ${endedAt} ${step}${reason ? `: ${reason}` : ''}`,
  ),
  ...(rollback ? [`the node runs the ${rollback.active} pair`] : []),
];

export { PAIR_STEP, evidenceLines, nodeEvidence, recordStep, writeFleetReport };
