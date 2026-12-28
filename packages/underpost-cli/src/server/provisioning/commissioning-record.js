/**
 * The record of one commissioning: the stages of its workflow type ({@link COMMISSIONING_STAGES}) in order, each with
 * one result of {@link STAGE_RESULTS}, the actor that verified it and the evidence it read. An installer notice is
 * never evidence. Each entry has a sequence number and the digest of the entry before it, so an edited record does
 * not read. The authority signs the final report of a ready record.
 * @module packages/underpost-cli/src/server/provisioning/commissioning-record.js
 * @namespace CommissioningRecord
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import nodePath from 'node:path';
import { canonicalJson } from '../runtime/canonical-json.js';

/** The stages after the boot of the node, the same for each workflow type. */
const ENROLLMENT_STAGES = Object.freeze([
  'identity-enrolled',
  'network-enrolled',
  'sources-synced',
  'cluster-reconciled',
  'ready',
]);

/**
 * The stages of a commissioning of each workflow type, in order: `iso-ram` installs a disk, `chroot-container` boots
 * a node-specific NFS root with its persistent state on the NFS target.
 */
const COMMISSIONING_STAGES = Object.freeze({
  'iso-ram': Object.freeze([
    'planned',
    'maas-discovered',
    'management-address-observed',
    'underpost-installer-booted',
    'installer-ssh-authenticated',
    'disk-selected',
    'install-approved',
    'installing',
    'installed',
    'first-boot-verified',
    ...ENROLLMENT_STAGES,
  ]),
  'chroot-container': Object.freeze([
    'planned',
    'rootfs-built',
    'rootfs-verified',
    'nfs-exported',
    'tftp-published',
    'eeprom-config-prepared',
    'maas-discovered',
    'management-address-observed',
    'nfs-root-mounted',
    'nfs-state-verified',
    'node-bootstrap-authenticated',
    ...ENROLLMENT_STAGES,
  ]),
});

/**
 * The host that owns each stage which the authority does not run on its own, the party to repair when it fails, and the
 * typed request that runs there. `node` is the commissioned node. A stage without an owner here is of the authority.
 */
const STAGE_OWNERS = Object.freeze({
  'rootfs-verified': { owner: 'nfs-target', request: 'nfs-root receive' },
  'nfs-exported': { owner: 'nfs-target', request: 'nfs-root export' },
  'tftp-published': { owner: 'boot-service', request: 'commission boot-publish' },
  'maas-discovered': { owner: 'maas-controller', request: 'commission discover' },
  'management-address-observed': { owner: 'maas-controller', request: 'commission discover' },
  'underpost-installer-booted': { owner: 'node', request: 'installer boot' },
  'installer-ssh-authenticated': { owner: 'node', request: 'installer status' },
  'disk-selected': { owner: 'node', request: 'installer status' },
  installing: { owner: 'node', request: 'installer approve' },
  installed: { owner: 'node', request: 'installer status' },
  'nfs-root-mounted': { owner: 'nfs-target', request: 'nfs-root mounted' },
  'first-boot-verified': { owner: 'node', request: 'node status' },
  'nfs-state-verified': { owner: 'node', request: 'node status' },
  'node-bootstrap-authenticated': { owner: 'node', request: 'node status' },
  'identity-enrolled': { owner: 'node', request: 'node enroll' },
  'cluster-reconciled': { owner: 'control-plane', request: 'cluster-token and cluster-join' },
  'hypervisor-capability-verified': { owner: 'hypervisor', request: 'hypervisor status' },
  'lxd-host-ready': { owner: 'hypervisor', request: 'hypervisor plan and daemon' },
  'lxd-storage-ready': { owner: 'hypervisor', request: 'hypervisor storage' },
  'lxd-network-ready': { owner: 'hypervisor', request: 'hypervisor network' },
  'vm-created': { owner: 'hypervisor', request: 'hypervisor vm-create' },
  'vm-os-verified': { owner: 'hypervisor', request: 'hypervisor vm-setup' },
  'vm-identity-enrolled': { owner: 'hypervisor', request: 'hypervisor vm-identity' },
  'vm-network-enrolled': { owner: 'hypervisor', request: 'hypervisor vm-tunnel' },
  'k3s-control-initialized': { owner: 'hypervisor of the server VM', request: 'hypervisor k3s-server' },
  'k3s-worker-joined': { owner: 'hypervisor', request: 'hypervisor k3s-token and k3s-agent' },
  'cluster-membership-verified': { owner: 'hypervisor of the server VM', request: 'hypervisor k3s-members' },
});

/**
 * The stages of a live node that joins the MAAS inventory without a commissioning: its MAAS machine, the reservation
 * of its management address, then the node document that records both.
 */
const ONBOARDING_STAGES = Object.freeze(['maas-inventoried', 'management-address-reserved', 'onboarded']);

/**
 * The stages of the topology of a hypervisor, after the enrollment of its operating system: its capacity, its LXD host,
 * its VMs with their identities, and the K3s cluster of those VMs. A failure in one of them repeats safely.
 */
const TOPOLOGY_STAGES = Object.freeze([
  'planned',
  'hypervisor-capability-verified',
  'vm-plan-validated',
  'lxd-host-ready',
  'lxd-storage-ready',
  'lxd-network-ready',
  'vm-created',
  'vm-os-verified',
  'vm-identity-enrolled',
  'vm-network-enrolled',
  'k3s-control-initialized',
  'k3s-worker-joined',
  'cluster-membership-verified',
  'hypervisor-ready',
]);

/** The stages of each record lifecycle: a commissioning of a workflow type, an onboarding or a topology. */
const RECORD_STAGES = Object.freeze({
  ...COMMISSIONING_STAGES,
  onboarding: ONBOARDING_STAGES,
  'lxd-vms-k3s': TOPOLOGY_STAGES,
});

/** The stage that ends a lifecycle, with the state it gives the record. */
const FINAL_STATES = Object.freeze({ ready: 'ready', 'hypervisor-ready': 'ready', onboarded: 'onboarded' });

/**
 * The results of a stage. `passed` and `not-applicable` complete it. `blocked` waits for the named reason. A failure
 * is `recovery-required` in {@link DESTRUCTIVE_STAGES} and `failed` in any other stage. `withdrawn` reopens a complete
 * stage and each stage after it.
 */
const STAGE_RESULTS = Object.freeze([
  'passed',
  'not-applicable',
  'blocked',
  'failed',
  'recovery-required',
  'withdrawn',
]);

/** The stages whose failure can leave a partial install on the disk: `iso-ram` only. */
const DESTRUCTIVE_STAGES = Object.freeze(['installing', 'installed']);

/** The actors that write a record entry. */
const RECORD_ACTORS = Object.freeze(['authority', 'controller']);

const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
const digestOf = (previous, entry) => sha256(`${previous}\n${canonicalJson(entry)}`);
const COMPLETE = new Set(['passed', 'not-applicable']);

/**
 * The stages of the workflow type of a record.
 * @param {{workflowType: string}} record
 * @returns {string[]}
 * @memberof CommissioningRecord
 */
const stagesOf = ({ workflowType }) => {
  const stages = RECORD_STAGES[workflowType];
  if (!stages) throw new Error(`[commissioning] '${workflowType}' is no lifecycle of a record`);
  return stages;
};

/**
 * A new record of a plan.
 * @param {{planId: string, nodeId: string, digest: string, workflowType: string}} plan - `digest`: the plan
 *   digest.
 * @returns {object}
 * @memberof CommissioningRecord
 */
const newCommissioningRecord = ({ planId, nodeId, digest, workflowType }) => {
  stagesOf({ workflowType });
  return { planId, nodeId, workflowType, planDigest: digest, state: 'in-progress', entries: [] };
};

/** Whether the chain of a record holds: sequence numbers from 1, each entry bound to the digest before it. */
const recordIntact = (record) => {
  let previous = record.planDigest;
  for (const [index, { digest, ...entry }] of record.entries.entries()) {
    if (entry.sequence !== index + 1 || entry.previous !== previous || digestOf(previous, entry) !== digest)
      return false;
    previous = digest;
  }
  return true;
};

const completedStages = (record) => {
  const stages = stagesOf(record);
  const complete = new Set();
  for (const { stage, result } of record.entries)
    if (COMPLETE.has(result)) complete.add(stage);
    else if (result === 'withdrawn')
      for (const reopened of stages.slice(stages.indexOf(stage))) complete.delete(reopened);
  return complete;
};

/**
 * The next stage the record waits for, or null when it is ready.
 * @param {object} record
 * @returns {string|null}
 * @memberof CommissioningRecord
 */
const nextStage = (record) => stagesOf(record).find((stage) => !completedStages(record).has(stage)) ?? null;

const stateOf = (stage, result) => {
  if (result === 'blocked') return 'blocked';
  if (result === 'failed' || result === 'recovery-required') return result;
  if (result === 'withdrawn') return 'in-progress';
  return FINAL_STATES[stage] ?? 'in-progress';
};

/** Refuses a stage that the workflow type of the record does not have. */
const requireStage = (record, stage) => {
  if (!stagesOf(record).includes(stage))
    throw new Error(`[commissioning] '${stage}' is no stage of a ${record.workflowType} commissioning`);
};

const append = (record, { stage, result, actor, now, ...fields }) => {
  requireStage(record, stage);
  if (!RECORD_ACTORS.includes(actor)) throw new Error(`[commissioning] '${actor}' is no record actor`);
  if (!recordIntact(record)) throw new Error('[commissioning] the record chain is broken: it is not evidence');
  if (record.state === 'recovery-required')
    throw new Error('[commissioning] the record needs recovery: check the disk, then make a new plan');
  const previous = record.entries.at(-1)?.digest ?? record.planDigest;
  const entry = {
    sequence: record.entries.length + 1,
    stage,
    result,
    actor,
    at: now.toISOString(),
    ...fields,
    previous,
  };
  return {
    ...record,
    state: stateOf(stage, result),
    entries: [...record.entries, { ...entry, digest: digestOf(previous, entry) }],
  };
};

/** Refuses a stage that is not the next one. */
const requireNext = (record, stage) => {
  requireStage(record, stage);
  if (completedStages(record).has(stage)) throw new Error(`[commissioning] ${stage} is complete already`);
  const next = nextStage(record);
  if (stage !== next) throw new Error(`[commissioning] ${stage} cannot complete before ${next}`);
};

/**
 * Records a verified stage. The stage must be the next one, and the evidence must name what was checked.
 * @param {object} record
 * @param {string} stage
 * @param {object} evidence - What the verification read; never a secret.
 * @param {{actor: string, now?: Date}} params
 * @returns {object} The new record.
 * @memberof CommissioningRecord
 */
const passStage = (record, stage, evidence, { actor, now = new Date() }) => {
  requireNext(record, stage);
  if (!evidence || typeof evidence !== 'object' || !Object.keys(evidence).length)
    throw new Error(`[commissioning] ${stage} has no verification evidence`);
  return append(record, {
    stage,
    result: 'passed',
    actor,
    now,
    evidence,
    evidenceDigest: sha256(canonicalJson(evidence)),
  });
};

/**
 * Records a stage that does not apply to this node, with the reason.
 * @param {object} record
 * @param {string} stage
 * @param {string} reason
 * @param {{actor: string, now?: Date}} params
 * @returns {object} The new record.
 * @memberof CommissioningRecord
 */
const skipStage = (record, stage, reason, { actor, now = new Date() }) => {
  requireNext(record, stage);
  if (!`${reason ?? ''}`.trim()) throw new Error(`[commissioning] ${stage} is not-applicable with no reason`);
  return append(record, { stage, result: 'not-applicable', actor, now, reason: `${reason}`.slice(0, 2000) });
};

/**
 * Records that the next stage waits for a named reason. The same wait is recorded once.
 * @param {object} record
 * @param {string} stage
 * @param {string} reason
 * @param {{actor: string, now?: Date}} params
 * @returns {object} The new record.
 * @memberof CommissioningRecord
 */
const blockStage = (record, stage, reason, { actor, now = new Date() }) => {
  requireNext(record, stage);
  const last = record.entries.at(-1);
  if (last?.stage === stage && last.result === 'blocked' && last.reason === `${reason}`.slice(0, 2000)) return record;
  return append(record, { stage, result: 'blocked', actor, now, reason: `${reason}`.slice(0, 2000) });
};

/**
 * Records a failed stage. A failure in a destructive stage needs recovery: the disk may hold a partial install. Any
 * other failure can be retried after the cause is fixed: those stages repeat safely.
 * @param {object} record
 * @param {string} stage
 * @param {string} reason
 * @param {{actor: string, now?: Date}} params
 * @returns {object} The new record.
 * @memberof CommissioningRecord
 */
const failStage = (record, stage, reason, { actor, now = new Date() }) => {
  const result = DESTRUCTIVE_STAGES.includes(stage) ? 'recovery-required' : 'failed';
  return append(record, { stage, result, actor, now, reason: `${reason}`.slice(0, 2000) });
};

/**
 * Reopens a complete stage, and each stage after it, because the state it proved is gone.
 * @param {object} record
 * @param {string} stage
 * @param {string} reason
 * @param {{actor: string, now?: Date}} params
 * @returns {object} The new record.
 * @memberof CommissioningRecord
 */
const withdrawStage = (record, stage, reason, { actor, now = new Date() }) => {
  if (!completedStages(record).has(stage)) throw new Error(`[commissioning] ${stage} is not complete`);
  return append(record, { stage, result: 'withdrawn', actor, now, reason: `${reason}`.slice(0, 2000) });
};

/**
 * The evidence of a passed stage, or null.
 * @param {object} record
 * @param {string} stage
 * @returns {object|null}
 * @memberof CommissioningRecord
 */
const stageEvidence = (record, stage) =>
  completedStages(record).has(stage)
    ? (record.entries.findLast((entry) => entry.stage === stage && entry.result === 'passed')?.evidence ?? null)
    : null;

/**
 * What an operator does next with a record: the last complete stage, the owner and the typed request of the next one
 * ({@link STAGE_OWNERS}), whether a disk write began, whether the same command is safe to repeat, and the action.
 * @param {object} record
 * @returns {{state: string, lastComplete: string|null, next: string|null, owner: string, request: string,
 *   diskWritesBegan: boolean, retrySafe: boolean, reason: string, action: string}}
 * @memberof CommissioningRecord
 */
const recoveryStatus = (record) => {
  const stages = stagesOf(record);
  const complete = stages.filter((stage) => completedStages(record).has(stage));
  const firstWrite = stages.indexOf(DESTRUCTIVE_STAGES[0]);
  const diskWritesBegan = firstWrite >= 0 && record.entries.some(({ stage }) => stages.indexOf(stage) >= firstWrite);
  const last = record.entries.at(-1);
  const next = nextStage(record);
  const { owner, request } = STAGE_OWNERS[next] ?? { owner: next ? 'authority' : '', request: '' };
  const actions = {
    ready: 'none: the node is ready',
    'in-progress': 'run the command of the next stage',
    blocked: 'remove the cause of the wait, then run the command of the stage again',
    failed: `fix the cause, then run the same command again: ${
      !stages.includes(DESTRUCTIVE_STAGES[0])
        ? 'each stage reads the live state first'
        : diskWritesBegan
          ? 'the install is complete, and this stage repeats safely'
          : 'no disk write began'
    }`,
    'recovery-required':
      'the disk may hold a partial install: do not run this plan again; check the disk, then make a new plan and boot medium',
  };
  return {
    state: record.state,
    lastComplete: complete.at(-1) ?? null,
    next,
    owner,
    request,
    diskWritesBegan,
    retrySafe: record.state !== 'recovery-required',
    reason: last?.reason ?? '',
    action: actions[record.state] ?? 'unknown state',
  };
};

/**
 * The final report of a ready record, which the authority signs: the outcome, the plan, the selected disk or the
 * NFS root release, and the last digest of the chain, with the result of each stage. `ready-without-cluster` is an OS
 * and network test whose Kubernetes membership the operator left out: it is no worker commissioning.
 * @param {object} record
 * @param {{now?: Date, outcome?: 'ready'|'ready-without-cluster'}} [params]
 * @returns {object}
 * @memberof CommissioningRecord
 */
const commissioningReportOf = (record, { now = new Date(), outcome = 'ready' } = {}) => {
  if (record.state !== 'ready' || !recordIntact(record))
    throw new Error('[commissioning] only an intact ready record has a final report');
  return {
    kind: 'underpost-commissioning-report',
    schemaVersion: 4,
    outcome,
    planId: record.planId,
    planDigest: record.planDigest,
    nodeId: record.nodeId,
    workflowType: record.workflowType,
    ...(record.workflowType === 'iso-ram'
      ? { disk: stageEvidence(record, 'disk-selected')?.device ?? '' }
      : { rootfs: stageEvidence(record, 'rootfs-built')?.releaseId ?? '' }),
    recordDigest: record.entries.at(-1).digest,
    entries: record.entries.length,
    stages: stagesOf(record).map((stage) => {
      const entry = record.entries.findLast((candidate) => candidate.stage === stage);
      return { stage, result: entry.result, sequence: entry.sequence, actor: entry.actor };
    }),
    signedAt: now.toISOString(),
  };
};

/**
 * Reads the record of a plan directory, or a new one. A record of another plan or with a broken chain is refused.
 * @param {string} file
 * @param {{planId: string, nodeId: string, digest: string, workflowType: string}} plan
 * @returns {object}
 * @memberof CommissioningRecord
 */
const readCommissioningRecord = (file, plan) => {
  if (!fs.existsSync(file)) return newCommissioningRecord(plan);
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (
    record.planId !== plan.planId ||
    record.planDigest !== plan.digest ||
    record.nodeId !== plan.nodeId ||
    record.workflowType !== plan.workflowType
  )
    throw new Error(`[commissioning] ${file} is the record of another plan`);
  if (!recordIntact(record)) throw new Error(`[commissioning] ${file} has a broken chain: it is not evidence`);
  return record;
};

/**
 * Writes a JSON file durably: a synced staged file, an atomic rename, then a synced directory. A reader finds the
 * old file or the new one, never a part.
 * @param {string} file
 * @param {object} value
 * @memberof CommissioningRecord
 */
const writeDurableJson = (file, value) => {
  const staged = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(nodePath.dirname(file), { recursive: true, mode: 0o700 });
  const descriptor = fs.openSync(staged, 'w', 0o600);
  try {
    fs.writeFileSync(descriptor, `${JSON.stringify(value, null, 2)}\n`);
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  fs.renameSync(staged, file);
  const directory = fs.openSync(nodePath.dirname(file), 'r');
  try {
    fs.fsyncSync(directory);
  } finally {
    fs.closeSync(directory);
  }
};

/** Writes a record with {@link writeDurableJson}. */
const writeCommissioningRecord = (file, record) => writeDurableJson(file, record);

export {
  COMMISSIONING_STAGES,
  DESTRUCTIVE_STAGES,
  ENROLLMENT_STAGES,
  ONBOARDING_STAGES,
  RECORD_ACTORS,
  STAGE_OWNERS,
  STAGE_RESULTS,
  TOPOLOGY_STAGES,
  blockStage,
  commissioningReportOf,
  failStage,
  newCommissioningRecord,
  nextStage,
  passStage,
  readCommissioningRecord,
  recordIntact,
  recoveryStatus,
  skipStage,
  stageEvidence,
  stagesOf,
  withdrawStage,
  writeCommissioningRecord,
  writeDurableJson,
};
