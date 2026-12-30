// The console logins of a commissioned node give a password only: the Rocky installer writes no sudo rule, login key or
// privileged group for them. The Rocky kickstart carries no password at all.

import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import Underpost from '../../../packages/underpost-cli/src/index.js';

const ROOT = nodePath.resolve(nodePath.dirname(fileURLToPath(import.meta.url)), '../../..');
const INSTALLER = nodePath.join(ROOT, 'packages/underpost-cli/scripts/rocky-commission-lib.sh');

describe('the console account holds no privilege', () => {
  it('gives the Rocky console user no wheel, no key and no sudo rule, and the kickstart no password', () => {
    const script = fs.readFileSync(INSTALLER, 'utf8');
    const install = /set_logins\(\) \{([\s\S]*?)\n\}/.exec(script)?.[1] ?? '';
    expect(install.match(/chroot "\$target" [^|>]+/g).map((command) => command.trim())).toEqual([
      'chroot "$target" id "$user"',
      'chroot "$target" useradd -m "$user"',
      'chroot "$target" usermod -p "$hash" "$user"',
    ]);
    expect(install).toMatch(/"\$user" != root/);
    expect(script).toMatch(/set_logins "\$TARGET"/);
    expect(script).not.toMatch(/NOPASSWD|sudoers|wheel/);
    const network = {
      macAddress: '00:00:5e:00:53:01',
      address: '192.0.2.50',
      netmask: '255.255.255.0',
      gateway: '192.0.2.1',
      dnsServers: ['192.0.2.53'],
    };
    const kickstart = Underpost.kickstart.kickstartHeader({ keyboard: 'us', timezone: 'UTC', network });
    expect(kickstart).toMatch(/^rootpw --lock$/m);
    expect(kickstart).not.toMatch(/--plaintext|--iscrypted|user --/);
  });
});
