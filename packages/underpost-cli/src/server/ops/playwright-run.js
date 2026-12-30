/**
 * One Playwright script in the cluster: the script ConfigMap, a fresh `playwright-server` Deployment, the wait for the
 * artifact the script writes, and its copy to the host.
 * @module packages/underpost-cli/src/server/ops/playwright-run.js
 * @namespace PlaywrightRun
 */

import fs from 'fs-extra';
import nodePath from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loggerFactory } from '@underpostnet/runtime/logging';
import { shellArgumentFactory } from '@underpostnet/runtime/process';
import { shellExec, shellSpawn } from '../runtime/process.js';

const logger = loggerFactory(import.meta);

/** Upper bound of a run, from the pod rollout to the artifact copy. */
const PLAYWRIGHT_TIMEOUT_MS = 10 * 60 * 1000;

/** The Deployment that runs the script. */
const PLAYWRIGHT_SERVER = 'playwright-server';

/**
 * Runs a script and copies its artifact to the host. The run resolves only after the host copy exists.
 * @param {object} params
 * @param {string} params.script - The script on the host.
 * @param {string} params.artifactPath - The file the script writes in the pod.
 * @param {string} [params.hostPath] - The host copy; `/tmp/<name>` by default.
 * @param {string} params.namespace
 * @param {string} params.underpostRoot - The root that holds `manifests/deployment/playwright`.
 * @returns {Promise<string>} The host copy.
 * @memberof PlaywrightRun
 */
const runPlaywright = async ({ script, artifactPath, hostPath, namespace, underpostRoot }) => {
  if (!script || !artifactPath) throw new Error('playwright requires a script and an artifact path');
  const target = hostPath || `/tmp/${nodePath.basename(artifactPath)}`;
  const name = PLAYWRIGHT_SERVER;
  const ns = `-n ${shellArgumentFactory(namespace)}`;
  const deadline = Date.now() + PLAYWRIGHT_TIMEOUT_MS;
  const seconds = () => `${Math.max(1, Math.ceil((deadline - Date.now()) / 1000))}s`;

  fs.removeSync(target);
  shellExec(
    `kubectl create configmap playwright-script --from-file=script.js=${shellArgumentFactory(script)} ${ns} --dry-run=client -o yaml | kubectl apply ${ns} -f -`,
  );
  shellExec(`kubectl delete deployment ${name} ${ns} --ignore-not-found --wait=true`);
  shellExec(`kubectl wait --for=delete pod -l app=${name} ${ns} --timeout=${seconds()}`, { silentOnError: true });
  shellExec(`kubectl apply -f ${underpostRoot}/manifests/deployment/playwright/deployment.yaml ${ns}`);
  shellExec(`kubectl wait --for=condition=Available deployment/${name} ${ns} --timeout=${seconds()}`);
  const podName = shellExec(`kubectl get pods -l app=${name} ${ns} -o jsonpath='{.items[0].metadata.name}'`, {
    stdout: true,
    silent: true,
  }).trim();
  if (!podName) throw new Error(`playwright: no ${name} pod in namespace ${namespace}`);

  const logs = shellSpawn(`kubectl logs -f ${shellArgumentFactory(podName)} ${ns}`);
  logs.stdout.pipe(process.stdout);
  try {
    const exists = () =>
      shellExec(
        `kubectl exec ${shellArgumentFactory(podName)} ${ns} -- test -f ${shellArgumentFactory(artifactPath)}`,
        {
          silent: true,
          silentOnError: true,
          disableLog: true,
        },
      ).code === 0;
    while (!exists()) {
      if (Date.now() > deadline)
        throw new Error(`playwright: ${artifactPath} not written in pod ${podName} within the timeout`);
      await delay(1000);
    }
    shellExec(
      `kubectl cp ${shellArgumentFactory(`${namespace}/${podName}:${artifactPath}`)} ${shellArgumentFactory(target)}`,
    );
    if (!fs.existsSync(target)) throw new Error(`playwright: copy of ${artifactPath} not found at ${target}`);
  } finally {
    logs.child.kill();
  }
  logger.info('playwright artifact retrieved', { podName, artifactPath, hostPath: target });
  if (target.endsWith('.png') && (process.env.DISPLAY || process.env.WAYLAND_DISPLAY))
    shellExec(`firefox ${shellArgumentFactory(target)}`, { silentOnError: true });
  return target;
};

export { PLAYWRIGHT_TIMEOUT_MS, runPlaywright };
