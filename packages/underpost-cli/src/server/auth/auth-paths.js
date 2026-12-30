/**
 * The files of the auth domain. The trust anchor, the authority key link, the applied state, the executor, the request
 * records and the delegations are system files that only root writes, so a user account cannot replace the trust it
 * is checked against. Sessions, key links, the release signers and the decision journal belong to the effective Unix
 * account of the process: under `sudo` they are root's, because root is the actor.
 * @module packages/underpost-cli/src/server/auth/auth-paths.js
 * @namespace AuthPaths
 */

import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { discoverWorkspaceRoot } from '../runtime/environment.js';

/** The policy file, relative to the engine root. */
const POLICY_PATH = 'engine-private/deploy/conf.identity.json';

const SYSTEM_CONFIG = '/etc/underpost/auth';
const SYSTEM_STATE = '/var/lib/underpost/auth';
const SYSTEM_RUN = '/run/underpost/auth';

/** The root-owned executor: the forced command of every service key and the one sudo rule of a service account. */
const EXECUTOR_PATH = '/usr/local/libexec/underpost/exec';

/** The program directories of the executor and of its children, each root-owned. The MAAS CLI is a snap. */
const EXECUTOR_SEARCH_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/var/lib/snapd/snap/bin';

/** The downward API directory of a workload pod: the file `uid`, the uid of the pod the kubelet writes. */
const WORKLOAD_IDENTITY_PATH = '/etc/underpost/workload';

/** The projected ServiceAccount token of a workload pod, of the Underpost audience. */
const WORKLOAD_TOKEN_PATH = '/var/run/secrets/underpost/token';

/** The directory of the dedicated master key: root's SSH directory of the root workstation. */
const AUTHORITY_KEY_DIRECTORY = '/root/.ssh';

/** The marker files a container runtime or a pod puts in a container; only root creates them on a host. */
const CONTAINER_MARKERS = Object.freeze([
  '/.dockerenv',
  '/run/.containerenv',
  '/run/systemd/container',
  '/var/run/secrets/kubernetes.io/serviceaccount/namespace',
  nodePath.join(WORKLOAD_IDENTITY_PATH, 'uid'),
  WORKLOAD_TOKEN_PATH,
]);

/** The cgroup names of the container runtimes. */
const CONTAINER_CGROUP = /\b(kubepods|docker|libpod|containerd|crio|lxc)\b/;

/** A root file system of an overlay: the layer stack of a container image. */
const OVERLAY_ROOT = /^\S+ \S+ \S+ \S+ \/ .* - overlay /m;

/** An XDG base directory of the effective account; the variable applies only outside `sudo`. */
const userRoot = (key, fallback) => {
  const base = `${process.env[key] ?? ''}`.trim();
  const inherited = Boolean(process.env.SUDO_USER) && process.getuid() === 0;
  return nodePath.join(
    !inherited && nodePath.isAbsolute(base) ? base : nodePath.join(os.userInfo().homedir, fallback),
    'underpost',
    'auth',
  );
};

/**
 * The paths of the auth domain. The policy is the one of the workspace that holds the working directory, so a command
 * that runs in a subdirectory, such as `push` of a nested checkout, reads the same policy.
 * @param {{engineRoot?: string}} [params] - Default: the nearest workspace root at or above the working directory.
 * @returns {{policy: string, trustAnchor: string, master: string, applied: string, executor: string, requests: string,
 *   delegations: string, deploymentSet: string, profiles: string, current: string, credentials: string,
 *   releaseSigners: string, decisions: string, knownHosts: string, machineId: string}}
 * @memberof AuthPaths
 */
const authPaths = ({ engineRoot = discoverWorkspaceRoot(process.cwd()) || process.cwd() } = {}) => {
  const config = userRoot('XDG_CONFIG_HOME', '.config');
  const state = userRoot('XDG_STATE_HOME', '.local/state');
  return {
    policy: nodePath.resolve(engineRoot, POLICY_PATH),
    trustAnchor: nodePath.join(SYSTEM_CONFIG, 'trust_anchor'),
    master: nodePath.join(SYSTEM_CONFIG, 'master.json'),
    applied: nodePath.join(SYSTEM_STATE, 'applied.json'),
    executor: EXECUTOR_PATH,
    requests: nodePath.join(SYSTEM_STATE, 'requests'),
    delegations: nodePath.join(SYSTEM_RUN, 'delegations'),
    deploymentSet: nodePath.join(SYSTEM_STATE, 'deployment-set.json'),
    profiles: nodePath.join(config, 'profiles'),
    current: nodePath.join(config, 'current'),
    credentials: nodePath.join(config, 'credentials.json'),
    releaseSigners: nodePath.join(state, 'release_signers'),
    decisions: nodePath.join(state, 'decisions.jsonl'),
    knownHosts: nodePath.join(state, 'known_hosts'),
    machineId: '/etc/machine-id',
    authorityKeys: AUTHORITY_KEY_DIRECTORY,
  };
};

/**
 * The signed policy: the policy file and the SSH signature beside it. A reader needs both, so they move as one pair.
 * @param {{policy: string}} paths - The paths of {@link authPaths}.
 * @returns {[string, string]} The policy, then its signature.
 * @memberof AuthPaths
 */
const signedPolicyFiles = ({ policy }) => [policy, `${policy}.sig`];

const systemOwner = () => 0;

const readHostFile = (path) => {
  try {
    return fs.readFileSync(path, 'utf8');
  } catch {
    return '';
  }
};

/**
 * What this process sees of its host: the evidence of a container (a marker file, a container cgroup, `container=`
 * in the environment of PID 1, readable by root only, or an overlay root), the name of PID 1, and the workload token
 * and pod uid of a workload pod, '' when absent. The token is verified against the policy, never trusted here.
 * @returns {{container: string[], init: string, workload: {token: string, podUid: string}}}
 * @memberof AuthPaths
 */
const hostEvidence = () => {
  const workload = {
    token: readHostFile(WORKLOAD_TOKEN_PATH).trim(),
    podUid: readHostFile(nodePath.join(WORKLOAD_IDENTITY_PATH, 'uid')).trim(),
  };
  return {
    container: [
      ...CONTAINER_MARKERS.filter((marker) => fs.existsSync(marker)),
      ...(CONTAINER_CGROUP.test(readHostFile('/proc/self/cgroup')) ? ['/proc/self/cgroup'] : []),
      ...(readHostFile('/proc/1/environ')
        .split('\0')
        .some((entry) => entry.startsWith('container='))
        ? ['/proc/1/environ']
        : []),
      ...(OVERLAY_ROOT.test(readHostFile('/proc/self/mountinfo')) ? ['/proc/self/mountinfo'] : []),
    ],
    init: readHostFile('/proc/1/comm').trim(),
    workload,
  };
};

export {
  EXECUTOR_PATH,
  EXECUTOR_SEARCH_PATH,
  WORKLOAD_IDENTITY_PATH,
  WORKLOAD_TOKEN_PATH,
  authPaths,
  hostEvidence,
  signedPolicyFiles,
  systemOwner,
};
