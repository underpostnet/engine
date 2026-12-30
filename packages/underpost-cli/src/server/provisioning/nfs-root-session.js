/**
 * The session of a network-root node, from its signed release to its mounted root. The authority drives it and serves
 * nothing: each stage is one typed request to the host that owns it ({@link STAGE_OWNERS}), which checks the signed
 * plan on its own. After the session, the node boots from its NFS target and its boot service only.
 * @module packages/underpost-cli/src/server/provisioning/nfs-root-session.js
 * @namespace NfsRootSession
 */

import nodePath from 'node:path';
import { addressEvidence, addressProblems, discoveryEvidence } from './commissioning-controller.js';
import { acquireLease, releaseLease } from './commissioning-lease.js';
import { PLAN_FILES, readCommissioningPlan } from './commissioning-plan.js';
import {
  blockStage,
  failStage,
  nextStage,
  passStage,
  readCommissioningRecord,
  recoveryStatus,
  skipStage,
  stageEvidence,
  writeCommissioningRecord,
} from './commissioning-record.js';
import { rootfsManifestDigest } from './nfs-root.js';

/** The stages of the session, in order. */
const SESSION_STAGES = Object.freeze([
  'rootfs-verified',
  'nfs-exported',
  'tftp-published',
  'eeprom-config-prepared',
  'maas-discovered',
  'management-address-observed',
  'nfs-root-mounted',
]);

const refusal = (message) => Object.assign(new Error(`[commissioning] ${message}`), { expected: true });

/**
 * The hosts of a session, as typed operations. Each one throws when its host refuses or does not answer.
 * @typedef {object} SessionHosts
 * @property {() => Promise<object>} transfer - The NFS target holds the verified release.
 * @property {() => Promise<string[]>} reservation - Why MAAS does not reserve the management address.
 * @property {() => Promise<{evidence?: object, waiting?: string}>} exportRelease - The NFS target exports the release.
 * @property {() => Promise<object>} publish - The boot service serves the boot files of the release.
 * @property {() => Promise<{evidence?: object, skipped?: string}>} eeprom - The authority holds the EEPROM bundle of the node.
 * @property {() => Promise<object>} discover - The MAAS controller observes the machine at its address.
 * @property {() => Promise<{evidence?: object, waiting?: string}>} mounted - The NFS target sees the mount.
 * @memberof NfsRootSession
 */

/**
 * Runs the session of an NFS-root plan from the stage its record waits for. A stage that fails or waits records its
 * reason, and a new run repeats that stage: each request is safe to repeat. The lease of the machine stops a second
 * plan of it.
 * @param {{directory: string, authorityKey: string, leaseRoot: string, hosts: SessionHosts, log?: Function,
 *   now?: Function}} params - `directory`: the plan directory of the authority.
 * @returns {Promise<object>} The record.
 * @memberof NfsRootSession
 */
const runNfsRootSession = async ({
  directory,
  authorityKey,
  leaseRoot,
  hosts,
  log = () => {},
  now = () => new Date(),
}) => {
  const { plan, digest, artifacts } = readCommissioningPlan({ directory, authorityKey, now: now() });
  if (plan.workflowType !== 'chroot-container') throw refusal(`${plan.planId} is no plan of an NFS root`);
  const manifest = JSON.parse(artifacts.rootfs);
  const file = nodePath.join(directory, PLAN_FILES.record);
  let record = readCommissioningRecord(file, { ...plan, digest });
  if (['ready', 'recovery-required'].includes(record.state))
    throw refusal(`the record of ${plan.planId} is ${record.state}: ${recoveryStatus(record).action}`);
  if (!SESSION_STAGES.includes(nextStage(record))) return record;
  const { macAddresses } = plan.spec.hardware;
  const machine = plan.spec.network.macAddress;
  const lease = acquireLease({ root: leaseRoot, machine, planId: plan.planId, expiresAt: plan.expiresAt, now: now() });
  const actor = () => ({ actor: 'authority', now: now() });
  const write = (next) => {
    record = next;
    writeCommissioningRecord(file, record);
  };
  /** Runs one stage: its evidence, why it waits, or why the node has no such stage. */
  const stages = {
    'rootfs-verified': async () => ({
      evidence: { ...(await hosts.transfer()), manifestDigest: rootfsManifestDigest(manifest) },
    }),
    'nfs-exported': async () => {
      const problems = await hosts.reservation();
      return problems.length ? { waiting: problems.join('; ') } : hosts.exportRelease();
    },
    'tftp-published': async () => ({ evidence: await hosts.publish() }),
    'eeprom-config-prepared': async () => hosts.eeprom(),
    'maas-discovered': async () => {
      const discovered = await hosts.discover();
      const found = `${discovered?.macAddress ?? ''}`.toLowerCase();
      if (!macAddresses.includes(found))
        throw refusal(`the discovered machine ${found || '(none)'} is not a machine of the plan`);
      return { evidence: discoveryEvidence({ machine: found, discovered, lease }) };
    },
    'management-address-observed': async () => {
      const { address, macAddress, source } = stageEvidence(record, 'maas-discovered');
      const problems = addressProblems(plan.network, address);
      if (problems.length) throw refusal(problems.join('; '));
      return { evidence: addressEvidence({ network: plan.network, address, machine: macAddress, source }) };
    },
    'nfs-root-mounted': async () => {
      const { evidence, waiting } = await hosts.mounted();
      if (waiting) return { waiting };
      const { nfs } = manifest.endpoints;
      if (evidence.target !== nfs.nodeId || evidence.path !== nfs.path)
        throw refusal(`${plan.nodeId} mounts ${evidence.path} of ${evidence.target}, not ${nfs.path} of ${nfs.nodeId}`);
      return { evidence };
    },
  };
  while (SESSION_STAGES.includes(nextStage(record))) {
    const stage = nextStage(record);
    let result;
    try {
      result = await stages[stage]();
    } catch (error) {
      write(failStage(record, stage, error.message, actor()));
      releaseLease({ root: leaseRoot, machine, planId: plan.planId });
      throw refusal(`${stage}: ${error.message}`);
    }
    if (result.waiting) {
      write(blockStage(record, stage, result.waiting, actor()));
      return record;
    }
    if (result.skipped) {
      write(skipStage(record, stage, result.skipped, actor()));
      continue;
    }
    write(passStage(record, stage, result.evidence, actor()));
    log(stage, result.evidence);
  }
  releaseLease({ root: leaseRoot, machine, planId: plan.planId });
  return record;
};

export { SESSION_STAGES, runNfsRootSession };
