/**
 * The Secrets of the operational CronJobs: the manifests mount them and the namespace resources list them. It imports
 * nothing, so both read it whatever module loads first.
 * @module packages/underpost-cli/src/server/ops/cron-secrets.js
 * @namespace UnderpostCronSecrets
 */

/** The configuration the job bodies read from their environment: the keys of the `cron` scope. */
const cronEnvSecretName = 'underpost-cron-env';

/**
 * The jobs that send executor requests. Each projects the login key of its own binding from its own Secret, so one
 * job never signs as another. The operator creates the Secret from the key file; no repository holds it.
 * @constant
 * @memberof UnderpostCronSecrets
 */
const SSH_CRON_JOBS = Object.freeze(['backup', 'vultr']);

/** The Secret of the login key of one job of {@link SSH_CRON_JOBS}. */
const cronSshSecretNameFactory = (job) => `underpost-cron-${job}-ssh-key`;

export { SSH_CRON_JOBS, cronEnvSecretName, cronSshSecretNameFactory };
