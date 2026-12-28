/**
 * The catalog of the Core Job runtime: the platform image that runs the allowlisted infrastructure jobs of the cron
 * deploy. The image holds the `underpost` package, its mandatory dependencies and the tools of these jobs: no Builder,
 * no Express or product module, no engine checkout. Each job runs one handler of `UnderpostCron.JOB`.
 * @module src/runtime/core-job/catalog-core-job.js
 */

export default {
  runtime: 'core-job',
  // The deploys of this runtime: the private file names the cron deploy.
  deployList: 'engine-private/deploy/dd.cron',
  entryPoints: ['src/runtime/core-job/job.js'],
  buildTargets: ['runtime-image'],
  nodeVersion: '24.x',
  image: {
    name: 'underpost-core-job',
    directory: 'src/runtime/core-job/image',
    dockerfile: 'src/runtime/core-job/Dockerfile',
  },
  systemTools: [
    {
      name: 'ssh',
      role: 'runtime',
      package: 'openssh-client',
      check: ['ssh', '-V'],
      use: 'the backup job runs `node bin db <deploy-id> --export --prune` on the host node',
    },
  ],
  // Read only, at /app: the deploy lists, and the cron configuration of each deploy.
  inputs: [
    'engine-private/deploy/dd.routes',
    'engine-private/deploy/dd.cron',
    'engine-private/conf/<deploy-id>/conf.cron.json',
  ],
  // The Secrets of the CronJob: no credential is in the image or the manifest.
  secrets: {
    'underpost-cron-env': 'the variables the jobs read (envFrom)',
    'underpost-ssh-key': 'the host key of the backup job, at /etc/underpost/secrets/ssh',
  },
  // The paths a job writes; the root file system stays read only.
  writes: {
    '/var/lib/node_exporter/textfile': 'the job metrics (host path of the node-exporter collector)',
    '/var/lib/underpost': 'the host configuration store of the job latches (UNDERPOST_CONFIG_DIR), kept between runs',
    '/tmp': 'scratch',
  },
  // No job calls the Kubernetes API: the CronJob mounts no service account token.
  cluster: 'none',
  jobs: {
    backup: {
      reads: ['dd.routes'],
      secrets: ['underpost-cron-env', 'underpost-ssh-key'],
      network: 'ssh to the host node',
    },
    dns: {
      reads: ['conf.cron.json'],
      secrets: ['underpost-cron-env'],
      network: 'https: the public address and the DNS provider API',
    },
    vultr: { reads: [], secrets: ['underpost-cron-env'], network: 'https: the Vultr API' },
  },
};
