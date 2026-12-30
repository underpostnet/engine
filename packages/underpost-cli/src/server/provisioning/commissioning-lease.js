/**
 * The exclusive commissioning lease of one machine on the controller: one file per machine, made with O_EXCL. A lease
 * names its machine, plan, owner, acquisition time and expiry. A second plan cannot take a machine while a run of the
 * first plan lives, or while the first plan is valid and its install began. The plan that holds a lease takes it again
 * after an interrupted controller run.
 * @module packages/underpost-cli/src/server/provisioning/commissioning-lease.js
 * @namespace CommissioningLease
 */

import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';

const MAC = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;

const refusal = (message) => Object.assign(new Error(`[commissioning] ${message}`), { expected: true });

/** The lease file of a machine. */
const leaseFileOf = (root, machine) => {
  if (!MAC.test(`${machine}`)) throw refusal(`'${machine}' is no MAC address: a lease names one machine`);
  return nodePath.join(root, 'leases', `${machine.replaceAll(':', '-')}.json`);
};

/** Whether a process of this host lives. */
const processAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
};

/**
 * Takes the lease of a machine for a plan.
 * @param {{root: string, machine: string, planId: string, expiresAt: string, now?: Date, owner?: object,
 *   alive?: Function}} params - `expiresAt`: the expiry of the plan; `owner`: the host, user and process.
 * @returns {object} The lease, with `resumed` when this plan held it already.
 * @throws {Error} When another plan holds the lease of a live run or of an install, or another live process of this
 *   plan holds it.
 * @memberof CommissioningLease
 */
const acquireLease = ({
  root,
  machine,
  planId,
  expiresAt,
  now = new Date(),
  owner = { host: os.hostname(), user: os.userInfo().username, pid: process.pid },
  alive = processAlive,
}) => {
  const file = leaseFileOf(root, machine);
  fs.mkdirSync(nodePath.dirname(file), { recursive: true, mode: 0o700 });
  const lease = { machine, planId, owner, acquiredAt: now.toISOString(), expiresAt };
  const create = () => fs.writeFileSync(file, `${JSON.stringify(lease, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  try {
    create();
    return { ...lease, resumed: false };
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const held = JSON.parse(fs.readFileSync(file, 'utf8'));
  const local = held.owner?.host === owner.host;
  const live = local && held.owner.pid !== owner.pid && alive(held.owner.pid);
  if (held.planId === planId) {
    if (live) throw refusal(`process ${held.owner.pid} of ${owner.host} runs plan ${planId} on ${machine} now`);
    fs.writeFileSync(file, `${JSON.stringify({ ...held, owner }, null, 2)}\n`, { mode: 0o600 });
    return { ...held, owner, resumed: true };
  }
  if (Date.parse(held.expiresAt) > now.getTime() && (live || !local || held.installing))
    throw refusal(
      `plan ${held.planId} holds ${machine} until ${held.expiresAt} (owner ${held.owner?.user}@${held.owner?.host})`,
    );
  // Only one process renames a lease away; the others then lose the O_EXCL create.
  fs.renameSync(file, `${file}.replaced-${now.getTime()}`);
  create();
  return { ...lease, resumed: false, replaced: held.planId };
};

/**
 * Marks the lease of a plan whose install begins: no other plan takes the machine before the lease ends.
 * @param {{root: string, machine: string}} params
 * @memberof CommissioningLease
 */
const markLeaseInstalling = ({ root, machine }) => {
  const file = leaseFileOf(root, machine);
  const held = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, `${JSON.stringify({ ...held, installing: true }, null, 2)}\n`, { mode: 0o600 });
};

/**
 * Releases the lease of a machine, if this plan holds it.
 * @param {{root: string, machine: string, planId: string}} params
 * @returns {boolean} Whether a lease was released.
 * @memberof CommissioningLease
 */
const releaseLease = ({ root, machine, planId }) => {
  const file = leaseFileOf(root, machine);
  if (!fs.existsSync(file)) return false;
  if (JSON.parse(fs.readFileSync(file, 'utf8')).planId !== planId) return false;
  fs.rmSync(file);
  return true;
};

export { acquireLease, leaseFileOf, markLeaseInstalling, releaseLease };
