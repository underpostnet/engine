/**
 * The parts of a workload pod: its uid, a short-lived token of its ServiceAccount for the policy audience, and the
 * trust files of its host, read-only. The authorization verifies the token against the pinned keys of the policy; the
 * pod holds no Kubernetes API token.
 * @module packages/underpost-cli/src/server/auth/workload-pod.js
 * @namespace WorkloadPod
 */

import nodePath from 'node:path';
import { shellArgumentFactory } from '@underpostnet/runtime/process';
import { shellExec } from '../runtime/process.js';
import { WORKLOAD_IDENTITY_PATH, WORKLOAD_TOKEN_PATH, authPaths, signedPolicyFiles } from './auth-paths.js';
import { WORKLOAD_AUDIENCE } from './workload-identity.js';

/** The trust files of this host that root copies for the pods. */
const WORKLOAD_TRUST_PATH = '/opt/underpost-workload-trust';

/** The shortest lifetime Kubernetes issues for a projected ServiceAccount token. */
const WORKLOAD_TOKEN_SECONDS = 600;

const VOLUMES = Object.freeze({
  identity: 'underpost-workload-identity',
  token: 'underpost-workload-token',
  trust: 'underpost-workload-trust',
});

/**
 * The trust files at their auth paths for an engine root: the trust anchor, the applied policy state and the signed
 * policy pair. WORKLOAD_TRUST_PATH holds each under its file name.
 */
const trustFilesOf = (engineRoot) => {
  const paths = authPaths({ engineRoot });
  return [paths.trustAnchor, paths.applied, ...signedPolicyFiles(paths)];
};

/**
 * The trust files a workload pod mounts inside its engine root, relative to that root: the mount points a refresh of
 * the engine keeps.
 * @param {string} engineRoot - The engine root inside the pod.
 * @returns {string[]}
 * @memberof WorkloadPod
 */
const engineTrustMountPoints = (engineRoot) =>
  trustFilesOf(engineRoot)
    .filter((path) => path.startsWith(`${engineRoot}/`))
    .map((path) => path.slice(engineRoot.length));

const yamlAt = (indent, lines) => lines.map((line) => `${' '.repeat(indent)}${line}\n`).join('');

/**
 * The volume mounts of a workload container: its uid, its token and every trust file, at the auth paths of the engine
 * the pod runs. The trust files come from one copy only, so the policy never differs from the applied state.
 * @param {number} indent
 * @param {string} engineRoot - The engine root inside the pod.
 * @returns {string} YAML list items, each line ending with a newline.
 * @memberof WorkloadPod
 */
const workloadMountsYaml = (indent, engineRoot) =>
  yamlAt(indent, [
    `- mountPath: ${WORKLOAD_IDENTITY_PATH}`,
    `  name: ${VOLUMES.identity}`,
    '  readOnly: true',
    `- mountPath: ${nodePath.dirname(WORKLOAD_TOKEN_PATH)}`,
    `  name: ${VOLUMES.token}`,
    '  readOnly: true',
    ...trustFilesOf(engineRoot).flatMap((path) => [
      `- mountPath: ${path}`,
      `  name: ${VOLUMES.trust}`,
      `  subPath: ${nodePath.basename(path)}`,
      '  readOnly: true',
    ]),
  ]);

/**
 * The volumes of a workload pod: the downward API uid, the projected token and the trust directory of the host.
 * @param {number} indent
 * @returns {string} YAML list items, each line ending with a newline.
 * @memberof WorkloadPod
 */
const workloadVolumesYaml = (indent) =>
  yamlAt(indent, [
    '# The uid of this pod: the authorization binds the workload token to it.',
    '- downwardAPI:',
    '    items:',
    '      - path: uid',
    '        fieldRef:',
    '          fieldPath: metadata.uid',
    `  name: ${VOLUMES.identity}`,
    '# The workload identity: a short-lived token of this ServiceAccount for the policy audience.',
    '- projected:',
    '    sources:',
    '      - serviceAccountToken:',
    `          audience: ${WORKLOAD_AUDIENCE}`,
    `          expirationSeconds: ${WORKLOAD_TOKEN_SECONDS}`,
    `          path: ${nodePath.basename(WORKLOAD_TOKEN_PATH)}`,
    `  name: ${VOLUMES.token}`,
    '- hostPath:',
    `    path: ${WORKLOAD_TRUST_PATH}`,
    '    type: Directory',
    `  name: ${VOLUMES.trust}`,
  ]);

/**
 * Copies the trust files of this host and of the checkout of the working directory for the workload pods, in one
 * step. A missing file stays absent, so the policy check of a pod names it.
 * @memberof WorkloadPod
 */
const syncWorkloadTrust = () => {
  const copies = trustFilesOf().map((path) => {
    const [from, to] = [path, `${WORKLOAD_TRUST_PATH}/${nodePath.basename(path)}`].map(shellArgumentFactory);
    return `rm -f ${to} && { [ ! -f ${from} ] || install -m 0644 ${from} ${to}; }`;
  });
  shellExec(`install -d -m 0755 ${shellArgumentFactory(WORKLOAD_TRUST_PATH)} && ${copies.join(' && ')}`, {
    privileged: 'copies the trust anchor, the applied policy state and the signed policy the workload pods read',
  });
};

export {
  WORKLOAD_TOKEN_SECONDS,
  WORKLOAD_TRUST_PATH,
  engineTrustMountPoints,
  syncWorkloadTrust,
  workloadMountsYaml,
  workloadVolumesYaml,
};
