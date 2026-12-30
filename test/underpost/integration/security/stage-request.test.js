// Integration: a commissioning stage on another node, with its body, through the signed request and a process as `ssh`.

import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { stageRequest } from '../../../../packages/underpost-cli/src/cli/commissioning.js';
import { catalogDigest } from '../../../../packages/underpost-cli/src/server/auth/operation-registry.js';
import { keyFingerprint, sendRequest } from '../../../../packages/underpost-cli/src/server/auth/request-client.js';

/** An executor: it answers `status`, else it reads the request line and keeps the body. */
const EXECUTOR = `
const fs = require('node:fs');
const chunks = [];
process.stdin.on('data', (chunk) => chunks.push(chunk)).on('end', () => {
  const input = Buffer.concat(chunks);
  const end = input.indexOf(10);
  const { action, args } = JSON.parse(input.subarray(0, end));
  if (action === 'status') return process.stdout.write(process.env.STATUS);
  if (args.stage === 'boot-requests') return setInterval(() => {}, 1000) && process.stdout.write('[boot] config.txt\\n');
  if (process.env.LOGS) process.stderr.write(process.env.LOGS);
  if (process.env.FAILS) {
    process.stderr.write(process.env.FAILS);
    process.exitCode = 1;
    return;
  }
  fs.writeFileSync(process.env.BODY, input.subarray(end + 1));
  process.stdout.write(JSON.stringify({ stage: args.stage }) + '\\n');
});`;

describe('a stage on another node', () => {
  const node = { nodeName: 'node-w', host: '192.0.2.20' };
  let root;
  let keyPath;
  let status;
  const path = (...names) => nodePath.join(root, ...names);

  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-stage-'));
    keyPath = path('key');
    childProcess.execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', keyPath]);
    status = {
      protocol: 1,
      nodeId: node.nodeName,
      account: 'root',
      uid: 0,
      binding: { principalId: 'operator', credentialId: 'key-1', fingerprint: keyFingerprint(keyPath) },
      policy: { revision: 1, digest: 'a'.repeat(64) },
      catalog: catalogDigest(),
    };
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  /** Sends the `receive` stage of an NFS root and records each count of bytes that left. */
  const receive = async ({ body, env = {}, log }) => {
    const counts = [];
    const spawn = (command, args, options) =>
      childProcess.spawn(process.execPath, ['-e', EXECUTOR], {
        ...options,
        env: { ...process.env, STATUS: JSON.stringify(status), BODY: path('received'), ...env },
      });
    const answer = await stageRequest({
      node,
      action: 'nfs-root',
      stage: 'receive',
      nodeId: 'node-w',
      planId: 'cp-20260101T000000000Z-abcdef',
      body,
      log,
      scratch: root,
      here: () => false,
      connect: () => ({ host: node.host, port: 22, user: 'root', keyPath, knownHosts: '/dev/null' }),
      send: (request) =>
        sendRequest({
          ...request,
          sent: (count) => {
            counts.push(count);
            request.sent(count);
          },
          spawn,
        }),
    });
    return { answer, counts };
  };

  it('sends each file of the body in order, and counts every byte that leaves', async () => {
    fs.writeFileSync(path('first'), Buffer.alloc(300_000, 1));
    fs.writeFileSync(path('second'), Buffer.alloc(200_000, 2));
    const { answer, counts } = await receive({ body: [path('first'), path('second')] });
    expect(answer).toEqual({ stage: 'receive' });
    expect(fs.readFileSync(path('received'))).toEqual(
      Buffer.concat([fs.readFileSync(path('first')), fs.readFileSync(path('second'))]),
    );
    expect(counts.length).toBeGreaterThan(2);
    expect(counts.reduce((sum, count) => sum + count, 0)).toBe(500_000);
  });

  it('counts nothing for a stage with no file', async () => {
    const { answer, counts } = await receive({ body: '' });
    expect(answer).toEqual({ stage: 'receive' });
    expect(counts).toEqual([]);
  });

  it('gives the log of a stage as it arrives, beside its answer', async () => {
    const lines = [];
    const { answer } = await receive({ body: '', env: { LOGS: 'image: 40%\n' }, log: (text) => lines.push(text) });
    expect(answer).toEqual({ stage: 'receive' });
    expect(lines).toEqual(['image: 40%\n']);
  });

  it('streams a stage to its caller until the signal of the caller, and leaves no connection', async () => {
    const stop = new AbortController();
    const lines = [];
    const children = [];
    const spawn = (command, args, options) => {
      const env = { ...process.env, STATUS: JSON.stringify(status) };
      children.push(childProcess.spawn(process.execPath, ['-e', EXECUTOR], { ...options, env }));
      return children.at(-1);
    };
    const followed = stageRequest({
      node,
      stage: 'boot-requests',
      nodeId: 'node-w',
      macAddresses: ['00:00:5e:00:53:01'],
      address: '192.0.2.50',
      stream: (name, text) => {
        if (text) lines.push([name, text]);
        stop.abort();
      },
      signal: stop.signal,
      quiet: true,
      scratch: root,
      here: () => false,
      connect: () => ({ host: node.host, port: 22, user: 'root', keyPath, knownHosts: '/dev/null' }),
      send: (request) => sendRequest({ ...request, spawn }),
    });
    await expect(followed).rejects.toThrow(/aborted/);
    expect(lines).toEqual([['stdout', '[boot] config.txt\n']]);
    expect(children.map(({ killed, exitCode }) => killed || exitCode === 0)).toEqual([true, true]);
  });

  it('gives the reason of the node when the stage fails', async () => {
    await expect(receive({ body: '', env: { FAILS: 'the disk is full' } })).rejects.toThrow(
      'nfs-root receive on node-w failed: the disk is full',
    );
  });
});
