/**
 * The executor of a node runs the engine checkout as root: no path under it belongs to another user or is writable by
 * one, except the PersistentVolume data the executor never loads.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { untrustedPath } from '../../../packages/underpost-cli/src/cli/auth.js';

/** A real find, with the user of this test in the place of root: the files of the test belong to that user. */
const asRoot = (command, args) => ({
  stdout: spawnSync(
    command,
    args.map((arg) => (arg === '0' ? `${process.getuid()}` : arg)),
    { encoding: 'utf8' },
  ).stdout,
});

describe('the trust check of the executor', () => {
  it('names the first path another user can write, and skips the pruned PersistentVolume data', () => {
    const root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'executor-trust-'));
    try {
      const volume = nodePath.join(root, 'volume');
      const source = nodePath.join(root, 'src', 'index.js');
      const data = nodePath.join(volume, 'pv-mongodb', 'data');
      fs.mkdirSync(nodePath.dirname(data), { recursive: true });
      fs.mkdirSync(nodePath.dirname(source));
      fs.writeFileSync(source, '');
      fs.writeFileSync(data, '');
      for (const [path, mode] of [
        [root, 0o755],
        [nodePath.dirname(source), 0o755],
        [source, 0o644],
        [volume, 0o2775],
        [nodePath.dirname(data), 0o777],
        [data, 0o666],
      ])
        fs.chmodSync(path, mode);
      expect(untrustedPath(root, asRoot, [volume])).toBe('');
      expect(untrustedPath(root, asRoot)).toBe(volume);
      fs.chmodSync(source, 0o664);
      expect(untrustedPath(root, asRoot, [volume])).toBe(source);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
