// The person accounts of a node: the script of `auth reconcile`, run by a real shell against a user database of the
// test, and the passwords of a file. No account of this host is read or changed.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { hostAccountsOf } from '../../../../packages/underpost-cli/src/server/auth/policy.js';
import {
  hostAccountsReportOf,
  hostAccountsScript,
  loginsOf,
  setPasswords,
} from '../../../../packages/underpost-cli/src/server/auth/host-accounts.js';

const POLICY = {
  authority: { nodeId: 'workstation' },
  hostAccounts: { console: ['admin'], retired: ['maas'] },
  principals: [
    { id: 'user:operator', accounts: [{ nodeId: 'node-a', unixUsername: 'underpost-operator' }] },
    { id: 'service:event-dispatcher', accounts: [{ nodeId: 'node-a', unixUsername: 'underpost-event' }] },
  ],
};

describe('the console and the retired accounts of a node', () => {
  let root;

  const tool = (name, body) =>
    fs.writeFileSync(nodePath.join(root, 'bin', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const calls = () => {
    const file = nodePath.join(root, 'calls');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : [];
  };
  const passwd = (...lines) => fs.writeFileSync(nodePath.join(root, 'passwd'), `${lines.join('\n')}\n`);

  const reconcile = (change = {}) => {
    const { stdout, stderr } = childProcess.spawnSync('sh', ['-s'], {
      encoding: 'utf8',
      env: { PATH: `${root}/bin:${process.env.PATH}` },
      input: hostAccountsScript({ ...hostAccountsOf(POLICY, 'node-a'), engineRoot: '/home/dd/engine', ...change }),
    });
    return { ...hostAccountsReportOf(stdout), stderr };
  };

  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-host-accounts-'));
    fs.mkdirSync(nodePath.join(root, 'bin'));
    passwd('root:x:0:0::/root:/bin/bash', 'maas:x:1000:1000::/home/maas-of-the-test:/bin/bash');
    const log = (name) => `echo "${name} $*" >> "${root}/calls"`;
    tool('getent', `grep "^$2:" "${root}/passwd"`);
    tool(
      'useradd',
      `${log('useradd')}\nfor user; do :; done\necho "$user:x:1001:1001::/home/$user:" >> "${root}/passwd"`,
    );
    tool('userdel', `${log('userdel')}\nsed -i "/^$1:/d" "${root}/passwd"`);
    tool('gpasswd', log('gpasswd'));
    tool('id', 'echo admin');
    for (const name of ['chown', 'chmod']) tool(name, log(name));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('makes the console account before it removes the retired one, once', () => {
    expect(reconcile({ dryRun: true })).toMatchObject({
      ok: true,
      changed: [/^admin: made/, /^maas: removed/].map((line) => expect.stringMatching(line)),
    });
    expect(calls()).toEqual([]);
    expect(reconcile()).toMatchObject({ ok: true });
    const made = ['useradd --create-home --shell /bin/bash admin', 'chown admin: /home/admin', 'userdel maas'];
    expect(calls()).toEqual(made);
    expect(reconcile()).toMatchObject({ ok: true, changed: [], errors: [] });
    expect(calls()).toEqual(made);
  });

  it('takes the console account out of each group with host privilege, and of no other', () => {
    passwd('admin:x:1001:1001::/home/admin:/bin/bash');
    tool('id', 'echo admin users wheel docker');
    expect(reconcile().changed).toEqual(['admin: left the group wheel', 'admin: left the group docker']);
    expect(calls()).toEqual(['gpasswd -d admin wheel', 'gpasswd -d admin docker']);
  });

  it('keeps a system account and an account that is in use, and says why', () => {
    passwd('admin:x:1001:1001::/home/admin:/bin/bash', 'maas:x:990:990::/var/lib/maas:/sbin/nologin');
    expect(reconcile()).toMatchObject({ ok: false, errors: ['maas is a system account: it stays'] });
    passwd('admin:x:1001:1001::/home/admin:/bin/bash', 'maas:x:1000:1000::/home/maas-of-the-test:/bin/bash');
    tool('userdel', 'echo "userdel: user maas is currently used by process 4242" >&2; exit 8');
    const { ok, errors } = reconcile();
    expect(ok).toBe(false);
    expect(errors.join()).toMatch(/maas stays: userdel: user maas is currently used by process 4242/);
  });

  it('changes nothing on the authority and under a policy that declares no account', () => {
    expect(hostAccountsOf(POLICY, 'workstation')).toEqual({ console: [], retired: [] });
    expect(hostAccountsOf({ ...POLICY, hostAccounts: undefined }, 'node-a')).toEqual({ console: [], retired: [] });
    expect(reconcile({ console: [], retired: [] })).toMatchObject({ ok: true, changed: [] });
    expect(calls()).toEqual([]);
  });

  it('fails a report whose script did not end', () => {
    expect(hostAccountsReportOf('')).toEqual({ ok: false, changed: [], errors: ['the script did not end'] });
  });
});

describe('the passwords of the person accounts', () => {
  const shadow = { admin: '!', 'underpost-operator': '$6$old$hash' };
  const run =
    (written) =>
    (command, args, { input } = {}) => {
      if (command === 'chpasswd') written.push({ args, input });
      const hash = shadow[args[1]];
      return hash === undefined ? { code: 2, stdout: '' } : { code: 0, stdout: `${args[1]}:${hash}:20000:0:::::\n` };
    };
  const set = (text, nodeId = 'node-a') => {
    const written = [];
    const changed = setPasswords({ policy: POLICY, nodeId, logins: loginsOf(text), run: run(written) });
    return { changed, written };
  };

  it('writes only a password that differs, on stdin and never in an argument', () => {
    expect(set('admin:$6$new$hash\nunderpost-operator:$6$old$hash\n')).toEqual({
      changed: ['admin'],
      written: [{ args: ['--encrypted'], input: 'admin:$6$new$hash\n' }],
    });
    expect(set('underpost-operator:$6$old$hash')).toEqual({ changed: [], written: [] });
  });

  it('refuses a service account, an unknown user, the authority and a malformed file', () => {
    expect(() => set('underpost-event:$6$a$b')).toThrow(/underpost-event is no console account or administrator/);
    expect(() => set('visitor:$6$a$b')).toThrow(/the policy declares admin, underpost-operator/);
    expect(() => set('admin:$6$a$b', 'workstation')).toThrow(/the policy declares none/);
    for (const text of ['', 'root:$6$a$b', 'admin:clear text', 'admin:$6$a$b extra'])
      expect(() => loginsOf(text)).toThrow(/no <user>:<SHA-512 crypt hash>/);
    expect(() => loginsOf('admin:$6$a$b\nadmin:$6$a$c')).toThrow(/names a user twice/);
  });
});
