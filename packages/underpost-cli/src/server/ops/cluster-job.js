/**
 * A one-off Pod or Job in the cluster: its manifest, its apply and the wait for its status.
 * @module packages/underpost-cli/src/server/ops/cluster-job.js
 * @namespace ClusterJob
 */

import fs from 'fs-extra';
import { shellExec } from '../runtime/process.js';
import Underpost from '../../index.js';

/** The image a job runs when the caller names none. */
const CLUSTER_JOB_IMAGE = 'nvcr.io/nvidia/tensorflow:24.04-tf2-py3';

/** Parses `ip=host1,host2;ip2=host3` into host aliases. */
const hostAliasesFactory = (text = '') =>
  text
    .split(';')
    .filter((entry) => entry.trim())
    .map((entry) => {
      const [ip, hostnames = ''] = entry.split('=');
      return {
        ip: ip.trim(),
        hostnames: hostnames
          .split(',')
          .map((host) => host.trim())
          .filter(Boolean),
      };
    });

/**
 * The manifest of a job. The environment of the container is the host store; `redact` replaces each value.
 * @param {object} params
 * @param {string} params.name - The Pod name.
 * @param {string} params.namespace
 * @param {string[]} params.args - The script lines the command runs.
 * @param {object} [params.spec] - The container options of the `deploy-job` contract.
 * @param {Object<string, string|number>} params.env
 * @param {boolean} [params.redact]
 * @returns {string} The YAML document.
 * @memberof ClusterJob
 */
const clusterJobManifestFactory = ({ name, namespace, args, spec = {}, env, redact = false }) => {
  const image = spec.imageName || CLUSTER_JOB_IMAGE;
  const gpu = /nvidia/.test(image);
  const runtimeClassName = spec.runtimeClassName || (gpu ? 'nvidia' : '');
  const volumeMountPath = spec.volumeMountPath || '';
  const volumeHostPath = spec.volumeHostPath || '';
  const claimName = spec.claimName || '';
  const mount = volumeMountPath && (volumeHostPath || claimName);
  const volumeType =
    (spec.volumeType === 'dev' ? 'FileOrCreate' : spec.volumeType) ||
    (mount && volumeHostPath && fs.existsSync(volumeHostPath) && fs.statSync(volumeHostPath).isDirectory()
      ? 'Directory'
      : 'File');
  const aliases = hostAliasesFactory(spec.hostAliases);
  const labels = (spec.labels ? spec.labels.split(',') : [`app=${name}`])
    .map((pair) => pair.split('='))
    .map(([key, value]) => `    ${key}: ${value}`)
    .join('\n');
  const variables = Object.entries(env)
    .map(([key, value]) => ({ key, value: redact ? '"<redacted>"' : typeof value === 'number' ? value : `"${value}"` }))
    .concat(gpu ? [{ key: 'NVIDIA_VISIBLE_DEVICES', value: 'all' }] : [])
    .map(({ key, value }) => `        - name: ${key}\n          value: ${value}`);
  return [
    `apiVersion: ${spec.apiVersion || 'v1'}`,
    `kind: ${spec.kindType || 'Pod'}`,
    'metadata:',
    `  name: ${name}`,
    `  namespace: ${namespace}`,
    '  labels:',
    labels,
    'spec:',
    `  restartPolicy: ${spec.restartPolicy || 'Never'}`,
    ...(runtimeClassName ? [`  runtimeClassName: ${runtimeClassName}`] : []),
    ...(spec.hostNetwork ? ['  hostNetwork: true'] : []),
    ...(aliases.length
      ? [
          '  hostAliases:',
          ...aliases.map(
            ({ ip, hostnames }) =>
              `  - ip: "${ip}"\n    hostnames:\n${hostnames.map((h) => `    - "${h}"`).join('\n')}`,
          ),
        ]
      : []),
    '  containers:',
    `    - name: ${spec.containerName || `${name}-container`}`,
    `      image: ${image}`,
    `      imagePullPolicy: ${spec.imagePullPolicy || 'IfNotPresent'}`,
    `      tty: ${spec.tty ? 'true' : 'false'}`,
    `      stdin: ${spec.stdin ? 'true' : 'false'}`,
    `      command: ${JSON.stringify(spec.cmd?.length ? spec.cmd : ['/bin/bash', '-c'])}`,
    ...(args.length ? ['      args:', '        - |', ...args.map((arg) => `          ${arg}`)] : []),
    ...(gpu ? ['      resources:', '        limits:', "          nvidia.com/gpu: '1'"] : []),
    ...(variables.length ? ['      env:', ...variables] : []),
    ...(mount
      ? [
          Underpost.deploy.volumeFactory([
            { volumeMountPath, volumeName: `${name}-volume`, volumeHostPath, volumeType, claimName },
          ]).render,
        ]
      : []),
  ].join('\n');
};

/**
 * Replaces the job of a name with a new one and waits for its status. `dryRun` prints the manifest, with each value
 * of its environment redacted, and changes nothing.
 * @param {object} params
 * @param {string} params.name
 * @param {string} params.namespace
 * @param {string[]} params.args
 * @param {object} [params.spec] - The container options.
 * @param {{status?: string, kindType?: string, deltaMs?: number, maxAttempts?: number}} [params.monitor]
 * @param {boolean} [params.logs] - Follows the logs once the status is reached.
 * @param {boolean} [params.dryRun]
 * @returns {Promise<{name: string, namespace: string, ready: boolean, dryRun: boolean}>}
 * @memberof ClusterJob
 */
const runClusterJob = async ({ name, namespace, args, spec = {}, monitor = {}, logs = false, dryRun = false }) => {
  const env = Underpost.host.store.list();
  console.log(clusterJobManifestFactory({ name, namespace, args, spec, env, redact: true }));
  if (dryRun) return { name, namespace, ready: false, dryRun: true };
  shellExec(`kubectl delete pod ${name} -n ${namespace} --ignore-not-found`);
  shellExec(`kubectl apply -f - <<'EOF'\n${clusterJobManifestFactory({ name, namespace, args, spec, env })}\nEOF`, {
    disableLog: true,
  });
  const ready = await Underpost.test.statusMonitor(
    name,
    monitor.status || 'Running',
    monitor.kindType || 'pods',
    monitor.deltaMs || 1000,
    monitor.maxAttempts || 600,
  );
  if (ready && logs) shellExec(`kubectl logs -f ${name} -n ${namespace}`, { async: true });
  return { name, namespace, ready: Boolean(ready), dryRun: false };
};

export { CLUSTER_JOB_IMAGE, clusterJobManifestFactory, hostAliasesFactory, runClusterJob };
