// The secret scanner of a host, with the real command runner on a PATH that this test owns: a host without gitleaks
// has no version and gets the installation, the pinned version is installed once, and an archive of another digest
// installs nothing. `curl` and `install` are scripts that record their call: no network, no root.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import childProcess from 'node:child_process';
import fs from 'fs-extra';
import os from 'node:os';
import nodePath from 'node:path';
import {
  SECRET_SCANNER,
  installSecretScanner,
  secretScannerVersion,
} from '../../../packages/underpost-cli/src/server/release/secret-scanner.js';

describe('the secret scanner of a host', () => {
  const path = process.env.PATH;
  let root;
  const program = (name, body) =>
    fs.outputFileSync(nodePath.join(root, 'bin', name), `#!/bin/sh\nPATH='${path}'\n${body}\n`, { mode: 0o755 });
  const holds = (version) => program('gitleaks', `echo '${version}'`);
  const calls = () =>
    fs.existsSync(nodePath.join(root, 'calls'))
      ? fs.readFileSync(nodePath.join(root, 'calls'), 'utf8').trim().split('\n')
      : [];

  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-scanner-fixture-'));
    fs.ensureSymlinkSync('/bin/sh', nodePath.join(root, 'bin/sh'));
    fs.writeFileSync(nodePath.join(root, 'gitleaks'), 'another build\n');
    childProcess.execFileSync('tar', ['-czf', nodePath.join(root, 'release.tar.gz'), '-C', root, 'gitleaks']);
    const record = (name) => `echo "${name} $*" >> '${root}/calls'`;
    program('curl', `${record('curl')}\nwhile [ "$1" != -o ]; do shift; done\ncp '${root}/release.tar.gz' "$2"`);
    program('install', record('install'));
    process.env.PATH = nodePath.join(root, 'bin');
  });
  afterEach(() => {
    process.env.PATH = path;
    fs.removeSync(root);
  });

  it('reads no version from a host without the scanner, and the version of one that holds it', () => {
    expect(secretScannerVersion()).toBe('');
    holds(`v${SECRET_SCANNER.version}`);
    expect(secretScannerVersion()).toBe(SECRET_SCANNER.version);
  });

  it('changes nothing on a host that runs the pinned version', () => {
    holds(SECRET_SCANNER.version);
    expect(installSecretScanner()).toEqual({ version: SECRET_SCANNER.version, result: 'unchanged' });
    expect(calls()).toEqual([]);
  });

  it('downloads the pinned release on a host without it, and installs nothing of another digest', () => {
    expect(() => installSecretScanner({ arch: 'x64' })).toThrow('nothing is installed');
    const [curl, ...rest] = calls();
    expect(rest).toEqual([]);
    expect(curl).toContain('--proto =https');
    expect(curl).toMatch(
      /https:\/\/github\.com\/gitleaks\/gitleaks\/releases\/download\/v8\.30\.1\/gitleaks_8\.30\.1_linux_x64\.tar\.gz$/,
    );
    expect(fs.existsSync(nodePath.dirname(/-o (\S+)/.exec(curl)[1]))).toBe(false);
  });

  it('pins each release archive by SHA-256, and refuses an architecture with no pin', () => {
    for (const { name, sha256 } of Object.values(SECRET_SCANNER.archives)) {
      expect(name).toMatch(/^linux_(x64|arm64)$/);
      expect(sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(() => installSecretScanner({ arch: 's390x' })).toThrow('No pinned gitleaks 8.30.1 for s390x');
    expect(calls()).toEqual([]);
  });
});
