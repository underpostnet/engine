// Unit: the boot adapters, the EEPROM boot configuration of a board and the bundle of a node.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BOOT_ADAPTERS,
  bootMachineProblems,
  bootProfileProblems,
} from '../../../packages/underpost-cli/src/server/provisioning/boot-adapters.js';
import {
  EEPROM_BOARDS,
  EEPROM_BUNDLE,
  EEPROM_FILES,
  buildEepromConfig,
  eepromBoardProblems,
  eepromBundleOf,
  writeEepromBundle,
} from '../../../packages/underpost-cli/src/server/provisioning/rpi-eeprom.js';
import { extractZipTo } from '../../../packages/underpost-runtime/src/zip.js';
import { NFS_ROOT_PROFILE, NFS_ROOT_PROVISIONING, PROFILES, resolvedOf } from '../support/provisioning-fixtures.js';

const BOARD = 'rpi4-model-b';
const DHCP = {
  board: BOARD,
  tftpServer: '192.0.2.10',
  tftpPrefix: 'underpost/node-w/',
  networkMode: 'dhcp',
  staticNetwork: null,
};
const STATIC = {
  ...DHCP,
  networkMode: 'static',
  staticNetwork: { address: '192.0.2.50', netmask: '255.255.255.0', gateway: '' },
};

const valuesOf = (text) =>
  Object.fromEntries([...text.matchAll(/^([A-Z_]+)=(.*)$/gm)].map(([, key, value]) => [key, value]));

const scratches = [];
afterEach(() => {
  for (const scratch of scratches.splice(0)) fs.rmSync(scratch, { recursive: true, force: true });
});

describe('the EEPROM configuration of a Raspberry Pi 4', () => {
  it('names the TFTP server and the directory of the node, and starts from the network before the SD card', () => {
    const text = buildEepromConfig(DHCP);
    expect(text.startsWith('[all]\n')).toBe(true);
    expect(text.endsWith('\n')).toBe(true);
    expect(valuesOf(text)).toMatchObject({
      BOOT_ORDER: '0xf12',
      TFTP_IP: '192.0.2.10',
      TFTP_PREFIX: '1',
      TFTP_PREFIX_STR: 'underpost/node-w/',
      ENABLE_SELF_UPDATE: '0',
    });
    expect(buildEepromConfig(DHCP)).toBe(text);
  });

  it('keeps the two network modes apart, and never sets a MAC address', () => {
    const dhcp = valuesOf(buildEepromConfig(DHCP));
    const fixed = valuesOf(buildEepromConfig(STATIC));
    for (const key of ['CLIENT_IP', 'SUBNET', 'GATEWAY']) expect(dhcp).not.toHaveProperty(key);
    for (const key of ['DHCP_TIMEOUT', 'DHCP_REQ_TIMEOUT', 'GATEWAY']) expect(fixed).not.toHaveProperty(key);
    expect(dhcp).toHaveProperty('DHCP_TIMEOUT');
    expect(fixed).toMatchObject({ CLIENT_IP: '192.0.2.50', SUBNET: '255.255.255.0' });
    for (const values of [dhcp, fixed])
      expect(Object.keys(values).filter((key) => /MAC|FORCE_EEPROM/.test(key))).toEqual([]);
    const routed = { ...STATIC, staticNetwork: { ...STATIC.staticNetwork, gateway: '192.0.2.1' } };
    expect(valuesOf(buildEepromConfig(routed)).GATEWAY).toBe('192.0.2.1');
  });

  it.each([
    ['another board', { board: 'rpi5' }, /'rpi5' is no board with an EEPROM: rpi4-model-b/],
    ['a server with no address', { tftpServer: '' }, /the TFTP server '' is no IPv4 address/],
    ['a server by name', { tftpServer: 'boot.example' }, /is no IPv4 address/],
    ['a prefix with no end', { tftpPrefix: 'underpost/node-w' }, /no directory that ends with \//],
    ['a prefix with a second line', { tftpPrefix: 'node-w/\nBOOT_ORDER=0x1/' }, /no directory/],
    ['a prefix over the limit', { tftpPrefix: `${'n'.repeat(32)}/` }, /has 33 characters.* takes 32/],
    ['another network mode', { networkMode: 'bootp' }, /is not dhcp or static/],
    ['a static mode with no address', { networkMode: 'static' }, /names the address and the netmask/],
    ['a DHCP mode with an address', { staticNetwork: STATIC.staticNetwork }, /DHCP EEPROM names no static address/],
  ])('refuses %s', (_, change, problem) => {
    expect(() => buildEepromConfig({ ...DHCP, ...change })).toThrow(problem);
  });

  it('takes a prefix of the exact limit', () => {
    const { prefixLimit } = EEPROM_BOARDS[BOARD];
    expect(eepromBoardProblems({ ...DHCP, tftpPrefix: `${'n'.repeat(prefixLimit - 1)}/` })).toEqual([]);
  });
});

describe('the bundle of a node', () => {
  const bundleOf = (change = {}) => {
    const { config } = resolvedOf({ provisioning: NFS_ROOT_PROVISIONING });
    const { adapter, service, tftpPrefix, networkMode, staticNetwork } = config.boot;
    return eepromBundleOf({
      nodeId: 'node-w',
      adapter,
      board: BOOT_ADAPTERS[adapter].eepromBoard,
      model: config.machine.model,
      service,
      tftpPrefix,
      networkMode,
      staticNetwork,
      plan: { planId: 'cp-1', digest: 'd'.repeat(64) },
      ...change,
    });
  };

  it('holds the configuration of the resolved node, its digest, its plan and no secret', () => {
    const { manifest, files } = bundleOf();
    expect(Object.keys(files).sort()).toEqual(Object.values(EEPROM_FILES).sort());
    expect(valuesOf(files[EEPROM_FILES.config])).toMatchObject({
      TFTP_IP: '192.0.2.10',
      TFTP_PREFIX_STR: 'underpost/node-w/',
    });
    const digest = crypto.createHash('sha256').update(files[EEPROM_FILES.config]).digest('hex');
    expect(manifest).toMatchObject({
      nodeId: 'node-w',
      hardware: { board: BOARD, model: 'Raspberry Pi 4 Model B' },
      network: { mode: 'dhcp' },
      tftp: { nodeId: 'node-p', address: '192.0.2.10', prefix: 'underpost/node-w/' },
      config: { sha256: digest },
      plan: { planId: 'cp-1' },
    });
    expect(JSON.parse(files[EEPROM_FILES.manifest])).toEqual(JSON.parse(JSON.stringify(manifest)));
    expect(Object.values(files).join('\n')).not.toMatch(/PRIVATE KEY|token|password/i);
    expect(files[EEPROM_FILES.readme]).toContain('sudo bash apply-eeprom-config.sh --dry-run');
  });

  it('writes the bundle of each node apart, and says when the configuration of the EEPROM changed', async () => {
    const directory = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-eeprom-'));
    scratches.push(directory);
    const first = await writeEepromBundle({ directory, bundle: bundleOf() });
    expect(first).toEqual({
      directory: nodePath.join(directory, 'node-w', EEPROM_BUNDLE),
      archive: nodePath.join(directory, 'node-w', `node-w-${EEPROM_BUNDLE}.zip`),
      changed: true,
    });
    expect(fs.statSync(nodePath.join(first.directory, EEPROM_FILES.apply)).mode & 0o111).not.toBe(0);
    expect((await writeEepromBundle({ directory, bundle: bundleOf({ plan: null }) })).changed).toBe(false);
    const moved = bundleOf({ service: { nodeId: 'node-b', address: '192.0.2.11' } });
    expect((await writeEepromBundle({ directory, bundle: moved })).changed).toBe(true);
    const other = bundleOf({ nodeId: 'node-x', tftpPrefix: 'underpost/node-x/' });
    expect((await writeEepromBundle({ directory, bundle: other })).directory).not.toBe(first.directory);
    expect(fs.readdirSync(directory).sort()).toEqual(['node-w', 'node-x']);
  });

  it('zips the directory with all its files, and replaces the zip with each new bundle', async () => {
    const directory = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-eeprom-'));
    scratches.push(directory);
    await writeEepromBundle({ directory, bundle: bundleOf() });
    const bundle = bundleOf({ service: { nodeId: 'node-b', address: '192.0.2.11' } });
    const { archive } = await writeEepromBundle({ directory, bundle });
    const card = nodePath.join(directory, 'bootfs');
    await extractZipTo(archive, card);
    expect(fs.readdirSync(card)).toEqual([EEPROM_BUNDLE]);
    const held = (name) => nodePath.join(card, EEPROM_BUNDLE, name);
    expect(fs.readdirSync(nodePath.join(card, EEPROM_BUNDLE)).sort()).toEqual(Object.values(EEPROM_FILES).sort());
    for (const [name, text] of Object.entries(bundle.files)) expect(fs.readFileSync(held(name), 'utf8')).toBe(text);
    expect(fs.statSync(held(EEPROM_FILES.apply)).mode & 0o111).not.toBe(0);
  });
});

describe('the boot adapters', () => {
  const { boot } = PROFILES[NFS_ROOT_PROFILE];

  it('takes the adapter from the profile and never from the name of the workflow', () => {
    expect(bootProfileProblems(boot, 'arm64')).toEqual([]);
    expect(bootProfileProblems({ ...boot, adapter: 'rpi4mb' }, 'arm64').join()).toMatch(
      /boot\.adapter 'rpi4mb' is not/,
    );
    expect(bootProfileProblems(boot, 'amd64').join()).toMatch(/boots arm64, not amd64/);
    expect(bootProfileProblems({ adapter: 'pftf-rpi4-uefi' }, 'arm64').join()).toMatch(/pinned firmware/);
    expect(bootProfileProblems({ ...boot, adapter: 'uefi-pxe' }, 'amd64').join()).toMatch(/publishes no firmware/);
    expect(bootProfileProblems({ adapter: 'uefi-pxe' }, 'amd64')).toEqual([]);
  });

  it('checks the machine: the model of a firmware adapter, and DHCP for a machine with no EEPROM', () => {
    const network = { networkMode: 'dhcp', staticNetwork: null, tftpPrefix: 'underpost/node-w/' };
    expect(bootMachineProblems({ boot: { ...boot, ...network }, model: 'Raspberry Pi 4 Model B' })).toEqual([]);
    expect(bootMachineProblems({ boot: { ...boot, ...network }, model: 'Raspberry Pi 5' }).join()).toMatch(/Pi 5/);
    const generic = { adapter: 'uefi-pxe', ...network };
    expect(bootMachineProblems({ boot: generic })).toEqual([]);
    expect(bootMachineProblems({ boot: { ...generic, networkMode: 'static' } }).join()).toMatch(/has no EEPROM/);
  });
});
