/**
 * The signed plan of a cluster lifecycle change, its record and its report. The authority signs a plan once. A plan
 * names the cluster, the source and configuration it was made from, each node with its identity, and ordered stages
 * of typed steps. Each step holds the state it changes from and the state it changes to, so a rerun of a done step
 * changes nothing and a step that finds another state stops.
 * @module packages/underpost-cli/src/server/cluster/lifecycle-plan.js
 * @namespace ClusterLifecyclePlan
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import nodePath from 'node:path';
import { storageRootsFactory } from '@underpostnet/runtime/storage';
import { canonicalJson } from '../runtime/canonical-json.js';
import { planIdOf, readSignedDocument, writeSignedDocument } from '../provisioning/commissioning-plan.js';

/** The SSH signature namespace of lifecycle plans and reports. */
const LIFECYCLE_NAMESPACE = 'underpost-cluster-lifecycle';
const LIFECYCLE_SCHEMA = 2;
/** The capabilities a plan selects, in the order its stages run. */
const LIFECYCLE_CAPABILITIES = Object.freeze(['endpoint', 'baseline', 'calico', 'kubernetes', 'rename']);
/** The time from signature to expiry of a plan. */
const LIFECYCLE_PLAN_TTL_MS = 24 * 60 * 60 * 1000;
const LIFECYCLE_PLAN_ID = /^lp-[0-9]{8}T[0-9]{9}Z-[0-9a-f]{6}$/;
const LIFECYCLE_FILES = Object.freeze({
  plan: 'plan.json',
  signature: 'plan.json.sig',
  record: 'record.json',
  report: 'report.json',
});
const STEP_STATES = Object.freeze(['started', 'completed', 'failed', 'recovery-required']);

const ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const NODE_NAME = /^[a-z0-9]([-a-z0-9.]{0,251}[a-z0-9])?$/;
const UID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const DIGEST = /^[0-9a-f]{64}$/;

const refusal = (message) => Object.assign(new Error(`[cluster-lifecycle] ${message}`), { expected: true });

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');

/** The lifecycle directory of the state root of this account. */
const lifecycleRoot = () => nodePath.join(storageRootsFactory().stateRoot, 'cluster-lifecycle');

/**
 * The directory of one plan under a lifecycle root.
 * @param {string} planId
 * @param {string} [root]
 * @returns {string}
 * @memberof ClusterLifecyclePlan
 */
const lifecycleDirectoryOf = (planId, root = lifecycleRoot()) => {
  if (!LIFECYCLE_PLAN_ID.test(`${planId}`)) throw refusal(`${planId} is no lifecycle plan id`);
  return nodePath.join(root, planId);
};

/** The steps of a plan in the order they run. */
const stepsOf = (plan) => plan.stages.flatMap((stage) => stage.steps.map((step) => ({ ...step, stage: stage.id })));

/** A new lifecycle plan id: its UTC time and 6 random hex digits. */
const lifecyclePlanIdOf = (now = new Date(), random = crypto.randomBytes(3)) => planIdOf(now, random, 'lp');

/**
 * A new plan: its lifetime and everything it was made from.
 * @param {{planId: string, cluster: object, source: object, config: string, policy: object, capabilities: object,
 *   nodes: object[], stages: object[], warnings?: string[], interruptions?: string[], now?: Date}} params -
 *   `config`: the digest of the configuration the plan read; `policy`: the revision and digest of the policy that
 *   grants its steps; `capabilities`: the stages the operator selected, by {@link LIFECYCLE_CAPABILITIES}.
 * @returns {object}
 * @memberof ClusterLifecyclePlan
 */
const lifecyclePlanOf = ({
  planId,
  cluster,
  source,
  config,
  policy,
  capabilities,
  nodes,
  stages,
  warnings = [],
  interruptions = [],
  now = new Date(),
}) => ({
  schemaVersion: LIFECYCLE_SCHEMA,
  planId,
  createdAt: now.toISOString(),
  expiresAt: new Date(now.getTime() + LIFECYCLE_PLAN_TTL_MS).toISOString(),
  cluster,
  source,
  config,
  policy,
  capabilities,
  nodes,
  maintenance: { interruptions },
  preflight: { warnings },
  stages,
});

/**
 * Why a document is no valid lifecycle plan; empty when it is one.
 * @param {object} plan
 * @returns {string[]}
 * @memberof ClusterLifecyclePlan
 */
const lifecyclePlanProblems = (plan) => {
  const problems = [];
  const need = (ok, problem) => ok || problems.push(problem);
  if (!plan || typeof plan !== 'object') return ['the plan is no object'];
  need(plan.schemaVersion === LIFECYCLE_SCHEMA, `schemaVersion is not ${LIFECYCLE_SCHEMA}`);
  need(LIFECYCLE_PLAN_ID.test(`${plan.planId}`), 'planId is no lifecycle plan id');
  need(!Number.isNaN(Date.parse(plan.createdAt)), 'createdAt is no time');
  need(Date.parse(plan.expiresAt) > Date.parse(plan.createdAt), 'expiresAt is not after createdAt');
  need(UID.test(`${plan.cluster?.fingerprint}`), 'cluster.fingerprint is not the UID of kube-system');
  need(ID.test(`${plan.cluster?.environment}`), 'cluster.environment is no environment');
  need(
    COMMIT.test(`${plan.source?.engine}`) && COMMIT.test(`${plan.source?.enginePrivate}`),
    'source names no commits',
  );
  need(DIGEST.test(`${plan.config}`), 'config is no digest');
  need(
    Number.isInteger(plan.policy?.revision) && DIGEST.test(`${plan.policy?.digest}`),
    'policy names no revision and digest',
  );
  const selected =
    plan.capabilities && typeof plan.capabilities === 'object' && !Array.isArray(plan.capabilities)
      ? Object.keys(plan.capabilities)
      : [];
  need(
    selected.length > 0 && selected.every((name) => LIFECYCLE_CAPABILITIES.includes(name)),
    `capabilities selects none of ${LIFECYCLE_CAPABILITIES.join(', ')}`,
  );
  const nodes = Array.isArray(plan.nodes) ? plan.nodes : [];
  need(nodes.length > 0, 'the plan names no node');
  for (const node of nodes)
    need(
      NODE_NAME.test(`${node.nodeId}`) && NODE_NAME.test(`${node.kubernetesNodeName}`) && ID.test(`${node.role}`),
      `node ${node.nodeId} has no node id, Kubernetes node name and role`,
    );
  const nodeIds = new Set(nodes.map(({ nodeId }) => nodeId));
  need(nodeIds.size === nodes.length, 'the plan names a node twice');
  const stages = Array.isArray(plan.stages) ? plan.stages : [];
  need(stages.length > 0, 'the plan has no stage');
  const seen = new Set();
  for (const stage of stages) {
    need(ID.test(`${stage.id}`) && Array.isArray(stage.steps) && stage.steps.length > 0, `stage ${stage.id} is empty`);
    need(
      selected.includes(stage.kind),
      `stage ${stage.id} is of kind ${stage.kind}, which capabilities does not select`,
    );
    for (const step of stage.steps ?? []) {
      need(ID.test(`${step.id}`) && !seen.has(step.id), `step ${step.id} has no unique id`);
      seen.add(step.id);
      need(ID.test(`${step.kind}`), `step ${step.id} has no kind`);
      need(nodeIds.has(step.node), `step ${step.id} runs on ${step.node}, which the plan does not name`);
      for (const field of ['args', 'before', 'after'])
        need(step[field] && typeof step[field] === 'object', `step ${step.id} has no ${field}`);
    }
  }
  return problems;
};

/**
 * Writes and signs a plan directory. The directory must not exist.
 * @param {{directory: string, plan: object, key: string, run?: Function}} params - `key`: the master key, or its
 *   public key when the agent holds it.
 * @returns {{directory: string, digest: string}}
 * @memberof ClusterLifecyclePlan
 */
const writeLifecyclePlan = ({ directory, plan, key, run }) => {
  const problems = lifecyclePlanProblems(plan);
  if (problems.length) throw refusal(`the plan is invalid: ${problems.join('; ')}`);
  fs.mkdirSync(nodePath.dirname(directory), { recursive: true, mode: 0o700 });
  fs.mkdirSync(directory, { mode: 0o700 });
  const file = nodePath.join(directory, LIFECYCLE_FILES.plan);
  writeSignedDocument({ file, document: plan, key, namespace: LIFECYCLE_NAMESPACE, run });
  return { directory, digest: sha256(fs.readFileSync(file)) };
};

/**
 * Reads a plan directory: the signature of the authority, the schema and, with `now`, the expiry.
 * @param {{directory: string, authorityKey: string, now?: Date|null, run?: Function}} params - `now: null` reads an
 *   expired plan, for its record and report.
 * @returns {{plan: object, digest: string}}
 * @memberof ClusterLifecyclePlan
 */
const readLifecyclePlan = ({ directory, authorityKey, now = new Date(), run }) => {
  const file = nodePath.join(directory, LIFECYCLE_FILES.plan);
  if (!fs.existsSync(file)) throw refusal(`no plan at ${directory}`);
  const plan = readSignedDocument({ file, authorityKey, namespace: LIFECYCLE_NAMESPACE, run });
  const problems = lifecyclePlanProblems(plan);
  if (problems.length) throw refusal(`the plan is invalid: ${problems.join('; ')}`);
  if (now && now.getTime() >= Date.parse(plan.expiresAt))
    throw refusal(`plan ${plan.planId} expired at ${plan.expiresAt}`);
  return { plan, digest: sha256(fs.readFileSync(file)) };
};

/**
 * The record of a plan: the state of each step that started. A plan with no record has started no step.
 * @param {string} directory
 * @param {{planId: string, digest: string}} plan
 * @returns {{planId: string, digest: string, steps: Object<string, object>, verification: object|null}}
 * @memberof ClusterLifecyclePlan
 */
const readLifecycleRecord = (directory, { planId, digest }) => {
  const file = nodePath.join(directory, LIFECYCLE_FILES.record);
  if (!fs.existsSync(file)) return { planId, digest, steps: {}, verification: null };
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (record.planId !== planId || record.digest !== digest)
    throw refusal(`the record of ${directory} is of another plan`);
  return record;
};

/** Replaces the record of a plan in one rename. */
const writeLifecycleRecord = (directory, record) => {
  const file = nodePath.join(directory, LIFECYCLE_FILES.record);
  const staged = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(staged, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(staged, file);
  return record;
};

/**
 * Records one state of a step.
 * @param {object} record
 * @param {string} stepId
 * @param {string} state - One of {@link STEP_STATES}.
 * @param {object} [facts] - What the step observed, backed up or found wrong.
 * @param {Date} [now]
 * @returns {object} The record.
 * @memberof ClusterLifecyclePlan
 */
const recordStep = (record, stepId, state, facts = {}, now = new Date()) => {
  if (!STEP_STATES.includes(state)) throw refusal(`${state} is no step state`);
  const previous = record.steps[stepId] ?? {};
  record.steps[stepId] = {
    ...previous,
    ...facts,
    state,
    [state === 'started' ? 'startedAt' : 'endedAt']: now.toISOString(),
  };
  return record;
};

/**
 * The steps of a plan that are still to run. A step in recovery stops the plan: an operator resolves it first.
 * @param {object} plan
 * @param {object} record
 * @returns {object[]}
 * @memberof ClusterLifecyclePlan
 */
const pendingStepsOf = (plan, record) => {
  const recovery = stepsOf(plan).filter(({ id }) => record.steps[id]?.state === 'recovery-required');
  if (recovery.length)
    throw refusal(
      `step ${recovery[0].id} of ${plan.planId} needs recovery: ${(record.steps[recovery[0].id].problems ?? []).join('; ')}`,
    );
  return stepsOf(plan).filter(({ id }) => record.steps[id]?.state !== 'completed');
};

/**
 * The report of a plan: each step with its state, observations and backups, and the final verification.
 * @param {object} plan
 * @param {object} record
 * @param {Date} [now]
 * @returns {object}
 * @memberof ClusterLifecyclePlan
 */
const lifecycleReportOf = (plan, record, now = new Date()) => {
  const steps = stepsOf(plan).map((step) => ({
    id: step.id,
    stage: step.stage,
    kind: step.kind,
    node: step.node,
    state: record.steps[step.id]?.state ?? 'pending',
    ...(record.steps[step.id] ? { observed: record.steps[step.id] } : {}),
  }));
  const complete = steps.every(({ state }) => state === 'completed') && record.verification?.problems?.length === 0;
  return {
    schemaVersion: LIFECYCLE_SCHEMA,
    planId: plan.planId,
    plan: record.digest,
    cluster: plan.cluster,
    policy: plan.policy,
    actor: record.actor ?? '',
    createdAt: now.toISOString(),
    complete,
    steps,
    verification: record.verification,
    deferred: plan.preflight.warnings,
  };
};

/**
 * Writes and signs the report of a complete plan once. A plan that is not complete has no signed report.
 * @param {{directory: string, report: object, key: string, run?: Function}} params
 * @returns {string} The report file.
 * @memberof ClusterLifecyclePlan
 */
const writeLifecycleReport = ({ directory, report, key, run }) => {
  if (!report.complete) throw refusal(`plan ${report.planId} is not complete: no report is signed`);
  const file = nodePath.join(directory, LIFECYCLE_FILES.report);
  if (fs.existsSync(file)) throw refusal(`plan ${report.planId} has a signed report already`);
  writeSignedDocument({ file, document: report, key, namespace: LIFECYCLE_NAMESPACE, run });
  return file;
};

/** The digest of a configuration value, as a plan holds it. */
const configDigestOf = (value) => sha256(canonicalJson(value));

export {
  LIFECYCLE_CAPABILITIES,
  LIFECYCLE_FILES,
  LIFECYCLE_NAMESPACE,
  LIFECYCLE_PLAN_ID,
  LIFECYCLE_PLAN_TTL_MS,
  configDigestOf,
  lifecycleDirectoryOf,
  lifecyclePlanIdOf,
  lifecyclePlanOf,
  lifecyclePlanProblems,
  lifecycleReportOf,
  lifecycleRoot,
  pendingStepsOf,
  readLifecyclePlan,
  readLifecycleRecord,
  recordStep,
  stepsOf,
  writeLifecyclePlan,
  writeLifecycleRecord,
  writeLifecycleReport,
};
