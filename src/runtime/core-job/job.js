/**
 * The entry of the Core Job image: `job.js <job> [<deploy-list>] [--dry-run] [--cluster kind|k3s|kubeadm]`. It decides
 * one job of its catalog as the CLI decides `cron`, then runs it through the Core API, with no shell and no other
 * option of the CLI: any other argument is refused.
 * @module src/runtime/core-job/job.js
 */

import { pathToFileURL } from 'node:url';
import catalog from './catalog-core-job.js';

const DEPLOY_LIST = /^(dd-[a-z0-9-]+(,dd-[a-z0-9-]+)*)?$/;
const CLUSTERS = Object.freeze(['kind', 'k3s', 'kubeadm']);

const refusal = (message) => Object.assign(new Error(`[core-job] ${message}`), { expected: true });

/**
 * The job request of an argument vector.
 * @param {string[]} argv - The arguments after the entry.
 * @param {object} [jobs] - The allowlist; the catalog jobs otherwise.
 * @returns {{job: string, deployList: string, options: object}} An empty `deployList` takes the deployments of the job.
 * @throws {Error} On a job outside the allowlist, an invalid deploy list or any other argument.
 */
const jobRequestOf = (argv, jobs = catalog.jobs) => {
  const rest = [...argv];
  const options = {};
  const positional = [];
  while (rest.length > 0) {
    const argument = rest.shift();
    if (argument === '--dry-run') options.dryRun = true;
    else if (argument === '--cluster') {
      const cluster = rest.shift();
      if (!CLUSTERS.includes(cluster)) throw refusal(`--cluster takes ${CLUSTERS.join(', ')}`);
      options[cluster] = true;
    } else if (argument.startsWith('-')) throw refusal(`${argument} is not an option of a job`);
    else positional.push(argument);
  }
  const [job, deployList = '', ...extra] = positional;
  if (extra.length > 0) throw refusal(`unexpected arguments: ${extra.join(' ')}`);
  if (!Object.hasOwn(jobs, job ?? ''))
    throw refusal(`"${job ?? ''}" is not a job: use ${Object.keys(jobs).join(', ')}`);
  if (!DEPLOY_LIST.test(deployList)) throw refusal(`"${deployList}" is not a deploy list`);
  return { job, deployList, options };
};

const main = async () => {
  const { job, deployList, options } = jobRequestOf(process.argv.slice(2));
  const { default: Underpost } = await import('underpost');
  Underpost.auth.authorizeProcess({ path: 'cron', args: [deployList, job], options });
  await Underpost.cron.callback(deployList, job, options);
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().then(
    () => process.exit(0),
    (error) => {
      console.error(error.expected ? error.message : error);
      process.exit(error.expected ? 2 : 1);
    },
  );

export { jobRequestOf };
