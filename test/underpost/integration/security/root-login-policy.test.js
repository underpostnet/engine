// The root login policy `auth reconcile` writes on a node whose root has a service binding: one drop-in that sshd reads
// first, taken back when `sshd -t` refuses it. Boundary: sh runs the script; sshd, id, install and systemctl are stubs.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import {
  ROOT_LOGIN_POLICY,
  rootLoginScript,
  rootPolicyReportOf,
} from '../../../../packages/underpost-cli/src/server/auth/ssh-access.js';

let scratch;
let bin;

const stub = (name, body) => {
  fs.writeFileSync(nodePath.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
};

const run = ({
  config = 'Include /etc/ssh/sshd_config.d/*.conf\n',
  sshdTest = 0,
  previous = null,
  consoleAccounts = [],
} = {}) => {
  const file = nodePath.join(scratch, '00-underpost-root.conf');
  const main = nodePath.join(scratch, 'sshd_config');
  fs.writeFileSync(main, config);
  if (previous !== null) fs.writeFileSync(file, previous);
  stub('id', 'echo 0');
  stub('install', 'eval "dest=\\${$#}"; eval "src=\\${$(($# - 1))}"; cp "$src" "$dest"');
  stub('systemctl', `echo "$*" >> ${JSON.stringify(nodePath.join(scratch, 'systemctl.log'))}; exit 0`);
  stub('sshd', `[ "$1" = -t ] && exit ${sshdTest}; exit 0`);
  const result = childProcess.spawnSync('sh', ['-s'], {
    input: rootLoginScript({ file, config: main, consoleAccounts }),
    encoding: 'utf8',
    env: { PATH: `${bin}:${process.env.PATH}` },
  });
  return { result, file, report: rootPolicyReportOf(result.stdout) };
};

beforeEach(() => {
  scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-root-login-'));
  bin = nodePath.join(scratch, 'bin');
  fs.mkdirSync(bin);
});

afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }));

describe('the root login policy', () => {
  it('writes the forced-commands-only drop-in and reloads sshd', () => {
    const { result, file, report } = run();
    expect(result.status).toBe(0);
    expect(report).toEqual({ ok: true, changed: true, error: '' });
    expect(fs.readFileSync(file, 'utf8')).toBe(ROOT_LOGIN_POLICY);
    expect(fs.readFileSync(nodePath.join(scratch, 'systemctl.log'), 'utf8')).toMatch(/reload sshd/);
  });

  it('changes nothing when the drop-in holds the policy', () => {
    const { result, report } = run({ previous: ROOT_LOGIN_POLICY });
    expect(result.status).toBe(0);
    expect(report).toEqual({ ok: true, changed: false, error: '' });
    expect(fs.existsSync(nodePath.join(scratch, 'systemctl.log'))).toBe(false);
  });

  it('keeps the console accounts of the policy out of SSH, because they log in with a password', () => {
    const { file, report } = run({ previous: ROOT_LOGIN_POLICY, consoleAccounts: ['admin', 'maas'] });
    expect(report).toEqual({ ok: true, changed: true, error: '' });
    expect(fs.readFileSync(file, 'utf8')).toBe(`${ROOT_LOGIN_POLICY}DenyUsers admin maas\n`);
  });

  it('refuses a main configuration that reads no drop-in, and takes back a drop-in sshd -t refuses', () => {
    const unread = run({ config: 'PermitRootLogin yes\n' });
    expect(unread.result.status).toBe(3);
    expect(unread.report.error).toMatch(/includes no/);
    expect(fs.existsSync(unread.file)).toBe(false);

    const refused = run({ sshdTest: 1, previous: 'PermitRootLogin prohibit-password\n' });
    expect(refused.result.status).toBe(4);
    expect(refused.report.error).toMatch(/sshd -t refuses/);
    expect(fs.readFileSync(refused.file, 'utf8')).toBe('PermitRootLogin prohibit-password\n');
  });
});
