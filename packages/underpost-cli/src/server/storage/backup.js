/**
 * The backup domain of the CLI: the scheduled backup job and the backup metrics. The sealed backup store is
 * `@underpostnet/runtime/backup`.
 * @module packages/underpost-cli/src/server/storage/backup.js
 * @namespace UnderpostBackup
 */

import nodePath from 'node:path';
import fs from 'fs-extra';
import { loggerFactory } from '@underpostnet/runtime/logging';
import {
  backupStreamReadable,
  latestBackup,
  listBackups,
  pruneBackups,
  readBackupManifest,
  readBackupStream,
  readVerifications,
  recordVerification,
  verifyBackup,
  writeBackup,
} from '@underpostnet/runtime/backup';
import Underpost from '../../index.js';
import { loadCronDeployEnv } from '../ops/cron.js';
import { UNDERPOST_MONITORING } from '../ops/monitoring.js';
import { selectDeployIds } from '../network/router.js';

const logger = loggerFactory(import.meta);

/**
 * Publishes the outcome of a backup operation as node-exporter textfile gauges. Each kind has a
 * file of its own, so a failure never erases the time of the last success. An alert reads
 * `time() - underpost_backup_last_success_timestamp_seconds`.
 * @param {Object} params
 * @param {string} params.deployId
 * @param {string} params.profile
 * @param {'export'|'failure'|'verify'} params.kind
 * @param {Object} [params.manifest]
 * @param {Object} [params.report] - {@link verifyBackup} output, for `verify`.
 * @param {string} [params.directory] - The textfile directory.
 * @returns {boolean} True when the file was written.
 * @memberof UnderpostBackup
 */
export function publishBackupMetrics({
  deployId,
  profile,
  kind,
  manifest,
  report,
  directory = UNDERPOST_MONITORING.nodeExporter.textfileDirectory,
}) {
  const labels = `{deploy_id="${deployId}",profile="${profile}"}`;
  const now = Math.floor(Date.now() / 1000);
  const gauges = {
    export: () => ({
      underpost_backup_last_success_timestamp_seconds: now,
      underpost_backup_last_bytes: manifest.totals.bytes,
      underpost_backup_last_plain_bytes: manifest.totals.plainBytes,
      underpost_backup_last_parts: manifest.totals.parts,
      underpost_backup_last_duration_seconds: Math.round(manifest.durationMs / 1000),
    }),
    failure: () => ({ underpost_backup_last_failure_timestamp_seconds: now }),
    verify: () => ({
      underpost_backup_last_verification_timestamp_seconds: now,
      underpost_backup_last_verification_ok: report.ok ? 1 : 0,
      underpost_backup_last_verification_duration_seconds: Math.round(report.durationMs / 1000),
      ...(report.restoreTest
        ? {
            underpost_backup_last_restore_test_ok: report.restoreTest.ok ? 1 : 0,
            underpost_backup_last_restore_test_duration_seconds: Math.round(report.restoreTest.restoreMs / 1000),
          }
        : {}),
    }),
  }[kind]();
  const target = nodePath.join(directory, `underpost_backup_${deployId}_${profile}_${kind}.prom`.replace(/-/g, '_'));
  const content = Object.entries(gauges)
    .map(([name, value]) => `# TYPE ${name} gauge\n${name}${labels} ${value}\n`)
    .join('');
  try {
    fs.mkdirpSync(directory);
    fs.writeFileSync(`${target}.tmp`, content, 'utf8');
    fs.renameSync(`${target}.tmp`, target);
    return true;
  } catch (error) {
    logger.warn('Backup metrics not published to the host collector', { target, error: error.message });
    return false;
  }
}

/**
 * The scheduled backup job: one `db <deploy-id> --export --prune` request per deployment, to the executor of the
 * host node, signed with the key of the backup binding the pod projects. The CronJob container has no cluster access.
 * The host reads the object store credentials and the backup key from its own configuration: no credential travels in
 * the request.
 * @memberof UnderpostBackup
 */
class BackUp {
  /**
   * @param {string} deployList - Comma-separated deployment ids.
   * @param {Object} [options]
   * @param {boolean} [options.k3s] - Use the k3s cluster context.
   * @param {boolean} [options.kind] - Use the kind cluster context.
   * @param {boolean} [options.kubeadm] - Use the kubeadm cluster context.
   * @returns {Promise<void>}
   * @memberof UnderpostBackup
   */
  static callback = async function (deployList, options = {}) {
    loadCronDeployEnv();
    logger.info('init backups callback', deployList);
    await logger.setUpInfo();

    const clusterFlag = options.k3s ? ['--k3s'] : options.kind ? ['--kind'] : options.kubeadm ? ['--kubeadm'] : [];
    // The `service:backup` executor is on the control node, at the address its host key is pinned at.
    const { host, port } = Underpost.ssh.fleetTarget('control');
    const failures = [];

    for (const deployId of selectDeployIds({ deployList })) {
      try {
        logger.info('Executing database backup via SSH for', deployId);
        await Underpost.ssh.runRequest({
          action: 'cli',
          args: { argv: ['db', deployId, '--export', '--prune', ...clusterFlag] },
          remote: true,
          host,
          port,
        });
      } catch (err) {
        failures.push({ deployId, error: err.message });
        logger.error(`Error during database backup for ${deployId}`, { error: err.message });
      }
    }

    // One deployment failing does not stop the others; any failure fails the run, so the Job reports it.
    if (failures.length > 0) {
      logger.error('Backup completed with failures', { count: failures.length, failures });
      throw Object.assign(
        new Error(`[backup] ${failures.map(({ deployId }) => deployId).join(', ')} failed: ${failures[0].error}`),
        { expected: true },
      );
    }
    logger.info('Backup completed for all deploy-ids', { deployList });
  };
}

/**
 * Backup API: the scheduled job and the engine.
 * @memberof UnderpostBackup
 */
class UnderpostBackup {
  static API = Object.assign(BackUp, {
    writeBackup,
    listBackups,
    readBackupManifest,
    latestBackup,
    readBackupStream,
    backupStreamReadable,
    verifyBackup,
    recordVerification,
    readVerifications,
    pruneBackups,
    publishBackupMetrics,
  });
}

export default UnderpostBackup;

export { BackUp, UnderpostBackup };
