// The login of a person to a fleet node by its node id: the arguments of ssh and each refusal. No host is reached:
// the node list, the connection and ssh itself are stand-ins.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import UnderpostSSH, { sessionArgsOf } from '../../../packages/underpost-cli/src/cli/ssh.js';

const HOST_KEYS = ['-o', 'StrictHostKeyChecking=yes', '-o', 'UserKnownHostsFile=/fleet/known_hosts'];
const nodes = [
  { nodeName: 'hp-envy-iso-ram-rocky9', host: '192.168.1.191', sshPort: 22 },
  { nodeName: 'samsung-hoyt6yk', host: '', sshPort: 22 },
];

describe('the login of a person to a fleet node', () => {
  let key;
  beforeEach(() => {
    key = nodePath.join(fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-ssh-session-')), 'id_ed25519');
    fs.writeFileSync(key, 'fixture\n', { mode: 0o644 });
  });
  afterEach(() => fs.rmSync(nodePath.dirname(key), { recursive: true, force: true }));

  const connection = (fields = {}) => ({
    node: 'hp-envy-iso-ram-rocky9',
    user: 'alice',
    host: '192.168.1.191',
    port: 22,
    keyPath: key,
    principalId: 'user:alice',
    credentialId: 'alice-login',
    ...fields,
  });
  const session = (fields = {}) => {
    const calls = [];
    const status = UnderpostSSH.API.session({
      nodeId: 'hp-envy-iso-ram-rocky9',
      nodes,
      connect: () => connection(),
      hostKeys: () => HOST_KEYS,
      run: (command, args, options) => {
        calls.push({ command, args, options });
        return { code: 0 };
      },
      ...fields,
    });
    return { status, calls };
  };

  it('logs in with one key, no configuration file, no password and the pinned host key', () => {
    expect(sessionArgsOf(connection(), HOST_KEYS)).toEqual([
      '-t',
      '-F',
      'none',
      '-o',
      'IdentitiesOnly=yes',
      '-o',
      'PreferredAuthentications=publickey',
      '-o',
      'PasswordAuthentication=no',
      '-i',
      key,
      '-p',
      '22',
      ...HOST_KEYS,
      'alice@192.168.1.191',
    ]);
    const { status, calls } = session();
    expect(status).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ command: 'ssh', options: { terminal: true, silentOnError: true } });
    expect(fs.statSync(key).mode & 0o777).toBe(0o600);
  });

  it('refuses an unknown node, a node without an address, a missing key and the service account', () => {
    expect(() => session({ nodeId: 'stray' })).toThrow(/no node document names stray/);
    expect(() => session({ nodeId: 'samsung-hoyt6yk' })).toThrow(/has no management address/);
    expect(() => session({ connect: () => null })).toThrow(/no login key of yours reaches hp-envy-iso-ram-rocky9/);
    expect(() => session({ connect: () => connection({ user: 'root', principalId: 'service:fleet-sync' }) })).toThrow(
      /the binding of root on hp-envy-iso-ram-rocky9 is the service service:fleet-sync: it runs the executor only/,
    );
  });
});
