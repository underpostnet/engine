/**
 * The `permissions` command: the audit and the repair of the private trees of a workspace.
 * @module packages/underpost-cli/src/cli/permissions.js
 * @namespace UnderpostPermissions
 */

import fs from 'fs-extra';
import nodePath from 'node:path';
import {
  auditPermissions,
  pendingRepairs,
  repairPermissions,
  rollbackPermissions,
} from '../server/security/permission-audit.js';
import { evidenceStampFactory } from '../server/build/evidence.js';
import { executionContextFactory } from '../server/runtime/environment.js';

/** The approved shared directories of a command: `--shared a,b`, absolute. */
const sharedRootsOf = (options = {}) =>
  `${options.shared ?? ''}`
    .split(',')
    .map((path) => path.trim())
    .filter(Boolean)
    .map((path) => nodePath.resolve(path));

/** The private trees of a workspace, from its root: its private configuration, its local data and its env files. */
const privateRootsFactory = (root = '.') => [
  ...['engine-private', '.underpost'].map((name) => nodePath.resolve(root, name)),
  ...fs
    .readdirSync(root)
    .filter((name) => /^\.env(\..+)?$/.test(name))
    .map((name) => nodePath.resolve(root, name)),
];

/** The directory of the repair backups and transaction records. */
const repairDirectory = () => nodePath.join(executionContextFactory().stateRoot, 'permissions');

/** The findings of an audit as a table, with paths relative to the working directory. */
const findingsTable = (audit) => {
  const rows = audit.entries
    .filter(({ finding }) => finding)
    .map((entry) => [
      nodePath.relative('.', entry.path) || '.',
      entry.kind,
      entry.basis ?? '',
      entry.kind === 'symlink' ? '-' : `${entry.mode} → ${entry.proposed}`,
      entry.finding,
    ]);
  if (rows.length === 0) return 'No finding.';
  const columns = ['PATH', 'CLASS', 'BY', 'MODE', 'FINDING'];
  const widths = columns.map((column, i) => Math.max(column.length, ...rows.map((row) => row[i].length)));
  const line = (values) =>
    values
      .map((value, i) => value.padEnd(widths[i]))
      .join('  ')
      .trimEnd();
  return [line(columns), ...rows.map(line)].join('\n');
};

/** The count of findings by class. */
const findingSummary = (audit) =>
  Object.entries(
    audit.entries
      .filter(({ finding }) => finding)
      .reduce((counts, { kind }) => ({ ...counts, [kind]: (counts[kind] ?? 0) + 1 }), {}),
  )
    .map(([kind, count]) => `${kind} ${count}`)
    .join(', ');

class UnderpostPermissions {
  static API = {
    /**
     * Audits the private trees and prints each entry that allows more than its class needs. Reads only.
     * @param {string[]} [paths] - Files or directories; the private trees of the workspace by default.
     * @param {object} [options] - `json`.
     * @returns {object} The audit; exit code 3 with a finding.
     * @memberof UnderpostPermissions
     */
    audit(paths = [], options = {}) {
      const audit = auditPermissions({
        roots: paths.length > 0 ? paths.map((path) => nodePath.resolve(path)) : privateRootsFactory(),
        shared: sharedRootsOf(options),
      });
      if (options.json) console.log(JSON.stringify({ evidence: evidenceStampFactory(), ...audit }, null, 2));
      else
        console.log(
          `${findingsTable(audit)}\n\n${audit.entries.length} entries, ${audit.findings} findings` +
            `${audit.findings ? ` (${findingSummary(audit)})` : ''}.${audit.acl ? '' : ' getfacl is not installed: ACLs not read.'}`,
        );
      if (audit.findings > 0) process.exitCode = 3;
      return audit;
    },

    /**
     * Repairs the findings of an audit. Without `apply` it prints the plan and changes nothing. With `apply` it
     * refuses while an earlier repair of the same roots is interrupted, then runs the repair transaction with its
     * backup and record under the state root.
     * @param {string[]} [paths] - Files or directories; the private trees of the workspace by default.
     * @param {object} [options] - `apply`, `json`.
     * @returns {Promise<object>} The plan, or the result of the repair; exit code 3 when a finding remains.
     * @memberof UnderpostPermissions
     */
    async repair(paths = [], options = {}) {
      const audit = auditPermissions({
        roots: paths.length > 0 ? paths.map((path) => nodePath.resolve(path)) : privateRootsFactory(),
        shared: sharedRootsOf(options),
      });
      if (!options.apply) {
        if (options.json)
          console.log(JSON.stringify({ evidence: evidenceStampFactory(), dryRun: true, ...audit }, null, 2));
        else
          console.log(
            `${findingsTable(audit)}\n\nDry run: nothing changed. --apply backs up ${audit.roots.length} roots, ` +
              `then changes ${audit.findings} entries.`,
          );
        return { dryRun: true, ...audit };
      }
      const pending = pendingRepairs({ directory: repairDirectory(), roots: audit.roots });
      if (pending.length > 0)
        throw new Error(
          `[permissions] an earlier repair of these roots is ${pending[0].state}: run ` +
            `underpost permissions rollback ${pending[0].backupDirectory}`,
        );
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const result = await repairPermissions({ audit, backupDirectory: nodePath.join(repairDirectory(), stamp) });
      if (options.json) console.log(JSON.stringify({ ...result, verification: result.verification.findings }, null, 2));
      else
        console.log(
          [
            `State: ${result.state}`,
            `Backup: ${result.backup}`,
            `Changed ${result.changed} entries; refused ${result.refused.length}.`,
            ...result.refused.map(({ path, reason }) => `  refused ${path}: ${reason}`),
            ...result.exposedSecrets.map((path) => `  secret still reachable: ${path}`),
            `Findings after the repair: ${result.verification.findings}.`,
            `Report: ${result.report}`,
            `Rollback: underpost permissions rollback ${nodePath.dirname(result.backup)}`,
          ].join('\n'),
        );
      if (result.state !== 'applied' || result.verification.findings > 0) process.exitCode = 3;
      return result;
    },

    /**
     * Rolls a repair back from its backup and compares every restored path with the backup.
     * @param {string} backupDirectory - The directory the repair printed.
     * @param {object} [options] - `json`.
     * @returns {Promise<object>} The state; exit code 3 when a path differs.
     * @memberof UnderpostPermissions
     */
    async rollback(backupDirectory, options = {}) {
      const result = await rollbackPermissions({ backupDirectory: nodePath.resolve(backupDirectory) });
      if (options.json) console.log(JSON.stringify(result, null, 2));
      else
        console.log(
          [`State: ${result.state}`, ...result.mismatched.map((path) => `  differs from the backup: ${path}`)].join(
            '\n',
          ),
        );
      if (result.state !== 'rolled-back') process.exitCode = 3;
      return result;
    },
  };
}

export default UnderpostPermissions;
