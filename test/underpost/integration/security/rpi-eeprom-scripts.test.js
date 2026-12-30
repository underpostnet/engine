// The EEPROM bundle on a simulated Raspberry Pi: the real scripts of the bundle, with stub firmware tools. The script
// keeps the bootloader version, and another version needs the file and its digest.

import childProcess from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  EEPROM_FILES,
  eepromBundleOf,
  writeEepromBundle,
} from '../../../../packages/underpost-cli/src/server/provisioning/rpi-eeprom.js';

const CURRENT = '1700000000';
const NEWER = '1760000000';

describe('the EEPROM scripts on a Raspberry Pi', () => {
  let root;
  let bundle;
  let env;

  const path = (...names) => nodePath.join(root, ...names);
  const write = (file, text, mode = 0o644) => {
    fs.mkdirSync(nodePath.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode });
  };
  const tool = (name, body) => write(path('bin', name), `#!/bin/bash\n${body}\n`, 0o755);
  const image = (version) => path('firmware-2711', 'stable', `pieeprom-${version}.bin`);
  const run = (file, ...args) => {
    const { status, stdout, stderr } = childProcess.spawnSync('bash', [nodePath.join(bundle, file), ...args], {
      env,
      encoding: 'utf8',
    });
    return { status, stdout, stderr };
  };
  const applied = () => (fs.existsSync(path('applied')) ? fs.readFileSync(path('applied'), 'utf8') : '');

  beforeEach(async () => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-eeprom-'));
    ({ directory: bundle } = await writeEepromBundle({
      directory: path('artifacts'),
      bundle: eepromBundleOf({
        nodeId: 'node-w',
        adapter: 'pftf-rpi4-uefi',
        board: 'rpi4-model-b',
        model: 'Raspberry Pi 4 Model B',
        service: { nodeId: 'node-p', address: '192.0.2.10' },
        tftpPrefix: 'underpost/node-w/',
        networkMode: 'static',
        staticNetwork: { address: '192.0.2.50', netmask: '255.255.255.0', gateway: '' },
      }),
    }));
    for (const version of [CURRENT, NEWER]) write(image(version), `firmware\0BUILD_TIMESTAMP=${version}\0end`);
    write(path('model'), 'Raspberry Pi 4 Model B Rev 1.4\0');
    write(path('eeprom'), 'BOOT_ORDER=0xf41\n');
    tool('id', 'echo 0');
    tool('sync', ':');
    tool('strings', `tr '\\0' '\\n' < "$1"`);
    tool(
      'vcgencmd',
      `case "$1" in
  bootloader_version) printf '2023/11/14 22:13:20\\nversion 0123 (release)\\ntimestamp ${CURRENT}\\n' ;;
  bootloader_config) cat '${path('eeprom')}' ;;
esac`,
    );
    tool(
      'rpi-eeprom-config',
      `if [ "$1" = --apply ]; then echo "$3" >> '${path('applied')}'; cp "$2" '${path('eeprom')}'; else cat '${path('eeprom')}'; fi`,
    );
    env = {
      PATH: `${path('bin')}:${process.env.PATH}`,
      MODEL_FILE: path('model'),
      FIRMWARE_ROOT: path('firmware'),
    };
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('shows the change, applies it with the image of the version that runs, and verifies it', () => {
    const shown = run(EEPROM_FILES.apply, '--dry-run');
    expect(shown).toMatchObject({ status: 0, stderr: '' });
    expect(shown.stdout).toMatch(/bootloader: 2023-11-14 -> 2023-11-14 \(no change\)/);
    expect(shown.stdout).toContain('  TFTP_IP=192.0.2.10');
    expect(applied()).toBe('');
    expect(run(EEPROM_FILES.verify)).toMatchObject({ status: 1 });

    expect(run(EEPROM_FILES.apply).status).toBe(0);
    expect(applied()).toBe(`${image(CURRENT)}\n`);
    expect(fs.readFileSync(nodePath.join(bundle, 'previous-boot.conf'), 'utf8')).toBe('BOOT_ORDER=0xf41\n');
    expect(JSON.parse(fs.readFileSync(nodePath.join(bundle, 'applied.json'), 'utf8'))).toMatchObject({
      image: image(CURRENT),
      from: Number(CURRENT),
      to: Number(CURRENT),
    });
    expect(run(EEPROM_FILES.verify)).toMatchObject({ status: 0, stderr: '' });

    expect(run(EEPROM_FILES.apply).status).toBe(0);
    expect(fs.readFileSync(nodePath.join(bundle, 'previous-boot.conf'), 'utf8')).toBe('BOOT_ORDER=0xf41\n');
  });

  it('changes the firmware only with the file and its digest', () => {
    fs.rmSync(image(CURRENT));
    const refused = run(EEPROM_FILES.apply);
    expect(refused.status).toBe(1);
    expect(refused.stdout).toContain(image(NEWER));
    expect(refused.stderr).toMatch(/to approve a firmware change/);
    expect(run(EEPROM_FILES.apply, '--image', image(NEWER)).stderr).toMatch(/has SHA-256/);
    expect(applied()).toBe('');
    const digest = crypto
      .createHash('sha256')
      .update(fs.readFileSync(image(NEWER)))
      .digest('hex');
    expect(run(EEPROM_FILES.apply, '--image', image(NEWER), '--sha256', digest).status).toBe(0);
    expect(applied()).toBe(`${image(NEWER)}\n`);
  });

  it.each([
    [
      'another machine',
      () => write(path('model'), 'Raspberry Pi 5 Model B Rev 1.0\0'),
      /this machine is a Raspberry Pi 5/,
    ],
    [
      'a changed configuration',
      () => fs.appendFileSync(nodePath.join(bundle, EEPROM_FILES.config), 'MAC_ADDRESS=00:00:5e:00:53:01\n'),
      /is not the file of manifest\.json/,
    ],
    ['an account that is not root', () => tool('id', 'echo 1000'), /run this with sudo/],
    ['a system with no firmware tools', () => tool('vcgencmd', 'exit 1'), /no bootloader version/],
  ])('refuses %s', (_, change, reason) => {
    change();
    const { status, stderr } = run(EEPROM_FILES.apply);
    expect(status).toBe(1);
    expect(stderr).toMatch(reason);
    expect(applied()).toBe('');
  });

  it('says what differs when the EEPROM holds another configuration', () => {
    write(path('eeprom'), 'BOOT_ORDER=0xf41\n');
    const { status, stderr } = run(EEPROM_FILES.verify);
    expect(status).toBe(1);
    expect(stderr).toMatch(/< BOOT_ORDER=0xf12/);
    expect(stderr).toMatch(/> BOOT_ORDER=0xf41/);
  });
});
