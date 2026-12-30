// The account script of `auth reconcile`, run by a real shell against a user database of the test: `getent` reads it,
// `useradd` writes it. No account of this host is read or made.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import {
  accessReportOf,
  accountCommandOf,
  authorizedKeysScript,
} from '../../../../packages/underpost-cli/src/server/auth/ssh-access.js';

const KEY = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${'A'.repeat(43)}`;

describe('the account of a binding', () => {
  let root;
  let calls;

  const tool = (name, body) =>
    fs.writeFileSync(nodePath.join(root, 'bin', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });

  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-account-'));
    calls = nodePath.join(root, 'calls');
    for (const name of ['bin', 'home']) fs.mkdirSync(nodePath.join(root, name));
    fs.writeFileSync(nodePath.join(root, 'passwd'), '');
    tool('getent', `grep "^$2:" "${root}/passwd"`);
    tool(
      'useradd',
      `echo "useradd $*" >> "${calls}"\nfor user; do :; done\nmkdir "${root}/home/$user"\n` +
        `echo "$user:x:990:990::${root}/home/$user:/bin/sh" >> "${root}/passwd"`,
    );
    tool('chown', ':');
    tool('restorecon', ':');
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const reconcile = (change = {}) => {
    const { stdout } = childProcess.spawnSync('sh', ['-s'], {
      encoding: 'utf8',
      env: { PATH: `${root}/bin:${process.env.PATH}` },
      input: authorizedKeysScript({
        user: 'underpost-event',
        principalId: 'service:event-dispatcher',
        keys: [{ credentialId: 'event-login', key: KEY, options: 'restrict' }],
        removed: [],
        sudoers: nodePath.join(root, 'sudoers'),
        ...change,
      }),
    });
    return accessReportOf(stdout);
  };
  const made = () => (fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n') : []);

  it('makes the missing account of an active binding once, then writes its key', () => {
    expect(reconcile({ dryRun: true })).toMatchObject({ ok: true, managed: 1, changed: true });
    expect(made()).toEqual([]);
    expect(reconcile()).toMatchObject({ ok: true, managed: 1, changed: true });
    expect(fs.readFileSync(nodePath.join(root, 'home/underpost-event/.ssh/authorized_keys'), 'utf8')).toContain(
      `restrict ${KEY} underpost:event-login`,
    );
    expect(reconcile()).toMatchObject({ ok: true, changed: false });
    expect(made()).toEqual(['useradd --create-home --system --shell /bin/sh underpost-event']);
  });

  it('makes no account of a revoked binding and takes its sudoers file, and gives a person a shell', () => {
    fs.writeFileSync(nodePath.join(root, 'sudoers'), 'underpost-event ALL=(ALL) ALL\n');
    expect(reconcile({ keys: [], dryRun: true })).toMatchObject({ ok: true, managed: 0, changed: false });
    expect(fs.existsSync(nodePath.join(root, 'sudoers'))).toBe(true);
    expect(reconcile({ keys: [] })).toMatchObject({ ok: true, managed: 0, changed: false });
    expect(fs.existsSync(nodePath.join(root, 'sudoers'))).toBe(false);
    expect(made()).toEqual([]);
    expect(accountCommandOf({ principalId: 'user:alice', user: 'alice' })).toBe(
      "useradd --create-home --shell /bin/bash 'alice'",
    );
  });
});
