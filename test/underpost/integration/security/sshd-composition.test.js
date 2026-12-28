// The effective sshd configuration of a node is one composition: the main configuration of `ssh --init-service`, the
// root policy of `auth reconcile` and the baseline of the system provider, read before any vendor drop-in. Boundary:
// the real `sshd -T` of this host reads a scratch copy of that composition.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { SSHD_MAIN_CONFIG } from '../../../../packages/underpost-cli/src/cli/ssh.js';
import { sshdBaselineFactory } from '../../../../packages/underpost-cli/src/cli/system.js';
import { ROOT_LOGIN_POLICY } from '../../../../packages/underpost-cli/src/server/auth/ssh-access.js';

const SSHD = '/usr/sbin/sshd';

let scratch;

beforeEach(() => {
  scratch = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-sshd-'));
});

afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }));

/** The `sshd -T` keywords of a composition, as one object. */
const effective = () => {
  const dropIns = nodePath.join(scratch, 'sshd_config.d');
  fs.mkdirSync(dropIns);
  const hostKey = nodePath.join(scratch, 'ssh_host_ed25519_key');
  childProcess.execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', hostKey]);
  const main = nodePath.join(scratch, 'sshd_config');
  fs.writeFileSync(
    main,
    SSHD_MAIN_CONFIG.replace('/etc/ssh/sshd_config.d', dropIns).replace('/etc/ssh/ssh_host_ed25519_key', hostKey),
  );
  fs.writeFileSync(nodePath.join(dropIns, '00-underpost-root.conf'), ROOT_LOGIN_POLICY);
  fs.writeFileSync(
    nodePath.join(dropIns, '10-underpost-baseline.conf'),
    `${sshdBaselineFactory({ port: 2222 }).join('\n')}\n`,
  );
  // A vendor drop-in that sorts after the Underpost drop-ins and sets the opposite values.
  fs.writeFileSync(
    nodePath.join(dropIns, '50-redhat.conf'),
    'PermitRootLogin yes\nPasswordAuthentication yes\nX11Forwarding yes\nAllowTcpForwarding yes\n',
  );
  const result = childProcess.spawnSync(SSHD, ['-T', '-f', main, '-C', 'user=root,host=localhost,addr=127.0.0.1'], {
    encoding: 'utf8',
  });
  expect(result.status, result.stderr).toBe(0);
  const keywords = {};
  for (const line of result.stdout.split('\n')) {
    const [key, ...value] = line.split(' ');
    if (key) keywords[key] = keywords[key] ? `${keywords[key]} ${value.join(' ')}` : value.join(' ');
  }
  return keywords;
};

describe.skipIf(!fs.existsSync(SSHD))('the effective sshd configuration', () => {
  it('takes the root policy and the baseline before a vendor drop-in', () => {
    const keywords = effective();
    expect(keywords).toMatchObject({
      permitrootlogin: 'forced-commands-only',
      passwordauthentication: 'no',
      kbdinteractiveauthentication: 'no',
      permitemptypasswords: 'no',
      x11forwarding: 'no',
      allowtcpforwarding: 'no',
      allowagentforwarding: 'no',
      permittunnel: 'no',
      pubkeyauthentication: 'yes',
    });
    expect(keywords.port).toBe('2222');
  });
});
