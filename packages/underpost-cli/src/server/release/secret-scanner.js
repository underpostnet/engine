/**
 * The secret scanner of the platform: the one gitleaks release its hosts run, pinned by SHA-256, and its installation.
 * @module packages/underpost-cli/src/server/release/secret-scanner.js
 * @namespace SecretScanner
 */

import crypto from 'node:crypto';
import os from 'node:os';
import nodePath from 'node:path';
import fs from 'fs-extra';
import { runCommandSync } from '../runtime/process.js';

/** The pinned gitleaks release: the archive of each architecture, with its SHA-256 from the release checksums. */
const SECRET_SCANNER = Object.freeze({
  version: '8.30.1',
  path: '/usr/local/bin/gitleaks',
  archives: Object.freeze({
    x64: { name: 'linux_x64', sha256: '551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb' },
    arm64: { name: 'linux_arm64', sha256: 'e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080' },
  }),
});

/**
 * The version of the gitleaks on the path of this host, or '' when there is none. A shell runs it: a program that is
 * absent is an exit code there, and an exception of the runner otherwise.
 * @param {Function} [run]
 * @returns {string}
 * @memberof SecretScanner
 */
const secretScannerVersion = (run = runCommandSync) => {
  const { code, stdout } = run('sh', ['-c', 'gitleaks version'], { disableLog: true, silentOnError: true });
  return code === 0 ? `${stdout}`.trim().replace(/^v/, '') : '';
};

/**
 * Installs the pinned gitleaks as root. A host that runs the pinned version changes nothing; an archive of another
 * digest installs nothing.
 * @param {{run?: Function, arch?: string}} [params]
 * @returns {{version: string, result: 'installed'|'unchanged'}}
 * @memberof SecretScanner
 */
const installSecretScanner = ({ run = runCommandSync, arch = process.arch } = {}) => {
  const { version, path, archives } = SECRET_SCANNER;
  if (secretScannerVersion(run) === version) return { version, result: 'unchanged' };
  const archive = archives[arch];
  if (!archive) throw new Error(`No pinned gitleaks ${version} for ${arch}`);
  const url = `https://github.com/gitleaks/gitleaks/releases/download/v${version}/gitleaks_${version}_${archive.name}.tar.gz`;
  const scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-secret-scanner-'));
  const required = (command, args) => {
    const { code, stderr } = run(command, args, { disableLog: true, silentOnError: true });
    if (code !== 0)
      throw new Error(`${command} failed for gitleaks ${version}: ${`${stderr ?? ''}`.trim().slice(-300)}`);
  };
  try {
    const file = nodePath.join(scratch, 'gitleaks.tar.gz');
    required('curl', ['-fsSL', '--proto', '=https', '--retry', '3', '--max-time', '300', '-o', file, url]);
    const found = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    if (found !== archive.sha256)
      throw new Error(`${url} has SHA-256 ${found}, not the pinned ${archive.sha256}: nothing is installed`);
    required('tar', ['-xzf', file, '-C', scratch, 'gitleaks']);
    required('install', ['-o', 'root', '-g', 'root', '-m', '0755', nodePath.join(scratch, 'gitleaks'), path]);
  } finally {
    fs.removeSync(scratch);
  }
  const installed = secretScannerVersion(run);
  if (installed !== version)
    throw new Error(`the path of this host finds gitleaks ${installed || '(none)'}, not the ${version} of ${path}`);
  return { version, result: 'installed' };
};

export { SECRET_SCANNER, installSecretScanner, secretScannerVersion };
