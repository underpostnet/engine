/**
 * Image management module for pull, build, creation of docker images and loading them into Kubernetes clusters
 * @module packages/underpost-cli/src/cli/image.js
 * @namespace UnderpostImage
 */

import fs from 'fs-extra';
import os from 'os';
import nodePath from 'path';
import crypto from 'crypto';
import { loggerFactory } from '@underpostnet/runtime/logging';
import Underpost from '../index.js';
import { shellArgumentFactory } from '@underpostnet/runtime/process';
import { runCommandSync, shellExec } from '../server/runtime/process.js';
import {
  CRI_SOCKETS,
  CRICTL_PRIVILEGE,
  crictlCommandFactory,
  imageImportArgvFactory,
  resolveCriSocket,
} from '../server/ops/cri.js';
import { assertSourceRevision } from '@underpostnet/runtime/release';
import { RELEASE_ID } from '../server/release/private-release-manifest.js';
import {
  parseRetention,
  releaseIdsOfImages,
  retentionArgument,
  storeRetention,
} from '../server/release/release-retention.js';
import { machineCommand } from '../server/hypervisor/lxd-provider.js';
import { hostedMachinesOf } from '../server/hypervisor/topology.js';
import { stageCliPackage } from '../server/build/package.js';
import { parseList } from '../server/ops/cron.js';
import { principalTypeOf } from '../server/auth/policy.js';
import { listPrinter, rowsInState } from '../server/runtime/list-output.js';
import { sizeText } from '../server/runtime/progress.js';
import { readNodeIdentity } from './wireguard.js';

const logger = loggerFactory(import.meta);
const refusal = (message) => Object.assign(new Error(`[image] ${message}`), { expected: true });

/** The limit of one removal: a runtime deletes the layers of a large image before it answers. */
const IMAGE_REMOVE_TIMEOUT = '10m';

/** The columns of an image list. */
const IMAGE_COLUMNS = Object.freeze({
  node: 'NODE',
  image: 'IMAGE',
  tag: 'TAG',
  id: 'ID',
  size: 'SIZE',
  state: 'STATE',
  pods: 'PODS',
});

/** The columns of a prune report. */
const PRUNE_COLUMNS = Object.freeze({
  node: 'NODE',
  image: 'IMAGE',
  tag: 'TAG',
  id: 'ID',
  size: 'SIZE',
  result: 'RESULT',
  reason: 'REASON',
});

/** What both image lists give besides their columns. */
const IMAGE_OUTPUT = Object.freeze({ fields: ['digest'], format: { size: sizeText } });

/** The base images every project build starts from. */
const BASELINE_IMAGES = ['rockylinux/rockylinux:9'];

/**
 * The registry-qualified name of an image reference: a short name resolves on Docker Hub.
 * @param {string} image - The image as a Dockerfile writes it.
 * @returns {string}
 */
const qualifiedImageName = (image) => {
  const segments = image.split('/');
  const hasRegistry = segments.length > 1 && /[.:]|^localhost$/.test(segments[0]);
  return hasRegistry ? image : `docker.io/${segments.length > 1 ? image : `library/${image}`}`;
};

/**
 * The base images of a Dockerfile, as it writes them: no build stage, no `scratch`, no `$` reference.
 * @param {string} dockerfile - The Dockerfile text.
 * @returns {string[]}
 */
const dockerfileBaseImages = (dockerfile) => {
  const stages = new Set();
  const images = new Set();
  for (const line of dockerfile.split('\n')) {
    const match = line.match(/^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i);
    if (!match) continue;
    const [, image, stage] = match;
    if (!stages.has(image.toLowerCase()) && image !== 'scratch' && !image.includes('$')) images.add(image);
    if (stage) stages.add(stage.toLowerCase());
  }
  return [...images];
};

/** Why a host-built image is copied into a node runtime with root. */
const IMAGE_LOAD_PRIVILEGE = 'copies an image archive into the store of a node runtime';

/** The node an image operation on a kind cluster acts on when none is named. */
const DEFAULT_KIND_NODE = 'kind-worker';

/**
 * The command that imports an image archive into the store a CRI reads; `-` reads it from stdin. CRI-O
 * reads root Podman's storage, and containerd keeps the digests of the archive.
 * @param {string} criSocket - One of {@link CRI_SOCKETS}.
 * @param {string} [archive='-']
 * @returns {string}
 */
const imageImportCommandFactory = (criSocket, archive = '-') => {
  if (criSocket === CRI_SOCKETS.crio && archive === '-') return 'podman load';
  const argv = imageImportArgvFactory(criSocket, archive);
  return [...argv.slice(0, -1), archive === '-' ? '-' : shellArgumentFactory(archive)].join(' ');
};

/**
 * Loads an image archive into a kubeadm node's runtime.
 * @param {string} tarFile
 */
const kubeadmImport = (tarFile) => shellExec(`sudo ${imageImportCommandFactory(resolveCriSocket(), tarFile)}`);

/**
 * The last path segment of an image repository: `localhost/cyberia-server:tag` gives `cyberia-server`.
 * @param {string} reference
 * @returns {string}
 */
const repositoryNameFactory = (reference) =>
  `${reference || ''}`
    .replace(/@sha256:[0-9a-f]+$/, '')
    .replace(/:[^/:]+$/, '')
    .split('/')
    .pop();

/**
 * The container runtime of this host: it reads the store a build here writes.
 * @param {{k3s?:boolean}} [cluster]
 * @returns {{node:string, local:boolean, run:(command:string)=>string, criSocket:string}}
 */
const hostRuntimeFactory = ({ k3s = false } = {}) => ({
  node: os.hostname(),
  local: true,
  run: (command) => command,
  criSocket: resolveCriSocket({ k3s }),
});

/** A shell command that a hypervisor runs in one of its VMs. */
const machineShellCommand = (vm, command) => {
  const { argv, env } = machineCommand(vm, ['sh', '-c', command]);
  return ['env', `PATH=${env.PATH}`, ...argv].map(shellArgumentFactory).join(' ');
};

/**
 * How this host drives the container runtime of a Kubernetes node: in a kind node container, or through
 * the node identity of `deploy/nodes`, here or on its peer over SSH. The hypervisor of a VM drives its K3s. A service
 * key opens no shell: its node carries `signed`, the connection that takes signed CLI requests only.
 * @param {string} node - A Kubernetes node name.
 * @param {{kind?:boolean, k3s?:boolean, sshKeyPath?:string}} [cluster] - `sshKeyPath` replaces the key of the peer.
 * @returns {{node:string, local:boolean, run?:(command:string)=>string, criSocket?:string, signed?:object}}
 */
const nodeRuntimeFactory = (node, { kind = false, k3s = false, sshKeyPath = '' } = {}) => {
  if (kind)
    return {
      node,
      local: false,
      run: (command) => `docker exec -i ${shellArgumentFactory(node)} sh -c ${shellArgumentFactory(command)}`,
      criSocket: CRI_SOCKETS.containerd,
    };
  const target = Underpost.event.kubernetesNodeTarget(node, { vms: true });
  const here = target.via === 'local';
  if (here && !target.vm) return { ...hostRuntimeFactory({ k3s }), node };
  if (!here && !sshKeyPath && target.principalId && principalTypeOf(target.principalId) === 'service')
    return { node, local: false, signed: target };
  const onHost = (command) =>
    here ? command : Underpost.ssh.rootSshCommandFactory({ ...target, keyPath: sshKeyPath || target.keyPath }, command);
  if (target.vm) {
    const run = (command) => onHost(machineShellCommand(target.vm, command));
    return { node, local: false, run, criSocket: CRI_SOCKETS.k3s };
  }
  return { node, local: false, run: onHost, criSocket: resolveCriSocket({ k3s, run: onHost }) };
};

/**
 * The node runtimes an image operation acts on: those of the nodes that `nodes` and `deployId` select
 * (`UnderpostNamespace.selectNodes`), else the default nodes of the cluster: {@link DEFAULT_KIND_NODE} for kind, the VMs
 * of this host for K3s on a hypervisor, and this host otherwise.
 * @param {{nodes?:string|string[], deployId?:string, dev?:boolean, kind?:boolean, k3s?:boolean,
 *   sshKeyPath?:string}} [selection]
 * @returns {Array<ReturnType<typeof nodeRuntimeFactory>>}
 */
const nodeRuntimesFactory = ({ nodes, deployId, dev, kind = false, k3s = false, sshKeyPath = '' } = {}) => {
  const selected = Underpost.namespace.selectNodes({ nodes, deployId, dev });
  const hosted = k3s && !selected.length ? hostedMachinesOf(readNodeIdentity().nodeName) : [];
  const names = [selected, kind ? [DEFAULT_KIND_NODE] : [], hosted].find(({ length }) => length) ?? [];
  return names.length
    ? names.map((node) => nodeRuntimeFactory(node, { kind, k3s, sshKeyPath }))
    : [hostRuntimeFactory({ k3s })];
};

/** The node runtimes of a selection, for an operation that needs a shell on each node. */
const shellRuntimesFactory = (selection) => {
  const runtimes = nodeRuntimesFactory(selection);
  const signed = runtimes.filter((runtime) => runtime.signed).map(({ node }) => node);
  if (signed.length)
    throw refusal(
      `the key of ${signed.join(', ')} takes signed requests only, and this operation needs a shell there: give ` +
        "--ssh-key-path, or run it on the node with node bin wireguard --nodes <node> --cmd 'image ...'",
    );
  return runtimes;
};

/**
 * Runs `crictl` against the CRI of a node runtime.
 * @param {{run:(command:string)=>string, criSocket:string}} runtime
 * @param {string} args
 * @param {object} [options] - Forwarded to `shellExec`.
 * @returns {*} The `shellExec` result.
 */
const crictl = ({ run, criSocket }, args, { timeout, ...options } = {}) =>
  shellExec(run(crictlCommandFactory(args, { criSocket, timeout })), { privileged: CRICTL_PRIVILEGE, ...options });

/** An image id without its algorithm, as a container names it under any runtime. */
const bareId = (id) => `${id ?? ''}`.replace(/^sha256:/, '');

/**
 * The images a node runtime holds, one row for each tag, with the pods whose containers use them.
 * @param {{node:string, run:(command:string)=>string, criSocket:string}} runtime
 * @returns {Array<{node: string, image: string, tag: string, id: string, size: number, state: string, pods: string[],
 *   digest: string}>} `state`: `active` when a container uses the image, running or not; `pinned` when the runtime
 *   itself needs it; else `inactive`.
 * @throws {Error} When a container uses an image the list does not hold: then no state is sure.
 */
const runtimeImages = (runtime) => {
  const read = (args) =>
    JSON.parse(crictl(runtime, `${args} -o json`, { stdout: true, silent: true, disableLog: true }));
  // The images first: a container that starts between the two reads is never missed.
  const { images = [] } = read('images');
  const { containers = [] } = read('ps -a');
  const imageOf = new Map(
    images.flatMap((image) =>
      [bareId(image.id), ...(image.repoTags ?? []), ...(image.repoDigests ?? [])].map((name) => [name, image]),
    ),
  );
  const podsOf = new Map();
  for (const { image, imageId, imageRef, labels = {} } of containers) {
    const pod = [labels['io.kubernetes.pod.namespace'], labels['io.kubernetes.pod.name']].filter(Boolean).join('/');
    const used = [imageId, imageRef, image?.image].map((name) => imageOf.get(bareId(name))).find(Boolean);
    if (!used)
      throw refusal(`${runtime.node}: ${pod || 'a container'} uses ${imageRef || image?.image}, which is not listed`);
    podsOf.set(used, [...new Set([...(podsOf.get(used) ?? []), ...(pod ? [pod] : [])])]);
  }
  return images.flatMap((entry) => {
    const { id, repoTags = [], repoDigests = [], size = 0, pinned = false } = entry;
    const [repository = '', digest = ''] = (repoDigests[0] ?? '').split('@');
    const names = repoTags.length ? repoTags : [repository];
    return names.map((name) => {
      const [, image, tag = ''] = name.match(/^(.*?)(?::([^:/]+))?$/);
      return {
        node: runtime.node,
        image,
        tag,
        id: bareId(id).slice(0, 13),
        size: Number(size),
        state: podsOf.has(entry) ? 'active' : pinned ? 'pinned' : 'inactive',
        pods: podsOf.get(entry) ?? [],
        digest,
      };
    });
  });
};

/**
 * Runs one `image` operation on a node as a signed CLI request and reads the rows it prints; its progress stays on
 * stderr. A prune with a failed removal exits 1 and still prints its rows.
 * @param {{node: string, signed: object}} runtime
 * @param {string[]} argv - The options of the operation.
 * @returns {Promise<object[]>}
 */
const signedRows = async ({ node, signed: { host, user, vm } }, argv) => {
  const stdout = await Underpost.ssh
    .runRequest({
      action: 'cli',
      args: { argv: ['image', ...argv, ...(vm ? ['--nodes', vm] : []), '--json'] },
      remote: true,
      host,
      user,
      silent: 'stdout',
    })
    .catch((error) => {
      if (error.stdout?.trim()) return error.stdout;
      throw error;
    });
  try {
    return JSON.parse(stdout).map((row) => ({ ...row, node }));
  } catch {
    throw refusal(`${node} printed no rows: sync this CLI to it with node bin wireguard --sync`);
  }
};

/**
 * The rows of one `image` operation on each node of a selection, at once: from its runtime here, or from the same
 * operation on a node that takes signed requests.
 * @param {object} selection - The node selection of {@link nodeRuntimesFactory}.
 * @param {string[]} argv - The options of the operation, for a signed request.
 * @param {(runtime: object) => object[]} rowsOf
 * @returns {Promise<object[]>}
 */
const nodeRows = async (selection, argv, rowsOf) =>
  (
    await Promise.all(
      nodeRuntimesFactory(selection).map((runtime) => (runtime.signed ? signedRows(runtime, argv) : rowsOf(runtime))),
    )
  ).flat();

/** The pods that did not end: a finished Job keeps its pod until its time to live. */
const UNFINISHED_PODS = '--field-selector=status.phase!=Succeeded,status.phase!=Failed';

/**
 * The images the pod specifications name, init containers included: one row for each image of each pod.
 * @param {string} [namespace] - Every namespace by default.
 * @param {{unfinished?: boolean}} [options] - `unfinished`: leave out the pods that ended.
 * @returns {Array<{node: string, pod: string, image: string}>}
 */
const podImages = (namespace, { unfinished = false } = {}) =>
  shellExec(
    `kubectl get pods ${namespace ? `--namespace ${shellArgumentFactory(namespace)}` : '--all-namespaces'} ` +
      (unfinished ? `${UNFINISHED_PODS} ` : '') +
      `-o=jsonpath='{range .items[*]}{.metadata.namespace}{"/"}{.metadata.name}{"\\t"}{.spec.nodeName}{"\\t"}` +
      `{.spec.initContainers[*].image}{" "}{.spec.containers[*].image}{"\\n"}{end}'`,
    { stdout: true, silent: true, disableLog: true },
  )
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      const [pod, node, images] = line.split('\t');
      return [...new Set(images.split(' ').filter(Boolean))].map((image) => ({ node, pod, image }));
    });

/**
 * The release ids the pods of the cluster run: the active releases of every node. A pod that ended runs none. None
 * when this host reads no cluster: each node runtime still keeps the images its own containers use.
 * @returns {string[]}
 */
const podReleaseIds = () => {
  try {
    return releaseIdsOfImages(podImages('', { unfinished: true }).map(({ image }) => image));
  } catch {
    return [];
  }
};

/** Whether a node runtime still reports an image as unused; a state that is not sure is no. */
const isUnused = (runtime, id) => {
  try {
    return runtimeImages(runtime).every((row) => row.id !== id || row.state === 'inactive');
  } catch {
    return false;
  }
};

/**
 * Removes the images of one node runtime that nothing uses. It keeps an image a container uses, one the runtime
 * pins, the default image of the workloads and the CronJobs, which have no container between two runs, and each
 * `localhost/` image: no registry gives it back. `includeLocal` removes those too, except the images of the private
 * releases the retention keeps ({@link ReleaseRetention.releaseRetention}); with no retention it keeps every release.
 * @param {{node:string, run:(command:string)=>string, criSocket:string}} runtime
 * @param {{includeLocal?: boolean, dryRun?: boolean, retention?: Map<string, string>|null}} options
 * @returns {object[]} The rows that are not in use, with their `result` (`removed`, `removable`, `kept` or `failed`)
 *   and `reason`.
 */
const pruneRuntime = (runtime, { includeLocal = false, dryRun = false, retention = null }) => {
  const defaultImage = qualifiedImageName(Underpost.deploy.defaultImageFactory());
  const images = runtimeImages(runtime);
  const releaseReason = (tag) =>
    RELEASE_ID.test(tag) ? (retention ? (retention.get(tag) ?? '') : 'release, no release records on this host') : '';
  const keepReason = ({ image, tag }) =>
    `${image}:${tag}` === defaultImage
      ? 'default workload image'
      : releaseReason(tag) ||
        (!includeLocal && image.startsWith('localhost/') ? 'local image, no registry holds it' : '');
  const rows = rowsInState(images, { inactive: true });
  const kept = new Map(rows.filter(keepReason).map((row) => [row.id, keepReason(row)]));
  const outcomes = new Map();
  const remove = ({ id, image, tag, size }) => {
    if (kept.has(id)) return { result: 'kept', reason: kept.get(id) };
    if (dryRun) return { result: 'removable', reason: '' };
    // A container can start while the earlier images are removed.
    if (!isUnused(runtime, id)) return { result: 'kept', reason: 'in use now' };
    logger.info('[image] removing', { node: runtime.node, image: `${image}:${tag}`, id, size: sizeText(size) });
    const { code, stderr } = crictl(runtime, `rmi ${shellArgumentFactory(id)}`, {
      timeout: IMAGE_REMOVE_TIMEOUT,
      silent: true,
      silentOnError: true,
    });
    return code === 0
      ? { result: 'removed', reason: '' }
      : { result: 'failed', reason: `${stderr}`.trim().split('\n').pop() };
  };
  return rows.map(({ state, pods, ...row }) => {
    if (!outcomes.has(row.id)) outcomes.set(row.id, remove(row));
    return { ...row, ...outcomes.get(row.id) };
  });
};

/**
 * The status a node runtime reports for an image reference.
 * @param {{run:(command:string)=>string, criSocket:string}} runtime
 * @param {string} reference
 * @returns {object|null} `null` when the runtime holds no such image.
 */
const inspectImage = (runtime, reference) => {
  const result = crictl(runtime, `inspecti -o json ${shellArgumentFactory(reference)}`, {
    silent: true,
    disableLog: true,
    silentOnError: true,
  });
  return result.code === 0 ? JSON.parse(result.stdout).status : null;
};

/**
 * The digest of an image reference that every node runtime resolves. One archive gives the same digest in
 * every store that loads it, and no load keeps the digest of the build.
 * @param {Array<{node:string, run:(command:string)=>string, criSocket:string}>} runtimes
 * @param {string} reference
 * @returns {string} `<repository>@sha256:<digest>`.
 * @throws {Error} When the runtimes share no digest.
 */
const sharedDigest = (runtimes, reference) => {
  const { digest, nodes } = sharedDigestOf(runtimes, reference);
  // One receipt line per node runtime that reported the digest, then the digest as the last line.
  for (const { node, digest: held } of nodes) console.log(`image-node ${node} ${held}`);
  console.log(digest);
  return digest;
};

/**
 * The digest every node runtime resolves for an image reference, and the digest each node reported.
 * @param {Array<{node:string, run:(command:string)=>string, criSocket:string}>} runtimes
 * @param {string} reference
 * @returns {{digest: string, nodes: Array<{node: string, digest: string}>}} `digest`: `<repository>@sha256:<hex>`.
 * @throws {Error} When the runtimes share no digest.
 */
const sharedDigestOf = (runtimes, reference) => {
  const name = repositoryNameFactory(reference);
  const held = runtimes.map((runtime) =>
    (inspectImage(runtime, reference)?.repoDigests ?? []).filter((entry) => entry.includes(`${name}@sha256:`)),
  );
  const [digest] = held.reduce((shared, digests) => shared.filter((entry) => digests.includes(entry)));
  if (!digest)
    throw new Error(`No digest of ${reference} resolves on every node: ${runtimes.map(({ node }) => node).join(', ')}`);
  return {
    digest,
    nodes: runtimes.map(({ node }, index) => ({
      node: node || 'local',
      digest: held[index].find((entry) => entry === digest).split('@')[1],
    })),
  };
};

/**
 * Pulls an image reference into each node runtime.
 * @param {Array<{run:(command:string)=>string, criSocket:string}>} runtimes
 * @param {string} reference
 */
const pullImage = (runtimes, reference) => {
  for (const runtime of runtimes) crictl(runtime, `pull ${shellArgumentFactory(reference)}`);
};

/**
 * Streams one image archive into each node runtime.
 * @param {Array<{node:string, run:(command:string)=>string, criSocket:string}>} runtimes
 * @param {string} source - A command that writes the archive to stdout.
 */
const loadImage = (runtimes, source) => {
  for (const runtime of runtimes) {
    logger.info('Loading the image into its node', { source, node: runtime.node });
    shellExec(`${source} | ${runtime.run(imageImportCommandFactory(runtime.criSocket))}`, {
      privileged: IMAGE_LOAD_PRIVILEGE,
    });
  }
};

/**
 * @class UnderpostImage
 * @description Manages Docker image operations, including pulling, building, and loading images into Kubernetes clusters.
 * Each operation on a node runtime acts on the nodes `--nodes` names, reached through their node identity.
 * @memberof UnderpostImage
 */
class UnderpostImage {
  static API = {
    /**
     * @method ensureBaseImages
     * @description Makes root Podman hold the baseline images and each base of a Dockerfile, once each.
     * It pulls only an image that Podman does not hold. A build runs with `--pull=never` and resolves the
     * name the Dockerfile writes, so a short name is also tagged onto its pulled image.
     * @param {string} [dockerfilePath=''] - The Dockerfile whose bases to add to {@link BASELINE_IMAGES}.
     * @memberof UnderpostImage
     */
    ensureBaseImages(dockerfilePath = '') {
      const images = new Set(BASELINE_IMAGES);
      if (dockerfilePath && fs.existsSync(dockerfilePath))
        for (const image of dockerfileBaseImages(fs.readFileSync(dockerfilePath, 'utf8'))) images.add(image);
      const held = (image) =>
        shellExec(`sudo podman image exists ${shellArgumentFactory(image)}`, { silent: true, silentOnError: true })
          .code === 0;
      for (const image of images) {
        const qualified = qualifiedImageName(image);
        if (!held(qualified)) shellExec(`sudo podman pull ${shellArgumentFactory(qualified)}`);
        if (image !== qualified && !held(image))
          shellExec(`sudo podman tag ${shellArgumentFactory(qualified)} ${shellArgumentFactory(image)}`);
      }
    },
    /**
     * @method build
     * @description Builds a Docker image using Podman, optionally saves it as a tar archive,
     * and loads it into a specified target (Kind, Kubeadm, or K3s cluster, or the local
     * Docker store for Docker Compose).
     * @param {object} options - Options for building and loading images.
     * @param {string} [options.path=''] - The path to the directory containing the Dockerfile.
     * @param {string} [options.imageName=''] - The name and tag for the image (e.g., 'my-app:latest').
     * @param {string} [options.version=''] - Version tag for the image.
     * @param {string} [options.imageOutPath=''] - Directory to save the image tar file.
     * @param {string} [options.dockerfileName=''] - Name of the Dockerfile (defaults to 'Dockerfile').
     * @param {string} [options.target=''] - The build stage to stop at, for a multi-stage Dockerfile.
     * @param {boolean} [options.podmanSave=false] - If true, save the image as a tar archive using Podman.
     * @param {boolean} [options.kind=false] - If true, load the image archive into a Kind cluster.
     * @param {boolean} [options.kubeadm=false] - If true, load the image into the Kubeadm node runtime (CRI-O or containerd).
     * @param {boolean} [options.k3s=false] - If true, load the image archive into a K3s cluster (uses 'k3s ctr').
     * @param {boolean} [options.dockerCompose=false] - If true, load the image archive into the local Docker store for Docker Compose.
     * @param {boolean} [options.reset=false] - If true, perform a no-cache build.
     * @param {boolean} [options.dev=false] - If true, use development mode.
     * @memberof UnderpostImage
     */
    build(
      options = {
        path: '',
        imageName: '',
        version: '',
        imageOutPath: '',
        dockerfileName: '',
        target: '',
        podmanSave: false,
        kind: false,
        kubeadm: false,
        k3s: false,
        dockerCompose: false,
        reset: false,
        dev: false,
      },
    ) {
      let {
        path,
        imageName,
        version,
        imageOutPath,
        dockerfileName,
        target,
        podmanSave,
        kind,
        kubeadm,
        k3s,
        dockerCompose,
        reset,
        dev,
      } = options;
      if (!path) path = '.';
      if (!imageName) imageName = `rockylinux9-underpost:${Underpost.version}`;
      if (!imageOutPath) imageOutPath = '.';
      if (imageName.match('/')) imageName = imageName.split('/')[1];
      if (!version) version = 'latest';
      version = imageName && imageName.match(':') ? '' : `:${version}`;
      const podManImg = `localhost/${imageName}${version}`;
      if (imageOutPath && typeof imageOutPath === 'string' && !fs.existsSync(imageOutPath))
        fs.mkdirSync(imageOutPath, { recursive: true });
      const tarFile = `${imageOutPath}/${imageName.replace(':', '_')}.tar`;
      let cache = '';
      if (reset === true) cache += ' --rm --no-cache';

      // Forward GitHub credentials from the host environment into the build as
      // podman/BuildKit secrets (`--secret id=...,src=...`), matching the
      // `RUN --mount=type=secret,id=github_*` contract in the runtime
      // Dockerfiles (e.g. src/runtime/engine-cyberia). Secrets are written to
      // short-lived 0600 temp files and removed right after the build — they are
      // never passed as build-args (which would persist in image history) nor
      // baked into any layer.
      const secretTmpFiles = [];
      const secretFlags = [];
      const addBuildSecret = (id, value) => {
        if (!value) return;
        const file = nodePath.join(os.tmpdir(), `underpost-secret-${id}-${crypto.randomBytes(6).toString('hex')}`);
        fs.writeFileSync(file, String(value), { mode: 0o600 });
        secretTmpFiles.push(file);
        secretFlags.push(`--secret ${shellArgumentFactory(`id=${id},src=${file}`)}`);
      };
      // A release build reads a staged context and gets no credential at all.
      const credentials = options.credentials !== false;
      if (credentials) addBuildSecret('github_username', process.env.GITHUB_USERNAME);
      // Build secrets are created dynamically: each `RUN --mount=type=secret,id=<x>`
      // id maps to a host env var; only the ones actually set are passed, so a
      // Dockerfile that omits (or comments out) a mount just never sees it. Extend
      // this map — plus a merge of any caller-supplied `options.buildSecrets` — to
      // add more without touching the call sites. Secrets never persist in image
      // history (unlike build-args); they live in 0600 temp files removed post-build.
      const BUILD_SECRET_ENV = {
        //   // Cloudinary creds power build-time asset pulls (`node bin fs --pull`).
        //   cloudinary_cloud_name: 'CLOUDINARY_CLOUD_NAME',
        //   cloudinary_api_key: 'CLOUDINARY_API_KEY',
        //   cloudinary_api_secret: 'CLOUDINARY_API_SECRET',
      };
      if (credentials) {
        for (const [id, envVar] of Object.entries(BUILD_SECRET_ENV)) addBuildSecret(id, process.env[envVar]);
        for (const [id, value] of Object.entries(options.buildSecrets || {})) addBuildSecret(id, value);
      }
      const secretArgs = secretFlags.length ? ` ${secretFlags.join(' ')}` : '';
      if (secretFlags.length) logger.info('Passing host credentials as build secrets', { ids: secretFlags.length });

      // Non-secret build args: injected
      // dynamically from `options.buildArgs`, overriding the Dockerfile's ARG
      // defaults. Unlike secrets these DO persist in image metadata, so only
      // non-sensitive values belong here.
      const buildArgFlags = Object.entries(options.buildArgs || {})
        .filter(([, v]) => v !== undefined && v !== null && v !== '')
        .map(([k, v]) => `--build-arg ${shellArgumentFactory(`${k}=${v}`)}`);
      const buildArgStr = buildArgFlags.length ? ` ${buildArgFlags.join(' ')}` : '';

      const dockerfile = `./${dockerfileName && typeof dockerfileName === 'string' ? dockerfileName : 'Dockerfile'}`;
      if (path)
        try {
          UnderpostImage.API.ensureBaseImages(nodePath.join(path, dockerfile));
          shellExec(
            `cd ${shellArgumentFactory(path)} && sudo podman build -f ${shellArgumentFactory(dockerfile)} -t ${shellArgumentFactory(imageName)}${target ? ` --target ${shellArgumentFactory(target)}` : ''} --pull=never --cap-add=CAP_AUDIT_WRITE${cache}${secretArgs}${buildArgStr} --network host`,
          );
        } finally {
          for (const file of secretTmpFiles) {
            try {
              fs.removeSync(file);
            } catch {
              /* best-effort cleanup */
            }
          }
        }
      // Loading into any target requires the tar archive, so imply the save when one is set
      // (kind/kubeadm/k3s/docker-compose) even if --podman-save was omitted. A CRI-O node needs
      // none: the root build above already wrote the image where CRI-O reads it.
      const crio = kubeadm === true && resolveCriSocket() === CRI_SOCKETS.crio;
      const loadTarget = kind === true || (kubeadm === true && !crio) || k3s === true || dockerCompose === true;
      if (podmanSave === true || loadTarget) {
        if (fs.existsSync(tarFile)) fs.removeSync(tarFile);
        shellExec(`podman save -o ${shellArgumentFactory(tarFile)} ${shellArgumentFactory(podManImg)}`);
      }
      if (kind === true) shellExec(`sudo kind load image-archive ${shellArgumentFactory(tarFile)}`);
      else if (kubeadm === true && !crio) kubeadmImport(tarFile);
      else if (k3s === true) shellExec(`sudo ${imageImportCommandFactory(CRI_SOCKETS.k3s, tarFile)}`);
      // Independent of any cluster target: make the local image available to the
      // Docker daemon so `docker compose` can resolve it (e.g. ENGINE_CYBERIA_IMAGE).
      if (dockerCompose === true) shellExec(`sudo docker load -i ${shellArgumentFactory(tarFile)}`);
    },
    /**
     * @method release
     * @description The image a container release deploys, by digest. The public channel pulls the
     * `latest` image CI pushed (`<repository>:latest`) into each node runtime; the private channel builds
     * a staged context of the exact revision on this host, with this engine staged as the CLI package, and
     * passes the build no credential. A build serves this host's runtime as it is, and is streamed into the
     * runtime of every other node. The digest every node resolves names it.
     * @param {object} options - Also the node selection of {@link nodeRuntimesFactory}.
     * @param {string} options.imageName - The registry repository, e.g. `underpost/cyberia-server`.
     * @param {string} options.revision - The exact source revision.
     * @param {string} [options.path] - The staged context to build from, for the private channel.
     * @param {object} [options.buildArgs] - Build arguments of the private build: never a credential.
     * @param {(reference: string) => void} [options.check] - Runs on the local build before any other node gets it;
     *   a throw stops the release there.
     * @param {boolean} [options.details] - Return the digest each node reported too.
     * @returns {string|{digest: string, nodes: object[]}} `<repository>@sha256:<digest>`.
     * @memberof UnderpostImage
     */
    release({ imageName, revision, path = '', buildArgs = {}, check, details = false, ...selection }) {
      const exact = assertSourceRevision(revision);
      const repository = `${imageName || ''}`.replace(/[:@].*$/, '');
      if (!repository) throw new Error('image --release needs --image-name <repository>');
      const runtimes = shellRuntimesFactory(selection);
      if (!path) {
        pullImage(runtimes, `${repository}:latest`);
        return sharedDigest(runtimes, `${repository}:latest`);
      }
      const name = repositoryNameFactory(repository);
      const reference = `localhost/${name}:${exact}`;
      const shipped = runtimes.some(({ local }) => !local);
      const cliPackage = stageCliPackage(path);
      try {
        UnderpostImage.API.build({
          path,
          imageName: `${name}:${exact}`,
          buildArgs,
          credentials: false,
          ...(shipped ? {} : { kubeadm: !selection.k3s, k3s: !!selection.k3s }),
        });
      } finally {
        fs.removeSync(cliPackage);
      }
      if (check) check(reference);
      if (shipped) loadImage(runtimes, `podman save ${shellArgumentFactory(reference)}`);
      return details ? sharedDigestOf(runtimes, reference) : sharedDigest(runtimes, reference);
    },
    /**
     * @method digest
     * @description The immutable identity of an image reference: each node runtime pulls it from its
     * registry, so a tag resolves to what the registry holds now, and the digest they share names it.
     * @param {object} options - Also the node selection of {@link nodeRuntimesFactory}.
     * @param {string} options.reference - A tag or digest reference, e.g. `underpost/engine-cyberia:v3.5.0`.
     * @returns {string} `<repository>@sha256:<digest>`.
     * @memberof UnderpostImage
     */
    digest({ reference, ...selection }) {
      if (!repositoryNameFactory(reference)) throw new Error('image --digest needs an image reference');
      const runtimes = shellRuntimesFactory(selection);
      pullImage(runtimes, reference);
      return sharedDigest(runtimes, reference);
    },
    /**
     * @method resolveBase
     * @description Pulls one base image of a release build by the fixed tag its Dockerfile writes, through `env` (the
     * egress proxy), tags that name onto it for a build that pulls nothing, and returns its identity. `run` picks the
     * store: the rootless builder of a release.
     * @param {{image: string, env: object, run?: Function}} options
     * @returns {{image: string, qualified: string, id: string, repoDigest: string, platform: string}}
     * @memberof UnderpostImage
     */
    resolveBase({ image, env, run = runCommandSync }) {
      const qualified = qualifiedImageName(image);
      const tag = qualified.split('/').pop();
      if (!/@sha256:[0-9a-f]{64}$/.test(qualified) && (!tag.includes(':') || tag.endsWith(':latest')))
        throw new Error(`${image} names no fixed tag: a release resolves fixed tags or digests only`);
      run('podman', ['pull', '--quiet', qualified], { env, disableLog: true });
      const [inspect] = JSON.parse(run('podman', ['image', 'inspect', qualified], { disableLog: true }).stdout);
      const repository = qualified.replace(/(@sha256:[0-9a-f]{64}|:[^/:]+)$/, '');
      const repoDigest = (inspect.RepoDigests ?? []).find((entry) => entry.startsWith(`${repository}@`)) ?? '';
      if (!repoDigest) throw new Error(`${qualified} has no registry digest after the pull`);
      if (image !== qualified) run('podman', ['tag', qualified, image], { disableLog: true });
      return { image, qualified, id: inspect.Id, repoDigest, platform: `${inspect.Os}/${inspect.Architecture}` };
    },
    /**
     * @method importTar
     * @description Loads a pre-built image tar archive without building anything: into the node runtimes
     * of the cluster that `--kind`, `--kubeadm`, `--k3s` or `--nodes` selects, and into the local Docker
     * daemon with `--docker-compose`.
     * @param {object} options - CLI options; also the node selection of {@link nodeRuntimesFactory}.
     * @param {string} options.importTar - Path to the image tar archive (e.g. `./image-v1.0.0.tar`).
     * @param {boolean} [options.kubeadm] - Load into the kubeadm node runtime (CRI-O or containerd).
     * @param {boolean} [options.dockerCompose] - Load into the local Docker daemon (`docker load`) for Docker Compose.
     * @returns {void}
     * @memberof UnderpostImage
     */
    importTar({ importTar, kubeadm = false, dockerCompose = false, ...selection }) {
      if (!importTar || typeof importTar !== 'string' || !fs.existsSync(importTar)) {
        logger.error('image --import-tar: archive not found', { importTar });
        return;
      }
      const { kind, k3s, deployId, nodes } = selection;
      const cluster = kubeadm || kind || k3s || deployId || parseList(nodes).length > 0;
      if (!cluster && !dockerCompose) {
        logger.warn(
          'image --import-tar: no target; combine with --kind, --kubeadm, --k3s, --nodes, --deploy-id or --docker-compose',
        );
        return;
      }
      const archive = shellArgumentFactory(importTar);
      const runtimes = cluster ? shellRuntimesFactory(selection) : [];
      loadImage(runtimes, `cat ${archive}`);
      if (dockerCompose) shellExec(`sudo docker load -i ${archive}`);
      logger.info('image --import-tar: archive loaded', {
        importTar,
        nodes: runtimes.map(({ node }) => node),
        dockerCompose,
      });
    },
    /**
     * @method list
     * @description Prints the images each node runtime holds and what uses them ({@link runtimeImages}). With `spec`,
     * prints the images the pod specifications name instead.
     * @param {object} [options] - Also the node selection of {@link nodeRuntimesFactory} and the output of
     *   {@link ListOutput.listPrinter}.
     * @param {boolean} [options.active=false] - Only the images in use.
     * @param {boolean} [options.inactive=false] - Only the images nothing uses.
     * @param {boolean} [options.spec=false] - List the images of the pod specifications.
     * @param {string} [options.namespace=''] - The namespace of the pods `spec` reads; all when empty.
     * @returns {Promise<Array<object>>}
     * @memberof UnderpostImage
     */
    async list({ spec = false, namespace = '', field, json, table, active, inactive, ...selection } = {}) {
      if (spec) {
        const print = listPrinter({ columns: { node: 'NODE', pod: 'POD', image: 'IMAGE' }, field, json, table });
        const rows = podImages(namespace);
        print(rows);
        return rows;
      }
      const print = listPrinter({ ...IMAGE_OUTPUT, columns: IMAGE_COLUMNS, field, json, table });
      const argv = ['--ls', ...(selection.k3s ? ['--k3s'] : [])];
      const rows = rowsInState(await nodeRows(selection, argv, runtimeImages), { active, inactive });
      print(rows);
      return rows;
    },
    /**
     * @method prune
     * @description Removes the images of each node runtime that nothing uses ({@link pruneRuntime}) and prints the
     * result of each. A removal that failed sets exit code 1.
     * @param {object} [options] - Also the node selection of {@link nodeRuntimesFactory} and the output of
     *   {@link ListOutput.listPrinter}.
     * @param {boolean} [options.includeLocal=false] - Also remove the `localhost/` images.
     * @param {boolean} [options.dryRun=false] - Print what it removes and change nothing.
     * @param {boolean} [options.activeOnly=false] - With `includeLocal`: keep the active private releases alone.
     * @param {string} [options.keepRelease] - The retention a requesting host computed ({@link
     *   ReleaseRetention.retentionArgument}); else this host computes it from its lifecycle store, and sends it to
     *   each node that takes signed requests.
     * @returns {Promise<Array<object>>}
     * @memberof UnderpostImage
     */
    async prune({
      includeLocal = false,
      dryRun = false,
      activeOnly = false,
      keepRelease,
      field,
      json,
      table,
      ...selection
    } = {}) {
      const print = listPrinter({ ...IMAGE_OUTPUT, columns: PRUNE_COLUMNS, field, json, table });
      const retention = !includeLocal
        ? null
        : keepRelease !== undefined
          ? parseRetention(keepRelease)
          : storeRetention({ inUse: podReleaseIds(), activeOnly });
      const argv = [
        '--prune',
        ...(includeLocal ? ['--include-local'] : []),
        ...(dryRun ? ['--dry-run'] : []),
        ...(selection.k3s ? ['--k3s'] : []),
        ...(retention ? ['--keep-release', retentionArgument(retention)] : activeOnly ? ['--active-only'] : []),
      ];
      const rows = await nodeRows(selection, argv, (runtime) =>
        pruneRuntime(runtime, { includeLocal, dryRun, retention }),
      );
      print(rows);
      if (rows.some(({ result }) => result === 'failed')) process.exitCode = 1;
      return rows;
    },
    /**
     * @method rm
     * @description Removes an image from each node runtime.
     * @param {object} options - Also the node selection of {@link nodeRuntimesFactory}.
     * @param {string} options.imageName - The image reference or id to remove.
     * @returns {Promise<void>}
     * @memberof UnderpostImage
     */
    async rm({ imageName, ...selection }) {
      for (const runtime of nodeRuntimesFactory(selection)) {
        if (runtime.signed) {
          const { host, user, vm } = runtime.signed;
          const node = [...(selection.k3s ? ['--k3s'] : []), ...(vm ? ['--nodes', vm] : [])];
          const argv = ['image', '--rm', imageName, ...node];
          await Underpost.ssh.runRequest({ action: 'cli', args: { argv }, remote: true, host, user });
        } else crictl(runtime, `rmi ${shellArgumentFactory(imageName)}`, { timeout: IMAGE_REMOVE_TIMEOUT });
      }
    },
    /**
     * @method pullDockerHubImage
     * @description Pulls a Docker Hub image into each node runtime that does not hold it yet.
     * @param {object} options - Also the node selection of {@link nodeRuntimesFactory}.
     * @param {string} options.dockerhubImage - The image; `underpost` names the engine image of this version.
     * @param {string} [options.version=''] - The tag when the image names none; `latest` when empty.
     * @memberof UnderpostImage
     */
    pullDockerHubImage({ dockerhubImage = '', version = '', ...selection }) {
      if (dockerhubImage.startsWith('localhost')) {
        logger.warn('[image] pullDockerHubImage skipped — local image cannot be pulled from Docker Hub', {
          dockerhubImage,
        });
        return;
      }
      if (dockerhubImage === 'underpost') {
        dockerhubImage = 'underpost/underpost-engine';
        version ||= Underpost.version;
      }
      const image = dockerhubImage.includes(':') ? dockerhubImage : `${dockerhubImage}:${version || 'latest'}`;
      for (const runtime of shellRuntimesFactory(selection)) {
        if (inspectImage(runtime, image)) {
          logger.info('[image] pull skipped. Image already loaded', { image, node: runtime.node });
          continue;
        }
        pullImage([runtime], image);
      }
    },
  };
}
export default UnderpostImage;
export { podReleaseIds };
