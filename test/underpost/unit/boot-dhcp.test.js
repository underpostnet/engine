// Unit: the DHCP answer of the boot service, its configuration and the convergence of its service.

import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BOOT_DHCP,
  bootDhcpConfigOf,
  convergeBootDhcp,
} from '../../../packages/underpost-cli/src/server/provisioning/boot-dhcp.js';

const NODE_W = { nodeId: 'node-w', macAddress: '52:54:00:00:00:01', address: '192.0.2.50', loader: 'bootaa64.efi' };
const NODE_X = { nodeId: 'node-x', macAddress: '52:54:00:00:00:02', address: '192.0.2.51', loader: 'bootx64.efi' };

describe('the DHCP answer of the boot service', () => {
  let root;
  let host;

  beforeEach(() => {
    root = fs.mkdtempSync(nodePath.join(os.tmpdir(), 'underpost-dhcp-'));
    host = {
      dhcp: { config: nodePath.join(root, 'etc', 'boot-dhcp.conf'), unit: nodePath.join(root, 'boot-dhcp.service') },
      commands: [],
      fails: () => false,
      run: (command, args) => {
        host.commands.push([command, ...args].join(' '));
        return host.fails(command, args) ? { code: 1, stderr: 'the port is in use' } : { code: 0, stderr: '' };
      },
    };
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const converge = (nodes, link = 'lan0') => convergeBootDhcp({ link, server: '192.0.2.10', nodes, host });
  const services = () => host.commands.splice(0).filter((command) => command.startsWith('systemctl'));

  it('gives each node its address and its loader, and no other machine an answer', () => {
    const lines = bootDhcpConfigOf({ link: 'lan0', server: '192.0.2.10', nodes: [NODE_X, NODE_W] }).split('\n');
    expect(lines).toEqual(expect.arrayContaining(['port=0', 'interface=lan0', 'dhcp-ignore=tag:!known']));
    expect(lines).toContain('dhcp-range=192.0.2.10,static');
    expect(lines.filter((line) => /^dhcp-(host|boot)=/.test(line))).toEqual([
      'dhcp-host=52:54:00:00:00:01,set:node-w,192.0.2.50',
      'dhcp-boot=tag:node-w,bootaa64.efi,,192.0.2.10',
      'dhcp-host=52:54:00:00:00:02,set:node-x,192.0.2.51',
      'dhcp-boot=tag:node-x,bootx64.efi,,192.0.2.10',
    ]);
  });

  it('restarts the service for a change only, and removes it with its last node', () => {
    expect(converge([NODE_W])).toEqual({ service: BOOT_DHCP.name, nodes: ['node-w'], changed: true });
    expect(services()).toEqual([
      'systemctl daemon-reload',
      `systemctl enable ${BOOT_DHCP.name}`,
      `systemctl restart ${BOOT_DHCP.name}`,
    ]);
    expect(converge([NODE_W]).changed).toBe(false);
    expect(services()).toEqual([`systemctl enable ${BOOT_DHCP.name}`, `systemctl start ${BOOT_DHCP.name}`]);
    expect(converge([NODE_W, NODE_X]).changed).toBe(true);
    services();
    expect(converge([])).toBeNull();
    expect(services()[0]).toBe(`systemctl disable --now ${BOOT_DHCP.name}`);
    expect([host.dhcp.config, host.dhcp.unit].filter((file) => fs.existsSync(file))).toEqual([]);
    expect(converge([])).toBeNull();
    expect(services()).toEqual([]);
  });

  it('fails with the reason of the host', () => {
    expect(() => converge([NODE_W], '')).toThrow('no interface of this host holds');
    host.fails = (command) => command === 'dnsmasq';
    expect(() => converge([NODE_W])).toThrow('run dnf -y install dnsmasq');
    host.fails = (command, [action]) => action === 'restart';
    expect(() => converge([NODE_W])).toThrow('the port is in use');
  });
});
