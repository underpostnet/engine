// The worker side of a release image transfer: the request contract, a bounded archive in a root-owned staging
// directory, the size and SHA-256 before the import, the OCI digest after it, and one immutable receipt. The runtime
// is a fake `run`; the staging root is a temporary directory of the test user.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import {
  EXECUTOR_ACTIONS,
  IMAGE_ARCHIVE_LIMIT,
} from '../../../packages/underpost-cli/src/server/auth/executor-actions.js';
import { CRI_SOCKETS } from '../../../packages/underpost-cli/src/server/ops/cri.js';
import {
  IMAGE_IMPORT_FREE_RESERVE,
  receiveImage,
} from '../../../packages/underpost-cli/src/server/release/image-import.js';

const ARCHIVE = Buffer.from('an oci archive');
const DIGEST = `sha256:${'d'.repeat(64)}`;
const ARGS = Object.freeze({
  releaseId: 'rel-20261211T101500000Z-abcdef',
  deployId: 'dd-cyberia',
  approvalDigest: 'a'.repeat(64),
  component: 'engine',
  reference: `localhost/engine-cyberia@${DIGEST}`,
  digest: DIGEST,
  sha256: crypto.createHash('sha256').update(ARCHIVE).digest('hex'),
  size: ARCHIVE.length,
  platform: 'linux/amd64',
  vm: '',
});

describe('the image-import action of a worker', () => {
  let root;
  let calls;
  let holds;
  const run = (command, args) => {
    calls.push([command, ...args]);
    if (args.includes('inspecti'))
      return holds
        ? { code: 0, stdout: JSON.stringify({ status: { repoDigests: [`localhost/engine-cyberia@${holds}`] } }) }
        : { code: 1, stdout: '', stderr: 'not found' };
    if (command === 'ctr') {
      expect(fs.readFileSync(args.at(-1))).toEqual(ARCHIVE);
      holds = DIGEST;
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  const receive = (fields = {}, body = [ARCHIVE], options = {}) =>
    receiveImage({
      args: { ...ARGS, ...fields },
      body,
      requestId: 'request-1',
      nodeId: 'worker-1',
      root,
      criSocket: CRI_SOCKETS.containerd,
      run,
      uid: process.getuid(),
      platform: 'linux/amd64',
      statfs: () => ({ bavail: 2 ** 20, bsize: 4096 }),
      ...options,
    });
  const releaseDir = () => nodePath.join(root, ARGS.releaseId);

  beforeEach(() => {
    root = nodePath.join(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-image-import-')), 'imports');
    calls = [];
    holds = '';
  });
  afterEach(() => fs.rmSync(nodePath.dirname(root), { recursive: true, force: true }));

  it('takes only an exact image of an approved release, with a bounded size and a known platform', () => {
    const problems = (fields) => EXECUTOR_ACTIONS['image-import'].args({ ...ARGS, ...fields });
    expect(problems({})).toEqual([]);
    expect(problems({ path: '/etc/passwd' })).toEqual(['args has unknown fields: path']);
    expect(problems({ component: '../engine' })).toEqual(['component is no component name']);
    expect(problems({ reference: `localhost/other@sha256:${'e'.repeat(64)}` })).toEqual([
      'reference is no <repository>@<digest> of this digest',
    ]);
    expect(problems({ reference: `localhost/../x@${DIGEST}` })).toEqual([
      'reference is no <repository>@<digest> of this digest',
    ]);
    expect(problems({ size: IMAGE_ARCHIVE_LIMIT + 1 })).toEqual([
      `size is no archive size from 1 to ${IMAGE_ARCHIVE_LIMIT} bytes`,
    ]);
    expect(problems({ platform: 'windows/amd64' })).toEqual(['platform is not linux/amd64 or linux/arm64']);
    expect(problems({ sha256: undefined })).toEqual(['args has no sha256']);
    expect(problems({ vm: 'k3s-worker' })).toEqual([]);
    expect(problems({ vm: '--all' })).toEqual(['vm is no VM name']);
    expect(EXECUTOR_ACTIONS['image-import'].operations(ARGS, { nodeId: 'worker-1' })).toEqual([
      { operation: 'private-release.import', scope: { deployIds: ['dd-cyberia'], nodeIds: ['worker-1'] } },
    ]);
  });

  it('imports a checked archive with no shell, proves the digest, keeps one receipt and no archive', async () => {
    const receipt = await receive();
    expect(receipt).toMatchObject({ ...ARGS, nodeId: 'worker-1', requestId: 'request-1', result: 'imported' });
    const archive = nodePath.join(releaseDir(), `${ARGS.sha256}.oci.tar`);
    expect(calls.map(([command]) => command)).toEqual(['ctr', 'crictl']);
    const named = ['--local', '--base-name', 'localhost/engine-cyberia'];
    expect(calls[0]).toEqual(['ctr', '-n', 'k8s.io', 'images', 'import', ...named, '--digests', archive]);
    expect(calls[1].slice(-4)).toEqual(['inspecti', '-o', 'json', ARGS.reference]);
    expect(fs.readdirSync(releaseDir())).toEqual(['engine.json']);
    expect(fs.statSync(nodePath.join(releaseDir(), 'engine.json')).mode & 0o777).toBe(0o444);
    expect(fs.statSync(root).mode & 0o777).toBe(0o700);

    calls = [];
    const again = await receive({}, [Buffer.from('never read')]);
    expect(again.result).toBe('unchanged');
    expect(calls.map(([command]) => command)).toEqual(['crictl']);
    await expect(
      receive({ digest: `sha256:${'e'.repeat(64)}`, reference: `localhost/x@sha256:${'e'.repeat(64)}` }),
    ).rejects.toThrow('imported engine as sha256:ddd');
  });

  it('imports into the K3s runtime of a VM of the hypervisor, with a receipt of the VM', async () => {
    const sent = [];
    const inVm = (command, args, { inputFile } = {}) => {
      expect([command, ...args.slice(0, 5)]).toEqual(['lxc', '--project', 'underpost-k3s', 'exec', 'k3s-worker', '--']);
      const [program, ...rest] = args.slice(5);
      if (inputFile) sent.push(fs.readFileSync(inputFile));
      return program === 'k3s' ? run('ctr', [...rest.slice(1, -1), inputFile]) : run(program, rest);
    };
    const receipt = await receive({ vm: 'k3s-worker' }, [ARCHIVE], { run: inVm, criSocket: undefined });
    expect(receipt).toMatchObject({ nodeId: 'k3s-worker', vm: 'k3s-worker', result: 'imported' });
    expect(sent).toEqual([ARCHIVE]);
    expect(calls[0].slice(0, 5)).toEqual(['ctr', '-n', 'k8s.io', 'images', 'import']);
    expect(calls[1]).toContain(CRI_SOCKETS.k3s);
    expect(fs.readdirSync(releaseDir())).toEqual(['k3s-worker.engine.json']);
  });

  it('refuses a longer, shorter or other archive before any import, and leaves no file', async () => {
    await expect(receive({}, [ARCHIVE, Buffer.from('x')])).rejects.toThrow('is longer than 14 bytes');
    await expect(receive({}, [ARCHIVE.subarray(0, 4)])).rejects.toThrow('is 4 bytes, not 14');
    await expect(receive({}, [Buffer.from('another archiv')])).rejects.toThrow('has sha256');
    expect(calls).toEqual([]);
    expect(fs.readdirSync(releaseDir())).toEqual([]);
  });

  it('refuses a transfer that would take the free reserve of the staging file system, or that stalls', async () => {
    const full = () => ({ bavail: (IMAGE_IMPORT_FREE_RESERVE + ARCHIVE.length - 1) / 4096, bsize: 4096 });
    await expect(receive({}, [ARCHIVE], { statfs: full })).rejects.toThrow('needs 14 and a reserve');
    let released = false;
    const stalled = {
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise(() => {}),
        return: async () => {
          released = true;
          return { done: true };
        },
      }),
    };
    await expect(receive({}, stalled, { deadlineMs: 20 })).rejects.toThrow('did not arrive in 20 ms');
    expect(released).toBe(true);
    expect(calls).toEqual([]);
    expect(fs.readdirSync(releaseDir())).toEqual([]);
  });

  it('refuses another platform, a runtime that reports another digest, and a staging root that is a symlink', async () => {
    await expect(receive({ platform: 'linux/arm64' })).rejects.toThrow('engine is linux/arm64; node worker-1 runs');
    const otherDigest = (command, args) => {
      calls.push([command, ...args]);
      return args.includes('inspecti')
        ? {
            code: 0,
            stdout: JSON.stringify({ status: { repoDigests: [`localhost/engine-cyberia@sha256:${'e'.repeat(64)}`] } }),
          }
        : { code: 0, stdout: '', stderr: '' };
    };
    await expect(receive({}, [ARCHIVE], { run: otherDigest })).rejects.toThrow(`does not report ${DIGEST}`);
    expect(fs.readdirSync(releaseDir())).toEqual([]);
    const elsewhere = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-image-import-target-'));
    try {
      fs.rmSync(root, { recursive: true, force: true });
      fs.symlinkSync(elsewhere, root);
      await expect(receive()).rejects.toThrow('is no directory of uid');
      expect(fs.readdirSync(elsewhere)).toEqual([]);
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});
