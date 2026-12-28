// Needs only Node on Linux: the entries, the scratch directories and the processes are its own.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import {
  removeTemporaryEntries,
  temporaryEntries,
  temporaryUsers,
} from '../../../packages/underpost-cli/src/server/ops/temporary-files.js';
import {
  bulkScratch,
  removeScratch,
  scratchOwner,
} from '../../../packages/underpost-cli/src/server/runtime/scratch.js';

const HOUR = 3600 * 1000;
const module = (path) => new URL(`../../../packages/underpost-cli/src/${path}`, import.meta.url).href;

describe.skipIf(process.platform !== 'linux')('the temporary files of a host', () => {
  let root;
  const children = [];
  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-tmp-'));
  });
  afterEach(() => {
    for (const child of children.splice(0)) child.kill('SIGKILL');
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const add = (name, bytes = 4096) => {
    fs.mkdirSync(nodePath.join(root, name), { recursive: true });
    fs.writeFileSync(nodePath.join(root, name, 'file'), Buffer.alloc(bytes));
    return nodePath.join(root, name);
  };
  const scan = (options = {}) =>
    Object.fromEntries(
      temporaryEntries({ roots: [{ path: root, only: null }], now: Date.now() + 48 * HOUR, ...options }).map(
        ({ path, state, reason }) => [nodePath.basename(path), reason || state],
      ),
    );

  it('takes an entry that no process uses and that did not change for the minimum age', () => {
    add('old');
    expect(scan()).toEqual({ old: 'inactive' });
    expect(scan({ now: Date.now() })).toEqual({ old: 'changed in the last 24 h' });
    expect(scan({ minAgeHours: 72 })).toEqual({ old: 'changed in the last 72 h' });
    expect(() => scan({ minAgeHours: 0.5 })).toThrow(/1 hour or more/);
    expect(() => scan({ minAgeHours: Number('x') })).toThrow(/1 hour or more/);
  });

  it('keeps what a process uses, the scratch of a live process, another account and the names of the host', async () => {
    const cwd = add('used');
    const child = childProcess.spawn('sleep', ['60'], { cwd, stdio: 'ignore' });
    children.push(child);
    await new Promise((resolve) => child.once('spawn', resolve));
    add(`underpost-ipxe.${process.pid}.abcDEF`);
    add('underpost-ipxe.4194999.abcDEF');
    for (const name of ['.X11-unix', 'systemd-private-a', 'snap-private-tmp', 'underpost-locks', 'underpost-sandbox'])
      add(name);
    expect(scan()).toEqual({
      used: `used by sleep (${child.pid})`,
      [`underpost-ipxe.${process.pid}.abcDEF`]: `scratch of process ${process.pid}`,
      'underpost-ipxe.4194999.abcDEF': 'inactive',
    });
    expect(scan({ uid: process.getuid() + 1 }).used).toBe('of another account');
    expect(Object.keys(scan({ roots: [{ path: root, only: /^underpost-/ }] }))).not.toContain('used');
  });

  it('reads the users of an entry from the command lines, the environments, the sockets and the mounts', () => {
    const proc = nodePath.join(root, 'proc');
    const write = (file, text) => {
      fs.mkdirSync(nodePath.dirname(nodePath.join(proc, file)), { recursive: true });
      fs.writeFileSync(nodePath.join(proc, file), text);
    };
    write('7/comm', 'gpg-agent\n');
    write('7/cmdline', 'gpg-agent\0--homedir\0/tmp/keys/gnupg\0--log=/tmp/logs\0/var/tmp/disk/x\0');
    write('7/environ', 'KUBECONFIG=/tmp/kube/config:/home/a\0');
    write('net/unix', '0000: 00000002 00000000 00010000 0001 01 1 /tmp/ssh-agent/agent.1\n');
    write('self/mounts', 'tmpfs /tmp/mounted tmpfs rw 0 0\n');
    expect(Object.fromEntries(temporaryUsers(['/tmp', '/var/tmp'], proc))).toEqual({
      '/tmp/keys': 'gpg-agent (7)',
      '/tmp/logs': 'gpg-agent (7)',
      '/tmp/kube': 'gpg-agent (7)',
      '/var/tmp/disk': 'gpg-agent (7)',
      '/tmp/ssh-agent': 'a socket',
      '/tmp/mounted': 'a mount',
    });
  });

  it('removes the unused entries only, and a link without its target', () => {
    const target = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-tmp-target-'));
    try {
      fs.writeFileSync(nodePath.join(target, 'kept'), '');
      add('large', 64 * 1024);
      add('-rf');
      fs.symlinkSync(target, nodePath.join(root, 'link'));
      const entries = temporaryEntries({ roots: [{ path: root, only: null }], now: Date.now() + 48 * HOUR });
      expect(nodePath.basename(entries[0].path)).toBe('large');
      entries.find(({ path }) => path.endsWith('-rf')).state = 'active';
      const { removed, failed } = removeTemporaryEntries(entries);
      expect(removed.map(({ path }) => nodePath.basename(path)).sort()).toEqual(['large', 'link']);
      expect(failed).toEqual([]);
      expect(fs.readdirSync(root)).toEqual(['-rf']);
      expect(fs.existsSync(nodePath.join(target, 'kept'))).toBe(true);
    } finally {
      fs.rmSync(target, { recursive: true, force: true });
    }
  });

  it('names a bulk scratch directory after its process, and leaves no listener once it is removed', () => {
    vi.stubEnv('TMPDIR', root);
    const listeners = process.listenerCount('SIGTERM');
    const directory = bulkScratch('ipxe');
    expect(nodePath.dirname(directory)).toBe(root);
    expect(fs.statSync(directory).mode & 0o777).toBe(0o700);
    expect(scratchOwner(nodePath.basename(directory))).toBe(process.pid);
    expect(scratchOwner('underpost-ipxe-abcDEF')).toBe(null);
    removeScratch(directory);
    expect(fs.existsSync(directory)).toBe(false);
    expect(process.listenerCount('SIGTERM')).toBe(listeners);
  });

  it.each(['SIGINT', 'SIGTERM'])('removes a bulk scratch directory when %s stops its process', async (signal) => {
    const child = childProcess.spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { bulkScratch } from '${module('server/runtime/scratch.js')}';
         console.log(bulkScratch('ipxe')); setInterval(() => {}, 1000);`,
      ],
      { env: { ...process.env, TMPDIR: root }, stdio: ['ignore', 'pipe', 'inherit'] },
    );
    children.push(child);
    const directory = await new Promise((resolve) => child.stdout.once('data', (chunk) => resolve(`${chunk}`.trim())));
    expect(fs.existsSync(directory)).toBe(true);
    child.kill(signal);
    const code = await new Promise((resolve) => child.once('exit', resolve));
    expect(code).toBe(128 + os.constants.signals[signal]);
    expect(fs.existsSync(directory)).toBe(false);
  });
});
