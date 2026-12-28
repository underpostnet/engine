/**
 * CRI (Container Runtime Interface) endpoint resolution shared by every layer
 * that shells out to `crictl`: the cluster CLI, image management, and the
 * database bootstraps. Lives under `src/server` so the db layer can import it
 * without depending on the CLI god-object.
 * @module packages/underpost-cli/src/server/ops/cri.js
 * @namespace CriEndpoint
 */

import { shellArgumentFactory } from '@underpostnet/runtime/process';
import { shellExec } from '../runtime/process.js';

const CRIO_SOCKET_PATH = '/var/run/crio/crio.sock';

/**
 * @constant CRICTL_PRIVILEGE
 * @description The `privileged` reason of a {@link crictlCommandFactory} command: the socket belongs to root.
 * @memberof CriEndpoint
 */
const CRICTL_PRIVILEGE = 'runs crictl against the root-owned socket of the container runtime';

/**
 * @constant CRI_SOCKETS
 * @description The CRI endpoints this platform ever targets.
 * @memberof CriEndpoint
 */
const CRI_SOCKETS = {
  crio: `unix://${CRIO_SOCKET_PATH}`,
  containerd: 'unix:///run/containerd/containerd.sock',
  k3s: 'unix:///run/k3s/containerd/containerd.sock',
};

/**
 * @method resolveCriSocket
 * @description Resolves the CRI endpoint a `crictl` or `kubeadm` call should
 * target. K3s runs its own embedded containerd; a kubeadm host uses CRI-O only
 * while that socket actually exists, otherwise the host-level containerd.
 *
 * Detection is by socket presence, never by configuration, so a host whose
 * CRI-O install was removed or stopped still resolves to a runtime that answers.
 * @param {object} [options] - Resolution inputs.
 * @param {boolean} [options.k3s=false] - Whether the cluster is K3s-based.
 * @param {string} [options.criSocket] - Explicit endpoint override (highest precedence).
 * @param {(command:string)=>string} [options.run] - Wraps the probe to run it on another node.
 * @returns {string} CRI endpoint URI.
 * @memberof CriEndpoint
 */
const resolveCriSocket = (options = {}) => {
  if (options?.criSocket) return options.criSocket;
  if (options?.k3s) return CRI_SOCKETS.k3s;
  const run = options?.run ?? ((command) => command);
  const runtime = shellExec(run(`test -S ${CRIO_SOCKET_PATH} && echo crio || echo containerd`), {
    stdout: true,
    silent: true,
  }).trim();
  return runtime === 'crio' ? CRI_SOCKETS.crio : CRI_SOCKETS.containerd;
};

/**
 * @method crictlCommandFactory
 * @description Builds a `crictl` invocation pinned to the live CRI endpoint.
 *
 * Both `--runtime-endpoint` and `--image-endpoint` are passed. crictl resolves
 * the two independently, and `run install-crio` writes both into
 * `/etc/crictl.yaml` pointing at CRI-O; overriding only the runtime leaves image
 * operations (`pull`, `rmi`, `images`) validating a `crio.sock` that no longer
 * exists, which fails with "validate CRI v1 image API for endpoint".
 *
 * The command runs with `privileged: CRICTL_PRIVILEGE`. crictl is not on the secure_path of sudo, hence the
 * explicit PATH.
 * @param {string} args - crictl subcommand and arguments (e.g. `pull mongo:latest`).
 * @param {object} [options] - Forwarded to {@link CriEndpoint.resolveCriSocket}.
 * @param {string} [options.timeout] - The limit of one runtime call, such as `10m`; `/etc/crictl.yaml` gives the default.
 * @returns {string} Full shell command.
 * @memberof CriEndpoint
 */
const crictlCommandFactory = (args, options = {}) => {
  const socket = shellArgumentFactory(resolveCriSocket(options));
  const timeout = options.timeout ? `--timeout ${options.timeout} ` : '';
  return `env PATH="$PATH:/usr/local/bin:/usr/bin" crictl --runtime-endpoint ${socket} --image-endpoint ${socket} ${timeout}${args}`;
};

/**
 * The argument vector of a crictl call against the CRI socket: no shell reads it.
 * @param {string[]} args
 * @param {object} [options] - As for {@link resolveCriSocket}.
 * @returns {string[]}
 */
const crictlArgvFactory = (args, options = {}) => {
  const socket = resolveCriSocket(options);
  return ['crictl', '--runtime-endpoint', socket, '--image-endpoint', socket, ...args];
};

/**
 * The argument vector that imports an image archive file into the store a CRI reads. CRI-O reads root Podman's
 * storage; containerd keeps the digests of the archive.
 * @param {string} criSocket - One of {@link CRI_SOCKETS}.
 * @param {string} archive - A file, or `-` for stdin (containerd and k3s).
 * @param {string} [repository] - The repository of the one image of the archive. containerd then names the image
 *   `<repository>@<manifest digest>` too: a CRI resolves exact names only. The transfer service of `ctr` names the
 *   digest of the archive index, so the import is `--local`.
 * @returns {string[]}
 */
const imageImportArgvFactory = (criSocket, archive, repository = '') => {
  if (criSocket === CRI_SOCKETS.crio) return ['podman', 'load', '-i', archive];
  if (criSocket === CRI_SOCKETS.k3s) return ['k3s', 'ctr', 'images', 'import', archive];
  const named = repository ? ['--local', '--base-name', repository] : [];
  return ['ctr', '-n', 'k8s.io', 'images', 'import', ...named, '--digests', archive];
};

export {
  CRI_SOCKETS,
  CRICTL_PRIVILEGE,
  resolveCriSocket,
  crictlArgvFactory,
  crictlCommandFactory,
  imageImportArgvFactory,
};
