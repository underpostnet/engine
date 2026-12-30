/**
 * The worker side of a release image transfer: one signed `image-import` request, its archive streamed after the
 * request line. A hypervisor takes it for a K3s node that is one of its VMs. The archive goes to a root-owned staging directory. Its size and SHA-256 are checked before the
 * import, the import runs with no shell, and the runtime must then report the OCI digest of the request. Each import
 * leaves one immutable receipt; a release id names one image per component.
 * @module packages/underpost-cli/src/server/release/image-import.js
 * @namespace ImageImport
 */

import fs from 'node:fs';
import nodePath from 'node:path';
import { CRI_SOCKETS, crictlArgvFactory, imageImportArgvFactory, resolveCriSocket } from '../ops/cri.js';
import { machineCommand } from '../hypervisor/lxd-provider.js';
import { hostArchitecture } from '../runtime/architecture.js';
import { runCommandSync } from '../runtime/process.js';
import { ownedDirectory, receiveParts, requireFreeSpace } from '../auth/request-body.js';

/** The root-owned directory of image archives in transfer and of import receipts, one directory per release. */
const IMAGE_IMPORT_ROOT = '/var/lib/underpost/image-imports';

/** The account of the `image-import` binding on a workload node. */
const IMPORT_ACCOUNT = 'underpost-import';

/** The free space a transfer leaves on the staging file system, beyond its archive. */
const IMAGE_IMPORT_FREE_RESERVE = 2 * 1024 ** 3;

/** The longest time one archive may take to arrive. */
const IMAGE_TRANSFER_DEADLINE_MS = 60 * 60 * 1000;

/** The OCI platform of this node. */
const nodePlatform = () => `linux/${hostArchitecture()}`;

const refusal = (message) => Object.assign(new Error(`[image-import] ${message}`), { expected: true, code: 3 });

/** The runtime tools of a node live in /usr/local/bin too. */
const toolEnv = () => ({ ...process.env, PATH: `${process.env.PATH ?? ''}:/usr/local/bin:/usr/bin` });

/** Runs a command of the runtime of this node, or of the K3s runtime of `vm`. Its result says whether it failed. */
const runtimeCommand = ({ vm = '', argv, run, ...options }) => {
  const { argv: words, env } = vm ? machineCommand(vm, argv) : { argv, env: toolEnv() };
  const [command, ...args] = words;
  return run(command, args, { disableLog: true, silentOnError: true, env, ...options });
};

/**
 * Whether the runtime of this node, or of its VM `vm`, reports an OCI digest for an image reference.
 * @param {{reference: string, digest: string, criSocket: string, vm?: string, run?: Function}} params
 * @returns {boolean}
 * @memberof ImageImport
 */
const runtimeHolds = ({ reference, digest, criSocket, vm = '', run = runCommandSync }) => {
  const argv = crictlArgvFactory(['inspecti', '-o', 'json', reference], { criSocket });
  const result = runtimeCommand({ vm, argv, run });
  if (result.code !== 0) return false;
  try {
    return (JSON.parse(result.stdout)?.status?.repoDigests ?? []).some((entry) => entry.endsWith(`@${digest}`));
  } catch {
    return false;
  }
};

/**
 * Receives one image archive from `body` and imports it into the runtime of this node: at most `size` bytes within the
 * deadline to a new file of a root-owned directory (no symlink is followed) that keeps its free reserve, the size and
 * SHA-256 checked, the import as an argument vector, the OCI digest checked in the runtime, then one immutable receipt.
 * A repeated request of an imported image changes nothing; another image under the same release id and component is
 * refused. The signed request binds the node, the request id, the policy digest and the expiry.
 * @param {object} params
 * @param {object} params.args - Valid arguments of an `image-import` request.
 * @param {AsyncIterable<Buffer>} params.body - The archive bytes after the request line.
 * @param {string} params.requestId
 * @param {string} params.nodeId - This node. The receipt of a VM names the VM.
 * @param {string} [params.root]
 * @param {string} [params.criSocket]
 * @param {Function} [params.run]
 * @param {Date} [params.now]
 * @param {number} [params.uid] - The owner the staging directories must have: root.
 * @param {string} [params.platform] - The platform of this node.
 * @param {number} [params.deadlineMs] - The longest time the archive may take to arrive.
 * @param {Function} [params.statfs] - The free space of a file system: `fs.statfsSync`.
 * @returns {Promise<object>} The receipt, with `result` imported or unchanged.
 * @memberof ImageImport
 */
const receiveImage = async ({
  args,
  body,
  requestId,
  nodeId,
  root = IMAGE_IMPORT_ROOT,
  criSocket = args.vm ? CRI_SOCKETS.k3s : resolveCriSocket(),
  run = runCommandSync,
  now = new Date(),
  uid = process.getuid(),
  platform = nodePlatform(),
  deadlineMs = IMAGE_TRANSFER_DEADLINE_MS,
  statfs = fs.statfsSync,
}) => {
  const { releaseId, component, reference, digest, sha256, size, vm } = args;
  const node = vm || nodeId;
  if (args.platform !== platform) throw refusal(`${component} is ${args.platform}; node ${node} runs ${platform}`);
  const dir = ownedDirectory(nodePath.join(ownedDirectory(root, uid), releaseId), uid);
  const receiptFile = nodePath.join(dir, `${vm ? `${vm}.` : ''}${component}.json`);
  if (fs.existsSync(receiptFile)) {
    const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
    if (receipt.digest !== digest || receipt.sha256 !== sha256)
      throw refusal(`${releaseId} imported ${component} as ${receipt.digest} already: a release id names one image`);
    if (!runtimeHolds({ reference, digest, criSocket, vm, run }))
      throw refusal(`node ${node} imported ${reference} for ${releaseId} and no longer holds it`);
    return { ...receipt, result: 'unchanged' };
  }
  requireFreeSpace({ dir, bytes: size, reserve: IMAGE_IMPORT_FREE_RESERVE, label: component, statfs });
  const partial = nodePath.join(dir, `${sha256}.oci.tar.partial`);
  const archive = nodePath.join(dir, `${sha256}.oci.tar`);
  // A stopped transfer leaves a partial file: unlink never follows a symlink.
  fs.rmSync(partial, { force: true });
  fs.rmSync(archive, { force: true });
  try {
    await receiveParts({
      body,
      parts: [{ file: partial, size, sha256, label: `the archive of ${component}` }],
      deadlineMs,
    });
    fs.renameSync(partial, archive);
    // A VM reads the archive from its standard input: the file is on this host.
    const argv = imageImportArgvFactory(criSocket, vm ? '-' : archive, reference.split('@')[0]);
    const imported = runtimeCommand({ vm, argv, run, ...(vm ? { inputFile: archive } : {}) });
    if (imported.code !== 0)
      throw refusal(`node ${node} did not import ${component}: ${`${imported.stderr}`.trim().slice(-300)}`);
    if (!runtimeHolds({ reference, digest, criSocket, vm, run }))
      throw refusal(`node ${node} does not report ${digest} for ${reference} after the import`);
  } finally {
    fs.rmSync(partial, { force: true });
    fs.rmSync(archive, { force: true });
  }
  const receipt = { ...args, nodeId: node, requestId, importedAt: now.toISOString() };
  fs.writeFileSync(receiptFile, `${JSON.stringify(receipt, null, 2)}\n`, { flag: 'wx', mode: 0o444 });
  return { ...receipt, result: 'imported' };
};

export {
  IMAGE_IMPORT_FREE_RESERVE,
  IMAGE_IMPORT_ROOT,
  IMAGE_TRANSFER_DEADLINE_MS,
  IMPORT_ACCOUNT,
  nodePlatform,
  receiveImage,
  runtimeHolds,
};
